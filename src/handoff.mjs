const DEFAULT_MAX_CHARS = 24_000;
const DEFAULT_MAX_MESSAGES = 20;
const DEFAULT_MAX_PER_MESSAGE_CHARS = 4_000;

/**
 * Extract plain readable text from a user/assistant/summary message without
 * copying hidden chain-of-thought or giant raw tool payloads.
 * @param {Record<string, unknown>} msg
 * @returns {{ text: string, truncated: boolean }}
 */
function summarizeMessage(msg) {
	if (!msg || typeof msg !== "object") return { text: "", truncated: false };
	const role = msg.role;

	if (role === "compactionSummary" || role === "branchSummary") {
		const text = typeof msg.summary === "string" ? msg.summary : extractText(msg.content);
		return {
			text: text.trim()
				? `[${role === "compactionSummary" ? "OMP compaction summary" : "OMP branch summary"}]\n${text.trim()}`
				: "",
			truncated: false,
		};
	}

	if (role === "user") {
		const text = extractText(msg.content).trim();
		const hasImages = Array.isArray(msg.content) && msg.content.some((b) => b?.type === "image");
		if (!text && !hasImages) return { text: "", truncated: false };
		return {
			text: `User: ${text}${hasImages ? (text ? " " : "") + "[attached image(s)]" : ""}`,
			truncated: false,
		};
	}

	if (role === "assistant") {
		const providerLabel = msg.provider ? `${msg.provider}${msg.model ? `/${msg.model}` : ""}` : msg.model || "other";
		const parts = [];
		const toolNames = [];
		if (typeof msg.content === "string") {
			if (msg.content.trim()) parts.push(msg.content.trim());
		} else if (Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (!block || typeof block !== "object") continue;
				if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
					parts.push(block.text.trim());
				} else if (block.type === "toolCall" && typeof block.name === "string") {
					toolNames.push(block.name);
				}
			}
		}
		if (toolNames.length > 0) {
			parts.push(`[called tools: ${toolNames.join(", ")}]`);
		}
		if (parts.length === 0) return { text: "", truncated: false };
		return { text: `Assistant (${providerLabel}): ${parts.join("\n")}`, truncated: false };
	}

	if (role === "toolResult") {
		const name = typeof msg.toolName === "string" ? msg.toolName : "tool";
		const raw = extractText(msg.content).trim();
		const status = msg.isError ? "error" : "ok";
		if (!raw) return { text: `[tool result: ${name} -> ${status}]`, truncated: false };
		const truncated = raw.length > 240;
		const preview = truncated ? `${raw.slice(0, 240).replace(/\s+/g, " ")}… (${raw.length} chars)` : raw.replace(/\s+/g, " ");
		return { text: `[tool result: ${name} -> ${status}: ${preview}]`, truncated };
	}

	return { text: "", truncated: false };
}

function extractText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join("\n");
}

function hasNonEmptyAssistantContent(msg) {
	const content = msg?.content;
	if (typeof content === "string") return content.trim().length > 0;
	if (!Array.isArray(content)) return false;
	return content.some((b) => {
		if (!b || typeof b !== "object") return false;
		if (b.type === "text" && typeof b.text === "string" && b.text.trim().length > 0) return true;
		if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim().length > 0) return true;
		if (b.type === "toolCall" && typeof b.name === "string" && b.name.trim().length > 0) return true;
		return false;
	});
}

function truncateMiddle(text, maxChars) {
	if (text.length <= maxChars) return text;
	const keepHead = Math.floor(maxChars * 0.65);
	const keepTail = Math.max(0, maxChars - keepHead - 40);
	const omitted = text.length - keepHead - keepTail;
	return `${text.slice(0, keepHead)}\n… [${omitted} chars omitted] …\n${text.slice(text.length - keepTail)}`;
}

/**
 * Build an explicit, bounded handoff prefix containing OMP messages between the
 * last completed `agy` assistant message and the latest user message.
 *
 * Returns `null` when:
 * - there are no prior non-`agy` turns in that gap (continuous `agy` chat), so
 *   Antigravity's native prompt cache is left untouched; or
 * - `lastUserIndex` cannot be found.
 *
 * @param {Array<Record<string, unknown>>} messages
 * @param {object} [opts]
 * @param {string} [opts.providerId]
 * @param {number} [opts.maxChars]
 * @param {number} [opts.maxMessages]
 * @param {number} [opts.maxPerMessageChars]
 * @param {boolean} [opts.includeAllPrior=false] Include all kept prior turns (including prior agy turns), e.g. after a rewind starts a fresh ACP session.
 * @param {boolean} [opts.treatPartialAgyAsSynced=false] Treat a prior interrupted/errored `agy` turn that already produced output as synced (when reusing/resuming the same ACP session).
 * @param {string} [opts.sessionLogPath] Optional absolute path to the full OMP JSONL session log so Antigravity can inspect omitted/truncated turns on demand.
 * @returns {{ text: string, includedCount: number, omittedCount: number, truncated: boolean } | null}
 */
export function buildHandoffPrefix(messages, opts = {}) {
	if (!Array.isArray(messages) || messages.length < 2) return null;
	const providerId = opts.providerId ?? "agy";
	const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
	const maxMessages = opts.maxMessages ?? DEFAULT_MAX_MESSAGES;
	const maxPerMessageChars = opts.maxPerMessageChars ?? DEFAULT_MAX_PER_MESSAGE_CHARS;
	const includeAllPrior = opts.includeAllPrior === true;
	const treatPartialAgyAsSynced = opts.treatPartialAgyAsSynced === true;
	const sessionLogPath =
		typeof opts.sessionLogPath === "string" && opts.sessionLogPath.trim() ? opts.sessionLogPath.trim() : "";

	let lastUserIdx = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role === "user") {
			lastUserIdx = i;
			break;
		}
	}
	if (lastUserIdx <= 0) return null;

	// Find the most recent synced assistant message from Antigravity before lastUserIdx
	// (unless includeAllPrior is set, e.g. when a rewind created a fresh ACP session).
	// When reusing/resuming the same ACP session, an interrupted/errored agy turn that
	// already produced output already delivered prior context to Antigravity, so don't
	// re-inject the pre-turn handoff block.
	let startIdx = 0;
	if (!includeAllPrior) {
		for (let i = lastUserIdx - 1; i >= 0; i--) {
			const m = messages[i];
			if (m?.role !== "assistant" || m.provider !== providerId) continue;
			const completed = m.stopReason !== "aborted" && m.stopReason !== "error";
			if (completed || (treatPartialAgyAsSynced && hasNonEmptyAssistantContent(m))) {
				startIdx = i + 1;
				break;
			}
		}
	}

	const slice = messages.slice(startIdx, lastUserIdx);
	if (slice.length === 0) return null;

	// Normally only inject a handoff when a non-agy agent (or compaction/branch summary)
	// actually produced messages in the gap — never on pure agy-to-agy turns or aborted retries.
	// When includeAllPrior is true (fresh session after rewind), include kept completed turns.
	const summaries = [];
	let hasRelevantContext = false;
	let anyTruncated = false;
	for (const msg of slice) {
		if (msg?.role === "assistant" && (msg.stopReason === "aborted" || msg.stopReason === "error")) {
			continue;
		}
		if (!includeAllPrior && msg?.role === "assistant" && msg.provider === providerId) continue;
		const { text: rendered, truncated } = summarizeMessage(msg);
		if (!rendered) continue;
		if (msg.role === "assistant" || msg.role === "compactionSummary" || msg.role === "branchSummary") {
			hasRelevantContext = true;
		}
		if (truncated || rendered.length > maxPerMessageChars) {
			anyTruncated = true;
		}
		summaries.push(truncateMiddle(rendered, maxPerMessageChars));
	}
	if (!hasRelevantContext || summaries.length === 0) return null;

	// Keep the most recent messages that fit within maxMessages and maxChars.
	const kept = [];
	let totalChars = 0;
	for (let i = summaries.length - 1; i >= 0 && kept.length < maxMessages; i--) {
		const entry = summaries[i];
		const cost = entry.length + 2;
		if (kept.length > 0 && totalChars + cost > maxChars) break;
		if (cost > maxChars) anyTruncated = true;
		kept.unshift(cost > maxChars ? truncateMiddle(entry, maxChars) : entry);
		totalChars += kept[0].length + 2;
	}

	const omittedCount = summaries.length - kept.length;
	if (omittedCount > 0) anyTruncated = true;

	const headerParts = [
		includeAllPrior
			? `[Context handoff from Oh My Pi — ${kept.length} prior message(s) on the current rewound branch.`
			: `[Context handoff from Oh My Pi — ${kept.length} message(s) since the last Antigravity turn.`,
	];
	if (omittedCount > 0) {
		headerParts.push(`${omittedCount} older message(s) omitted for length.`);
	}
	headerParts.push(
		includeAllPrior
			? "A fresh Antigravity ACP session was started after rewinding/editing history; verify any current file/repo state directly if needed.]"
			: "These occurred outside Antigravity; verify any current file/repo state directly if needed.]",
	);

	const headerLines = [headerParts.join(" ")];
	if (sessionLogPath) {
		headerLines.push(
			anyTruncated
				? `[Full untruncated OMP session log (JSONL) — read to inspect omitted or truncated turns/tool outputs: ${sessionLogPath}]`
				: `[Full OMP session log (JSONL): ${sessionLogPath}]`,
		);
	}

	const text = [...headerLines, "", ...kept, "", "[Current user request]"].join("\n");
	return { text, includedCount: kept.length, omittedCount, truncated: anyTruncated };
}
