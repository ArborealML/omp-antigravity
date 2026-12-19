import { resolve } from "node:path";
import { AcpClient } from "./acp-client.mjs";
import { buildAcpArgs, buildChildEnv, isValidMode } from "./config.mjs";
import { AcpError, sanitizeDiagnostic } from "./errors.mjs";
import { groupAgyModels } from "./antigravity.mjs";

/**
 * Generic external-agent session manager backed by ACP over stdio.
 * Keeps one subprocess per process-pool (or per workspace with --process-per-session),
 * tracks logical session bindings, enforces concurrency limits, fences cancelled/stale turns,
 * and routes permission requests through a fail-closed handler.
 */
export class AcpSessionManager {
	/**
	 * @param {object} options
	 * @param {ReturnType<import("./config.mjs").loadConfig>} options.config
	 * @param {(req: PermissionRequest) => Promise<PermissionResponse>} [options.onPermissionRequest]
	 * @param {(err: AcpError, context: { sessionId?: string }) => void} [options.onProtocolError]
	 * @param {typeof import("node:child_process").spawn} [options.spawnFn]
	 * @param {string} [options.clientName]
	 * @param {string} [options.clientVersion]
	 */
	constructor(options) {
		this.config = options.config;
		this.onPermissionRequest = options.onPermissionRequest;
		this.onProtocolError = options.onProtocolError;
		this.spawnFn = options.spawnFn;
		this.clientName = options.clientName ?? "omp-antigravity";
		this.clientVersion = options.clientVersion ?? "0.1.0";

		/** @type {AcpClient|null} */
		this._client = null;
		/** @type {Promise<AcpClient>|null} */
		this._connecting = null;
		/** @type {AcpClient|null} */
		this._connectingClient = null;
		/** @type {string|null} */
		this._clientCwd = null;

		/** @type {Map<string, ManagedSession>} keyed by ACP sessionId */
		this._sessions = new Map();
		/** @type {Map<string, string>} logical binding key (e.g. "ompSessionId::cwd") -> ACP sessionId */
		this._bindings = new Map();
		/** @type {Map<string, ActiveTurn>} keyed by ACP sessionId */
		this._activeTurns = new Map();
		/** @type {Array<{ id: number, sessionId: string, promptBlocks: Array<Record<string, unknown>>, opts: object, resolve: (value: any) => void, reject: (err: any) => void, settled: boolean, abortCleanup: (() => void) | null }>} */
		this._turnQueue = [];
		/** @type {Map<string, Promise<{ session: any, reused: boolean, resumed?: boolean }>>} */
		this._pendingBindings = new Map();

		this._nextTurnToken = 1;
		this._nextQueueId = 1;
		this._lastTier = null;
		this._lastModels = [];
		this._disposed = false;
		/** @type {Promise<void>|null} */
		this._disposePromise = null;
	}

	get activeTurnCount() {
		return this._activeTurns.size;
	}

	isTurnActive(sessionId) {
		const turn = sessionId ? this._activeTurns.get(sessionId) : undefined;
		return Boolean(turn && !turn.fenced && this._client?.isAlive);
	}

	get agentInfo() {
		return this._client?.initResult?.agentInfo ?? null;
	}

	get capabilities() {
		return this._client?.initResult?.agentCapabilities ?? null;
	}

	get tier() {
		return this._lastTier;
	}

	get discoveredModels() {
		return this._lastModels;
	}

	get isConnected() {
		return Boolean(this._client?.isAlive);
	}

	static bindingKey(ompSessionId, cwd) {
		return `${ompSessionId || "ephemeral"}::${resolve(cwd || process.cwd())}`;
	}

	getBoundSession(ompSessionId, cwd) {
		const sid = this._bindings.get(AcpSessionManager.bindingKey(ompSessionId, cwd));
		return sid ? this._sessions.get(sid) ?? null : null;
	}

	bindSession(ompSessionId, cwd, sessionId) {
		this._bindings.set(AcpSessionManager.bindingKey(ompSessionId, cwd), sessionId);
	}

	unbindSession(ompSessionId, cwd) {
		this._bindings.delete(AcpSessionManager.bindingKey(ompSessionId, cwd));
	}

	getSession(sessionId) {
		return this._sessions.get(sessionId) ?? null;
	}

	listManagedSessions() {
		return [...this._sessions.values()].map((s) => ({
			sessionId: s.sessionId,
			cwd: s.cwd,
			model: s.model,
			thoughtLevel: s.thoughtLevel,
			mode: s.mode,
			turnCount: s.turnCount,
			busy: this._activeTurns.has(s.sessionId),
			createdAt: s.createdAt,
			lastUsedAt: s.lastUsedAt,
		}));
	}

	getStatus() {
		return {
			connected: this.isConnected,
			pid: this._client?.isAlive ? (this._client._proc?.pid ?? null) : null,
			sessions: this.listManagedSessions(),
			activeTurns: this._activeTurns.size,
			activeSessionIds: [...this._activeTurns.keys()],
			bindings: Object.fromEntries(this._bindings.entries()),
			queuedTurns: this._turnQueue.length,
			queuedSessionIds: this._turnQueue.map((q) => q.sessionId),
		};
	}

	/**
	 * Ensure a single bound ACP session exists for (ompSessionId, cwd), coalescing
	 * concurrent cold-start calls and returning reused sessions without mid-turn configureSession.
	 * @param {string} ompSessionId
	 * @param {string} cwd
	 * @param {{ model?: string, effort?: string, mode?: string, resumeSessionId?: string }} [opts]
	 * @returns {Promise<{ session: any, reused: boolean, resumed?: boolean }>}
	 */
	async ensureBoundSession(ompSessionId, cwd, opts = {}) {
		if (this._disposed) {
			throw new AcpError("ACP session manager has been disposed.", { kind: "closed" });
		}
		const resolvedCwd = resolve(cwd || process.cwd());
		const key = AcpSessionManager.bindingKey(ompSessionId, resolvedCwd);

		const pending = this._pendingBindings.get(key);
		if (pending) {
			const result = await pending;
			if (this._disposed) {
				throw new AcpError("ACP session manager has been disposed.", { kind: "closed" });
			}
			const live = this.getBoundSession(ompSessionId, resolvedCwd) ?? result.session;
			return { session: live, reused: true };
		}

		const existing = this.getBoundSession(ompSessionId, resolvedCwd);
		if (existing) {
			return { session: existing, reused: true };
		}

		const bindPromise = (async () => {
			let session = null;
			let resumed = false;
			if (opts.resumeSessionId) {
				try {
					session = await this.resumeSession(opts.resumeSessionId, {
						cwd: resolvedCwd,
						model: opts.model,
						effort: opts.effort,
						mode: opts.mode,
					});
					resumed = true;
				} catch (err) {
					if (err?.kind !== "session_not_found") throw err;
				}
			}
			if (!session) {
				session = await this.createSession({
					cwd: resolvedCwd,
					model: opts.model,
					effort: opts.effort,
					mode: opts.mode,
				});
			}
			if (this._disposed) {
				throw new AcpError("ACP session manager has been disposed.", { kind: "closed" });
			}
			this.bindSession(ompSessionId, resolvedCwd, session.sessionId);
			return resumed ? { session, reused: false, resumed: true } : { session, reused: false };
		})();

		this._pendingBindings.set(key, bindPromise);
		try {
			return await bindPromise;
		} finally {
			if (this._pendingBindings.get(key) === bindPromise) {
				this._pendingBindings.delete(key);
			}
		}
	}

	/**
	 * Ensure the ACP subprocess is started and initialized.
	 * @param {string} [cwd]
	 * @returns {Promise<AcpClient>}
	 */
	async ensureClient(cwd = process.cwd()) {
		if (this._disposed) {
			throw new AcpError("ACP session manager has been disposed.", { kind: "closed" });
		}
		if (this._client?.isAlive) {
			return this._client;
		}
		if (this._connecting) {
			return this._connecting;
		}

		const resolvedCwd = resolve(cwd || process.cwd());
		this._connecting = (async () => {
			const client = new AcpClient({
				command: this.config.command,
				args: buildAcpArgs(this.config),
				cwd: resolvedCwd,
				env: buildChildEnv(this.config),
				requestTimeoutMs: this.config.requestTimeoutMs,
				maxFrameBytes: this.config.maxFrameBytes,
				spawnFn: this.spawnFn,
				onNotification: (method, params) => this._handleNotification(method, params),
				onServerRequest: (method, params) => this._handleServerRequest(method, params),
				onProtocolError: (err) => {
					this.onProtocolError?.(err, {});
				},
				onExit: (info) => {
					if (this._client && this._client !== client) return;
					if (this._client === client) {
						this._client = null;
						this._clientCwd = null;
					}
					// Invalidate live in-memory turns; caller promises already reject via AcpClient.
					for (const turn of this._activeTurns.values()) {
						turn.fenced = true;
					}
					this._activeTurns.clear();
					const exitMsg = this._disposed
						? "ACP client closed."
						: info?.signal != null
							? `ACP subprocess exited due to signal ${info.signal}`
							: info?.code != null
								? `ACP subprocess exited with code ${info.code}`
								: "ACP client closed.";
					this._rejectQueueEntries(
						() => true,
						() => new AcpError(exitMsg, { kind: this._disposed ? "closed" : "process_exit" }),
					);
				},
			});
			this._connectingClient = client;

			try {
				await client.initialize({
					name: this.clientName,
					version: this.clientVersion,
					clientCapabilities: {
						fs: { readTextFile: false, writeTextFile: false },
						terminal: false,
					},
					timeoutMs: this.config.requestTimeoutMs,
				});
				if (this._disposed) {
					await client.close().catch(() => {});
					throw new AcpError("ACP session manager has been disposed.", { kind: "closed" });
				}
				this._client = client;
				this._clientCwd = resolvedCwd;
				return client;
			} catch (err) {
				await client.close().catch(() => {});
				throw err;
			} finally {
				if (this._connectingClient === client) {
					this._connectingClient = null;
				}
			}
		})();

		try {
			return await this._connecting;
		} finally {
			this._connecting = null;
		}
	}

	/**
	 * Create a new ACP session.
	 * @param {{ cwd?: string, model?: string, effort?: string, mode?: string, mcpServers?: unknown[] }} [opts]
	 */
	async createSession(opts = {}) {
		const cwd = resolve(opts.cwd || process.cwd());
		const client = await this.ensureClient(cwd);
		const result = await client.request(
			"session/new",
			{
				cwd,
				mcpServers: opts.mcpServers ?? this.config.mcpServers ?? [],
			},
			{ timeoutMs: this.config.requestTimeoutMs },
		);

		const session = this._recordSessionFromResult(result, cwd);
		await this.configureSession(session.sessionId, {
			model: opts.model,
			effort: opts.effort,
			mode: opts.mode ?? this.config.defaultMode,
		});
		return session;
	}

	/**
	 * Resume an existing Antigravity CLI session without replaying history.
	 * @param {string} sessionId
	 * @param {{ cwd?: string, model?: string, effort?: string, mode?: string }} [opts]
	 */
	async resumeSession(sessionId, opts = {}) {
		if (!sessionId || typeof sessionId !== "string") {
			throw new AcpError("sessionId is required to resume a session.", { kind: "invalid_params" });
		}
		const cwd = resolve(opts.cwd || process.cwd());
		const client = await this.ensureClient(cwd);
		const result = await client.request(
			"session/resume",
			{
				sessionId,
				cwd,
				mcpServers: this.config.mcpServers ?? [],
			},
			{ timeoutMs: this.config.requestTimeoutMs },
		);

		const session = this._recordSessionFromResult({ ...result, sessionId: result?.sessionId || sessionId }, cwd);
		await this.configureSession(session.sessionId, {
			model: opts.model,
			effort: opts.effort,
			mode: opts.mode,
		});
		return session;
	}

	/**
	 * List saved sessions exposed by the ACP server (`session/list`).
	 * @param {{ cwd?: string }} [opts]
	 */
	async listServerSessions(opts = {}) {
		const cwd = resolve(opts.cwd || process.cwd());
		const client = await this.ensureClient(cwd);
		const result = await client.request("session/list", { cwd }, { timeoutMs: this.config.requestTimeoutMs });
		if (Array.isArray(result?.sessions)) return result.sessions;
		if (Array.isArray(result)) return result;
		return [];
	}

	/**
	 * Apply model, thinking level, and/or mode updates to an active session.
	 * @param {string} sessionId
	 * @param {{ model?: string, effort?: string, mode?: string }} opts
	 */
	async configureSession(sessionId, opts = {}) {
		const session = this._sessions.get(sessionId);
		if (!session) {
			throw new AcpError(`Unknown ACP session: ${sessionId}`, { kind: "session_not_found" });
		}
		const client = await this.ensureClient(session.cwd);

		if (opts.model && opts.model !== session.model) {
			const res = await client.request(
				"session/set_config_option",
				{ sessionId, configId: "model", value: opts.model },
				{ timeoutMs: this.config.requestTimeoutMs },
			);
			this._applyConfigOptions(session, res?.configOptions);
			session.model = opts.model;
		}

		if (opts.effort && opts.effort !== "auto") {
			const normalized = opts.effort === "extra" ? "xhigh" : opts.effort;
			const allowed = session.availableEfforts;
			if (!allowed || allowed.length === 0 || allowed.includes(normalized)) {
				if (normalized !== session.thoughtLevel) {
					const res = await client.request(
						"session/set_config_option",
						{ sessionId, configId: "thought_level", value: normalized },
						{ timeoutMs: this.config.requestTimeoutMs },
					);
					this._applyConfigOptions(session, res?.configOptions);
					session.thoughtLevel = normalized;
				}
			} else {
				throw new AcpError(
					`Thinking level "${normalized}" is not supported by model "${session.model}". Supported: ${allowed.join(", ")}.`,
					{ kind: "invalid_params" },
				);
			}
		}

		if (opts.mode && isValidMode(opts.mode) && opts.mode !== session.mode) {
			const res = await client.request(
				"session/set_config_option",
				{ sessionId, configId: "mode", value: opts.mode },
				{ timeoutMs: this.config.requestTimeoutMs },
			);
			this._applyConfigOptions(session, res?.configOptions);
			session.mode = opts.mode;
		}

		return session;
	}

	/**
	 * Send one complete prompt turn to an ACP session.
	 * Antigravity executes its own full internal agent loop before returning.
	 *
	 * @param {string} sessionId
	 * @param {Array<Record<string, unknown>>} promptBlocks
	 * @param {object} [opts]
	 * @param {AbortSignal} [opts.signal]
	 * @param {number} [opts.timeoutMs]
	 * @param {string} [opts.model]
	 * @param {string} [opts.effort]
	 * @param {string} [opts.mode]
	 * @param {(event: NormalizedUpdate) => void} [opts.onUpdate]
	 * @param {(req: PermissionRequest) => Promise<PermissionResponse>} [opts.onPermissionRequest]
	 * @param {boolean} [opts.queue=true]
	 * @param {(info: { position: number, activeTurns: number, sessionId: string }) => void} [opts.onQueued]
	 * @returns {Promise<{ stopReason: string, text: string, thought: string, toolCalls: ToolCallSummary[], usage?: Record<string, unknown>, rawResult: unknown }>}
	 */
	async prompt(sessionId, promptBlocks, opts = {}) {
		if (this._disposed) {
			throw new AcpError("ACP session manager has been disposed.", { kind: "closed" });
		}
		if (!Array.isArray(promptBlocks) || promptBlocks.length === 0) {
			throw new AcpError("Prompt must contain at least one content block.", { kind: "invalid_params" });
		}
		if (opts.signal?.aborted) {
			throw new AcpError("Antigravity turn cancelled.", { kind: "cancelled" });
		}
		if (!this._sessions.has(sessionId)) {
			throw new AcpError(`Unknown ACP session: ${sessionId}`, { kind: "session_not_found" });
		}

		const hasEligibleQueuedTurn = this._turnQueue.some((entry) => !this._activeTurns.has(entry.sessionId));
		const mustWait =
			this._activeTurns.has(sessionId) ||
			this._activeTurns.size >= this.config.maxConcurrentTurns ||
			hasEligibleQueuedTurn;
		if (mustWait) {
			if (opts.queue === false) {
				if (this._activeTurns.has(sessionId)) {
					throw new AcpError(`Antigravity session ${sessionId} already has a turn in progress.`, {
						kind: "busy",
					});
				}
				throw new AcpError(
					`Concurrency limit reached (${this.config.maxConcurrentTurns} active Antigravity turn${this.config.maxConcurrentTurns === 1 ? "" : "s"}). Wait or cancel an active turn before starting another.`,
					{ kind: "concurrency_limit" },
				);
			}

			return new Promise((resolve, reject) => {
				const entry = {
					id: this._nextQueueId++,
					sessionId,
					promptBlocks,
					opts,
					resolve,
					reject,
					settled: false,
					abortCleanup: null,
				};
				if (opts.signal) {
					const onAbort = () => {
						if (entry.settled) return;
						entry.settled = true;
						const idx = this._turnQueue.indexOf(entry);
						if (idx !== -1) {
							this._turnQueue.splice(idx, 1);
						}
						entry.abortCleanup?.();
						reject(new AcpError("Antigravity turn cancelled.", { kind: "cancelled" }));
					};
					opts.signal.addEventListener("abort", onAbort, { once: true });
					entry.abortCleanup = () => {
						opts.signal.removeEventListener("abort", onAbort);
						entry.abortCleanup = null;
					};
				}
				this._turnQueue.push(entry);
				try {
					opts.onQueued?.({
						position: this._turnQueue.length,
						activeTurns: this._activeTurns.size,
						sessionId,
					});
				} catch {
					// Ignore observer errors in onQueued.
				}
			});
		}

		return this._executeTurn(sessionId, promptBlocks, opts);
	}

	async _executeTurn(sessionId, promptBlocks, opts = {}) {
		if (this._disposed) {
			throw new AcpError("ACP session manager has been disposed.", { kind: "closed" });
		}
		if (opts.signal?.aborted) {
			throw new AcpError("Antigravity turn cancelled.", { kind: "cancelled" });
		}
		let session = this._sessions.get(sessionId);
		if (!session) {
			throw new AcpError(`Unknown ACP session: ${sessionId}`, { kind: "session_not_found" });
		}

		// Reserve the concurrency slot synchronously before awaiting any async I/O.
		const token = this._nextTurnToken++;
		/** @type {() => void} */
		let doneResolve = () => {};
		const donePromise = new Promise((resolve) => {
			doneResolve = resolve;
		});
		const turn = {
			token,
			sessionId,
			fenced: false,
			text: "",
			thought: "",
			toolCalls: new Map(),
			plan: [],
			compactions: [],
			usage: undefined,
			contextTokens: undefined,
			peakContextTokens: typeof session.contextTokens === "number" ? session.contextTokens : 0,
			contextWindow: typeof session.contextWindow === "number" ? session.contextWindow : undefined,
			onUpdate: opts.onUpdate,
			onPermissionRequest: opts.onPermissionRequest,
			signal: opts.signal,
			seenUpdateKeys: new Set(),
			donePromise,
		};
		this._activeTurns.set(sessionId, turn);
		try {
			opts.onTurnStart?.({ sessionId });
		} catch {
			// Ignore observer errors in onTurnStart.
		}

		const timeoutMs = opts.timeoutMs ?? this.config.turnTimeoutMs;
		try {
			// Ensure client is alive; if subprocess died since last turn, re-resume automatically once (no prompt retry).
			const wasAlive = this._client?.isAlive;
			const client = await this.ensureClient(session.cwd);
			if (opts.signal?.aborted) {
				throw new AcpError("Antigravity turn cancelled.", { kind: "cancelled" });
			}
			if (!wasAlive) {
				session = await this.resumeSession(sessionId, { cwd: session.cwd });
			}
			if (opts.signal?.aborted) {
				throw new AcpError("Antigravity turn cancelled.", { kind: "cancelled" });
			}

			if (opts.model || opts.effort || opts.mode) {
				await this.configureSession(sessionId, {
					model: opts.model,
					effort: opts.effort,
					mode: opts.mode,
				});
			}

			const result = await client.request(
				"session/prompt",
				{
					sessionId,
					prompt: promptBlocks,
				},
				{
					timeoutMs,
					signal: opts.signal,
					sessionId,
					onAbort: () => {
						turn.fenced = true;
						client.notify("session/cancel", { sessionId });
					},
				},
			);

			session.turnCount += 1;
			session.lastUsedAt = Date.now();
			if (typeof turn.contextTokens === "number") session.contextTokens = turn.contextTokens;
			if (typeof turn.contextWindow === "number") session.contextWindow = turn.contextWindow;
			const usage = result?.usage ?? result?._meta?.antigravity?.turnUsage ?? turn.usage;

			return {
				stopReason: typeof result?.stopReason === "string" ? result.stopReason : "end_turn",
				text: turn.text,
				thought: turn.thought,
				toolCalls: [...turn.toolCalls.values()],
				plan: [...turn.plan],
				compactions: [...turn.compactions],
				usage,
				contextTokens: turn.contextTokens,
				contextWindow: turn.contextWindow,
				rawResult: result,
			};
		} finally {
			turn.fenced = true;
			const current = this._activeTurns.get(sessionId);
			if (current && current.token === token) {
				this._activeTurns.delete(sessionId);
			}
			this._drainQueue();
			doneResolve();
		}
	}

	_drainQueue() {
		if (this._disposed) return;
		while (!this._disposed && this._activeTurns.size < this.config.maxConcurrentTurns && this._turnQueue.length > 0) {
			const idx = this._turnQueue.findIndex((entry) => !this._activeTurns.has(entry.sessionId));
			if (idx === -1) break;
			const [entry] = this._turnQueue.splice(idx, 1);
			entry.abortCleanup?.();
			if (entry.settled) continue;
			entry.settled = true;
			if (entry.opts?.signal?.aborted) {
				entry.reject(new AcpError("Antigravity turn cancelled.", { kind: "cancelled" }));
				continue;
			}
			if (!this._sessions.has(entry.sessionId)) {
				entry.reject(new AcpError(`Unknown ACP session: ${entry.sessionId}`, { kind: "session_not_found" }));
				continue;
			}
			this._executeTurn(entry.sessionId, entry.promptBlocks, entry.opts).then(entry.resolve, entry.reject);
		}
	}

	_rejectQueueEntries(predicate, createError) {
		if (this._turnQueue.length === 0) return;
		const remaining = [];
		const toReject = [];
		for (const entry of this._turnQueue) {
			if (predicate(entry)) {
				toReject.push(entry);
			} else {
				remaining.push(entry);
			}
		}
		this._turnQueue = remaining;
		for (const entry of toReject) {
			entry.abortCleanup?.();
			if (entry.settled) continue;
			entry.settled = true;
			entry.reject(createError(entry));
		}
	}

	/**
	 * Steer an actively running ACP turn by sending a concurrent `session/prompt`
	 * on the same `sessionId` (documented Antigravity ACP steering behavior).
	 * Does not enqueue behind `_turnQueue` and does not block waiting for the
	 * steered turn to finish.
	 *
	 * @param {string} sessionId
	 * @param {Array<Record<string, unknown>>} promptBlocks
	 * @param {{ timeoutMs?: number, onError?: (err: Error) => void }} [opts]
	 * @returns {{ sent: boolean, reason?: string, promise?: Promise<unknown> }}
	 */
	steer(sessionId, promptBlocks, opts = {}) {
		if (!sessionId || !Array.isArray(promptBlocks) || promptBlocks.length === 0) {
			return { sent: false, reason: "invalid_params" };
		}
		const turn = this._activeTurns.get(sessionId);
		if (!turn || turn.fenced) {
			return { sent: false, reason: "no_active_turn" };
		}
		if (!this._client?.isAlive) {
			return { sent: false, reason: "not_connected" };
		}

		const timeoutMs = opts.timeoutMs ?? this.config.turnTimeoutMs;
		const preview = promptBlocks
			.map((b) => (b?.type === "text" && typeof b.text === "string" ? b.text.trim() : b?.type === "image" ? "[image]" : ""))
			.filter(Boolean)
			.join(" ");

		const promise = this._client
			.request(
				"session/prompt",
				{
					sessionId,
					prompt: promptBlocks,
				},
				{ timeoutMs, sessionId },
			)
			.catch((err) => {
				if (err?.kind !== "cancelled" && err?.kind !== "closed") {
					opts.onError?.(err);
				}
				return null;
			});

		turn.steeredCount = (turn.steeredCount || 0) + 1;
		try {
			turn.onUpdate?.({ type: "steered", text: preview, sessionId });
		} catch {
			// Ignore observer errors.
		}

		return { sent: true, promise };
	}

	/**
	 * Cancel an in-flight turn on the given session.
	 * @param {string} sessionId
	 */
	cancel(sessionId) {
		const turn = this._activeTurns.get(sessionId);
		if (turn) {
			turn.fenced = true;
		}
		if (this._client?.isAlive) {
			this._client.notify("session/cancel", { sessionId });
			return true;
		}
		return false;
	}

	/**
	 * Close an ACP session cleanly (best-effort RPC) and forget its local record.
	 * @param {string} sessionId
	 */
	async closeSession(sessionId) {
		this._rejectQueueEntries(
			(entry) => entry.sessionId === sessionId,
			() => new AcpError(`ACP session "${sessionId}" was closed.`, { kind: "closed" }),
		);
		const activeTurn = this._activeTurns.get(sessionId);
		this.cancel(sessionId);
		this._sessions.delete(sessionId);
		for (const [k, v] of this._bindings.entries()) {
			if (v === sessionId) this._bindings.delete(k);
		}
		if (this._client?.isAlive) {
			await this._client
				.request("session/close", { sessionId }, { timeoutMs: 3_000 })
				.catch(() => {});
		}
		if (activeTurn?.donePromise) {
			let timer = null;
			await Promise.race([
				activeTurn.donePromise,
				new Promise((resolve) => {
					timer = setTimeout(resolve, 3_000);
					if (typeof timer.unref === "function") timer.unref();
				}),
			]);
			if (timer) clearTimeout(timer);
		}
	}

	/**
	 * Shut down the ACP subprocess and all tracked state.
	 */
	async dispose() {
		if (this._disposePromise) {
			return this._disposePromise;
		}
		this._disposed = true;
		this._disposePromise = (async () => {
			const pendingConnect = this._connecting;
			const connectingClient = this._connectingClient;
			this._rejectQueueEntries(
				() => true,
				() => new AcpError("ACP client closed.", { kind: "closed" }),
			);
			this._pendingBindings.clear();
			for (const turn of this._activeTurns.values()) {
				turn.fenced = true;
			}
			this._activeTurns.clear();
			this._sessions.clear();
			this._bindings.clear();
			if (connectingClient) {
				this._connectingClient = null;
				await connectingClient.close().catch(() => {});
			}
			if (pendingConnect) {
				await pendingConnect.catch(() => {});
			}
			if (this._client) {
				const c = this._client;
				this._client = null;
				await c.close().catch(() => {});
			}
		})();
		return this._disposePromise;
	}

	_recordSessionFromResult(result, cwd) {
		const sessionId = result?.sessionId;
		if (!sessionId) {
			throw new AcpError("ACP server did not return a sessionId.", { kind: "malformed_frame" });
		}

		const tier = result?._meta?.antigravity?.tier ?? null;
		if (tier) this._lastTier = tier;

		const availableVariants = result?.models?.availableModels ?? [];
		const modelConfig = Array.isArray(result?.configOptions)
			? result.configOptions.find((c) => c?.id === "model")
			: undefined;
		if (availableVariants.length > 0 || modelConfig?.options?.length > 0) {
			this._lastModels = groupAgyModels(availableVariants, modelConfig?.options ?? []);
		}

		const existing = this._sessions.get(sessionId);
		const now = Date.now();
		const session = existing ?? {
			sessionId,
			cwd,
			model: modelConfig?.currentValue || result?.models?.currentModelId || "",
			thoughtLevel: undefined,
			availableEfforts: [],
			mode: result?.modes?.currentModeId || "default",
			turnCount: 0,
			createdAt: now,
			lastUsedAt: now,
		};
		session.cwd = cwd;
		session.lastUsedAt = now;
		this._applyConfigOptions(session, result?.configOptions);
		this._sessions.set(sessionId, session);
		return session;
	}

	_applyConfigOptions(session, configOptions) {
		if (!Array.isArray(configOptions)) return;
		for (const opt of configOptions) {
			if (!opt || typeof opt !== "object") continue;
			if (opt.id === "model" && typeof opt.currentValue === "string") {
				session.model = opt.currentValue;
			} else if (opt.id === "thought_level") {
				if (typeof opt.currentValue === "string") session.thoughtLevel = opt.currentValue;
				if (Array.isArray(opt.options)) {
					session.availableEfforts = opt.options.map((o) => o?.value).filter((v) => typeof v === "string");
				}
			} else if (opt.id === "mode" && typeof opt.currentValue === "string") {
				session.mode = opt.currentValue;
			}
		}
	}

	_handleNotification(method, params) {
		if (method !== "session/update") return;
		const sessionId = params?.sessionId;
		const update = params?.update;
		if (!sessionId || !update || typeof update !== "object") return;

		const kind = update.sessionUpdate;
		const session = this._sessions.get(sessionId);

		if (kind === "config_option_update" && session) {
			this._applyConfigOptions(session, update.configOptions);
			return;
		}
		if (kind === "current_mode_update" && session && typeof update.currentModeId === "string") {
			session.mode = update.currentModeId;
			return;
		}

		const turn = this._activeTurns.get(sessionId);
		if (!turn || turn.fenced) return;

		if (kind === "agent_message_chunk") {
			const text = extractTextFromContent(update.content);
			if (text) {
				turn.text += text;
				turn.onUpdate?.({ type: "text_delta", text, sessionId });
			}
			return;
		}

		if (kind === "agent_thought_chunk") {
			const text = extractTextFromContent(update.content);
			if (text) {
				turn.thought += text;
				turn.onUpdate?.({ type: "thought_delta", text, sessionId });
			}
			return;
		}

		if (kind === "tool_call" || kind === "tool_call_update") {
			const toolCallId = update.toolCallId || `tc-${turn.toolCalls.size + 1}`;
			const prev = turn.toolCalls.get(toolCallId);
			const next = {
				toolCallId,
				title: update.title ?? prev?.title ?? "Tool call",
				kind: update.kind ?? prev?.kind ?? "other",
				status: update.status ?? prev?.status ?? "pending",
				locations: Array.isArray(update.locations) ? update.locations : prev?.locations ?? [],
				content: Array.isArray(update.content) ? update.content : prev?.content ?? [],
				rawInput: update.rawInput ?? prev?.rawInput,
				rawOutput: update.rawOutput ?? prev?.rawOutput,
			};
			turn.toolCalls.set(toolCallId, next);

			const dedupeKey = `${kind}:${toolCallId}:${next.status}:${next.title}`;
			if (kind === "tool_call" && turn.seenUpdateKeys.has(dedupeKey)) return;
			turn.seenUpdateKeys.add(dedupeKey);

			turn.onUpdate?.({
				type: kind === "tool_call" ? "tool_call_start" : "tool_call_update",
				toolCall: next,
				sessionId,
			});
			return;
		}

		if (kind === "plan") {
			const entries = Array.isArray(update.entries)
				? update.entries
						.filter((e) => e && typeof e === "object" && typeof e.content === "string" && e.content.trim())
						.map((e) => ({
							content: e.content.trim(),
							status: typeof e.status === "string" && e.status.trim() ? e.status.trim() : "pending",
							...(typeof e.priority === "string" && e.priority.trim() ? { priority: e.priority.trim() } : {}),
						}))
				: [];
			turn.plan = entries;
			turn.onUpdate?.({ type: "plan", entries, sessionId });
			return;
		}

		if (kind === "usage_update") {
			if (typeof update.size === "number" && Number.isFinite(update.size) && update.size > 0) {
				turn.contextWindow = update.size;
			}
			if (typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0) {
				if (update.used > 0) {
					const prevPeak = Math.max(
						typeof session?.contextTokens === "number" ? session.contextTokens : 0,
						turn.peakContextTokens || 0,
					);
					if (prevPeak >= 16_000 && update.used <= prevPeak * 0.75 && prevPeak - update.used >= 8_000) {
						const compaction = {
							beforeTokens: prevPeak,
							afterTokens: update.used,
							contextWindow: turn.contextWindow ?? session?.contextWindow,
						};
						turn.compactions.push(compaction);
						turn.peakContextTokens = update.used;
						if (session) session.contextTokens = update.used;
						turn.onUpdate?.({
							type: "compaction",
							...compaction,
							sessionId,
						});
					} else {
						turn.peakContextTokens = Math.max(turn.peakContextTokens || 0, update.used);
					}
					turn.contextTokens = update.used;
				} else if (turn.contextTokens === undefined) {
					turn.contextTokens = 0;
				}
			}
			const turnUsage = update.usage ?? update._meta?.antigravity?.turnUsage;
			if (turnUsage && typeof turnUsage === "object") {
				turn.usage = turnUsage;
			}
			turn.onUpdate?.({
				type: "usage",
				usage: turn.usage,
				contextTokens: turn.contextTokens,
				contextWindow: turn.contextWindow,
				sessionId,
			});
			return;
		}

		if (kind === "session_info_update") {
			turn.onUpdate?.({ type: "session_info", title: update.title, sessionId });
		}
	}

	async _handleServerRequest(method, params) {
		if (method === "session/request_permission") {
			const sessionId = params?.sessionId;
			const turn = sessionId ? this._activeTurns.get(sessionId) : undefined;
			const options = Array.isArray(params?.options) ? params.options : [];
			const req = {
				sessionId: sessionId ?? "",
				toolCall: params?.toolCall ?? {},
				options,
				signal: turn?.signal,
			};

			// If the turn was already cancelled/fenced, cancel immediately.
			if (turn?.fenced) {
				return { outcome: { outcome: "cancelled" } };
			}

			const handler = turn?.onPermissionRequest ?? this.onPermissionRequest;
			if (!handler) {
				return failClosedPermission(options);
			}

			const client = this._client;
			client?.pauseTimeoutsForSession?.(sessionId);
			try {
				const decision = await handler(req);
				if (turn?.fenced) {
					return { outcome: { outcome: "cancelled" } };
				}
				if (decision?.outcome) return decision;
				if (typeof decision?.optionId === "string") {
					return { outcome: { outcome: "selected", optionId: decision.optionId } };
				}
				return failClosedPermission(options);
			} catch {
				return failClosedPermission(options);
			} finally {
				client?.resumeTimeoutsForSession?.(sessionId);
			}
		}

		const err = new Error(`Unsupported ACP client method: ${method}`);
		err.code = -32601;
		throw err;
	}
}

export function failClosedPermission(options) {
	const reject = Array.isArray(options)
		? options.find((o) => o?.kind === "reject_once" || o?.kind === "reject_always")
		: undefined;
	if (reject?.optionId) {
		return { outcome: { outcome: "selected", optionId: reject.optionId } };
	}
	return { outcome: { outcome: "cancelled" } };
}

export function extractTextFromContent(content) {
	if (!content) return "";
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content.map(extractTextFromContent).filter(Boolean).join("");
	}
	if (content.type === "text" && typeof content.text === "string") {
		return content.text;
	}
	if (content.type === "content" && content.content) {
		return extractTextFromContent(content.content);
	}
	return "";
}

/**
 * Format a concise single-line summary of an ACP tool call for display.
 * @param {{ title?: string, kind?: string, status?: string, locations?: Array<{ path?: string, line?: number }> }} tc
 */
export function formatToolCallSummary(tc) {
	const status = tc.status || "running";
	const icon =
		status === "completed" ? "✓" : status === "failed" ? "✗" : status === "in_progress" ? "⋯" : "•";
	const title = sanitizeDiagnostic(tc.title || tc.kind || "tool");
	const loc = tc.locations?.[0]?.path ? ` (${tc.locations[0].path})` : "";
	return `${icon} [agy] ${title}${loc} [${status}]`;
}

/**
 * Render diff blocks inside an ACP tool call content array, if present.
 * @param {{ content?: Array<Record<string, unknown>> }} tc
 */
export function formatToolCallDiffs(tc) {
	if (!Array.isArray(tc.content) || tc.content.length === 0) return "";
	const parts = [];
	for (const block of tc.content) {
		if (!block || typeof block !== "object") continue;
		if (block.type === "diff") {
			const path = block.path || "file";
			const oldLen = typeof block.oldText === "string" ? block.oldText.split("\n").length : 0;
			const newLen = typeof block.newText === "string" ? block.newText.split("\n").length : 0;
			parts.push(`diff: ${path} (${oldLen} -> ${newLen} lines)`);
		}
	}
	return parts.join("\n");
}
