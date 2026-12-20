import { AssistantMessageEventStream, completeSimple } from "@oh-my-pi/pi-ai";
import { lookup as lookupSetting } from "@oh-my-pi/pi-coding-agent/config/registry";
import { resolve } from "node:path";
import {
	fetchAgyModelsCli,
	fetchAgyUsageCli,
	formatAgyUsageText,
	loadCachedModels,
	saveCachedModels,
	toOmpProviderModels,
	toOmpUsageReport,
} from "./src/antigravity.mjs";
import {
	mapDecisionToAcpOption,
	resolveApprovalModel,
	reviewPermissionWithModel,
	summarizeRecentBranch,
} from "./src/approver.mjs";
import {
	buildMultiTaskDelegationPrompt,
	buildNativeSubagentDelegationPrompt,
	isInitialSubagentTaskPrompt,
	resolveTargetSessionMode,
} from "./src/delegation.mjs";
import { isValidMode, loadConfig } from "./src/config.mjs";
import { AcpError, sanitizeDiagnostic } from "./src/errors.mjs";
import { createInlineActivityFormatter, formatCompactTokens } from "./src/activity-stream.mjs";
import { buildHandoffPrefix } from "./src/handoff.mjs";
import { generateFactoryId, isSubagentContext, sharedRuntimeRegistry } from "./src/runtime-registry.mjs";
import {
	AcpSessionManager,
	failClosedPermission,
	formatToolCallDiffs,
	formatToolCallSummary,
} from "./src/session-manager.mjs";

const ENTRY_TYPE_SESSION_MAP = "dev.arboreal.omp-antigravity.session-map";
const ENTRY_TYPE_TOOL_LOG = "dev.arboreal.omp-antigravity.tool-log";
const PROVIDER_ID = "agy";
const PROVIDER_API = "acp-external-agent";
const VALID_MODES = ["default", "plan", "accept-edits", "auto"];

function emptyUsage() {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

export function mapAcpUsage(raw, contextInfo) {
	const base = raw && typeof raw === "object" ? raw : {};
	const input = Number(base.inputTokens ?? base.input_tokens ?? 0) || 0;
	const output = Number(base.outputTokens ?? base.output_tokens ?? 0) || 0;
	const thought =
		Number(base.thoughtTokens ?? base.thought_tokens ?? base.reasoningTokens ?? base.reasoning_tokens ?? 0) || 0;
	const cacheRead = Number(base.cachedReadTokens ?? base.cacheReadTokens ?? base.cache_read_tokens ?? 0) || 0;
	const cacheWrite = Number(base.cachedWriteTokens ?? base.cacheWriteTokens ?? base.cache_write_tokens ?? 0) || 0;
	const totalTokens = Number(base.totalTokens ?? base.total_tokens ?? input + output + cacheRead + cacheWrite) || 0;

	// Use ACP `usage_update.used` as OMP's authoritative `contextTokens` occupancy so
	// cumulative multi-step turn totals (e.g. 10 tool-loop calls summing to >500K cacheRead)
	// never inflate OMP's context meter or trigger false over-context warnings.
	const rawContext = contextInfo?.contextTokens ?? base.contextTokens ?? base.used;
	const contextTokens =
		typeof rawContext === "number" && Number.isFinite(rawContext) && rawContext > 0
			? Math.trunc(rawContext)
			: undefined;

	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens,
		...(thought > 0 ? { reasoningTokens: thought } : {}),
		...(contextTokens !== undefined ? { contextTokens } : {}),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function countUserMessages(messages) {
	if (!Array.isArray(messages)) return 0;
	let count = 0;
	for (const m of messages) {
		if (m?.role === "user") count += 1;
	}
	return count;
}

function hasCompactionSummarySinceLastAgy(messages, providerId = PROVIDER_ID) {
	if (!Array.isArray(messages) || messages.length === 0) return false;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (!m || typeof m !== "object") continue;
		if (
			m.role === "assistant" &&
			m.provider === providerId &&
			m.stopReason !== "aborted" &&
			m.stopReason !== "error"
		) {
			return false;
		}
		if (m.role === "compactionSummary") {
			return true;
		}
	}
	return false;
}

function resolveSessionLogPath(ctx, runtime) {
	const direct = ctx?.sessionManager?.getSessionFile?.();
	if (typeof direct === "string" && direct.trim()) return direct.trim();
	const main = runtime?.mainCtx?.sessionManager?.getSessionFile?.();
	if (typeof main === "string" && main.trim()) return main.trim();
	return undefined;
}

export function shouldBypassSteeringInput(text) {
	if (typeof text !== "string") return false;
	const trimmed = text.trim();
	if (!trimmed) return false;
	return (
		trimmed.startsWith("/") ||
		trimmed.startsWith("!") ||
		trimmed.startsWith("$") ||
		trimmed.startsWith(">>") ||
		/^\?\s+/.test(trimmed)
	);
}

function extractLatestUserPromptBlocks(messages) {
	if (!Array.isArray(messages) || messages.length === 0) return [];
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (!msg || msg.role !== "user") continue;
		if (typeof msg.content === "string") {
			const trimmed = msg.content.trim();
			return trimmed ? [{ type: "text", text: trimmed }] : [];
		}
		if (Array.isArray(msg.content)) {
			const blocks = [];
			for (const part of msg.content) {
				if (!part || typeof part !== "object") continue;
				if (part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
					blocks.push({ type: "text", text: part.text });
				} else if (part.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string") {
					blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
				}
			}
			return blocks;
		}
	}
	return [];
}

function hasPriorNonAgyAssistant(messages) {
	if (!Array.isArray(messages)) return false;
	return messages.some((m) => m && m.role === "assistant" && m.provider && m.provider !== PROVIDER_ID);
}

export function isEphemeralSideSession(rawSessionId, mainSessionId, options, runtimeRegistry) {
	const resolvedMainId = runtimeRegistry?.getMainSessionId?.() || mainSessionId;
	if (typeof rawSessionId === "string" && rawSessionId.length > 0) {
		if (/:side:/.test(rawSessionId)) return true;
		if (options?.toolChoice === "none") return true;
		if (runtimeRegistry?.isSubagentSessionId?.(rawSessionId)) return false;
		if (resolvedMainId && rawSessionId !== resolvedMainId && rawSessionId.startsWith(`${resolvedMainId}:`)) {
			return true;
		}
	}
	if (options?.toolChoice === "none") return true;
	return false;
}

function stripProviderPrefix(modelId) {
	if (typeof modelId !== "string") return "";
	return modelId.startsWith(`${PROVIDER_ID}/`) ? modelId.slice(PROVIDER_ID.length + 1) : modelId;
}

function formatError(err) {
	if (err instanceof AcpError) return err.toUserMessage();
	return sanitizeDiagnostic(err instanceof Error ? err.message : String(err));
}

function ensureNotNested(config, ctx) {
	if (process.env.OMP_ANTIGRAVITY_NESTED === "1") {
		throw new AcpError("Recursive Antigravity delegation is blocked (OMP_ANTIGRAVITY_NESTED=1).", {
			kind: "recursion_blocked",
		});
	}
	if (ctx?.agent?.kind === "sub" && !config.allowDelegationFromSubagents) {
		throw new AcpError(
			"Delegating to Antigravity from a subagent is disabled by default to prevent recursive fan-out.",
			{
				kind: "recursion_blocked",
				actionHint: "Delegate from the main session, or set allowDelegationFromSubagents: true in antigravity.json.",
			},
		);
	}
}

export default async function ompAntigravityExtension(pi, options = {}) {
	const baseConfig = loadConfig();
	const config = options?.config ? { ...baseConfig, ...options.config } : baseConfig;
	const runtimeRegistry = options?.runtimeRegistry ?? sharedRuntimeRegistry;
	const factoryId = generateFactoryId();
	pi.setLabel?.("Antigravity (ACP)");

	if (config.warning) {
		pi.logger?.warn?.(`[omp-antigravity] ${config.warning}`);
	}

	/** @type {import("@oh-my-pi/pi-coding-agent").ExtensionContext | null} */
	let currentCtx = null;
	let approvalAgentEnabled = config.approvalAgentEnabled;
	let approvalModelOverride = config.approvalModel;

	// Register the custom `approval` role tag with OMP's built-in /model manager so
	// the user can assign/override it directly from /model (saved under modelRoles.approval).
	const modelTagsHandle = (() => {
		try {
			return lookupSetting?.("modelTags");
		} catch {
			return undefined;
		}
	})();
	const modelRolesHandle = (() => {
		try {
			return lookupSetting?.("modelRoles");
		} catch {
			return undefined;
		}
	})();

	if (modelTagsHandle && pi.pi?.settings && config.approvalRole) {
		try {
			const existingTags = modelTagsHandle.get(pi.pi.settings) || {};
			if (!Object.prototype.hasOwnProperty.call(existingTags, config.approvalRole)) {
				modelTagsHandle.override(pi.pi.settings, {
					...existingTags,
					[config.approvalRole]: {
						name: config.approvalRole.charAt(0).toUpperCase() + config.approvalRole.slice(1),
						color: "warning",
					},
				});
			}
		} catch (err) {
			pi.logger?.warn?.(`[omp-antigravity] could not register model tag "${config.approvalRole}": ${formatError(err)}`);
		}
	}

	function getConfiguredModelRoles() {
		try {
			return (modelRolesHandle && pi.pi?.settings ? modelRolesHandle.get(pi.pi.settings) : {}) || {};
		} catch {
			return {};
		}
	}

	function resolveCurrentApprovalTarget(ctx) {
		return resolveApprovalModel({
			models: ctx?.models,
			configuredRoles: getConfiguredModelRoles(),
			overrideSpec: approvalModelOverride,
			role: config.approvalRole,
			fallbackRole: config.approvalFallbackRole,
			blockedProvider: PROVIDER_ID,
		});
	}

	const getMainPi = (slotOrCtx = runtimeRegistry.getRuntime()) =>
		runtimeRegistry.getMainPi?.(slotOrCtx) ?? pi;

	function emitNotice(ctx, text, level = "info") {
		if (ctx?.hasUI) {
			ctx.ui.notify?.(text, level);
		}
		try {
			getMainPi(ctx ?? currentCtx).sendMessage?.(
				{
					customType: ENTRY_TYPE_TOOL_LOG,
					content: text,
					display: true,
					excludeFromContext: true,
				},
				{ deliverAs: "nextTurn" },
			);
		} catch {
			// Ignore if unavailable.
		}
	}
	async function promptPermission(req, ctxOverride) {
		const ctx = runtimeRegistry.resolvePermissionContext(ctxOverride ?? currentCtx);
		const options = Array.isArray(req?.options) ? req.options : [];
		if (options.length === 0) {
			return failClosedPermission(options);
		}

		const title = sanitizeDiagnostic(req?.toolCall?.title || req?.toolCall?.kind || "Antigravity tool request");
		const kind = req?.toolCall?.kind ? ` (${req.toolCall.kind})` : "";
		let escalationReason = "";

		if (approvalAgentEnabled && ctx?.models) {
			const target = resolveCurrentApprovalTarget(ctx);
			if (target) {
				try {
					if (ctx.hasUI) {
						ctx.ui.setWorkingMessage?.(
							`[agy] Reviewing permission via ${target.model.provider}/${target.model.id} (${target.source})…`,
						);
					}
					let apiKey;
					let headers;
					if (ctx.modelRegistry?.getApiKeyAndHeaders) {
						const auth = await ctx.modelRegistry.getApiKeyAndHeaders(target.model);
						apiKey = auth?.apiKey;
						headers = auth?.headers;
					} else if (ctx.modelRegistry?.getApiKey) {
						apiKey = await ctx.modelRegistry.getApiKey(target.model);
					}

					const recentContext = summarizeRecentBranch(ctx.sessionManager?.getBranch?.() || []);
					const review = await reviewPermissionWithModel({
						model: target.model,
						effort: target.effort,
						source: target.source,
						apiKey,
						headers,
						completeFn: completeSimple,
						req,
						cwd: resolve(ctx.cwd || process.cwd()),
						recentContext,
						timeoutMs: config.approvalTimeoutMs,
					});

					if (review.decision === "approve" || review.decision === "reject") {
						const mapped = mapDecisionToAcpOption(review.decision, options);
						if (mapped) {
							const tag = review.decision === "approve" ? "ALLOW_ONCE" : "REJECT_ONCE";
							emitNotice(
								ctx,
								`[agy approval · ${review.modelLabel} (${review.source})] ${tag} "${title}" — ${review.reason}`,
								review.decision === "approve" ? "info" : "warning",
							);
							return mapped;
						}
						escalationReason = `Reviewer chose ${review.decision}, but no single-use option was offered.`;
					} else {
						escalationReason = review.reason;
					}
					emitNotice(
						ctx,
						`[agy approval · ${review.modelLabel} (${review.source})] ESCALATE "${title}" — ${escalationReason}`,
						"warning",
					);
				} catch (err) {
					escalationReason = `Reviewer failed: ${formatError(err)}`;
					pi.logger?.warn?.(`[omp-antigravity] approval reviewer error: ${escalationReason}`);
				} finally {
					if (ctx.hasUI) {
						ctx.ui.setWorkingMessage?.(undefined);
					}
				}
			} else {
				escalationReason = "No non-agy OMP approval model available.";
			}
		}

		if (!ctx?.hasUI || !ctx.ui?.select) {
			return failClosedPermission(options);
		}
		const labels = options.map((o) => {
			const tag = o.kind ? ` [${o.kind}]` : "";
			return `${o.name || o.optionId}${tag}`;
		});
		const header = escalationReason
			? `Antigravity permission${kind}: ${title}\n(Reviewer escalated: ${escalationReason})`
			: `Antigravity permission${kind}: ${title}`;
		const picked = req?.signal
			? await ctx.ui.select(header, labels, { signal: req.signal })
			: await ctx.ui.select(header, labels);
		if (picked === undefined || picked === null) {
			return failClosedPermission(options);
		}
		const idx = typeof picked === "number" ? picked : labels.indexOf(picked);
		const chosen = idx >= 0 ? options[idx] : undefined;
		if (chosen?.optionId) {
			return { outcome: { outcome: "selected", optionId: chosen.optionId } };
		}
		return failClosedPermission(options);
	}

	const onProtocolError = (err, _info, ctxOverride) => {
		pi.logger?.warn?.(`[omp-antigravity] protocol error (${err.kind}): ${err.message}`);
		const uiCtx = runtimeRegistry.resolvePermissionContext(ctxOverride ?? currentCtx);
		if (uiCtx?.hasUI) {
			uiCtx.ui.notify?.(`Antigravity protocol warning: ${err.message}`, "warning");
		}
	};

	const initialRuntime = runtimeRegistry.registerFactory(factoryId, {
		config,
		onPermissionRequest: (req, ctxOverride) => promptPermission(req, ctxOverride),
		onProtocolError,
		spawnFn: options?.spawnFn,
		pi,
	});

	function getRuntimeSlot(ctx) {
		return runtimeRegistry.getRuntime(ctx) ?? initialRuntime;
	}

	function getActiveManager(ctx) {
		return runtimeRegistry.getManager({
			config,
			cwd: ctx?.cwd,
			ctx,
			onPermissionRequest: (req, ctxOverride) => promptPermission(req, ctxOverride),
			onProtocolError,
			spawnFn: options?.spawnFn,
		});
	}

	function persistBinding(ompSessionId, cwd, acpSessionId, runtime) {
		const rt = runtime ?? getRuntimeSlot(currentCtx);
		const key = AcpSessionManager.bindingKey(ompSessionId, cwd);
		rt.persistedBindings.set(key, acpSessionId);
		try {
			getMainPi(rt).appendEntry?.(ENTRY_TYPE_SESSION_MAP, {
				ompSessionId: ompSessionId || "ephemeral",
				cwd: resolve(cwd || process.cwd()),
				acpSessionId,
				mode: rt.desiredMode,
				updatedAt: Date.now(),
			});
		} catch {
			// Persistence is best-effort (e.g. --no-session mode).
		}
	}

	function restoreBindingsFromBranch(ctx, runtime) {
		const rt = runtime ?? getRuntimeSlot(ctx);
		rt.persistedBindings.clear();
		rt.syncedMainUserTurns?.clear?.();
		const branch = ctx?.sessionManager?.getBranch?.();
		if (!Array.isArray(branch)) return;
		for (const entry of branch) {
			if (entry?.type === "custom" && entry?.customType === ENTRY_TYPE_SESSION_MAP && entry?.data) {
				const d = entry.data;
				if (typeof d.ompSessionId === "string" && /:side:/.test(d.ompSessionId)) continue;
				if (d.acpSessionId && d.cwd) {
					const key = AcpSessionManager.bindingKey(d.ompSessionId, d.cwd);
					if (d.cleared) rt.persistedBindings.delete(key);
					else rt.persistedBindings.set(key, d.acpSessionId);
				}
				if (isValidMode(d.mode)) {
					rt.desiredMode = d.mode;
				}
			}
		}
	}

	function currentOmpSessionId(ctx = currentCtx) {
		return ctx?.sessionManager?.getSessionId?.() || ctx?.sessionId || "default";
	}

	async function resolveBoundSessionForCtx({
		ctx,
		runtime,
		ompSessionId,
		bindingCwd,
		modelId,
		effort,
		mode,
		messages,
	}) {
		const rt = runtime ?? getRuntimeSlot(ctx);
		const manager = getActiveManager(ctx);
		const resolvedCwd = resolve(bindingCwd || process.cwd());
		const bindingKey = AcpSessionManager.bindingKey(ompSessionId, resolvedCwd);
		const savedId = rt.persistedBindings.get(bindingKey);

		const { session, reused, resumed } = await manager.ensureBoundSession(ompSessionId, resolvedCwd, {
			model: modelId,
			effort,
			mode: mode ?? rt.desiredMode,
			resumeSessionId: savedId,
		});

		if (!reused) {
			persistBinding(ompSessionId, resolvedCwd, session.sessionId, rt);
		}

		const createdFresh = !reused && !resumed;
		if (
			createdFresh &&
			Array.isArray(messages) &&
			hasPriorNonAgyAssistant(messages) &&
			!rt.warnedSwitchSessions.has(session.sessionId)
		) {
			rt.warnedSwitchSessions.add(session.sessionId);
			if (!config.handoffContext || rt.skipNextHandoff.has(bindingKey)) {
				const notice = "Started a fresh Antigravity ACP session without prior Oh My Pi history.";
				const uiCtx = runtimeRegistry.resolvePermissionContext(ctx);
				if (uiCtx?.hasUI) {
					uiCtx.ui.notify?.(notice, "info");
				}
				try {
					getMainPi(rt).sendMessage?.(
						{
							customType: ENTRY_TYPE_TOOL_LOG,
							content: notice,
							display: true,
							excludeFromContext: true,
						},
						{ deliverAs: "nextTurn" },
					);
				} catch {
					// Ignore in non-interactive contexts.
				}
			}
		}

		return { session, reused, resumed: Boolean(resumed), manager, runtime: rt };
	}

	// -------------------------------------------------------------------------
	// 1. Lifecycle hooks
	// -------------------------------------------------------------------------

	pi.on("session_start", async (_event, ctx) => {
		currentCtx = ctx;
		const runtime = runtimeRegistry.activateSession(factoryId, ctx, pi);
		if (!isSubagentContext(ctx)) {
			restoreBindingsFromBranch(ctx, runtime);
			if (config.warning && ctx?.hasUI) {
				ctx.ui.notify?.(config.warning, "warning");
			}
		}
	});

	pi.on("session_switch", async (_event, ctx) => {
		if (isSubagentContext(ctx)) return;
		currentCtx = ctx;
		const runtime = runtimeRegistry.activateSession(factoryId, ctx, pi);
		restoreBindingsFromBranch(ctx, runtime);
	});

	pi.on("session_branch", async (_event, ctx) => {
		if (isSubagentContext(ctx)) return;
		currentCtx = ctx;
		const runtime = runtimeRegistry.activateSession(factoryId, ctx, pi);
		restoreBindingsFromBranch(ctx, runtime);
	});

	pi.on("session_tree", async (_event, ctx) => {
		if (isSubagentContext(ctx)) return;
		currentCtx = ctx;
		const runtime = runtimeRegistry.activateSession(factoryId, ctx, pi);
		restoreBindingsFromBranch(ctx, runtime);
	});

	pi.on("session_clear", async (_event, ctx) => {
		if (isSubagentContext(ctx)) return;
		currentCtx = ctx;
		const runtime = getRuntimeSlot(ctx);
		const sid = runtime.mainOmpSessionId || currentOmpSessionId(ctx);
		const cwd = ctx?.cwd || runtime.mainCwd || process.cwd();
		const bound = runtime.manager?.getBoundSession(sid, cwd);
		if (bound && runtime.manager) {
			await runtime.manager.closeSession(bound.sessionId).catch(() => {});
		}
		runtime.persistedBindings.delete(AcpSessionManager.bindingKey(sid, cwd));
		runtime.syncedMainUserTurns?.delete?.(AcpSessionManager.bindingKey(sid, cwd));
		getMainPi(runtime).appendEntry?.(ENTRY_TYPE_SESSION_MAP, {
			ompSessionId: sid,
			cwd: resolve(cwd),
			acpSessionId: "",
			cleared: true,
			updatedAt: Date.now(),
		});
	});

	pi.on("cache_warming_decision", (_event, ctx) => {
		// Never send dummy prewarm/replay turns to an external Antigravity agent session.
		if (ctx?.model?.provider === PROVIDER_ID) {
			return { action: "stop" };
		}
	});

	pi.on("session_before_compact", (event, ctx) => {
		// Antigravity owns its own context window and compaction natively; OMP must not
		// run its own LLM summarizer over Antigravity's turns or trigger compaction-retry replays.
		if (ctx?.model?.provider === PROVIDER_ID) {
			if (event?.customInstructions && ctx?.hasUI) {
				ctx.ui.notify?.(
					"Antigravity manages its own context natively; run /agy compact [focus] to compact the Antigravity ACP session directly.",
					"info",
				);
			}
			return { cancel: true };
		}
	});

	pi.on("session_compact", (_event, ctx) => {
		if (isSubagentContext(ctx)) return;
		const runtime = getRuntimeSlot(ctx);
		const sid = runtime.mainOmpSessionId || currentOmpSessionId(ctx);
		const cwd = ctx?.cwd || runtime.mainCwd || process.cwd();
		// OMP replaced pre-compaction turns with a compactionSummary, shrinking userTurnCount.
		// Reset the rewind baseline so the next agy/* turn preserves the bound ACP session
		// and hands off the compactionSummary instead of treating it as a rewind/edit.
		runtime.syncedMainUserTurns?.delete?.(AcpSessionManager.bindingKey(sid, cwd));
	});

	pi.on("input", async (event, ctx) => {
		if (isSubagentContext(ctx)) return;
		const runtime = getRuntimeSlot(ctx);
		const active = runtime.activeMainTurn;
		if (!active || !active.manager?.isTurnActive(active.sessionId)) return;
		if (ctx?.model?.provider && ctx.model.provider !== PROVIDER_ID) return;

		const text = typeof event?.text === "string" ? event.text.trim() : "";
		const images = Array.isArray(event?.images) ? event.images : [];
		if (!text && images.length === 0) return;
		if (shouldBypassSteeringInput(text)) return;

		const blocks = [];
		if (text) blocks.push({ type: "text", text });
		for (const img of images) {
			if (img && typeof img.data === "string" && typeof img.mimeType === "string") {
				blocks.push({ type: "image", data: img.data, mimeType: img.mimeType });
			}
		}
		if (blocks.length === 0) return;

		const steerRes = active.manager.steer(active.sessionId, blocks, {
			onError: (err) => {
				pi.logger?.warn?.(`[omp-antigravity] steer error: ${formatError(err)}`);
			},
		});
		if (!steerRes.sent) return;

		if (ctx?.hasUI) {
			ctx.ui.notify?.("Steered active Antigravity turn.", "info");
		}
		return { handled: true };
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		await runtimeRegistry.handleShutdown(factoryId, ctx ?? currentCtx);
		currentCtx = null;
	});

	// -------------------------------------------------------------------------
	// 2. Command-backed provider (`agy/<real-model-id>`)
	// -------------------------------------------------------------------------

	async function runProviderStream(stream, model, context, options) {
		const startedAt = Date.now();
		let ttft;
		const caller = runtimeRegistry.classifyStreamCaller(options?.sessionId);
		const runtime = caller.runtime ?? getRuntimeSlot(caller.callerCtx);
		const uiCtx = runtimeRegistry.resolvePermissionContext(caller.callerCtx);
		const partial = {
			role: "assistant",
			content: [],
			api: model.api || PROVIDER_API,
			provider: PROVIDER_ID,
			model: model.id,
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: startedAt,
		};

		let thoughtIdx = -1;
		let textIdx = -1;
		let activityIdx = -1;
		const activityFormatter = createInlineActivityFormatter();
		const mainTurnToken = !caller.isSubagent ? `agy-main-turn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` : null;

		const closeThoughtBlock = () => {
			if (thoughtIdx >= 0) {
				stream.push({
					type: "thinking_end",
					contentIndex: thoughtIdx,
					content: partial.content[thoughtIdx].thinking,
					partial,
				});
				thoughtIdx = -1;
			}
		};

		const closeProseBlock = () => {
			if (textIdx >= 0) {
				stream.push({
					type: "text_end",
					contentIndex: textIdx,
					content: partial.content[textIdx].text,
					partial,
				});
				textIdx = -1;
			}
		};

		const closeActivityBlock = () => {
			if (activityIdx >= 0) {
				stream.push({
					type: "text_end",
					contentIndex: activityIdx,
					content: partial.content[activityIdx].text,
					partial,
				});
				activityIdx = -1;
			}
		};

		const closeOpenBlocks = () => {
			closeThoughtBlock();
			closeProseBlock();
			closeActivityBlock();
		};

		const pushInlineActivity = (rendered) => {
			if (!rendered) return;
			closeThoughtBlock();
			closeProseBlock();
			if (activityIdx === -1) {
				activityIdx = partial.content.length;
				partial.content.push({ type: "text", text: "" });
				stream.push({ type: "text_start", contentIndex: activityIdx, partial });
				partial.content[activityIdx].text += rendered;
				stream.push({ type: "text_delta", contentIndex: activityIdx, delta: rendered, partial });
			} else {
				const delta = `\n${rendered}`;
				partial.content[activityIdx].text += delta;
				stream.push({ type: "text_delta", contentIndex: activityIdx, delta, partial });
			}
		};

		try {
			if (process.env.OMP_ANTIGRAVITY_NESTED === "1") {
				throw new AcpError("Recursive Antigravity session blocked (OMP_ANTIGRAVITY_NESTED=1).", {
					kind: "recursion_blocked",
				});
			}
			if (options?.maxTokens === 0) {
				throw new AcpError("Antigravity ACP provider does not support zero-token prewarm probes.", {
					kind: "unsupported",
				});
			}

			const rawSessionId = options?.sessionId || "";
			const mainSessionId = runtimeRegistry.getMainSessionId(caller.callerCtx) || runtime.mainOmpSessionId;
			if (isEphemeralSideSession(rawSessionId, mainSessionId, options, runtimeRegistry)) {
				// Skip OMP ephemeral side turns (e.g. composer next-message prediction,
				// /btw, utility probes) without spawning a new ACP worker or notifying chat.
				partial.stopReason = "aborted";
				partial.duration = Date.now() - startedAt;
				partial.errorMessage = "Skipped ephemeral side turn for agy ACP provider.";
				stream.push({ type: "error", reason: "aborted", error: partial });
				return;
			}

			const promptBlocks = extractLatestUserPromptBlocks(context?.messages);
			if (promptBlocks.length === 0) {
				throw new AcpError("No user prompt content to send to Antigravity.", { kind: "invalid_params" });
			}

			const ompSessionId = caller.ompSessionId;
			const bindingCwd = resolve(caller.bindingCwd || options?.cwd || caller.callerCwd || process.cwd());
			const actualCwd = resolve(options?.cwd || caller.callerCwd || bindingCwd);
			const modelId = stripProviderPrefix(model.id);
			const effort =
				options?.disableReasoning || options?.reasoning === "off" ? undefined : options?.reasoning;

			const bindingKey = AcpSessionManager.bindingKey(ompSessionId, bindingCwd);
			const userTurnCount = countUserMessages(context?.messages);
			let rewound = false;
			if (!caller.isSubagent && userTurnCount > 0) {
				const lastSynced = runtime.syncedMainUserTurns?.get(bindingKey) ?? 0;
				const compactedSinceLastAgy = hasCompactionSummarySinceLastAgy(context?.messages, PROVIDER_ID);
				if (lastSynced > 0 && userTurnCount <= lastSynced && !compactedSinceLastAgy) {
					rewound = true;
					const staleBound = runtime.manager?.getBoundSession(ompSessionId, bindingCwd);
					if (staleBound && runtime.manager) {
						await runtime.manager.closeSession(staleBound.sessionId).catch(() => {});
					}
					runtime.persistedBindings.delete(bindingKey);
					runtime.syncedMainUserTurns.delete(bindingKey);
					emitNotice(
						uiCtx,
						"Detected OMP rewind/edit; started a fresh Antigravity ACP session for the current branch.",
						"info",
					);
				}
			}

			stream.push({ type: "start", partial });

			const { session, reused, resumed, manager } = await resolveBoundSessionForCtx({
				ctx: caller.callerCtx,
				runtime,
				ompSessionId,
				bindingCwd,
				modelId,
				effort,
				mode: runtime.desiredMode,
				messages: context?.messages,
			});

			const shouldSkipHandoff = runtime.skipNextHandoff.delete(bindingKey);
			const sessionLogPath = resolveSessionLogPath(caller.isSubagent ? runtime.mainCtx : caller.callerCtx, runtime);
			let handoff = null;
			if (config.handoffContext && !shouldSkipHandoff) {
				handoff = buildHandoffPrefix(context?.messages, {
					providerId: PROVIDER_ID,
					maxChars: config.maxHandoffChars,
					maxMessages: config.maxHandoffMessages,
					includeAllPrior: rewound,
					treatPartialAgyAsSynced: (reused || resumed) && !rewound,
					sessionLogPath,
				});
				if (handoff) {
					const note = rewound
						? `Included ${handoff.includedCount} prior OMP message(s) from the rewound branch${handoff.omittedCount ? ` (${handoff.omittedCount} older omitted)` : ""} as a handoff prefix.`
						: `Included ${handoff.includedCount} prior OMP message(s) since the last Antigravity turn${handoff.omittedCount ? ` (${handoff.omittedCount} older omitted)` : ""} as a handoff prefix.`;
					if (uiCtx?.hasUI) {
						uiCtx.ui.notify?.(note, "info");
					}
					try {
						getMainPi(runtime).sendMessage?.(
							{
								customType: ENTRY_TYPE_TOOL_LOG,
								content: note,
								display: true,
								excludeFromContext: true,
							},
							{ deliverAs: "nextTurn" },
						);
					} catch {
						// Ignore in non-interactive contexts.
					}
				}
			}

			let outgoingBlocks = promptBlocks;
			if (caller.isSubagent && isInitialSubagentTaskPrompt(context?.messages, PROVIDER_ID)) {
				const textParts = promptBlocks.filter((b) => b.type === "text").map((b) => b.text);
				const nonTextBlocks = promptBlocks.filter((b) => b.type !== "text");
				const wrappedText = buildNativeSubagentDelegationPrompt({
					task: textParts.join("\n\n").trim() || "(See attached content)",
					agentName: caller.callerCtx?.agent?.name,
					handoffText: handoff?.text,
					cwd: actualCwd,
					sessionLogPath,
				});
				outgoingBlocks = [{ type: "text", text: wrappedText }, ...nonTextBlocks];
			} else if (handoff) {
				outgoingBlocks = [{ type: "text", text: handoff.text }, ...promptBlocks];
			}

			const result = await manager.prompt(session.sessionId, outgoingBlocks, {
				signal: options?.signal,
				model: modelId,
				effort,
				mode: runtime.desiredMode,
				onQueued: ({ position }) => {
					if (uiCtx?.hasUI && !runtime.activeMainTurn) {
						uiCtx.ui.setWorkingMessage?.(`⋯ [agy] Queued behind active Antigravity turn (position #${position})…`);
					}
				},
				onTurnStart: () => {
					if (mainTurnToken) {
						runtime.activeMainTurn = {
							token: mainTurnToken,
							sessionId: session.sessionId,
							ompSessionId,
							cwd: bindingCwd,
							manager,
						};
					}
				},
				onPermissionRequest: (req) =>
					promptPermission(req, runtimeRegistry.resolvePermissionContext(caller.callerCtx)),
				onUpdate: (u) => {
					if (ttft === undefined && (u.type === "text_delta" || u.type === "thought_delta")) {
						ttft = Date.now() - startedAt;
					}
					if (u.type === "thought_delta" && !options?.hideThinkingSummary) {
						closeProseBlock();
						closeActivityBlock();
						if (thoughtIdx === -1) {
							thoughtIdx = partial.content.length;
							partial.content.push({ type: "thinking", thinking: "" });
							stream.push({ type: "thinking_start", contentIndex: thoughtIdx, partial });
						}
						partial.content[thoughtIdx].thinking += u.text;
						stream.push({ type: "thinking_delta", contentIndex: thoughtIdx, delta: u.text, partial });
					} else if (u.type === "text_delta") {
						closeThoughtBlock();
						closeActivityBlock();
						if (textIdx === -1) {
							textIdx = partial.content.length;
							partial.content.push({ type: "text", text: "" });
							stream.push({ type: "text_start", contentIndex: textIdx, partial });
						}
						partial.content[textIdx].text += u.text;
						stream.push({ type: "text_delta", contentIndex: textIdx, delta: u.text, partial });
					} else if (u.type === "plan") {
						pushInlineActivity(activityFormatter.formatPlanEvent(u.entries));
					} else if (u.type === "tool_call_start" || u.type === "tool_call_update") {
						pushInlineActivity(activityFormatter.formatToolEvent(u.toolCall));
						if (uiCtx?.hasUI) {
							uiCtx.ui.setWorkingMessage?.(formatToolCallSummary(u.toolCall));
						}
					} else if (u.type === "usage") {
						partial.usage = mapAcpUsage(u.usage, { contextTokens: u.contextTokens });
					} else if (u.type === "compaction") {
						pushInlineActivity(activityFormatter.formatCompactionEvent(u));
						if (uiCtx?.hasUI) {
							uiCtx.ui.notify?.(
								`Antigravity compacted native context (${formatCompactTokens(u.beforeTokens)} → ${formatCompactTokens(u.afterTokens)}).`,
								"info",
							);
						}
					} else if (u.type === "steered") {
						pushInlineActivity(activityFormatter.formatSteerEvent(u.text));
					}
				},
			});

			closeOpenBlocks();
			if (uiCtx?.hasUI) {
				uiCtx.ui.setWorkingMessage?.(undefined);
			}
			if (!caller.isSubagent && userTurnCount > 0) {
				runtime.syncedMainUserTurns?.set(bindingKey, userTurnCount);
			}

			partial.usage = mapAcpUsage(result.usage, { contextTokens: result.contextTokens });
			partial.duration = Date.now() - startedAt;
			if (ttft !== undefined) partial.ttft = ttft;

			const stopReason = result.stopReason === "max_tokens" ? "length" : "stop";
			partial.stopReason = stopReason;
			stream.push({ type: "done", reason: stopReason, message: partial });
		} catch (err) {
			closeOpenBlocks();
			if (uiCtx?.hasUI) {
				uiCtx.ui.setWorkingMessage?.(undefined);
			}
			const isAborted = err?.kind === "cancelled" || options?.signal?.aborted;
			const reason = isAborted ? "aborted" : "error";
			partial.stopReason = reason;
			partial.duration = Date.now() - startedAt;
			partial.errorMessage = formatError(err);
			stream.push({ type: "error", reason, error: partial });
		} finally {
			if (mainTurnToken && runtime.activeMainTurn?.token === mainTurnToken) {
				runtime.activeMainTurn = null;
			}
			stream.end();
		}
	}

	function registerAgyProvider(groupedModels) {
		pi.registerProvider(PROVIDER_ID, {
			// Required metadata by OMP's command-backed provider contract; never dialed over HTTP.
			baseUrl: "https://antigravity-acp.invalid/",
			// Auth is owned exclusively by the unmodified local `agy` CLI subprocess.
			apiKey: "managed-by-agy-cli",
			api: PROVIDER_API,
			models: toOmpProviderModels(groupedModels),
			streamSimple(model, context, options) {
				const stream = new AssistantMessageEventStream();
				void runProviderStream(stream, model, context, options);
				return stream;
			},
			async fetchDynamicModels() {
				try {
					const grouped = await fetchAgyModelsCli(config, { timeoutMs: 12_000 });
					if (grouped.length > 0) saveCachedModels(grouped);
					return toOmpProviderModels(grouped);
				} catch (err) {
					pi.logger?.warn?.(`[omp-antigravity] model discovery failed: ${formatError(err)}`);
					return [];
				}
			},
			usage: {
				id: PROVIDER_ID,
				cacheVersion: 4,
				onDemandOnly: true,
				minRefreshIntervalMs: 60_000,
				async fetchUsage() {
					try {
						const parsed = await fetchAgyUsageCli(config, { timeoutMs: 15_000 });
						return toOmpUsageReport(parsed);
					} catch (err) {
						pi.logger?.warn?.(`[omp-antigravity] usage fetch failed: ${formatError(err)}`);
						return null;
					}
				},
			},
		});
	}

	let initialGrouped = loadCachedModels()?.models ?? null;
	if (!initialGrouped) {
		try {
			initialGrouped = await fetchAgyModelsCli(config, { timeoutMs: 8_000 });
			if (initialGrouped.length > 0) saveCachedModels(initialGrouped);
		} catch (err) {
			pi.logger?.warn?.(`[omp-antigravity] initial model discovery skipped: ${formatError(err)}`);
			initialGrouped = loadCachedModels({ allowStale: true })?.models ?? [];
		}
	}
	registerAgyProvider(initialGrouped);

	// -------------------------------------------------------------------------
	// 3. Delegation helpers & tools (with ctx.startAgent integration)
	// -------------------------------------------------------------------------

	async function executeDelegatedTurn({
		session,
		prompt,
		model,
		effort,
		mode,
		signal,
		onUpdate,
		ctx,
		agentRun,
		extraHeaderMeta,
	}) {
		const uiCtx = runtimeRegistry.resolvePermissionContext(ctx);
		const activityFormatter = createInlineActivityFormatter();
		const manager = getActiveManager(ctx);
		const lines = [];
		const activityLog = [];
		let result;
		try {
			result = await manager.prompt(session.sessionId, [{ type: "text", text: prompt }], {
				signal,
				model,
				effort,
				mode,
				onQueued: ({ position }) => {
					const msg = `⋯ [agy] Queued behind active Antigravity turn (position #${position})…`;
					agentRun?.setActivity?.(msg);
					onUpdate?.({
						content: [{ type: "text", text: msg }],
						details: { sessionId: session.sessionId, phase: "queued", position },
					});
				},
				onPermissionRequest: (req) => promptPermission(req, uiCtx),
				onUpdate: (u) => {
					if (u.type === "plan") {
						const rendered = activityFormatter.formatPlanEvent(u.entries);
						if (rendered) {
							activityLog.push(rendered);
							onUpdate?.({
								content: [{ type: "text", text: activityLog.slice(-12).join("\n") }],
								details: { sessionId: session.sessionId, phase: "plan", plan: u.entries },
							});
						}
					} else if (u.type === "tool_call_start" || u.type === "tool_call_update") {
						const rendered = activityFormatter.formatToolEvent(u.toolCall);
						const line = formatToolCallSummary(u.toolCall);
						agentRun?.setActivity?.(line);
						if (rendered) {
							activityLog.push(rendered);
							onUpdate?.({
								content: [{ type: "text", text: activityLog.slice(-12).join("\n") }],
								details: { sessionId: session.sessionId, phase: "tool", toolCall: u.toolCall },
							});
						}
					} else if (u.type === "compaction") {
						const rendered = activityFormatter.formatCompactionEvent(u);
						if (rendered) {
							activityLog.push(rendered);
							onUpdate?.({
								content: [{ type: "text", text: activityLog.slice(-12).join("\n") }],
								details: { sessionId: session.sessionId, phase: "compaction", ...u },
							});
						}
					} else if (u.type === "text_delta") {
						lines.push(u.text);
						if (lines.length % 8 === 1) {
							onUpdate?.({
								content: [{ type: "text", text: lines.join("").slice(-1500) }],
								details: { sessionId: session.sessionId, phase: "streaming" },
							});
						}
					}
				},
			});
		} finally {
			// Nothing pinned above editor; delegated updates stay inside OMP's tool card in the session log.
		}

		if (agentRun?.append) {
			const now = Date.now();
			for (const tc of result.toolCalls) {
				const diff = formatToolCallDiffs(tc);
				agentRun.append({
					role: "toolResult",
					toolCallId: tc.toolCallId,
					toolName: tc.title || tc.kind || "agy_tool",
					content: [{ type: "text", text: [formatToolCallSummary(tc), diff].filter(Boolean).join("\n") }],
					isError: tc.status === "failed",
					timestamp: now,
				});
			}
			agentRun.append({
				role: "assistant",
				content: [{ type: "text", text: result.text || "(no assistant text)" }],
				api: PROVIDER_API,
				provider: PROVIDER_ID,
				model: session.model,
				usage: mapAcpUsage(result.usage, { contextTokens: result.contextTokens }),
				stopReason: result.stopReason === "max_tokens" ? "length" : "stop",
				timestamp: now,
			});
		}

		const header = [
			`[Antigravity ACP session ${session.sessionId}]`,
			`model=${session.model}${session.thoughtLevel ? ` effort=${session.thoughtLevel}` : ""} mode=${session.mode} tools=${result.toolCalls.length}${extraHeaderMeta ? ` ${extraHeaderMeta}` : ""}`,
		].join(" ");
		const toolTrace = result.toolCalls.map((tc) => formatToolCallSummary(tc)).join("\n");
		const combinedText = [header, toolTrace ? `\nTool activity:\n${toolTrace}` : "", `\n${result.text.trim()}`]
			.filter(Boolean)
			.join("\n");

		return {
			text: combinedText,
			result,
		};
	}

	pi.registerTool({
		name: "antigravity_start",
		label: "Antigravity Start",
		description:
			"Run a scoped delegated task in the bound Google Antigravity ACP session by default (or a fresh isolated session with isolated: true).",
		loadMode: "discoverable",
		approval: "exec",
		parameters: pi.zod.object({
			prompt: pi.zod.string().describe("Complete scoped task prompt for Antigravity."),
			model: pi.zod.string().optional().describe("Real Antigravity model ID (e.g. gemini-4-neon, claude-opus-5-5)."),
			effort: pi.zod.enum(["low", "medium", "high", "xhigh", "max"]).optional().describe("Thinking level if supported by the model."),
			mode: pi.zod.enum(["default", "plan", "accept-edits", "auto"]).optional().describe("ACP execution/permission mode (default: default)."),
			cwd: pi.zod.string().optional().describe("Working directory for the Antigravity session (defaults to current workspace)."),
			isolated: pi.zod
				.boolean()
				.optional()
				.describe("Start a fresh unbound ACP session instead of reusing the active bound Antigravity session (default: false)."),
			name: pi.zod.string().optional().describe("Optional display label for OMP Agent Hub when running in the background."),
			wait: pi.zod.boolean().optional().describe("Wait for the turn to complete (default true). Set false to run asynchronously via OMP Agent Hub."),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			currentCtx = ctx;
			ensureNotNested(config, ctx);
			const runtime = getRuntimeSlot(ctx);
			const manager = getActiveManager(ctx);
			const cwd = resolve(params.cwd || ctx?.cwd || process.cwd());
			const modelId = params.model ? stripProviderPrefix(params.model) : undefined;
			const mode = params.mode ?? runtime.desiredMode ?? config.defaultMode;
			const isolated = Boolean(params.isolated);
			const wait = params.wait !== false;

			let session;
			let reused = false;
			if (isolated) {
				session = await manager.createSession({ cwd, model: modelId, effort: params.effort, mode });
			} else {
				const bindingTarget = runtimeRegistry.resolveBindingTarget(ctx, undefined, cwd);
				const resolved = await resolveBoundSessionForCtx({
					ctx,
					runtime,
					ompSessionId: bindingTarget.ompSessionId,
					bindingCwd: bindingTarget.bindingCwd,
					modelId,
					effort: params.effort,
					mode,
				});
				session = resolved.session;
				reused = resolved.reused;
			}

			if (!wait && typeof ctx?.startAgent === "function") {
				const started = await ctx.startAgent(
					{
						name: params.name || `Agy-${session.sessionId.slice(0, 8)}`,
						agent: "agy-external",
						description: params.prompt.slice(0, 100),
						task: params.prompt,
						model: `${PROVIDER_ID}/${session.model}`,
						async onFollowUp(message, turn) {
							const out = await executeDelegatedTurn({
								session,
								prompt: message.text,
								signal: turn.signal,
								ctx,
								agentRun: turn,
							});
							return out.text;
						},
					},
					async (turn) => {
						const out = await executeDelegatedTurn({
							session,
							prompt: params.prompt,
							model: modelId,
							effort: params.effort,
							mode: params.mode,
							signal: turn.signal,
							ctx,
							agentRun: turn,
						});
						return out.text;
					},
				);
				runtime.externalAgents.set(started.id, {
					agentId: started.id,
					jobId: started.jobId,
					sessionId: session.sessionId,
					close: started.close,
				});
				return {
					content: [
						{
							type: "text",
							text: `Started external Antigravity agent "${started.id}" (job ${started.jobId}, ACP session ${session.sessionId}, ${reused ? "reused bound" : isolated ? "isolated" : "bound"}, model ${session.model}). Use wait, Agent Hub, or antigravity_prompt / antigravity_cancel.`,
						},
					],
					details: {
						sessionId: session.sessionId,
						agentId: started.id,
						jobId: started.jobId,
						reused,
						isolated,
						model: session.model,
						mode: session.mode,
					},
				};
			}

			const out = await executeDelegatedTurn({
				session,
				prompt: params.prompt,
				model: modelId,
				effort: params.effort,
				mode: params.mode,
				signal,
				onUpdate,
				ctx,
				extraHeaderMeta: `reused=${reused} isolated=${isolated}`,
			});
			return {
				content: [{ type: "text", text: out.text }],
				details: {
					sessionId: session.sessionId,
					reused,
					isolated,
					model: session.model,
					effort: session.thoughtLevel,
					mode: session.mode,
					stopReason: out.result.stopReason,
					toolCalls: out.result.toolCalls.length,
					usage: out.result.usage,
				},
			};
		},
	});

	pi.registerTool({
		name: "antigravity_prompt",
		label: "Antigravity Prompt",
		description:
			"Send a prompt to the active bound Antigravity ACP session by default, a specific loaded sessionId, or a fresh isolated session.",
		loadMode: "discoverable",
		approval: "exec",
		parameters: pi.zod.object({
			sessionId: pi.zod
				.string()
				.optional()
				.describe("Existing ACP session ID (omit to reuse the active bound session; cannot be combined with isolated: true)."),
			prompt: pi.zod.string().describe("Follow-up or scoped prompt."),
			model: pi.zod.string().optional().describe("Optional new model ID."),
			effort: pi.zod.enum(["low", "medium", "high", "xhigh", "max"]).optional().describe("Optional thinking level."),
			mode: pi.zod.enum(["default", "plan", "accept-edits", "auto"]).optional().describe("Optional execution mode."),
			isolated: pi.zod
				.boolean()
				.optional()
				.describe("Start a fresh unbound ACP session instead of reusing the active bound session (default: false)."),
			cwd: pi.zod
				.string()
				.optional()
				.describe("Working directory when resolving or creating a session (ignored if explicit sessionId is supplied)."),
			delegate: pi.zod
				.boolean()
				.optional()
				.describe("Wrap the prompt to execute inside a native Antigravity subagent so parent ACP context stays clean."),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			currentCtx = ctx;
			ensureNotNested(config, ctx);
			const runtime = getRuntimeSlot(ctx);
			const manager = getActiveManager(ctx);
			const targetMode = resolveTargetSessionMode({
				sessionId: params.sessionId,
				isolated: params.isolated,
			});
			const modelId = params.model ? stripProviderPrefix(params.model) : undefined;
			const isolated = targetMode.mode === "isolated";

			let session;
			let reused = false;
			let effectiveCwd;

			if (targetMode.mode === "explicit") {
				session = manager.getSession(targetMode.sessionId);
				if (!session) {
					throw new AcpError(
						`ACP session "${targetMode.sessionId}" is not loaded. Call antigravity_resume first.`,
						{ kind: "session_not_found" },
					);
				}
				reused = true;
				effectiveCwd = session.cwd;
			} else if (targetMode.mode === "isolated") {
				effectiveCwd = resolve(params.cwd || ctx?.cwd || process.cwd());
				session = await manager.createSession({
					cwd: effectiveCwd,
					model: modelId,
					effort: params.effort,
					mode: params.mode ?? runtime.desiredMode ?? config.defaultMode,
				});
				reused = false;
			} else {
				const requestedCwd = resolve(params.cwd || ctx?.cwd || process.cwd());
				const bindingTarget = runtimeRegistry.resolveBindingTarget(ctx, undefined, requestedCwd);
				const resolved = await resolveBoundSessionForCtx({
					ctx,
					runtime,
					ompSessionId: bindingTarget.ompSessionId,
					bindingCwd: bindingTarget.bindingCwd,
					modelId,
					effort: params.effort,
					mode: params.mode ?? runtime.desiredMode ?? config.defaultMode,
				});
				session = resolved.session;
				reused = resolved.reused;
				effectiveCwd = bindingTarget.actualCwd;
			}

			const outgoingPrompt =
				params.delegate === true
					? buildNativeSubagentDelegationPrompt({
							task: params.prompt,
							agentName: ctx?.agent?.name,
							cwd: effectiveCwd,
							sessionLogPath: resolveSessionLogPath(ctx, runtime),
						})
					: params.prompt;

			const out = await executeDelegatedTurn({
				session,
				prompt: outgoingPrompt,
				model: modelId,
				effort: params.effort,
				mode: params.mode,
				signal,
				onUpdate,
				ctx,
			});
			return {
				content: [{ type: "text", text: out.text }],
				details: {
					sessionId: session.sessionId,
					reused,
					isolated,
					model: session.model,
					effort: session.thoughtLevel,
					mode: session.mode,
					stopReason: out.result.stopReason,
					toolCalls: out.result.toolCalls.length,
					usage: out.result.usage,
				},
			};
		},
	});

	pi.registerTool({
		name: "antigravity_delegate_tasks",
		label: "Antigravity Delegate Tasks",
		description:
			"Delegate multiple scoped tasks to parallel (or sequential) native Antigravity subagents within the shared bound ACP session (or an isolated/explicit session).",
		loadMode: "discoverable",
		approval: "exec",
		parameters: pi.zod.object({
			tasks: pi.zod
				.array(
					pi.zod.object({
						task: pi.zod.string().min(1).describe("Scoped task instruction for a native Antigravity subagent."),
						id: pi.zod.string().optional().describe("Caller-defined task identifier (defaults to T1, T2, ...)."),
						name: pi.zod.string().optional().describe("Display role/title for the Antigravity native subagent."),
						context: pi.zod.string().optional().describe("Task-specific context or file hints."),
					}),
				)
				.min(1)
				.describe("Non-empty array of scoped tasks to fan out to native Antigravity subagents."),
			cwd: pi.zod
				.string()
				.optional()
				.describe("Workspace directory (defaults to current cwd; ignored if explicit sessionId is supplied)."),
			model: pi.zod.string().optional().describe("Real Antigravity model ID."),
			effort: pi.zod.enum(["low", "medium", "high", "xhigh", "max"]).optional().describe("Thinking level if supported by the model."),
			mode: pi.zod.enum(["default", "plan", "accept-edits", "auto"]).optional().describe("ACP execution/permission mode."),
			sessionId: pi.zod
				.string()
				.optional()
				.describe("Explicit loaded ACP session ID (cannot be combined with isolated: true)."),
			isolated: pi.zod
				.boolean()
				.optional()
				.describe("Start a fresh unbound ACP session instead of reusing the bound session (default: false)."),
			strategy: pi.zod
				.enum(["parallel", "sequential"])
				.optional()
				.describe("Fan-out execution strategy hint for Antigravity native subagents (default: parallel)."),
			name: pi.zod.string().optional().describe("Optional display label for OMP Agent Hub when running asynchronously (wait: false)."),
			wait: pi.zod.boolean().optional().describe("Wait for all delegated tasks to complete (default true). Set false to run asynchronously via OMP Agent Hub."),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			currentCtx = ctx;
			ensureNotNested(config, ctx);
			const runtime = getRuntimeSlot(ctx);
			const manager = getActiveManager(ctx);
			const targetMode = resolveTargetSessionMode({
				sessionId: params.sessionId,
				isolated: params.isolated,
			});
			const strategy = params.strategy ?? "parallel";
			const requestedCwd = resolve(params.cwd || ctx?.cwd || process.cwd());
			// Validate task items upfront before creating or resuming any ACP session.
			buildMultiTaskDelegationPrompt({ tasks: params.tasks, cwd: requestedCwd, strategy });

			const modelId = params.model ? stripProviderPrefix(params.model) : undefined;
			const isolated = targetMode.mode === "isolated";
			const wait = params.wait !== false;

			let session;
			let reused = false;
			let effectiveCwd = requestedCwd;

			if (targetMode.mode === "explicit") {
				session = manager.getSession(targetMode.sessionId);
				if (!session) {
					throw new AcpError(
						`ACP session "${targetMode.sessionId}" is not loaded. Call antigravity_resume first.`,
						{ kind: "session_not_found" },
					);
				}
				reused = true;
				effectiveCwd = session.cwd;
			} else if (targetMode.mode === "isolated") {
				session = await manager.createSession({
					cwd: requestedCwd,
					model: modelId,
					effort: params.effort,
					mode: params.mode ?? runtime.desiredMode ?? config.defaultMode,
				});
				reused = false;
			} else {
				const bindingTarget = runtimeRegistry.resolveBindingTarget(ctx, undefined, requestedCwd);
				const resolved = await resolveBoundSessionForCtx({
					ctx,
					runtime,
					ompSessionId: bindingTarget.ompSessionId,
					bindingCwd: bindingTarget.bindingCwd,
					modelId,
					effort: params.effort,
					mode: params.mode ?? runtime.desiredMode ?? config.defaultMode,
				});
				session = resolved.session;
				reused = resolved.reused;
				effectiveCwd = bindingTarget.actualCwd;
			}

			const { prompt, taskIds } = buildMultiTaskDelegationPrompt({
				tasks: params.tasks,
				cwd: effectiveCwd,
				strategy,
				sessionLogPath: resolveSessionLogPath(ctx, runtime),
			});

			if (!wait && typeof ctx?.startAgent === "function") {
				const started = await ctx.startAgent(
					{
						name: params.name || `Agy-Multi-${session.sessionId.slice(0, 8)}`,
						agent: "agy-external",
						description: `Delegate ${params.tasks.length} task(s): ${taskIds.join(", ")}`,
						task: prompt,
						model: `${PROVIDER_ID}/${session.model}`,
						async onFollowUp(message, turn) {
							const out = await executeDelegatedTurn({
								session,
								prompt: message.text,
								signal: turn.signal,
								ctx,
								agentRun: turn,
							});
							return out.text;
						},
					},
					async (turn) => {
						const out = await executeDelegatedTurn({
							session,
							prompt,
							model: modelId,
							effort: params.effort,
							mode: params.mode,
							signal: turn.signal,
							ctx,
							agentRun: turn,
						});
						return out.text;
					},
				);
				runtime.externalAgents.set(started.id, {
					agentId: started.id,
					jobId: started.jobId,
					sessionId: session.sessionId,
					close: started.close,
				});
				return {
					content: [
						{
							type: "text",
							text: `Started external Antigravity multi-task agent "${started.id}" (job ${started.jobId}, ACP session ${session.sessionId}, tasks=${taskIds.join(", ")}, model ${session.model}).`,
						},
					],
					details: {
						agentId: started.id,
						jobId: started.jobId,
						sessionId: session.sessionId,
						reused,
						isolated,
						taskCount: params.tasks.length,
						taskIds,
						model: session.model,
						mode: session.mode,
					},
				};
			}

			const out = await executeDelegatedTurn({
				session,
				prompt,
				model: modelId,
				effort: params.effort,
				mode: params.mode,
				signal,
				onUpdate,
				ctx,
			});
			return {
				content: [{ type: "text", text: out.text }],
				details: {
					sessionId: session.sessionId,
					reused,
					isolated,
					taskCount: params.tasks.length,
					taskIds,
					model: session.model,
					effort: session.thoughtLevel,
					mode: session.mode,
					stopReason: out.result.stopReason,
					toolCalls: out.result.toolCalls.length,
					usage: out.result.usage,
				},
			};
		},
	});

	pi.registerTool({
		name: "antigravity_status",
		label: "Antigravity Status",
		description: "Inspect Antigravity ACP subprocess status, active delegated sessions, and optionally saved CLI sessions.",
		loadMode: "discoverable",
		approval: "read",
		parameters: pi.zod.object({
			includeSaved: pi.zod.boolean().optional().describe("Also list saved Antigravity CLI sessions via session/list."),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			currentCtx = ctx;
			const runtime = getRuntimeSlot(ctx);
			const manager = params.includeSaved ? getActiveManager(ctx) : runtime.manager;
			const status = manager
				? manager.getStatus()
				: { connected: false, sessions: [], activeTurns: 0, queuedTurns: 0 };
			const managed = status.sessions;
			let saved = [];
			if (params.includeSaved && manager) {
				saved = await manager.listServerSessions({ cwd: ctx?.cwd });
			}
			const lines = [
				`Connected: ${status.connected}`,
				`Server: ${manager?.agentInfo ? `${manager.agentInfo.name} ${manager.agentInfo.version}` : "not started"}`,
				`Active turns: ${status.activeTurns}/${config.maxConcurrentTurns}`,
				`Queued turns: ${status.queuedTurns}`,
				`Default mode: ${runtime.desiredMode} · disableTelemetry: ${config.disableTelemetry} · sandbox: ${config.sandbox}`,
				`Managed sessions (${managed.length}):`,
				...managed.map(
					(s) =>
						`  - ${s.sessionId} · ${s.model}${s.thoughtLevel ? ` (${s.thoughtLevel})` : ""} · mode=${s.mode} · turns=${s.turnCount}${s.busy ? " [BUSY]" : ""}`,
				),
			];
			if (params.includeSaved) {
				lines.push(`Saved CLI sessions (${saved.length}):`);
				for (const s of saved.slice(0, 20)) {
					lines.push(`  - ${s.sessionId || s.id} · ${s.title || "Untitled"}`);
				}
			}
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: {
					connected: status.connected,
					activeTurns: status.activeTurns,
					queuedTurns: status.queuedTurns,
					managed,
					saved,
				},
			};
		},
	});

	pi.registerTool({
		name: "antigravity_cancel",
		label: "Antigravity Cancel",
		description: "Cancel an in-flight turn in an Antigravity ACP session and optionally close the session.",
		loadMode: "discoverable",
		approval: "exec",
		parameters: pi.zod.object({
			sessionId: pi.zod.string().describe("ACP session ID to cancel."),
			close: pi.zod.boolean().optional().describe("Also close the ACP session after cancelling."),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntimeSlot(ctx);
			const manager = getActiveManager(ctx);
			const sent = manager.cancel(params.sessionId);
			if (params.close) {
				for (const [key, handle] of runtime.externalAgents.entries()) {
					if (handle?.sessionId === params.sessionId || key === params.sessionId) {
						await handle?.close?.().catch(() => {});
						runtime.externalAgents.delete(key);
					}
				}
				await manager.closeSession(params.sessionId);
			}
			return {
				content: [
					{
						type: "text",
						text: `${sent ? "Cancelled" : "No active subprocess to cancel for"} session ${params.sessionId}${params.close ? " and closed it." : "."}`,
					},
				],
				details: { sessionId: params.sessionId, cancelled: sent, closed: Boolean(params.close) },
			};
		},
	});

	pi.registerTool({
		name: "antigravity_resume",
		label: "Antigravity Resume",
		description: "Resume a previously saved Antigravity CLI session by ID so follow-up prompts can continue it.",
		loadMode: "discoverable",
		approval: "exec",
		parameters: pi.zod.object({
			sessionId: pi.zod.string().describe("Saved Antigravity CLI session ID."),
			cwd: pi.zod.string().optional().describe("Working directory for the resumed session."),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			currentCtx = ctx;
			ensureNotNested(config, ctx);
			const manager = getActiveManager(ctx);
			const session = await manager.resumeSession(params.sessionId, { cwd: params.cwd || ctx?.cwd });
			return {
				content: [
					{
						type: "text",
						text: `Resumed Antigravity session ${session.sessionId} (model=${session.model}, effort=${session.thoughtLevel || "default"}, mode=${session.mode}).`,
					},
				],
				details: { sessionId: session.sessionId, model: session.model, effort: session.thoughtLevel, mode: session.mode },
			};
		},
	});

	pi.registerTool({
		name: "antigravity_usage",
		label: "Antigravity Usage",
		description:
			"Show native Antigravity quota usage (separate Gemini and Claude/GPT shared pools and reset windows) via `agy usage --json`.",
		loadMode: "discoverable",
		approval: "read",
		parameters: pi.zod.object({}),
		async execute() {
			const parsed = await fetchAgyUsageCli(config, { timeoutMs: 15_000 });
			return {
				content: [{ type: "text", text: formatAgyUsageText(parsed) }],
				details: { groups: parsed.groups },
			};
		},
	});

	// -------------------------------------------------------------------------
	// 4. Slash command `/agy`
	// -------------------------------------------------------------------------

	function showCommandOutput(ctx, text, level = "info") {
		if (ctx.hasUI) {
			ctx.ui.notify?.(text, level);
		}
		try {
			pi.sendMessage?.(
				{
					customType: ENTRY_TYPE_TOOL_LOG,
					content: text,
					display: true,
					excludeFromContext: true,
				},
				{ deliverAs: "nextTurn" },
			);
		} catch {
			// Ignore if unavailable.
		}
	}

	pi.registerCommand("agy", {
		description:
			"Manage the local Google Antigravity ACP agent session (status, models, mode, steer, compact, approval, usage, new, stop, sessions, resume, login).",
		getArgumentCompletions(prefix) {
			const sub = ["status", "models", "mode", "steer", "compact", "approval", "usage", "new", "reset", "stop", "sessions", "resume", "login", "help"];
			const trimmed = prefix.trim();
			if (trimmed.startsWith("mode ")) {
				const mp = trimmed.slice(5);
				return VALID_MODES.filter((m) => m.startsWith(mp)).map((m) => ({ value: `mode ${m}`, label: m }));
			}
			if (trimmed.startsWith("approval ")) {
				const ap = trimmed.slice(9);
				return ["status", "on", "off", "model"]
					.filter((m) => m.startsWith(ap))
					.map((m) => ({ value: `approval ${m}`, label: m }));
			}
			return sub.filter((s) => s.startsWith(trimmed)).map((s) => ({ value: s, label: s }));
		},
		async handler(args, ctx) {
			currentCtx = ctx;
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const cmd = (parts[0] || "status").toLowerCase();
			const runtime = getRuntimeSlot(ctx);
			const sid = runtime.mainOmpSessionId || currentOmpSessionId(ctx);
			const cwd = resolve(ctx?.cwd || runtime.mainCwd || process.cwd());

			try {
				if (cmd === "help") {
					showCommandOutput(
						ctx,
						[
							"Antigravity ACP commands:",
							"  /agy status              Show ACP server, bound session, mode, and config",
							"  /agy models              List real account-available agy/* models and efforts",
							"  /agy mode [mode]         Set mode: default | plan | accept-edits | auto",
							"  /agy steer <message>     Steer an actively running Antigravity turn immediately",
							"  /agy compact [focus]     Compact the bound Antigravity ACP session natively via /compact",
							"  /agy approval [on|off|model <spec|reset>]  Configure OMP approval reviewer (uses @approval role in /model, fallback @default)",
							"  /agy usage               Show separate Gemini & Claude native Antigravity quotas",
							"  /agy new | reset         Close/detach the current mapped Antigravity session",
							"  /agy stop                Stop the ACP subprocess and dispose active runtime state",
							"  /agy sessions            List saved Antigravity CLI sessions",
							"  /agy resume <id>         Bind this OMP session to a saved Antigravity CLI session",
							"  /agy login               Show SSH-safe terminal login command (or open tmux pane)",
							"Select a model directly via /model agy/<model-id>.",
						].join("\n"),
					);
					return;
				}

				if (cmd === "status") {
					const manager = runtime.manager;
					const status = manager?.getStatus();
					const bound = manager?.getBoundSession(sid, cwd);
					const savedId = runtime.persistedBindings.get(AcpSessionManager.bindingKey(sid, cwd));
					const target = resolveCurrentApprovalTarget(ctx);
					const reviewerDesc = approvalAgentEnabled
						? target
							? `on (${target.model.provider}/${target.model.id}${target.effort ? `:${target.effort}` : ""} via ${target.source})`
							: "on (no non-agy model resolved — will ask user)"
						: "off (always ask user)";
					const boundCtx =
						bound && typeof bound.contextTokens === "number" && typeof bound.contextWindow === "number"
							? `, context=${Math.round(bound.contextTokens / 1000)}K/${Math.round(bound.contextWindow / 1000)}K`
							: "";
					showCommandOutput(
						ctx,
						[
							`Antigravity ACP (${config.command})`,
							`  Connected: ${Boolean(status?.connected)}${manager?.agentInfo ? ` (${manager.agentInfo.name} ${manager.agentInfo.version})` : ""}`,
							`  Tier: ${manager?.tier?.name || "unknown (connects on first turn)"}`,
							`  Bound session: ${bound ? `${bound.sessionId} (active, model=${bound.model}, effort=${bound.thoughtLevel || "default"}, turns=${bound.turnCount}${boundCtx})` : savedId ? `${savedId} (saved, resumes on next turn)` : "none (starts on next agy/* prompt)"}`,
							`  Mode: ${runtime.desiredMode} · disableTelemetry: ${config.disableTelemetry} · sandbox: ${config.sandbox}`,
							`  Approval reviewer: ${reviewerDesc}`,
							`  Active turns: ${status?.activeTurns ?? 0}/${config.maxConcurrentTurns}`,
							`  Queued turns: ${status?.queuedTurns ?? 0}`,
							`  Config: ${config.configPath}${config.loadedFromFile ? "" : " (defaults)"}`,
						].join("\n"),
					);
					return;
				}

				if (cmd === "steer") {
					const steerText = args.trim().replace(/^steer\b/i, "").trim();
					if (!steerText) {
						showCommandOutput(ctx, "Usage: /agy steer <message>", "error");
						return;
					}
					const active = runtime.activeMainTurn;
					const manager = active?.manager ?? runtime.manager;
					const bound = manager?.getBoundSession(sid, cwd);
					const targetSessionId =
						active && manager?.isTurnActive(active.sessionId)
							? active.sessionId
							: bound && manager?.isTurnActive(bound.sessionId)
								? bound.sessionId
								: null;
					if (!targetSessionId || !manager) {
						showCommandOutput(ctx, "No active Antigravity turn to steer.", "warning");
						return;
					}
					const steerRes = manager.steer(targetSessionId, [{ type: "text", text: steerText }], {
						onError: (err) => {
							pi.logger?.warn?.(`[omp-antigravity] /agy steer error: ${formatError(err)}`);
						},
					});
					showCommandOutput(
						ctx,
						steerRes.sent ? "Steered active Antigravity turn." : `Could not steer turn (${steerRes.reason}).`,
						steerRes.sent ? "info" : "warning",
					);
					return;
				}

				if (cmd === "compact") {
					const focus = args.trim().replace(/^compact\b/i, "").trim();
					const key = AcpSessionManager.bindingKey(sid, cwd);
					let manager = runtime.manager;
					let bound = manager?.getBoundSession(sid, cwd) ?? null;
					if (!bound) {
						const savedId = runtime.persistedBindings.get(key);
						if (savedId) {
							manager = getActiveManager(ctx);
							try {
								bound = await manager.resumeSession(savedId, { cwd, mode: runtime.desiredMode });
								manager.bindSession(sid, cwd, bound.sessionId);
							} catch (err) {
								if (err?.kind !== "session_not_found") throw err;
								runtime.persistedBindings.delete(key);
							}
						}
					}
					if (!bound || !manager) {
						showCommandOutput(ctx, "No active Antigravity session to compact yet.", "warning");
						return;
					}
					const beforeTokens = typeof bound.contextTokens === "number" ? bound.contextTokens : undefined;
					const compactPrompt = focus ? `/compact ${focus}` : "/compact";
					if (ctx?.hasUI) {
						ctx.ui.setWorkingMessage?.("[agy] Compacting Antigravity native context…");
					}
					try {
						const res = await manager.prompt(bound.sessionId, [{ type: "text", text: compactPrompt }], {
							mode: runtime.desiredMode,
							onPermissionRequest: (req) => promptPermission(req, ctx),
						});
						const afterTokens =
							typeof res.contextTokens === "number"
								? res.contextTokens
								: typeof bound.contextTokens === "number"
									? bound.contextTokens
									: undefined;
						const delta =
							beforeTokens !== undefined && afterTokens !== undefined
								? ` (${formatCompactTokens(beforeTokens)} → ${formatCompactTokens(afterTokens)})`
								: "";
						const detail = res.text?.trim() ? `\n${res.text.trim()}` : "";
						showCommandOutput(ctx, `Compacted Antigravity ACP session ${bound.sessionId}${delta}.${detail}`);
					} finally {
						if (ctx?.hasUI) {
							ctx.ui.setWorkingMessage?.(undefined);
						}
					}
					return;
				}

				if (cmd === "stop") {
					const res = await runtimeRegistry.forceDispose(ctx);
					showCommandOutput(
						ctx,
						res.disposed
							? "Stopped Antigravity ACP subprocess and cleared active runtime. Next agy/* turn will start a fresh session manager."
							: "No active Antigravity ACP runtime to stop.",
					);
					return;
				}

				if (cmd === "approval") {
					const sub = (parts[1] || "status").toLowerCase();
					if (sub === "on") {
						approvalAgentEnabled = true;
						const target = resolveCurrentApprovalTarget(ctx);
						showCommandOutput(
							ctx,
							`OMP approval reviewer enabled${target ? ` (${target.model.provider}/${target.model.id}${target.effort ? `:${target.effort}` : ""} via ${target.source})` : ""}. Assign the "${config.approvalRole}" role in /model to override.`,
						);
						return;
					}
					if (sub === "off") {
						approvalAgentEnabled = false;
						showCommandOutput(ctx, "OMP approval reviewer disabled. Antigravity permission prompts will go directly to you.");
						return;
					}
					if (sub === "model") {
						const spec = parts.slice(2).join(" ").trim();
						if (!spec) {
							showCommandOutput(
								ctx,
								`Usage: /agy approval model <provider/id[:effort]|@role|reset>\nOr assign the "${config.approvalRole}" role directly in /model.`,
								"error",
							);
							return;
						}
						if (spec === "reset" || spec === "clear") {
							approvalModelOverride = "";
							const target = resolveCurrentApprovalTarget(ctx);
							showCommandOutput(
								ctx,
								`Cleared approval model override. Active reviewer: ${target ? `${target.model.provider}/${target.model.id} via ${target.source}` : "none"}.`,
							);
							return;
						}
						const testTarget = resolveApprovalModel({
							models: ctx.models,
							configuredRoles: getConfiguredModelRoles(),
							overrideSpec: spec,
							role: "",
							fallbackRole: "",
							blockedProvider: PROVIDER_ID,
						});
						if (!testTarget) {
							showCommandOutput(
								ctx,
								`Could not resolve non-agy approval model "${spec}". Check /model or pass a valid provider/model.`,
								"error",
							);
							return;
						}
						approvalModelOverride = spec;
						showCommandOutput(
							ctx,
							`Approval reviewer model overridden to ${testTarget.model.provider}/${testTarget.model.id}${testTarget.effort ? `:${testTarget.effort}` : ""} for this session.`,
						);
						return;
					}
					const target = resolveCurrentApprovalTarget(ctx);
					showCommandOutput(
						ctx,
						[
							`OMP approval reviewer: ${approvalAgentEnabled ? "enabled" : "disabled"}`,
							`  Role lookup: @${config.approvalRole} (in /model) -> fallback @${config.approvalFallbackRole}`,
							`  Session override: ${approvalModelOverride || "(none)"}`,
							`  Resolved model: ${target ? `${target.model.provider}/${target.model.id}${target.effort ? `:${target.effort}` : ""} (${target.source})` : "(none — will ask user)"}`,
						].join("\n"),
					);
					return;
				}

				if (cmd === "models") {
					const grouped = await fetchAgyModelsCli(config, { timeoutMs: 12_000 });
					if (grouped.length > 0) {
						saveCachedModels(grouped);
						registerAgyProvider(grouped);
					}
					const lines = ["Available Antigravity models (select with /model agy/<id>):"];
					for (const m of grouped) {
						const efforts = m.thinking.mode === "effort" ? `efforts: ${m.thinking.efforts.join(", ")}` : "fixed reasoning";
						lines.push(`  - agy/${m.id} — ${m.baseName} (${efforts})`);
					}
					showCommandOutput(ctx, lines.join("\n"));
					return;
				}

				if (cmd === "mode") {
					let next = parts[1];
					if (!next && ctx.hasUI && ctx.ui?.select) {
						next = await ctx.ui.select("Select Antigravity ACP mode", VALID_MODES);
					}
					if (!next) return;
					if (!isValidMode(next)) {
						showCommandOutput(ctx, `Invalid mode "${next}". Choose one of: ${VALID_MODES.join(", ")}.`, "error");
						return;
					}
					runtime.desiredMode = next;
					const manager = runtime.manager;
					const bound = manager?.getBoundSession(sid, cwd);
					if (bound && manager) {
						await manager.configureSession(bound.sessionId, { mode: next });
						persistBinding(sid, cwd, bound.sessionId, runtime);
					}
					showCommandOutput(ctx, `Antigravity ACP mode set to "${next}".`);
					return;
				}

				if (cmd === "usage") {
					const parsed = await fetchAgyUsageCli(config, { timeoutMs: 15_000 });
					showCommandOutput(ctx, formatAgyUsageText(parsed));
					return;
				}

				if (cmd === "new" || cmd === "reset") {
					const manager = runtime.manager;
					const bound = manager?.getBoundSession(sid, cwd);
					if (bound && manager) {
						await manager.closeSession(bound.sessionId);
					}
					const key = AcpSessionManager.bindingKey(sid, cwd);
					runtime.persistedBindings.delete(key);
					runtime.syncedMainUserTurns?.delete?.(key);
					runtime.skipNextHandoff.add(key);
					getMainPi(runtime).appendEntry?.(ENTRY_TYPE_SESSION_MAP, {
						ompSessionId: sid,
						cwd,
						acpSessionId: "",
						cleared: true,
						updatedAt: Date.now(),
					});
					showCommandOutput(ctx, "Detached current Antigravity session. Your next agy/* prompt will start a fresh conversation.");
					return;
				}

				if (cmd === "sessions") {
					const manager = getActiveManager(ctx);
					const list = await manager.listServerSessions({ cwd });
					if (list.length === 0) {
						showCommandOutput(ctx, "No saved Antigravity CLI sessions found for this workspace.");
						return;
					}
					const lines = ["Saved Antigravity CLI sessions:"];
					for (const s of list.slice(0, 20)) {
						lines.push(`  - ${s.sessionId || s.id} · ${s.title || "Untitled"}`);
					}
					showCommandOutput(ctx, lines.join("\n"));
					return;
				}

				if (cmd === "resume") {
					const target = parts[1];
					if (!target) {
						showCommandOutput(ctx, "Usage: /agy resume <session-id>", "error");
						return;
					}
					const manager = getActiveManager(ctx);
					const session = await manager.resumeSession(target, { cwd, mode: runtime.desiredMode });
					manager.bindSession(sid, cwd, session.sessionId);
					runtime.syncedMainUserTurns?.delete?.(AcpSessionManager.bindingKey(sid, cwd));
					persistBinding(sid, cwd, session.sessionId, runtime);
					showCommandOutput(
						ctx,
						`Bound this OMP session to Antigravity session ${session.sessionId} (model=${session.model}, effort=${session.thoughtLevel || "default"}).`,
					);
					return;
				}

				if (cmd === "login") {
					const loginCmd = `${config.command} acp --login`;
					showCommandOutput(
						ctx,
						`Run the official interactive login in a terminal (works over SSH without a local browser):\n  ${loginCmd}\n(or "${config.command} login" for full sign-in). Credentials stay managed solely by agy.`,
					);
					return;
				}

				showCommandOutput(ctx, `Unknown /agy subcommand "${cmd}". Run /agy help.`, "error");
			} catch (err) {
				showCommandOutput(ctx, formatError(err), "error");
			}
		},
	});
}
