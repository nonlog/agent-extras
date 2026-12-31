import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AssistantMessageComponent, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Markdown, MouseRegion, replaceControlCharacters, Spacer, stripTerminalSequences, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";

const MODES = ["single", "multi", "off"] as const;
type Mode = (typeof MODES)[number];
const LABELS: Record<Mode, string> = { single: "单行预览", multi: "最近 3 行", off: "关闭" };
const ORIGINAL = Symbol.for("pi-polish.thinking.original");
const PATCHED = Symbol.for("pi-polish.patched");
const MIN_DEDUPE_THINKING_CHARS = 16;
const MIN_PARTIAL_PREFIX_CHARS = 48;
const THINK_TAG = /\x3c\u200b?(\/?)think>/gi;
const PLANNING_LINE = /^(?:Analyzing|Evaluating|Weighing|Deciding|Planning|Let me|Let's|Need to)\s/i;
const TOOL_META = /^(?:Tool-only\b|We (?:must|just) (?:stop )?emit|Let's emit tools|Emit tools only|I need to put tool calls)\b/i;

/** Display only. Neither token counts nor the length/language of a reply identify private reasoning. */
export function demoteLeakedThinking(message: any): any {
	if (message?.role !== "assistant" || !Array.isArray(message.content)) return message;
	const hasTools = message.content.some((part: { type: string }) => part.type === "toolCall");
	let changed = false;
	let thinking = false;
	const content = [];
	for (const part of message.content) {
		if (part.type !== "text" || typeof part.text !== "string") {
			content.push(part);
			continue;
		}
		let text: string = part.text;
		// Treat a tag in a code example as literal. Only a leading tag opens a run.
		if (thinking || (!text.includes("`") && /^\s*\x3c\u200b?\/?think>/i.test(text))) {
			let start = 0;
			for (const match of text.matchAll(THINK_TAG)) {
				const chunk = text.slice(start, match.index);
				if (chunk.trim()) content.push(thinking ? { type: "thinking", thinking: chunk.trim() } : { ...part, text: chunk });
				thinking = !match[1];
				start = match.index + match[0].length;
				changed = true;
			}
			text = text.slice(start);
			if (thinking) {
				if (text.trim()) content.push({ type: "thinking", thinking: text.trim() });
				changed = true;
				continue;
			}
			if (!text.trim()) continue;
		} else if (!text.includes("`")) {
			const close = /\x3c\u200b?\/think>(?=\s|$)/i.exec(text);
			if (close && (hasTools || PLANNING_LINE.test(text.trimStart()))) {
				const prefix = text.slice(0, close.index).trim();
				if (prefix) content.push({ type: "thinking", thinking: prefix });
				text = text.slice(close.index + close[0].length).trimStart();
				changed = true;
				if (!text) continue;
			}
		}
		if (hasTools) {
			const planning = text.trimStart().match(/^((?:[^\r\n]+\r?\n)+?)(?=[^\r\n]*[\u4e00-\u9fff])/u);
			if (planning && planning[1].trim().split(/\r?\n/).every(line => PLANNING_LINE.test(line.trim()) && !/[\u4e00-\u9fff]/.test(line))) {
				content.push({ type: "thinking", thinking: planning[1].trim() });
				text = text.trimStart().slice(planning[1].length);
			}
			const trimmed = text.trim();
			const cleaned = trimmed.replace(/\bTool-only\.?$/i, "").trimEnd();
			if (TOOL_META.test(trimmed) || (cleaned !== trimmed && /\b(?:call|emit|invoke)\b/i.test(cleaned) && !/[\u4e00-\u9fff]/.test(cleaned))) {
				content.push({ type: "thinking", thinking: trimmed });
				changed = true;
				continue;
			}
			if (cleaned !== trimmed) text = cleaned;
		}
		if (text !== part.text) changed = true;
		content.push(text === part.text ? part : { ...part, text });
	}
	return changed ? { ...message, content } : message;
}

/**
 * Some upstream reasoning endpoints (e.g. WorkBuddy's DeepSeek) intermittently echo the turn's
 * `thinking` text into the subsequent `text` block — verbatim, doubled, prepended to the real
 * answer with no separator, or truncated to the leading paragraph/prefix of `thinking`.
 * Strip those duplicated prefixes without mutating the original message object.
 */
export function stripDuplicatedThinking(message: any): any {
	if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return message;
	const seenThinking: string[] = [];
	const seenParagraphs: string[] = [];
	const currentRun: string[] = [];
	let changed = false;
	const nextContent: any[] = [];

	const addParagraphs = (text: string) => {
		for (const para of text.split(/\r?\n\s*\r?\n/)) {
			const trimmed = para.trim();
			if (trimmed.length >= MIN_PARTIAL_PREFIX_CHARS && !seenParagraphs.includes(trimmed)) {
				seenParagraphs.push(trimmed);
			}
		}
	};

	const flushRun = () => {
		if (!currentRun.length) return;
		if (currentRun.length > 1) {
			const joined = currentRun.join("\n\n");
			if (joined.length >= MIN_DEDUPE_THINKING_CHARS && !seenThinking.includes(joined)) {
				seenThinking.unshift(joined);
			}
		}
		currentRun.length = 0;
	};

	for (const part of message.content) {
		if (part?.type === "thinking" && typeof part.thinking === "string") {
			const trimmed = part.thinking.trim();
			if (trimmed) {
				currentRun.push(trimmed);
				if (trimmed.length >= MIN_DEDUPE_THINKING_CHARS && !seenThinking.includes(trimmed)) {
					seenThinking.push(trimmed);
				}
				addParagraphs(trimmed);
			}
			nextContent.push(part);
			continue;
		}
		flushRun();
		if (part?.type === "text" && typeof part.text === "string" && seenThinking.length > 0) {
			const initial = part.text.trimStart();
			let cleaned = initial;
			let stripped = true;
			while (stripped && cleaned.length > 0) {
				stripped = false;
				for (const th of seenThinking) {
					if (cleaned.startsWith(th)) {
						cleaned = cleaned.slice(th.length).trimStart();
						stripped = true;
						break;
					}
				}
				if (stripped) continue;
				for (const para of seenParagraphs) {
					if (cleaned.startsWith(para)) {
						cleaned = cleaned.slice(para.length).trimStart();
						stripped = true;
						break;
					}
				}
			}
			const trimmedClean = cleaned.trim().replace(/[.。!?…,:;]+$/, "");
			if (
				trimmedClean.length >= MIN_PARTIAL_PREFIX_CHARS &&
				seenThinking.some((th) => th.startsWith(trimmedClean))
			) {
				cleaned = "";
			}
			if (cleaned !== initial) {
				changed = true;
				if (cleaned) nextContent.push({ ...part, text: cleaned });
				continue;
			}
		}
		nextContent.push(part);
	}

	return changed ? { ...message, content: nextContent } : message;
}

function readConfig(path: string): Record<string, unknown> {
	try {
		const data = JSON.parse(readFileSync(path, "utf8"));
		if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid pi-polish config");
		return data;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
}

function saveMode(path: string, mode: Mode): void {
	const config = { ...readConfig(path), thinking: mode };
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { flag: "wx", mode: 0o600 });
		renameSync(temporary, path);
	} finally {
		rmSync(temporary, { force: true });
	}
}

function thinkingRuns(message: any): string[] {
	const runs: string[] = [];
	let parts: string[] = [];
	for (const part of [...message.content, { type: "end" }]) {
		if (part.type === "thinking") {
			if (part.thinking.trim()) parts.push(part.thinking.trim());
		} else if (parts.length) {
			runs.push(parts.join("\n\n"));
			parts = [];
		}
	}
	return runs;
}

export default function registerThinking(pi: ExtensionAPI, configPath = join(getAgentDir(), "pi-polish.json")) {
	let mode: Mode = "single";
	let ui: ExtensionContext["ui"] | undefined;
	try {
		const saved = readConfig(configPath).thinking;
		if (saved !== undefined && !MODES.includes(saved as Mode)) throw new Error("Invalid thinking mode");
		mode = (saved as Mode | undefined) ?? "single";
	} catch {
		console.error("[pi-polish] Invalid pi-polish.json; using single-line thinking preview.");
	}

	const applyLabel = (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui") return;
		ui = ctx.ui;
		ctx.ui.setHiddenThinkingLabel(mode === "off" ? "" : "Thinking…");
	};

	const proto: any = AssistantMessageComponent.prototype;
	proto[ORIGINAL] ??= proto.updateContent;
	const original = proto[ORIGINAL];
	const replacement: any = function (this: any, message: any, ...rest: any[]) {
		const sanitized = demoteLeakedThinking(stripDuplicatedThinking(message));
		original.call(this, sanitized, ...rest);
		if (mode === "off") {
			const kept: Component[] = [];
			for (const child of this.contentContainer.children) {
				if (child instanceof MouseRegion) {
					if (kept.at(-1) instanceof Spacer) kept.pop();
				} else kept.push(child);
			}
			this.contentContainer.children = kept;
			return;
		}
		const runs = thinkingRuns(sanitized).map((text, index) => ({
			text,
			hidden: this.thinkingVisibilityOverrides?.get(index) ?? this.hideThinkingBlock,
		})).filter((run) => !run.hidden || this.hiddenThinkingLabel.trim());
		let index = 0;
		// Pi 1.5 wraps each visible thinking run in a MouseRegion; keep its native click-to-expand handler.
		for (const child of this.contentContainer.children) {
			if (!(child instanceof MouseRegion)) continue;
			const run = runs[index++];
			if (!run?.hidden) continue;
			const limit = mode === "single" ? 1 : 3;
			const lines = stripTerminalSequences(run.text).split(/\r?\n/)
				.map((line) => replaceControlCharacters(line).trim()).filter(Boolean);
			const rows = lines.slice(-limit);
			const previews = rows.map((row) => new Markdown(row, 0, 0, this.markdownTheme, {
				color: (text) => ui?.theme.fg("thinkingText", text) ?? text,
				italic: true,
			}));
			const invalidate = child.invalidate.bind(child);
			child.invalidate = () => {
				invalidate();
				for (const markdown of previews) markdown.invalidate();
			};
			const padding = this.outputPad;
			child.render = (width: number) => {
				const available = Math.max(0, width - 2 * padding);
				if (!available) return [];
				// Wrap at the actual terminal width and keep the latest visual lines so long
				// single-paragraph thoughts scroll live instead of freezing on their first ~95 chars.
				const visual: string[] = [];
				for (const markdown of previews) {
					for (const line of markdown.render(available)) {
						if (stripTerminalSequences(line).trim()) visual.push(line);
					}
				}
				return visual.slice(-limit).map((line) =>
					" ".repeat(padding) + truncateToWidth(line, available) + " ".repeat(padding),
				);
			};
		}
	};
	// Chrome's one-shot patch must recognize this wrapper on /reload; the true original is retained above.
	replacement[PATCHED] = true;
	proto.updateContent = replacement;

	pi.on("session_start", (_event, ctx) => applyLabel(ctx));
	pi.on("context", (event) => {
		if (!Array.isArray(event.messages) || event.messages.length === 0) return;
		let changed = false;
		const messages = event.messages.map((msg) => {
			const cleaned = stripDuplicatedThinking(msg);
			if (cleaned !== msg) changed = true;
			return cleaned;
		});
		return changed ? { messages } : undefined;
	});
	pi.registerCommand("polish-thinking", {
		description: "折叠思考预览：single 单行 / multi 多行 / off 关闭",
		getArgumentCompletions: (prefix) => MODES.filter((value) => value.startsWith(prefix))
			.map((value) => ({ value, label: `${value}: ${LABELS[value]}` })),
		handler: async (args, ctx) => {
			const choice = args.trim() || (await ctx.ui.select("折叠思考显示", MODES.map((value) => `${value}: ${LABELS[value]}`)))?.split(":")[0];
			if (!choice) return;
			if (!MODES.includes(choice as Mode)) {
				ctx.ui.notify("用法：/polish-thinking single|multi|off", "error");
				return;
			}
			try {
				saveMode(configPath, choice as Mode);
			} catch {
				ctx.ui.notify("无法保存思考选项；请检查 pi-polish.json 的格式和写入权限。原配置未被覆盖。", "error");
				return;
			}
			mode = choice as Mode;
			applyLabel(ctx);
			ctx.ui.notify(`折叠思考：${LABELS[mode]}（已保存）`, "info");
		},
	});
}
