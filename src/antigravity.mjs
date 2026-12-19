import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildChildEnv, getAgentDir } from "./config.mjs";
import { AcpError, classifyRpcError, sanitizeDiagnostic } from "./errors.mjs";

const MODEL_CACHE_TTL_MS = 60 * 60 * 1000;

/**
 * Run a short-lived `agy` subcommand with stdin ignored so Bun/Node never hang waiting on stdin.
 * @param {string} command
 * @param {string[]} args
 * @param {{ env: NodeJS.ProcessEnv, timeoutMs: number }} opts
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
function runAgySubcommand(command, args, opts) {
	return new Promise((resolve, reject) => {
		const proc = spawn(command, args, {
			stdio: ["ignore", "pipe", "pipe"],
			env: opts.env,
			windowsHide: true,
		});
		let stdout = "";
		let stderr = "";
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			try {
				proc.kill("SIGTERM");
			} catch {
				// Ignore.
			}
			const err = new Error(`Timed out after ${opts.timeoutMs}ms`);
			err.code = "ETIMEDOUT";
			err.stderr = stderr;
			reject(err);
		}, opts.timeoutMs);
		if (typeof timer.unref === "function") timer.unref();

		proc.stdout.on("data", (chunk) => {
			if (stdout.length < 2 * 1024 * 1024) stdout += chunk.toString("utf8");
		});
		proc.stderr.on("data", (chunk) => {
			if (stderr.length < 256 * 1024) stderr += chunk.toString("utf8");
		});
		proc.on("error", (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			reject(err);
		});
		proc.on("close", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (code === 0) {
				resolve({ stdout, stderr });
			} else {
				const err = new Error(stderr || `Exited with code ${code}`);
				err.code = code;
				err.stderr = stderr;
				reject(err);
			}
		});
	});
}

export function getModelCachePath() {
	return join(getAgentDir(), "cache", "agy-models.json");
}

/**
 * Load non-secret cached model catalog if fresh (or if allowStale is true).
 * @param {{ cachePath?: string, allowStale?: boolean, ttlMs?: number }} [opts]
 */
export function loadCachedModels(opts = {}) {
	const cachePath = opts.cachePath ?? getModelCachePath();
	const ttlMs = opts.ttlMs ?? MODEL_CACHE_TTL_MS;
	if (!existsSync(cachePath)) return null;
	try {
		const raw = JSON.parse(readFileSync(cachePath, "utf8"));
		if (!raw || !Array.isArray(raw.models) || typeof raw.fetchedAt !== "number") return null;
		const fresh = Date.now() - raw.fetchedAt <= ttlMs;
		if (!fresh && !opts.allowStale) return null;
		return { models: raw.models, fetchedAt: raw.fetchedAt, fresh };
	} catch {
		return null;
	}
}

/**
 * Persist non-secret grouped model catalog to OMP's cache directory.
 * @param {ReturnType<typeof groupAgyModels>} models
 * @param {string} [cachePath]
 */
export function saveCachedModels(models, cachePath = getModelCachePath()) {
	try {
		mkdirSync(dirname(cachePath), { recursive: true });
		writeFileSync(cachePath, JSON.stringify({ fetchedAt: Date.now(), models }, null, 2), "utf8");
	} catch {
		// Cache write is best-effort.
	}
}

const EFFORT_SUFFIXES = ["xhigh", "minimal", "medium", "high", "low", "max", "none"];
const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]|\r/g;

/**
 * Strip spinner/ANSI escape sequences from CLI output.
 * @param {string} text
 * @returns {string}
 */
export function stripAnsi(text) {
	return typeof text === "string" ? text.replace(ANSI_RE, "") : "";
}

/**
 * Parse `agy models` output or ACP `availableModels` entries into grouped OMP model specs.
 * Groups effort-suffixed IDs (e.g. `gemini-4-neon-high`) under their real base model ID
 * (`gemini-4-neon`) so OMP's native effort selector maps cleanly to `thought_level`.
 *
 * @param {Array<{ modelId: string, name?: string }>} variants
 * @param {Array<{ value: string, name?: string }>} [baseModels]
 * @returns {Array<{
 *   id: string,
 *   name: string,
 *   baseName: string,
 *   reasoning: boolean,
 *   thinking: { mode: "effort", efforts: string[], requiresEffort: boolean } | { mode: "none" },
 *   variantIds: Record<string, string>,
 *   defaultEffort?: string,
 * }>}
 */
export function groupAgyModels(variants, baseModels = []) {
	const groups = new Map();

	for (const bm of baseModels) {
		if (!bm?.value) continue;
		groups.set(bm.value, {
			id: bm.value,
			baseName: bm.name || bm.value,
			efforts: new Set(),
			variantIds: {},
		});
	}

	for (const item of variants) {
		const id = item?.modelId?.trim();
		if (!id) continue;
		const rawName = (item?.name || id).trim();

		let matchedBase = null;
		let matchedEffort = null;

		for (const suffix of EFFORT_SUFFIXES) {
			const token = `-${suffix}`;
			if (id.endsWith(token) && id.length > token.length) {
				matchedBase = id.slice(0, -token.length);
				matchedEffort = suffix;
				break;
			}
		}

		// If the exact ID is already listed as a base model (no effort suffix), keep it intact.
		if (groups.has(id)) {
			matchedBase = id;
			matchedEffort = null;
		}

		const baseId = matchedBase || id;
		const cleanName = matchedEffort
			? rawName.replace(/\s*\((?:none|minimal|low|medium|high|xhigh|extra|max)\)\s*$/i, "").trim() || baseId
			: rawName;

		let entry = groups.get(baseId);
		if (!entry) {
			entry = {
				id: baseId,
				baseName: cleanName,
				efforts: new Set(),
				variantIds: {},
			};
			groups.set(baseId, entry);
		} else if (!entry.baseName || entry.baseName === baseId) {
			entry.baseName = cleanName;
		}

		if (matchedEffort) {
			entry.efforts.add(matchedEffort);
			entry.variantIds[matchedEffort] = id;
		} else {
			entry.variantIds.default = id;
		}
	}

	const result = [];
	for (const entry of groups.values()) {
		const efforts = [...entry.efforts].sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
		const hasEffort = efforts.length > 0;
		const defaultEffort = hasEffort
			? efforts.includes("high")
				? "high"
				: efforts.includes("medium")
					? "medium"
					: efforts[0]
			: undefined;

		result.push({
			id: entry.id,
			baseName: entry.baseName,
			name: `${entry.baseName} [agy agent]`,
			// Only mark reasoning=true when adjustable effort variants exist; OMP otherwise
			// synthesizes a default effort picker for fixed-budget models like Orchestrator.
			reasoning: hasEffort,
			thinking: hasEffort
				? {
						mode: "effort",
						efforts: efforts.filter((e) => e !== "none"),
						requiresEffort: !efforts.includes("none"),
					}
				: { mode: "none" },
			variantIds: entry.variantIds,
			...(defaultEffort ? { defaultEffort } : {}),
		});
	}

	return result;
}

/**
 * Parse stdout from `agy models` into variant rows.
 * @param {string} stdout
 * @returns {Array<{ modelId: string, name: string }>}
 */
export function parseAgyModelsText(stdout) {
	const cleaned = typeof stdout === "string" ? stdout.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").replace(/\r/g, "\n") : "";
	const rows = [];
	for (const rawLine of cleaned.split("\n")) {
		const line = rawLine.trim();
		if (!line) continue;
		// Skip spinner/status lines like "Fetching available models..."
		if (/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*/.test(line)) {
			const rest = line.replace(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*/, "").trim();
			if (!rest || /^fetching available models/i.test(rest)) continue;
			const parts = rest.split(/(?:\t|\s{2,})/);
			if (parts.length >= 2) {
				rows.push({ modelId: parts[0].trim(), name: parts.slice(1).join(" ").trim() });
			}
			continue;
		}
		if (/^fetching available models/i.test(line)) continue;
		const parts = line.split(/(?:\t|\s{2,})/);
		if (parts.length >= 1 && /^[a-z0-9][a-z0-9._-]*$/i.test(parts[0].trim())) {
			const modelId = parts[0].trim();
			const name = parts.length >= 2 ? parts.slice(1).join(" ").trim() : modelId;
			rows.push({ modelId, name });
		}
	}
	return rows;
}

/**
 * Convert grouped Antigravity models into OMP ProviderModelConfig objects.
 * Context window and maxTokens are conservative catalog hints; Antigravity owns context.
 * @param {ReturnType<typeof groupAgyModels>} grouped
 */
export function toOmpProviderModels(grouped) {
	return grouped.map((m) => {
		const isClaude = /^claude-/i.test(m.id);
		const isClaude55 = /^claude-(?:opus|sonnet)-5-5/i.test(m.id);
		return {
			id: m.id,
			name: m.name,
			reasoning: m.reasoning,
			thinking: m.thinking,
			input: ["text", "image"],
			// Subscription-backed native agent runtime; do not invent per-token API pricing.
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			// Verified live against `agy acp` usage_update.size (Gemini: 1,048,576; Claude 5.5: 1,000,000).
			contextWindow: isClaude55 ? 1_000_000 : isClaude ? 200_000 : 1_048_576,
			maxTokens: 65_536,
		};
	});
}

/**
 * Fetch available models using the official `agy models` CLI command.
 * @param {ReturnType<import("./config.mjs").loadConfig>} config
 * @param {{ timeoutMs?: number }} [opts]
 */
export async function fetchAgyModelsCli(config, opts = {}) {
	const timeoutMs = opts.timeoutMs ?? 12_000;
	try {
		const { stdout } = await runAgySubcommand(config.command, ["models"], {
			timeoutMs,
			env: buildChildEnv(config),
		});
		const variants = parseAgyModelsText(stdout);
		return groupAgyModels(variants);
	} catch (err) {
		const stderr = sanitizeDiagnostic(stripAnsi(err?.stderr || err?.message || ""));
		if (err?.code === "ENOENT") {
			throw new AcpError(`Antigravity CLI not found at "${config.command}".`, { kind: "binary_not_found" });
		}
		if (err?.code === "ETIMEDOUT") {
			throw new AcpError(`Timed out fetching Antigravity models after ${timeoutMs}ms.`, { kind: "timeout" });
		}
		throw classifyRpcError({ message: stderr || "Failed to list Antigravity models" });
	}
}

/**
 * Parse `agy usage --json` output into a structured summary and OMP UsageReport.
 * @param {string} stdout
 */
export function parseAgyUsageJson(stdout) {
	const cleaned = stripAnsi(stdout).trim();
	const jsonStart = cleaned.indexOf("{");
	if (jsonStart === -1) {
		throw new AcpError("`agy usage --json` returned no JSON payload.", { kind: "malformed_frame" });
	}
	const payload = JSON.parse(cleaned.slice(jsonStart));
	const data = payload?.command?.data;
	const groups = Array.isArray(data?.groups) ? data.groups : [];
	return {
		status: payload?.status ?? "UNKNOWN",
		responseText: typeof payload?.response === "string" ? payload.response : "",
		description: typeof data?.description === "string" ? data.description : "",
		groups,
		raw: payload,
	};
}

/**
 * Convert parsed `agy usage --json` into OMP's canonical UsageReport.
 * @param {ReturnType<typeof parseAgyUsageJson>} parsed
 */
export function toOmpUsageReport(parsed) {
	const limits = [];
	for (const group of parsed.groups) {
		const groupName = group?.name || "Antigravity";
		const buckets = Array.isArray(group?.buckets) ? [...group.buckets] : [];
		// Show 5-hour window first, then weekly window (matching OMP's usage panel convention).
		buckets.sort((a, b) => {
			const rank = (w) => (w === "5h" ? 0 : w === "weekly" ? 1 : 2);
			return rank(a?.window) - rank(b?.window);
		});
		for (const bucket of buckets) {
			const isDisabled = bucket?.disabled === true;
			const remainingFrac =
				!isDisabled && typeof bucket?.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction)
					? Math.max(0, Math.min(1, bucket.remaining_fraction))
					: undefined;
			const usedFrac = remainingFrac !== undefined ? Math.max(0, Math.min(1, 1 - remainingFrac)) : undefined;
			const resetsAt = !isDisabled && bucket?.reset_time ? Date.parse(bucket.reset_time) : undefined;
			const windowId = bucket?.window === "5h" ? "5h" : bucket?.window === "weekly" ? "7d" : bucket?.window || bucket?.id;
			const windowLabel = bucket?.window === "5h" ? "5 Hour" : bucket?.window === "weekly" ? "Weekly" : bucket?.name || "Window";
			const durationMs =
				bucket?.window === "5h" ? 5 * 3600 * 1000 : bucket?.window === "weekly" ? 7 * 24 * 3600 * 1000 : undefined;

			let status = "ok";
			if (isDisabled) {
				status = "unknown";
			} else if (remainingFrac !== undefined) {
				if (remainingFrac <= 0) status = "exhausted";
				else if (remainingFrac < 0.15) status = "warning";
			} else {
				status = "unknown";
			}

			limits.push({
				id: bucket?.id || `${groupName}-${windowId}`,
				label: `${groupName} · ${windowLabel}${isDisabled ? " (disabled)" : ""}`,
				scope: {
					provider: "agy",
					windowId,
					// Scope each Antigravity quota pool (`Gemini Models` vs `Claude and GPT models`)
					// to its own tier so OMP's `bindExhaustedUsageWindows` never projects exhaustion
					// from one pool (e.g. Claude Weekly at 100%) onto an independent pool (Gemini 5h).
					// Since `label` already starts with `groupName`, OMP's `formatLimitTitle` does not
					// append a duplicate `(tier)` suffix.
					tier: groupName,
					shared: true,
					// Do NOT reuse one sharedGroup across 5h and weekly windows: OMP's
					// collapseSharedLimits deduplicates rows that share the same sharedGroup.
				},
				window: {
					id: windowId,
					label: windowLabel,
					...(!isDisabled && durationMs ? { durationMs } : {}),
					...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
				},
				amount: {
					...(usedFrac !== undefined ? { used: Math.round(usedFrac * 1000) / 10, usedFraction: usedFrac } : {}),
					...(remainingFrac !== undefined
						? { remaining: Math.round(remainingFrac * 1000) / 10, remainingFraction: remainingFrac }
						: {}),
					limit: 100,
					unit: "percent",
				},
				status,
				notes: [
					...(bucket?.description ? [bucket.description] : []),
					...(group?.description ? [group.description] : []),
				].filter(Boolean),
			});
		}
	}

	return {
		provider: "agy",
		fetchedAt: Date.now(),
		limits,
		notes: [
			"Native Antigravity quota (via `agy usage --json`), separate from the Google AI Ultra third-party pilot allowance.",
			"Gemini models and Claude/GPT models each have their own independent shared 5-hour and weekly quota pools.",
		],
	};
}

/**
 * Fetch live Antigravity quota via `agy usage --json`.
 * @param {ReturnType<import("./config.mjs").loadConfig>} config
 * @param {{ timeoutMs?: number }} [opts]
 */
export async function fetchAgyUsageCli(config, opts = {}) {
	const timeoutMs = opts.timeoutMs ?? 15_000;
	try {
		const { stdout } = await runAgySubcommand(config.command, ["usage", "--json"], {
			timeoutMs,
			env: buildChildEnv(config),
		});
		return parseAgyUsageJson(stdout);
	} catch (err) {
		const stderr = sanitizeDiagnostic(stripAnsi(err?.stderr || err?.message || ""));
		if (err?.code === "ENOENT") {
			throw new AcpError(`Antigravity CLI not found at "${config.command}".`, { kind: "binary_not_found" });
		}
		if (err?.code === "ETIMEDOUT") {
			throw new AcpError(`Timed out fetching Antigravity usage after ${timeoutMs}ms.`, { kind: "timeout" });
		}
		throw classifyRpcError({ message: stderr || "Failed to fetch Antigravity usage" });
	}
}

/**
 * Format parsed Antigravity usage for plain terminal / tool output.
 * @param {ReturnType<typeof parseAgyUsageJson>} parsed
 * @returns {string}
 */
export function formatAgyUsageText(parsed) {
	const lines = [
		"Antigravity native quota (separate from Google AI Ultra pilot allowance):",
	];
	for (const group of parsed.groups) {
		lines.push(`\n${group.name}`);
		if (group.description) lines.push(`  ${group.description}`);
		for (const b of group.buckets || []) {
			const pct =
				b.disabled === true
					? "disabled"
					: typeof b.remaining_fraction === "number"
						? `${(b.remaining_fraction * 100).toFixed(1)}% remaining`
						: "unknown";
			const reset = b.disabled !== true && b.reset_time ? ` · resets ${b.reset_time}` : "";
			lines.push(`  - ${b.name || b.id}: ${pct}${reset}`);
		}
	}
	if (parsed.groups.length === 0 && parsed.responseText) {
		lines.push(parsed.responseText.trim());
	}
	return lines.join("\n");
}
