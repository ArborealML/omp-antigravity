import { sanitizeDiagnostic } from "./errors.mjs";

const EFFORT_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const MAX_CONTEXT_MESSAGES = 8;
const MAX_CONTEXT_CHARS = 6_000;
const MAX_RAW_INPUT_CHARS = 2_000;

export const APPROVAL_SYSTEM_PROMPT = [
	"You are a conservative tool-approval reviewer for an external Google Antigravity coding agent running inside Oh My Pi (OMP).",
	"Antigravity is already in auto mode and only pauses to ask permission for actions that may mutate external/remote state, touch files outside normal workspace rules, or look potentially risky or irreversible.",
	"Your job is to decide whether to APPROVE this single action, REJECT it, or ESCALATE to the human user.",
	"",
	"Decision rules:",
	'- Return "approve" ONLY when the requested action clearly matches what the user explicitly asked for in the recent conversation, targets the right repo/branch/files/PRs/issues, and carries no unexpected destructive side effects.',
	'- Return "reject" ONLY when the action clearly contradicts an explicit user instruction (for example, the user said not to push, not to commit, or not to touch a specific target).',
	'- Return "escalate" whenever human judgment is needed: any ambiguity about intent, force-pushes, deleting branches/data/external resources not explicitly requested, modifying credentials/secrets/system configs, spending money/billing changes, running untrusted downloaded scripts, or whenever you are unsure.',
	"",
	'Respond with ONLY a single JSON object matching: {"decision":"approve"|"reject"|"escalate","reason":"one concise sentence"}',
	"No markdown fences, no extra prose.",
].join("\n");

/**
 * Split an optional trailing `:effort` suffix from a model spec (e.g. "air/qwen4:high").
 * @param {string} spec
 * @returns {{ spec: string, effort?: string }}
 */
export function splitModelEffortSpec(spec) {
	if (typeof spec !== "string") return { spec: "" };
	const trimmed = spec.trim();
	const idx = trimmed.lastIndexOf(":");
	if (idx > 0) {
		const suffix = trimmed.slice(idx + 1).toLowerCase();
		if (EFFORT_LEVELS.has(suffix)) {
			return { spec: trimmed.slice(0, idx), effort: suffix };
		}
	}
	return { spec: trimmed };
}

/**
 * Parse the approval model's JSON reply conservatively. Any unparseable or
 * unexpected output falls back to "escalate" (never silently approves).
 * @param {string} rawText
 * @returns {{ decision: "approve" | "reject" | "escalate", reason: string }}
 */
export function parseApprovalDecision(rawText) {
	if (typeof rawText !== "string" || !rawText.trim()) {
		return { decision: "escalate", reason: "Reviewer returned an empty response." };
	}
	const trimmed = rawText.trim();
	// Strip optional markdown code fences if a model ignores the no-fence instruction.
	const unfenced = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
	const start = unfenced.indexOf("{");
	const end = unfenced.lastIndexOf("}");
	if (start === -1 || end === -1 || end <= start) {
		return { decision: "escalate", reason: "Reviewer reply was not valid JSON." };
	}
	try {
		const parsed = JSON.parse(unfenced.slice(start, end + 1));
		const decision = typeof parsed?.decision === "string" ? parsed.decision.trim().toLowerCase() : "";
		const reason =
			typeof parsed?.reason === "string" && parsed.reason.trim()
				? sanitizeDiagnostic(parsed.reason.trim()).slice(0, 240)
				: "No reason given.";
		if (decision === "approve" || decision === "reject" || decision === "escalate") {
			return { decision, reason };
		}
		return { decision: "escalate", reason: `Unrecognized reviewer decision "${decision}".` };
	} catch {
		return { decision: "escalate", reason: "Reviewer returned malformed JSON." };
	}
}

/**
 * Map a reviewer decision to an ACP permission response.
 * Intentionally NEVER selects `allow_always` or `reject_always` — automated
 * reviews only grant/deny the single pending action (`allow_once` / `reject_once`).
 *
 * @param {"approve" | "reject"} decision
 * @param {Array<{ optionId?: string, kind?: string, name?: string }>} options
 * @returns {{ outcome: { outcome: "selected", optionId: string } } | null}
 */
export function mapDecisionToAcpOption(decision, options) {
	if (!Array.isArray(options) || options.length === 0) return null;
	if (decision === "approve") {
		const once =
			options.find((o) => o?.kind === "allow_once") ??
			options.find((o) => /^allow\b/i.test(o?.name || "") && !/always/i.test(o?.name || ""));
		return once?.optionId ? { outcome: { outcome: "selected", optionId: once.optionId } } : null;
	}
	if (decision === "reject") {
		const once =
			options.find((o) => o?.kind === "reject_once") ??
			options.find((o) => /^(?:reject|deny)\b/i.test(o?.name || "") && !/always/i.test(o?.name || ""));
		return once?.optionId ? { outcome: { outcome: "selected", optionId: once.optionId } } : null;
	}
	return null;
}

/**
 * Build a bounded summary of recent OMP conversation turns for the approval reviewer.
 * @param {Array<Record<string, unknown>>} branchEntries
 * @returns {string}
 */
export function summarizeRecentBranch(branchEntries) {
	if (!Array.isArray(branchEntries) || branchEntries.length === 0) return "(no prior conversation context)";
	const collected = [];
	for (let i = branchEntries.length - 1; i >= 0 && collected.length < MAX_CONTEXT_MESSAGES; i--) {
		const entry = branchEntries[i];
		if (!entry || entry.type !== "message" || !entry.message) continue;
		const msg = entry.message;
		if (msg.role !== "user" && msg.role !== "assistant") continue;
		const text = extractPlainText(msg.content).trim();
		if (!text) continue;
		const label = msg.role === "user" ? "User" : `Assistant(${msg.provider || "omp"})`;
		const clipped = text.length > 900 ? `${text.slice(0, 900)}…` : text;
		collected.unshift(`${label}: ${sanitizeDiagnostic(clipped)}`);
	}
	if (collected.length === 0) return "(no prior conversation context)";
	let joined = collected.join("\n\n");
	if (joined.length > MAX_CONTEXT_CHARS) {
		joined = joined.slice(joined.length - MAX_CONTEXT_CHARS);
	}
	return joined;
}

/**
 * Format the ACP permission request + recent context into the reviewer's user prompt.
 * @param {{ req: { toolCall?: Record<string, unknown>, options?: Array<Record<string, unknown>> }, cwd: string, recentContext: string }} params
 */
export function buildApprovalPrompt({ req, cwd, recentContext }) {
	const tc = req?.toolCall ?? {};
	const title = sanitizeDiagnostic(String(tc.title || tc.kind || "unknown action"));
	const kind = sanitizeDiagnostic(String(tc.kind || "other"));
	const locations = Array.isArray(tc.locations)
		? tc.locations
				.map((l) => (l?.path ? `${l.path}${l.line ? `:${l.line}` : ""}` : ""))
				.filter(Boolean)
				.join(", ")
		: "";
	let rawInput = "";
	if (tc.rawInput !== undefined) {
		try {
			const serialized = typeof tc.rawInput === "string" ? tc.rawInput : JSON.stringify(tc.rawInput);
			rawInput = sanitizeDiagnostic(
				serialized.length > MAX_RAW_INPUT_CHARS ? `${serialized.slice(0, MAX_RAW_INPUT_CHARS)}…` : serialized,
			);
		} catch {
			rawInput = "";
		}
	}
	const optionList = Array.isArray(req?.options)
		? req.options.map((o) => `${o.name || o.optionId} (${o.kind || "unknown"})`).join(", ")
		: "none";

	return [
		`Workspace cwd: ${cwd}`,
		"",
		"Recent conversation context:",
		recentContext,
		"",
		"Pending Antigravity permission request:",
		`- Title / command: ${title}`,
		`- Kind: ${kind}`,
		...(locations ? [`- Locations: ${locations}`] : []),
		...(rawInput ? [`- Raw input: ${rawInput}`] : []),
		`- Available options: ${optionList}`,
		"",
		'Return JSON only: {"decision":"approve"|"reject"|"escalate","reason":"..."}',
	].join("\n");
}

/**
 * Resolve the OMP reviewer model using:
 *   1. explicit override (config.approvalModel or runtime /agy approval model)
 *   2. OMP modelRoles[config.approvalRole] (default "approval", assignable in /model)
 *   3. OMP modelRoles[config.approvalFallbackRole] (default "default")
 * Never returns an `agy/*` model (prevents recursion).
 *
 * @param {object} params
 * @param {{ resolve?: (spec: string) => any }} [params.models]
 * @param {Record<string, string>} [params.configuredRoles]
 * @param {string} [params.overrideSpec]
 * @param {string} [params.role]
 * @param {string} [params.fallbackRole]
 * @param {string} [params.blockedProvider]
 * @returns {{ model: any, effort?: string, source: string } | null}
 */
export function resolveApprovalModel({
	models,
	configuredRoles = {},
	overrideSpec = "",
	role = "approval",
	fallbackRole = "default",
	blockedProvider = "agy",
}) {
	if (!models?.resolve) return null;
	const candidates = [];
	if (overrideSpec && overrideSpec.trim()) {
		candidates.push({ raw: overrideSpec.trim(), source: "override" });
	}
	if (role) {
		if (typeof configuredRoles[role] === "string" && configuredRoles[role].trim()) {
			candidates.push({ raw: configuredRoles[role].trim(), source: `@${role}` });
		}
		candidates.push({ raw: `@${role}`, source: `@${role}` });
	}
	if (fallbackRole) {
		if (typeof configuredRoles[fallbackRole] === "string" && configuredRoles[fallbackRole].trim()) {
			candidates.push({ raw: configuredRoles[fallbackRole].trim(), source: `@${fallbackRole}` });
		}
		candidates.push({ raw: `@${fallbackRole}`, source: `@${fallbackRole}` });
	}

	const tried = new Set();
	for (const candidate of candidates) {
		if (tried.has(candidate.raw)) continue;
		tried.add(candidate.raw);
		const { spec, effort } = splitModelEffortSpec(candidate.raw);
		if (!spec) continue;
		let resolved;
		try {
			resolved = models.resolve(spec);
		} catch {
			resolved = undefined;
		}
		if (!resolved || resolved.provider === blockedProvider) continue;
		return { model: resolved, effort, source: candidate.source };
	}
	return null;
}

/**
 * Ask the resolved OMP model to review a pending ACP permission request.
 *
 * @param {object} params
 * @param {any} params.model
 * @param {string} [params.effort]
 * @param {string} params.source
 * @param {string} [params.apiKey]
 * @param {Record<string, string>} [params.headers]
 * @param {(model: any, context: any, options: any) => Promise<any>} params.completeFn
 * @param {{ toolCall?: Record<string, unknown>, options?: Array<Record<string, unknown>> }} params.req
 * @param {string} params.cwd
 * @param {string} params.recentContext
 * @param {number} [params.timeoutMs]
 * @returns {Promise<{ decision: "approve" | "reject" | "escalate", reason: string, modelLabel: string, source: string }>}
 */
export async function reviewPermissionWithModel({
	model,
	effort,
	source,
	apiKey,
	headers,
	completeFn,
	req,
	cwd,
	recentContext,
	timeoutMs = 20_000,
}) {
	const modelLabel = `${model.provider}/${model.id}`;
	const ac = new AbortController();
	const timer = setTimeout(() => ac.abort(), timeoutMs);
	if (typeof timer.unref === "function") timer.unref();

	try {
		const userPrompt = buildApprovalPrompt({ req, cwd, recentContext });
		const context = {
			systemPrompt: [APPROVAL_SYSTEM_PROMPT],
			messages: [{ role: "user", content: userPrompt, timestamp: Date.now() }],
		};
		const opts = {
			...(apiKey !== undefined ? { apiKey } : {}),
			...(headers ? { headers } : {}),
			...(effort && effort !== "off" ? { reasoning: effort } : {}),
			...(effort === "off" ? { disableReasoning: true } : {}),
			maxTokens: 512,
			signal: ac.signal,
		};
		const msg = await completeFn(model, context, opts);
		if (msg?.stopReason === "error" || msg?.stopReason === "aborted") {
			return {
				decision: "escalate",
				reason: `Reviewer call ${msg.stopReason}: ${sanitizeDiagnostic(msg.errorMessage || "unknown error")}`,
				modelLabel,
				source,
			};
		}
		const replyText = extractPlainText(msg?.content);
		const parsed = parseApprovalDecision(replyText);
		return { ...parsed, modelLabel, source };
	} catch (err) {
		const reason = ac.signal.aborted
			? `Reviewer timed out after ${timeoutMs}ms.`
			: `Reviewer error: ${sanitizeDiagnostic(err instanceof Error ? err.message : String(err))}`;
		return { decision: "escalate", reason, modelLabel, source };
	} finally {
		clearTimeout(timer);
	}
}

function extractPlainText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join("\n");
}
