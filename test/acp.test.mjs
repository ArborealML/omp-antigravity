import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	groupAgyModels,
	parseAgyModelsText,
	parseAgyUsageJson,
	toOmpProviderModels,
	toOmpUsageReport,
} from "../src/antigravity.mjs";
import {
	mapDecisionToAcpOption,
	parseApprovalDecision,
	resolveApprovalModel,
	reviewPermissionWithModel,
	splitModelEffortSpec,
} from "../src/approver.mjs";
import { buildAcpArgs, buildChildEnv, DEFAULT_CONFIG, loadConfig } from "../src/config.mjs";
import {
	buildMultiTaskDelegationPrompt,
	buildNativeSubagentDelegationPrompt,
	isInitialSubagentTaskPrompt,
	resolveTargetSessionMode,
} from "../src/delegation.mjs";
import { sanitizeDiagnostic } from "../src/errors.mjs";
import { createInlineActivityFormatter } from "../src/activity-stream.mjs";
import { buildHandoffPrefix } from "../src/handoff.mjs";
import { createRuntimeRegistry } from "../src/runtime-registry.mjs";
import { AcpSessionManager } from "../src/session-manager.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = join(__dirname, "mock-acp-server.mjs");

// Register zero-dependency module loader hook to mock OMP host packages when importing index.mjs.
const ompLoaderSource = `
export async function resolve(specifier, context, nextResolve) {
	if (specifier === "@oh-my-pi/pi-ai") {
		return { shortCircuit: true, url: "mock-omp-pi-ai:///index.mjs" };
	}
	if (specifier === "@oh-my-pi/pi-coding-agent/config/registry") {
		return { shortCircuit: true, url: "mock-omp-registry:///index.mjs" };
	}
	return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
	if (url === "mock-omp-pi-ai:///index.mjs") {
		return {
			shortCircuit: true,
			format: "module",
			source: \`
export class AssistantMessageEventStream {
	constructor() {
		this._queue = [];
		this._waiters = [];
		this._ended = false;
		this._finalMessage = null;
	}
	push(event) {
		if (event?.type === "done" && event.message) this._finalMessage = event.message;
		if (event?.type === "error" && event.error) this._finalMessage = event.error;
		if (this._waiters.length > 0) {
			const w = this._waiters.shift();
			w({ value: event, done: false });
		} else {
			this._queue.push(event);
		}
	}
	end() {
		this._ended = true;
		while (this._waiters.length > 0) {
			const w = this._waiters.shift();
			w({ value: undefined, done: true });
		}
	}
	async result() {
		for await (const _ev of this) {}
		return this._finalMessage;
	}
	[Symbol.asyncIterator]() {
		return {
			next: () => {
				if (this._queue.length > 0) {
					return Promise.resolve({ value: this._queue.shift(), done: false });
				}
				if (this._ended) {
					return Promise.resolve({ value: undefined, done: true });
				}
				return new Promise((resolve) => this._waiters.push(resolve));
			},
		};
	}
}

export async function completeSimple(...args) {
	if (typeof globalThis.__mockOmpCompleteSimple === "function") {
		return globalThis.__mockOmpCompleteSimple(...args);
	}
	return {
		stopReason: "stop",
		content: [{ type: "text", text: JSON.stringify({ decision: "approve", reason: "Mock approval" }) }],
	};
}
\`,
		};
	}
	if (url === "mock-omp-registry:///index.mjs") {
		return {
			shortCircuit: true,
			format: "module",
			source: \`
export function lookup() {
	return undefined;
}
\`,
		};
	}
	return nextLoad(url, context);
}
`;

register(`data:text/javascript;base64,${Buffer.from(ompLoaderSource, "utf8").toString("base64")}`);
const { default: ompAntigravityExtension, isEphemeralSideSession, mapAcpUsage, shouldBypassSteeringInput } =
	await import("../index.mjs");

function createTestManager(opts = {}) {
	const protocolErrors = [];
	const mgr = new AcpSessionManager({
		config: {
			...DEFAULT_CONFIG,
			command: process.execPath,
			processPerSession: false,
			disableTelemetry: false,
			sandbox: false,
			requestTimeoutMs: 5_000,
			turnTimeoutMs: 5_000,
			maxFrameBytes: 64 * 1024,
			...opts.config,
		},
		onPermissionRequest: opts.onPermissionRequest,
		onProtocolError: (err) => protocolErrors.push(err),
		spawnFn: (_cmd, _args, spawnOpts) => spawn(process.execPath, [MOCK_SERVER], spawnOpts),
	});
	return { mgr, protocolErrors };
}

describe("antigravity model and usage parsers", () => {
	it("groups effort variants under real base model IDs", () => {
		const raw = `\r⠋ Fetching available models...\rgemini-4-neon-high            Gemini 4 Neon (High)
gemini-4-neon-xhigh           Gemini 4 Neon (XHigh)
gemini-4-neon-medium          Gemini 4 Neon (Medium)
gemini-4-neon-low             Gemini 4 Neon (Low)
gemini-pro-orchestrator-neon  Orchestrator (Neon)
claude-sonnet-5-5-high        Claude Sonnet 5.5 (High)
claude-opus-5-5-low           Claude Opus 5.5 (Low)
claude-opus-5-5-high          Claude Opus 5.5 (High)
claude-opus-5-5-max\tClaude Opus 5.5 (Max)
`;
		const variants = parseAgyModelsText(raw);
		assert.equal(variants.length, 9);
		const grouped = groupAgyModels(variants);
		assert.equal(grouped.length, 4);

		const neon = grouped.find((m) => m.id === "gemini-4-neon");
		assert.equal(neon.name, "Gemini 4 Neon [agy agent]");
		assert.deepEqual(neon.thinking.efforts, ["low", "medium", "high", "xhigh"]);
		assert.equal(neon.thinking.requiresEffort, true);

		const opus = grouped.find((m) => m.id === "claude-opus-5-5");
		assert.equal(opus.name, "Claude Opus 5.5 [agy agent]");
		assert.deepEqual(opus.thinking.efforts, ["low", "high", "max"]);
		assert.equal(opus.thinking.requiresEffort, true);

		const orch = grouped.find((m) => m.id === "gemini-pro-orchestrator-neon");
		assert.deepEqual(orch.thinking, { mode: "none" });
		assert.equal(orch.reasoning, false);

		const ompModels = toOmpProviderModels(grouped);
		assert.equal(ompModels.find((m) => m.id === "claude-sonnet-5-5").contextWindow, 1_000_000);
		assert.equal(ompModels.find((m) => m.id === "gemini-4-neon").contextWindow, 1_048_576);
		assert.equal(ompModels.find((m) => m.id === "gemini-4-neon").cost.input, 0);
	});

	it("parses agy usage --json into OMP UsageReport", () => {
		const sample = JSON.stringify({
			status: "SUCCESS",
			command: {
				name: "usage",
				data: {
					groups: [
						{
							name: "Gemini Models",
							description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon",
							buckets: [
								{
									id: "gemini-weekly",
									name: "Weekly Limit Remaining",
									window: "weekly",
									remaining_fraction: 0.9,
								},
								{
									id: "gemini-5h",
									name: "Five Hour Limit Remaining",
									window: "5h",
									remaining_fraction: 0.75,
									reset_time: "2026-12-18T14:56:35Z",
								},
							],
						},
						{
							name: "Claude and GPT models",
							description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
							buckets: [
								{
									id: "3p-weekly",
									name: "Weekly Limit Remaining",
									window: "weekly",
									remaining_fraction: 0,
								},
								{
									id: "3p-5h",
									name: "Five Hour Limit Remaining",
									description: "You have hit your weekly limit, the 5-hour limit does not currently apply.",
									window: "5h",
									disabled: true,
									remaining_fraction: 0.0057,
								},
							],
						},
					],
				},
			},
		});
		const parsed = parseAgyUsageJson(sample);
		const report = toOmpUsageReport(parsed);
		assert.equal(report.provider, "agy");
		assert.equal(report.limits.length, 4);
		// 5h window ordered before weekly, and no sharedGroup collision so OMP keeps both rows
		assert.equal(report.limits[0].id, "gemini-5h");
		assert.equal(report.limits[0].amount.used, 25);
		assert.equal(report.limits[0].amount.remaining, 75);
		assert.equal(report.limits[0].status, "ok");
		assert.equal(report.limits[0].scope.sharedGroup, undefined);
		assert.equal(report.limits[0].scope.tier, "Gemini Models");
		assert.equal(report.limits[0].window.durationMs, 5 * 3600 * 1000);
		assert.ok(report.limits[0].notes.some((n) => n.includes("Gemini 4 Neon")));
		assert.equal(report.limits[1].id, "gemini-weekly");
		assert.equal(report.limits[1].scope.sharedGroup, undefined);
		assert.equal(report.limits[1].scope.tier, "Gemini Models");
		// Disabled 5h bucket must NOT report stale remaining_fraction (0.0057 -> 99.4% used)
		// and omits durationMs/resetsAt so OMP's bindExhaustedUsageWindows cannot overwrite it
		// with a fake 100% bar carrying the weekly reset time.
		assert.equal(report.limits[2].id, "3p-5h");
		assert.match(report.limits[2].label, /\(disabled\)$/);
		assert.equal(report.limits[2].scope.tier, "Claude and GPT models");
		assert.equal(report.limits[2].window.durationMs, undefined);
		assert.equal(report.limits[2].window.resetsAt, undefined);
		assert.equal(report.limits[2].status, "unknown");
		assert.equal(report.limits[2].amount.used, undefined);
		assert.equal(report.limits[2].amount.usedFraction, undefined);
		assert.equal(report.limits[3].id, "3p-weekly");
		assert.equal(report.limits[3].scope.tier, "Claude and GPT models");
		assert.equal(report.limits[3].status, "exhausted");
		assert.ok(report.limits[3].notes.some((n) => n.includes("Claude Opus 5.5")));
		assert.match(report.notes[0], /separate from the Google AI Ultra/i);

		// Mirror OMP's bindExhaustedUsageWindows scope/stranding check:
		// exhausted 3p-weekly must NOT cover Gemini Models · 5 Hour or strand disabled 3p-5h.
		const coversScope = (blocker, limit) =>
			(blocker.scope.modelId === undefined || blocker.scope.modelId === limit.scope.modelId) &&
			(blocker.scope.tier === undefined || blocker.scope.tier === limit.scope.tier);
		const strandsRemainder = (blocker, limit) => {
			const b = blocker.window;
			const w = limit.window;
			if (!b || !w) return false;
			const spansKnown = b.durationMs !== undefined && w.durationMs !== undefined;
			if (spansKnown ? b.durationMs <= w.durationMs : b.id === w.id) return false;
			if (b.resetsAt !== undefined && w.resetsAt !== undefined) return b.resetsAt >= w.resetsAt;
			return spansKnown;
		};
		const [gemini5h, geminiWeekly, claude5hDisabled, claudeWeekly] = report.limits;
		assert.equal(coversScope(claudeWeekly, gemini5h), false);
		assert.equal(coversScope(claudeWeekly, geminiWeekly), false);
		assert.equal(coversScope(claudeWeekly, claude5hDisabled) && strandsRemainder(claudeWeekly, claude5hDisabled), false);
		// Same-pool weekly exhaustion still properly covers its own 5h bucket.
		assert.equal(coversScope(geminiWeekly, gemini5h) && strandsRemainder(geminiWeekly, gemini5h), true);
	});

	it("redacts tokens from diagnostics", () => {
		const out = sanitizeDiagnostic("error Bearer ya29.abcDEF1234567890 api_key=AIzaSyA12345678901234567890");
		assert.ok(!out.includes("ya29."));
		assert.ok(!out.includes("AIzaSy"));
	});
});

describe("buildHandoffPrefix", () => {
	it("returns null during continuous agy chat or after an aborted agy retry with no other model in between", () => {
		const msgs = [
			{ role: "user", content: "first" },
			{ role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "stop", content: [{ type: "text", text: "ok" }] },
			{ role: "user", content: "second" },
		];
		assert.equal(buildHandoffPrefix(msgs), null);

		const abortedRetry = [
			...msgs,
			{ role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "aborted", content: [] },
			{ role: "user", content: "retry second" },
		];
		assert.equal(buildHandoffPrefix(abortedRetry), null);
	});

	it("includes messages since last completed agy turn and skips aborted agy turns and hidden thinking", () => {
		const msgs = [
			{ role: "user", content: "old agy q" },
			{ role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "stop", content: [{ type: "text", text: "old agy a" }] },
			{ role: "user", content: "switch to codex" },
			{
				role: "assistant",
				provider: "openai-codex",
				model: "gpt-6.3-astra",
				stopReason: "stop",
				content: [
					{ type: "thinking", thinking: "secret internal chain" },
					{ type: "text", text: "codex edited foo.cpp" },
					{ type: "toolCall", name: "edit", id: "1", arguments: {} },
				],
			},
			{ role: "toolResult", toolName: "edit", toolCallId: "1", isError: false, content: [{ type: "text", text: "updated 2 lines" }] },
			{ role: "user", content: "aborted try" },
			{ role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "aborted", content: [] },
			{ role: "user", content: "now check foo.cpp" },
		];
		const handoff = buildHandoffPrefix(msgs);
		assert.ok(handoff);
		assert.equal(handoff.includedCount, 4);
		assert.equal(handoff.omittedCount, 0);
		assert.match(handoff.text, /Context handoff from Oh My Pi/);
		assert.match(handoff.text, /switch to codex/);
		assert.match(handoff.text, /codex edited foo\.cpp/);
		assert.match(handoff.text, /\[called tools: edit\]/);
		assert.match(handoff.text, /\[tool result: edit -> ok: updated 2 lines\]/);
		assert.ok(!handoff.text.includes("old agy q"));
		assert.ok(!handoff.text.includes("secret internal chain"));
	});

	it("truncates to most recent messages when over maxMessages or maxChars", () => {
		const msgs = [
			{ role: "user", content: "one " + "a".repeat(500) },
			{ role: "assistant", provider: "air", model: "qwen", stopReason: "stop", content: "two " + "b".repeat(500) },
			{ role: "user", content: "three" },
			{ role: "assistant", provider: "air", model: "qwen", stopReason: "stop", content: "four" },
			{ role: "user", content: "latest" },
		];
		const handoff = buildHandoffPrefix(msgs, { maxMessages: 2, maxChars: 5000 });
		assert.equal(handoff.includedCount, 2);
		assert.equal(handoff.omittedCount, 2);
		assert.ok(handoff.text.includes("three"));
		assert.ok(handoff.text.includes("four"));
		assert.ok(!handoff.text.includes("one aaaa"));
	});

	it("treats a partial interrupted/errored agy turn as synced on reused ACP sessions while still handing off empty failed turns", () => {
		const partialInterrupted = [
			{ role: "user", content: "earlier codex question" },
			{ role: "assistant", provider: "openai", model: "gpt-6.2-sol", stopReason: "stop", content: [{ type: "text", text: "codex did step 1" }] },
			{ role: "user", content: "continue" },
			{
				role: "assistant",
				provider: "agy",
				model: "gemini-4-neon",
				stopReason: "error",
				content: [{ type: "text", text: "Ran 122 steps before stopping" }],
			},
			{ role: "user", content: "keep going" },
		];
		// Reused/resumed ACP session already saw the pre-turn handoff + partial progress: no redundant handoff.
		assert.equal(buildHandoffPrefix(partialInterrupted, { treatPartialAgyAsSynced: true }), null);
		// Fresh ACP session (not reused/resumed) still gets the prior non-agy handoff.
		const fresh = buildHandoffPrefix(partialInterrupted, { treatPartialAgyAsSynced: false });
		assert.ok(fresh);
		assert.match(fresh.text, /codex did step 1/);

		// If an agy turn failed before emitting any content, still hand off prior non-agy context even on reuse.
		const emptyFailed = [
			{ role: "user", content: "earlier codex question" },
			{ role: "assistant", provider: "openai", model: "gpt-6.2-sol", stopReason: "stop", content: [{ type: "text", text: "codex did step 1" }] },
			{ role: "user", content: "continue" },
			{ role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "error", content: [] },
			{ role: "user", content: "retry" },
		];
		const retryHandoff = buildHandoffPrefix(emptyFailed, { treatPartialAgyAsSynced: true });
		assert.ok(retryHandoff);
		assert.match(retryHandoff.text, /codex did step 1/);

		// Non-agy messages occurring AFTER the partial agy turn ARE handed off, without repeating older pre-agy ones.
		const newerOther = [
			...partialInterrupted.slice(0, 4),
			{ role: "user", content: "quick codex check" },
			{ role: "assistant", provider: "openai", model: "gpt-6.2-sol", stopReason: "stop", content: [{ type: "text", text: "codex checked build" }] },
			{ role: "user", content: "back to agy" },
		];
		const deltaHandoff = buildHandoffPrefix(newerOther, { treatPartialAgyAsSynced: true });
		assert.ok(deltaHandoff);
		assert.match(deltaHandoff.text, /codex checked build/);
		assert.ok(!deltaHandoff.text.includes("codex did step 1"));
	});
});

describe("OMP approval reviewer", () => {
	it("splits model:effort specs and resolves @approval -> @default while blocking agy/*", () => {
		assert.deepEqual(splitModelEffortSpec("air/qwen4:high"), { spec: "air/qwen4", effort: "high" });
		assert.deepEqual(splitModelEffortSpec("air/qwen4"), { spec: "air/qwen4" });

		const catalog = {
			"air/qwen4": { provider: "air", id: "qwen4" },
			"openai/gpt-6": { provider: "openai", id: "gpt-6" },
			"agy/gemini-4-neon": { provider: "agy", id: "gemini-4-neon" },
		};
		const models = { resolve: (s) => catalog[s] };

		// Falls back from unset @approval to @default
		const r1 = resolveApprovalModel({
			models,
			configuredRoles: { default: "air/qwen4:high" },
		});
		assert.equal(r1.model.id, "qwen4");
		assert.equal(r1.effort, "high");
		assert.equal(r1.source, "@default");

		// Prefers @approval when configured
		const r2 = resolveApprovalModel({
			models,
			configuredRoles: { approval: "openai/gpt-6:low", default: "air/qwen4:high" },
		});
		assert.equal(r2.model.id, "gpt-6");
		assert.equal(r2.effort, "low");
		assert.equal(r2.source, "@approval");

		// Blocks recursive agy/* assignment and falls back to @default
		const r3 = resolveApprovalModel({
			models,
			configuredRoles: { approval: "agy/gemini-4-neon:high", default: "air/qwen4" },
		});
		assert.equal(r3.model.id, "qwen4");
		assert.equal(r3.source, "@default");
	});

	it("parses JSON conservatively and never maps to allow_always", async () => {
		assert.equal(parseApprovalDecision('{"decision":"approve","reason":"Matches request"}').decision, "approve");
		assert.equal(parseApprovalDecision("```json\n{\"decision\":\"reject\",\"reason\":\"Forbidden\"}\n```").decision, "reject");
		assert.equal(parseApprovalDecision("sure, go ahead!").decision, "escalate");
		assert.equal(parseApprovalDecision('{"decision":"yolo","reason":"bad"}').decision, "escalate");

		const onlyAlways = [{ optionId: "a", name: "Allow always", kind: "allow_always" }];
		assert.equal(mapDecisionToAcpOption("approve", onlyAlways), null);

		const withOnce = [
			{ optionId: "ao", name: "Allow once", kind: "allow_once" },
			{ optionId: "aa", name: "Allow always", kind: "allow_always" },
			{ optionId: "ro", name: "Reject once", kind: "reject_once" },
		];
		assert.equal(mapDecisionToAcpOption("approve", withOnce).outcome.optionId, "ao");
		assert.equal(mapDecisionToAcpOption("reject", withOnce).outcome.optionId, "ro");

		const res = await reviewPermissionWithModel({
			model: { provider: "air", id: "qwen4" },
			source: "@default",
			completeFn: async () => ({
				stopReason: "stop",
				content: [{ type: "text", text: '{"decision":"approve","reason":"User asked to push main."}' }],
			}),
			req: { toolCall: { title: "git push origin main", kind: "execute" }, options: withOnce },
			cwd: "/tmp",
			recentContext: "User: please push main",
		});
		assert.equal(res.decision, "approve");
		assert.equal(res.modelLabel, "air/qwen4");

		// Errors escalate safely
		const errRes = await reviewPermissionWithModel({
			model: { provider: "air", id: "qwen4" },
			source: "@default",
			completeFn: async () => {
				throw new Error("connection refused");
			},
			req: { toolCall: { title: "rm -rf /tmp/x" }, options: withOnce },
			cwd: "/tmp",
			recentContext: "",
		});
		assert.equal(errRes.decision, "escalate");
	});
});

describe("AcpSessionManager with mock ACP server", () => {
	it("retains context within one session and isolates distinct sessions", async () => {
		const { mgr } = createTestManager();
		try {
			const s1 = await mgr.createSession({ cwd: "/tmp" });
			const s2 = await mgr.createSession({ cwd: "/tmp" });
			assert.notEqual(s1.sessionId, s2.sessionId);

			const r1 = await mgr.prompt(s1.sessionId, [{ type: "text", text: "alpha" }]);
			assert.match(r1.text, /turn=1;.*seen=alpha$/);

			const r2 = await mgr.prompt(s1.sessionId, [{ type: "text", text: "beta" }]);
			assert.match(r2.text, /turn=2;.*seen=alpha\|beta$/);

			const r3 = await mgr.prompt(s2.sessionId, [{ type: "text", text: "gamma" }]);
			assert.match(r3.text, /turn=1;.*seen=gamma$/);

			// Resume retains session history
			const resumed = await mgr.resumeSession(s1.sessionId, { cwd: "/tmp" });
			assert.equal(resumed.sessionId, s1.sessionId);
			const r4 = await mgr.prompt(resumed.sessionId, [{ type: "text", text: "delta" }]);
			assert.match(r4.text, /turn=3;.*seen=alpha\|beta\|delta$/);

			await mgr.closeSession(s1.sessionId);
			await assert.rejects(() => mgr.resumeSession(s1.sessionId, { cwd: "/tmp" }), (err) => {
				assert.equal(err.kind, "session_not_found");
				return true;
			});
		} finally {
			await mgr.dispose();
		}
	});

	it("switches model, effort, and mode, and rejects unsupported effort without silent fallback", async () => {
		const { mgr } = createTestManager();
		try {
			const s = await mgr.createSession({ cwd: "/tmp" });
			const r1 = await mgr.prompt(s.sessionId, [{ type: "text", text: "hi" }], {
				model: "gemini-4-carbon",
				effort: "low",
				mode: "plan",
			});
			assert.match(r1.text, /model=gemini-4-carbon;effort=low;mode=plan/);

			await assert.rejects(
				() => mgr.configureSession(s.sessionId, { effort: "xhigh" }),
				(err) => {
					assert.equal(err.kind, "invalid_params");
					return true;
				},
			);
		} finally {
			await mgr.dispose();
		}
	});

	it("streams thought, tool calls, diffs, and honors permission approval / fail-closed rejection", async () => {
		const seenUpdates = [];
		const { mgr } = createTestManager({
			onPermissionRequest: async (req) => {
				assert.equal(req.toolCall.title, "edit_file hello.txt");
				return { outcome: { outcome: "selected", optionId: "allow-once" } };
			},
		});
		try {
			const s = await mgr.createSession({ cwd: "/tmp" });
			const r = await mgr.prompt(s.sessionId, [{ type: "text", text: "TRIGGER_TOOL_AND_PERMISSION" }], {
				onUpdate: (u) => seenUpdates.push(u),
			});
			assert.equal(r.text, "approved-and-edited");
			assert.equal(r.thought, "Checking file before editing.");
			assert.equal(r.toolCalls.length, 1);
			assert.equal(r.toolCalls[0].status, "completed");
			assert.equal(r.usage.totalTokens, 20);
			assert.ok(seenUpdates.some((u) => u.type === "tool_call_start"));
			assert.ok(seenUpdates.some((u) => u.type === "tool_call_update"));
		} finally {
			await mgr.dispose();
		}

		// Fail-closed when no permission handler is registered
		const { mgr: mgrClosed } = createTestManager();
		try {
			const s = await mgrClosed.createSession({ cwd: "/tmp" });
			const r = await mgrClosed.prompt(s.sessionId, [{ type: "text", text: "TRIGGER_TOOL_AND_PERMISSION" }]);
			assert.equal(r.text, "rejected-no-edit");
		} finally {
			await mgrClosed.dispose();
		}
	});

	it("strips ambient API keys and sets OMP_ANTIGRAVITY_NESTED=1", async () => {
		const prev = process.env.GEMINI_API_KEY;
		process.env.GEMINI_API_KEY = "AIzaSyDummyShouldBeStripped123456";
		const { mgr } = createTestManager();
		try {
			const s = await mgr.createSession({ cwd: "/tmp" });
			const r = await mgr.prompt(s.sessionId, [{ type: "text", text: "TRIGGER_ENV_CHECK" }]);
			assert.equal(r.text, "hasGeminiKey=false;nested=1");
		} finally {
			await mgr.dispose();
			if (prev === undefined) delete process.env.GEMINI_API_KEY;
			else process.env.GEMINI_API_KEY = prev;
		}
	});

	it("handles partial chunks, malformed JSON, oversized frames, and unknown server methods", async () => {
		const { mgr, protocolErrors } = createTestManager();
		try {
			const s = await mgr.createSession({ cwd: "/tmp" });
			const r1 = await mgr.prompt(s.sessionId, [{ type: "text", text: "TRIGGER_CHUNKED" }]);
			assert.equal(r1.text, "split-frame-ok");

			const r2 = await mgr.prompt(s.sessionId, [{ type: "text", text: "TRIGGER_MALFORMED_THEN_OK" }]);
			assert.equal(r2.text, "recovered");
			assert.ok(protocolErrors.some((e) => e.kind === "malformed_frame"));

			const r3 = await mgr.prompt(s.sessionId, [{ type: "text", text: "TRIGGER_OVERSIZED_THEN_OK" }]);
			assert.equal(r3.text, "after-oversized");
			assert.ok(protocolErrors.some((e) => e.kind === "oversized_frame"));

			const r4 = await mgr.prompt(s.sessionId, [{ type: "text", text: "TRIGGER_UNKNOWN_SERVER_REQ" }]);
			assert.equal(r4.text, "unknownCode=-32601");
		} finally {
			await mgr.dispose();
		}
	});

	it("cancels in-flight turns and fences stale updates", async () => {
		const { mgr } = createTestManager();
		try {
			const s = await mgr.createSession({ cwd: "/tmp" });
			const ac = new AbortController();
			const chunks = [];
			const promise = mgr.prompt(s.sessionId, [{ type: "text", text: "TRIGGER_SLOW_CANCEL" }], {
				signal: ac.signal,
				onUpdate: (u) => {
					if (u.type === "text_delta") chunks.push(u.text);
				},
			});
			setTimeout(() => ac.abort(), 40);
			await assert.rejects(() => promise, (err) => {
				assert.equal(err.kind, "cancelled");
				return true;
			});
			// Wait past the mock server's stale emission window.
			await new Promise((r) => setTimeout(r, 280));
			assert.ok(!chunks.includes("STALE-AFTER-CANCEL"));
		} finally {
			await mgr.dispose();
		}
	});

	it("classifies auth, quota, policy, timeout, and unexpected process exit cleanly", async () => {
		const { mgr } = createTestManager({ config: { turnTimeoutMs: 80 } });
		try {
			const s = await mgr.createSession({ cwd: "/tmp" });
			await assert.rejects(() => mgr.prompt(s.sessionId, [{ type: "text", text: "TRIGGER_AUTH_ERROR" }]), (e) => {
				assert.equal(e.kind, "auth_required");
				assert.equal(e.retryable, false);
				return true;
			});
			await assert.rejects(() => mgr.prompt(s.sessionId, [{ type: "text", text: "TRIGGER_QUOTA_ERROR" }]), (e) => {
				assert.equal(e.kind, "quota_exhausted");
				assert.equal(e.retryable, false);
				return true;
			});
			await assert.rejects(() => mgr.prompt(s.sessionId, [{ type: "text", text: "TRIGGER_POLICY_ERROR" }]), (e) => {
				assert.equal(e.kind, "policy_suspended");
				assert.equal(e.retryable, false);
				return true;
			});
			await assert.rejects(() => mgr.prompt(s.sessionId, [{ type: "text", text: "TRIGGER_SLOW_CANCEL" }]), (e) => {
				assert.equal(e.kind, "timeout");
				return true;
			});
			await assert.rejects(() => mgr.prompt(s.sessionId, [{ type: "text", text: "TRIGGER_EXIT" }]), (e) => {
				assert.equal(e.kind, "process_exit");
				assert.ok(!e.message.includes("ya29.secret-test-token"));
				return true;
			});
		} finally {
			await mgr.dispose();
		}
	});

	it("enforces maxConcurrentTurns = 1 when queue: false is specified", async () => {
		const { mgr } = createTestManager();
		try {
			const s1 = await mgr.createSession({ cwd: "/tmp" });
			const s2 = await mgr.createSession({ cwd: "/tmp" });
			const p1 = mgr.prompt(s1.sessionId, [{ type: "text", text: "TRIGGER_SLOW_CANCEL" }]);
			p1.catch(() => {});
			await assert.rejects(() => mgr.prompt(s2.sessionId, [{ type: "text", text: "second" }], { queue: false }), (e) => {
				assert.equal(e.kind, "concurrency_limit");
				return true;
			});
			await assert.rejects(() => mgr.prompt(s1.sessionId, [{ type: "text", text: "same-session" }], { queue: false }), (e) => {
				assert.equal(e.kind, "busy");
				return true;
			});
			mgr.cancel(s1.sessionId);
			await p1.catch(() => {});
		} finally {
			await mgr.dispose();
		}
	});
});

function createZodStub() {
	function makeNode(checkFn) {
		const state = { optional: false, minLen: undefined, description: "" };
		const node = {
			_state: state,
			optional() {
				const next = makeNode(checkFn);
				next._state.optional = true;
				next._state.minLen = state.minLen;
				next._state.description = state.description;
				return next;
			},
			min(n) {
				const next = makeNode(checkFn);
				next._state.optional = state.optional;
				next._state.minLen = n;
				next._state.description = state.description;
				return next;
			},
			describe(desc) {
				const next = makeNode(checkFn);
				next._state.optional = state.optional;
				next._state.minLen = state.minLen;
				next._state.description = desc;
				return next;
			},
			safeParse(val) {
				if (val === undefined) {
					return nextResult(state.optional, val, "Expected value, received undefined");
				}
				return checkFn(val, state);
			},
			parse(val) {
				const res = node.safeParse(val);
				if (!res.success) {
					throw new Error(res.error);
				}
				return res.data;
			},
		};
		return node;
	}
	function nextResult(ok, data, error) {
		return ok ? { success: true, data } : { success: false, error };
	}
	return {
		string() {
			return makeNode((val, state) => {
				if (typeof val !== "string") return nextResult(false, val, "Expected string");
				if (state.minLen !== undefined && val.length < state.minLen) {
					return nextResult(false, val, `String must be at least ${state.minLen} char(s)`);
				}
				return nextResult(true, val);
			});
		},
		boolean() {
			return makeNode((val) => nextResult(typeof val === "boolean", val, "Expected boolean"));
		},
		enum(values) {
			return makeNode((val) =>
				nextResult(values.includes(val), val, `Expected one of: ${values.join(", ")}`),
			);
		},
		array(elemSchema) {
			return makeNode((val, state) => {
				if (!Array.isArray(val)) return nextResult(false, val, "Expected array");
				if (state.minLen !== undefined && val.length < state.minLen) {
					return nextResult(false, val, `Array must contain at least ${state.minLen} item(s)`);
				}
				const out = [];
				for (let i = 0; i < val.length; i++) {
					const r = elemSchema.safeParse(val[i]);
					if (!r.success) return nextResult(false, val, `[${i}]: ${r.error}`);
					out.push(r.data);
				}
				return nextResult(true, out);
			});
		},
		object(shape) {
			return makeNode((val) => {
				if (!val || typeof val !== "object" || Array.isArray(val)) {
					return nextResult(false, val, "Expected object");
				}
				const out = {};
				for (const [k, schema] of Object.entries(shape)) {
					const r = schema.safeParse(val[k]);
					if (!r.success) return nextResult(false, val, `${k}: ${r.error}`);
					if (r.data !== undefined) out[k] = r.data;
				}
				return nextResult(true, out);
			});
		},
	};
}

function createMockOmpHarness(opts = {}) {
	const tempAgentDir = mkdtempSync(join(tmpdir(), "omp-agy-test-"));
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = tempAgentDir;
	mkdirSync(join(tempAgentDir, "cache"), { recursive: true });

	const grouped = groupAgyModels([
		{ modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
		{ modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
		{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
		{ modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
		{ modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
		{ modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
		{ modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
	]);
	writeFileSync(join(tempAgentDir, "cache", "agy-models.json"), JSON.stringify({ fetchedAt: Date.now(), models: grouped }));

	const runtimeRegistry = opts.runtimeRegistry ?? createRuntimeRegistry();
	const modelRegistry = { providers: new Map() };
	const zod = createZodStub();
	const factories = [];
	let agentSeq = 1;

	const baseConfig = {
		...DEFAULT_CONFIG,
		command: process.execPath,
		processPerSession: false,
		disableTelemetry: false,
		sandbox: false,
		requestTimeoutMs: 5_000,
		turnTimeoutMs: 10_000,
		maxFrameBytes: 64 * 1024,
		...opts.config,
	};

	const spawnFn = (_cmd, _args, spawnOpts) => spawn(process.execPath, [MOCK_SERVER], spawnOpts);

	function createCtx({
		sessionId,
		sessionFile = undefined,
		cwd = tempAgentDir,
		agent = { kind: "main" },
		model = undefined,
		hasUI = false,
		ui = undefined,
		branch = [],
		models = undefined,
	} = {}) {
		const notifications = [];
		const startedAgents = [];
		const ctx = {
			sessionId,
			cwd,
			agent,
			model,
			hasUI,
			models,
			sessionManager: {
				getSessionId: () => sessionId,
				getSessionFile: () => sessionFile,
				getBranch: () => branch,
			},
			ui: ui ?? {
				notify: (msg, level) => notifications.push({ msg, level }),
				setWorkingMessage: () => {},
				select: async () => undefined,
			},
			notifications,
			startedAgents,
			async startAgent(spec, runner) {
				const id = `ext-agent-${agentSeq}`;
				const jobId = `job-${agentSeq}`;
				agentSeq += 1;
				const ac = new AbortController();
				const turn = {
					signal: ac.signal,
					isShutdown: () => false,
					setActivity: () => {},
					append: () => {},
				};
				const promise = Promise.resolve().then(() => runner(turn));
				// Prevent unhandled rejection before test explicitly awaits agent.promise.
				promise.catch(() => {});
				const handle = {
					id,
					jobId,
					spec,
					promise,
					abort: () => ac.abort(),
					close: async () => {
						ac.abort();
						await promise.catch(() => {});
					},
				};
				startedAgents.push(handle);
				return handle;
			},
		};
		return ctx;
	}

	async function loadFactory(factoryOpts = {}) {
		const tools = new Map();
		const commands = new Map();
		const handlers = new Map();
		const entries = [];
		const sentMessages = [];
		const providerRegistrations = [];

		const pi = {
			zod,
			setLabel() {},
			logger: { warn: () => {}, info: () => {} },
			on(event, fn) {
				if (!handlers.has(event)) handlers.set(event, []);
				handlers.get(event).push(fn);
			},
			registerProvider(id, def) {
				// Simulate OMP clearSourceRegistrations + registerProvider overwriting the shared slot.
				modelRegistry.providers.set(id, def);
				providerRegistrations.push({ id, def });
			},
			registerTool(tool) {
				tools.set(tool.name, tool);
			},
			registerCommand(name, cmd) {
				commands.set(name, cmd);
			},
			appendEntry(customType, data) {
				entries.push({ type: "custom", customType, data });
			},
			sendMessage(msg, sendOpts) {
				sentMessages.push({ msg, sendOpts });
			},
			async emit(event, payload, ctx) {
				const list = handlers.get(event) ?? [];
				let lastResult;
				for (const fn of list) {
					lastResult = await fn(payload, ctx);
				}
				return lastResult;
			},
		};

		await ompAntigravityExtension(pi, {
			runtimeRegistry,
			spawnFn,
			config: { ...baseConfig, ...factoryOpts.config },
		});

		const factory = { pi, tools, commands, handlers, entries, sentMessages, providerRegistrations };
		factories.push(factory);
		return factory;
	}

	async function runStream({ modelId = "gemini-4-neon", sessionId, messages, cwd, signal, reasoning } = {}) {
		const provider = modelRegistry.providers.get("agy");
		assert.ok(provider, "agy provider must be registered in shared modelRegistry");
		const model = provider.models.find((m) => m.id === modelId) ?? provider.models[0];
		const stream = provider.streamSimple(
			{ ...model, api: provider.api },
			{ messages },
			{ sessionId, cwd, signal, reasoning },
		);
		const events = [];
		for await (const ev of stream) {
			events.push(ev);
		}
		const final = await stream.result();
		return { events, final };
	}

	async function cleanup() {
		await runtimeRegistry.forceDispose();
		for (const f of factories) {
			// Ensure no stray handlers stay active.
			void f;
		}
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		rmSync(tempAgentDir, { recursive: true, force: true });
	}

	return {
		tempAgentDir,
		runtimeRegistry,
		modelRegistry,
		createCtx,
		loadFactory,
		runStream,
		cleanup,
	};
}

describe("AcpSessionManager FIFO turn queue and bound-session coalescing (M1)", () => {
	it("queues concurrent prompts in strict FIFO order with maxObservedConcurrentPrompts === 1", async () => {
		const { mgr } = createTestManager();
		try {
			const s1 = await mgr.createSession({ cwd: "/tmp" });
			const s2 = await mgr.createSession({ cwd: "/tmp" });

			const queuedEvents = [];
			const completed = [];

			const p1 = mgr
				.prompt(s1.sessionId, [{ type: "text", text: "[MOCK_DELAY:80] first" }])
				.then((res) => {
					completed.push("p1");
					return res;
				});
			const p2 = mgr
				.prompt(s1.sessionId, [{ type: "text", text: "[MOCK_DELAY:30] second" }], {
					onQueued: (info) => queuedEvents.push({ label: "p2", ...info }),
				})
				.then((res) => {
					completed.push("p2");
					return res;
				});
			const p3 = mgr
				.prompt(s2.sessionId, [{ type: "text", text: "third" }], {
					onQueued: (info) => queuedEvents.push({ label: "p3", ...info }),
				})
				.then((res) => {
					completed.push("p3");
					return res;
				});
			const p4 = mgr
				.prompt(s1.sessionId, [{ type: "text", text: "fourth" }], {
					onQueued: (info) => queuedEvents.push({ label: "p4", ...info }),
				})
				.then((res) => {
					completed.push("p4");
					return res;
				});

			const midStatus = mgr.getStatus();
			assert.equal(midStatus.activeTurns, 1);
			assert.equal(midStatus.queuedTurns, 3);

			const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4]);
			assert.deepEqual(completed, ["p1", "p2", "p3", "p4"]);
			assert.deepEqual(
				queuedEvents.map((q) => ({ label: q.label, position: q.position, activeTurns: q.activeTurns })),
				[
					{ label: "p2", position: 1, activeTurns: 1 },
					{ label: "p3", position: 2, activeTurns: 1 },
					{ label: "p4", position: 3, activeTurns: 1 },
				],
			);

			assert.match(r1.text, /order=1;.*seen=\[MOCK_DELAY:80\] first$/);
			assert.match(r2.text, /order=2;.*seen=\[MOCK_DELAY:80\] first\|\[MOCK_DELAY:30\] second$/);
			assert.match(r3.text, /order=3;.*seen=third$/);
			assert.match(r4.text, /order=4;.*seen=.*\|fourth$/);

			const stats = r4.rawResult._meta.mock;
			assert.equal(stats.maxObservedConcurrentPrompts, 1);
			assert.equal(stats.activePromptCount, 0);
			assert.deepEqual(
				stats.promptHistory.map((h) => ({ sessionId: h.sessionId, order: h.order })),
				[
					{ sessionId: s1.sessionId, order: 1 },
					{ sessionId: s1.sessionId, order: 2 },
					{ sessionId: s2.sessionId, order: 3 },
					{ sessionId: s1.sessionId, order: 4 },
				],
			);
			assert.equal(mgr.getStatus().queuedTurns, 0);
		} finally {
			await mgr.dispose();
		}
	});

	it("aborts only the queued caller without cancelling the active turn", async () => {
		const { mgr } = createTestManager();
		try {
			const s1 = await mgr.createSession({ cwd: "/tmp" });
			const s2 = await mgr.createSession({ cwd: "/tmp" });

			const ac2 = new AbortController();
			const p1 = mgr.prompt(s1.sessionId, [{ type: "text", text: "[MOCK_DELAY:100] active-turn" }]);
			const p2 = mgr.prompt(s1.sessionId, [{ type: "text", text: "queued-aborted" }], { signal: ac2.signal });
			const p3 = mgr.prompt(s2.sessionId, [{ type: "text", text: "queued-survivor" }]);

			ac2.abort();

			await assert.rejects(() => p2, (err) => {
				assert.equal(err.kind, "cancelled");
				return true;
			});

			const [r1, r3] = await Promise.all([p1, p3]);
			assert.equal(r1.stopReason, "end_turn");
			assert.match(r1.text, /seen=\[MOCK_DELAY:100\] active-turn$/);
			assert.equal(r3.stopReason, "end_turn");
			assert.match(r3.text, /seen=queued-survivor$/);

			const stats = r3.rawResult._meta.mock;
			assert.equal(stats.maxObservedConcurrentPrompts, 1);
			assert.equal(stats.promptHistory.length, 2);
			assert.ok(stats.promptHistory.every((h) => !h.text.includes("queued-aborted")));
		} finally {
			await mgr.dispose();
		}
	});

	it("rejects queued waiters cleanly on unexpected process exit, dispose, and closeSession", async () => {
		const captureErr = (p) =>
			p.then(
				() => {
					throw new Error("Expected promise to reject");
				},
				(err) => err,
			);

		// 1. Unexpected process exit rejects queued waiters with process_exit
		{
			const { mgr } = createTestManager();
			try {
				const s1 = await mgr.createSession({ cwd: "/tmp" });
				const s2 = await mgr.createSession({ cwd: "/tmp" });
				const e1 = captureErr(mgr.prompt(s1.sessionId, [{ type: "text", text: "[MOCK_DELAY:300] active" }]));
				const e2 = captureErr(mgr.prompt(s1.sessionId, [{ type: "text", text: "queued-1" }]));
				const e3 = captureErr(mgr.prompt(s2.sessionId, [{ type: "text", text: "queued-2" }]));

				setTimeout(() => {
					mgr._client?._proc?.kill("SIGKILL");
				}, 30);

				const [err1, err2, err3] = await Promise.all([e1, e2, e3]);
				assert.equal(err1.kind, "process_exit");
				assert.equal(err2.kind, "process_exit");
				assert.equal(err3.kind, "process_exit");
			} finally {
				await mgr.dispose();
			}
		}

		// 2. dispose() rejects queued waiters with closed
		{
			const { mgr } = createTestManager();
			const s1 = await mgr.createSession({ cwd: "/tmp" });
			const e1 = captureErr(mgr.prompt(s1.sessionId, [{ type: "text", text: "[MOCK_DELAY:300] active" }]));
			const e2 = captureErr(mgr.prompt(s1.sessionId, [{ type: "text", text: "queued-on-dispose" }]));

			await new Promise((r) => setTimeout(r, 20));
			await mgr.dispose();

			const [err1, err2] = await Promise.all([e1, e2]);
			assert.equal(err1.kind, "closed");
			assert.equal(err2.kind, "closed");
			await assert.rejects(() => mgr.prompt(s1.sessionId, [{ type: "text", text: "after" }]), (e) => e.kind === "closed");
		}

		// 3. closeSession(sessionId) rejects only queued waiters for that sessionId
		{
			const { mgr } = createTestManager();
			try {
				const s1 = await mgr.createSession({ cwd: "/tmp" });
				const s2 = await mgr.createSession({ cwd: "/tmp" });
				const p1 = mgr.prompt(s1.sessionId, [{ type: "text", text: "[MOCK_DELAY:150] active-s1" }]).catch(() => {});
				const e1Queued = captureErr(mgr.prompt(s1.sessionId, [{ type: "text", text: "queued-s1" }]));
				const p2Queued = mgr.prompt(s2.sessionId, [{ type: "text", text: "queued-s2-survivor" }]);

				await mgr.closeSession(s1.sessionId);

				const errQueued = await e1Queued;
				assert.equal(errQueued.kind, "closed");
				await p1;

				const r2 = await p2Queued;
				assert.match(r2.text, /seen=queued-s2-survivor$/);
			} finally {
				await mgr.dispose();
			}
		}
	});

	it("coalesces concurrent ensureBoundSession cold starts and avoids mid-turn configureSession on reuse", async () => {
		const { mgr } = createTestManager();
		const wsA = mkdtempSync(join(tmpdir(), "omp-agy-ws-"));
		try {
			const [b1, b2, b3] = await Promise.all([
				mgr.ensureBoundSession("omp-main", wsA, { model: "gemini-4-neon" }),
				mgr.ensureBoundSession("omp-main", wsA, { model: "gemini-4-neon" }),
				mgr.ensureBoundSession("omp-main", wsA, { model: "gemini-4-neon" }),
			]);

			assert.equal(b1.session.sessionId, b2.session.sessionId);
			assert.equal(b2.session.sessionId, b3.session.sessionId);
			assert.equal(b1.reused, false);
			assert.equal(b2.reused, true);
			assert.equal(b3.reused, true);

			const statsRes = await mgr.prompt(b1.session.sessionId, [{ type: "text", text: "MOCK_STATS" }]);
			const stats = JSON.parse(statsRes.text);
			assert.equal(stats.sessionCreateCount, 1);

			// Spy on configureSession while a turn is active: ensureBoundSession must NOT call it when reused === true.
			let configureCalls = 0;
			const origConfigure = mgr.configureSession.bind(mgr);
			mgr.configureSession = async (...args) => {
				configureCalls += 1;
				return origConfigure(...args);
			};

			const slow = mgr.prompt(b1.session.sessionId, [{ type: "text", text: "[MOCK_DELAY:100] busy" }]);
			const reusedDuringTurn = await mgr.ensureBoundSession("omp-main", wsA, {
				model: "gemini-4-carbon",
				effort: "low",
				mode: "plan",
			});
			assert.equal(reusedDuringTurn.reused, true);
			assert.equal(reusedDuringTurn.session.sessionId, b1.session.sessionId);
			assert.equal(configureCalls, 0);

			await slow;

			// Now prompt applies model/effort/mode safely once the turn slot is acquired.
			const updated = await mgr.prompt(reusedDuringTurn.session.sessionId, [{ type: "text", text: "reconfigured" }], {
				model: "gemini-4-carbon",
				effort: "low",
				mode: "plan",
			});
			assert.equal(configureCalls, 1);
			assert.match(updated.text, /model=gemini-4-carbon;effort=low;mode=plan/);
		} finally {
			await mgr.dispose();
			rmSync(wsA, { recursive: true, force: true });
		}
	});
});

describe("OMP extension single bound session, isolated opt-out, delegation, and lifecycle (R2-R4)", () => {
	it("reuses one bound ACP session across tools and streamSimple (including worktree subagents) and honors isolated: true", async () => {
		const harness = createMockOmpHarness();
		try {
			const mainFactory = await harness.loadFactory();
			const subFactory = await harness.loadFactory();
			const mainCwd = join(harness.tempAgentDir, "repo-main");
			const subWorktreeCwd = join(harness.tempAgentDir, "repo-worktree-sub");
			mkdirSync(mainCwd, { recursive: true });
			mkdirSync(subWorktreeCwd, { recursive: true });

			const mainCtx = harness.createCtx({ sessionId: "omp-main-1", cwd: mainCwd, agent: { kind: "main" } });
			const subCtx = harness.createCtx({
				sessionId: "omp-sub-wt",
				cwd: subWorktreeCwd,
				agent: { kind: "sub", name: "wt-worker" },
			});

			await mainFactory.pi.emit("session_start", { type: "session_start" }, mainCtx);
			await subFactory.pi.emit("session_start", { type: "session_start" }, subCtx);

			const startTool = mainFactory.tools.get("antigravity_start");
			const promptTool = mainFactory.tools.get("antigravity_prompt");
			const delegateTool = mainFactory.tools.get("antigravity_delegate_tasks");

			// 1. antigravity_start creates and binds the single ACP session.
			const resStart = await startTool.execute("c1", { prompt: "initial-start" }, undefined, undefined, mainCtx);
			const boundId = resStart.details.sessionId;
			assert.equal(resStart.details.reused, false);
			assert.equal(resStart.details.isolated, false);

			const runtime = harness.runtimeRegistry.getRuntime(mainCtx);
			assert.equal(
				runtime.persistedBindings.get(`${mainCtx.sessionId}::${resolve(mainCwd)}`),
				boundId,
			);
			assert.ok(mainFactory.entries.some((e) => e.data?.acpSessionId === boundId));

			// 2. antigravity_prompt (no sessionId) reuses the same bound session.
			const resPrompt = await promptTool.execute("c2", { prompt: "follow-up-prompt" }, undefined, undefined, mainCtx);
			assert.equal(resPrompt.details.sessionId, boundId);
			assert.equal(resPrompt.details.reused, true);
			assert.equal(resPrompt.details.isolated, false);

			// 3. antigravity_delegate_tasks (default) reuses the same bound session.
			const resDelegate = await delegateTool.execute(
				"c3",
				{ tasks: [{ task: "inspect a" }, { task: "inspect b" }] },
				undefined,
				undefined,
				mainCtx,
			);
			assert.equal(resDelegate.details.sessionId, boundId);
			assert.equal(resDelegate.details.reused, true);
			assert.equal(resDelegate.details.isolated, false);

			// 4. Main streamSimple reuses the same bound session.
			const mainStream = await harness.runStream({
				sessionId: mainCtx.sessionId,
				cwd: mainCwd,
				messages: [{ role: "user", content: "stream-main" }],
			});
			const mainStreamText = mainStream.final.content.find((c) => c.type === "text")?.text || "";
			assert.ok(mainStreamText.includes(`sessionId=${boundId};`));

			// 5. Subagent streamSimple from a different worktree cwd STILL resolves main's bound ACP session.
			const subStream = await harness.runStream({
				sessionId: subCtx.sessionId,
				cwd: subWorktreeCwd,
				messages: [{ role: "user", content: "stream-sub-worktree" }],
			});
			const subStreamText = subStream.final.content.find((c) => c.type === "text")?.text || "";
			assert.ok(subStreamText.includes(`sessionId=${boundId};`));
			assert.ok(subStreamText.includes(`cwd=${resolve(subWorktreeCwd)}`));

			// 6. isolated: true creates fresh unbound sessions without overwriting the bound session.
			const isoStart = await startTool.execute(
				"c4",
				{ prompt: "iso-start", isolated: true },
				undefined,
				undefined,
				mainCtx,
			);
			const isoPrompt = await promptTool.execute(
				"c5",
				{ prompt: "iso-prompt", isolated: true },
				undefined,
				undefined,
				mainCtx,
			);
			const isoDelegate = await delegateTool.execute(
				"c6",
				{ tasks: [{ task: "iso-task" }], isolated: true },
				undefined,
				undefined,
				mainCtx,
			);

			assert.notEqual(isoStart.details.sessionId, boundId);
			assert.notEqual(isoPrompt.details.sessionId, boundId);
			assert.notEqual(isoDelegate.details.sessionId, boundId);
			assert.equal(new Set([boundId, isoStart.details.sessionId, isoPrompt.details.sessionId, isoDelegate.details.sessionId]).size, 4);
			assert.equal(isoStart.details.isolated, true);
			assert.equal(isoStart.details.reused, false);
			assert.equal(isoPrompt.details.isolated, true);
			assert.equal(isoPrompt.details.reused, false);
			assert.equal(isoDelegate.details.isolated, true);
			assert.equal(isoDelegate.details.reused, false);

			// Bound session remains unchanged and still routes subsequent default prompts.
			const afterIso = await promptTool.execute("c7", { prompt: "still-bound" }, undefined, undefined, mainCtx);
			assert.equal(afterIso.details.sessionId, boundId);
			assert.equal(afterIso.details.reused, true);

			// 7. Combining sessionId + isolated: true rejects with invalid_params.
			await assert.rejects(
				() => promptTool.execute("c8", { sessionId: boundId, isolated: true, prompt: "bad" }, undefined, undefined, mainCtx),
				(e) => e.kind === "invalid_params",
			);
			await assert.rejects(
				() =>
					delegateTool.execute(
						"c9",
						{ sessionId: boundId, isolated: true, tasks: [{ task: "bad" }] },
						undefined,
						undefined,
						mainCtx,
					),
				(e) => e.kind === "invalid_params",
			);

			// 8. antigravity_prompt({ delegate: true }) wraps across bound, explicit (ignoring cwd), and isolated modes.
			const delBound = await promptTool.execute(
				"c10",
				{ prompt: "del-bound", delegate: true },
				undefined,
				undefined,
				mainCtx,
			);
			assert.equal(delBound.details.sessionId, boundId);
			assert.match(delBound.content[0].text, /\[OMP Subagent Delegation -> Antigravity Native Subagent\]/);

			const delExplicit = await promptTool.execute(
				"c11",
				{ sessionId: isoStart.details.sessionId, cwd: "/tmp/ignored-cwd", prompt: "del-explicit", delegate: true },
				undefined,
				undefined,
				mainCtx,
			);
			assert.equal(delExplicit.details.sessionId, isoStart.details.sessionId);
			assert.match(delExplicit.content[0].text, /\[OMP Subagent Delegation -> Antigravity Native Subagent\]/);
			assert.ok(!delExplicit.content[0].text.includes("cwd=/tmp/ignored-cwd"));

			const delIsolated = await promptTool.execute(
				"c12",
				{ isolated: true, prompt: "del-isolated", delegate: true },
				undefined,
				undefined,
				mainCtx,
			);
			assert.notEqual(delIsolated.details.sessionId, boundId);
			assert.equal(delIsolated.details.isolated, true);
			assert.match(delIsolated.content[0].text, /\[OMP Subagent Delegation -> Antigravity Native Subagent\]/);
		} finally {
			await harness.cleanup();
		}
	});

	it("records persistedBindings regardless of which entrypoint initializes the bound session first", async () => {
		const harness = createMockOmpHarness();
		try {
			const mainFactory = await harness.loadFactory();
			const mainCwd = join(harness.tempAgentDir, "repo-entry");
			mkdirSync(mainCwd, { recursive: true });
			const mainCtx = harness.createCtx({ sessionId: "omp-entry-first", cwd: mainCwd, agent: { kind: "main" } });
			await mainFactory.pi.emit("session_start", { type: "session_start" }, mainCtx);

			const delegateTool = mainFactory.tools.get("antigravity_delegate_tasks");
			const first = await delegateTool.execute(
				"d1",
				{ tasks: [{ task: "cold-start via delegate" }] },
				undefined,
				undefined,
				mainCtx,
			);
			assert.equal(first.details.reused, false);
			const runtime = harness.runtimeRegistry.getRuntime(mainCtx);
			assert.equal(
				runtime.persistedBindings.get(`${mainCtx.sessionId}::${resolve(mainCwd)}`),
				first.details.sessionId,
			);
			assert.ok(mainFactory.entries.some((e) => e.data?.acpSessionId === first.details.sessionId));
		} finally {
			await harness.cleanup();
		}
	});

	it("delegates initial OMP subagent streamSimple turns to native Antigravity subagents, queues FIFO, and routes permission UI fallback", async () => {
		const harness = createMockOmpHarness();
		try {
			const mainFactory = await harness.loadFactory();
			const subAFactory = await harness.loadFactory();
			const subBFactory = await harness.loadFactory();
			const mainCwd = join(harness.tempAgentDir, "repo");
			const wtBCwd = join(harness.tempAgentDir, "wt-b");
			mkdirSync(mainCwd, { recursive: true });
			mkdirSync(wtBCwd, { recursive: true });

			const uiSelectCalls = [];
			const mainCtx = harness.createCtx({
				sessionId: "omp-main-sub",
				cwd: mainCwd,
				agent: { kind: "main" },
				hasUI: true,
				ui: {
					notify: () => {},
					setWorkingMessage: () => {},
					select: async (header, labels) => {
						uiSelectCalls.push({ header, labels });
						return 0; // allow-once
					},
				},
			});
			const subACtx = harness.createCtx({
				sessionId: "omp-sub-a",
				cwd: mainCwd,
				agent: { kind: "sub", name: "explorer-a" },
				hasUI: false,
			});
			const subBCtx = harness.createCtx({
				sessionId: "omp-sub-b",
				cwd: wtBCwd,
				agent: { kind: "sub", name: "explorer-b" },
				hasUI: false,
			});

			await mainFactory.pi.emit("session_start", { type: "session_start" }, mainCtx);
			await subAFactory.pi.emit("session_start", { type: "session_start" }, subACtx);
			await subBFactory.pi.emit("session_start", { type: "session_start" }, subBCtx);

			// Registered subagent session IDs are NOT skipped as ephemeral side sessions.
			assert.equal(
				isEphemeralSideSession(subACtx.sessionId, mainCtx.sessionId, {}, harness.runtimeRegistry),
				false,
			);
			assert.equal(
				isEphemeralSideSession(`${mainCtx.sessionId}:side:composer`, mainCtx.sessionId, {}, harness.runtimeRegistry),
				true,
			);
			assert.equal(
				isEphemeralSideSession(subACtx.sessionId, mainCtx.sessionId, { toolChoice: "none" }, harness.runtimeRegistry),
				true,
			);

			// Launch two concurrent subagent streamSimple calls: verify FIFO queueing + delegation wrapping.
			const [resA, resB] = await Promise.all([
				harness.runStream({
					sessionId: subACtx.sessionId,
					cwd: subACtx.cwd,
					messages: [{ role: "user", content: "[MOCK_DELAY:80] analyze module A" }],
				}),
				harness.runStream({
					sessionId: subBCtx.sessionId,
					cwd: subBCtx.cwd,
					messages: [{ role: "user", content: "analyze module B" }],
				}),
			]);

			const textA = resA.final.content.find((c) => c.type === "text")?.text || "";
			const textB = resB.final.content.find((c) => c.type === "text")?.text || "";
			assert.equal(resA.final.stopReason, "stop");
			assert.equal(resB.final.stopReason, "stop");
			assert.match(textA, /order=1;/);
			assert.match(textB, /order=2;/);

			const sidA = textA.match(/sessionId=([^;]+);/)?.[1];
			const sidB = textB.match(/sessionId=([^;]+);/)?.[1];
			assert.ok(sidA && sidA === sidB, "subagents must share the same bound ACP session");

			assert.match(textA, /\[OMP Subagent Delegation -> Antigravity Native Subagent\] \(agent=explorer-a/);
			assert.match(textA, /\[Task\]\n\[MOCK_DELAY:80\] analyze module A/);
			assert.match(textB, /\[OMP Subagent Delegation -> Antigravity Native Subagent\] \(agent=explorer-b/);

			// Follow-up turn in subA after completed agy turn must NOT double-wrap delegation instructions.
			assert.equal(
				isInitialSubagentTaskPrompt(
					[
						{ role: "user", content: "turn 1" },
						{ role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "stop", content: [] },
						{ role: "user", content: "turn 2" },
					],
					"agy",
				),
				false,
			);
			const resA2 = await harness.runStream({
				sessionId: subACtx.sessionId,
				cwd: subACtx.cwd,
				messages: [
					{ role: "user", content: "analyze module A" },
					{ role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "stop", content: [{ type: "text", text: textA }] },
					{ role: "user", content: "follow-up question" },
				],
			});
			const textA2 = resA2.final.content.find((c) => c.type === "text")?.text || "";
			const lastSeen = textA2.split("seen=").pop();
			assert.ok(lastSeen.endsWith("|follow-up question"));

			// Verify permission request from subagent with hasUI=false falls back to mainCtx UI.
			const permTurn = await harness.runStream({
				sessionId: subACtx.sessionId,
				cwd: subACtx.cwd,
				messages: [
					{ role: "user", content: "first" },
					{ role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "stop", content: [] },
					{ role: "user", content: "TRIGGER_TOOL_AND_PERMISSION" },
				],
			});
			assert.equal(uiSelectCalls.length, 1);
			const permCombined = permTurn.final.content
				.filter((c) => c.type === "text")
				.map((c) => c.text)
				.join("\n");
			assert.match(permCombined, /edit_file hello\.txt/);
			assert.match(permCombined, /diff: hello\.txt/);
			assert.match(permCombined, /approved-and-edited/);

			// Verify wire concurrency cap across all subagent turns via MOCK_STATS.
			const statsTurn = await harness.runStream({
				sessionId: mainCtx.sessionId,
				cwd: mainCwd,
				messages: [
					{ role: "user", content: "prev" },
					{ role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "stop", content: [] },
					{ role: "user", content: "MOCK_STATS" },
				],
			});
			const stats = JSON.parse(statsTurn.final.content.find((c) => c.type === "text")?.text || "{}");
			assert.equal(stats.maxObservedConcurrentPrompts, 1);
		} finally {
			await harness.cleanup();
		}
	});

	it("validates antigravity_delegate_tasks schema/tasks, runs sync & async wait:false, and aborts queued wait:false cleanly", async () => {
		const harness = createMockOmpHarness();
		try {
			const mainFactory = await harness.loadFactory();
			const mainCtx = harness.createCtx({ sessionId: "omp-delegate", cwd: harness.tempAgentDir });
			await mainFactory.pi.emit("session_start", { type: "session_start" }, mainCtx);

			const delegateTool = mainFactory.tools.get("antigravity_delegate_tasks");
			const promptTool = mainFactory.tools.get("antigravity_prompt");
			assert.ok(delegateTool);

			// Zod parameter schema checks
			assert.equal(delegateTool.parameters.safeParse({ tasks: [] }).success, false);
			assert.equal(delegateTool.parameters.safeParse({ tasks: [{ task: "" }] }).success, false);
			assert.equal(
				delegateTool.parameters.safeParse({
					tasks: [{ task: "audit config", id: "CFG", name: "Config Auditor" }],
					strategy: "sequential",
				}).success,
				true,
			);

			// Runtime empty/invalid task rejection
			await assert.rejects(
				() => delegateTool.execute("t0", { tasks: [] }, undefined, undefined, mainCtx),
				(e) => e.kind === "invalid_params",
			);

			// Synchronous multi-task fan-out (wait: true)
			const syncOut = await delegateTool.execute(
				"t1",
				{
					tasks: [
						{ id: "A1", name: "Frontend", task: "check ui", context: "src/ui" },
						{ task: "check api" },
					],
					strategy: "parallel",
				},
				undefined,
				undefined,
				mainCtx,
			);
			assert.equal(syncOut.details.taskCount, 2);
			assert.deepEqual(syncOut.details.taskIds, ["A1", "T2"]);
			assert.equal(syncOut.details.stopReason, "end_turn");
			assert.equal(syncOut.details.isolated, false);
			assert.match(syncOut.content[0].text, /\[OMP Multi-Task Delegation -> Antigravity Native Subagents \(parallel\)\]/);
			assert.match(syncOut.content[0].text, /\[A1\] \(role: Frontend\): check ui/);
			assert.match(syncOut.content[0].text, /\[T2\]: check api/);

			// Async wait: false launches via ctx.startAgent and returns structured handle
			const asyncOut = await delegateTool.execute(
				"t2",
				{
					tasks: [{ task: "async-one" }, { task: "async-two" }],
					wait: false,
					name: "Parallel-Audit",
				},
				undefined,
				undefined,
				mainCtx,
			);
			assert.ok(asyncOut.details.agentId);
			assert.ok(asyncOut.details.jobId);
			assert.equal(asyncOut.details.sessionId, syncOut.details.sessionId);
			assert.equal(asyncOut.details.reused, true);
			assert.deepEqual(asyncOut.details.taskIds, ["T1", "T2"]);
			const agent1 = mainCtx.startedAgents[0];
			const agentText = await agent1.promise;
			assert.match(agentText, /\[OMP Multi-Task Delegation -> Antigravity Native Subagents \(parallel\)\]/);

			// Aborting a queued wait: false turn removes only its queue entry without cancelling active sibling turn
			const slowSibling = promptTool.execute(
				"p-active",
				{ prompt: "[MOCK_DELAY:140] active-sibling" },
				undefined,
				undefined,
				mainCtx,
			);
			// Wait a tick so active-sibling holds the active turn slot before wait:false queues behind it.
			await new Promise((r) => setTimeout(r, 20));

			const queuedAsync = await delegateTool.execute(
				"t3",
				{ tasks: [{ task: "queued-to-abort" }], wait: false },
				undefined,
				undefined,
				mainCtx,
			);
			const agent2 = mainCtx.startedAgents.find((a) => a.id === queuedAsync.details.agentId);
			agent2.abort();

			await assert.rejects(() => agent2.promise, (e) => e.kind === "cancelled");
			const siblingRes = await slowSibling;
			assert.equal(siblingRes.details.stopReason, "end_turn");
			assert.match(siblingRes.content[0].text, /active-sibling/);
		} finally {
			await harness.cleanup();
		}
	});

	it("preserves AcpSessionManager and sibling turns across subagent shutdown/clear/switch and disposes on main shutdown & /agy stop (R4)", async () => {
		const harness = createMockOmpHarness();
		try {
			const earlyFactory = await harness.loadFactory();
			const mainFactory = await harness.loadFactory();
			const subAFactory = await harness.loadFactory();
			const subBFactory = await harness.loadFactory();
			const mainCwd = join(harness.tempAgentDir, "repo-r4");
			mkdirSync(mainCwd, { recursive: true });

			const mainCtx = harness.createCtx({
				sessionId: "omp-r4-main",
				cwd: mainCwd,
				agent: { kind: "main" },
				hasUI: true,
			});
			const subACtx = harness.createCtx({ sessionId: "omp-r4-sub-a", cwd: mainCwd, agent: { kind: "sub", name: "sub-a" } });
			const subBCtx = harness.createCtx({ sessionId: "omp-r4-sub-b", cwd: mainCwd, agent: { kind: "sub", name: "sub-b" } });

			await mainFactory.pi.emit("session_start", { type: "session_start" }, mainCtx);
			await subAFactory.pi.emit("session_start", { type: "session_start" }, subACtx);
			await subBFactory.pi.emit("session_start", { type: "session_start" }, subBCtx);

			// Later subagent registerProvider overwrote the shared modelRegistry slot.
			assert.equal(
				harness.modelRegistry.providers.get("agy").streamSimple,
				subBFactory.providerRegistrations.at(-1).def.streamSimple,
			);

			// Start slow turn in sibling subagent A.
			const slowSubAPromise = harness.runStream({
				sessionId: subACtx.sessionId,
				cwd: mainCwd,
				messages: [{ role: "user", content: "[MOCK_DELAY:160] sibling-a-slow" }],
			});

			// Wait until mock ACP child process is live and subA's turn is active.
			const runtime = harness.runtimeRegistry.getRuntime(mainCtx);
			const waitDeadline = Date.now() + 2_000;
			while (
				!(runtime.manager?.getStatus().pid > 0 && runtime.manager?.getStatus().activeTurns > 0) &&
				Date.now() < waitDeadline
			) {
				await new Promise((r) => setTimeout(r, 15));
			}
			const managerBefore = runtime.manager;
			assert.ok(managerBefore);
			const pidBefore = managerBefore.getStatus().pid;
			assert.ok(pidBefore > 0);

			// Fire subagent B lifecycle events + early pre-session_start shutdown (missing ctx.agent).
			await subBFactory.pi.emit("session_switch", { type: "session_switch" }, subBCtx);
			await subBFactory.pi.emit("session_clear", { type: "session_clear" }, subBCtx);
			await subBFactory.pi.emit("session_shutdown", { type: "session_shutdown" }, subBCtx);
			await earlyFactory.pi.emit("session_shutdown", { type: "session_shutdown" }, {});

			// Manager must NOT be disposed and child PID must be unchanged.
			assert.equal(runtime.manager, managerBefore);
			assert.equal(managerBefore._disposed, false);
			assert.equal(managerBefore.isConnected, true);
			assert.equal(managerBefore.getStatus().pid, pidBefore);
			assert.ok(runtime.persistedBindings.size >= 1);

			// Sibling subagent A's slow turn completes cleanly (no "ACP client closed.").
			const subARes = await slowSubAPromise;
			assert.equal(subARes.final.stopReason, "stop");
			const subAText = subARes.final.content.find((c) => c.type === "text")?.text || "";
			assert.match(subAText, /sibling-a-slow/);
			assert.ok(subAText.includes(`pid=${pidBefore};`));

			// Main session_shutdown DOES dispose manager and subprocess.
			await mainFactory.pi.emit("session_shutdown", { type: "session_shutdown" }, mainCtx);
			assert.equal(runtime.manager, null);
			assert.equal(managerBefore._disposed, true);
			assert.equal(managerBefore.isConnected, false);

			// Re-activate main session and test /agy stop + lazy recovery.
			await mainFactory.pi.emit("session_start", { type: "session_start" }, mainCtx);
			const promptTool = mainFactory.tools.get("antigravity_prompt");
			const beforeStop = await promptTool.execute("s1", { prompt: "before-stop" }, undefined, undefined, mainCtx);
			const manager1 = runtime.manager;
			const pid1 = manager1.getStatus().pid;
			assert.ok(pid1 > 0);
			assert.ok(beforeStop.details.sessionId);

			const agyCmd = mainFactory.commands.get("agy");
			await agyCmd.handler("stop", mainCtx);
			assert.equal(runtime.manager, null);
			assert.equal(manager1._disposed, true);

			// Subsequent prompt lazily recreates a fresh AcpSessionManager and new child process.
			const afterStop = await promptTool.execute("s2", { prompt: "after-stop" }, undefined, undefined, mainCtx);
			const manager2 = runtime.manager;
			assert.ok(manager2 && manager2 !== manager1);
			assert.equal(manager2._disposed, false);
			const pid2 = manager2.getStatus().pid;
			assert.ok(pid2 > 0 && pid2 !== pid1);
			assert.match(afterStop.content[0].text, /after-stop/);
		} finally {
			await harness.cleanup();
		}
	});
});

describe("R5 compliance and delegation unit guards", () => {
	it("strips --dangerously-skip-permissions, preserves --disable-telemetry, strips API keys, and enforces nested guard", async () => {
		const tmpDir = mkdtempSync(join(tmpdir(), "omp-agy-r5-"));
		try {
			const cfgPath = join(tmpDir, "antigravity.json");
			writeFileSync(
				cfgPath,
				JSON.stringify({
					disableTelemetry: true,
					extraArgs: ["--dangerously-skip-permissions", "--custom-flag"],
				}),
			);
			const loaded = loadConfig(cfgPath);
			assert.ok(!loaded.extraArgs.includes("--dangerously-skip-permissions"));
			assert.ok(loaded.extraArgs.includes("--custom-flag"));
			assert.match(loaded.warning || "", /Stripped --dangerously-skip-permissions/);

			const args = buildAcpArgs(loaded);
			assert.ok(args.includes("--disable-telemetry"));
			assert.ok(!args.includes("--dangerously-skip-permissions"));

			const childEnv = buildChildEnv(loaded, {
				PATH: "/usr/bin",
				ANTHROPIC_API_KEY: "sk-ant-secret",
				OPENAI_API_KEY: "sk-openai-secret",
				GEMINI_API_KEY: "AIza-secret",
				GOOGLE_API_KEY: "AIza-google",
			});
			assert.equal(childEnv.OMP_ANTIGRAVITY_NESTED, "1");
			assert.equal(Object.hasOwn(childEnv, "ANTHROPIC_API_KEY"), false);
			assert.equal(Object.hasOwn(childEnv, "OPENAI_API_KEY"), false);
			assert.equal(Object.hasOwn(childEnv, "GEMINI_API_KEY"), false);
			assert.equal(Object.hasOwn(childEnv, "GOOGLE_API_KEY"), false);

			// Delegation helpers unit guards
			assert.throws(() => resolveTargetSessionMode({ sessionId: "abc", isolated: true }), (e) => e.kind === "invalid_params");
			assert.throws(() => buildMultiTaskDelegationPrompt({ tasks: [] }), (e) => e.kind === "invalid_params");
			const built = buildNativeSubagentDelegationPrompt({ task: "do work", agentName: "helper", cwd: "/tmp/wt" });
			assert.match(built, /\[OMP Subagent Delegation -> Antigravity Native Subagent\] \(agent=helper, cwd=\/tmp\/wt\)/);
			assert.match(built, /\[Task\]\ndo work/);

			// Nested env guard blocks antigravity_start/prompt/delegate_tasks
			const harness = createMockOmpHarness();
			const prevNested = process.env.OMP_ANTIGRAVITY_NESTED;
			process.env.OMP_ANTIGRAVITY_NESTED = "1";
			try {
				const f = await harness.loadFactory();
				const ctx = harness.createCtx({ sessionId: "omp-nested" });
				await assert.rejects(
					() => f.tools.get("antigravity_start").execute("n1", { prompt: "x" }, undefined, undefined, ctx),
					(e) => e.kind === "recursion_blocked",
				);
				await assert.rejects(
					() =>
						f.tools
							.get("antigravity_delegate_tasks")
							.execute("n2", { tasks: [{ task: "x" }] }, undefined, undefined, ctx),
					(e) => e.kind === "recursion_blocked",
				);
			} finally {
				if (prevNested === undefined) delete process.env.OMP_ANTIGRAVITY_NESTED;
				else process.env.OMP_ANTIGRAVITY_NESTED = prevNested;
				await harness.cleanup();
			}
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

describe("Gate 2 challenger regression tests", () => {
	it("preserves FIFO and maxConcurrentTurns = 1 when prompt() is called right after closeSession()", async () => {
		const { mgr } = createTestManager();
		try {
			const s1 = await mgr.createSession({ cwd: "/tmp" });
			const s2 = await mgr.createSession({ cwd: "/tmp" });
			const completed = [];

			const p1 = mgr.prompt(s1.sessionId, [{ type: "text", text: "TRIGGER_SLOW_CANCEL" }]).catch((err) => err);
			await new Promise((r) => setTimeout(r, 20));

			const p2 = mgr
				.prompt(s2.sessionId, [{ type: "text", text: "[MOCK_DELAY:60] p2-queued" }])
				.then((res) => {
					completed.push("p2");
					return res;
				});

			await mgr.closeSession(s1.sessionId);

			const p3 = mgr
				.prompt(s2.sessionId, [{ type: "text", text: "p3-after-close" }])
				.then((res) => {
					completed.push("p3");
					return res;
				});

			const [r2, r3] = await Promise.all([p2, p3]);
			await p1;

			assert.deepEqual(completed, ["p2", "p3"]);
			assert.match(r2.text, /seen=\[MOCK_DELAY:60\] p2-queued$/);
			assert.match(r3.text, /seen=\[MOCK_DELAY:60\] p2-queued\|p3-after-close$/);
			assert.equal(r3.rawResult._meta.mock.maxObservedConcurrentPrompts, 1);
		} finally {
			await mgr.dispose();
		}
	});

	it("cleans up spawned child process when dispose() runs during in-flight ensureClient()", async () => {
		const spawned = [];
		const exitPromises = [];
		const mgr = new AcpSessionManager({
			config: {
				...DEFAULT_CONFIG,
				command: process.execPath,
				processPerSession: false,
				disableTelemetry: false,
				sandbox: false,
				requestTimeoutMs: 5_000,
				turnTimeoutMs: 5_000,
			},
			spawnFn: (_cmd, _args, spawnOpts) => {
				const child = spawn(process.execPath, [MOCK_SERVER], spawnOpts);
				spawned.push(child);
				exitPromises.push(
					new Promise((res) => {
						child.once("exit", (code, signal) => res({ code, signal }));
					}),
				);
				return child;
			},
		});

		const pErr = mgr.ensureBoundSession("omp-disp", "/tmp").then(
			() => {
				throw new Error("Expected ensureBoundSession to reject after dispose()");
			},
			(err) => err,
		);

		assert.equal(spawned.length, 1);
		await mgr.dispose();

		const err = await pErr;
		assert.ok(err.kind === "closed" || err.kind === "cancelled", `unexpected error kind: ${err.kind}`);
		assert.equal(mgr._client, null);
		assert.equal(mgr._connecting, null);
		assert.equal(mgr._connectingClient, null);

		const exitInfo = await Promise.race([
			exitPromises[0],
			new Promise((_, reject) => setTimeout(() => reject(new Error("Mock ACP subprocess leaked after dispose()")), 2_000)),
		]);
		assert.ok(exitInfo.code !== null || exitInfo.signal !== null);
		assert.ok(spawned[0].exitCode !== null || spawned[0].signalCode !== null);
	});

	it("routes appendEntry and sendMessage to mainPi across subagent registerProvider overwrites and subagent shutdown", async () => {
		const harness = createMockOmpHarness();
		try {
			const fMain = await harness.loadFactory();
			const fSub1 = await harness.loadFactory();
			const fSub2 = await harness.loadFactory();
			const mainCwd = join(harness.tempAgentDir, "repo-main-pi");
			mkdirSync(mainCwd, { recursive: true });

			const mCtx = harness.createCtx({
				sessionId: "omp-main-pi",
				cwd: mainCwd,
				agent: { kind: "main" },
				hasUI: true,
			});
			const s1Ctx = harness.createCtx({
				sessionId: "omp-sub-pi-1",
				cwd: mainCwd,
				agent: { kind: "sub", name: "sub-1" },
			});
			const s2Ctx = harness.createCtx({
				sessionId: "omp-sub-pi-2",
				cwd: mainCwd,
				agent: { kind: "sub", name: "sub-2" },
			});

			await fMain.pi.emit("session_start", { type: "session_start" }, mCtx);
			await fSub1.pi.emit("session_start", { type: "session_start" }, s1Ctx);
			await fSub2.pi.emit("session_start", { type: "session_start" }, s2Ctx);

			// fSub2 overwrote modelRegistry.providers.get("agy"); now shut down fSub2 with ctx = undefined.
			await fSub2.pi.emit("session_shutdown", { type: "session_shutdown" });

			// Invoke streamSimple for mCtx (includes a prior non-agy turn to also exercise handoff sendMessage).
			const streamRes = await harness.runStream({
				sessionId: mCtx.sessionId,
				cwd: mainCwd,
				messages: [
					{ role: "user", content: "prior" },
					{ role: "assistant", provider: "other", model: "other-m", stopReason: "stop", content: "prev" },
					{ role: "user", content: "first-main-turn" },
				],
			});
			assert.equal(streamRes.final.stopReason, "stop");

			assert.ok(fMain.entries.length >= 1, "mainPi must receive persisted session binding entry");
			assert.ok(fMain.sentMessages.length >= 1, "mainPi must receive handoff notice");
			assert.equal(fSub2.entries.length, 0);
			assert.equal(fSub2.sentMessages.length, 0);
			assert.equal(fSub1.entries.length, 0);
			assert.equal(fSub1.sentMessages.length, 0);
		} finally {
			await harness.cleanup();
		}
	});
});

describe("Inline session-log activity stream, live ACP steering, rewind detection, and protocol polish", () => {
	it("formats inline tool, diff, failure, plan, and steer events without redundant noise", () => {
		const fmt = createInlineActivityFormatter();

		// Routine tool start emits once; redundant in_progress/completed updates without diffs stay silent.
		const start = fmt.formatToolEvent({
			toolCallId: "tc1",
			title: "read_file renderer.cpp",
			status: "in_progress",
			locations: [{ path: "src/renderer.cpp", line: 42 }],
		});
		assert.match(start, /^> • \*\*\[agy\]\*\* `read_file renderer\.cpp` \(`src\/renderer\.cpp:42`\)$/);
		assert.equal(
			fmt.formatToolEvent({ toolCallId: "tc1", title: "read_file renderer.cpp", status: "completed" }),
			"",
		);

		// Diff on update emits cleanly once and deduplicates repeats.
		const diffLine = fmt.formatToolEvent({
			toolCallId: "tc2",
			title: "edit_file shader.slang",
			status: "in_progress",
		});
		assert.match(diffLine, /edit_file shader\.slang/);
		const diffUpdate = fmt.formatToolEvent({
			toolCallId: "tc2",
			title: "edit_file shader.slang",
			status: "completed",
			content: [{ type: "diff", path: "shader.slang", oldText: "a\nb", newText: "a\nb\nc" }],
		});
		assert.match(diffUpdate, /✓ \*\*\[agy\]\*\* `diff: shader\.slang \(2 -> 3 lines\)`/);
		assert.equal(
			fmt.formatToolEvent({
				toolCallId: "tc2",
				title: "edit_file shader.slang",
				status: "completed",
				content: [{ type: "diff", path: "shader.slang", oldText: "a\nb", newText: "a\nb\nc" }],
			}),
			"",
		);

		// Failure emits explicit ✗ line once.
		fmt.formatToolEvent({ toolCallId: "tc3", title: "run_command build", status: "in_progress" });
		const failLine = fmt.formatToolEvent({ toolCallId: "tc3", title: "run_command build", status: "failed" });
		assert.match(failLine, /^> ✗ \*\*\[agy\]\*\* `run_command build` \[failed\]$/);
		assert.equal(fmt.formatToolEvent({ toolCallId: "tc3", title: "run_command build", status: "failed" }), "");

		// Plan deduplicates unchanged refreshes and re-emits on status change.
		const p1 = fmt.formatPlanEvent([
			{ content: "Step 1", status: "completed" },
			{ content: "Step 2", status: "in_progress" },
		]);
		assert.match(p1, /Antigravity plan:/);
		assert.match(p1, /✓ Step 1/);
		assert.match(p1, /● Step 2/);
		assert.equal(
			fmt.formatPlanEvent([
				{ content: "Step 1", status: "completed" },
				{ content: "Step 2", status: "in_progress" },
			]),
			"",
		);
		const p2 = fmt.formatPlanEvent([
			{ content: "Step 1", status: "completed" },
			{ content: "Step 2", status: "completed" },
		]);
		assert.match(p2, /✓ Step 2/);

		// Steering marker formats cleanly.
		assert.equal(fmt.formatSteerEvent("Focus on shader binding"), "> ↳ **Steered Antigravity:** Focus on shader binding");
	});

	it("declares explicit fs/terminal=false capabilities, streams plan & tools inline into session log (no bottom widget), and folds thoughtTokens into output", async () => {
		const harness = createMockOmpHarness();
		try {
			const mainFactory = await harness.loadFactory();
			const widgetCalls = [];
			const mainCtx = harness.createCtx({
				sessionId: "omp-polish-caps",
				cwd: harness.tempAgentDir,
				agent: { kind: "main" },
				hasUI: true,
				ui: {
					notify: () => {},
					setWorkingMessage: () => {},
					setWidget: (key, content, opts) => widgetCalls.push({ key, content, opts }),
					select: async () => 0,
				},
			});
			await mainFactory.pi.emit("session_start", { type: "session_start" }, mainCtx);

			// 1. Verify explicit clientCapabilities sent during initialize
			const capsRes = await harness.runStream({
				sessionId: mainCtx.sessionId,
				cwd: harness.tempAgentDir,
				messages: [{ role: "user", content: "TRIGGER_CAPS_CHECK" }],
			});
			const capsText = capsRes.final.content.find((c) => c.type === "text")?.text || "{}";
			assert.deepEqual(JSON.parse(capsText), {
				fs: { readTextFile: false, writeTextFile: false },
				terminal: false,
			});

			// 2. Verify ACP plan + tool calls stream inline into partial.content (never pinned via setWidget)
			const planRes = await harness.runStream({
				sessionId: mainCtx.sessionId,
				cwd: harness.tempAgentDir,
				messages: [
					{ role: "user", content: "TRIGGER_CAPS_CHECK" },
					{ role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "stop", content: [{ type: "text", text: capsText }] },
					{ role: "user", content: "TRIGGER_PLAN_AND_TOOLS" },
				],
			});
			assert.equal(planRes.final.stopReason, "stop");
			assert.equal(widgetCalls.length, 0, "must not pin any bottom aboveEditor widget");
			const textBlocks = planRes.final.content.filter((c) => c.type === "text").map((c) => c.text);
			assert.equal(textBlocks.length, 2, "expected inline activity block followed by prose reply block");
			assert.match(textBlocks[0], /Antigravity plan:/);
			assert.match(textBlocks[0], /Patch shader binding/);
			assert.match(textBlocks[0], /read_file renderer\.cpp/);
			assert.match(textBlocks[0], /src\/renderer\.cpp:42/);
			assert.equal(textBlocks[1], "plan-and-tools-ok");
			assert.equal(planRes.final.usage.input, 120_000);
			assert.equal(planRes.final.usage.output, 1_200, "outputTokens already includes thoughtTokens (no double-counting)");
			assert.equal(planRes.final.usage.reasoningTokens, 400);
			assert.equal(planRes.final.usage.cacheRead, 480_000);
			assert.equal(planRes.final.usage.totalTokens, 601_200);
			assert.equal(
				planRes.final.usage.contextTokens,
				42_000,
				"contextTokens must reflect usage_update.used rather than cumulative multi-step totalTokens",
			);

			// Unit checks on mapAcpUsage fallback totalTokens, reasoningTokens, and contextTokens=0 guard
			const u1 = mapAcpUsage({ input_tokens: 10, output_tokens: 12, thought_tokens: 7 }, { contextTokens: 15 });
			assert.equal(u1.output, 12);
			assert.equal(u1.reasoningTokens, 7);
			assert.equal(u1.totalTokens, 22);
			assert.equal(u1.contextTokens, 15);
			const u2 = mapAcpUsage({ inputTokens: 10, outputTokens: 8, reasoningTokens: 3, totalTokens: 18 }, { contextTokens: 0 });
			assert.equal(u2.output, 8);
			assert.equal(u2.reasoningTokens, 3);
			assert.equal(u2.totalTokens, 18);
			assert.equal(u2.contextTokens, undefined, "used=0 heartbeat must not clobber contextTokens");
		} finally {
			await harness.cleanup();
		}
	});

	it("steers an active Antigravity turn live via pi.on('input') and /agy steer while letting commands and queue shorthand pass through", async () => {
		assert.equal(shouldBypassSteeringInput("/agy status"), true);
		assert.equal(shouldBypassSteeringInput("!git status"), true);
		assert.equal(shouldBypassSteeringInput("$print(1)"), true);
		assert.equal(shouldBypassSteeringInput(">> queue for next turn"), true);
		assert.equal(shouldBypassSteeringInput("? quick side question"), true);
		assert.equal(shouldBypassSteeringInput("Skip tests and patch renderer"), false);

		const harness = createMockOmpHarness();
		try {
			const mainFactory = await harness.loadFactory();
			const mainCwd = join(harness.tempAgentDir, "repo-steer");
			mkdirSync(mainCwd, { recursive: true });

			const mainCtx = harness.createCtx({
				sessionId: "omp-steer-main",
				cwd: mainCwd,
				agent: { kind: "main" },
				model: { provider: "agy", id: "gemini-4-neon" },
				hasUI: true,
			});
			await mainFactory.pi.emit("session_start", { type: "session_start" }, mainCtx);

			// Idle input must NOT be consumed
			const idleResult = await mainFactory.pi.emit("input", { type: "input", text: "normal prompt", source: "interactive" }, mainCtx);
			assert.equal(idleResult, undefined);

			// Start an in-flight steerable turn
			const turnP = harness.runStream({
				sessionId: mainCtx.sessionId,
				cwd: mainCwd,
				messages: [{ role: "user", content: "TRIGGER_STEERABLE" }],
			});

			// Wait briefly for the turn to become active
			const deadline = Date.now() + 2_000;
			while (!harness.runtimeRegistry.getRuntime(mainCtx)?.activeMainTurn && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 15));
			}
			assert.ok(harness.runtimeRegistry.getRuntime(mainCtx)?.activeMainTurn, "expected activeMainTurn");

			// Commands, shell shortcuts, queue shorthand, and non-agy models must pass through untouched
			assert.equal(
				await mainFactory.pi.emit("input", { type: "input", text: "/agy status", source: "interactive" }, mainCtx),
				undefined,
			);
			assert.equal(
				await mainFactory.pi.emit("input", { type: "input", text: ">> follow up later", source: "interactive" }, mainCtx),
				undefined,
			);
			assert.equal(
				await mainFactory.pi.emit(
					"input",
					{ type: "input", text: "other model steer", source: "interactive" },
					{ ...mainCtx, model: { provider: "openai", id: "gpt-6.3-astra" } },
				),
				undefined,
			);

			// Normal user input while active steers Antigravity live and returns { handled: true }
			const steerRes = await mainFactory.pi.emit(
				"input",
				{ type: "input", text: "focus on shader compiler", source: "interactive" },
				mainCtx,
			);
			assert.deepEqual(steerRes, { handled: true });

			const turnOut = await turnP;
			assert.equal(turnOut.final.stopReason, "stop");
			const combined = turnOut.final.content
				.filter((c) => c.type === "text")
				.map((c) => c.text)
				.join("\n");
			assert.match(combined, /working;/);
			assert.match(combined, /Steered Antigravity:\*\* focus on shader compiler/);
			assert.match(combined, /steered-by:focus on shader compiler/);
			assert.equal(harness.runtimeRegistry.getRuntime(mainCtx)?.activeMainTurn, null);

			// Verify /agy steer also works directly against an active turn
			const turnP2 = harness.runStream({
				sessionId: mainCtx.sessionId,
				cwd: mainCwd,
				messages: [
					{ role: "user", content: "TRIGGER_STEERABLE" },
					{ role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "stop", content: [{ type: "text", text: "done" }] },
					{ role: "user", content: "TRIGGER_STEERABLE" },
				],
			});
			const deadline2 = Date.now() + 2_000;
			while (!harness.runtimeRegistry.getRuntime(mainCtx)?.activeMainTurn && Date.now() < deadline2) {
				await new Promise((r) => setTimeout(r, 15));
			}
			const agyCmd = mainFactory.commands.get("agy");
			await agyCmd.handler("steer use fast path", mainCtx);
			const turnOut2 = await turnP2;
			const combined2 = turnOut2.final.content
				.filter((c) => c.type === "text")
				.map((c) => c.text)
				.join("\n");
			assert.match(combined2, /steered-by:use fast path/);
		} finally {
			await harness.cleanup();
		}
	});

	it("detects main-session rewind/edit and starts a fresh ACP session with prior kept-branch handoff without false positives on subagents or retries", async () => {
		const harness = createMockOmpHarness();
		try {
			const mainFactory = await harness.loadFactory();
			const subFactory = await harness.loadFactory();
			const mainCwd = join(harness.tempAgentDir, "repo-rewind");
			mkdirSync(mainCwd, { recursive: true });

			const mainCtx = harness.createCtx({
				sessionId: "omp-rewind-main",
				cwd: mainCwd,
				agent: { kind: "main" },
				hasUI: true,
			});
			const subCtx = harness.createCtx({
				sessionId: "omp-rewind-sub",
				cwd: mainCwd,
				agent: { kind: "sub", name: "helper" },
			});
			await mainFactory.pi.emit("session_start", { type: "session_start" }, mainCtx);
			await subFactory.pi.emit("session_start", { type: "session_start" }, subCtx);

			// Turn 1 on main
			const t1 = await harness.runStream({
				sessionId: mainCtx.sessionId,
				cwd: mainCwd,
				messages: [{ role: "user", content: "first-turn" }],
			});
			const t1Text = t1.final.content.find((c) => c.type === "text")?.text || "";
			const sid1 = t1Text.match(/sessionId=([^;]+);/)?.[1];
			assert.ok(sid1);

			// Turn 2 on main reuses same ACP session
			const t2 = await harness.runStream({
				sessionId: mainCtx.sessionId,
				cwd: mainCwd,
				messages: [
					{ role: "user", content: "first-turn" },
					{ role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "stop", content: [{ type: "text", text: "first-reply" }] },
					{ role: "user", content: "second-turn" },
				],
			});
			const t2Text = t2.final.content.find((c) => c.type === "text")?.text || "";
			assert.equal(t2Text.match(/sessionId=([^;]+);/)?.[1], sid1);

			// Subagent call has only 1 user message — MUST NOT trigger main rewind!
			const subTurn = await harness.runStream({
				sessionId: subCtx.sessionId,
				cwd: mainCwd,
				messages: [{ role: "user", content: "sub-task-1" }],
			});
			const subText = subTurn.final.content.find((c) => c.type === "text")?.text || "";
			assert.equal(subText.match(/sessionId=([^;]+);/)?.[1], sid1, "subagent turn must not trigger main rewind");

			// Aborted turn 3 followed by retry turn 3 MUST NOT trigger false rewind
			const ac = new AbortController();
			const abortedP = harness.runStream({
				sessionId: mainCtx.sessionId,
				cwd: mainCwd,
				signal: ac.signal,
				messages: [
					{ role: "user", content: "first-turn" },
					{ role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "stop", content: [{ type: "text", text: "first-reply" }] },
					{ role: "user", content: "second-turn" },
					{ role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "stop", content: [{ type: "text", text: "second-reply" }] },
					{ role: "user", content: "TRIGGER_SLOW_CANCEL" },
				],
			});
			setTimeout(() => ac.abort(), 30);
			const abortedRes = await abortedP;
			assert.equal(abortedRes.final.stopReason, "aborted");

			const retryT3 = await harness.runStream({
				sessionId: mainCtx.sessionId,
				cwd: mainCwd,
				messages: [
					{ role: "user", content: "first-turn" },
					{ role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "stop", content: [{ type: "text", text: "first-reply" }] },
					{ role: "user", content: "second-turn" },
					{ role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "stop", content: [{ type: "text", text: "second-reply" }] },
					{ role: "user", content: "third-turn-retry" },
				],
			});
			const retryT3Text = retryT3.final.content.find((c) => c.type === "text")?.text || "";
			assert.equal(retryT3Text.match(/sessionId=([^;]+);/)?.[1], sid1, "retrying an aborted turn must reuse warm session");

			// Now user rewinds back to turn 2 (editing second-turn -> userTurnCount=2 <= syncedMainUserTurns=3)
			const rewoundT2 = await harness.runStream({
				sessionId: mainCtx.sessionId,
				cwd: mainCwd,
				messages: [
					{ role: "user", content: "first-turn" },
					{ role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "stop", content: [{ type: "text", text: "first-reply" }] },
					{ role: "user", content: "second-turn-edited" },
				],
			});
			const rewoundText = rewoundT2.final.content.find((c) => c.type === "text")?.text || "";
			const sid2 = rewoundText.match(/sessionId=([^;]+);/)?.[1];
			assert.ok(sid2 && sid2 !== sid1, "rewind must start a fresh ACP session instead of keeping discarded future turns");
			assert.match(rewoundText, /rewound branch/);
			assert.match(rewoundText, /first-turn/);
			assert.match(rewoundText, /first-reply/);
			assert.match(rewoundText, /second-turn-edited/);
			assert.ok(!rewoundText.includes("third-turn-retry"));

			// Subsequent turn 3 on the rewound branch reuses sid2 cleanly
			const afterRewindT3 = await harness.runStream({
				sessionId: mainCtx.sessionId,
				cwd: mainCwd,
				messages: [
					{ role: "user", content: "first-turn" },
					{ role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "stop", content: [{ type: "text", text: "first-reply" }] },
					{ role: "user", content: "second-turn-edited" },
					{ role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "stop", content: [{ type: "text", text: "edited-reply" }] },
					{ role: "user", content: "new-third-turn" },
				],
			});
			const afterRewindText = afterRewindT3.final.content.find((c) => c.type === "text")?.text || "";
			assert.equal(afterRewindText.match(/sessionId=([^;]+);/)?.[1], sid2);
		} finally {
			await harness.cleanup();
		}
	});

	it("includes the OMP session log path during handoff and subagent delegation when available", async () => {
		const sessionLogPath = "/tmp/omp-sessions/example-session.jsonl";

		// 1. Truncated handoff explicitly points to the full untruncated JSONL log
		const truncatedHandoff = buildHandoffPrefix(
			[
				{ role: "user", content: "one " + "a".repeat(500) },
				{ role: "assistant", provider: "air", model: "qwen", stopReason: "stop", content: "two" },
				{ role: "user", content: "three" },
				{ role: "assistant", provider: "air", model: "qwen", stopReason: "stop", content: "four" },
				{ role: "user", content: "latest" },
			],
			{ maxMessages: 2, maxChars: 5000, sessionLogPath },
		);
		assert.equal(truncatedHandoff.truncated, true);
		assert.match(truncatedHandoff.text, /Full untruncated OMP session log \(JSONL\).*example-session\.jsonl/);

		// 2. Long toolResult alone marks truncated=true and links the session log
		const toolTruncHandoff = buildHandoffPrefix(
			[
				{ role: "user", content: "run check" },
				{ role: "assistant", provider: "air", model: "qwen", stopReason: "stop", content: "running" },
				{ role: "toolResult", toolName: "bash", toolCallId: "1", isError: false, content: [{ type: "text", text: "x".repeat(400) }] },
				{ role: "user", content: "continue" },
			],
			{ sessionLogPath },
		);
		assert.equal(toolTruncHandoff.truncated, true);
		assert.match(toolTruncHandoff.text, /Full untruncated OMP session log \(JSONL\).*example-session\.jsonl/);

		// 3. End-to-end main handoff & subagent delegation pass ctx.sessionManager.getSessionFile()
		const harness = createMockOmpHarness();
		try {
			const mainFactory = await harness.loadFactory();
			const subFactory = await harness.loadFactory();
			const mainCwd = join(harness.tempAgentDir, "repo-loglink");
			mkdirSync(mainCwd, { recursive: true });

			const mainCtx = harness.createCtx({
				sessionId: "omp-loglink-main",
				sessionFile: sessionLogPath,
				cwd: mainCwd,
				agent: { kind: "main" },
			});
			const subCtx = harness.createCtx({
				sessionId: "omp-loglink-sub",
				cwd: mainCwd,
				agent: { kind: "sub", name: "auditor" },
			});
			await mainFactory.pi.emit("session_start", { type: "session_start" }, mainCtx);
			await subFactory.pi.emit("session_start", { type: "session_start" }, subCtx);

			const mainTurn = await harness.runStream({
				sessionId: mainCtx.sessionId,
				cwd: mainCwd,
				messages: [
					{ role: "user", content: "prior question" },
					{ role: "assistant", provider: "openai", model: "gpt", stopReason: "stop", content: "prior answer" },
					{ role: "user", content: "now agy look" },
				],
			});
			const mainText = mainTurn.final.content.find((c) => c.type === "text")?.text || "";
			assert.ok(mainText.includes(sessionLogPath), "handoff prompt should include OMP session log path");

			const subTurn = await harness.runStream({
				sessionId: subCtx.sessionId,
				cwd: mainCwd,
				messages: [{ role: "user", content: "inspect shaders" }],
			});
			const subText = subTurn.final.content.find((c) => c.type === "text")?.text || "";
			assert.ok(subText.includes(sessionLogPath), "subagent delegation should include parent OMP session log path");

			const delegateTool = mainFactory.tools.get("antigravity_delegate_tasks");
			const multiOut = await delegateTool.execute(
				"m1",
				{ tasks: [{ task: "check build" }] },
				undefined,
				undefined,
				mainCtx,
			);
			assert.ok(multiOut.content[0].text.includes(sessionLogPath), "multi-task delegation should include OMP session log path");
		} finally {
			await harness.cleanup();
		}
	});

	it("handles OMP compaction without false rewind resets, detects native Antigravity compaction drops, and supports /agy compact", async () => {
		const harness = createMockOmpHarness();
		try {
			const mainFactory = await harness.loadFactory();
			const mainCwd = join(harness.tempAgentDir, "repo-compact");
			mkdirSync(mainCwd, { recursive: true });
			const notifications = [];
			const mainCtx = harness.createCtx({
				sessionId: "omp-compact-main",
				cwd: mainCwd,
				agent: { kind: "main" },
				model: { provider: "agy", id: "gemini-4-neon" },
				hasUI: true,
				ui: {
					notify: (msg, level) => notifications.push({ msg, level }),
					setWorkingMessage: () => {},
					select: async () => 0,
				},
			});
			await mainFactory.pi.emit("session_start", { type: "session_start" }, mainCtx);

			// 1. session_before_compact cancels on agy/* and hints /agy compact when manual customInstructions are given
			const cancelRes = await mainFactory.pi.emit(
				"session_before_compact",
				{ type: "session_before_compact", customInstructions: "focus on renderer" },
				mainCtx,
			);
			assert.deepEqual(cancelRes, { cancel: true });
			assert.ok(notifications.some((n) => /\/agy compact/.test(n.msg)));

			// 2. Establish 2 turns on the bound session
			const t1 = await harness.runStream({
				sessionId: mainCtx.sessionId,
				cwd: mainCwd,
				messages: [{ role: "user", content: "turn-one" }],
			});
			const sid1 = (t1.final.content.find((c) => c.type === "text")?.text || "").match(/sessionId=([^;]+);/)?.[1];
			assert.ok(sid1);

			await harness.runStream({
				sessionId: mainCtx.sessionId,
				cwd: mainCwd,
				messages: [
					{ role: "user", content: "turn-one" },
					{ role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "stop", content: [{ type: "text", text: "r1" }] },
					{ role: "user", content: "turn-two" },
				],
			});

			// 3. OMP compacts (shrinking messages to [compactionSummary, user]) -> MUST NOT trigger false rewind reset!
			await mainFactory.pi.emit("session_compact", { type: "session_compact", fromExtension: false }, mainCtx);
			const afterOmpCompact = await harness.runStream({
				sessionId: mainCtx.sessionId,
				cwd: mainCwd,
				messages: [
					{ role: "compactionSummary", summary: "Kept architectural summary of turns 1-2." },
					{ role: "user", content: "continue after omp compact" },
				],
			});
			const afterOmpText = afterOmpCompact.final.content.map((c) => c.text || "").join("\n");
			assert.equal(
				afterOmpText.match(/sessionId=([^;]+);/)?.[1],
				sid1,
				"OMP compaction must keep the bound ACP session instead of triggering rewind reset",
			);
			assert.match(afterOmpText, /Kept architectural summary of turns 1-2/);
			assert.ok(!notifications.some((n) => /Detected OMP rewind\/edit/.test(n.msg)));

			// Even without session_compact firing, a compactionSummary after last agy turn prevents false rewind!
			const runtime = harness.runtimeRegistry.getRuntime(mainCtx);
			runtime.syncedMainUserTurns.set(`${mainCtx.sessionId}::${resolve(mainCwd)}`, 10);
			const defensiveCheck = await harness.runStream({
				sessionId: mainCtx.sessionId,
				cwd: mainCwd,
				messages: [
					{ role: "compactionSummary", summary: "Restored compacted branch." },
					{ role: "user", content: "continue restored" },
				],
			});
			const defensiveText = defensiveCheck.final.content.map((c) => c.text || "").join("\n");
			assert.equal(defensiveText.match(/sessionId=([^;]+);/)?.[1], sid1);

			// 4. Native Antigravity compaction (usage_update.used drops 240K -> 42K) surfaces inline + updates contextTokens
			const nativeCompact = await harness.runStream({
				sessionId: mainCtx.sessionId,
				cwd: mainCwd,
				messages: [
					{ role: "compactionSummary", summary: "Restored compacted branch." },
					{ role: "user", content: "continue restored" },
					{ role: "assistant", provider: "agy", model: "gemini-4-neon", stopReason: "stop", content: [{ type: "text", text: "ok" }] },
					{ role: "user", content: "TRIGGER_NATIVE_COMPACTION" },
				],
			});
			const nativeCombined = nativeCompact.final.content.map((c) => c.text || "").join("\n");
			assert.match(nativeCombined, /Native context compacted \(240K → 42K \/ 1\.0M\)/);
			assert.match(nativeCombined, /after-native-compact/);
			assert.equal(nativeCompact.final.usage.contextTokens, 42_000);

			// 5. /agy compact [focus] invokes native /compact on the bound ACP session and reports token delta
			const agyCmd = mainFactory.commands.get("agy");
			await agyCmd.handler("compact keep shader notes", mainCtx);
			const lastNotice = notifications.at(-1)?.msg || "";
			assert.match(lastNotice, /Compacted Antigravity ACP session/);
			assert.match(lastNotice, /42K → 28K/);
			assert.match(lastNotice, /compacted:\/compact keep shader notes/);
		} finally {
			await harness.cleanup();
		}
	});

	it("pauses request timeouts while waiting for permission approval, resumes afterward, and still honors AbortSignal", async () => {
		let receivedSignal = null;
		const { mgr } = createTestManager({
			config: { turnTimeoutMs: 120 },
			onPermissionRequest: async (req) => {
				receivedSignal = req.signal ?? null;
				// Wait longer than turnTimeoutMs (260ms > 120ms) while simulating user approval wait.
				await new Promise((r) => setTimeout(r, 260));
				return { outcome: { outcome: "selected", optionId: "allow-once" } };
			},
		});
		try {
			const s = await mgr.createSession({ cwd: "/tmp" });

			// 1. Waiting >2x turnTimeoutMs for permission approval MUST NOT time out the request.
			const res = await mgr.prompt(s.sessionId, [{ type: "text", text: "TRIGGER_TOOL_AND_PERMISSION" }]);
			assert.equal(res.text, "approved-and-edited");

			// 2. Normal unpaused timeouts still fire once no approval is pending.
			await assert.rejects(
				() => mgr.prompt(s.sessionId, [{ type: "text", text: "TRIGGER_SLOW_CANCEL" }], { timeoutMs: 80 }),
				(e) => {
					assert.equal(e.kind, "timeout");
					return true;
				},
			);

			// 3. AbortSignal still cancels immediately while paused on an approval wait and propagates req.signal.
			const ac = new AbortController();
			const abortP = mgr.prompt(s.sessionId, [{ type: "text", text: "TRIGGER_TOOL_AND_PERMISSION" }], {
				signal: ac.signal,
				onPermissionRequest: async (req) => {
					receivedSignal = req.signal ?? null;
					await new Promise((resolve) => {
						req.signal?.addEventListener("abort", resolve, { once: true });
						setTimeout(resolve, 2_000);
					});
					return { outcome: { outcome: "cancelled" } };
				},
			});
			setTimeout(() => ac.abort(), 50);
			await assert.rejects(() => abortP, (e) => {
				assert.equal(e.kind, "cancelled");
				return true;
			});
			assert.equal(receivedSignal, ac.signal);
			assert.equal(receivedSignal.aborted, true);
		} finally {
			await mgr.dispose();
		}
	});

	it("disables wall-clock turn timeouts by default (turnTimeoutMs: 0), allows 0 or positive caps in config, and still honors AbortSignal", async () => {
		assert.equal(DEFAULT_CONFIG.turnTimeoutMs, 0);

		const tmpDir = mkdtempSync(join(tmpdir(), "omp-agy-cfg-"));
		try {
			const missingCfg = loadConfig(join(tmpDir, "missing.json"));
			assert.equal(missingCfg.turnTimeoutMs, 0);

			const zeroPath = join(tmpDir, "zero.json");
			writeFileSync(zeroPath, JSON.stringify({ turnTimeoutMs: 0 }), "utf8");
			assert.equal(loadConfig(zeroPath).turnTimeoutMs, 0);

			const negPath = join(tmpDir, "neg.json");
			writeFileSync(negPath, JSON.stringify({ turnTimeoutMs: -1 }), "utf8");
			assert.equal(loadConfig(negPath).turnTimeoutMs, 0);

			const posPath = join(tmpDir, "pos.json");
			writeFileSync(posPath, JSON.stringify({ turnTimeoutMs: 900_000 }), "utf8");
			assert.equal(loadConfig(posPath).turnTimeoutMs, 900_000);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}

		// With turnTimeoutMs: 0 (default) and a tiny requestTimeoutMs, a turn that outlasts
		// requestTimeoutMs must NOT time out, while AbortSignal still cancels immediately.
		const { mgr } = createTestManager({
			config: { requestTimeoutMs: 1_000, turnTimeoutMs: 0 },
		});
		try {
			const s = await mgr.createSession({ cwd: "/tmp" });
			const ac = new AbortController();
			const slowTurn = mgr.prompt(s.sessionId, [{ type: "text", text: "TRIGGER_SLOW_CANCEL" }], {
				signal: ac.signal,
			});
			// Let it run well past a short window without timing out, then abort cleanly.
			await new Promise((r) => setTimeout(r, 150));
			assert.equal(mgr.isTurnActive(s.sessionId), true);
			ac.abort();
			await assert.rejects(
				() => slowTurn,
				(e) => {
					assert.equal(e.kind, "cancelled");
					return true;
				},
			);
		} finally {
			await mgr.dispose();
		}
	});
});
