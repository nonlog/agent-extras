export const DIFF_PREVIEW_LINES = 16;
const BG_RESET = "\x1b[49m";
const FG_RESET = "\x1b[39m";
const ANSI_RE = /\x1b\[[0-9;]*m/g;

function visibleWidth(text: string): number {
	if (typeof Bun !== "undefined" && typeof Bun.stringWidth === "function") {
		return Bun.stringWidth(text);
	}
	return text.replace(ANSI_RE, "").length;
}

function truncateAnsi(text: string, maxCols: number): string {
	if (maxCols <= 0) return "";
	if (visibleWidth(text) <= maxCols) return text;
	let out = "";
	let cols = 0;
	let hasAnsi = false;
	let i = 0;
	while (i < text.length) {
		ANSI_RE.lastIndex = i;
		const esc = ANSI_RE.exec(text);
		if (esc && esc.index === i) {
			out += esc[0];
			hasAnsi = true;
			i += esc[0].length;
			continue;
		}
		const cp = text.codePointAt(i)!;
		const ch = String.fromCodePoint(cp);
		const w = visibleWidth(ch);
		if (cols + w > Math.max(0, maxCols - 1)) break;
		out += ch;
		cols += w;
		i += ch.length;
	}
	return `${out}${hasAnsi ? FG_RESET : ""}…`;
}

export const DIFF_PALETTES = {
	dark: {
		baseFg: "\x1b[38;2;236;240;245m",
		addedBg: "\x1b[48;2;34;92;43m",
		removedBg: "\x1b[48;2;122;41;54m",
		addedWordBg: "\x1b[48;2;56;166;96m",
		removedWordBg: "\x1b[48;2;179;89;107m",
		addedGutter: "\x1b[38;2;120;200;120m",
		removedGutter: "\x1b[38;2;230;120;120m",
	},
	light: {
		baseFg: "\x1b[38;2;31;35;40m",
		addedBg: "\x1b[48;2;230;255;236m",
		removedBg: "\x1b[48;2;255;235;233m",
		addedWordBg: "\x1b[48;2;171;242;188m",
		removedWordBg: "\x1b[48;2;255;206;203m",
		addedGutter: "\x1b[38;2;26;127;55m",
		removedGutter: "\x1b[38;2;207;34;46m",
	},
};

export function isLightOmpTheme(theme: any): boolean {
	return theme?.dark === false || theme?.appearance === "light" || String(theme?.name ?? "").endsWith("-light");
}

/**
 * Paint a full-width callout or diff band with an explicit 24-bit background AND foreground,
 * re-asserting `bg` after SGR 0/49 resets and `fg` after SGR 0/39 resets (skipping 38;2;R;G;B
 * and 48;2;R;G;B channel arguments so RGB values 39/49 never false-match). Prevents dark-on-dark
 * text when a dark-mode desktop PTY is mirrored onto a light-background mobile Rex Pocket view.
 */
export function paintSolidBand(row: string, bg: string, fg: string): string {
	const rewritten = row.replace(/\x1b\[([0-9;]*)m/g, (full, rawParams: string) => {
		const parts = rawParams === "" ? [0] : rawParams.split(";").map((p) => (p === "" ? 0 : Number(p)));
		let resetFg = false;
		let resetBg = false;
		for (let i = 0; i < parts.length; ) {
			const code = parts[i]!;
			if (code === 38 || code === 48 || code === 58) {
				const mode = parts[i + 1];
				if (mode === 2) {
					i += 5;
					continue;
				}
				if (mode === 5) {
					i += 3;
					continue;
				}
			}
			if (code === 0) {
				resetFg = true;
				resetBg = true;
			} else if (code === 39) {
				resetFg = true;
			} else if (code === 49) {
				resetBg = true;
			}
			i++;
		}
		if (!resetFg && !resetBg) return full;
		return `${full}${resetBg ? bg : ""}${resetFg ? fg : ""}`;
	});
	return `${bg}${fg}${rewritten}\x1b[39;49m`;
}

type HighlightFn = (code: string, lang?: string) => string[];
type LangFromPathFn = (path: string) => string | undefined;

let ompHighlightCode: HighlightFn | undefined;
let ompLangFromPath: LangFromPathFn | undefined;
let highlighterResolved = false;

export async function preloadOmpSyntaxHighlighter(): Promise<void> {
	if (highlighterResolved) return;
	highlighterResolved = true;
	try {
		const mod: any = await import("@oh-my-pi/pi-coding-agent");
		if (typeof mod.highlightCode === "function") ompHighlightCode = mod.highlightCode;
		if (typeof mod.getLanguageFromPath === "function") ompLangFromPath = mod.getLanguageFromPath;
	} catch {
		// Outside OMP runtime (e.g. standalone bun test): fall back to theme toolTitle foreground.
	}
}

type DiffOp<T> = { kind: "equal" | "remove" | "add"; items: T[] };

function lcsDiff<T>(a: readonly T[], b: readonly T[]): DiffOp<T>[] {
	// Trim common prefix & suffix first so large files with localized edits stay O(change_size^2).
	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) start++;
	let endA = a.length - 1;
	let endB = b.length - 1;
	while (endA >= start && endB >= start && a[endA] === b[endB]) {
		endA--;
		endB--;
	}

	const ops: DiffOp<T>[] = [];
	const pushOp = (kind: DiffOp<T>["kind"], item: T) => {
		const last = ops.at(-1);
		if (last && last.kind === kind) last.items.push(item);
		else ops.push({ kind, items: [item] });
	};

	for (let i = 0; i < start; i++) pushOp("equal", a[i]!);

	const midA = a.slice(start, endA + 1);
	const midB = b.slice(start, endB + 1);
	const n = midA.length;
	const m = midB.length;

	if (n === 0) {
		for (const item of midB) pushOp("add", item);
	} else if (m === 0) {
		for (const item of midA) pushOp("remove", item);
	} else if (n * m > 250_000) {
		for (const item of midA) pushOp("remove", item);
		for (const item of midB) pushOp("add", item);
	} else {
		const dp = new Uint16Array((n + 1) * (m + 1));
		const stride = m + 1;
		for (let i = n - 1; i >= 0; i--) {
			for (let j = m - 1; j >= 0; j--) {
				dp[i * stride + j] =
					midA[i] === midB[j]
						? dp[(i + 1) * stride + (j + 1)]! + 1
						: Math.max(dp[(i + 1) * stride + j]!, dp[i * stride + (j + 1)]!);
			}
		}
		let i = 0;
		let j = 0;
		while (i < n && j < m) {
			if (midA[i] === midB[j]) {
				pushOp("equal", midA[i]!);
				i++;
				j++;
			} else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
				pushOp("remove", midA[i]!);
				i++;
			} else {
				pushOp("add", midB[j]!);
				j++;
			}
		}
		while (i < n) pushOp("remove", midA[i++]!);
		while (j < m) pushOp("add", midB[j++]!);
	}

	for (let i = endA + 1; i < a.length; i++) pushOp("equal", a[i]!);
	return ops;
}

type Span = [number, number];

function tokenizeWordsWithSpace(line: string): string[] {
	return line.match(/\s+|\w+|[^\s\w]/g) ?? [];
}

function changedSpans(before: string, after: string): [Span[], Span[]] | undefined {
	const removed: Span[] = [];
	const added: Span[] = [];
	let [b, a, same] = [0, 0, 0];
	const push = (spans: Span[], start: number, end: number) => {
		const last = spans.at(-1);
		if (last && /^\s*$/.test((spans === removed ? before : after).slice(last[1], start))) last[1] = end;
		else spans.push([start, end]);
	};
	for (const op of lcsDiff(tokenizeWordsWithSpace(before), tokenizeWordsWithSpace(after))) {
		const chunk = op.items.join("");
		const len = chunk.length;
		if (op.kind === "remove") push(removed, b, (b += len));
		else if (op.kind === "add") push(added, a, (a += len));
		else {
			b += len;
			a += len;
			same += chunk.trim().length;
		}
	}
	if (same < 0.3 * Math.max(before.trim().length, after.trim().length)) return undefined;
	return [removed, added];
}

function withBackground(line: string, spans: Span[], on: string, off: string): string {
	const marked = (col: number) => spans.some(([start, end]) => col >= start && col < end);
	let out = "";
	let col = 0;
	let inside = false;
	for (let i = 0; i < line.length; ) {
		const esc = /^\x1b\[[0-9;]*m/.exec(line.slice(i));
		if (esc) {
			out += esc[0] + (inside && /^\x1b\[(?:0|49)?m$/.test(esc[0]) ? on : "");
			i += esc[0].length;
			continue;
		}
		const want = marked(col);
		if (want !== inside) {
			out += want ? on : off;
			inside = want;
		}
		out += line[i++];
		col++;
	}
	return inside ? out + off : out;
}

export interface DiffLineEntry {
	sign: "+" | "-" | " ";
	num: string;
	body: string;
}

export interface ExtractedDiff {
	added: number;
	removed: number;
	lines: DiffLineEntry[];
}

export function lineCountLabel(n: number): string {
	return `${n} line${n === 1 ? "" : "s"}`;
}

export function parseDiffEntriesFromText(rawDiff: string): ExtractedDiff | undefined {
	const rawLines = rawDiff.replace(/\r\n/g, "\n").split("\n");
	const entries: DiffLineEntry[] = [];
	let oldLine = 1;
	let newLine = 1;
	let added = 0;
	let removed = 0;

	for (const line of rawLines) {
		if (!line || line.startsWith("---") || line.startsWith("+++") || line.startsWith("diff --git") || line.startsWith("index ")) {
			continue;
		}
		const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
		if (hunk) {
			oldLine = Number(hunk[1]);
			newLine = Number(hunk[2]);
			continue;
		}
		const compact = /^([+\- ])\s*(\d+)(?:[│|\s])(.*)$/.exec(line);
		if (compact) {
			const sign = compact[1] as "+" | "-" | " ";
			if (sign === "+") added++;
			else if (sign === "-") removed++;
			entries.push({ sign, num: compact[2]!, body: compact[3]! });
			continue;
		}
		if (line[0] === "+" || line[0] === "-" || line[0] === " ") {
			const sign = line[0] as "+" | "-" | " ";
			const num = sign === "-" ? String(oldLine++) : sign === "+" ? String(newLine++) : String(newLine++ && oldLine++);
			if (sign === "+") added++;
			else if (sign === "-") removed++;
			entries.push({ sign, num, body: line.slice(1).replace(/^\s*→\s?/, "") });
		}
	}
	if (entries.length === 0) return undefined;
	const maxNumLen = entries.reduce((m, e) => Math.max(m, e.num.length), 1);
	for (const e of entries) e.num = e.num.padStart(maxNumLen);
	return { added, removed, lines: entries };
}

export function buildDiffFromBeforeAfter(oldText: string, newText: string): ExtractedDiff {
	const oldArr = oldText ? oldText.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n") : [];
	const newArr = newText ? newText.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n") : [];
	const entries: DiffLineEntry[] = [];
	let oldNo = 1;
	let newNo = 1;
	let added = 0;
	let removed = 0;

	for (const op of lcsDiff(oldArr, newArr)) {
		if (op.kind === "remove") {
			for (const ln of op.items) {
				removed++;
				entries.push({ sign: "-", num: String(oldNo++), body: ln });
			}
		} else if (op.kind === "add") {
			for (const ln of op.items) {
				added++;
				entries.push({ sign: "+", num: String(newNo++), body: ln });
			}
		} else {
			const chunk = op.items;
			const keep =
				chunk.length <= 5
					? chunk.map((ln, idx) => ({ ln, n: newNo + idx }))
					: [
							...chunk.slice(0, 2).map((ln, idx) => ({ ln, n: newNo + idx })),
							...chunk.slice(-2).map((ln, idx) => ({ ln, n: newNo + chunk.length - 2 + idx })),
					  ];
			for (const item of keep) {
				entries.push({ sign: " ", num: String(item.n), body: item.ln });
			}
			oldNo += chunk.length;
			newNo += chunk.length;
		}
	}
	const maxNumLen = entries.reduce((m, e) => Math.max(m, e.num.length), 1);
	for (const e of entries) e.num = e.num.padStart(maxNumLen);
	return { added, removed, lines: entries };
}

export function buildWriteDiff(content: string): ExtractedDiff {
	const normalized = content.replace(/\r\n/g, "\n").replace(/\n$/, "");
	if (!normalized) return { added: 0, removed: 0, lines: [] };
	const raw = normalized.split("\n");
	const width = String(raw.length).length;
	return {
		added: raw.length,
		removed: 0,
		lines: raw.map((body, idx) => ({
			sign: "+",
			num: String(idx + 1).padStart(width),
			body,
		})),
	};
}

export function renderClaudeDiffRows(
	entries: readonly DiffLineEntry[],
	width: number,
	theme: { dark?: boolean; fg: (color: string, text: string) => string },
	path = "",
	maxLines?: number,
	expandHintText = "ctrl+o expand",
): string[] {
	if (entries.length === 0 || width <= 4) return [];
	const shown = maxLines !== undefined ? entries.slice(0, maxLines) : entries;
	const palette = isLightOmpTheme(theme) ? DIFF_PALETTES.light : DIFF_PALETTES.dark;
	const bodies = shown.map((e) => e.body.replace(/\t/g, "    "));

	let highlighted: string[] | undefined;
	if (ompHighlightCode) {
		try {
			const lang = path && ompLangFromPath ? ompLangFromPath(path) : undefined;
			const res = ompHighlightCode(bodies.join("\n"), lang);
			if (Array.isArray(res) && res.length === bodies.length) highlighted = [...res];
		} catch {}
	}
	highlighted ??= bodies.map((b) => theme.fg("toolTitle", b));

	for (let i = 0; i < shown.length; ) {
		if (shown[i]!.sign !== "-") {
			i++;
			continue;
		}
		let removedEnd = i;
		while (removedEnd < shown.length && shown[removedEnd]!.sign === "-") removedEnd++;
		let addedEnd = removedEnd;
		while (addedEnd < shown.length && shown[addedEnd]!.sign === "+") addedEnd++;
		for (let k = 0; k < Math.min(removedEnd - i, addedEnd - removedEnd); k++) {
			const [r, a] = [i + k, removedEnd + k];
			const spans = changedSpans(bodies[r]!, bodies[a]!);
			if (!spans) continue;
			highlighted[r] = withBackground(highlighted[r]!, spans[0], palette.removedWordBg, palette.removedBg);
			highlighted[a] = withBackground(highlighted[a]!, spans[1], palette.addedWordBg, palette.addedBg);
		}
		i = addedEnd;
	}

	const { baseFg, addedBg, removedBg, addedGutter, removedGutter } = palette;
	const outerPad = width > 4 ? " " : "";
	const inner = Math.max(10, width - (outerPad ? 2 : 0));
	const out = shown.map((entry, idx) => {
		const gutterText = `    ${entry.num} ${entry.sign === " " ? " " : entry.sign} `;
		const gutter =
			entry.sign === "+"
				? `${addedGutter}${gutterText}${FG_RESET}`
				: entry.sign === "-"
					? `${removedGutter}${gutterText}${FG_RESET}`
					: theme.fg("dim", gutterText);
		const text = truncateAnsi(`${gutter}${highlighted[idx]!}`, inner);
		if (entry.sign === " ") return `${outerPad}${text}`;
		const bg = entry.sign === "+" ? addedBg : removedBg;
		const pad = " ".repeat(Math.max(0, inner - visibleWidth(text)));
		return `${outerPad}${paintSolidBand(`${text}${pad}`, bg, baseFg)}`;
	});

	const hidden = entries.length - shown.length;
	if (hidden > 0) {
		out.push(`${outerPad}${truncateAnsi(theme.fg("dim", `    … +${hidden} lines (${expandHintText})`), inner)}`);
	}
	return out;
}
