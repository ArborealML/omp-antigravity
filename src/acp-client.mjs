import { spawn } from "node:child_process";
import { AcpError, classifyRpcError, sanitizeDiagnostic } from "./errors.mjs";

const MAX_STDERR_LINES = 80;
const SHUTDOWN_GRACE_MS = 1_500;

/**
 * Generic JSON-RPC 2.0 over stdio client for the Agent Client Protocol (ACP).
 * Handles partial chunks, oversized frames, malformed JSON, stderr isolation,
 * server-initiated requests (such as session/request_permission), timeouts,
 * cancellation, and clean child teardown.
 */
export class AcpClient {
	/**
	 * @param {object} options
	 * @param {string} options.command
	 * @param {string[]} options.args
	 * @param {string} options.cwd
	 * @param {NodeJS.ProcessEnv} [options.env]
	 * @param {number} [options.requestTimeoutMs]
	 * @param {number} [options.maxFrameBytes]
	 * @param {(method: string, params: unknown) => void} [options.onNotification]
	 * @param {(method: string, params: unknown) => Promise<unknown>} [options.onServerRequest]
	 * @param {(err: AcpError) => void} [options.onProtocolError]
	 * @param {(info: { code: number|null, signal: NodeJS.Signals|null, stderr: string }) => void} [options.onExit]
	 * @param {typeof spawn} [options.spawnFn]
	 */
	constructor(options) {
		this.command = options.command;
		this.args = options.args ?? [];
		this.cwd = options.cwd;
		this.env = options.env ?? process.env;
		this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
		this.maxFrameBytes = options.maxFrameBytes ?? 16 * 1024 * 1024;
		this.onNotification = options.onNotification;
		this.onServerRequest = options.onServerRequest;
		this.onProtocolError = options.onProtocolError;
		this.onExit = options.onExit;
		this._spawn = options.spawnFn ?? spawn;

		this._proc = null;
		this._nextId = 1;
		this._pending = new Map();
		this._stdoutBuf = Buffer.alloc(0);
		this._discardingOversized = false;
		this._stderrLines = [];
		this._stderrPartial = "";
		this._closed = false;
		this._initialized = false;
		this._initResult = null;
		this._exited = false;
		this._exitInfo = null;
	}

	get isAlive() {
		return Boolean(this._proc && !this._exited && !this._closed);
	}

	get initResult() {
		return this._initResult;
	}

	get stderrTail() {
		const lines = this._stderrPartial ? [...this._stderrLines, this._stderrPartial] : this._stderrLines;
		return sanitizeDiagnostic(lines.join("\n").trim());
	}

	/**
	 * Spawn the subprocess and wire stdio handlers.
	 */
	start() {
		if (this._proc) return;
		if (this._closed) {
			throw new AcpError("Cannot restart a closed ACP client.", { kind: "closed" });
		}

		const proc = this._spawn(this.command, this.args, {
			cwd: this.cwd,
			env: this.env,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		this._proc = proc;

		proc.stdout?.on("data", (chunk) => this._onStdoutData(chunk));
		proc.stderr?.on("data", (chunk) => this._onStderrData(chunk));
		proc.stdin?.on("error", (err) => {
			if (this._closed || this._exited) return;
			this._failAllPending(
				new AcpError(`Failed writing to ACP subprocess stdin: ${sanitizeDiagnostic(err.message)}`, {
					kind: "process_exit",
				}),
			);
		});

		proc.on("error", (err) => {
			this._exited = true;
			const isNotFound = err?.code === "ENOENT";
			const acpErr = new AcpError(
				isNotFound
					? `ACP executable not found: "${this.command}".`
					: `Failed to spawn ACP executable "${this.command}": ${sanitizeDiagnostic(err.message)}`,
				{
					kind: isNotFound ? "binary_not_found" : "spawn_error",
					actionHint: isNotFound
						? "Install the official Antigravity CLI (agy) or set `command` in ~/.omp/agent/antigravity.json."
						: undefined,
				},
			);
			this._failAllPending(acpErr);
			this.onExit?.({ code: null, signal: null, stderr: this.stderrTail });
		});

		proc.on("exit", (code, signal) => {
			if (this._exited) return;
			this._exited = true;
			this._exitInfo = { code, signal };
			const tail = this.stderrTail;
			const summary =
				signal != null
					? `ACP subprocess exited due to signal ${signal}`
					: `ACP subprocess exited with code ${code ?? "unknown"}`;
			const detail = tail ? `\nstderr: ${tail.slice(-600)}` : "";
			this._failAllPending(
				new AcpError(`${summary}${detail}`, {
					kind: "process_exit",
					code: code ?? undefined,
				}),
			);
			this.onExit?.({ code, signal, stderr: tail });
		});
	}

	/**
	 * Perform ACP initialize handshake once.
	 * @param {{ name?: string, version?: string, clientCapabilities?: Record<string, unknown>, timeoutMs?: number }} [opts]
	 */
	async initialize(opts = {}) {
		if (this._initialized && this._initResult) return this._initResult;
		this.start();
		const result = await this.request(
			"initialize",
			{
				protocolVersion: 1,
				clientCapabilities: opts.clientCapabilities ?? {},
				clientInfo: {
					name: opts.name ?? "omp-antigravity",
					version: opts.version ?? "0.1.0",
				},
			},
			{ timeoutMs: opts.timeoutMs ?? this.requestTimeoutMs },
		);
		this._initialized = true;
		this._initResult = result;
		return result;
	}

	/**
	 * Send a JSON-RPC request and await its result.
	 * @param {string} method
	 * @param {unknown} params
	 * @param {{ timeoutMs?: number, signal?: AbortSignal, onAbort?: () => void }} [opts]
	 */
	request(method, params, opts = {}) {
		this.start();
		if (!this.isAlive || !this._proc?.stdin) {
			return Promise.reject(
				new AcpError(`ACP subprocess is not running (cannot call ${method}).`, { kind: "process_exit" }),
			);
		}

		const id = this._nextId++;
		const timeoutMs = opts.timeoutMs ?? this.requestTimeoutMs;
		const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
		if (Buffer.byteLength(payload, "utf8") > this.maxFrameBytes) {
			return Promise.reject(
				new AcpError(`Outgoing ACP frame for ${method} exceeds maxFrameBytes (${this.maxFrameBytes}).`, {
					kind: "oversized_frame",
				}),
			);
		}

		return new Promise((resolve, reject) => {
			let settled = false;
			let timer = null;
			let remainingMs = timeoutMs > 0 ? timeoutMs : 0;
			let timerStartedAt = 0;
			let pauseCount = 0;

			const cleanup = () => {
				if (timer) {
					clearTimeout(timer);
					timer = null;
				}
				if (opts.signal) {
					opts.signal.removeEventListener("abort", onAbort);
				}
				this._pending.delete(id);
			};

			const finishResolve = (value) => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(value);
			};

			const finishReject = (err) => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(err);
			};

			const onAbort = () => {
				try {
					opts.onAbort?.();
				} catch {
					// Ignore errors inside caller's abort hook.
				}
				finishReject(new AcpError(`ACP request ${method} cancelled.`, { kind: "cancelled" }));
			};

			const onTimeout = () => {
				try {
					opts.onAbort?.();
				} catch {
					// Ignore errors inside caller's abort hook.
				}
				finishReject(
					new AcpError(`ACP request ${method} timed out after ${timeoutMs}ms.`, {
						kind: "timeout",
					}),
				);
			};

			const armTimer = (delayMs) => {
				if (settled || delayMs <= 0) return;
				timerStartedAt = Date.now();
				timer = setTimeout(onTimeout, delayMs);
				if (typeof timer.unref === "function") timer.unref();
			};

			const pauseTimeout = () => {
				if (settled || timeoutMs <= 0) return;
				pauseCount += 1;
				if (pauseCount === 1 && timer) {
					clearTimeout(timer);
					timer = null;
					remainingMs = Math.max(1, remainingMs - (Date.now() - timerStartedAt));
				}
			};

			const resumeTimeout = () => {
				if (settled || timeoutMs <= 0 || pauseCount === 0) return;
				pauseCount -= 1;
				if (pauseCount === 0 && !timer) {
					armTimer(remainingMs);
				}
			};

			if (opts.signal?.aborted) {
				onAbort();
				return;
			}
			opts.signal?.addEventListener("abort", onAbort, { once: true });

			if (timeoutMs > 0) {
				armTimer(remainingMs);
			}

			this._pending.set(id, {
				method,
				sessionId: opts.sessionId ?? null,
				resolve: finishResolve,
				reject: finishReject,
				pauseTimeout,
				resumeTimeout,
			});
			this._writeRaw(payload, (writeErr) => {
				if (writeErr) {
					finishReject(
						new AcpError(`Failed to send ${method}: ${sanitizeDiagnostic(writeErr.message)}`, {
							kind: "process_exit",
						}),
					);
				}
			});
		});
	}

	/**
	 * Pause request timeout timers associated with a given ACP session
	 * (reference-counted, e.g. while waiting on user/reviewer permission approval).
	 * @param {string} sessionId
	 */
	pauseTimeoutsForSession(sessionId) {
		if (!sessionId) return;
		for (const entry of this._pending.values()) {
			if (entry.sessionId === sessionId) entry.pauseTimeout?.();
		}
	}

	/**
	 * Resume request timeout timers associated with a given ACP session.
	 * @param {string} sessionId
	 */
	resumeTimeoutsForSession(sessionId) {
		if (!sessionId) return;
		for (const entry of this._pending.values()) {
			if (entry.sessionId === sessionId) entry.resumeTimeout?.();
		}
	}

	/**
	 * Send a JSON-RPC notification (no id, no response expected).
	 * @param {string} method
	 * @param {unknown} params
	 */
	notify(method, params) {
		if (!this.isAlive || !this._proc?.stdin) return false;
		const payload = JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n";
		if (Buffer.byteLength(payload, "utf8") > this.maxFrameBytes) {
			return false;
		}
		this._writeRaw(payload);
		return true;
	}

	/**
	 * Terminate the subprocess cleanly. Safe to call multiple times.
	 */
	async close() {
		if (this._closed) return;
		this._closed = true;
		const proc = this._proc;
		if (!proc || this._exited) {
			this._failAllPending(new AcpError("ACP client closed.", { kind: "closed" }));
			return;
		}

		this._failAllPending(new AcpError("ACP client closed.", { kind: "closed" }));

		await new Promise((resolve) => {
			let done = false;
			const finish = () => {
				if (done) return;
				done = true;
				clearTimeout(termTimer);
				clearTimeout(killTimer);
				resolve();
			};

			proc.once("exit", finish);

			try {
				proc.stdin?.end();
			} catch {
				// Ignore.
			}

			const termTimer = setTimeout(() => {
				if (!this._exited) {
					try {
						proc.kill("SIGTERM");
					} catch {
						// Ignore.
					}
				}
			}, 150);
			if (typeof termTimer.unref === "function") termTimer.unref();

			const killTimer = setTimeout(() => {
				if (!this._exited) {
					try {
						proc.kill("SIGKILL");
					} catch {
						// Ignore.
					}
				}
				finish();
			}, SHUTDOWN_GRACE_MS);
			if (typeof killTimer.unref === "function") killTimer.unref();
		});
	}

	_writeRaw(payload, cb) {
		try {
			const ok = this._proc.stdin.write(payload, "utf8", cb);
			if (!ok && this._proc.stdin.listenerCount("drain") === 0) {
				// Backpressure is managed internally by Node/Bun stream buffer; attach noop drain listener.
				this._proc.stdin.once("drain", () => {});
			}
		} catch (err) {
			cb?.(err);
		}
	}

	_onStderrData(chunk) {
		const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
		const combined = this._stderrPartial + text;
		const parts = combined.split(/\r?\n/);
		this._stderrPartial = parts.pop() ?? "";
		for (const line of parts) {
			const cleaned = line.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").trimEnd();
			if (!cleaned) continue;
			this._stderrLines.push(sanitizeDiagnostic(cleaned));
			if (this._stderrLines.length > MAX_STDERR_LINES) {
				this._stderrLines.shift();
			}
		}
		if (this._stderrPartial.length > 4096) {
			this._stderrPartial = this._stderrPartial.slice(-4096);
		}
	}

	_onStdoutData(chunk) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
		let offset = 0;

		while (offset < buf.length) {
			const nl = buf.indexOf(0x0a, offset);
			if (nl === -1) {
				const slice = buf.subarray(offset);
				if (this._discardingOversized) {
					return;
				}
				if (this._stdoutBuf.length + slice.length > this.maxFrameBytes) {
					this._stdoutBuf = Buffer.alloc(0);
					this._discardingOversized = true;
					this._emitProtocolError(
						new AcpError(`Incoming ACP frame exceeded maxFrameBytes (${this.maxFrameBytes}).`, {
							kind: "oversized_frame",
						}),
					);
					return;
				}
				this._stdoutBuf = this._stdoutBuf.length === 0 ? Buffer.from(slice) : Buffer.concat([this._stdoutBuf, slice]);
				return;
			}

			const part = buf.subarray(offset, nl);
			offset = nl + 1;

			if (this._discardingOversized) {
				this._discardingOversized = false;
				this._stdoutBuf = Buffer.alloc(0);
				continue;
			}

			if (this._stdoutBuf.length + part.length > this.maxFrameBytes) {
				this._stdoutBuf = Buffer.alloc(0);
				this._emitProtocolError(
					new AcpError(`Incoming ACP frame exceeded maxFrameBytes (${this.maxFrameBytes}).`, {
						kind: "oversized_frame",
					}),
				);
				continue;
			}

			const lineBuf = this._stdoutBuf.length === 0 ? part : Buffer.concat([this._stdoutBuf, part]);
			this._stdoutBuf = Buffer.alloc(0);
			const line = lineBuf.toString("utf8").replace(/\r$/, "").trim();
			if (!line) continue;
			this._handleLine(line);
		}
	}

	_handleLine(line) {
		let msg;
		try {
			msg = JSON.parse(line);
		} catch (err) {
			this._emitProtocolError(
				new AcpError(
					`Malformed JSON-RPC frame from ACP server: ${err instanceof Error ? err.message : String(err)}`,
					{ kind: "malformed_frame" },
				),
			);
			return;
		}

		if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
			this._emitProtocolError(
				new AcpError("Malformed JSON-RPC frame: expected JSON object.", { kind: "malformed_frame" }),
			);
			return;
		}

		const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined && msg.id !== null;
		const hasMethod = typeof msg.method === "string";

		// Response to our request
		if (hasId && !hasMethod) {
			const pending = this._pending.get(msg.id);
			if (!pending) return;
			if (msg.error) {
				pending.reject(classifyRpcError(msg.error));
			} else {
				pending.resolve(msg.result);
			}
			return;
		}

		// Server-initiated request (expects response)
		if (hasId && hasMethod) {
			void this._handleServerRequest(msg.id, msg.method, msg.params);
			return;
		}

		// Notification
		if (hasMethod) {
			try {
				this.onNotification?.(msg.method, msg.params);
			} catch {
				// Never let observer exceptions crash stdio dispatch.
			}
			return;
		}

		this._emitProtocolError(
			new AcpError("Malformed JSON-RPC frame: missing method and id.", { kind: "malformed_frame" }),
		);
	}

	async _handleServerRequest(id, method, params) {
		if (!this.onServerRequest) {
			this._sendResponse(id, undefined, { code: -32601, message: `Method not implemented: ${method}` });
			return;
		}
		try {
			const result = await this.onServerRequest(method, params);
			this._sendResponse(id, result ?? {});
		} catch (err) {
			const code = typeof err?.code === "number" ? err.code : -32001;
			const message = sanitizeDiagnostic(err instanceof Error ? err.message : String(err));
			this._sendResponse(id, undefined, { code, message });
		}
	}

	_sendResponse(id, result, error) {
		if (!this.isAlive || !this._proc?.stdin) return;
		const body = error ? { jsonrpc: "2.0", id, error } : { jsonrpc: "2.0", id, result };
		this._writeRaw(JSON.stringify(body) + "\n");
	}

	_emitProtocolError(err) {
		try {
			this.onProtocolError?.(err);
		} catch {
			// Never propagate.
		}
	}

	_failAllPending(err) {
		for (const pending of this._pending.values()) {
			pending.reject(err);
		}
		this._pending.clear();
	}
}
