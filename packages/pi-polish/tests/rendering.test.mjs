import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { test } from "node:test";

// Use Pi's installed SDK and loader, as extensions do; no separate test dependencies.
const require = createRequire(import.meta.url);
let entry;
try {
	entry = require.resolve("@earendil-works/pi-coding-agent");
} catch {
	const installRoot = join(homedir(), ".pi", "agent", "install");
	const currentFile = join(installRoot, "current-version");
	const managed = existsSync(currentFile)
		? join(installRoot, "releases", readFileSync(currentFile, "utf8").trim(), "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js")
		: undefined;
	entry = managed && existsSync(managed)
		? managed
		: join(execSync("npm root -g", { encoding: "utf8" }).trim(), "@earendil-works/pi-coding-agent/dist/index.js");
}
const hostRequire = createRequire(entry);
const { createJiti } = hostRequire("jiti");
const tuiEntry = hostRequire.resolve("@earendil-works/pi-tui");
const jiti = createJiti(import.meta.url, {
	moduleCache: false,
	alias: { "@earendil-works/pi-coding-agent": entry, "@earendil-works/pi-tui": tuiEntry },
});
const sdk = await import(pathToFileURL(entry).href);
sdk.initTheme("dark", false);
const { Editor, MouseRegion, visibleWidth } = await import(pathToFileURL(tuiEntry).href);
const theme = { fg: (_token, text) => text, bold: (text) => text };
const plain = (lines) => lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
const result = (text) => ({ content: [{ type: "text", text }] });
const context = (extra = {}) => ({ toolCallId: "call", invalidate() {}, expanded: false, args: {}, ...extra });

async function load(name) {
	const factory = await jiti.import(fileURLToPath(new URL(`../extensions/${name}.ts`, import.meta.url)), { default: true });
	const handlers = new Map();
	let resolver;
	let markdownTransformer;
	const pi = {
		on(name, handler) { const list = handlers.get(name) ?? []; list.push(handler); handlers.set(name, list); },
		registerToolRenderer(fn) { resolver = fn; },
		registerCommand() {},
		registerMarkdownTransformer(transform, options) { markdownTransformer = { transform, options }; },
	};
	factory(pi);
	return {
		resolve: (name, base) => resolver(name, () => base),
		markdownTransformer,
		emit: async (name, event = {}, ctx = {}) => { for (const handler of handlers.get(name) ?? []) await handler(event, ctx); },
	};
}

const tools = await load("tools");
await tools.emit("session_start", {}, { hasUI: false, sessionManager: { getBranch: () => [] } });

test("MCP and unknown tools get compact, background-free rendering", () => {
	for (const name of ["ctx_execute", "mcp__context_mode__ctx_execute", "hindsight_search_pages", "future_tool"]) {
		const renderer = tools.resolve(name);
		assert.equal(renderer?.renderShell, "self", name);
		const call = plain(renderer.renderCall({ command: "git status\nsecret second line" }, theme, context()).render(80));
		assert.match(call, /●/);
		assert.ok(!call.includes("secret second line"));
		const body = plain(renderer.renderResult(result("raw output\n".repeat(50)), { expanded: false }, theme, context()).render(80));
		assert.ok(body.split("\n").length <= 2);
		assert.ok(!body.includes("raw output"));
		const expanded = plain(renderer.renderResult(result("raw output"), { expanded: true }, theme, context()).render(80));
		assert.match(expanded, /raw output/);
	}
});

test("codemode and built-in MCP tools stay compact despite custom renderers and preserve expanded details", () => {
	const { Text } = hostRequire("@earendil-works/pi-tui");
	const base = { renderCall: () => new Text("expanded code", 0, 0), renderResult: () => new Text("expanded inner tools", 0, 0) };
	for (const name of ["codemode", "mcp__executor__pc_control"]) {
		const renderer = tools.resolve(name, base);
		assert.equal(renderer.renderShell, "self", name);
		const call = plain(renderer.renderCall({ code: "const result = await tools.read({});", operation: "check_pc_status" }, theme, context()).render(80));
		assert.ok(!call.includes("expanded code"));
		if (name.startsWith("mcp__")) assert.match(call, /executor - pc_control check_pc_status/);
		assert.ok(!plain(renderer.renderResult(result("raw result"), { expanded: false }, theme, context()).render(80)).includes("expanded inner tools"));
		assert.match(plain(renderer.renderCall({}, theme, context({ expanded: true })).render(80)), /expanded code/);
		assert.match(plain(renderer.renderResult(result("raw result"), { expanded: true }, theme, context({ expanded: true })).render(80)), /expanded inner tools/);
	}
});

test("specialized interactive renderers remain authoritative", () => {
	const base = { renderCall: () => ({ render: () => ["questionnaire"], invalidate() {} }) };
	assert.equal(tools.resolve("questionnaire", base), base);
});

test("agent, proc and cfg writes retain their native message and receipt renderer", () => {
	const { Text } = hostRequire("@earendil-works/pi-tui");
	const base = {
		renderCall: (args) => new Text(`native ${args.path}`, 0, 0),
		renderResult: () => new Text("native receipt", 0, 0),
	};
	const renderer = tools.resolve("write", base);
	for (const path of ["agent://peers", "agent:\\5856", "proc://job-1/kill", "proc:\\job-1\\kill", "cfg://ui/theme", "cfg:\\ui\\theme"]) {
		assert.match(plain(renderer.renderCall({ path, content: "message body" }, theme, context()).render(80)), /^native /u);
		assert.match(plain(renderer.renderResult(result("Delivered"), { expanded: false }, theme, context({ args: { path } })).render(80)), /native receipt/u);
	}
	assert.match(plain(renderer.renderCall({ path: "ordinary.txt", content: "file contents" }, theme, context()).render(80)), /Write ordinary\.txt/u);
});

test("collapsed generic tools still show errors", () => {
	const renderer = tools.resolve("ctx_execute");
	const lines = renderer.renderResult(result("Permission denied\nadditional details"), { expanded: false }, theme, context({ isError: true })).render(80);
	assert.match(plain(lines), /Permission denied/);
});

test("grouped built-in tools retain errors and expandability", async () => {
	await tools.emit("agent_start");
	await tools.emit("tool_execution_start", { toolCallId: "bad", toolName: "bash", args: { command: "bad" } });
	await tools.emit("tool_execution_end", { toolCallId: "bad", isError: true });
	const renderer = tools.resolve("bash");
	const ctx = context({ toolCallId: "bad", isError: true });
	assert.match(plain(renderer.renderCall({ command: "bad" }, theme, ctx).render(80)), /failed/);
	assert.match(plain(renderer.renderResult(result("command not found"), { expanded: false }, theme, ctx).render(80)), /command not found/);
	await tools.emit("agent_end");
});

const chrome = await load("chrome");
const message = {
	role: "assistant", content: [{ type: "thinking", thinking: "private reasoning" }, { type: "text", text: "Visible reply" }],
	stopReason: "stop",
};

test("Pi's collapsed-thinking setting and manual reveal remain intact", () => {
	const component = new sdk.AssistantMessageComponent(message, true);
	assert.match(plain(component.render(80)), /private reasoning/);
	assert.ok(!plain(component.render(80)).includes("Thinking"));
	component.setHideThinkingBlock(false);
	assert.match(plain(component.render(80)), /private reasoning/);
	assert.equal(message.content[0].thinking, "private reasoning");
	assert.match(plain(new sdk.AssistantMessageComponent(message, false).render(80)), /private reasoning/);
});

test("assistant and user markers survive current Pi rendering", () => {
	assert.match(plain(new sdk.AssistantMessageComponent(message, true).render(80)), /● Visible reply/);
	assert.match(plain(new sdk.UserMessageComponent("User prompt").render(80)), /❯ User prompt/);
});

test("the chat prompt marker is present before session_start installs the editor factory", () => {
	const editor = new sdk.CustomEditor({ terminal: { rows: 24, columns: 80 }, requestRender() {} }, { borderColor: (text) => text, selectList: {} }, {});
	editor.setText("Draft input");
	assert.match(plain(editor.render(80)), /❯ Draft input/);
});

test("session startup collapses tools using the UI API", async () => {
	let expanded;
	await tools.emit("session_start", {}, {
		hasUI: true, sessionManager: { getBranch: () => [] },
		ui: { setToolsExpanded(value) { expanded = value; }, setWidget() {} },
	});
	assert.equal(expanded, false);
});

test("reload does not duplicate message markers", async () => {
	await load("chrome");
	const reply = plain(new sdk.AssistantMessageComponent(message, true).render(80));
	assert.equal(reply.match(/●/g)?.length, 1);
	const prompt = plain(new sdk.UserMessageComponent("User prompt").render(80));
	assert.equal(prompt.match(/❯/g)?.length, 1);
});

test("crab header handles narrow terminals and is in both package entrypoints", async () => {
	const { readFileSync } = await import("node:fs");
	for (const relative of ["../package.json", "../../../package.json"]) {
		const manifest = JSON.parse(readFileSync(new URL(relative, import.meta.url), "utf8"));
		assert.ok(manifest.pi.extensions.some((name) => name.endsWith("/header.ts")), relative);
	}
	const header = await load("header");
	let factory;
	await header.emit("session_start", {}, { mode: "tui", ui: { setHeader(value) { factory = value; } } });
	const component = factory({}, { ...theme, getColorMode: () => "truecolor" });
	for (const width of [1, 8, 20, 80]) {
		assert.ok(component.render(width).every((line) => visibleWidth(line) <= width), `width ${width}`);
	}
});

await load("footer");
function makeFooter({ cwd = "D:\\Workspace\\General", title = "测试会话", branch = "main" } = {}) {
	const footer = Object.create(sdk.FooterComponent.prototype);
	footer.session = {
		state: { model: { id: "deepseek-v4.1-flash", reasoning: true, contextWindow: 400000 }, thinkingLevel: "high" },
		sessionManager: { getCwd: () => cwd, getSessionName: () => title },
	};
	footer.footerData = { getGitBranch: () => branch };
	footer.getSessionStats = () => ({ contextUsage: { tokens: 300000, contextWindow: 400000, percent: 75 } });
	return footer;
}

test("footer wraps cwd, model and progress only when their full row no longer fits", () => {
	const footer = makeFooter();
	const wide = footer.render(200);
	assert.equal(wide.length, 2);
	const boundary = visibleWidth(wide[0]);
	assert.equal(footer.render(boundary)[0], wide[0]);
	const wrapped = footer.render(boundary - 1);
	assert.match(plain([wrapped[0]]), /D:\\Workspace\\General/);
	assert.match(plain([wrapped[1]]), /DeepSeek V4\.1 Flash.*high/);
	assert.match(plain([wrapped[2]]), /\[█{12}▒{4}\] 300k\/400k/);
	assert.match(plain(wrapped.slice(3)), /测试会话.*main/);
});

test("wide footer keeps model and progress together for mirrored browser wrapping and keeps spaces after icons", () => {
	const footer = makeFooter({ cwd: "D:\\My Projects\\Example", branch: null });
	const wide = plain([footer.render(200)[0]]);
	const sections = wide.split(" | ");
	assert.equal(sections.length, 3);
	assert.equal(sections[0], "\uf07b D:\\My Projects\\Example");
	assert.match(sections[1], /^\ue1ad DeepSeek\u00a0V4\.1\u00a0Flash\u00a0\uec10 high$/);
	assert.match(sections[2], /^\uf1c0 \[█{12}▒{4}\]\u00a0300k\/400k$/);
	assert.equal(visibleWidth(wide), visibleWidth(wide.replaceAll("\u00a0", " ")));
});

test("footer fits narrow terminals and retains the progress bar and git details", () => {
	const footer = makeFooter({ title: "很长的手机会话标题：检查状态栏布局", branch: "feature/long-branch" });
	const phone = footer.render(30);
	assert.match(plain([phone[2]]), /\[█{12}▒{4}\] 300k\/400k/);
	assert.match(plain(phone.slice(3)), /feature\/long-branch/);
	assert.match(plain([footer.render(18)[2]]), /\[[█▒]{4}\] 300k\/400k/);
	assert.match(plain([footer.render(17)[2]]), /300k\/400k/);
	for (let width = 1; width <= 200; width++) {
		for (const line of footer.render(width)) {
			assert.ok(visibleWidth(line) <= width, `width ${width}: ${JSON.stringify(plain([line]))}`);
		}
	}
});

test("footer reload reinstalls the renderer and keeps the responsive layout", async () => {
	const previous = sdk.FooterComponent.prototype.render;
	await load("footer");
	assert.notEqual(sdk.FooterComponent.prototype.render, previous);
	const lines = makeFooter().render(40);
	assert.match(plain([lines[1]]), /DeepSeek V4\.1 Flash/);
	assert.match(plain([lines[2]]), /300k\/400k/);
});

test("footer shortens long paths correctly and keeps the empty second row", () => {
	for (const cwd of ["D:\\workspace\\a\\very\\long\\project-name", "/home/user/a/very/long/project-name"]) {
		const footer = makeFooter({ cwd, title: "", branch: null });
		const lines = footer.render(25);
		assert.match(plain([lines[0]]), /project-name/);
		assert.equal(lines.at(-1), "");
		for (const line of lines) assert.ok(visibleWidth(line) <= 25);
	}
});

await tools.emit("session_shutdown");

async function thinkingFixture(mode = "single") {
	const register = await jiti.import(fileURLToPath(new URL("../extensions/thinking.ts", import.meta.url)), { default: true });
	const dir = mkdtempSync(join(tmpdir(), "pi-polish-thinking-test-"));
	const configPath = join(dir, "pi-polish.json");
	writeFileSync(configPath, JSON.stringify({ thinking: mode, preserved: true }));
	const handlers = new Map();
	const commands = new Map();
	const notices = [];
	const views = [];
	let label = "Thinking…";
	const pi = { on: (name, handler) => handlers.set(name, handler), registerCommand: (name, command) => commands.set(name, command) };
	register(pi, configPath);
	const ctx = {
		mode: "tui", hasUI: true,
		ui: {
			theme,
			setHiddenThinkingLabel(value) { label = value; for (const view of views) view.setHiddenThinkingLabel(value); },
			notify: (text, type) => notices.push({ text, type }),
			select: async () => "multi",
		},
	};
	await handlers.get("session_start")({}, ctx);
	return {
		dir, configPath, notices, ctx,
		get command() { return commands.get("polish-thinking"); },
		reload: async () => { register(pi, configPath); await handlers.get("session_start")({}, ctx); },
		create(content, markdownTheme) {
			const view = new sdk.AssistantMessageComponent({ ...message, content }, true, markdownTheme, label);
			views.push(view);
			return view;
		},
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

const thinkingContent = [
	{ type: "thinking", thinking: "First line\nSecond line\nThird line\nLatest line" },
	{ type: "text", text: "Visible reply" },
];

test("single thinking preview shows only the latest line and updates while streaming", async () => {
	const f = await thinkingFixture();
	try {
		const view = f.create(thinkingContent);
		const output = plain(view.render(80));
		assert.match(output, /Latest line/);
		assert.ok(!output.includes("Thinking"));
		assert.ok(!output.includes("First line") && !output.includes("Third line"));
		view.updateContent({ ...message, content: [{ type: "thinking", thinking: "Old line\nNewest line" }] }, true);
		assert.match(plain(view.render(80)), /Newest line/);
		assert.ok(view.render(12).every((line) => visibleWidth(line) <= 12));
		view.setHideThinkingBlock(false);
		assert.match(plain(view.render(80)), /Old line/);
	} finally { f.cleanup(); }
});

test("thinking previews render Markdown emphasis instead of exposing source delimiters", async () => {
	for (const mode of ["single", "multi"]) {
		const f = await thinkingFixture(mode);
		try {
			const source = "**Reading smaller sections**";
			const content = [{ type: "thinking", thinking: source }];
			const view = f.create(content, { ...sdk.getMarkdownTheme(), bold: (text) => `\x1b[1m${text}\x1b[22m` });
			const lines = view.render(80);
			assert.match(plain(lines), /Reading smaller sections/);
			assert.ok(!plain(lines).includes("**"));
			assert.match(lines.join("\n"), /\x1b\[(?:1|22;1)m/, "Markdown bold styling survives");
			assert.equal(content[0].thinking, source);
			view.updateContent({ ...message, content: [{ type: "thinking", thinking: "Check `renderer` and *formatting*" }] }, true);
			assert.match(plain(view.render(80)), /Check renderer and formatting/);
			assert.ok(view.render(12).every((line) => visibleWidth(line) <= 12));
		} finally { f.cleanup(); }
	}
});

test("thinking preview Markdown follows theme color changes after invalidation", async () => {
	const f = await thinkingFixture();
	try {
		f.ctx.ui.theme = { ...theme, fg: (_token, text) => `\x1b[31m${text}\x1b[39m` };
		const view = f.create([{ type: "thinking", thinking: "Theme-sensitive preview" }]);
		assert.ok(view.render(80).join("\n").includes("\x1b[31m"));
		f.ctx.ui.theme = { ...theme, fg: (_token, text) => `\x1b[34m${text}\x1b[39m` };
		view.invalidate();
		assert.ok(view.render(80).join("\n").includes("\x1b[34m"));
	} finally { f.cleanup(); }
});

test("multi-line thinking preview retains the line budget after Markdown rendering", async () => {
	const f = await thinkingFixture("multi");
	try {
		const view = f.create([{ type: "thinking", thinking: "Discard this\n**First**\n`Second`\n*Third*" }]);
		const lines = view.render(30).filter((line) => plain([line]).trim());
		assert.equal(lines.length, 3);
		assert.deepEqual(lines.map((line) => plain([line]).trim()), ["First", "Second", "Third"]);
	} finally { f.cleanup(); }
});

test("thinking preview preserves intentionally escaped Markdown punctuation", async () => {
	const f = await thinkingFixture();
	try {
		const view = f.create([{ type: "thinking", thinking: String.raw`Literal \*\*stars\*\*` }]);
		assert.match(plain(view.render(80)), /Literal \*\*stars\*\*/);
	} finally { f.cleanup(); }
});

test("multi thinking preview shows the latest three lines without changing stored reasoning", async () => {
	const f = await thinkingFixture("multi");
	try {
		const output = plain(f.create(thinkingContent).render(80));
		assert.ok(!output.includes("First line"));
		for (const line of ["Second line", "Third line", "Latest line"]) assert.ok(output.includes(line));
		assert.equal(thinkingContent[0].thinking, "First line\nSecond line\nThird line\nLatest line");
	} finally { f.cleanup(); }
});

test("off hides the whole thinking area even when native thinking is expanded", async () => {
	const f = await thinkingFixture("off");
	try {
		const view = f.create(thinkingContent);
		assert.equal(plain(view.render(80)).trim(), "● Visible reply");
		view.setHideThinkingBlock(false);
		assert.equal(plain(view.render(80)).trim(), "● Visible reply");
	} finally { f.cleanup(); }
});

test("thinking picker persists the mode and redraws existing messages", async () => {
	const f = await thinkingFixture();
	try {
		const view = f.create(thinkingContent);
		await f.command.handler("", f.ctx);
		assert.match(plain(view.render(80)), /Second line/);
		assert.deepEqual(JSON.parse(readFileSync(f.configPath, "utf8")), { thinking: "multi", preserved: true });
		await f.reload();
		assert.match(plain(view.render(80)), /Second line/);
		await f.command.handler("off", f.ctx);
		assert.equal(plain(view.render(80)).trim(), "● Visible reply");
		await f.command.handler("single", f.ctx);
		assert.match(plain(view.render(80)), /Latest line/);
		assert.deepEqual(readdirSync(f.dir), ["pi-polish.json"]);
	} finally { f.cleanup(); }
});

test("invalid commands and malformed config cannot overwrite settings", async () => {
	const f = await thinkingFixture();
	try {
		const before = readFileSync(f.configPath, "utf8");
		await f.command.handler("invalid", f.ctx);
		assert.equal(readFileSync(f.configPath, "utf8"), before);
		writeFileSync(f.configPath, "{broken");
		await f.command.handler("multi", f.ctx);
		assert.equal(readFileSync(f.configPath, "utf8"), "{broken");
		assert.equal(f.notices.at(-1).type, "error");
		assert.deepEqual(readdirSync(f.dir), ["pi-polish.json"]);
	} finally { f.cleanup(); }
});

test("separate thinking runs retain their own native click-to-expand state", async () => {
	const f = await thinkingFixture();
	try {
		const view = f.create([
			{ type: "thinking", thinking: "Old first run\nLatest first run" },
			{ type: "text", text: "Between runs" },
			{ type: "thinking", thinking: "Old second run\nLatest second run" },
		]);
		assert.ok(!plain(view.render(80)).includes("Old first run"));
		const first = view.contentContainer.children.find((child) => child instanceof MouseRegion);
		first.onMouse({ type: "click", button: "left" });
		const output = plain(view.render(80));
		assert.match(output, /Old first run/);
		assert.match(output, /Latest second run/);
		assert.ok(!output.includes("Old second run"));
	} finally { f.cleanup(); }
});

test("thinking preview strips terminal escape sequences", async () => {
	const f = await thinkingFixture();
	try {
		const view = f.create([{ type: "thinking", thinking: "\x1b]0;malicious title\x07Safe preview\x1b[31m" }]);
		const output = view.render(80).join("\n");
		assert.match(output, /Safe preview/);
		assert.ok(!output.includes("malicious title"));
	} finally { f.cleanup(); }
});

test("duplicated thinking echoed into assistant text is stripped in display and context without mutating history", async () => {
	const { stripDuplicatedThinking } = await jiti.import(fileURLToPath(new URL("../extensions/thinking.ts", import.meta.url)));
	const reasoning = "Interesting findings: At 17:55:47 the session transitioned. Let me check the WER report.";
	const exactDup = { role: "assistant", content: [{ type: "thinking", thinking: reasoning }, { type: "text", text: reasoning }] };
	const doubled = { role: "assistant", content: [{ type: "thinking", thinking: reasoning }, { type: "text", text: reasoning + reasoning }] };
	const prefixLeak = { role: "assistant", content: [{ type: "thinking", thinking: reasoning }, { type: "text", text: `${reasoning}机器是 18:07:56 发生 bugcheck。` }] };
	const partialPrefix = {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: `${reasoning.slice(0, -1)} and check the minidump.\n\nLet me extract strings from auth-session.jsc.` },
			{ type: "text", text: reasoning },
		],
	};
	const shortThinking = { role: "assistant", content: [{ type: "thinking", thinking: "OK" }, { type: "text", text: "OK, checking now." }] };

	assert.equal(stripDuplicatedThinking(exactDup).content.filter((c) => c.type === "text").length, 0);
	assert.equal(stripDuplicatedThinking(doubled).content.filter((c) => c.type === "text").length, 0);
	assert.equal(stripDuplicatedThinking(prefixLeak).content.find((c) => c.type === "text").text, "机器是 18:07:56 发生 bugcheck。");
	assert.equal(stripDuplicatedThinking(partialPrefix).content.filter((c) => c.type === "text").length, 0);
	assert.equal(stripDuplicatedThinking(shortThinking), shortThinking);
	assert.equal(prefixLeak.content[1].text, `${reasoning}机器是 18:07:56 发生 bugcheck。`);
});

test("multi thinking preview wraps long single-paragraph thoughts and scrolls to the newest visual lines", async () => {
	const f = await thinkingFixture("multi");
	try {
		const longThought = "Opening words of a very long single-paragraph DeepSeek reasoning chain that wraps across several visual lines and ends with FINAL_STREAMED_MARKER.";
		const view = f.create([{ type: "thinking", thinking: longThought }]);
		const rendered = view.render(44).map((l) => plain([l]).trim()).filter(Boolean);
		assert.ok(rendered.length <= 3);
		assert.match(rendered.join(" "), /FINAL_STREAMED_MARKER/);
		assert.ok(!rendered[0].startsWith("Opening words"), "scrolled past the start of the long paragraph");
	} finally { f.cleanup(); }
});

async function imageFixture() {
	const { decorateImagePastes } = await jiti.import(fileURLToPath(new URL("../extensions/images.ts", import.meta.url)));
	const dir = mkdtempSync(join(tmpdir(), "pi-polish-images-test-"));
	const first = join(dir, "first.png");
	const second = join(dir, "second image.png");
	const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aBO8AAAAASUVORK5CYII=", "base64");
	writeFileSync(first, png); writeFileSync(second, png);
	const editor = new Editor({ terminal: { rows: 24, columns: 80 }, requestRender() {} }, { borderColor: (text) => text, selectList: {} });
	decorateImagePastes(editor);
	return { editor, first, second, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("image paste markers stay compact while submission and expanded text retain original paths", async () => {
	const f = await imageFixture();
	try {
		f.editor.insertTextAtCursor(f.first);
		f.editor.insertTextAtCursor(" ");
		f.editor.insertTextAtCursor(f.second);
		assert.equal(f.editor.getText(), "[Image #1] [Image #2]");
		assert.equal(f.editor.getExpandedText(), `${f.first} ${f.second}`);
		const rendered = f.editor.render(40).join("\n");
		assert.ok(!rendered.includes(f.first));
		assert.match(rendered, /\x1b\[38;2;217;119;87m\x1b\[1m\[Image #1\]/);
		assert.ok(!f.editor.getExpandedText().includes("\x1b"));
		let submitted;
		f.editor.onSubmit = (text) => { submitted = text; };
		f.editor.handleInput("\r");
		assert.equal(submitted, `${f.first} ${f.second}`);
		assert.equal(f.editor.getExpandedText(), "");
	} finally { f.cleanup(); }
});

test("image deletion is atomic and undo restores the original attachment", async () => {
	const f = await imageFixture();
	try {
		f.editor.insertTextAtCursor(f.first);
		f.editor.handleInput("\x7f");
		assert.equal(f.editor.getText(), "");
		assert.equal(f.editor.getExpandedText(), "");
		f.editor.undo();
		assert.equal(f.editor.getText(), "[Image #1]");
		assert.equal(f.editor.getExpandedText(), f.first);
		f.editor.setText(`${f.first} compare with "${f.second}"`);
		assert.equal(f.editor.getText(), "[Image #1] compare with [Image #2]");
		assert.equal(f.editor.getExpandedText(), `${f.first} compare with "${f.second}"`);
	} finally { f.cleanup(); }
});

test("bracketed image pastes and normal large text pastes keep separate registries", async () => {
	const f = await imageFixture();
	try {
		f.editor.handleInput(`\x1b[200~${f.first}\x1b[201~`);
		assert.equal(f.editor.getText(), "[Image #1]");
		const text = `${"normal text ".repeat(110)}literal [Image #1]`;
		f.editor.handleInput(`\x1b[200~${text}\x1b[201~`);
		assert.ok(f.editor.getText().includes("[paste #1"));
		assert.equal(f.editor.getExpandedText(), f.first + text);
	} finally { f.cleanup(); }
});

test("image markers survive history browsing and leave missing files as ordinary text", async () => {
	const f = await imageFixture();
	try {
		f.editor.addToHistory(f.first);
		f.editor.insertTextAtCursor(f.second);
		f.editor.render(80);
		f.editor.handleInput("\x1b[A");
		f.editor.handleInput("\x1b[A"); // Native Up first moves to column zero, then browses history.
		assert.equal(f.editor.getExpandedText(), f.first);
		assert.match(f.editor.getText(), /^\[Image #\d+\]$/);
		f.editor.handleInput("\x1b[B");
		assert.equal(f.editor.getExpandedText(), f.second);
		f.editor.setText(`${f.first}.missing.png`);
		assert.equal(f.editor.getText(), `${f.first}.missing.png`);
	} finally { f.cleanup(); }
});

test("image labels are accent-colored in the user transcript without coloring normal text", () => {
	const lines = new sdk.UserMessageComponent("See [Image #1] and [Image #2]").render(100);
	const output = lines.join("\n");
	assert.match(output, /\x1b\[38;2;217;119;87m\x1b\[1m\[Image #1\]/);
	assert.match(output, /\x1b\[38;2;217;119;87m\x1b\[1m\[Image #2\]/);
	assert.match(plain(lines), /See \[Image #1\] and \[Image #2\]/);
});

test("image accent restores surrounding text color and does not stack after reload", async () => {
	const { styleImageMarkers } = await jiti.import(fileURLToPath(new URL("../extensions/images.ts", import.meta.url)));
	const surrounding = "\x1b[48;2;10;20;30m\x1b[38;2;50;100;200m";
	const styled = styleImageMarkers(`${surrounding}Before [Image #1] after`);
	assert.ok(styled.includes(`\x1b[22;39m${surrounding} after`));
	assert.equal(plain([styled]), "Before [Image #1] after");
	await load("chrome");
	const output = new sdk.UserMessageComponent("See [Image #1]").render(100).join("\n");
	assert.equal(output.match(/\x1b\[38;2;217;119;87m/g)?.length, 1);
});

test("user transcript image markers are display-only and do not change URLs or assistant text", () => {
	const input = 'C:\\Temp\\first.png compare with "C:\\Temp\\second image.png"';
	assert.deepEqual(chrome.markdownTransformer.options.messageTypes, ["user"]);
	assert.equal(chrome.markdownTransformer.transform(input), "[Image #1] compare with [Image #2]");
	assert.equal(
		chrome.markdownTransformer.transform("C:\\Users\\www\\AppData\\Local\\Temp\\pi-clipboard-099ff458-1641-444a-bbd2-cb60113d45cb.png没用，重启了还是这样"),
		"[Image #1]没用，重启了还是这样",
	);
	assert.equal(chrome.markdownTransformer.transform("C:\\Temp\\photo.png.bak"), "C:\\Temp\\photo.png.bak");
	assert.equal(chrome.markdownTransformer.transform("https://example.com/photo.png"), "https://example.com/photo.png");
	assert.equal(input, 'C:\\Temp\\first.png compare with "C:\\Temp\\second image.png"');
});

test("pi-polish and pi-bar-cursor cooperate on the real editor's first startup frame", async () => {
	const bar = await jiti.import(fileURLToPath(new URL("../../pi-bar-cursor/extensions/bar-cursor.ts", import.meta.url)), { default: true });
	const handlers = new Map();
	let visible = false;
	const output = [];
	const write = process.stdout.write;
	const tui = { terminal: { rows: 24, columns: 80, write() {} }, requestRender() {}, getShowHardwareCursor: () => visible, setShowHardwareCursor(value) { visible = value; } };
	try {
		process.stdout.write = (data) => { output.push(String(data)); return true; };
		bar({ on: (name, handler) => handlers.set(name, handler) });
		const editor = new sdk.CustomEditor(tui, { borderColor: (text) => text, selectList: {} }, {});
		editor.focused = true;
		editor.setText("Early input");
		const lines = editor.render(80);
		await new Promise((resolve) => queueMicrotask(resolve));
		assert.match(plain(lines), /❯ Early input/);
		assert.ok(!lines.join("").includes("\x1b[7m"));
		assert.ok(output.join("").includes("\x1b[5 q"));
		assert.equal(visible, true);
	} finally {
		handlers.get("session_shutdown")?.({ reason: "quit" });
		process.stdout.write = write;
	}
});

test("demoteLeakedThinking collapses leaked CoT and drops stray </think> in tool turns without touching final answers", async () => {
	const { demoteLeakedThinking } = await jiti.import(fileURLToPath(new URL("../extensions/thinking.ts", import.meta.url)));

	const leaked = {
		role: "assistant",
		usage: { reasoning: 1 },
		content: [
			{ type: "text", text: "Session active, test cmd updated. Call launch_app now. Tool-only." },
			{ type: "toolCall", name: "mcp__cua__launch_app", arguments: {} },
		],
	};
	const demoted = demoteLeakedThinking(leaked);
	assert.equal(demoted.content[0].type, "thinking");
	assert.match(demoted.content[0].thinking, /Tool-only/);
	assert.equal(demoted.content[1].type, "toolCall");

	const stray = {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "Normal long reasoning block here with plenty of detail." },
			{ type: "text", text: "</think>" },
			{ type: "toolCall", name: "bash", arguments: {} },
		],
	};
	const cleaned = demoteLeakedThinking(stray);
	assert.equal(cleaned.content.length, 2);
	assert.equal(cleaned.content[1].type, "toolCall");

	const finalReply = {
		role: "assistant",
		usage: { reasoning: 1 },
		content: [{ type: "text", text: "A".repeat(300) }],
	};
	assert.equal(demoteLeakedThinking(finalReply), finalReply);

	// Genuine user-facing bullet-list replies in tool-calling turns MUST NEVER be swallowed!
	const userFacingBulletInToolTurn = {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "Checked Windows Event Log and found AppHangB1 on BingIMEPlusAgent.exe." },
			{
				type: "text",
				text: "Windows 事件日志里抓到了实打实的崩溃/挂起记录：\n\n- **今天 `00:45:00` 挂死的程序是 `BingIMEPlusAgent.exe`**\n- 12/26 晚上还有 4 次桌面 shell 重启\n\n我立刻查它装在哪。",
			},
			{ type: "toolCall", name: "bash", arguments: { command: "Get-Process" } },
		],
	};
	const preserved = demoteLeakedThinking(userFacingBulletInToolTurn);
	assert.equal(preserved.content[1].type, "text");
	assert.match(preserved.content[1].text, /BingIMEPlusAgent\.exe/);

	// Mixed block with leading English CoT line + user-facing Chinese line splits cleanly
	const mixedBlock = {
		role: "assistant",
		content: [
			{
				type: "text",
				text: "Analyzing slow download progress at 465KB/2.6MB and deciding to poll status.\n正在下载 1.5.4 热补丁（465KB/2.6MB），等待完成后重启软件。Tool-only.",
			},
			{ type: "toolCall", name: "bash", arguments: {} },
		],
	};
	const splitMixed = demoteLeakedThinking(mixedBlock);
	assert.equal(splitMixed.content[0].type, "thinking");
	assert.match(splitMixed.content[0].thinking, /^Analyzing slow download/);
	assert.equal(splitMixed.content[1].type, "text");
	assert.equal(splitMixed.content[1].text, "正在下载 1.5.4 热补丁（465KB/2.6MB），等待完成后重启软件。");
});

test("ordinary progress survives tool turns regardless of length, language and usage metadata", async () => {
	const { demoteLeakedThinking } = await jiti.import(fileURLToPath(new URL("../extensions/thinking.ts", import.meta.url)));
	for (const text of ["已完成。", "We must upgrade the server before starting the migration.", "- Task completed.\n".repeat(35), "Keep `</think>` literal.", "Tool output:\n```xml\n<think>example</think>\n``` "]) {
		const message = { role: "assistant", usage: { reasoning: 1 }, content: [{ type: "text", text }, { type: "toolCall", name: "read" }] };
		assert.equal(demoteLeakedThinking(message), message);
	}
	const tagged = { role: "assistant", content: [{ type: "text", text: "<think>first" }, { type: "text", text: "part</think>answer<think>second</think>tail" }] };
	const before = structuredClone(tagged);
	const display = demoteLeakedThinking(tagged);
	assert.deepEqual(display.content.filter(p => p.type === "text").map(p => p.text), ["answer", "tail"]);
	assert.deepEqual(tagged, before);
});

test("codemode shows executed topics once, omits failed calls and resets on branch changes", async () => {
	const t = await load("tools");
	const ctx = context({ toolCallId: "parent" });
	const call = { parentToolCallId: "parent", toolCallId: "parent/1", toolName: "update_topic", args: { summary: "已确认进度" } };
	const renderer = t.resolve("codemode");
	const render = () => plain(renderer.renderCall({ code: "if(false) tools.update_topic({summary:'unused'});" }, theme, ctx).render(80));
	await t.emit("tool_execution_start", call);
	assert.doesNotMatch(render(), /▎/);
	await t.emit("tool_execution_end", { ...call, isError: true });
	assert.doesNotMatch(render(), /▎/);
	await t.emit("tool_execution_start", { ...call, toolCallId: "parent/2" });
	await t.emit("tool_execution_end", { ...call, toolCallId: "parent/2", isError: false });
	assert.match(render(), /▎ 已确认进度/);
	const calls = [
		{ name: "update_topic", status: "ok", args: JSON.stringify(call.args) },
		{ name: "update_topic", status: "cancelled", args: { summary: "已取消" } },
		{ name: "update_topic", status: "error", args: { summary: "已失败" } },
	];
	renderer.renderResult({ ...result("ok"), details: { calls } }, { expanded: false }, theme, ctx);
	assert.equal(render().match(/已确认进度/g)?.length, 1);
	assert.doesNotMatch(render(), /已取消|已失败|unused/);
	await t.emit("session_tree", {}, { hasUI: false, sessionManager: { getBranch: () => [] } });
	assert.doesNotMatch(render(), /▎|已确认进度/);
});
test("codemode renders nested update_topic banners above the collapsed row and isolates nested bash calls from top-level groups", async () => {
	const t = await load("tools");
	const branch = [
		{
			type: "message",
			message: {
				role: "assistant",
				content: [{
					type: "toolCall",
					id: "cm-1",
					name: "codemode",
					arguments: {
						code: "const j=await Promise.allSettled([tools.update_topic({summary:'电脑已通过 USB 连上手机，接下来查是哪一步触发了重启。'}),tools.bash({command:'adb logcat'})]);",
					},
				}],
			},
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "cm-1",
				toolName: "codemode",
				content: [{ type: "text", text: "Script completed\nWall time 0.5 seconds\nOutput:\nok" }],
				details: {
					calls: [
						{ id: "cm-1/1", name: "update_topic", args: "{\"summary\":\"电脑已通过 USB 连上手机，接下来查是哪一步触发了重启。\"}", status: "ok" },
						{ id: "cm-1/2", name: "bash", args: "{\"command\":\"adb logcat\"}", status: "ok" },
					],
				},
			},
		},
	];
	await t.emit("session_start", {}, { hasUI: false, sessionManager: { getBranch: () => branch } });
	const renderer = t.resolve("codemode");
	const rendered = plain(renderer.renderCall(branch[0].message.content[0].arguments, theme, context({ toolCallId: "cm-1" })).render(100));
	assert.match(rendered, /▎ 电脑已通过 USB 连上手机，接下来查是哪一步触发了重启。\n\n● codemode const j=await Promise\.allSettled\(\[tools\.bash/);
	assert.ok(!rendered.includes("tools.update_topic"), "collapsed codemode line should not repeat tools.update_topic");

	// Live nested bash call inside codemode must NOT hijack the next top-level bash row
	await t.emit("agent_start");
	await t.emit("tool_execution_start", { toolCallId: "cm-2", toolName: "codemode", args: { code: "await tools.bash({command:'echo hi'})" } });
	await t.emit("tool_execution_start", { toolCallId: "cm-2/1", parentToolCallId: "cm-2", toolName: "bash", args: { command: "echo hi" } });
	await t.emit("tool_execution_end", { toolCallId: "cm-2/1", parentToolCallId: "cm-2", isError: false });
	await t.emit("tool_execution_end", { toolCallId: "cm-2", isError: false });
	await t.emit("tool_execution_start", { toolCallId: "top-bash", toolName: "bash", args: { command: "adb devices" } });
	await t.emit("tool_execution_end", { toolCallId: "top-bash", isError: false });
	const bashRenderer = t.resolve("bash");
	const topBash = plain(bashRenderer.renderCall({ command: "adb devices" }, theme, context({ toolCallId: "top-bash" })).render(80));
	assert.match(topBash, /● \$ adb devices/);
	await t.emit("agent_end");
});
