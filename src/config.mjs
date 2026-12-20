import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_CONFIG = Object.freeze({
	command: "agy",
	processPerSession: true,
	sandbox: false,
	disableTelemetry: true,
	defaultMode: "default",
	maxConcurrentTurns: 1,
	requestTimeoutMs: 30_000,
	// 0 = no total wall-clock cap on full multi-step Antigravity turns (agy manages
	// its own internal API/tool timeouts, while AbortSignal/Ctrl+C and subprocess
	// exit still cancel immediately). Set a positive value (ms) to impose a hard cap.
	turnTimeoutMs: 0,
	maxFrameBytes: 16 * 1024 * 1024,
	allowDelegationFromSubagents: false,
	// Automatically prepend a bounded, clearly labeled handoff of OMP messages
	// sent since the last completed Antigravity turn when switching back from
	// another model (or starting the first Antigravity turn in a non-empty chat).
	handoffContext: true,
	maxHandoffChars: 24_000,
	maxHandoffMessages: 20,
	// Use another OMP model (via the custom `@approval` role in `/model`, falling
	// back to `@default`) to review ACP permission prompts and escalate to the
	// human user whenever intervention is needed.
	approvalAgentEnabled: true,
	approvalRole: "approval",
	approvalFallbackRole: "default",
	approvalModel: "",
	approvalTimeoutMs: 25_000,
	// Prevent silent fallback to metered API keys or ambient cloud credentials.
	stripEnvVars: [
		"GEMINI_API_KEY",
		"GOOGLE_API_KEY",
		"GOOGLE_APPLICATION_CREDENTIALS",
		"OPENAI_API_KEY",
		"OPENAI_OAUTH_TOKEN",
		"ANTHROPIC_API_KEY",
		"ANTHROPIC_OAUTH_TOKEN",
	],
	// Optional allowlisted external MCP server descriptors passed to session/new.
	// Empty by default so Antigravity uses its own native tools and CLI MCP config.
	mcpServers: [],
	extraArgs: [],
	// Optional additional workspace directories passed via --add-dir.
	addDirs: [],
	// Optional explicit agent profile name passed via --agent.
	agent: "",
});

const VALID_MODES = new Set(["default", "accept-edits", "auto", "plan"]);

export function getAgentDir() {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent");
}

export function getConfigPath() {
	return process.env.OMP_ANTIGRAVITY_CONFIG || join(getAgentDir(), "antigravity.json");
}

/**
 * Resolve the official `agy` binary without assuming PATH in stripped shells.
 * @param {string} configured
 * @returns {string}
 */
export function resolveAgyCommand(configured) {
	if (configured && configured !== "agy") return configured;
	const localBin = join(homedir(), ".local", "bin", "agy");
	if (existsSync(localBin)) return localBin;
	return "agy";
}

/**
 * Load non-secret extension configuration from ~/.omp/agent/antigravity.json if present.
 * @param {string} [configPath]
 * @returns {typeof DEFAULT_CONFIG & { command: string, configPath: string, loadedFromFile: boolean, warning?: string }}
 */
export function loadConfig(configPath = getConfigPath()) {
	let parsed = {};
	let loadedFromFile = false;
	let warning;

	if (existsSync(configPath)) {
		try {
			const raw = readFileSync(configPath, "utf8");
			const data = JSON.parse(raw);
			if (data && typeof data === "object" && !Array.isArray(data)) {
				parsed = data;
				loadedFromFile = true;
			} else {
				warning = `Ignoring ${configPath}: top-level value must be a JSON object.`;
			}
		} catch (err) {
			warning = `Failed to parse ${configPath}: ${err instanceof Error ? err.message : String(err)}`;
		}
	}

	const merged = {
		...DEFAULT_CONFIG,
		...parsed,
		command: resolveAgyCommand(typeof parsed.command === "string" ? parsed.command.trim() : DEFAULT_CONFIG.command),
		defaultMode: VALID_MODES.has(parsed.defaultMode) ? parsed.defaultMode : DEFAULT_CONFIG.defaultMode,
		maxConcurrentTurns: clampInt(parsed.maxConcurrentTurns, 1, 4, DEFAULT_CONFIG.maxConcurrentTurns),
		requestTimeoutMs: clampInt(parsed.requestTimeoutMs, 1_000, 300_000, DEFAULT_CONFIG.requestTimeoutMs),
		turnTimeoutMs:
			typeof parsed.turnTimeoutMs === "number" && Number.isFinite(parsed.turnTimeoutMs) && parsed.turnTimeoutMs <= 0
				? 0
				: clampInt(parsed.turnTimeoutMs, 5_000, 86_400_000, DEFAULT_CONFIG.turnTimeoutMs),
		maxFrameBytes: clampInt(parsed.maxFrameBytes, 64 * 1024, 64 * 1024 * 1024, DEFAULT_CONFIG.maxFrameBytes),
		handoffContext: typeof parsed.handoffContext === "boolean" ? parsed.handoffContext : DEFAULT_CONFIG.handoffContext,
		maxHandoffChars: clampInt(parsed.maxHandoffChars, 1_000, 200_000, DEFAULT_CONFIG.maxHandoffChars),
		maxHandoffMessages: clampInt(parsed.maxHandoffMessages, 1, 100, DEFAULT_CONFIG.maxHandoffMessages),
		approvalAgentEnabled:
			typeof parsed.approvalAgentEnabled === "boolean"
				? parsed.approvalAgentEnabled
				: DEFAULT_CONFIG.approvalAgentEnabled,
		approvalRole:
			typeof parsed.approvalRole === "string" && parsed.approvalRole.trim()
				? parsed.approvalRole.trim()
				: DEFAULT_CONFIG.approvalRole,
		approvalFallbackRole:
			typeof parsed.approvalFallbackRole === "string" && parsed.approvalFallbackRole.trim()
				? parsed.approvalFallbackRole.trim()
				: DEFAULT_CONFIG.approvalFallbackRole,
		approvalModel: typeof parsed.approvalModel === "string" ? parsed.approvalModel.trim() : DEFAULT_CONFIG.approvalModel,
		approvalTimeoutMs: clampInt(parsed.approvalTimeoutMs, 3_000, 120_000, DEFAULT_CONFIG.approvalTimeoutMs),
		stripEnvVars: Array.isArray(parsed.stripEnvVars)
			? parsed.stripEnvVars.filter((v) => typeof v === "string" && v.length > 0)
			: [...DEFAULT_CONFIG.stripEnvVars],
		mcpServers: Array.isArray(parsed.mcpServers) ? parsed.mcpServers : [],
		extraArgs: Array.isArray(parsed.extraArgs) ? parsed.extraArgs.filter((v) => typeof v === "string") : [],
		addDirs: Array.isArray(parsed.addDirs) ? parsed.addDirs.filter((v) => typeof v === "string" && v.length > 0) : [],
		agent: typeof parsed.agent === "string" ? parsed.agent.trim() : "",
		configPath,
		loadedFromFile,
		...(warning ? { warning } : {}),
	};

	// Never permit silently auto-approving destructive operations via extraArgs.
	if (merged.extraArgs.includes("--dangerously-skip-permissions")) {
		merged.extraArgs = merged.extraArgs.filter((a) => a !== "--dangerously-skip-permissions");
		merged.warning = [merged.warning, "Stripped --dangerously-skip-permissions from extraArgs; configure explicit CLI rules or approve interactively."]
			.filter(Boolean)
			.join(" ");
	}

	return merged;
}

/**
 * Build CLI arguments for `agy acp`.
 * @param {ReturnType<typeof loadConfig>} config
 * @returns {string[]}
 */
export function buildAcpArgs(config) {
	const args = ["acp"];
	if (config.processPerSession) args.push("--process-per-session");
	if (config.disableTelemetry) args.push("--disable-telemetry");
	if (config.sandbox) args.push("--sandbox");
	if (config.agent) args.push("--agent", config.agent);
	for (const dir of config.addDirs) {
		args.push("--add-dir", dir);
	}
	if (config.extraArgs.length) args.push(...config.extraArgs);
	return args;
}

/**
 * Build a sanitized child process environment without ambient API keys.
 * Marks OMP_ANTIGRAVITY_NESTED=1 so nested OMP cannot recursively delegate back.
 * @param {ReturnType<typeof loadConfig>} config
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @returns {NodeJS.ProcessEnv}
 */
export function buildChildEnv(config, baseEnv = process.env) {
	const env = { ...baseEnv };
	for (const key of config.stripEnvVars) {
		delete env[key];
	}
	env.OMP_ANTIGRAVITY_NESTED = "1";
	return env;
}

export function isValidMode(mode) {
	return VALID_MODES.has(mode);
}

function clampInt(value, min, max, fallback) {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	const n = Math.trunc(value);
	if (n < min) return min;
	if (n > max) return max;
	return n;
}
