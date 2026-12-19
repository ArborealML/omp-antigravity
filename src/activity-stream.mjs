import { sanitizeDiagnostic } from "./errors.mjs";
import { formatToolCallDiffs } from "./session-manager.mjs";

function statusIcon(status) {
	switch (String(status || "").toLowerCase()) {
		case "completed":
		case "done":
			return "✓";
		case "failed":
		case "error":
		case "cancelled":
			return "✗";
		case "in_progress":
		case "running":
			return "●";
		default:
			return "○";
	}
}

function cleanInline(text, maxChars = 120) {
	const cleaned = sanitizeDiagnostic(String(text || ""))
		.replace(/\s+/g, " ")
		.trim();
	if (cleaned.length <= maxChars) return cleaned;
	return `${cleaned.slice(0, Math.max(0, maxChars - 1))}…`;
}

function formatLocation(locations) {
	const first = Array.isArray(locations) ? locations[0] : null;
	if (!first || typeof first.path !== "string" || !first.path) return "";
	return typeof first.line === "number" ? `${first.path}:${first.line}` : first.path;
}

function isTerminalFailure(status) {
	const s = String(status || "").toLowerCase();
	return s === "failed" || s === "error" || s === "cancelled";
}

function isTerminalSuccess(status) {
	const s = String(status || "").toLowerCase();
	return s === "completed" || s === "done";
}

/**
 * Stateful per-turn formatter that turns ACP tool calls, diffs, plan updates,
 * and live steering events into compact inline Markdown lines for the OMP
 * session log view (instead of pinning a bottom widget above the editor).
 */
export function createInlineActivityFormatter() {
	/** @type {Map<string, { emittedStart: boolean, emittedFailure: boolean, emittedDiffs: Set<string> }>} */
	const seenTools = new Map();
	let lastPlanSignature = "";

	return {
		/**
		 * Format a tool_call_start / tool_call_update event into inline log line(s),
		 * returning "" when the update adds no new user-visible information.
		 * @param {any} tc
		 * @returns {string}
		 */
		formatToolEvent(tc) {
			if (!tc || typeof tc !== "object") return "";
			const id = tc.toolCallId || `tc-${seenTools.size + 1}`;
			let state = seenTools.get(id);
			if (!state) {
				state = { emittedStart: false, emittedFailure: false, emittedDiffs: new Set() };
				seenTools.set(id, state);
			}

			const title = cleanInline(tc.title || tc.kind || "tool", 100);
			const loc = formatLocation(tc.locations);
			const status = String(tc.status || "in_progress");
			const diffText = formatToolCallDiffs(tc);
			const newDiffs = diffText
				? diffText
						.split("\n")
						.map((d) => d.trim())
						.filter((d) => d && !state.emittedDiffs.has(d))
				: [];

			const out = [];

			if (!state.emittedStart) {
				state.emittedStart = true;
				const icon = isTerminalFailure(status) ? "✗" : isTerminalSuccess(status) ? "✓" : "•";
				const statusSuffix = isTerminalFailure(status) ? ` [${status}]` : "";
				const locSuffix = loc ? ` (\`${cleanInline(loc, 80)}\`)` : "";
				out.push(`> ${icon} **[agy]** \`${title}\`${locSuffix}${statusSuffix}`);
				if (isTerminalFailure(status)) {
					state.emittedFailure = true;
				}
			} else if (isTerminalFailure(status) && !state.emittedFailure) {
				state.emittedFailure = true;
				out.push(`> ✗ **[agy]** \`${title}\` [${status}]`);
			}

			for (const d of newDiffs) {
				state.emittedDiffs.add(d);
				out.push(`> ✓ **[agy]** \`${cleanInline(d, 120)}\``);
			}

			return out.join("\n");
		},

		/**
		 * Format an ACP `plan` update into a compact inline checklist, deduplicating
		 * identical refreshes.
		 * @param {Array<{ content: string, status?: string }>} entries
		 * @returns {string}
		 */
		formatPlanEvent(entries) {
			if (!Array.isArray(entries) || entries.length === 0) return "";
			const normalized = entries
				.filter((e) => e && typeof e === "object" && typeof e.content === "string" && e.content.trim())
				.map((e) => ({
					content: cleanInline(e.content, 100),
					status: typeof e.status === "string" && e.status.trim() ? e.status.trim() : "pending",
				}));
			if (normalized.length === 0) return "";

			const sig = normalized.map((e) => `${e.status}:${e.content}`).join("|");
			if (sig === lastPlanSignature) return "";
			lastPlanSignature = sig;

			return [
				"> **Antigravity plan:**",
				...normalized.map((e) => `> - ${statusIcon(e.status)} ${e.content}`),
			].join("\n");
		},

		/**
		 * Format a live steering message injected into the active Antigravity turn.
		 * @param {string} text
		 * @returns {string}
		 */
		formatSteerEvent(text) {
			const preview = cleanInline(text, 240);
			if (!preview) return "";
			return `> ↳ **Steered Antigravity:** ${preview}`;
		},

		/**
		 * Format a native Antigravity context-compaction event detected via a drop
		 * in `usage_update.used` on the same ACP session.
		 * @param {{ beforeTokens: number, afterTokens: number, contextWindow?: number }} info
		 * @returns {string}
		 */
		formatCompactionEvent(info) {
			if (!info || typeof info.beforeTokens !== "number" || typeof info.afterTokens !== "number") {
				return "";
			}
			const before = formatCompactTokens(info.beforeTokens);
			const after = formatCompactTokens(info.afterTokens);
			const win =
				typeof info.contextWindow === "number" && info.contextWindow > 0
					? ` / ${formatCompactTokens(info.contextWindow)}`
					: "";
			return `> ♻ **[agy]** Native context compacted (${before} → ${after}${win})`;
		},
	};
}

export function formatCompactTokens(n) {
	if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "0";
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
	return String(Math.trunc(n));
}
