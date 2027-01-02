import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ompPolishChrome, {
	formatClaudeAssistantText,
	isToolTurnAssistantMessage,
	listSpinnerVerbPacks,
	replaceWorkingLeadWithSpinner,
	resolveSpinnerVerbs,
} from "../extensions/chrome.ts";
import {
	buildDiffFromBeforeAfter,
	buildWriteDiff,
	paintSolidBand,
	parseDiffEntriesFromText,
	renderClaudeDiffRows,
} from "../extensions/diff.ts";
import ompPolishFooter from "../extensions/footer.ts";
import { hydrateModelMetrics, indexModelMetricsFromRows, loadCachedModelMetrics } from "../extensions/model-metrics.ts";
import {
	ACTIVE_SESSION_KEY,
	FOOTER_SYNC_KEY,
	FOOTER_WAKE_KEY,
	FILE_DIFF_STORE_KEY,
	NATIVE_TSP_HOST_KEY,
	SUBAGENT_LEAD_RGB,
	buildAssistantRequestRows,
	buildClaudeSubagentsHudRows,
	buildClaudeTodoHudRows,
	buildClaudeTopicRows,
	buildClaudeUserRows,
	buildClaudeWelcomeRows,
	buildClaudeWorkingRow,
	extractMutationDiffFromArgs,
	extractMutationPathFromArgs,
	indentAssistantProseRows,
	isNativeTspHost,
	patchTranscriptInstanceForClaudeSpacing,
} from "../extensions/painters.ts";
import {
	cleanAssistantTextForDisplay,
	demoteLeakedThinking,
	stripDuplicatedThinking,
} from "../extensions/thinking.ts";
import ompPolishTools, { formatMcpOrGenericToolName } from "../extensions/tools.ts";

function createHarness() {
	const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
	const commands = new Map<string, any>();
	const presenters: Array<(block: any) => any> = [];
	const assistantRenderers: Array<(ctx: any) => any> = [];
	const shapes: any[] = [];
	const labels: string[] = [];

	const pi: any = {
		pi: {
			cfgExtensionTranscriptPresenters: { get: () => true },
			cfgExtensionAssistantTextRenderers: { get: () => true },
			settings: {},
		},
		setLabel(label: string) {
			labels.push(label);
		},
		on(event: string, handler: (event: any, ctx: any) => any) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerTranscriptPresenter(fn: (block: any) => any) {
			presenters.push(fn);
			return () => {
				const idx = presenters.indexOf(fn);
				if (idx >= 0) presenters.splice(idx, 1);
			};
		},
		registerAssistantTextRenderer(fn: (ctx: any) => any) {
			assistantRenderers.push(fn);
		},
		registerComposerShape(shape: any) {
			shapes.push(shape);
		},
		registerCommand(name: string, def: any) {
			commands.set(name, def);
		},
		getActiveTools: () => ["read", "edit", "write", "bash", "grep"],
		getThinkingLevel: () => "high",
		getSessionName: () => "测试会话",
	};

	const emit = async (event: string, payload: any = {}, ctx: any = {}) => {
		let lastResult: any;
		for (const handler of handlers.get(event) ?? []) {
			const res = await handler(payload, ctx);
			if (res !== undefined) lastResult = res;
		}
		return lastResult;
	};

	const present = (block: any) => {
		for (const p of presenters) {
			const ans = p(block);
			if (ans !== undefined) return ans;
		}
		return undefined;
	};

	return { pi, emit, present, assistantRenderers, commands, shapes, labels };
}

function spanText(value: any): string {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return value.map((s) => (typeof s === "string" ? s : s.t ?? "")).join("");
	return "";
}

const mockTheme = {
	dark: true,
	fg: (_color: string, text: string) => text,
};

describe("omp-polish themes", () => {
	test("dark and light Claude Code themes include all required OMP tokens and Claude symbol overrides", () => {
		const requiredFg = [
			"accent", "border", "borderAccent", "borderMuted", "success", "error", "warning", "muted", "dim",
			"text", "thinkingText", "userMessageText", "customMessageText", "customMessageLabel", "toolTitle",
			"toolOutput", "mdHeading", "mdLink", "mdLinkUrl", "mdCode", "mdCodeBlock", "mdCodeBlockBorder",
			"mdQuote", "mdQuoteBorder", "mdHr", "mdListBullet", "toolDiffAdded", "toolDiffRemoved", "toolDiffContext",
			"syntaxComment", "syntaxKeyword", "syntaxFunction", "syntaxVariable", "syntaxString", "syntaxNumber",
			"syntaxType", "syntaxOperator", "syntaxPunctuation", "thinkingOff", "thinkingMinimal", "thinkingLow",
			"thinkingMedium", "thinkingHigh", "thinkingXhigh", "bashMode", "pythonMode", "statusLineSep",
			"statusLineModel", "statusLinePath", "statusLineGitClean", "statusLineGitDirty", "statusLineContext",
			"statusLineSpend", "statusLineStaged", "statusLineDirty", "statusLineUntracked", "statusLineOutput",
			"statusLineCost", "statusLineSubagents",
		];
		const requiredBg = [
			"selectedBg", "userMessageBg", "customMessageBg", "toolPendingBg", "toolSuccessBg", "toolErrorBg", "statusLineBg",
		];
		for (const file of ["claude-code.json", "claude-code-light.json"]) {
			const raw = JSON.parse(readFileSync(join(import.meta.dir, "..", "themes", file), "utf8"));
			for (const key of [...requiredFg, ...requiredBg]) {
				expect(raw.colors[key]).toBeDefined();
			}
			expect(raw.symbols.overrides["status.success"]).toBe("●");
			expect(raw.symbols.overrides["tree.last"]).toBe("⎿");
			expect(raw.symbols.spinnerFrames).toContain("✻");
			expect(raw.terminal.ansi.length).toBe(16);
		}
		const dark = JSON.parse(readFileSync(join(import.meta.dir, "..", "themes", "claude-code.json"), "utf8"));
		expect(dark.vars.userBg).toBe("#373737");
		expect(dark.vars.userFg).toBe("#ffffff");
		expect(dark.vars.bashPink).toBe("#fd5db1");
		expect(dark.vars.defaultFg).toBe("");
	});
});

describe("omp-polish tools & MCP formatting", () => {
	test("formats both OMP and Pi MCP wire names as Claude Code server - tool", () => {
		expect(formatMcpOrGenericToolName("mcp__codegraph_explore")).toBe("codegraph - explore");
		expect(formatMcpOrGenericToolName("mcp__cua_computer_use_click")).toBe("cua-computer-use - click");
		expect(formatMcpOrGenericToolName("mcp__context_mode__ctx_execute")).toBe("context-mode - ctx_execute");
		expect(formatMcpOrGenericToolName("ctx_resume")).toBe("ctx_resume");
	});

	test("folds consecutive bash/read/grep calls into one compact head with live elapsed timer and hides followers", async () => {
		const h = createHarness();
		ompPolishTools(h.pi);

		const refreshed: string[][] = [];
		let toolsExpanded: boolean | undefined;
		const ctx = {
			cwd: "D:\\Workspace\\demo",
			hasUI: true,
			sessionManager: { getBranch: () => [] },
			ui: {
				setToolsExpanded: (v: boolean) => {
					toolsExpanded = v;
				},
				refreshTranscript: (ids: string[]) => refreshed.push(ids),
				notify: () => {},
			},
		};

		await h.emit("session_start", {}, ctx);
		expect(toolsExpanded).toBe(false);

		await h.emit("agent_start", {}, ctx);
		await h.emit("tool_execution_start", { toolCallId: "c1", toolName: "bash", args: { command: "git status" } }, ctx);
		await h.emit("tool_execution_start", { toolCallId: "c2", toolName: "read", args: { path: "D:\\Workspace\\demo\\a.ts" } }, ctx);
		await h.emit("tool_execution_start", { toolCallId: "t_hidden", toolName: "todo", args: { op: "done" } }, ctx);
		await h.emit("tool_execution_start", { toolCallId: "c3", toolName: "eval", args: { code: "print(1 + 1)" } }, ctx);

		const liveHead = h.present({ type: "toolCall", id: "c1", toolName: "bash", args: { command: "git status" }, isError: false, isPartial: true });
		expect(spanText(liveHead.compact.label)).toContain("Running 1 shell command, reading 1 file, evaluating 1 script…");
		expect(spanText(liveHead.compact.label)).toMatch(/· \d+s/);
		expect(spanText(liveHead.compact.rows[0])).toContain("⎿ eval print(1 + 1)");
		expect(h.present({ type: "toolCall", id: "c2", toolName: "read", args: {}, isError: false, isPartial: true })).toBe("hidden");
		expect(h.present({ type: "toolCall", id: "c3", toolName: "eval", args: {}, isError: false, isPartial: true })).toBe("hidden");

		await h.emit("tool_execution_end", { toolCallId: "c1", toolName: "bash", isError: false, result: { content: [] } }, ctx);
		await h.emit("tool_execution_end", { toolCallId: "c2", toolName: "read", isError: false, result: { content: [] } }, ctx);
		await h.emit("tool_execution_end", { toolCallId: "c3", toolName: "eval", isError: false, result: { content: [] } }, ctx);

		const doneHead = h.present({ type: "toolCall", id: "c1", toolName: "bash", args: { command: "git status" }, isError: false, isPartial: false });
		expect(spanText(doneHead.compact.label)).toContain("Ran 1 shell command, read 1 file, evaluated 1 script");
		expect(refreshed.length).toBeGreaterThan(0);

		// Verify streaming parallel read calls fold immediately BEFORE tool_execution_start fires (prevents 5-line burst + inline viewport collapse gap)
		await h.emit("agent_start", {}, ctx);
		const stream1 = h.present({ type: "toolCall", id: "s1", toolName: "read", args: { path: "D:\\Workspace\\demo\\f1.ts" }, isError: false, isPartial: true });
		const stream2 = h.present({ type: "toolCall", id: "s2", toolName: "read", args: { path: "D:\\Workspace\\demo\\f2.ts" }, isError: false, isPartial: true });
		expect(stream2).toBe("hidden");
		const stream1Updated = h.present({ type: "toolCall", id: "s1", toolName: "read", args: { path: "D:\\Workspace\\demo\\f1.ts" }, isError: false, isPartial: true });
		expect(spanText(stream1Updated.compact.label)).toContain("Reading 2 files…");
		expect(spanText(stream1Updated.compact.rows[0])).toContain("⎿ Read f2.ts");

		// Verify /resume rebuildFromBranch folds consecutive tool turns across hidden thinking blocks when hideThinkingBlock: true
		h.pi.pi.settings = { get: (k: string) => (k === "hideThinkingBlock" ? true : undefined) };
		const resumeCtx = {
			cwd: "D:\\Workspace\\demo",
			hasUI: true,
			sessionManager: {
				getBranch: () => [
					{
						type: "message",
						message: {
							role: "assistant",
							content: [
								{ type: "thinking", thinking: "Step 1 hidden thought" },
								{ type: "toolCall", id: "r1", name: "bash", arguments: { command: "echo 1" } },
							],
						},
					},
					{ type: "message", message: { role: "toolResult", toolCallId: "r1", toolName: "bash", isError: false, content: [] } },
					{
						type: "message",
						message: {
							role: "assistant",
							content: [
								{ type: "thinking", thinking: "Step 2 hidden thought" },
								{ type: "toolCall", id: "r2", name: "eval", arguments: { code: "1+1" } },
							],
						},
					},
					{ type: "message", message: { role: "toolResult", toolCallId: "r2", toolName: "eval", isError: false, content: [] } },
				],
			},
			ui: { setToolsExpanded: () => {}, refreshTranscript: () => {}, notify: () => {} },
		};
		await h.emit("session_switch", { reason: "resume" }, resumeCtx);
		const resumedHead = h.present({ type: "toolCall", id: "r1", toolName: "bash", args: { command: "echo 1" }, isError: false, isPartial: false });
		expect(spanText(resumedHead.compact.label)).toContain("Ran 1 shell command, evaluated 1 script");
		expect(h.present({ type: "toolCall", id: "r2", toolName: "eval", args: { code: "1+1" }, isError: false, isPartial: false })).toBe("hidden");

		await h.emit("session_shutdown", {}, ctx);
	});

	test("intercepts MCP, context-mode, hindsight, web_search, update_topic, and file mutations while keeping ask native", async () => {
		const h = createHarness();
		ompPolishTools(h.pi);
		const ctx = {
			cwd: "D:\\Workspace\\demo",
			hasUI: false,
			sessionManager: { getBranch: () => [] },
			ui: { setToolsExpanded: () => {}, refreshTranscript: () => {}, notify: () => {} },
		};
		await h.emit("agent_start", {}, ctx);

		const mcpOmp = h.present({
			type: "toolCall",
			id: "m0",
			toolName: "mcp__cua_computer_use_click",
			args: { query: "Submit button" },
			isError: false,
			isPartial: false,
			result: { content: [{ type: "text", text: "ok" }] },
		});
		expect(spanText(mcpOmp.compact.label)).toBe("cua-computer-use - click Submit button");
		expect(spanText(mcpOmp.compact.rows[0])).toContain("⎿ 1 line");

		const webSearch = h.present({
			type: "toolCall",
			id: "ws1",
			toolName: "web_search",
			args: { query: "oh-my-pi theme schema" },
			isError: false,
			isPartial: false,
			result: { content: [{ type: "text", text: "r1\nr2" }] },
		});
		expect(spanText(webSearch.compact.label)).toBe("web_search oh-my-pi theme schema");

		const topic = h.present({
			type: "toolCall",
			id: "ut1",
			toolName: "update_topic",
			args: { summary: "正在核对键位配置" },
			isError: false,
			isPartial: false,
		});
		expect(spanText(topic.compact.label)).toBe("正在核对键位配置");

		const editCompact = h.present({
			type: "toolCall",
			id: "e1",
			toolName: "edit",
			args: { path: "D:\\Workspace\\demo\\a.ts", old_text: "a\nb", new_text: "a\nb\nc" },
			isError: false,
			isPartial: false,
		});
		expect(spanText(editCompact.compact.label)).toBe("Update(a.ts)");
		expect(spanText(editCompact.compact.rows[0])).toContain("⎿ Updated +1 -0");

		expect(h.present({ type: "toolCall", id: "t1", toolName: "todo", args: {}, isError: false, isPartial: false })).toBe("hidden");
		expect(h.present({ type: "toolCall", id: "q1", toolName: "ask", args: {}, isError: false, isPartial: false })).toBeUndefined();
		await h.emit("session_shutdown", {}, ctx);
	});

	test("keeps agent traffic out of file diffs and breaks tool groups across visible chat messages", async () => {
		const h = createHarness();
		ompPolishTools(h.pi);
		const sent = { id: "send", toolName: "write", args: { path: "agent://123/Guide", content: "请确认\n第二行" } };
		const call = (id: string) => ({ type: "toolCall", id, name: "read", arguments: { path: `${id}.ts` } });
		const assistant = (part: object) => ({ type: "message", message: { role: "assistant", content: [part] } });
		const incoming = { type: "custom_message", customType: "irc:incoming", display: true, content: "reply" };
		const ctx = {
			cwd: process.cwd(), hasUI: false,
			sessionManager: { getBranch: () => [assistant(call("before")), incoming, assistant(call("after")),
				assistant({ type: "toolCall", id: sent.id, name: sent.toolName, arguments: sent.args })] },
		};
		await h.emit("session_start", {}, ctx);
		const diffs: Map<string, unknown> = Reflect.get(globalThis, FILE_DIFF_STORE_KEY);
		expect(diffs.has(sent.id)).toBe(false);
		const read = (id: string, path = `${id}.ts`) => ({ type: "toolCall", id, toolName: "read", args: { path } });
		expect(spanText(h.present(read("after")).compact.label)).toContain("after.ts");
		await h.emit("tool_execution_start", { ...sent, toolCallId: sent.id }, ctx);
		expect(h.present({ type: "toolCall", ...sent, isPartial: true })).toBe("full");
		const result = { details: { message: { receipts: [{ to: "Guide", outcome: "failed" }] } } };
		await h.emit("tool_execution_end", { ...sent, toolCallId: sent.id, result, isError: true }, ctx);
		expect(h.present({ type: "toolCall", ...sent, args: {}, result, isError: true })).toBe("full");
		expect(diffs.has(sent.id)).toBe(false);
		expect(h.present(read("peer", "agent://peers"))).toBe("full");
		for (const path of ["proc://job/kill", "cfg://ui", "agent://all"]) {
			expect(h.present({ type: "toolCall", ...sent, args: { file_path: path } })).toBe("full");
		}
		const file = h.present({ type: "toolCall", ...sent, args: { path: "agent.txt", content: "ordinary" } });
		expect(spanText(file.compact.label)).toBe("Write(agent.txt)");
		await h.emit("session_shutdown", {}, ctx);
	});

	test("formats single and batch task subagent calls in genuine Claude Code Agent style", async () => {
		const h = createHarness();
		ompPolishTools(h.pi);
		const ctx = {
			cwd: "D:\\Workspace\\demo",
			hasUI: false,
			sessionManager: { getBranch: () => [] },
			ui: { setToolsExpanded: () => {}, refreshTranscript: () => {}, notify: () => {} },
		};
		await h.emit("agent_start", {}, ctx);

		// 1. Batch async-launched subagents (matching the user's 3-worker screenshot)
		const batchAsync = h.present({
			type: "toolCall",
			id: "task-batch-1",
			toolName: "task",
			args: {
				context: "Audit Executor custom apps",
				tasks: [
					{ name: "ConduitIcon", task: "Update Executor conduit app icon to new brand" },
					{ name: "Messaging", model: "www/gpt-6.2-sol", task: "Find bugs and performance issues in five services" },
					{ name: "Controls", model: "www/gpt-6.2-sol", task: "Review five repos for bugs and performance" },
				],
			},
			isError: false,
			isPartial: false,
			result: {
				content: [{ type: "text", text: "Launched 3 background tasks" }],
				details: {
					results: [
						{ id: "ConduitIcon", agent: "task", resolvedModel: "www/kimi-k3.2-flash", exitCode: 0, durationMs: 0 },
						{ id: "Messaging", agent: "task", resolvedModel: "www/gpt-6.2-sol", exitCode: 0, durationMs: 0 },
						{ id: "Controls", agent: "task", resolvedModel: "www/gpt-6.2-sol", exitCode: 0, durationMs: 0 },
					],
					totalDurationMs: 120,
					async: { state: "running", jobId: "j1", type: "task" },
				},
			},
		});
		expect(spanText(batchAsync.compact.label)).toContain("3 background agents launched");
		expect(batchAsync.compact.rows.length).toBe(3);
		expect(spanText(batchAsync.compact.rows[0])).toBe(
			"├─ ConduitIcon [kimi-k3.2-flash]: Update Executor conduit app icon to new brand",
		);
		expect(spanText(batchAsync.compact.rows[1])).toBe(
			"├─ Messaging [gpt-6.2-sol]: Find bugs and performance issues in five services",
		);
		expect(spanText(batchAsync.compact.rows[2])).toBe(
			"└─ Controls [gpt-6.2-sol]: Review five repos for bugs and performance",
		);

		// 2. Batch streaming & finished states
		const batchRunning = h.present({
			type: "toolCall",
			id: "task-batch-2",
			toolName: "task",
			args: {
				context: "Search repos",
				tasks: [
					{ name: "RepoA", agent: "scout", task: "Scan repo A" },
					{ name: "RepoB", agent: "scout", task: "Scan repo B" },
				],
			},
			isError: false,
			isPartial: true,
		});
		expect(spanText(batchRunning.compact.label)).toBe("Running 2 scout agents…");

		const batchFinished = h.present({
			type: "toolCall",
			id: "task-batch-3",
			toolName: "task",
			args: {
				context: "Search repos",
				tasks: [
					{ name: "RepoA", task: "Scan repo A" },
					{ name: "RepoB", task: "Scan repo B" },
				],
			},
			isError: false,
			isPartial: false,
			result: {
				content: [],
				details: {
					results: [
						{ id: "RepoA", agent: "task", exitCode: 0, durationMs: 4200 },
						{ id: "RepoB", agent: "task", exitCode: 1, durationMs: 5100, error: "timeout" },
					],
					totalDurationMs: 5100,
				},
			},
		});
		expect(spanText(batchFinished.compact.label)).toContain("2 agents finished");
		expect(spanText(batchFinished.compact.label)).toContain("1 failed");
		expect(spanText(batchFinished.compact.rows[1])).toContain("· failed");

		// 3. Single specialist agent
		const singleDone = h.present({
			type: "toolCall",
			id: "task-single-1",
			toolName: "task",
			args: { name: "ConduitIcon", agent: "scout", task: "Inspect conduit svg assets" },
			isError: false,
			isPartial: false,
			result: {
				content: [{ type: "text", text: "ok" }],
				details: {
					results: [
						{
							id: "ConduitIcon",
							agent: "scout",
							exitCode: 0,
							tokens: 8420,
							durationMs: 14200,
							resolvedModel: "www/deepseek-v4.1-flash",
						},
					],
					totalDurationMs: 14200,
				},
			},
		});
		expect(spanText(singleDone.compact.label)).toBe("Scout(ConduitIcon: Inspect conduit svg assets) [deepseek-v4.1-flash]");
		expect(spanText(singleDone.compact.rows[0])).toContain("⎿ Done (8.4k tokens · 14s)");

		await h.emit("session_shutdown", {}, ctx);
	});
});

describe("omp-polish thinking hygiene & Claude diff bands", () => {
	test("strips echoed thinking prefixes and leaked tool-turn CoT while preserving Chinese bullet lists", () => {
		const echoed = stripDuplicatedThinking({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "We need to inspect config.yml and themes/claude-code.json carefully before editing." },
				{ type: "text", text: "We need to inspect config.yml and themes/claude-code.json carefully before editing.\n已定位到配置问题。" },
			],
		});
		expect(echoed.content[1].text).toBe("已定位到配置问题。");

		const bulletTurn = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Let's summarize phase 1 and run read." },
				{ type: "text", text: "阶段检查结果：\n- 主题配色已对齐\n- 工具框已去除" },
				{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
			],
		};
		const kept = demoteLeakedThinking(bulletTurn);
		expect(kept.content.some((p: any) => p.type === "text" && p.text.includes("- 主题配色已对齐"))).toBe(true);

		const leakedSelfTalk = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Checking window." },
				{ type: "text", text: "Let's call launch_app now. Tool-only." },
				{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "ls" } },
			],
		};
		expect(cleanAssistantTextForDisplay({ message: leakedSelfTalk, contentIndex: 1, text: "Let's call launch_app now. Tool-only." })).toBe("");
	});

	test("renders Shiki + word-level Claude Code RGB diff bands for edit and write", () => {
		const diff = buildDiffFromBeforeAfter("const limit = 2000;\n", "const limit = 4000;\n");
		expect(diff.added).toBe(1);
		expect(diff.removed).toBe(1);
		const rows = renderClaudeDiffRows(diff.lines, 80, mockTheme, "read.ts", 16);
		expect(rows.length).toBe(2);
		// Exact Claude Code Dark removed/added RGB bands + word-diff bands
		expect(rows[0]).toContain("\x1b[48;2;122;41;54m");
		expect(rows[0]).toContain("\x1b[48;2;179;89;107m");
		expect(rows[1]).toContain("\x1b[48;2;34;92;43m");
		expect(rows[1]).toContain("\x1b[48;2;56;166;96m");

		const writeDiff = buildWriteDiff("line1\nline2");
		expect(writeDiff.added).toBe(2);
		const parsed = parseDiffEntriesFromText("@@ -10,1 +10,1 @@\n-oldVal\n+newVal");
		expect(parsed?.lines[0]?.num.trim()).toBe("10");
		expect(extractMutationDiffFromArgs("edit", { edits: [{ old_text: "x", new_text: "y" }] })?.added).toBe(1);
		// OMP native @@:open / @@:find / @@:rep patch DSL + pipe-numbered details.diff
		const ompArgs = { input: "@@:open src/hello.ts\n@@:find\nexport const count = 10;\n@@:rep\nexport const count = 20;" };
		expect(extractMutationPathFromArgs(ompArgs)).toBe("src/hello.ts");
		const dslDiff = extractMutationDiffFromArgs("edit", ompArgs);
		expect(dslDiff?.added).toBe(1);
		expect(dslDiff?.removed).toBe(1);
		const detailsDiff = extractMutationDiffFromArgs("edit", ompArgs, { diff: " 1|const a = 1;\n-2|export const count = 10;\n+2|export const count = 20;" });
		expect(detailsDiff?.lines.length).toBe(3);
	});
});

describe("omp-polish painters & chrome helpers", () => {
	test("paints Clawd crab welcome, 2-col ● assistant hanging indent, and working row with elapsed timer", () => {
		const welcome = buildClaudeWelcomeRows("19.8.14", 100, mockTheme, (s) => s, "D:\\Workspace\\General");
		expect(welcome.length).toBe(3);
		expect(welcome[0]).toContain("▐▛███▛█");
		const session = { model: { name: "Kimi K3.2 Flash" }, thinkingLevel: "high" };
		const small = buildClaudeWelcomeRows("19.9.0", 26, mockTheme, (s) => s, "D:\\Workspace\\agent-extras", session);
		expect(small[1]).toContain(session.model.name);
		expect(small[2]).toContain("agent-extras");
		const wide = buildClaudeWelcomeRows("19.9.0", 100, mockTheme, (s) => s, "D:\\Workspace", session);
		expect(wide[1]).toContain("Kimi K3.2 Flash with high effort");
		expect(welcome[0]).toContain("v19.8.14");

		const indented = indentAssistantProseRows(["- item 1", "- item 2"], true, mockTheme, (s) => s);
		expect(indented.rows).toEqual(["● - item 1", "  - item 2"]);

		const work = buildClaudeWorkingRow("✻", "Knocking…", 12, 1450, 100, mockTheme, (s) => s);
		expect(work).toBe(" ✻ Knocking… (12s · ↓ 1.4k tokens)");

		expect(buildClaudeWorkingRow("✻", "Working…", 125, 0, 80, mockTheme, (s) => s)).toContain("2m 5s");
		const userTheme = {
			...mockTheme,
			bg: (_c: string, t: string) => `\x1b[48;2;55;55;55m${t}\x1b[49m`,
		};
		const userCard = buildClaudeUserRows(["你好 Executor\x1b[m", "continued"], 40, userTheme, { visWidthFn: Bun.stringWidth });
		expect(userCard.firstContentRow).toBe(0);
		expect(userCard.rows.map((row) => Bun.stripANSI(row).trimEnd())).toEqual([" ❯ 你好 Executor", "   continued"]);
		expect(userCard.rows[0]).toContain("\x1b[m\x1b[48;2;55;55;55m");
		expect(userCard.rows.map((row) => Bun.stringWidth(row))).toEqual([39, 39]);
		const tight = buildClaudeUserRows(["1234"], 8, userTheme, { reaction: "ok" });
		expect(Bun.stripANSI(tight.rows[0]!)).toBe(" ❯ 1234");

		const row = " \x1b[38;2;154;154;162m ⎋\x1b[39m \x1b[38;2;217;119;87mSweeping…\x1b[39m";
		expect(replaceWorkingLeadWithSpinner(row, "✻")).not.toContain("⎋");

		const todoRows = buildClaudeTodoHudRows(
			{
				phases: [
					{
						tasks: [
							{ content: "核对 Executor 自定义应用清单与源码", status: "completed" },
							{ content: "派 worker 更新并验证 Conduit 新版图标", status: "in_progress" },
							{ content: "逐个检查功能缺陷和优化点", status: "pending" },
						],
					},
				],
			},
			false,
			100,
			mockTheme,
			(s) => [s],
		);
		expect(todoRows[0]).toBe("");
		expect(todoRows[1]).toContain("3");
		expect(todoRows[1]).toContain("tasks (");
		expect(todoRows[1]).toContain("1");
		expect(todoRows[1]).toContain("in progress");
		expect(todoRows[1]).not.toContain("TODO");
		expect(todoRows[2]).toContain("✔");
		expect(todoRows[2]).toContain("\x1b[9m核对 Executor 自定义应用清单与源码\x1b[29m");
		expect(todoRows[3]).toContain("◼");
		expect(todoRows[3]).toContain("\x1b[1m");
		expect(todoRows[4]).toContain("◻");
		expect(todoRows.join("\n")).not.toContain("├─");
		expect(todoRows.join("\n")).not.toContain("└─");

		const subHud = buildClaudeSubagentsHudRows(
			[
				{
					id: "ConduitIcon",
					agent: "task",
					description: "Update Executor conduit app icon to new brand",
					model: { identity: "www/kimi-k3.2-flash" },
				},
				{
					id: "Messaging",
					agent: "task",
					description: "Find bugs and performance issues in five services",
					model: { identity: "www/gpt-6.2-sol" },
				},
				{
					id: "Controls",
					agent: "reviewer",
					description: "Review five repos for bugs and performance",
					model: { identity: "www/gpt-6.2-sol" },
				},
			],
			{ expanded: false, livePreview: false, hubKey: "Alt+A" },
			120,
			mockTheme,
			(s) => s,
		);
		expect(subHud.rows[0]).toBe("");
		expect(subHud.rows[1]).toContain("┌─ ");
		expect(subHud.rows[1]).toContain(`\x1b[1;38;2;${SUBAGENT_LEAD_RGB.join(";")}mteam-lead`);
		expect(subHud.rows[1]).toContain("· 3 running · alt+a to view");
		expect(subHud.rows[1]).not.toContain("Subagents");
		expect(subHud.rows[2]).toContain("├─ ");
		expect(subHud.rows[2]).toContain("@ConduitIcon");
		expect(subHud.rows[2]).toContain("[kimi-k3.2-flash]");
		expect(subHud.rows[2]).not.toContain("●");
		expect(subHud.rows[3]).toContain("├─ ");
		expect(subHud.rows[3]).toContain("@Messaging");
		expect(subHud.rows[4]).toContain("└─ ");
		expect(subHud.rows[4]).toContain("@Controls");
		expect(subHud.rows[4]).toContain("(reviewer)");
		// Verify all 3 concurrent workers received distinct Claude Code subagent RGB identity colors
		const rgbMatches = subHud.rows
			.slice(2, 5)
			.map((r) => /\x1b\[1;38;2;(\d+;\d+;\d+)m@/.exec(r)?.[1])
			.filter(Boolean);
		expect(new Set(rgbMatches).size).toBe(3);
		expect(subHud.hits.map((h) => h.act)).toEqual([
			"subagents.focus=ConduitIcon",
			"subagents.focus=Messaging",
			"subagents.focus=Controls",
		]);

		// Verify Shell.transcript compact-run unpacking so consecutive compact tool calls separate by 1 blank row
		class MockTranscript {
			items: any[] = [];
			blocks() {
				return this.items;
			}
			shownBlocks() {
				return this.items;
			}
			append(factory: any, options?: any) {
				const entry = { factory, compact: options?.compact ?? (() => false) };
				this.items.push(entry);
				return entry;
			}
			insertBefore(_anchor: any, factory: any, options?: any) {
				const entry = { factory, compact: options?.compact ?? (() => false) };
				this.items.unshift(entry);
				return entry;
			}
		}
		const mockT = new MockTranscript();
		mockT.append(() => null, { compact: () => true });
		expect(mockT.items[0].compact()).toBe(true);
		let replayed = 0;
		patchTranscriptInstanceForClaudeSpacing(mockT, { replayHistory: () => { replayed++; } });
		expect(mockT.items[0].compact()).toBe(false);
		expect(replayed).toBe(1);
		mockT.append(() => null, { compact: () => true, prompt: false });
		expect(mockT.items[1].compact()).toBe(false);

		// Verify update_topic & diff rows carry explicit 24-bit RGB foregrounds alongside their 24-bit backgrounds
		// so dark-mode desktop Rex PTYs mirrored onto light-background mobile Rex Pocket stay high-contrast (>12:1)
		// instead of falling back to Rex Pocket's black default foreground on dark #2e323a / #225c2b bands.
		const realisticDarkTheme = {
			dark: true,
			fg: (color: string, text: string) =>
				color === "accent" ? `\x1b[38;2;215;119;87m${text}\x1b[39m` : text,
		};
		const topicDarkRows = buildClaudeTopicRows(
			[{ title: "", summary: "已按这个结构推送，GitHub 首页默认显示英文 README.md。" }],
			realisticDarkTheme,
			80,
		);
		expect(topicDarkRows.length).toBe(1);
		// Must set #2e323a bg AND explicit #f5f6f8 fg, and re-assert #f5f6f8 right after `▍`'s `\x1b[39m`!
		expect(topicDarkRows[0]).toContain("\x1b[48;2;46;50;58m\x1b[38;2;245;246;248m");
		expect(topicDarkRows[0]).toContain("\x1b[38;2;215;119;87m▍\x1b[39m\x1b[38;2;245;246;248m 已按这个结构推送");
		expect(topicDarkRows[0]?.endsWith("\x1b[39;49m")).toBe(true);

		const realisticLightTheme = {
			dark: false,
			fg: (color: string, text: string) =>
				color === "accent" ? `\x1b[38;2;200;90;50m${text}\x1b[39m` : text,
		};
		const topicLightRows = buildClaudeTopicRows(
			[{ title: "进度", summary: "浅色主题原生显示。" }],
			realisticLightTheme,
			80,
		);
		expect(topicLightRows[0]).toContain("\x1b[48;2;242;243;245m\x1b[38;2;31;35;40m");
		expect(topicLightRows[0]).toContain("▍\x1b[39m\x1b[38;2;31;35;40m \x1b[1m进度\x1b[22m: 浅色主题原生显示。");

		// Verify RGB channel values 39 or 49 inside 38;2;39;49;100m are NEVER misparsed as SGR 39/49 resets
		const trickyRgb = paintSolidBand("\x1b[38;2;39;49;100mhello\x1b[39m world", "\x1b[48;2;46;50;58m", "\x1b[38;2;245;246;248m");
		expect(trickyRgb).toContain("\x1b[38;2;39;49;100mhello\x1b[39m\x1b[38;2;245;246;248m world");

		const diffDarkRows = renderClaudeDiffRows(
			[{ sign: "+", num: "1", body: "const ok = true;" }],
			80,
			realisticDarkTheme,
		);
		expect(diffDarkRows[0]).toContain("\x1b[48;2;34;92;43m\x1b[38;2;236;240;245m");
		expect(diffDarkRows[0]).toContain("\x1b[39m\x1b[38;2;236;240;245mconst ok = true;");

		// Verify omp.assistant.request renders cleanly (zero lone `▸` when head is empty; proper status line when populated)
		expect(buildAssistantRequestRows({ head: [] }, realisticDarkTheme, 80)).toEqual([]);
		expect(buildAssistantRequestRows(undefined, realisticDarkTheme, 80)).toEqual([]);
		const reqRows = buildAssistantRequestRows(
			{
				head: [{ s: "muted", t: "Waiting for first token · 1m40s" }],
				details: [[{ s: "dim", t: "provider retry #1" }]],
			},
			realisticDarkTheme,
			80,
		);
		expect(reqRows.length).toBe(2);
		expect(reqRows[0]).toContain("Waiting for first token · 1m40s");
		expect(reqRows[0]).not.toContain("▸");
		expect(reqRows[1]).toContain("provider retry #1");
	});

	test("registers omp-polish composer shape, spinner verbs, and footer widget", async () => {
		const dir = mkdtempSync(join(tmpdir(), "omp-polish-v2-"));
		const cfg = join(dir, "omp-polish.json");
		try {
			const h = createHarness();
			ompPolishChrome(h.pi, cfg);
			ompPolishFooter(h.pi, cfg);

			const shape = h.shapes.find((s) => s.id === "omp-polish");
			expect(shape).toBeDefined();
			expect(shape.gutter).toBe("❯ ");
			expect(listSpinnerVerbPacks()).toContain("breaking-bad");
			expect(resolveSpinnerVerbs("breaking-bad").verbs).toContain("Knocking");
			expect(formatClaudeAssistantText("Hello")).toBe("● Hello");
			expect(
				isToolTurnAssistantMessage({
					role: "assistant",
					content: [{ type: "text", text: "Checking" }, { type: "toolCall", name: "eval" }],
				}),
			).toBe(true);
			expect(
				isToolTurnAssistantMessage({
					role: "assistant",
					content: [{ type: "text", text: "Done" }],
				}),
			).toBe(false);

			let widgetFactory: any;
			const ctx = {
				cwd: "D:\\Workspace\\agent-extras",
				hasUI: true,
				model: { id: "www/kimi-k3.2-flash", reasoning: true, contextWindow: 262144 },
				getContextUsage: () => ({ tokens: 12000, contextWindow: 262144, percent: 4.5 }),
				ui: {
					setWorkingMessage: () => {},
					notify: () => {},
					composer: { setShape: () => {} },
					setWidget: (_k: string, fn: any) => {
						widgetFactory = fn;
					},
				},
			};
			await h.emit("session_start", {}, ctx);
			expect(widgetFactory).toBeDefined();
			const view = widgetFactory({ requestRender: () => {} });
			const lines = view.render(120);
			expect(lines[0]).toContain("Kimi");
			expect(lines[0]).toContain("\u{F30DD}");
			expect(lines[0]).toContain("high");

			// Verify Shift+Tab composer wake triggers immediate footer requestRender when thinking level changes
			let renderRequests = 0;
			const view2 = widgetFactory({ requestRender: () => { renderRequests++; } });
			view2.render(120);
			let currentLevel = "low";
			h.pi.getThinkingLevel = () => currentLevel;
			(globalThis as any)[FOOTER_WAKE_KEY]?.();
			await new Promise((r) => queueMicrotask(() => r(undefined)));
			expect(renderRequests).toBe(1);
			expect(view2.render(120)[0]).toContain("low");

			// Verify async /model <model-id> mutation (where OMP emits no extension event and editor doesn't repaint) still refreshes footer automatically
			const beforeSwitchRenders = renderRequests;
			ctx.model = { id: "www/gpt-6.3-astra", reasoning: true, contextWindow: 500000 };
			await new Promise((r) => setTimeout(r, 260));
			expect(renderRequests).toBeGreaterThan(beforeSwitchRenders);
			expect(view2.render(120)[0]).toContain("GPT");
			expect(view2.render(120)[0]).toContain("Astra");
			// Verify Shift+Tab into OMP's `auto` thinking mode displays `auto (high)` instead of misleadingly showing `high`
			currentLevel = "high";
			(globalThis as any)[ACTIVE_SESSION_KEY] = { configuredThinkingLevel: () => "auto" };
			(globalThis as any)[FOOTER_WAKE_KEY]?.();
			await new Promise((r) => queueMicrotask(() => r(undefined)));
			const autoLine = view2.render(120)[0]!;
			expect(autoLine).toContain("auto");
			expect(autoLine).toContain("high");
			delete (globalThis as any)[ACTIVE_SESSION_KEY];

			// Verify native TSP host signal (e.g. elevated `sudo pwsh` inside Tern with stripped TERN_* env vars)
			// immediately hides the TUI footer widget via FOOTER_SYNC_KEY
			(globalThis as any)[NATIVE_TSP_HOST_KEY] = true;
			expect(isNativeTspHost()).toBe(true);
			(globalThis as any)[FOOTER_SYNC_KEY]?.();
			expect(widgetFactory).toBeUndefined();
			delete (globalThis as any)[NATIVE_TSP_HOST_KEY];

			view2.dispose();
			await h.emit("session_shutdown", {}, ctx);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("hydrates custom model int/tps metrics from cached model_cache rows for Frontier chart", () => {
		const idx = indexModelMetricsFromRows([
			{
				models: JSON.stringify([
					{ id: "google/gemini-4-neon", int: 62, tps: 101 },
					{ id: "deepseek/deepseek-v4.1-flash", int: 32, tps: 260 },
					{ id: "gpt-6.3-astra", int: 61, tps: 45 },
				]),
			},
		]);
		const customModels: any[] = [
			{ provider: "Gemini", id: "gemini-4-neon" },
			{ provider: "DeepSeek", id: "deepseek-v4.1-flash" },
			{ provider: "GPT", id: "gpt-6.3-astra", int: 99 },
		];
		const count = hydrateModelMetrics(customModels, idx);
		expect(count).toBe(3);
		expect(customModels[0].int).toBe(62);
		expect(customModels[0].tps).toBe(101);
		expect(customModels[1].int).toBe(32);
		expect(customModels[1].tps).toBe(260);
		// Preserves existing int while filling missing tps
		expect(customModels[2].int).toBe(99);
		expect(customModels[2].tps).toBe(45);
	});
});
