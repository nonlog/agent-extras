import { relative } from "node:path";
import type { InteractiveMode } from "@oh-my-pi/pi-coding-agent";
import type { Painter } from "@oh-my-pi/pi-tui/term/paint";
import {
	buildDiffFromBeforeAfter,
	buildWriteDiff,
	DIFF_PREVIEW_LINES,
	type DiffLineEntry,
	type ExtractedDiff,
	isLightOmpTheme,
	lineCountLabel,
	paintSolidBand,
	parseDiffEntriesFromText,
	preloadOmpSyntaxHighlighter,
	renderClaudeDiffRows,
} from "./diff.js";
import { getActiveThinkingMode } from "./thinking.js";

export const CLAUDE_SPINNER_FRAMES = ["·", "✢", "✱", "✶", "✻", "✽", "✻", "✶", "✱", "✢"] as const;
export const CLAUDE_SPINNER_MS = 120;
export const REPLY_MARKER = "●";
export const PROMPT_MARKER = "❯";
export const RESULT_BRANCH = "⎿";
export const TOPIC_BAR = "▍";
export const IMPLICIT_TOPIC_PREFIX = "\u200b\u2063omp-polish:topic\u2063";
export const WORKING_STATE_KEY = Symbol.for("omp-polish.working.state");
export const FILE_DIFF_STORE_KEY = Symbol.for("omp-polish.tools.file-diffs");
export const CODEMODE_TOPICS_KEY = Symbol.for("omp-polish.tools.codemode-topics");
export const TOPIC_ENTRIES_KEY = Symbol.for("omp-polish.tools.topic-entries");
export const FOOTER_WAKE_KEY = Symbol.for("omp-polish.footer.wake");
export const FOOTER_SYNC_KEY = Symbol.for("omp-polish.footer.sync");
export const NATIVE_TSP_HOST_KEY = Symbol.for("omp-polish.host.native-tsp");
export const ACTIVE_SESSION_KEY = Symbol.for("omp-polish.active-session");
const PAINTERS_INSTALLED_KEY = Symbol.for("omp-polish.painters.installed.v13");
const TRANSCRIPT_SPACING_PATCHED_KEY = Symbol.for("omp-polish.transcript.spacing.v1");
const INTERACTIVE_MODE_PATCHED_KEY = Symbol.for("omp-polish.interactive-mode.spacing.v3");
const NOT_COMPACT_ACCESSOR = () => false;
const boundControllers = new WeakSet<object>();

// OMP's live irc_message handler retracts cards after 10s or four messages.
// The regular custom-message handler uses the same signature set and ordering,
// but leaves the block in history. Only reroute the display event, never the bus.
function keepAgentMessages(controller: InteractiveMode["eventController"]): void {
	if (typeof controller?.handleEvent !== "function" || boundControllers.has(controller)) return;
	const handle = controller.handleEvent;
	controller.handleEvent = function (event) {
		if (event.type === "irc_message" && event.message.display && event.message.role === "custom") {
			return handle.call(this, { type: "message_start", message: event.message });
		}
		return handle.call(this, event);
	};
	boundControllers.add(controller);
}

export function isControlWrite(args: unknown, details?: unknown): boolean {
	if (details && typeof details === "object" &&
		(("touchesNoFiles" in details && details.touchesNoFiles) || "message" in details || "proc" in details || "cfg" in details)) return true;
	if (!args || typeof args !== "object") return false;
	const path = "file_path" in args && typeof args.file_path === "string" ? args.file_path : "path" in args ? args.path : undefined;
	return typeof path === "string" && /^(?:agent|proc|cfg):\/\//i.test(path);
}

/**
 * Strip `options.compact` on OMP's main `Shell.transcript` (`Transcript.prototype.append` / `insertBefore`)
 * so `Transcript.separator(above, below)` always inserts 1 blank row (`marginTop: 1`) between consecutive
 * compact tool calls and `▎ update_topic` blocks (while preserving `spacedBelow` on Welcome and `0` rows on hidden blocks).
 */
export function patchTranscriptInstanceForClaudeSpacing(transcript: any, host?: any): boolean {
	if (!transcript || typeof transcript !== "object") return false;
	const proto = Object.getPrototypeOf(transcript);
	if (proto && !(proto as any)[TRANSCRIPT_SPACING_PATCHED_KEY]) {
		const origAppend = proto.append;
		if (typeof origAppend === "function") {
			proto.append = function (factory: any, options?: any) {
				const nextOpts = options && "compact" in options ? { ...options, compact: undefined } : options;
				return origAppend.call(this, factory, nextOpts);
			};
		}
		const origInsertBefore = proto.insertBefore;
		if (typeof origInsertBefore === "function") {
			proto.insertBefore = function (anchor: any, factory: any, options?: any) {
				const nextOpts = options && "compact" in options ? { ...options, compact: undefined } : options;
				return origInsertBefore.call(this, anchor, factory, nextOpts);
			};
		}
		(proto as any)[TRANSCRIPT_SPACING_PATCHED_KEY] = true;
	}

	let changed = false;
	for (const listGetter of [transcript.blocks, transcript.shownBlocks]) {
		if (typeof listGetter !== "function") continue;
		const entries = listGetter.call(transcript);
		if (!Array.isArray(entries)) continue;
		for (const block of entries) {
			if (block && typeof block === "object" && block.compact !== NOT_COMPACT_ACCESSOR) {
				try {
					const wasCompact = typeof block.compact === "function" && block.compact() === true;
					block.compact = NOT_COMPACT_ACCESSOR;
					if (wasCompact) changed = true;
				} catch {}
			}
		}
	}
	if (changed && typeof host?.replayHistory === "function") {
		try {
			host.replayHistory({ preserveDock: true });
		} catch {}
	}
	return true;
}

export const CLAUDE_CRAB = [" ▐▛███▛█ ", "▝▜██████▀", " ▝▝   ▝▝ "] as const;
const CORAL_SGR = "\x1b[38;2;215;119;87m";
const BOLD_ON = "\x1b[1m";
const BOLD_OFF = "\x1b[22m";
const FG_RESET = "\x1b[39m";
const BG_RESET_RE = /\x1b\[(?:0|49)?m/g;
const ZONE_START = "\x1b]133;A\x07\x1b]133;B\x07";
const ZONE_CLOSE = "\x1b]133;C\x07\x1b]133;D;0\x07";

export interface WorkingStateSnapshot {
	active: boolean;
	startedAt: number;
	getLabel: () => string;
	getTokens: () => number;
}

export interface RecordedFileMutation {
	toolName: "edit" | "write";
	path: string;
	shortPath: string;
	diff?: ExtractedDiff;
	isError?: boolean;
	errorLine?: string;
	isPartial?: boolean;
}

export function formatTokensCompact(n: number): string {
	return n < 1000 ? `${n}` : `${(n / 1000).toFixed(1)}k`;
}

export function isClaudePaintersInstalled(): boolean {
	return Boolean((globalThis as any)[PAINTERS_INSTALLED_KEY]);
}

export function isNativeTspHost(): boolean {
	return Boolean(
		(globalThis as any)[NATIVE_TSP_HOST_KEY] ||
			process.env.TERN_PANE ||
			process.env.TERN_PANE_SOCKET ||
			process.env.TERN_SESSION ||
			process.env.TERN_PANE_ID ||
			process.env.TERM_PROGRAM === "Tern",
	);
}

function shortPathFrom(rawPath: unknown, cwd = process.cwd()): string {
	const p = String(rawPath ?? "?");
	if (!cwd) return p;
	const rel = relative(cwd, p);
	return rel && !rel.startsWith("..") && !rel.startsWith("/") && !/^[A-Za-z]:/.test(rel) ? rel : p;
}

function outerMargin(width: number): { pad: string; innerWidth: number } {
	if (width <= 4) return { pad: "", innerWidth: Math.max(1, width) };
	return { pad: " ", innerWidth: width - 2 };
}

export function buildAssistantRequestRows(
	term: { head?: ReadonlyArray<{ s?: string; t?: string }>; details?: ReadonlyArray<ReadonlyArray<{ s?: string; t?: string }>> } | undefined,
	theme: { fg: (color: string, text: string) => string },
	width: number,
	options: {
		wrapFn?: (text: string, w: number) => string[];
		spinnerGlyph?: string;
	} = {},
): string[] {
	const head = Array.isArray(term?.head) ? term.head : [];
	if (head.length === 0 || width <= 0) return [];
	const wrapFn = options.wrapFn ?? ((s: string) => s.split("\n"));
	const { pad, innerWidth: railWidth } = outerMargin(width);
	const innerWidth = Math.max(1, railWidth - 2);
	const formatLine = (spans: ReadonlyArray<{ s?: string; t?: string }>) =>
		spans.map((sp) => theme.fg(sp.s ?? "muted", String(sp.t ?? ""))).join("");
	const glyph = options.spinnerGlyph ?? "◦";
	const out: string[] = [];
	for (const ln of wrapFn(`${theme.fg("accent", glyph)} ${formatLine(head)}`, innerWidth)) {
		out.push(`${pad}  ${ln}`);
	}
	for (const detailLine of Array.isArray(term?.details) ? term.details : []) {
		if (!Array.isArray(detailLine) || detailLine.length === 0) continue;
		for (const ln of wrapFn(formatLine(detailLine), innerWidth)) {
			out.push(`${pad}  ${ln}`);
		}
	}
	return out;
}

export function buildClaudeTopicRows(
	topics: ReadonlyArray<{ title: string; summary: string }>,
	theme: any,
	width: number,
	options: {
		wrapFn?: (text: string, w: number) => string[];
		padToFn?: (s: string, w: number) => string;
		visWidthFn?: (s: string) => number;
	} = {},
): string[] {
	if (topics.length === 0 || width <= 0) return [];
	const visWidthFn =
		options.visWidthFn ??
		((s: string) => (typeof Bun !== "undefined" && typeof Bun.stringWidth === "function" ? Bun.stringWidth(s) : s.replace(/\x1b\[[0-9;]*m/g, "").length));
	const padToFn = options.padToFn ?? ((s: string, w: number) => `${s}${" ".repeat(Math.max(0, w - visWidthFn(s)))}`);
	const wrapFn = options.wrapFn ?? ((s: string) => s.split("\n"));
	const light = isLightOmpTheme(theme);
	const bar = theme?.fg ? theme.fg("accent", TOPIC_BAR) : `${CORAL_SGR}${TOPIC_BAR}${FG_RESET}`;
	const calloutBg = light ? "\x1b[48;2;242;243;245m" : "\x1b[48;2;46;50;58m";
	const calloutFg = light ? "\x1b[38;2;31;35;40m" : "\x1b[38;2;245;246;248m";
	const { pad, innerWidth: railWidth } = outerMargin(width);
	const inner = Math.max(1, railWidth - 4);
	const out: string[] = [];
	topics.forEach((item, idx) => {
		if (idx > 0) out.push("");
		const body =
			item.title && item.summary
				? `${BOLD_ON}${item.title}${BOLD_OFF}: ${item.summary}`
				: item.summary || item.title;
		const wrapped = wrapFn(body, inner);
		wrapped.forEach((ln: string) => {
			const rawLine = `${bar} ${ln} `;
			const padded = visWidthFn(rawLine) < railWidth ? padToFn(rawLine, railWidth) : rawLine;
			out.push(`${pad}${paintSolidBand(padded, calloutBg, calloutFg)}`);
		});
	});
	return out;
}

export function fillBgRow(
	theme: any,
	bgKey: string,
	row: string,
	width: number,
	padToFn: (s: string, w: number) => string,
	visWidthFn: (s: string) => number,
): string {
	const sample = theme.bg(bgKey, "");
	const open = sample.endsWith("\x1b[49m") ? sample.slice(0, -5) : sample;
	if (!open) return visWidthFn(row) < width ? padToFn(row, width) : row;
	const padded = visWidthFn(row) < width ? padToFn(row, width) : row;
	return `${open}${padded.replace(BG_RESET_RE, (m) => `${m}${open}`)}\x1b[49m`;
}

export function buildClaudeUserRows(
	mdRows: readonly string[],
	width: number,
	theme: {
		bg: (c: string, t: string) => string;
		fg: (c: string, t: string) => string;
		fgResolved?: (c: string, t: string) => string;
	},
	options: {
		steered?: boolean;
		reaction?: string;
		padToFn?: (s: string, w: number) => string;
		visWidthFn?: (s: string) => number;
	} = {},
): { rows: string[]; firstContentRow: number; cardWidth: number; outerPad: string } {
	if (mdRows.length === 0 || width <= 0) {
		return { rows: [], firstContentRow: 0, cardWidth: 0, outerPad: "" };
	}
	const visWidthFn = options.visWidthFn ?? ((s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").length);
	const padToFn = options.padToFn ?? ((s: string, w: number) => `${s}${" ".repeat(Math.max(0, w - visWidthFn(s)))}`);
	const { pad: outerPad, innerWidth: cardWidth } = outerMargin(width);
	const leadMarker = options.steered ? theme.fg("accent", "*") : theme.fg("dim", PROMPT_MARKER);
	const contentRows = mdRows.map((line, idx) => {
		let composed = cardWidth > 2 ? `${idx === 0 ? leadMarker : " "} ${line}` : line;
		if (idx === 0 && options.reaction) {
			const gap = cardWidth - visWidthFn(composed) - visWidthFn(options.reaction);
			if (gap > 0) composed += `${" ".repeat(gap)}${options.reaction}`;
		}
		return `${outerPad}${fillBgRow(theme, "userMessageBg", composed, cardWidth, padToFn, visWidthFn)}`;
	});

	return {
		rows: contentRows,
		firstContentRow: 0,
		cardWidth,
		outerPad,
	};
}

function extractHunksFromDiffChild(node: any): ExtractedDiff | undefined {
	for (const child of node?.children?.() ?? []) {
		if (child?.kind === "diff") {
			const dProps = child.props?.() ?? {};
			if (Array.isArray(dProps.hunks) && dProps.hunks.length > 0) {
				const entries: DiffLineEntry[] = [];
				let added = 0;
				let removed = 0;
				for (const hunk of dProps.hunks) {
					for (const ln of hunk?.lines ?? []) {
						const kind = ln?.kind ?? ln?.type;
						const sign: "+" | "-" | " " =
							kind === "add" || kind === "added" || kind === "+"
								? "+"
								: kind === "remove" || kind === "removed" || kind === "del" || kind === "-"
									? "-"
									: " ";
						if (sign === "+") added++;
						else if (sign === "-") removed++;
						const num = String(
							sign === "-"
								? (ln?.oldLine ?? ln?.old ?? ln?.line ?? "")
								: (ln?.newLine ?? ln?.new ?? ln?.line ?? ""),
						);
						entries.push({ sign, num, body: String(ln?.text ?? ln?.content ?? "") });
					}
				}
				if (entries.length > 0) {
					const maxNum = entries.reduce((m, e) => Math.max(m, e.num.length), 1);
					for (const e of entries) e.num = e.num.padStart(maxNum);
					return { added, removed, lines: entries };
				}
			}
			if (typeof dProps.text === "string" && dProps.text.trim()) {
				const parsed = parseDiffEntriesFromText(dProps.text);
				if (parsed) return parsed;
			}
		}
		const nested = extractHunksFromDiffChild(child);
		if (nested) return nested;
	}
	return undefined;
}

export function extractMutationPathFromArgs(args: any, resultDetails?: any): string {
	const detailPath =
		(typeof resultDetails?.path === "string" && resultDetails.path.trim()) ||
		(Array.isArray(resultDetails?.editedPaths) && typeof resultDetails.editedPaths[0] === "string" && resultDetails.editedPaths[0].trim());
	if (detailPath) return detailPath;
	const direct = args?.path ?? args?.file_path ?? args?.filePath;
	if (typeof direct === "string" && direct.trim() && direct.trim() !== "?") return direct.trim();
	if (typeof args?.input === "string") {
		const m = /^@@:(?:open|create|file|delete|move)\s+([^\r\n]+)/m.exec(args.input);
		if (m?.[1]?.trim()) return m[1].trim();
	}
	if (Array.isArray(args?.edits)) {
		for (const item of args.edits) {
			const ep = item?.path ?? item?.file_path ?? item?.filePath;
			if (typeof ep === "string" && ep.trim()) return ep.trim();
		}
	}
	return "";
}

function parseOmpPatchInputDsl(input: string): ExtractedDiff | undefined {
	const lines = input.replace(/\r\n/g, "\n").split("\n");
	const allLines: DiffLineEntry[] = [];
	let added = 0;
	let removed = 0;
	let mode: "none" | "find" | "rep" = "none";
	let findBuf: string[] = [];
	let repBuf: string[] = [];
	const flushPair = () => {
		if (findBuf.length === 0 && repBuf.length === 0) return;
		const part = buildDiffFromBeforeAfter(findBuf.join("\n"), repBuf.join("\n"));
		added += part.added;
		removed += part.removed;
		allLines.push(...part.lines);
		findBuf = [];
		repBuf = [];
	};
	for (const ln of lines) {
		if (ln.startsWith("@@:find")) {
			flushPair();
			mode = "find";
		} else if (ln.startsWith("@@:rep")) {
			mode = "rep";
		} else if (ln.startsWith("@@:")) {
			flushPair();
			mode = "none";
		} else if (mode === "find") {
			findBuf.push(ln);
		} else if (mode === "rep") {
			repBuf.push(ln);
		}
	}
	flushPair();
	return allLines.length > 0 ? { added, removed, lines: allLines } : undefined;
}

export function extractMutationDiffFromArgs(toolName: string, args: any, resultDetails?: any): ExtractedDiff | undefined {
	if (typeof resultDetails?.diff === "string" && resultDetails.diff.trim()) {
		const parsed = parseDiffEntriesFromText(resultDetails.diff);
		if (parsed) return parsed;
	}
	if (typeof resultDetails?.oldText === "string" || typeof resultDetails?.newText === "string") {
		return buildDiffFromBeforeAfter(String(resultDetails?.oldText ?? ""), String(resultDetails?.newText ?? ""));
	}
	if (!args || typeof args !== "object") return undefined;
	if (typeof args.input === "string" && args.input.includes("@@:")) {
		const dsl = parseOmpPatchInputDsl(args.input);
		if (dsl) return dsl;
	}
	if (toolName === "write") {
		if (typeof args.content === "string") return buildWriteDiff(args.content);
		return undefined;
	}
	if (typeof args.diff === "string" && args.diff.trim()) {
		const parsed = parseDiffEntriesFromText(args.diff);
		if (parsed) return parsed;
	}
	const oldStr = args.old_text ?? args.oldText;
	const newStr = args.new_text ?? args.newText;
	if (typeof oldStr === "string" || typeof newStr === "string") {
		return buildDiffFromBeforeAfter(String(oldStr ?? ""), String(newStr ?? ""));
	}
	if (Array.isArray(args.edits) && args.edits.length > 0) {
		const allLines: DiffLineEntry[] = [];
		let added = 0;
		let removed = 0;
		for (const item of args.edits) {
			if (!item || typeof item !== "object") continue;
			const b = item.old_text ?? item.oldText ?? item.lines ?? "";
			const a = item.new_text ?? item.newText ?? item.content ?? "";
			if (typeof b === "string" || typeof a === "string") {
				const part = buildDiffFromBeforeAfter(
					Array.isArray(b) ? b.join("\n") : String(b ?? ""),
					Array.isArray(a) ? a.join("\n") : String(a ?? ""),
				);
				added += part.added;
				removed += part.removed;
				allLines.push(...part.lines);
			}
		}
		if (allLines.length > 0) return { added, removed, lines: allLines };
	}
	return undefined;
}

export function buildClaudeWelcomeRows(
	version: string,
	width: number,
	theme: { fg: (c: string, t: string) => string },
	truncateFn: (s: string, w: number) => string,
	cwd = process.cwd(),
	session?: { model?: { name?: string; id?: string }; thinkingLevel?: string },
): string[] {
	if (width <= 0) return [];
	const { pad, innerWidth } = outerMargin(width);
	const model = session?.model?.name || session?.model?.id;
	const effort = model && session?.thinkingLevel && session.thinkingLevel !== "off" ? session.thinkingLevel : "";
	const showCrab = innerWidth >= 11 + Math.max(16, model ? Bun.stringWidth(model) : 0);
	const room = innerWidth - (showCrab ? 11 : 0);
	const detail = model ? `${model}${effort ? ` with ${effort} effort` : ""}` : "/ commands · ! bash";
	const ver = version ? ` ${theme.fg("dim", `v${version}`)}` : "";
	const rows = [
		`${theme.fg("text", `${BOLD_ON}Oh My Pi${BOLD_OFF}`)}${ver}`,
		theme.fg("dim", model && Bun.stringWidth(detail) > room ? model : detail),
		theme.fg("dim", Bun.stringWidth(cwd) > room ? `…${cwd.slice(Math.max(cwd.lastIndexOf("/"), cwd.lastIndexOf("\\"), 0))}` : cwd),
	];
	return rows.map((line, i) => `${pad}${showCrab ? `${theme.fg("accent", CLAUDE_CRAB[i]!)}  ` : ""}${truncateFn(line, room)}`);
}

export function buildClaudeWorkingRow(
	spinnerGlyph: string,
	labelText: string,
	elapsedSecs: number | undefined,
	outTokens: number,
	width: number,
	theme: { fg: (c: string, t: string) => string },
	truncateFn: (s: string, w: number) => string,
): string {
	const { pad, innerWidth } = outerMargin(width);
	const styledSpinner = theme.fg("accent", spinnerGlyph);
	const styledLabel = theme.fg("accent", labelText);
	const statParts: string[] = [];
	if (elapsedSecs !== undefined) {
		const seconds = Math.max(0, Math.floor(elapsedSecs));
		statParts.push(seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`);
	}
	if (outTokens > 0) statParts.push(`↓ ${formatTokensCompact(outTokens)} tokens`);
	const stats = statParts.length > 0 ? ` ${theme.fg("dim", `(${statParts.join(" · ")})`)}` : "";
	return `${pad}${truncateFn(`${styledSpinner} ${styledLabel}${stats}`, innerWidth)}`;
}

const TODO_STRIKE_ON = "\x1b[9m";
const TODO_STRIKE_OFF = "\x1b[29m";
const TODO_COLLAPSED_LIMIT = 10;
const TODO_SUPERSCRIPT = "⁰¹²³⁴⁵⁶⁷⁸⁹";

function formatTodoNoteSuperscript(theme: { fg: (c: string, t: string) => string }, count: number): string {
	if (count <= 0) return "";
	const digits = [...String(count)].map((d) => TODO_SUPERSCRIPT[Number(d)] ?? d).join("");
	return theme.fg("dim", ` ⁺${digits}`);
}

/**
 * Genuine Claude Code TaskList / Todo HUD layout (extracted from Claude Code cli.js `NF8` / `n6Y`):
 * - No orange `TODO` header or `├─ / │ / └────` tree spine
 * - Indented 2 columns (`marginLeft: 2`), preceded by 1 blank row (`marginTop: 1`)
 * - Header: dim `<bold>N</bold> tasks (<bold>D</bold> done, [<bold>P</bold> in progress, ]<bold>O</bold> open)`
 * - Items:
 *   - completed: green `✔` + dim strikethrough subject
 *   - abandoned: red `✘` + dim strikethrough subject
 *   - in_progress (or matched by running subagent): coral `◼` + bold foreground subject (never all-orange)
 *   - pending: `◻` + normal foreground subject
 */
export function buildClaudeTodoHudRows(
	view: {
		phases?: ReadonlyArray<{ tasks?: ReadonlyArray<any> }>;
		matched?: (todo: any) => boolean;
	},
	expanded: boolean,
	width: number,
	theme: { fg: (c: string, t: string) => string },
	wrapFn: (s: string, w: number) => string[],
	replaceTabsFn: (s: string) => string = (s) => s.replace(/\t/g, "  "),
): string[] {
	if (width <= 4) return [];
	const allTasks: any[] = [];
	for (const phase of view?.phases ?? []) {
		for (const t of phase?.tasks ?? []) {
			if (t && typeof t.content === "string" && t.content.trim()) allTasks.push(t);
		}
	}
	if (allTasks.length === 0) return [];

	const effectiveStatus = (t: any): "completed" | "abandoned" | "in_progress" | "pending" => {
		if (t.status === "completed") return "completed";
		if (t.status === "abandoned") return "abandoned";
		if (t.status === "in_progress" || (t.status === "pending" && view?.matched?.(t))) return "in_progress";
		return "pending";
	};

	let doneCount = 0;
	let inProgressCount = 0;
	let openCount = 0;
	for (const t of allTasks) {
		const st = effectiveStatus(t);
		if (st === "completed" || st === "abandoned") doneCount++;
		else if (st === "in_progress") inProgressCount++;
		else openCount++;
	}

	const { pad, innerWidth } = outerMargin(width);
	const dimBold = (n: number) => `${BOLD_ON}${theme.fg("dim", String(n))}${BOLD_OFF}`;
	const dimTxt = (s: string) => theme.fg("dim", s);
	const headerParts = [
		dimBold(allTasks.length),
		dimTxt(" tasks ("),
		dimBold(doneCount),
		dimTxt(" done, "),
		...(inProgressCount > 0 ? [dimBold(inProgressCount), dimTxt(" in progress, ")] : []),
		dimBold(openCount),
		dimTxt(" open)"),
	];
	const rows: string[] = ["", `${pad}  ${headerParts.join("")}`];

	let shown = allTasks;
	let hidden: any[] = [];
	if (!expanded && allTasks.length > TODO_COLLAPSED_LIMIT) {
		const active = allTasks.filter((t) => effectiveStatus(t) === "in_progress");
		const pending = allTasks.filter((t) => effectiveStatus(t) === "pending");
		const closed = allTasks.filter((t) => {
			const st = effectiveStatus(t);
			return st === "completed" || st === "abandoned";
		});
		const ordered = [...closed.slice(-2), ...active, ...pending, ...closed.slice(0, -2)];
		const keepSet = new Set(ordered.slice(0, TODO_COLLAPSED_LIMIT));
		shown = allTasks.filter((t) => keepSet.has(t));
		hidden = allTasks.filter((t) => !keepSet.has(t));
	}

	const bodyRoom = Math.max(8, innerWidth - 4);
	for (const t of shown) {
		const st = effectiveStatus(t);
		const clean = replaceTabsFn(String(t.content).trim());
		const notes = formatTodoNoteSuperscript(theme, Array.isArray(t.notes) ? t.notes.length : 0);
		let icon: string;
		let styleLine: (seg: string) => string;
		if (st === "completed") {
			icon = theme.fg("success", "✔");
			styleLine = (seg) => theme.fg("dim", `${TODO_STRIKE_ON}${seg}${TODO_STRIKE_OFF}`);
		} else if (st === "abandoned") {
			icon = theme.fg("error", "✘");
			styleLine = (seg) => theme.fg("dim", `${TODO_STRIKE_ON}${seg}${TODO_STRIKE_OFF}`);
		} else if (st === "in_progress") {
			icon = theme.fg("accent", "◼");
			styleLine = (seg) => `${BOLD_ON}${theme.fg("text", seg)}${BOLD_OFF}`;
		} else {
			icon = theme.fg("text", "◻");
			styleLine = (seg) => theme.fg("text", seg);
		}

		const wrapped = wrapFn(clean, bodyRoom);
		wrapped.forEach((seg, idx) => {
			const suffix = idx === wrapped.length - 1 ? notes : "";
			rows.push(idx === 0 ? `${pad}  ${icon} ${styleLine(seg)}${suffix}` : `${pad}    ${styleLine(seg)}${suffix}`);
		});
	}

	if (hidden.length > 0) {
		let hProg = 0;
		let hOpen = 0;
		let hDone = 0;
		for (const t of hidden) {
			const st = effectiveStatus(t);
			if (st === "in_progress") hProg++;
			else if (st === "pending") hOpen++;
			else hDone++;
		}
		const summaryBits: string[] = [];
		if (hProg > 0) summaryBits.push(`${hProg} in progress`);
		if (hOpen > 0) summaryBits.push(`${hOpen} pending`);
		if (hDone > 0) summaryBits.push(`${hDone} completed`);
		rows.push(`${pad}  ${theme.fg("dim", `… +${summaryBits.join(", ")}`)}`);
	}

	return rows;
}

// Genuine Claude Code `*_FOR_SUBAGENTS_ONLY` identity palette (cli.js / tweakcc defaultSettings.ts)
export const SUBAGENT_LEAD_RGB: readonly [number, number, number] = [8, 145, 178]; // cyan_FOR_SUBAGENTS_ONLY
export const SUBAGENT_WORKER_RGBS: ReadonlyArray<readonly [number, number, number]> = [
	[37, 99, 235], // blue_FOR_SUBAGENTS_ONLY
	[22, 163, 74], // green_FOR_SUBAGENTS_ONLY
	[147, 51, 234], // purple_FOR_SUBAGENTS_ONLY
	[234, 88, 12], // orange_FOR_SUBAGENTS_ONLY
	[219, 39, 119], // pink_FOR_SUBAGENTS_ONLY
	[202, 138, 4], // yellow_FOR_SUBAGENTS_ONLY
	[220, 38, 38], // red_FOR_SUBAGENTS_ONLY
];
const SUBAGENT_COLLAPSED_LIMIT = 3;
const SUBAGENT_CALL_ELAPSED_MIN_MS = 5000;

function subagentRgbSpan(rgb: readonly [number, number, number], text: string, bold = true): string {
	const prefix = bold ? `\x1b[1;38;2;${rgb[0]};${rgb[1]};${rgb[2]}m` : `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
	const suffix = bold ? `${BOLD_OFF}${FG_RESET}` : FG_RESET;
	return `${prefix}${text}${suffix}`;
}

function hashSubagentKey(key: string): number {
	let h = 2166136261;
	for (let i = 0; i < key.length; i++) {
		h ^= key.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return h >>> 0;
}

function shortSubagentModelId(raw: unknown): string {
	if (typeof raw !== "string") return "";
	const trimmed = raw.trim();
	if (!trimmed) return "";
	return trimmed.includes("/") ? (trimmed.split("/").pop() ?? trimmed) : trimmed;
}

function formatSubagentCallElapsed(ms: number): string {
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const secs = Math.round(ms / 1000);
	return `${Math.floor(secs / 60)}m${secs % 60}s`;
}

export interface SubagentHudHit {
	row: number;
	col: number;
	width: number;
	height: number;
	node: any;
	act: string;
}

interface SubagentForestBranch {
	label: string;
	entry?: any;
	children: SubagentForestBranch[];
}

function buildSubagentForest(entries: readonly any[]): SubagentForestBranch[] {
	const roots: SubagentForestBranch[] = [];
	const byId = new Map<string, SubagentForestBranch>();
	for (const entry of entries) {
		const rawId = String(entry?.id ?? "").trim();
		if (!rawId) continue;
		let parent: SubagentForestBranch | undefined;
		let segStart = 0;
		for (;;) {
			const dot = rawId.indexOf(".", segStart);
			const segEnd = dot === -1 ? rawId.length : dot;
			const prefixId = rawId.slice(0, segEnd);
			let branch = byId.get(prefixId);
			if (!branch) {
				branch = { label: rawId.slice(segStart, segEnd), children: [] };
				byId.set(prefixId, branch);
				(parent ? parent.children : roots).push(branch);
			}
			parent = branch;
			if (dot === -1) break;
			segStart = dot + 1;
		}
		if (parent) parent.entry = entry;
	}
	return roots;
}

function limitSubagentForest(
	nodes: SubagentForestBranch[],
	limit: number,
	state: { items: number; live: boolean },
	preview: boolean,
): void {
	let visible = 0;
	for (const branch of nodes) {
		if (state.items >= limit) break;
		if (branch.entry) {
			state.items++;
			if (preview && branch.entry.call?.live && typeof branch.entry.call.startedAt === "number") {
				state.live = true;
			}
		}
		limitSubagentForest(branch.children, limit, state, preview);
		if (branch.entry || branch.children.length > 0) nodes[visible++] = branch;
	}
	nodes.length = visible;
}

/**
 * Genuine Claude Code SpinnerTree / Teammate Subagents HUD (`CF8` & `nAK` in Claude Code cli.js):
 * - Preceded by 1 blank row (`marginTop: 1`), 2-space indent aligning with Todo HUD & tool sub-rows
 * - Leader row: dim `┌─ ` + bold cyan `team-lead` (`rgb(8,145,178)`) + dim ` · N running` (+ dim ` · <key> to view`)
 * - Worker rows: dim 2-char `├─ ` / `└─ ` (never 1-char `⎿` and no coral `●` dot) + `@<Name>` in deterministic
 *   per-agent `*_FOR_SUBAGENTS_ONLY` RGB color + dim `[model]` badge + dim `: <description>`
 * - Preserves OMP click hit targets (`subagents.focus=<id>` and `subagents.toggle`).
 */
export function buildClaudeSubagentsHudRows(
	entries: readonly any[],
	options: {
		expanded?: boolean;
		livePreview?: boolean;
		hubKey?: string;
		nowMs?: number;
		node?: any;
	},
	width: number,
	theme: { fg: (c: string, t: string) => string },
	truncateFn: (s: string, w: number) => string,
	visWidthFn: (s: string) => number = (s) => s.replace(/\x1b\[[0-9;]*m/g, "").length,
): { rows: string[]; hits: SubagentHudHit[]; hasLiveTimer: boolean } {
	if (width <= 6 || !Array.isArray(entries) || entries.length === 0) {
		return { rows: [], hits: [], hasLiveTimer: false };
	}

	const expanded = Boolean(options.expanded);
	const preview = Boolean(options.livePreview);
	const total = entries.length;
	const maxItems = total <= SUBAGENT_COLLAPSED_LIMIT || expanded ? total : SUBAGENT_COLLAPSED_LIMIT;
	const toggleMode: "expand" | "collapse" | undefined =
		total <= SUBAGENT_COLLAPSED_LIMIT ? undefined : expanded ? "collapse" : "expand";

	// Deterministic color assignment per agent ID with linear-probe deduplication across concurrent siblings
	const colorById = new Map<string, readonly [number, number, number]>();
	const usedSlots = new Set<number>();
	for (const entry of entries) {
		const id = String(entry?.id ?? "");
		if (!id || colorById.has(id)) continue;
		let slot = hashSubagentKey(id) % SUBAGENT_WORKER_RGBS.length;
		if (usedSlots.size < SUBAGENT_WORKER_RGBS.length) {
			while (usedSlots.has(slot)) slot = (slot + 1) % SUBAGENT_WORKER_RGBS.length;
			usedSlots.add(slot);
		}
		colorById.set(id, SUBAGENT_WORKER_RGBS[slot]!);
	}

	const { pad, innerWidth } = outerMargin(width);
	const dim = (s: string) => theme.fg("dim", s);
	const hubHint = options.hubKey?.trim() ? dim(` · ${options.hubKey.trim().toLowerCase()} to view`) : "";
	const leaderRow = `${pad}${truncateFn(
		`  ${dim("┌─ ")}${subagentRgbSpan(SUBAGENT_LEAD_RGB, "team-lead", true)}${dim(` · ${total} running`)}${hubHint}`,
		innerWidth,
	)}`;

	const rows: string[] = ["", leaderRow];
	const hits: SubagentHudHit[] = [];
	const forest = buildSubagentForest(entries);
	const treeState = { items: 0, live: false };
	limitSubagentForest(forest, maxItems, treeState, preview);
	const now = options.nowMs ?? Date.now();
	const verticalGuide = `${dim("│")}  `;
	const blankGuide = "   ";

	const walk = (siblings: readonly SubagentForestBranch[], guides: string) => {
		siblings.forEach((branch, idx) => {
			const isLast = idx === siblings.length - 1 && !(guides === "" && toggleMode !== undefined);
			const connector = dim(isLast ? "└─ " : "├─ ");
			const lead = `  ${guides}${connector}`;
			const nextGuides = `${guides}${isLast ? blankGuide : verticalGuide}`;
			const topRow = rows.length;

			if (branch.entry) {
				const entry = branch.entry;
				const id = String(entry.id ?? branch.label);
				const rgb = colorById.get(id) ?? SUBAGENT_WORKER_RGBS[0]!;
				const handle = subagentRgbSpan(rgb, `@${branch.label}`, true);
				const rawAgent = typeof entry.agent === "string" ? entry.agent.trim() : "";
				const typeTag =
					rawAgent && rawAgent !== "task" && rawAgent.toLowerCase() !== branch.label.toLowerCase()
						? dim(` (${rawAgent})`)
						: "";
				const shortModel = shortSubagentModelId(entry.model?.identity);
				const modelTag = shortModel ? dim(` [${shortModel}]`) : "";
				const rawSummary = String(entry.description ?? entry.preview ?? "").replace(/\s+/g, " ").trim();
				const waitTag = entry.waiting && !rawSummary ? dim(" (waiting)") : "";
				const summary = rawSummary ? dim(`: ${rawSummary}`) : waitTag;
				rows.push(`${pad}${truncateFn(`${lead}${handle}${typeTag}${modelTag}${summary}`, innerWidth)}`);

				if (preview && entry.call && typeof entry.call.tool === "string" && entry.call.tool.trim()) {
					const call = entry.call;
					const callPrefix = `  ${nextGuides}${branch.children.length > 0 ? `${dim("│")} ` : ""}${dim(`${RESULT_BRANCH} `)}`;
					const statusMark = call.live
						? ""
						: call.error
							? `${theme.fg("error", "✘")} `
							: `${theme.fg("success", "✔")} `;
					const toolName = theme.fg(call.live ? "muted" : "dim", String(call.tool).trim());
					const detailText =
						typeof call.detail === "string" && call.detail.trim()
							? dim(`: ${call.detail.replace(/\s+/g, " ").trim()}`)
							: "";
					const elapsedMs = call.live && typeof call.startedAt === "number" ? Math.max(0, now - call.startedAt) : 0;
					const elapsedTag =
						elapsedMs > SUBAGENT_CALL_ELAPSED_MIN_MS
							? `${dim(" · ")}${theme.fg("warning", formatSubagentCallElapsed(elapsedMs))}`
							: "";
					const budget = Math.max(0, innerWidth - visWidthFn(callPrefix));
					const body = truncateFn(`${statusMark}${toolName}${detailText}${elapsedTag}`, budget);
					rows.push(`${pad}${callPrefix}${body}`);
				}

				hits.push({
					row: topRow,
					col: pad.length,
					width: innerWidth,
					height: rows.length - topRow,
					node: options.node,
					act: `subagents.focus=${id}`,
				});
			} else {
				rows.push(`${pad}${truncateFn(`${lead}${dim(`@${branch.label}`)}`, innerWidth)}`);
			}

			if (branch.children.length > 0) {
				walk(branch.children, nextGuides);
			}
		});
	};

	walk(forest, "");

	if (toggleMode) {
		const hiddenCount = Math.max(0, total - treeState.items);
		const label =
			toggleMode === "expand"
				? `… +${hiddenCount} more — expand`
				: "… show less";
		hits.push({
			row: rows.length,
			col: pad.length,
			width: innerWidth,
			height: 1,
			node: options.node,
			act: "subagents.toggle",
		});
		rows.push(`${pad}${truncateFn(`  ${dim("└─ ")}${dim(label)}`, innerWidth)}`);
	}

	return { rows, hits, hasLiveTimer: treeState.live };
}

export function indentAssistantProseRows(
	rows: readonly string[],
	markFirstRow: boolean,
	theme: { fg: (c: string, t: string) => string },
	stripEscapesFn: (s: string) => string,
): { rows: string[]; marked: boolean } {
	let marked = false;
	const out = rows.map((line) => {
		if (markFirstRow && !marked && stripEscapesFn(line).trim().length > 0) {
			marked = true;
			return `${theme.fg("text", REPLY_MARKER)} ${line}`;
		}
		return `  ${line}`;
	});
	return { rows: out, marked };
}

const PRESENTED_ROLES = [
	"omp.presented",
	"omp.notice.ttsr",
	"omp.notice.todo",
	"omp.advisor",
	"omp.skill",
	"omp.diagnostics.late",
	"omp.notice.async",
] as const;

export async function installClaudePainters(): Promise<boolean> {
	if (process.env.OMP_POLISH_PAINTERS === "0") return false;
	if ((globalThis as any)[PAINTERS_INSTALLED_KEY]) return true;

	try {
		void preloadOmpSyntaxHighlighter();
		const [paintMod, widthMod, ansiMod, mdMod, caMod, { signal }] = await Promise.all([
			import("@oh-my-pi/pi-tui/term/paint"),
			import("@oh-my-pi/pi-tui/text/width"),
			import("@oh-my-pi/pi-tui/text/ansi"),
			import("@oh-my-pi/pi-tui/text/markdown/index"),
			import("@oh-my-pi/pi-coding-agent").catch(() => undefined),
			import("@oh-my-pi/pi-tui"),
		]);
		if (isClaudePaintersInstalled()) return true;

		// The welcome card is painted before session_start hooks choose the
		// effective effort. Track only these two fields in its per-size cache.
		const welcomeModel = signal<string | undefined>(undefined);
		const welcomeEffort = signal<string | undefined>(undefined);

		// Patch InteractiveMode -> Shell.transcript spacing + capture live session for footer `auto` thinking display
		const InteractiveMode = (caMod as any)?.InteractiveMode;
		if (InteractiveMode?.prototype && !InteractiveMode.prototype[INTERACTIVE_MODE_PATCHED_KEY]) {
			const captureSession = (inst: any) => {
				keepAgentMessages(inst.eventController);
				if (inst?.shell?.host?.native && !(globalThis as any)[NATIVE_TSP_HOST_KEY]) {
					(globalThis as any)[NATIVE_TSP_HOST_KEY] = true;
					try { (globalThis as any)[FOOTER_SYNC_KEY]?.(); } catch {}
				}
				const sess = inst?.viewSession ?? inst?.session;
				if (sess && typeof sess === "object") {
					(globalThis as any)[ACTIVE_SESSION_KEY] = sess;
					welcomeModel.set(sess.model?.name || sess.model?.id);
					welcomeEffort.set(sess.thinkingLevel);
				}
			};
			for (const methodName of [
				"init",
				"renderInitialMessages",
				"rebuildChatFromMessages",
				"presentToolCall",
				"presentMessage",
				"setWorkingMessage",
				"syncComposerState",
				"updateEditorBorderColor",
			] as const) {
				const origMethod = InteractiveMode.prototype[methodName];
				if (typeof origMethod === "function") {
					InteractiveMode.prototype[methodName] = function (...args: any[]) {
						try {
							captureSession(this);
							patchTranscriptInstanceForClaudeSpacing(this?.shell?.transcript, this?.shell?.host);
						} catch {}
						return origMethod.apply(this, args);
					};
				}
			}
			const origCycle = InteractiveMode.prototype.cycleThinkingLevel;
			if (typeof origCycle === "function") {
				InteractiveMode.prototype.cycleThinkingLevel = function (...args: any[]) {
					try { captureSession(this); } catch {}
					const ret = origCycle.apply(this, args);
					try { (globalThis as any)[FOOTER_WAKE_KEY]?.(); } catch {}
					return ret;
				};
			}
			InteractiveMode.prototype[INTERACTIVE_MODE_PATCHED_KEY] = true;
		}

		const { definePainter, defineRolePainter, painterFor, roleOf, EMPTY_BLOCK } = paintMod;
		const { padTo, truncate, visibleWidth, wrap, replaceTabs } = widthMod as any;
		const { stripEscapes } = ansiMod as any;
		const { renderMarkdownFrame, takeExtensionLinks } = mdMod as any;

		if (typeof defineRolePainter !== "function" || typeof painterFor !== "function") return false;
		const safePainterFor = (probe: any) => {
			try {
				return painterFor(probe);
			} catch {
				return undefined;
			}
		};

		const styledSpans = (theme: any, spans: any): string => {
			if (!spans) return "";
			if (typeof spans === "string") return spans;
			if (!Array.isArray(spans)) return "";
			return spans
				.map((sp: any) => {
					if (typeof sp === "string") return sp;
					const t = String(sp?.t ?? "");
					return sp?.s ? theme.style(sp.s, t) : t;
				})
				.join("");
		};

		const insetPaintedBlock = (fn: ((n: any, c: any) => any) | undefined, node: any, cx: any) => {
			if (typeof fn !== "function") return EMPTY_BLOCK;
			const { pad, innerWidth: railWidth } = outerMargin(cx.width);
			if (!pad) return fn(node, cx);
			const subCx = Object.create(cx, { width: { value: railWidth, enumerable: true } });
			const base = fn(node, subCx);
			if (!base?.rows || base.rows.length === 0) return base ?? EMPTY_BLOCK;
			const shiftedHits = Array.isArray(base.hits)
				? base.hits.map((h: any) => ({ ...h, col: (h.col ?? 0) + pad.length }))
				: undefined;
			return {
				...base,
				rows: base.rows.map((r: string) => (r ? `${pad}${r}` : r)),
				...(shiftedHits ? { hits: shiftedHits } : {}),
			};
		};

		const paintChildRows = (node: any, cx: any): string[] => {
			const body = node?.children?.()?.[0];
			const spans = body?.kind === "text" ? (body.props?.()?.spans ?? []) : [];
			if (!Array.isArray(spans) || spans.length === 0) return [];
			const { pad, innerWidth: railWidth } = outerMargin(cx.width);
			const out: string[] = [];
			let cur: any[] = [];
			const flush = () => {
				out.push(`${pad}${truncate(`  ${styledSpans(cx.theme, cur)}`, railWidth)}`);
				cur = [];
			};
			for (const sp of spans) {
				if (sp?.t === "\n") flush();
				else cur.push(sp);
			}
			flush();
			return out;
		};

		// 0. Transcript & Tool-Activity Vertical Spacing -> Claude Code `marginTop: 1` (1 blank row between every non-empty block)
		const paintPanelChildRows = (cx: any, child: any): readonly string[] => {
			const cProps = child?.props?.() ?? {};
			const bare = (child?.kind === "text" || child?.kind === "md") && cProps.role === undefined;
			if (!bare) return cx.paint(child, cx.width)?.rows ?? [];
			return (cx.paint(child, Math.max(1, cx.width - 2))?.rows ?? []).map((row: string) => ` ${row}`);
		};
		const trimBlankEdgeRows = (rows: readonly string[]): readonly string[] => {
			let start = 0;
			let end = rows.length;
			while (start < end && stripEscapes(rows[start]!).trim() === "") start++;
			while (end > start && stripEscapes(rows[end - 1]!).trim() === "") end--;
			return rows.slice(start, end);
		};
		const paintClaudeSpacedColumn = (node: any, cx: any) => {
			if (cx.width <= 0) return EMPTY_BLOCK;
			const rows: string[] = [];
			for (const child of node?.children?.() ?? []) {
				const block = trimBlankEdgeRows(paintPanelChildRows(cx, child));
				if (block.length === 0) continue;
				if (rows.length > 0) rows.push("");
				rows.push(...block);
			}
			return rows.length > 0 ? { rows } : EMPTY_BLOCK;
		};
		defineRolePainter("col", "omp.transcript", paintClaudeSpacedColumn);
		defineRolePainter("col", "omp.activity", paintClaudeSpacedColumn);

		// 0a-2. Background job / daemon status rows (`omp.status-block`) -> Aligned 1-col outer rail ` ●` dot
		defineRolePainter("col", "omp.status-block", (node: any, cx: any) => {
			if (cx.width <= 0) return EMPTY_BLOCK;
			const statusList: readonly any[] = node?.props?.()?.term?.rows ?? [];
			if (!Array.isArray(statusList) || statusList.length === 0) return EMPTY_BLOCK;
			const { pad, innerWidth: railWidth } = outerMargin(cx.width);
			const out: string[] = [];
			for (const row of statusList) {
				const parts = (row?.parts ?? []).flatMap((part: any) =>
					part && part.text !== "" ? [part.color ? cx.theme.fg(part.color, part.text) : String(part.text)] : [],
				);
				if (parts.length === 0) continue;
				const explicitIndent = typeof row?.indent === "number" && row.indent > 0 ? Math.max(2, row.indent - 1) : 0;
				const lead = " ".repeat(explicitIndent);
				const cont = " ".repeat(explicitIndent > 0 ? explicitIndent : 2);
				const lines = wrap(replaceTabs(parts.join(" ")), Math.max(1, railWidth - Math.max(lead.length, cont.length)));
				lines.forEach((ln: string, idx: number) => {
					out.push(`${pad}${idx === 0 ? lead : cont}${ln}`);
				});
			}
			return out.length > 0 ? { rows: out } : EMPTY_BLOCK;
		});

		// 0b. Docked Todo HUD -> Genuine Claude Code flat checklist (`N tasks (...)` + `✔` / `◼` / `◻`, no `TODO` spine tree)
		defineRolePainter("col", "omp.hud.todo", (node: any, cx: any) => {
			if (cx.width <= 0) return EMPTY_BLOCK;
			const model = node?.props?.()?.term?.todo;
			const view = model?.window?.();
			if (!model || !view || model.compact?.()) return EMPTY_BLOCK;
			const rows = buildClaudeTodoHudRows(view, Boolean(model.expanded?.()), cx.width, cx.theme, wrap, replaceTabs);
			return rows.length > 0 ? { rows } : EMPTY_BLOCK;
		});

		// 0c. Docked Subagents HUD -> Genuine Claude Code SpinnerTree (`┌─ team-lead` cyan + multi-color `@Name` + dim description)
		defineRolePainter("col", "omp.hud.subagents", (node: any, cx: any) => {
			if (cx.width <= 0) return EMPTY_BLOCK;
			const model = node?.props?.()?.term?.subagents;
			const entries = model?.entries?.() ?? [];
			if (!model || !Array.isArray(entries) || entries.length === 0) return EMPTY_BLOCK;
			const livePreview = Boolean(model.livePreview?.());
			const needsClock =
				livePreview &&
				entries.some((e: any) => e?.call?.live && typeof e.call.startedAt === "number");
			const nowMs = needsClock && typeof cx.now === "function" ? cx.now() : Date.now();
			const built = buildClaudeSubagentsHudRows(
				entries,
				{
					expanded: Boolean(model.expanded?.()),
					livePreview,
					hubKey: typeof model.hubKey === "function" ? model.hubKey() : undefined,
					nowMs,
					node,
				},
				cx.width,
				cx.theme,
				truncate,
				visibleWidth,
			);
			return built.rows.length > 0
				? { rows: built.rows, ...(built.hits.length > 0 ? { hits: built.hits } : {}) }
				: EMPTY_BLOCK;
		});

		// 1. Welcome Card -> Claude Code 3-line Coral Clawd Crab
		if (process.env.OMP_POLISH_LOGO !== "omp") {
			defineRolePainter("card", "omp.welcome", (node: any, cx: any) => {
				if (process.env.OMP_POLISH_LOGO === "off" || cx.width <= 0) return EMPTY_BLOCK;
				const look = node?.props?.()?.term ?? {};
				const rows = buildClaudeWelcomeRows(String(look.version ?? ""), cx.width, cx.theme, truncate, process.cwd(), {
					model: { name: welcomeModel() }, thinkingLevel: welcomeEffort(),
				});
				return rows.length > 0 ? { rows } : EMPTY_BLOCK;
			});
		}

		// 2. One prompt band, aligned with the composer and assistant gutter.
		const origUser = safePainterFor({ kind: "card", props: () => ({ role: "omp.user" }) } as any);
		defineRolePainter("card", "omp.user", (node: any, cx: any) => {
			if (cx.width <= 0) return EMPTY_BLOCK;
			const prompt = node?.children?.()?.find((c: any) => c.kind === "md");
			if (!prompt) return insetPaintedBlock(origUser, node, cx);
			const pProps = prompt.props?.() ?? {};
			const pTerm = pProps.term ?? {};
			const uTerm = node?.props?.()?.term ?? {};
			const rawText = String(pProps.text ?? "");
			if (!rawText.trim()) return EMPTY_BLOCK;

			const theme = cx.theme;
			const { innerWidth: cardWidth } = outerMargin(cx.width);
			const textWidth = cardWidth > 2 ? cardWidth - 2 : cardWidth;
			const textColorTheme = theme.has("userMessageText")
				? theme
				: Object.create(theme, {
						fg: {
							value: (c: string, t: string) => (c === "userMessageText" ? theme.fgResolved(c, t) : theme.fg(c, t)),
						},
						style: {
							value: (toks: string, t: string) =>
								toks?.includes("userMessageText") ? theme.fgResolved("userMessageText", t) : theme.style(toks, t),
						},
				  });

			const mdRows: readonly string[] = renderMarkdownFrame(rawText, textWidth, {
				theme: textColorTheme,
				paddingX: 0,
				paddingY: 0,
				textStyle: pTerm.synthetic ? "dim" : "userMessageText",
				hyperlinks: cx.hyperlinks,
			}).rows;
			if (mdRows.length === 0) return EMPTY_BLOCK;

			const built = buildClaudeUserRows(mdRows, cx.width, theme, {
				steered: Boolean(uTerm.steered),
				reaction: uTerm.reaction ? String(uTerm.reaction) : undefined,
				padToFn: padTo,
				visWidthFn: visibleWidth,
			});
			if (built.rows.length === 0) return EMPTY_BLOCK;
			if (cx.height === 1) return { rows: [built.rows[built.firstContentRow]!] };

			const rows = built.rows;
			const strip = cx.images && node?.children?.()?.find((c: any) => roleOf(c) === "omp.user.images");
			for (const image of strip ? strip.children() : []) {
				rows.push("", ...cx.paint(image, built.cardWidth).rows.map((r: string) => `${built.outerPad}${r}`));
			}

			return uTerm.zones
				? {
						rows,
						historyMark: {
							key: uTerm.zoneKey ?? node,
							row: built.firstContentRow,
							before: ZONE_START,
							after: ZONE_CLOSE,
						},
				  }
				: { rows };
		});

		// 3. Assistant Reply & Live-Scrolling Wrapped Thinking Preview (1-col outer rail + 2-col ● hanging indent)
		const origAssistant = safePainterFor({ kind: "col", props: () => ({ role: "omp.assistant" }) } as any);
		const paintClaudeAssistant = (node: any, cx: any) => {
			if (cx.width <= 0) return EMPTY_BLOCK;
			const theme = cx.theme;
			const rows: string[] = [];
			const hits: any[] = [];
			let stable = 0;
			let rendered = false;
			let markedReplyDot = false;
			let afterFigure = false;
			let deferredAt = Number.POSITIVE_INFINITY;
			const { pad, innerWidth: railWidth } = outerMargin(cx.width);
			const innerWidth = Math.max(1, railWidth - 2);
			const thinkingMode = getActiveThinkingMode();

			const pushStreamed = (frameRows: readonly string[], frameStable: number, streaming: boolean) => {
				if (streaming) stable = rows.length + frameStable;
				rows.push(...frameRows);
			};

			for (const child of node?.children?.() ?? []) {
				const cProps = child?.props?.() ?? {};
				const role = String(cProps.role ?? "");
				const cTerm = cProps.term ?? {};

				if (child.kind === "section" && role.startsWith("omp.thinking")) {
					const body = child.children?.()?.find((c: any) => c.kind === "md");
					if (!body) continue;
					const bProps = body.props?.() ?? {};
					const bTerm = bProps.term ?? {};
					const isStreaming = bProps.stream === true;
					// Keep live-streaming thinking in the rolling 1/3-line preview window so it never dumps 30 lines
					// and then collapses (which also punches a blank void in OMP's inline viewport).
					const collapsed = cProps.collapsed !== false || isStreaming;
					if (collapsed && thinkingMode === "off") continue;

					const rawThought = String(bTerm.source ?? bProps.text ?? "").trim();
					if (!rawThought) continue;

					const frame = renderMarkdownFrame(rawThought, innerWidth, {
						theme,
						paddingX: 0,
						textStyle: "thinkingText em",
						stream: bProps.stream === true,
						hyperlinks: false,
					});
					let thoughtRows: string[] = frame.rows;
					if (collapsed) {
						const nonBlank = thoughtRows.filter((r: string) => stripEscapes(r).trim().length > 0);
						const limit = thinkingMode === "single" ? 1 : 3;
						thoughtRows = nonBlank.slice(-limit);
					}
					if (thoughtRows.length > 0) {
						const indented = thoughtRows.map((r: string) => `${pad}  ${r}`);
						pushStreamed(indented, collapsed ? 0 : frame.stable, bProps.stream === true);
						rendered = true;
						if (cTerm.spaceAfter) rows.push("");
					}
				} else if (child.kind === "md") {
					let rawProse = String(cTerm.source ?? cProps.text ?? "");
					if (rawProse.startsWith(IMPLICIT_TOPIC_PREFIX)) {
						const topicSummary = rawProse.slice(IMPLICIT_TOPIC_PREFIX.length).trim();
						if (!topicSummary) continue;
						if (afterFigure) rows.push("");
						afterFigure = false;
						const topicRows = buildClaudeTopicRows([{ title: "", summary: topicSummary }], theme, cx.width, {
							wrapFn: wrap,
							padToFn: padTo,
							visWidthFn: visibleWidth,
						});
						if (topicRows.length > 0) {
							pushStreamed(topicRows, 0, cProps.stream === true);
							rendered = true;
						}
						continue;
					}
					rawProse = rawProse.replace(/^●(?: |\n\n)/, "");
					if (!rawProse.trim()) continue;

					if (afterFigure) rows.push("");
					afterFigure = false;
					if (cTerm.deferFigures) deferredAt = Math.min(deferredAt, rows.length);

					const frame = renderMarkdownFrame(rawProse, innerWidth, {
						theme,
						paddingX: 0,
						codeIndent: 0,
						textStyle: theme.has("assistantMessageText") ? "assistantMessageText" : undefined,
						stream: cProps.stream === true,
						hyperlinks: cx.hyperlinks,
					});
					if (frame.rows.length === 0) continue;

					const cleanedRows: string[] = frame.rows.map((line: string, rowIdx: number) => {
						const taken = typeof takeExtensionLinks === "function" ? takeExtensionLinks(line) : { row: line, links: [] };
						for (const link of taken.links ?? []) {
							hits.push({
								row: rows.length + rowIdx,
								col: link.start + 2 + pad.length,
								width: link.end - link.start,
								height: 1,
								node: child,
								item: link.href,
							});
						}
						return taken.row;
					});

					const { rows: indented, marked } = indentAssistantProseRows(
						cleanedRows,
						!markedReplyDot,
						theme,
						stripEscapes,
					);
					if (marked) markedReplyDot = true;
					pushStreamed(indented.map((r) => `${pad}${r}`), frame.stable, cProps.stream === true);
					rendered = true;
				} else if (role === "omp.turn.usage" && process.env.OMP_POLISH_TURN_USAGE !== "1") {
					const label = child.children().find((part: { key(): string }) => part.key() === "text");
					const elapsed = String(label?.props().text ?? "").match(/^((?:\d+h\s*)?(?:\d+m\s*)?\d+(?:\.\d+)?s)\b/);
					if (elapsed && rendered && process.env.OMP_POLISH_TURN_USAGE !== "0") {
						rows.push("", `${pad}${truncate(theme.fg("dim", `✻ Worked for ${elapsed[1]}`), railWidth)}`);
					}
				} else if (role === "omp.figure.chart.pending") {
					deferredAt = Math.min(deferredAt, rows.length);
					afterFigure = rendered;
				} else if (
					role === "omp.embed" ||
					role === "omp.figure.svg" ||
					role === "omp.figure.code" ||
					role === "omp.figure.chart"
				) {
					const fig = cx.paint(child, innerWidth);
					if (fig.rows.length > 0) {
						if (rendered) rows.push("");
						rows.push(...fig.rows.map((r: string) => `${pad}  ${r}`));
						rendered = true;
						afterFigure = true;
					}
				} else if (role === "omp.error" && !cTerm.hidden) {
					const msg = String(cTerm.preview ?? "Unknown error");
					if (rows.length > 0) rows.push("");
					const errLines = wrap(theme.fg("error", `Error: ${replaceTabs(msg).trim()}`), innerWidth);
					rows.push(...errLines.map((r: string) => `${pad}  ${r}`));
					rendered = true;
				} else if (role === "omp.assistant.abort") {
					const text = (cProps.spans ?? []).map((s: any) => s?.t ?? "").join("");
					if (text) {
						if (rows.length > 0) rows.push("");
						rows.push(...wrap(theme.fg("error", text), innerWidth).map((r: string) => `${pad}  ${r}`));
					}
				} else if (role === "omp.assistant.request") {
					const reqRows = buildAssistantRequestRows(cTerm, theme, cx.width, { wrapFn: wrap });
					if (reqRows.length > 0) {
						if (rows.length > 0) rows.push("");
						rows.push(...reqRows);
						rendered = true;
					}
				} else if (role === "omp.assistant.recovered") {
					const note = String(cTerm.note ?? "");
					if (note) {
						if (rows.length > 0) rows.push("");
						rows.push(...wrap(theme.fg("dim", note), innerWidth).map((r: string) => `${pad}  ${r}`));
					}
				} else if (typeof origAssistant === "function") {
					// Fallback for rare sub-blocks (e.g. inline images, request lines, markers)
					const painted = cx.paint(child, innerWidth);
					if (painted.rows.length > 0) {
						rows.push(...painted.rows.map((r: string) => `${pad}  ${r}`));
						rendered = true;
					}
				}
			}

			stable = Math.min(stable, deferredAt);
			return { rows, ...(stable > 0 ? { stable } : {}), ...(hits.length > 0 ? { hits } : {}) };
		};

		defineRolePainter("col", "omp.assistant", paintClaudeAssistant);
		defineRolePainter("col", "omp.assistant.rewound", paintClaudeAssistant);

		// 4. Working Status Row -> Coral Starburst ✻ Verb… (Xs · ↓ Nk tokens) at column 0
		const origWorking = safePainterFor({ kind: "row", props: () => ({ role: "omp.working" }) } as any);
		defineRolePainter("row", "omp.working", (node: any, cx: any) => {
			if (cx.width <= 0) return EMPTY_BLOCK;
			const term = node?.props?.()?.term;
			if (!term) return typeof origWorking === "function" ? origWorking(node, cx) : EMPTY_BLOCK;
			const now = cx.now(false);
			const frameIdx = cx.reduceMotion ? 4 : Math.floor(now / CLAUDE_SPINNER_MS) % CLAUDE_SPINNER_FRAMES.length;
			const glyph = CLAUDE_SPINNER_FRAMES[frameIdx] ?? "✻";
			const state = (globalThis as any)[WORKING_STATE_KEY] as WorkingStateSnapshot | undefined;

			if (term.look === "working" && state?.active) {
				const secs = Math.max(0, Math.floor((Date.now() - state.startedAt) / 1000));
				const line = buildClaudeWorkingRow(
					glyph,
					state.getLabel(),
					secs,
					state.getTokens(),
					cx.width,
					cx.theme,
					truncate,
				);
				return { rows: ["", line] };
			}

			const msgText =
				typeof term.message === "function" ? String(term.message(now, (k: string) => k) ?? "") : "Working…";
			const line = buildClaudeWorkingRow(glyph, msgText, undefined, 0, cx.width, cx.theme, truncate);
			return { rows: ["", line] };
		});

		// 5a. Left-Aligned Editor & Input Placeholder (moves right-aligned "⇧⇥ to change thinking effort" right beside "❯ |")
		if (typeof definePainter === "function" && process.env.OMP_POLISH_LEFT_PLACEHOLDER !== "0") {
			for (const kind of ["editor", "input"] as const) {
				const origField = safePainterFor({ kind, props: () => ({}) } as any);
				if (typeof origField === "function") {
					definePainter(kind, (node: any, cx: any) => {
						const rawProps = node?.props?.() ?? {};
						const rawTerm = rawProps.term ?? {};
						const text = String(rawProps.text ?? "");
						const ph = text === "" ? (rawTerm.placeholder !== undefined ? rawTerm.placeholder : rawProps.placeholder) : undefined;
						const hasPh = ph !== undefined && ph !== null && ph !== "" && !(Array.isArray(ph) && ph.length === 0);
						if (!hasPh || rawProps.ghost) {
							return origField(node, cx);
						}
						const proxyNode = Object.create(node, {
							props: {
								value: () => ({ ...rawProps, placeholder: undefined, term: { ...rawTerm, placeholder: "" } }),
							},
						});
						const base = origField(proxyNode, cx);
						if (!base?.rows || base.rows.length === 0) return base;
						const firstRow = base.rows[0] ?? "";
						const used = visibleWidth(firstRow);
						const avail = Math.max(0, cx.width - used);
						if (avail <= 2) return base;
						const styledPh = typeof ph === "string" ? cx.theme.style("dim", ph) : styledSpans(cx.theme, ph);
						if (!styledPh) return base;
						const nextRows = [...base.rows];
						nextRows[0] = `${firstRow}${truncate(styledPh, avail)}`;
						return { ...base, rows: nextRows };
					});
				}
			}
		}

		// 5b. Composer Border Color Normalization -> #888888 normal rules, #fd5db1 pink in ! bash mode + wake footer on Shift+Tab
		const origComposer = safePainterFor({ kind: "col", props: () => ({ role: "omp.editor" }) } as any);
		if (typeof origComposer === "function") {
			const paintClaudeComposer = (node: any, cx: any) => {
				try { (globalThis as any)[FOOTER_WAKE_KEY]?.(); } catch {}
				const rawProps = node?.props?.() ?? {};
				const term = rawProps.term ?? {};
				const modeBorder =
					term.border === "bashMode"
						? "bashMode"
						: term.border === "pythonMode"
							? "pythonMode"
							: "border";
				if (term.border === modeBorder) return origComposer(node, cx);
				const proxyNode = Object.create(node, {
					props: {
						value: () => ({ ...rawProps, term: { ...term, border: modeBorder } }),
					},
				});
				return origComposer(proxyNode, cx);
			};
			defineRolePainter("col", "omp.editor", paintClaudeComposer);
			defineRolePainter("col", "omp.editor", paintClaudeComposer, { prefix: true });
		}

		// 5c. Wake footer whenever HUD status notice, status-line panel, or role track repaints (e.g. async /model <id> or Ctrl+P switch)
		for (const [kind, role] of [
			["row", "omp.hud.activity"],
			["col", "omp.status.panel"],
			["status", "omp.status"],
			["row", "omp.track"],
		] as const) {
			const origHudPainter = safePainterFor({ kind, props: () => ({ role }) } as any);
			if (typeof origHudPainter === "function") {
				defineRolePainter(kind, role, (node: any, cx: any) => {
					try { (globalThis as any)[FOOTER_WAKE_KEY]?.(); } catch {}
					return origHudPainter(node, cx);
				});
			}
		}

		// 6. Tool Blocks & Presented Rows -> Claude Code Status ● + ⎿ + Inline Shiki/Word Diffs + ▎ update_topic
		const statusDot = (theme: any, status?: string, running?: boolean): string => {
			if (status === "error") return theme.fg("error", REPLY_MARKER);
			if (status === "cancelled") return theme.fg("muted", REPLY_MARKER);
			if (running || status === "running" || status === "pending") return theme.fg("accent", REPLY_MARKER);
			return theme.fg("success", REPLY_MARKER);
		};

		const renderTopicBars = (topics: ReadonlyArray<{ title: string; summary: string }>, theme: any, width: number): string[] =>
			buildClaudeTopicRows(topics, theme, width, {
				wrapFn: wrap,
				padToFn: padTo,
				visWidthFn: visibleWidth,
			});

		const origToolBlock = safePainterFor({ kind: "tool", props: () => ({ role: "omp.tool.bash" }) } as any);
		defineRolePainter(
			"tool",
			"omp.tool",
			(node: any, cx: any) => {
				if (cx.width <= 0) return EMPTY_BLOCK;
				const props = node?.props?.() ?? {};
				if (props.hidden) return EMPTY_BLOCK;
				const theme = cx.theme;
				const term = props.term ?? {};
				const expanded = props.collapsed === undefined ? term.expanded === true : !props.collapsed;
				const running = term.running === true || props.status === "running" || props.status === "pending";
				const callId = String(node?.key?.() ?? "");
				const { pad, innerWidth: railWidth } = outerMargin(cx.width);

				// A. update_topic -> frameless Claude accent left rail `▎ <summary>` (never ● dot!)
				if (props.name === "update_topic") {
					const topicStore = (globalThis as any)[TOPIC_ENTRIES_KEY] as Map<string, { title: string; summary: string }> | undefined;
					let recordedTopic = callId ? topicStore?.get(callId) : undefined;
					if (!recordedTopic && topicStore && callId) {
						for (const [id, rec] of topicStore) {
							if (callId.endsWith(id) || id.endsWith(callId)) { recordedTopic = rec; break; }
						}
					}
					const args = (term.args ?? {}) as any;
					const title = recordedTopic?.title ?? (typeof args?.title === "string" ? args.title.trim() : "");
					let summary = recordedTopic?.summary ?? (typeof args?.summary === "string" ? args.summary.trim() : "");
					if (!title && !summary) {
						const fallbackText = stripEscapes(
							styledSpans(theme, props.target) ||
							String(term.activity?.label ?? "") ||
							styledSpans(theme, props.title)
						).trim();
						summary = fallbackText;
					}
					if (title || summary) {
						return { rows: renderTopicBars([{ title, summary }], theme, cx.width) };
					}
					return EMPTY_BLOCK;
				}

				// Native URL cards carry delivery receipts, failures and expansion state, not a file diff.
				if (props.name === "write" && (term.look === "write-card" || isControlWrite(term.args))) {
					return insetPaintedBlock(origToolBlock, node, cx);
				}

				// B. Edit / Write -> Claude Code `● Update <path>` / `● Write <path>` + `⎿ stats` + Shiki word-diff bands
				if (props.name === "edit" || props.name === "write") {
					const store = (globalThis as any)[FILE_DIFF_STORE_KEY] as Map<string, RecordedFileMutation> | undefined;
					const args = (term.args ?? {}) as any;
					const argPath = extractMutationPathFromArgs(args, term.result?.details);
					let recorded = callId ? store?.get(callId) : undefined;
					if (!recorded && store && callId) {
						for (const [id, rec] of store) {
							if (callId.endsWith(id) || id.endsWith(callId)) {
								recorded = rec;
								break;
							}
						}
					}
					if (!recorded && store && argPath) {
						const shortArg = shortPathFrom(argPath);
						for (const rec of [...store.values()].reverse()) {
							if (rec.toolName === props.name && (rec.shortPath === shortArg || rec.path === argPath)) {
								recorded = rec;
								break;
							}
						}
					}
					const rawPath = (recorded?.path && recorded.path !== "?" ? recorded.path : "") || argPath;
					const displayPath = (recorded?.shortPath && recorded.shortPath !== "?" ? recorded.shortPath : "") || (rawPath ? shortPathFrom(rawPath) : "");
					const verb = props.name === "write" ? "Write" : "Update";
					const dot = statusDot(theme, recorded?.isError ? "error" : props.status, running);
					const head = `${pad}${truncate(
						`${dot} ${theme.fg("toolTitle", `${BOLD_ON}${verb}${BOLD_OFF}${displayPath ? `(${displayPath})` : ""}`)}`,
						railWidth,
					)}`;

					if (props.status === "error" || recorded?.isError) {
						const errMsg = recorded?.errorLine ?? "Tool failed";
						return { rows: [head, `${pad}${truncate(theme.fg("error", `  ${RESULT_BRANCH} ${errMsg}`), railWidth)}`] };
					}

					const diff =
						extractHunksFromDiffChild(node) ??
						recorded?.diff ??
						extractMutationDiffFromArgs(props.name, args);

					if (!diff || diff.lines.length === 0) {
						const sub = running
							? props.name === "write"
								? `  ${RESULT_BRANCH} Writing…`
								: `  ${RESULT_BRANCH} Editing…`
							: props.name === "write"
								? `  ${RESULT_BRANCH} Wrote file`
								: `  ${RESULT_BRANCH} Updated file`;
						return { rows: [head, `${pad}${truncate(theme.fg("dim", sub), railWidth)}`] };
					}

					const stats =
						props.name === "write"
							? `Wrote ${lineCountLabel(diff.added)}`
							: `Added ${lineCountLabel(diff.added)}, removed ${lineCountLabel(diff.removed)}`;
					const diffRows = renderClaudeDiffRows(
						diff.lines,
						cx.width,
						theme,
						rawPath,
						expanded ? undefined : DIFF_PREVIEW_LINES,
					);
					return {
						rows: [head, `${pad}${truncate(theme.fg("dim", `  ${RESULT_BRANCH} ${stats}`), railWidth)}`, ...diffRows],
					};
				}

				// C. Read-Group (`omp.tool.group` / `term.look === "read-group"`) when collapsed
				if (term.look === "read-group" && !expanded) {
					if (term.presented) {
						const p = term.presented;
						const dot = statusDot(theme, p.status, p.status === "running" || p.status === "pending");
						const label =
							p.label !== undefined
								? styledSpans(theme, p.label)
								: `${theme.fg("toolTitle", "Read")}${p.path ? ` ${p.path}` : ""}`;
						const childLines = Array.isArray(p.rows) && p.rows.length > 0
							? p.rows
									.filter((sp: any) => sp?.t !== "\n")
									.map((sp: any) => `${pad}${truncate(`  ${styledSpans(theme, [sp])}`, railWidth)}`)
							: [];
						return { rows: [`${pad}${truncate(`${dot} ${label}`, railWidth)}`, ...childLines] };
					}
					const count = Number(term.count ?? 0);
					const tree = Array.isArray(term.tree) ? term.tree : [];
					const single = term.single;
					const anyErr = single?.status === "error" || tree.some((r: any) => r?.status === "error");
					const anyRun =
						single?.status === "running" ||
						single?.status === "pending" ||
						tree.some((r: any) => r?.status === "running" || r?.status === "pending");
					const dot = statusDot(theme, anyErr ? "error" : "success", anyRun);
					if (count <= 1 && single?.path) {
						const p = shortPathFrom(single.path);
						const tail = anyRun ? "" : theme.fg("dim", "  (ctrl+o expand)");
						return {
							rows: [`${pad}${truncate(`${dot} ${theme.fg("toolTitle", `Read ${p}`)}${tail}`, railWidth)}`],
						};
					}
					if (anyRun) {
						const active = [...tree].reverse().find((r: any) => r?.status === "running" || r?.status === "pending") ?? tree.at(-1);
						const head = `${pad}${truncate(`${dot} ${theme.fg("toolTitle", `Reading ${count} files…`)}`, railWidth)}`;
						const sub = active?.path
							? [`${pad}${truncate(theme.fg("dim", `  ${RESULT_BRANCH} Read ${shortPathFrom(active.path)}`), railWidth)}`]
							: [];
						return { rows: [head, ...sub] };
					}
					const label = count > 1 ? `Read ${count} files` : "Read";
					return {
						rows: [`${pad}${truncate(`${dot} ${theme.fg("toolTitle", label)}${theme.fg("dim", "  (ctrl+o expand)")}`, railWidth)}`],
					};
				}

				// D. All Extension-Presented Compact Tool Rows -> Status-Colored ● + ⎿
				if (term.compact && !expanded) {
					const dot = statusDot(theme, props.status, running);
					const withLabel = term.compact === "label";
					const shown = withLabel
						? styledSpans(theme, props.target)
						: theme.fg("toolTitle", String(term.activity?.label ?? styledSpans(theme, props.title)));
					const topicMap = (globalThis as any)[CODEMODE_TOPICS_KEY] as
						| Map<string, Array<{ title: string; summary: string }>>
						| undefined;
					const nestedTopics = props.name === "codemode" && callId ? (topicMap?.get(callId) ?? []) : [];
					const prefixRows =
						nestedTopics.length > 0 ? [...renderTopicBars(nestedTopics, theme, cx.width), ""] : [];
					const rows = [...prefixRows, `${pad}${truncate(`${dot} ${shown}`, railWidth)}`];
					if (withLabel) rows.push(...paintChildRows(node, cx));
					return {
						rows: cx.height === undefined ? rows : rows.slice(0, Math.max(0, cx.height)),
					};
				}

				return insetPaintedBlock(origToolBlock, node, cx);
			},
			{ prefix: true },
		);

		// The host has already cleaned the sender and masked the Markdown body.
		// Wrap by terminal cells before applying the preview limit, including long CJK lines.
		const paintMessage: Painter = (node, cx) => {
			if (cx.width <= 0) return EMPTY_BLOCK;
			const { pad, innerWidth } = outerMargin(cx.width);
			const { head, term } = node.props() as { head?: readonly { t: string }[]; term?: { expanded?: boolean } };
			const title = head?.map(span => span.t).join("") ?? "";
			const rows = [`${pad}${truncate(cx.theme.fg("accent", `${REPLY_MARKER} ${title}`), innerWidth)}`];
			const md = node.children().find(child => child.kind === "md");
			const body = md?.props();
			if (body && "text" in body && typeof body.text === "string" && body.text) {
				const text = body.text;
				const lines: string[] = wrap(replaceTabs(text), Math.max(1, innerWidth - 4));
				const shown = term?.expanded ? lines.length : Math.min(3, lines.length);
				for (let i = 0; i < shown; i++) {
					const prefix = i === 0 ? `  ${cx.theme.fg("dim", RESULT_BRANCH)} ` : "    ";
					rows.push(`${pad}${truncate(`${prefix}${lines[i]}`, innerWidth)}`);
				}
				if (shown < lines.length) rows.push(`${pad}${truncate(cx.theme.fg("dim", `    … +${lines.length - shown} more (ctrl+o to expand)`), innerWidth)}`);
			}
			return { rows: cx.height === undefined ? rows : rows.slice(0, cx.height) };
		};
		defineRolePainter("card", "omp.irc", paintMessage, { prefix: true });

		// Interactive ! / $ runs are distinct from model tool calls. Leave images
		// to the native painter so their protocol and linked placeholders survive.
		for (const role of ["omp.bash", "omp.eval"]) {
			const native = safePainterFor({ kind: "tool", props: () => ({ role }) });
			const paintRun: Painter = (node, cx) => {
				if (cx.width <= 0) return EMPTY_BLOCK;
				const { command, collapsed, term, status, exit } = node.props() as {
					command?: string; collapsed?: boolean; status?: string; exit?: number;
					term?: { look: string; color: string; lines: string[]; images: string[]; notices: { color: string; text: string }[] };
				};
				if (term?.look !== "exec-run" || term.images.length || cx.width < 8) return insetPaintedBlock(native, node, cx);
				const { pad, innerWidth } = outerMargin(cx.width);
				const marker = role === "omp.bash" ? "!" : "$";
				const prompt = term.color === "dim" ? marker.repeat(2) : marker;
				const light = isLightOmpTheme(cx.theme);
				const bg = light ? "\x1b[48;2;250;235;245m" : "\x1b[48;2;65;60;65m";
				const fg = light ? "\x1b[38;2;31;35;40m" : "\x1b[38;2;255;255;255m";
				const input: string[] = wrap(replaceTabs(command ?? ""), innerWidth - prompt.length - 1);
				const rows = input.map((line, i) => {
					const lead = i === 0 ? cx.theme.fg(term.color, prompt) : " ".repeat(prompt.length);
					return pad + paintSolidBand(padTo(`${lead} ${line}`, innerWidth), bg, fg);
				});
				const output: string[] = [];
				for (const line of term.lines) {
					const parts = wrap(replaceTabs(line), innerWidth - 4);
					if (parts.length) output.push(...parts);
					else output.push("");
				}
				const hidden = collapsed === false ? 0 : Math.max(0, output.length - 20);
				const branch = `  ${cx.theme.fg("dim", RESULT_BRANCH)} `;
				for (let i = hidden; i < output.length; i++) rows.push(`${pad}${i === hidden ? branch : "    "}${output[i]}`);
				const note = (color: string, text: string) => {
					for (const line of wrap(cx.theme.fg(color, text), innerWidth - 4)) rows.push(`${pad}${branch}${line}`);
				};
				if (hidden) note("dim", `… ${hidden} more lines (ctrl+o to expand)`);
				for (const notice of term.notices) note(notice.color, notice.text);
				if (status === "running") note("dim", "Running… (esc to cancel)");
				else if (status === "cancelled") note("warning", "Cancelled");
				else if (status === "error") note("error", exit == null ? "Failed" : `Exit code ${exit}`);
				return { rows: cx.height === undefined ? rows : rows.slice(0, cx.height) };
			};
			defineRolePainter("tool", role, paintRun);
		}

		// Presented events use the same status dot as calls.
		for (const role of PRESENTED_ROLES) {
			const origPres = safePainterFor({ kind: "tool", props: () => ({ role }) } as any);
			defineRolePainter("tool", role, (node: any, cx: any) => {
				if (cx.width <= 0) return EMPTY_BLOCK;
				const props = node?.props?.() ?? {};
				const theme = cx.theme;
				const summary = props.term?.summary
					? styledSpans(theme, props.term.summary)
					: styledSpans(theme, props.target);
				if (!summary && typeof origPres === "function") return insetPaintedBlock(origPres, node, cx);
				const isErr = props.status === "error" || (props.exit !== undefined && props.exit !== null && props.exit !== 0);
				const { pad, innerWidth: railWidth } = outerMargin(cx.width);

				const dot =
					isErr
						? theme.fg("error", REPLY_MARKER)
						: props.name === "bash"
							? theme.fg("bashMode", REPLY_MARKER)
							: theme.fg("success", REPLY_MARKER);
				const rows = [`${pad}${truncate(`${dot} ${summary}`, railWidth)}`];
				if (props.preview !== "none") rows.push(...paintChildRows(node, cx));
				return { rows: cx.height === undefined ? rows : rows.slice(0, Math.max(0, cx.height)) };
			});
		}

		(globalThis as any)[PAINTERS_INSTALLED_KEY] = true;
		return true;
	} catch {
		return false;
	}
}
