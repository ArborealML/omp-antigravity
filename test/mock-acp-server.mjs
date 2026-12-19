#!/usr/bin/env node
/**
 * Deterministic mock ACP JSON-RPC 2.0 server for testing AcpClient and AcpSessionManager.
 * No network calls, no credentials, pure stdio.
 */
import { randomUUID } from "node:crypto";

let buffer = "";
let nextServerReqId = 1000;
const serverPending = new Map();
const sessions = new Map();
const cancelledSessions = new Set();
const activeCancelCallbacks = new Map();
const activeSteerableTurns = new Map();

let activePromptCount = 0;
let maxObservedConcurrentPrompts = 0;
let nextPromptOrder = 1;
let sessionCreateCount = 0;
let sessionResumeCount = 0;
let lastClientCapabilities = null;
const promptHistory = [];

function getMockStats() {
	return {
		pid: process.pid,
		activePromptCount,
		maxObservedConcurrentPrompts,
		sessionCreateCount,
		sessionResumeCount,
		totalPrompts: promptHistory.length,
		promptHistory: promptHistory.map((entry) => ({ ...entry })),
		sessions: [...sessions.keys()],
	};
}

function beginPromptExecution(sessionId, text) {
	activePromptCount += 1;
	if (activePromptCount > maxObservedConcurrentPrompts) {
		maxObservedConcurrentPrompts = activePromptCount;
	}
	const order = nextPromptOrder++;
	promptHistory.push({ sessionId, text, order });
	let finished = false;
	return {
		order,
		finish() {
			if (finished) return;
			finished = true;
			activePromptCount = Math.max(0, activePromptCount - 1);
		},
	};
}

function extractDelayMs(text) {
	const bracketMatch = text.match(/\[MOCK_DELAY:(\d+)\]/);
	if (bracketMatch) return Math.min(30_000, Number(bracketMatch[1]));
	const lineMatch = text.match(/^MOCK_DELAY:(\d+)(?::.*)?$/m);
	if (lineMatch) return Math.min(30_000, Number(lineMatch[1]));
	return 0;
}

function waitCancellable(delayMs, sessionId) {
	if (delayMs <= 0) {
		return Promise.resolve(cancelledSessions.has(sessionId) ? "cancelled" : "done");
	}
	if (cancelledSessions.has(sessionId)) {
		return Promise.resolve("cancelled");
	}
	return new Promise((resolve) => {
		let settled = false;
		let timer = null;
		let callbacks = activeCancelCallbacks.get(sessionId);
		if (!callbacks) {
			callbacks = new Set();
			activeCancelCallbacks.set(sessionId, callbacks);
		}
		const cleanup = () => {
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
			callbacks.delete(onCancel);
			if (callbacks.size === 0) activeCancelCallbacks.delete(sessionId);
		};
		const onCancel = () => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve("cancelled");
		};
		callbacks.add(onCancel);
		timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(cancelledSessions.has(sessionId) ? "cancelled" : "done");
		}, delayMs);
	});
}

function send(obj) {
	process.stdout.write(JSON.stringify(obj) + "\n");
}

function sendChunked(obj) {
	const text = JSON.stringify(obj) + "\n";
	const mid = Math.floor(text.length / 2);
	process.stdout.write(text.slice(0, mid));
	setTimeout(() => process.stdout.write(text.slice(mid)), 10);
}

function requestClient(method, params) {
	const id = nextServerReqId++;
	return new Promise((resolve, reject) => {
		serverPending.set(id, { resolve, reject });
		send({ jsonrpc: "2.0", id, method, params });
	});
}

function makeConfigOptions(session) {
	const effortsByModel = {
		"gemini-4-neon": [
			{ value: "low", name: "Low" },
			{ value: "medium", name: "Medium" },
			{ value: "high", name: "High" },
			{ value: "xhigh", name: "Extra" },
		],
		"gemini-4-carbon": [
			{ value: "low", name: "Low" },
			{ value: "medium", name: "Medium" },
			{ value: "high", name: "High" },
		],
		"gemini-pro-orchestrator-neon": [],
	};
	const opts = effortsByModel[session.model] ?? [];
	return [
		{
			id: "model",
			name: "Model",
			category: "model",
			type: "select",
			currentValue: session.model,
			options: [
				{ value: "gemini-4-neon", name: "Gemini 4 Neon" },
				{ value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
				{ value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
			],
		},
		...(opts.length
			? [
					{
						id: "thought_level",
						name: "Thinking Level",
						category: "thought_level",
						type: "select",
						currentValue: session.thoughtLevel || opts[0].value,
						options: opts,
					},
				]
			: []),
		{
			id: "mode",
			name: "Mode",
			category: "mode",
			type: "select",
			currentValue: session.mode,
			options: [
				{ value: "default", name: "Default" },
				{ value: "accept-edits", name: "Accept edits" },
				{ value: "plan", name: "Plan" },
			],
		},
	];
}

async function handleRequest(msg) {
	const { id, method, params } = msg;

	if (method === "initialize") {
		lastClientCapabilities = params?.clientCapabilities ?? null;
		send({
			jsonrpc: "2.0",
			id,
			result: {
				protocolVersion: 1,
				agentCapabilities: {
					loadSession: true,
					promptCapabilities: { image: true, audio: false, embeddedContext: true },
					sessionCapabilities: { resume: {}, close: {}, list: {}, load: {} },
					_meta: { antigravity: { tier: true, turnUsage: true } },
				},
				agentInfo: { name: "Mock ACP Server", version: "0.0.1-test" },
				authMethods: [{ id: "oauth-personal", name: "Continue with Google" }],
			},
		});
		return;
	}

	if (method === "mock/stats") {
		send({ jsonrpc: "2.0", id, result: getMockStats() });
		return;
	}

	if (method === "session/new") {
		sessionCreateCount += 1;
		const sessionId = randomUUID();
		const session = {
			sessionId,
			cwd: params?.cwd || process.cwd(),
			model: "gemini-4-neon",
			thoughtLevel: "high",
			mode: "default",
			history: [],
		};
		sessions.set(sessionId, session);
		send({
			jsonrpc: "2.0",
			id,
			result: {
				sessionId,
				models: {
					currentModelId: "gemini-4-neon-high",
					availableModels: [
						{ modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
						{ modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
						{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
						{ modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
						{ modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
						{ modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
						{ modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
						{ modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
					],
				},
				modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
				configOptions: makeConfigOptions(session),
				_meta: {
					antigravity: { tier: { name: "Test Tier", id: "test-tier" } },
					mock: getMockStats(),
				},
			},
		});
		return;
	}

	if (method === "session/resume" || method === "session/load") {
		const session = sessions.get(params?.sessionId);
		if (!session) {
			send({ jsonrpc: "2.0", id, error: { code: -32002, message: `Session not found: ${params?.sessionId}` } });
			return;
		}
		sessionResumeCount += 1;
		send({
			jsonrpc: "2.0",
			id,
			result: {
				sessionId: session.sessionId,
				configOptions: makeConfigOptions(session),
				modes: { currentModeId: session.mode },
				_meta: { mock: getMockStats() },
			},
		});
		return;
	}

	if (method === "session/list") {
		send({
			jsonrpc: "2.0",
			id,
			result: {
				sessions: [...sessions.values()].map((s) => ({
					sessionId: s.sessionId,
					cwd: s.cwd,
					title: s.history[0]?.slice(0, 40) || "Untitled",
				})),
			},
		});
		return;
	}

	if (method === "session/close") {
		sessions.delete(params?.sessionId);
		send({ jsonrpc: "2.0", id, result: {} });
		return;
	}

	if (method === "session/set_config_option") {
		const session = sessions.get(params?.sessionId);
		if (!session) {
			send({ jsonrpc: "2.0", id, error: { code: -32002, message: `Session not found: ${params?.sessionId}` } });
			return;
		}
		if (params.configId === "model") {
			session.model = params.value;
			if (session.model === "gemini-pro-orchestrator-neon") session.thoughtLevel = "";
		} else if (params.configId === "thought_level") {
			session.thoughtLevel = params.value;
		} else if (params.configId === "mode") {
			session.mode = params.value;
		}
		send({ jsonrpc: "2.0", id, result: { configOptions: makeConfigOptions(session) } });
		return;
	}

	if (method === "session/prompt") {
		const sessionId = params?.sessionId;
		const session = sessions.get(sessionId);
		if (!session) {
			send({ jsonrpc: "2.0", id, error: { code: -32002, message: `Session not found: ${sessionId}` } });
			return;
		}
		const text = (params?.prompt || [])
			.filter((b) => b?.type === "text")
			.map((b) => b.text)
			.join("\n");

		if (text.trim() === "MOCK_STATS") {
			const stats = getMockStats();
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(stats) } },
				},
			});
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", _meta: { mock: stats } } });
			return;
		}

		cancelledSessions.delete(sessionId);

		// If this session has an active steerable turn in progress, treat a concurrent
		// `session/prompt` as a live ACP steer instead of starting a new turn.
		const steerable = activeSteerableTurns.get(sessionId);
		if (steerable) {
			steerable.onSteer(text);
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", _meta: { mock: getMockStats() } } });
			return;
		}

		const execution = beginPromptExecution(sessionId, text);

		if (text === "TRIGGER_STEERABLE") {
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working;" } },
				},
			});
			const steeredTexts = [];
			let resolveSteer = null;
			const steerWait = new Promise((resolve) => {
				resolveSteer = resolve;
			});
			activeSteerableTurns.set(sessionId, {
				onSteer(steerText) {
					steeredTexts.push(steerText);
					send({
						jsonrpc: "2.0",
						method: "session/update",
						params: {
							sessionId,
							update: {
								sessionUpdate: "agent_message_chunk",
								content: { type: "text", text: `steered-by:${steerText}` },
							},
						},
					});
					resolveSteer?.("steered");
				},
			});
			const outcome = await Promise.race([steerWait, waitCancellable(2_000, sessionId)]);
			activeSteerableTurns.delete(sessionId);
			execution.finish();
			send({
				jsonrpc: "2.0",
				id,
				result: {
					stopReason: outcome === "cancelled" ? "cancelled" : "end_turn",
					usage: { inputTokens: 15, outputTokens: 10, totalTokens: 25 },
					_meta: { mock: getMockStats(), steeredTexts },
				},
			});
			return;
		}

		if (text === "TRIGGER_AUTH_ERROR") {
			execution.finish();
			send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required" } });
			return;
		}
		if (text === "TRIGGER_QUOTA_ERROR") {
			execution.finish();
			send({ jsonrpc: "2.0", id, error: { code: -32010, message: "RESOURCE_EXHAUSTED: weekly quota limit reached" } });
			return;
		}
		if (text === "TRIGGER_POLICY_ERROR") {
			execution.finish();
			send({ jsonrpc: "2.0", id, error: { code: -32011, message: "Account suspended due to policy violation" } });
			return;
		}
		if (text === "TRIGGER_EXIT") {
			execution.finish();
			process.stderr.write("fatal: Bearer ya29.secret-test-token-123456 crash\n");
			process.exit(42);
			return;
		}
		if (text === "TRIGGER_MALFORMED_THEN_OK") {
			process.stdout.write("{not-valid-json\n");
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered" } },
				},
			});
			execution.finish();
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", _meta: { mock: getMockStats() } } });
			return;
		}
		if (text === "TRIGGER_OVERSIZED_THEN_OK") {
			process.stdout.write("x".repeat(200_000) + "\n");
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "after-oversized" } },
				},
			});
			execution.finish();
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", _meta: { mock: getMockStats() } } });
			return;
		}
		if (text === "TRIGGER_CHUNKED") {
			sendChunked({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "split-frame-ok" } },
				},
			});
			setTimeout(() => {
				execution.finish();
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", _meta: { mock: getMockStats() } } });
			}, 40);
			return;
		}
		if (text === "TRIGGER_CAPS_CHECK") {
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId,
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: JSON.stringify(lastClientCapabilities) },
					},
				},
			});
			execution.finish();
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", _meta: { mock: getMockStats() } } });
			return;
		}
		if (text === "TRIGGER_PLAN_AND_TOOLS") {
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId,
					update: {
						sessionUpdate: "plan",
						entries: [
							{ content: "Inspect renderer module", status: "completed" },
							{ content: "Patch shader binding", status: "in_progress" },
							{ content: "Run verification suite", status: "pending" },
						],
					},
				},
			});
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId,
					update: {
						sessionUpdate: "tool_call",
						toolCallId: "plan-tc-1",
						title: "read_file renderer.cpp",
						kind: "read",
						status: "in_progress",
						locations: [{ path: "src/renderer.cpp", line: 42 }],
					},
				},
			});
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId,
					update: {
						sessionUpdate: "tool_call_update",
						toolCallId: "plan-tc-1",
						status: "completed",
					},
				},
			});
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId,
					update: { sessionUpdate: "usage_update", used: 0, size: 1_048_576 },
				},
			});
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "plan-and-tools-ok" } },
				},
			});
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId,
					update: {
						sessionUpdate: "usage_update",
						used: 42_000,
						size: 1_048_576,
						_meta: {
							antigravity: {
								turnUsage: {
									inputTokens: 120_000,
									outputTokens: 1_200,
									cachedReadTokens: 480_000,
									thoughtTokens: 400,
									totalTokens: 601_200,
								},
							},
						},
					},
				},
			});
			execution.finish();
			send({
				jsonrpc: "2.0",
				id,
				result: {
					stopReason: "end_turn",
					usage: {
						inputTokens: 120_000,
						outputTokens: 1_200,
						cachedReadTokens: 480_000,
						thoughtTokens: 400,
						totalTokens: 601_200,
					},
					_meta: { mock: getMockStats() },
				},
			});
			return;
		}
		if (text === "TRIGGER_NATIVE_COMPACTION") {
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: { sessionId, update: { sessionUpdate: "usage_update", used: 0, size: 1_048_576 } },
			});
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: { sessionId, update: { sessionUpdate: "usage_update", used: 240_000, size: 1_048_576 } },
			});
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: { sessionId, update: { sessionUpdate: "usage_update", used: 42_000, size: 1_048_576 } },
			});
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "after-native-compact" } },
				},
			});
			execution.finish();
			send({
				jsonrpc: "2.0",
				id,
				result: {
					stopReason: "end_turn",
					usage: { inputTokens: 250_000, outputTokens: 800, cachedReadTokens: 180_000, totalTokens: 430_800 },
					_meta: { mock: getMockStats() },
				},
			});
			return;
		}
		if (text === "/compact" || text.startsWith("/compact ")) {
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: { sessionId, update: { sessionUpdate: "usage_update", used: 28_000, size: 1_048_576 } },
			});
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId,
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: `compacted:${text}` },
					},
				},
			});
			execution.finish();
			send({
				jsonrpc: "2.0",
				id,
				result: {
					stopReason: "end_turn",
					usage: { inputTokens: 28_000, outputTokens: 120, totalTokens: 28_120 },
					_meta: { mock: getMockStats() },
				},
			});
			return;
		}
		if (text === "TRIGGER_ENV_CHECK") {
			const hasGeminiKey = Object.prototype.hasOwnProperty.call(process.env, "GEMINI_API_KEY");
			const nested = process.env.OMP_ANTIGRAVITY_NESTED || "";
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId,
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: `hasGeminiKey=${hasGeminiKey};nested=${nested}` },
					},
				},
			});
			execution.finish();
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", _meta: { mock: getMockStats() } } });
			return;
		}
		if (text === "TRIGGER_SLOW_CANCEL") {
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "before-cancel" } },
				},
			});
			setTimeout(() => {
				// Emit a late stale update even if cancelled, to test fencing.
				send({
					jsonrpc: "2.0",
					method: "session/update",
					params: {
						sessionId,
						update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "STALE-AFTER-CANCEL" } },
					},
				});
				execution.finish();
				send({
					jsonrpc: "2.0",
					id,
					result: {
						stopReason: cancelledSessions.has(sessionId) ? "cancelled" : "end_turn",
						_meta: { mock: getMockStats() },
					},
				});
			}, 250);
			return;
		}
		if (text === "TRIGGER_TOOL_AND_PERMISSION") {
			try {
				send({
					jsonrpc: "2.0",
					method: "session/update",
					params: {
						sessionId,
						update: {
							sessionUpdate: "agent_thought_chunk",
							content: { type: "text", text: "Checking file before editing." },
						},
					},
				});
				send({
					jsonrpc: "2.0",
					method: "session/update",
					params: {
						sessionId,
						update: {
							sessionUpdate: "tool_call",
							toolCallId: "tc-1",
							title: "edit_file hello.txt",
							kind: "edit",
							status: "pending",
							locations: [{ path: "hello.txt", line: 1 }],
						},
					},
				});
				const permRes = await requestClient("session/request_permission", {
					sessionId,
					toolCall: { toolCallId: "tc-1", title: "edit_file hello.txt", kind: "edit" },
					options: [
						{ optionId: "allow-once", name: "Allow once", kind: "allow_once" },
						{ optionId: "reject-once", name: "Reject once", kind: "reject_once" },
					],
				});
				const approved = permRes?.outcome?.outcome === "selected" && permRes?.outcome?.optionId === "allow-once";
				send({
					jsonrpc: "2.0",
					method: "session/update",
					params: {
						sessionId,
						update: {
							sessionUpdate: "tool_call_update",
							toolCallId: "tc-1",
							status: approved ? "completed" : "failed",
							content: approved ? [{ type: "diff", path: "hello.txt", oldText: "a", newText: "a\nb" }] : [],
						},
					},
				});
				send({
					jsonrpc: "2.0",
					method: "session/update",
					params: {
						sessionId,
						update: {
							sessionUpdate: "agent_message_chunk",
							content: { type: "text", text: approved ? "approved-and-edited" : "rejected-no-edit" },
						},
					},
				});
				execution.finish();
				send({
					jsonrpc: "2.0",
					id,
					result: {
						stopReason: "end_turn",
						usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
						_meta: { mock: getMockStats() },
					},
				});
			} finally {
				execution.finish();
			}
			return;
		}
		if (text === "TRIGGER_UNKNOWN_SERVER_REQ") {
			try {
				let unknownErr = null;
				try {
					await requestClient("client/nonexistent_method", {});
				} catch (err) {
					unknownErr = err;
				}
				send({
					jsonrpc: "2.0",
					method: "session/update",
					params: {
						sessionId,
						update: {
							sessionUpdate: "agent_message_chunk",
							content: { type: "text", text: `unknownCode=${unknownErr?.code ?? "none"}` },
						},
					},
				});
				execution.finish();
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", _meta: { mock: getMockStats() } } });
			} finally {
				execution.finish();
			}
			return;
		}

		const delayMs = extractDelayMs(text);
		if (delayMs > 0) {
			const waitOutcome = await waitCancellable(delayMs, sessionId);
			if (waitOutcome === "cancelled") {
				execution.finish();
				send({
					jsonrpc: "2.0",
					id,
					result: { stopReason: "cancelled", _meta: { mock: getMockStats() } },
				});
				return;
			}
		}

		// Default: remember history in this session and echo summary
		session.history.push(text);
		execution.finish();
		const stats = getMockStats();
		const reply = text.includes("MOCK_JSON")
			? JSON.stringify({
					sessionId,
					pid: process.pid,
					order: execution.order,
					turn: session.history.length,
					model: session.model,
					effort: session.thoughtLevel,
					mode: session.mode,
					text,
					stats,
				})
			: `turn=${session.history.length};sessionId=${sessionId};order=${execution.order};pid=${process.pid};model=${session.model};effort=${session.thoughtLevel};mode=${session.mode};seen=${session.history.join("|")}`;
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } },
			},
		});
		send({
			jsonrpc: "2.0",
			id,
			result: {
				stopReason: "end_turn",
				usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
				_meta: { mock: stats },
			},
		});
		return;
	}

	send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method: ${method}` } });
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let idx;
	while ((idx = buffer.indexOf("\n")) !== -1) {
		const line = buffer.slice(0, idx).trim();
		buffer = buffer.slice(idx + 1);
		if (!line) continue;
		const msg = JSON.parse(line);
		if (msg.id !== undefined && !msg.method) {
			const pending = serverPending.get(msg.id);
			if (pending) {
				serverPending.delete(msg.id);
				if (msg.error) pending.reject(msg.error);
				else pending.resolve(msg.result);
			}
		} else if (msg.method && msg.id === undefined) {
			if (msg.method === "session/cancel" && msg.params?.sessionId) {
				cancelledSessions.add(msg.params.sessionId);
				const callbacks = activeCancelCallbacks.get(msg.params.sessionId);
				if (callbacks) {
					for (const cb of [...callbacks]) cb();
				}
			}
		} else if (msg.method) {
			void handleRequest(msg);
		}
	}
});
