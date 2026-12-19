import { AcpError } from "./errors.mjs";

/**
 * Resolve how a tool call targets an ACP session.
 * Rejects combining an explicit `sessionId` with `isolated: true`.
 *
 * @param {{ sessionId?: string, isolated?: boolean }} [params]
 * @returns {{ mode: "explicit" | "isolated" | "bound", sessionId?: string }}
 */
export function resolveTargetSessionMode({ sessionId, isolated } = {}) {
	const trimmedId = typeof sessionId === "string" ? sessionId.trim() : "";
	if (trimmedId && isolated === true) {
		throw new AcpError("Cannot combine explicit sessionId with isolated: true.", {
			kind: "invalid_params",
		});
	}
	if (trimmedId) {
		return { mode: "explicit", sessionId: trimmedId };
	}
	if (isolated === true) {
		return { mode: "isolated", sessionId: undefined };
	}
	return { mode: "bound", sessionId: undefined };
}

/**
 * Wrap an initial OMP subagent task (or explicit `delegate: true` prompt) so
 * Antigravity executes the work inside a native Antigravity subagent and returns
 * a concise, self-contained final report without bloating the bound parent ACP context.
 *
 * Preserves Antigravity's native agent loop, tools, permissions, and system prompt.
 *
 * @param {{ task: string, agentName?: string, handoffText?: string, cwd?: string, context?: string, sessionLogPath?: string }} params
 * @returns {string}
 */
export function buildNativeSubagentDelegationPrompt({ task, agentName, handoffText, cwd, context, sessionLogPath } = {}) {
	const taskText = typeof task === "string" ? task.trim() : "";
	const logPath = typeof sessionLogPath === "string" ? sessionLogPath.trim() : "";
	const headerMeta = [];
	if (typeof agentName === "string" && agentName.trim()) {
		headerMeta.push(`agent=${agentName.trim()}`);
	}
	if (typeof cwd === "string" && cwd.trim()) {
		headerMeta.push(`cwd=${cwd.trim()}`);
	}

	const sections = [
		`[OMP Subagent Delegation -> Antigravity Native Subagent]${headerMeta.length ? ` (${headerMeta.join(", ")})` : ""}`,
		[
			"Execute this task inside a native Antigravity subagent so exploratory file reads, searches, tool traces, and intermediate reasoning stay isolated from the parent Antigravity session context.",
			"Keep Antigravity's native tools, permission checks, and system behavior intact.",
			"Return only a concise, self-contained final report covering: outcome, changed files (if any), checks run, and key evidence or errors.",
		].join(" "),
	];

	if (logPath && (!handoffText || !handoffText.includes(logPath))) {
		sections.push(`OMP session log (JSONL, read only if omitted/prior session context is needed): ${logPath}`);
	}

	if (typeof context === "string" && context.trim()) {
		sections.push("", "[Additional Context]", context.trim());
	}
	if (typeof handoffText === "string" && handoffText.trim()) {
		sections.push("", "[Handoff Context]", handoffText.trim());
	}

	sections.push("", "[Task]", taskText);
	return sections.join("\n");
}

/**
 * Validate and build a structured multi-task fan-out prompt instructing Antigravity
 * to run each task inside parallel (or sequential) native Antigravity subagents.
 *
 * @param {{ tasks: Array<{ task: string, id?: string, name?: string, context?: string, cwd?: string }>, cwd?: string, strategy?: "parallel" | "sequential", sessionLogPath?: string }} params
 * @returns {{ prompt: string, taskIds: string[], strategy: "parallel" | "sequential" }}
 */
export function buildMultiTaskDelegationPrompt({ tasks, cwd, strategy = "parallel", sessionLogPath } = {}) {
	if (!Array.isArray(tasks) || tasks.length === 0) {
		throw new AcpError("tasks must be a non-empty array.", { kind: "invalid_params" });
	}
	if (strategy !== undefined && strategy !== "parallel" && strategy !== "sequential") {
		throw new AcpError(`Invalid delegation strategy "${strategy}". Must be "parallel" or "sequential".`, {
			kind: "invalid_params",
		});
	}
	const normalizedStrategy = strategy === "sequential" ? "sequential" : "parallel";

	const usedIds = new Set();
	const normalizedTasks = tasks.map((item, idx) => {
		if (!item || typeof item !== "object" || typeof item.task !== "string" || !item.task.trim()) {
			throw new AcpError(`Task at index ${idx} must have a non-empty "task" string.`, {
				kind: "invalid_params",
			});
		}
		const baseId = (typeof item.id === "string" && item.id.trim()) || `T${idx + 1}`;
		let taskId = baseId;
		if (usedIds.has(taskId)) {
			let suffix = 2;
			while (usedIds.has(`${baseId}-${suffix}`)) {
				suffix += 1;
			}
			taskId = `${baseId}-${suffix}`;
		}
		usedIds.add(taskId);

		return {
			id: taskId,
			name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : "",
			task: item.task.trim(),
			context: typeof item.context === "string" && item.context.trim() ? item.context.trim() : "",
			cwd: typeof item.cwd === "string" && item.cwd.trim() ? item.cwd.trim() : "",
		};
	});

	const taskIds = normalizedTasks.map((t) => t.id);
	const modeInstruction =
		normalizedStrategy === "sequential"
			? "Execute the following tasks sequentially inside native Antigravity subagents (one per task), keeping exploratory reads and intermediate tool output isolated from the parent Antigravity session context."
			: "Spawn and fan out parallel native Antigravity subagents (one per task below) so exploratory reads, searches, and intermediate tool output stay isolated from the parent Antigravity session context.";

	const logPath = typeof sessionLogPath === "string" ? sessionLogPath.trim() : "";
	const lines = [
		`[OMP Multi-Task Delegation -> Antigravity Native Subagents (${normalizedStrategy})]`,
		...(typeof cwd === "string" && cwd.trim() ? [`Workspace cwd: ${cwd.trim()}`] : []),
		...(logPath ? [`OMP session log (JSONL, read only if omitted/prior session context is needed): ${logPath}`] : []),
		modeInstruction,
		"Wait for all delegated subagents to finish; surface any per-task failures explicitly without hiding errors.",
		"Keep Antigravity's native tools, permission checks, and system behavior intact.",
		"Return a consolidated final report organized by task label (e.g. [T1], [T2], ...) with: status (ok/error), concise findings/outcome, touched files, and checks run.",
		"",
		"[Tasks]",
	];

	for (const item of normalizedTasks) {
		const meta = [item.name ? `role: ${item.name}` : "", item.cwd ? `cwd: ${item.cwd}` : ""]
			.filter(Boolean)
			.join(", ");
		lines.push(`- [${item.id}]${meta ? ` (${meta})` : ""}: ${item.task}`);
		if (item.context) {
			lines.push(`  Context: ${item.context}`);
		}
	}

	return {
		prompt: lines.join("\n"),
		taskIds,
		strategy: normalizedStrategy,
	};
}

/**
 * Determine whether `messages` represents the initial turn of an OMP subagent task
 * (i.e. no prior completed `agy` assistant turn exists in the message history).
 *
 * @param {Array<Record<string, unknown>>} messages
 * @param {string} [providerId="agy"]
 * @returns {boolean}
 */
export function isInitialSubagentTaskPrompt(messages, providerId = "agy") {
	if (!Array.isArray(messages) || messages.length === 0) return true;
	return !messages.some(
		(m) =>
			m?.role === "assistant" &&
			m.provider === providerId &&
			m.stopReason !== "aborted" &&
			m.stopReason !== "error",
	);
}
