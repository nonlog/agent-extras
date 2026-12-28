import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

export const THINKING_MODES = ["single", "multi", "off"] as const;
export type ThinkingMode = (typeof THINKING_MODES)[number];
const LABELS: Record<ThinkingMode, string> = {
	single: "单行预览",
	multi: "最近 3 行",
	off: "关闭",
};

const ACTIVE_THINKING_MODE = Symbol.for("omp-polish.thinking.mode");
const MIN_DEDUPE_THINKING_CHARS = 16;
const MIN_PARTIAL_PREFIX_CHARS = 48;
const BARE_THINK_TAG_RE = /^\s*<\/?think>\s*$/i;
const CLOSE_THINK_TAG_RE = /<\/think>/gi;
const OPEN_THINK_TAG_RE = /^\s*<think>\s*/i;
const TRAILING_TOOL_ONLY_RE = /[ \t]*\bTool-only\b[\s\S]*$/i;
const COT_META_RE =
	/\b(?:Tool-only\b|We (?:must|just) (?:stop )?emit|Emit tools only|use `update_topic` instead|I need to put tool calls|Give the user a|Then final response with)\b/i;
const EN_COT_PLANNING_RE =
	/^(?:Analyzing |Evaluating |Weighing |Deciding |Planning |Let's |Let me |Hmm[,.\s]|Wait[,.\s]|Argh\b|Okay,\s+let|So\s+\w+\s+is\s+|Now\s+(?:let's|let me|I have|write the)\b|Need (?:to |start_session))/i;

function isLeakedToolTurnCoT(
	cleaned: string,
	rawTrimmed: string,
	hasRealThinking: boolean,
	reasoningTokens?: number,
): boolean {
	if (/^(?:We (?:must|just) |Let's emit tools|Tool-only\b)/i.test(rawTrimmed)) return true;
	if (EN_COT_PLANNING_RE.test(cleaned)) return true;

	const cjkCount = (cleaned.match(/[\u4e00-\u9fff]/g) ?? []).length;
	if (cjkCount >= 6) {
		const firstCjk = cleaned.search(/[\u4e00-\u9fff]/);
		const leadingEn = firstCjk > 40 ? cleaned.slice(0, firstCjk) : "";
		if (leadingEn && /\b(?:Let's|Let me|Input focus|Found `|So |Now )\b/i.test(leadingEn)) return true;
		if (/\b(?:Let's|Let me)\s+[a-z]/i.test(cleaned) && cjkCount < 20) return true;
		return false;
	}

	if (COT_META_RE.test(rawTrimmed)) return true;
	if (!hasRealThinking && (reasoningTokens === 1 || cleaned.length > 400)) return true;
	if (/\b(?:Let's|Let me)\s+[a-z]/i.test(cleaned)) return true;
	return false;
}

/**
 * Fold genuinely leaked internal CoT (`<think>...</think>`, stray `</think>` prefixes, `Tool-only.`
 * self-talk, or raw English monologue in tool turns) into `thinking` blocks for display while
 * preserving real user-facing progress reports and bullet lists even when tools follow in the same turn.
 */
export function demoteLeakedThinking(message: any): any {
	if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return message;
	const hasToolCall = message.content.some((part: any) => part?.type === "toolCall");
	const hasRealThinking = message.content.some(
		(part: any) => part?.type === "thinking" && typeof part.thinking === "string" && part.thinking.trim().length > 40,
	);
	const reasoningTokens = message.usage?.reasoning ?? message.usage?.reasoningTokens;

	let changed = false;
	const nextContent: any[] = [];
	for (const part of message.content) {
		if (part?.type !== "text" || typeof part.text !== "string") {
			nextContent.push(part);
			continue;
		}

		let working = part.text;
		const trimmedInitial = working.trim();
		if (!trimmedInitial || BARE_THINK_TAG_RE.test(trimmedInitial)) {
			if (hasToolCall || BARE_THINK_TAG_RE.test(trimmedInitial)) {
				changed = true;
				continue;
			}
			nextContent.push(part);
			continue;
		}

		CLOSE_THINK_TAG_RE.lastIndex = 0;
		let lastCloseEnd = -1;
		let lastCloseStart = -1;
		for (const m of working.matchAll(CLOSE_THINK_TAG_RE)) {
			lastCloseStart = m.index ?? -1;
			lastCloseEnd = lastCloseStart + m[0].length;
		}
		if (lastCloseStart >= 0) {
			changed = true;
			const leakedHead = working.slice(0, lastCloseStart).replace(OPEN_THINK_TAG_RE, "").trim();
			if (leakedHead) nextContent.push({ type: "thinking", thinking: leakedHead });
			working = working.slice(lastCloseEnd);
			if (!working.trim()) continue;
		}

		if (!hasToolCall) {
			nextContent.push(working === part.text ? part : { ...part, text: working });
			continue;
		}

		const rawLines = working.trim().split(/\r?\n/);
		let splitIdx = 0;
		while (splitIdx < rawLines.length) {
			const ln = rawLines[splitIdx]!.trim();
			if (!ln) {
				splitIdx++;
				continue;
			}
			if (!/[\u4e00-\u9fff]/.test(ln) && EN_COT_PLANNING_RE.test(ln)) {
				splitIdx++;
				continue;
			}
			break;
		}
		if (splitIdx > 0 && splitIdx < rawLines.length) {
			const headCot = rawLines.slice(0, splitIdx).join("\n").trim();
			const tailBody = rawLines.slice(splitIdx).join("\n").trim();
			if (headCot && (tailBody.match(/[\u4e00-\u9fff]/g) ?? []).length >= 6) {
				changed = true;
				nextContent.push({ type: "thinking", thinking: headCot });
				working = tailBody;
			}
		}

		const rawTrimmed = working.trim();
		const cleaned = rawTrimmed.replace(TRAILING_TOOL_ONLY_RE, "").trim();
		if (!cleaned || isLeakedToolTurnCoT(cleaned, rawTrimmed, hasRealThinking, reasoningTokens)) {
			changed = true;
			nextContent.push({ type: "thinking", thinking: working });
			continue;
		}

		if (cleaned !== rawTrimmed || working !== part.text) {
			changed = true;
			nextContent.push({ ...part, text: cleaned });
			continue;
		}
		nextContent.push(part);
	}
	return changed ? { ...message, content: nextContent } : message;
}

/**
 * Strip duplicated `thinking` prefixes echoed into `text` (verbatim, doubled, prepended,
 * first-paragraph, or >=48-char partial prefix ignoring trailing punctuation).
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

/**
 * Sanitize one assistant text block for display (via OMP's `registerAssistantTextRenderer`).
 * Returns `undefined` when unchanged, `""` when the text was pure echoed/leaked thinking, or
 * the cleaned user-facing Markdown string.
 */
export function cleanAssistantTextForDisplay(input: {
	message?: any;
	contentIndex?: number;
	text: string;
	streaming?: boolean;
}): string | undefined {
	const { message, contentIndex, text } = input;
	if (!text) return undefined;
	if (!message || !Array.isArray(message.content) || typeof contentIndex !== "number") {
		const synth = demoteLeakedThinking({ role: "assistant", content: [{ type: "text", text }] });
		const kept = synth.content.find((p: any) => p.type === "text")?.text ?? "";
		return kept === text ? undefined : kept;
	}
	// Tag the target text block on a shallow clone so we can track what survived deduplication/demotion.
	const taggedContent = message.content.map((part: any, idx: number) =>
		idx === contentIndex && part?.type === "text" ? { ...part, text, __target: true } : part,
	);
	const sanitized = demoteLeakedThinking(stripDuplicatedThinking({ ...message, content: taggedContent }));
	const survivor = sanitized.content.find((p: any) => p?.__target && p?.type === "text");
	if (!survivor) {
		// If demoteLeakedThinking split a leading English CoT line off `__target`, find the remaining text block.
		const origPart = taggedContent[contentIndex];
		if (!origPart || origPart.type !== "text") return undefined;
		// Re-run on a 1-target isolated slice with seen thinking preserved:
		const before = message.content.slice(0, contentIndex);
		const after = message.content.slice(contentIndex + 1);
		const marker = "\u0000__OMP_TARGET__\u0000";
		const probed = demoteLeakedThinking(
			stripDuplicatedThinking({
				...message,
				content: [...before, { type: "text", text: text + marker }, ...after],
			}),
		);
		const hit = probed.content.find((p: any) => p?.type === "text" && typeof p.text === "string" && p.text.includes(marker));
		if (!hit) return "";
		const nextText = hit.text.replace(marker, "");
		return nextText === text ? undefined : nextText;
	}
	return survivor.text === text ? undefined : survivor.text;
}

function readJsonObj(path: string): Record<string, unknown> {
	try {
		if (!existsSync(path)) return {};
		const parsed = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

function saveThinkingMode(path: string, mode: ThinkingMode): void {
	const next = { ...readJsonObj(path), thinking: mode };
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { flag: "wx", mode: 0o600 });
		renameSync(tmp, path);
	} finally {
		rmSync(tmp, { force: true });
	}
}

export function getActiveThinkingMode(): ThinkingMode {
	const mode = (globalThis as any)[ACTIVE_THINKING_MODE];
	return THINKING_MODES.includes(mode) ? mode : "multi";
}

export function setActiveThinkingMode(mode: ThinkingMode): void {
	(globalThis as any)[ACTIVE_THINKING_MODE] = mode;
}

export function loadThinkingMode(
	configPath = join(homedir(), ".omp", "agent", "omp-polish.json"),
): ThinkingMode {
	const ompSaved = readJsonObj(configPath).thinking;
	if (THINKING_MODES.includes(ompSaved as ThinkingMode)) return ompSaved as ThinkingMode;
	const piSaved = readJsonObj(join(homedir(), ".pi", "agent", "pi-polish.json")).thinking;
	if (THINKING_MODES.includes(piSaved as ThinkingMode)) return piSaved as ThinkingMode;
	return "multi";
}

export function registerThinking(
	pi: ExtensionAPI,
	configPath = join(homedir(), ".omp", "agent", "omp-polish.json"),
	onModeChange?: (ctx: ExtensionContext) => void,
): void {
	setActiveThinkingMode(loadThinkingMode(configPath));

	pi.on("session_start", async () => {
		setActiveThinkingMode(loadThinkingMode(configPath));
	});

	pi.on("context", async (event: any) => {
		if (!Array.isArray(event?.messages) || event.messages.length === 0) return undefined;
		let changed = false;
		const messages = event.messages.map((msg: any) => {
			const cleaned = stripDuplicatedThinking(msg);
			if (cleaned !== msg) changed = true;
			return cleaned;
		});
		return changed ? { messages } : undefined;
	});

	pi.registerCommand("polish-thinking", {
		description: "折叠思考预览：single 单行 / multi 最近 3 行 / off 关闭",
		getArgumentCompletions: (prefix: string) =>
			THINKING_MODES.filter((v) => v.startsWith(prefix.trim().toLowerCase())).map((v) => ({
				value: v,
				label: `${v}: ${LABELS[v]}`,
			})),
		handler: async (args: string, ctx: ExtensionContext) => {
			const raw =
				args.trim().toLowerCase() ||
				(await ctx.ui.select(
					"折叠思考显示",
					THINKING_MODES.map((v) => `${v}: ${LABELS[v]}`),
				))?.split(":")[0];
			if (!raw) return;
			if (!THINKING_MODES.includes(raw as ThinkingMode)) {
				ctx.ui.notify("用法：/polish-thinking single|multi|off", "error");
				return;
			}
			const next = raw as ThinkingMode;
			saveThinkingMode(configPath, next);
			setActiveThinkingMode(next);
			onModeChange?.(ctx);
			ctx.ui.notify(`折叠思考：${LABELS[next]}（已保存）`, "info");
		},
	});
}
