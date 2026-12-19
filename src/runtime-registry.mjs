import { resolve } from "node:path";
import { DEFAULT_CONFIG } from "./config.mjs";
import { AcpSessionManager } from "./session-manager.mjs";

const PENDING_SLOT_KEY = "__pending__";
let nextFactorySeq = 1;

/**
 * Determine whether an OMP ExtensionContext belongs to a subagent.
 * Strictly boolean; contexts without `ctx.agent` are treated as non-subagent/main.
 * @param {unknown} ctx
 * @returns {boolean}
 */
export function isSubagentContext(ctx) {
	return ctx?.agent?.kind === "sub";
}

/**
 * Extract the OMP session ID from an ExtensionContext.
 * @param {unknown} ctx
 * @returns {string}
 */
export function extractSessionId(ctx) {
	return ctx?.sessionManager?.getSessionId?.() || ctx?.sessionId || "default";
}

/**
 * Generate a unique extension factory identifier.
 * @returns {string}
 */
export function generateFactoryId() {
	return `agy-factory-${nextFactorySeq++}`;
}

export class AcpRuntimeRegistry {
	constructor() {
		/** @type {Map<string, RuntimeSlot>} keyed by runtimeKey (mainOmpSessionId or PENDING_SLOT_KEY) */
		this._slots = new Map();
		/** @type {string|null} */
		this._activeMainKey = null;
		/** @type {Map<string, string>} factoryId -> runtimeKey */
		this._factoryToSlot = new Map();
		/** @type {Map<string, { factoryId: string, config: any, onPermissionRequest: any, onProtocolError: any, spawnFn: any, pi: any }>} */
		this._factoryMeta = new Map();
	}

	_createSlot(runtimeKey, meta = {}) {
		return {
			runtimeKey,
			manager: null,
			ownerFactoryId: null,
			mainOmpSessionId: null,
			mainCwd: null,
			mainCtx: null,
			mainPi: meta.pi ?? null,
			subagentOmpSessionIds: new Set(),
			subagentContexts: new Map(),
			activeFactories: new Map(),
			desiredMode: meta.config?.defaultMode ?? DEFAULT_CONFIG.defaultMode,
			persistedBindings: new Map(),
			syncedMainUserTurns: new Map(),
			activeWidgetOwner: null,
			activeMainTurn: null,
			skipNextHandoff: new Set(),
			warnedSwitchSessions: new Set(),
			externalAgents: new Map(),
			config: meta.config ?? null,
			onPermissionRequest: meta.onPermissionRequest ?? null,
			onProtocolError: meta.onProtocolError ?? null,
			spawnFn: meta.spawnFn ?? undefined,
		};
	}

	_rekeySlot(oldKey, newKey) {
		const slot = this._slots.get(oldKey);
		if (!slot) return null;
		this._slots.delete(oldKey);
		slot.runtimeKey = newKey;
		this._slots.set(newKey, slot);
		for (const [fid, rk] of this._factoryToSlot.entries()) {
			if (rk === oldKey) {
				this._factoryToSlot.set(fid, newKey);
			}
		}
		if (this._activeMainKey === oldKey) {
			this._activeMainKey = newKey;
		}
		return slot;
	}

	_findSlotBySessionId(rawSessionId) {
		if (!rawSessionId || typeof rawSessionId !== "string") return null;
		const direct = this._slots.get(rawSessionId);
		if (direct) return direct;
		for (const slot of this._slots.values()) {
			if (slot.mainOmpSessionId === rawSessionId || slot.subagentOmpSessionIds.has(rawSessionId)) {
				return slot;
			}
		}
		return null;
	}

	/**
	 * Register an extension factory instance without creating a rival AcpSessionManager.
	 * @param {string} [factoryId]
	 * @param {{ config?: any, onPermissionRequest?: Function, onProtocolError?: Function, spawnFn?: Function, pi?: any }} [options]
	 */
	registerFactory(factoryId, options = {}) {
		const id = factoryId || generateFactoryId();
		const meta = {
			factoryId: id,
			config: options.config ?? null,
			onPermissionRequest: options.onPermissionRequest ?? null,
			onProtocolError: options.onProtocolError ?? null,
			spawnFn: options.spawnFn ?? undefined,
			pi: options.pi ?? null,
		};
		this._factoryMeta.set(id, meta);

		let slot = this._activeMainKey ? this._slots.get(this._activeMainKey) : null;
		if (!slot) {
			slot = this._slots.get(PENDING_SLOT_KEY) ?? null;
		}
		if (!slot) {
			slot = this._createSlot(PENDING_SLOT_KEY, meta);
			this._slots.set(PENDING_SLOT_KEY, slot);
			this._activeMainKey = PENDING_SLOT_KEY;
		}

		if (!slot.ownerFactoryId) {
			slot.ownerFactoryId = id;
		}
		if (!slot.mainPi && meta.pi) {
			slot.mainPi = meta.pi;
		}
		if (!slot.config && meta.config) {
			slot.config = meta.config;
			slot.desiredMode = meta.config.defaultMode ?? slot.desiredMode;
		}
		if (!slot.onPermissionRequest && meta.onPermissionRequest) {
			slot.onPermissionRequest = meta.onPermissionRequest;
		}
		if (!slot.onProtocolError && meta.onProtocolError) {
			slot.onProtocolError = meta.onProtocolError;
		}
		if (!slot.spawnFn && meta.spawnFn) {
			slot.spawnFn = meta.spawnFn;
		}

		slot.activeFactories.set(id, { isSubagent: false, ctx: null, ompSessionId: null });
		this._factoryToSlot.set(id, slot.runtimeKey);
		return slot;
	}

	/**
	 * Bind a factory's lifecycle event (`session_start`, `session_switch`, `session_branch`, `session_tree`)
	 * to either the main runtime slot or as a subagent attached to the active main runtime slot.
	 * @param {string} factoryId
	 * @param {any} ctx
	 * @param {any} [pi]
	 */
	activateSession(factoryId, ctx, pi) {
		const ompSid = extractSessionId(ctx);
		const resolvedCwd = resolve(ctx?.cwd || process.cwd());
		const meta = this._factoryMeta.get(factoryId);
		const prevKey = this._factoryToSlot.get(factoryId);
		const prevSlot = prevKey ? this._slots.get(prevKey) : null;

		if (!isSubagentContext(ctx)) {
			const runtimeKey = ompSid;
			let slot = this._slots.get(runtimeKey) ?? null;

			if (slot) {
				if (prevSlot && prevKey !== runtimeKey) {
					prevSlot.activeFactories.delete(factoryId);
				}
			} else if (prevSlot && (prevKey === PENDING_SLOT_KEY || prevSlot.ownerFactoryId === factoryId)) {
				slot = this._rekeySlot(prevKey, runtimeKey);
			} else {
				if (prevSlot && prevKey !== runtimeKey) {
					prevSlot.activeFactories.delete(factoryId);
				}
				slot = this._createSlot(runtimeKey, meta ?? {});
				this._slots.set(runtimeKey, slot);
			}

			this._activeMainKey = runtimeKey;
			slot.ownerFactoryId = factoryId;
			slot.mainOmpSessionId = ompSid;
			slot.mainCwd = resolvedCwd;
			slot.mainCtx = ctx ?? null;
			if (meta && pi) {
				meta.pi = pi;
			}
			slot.mainPi = pi ?? meta?.pi ?? slot.mainPi;
			if (meta?.config) {
				slot.config = meta.config;
			}
			if (meta?.onPermissionRequest) {
				slot.onPermissionRequest = meta.onPermissionRequest;
			}
			if (meta?.onProtocolError) {
				slot.onProtocolError = meta.onProtocolError;
			}
			if (meta?.spawnFn) {
				slot.spawnFn = meta.spawnFn;
			}
			slot.activeFactories.set(factoryId, {
				isSubagent: false,
				ctx: ctx ?? null,
				ompSessionId: ompSid,
			});
			this._factoryToSlot.set(factoryId, runtimeKey);
			return slot;
		}

		// Subagent context: attach to active main runtime slot without clobbering ownership.
		let slot =
			(this._activeMainKey ? this._slots.get(this._activeMainKey) : null) ??
			prevSlot ??
			this._slots.get(PENDING_SLOT_KEY) ??
			null;
		if (!slot) {
			slot = this._createSlot(PENDING_SLOT_KEY, meta ?? {});
			this._slots.set(PENDING_SLOT_KEY, slot);
			this._activeMainKey = PENDING_SLOT_KEY;
		}
		if (prevSlot && prevSlot !== slot) {
			prevSlot.activeFactories.delete(factoryId);
		}
		slot.subagentOmpSessionIds.add(ompSid);
		if (ctx) {
			slot.subagentContexts.set(ompSid, ctx);
		}
		slot.activeFactories.set(factoryId, {
			isSubagent: true,
			ctx: ctx ?? null,
			ompSessionId: ompSid,
		});
		this._factoryToSlot.set(factoryId, slot.runtimeKey);
		return slot;
	}

	/**
	 * Resolve the runtime slot for a given ExtensionContext, session ID, or the active main runtime.
	 * @param {any} [ctxOrKey]
	 */
	getRuntime(ctxOrKey) {
		if (typeof ctxOrKey === "string") {
			const matched = this._findSlotBySessionId(ctxOrKey);
			if (matched) return matched;
		} else if (ctxOrKey && typeof ctxOrKey === "object") {
			const sid = extractSessionId(ctxOrKey);
			if (isSubagentContext(ctxOrKey)) {
				const matched = this._findSlotBySessionId(sid);
				if (matched) return matched;
			} else {
				const direct = this._slots.get(sid);
				if (direct) return direct;
			}
		}
		if (this._activeMainKey && this._slots.has(this._activeMainKey)) {
			return this._slots.get(this._activeMainKey);
		}
		return this._slots.get(PENDING_SLOT_KEY) ?? null;
	}

	/**
	 * Return the shared AcpSessionManager for the targeted/active runtime slot,
	 * lazily creating a fresh one if null or disposed.
	 * @param {{ config?: any, cwd?: string, ctx?: any, onPermissionRequest?: Function, onProtocolError?: Function, spawnFn?: Function }} [options]
	 * @returns {AcpSessionManager}
	 */
	getManager(options = {}) {
		let slot = this.getRuntime(options.ctx);
		if (!slot) {
			slot = this._createSlot(PENDING_SLOT_KEY, options);
			this._slots.set(PENDING_SLOT_KEY, slot);
			this._activeMainKey = PENDING_SLOT_KEY;
		}

		if (!slot.config && options.config) {
			slot.config = options.config;
			slot.desiredMode = options.config.defaultMode ?? slot.desiredMode;
		}
		if (!slot.onPermissionRequest && options.onPermissionRequest) {
			slot.onPermissionRequest = options.onPermissionRequest;
		}
		if (!slot.onProtocolError && options.onProtocolError) {
			slot.onProtocolError = options.onProtocolError;
		}
		if (!slot.spawnFn && options.spawnFn) {
			slot.spawnFn = options.spawnFn;
		}

		if (!slot.manager || slot.manager._disposed) {
			const effectiveConfig = options.config ?? slot.config ?? DEFAULT_CONFIG;
			const spawnFn = options.spawnFn ?? slot.spawnFn;
			slot.manager = new AcpSessionManager({
				config: effectiveConfig,
				spawnFn,
				onPermissionRequest: (req) => {
					const handler = slot.onPermissionRequest ?? options.onPermissionRequest;
					if (!handler) return undefined;
					return handler(req, this.resolvePermissionContext(undefined, slot));
				},
				onProtocolError: (err, info) => {
					const handler = slot.onProtocolError ?? options.onProtocolError;
					handler?.(err, info, slot.mainCtx);
				},
			});
		}

		return slot.manager;
	}

	/**
	 * Resolve the best ExtensionContext for permission prompts and UI notices.
	 * Falls back from a subagent context with `hasUI: false` to `mainCtx` when available.
	 * @param {any} [preferredCtx]
	 * @param {any} [slotOverride]
	 */
	resolvePermissionContext(preferredCtx, slotOverride) {
		const slot = slotOverride ?? this.getRuntime(preferredCtx);
		if (preferredCtx?.hasUI) return preferredCtx;
		if (slot?.mainCtx?.hasUI) return slot.mainCtx;
		if (preferredCtx?.models) return preferredCtx;
		if (slot?.mainCtx?.models) return slot.mainCtx;
		return preferredCtx ?? slot?.mainCtx ?? null;
	}

	/**
	 * Classify a `streamSimple` invocation by `options.sessionId`.
	 * @param {string} [rawSessionId]
	 */
	classifyStreamCaller(rawSessionId) {
		const slot = this._findSlotBySessionId(rawSessionId) ?? this.getRuntime();
		if (rawSessionId && slot?.subagentOmpSessionIds.has(rawSessionId)) {
			const subCtx = slot.subagentContexts.get(rawSessionId) ?? null;
			return {
				isSubagent: true,
				ompSessionId: slot.mainOmpSessionId || "default",
				bindingCwd: slot.mainCwd,
				callerCtx: subCtx ?? slot.mainCtx,
				callerCwd: subCtx?.cwd,
				runtime: slot,
			};
		}
		return {
			isSubagent: false,
			ompSessionId: slot?.mainOmpSessionId || rawSessionId || "default",
			bindingCwd: slot?.mainCwd ?? null,
			callerCtx: slot?.mainCtx ?? null,
			callerCwd: slot?.mainCwd ?? slot?.mainCtx?.cwd,
			runtime: slot ?? null,
		};
	}

	/**
	 * Resolve binding target `{ ompSessionId, bindingCwd, actualCwd }` so subagents
	 * (even in isolated worktrees) still resolve the main session's single bound ACP session.
	 * @param {any} ctx
	 * @param {string} [optionsSessionId]
	 * @param {string} [requestedCwd]
	 */
	resolveBindingTarget(ctx, optionsSessionId, requestedCwd) {
		const resolvedRequestedCwd = resolve(requestedCwd || ctx?.cwd || process.cwd());
		const isSub =
			isSubagentContext(ctx) ||
			(typeof optionsSessionId === "string" && optionsSessionId.length > 0 && this.isSubagentSessionId(optionsSessionId));
		const slot =
			(optionsSessionId ? this._findSlotBySessionId(optionsSessionId) : null) ?? this.getRuntime(ctx);

		if (isSub) {
			return {
				ompSessionId: slot?.mainOmpSessionId || "default",
				bindingCwd: slot?.mainCwd || resolvedRequestedCwd,
				actualCwd: resolvedRequestedCwd,
				isSubagent: true,
			};
		}

		return {
			ompSessionId: slot?.mainOmpSessionId || optionsSessionId || extractSessionId(ctx) || "default",
			bindingCwd: resolvedRequestedCwd,
			actualCwd: resolvedRequestedCwd,
			isSubagent: false,
		};
	}

	/**
	 * Return the active main OMP session ID for the runtime slot.
	 * @param {any} [ctx]
	 * @returns {string|null}
	 */
	getMainSessionId(ctx) {
		const slot = this.getRuntime(ctx);
		return slot?.mainOmpSessionId ?? null;
	}

	/**
	 * Return the active main OMP ExtensionAPI (`pi`) for the given slot or context.
	 * @param {any} [ctxOrSlot]
	 * @returns {any|null}
	 */
	getMainPi(ctxOrSlot) {
		if (ctxOrSlot && Object.prototype.hasOwnProperty.call(ctxOrSlot, "mainPi")) {
			return ctxOrSlot.mainPi ?? null;
		}
		return this.getRuntime(ctxOrSlot)?.mainPi ?? null;
	}

	/**
	 * Check whether a raw session ID belongs to a registered subagent.
	 * @param {string} rawSessionId
	 * @returns {boolean}
	 */
	isSubagentSessionId(rawSessionId) {
		if (!rawSessionId || typeof rawSessionId !== "string") return false;
		for (const slot of this._slots.values()) {
			if (slot.subagentOmpSessionIds.has(rawSessionId)) return true;
		}
		return false;
	}

	/**
	 * Guard `session_shutdown`: only dispose the AcpSessionManager and external agents
	 * when the active main owner factory shuts down. Subagent exits and non-owner exits are no-ops.
	 * @param {string} factoryId
	 * @param {any} [ctx]
	 * @returns {Promise<{ disposed: boolean, reason: string }>}
	 */
	async handleShutdown(factoryId, ctx) {
		const slotKey = this._factoryToSlot.get(factoryId);
		const slot = (slotKey ? this._slots.get(slotKey) : null) ?? this.getRuntime(ctx);
		if (!slot) {
			this._factoryToSlot.delete(factoryId);
			this._factoryMeta.delete(factoryId);
			return { disposed: false, reason: "no_runtime" };
		}

		const entry = slot.activeFactories.get(factoryId);
		slot.activeFactories.delete(factoryId);
		this._factoryToSlot.delete(factoryId);
		this._factoryMeta.delete(factoryId);

		const isSub = isSubagentContext(ctx) || isSubagentContext(entry?.ctx);
		if (isSub) {
			if (entry?.ompSessionId) {
				slot.subagentOmpSessionIds.delete(entry.ompSessionId);
				slot.subagentContexts.delete(entry.ompSessionId);
			}
			if (ctx) {
				const ctxSid = extractSessionId(ctx);
				if (ctxSid && ctxSid !== slot.mainOmpSessionId) {
					slot.subagentOmpSessionIds.delete(ctxSid);
					slot.subagentContexts.delete(ctxSid);
				}
			}
			return { disposed: false, reason: "subagent_exit" };
		}

		if (factoryId !== slot.ownerFactoryId) {
			return { disposed: false, reason: "not_owner" };
		}

		await Promise.allSettled([...slot.externalAgents.values()].map((h) => h?.close?.()));
		slot.externalAgents.clear();

		if (slot.manager) {
			await slot.manager.dispose().catch(() => {});
			slot.manager = null;
		}

		slot.ownerFactoryId = null;
		slot.mainCtx = null;
		slot.mainPi = null;
		slot.activeWidgetOwner = null;
		slot.activeMainTurn = null;
		slot.syncedMainUserTurns.clear();
		if (this._activeMainKey === slot.runtimeKey) {
			this._activeMainKey = null;
		}
		return { disposed: true, reason: "main_shutdown" };
	}

	/**
	 * Explicitly dispose the runtime's AcpSessionManager and external agents (e.g., `/agy stop`),
	 * nulling `runtime.manager` so subsequent turns lazily recreate a fresh manager.
	 * @param {any} [ctx]
	 * @param {{ clearPersistedBindings?: boolean }} [opts]
	 * @returns {Promise<{ disposed: boolean, reason: string }>}
	 */
	async forceDispose(ctx, opts = {}) {
		const slot = this.getRuntime(ctx);
		if (!slot) {
			return { disposed: false, reason: "no_runtime" };
		}

		await Promise.allSettled([...slot.externalAgents.values()].map((h) => h?.close?.()));
		slot.externalAgents.clear();

		if (slot.manager) {
			await slot.manager.dispose().catch(() => {});
			slot.manager = null;
		}

		slot.activeWidgetOwner = null;
		slot.activeMainTurn = null;
		if (opts.clearPersistedBindings) {
			slot.persistedBindings.clear();
			slot.syncedMainUserTurns.clear();
		}

		return { disposed: true, reason: "force_dispose" };
	}
}

export function createRuntimeRegistry() {
	return new AcpRuntimeRegistry();
}

export const sharedRuntimeRegistry = createRuntimeRegistry();
