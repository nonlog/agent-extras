import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ompPolishChrome, {
	formatClaudeAssistantText,
	listSpinnerVerbPacks,
	replaceWorkingLeadWithSpinner,
	resolveSpinnerVerbs,
} from "../extensions/chrome.ts";
import ompPolishFooter from "../extensions/footer.ts";
import ompPolishTools from "../extensions/tools.ts";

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

describe("omp-polish tools", () => {
	test("folds consecutive bash/read/grep calls into one compact head and hides followers", async () => {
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

		const liveHead = h.present({ type: "toolCall", id: "c1", toolName: "bash", args: { command: "git status" }, isError: false, isPartial: true });
		expect(spanText(liveHead.compact.label)).toContain("Running 1 shell command, reading 1 file…");
		expect(spanText(liveHead.compact.rows[0])).toContain("Read a.ts");
		expect(h.present({ type: "toolCall", id: "c2", toolName: "read", args: {}, isError: false, isPartial: true })).toBe("hidden");

		await h.emit("tool_execution_end", { toolCallId: "c1", toolName: "bash", isError: false, result: { content: [] } }, ctx);
		await h.emit("tool_execution_end", { toolCallId: "c2", toolName: "read", isError: false, result: { content: [] } }, ctx);

		const doneHead = h.present({ type: "toolCall", id: "c1", toolName: "bash", args: { command: "git status" }, isError: false, isPartial: false });
		expect(spanText(doneHead.compact.label)).toContain("Ran 1 shell command, read 1 file");
		expect(refreshed.length).toBeGreaterThan(0);

		await h.emit("session_shutdown", {}, ctx);
	});

	test("keeps errors visible even on non-head grouped members and generic MCP tools", async () => {
		const h = createHarness();
		ompPolishTools(h.pi);
		const ctx = {
			cwd: "D:\\Workspace\\demo",
			hasUI: false,
			sessionManager: { getBranch: () => [] },
			ui: { setToolsExpanded: () => {}, refreshTranscript: () => {}, notify: () => {} },
		};
		await h.emit("agent_start", {}, ctx);
		await h.emit("tool_execution_start", { toolCallId: "a1", toolName: "bash", args: { command: "echo ok" } }, ctx);
		await h.emit("tool_execution_end", { toolCallId: "a1", toolName: "bash", isError: false, result: { content: [] } }, ctx);
		await h.emit("tool_execution_start", { toolCallId: "a2", toolName: "bash", args: { command: "badcmd" } }, ctx);
		await h.emit("tool_execution_end", {
			toolCallId: "a2",
			toolName: "bash",
			isError: true,
			result: { content: [{ type: "text", text: "command not found\nmore" }] },
		}, ctx);

		const errMember = h.present({
			type: "toolCall",
			id: "a2",
			toolName: "bash",
			args: { command: "badcmd" },
			isError: true,
			isPartial: false,
			result: { content: [{ type: "text", text: "command not found\nmore" }] },
		});
		expect(spanText(errMember.compact.label)).toContain("failed");
		expect(spanText(errMember.compact.rows[0])).toContain("command not found");

		const mcp = h.present({
			type: "toolCall",
			id: "m1",
			toolName: "mcp__context_mode__ctx_execute",
			args: { command: "git log\nsecond line" },
			isError: false,
			isPartial: false,
			result: { content: [{ type: "text", text: "line1\nline2\nline3" }] },
		});
		expect(spanText(mcp.compact.label)).toBe("ctx_execute git log");
		expect(spanText(mcp.compact.rows[0])).toContain("3 lines");

		const editCompact = h.present({
			type: "toolCall",
			id: "e1",
			toolName: "edit",
			args: { path: "D:\\Workspace\\demo\\a.ts", old_text: "a\nb", new_text: "a\nb\nc" },
			isError: false,
			isPartial: false,
		});
		expect(spanText(editCompact.compact.label)).toBe("Update(a.ts)");
		expect(spanText(editCompact.compact.rows[0])).toContain("⎿ Updated +3 -2");

		const writeCompact = h.present({
			type: "toolCall",
			id: "w1",
			toolName: "write",
			args: { path: "D:\\Workspace\\demo\\b.json", content: "{\n  \"ok\": true\n}\n" },
			isError: false,
			isPartial: false,
		});
		expect(spanText(writeCompact.compact.label)).toBe("Write(b.json)");
		expect(spanText(writeCompact.compact.rows[0])).toContain("⎿ Wrote 3 lines");

		expect(h.present({ type: "toolCall", id: "t1", toolName: "todo", args: {}, isError: false, isPartial: false })).toBe("hidden");
		expect(h.present({ type: "toolCall", id: "q1", toolName: "ask", args: {}, isError: false, isPartial: false })).toBeUndefined();
		await h.emit("session_shutdown", {}, ctx);
	});

	test("appends file-tool guidelines on before_agent_start without duplication", async () => {
		const h = createHarness();
		ompPolishTools(h.pi);
		const first = await h.emit("before_agent_start", { reason: "prompt", systemPrompt: ["base"] }, {});
		expect(first.systemPrompt.length).toBe(2);
		expect(first.systemPrompt[1]).toContain("Use `edit` to change existing files");
		const second = await h.emit("before_agent_start", { reason: "prompt", systemPrompt: first.systemPrompt }, {});
		expect(second).toBeUndefined();
	});
});

describe("omp-polish chrome", () => {
	test("replaces OMP working-row interrupt glyph with Claude Code spinner frame", () => {
		const row = " \x1b[38;2;154;154;162m ⎋\x1b[39m \x1b[38;2;217;119;87mSweeping for bugs…\x1b[39m";
		const out = replaceWorkingLeadWithSpinner(row, "\x1b[38;2;217;119;87m✻\x1b[39m");
		expect(out).toBe("  \x1b[38;2;217;119;87m✻\x1b[39m \x1b[38;2;217;119;87mSweeping for bugs…\x1b[39m");
		expect(out).not.toContain("⎋");
	});

	test("formats Claude Code ● reply markers without breaking block markdown", () => {
		expect(formatClaudeAssistantText("Hello world")).toBe("● Hello world");
		expect(formatClaudeAssistantText("\n\n  Hello")).toBe("● Hello");
		expect(formatClaudeAssistantText("## Heading\nBody")).toBe("●\n\n## Heading\nBody");
		expect(formatClaudeAssistantText("```ts\nconst x = 1;\n```")).toBe("●\n\n```ts\nconst x = 1;\n```");
		expect(formatClaudeAssistantText("- item 1\n- item 2")).toBe("●\n\n- item 1\n- item 2");
		expect(formatClaudeAssistantText("● Already marked")).toBeUndefined();
		expect(formatClaudeAssistantText("   ")).toBeUndefined();
	});

	test("loads bundled spinner-verbs packs and supports append/replace/off modes", () => {
		const packs = listSpinnerVerbPacks();
		expect(packs).toContain("claude-code");
		expect(packs).toContain("breaking-bad");

		const bb = resolveSpinnerVerbs("breaking-bad");
		expect(bb.verbs).toContain("Knocking");
		expect(bb.verbs).toContain("Accomplishing");

		const replaced = resolveSpinnerVerbs({ mode: "replace", verbs: ["Cooking"] });
		expect(replaced.verbs).toEqual(["Cooking"]);

		const off = resolveSpinnerVerbs("off");
		expect(off.verbs).toEqual([]);
	});

	test("registers omp-polish composer shape, assistant renderer, spinner verbs, and deduplicated working line", async () => {
		const dir = mkdtempSync(join(tmpdir(), "omp-polish-chrome-"));
		const cfg = join(dir, "omp-polish.json");
		try {
			const h = createHarness();
			ompPolishChrome(h.pi, cfg);
			const shape = h.shapes.find((s) => s.id === "omp-polish");
			expect(shape).toBeDefined();
			expect(shape.bottomBar).toBe("none");
			expect(shape.statusAttachment).toBeUndefined();
			expect(shape.gutter).toBe("❯ ");
			expect(h.assistantRenderers.length).toBe(1);
			expect(h.assistantRenderers[0]({ text: "Done." })).toBe("● Done.");

			const messages: Array<string | undefined> = [];
			const notices: string[] = [];
			let appliedShape: string | undefined;
			const ctx = {
				hasUI: true,
				ui: {
					setWorkingMessage: (msg?: string) => messages.push(msg),
					notify: (msg: string) => notices.push(msg),
					composer: {
						setShape: (id?: string) => {
							appliedShape = id;
						},
					},
				},
			};

			await h.emit("session_start", {}, ctx);
			expect(appliedShape).toBe("omp-polish");

			// With spinner verbs active (default claude-code pack in isolated config)
			await h.emit("agent_start", {}, ctx);
			expect(messages.at(-1)).toMatch(/…$/);
			expect(messages.at(-1)).not.toContain("\x1b[");
			await h.emit("agent_end", {}, ctx);
			expect(messages.at(-1)).toBeUndefined();

			// Switch to breaking-bad pack via /spinner-verbs
			await h.commands.get("spinner-verbs").handler("breaking-bad", ctx);
			expect(JSON.parse(readFileSync(cfg, "utf8")).spinnerVerbs).toBe("breaking-bad");

			// Disable spinner verbs to verify phase fallback + token formatting
			await h.commands.get("spinner-verbs").handler("off", ctx);
			await h.emit("agent_start", {}, ctx);
			await h.emit("tool_execution_start", { toolName: "read", args: { path: "D:\\Workspace\\a.ts" } }, ctx);
			expect(messages.at(-1)).toBe("Reading a.ts…");
			await h.emit("message_end", { message: { role: "assistant", usage: { output: 1200 } } }, ctx);
			await h.emit("tool_execution_start", { toolName: "bash", args: { command: "bun test" } }, ctx);
			expect(messages.at(-1)).toBe("Running bun test… · ↓ 1.2k tokens");
			await h.emit("agent_end", {}, ctx);
			expect(messages.at(-1)).toBeUndefined();
			await h.emit("session_shutdown", {}, ctx);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("omp-polish footer", () => {
	test("persists /polish-footer mode and renders responsive widget rows", async () => {
		const dir = mkdtempSync(join(tmpdir(), "omp-polish-footer-"));
		const cfg = join(dir, "omp-polish.json");
		try {
			const h = createHarness();
			ompPolishFooter(h.pi, cfg);
			let widgetFactory: any;
			const notices: string[] = [];
			const ctx = {
				cwd: "D:\\Workspace\\General",
				hasUI: true,
				model: { id: "deepseek-v4.1-flash", reasoning: true, contextWindow: 400000 },
				getContextUsage: () => ({ tokens: 300000, contextWindow: 400000, percent: 75 }),
				ui: {
					setWidget: (_key: string, content: any) => {
						widgetFactory = content;
					},
					notify: (msg: string) => notices.push(msg),
					select: async () => "on",
				},
			};

			await h.commands.get("polish-footer").handler("on", ctx);
			expect(JSON.parse(readFileSync(cfg, "utf8"))).toEqual({ footer: "on" });
			expect(typeof widgetFactory).toBe("function");

			const view = widgetFactory({ requestRender: () => {}, size: () => ({ columns: 160, rows: 40 }) });
			const wide = view.render(180);
			const plainWide = wide.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
			expect(plainWide).toContain("DeepSeek");
			expect(plainWide).toContain("300k/400k");
			expect(plainWide).toContain("测试会话");

			const narrow = view.render(32);
			expect(narrow.length).toBeGreaterThanOrEqual(3);
			await h.emit("session_shutdown", {}, ctx);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
