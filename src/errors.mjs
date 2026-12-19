export class AcpError extends Error {
	/**
	 * @param {string} message
	 * @param {object} [opts]
	 * @param {string} [opts.kind]
	 * @param {number|string} [opts.code]
	 * @param {string} [opts.actionHint]
	 * @param {boolean} [opts.retryable]
	 * @param {unknown} [opts.data]
	 */
	constructor(message, opts = {}) {
		super(message);
		this.name = "AcpError";
		this.kind = opts.kind ?? "rpc_error";
		this.code = opts.code;
		this.actionHint = opts.actionHint;
		this.retryable = opts.retryable ?? false;
		this.data = opts.data;
	}

	toUserMessage() {
		return this.actionHint ? `${this.message}\n${this.actionHint}` : this.message;
	}
}

/**
 * Redact token-like substrings before surfacing diagnostics or stderr.
 * @param {string} text
 * @returns {string}
 */
export function sanitizeDiagnostic(text) {
	if (typeof text !== "string" || !text) return "";
	return text
		.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
		.replace(/\b(ya29\.[A-Za-z0-9._-]{10,})\b/g, "[REDACTED_OAUTH_TOKEN]")
		.replace(/\b(AIza[0-9A-Za-z_-]{20,})\b/g, "[REDACTED_API_KEY]")
		.replace(/\b(sk-[A-Za-z0-9_-]{16,})\b/g, "[REDACTED_API_KEY]")
		.replace(/("?(?:access_token|refresh_token|id_token|api_key|apiKey|authorization)"?\s*[:=]\s*"?)[^"\s,}]+/gi, "$1[REDACTED]");
}

/**
 * Classify a JSON-RPC error object into a structured, non-retrying AcpError.
 * @param {{ code?: number|string, message?: string, data?: unknown }} err
 * @returns {AcpError}
 */
export function classifyRpcError(err) {
	const code = err?.code;
	const rawMessage = typeof err?.message === "string" && err.message ? err.message : "ACP request failed";
	const message = sanitizeDiagnostic(rawMessage);
	const detail = typeof err?.data === "string" ? sanitizeDiagnostic(err.data) : "";
	const combined = `${message} ${detail}`;

	if (
		code === -32000 ||
		/\b(authentication required|unauthenticated|not logged in|login required|sign in required|credentials? (?:missing|expired|invalid))\b/i.test(
			combined,
		)
	) {
		return new AcpError(`Antigravity authentication required: ${message}`, {
			kind: "auth_required",
			code,
			retryable: false,
			actionHint: 'Run "agy acp --login" (or "agy login") in a terminal, then retry.',
		});
	}

	if (code === -32002 || /\bsession not found\b/i.test(combined)) {
		return new AcpError(`Antigravity session not found: ${message}`, {
			kind: "session_not_found",
			code,
			retryable: false,
			actionHint: "Start a new session with /agy new or choose an existing one via /agy sessions.",
		});
	}

	if (
		/\b(quota|rate limit|resource_exhausted|too many requests|limit exceeded|limit reached|exhausted|429)\b/i.test(
			combined,
		)
	) {
		return new AcpError(`Antigravity quota or rate limit reached: ${message}`, {
			kind: "quota_exhausted",
			code,
			retryable: false,
			actionHint: "No automatic retry or metered API fallback was performed. Check /agy usage.",
		});
	}

	if (
		/\b(suspend(?:ed|sion)?|disabled|banned?|policy|terms|violation|ineligible|entitlement|forbidden|access denied|403|blocked|appeal)\b/i.test(
			combined,
		)
	) {
		return new AcpError(`Antigravity access restricted or policy refusal: ${message}`, {
			kind: "policy_suspended",
			code,
			retryable: false,
			actionHint: "Stop and review your Antigravity account status or official appeal path before retrying.",
		});
	}

	return new AcpError(`Antigravity ACP error${code !== undefined ? ` (${code})` : ""}: ${message}`, {
		kind: "rpc_error",
		code,
		retryable: false,
		data: err?.data,
	});
}
