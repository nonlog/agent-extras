import { relative } from "node:path";
import type { ExtensionAPI, ExtensionContext, TranscriptBlock, TranscriptPresentation } from "@oh-my-pi/pi-coding-agent";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import {
	CODEMODE_TOPICS_KEY,
	extractMutationDiffFromArgs,
	extractMutationPathFromArgs,
	FILE_DIFF_STORE_KEY,
	isControlWrite,
	type RecordedFileMutation,
	TOPIC_ENTRIES_KEY,
} from "./painters.js";
import { getActiveThinkingMode } from "./thinking.js";

const FILE_TOOL_GUIDELINES_MARKER = "<!-- omp-polish:file-tool-guidelines -->";
const FILE_TOOL_GUIDELINES_BLOCK = [
	FILE_TOOL_GUIDELINES_MARKER,
	"Prefer native file tools over shell commands:",
	"- Use `read` to view file contents instead of `cat`, `head`, `tail`, or `sed -n` in `bash`.",
	"- Use `edit` to change existing files instead of `bash`: never modify files with `sed -i`, `perl -pi`, inline python/node scripts, or shell redirection.",
	"- Use `write` to create new files or fully rewrite small ones instead of `cat <<EOF`, `echo`/`printf` redirection, or `tee` (`write` creates missing parent directories automatically).",
].join("\n");

type Kind = "bash" | "eval" | "read" | "search" | "list";
const KIND_OF: Record<string, Kind> = {
	bash: "bash",
	eval: "eval",
	read: "read",
	grep: "search",
	find: "search",
	glob: "search",
	ls: "list",
};

const VERBS: Record<Kind, [done: string, running: string, one: string, many: string]> = {
	bash: ["Ran", "Running", "shell command", "shell commands"],
	eval: ["Evaluated", "Evaluating", "script", "scripts"],
	read: ["Read", "Reading", "file", "files"],
	search: ["Searched", "Searching", "pattern", "patterns"],
	list: ["Listed", "Listing", "directory", "directories"],
};

// Interactive user-prompting tools keep their native OMP form views untouched.
const INTERACTIVE_NATIVE_TOOLS = new Set(["ask", "questionnaire", "exit_plan_mode"]);

// Known multi-word MCP server slugs so OMP's `mcp__<server>_<tool>` wire format splits accurately.
const KNOWN_MCP_SERVERS = [
	"cua_computer_use",
	"context_mode",
	"claude_mem",
	"agent_device",
	"web_access",
	"context7_mcp",
	"deepwiki_mcp",
	"vps_control",
	"pc_control",
	"telegram_notify",
];

interface Member {
	id: string;
	toolName: string;
	kind: Kind;
	label: string;
	done: boolean;
	error: boolean;
	errorLine?: string;
}

interface Group {
	members: Member[];
	startedAt: number;
}

function isAgentRead(name: string, args: unknown): boolean {
	if (name !== "read" || !args || typeof args !== "object") return false;
	const path = "path" in args ? args.path : "file_path" in args ? args.file_path : undefined;
	return typeof path === "string" && /^agent:\/\//i.test(path);
}

function shortPath(filePath: unknown, cwd: string): string {
	const p = String(filePath ?? "?");
	if (!cwd) return p;
	const rel = relative(cwd, p);
	return rel && !rel.startsWith("..") && !rel.startsWith("/") && !/^[A-Za-z]:/.test(rel) ? rel : p;
}

function oneLine(text: string, maxLen = 160): string {
	const cleaned = text.replace(/\r?\n[\s\S]*$/, "").replace(/\s+/g, " ").trim();
	return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function toolLabel(toolName: string, args: any, cwd: string): string {
	switch (toolName) {
		case "bash":
			return `$ ${oneLine(String(args?.command ?? ""), 140)}`;
		case "eval":
			return `eval ${oneLine(String(args?.code ?? args?.script ?? ""), 140)}`;
		case "read":
			return `Read ${shortPath(args?.path ?? args?.file_path, cwd)}`;
		case "grep":
			return `Search "${oneLine(String(args?.pattern ?? ""), 60)}"${args?.path ? ` in ${shortPath(args.path, cwd)}` : ""}`;
		case "find":
		case "glob":
			return `Find "${oneLine(String(args?.pattern ?? ""), 60)}"${args?.path ? ` in ${shortPath(args.path, cwd)}` : ""}`;
		default:
			return `List ${args?.path ? shortPath(args.path, cwd) : "."}`;
	}
}

/**
 * Format MCP wire names as Claude Code `<server> - <tool>` for both Pi (`mcp__server__tool`)
 * and OMP (`mcp__server_tool`).
 */
export function formatMcpOrGenericToolName(toolName: string): string {
	if (toolName.startsWith("mcp__")) {
		const rest = toolName.slice(5);
		if (rest.includes("__")) {
			const [server, ...toolParts] = rest.split("__");
			if (server && toolParts.length > 0) return `${server.replace(/_/g, "-")} - ${toolParts.join("__")}`;
		}
		for (const srv of KNOWN_MCP_SERVERS) {
			if (rest.startsWith(`${srv}_`)) {
				return `${srv.replace(/_/g, "-")} - ${rest.slice(srv.length + 1)}`;
			}
		}
		const idx = rest.indexOf("_");
		if (idx > 0 && idx < rest.length - 1) {
			return `${rest.slice(0, idx)} - ${rest.slice(idx + 1)}`;
		}
		return rest;
	}
	return toolName;
}

function groupSummary(group: Group, running: boolean): string {
	const counts = new Map<Kind, number>();
	for (const m of group.members) counts.set(m.kind, (counts.get(m.kind) ?? 0) + 1);
	const parts = [...counts].map(([kind, n]) => {
		const [done, active, one, many] = VERBS[kind];
		return `${(running ? active : done).toLowerCase()} ${n} ${n === 1 ? one : many}`;
	});
	const text = parts.join(", ");
	return text.charAt(0).toUpperCase() + text.slice(1);
}

function extractResultText(result: { readonly content?: readonly unknown[] } | undefined): string {
	if (!result || !Array.isArray(result.content)) return "";
	const parts: string[] = [];
	for (const block of result.content) {
		const item = block as { type?: string; text?: string } | undefined;
		if (item?.type === "text" && typeof item.text === "string") parts.push(item.text);
	}
	return parts.join("\n");
}

function firstErrorLine(result: { readonly content?: readonly unknown[] } | undefined): string {
	const text = extractResultText(result).trim();
	if (!text) return "Tool failed";
	return oneLine(text, 160);
}

function lineCountLabel(n: number): string {
	return `${n} line${n === 1 ? "" : "s"}`;
}

function countTextLines(value: unknown): number {
	if (typeof value !== "string" || value.length === 0) return 0;
	return value.replace(/\r\n/g, "\n").trimEnd().split("\n").length;
}

function shortModelName(raw: unknown): string {
	if (typeof raw !== "string") return "";
	const trimmed = raw.trim();
	if (!trimmed) return "";
	return trimmed.includes("/") ? (trimmed.split("/").pop() ?? trimmed) : trimmed;
}

function formatTaskDuration(ms: unknown): string {
	if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "";
	if (ms < 1000) return `${(ms / 1000).toFixed(1)}s`;
	const secs = Math.round(ms / 1000);
	if (secs < 60) return `${secs}s`;
	return `${Math.floor(secs / 60)}m ${secs % 60}s`;
}

function formatTaskTokens(tokens: unknown): string {
	if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return "";
	return tokens < 1000 ? `${tokens} tokens` : `${(tokens / 1000).toFixed(1)}k tokens`;
}

function formatSpecialistAgentTitle(agent: string): string {
	const trimmed = agent.trim();
	if (!trimmed || trimmed === "task") return "Agent";
	return /^[a-z][a-z0-9_-]*$/.test(trimmed)
		? trimmed.charAt(0).toUpperCase() + trimmed.slice(1)
		: trimmed;
}

function extractTopicsFromCode(code: string): Array<{ title: string; summary: string }> {
	const found: Array<{ title: string; summary: string }> = [];
	const callRe = /tools\.update_topic\s*\(\s*\{([\s\S]*?)\}\s*\)/g;
	const unescapeJs = (s: string) =>
		s.replace(/\\(['"`\\nrt])/g, (_m, ch) => (ch === "n" ? "\n" : ch === "r" ? "\r" : ch === "t" ? "\t" : ch));
	const readField = (obj: string, key: string): string => {
		const m = obj.match(
			new RegExp(`(?:^|[,{\\s])${key}\\s*:\\s*(?:'((?:\\\\.|[^'\\\\])*)'|"((?:\\\\.|[^"\\\\])*)"|\`((?:\\\\.|[^\`\\\\])*)\`)`),
		);
		const val = m?.[1] ?? m?.[2] ?? m?.[3] ?? "";
		return unescapeJs(val).trim();
	};
	for (const m of code.matchAll(callRe)) {
		const body = m[1] ?? "";
		const title = readField(body, "title");
		const summary = readField(body, "summary");
		if ((title || summary) && !found.some((item) => item.title === title && item.summary === summary)) {
			found.push({ title, summary });
		}
	}
	return found;
}

function stripUpdateTopicCalls(code: string): string {
	return code
		.replace(/tools\.update_topic\s*\(\s*\{[\s\S]*?\}\s*\)\s*,?\s*/g, "")
		.replace(/,\s*([\]})])/g, "$1")
		.trim();
}

export default function ompPolishTools(pi: ExtensionAPI) {
	pi.setLabel("omp-polish: tools");

	const groupOf = new Map<string, Group>();
	const fileDiffs = new Map<string, RecordedFileMutation>();
	const codemodeTopics = new Map<string, Array<{ title: string; summary: string }>>();
	(globalThis as any)[FILE_DIFF_STORE_KEY] = fileDiffs;
	(globalThis as any)[CODEMODE_TOPICS_KEY] = codemodeTopics;
	const topicEntries = new Map<string, { title: string; summary: string }>();
	(globalThis as any)[TOPIC_ENTRIES_KEY] = topicEntries;

	let current: Group | undefined;
	let activeCtx: ExtensionContext | undefined;
	let warnedDisabledPresenter = false;

	const recordCodemodeTopic = (rootId: string, rawArgs: unknown): boolean => {
		if (!rootId || rawArgs === undefined || rawArgs === null) return false;
		let parsed: any = rawArgs;
		if (typeof rawArgs === "string") {
			try {
				parsed = JSON.parse(rawArgs);
			} catch {
				return false;
			}
		}
		const title = typeof parsed?.title === "string" ? parsed.title.trim() : "";
		const summary = typeof parsed?.summary === "string" ? parsed.summary.trim() : "";
		if (!title && !summary) return false;
		const list = codemodeTopics.get(rootId) ?? [];
		if (list.some((item) => item.title === title && item.summary === summary)) return false;
		list.push({ title, summary });
		codemodeTopics.set(rootId, list);
		return true;
	};

	const recordMutation = (
		id: string,
		toolName: "edit" | "write",
		args: any,
		cwd: string,
		result?: any,
		isError?: boolean,
		isPartial?: boolean,
	) => {
		if (!id) return;
		if (toolName === "write" && isControlWrite(args, result?.details)) {
			fileDiffs.delete(id);
			return;
		}
		const prev = fileDiffs.get(id);
		const extractedPath = extractMutationPathFromArgs(args, result?.details);
		const rawPath = extractedPath || (prev?.path && prev.path !== "?" ? prev.path : "?");
		const target = shortPath(rawPath, cwd);
		const diff = extractMutationDiffFromArgs(toolName, args, result?.details) ?? prev?.diff;
		fileDiffs.set(id, {
			toolName,
			path: rawPath,
			shortPath: target,
			diff,
			isError,
			errorLine: isError ? firstErrorLine(result) : undefined,
			isPartial,
		});
	};

	const refreshIds = (ids: string[]) => {
		if (!activeCtx?.hasUI || ids.length === 0) return;
		activeCtx.ui.refreshTranscript(ids);
	};

	const refreshMember = (group: Group, memberId?: string) => {
		const headId = group.members[0]?.id;
		const ids: string[] = [];
		if (headId) ids.push(headId);
		if (memberId && memberId !== headId) ids.push(memberId);
		refreshIds(ids);
	};

	const assign = (
		id: string,
		toolName: string,
		args: unknown,
		cwd: string,
		done = false,
		error = false,
		errorLine?: string,
	): Group => {
		const existing = groupOf.get(id);
		if (existing) {
			const member = existing.members.find((m) => m.id === id);
			if (member) {
				const nextLabel = toolLabel(toolName, args, cwd);
				if (nextLabel && nextLabel !== `${toolName} ` && nextLabel !== "$ ") {
					member.label = nextLabel;
				}
			}
			return existing;
		}
		current ??= { members: [], startedAt: Date.now() };
		current.members.push({
			id,
			toolName,
			kind: KIND_OF[toolName],
			label: toolLabel(toolName, args, cwd),
			done,
			error,
			errorLine,
		});
		groupOf.set(id, current);
		return current;
	};

	const reset = () => {
		groupOf.clear();
		fileDiffs.clear();
		codemodeTopics.clear();
		topicEntries.clear();
		current = undefined;
	};

	const isThinkingHidden = (): boolean => {
		if (getActiveThinkingMode() === "off") return true;
		const host = (pi as any)?.pi;
		const settings = host?.settings;
		try {
			if (host?.cfgHideThinkingBlock?.get?.(settings) === true) return true;
			if (typeof settings?.get === "function" && settings.get("hideThinkingBlock") === true) return true;
		} catch {}
		return false;
	};

	const rebuildFromBranch = (ctx: ExtensionContext) => {
		reset();
		activeCtx = ctx;
		const cwd = ctx.cwd;
		const resultByCallId = new Map<string, any>();
		const branch = ctx.sessionManager.getBranch();

		for (const entry of branch) {
			if (entry.type !== "message") continue;
			const msg = entry.message as any;
			if (msg.role === "toolResult" && typeof msg.toolCallId === "string") {
				resultByCallId.set(msg.toolCallId, msg);
				if (msg.toolName === "codemode") {
					for (const call of msg.details?.calls ?? msg.nestedCalls ?? []) {
						if (call?.name === "update_topic" && call?.status !== "error") {
							recordCodemodeTopic(msg.toolCallId, call.args ?? call.arguments);
						}
					}
				}
			}
		}

		const showThinking = !isThinkingHidden();
		for (const entry of branch) {
			if (entry.type === "custom_message" && entry.display) current = undefined;
			if (entry.type !== "message") continue;
			const msg = entry.message as any;
			if (msg.role === "user" || (msg.role === "custom" && msg.display)) current = undefined;
			if (msg.role !== "assistant") continue;
			for (const part of msg.content ?? []) {
				if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
					current = undefined;
					continue;
				}
				if (showThinking && part.type === "thinking" && typeof part.thinking === "string" && part.thinking.trim()) {
					current = undefined;
					continue;
				}
				if (part.type !== "toolCall") continue;
				const res = resultByCallId.get(part.id);
				if (part.name === "todo" || part.name === "todo_write") {
					if (res?.isError) current = undefined;
					continue;
				}
				if (part.name === "edit" || part.name === "write") {
					current = undefined;
					recordMutation(part.id, part.name, part.arguments, cwd, res, Boolean(res?.isError), false);
					continue;
				}
				if (KIND_OF[part.name] && !isAgentRead(part.name, part.arguments)) {
					const isErr = Boolean(res?.isError);
					const errLine = isErr ? firstErrorLine(res) : undefined;
					assign(part.id, part.name, part.arguments, cwd, true, isErr, errLine);
				} else {
					current = undefined;
				}
			}
		}
		current = undefined;

		if (ctx.hasUI) {
			ctx.ui.setToolsExpanded(false);
			refreshIds([...groupOf.keys(), ...fileDiffs.keys()]);
			const enabled = pi.pi?.cfgExtensionTranscriptPresenters?.get?.(pi.pi.settings);
			if (enabled === false && !warnedDisabledPresenter) {
				warnedDisabledPresenter = true;
				ctx.ui.notify(
					"omp-polish: 请在 ~/.omp/agent/config.yml 开启 extensionRenderers.transcriptPresenters: true 以启用紧凑工具折叠。",
					"warning",
				);
			}
		}
	};

	pi.on("session_start", async (_event, ctx) => rebuildFromBranch(ctx));
	pi.on("session_switch", async (_event, ctx) => rebuildFromBranch(ctx));
	pi.on("session_branch", async (_event, ctx) => rebuildFromBranch(ctx));
	pi.on("session_tree", async (_event, ctx) => rebuildFromBranch(ctx));

	pi.on("agent_start", async (_event, ctx) => {
		activeCtx = ctx;
		current = undefined;
	});

	pi.on("agent_end", async () => {
		current = undefined;
	});

	pi.on("message_end", async (event) => {
		const msg = event.message as any;
		if (msg.role === "custom" && msg.display) current = undefined;
		if (msg.role !== "assistant") return;
		const showThinking = !isThinkingHidden();
		const hasVisibleBreak = (msg.content ?? []).some(
			(c: any) =>
				(c.type === "text" && typeof c.text === "string" && c.text.trim()) ||
				(showThinking && c.type === "thinking" && typeof c.thinking === "string" && c.thinking.trim()),
		);
		if (hasVisibleBreak) {
			current = undefined;
		}
	});

	pi.on("tool_execution_start", async (event, ctx) => {
		activeCtx = ctx;
		const parentId = (event as any).parentToolCallId;
		if (parentId) {
			const rootId = String(parentId).split("/")[0]!;
			if (event.toolName === "update_topic" && recordCodemodeTopic(rootId, event.args)) {
				refreshIds([rootId]);
			}
			return;
		}
		if (event.toolName === "todo" || event.toolName === "todo_write") {
			return;
		}
		if (event.toolName === "edit" || event.toolName === "write") {
			current = undefined;
			recordMutation(event.toolCallId, event.toolName, event.args, ctx.cwd, undefined, false, true);
			refreshIds([event.toolCallId]);
			return;
		}
		if (!KIND_OF[event.toolName] || isAgentRead(event.toolName, event.args)) {
			current = undefined;
			return;
		}
		const group = assign(event.toolCallId, event.toolName, event.args, ctx.cwd);
		refreshMember(group, event.toolCallId);
	});

	pi.on("tool_execution_end", async (event, ctx) => {
		activeCtx = ctx;
		if ((event as any).parentToolCallId) return;
		if (event.toolName === "edit" || event.toolName === "write") {
			const prev = fileDiffs.get(event.toolCallId);
			recordMutation(
				event.toolCallId,
				event.toolName,
				(event as any).args ?? { path: prev?.path },
				ctx.cwd,
				event.result,
				event.isError,
				false,
			);
			refreshIds([event.toolCallId]);
			return;
		}
		const group = groupOf.get(event.toolCallId);
		const member = group?.members.find((m) => m.id === event.toolCallId);
		if (!group || !member) return;
		member.done = true;
		member.error = event.isError;
		if (event.isError) member.errorLine = firstErrorLine(event.result as any);
		refreshMember(group, event.toolCallId);
	});

	pi.on("session_shutdown", async () => {
		reset();
		activeCtx = undefined;
	});

	const presentFileMutation = (
		block: Extract<TranscriptBlock, { type: "toolCall" }>,
		cwd: string,
	): TranscriptPresentation => {
		const args = (block.args ?? {}) as Record<string, unknown>;
		const rawPath = extractMutationPathFromArgs(args, (block.result as any)?.details);
		const target = shortPath(rawPath || fileDiffs.get(block.id)?.path, cwd);
		const isWrite = block.toolName === "write";
		recordMutation(block.id, isWrite ? "write" : "edit", args, cwd, block.result, block.isError, block.isPartial);

		const title = isWrite ? `Write(${target})` : `Update(${target})`;
		const rows: TspSpan[][] = [];

		if (block.isError) {
			rows.push([{ t: `⎿ ${firstErrorLine(block.result)}`, s: "error" }]);
		} else if (block.isPartial) {
			rows.push([{ t: isWrite ? "⎿ Writing…" : "⎿ Editing…", s: "dim" }]);
		} else if (isWrite) {
			const lines = countTextLines(args.content);
			const summary = lines > 0 ? `Wrote ${lineCountLabel(lines)}` : "Wrote file";
			rows.push([{ t: `⎿ ${summary}  (ctrl+o expand)`, s: "dim" }]);
		} else {
			const rec = fileDiffs.get(block.id)?.diff;
			const oldLines = rec ? rec.removed : countTextLines(args.old_text ?? args.oldText);
			const newLines = rec ? rec.added : countTextLines(args.new_text ?? args.newText);
			const delta =
				oldLines > 0 || newLines > 0
					? [
							{ t: "⎿ Updated ", s: "dim" as const },
							{ t: `+${newLines}`, s: "toolDiffAdded" as const },
							{ t: " ", s: "dim" as const },
							{ t: `-${oldLines}`, s: "toolDiffRemoved" as const },
							{ t: "  (ctrl+o expand)", s: "dim" as const },
						]
					: [{ t: "⎿ Updated file  (ctrl+o expand)", s: "dim" as const }];
			rows.push(delta);
		}

		return {
			compact: {
				label: [{ t: title, s: "toolTitle" }],
				rows,
			},
		};
	};

	const presentGrouped = (block: Extract<TranscriptBlock, { type: "toolCall" }>): TranscriptPresentation => {
		let group = groupOf.get(block.id);
		if (!group && block.isPartial && KIND_OF[block.toolName]) {
			group = assign(block.id, block.toolName, block.args, activeCtx?.cwd ?? process.cwd(), false, false);
			if (group.members.length > 1) {
				const headId = group.members[0]?.id;
				if (headId && headId !== block.id) {
					queueMicrotask(() => refreshIds([headId]));
				}
			}
		} else if (group && block.isPartial) {
			const member = group.members.find((m) => m.id === block.id);
			if (member) {
				const nextLabel = toolLabel(block.toolName, block.args, activeCtx?.cwd ?? process.cwd());
				if (nextLabel) member.label = nextLabel;
			}
		}
		if (!group) {
			const singleLabel = toolLabel(block.toolName, block.args, activeCtx?.cwd ?? process.cwd());
			const rows: TspSpan[][] = [];
			if (block.isError) rows.push([{ t: `⎿ ${firstErrorLine(block.result)}`, s: "error" }]);
			return {
				compact: {
					label: [
						{ t: singleLabel, s: "toolTitle" },
						...(block.isPartial ? [] : [{ t: "  (ctrl+o expand)", s: "dim" as const }]),
					],
					...(rows.length ? { rows } : {}),
				},
			};
		}

		if (group.members[0]!.id !== block.id) {
			if (!block.isError) return "hidden";
			const member = group.members.find((m) => m.id === block.id);
			return {
				compact: {
					label: [
						{ t: member?.label ?? block.toolName, s: "toolTitle" },
						{ t: " · failed", s: "error" },
					],
					rows: [[{ t: `⎿ ${member?.errorLine ?? firstErrorLine(block.result)}`, s: "error" }]],
				},
			};
		}

		const running = group.members.some((m) => !m.done);
		const failed = group.members.filter((m) => m.error).length;
		const labelSpans: TspSpan[] = [];
		const rows: TspSpan[][] = [];

		if (running) {
			const secs = Math.max(0, Math.round((Date.now() - group.startedAt) / 1000));
			const active = [...group.members].reverse().find((m) => !m.done) ?? group.members[group.members.length - 1]!;
			labelSpans.push({ t: `${groupSummary(group, true)}…`, s: "toolTitle" });
			labelSpans.push({ t: ` · ${secs}s`, s: "dim" });
			if (failed > 0) labelSpans.push({ t: ` · ${failed} failed`, s: "error" });
			rows.push([{ t: `⎿ ${active.label}`, s: "dim" }]);
		} else {
			const text = group.members.length === 1 ? group.members[0]!.label : groupSummary(group, false);
			labelSpans.push({ t: text, s: "toolTitle" });
			if (failed > 0) labelSpans.push({ t: ` · ${failed} failed`, s: "error" });
			labelSpans.push({ t: "  (ctrl+o expand)", s: "dim" });
		}

		if (group.members[0]!.error) {
			rows.push([{ t: `⎿ ${group.members[0]!.errorLine ?? firstErrorLine(block.result)}`, s: "error" }]);
		}

		return {
			compact: {
				label: labelSpans,
				...(rows.length ? { rows } : {}),
			},
		};
	};

	const presentTask = (block: Extract<TranscriptBlock, { type: "toolCall" }>): TranscriptPresentation => {
		const args = (block.args ?? {}) as Record<string, unknown>;
		const details = ((block.result as any)?.details ?? {}) as Record<string, any>;
		const results: any[] = Array.isArray(details.results) ? details.results : [];
		const progress: any[] = Array.isArray(details.progress) ? details.progress : [];
		const rawTasks: any[] = Array.isArray(args.tasks)
			? (args.tasks as any[])
			: args.task || args.steps || args.name || args.description || args.agent
				? [args]
				: [];

		const itemCount = Math.max(rawTasks.length, results.length, progress.length);
		const items: Array<{
			name: string;
			agent: string;
			summary: string;
			model: string;
			failed: boolean;
			aborted: boolean;
			error?: string;
			tokens?: number;
			durationMs?: number;
			currentTool?: string;
		}> = [];

		for (let i = 0; i < itemCount; i++) {
			const raw = rawTasks[i] ?? {};
			const res = results[i] ?? {};
			const prog = progress[i] ?? {};
			const name = String(raw.name ?? raw.id ?? res.id ?? prog.id ?? "").trim();
			const agent = String(raw.agent ?? res.agent ?? prog.agent ?? "task").trim() || "task";
			const rawStep = Array.isArray(raw.steps) && raw.steps.length > 0 ? String(raw.steps[0] ?? "") : "";
			const rawSummary = String(
				raw.description ??
					res.description ??
					prog.description ??
					raw.task ??
					res.assignment ??
					prog.assignment ??
					res.task ??
					prog.task ??
					rawStep ??
					"",
			).replace(/^Complete assignment thoroughly:\s*/i, "");
			const summary = oneLine(rawSummary, 84);
			const model = shortModelName(res.resolvedModel ?? raw.model);
			const aborted = Boolean(res.aborted);
			const failed = aborted || (typeof res.exitCode === "number" && res.exitCode !== 0);
			const usageTokens =
				typeof res.tokens === "number"
					? res.tokens
					: typeof res.usage?.totalTokens === "number"
						? res.usage.totalTokens
						: typeof res.usage?.input === "number" || typeof res.usage?.output === "number"
							? Number(res.usage?.input ?? 0) + Number(res.usage?.output ?? 0)
							: typeof prog.tokens === "number"
								? prog.tokens
								: undefined;
			items.push({
				name,
				agent,
				summary,
				model,
				failed,
				aborted,
				error: typeof res.error === "string" ? res.error : undefined,
				tokens: usageTokens,
				durationMs: typeof res.durationMs === "number" ? res.durationMs : prog.durationMs,
				currentTool: typeof prog.currentTool === "string" ? prog.currentTool : undefined,
			});
		}

		const isAsyncRunning = details.async?.state === "running";

		// Multi-agent batch (`>= 2` items) -> Genuine Claude Code `hHK` / `n2K` batch tree
		if (items.length >= 2) {
			const distinctAgents = new Set(items.map((it) => it.agent).filter(Boolean));
			const sharedType =
				distinctAgents.size === 1 && !distinctAgents.has("task") ? [...distinctAgents][0]! : "";
			const noun = sharedType ? `${sharedType} agents` : "agents";
			const failedCount = items.filter((it) => it.failed).length;
			const label: TspSpan[] = [];

			if (block.isPartial) {
				label.push(
					{ t: "Running ", s: "toolTitle" },
					{ t: String(items.length), s: "toolTitle" },
					{ t: ` ${noun}…`, s: "toolTitle" },
				);
			} else if (isAsyncRunning) {
				label.push(
					{ t: `${items.length} background ${noun} launched`, s: "toolTitle" },
					{ t: "  (alt+a to manage · ctrl+o expand)", s: "dim" },
				);
			} else {
				label.push({ t: `${items.length} ${noun} finished`, s: "toolTitle" });
				if (failedCount > 0) label.push({ t: ` · ${failedCount} failed`, s: "error" });
				label.push({ t: "  (ctrl+o expand)", s: "dim" });
			}

			const MAX_SHOWN = 6;
			const shown = items.slice(0, MAX_SHOWN);
			const hiddenCount = Math.max(0, items.length - shown.length);
			const rows: TspSpan[][] = shown.map((it, idx) => {
				const isLast = idx === shown.length - 1 && hiddenCount === 0;
				const connector = isLast ? "└─ " : "├─ ";
				const displayHandle =
					it.name || (it.agent !== "task" ? formatSpecialistAgentTitle(it.agent) : `Agent ${idx + 1}`);
				const rowSpans: TspSpan[] = [
					{ t: connector, s: "dim" },
					{ t: displayHandle, s: "toolTitle" },
				];
				if (it.model) rowSpans.push({ t: ` [${it.model}]`, s: "dim" });
				if (it.summary && it.summary.toLowerCase() !== displayHandle.toLowerCase()) {
					rowSpans.push({ t: `: ${it.summary}`, s: "dim" });
				}
				if (!block.isPartial && !isAsyncRunning && it.failed) {
					rowSpans.push({ t: it.aborted ? " · aborted" : " · failed", s: "error" });
				}
				return rowSpans;
			});

			if (hiddenCount > 0) {
				rows.push([{ t: `└─ … +${hiddenCount} more (ctrl+o expand)`, s: "dim" }]);
			}
			if (block.isError && results.length === 0) {
				rows.push([{ t: `⎿ ${firstErrorLine(block.result)}`, s: "error" }]);
			}

			return {
				compact: {
					label,
					...(rows.length > 0 ? { rows } : {}),
				},
			};
		}

		// Single-agent call (`0` or `1` item) -> Genuine Claude Code `NHK` / `kHK`: `● Agent(<description>)` + `⎿ ...`
		const single = items[0];
		const typeTitle = formatSpecialistAgentTitle(single?.agent ?? String(args.agent ?? "task"));
		const fallbackContext = typeof args.context === "string" ? oneLine(args.context, 76) : "";
		const desc =
			single?.name && single?.summary && !single.summary.toLowerCase().startsWith(single.name.toLowerCase())
				? oneLine(`${single.name}: ${single.summary}`, 84)
				: single?.summary || single?.name || fallbackContext;
		const titleText = desc ? `${typeTitle}(${desc})` : typeTitle;
		const label: TspSpan[] = [{ t: titleText, s: "toolTitle" }];
		if (single?.model) label.push({ t: ` [${single.model}]`, s: "dim" });

		const rows: TspSpan[][] = [];
		if (block.isError || single?.failed) {
			const errMsg = single?.aborted
				? "Aborted"
				: single?.error
					? oneLine(single.error, 140)
					: firstErrorLine(block.result);
			rows.push([{ t: `⎿ ${errMsg}`, s: "error" }]);
		} else if (block.isPartial) {
			const liveStep = single?.currentTool ? `${single.currentTool}…` : "Initializing…";
			rows.push([{ t: `⎿ ${liveStep}`, s: "dim" }]);
		} else if (isAsyncRunning) {
			rows.push([
				{ t: "⎿ Backgrounded agent", s: "dim" },
				{ t: "  (alt+a to manage · ctrl+o expand)", s: "dim" },
			]);
		} else if (block.result) {
			const stats: string[] = [];
			const tok = formatTaskTokens(single?.tokens);
			const dur = formatTaskDuration(single?.durationMs ?? details.totalDurationMs);
			if (tok) stats.push(tok);
			if (dur) stats.push(dur);
			const doneSummary = stats.length > 0 ? `Done (${stats.join(" · ")})` : "Done";
			rows.push([{ t: `⎿ ${doneSummary}  (ctrl+o expand)`, s: "dim" }]);
		}

		return {
			compact: {
				label,
				...(rows.length > 0 ? { rows } : {}),
			},
		};
	};

	const presentGeneric = (block: Extract<TranscriptBlock, { type: "toolCall" }>): TranscriptPresentation => {
		const args = (block.args ?? {}) as Record<string, unknown>;
		if (block.toolName === "codemode" && typeof args.code === "string") {
			for (const topic of extractTopicsFromCode(args.code)) {
				recordCodemodeTopic(block.id, topic);
			}
		}
		const displayName = formatMcpOrGenericToolName(block.toolName);
		const rawDetail =
			block.toolName === "codemode" && typeof args.code === "string"
				? stripUpdateTopicCalls(args.code)
				: String(
						args.operation ??
							args.command ??
							args.path ??
							args.query ??
							args.pattern ??
							args.prompt ??
							args.description ??
							args.code ??
							args.url ??
							"",
				  );
		const detail = oneLine(rawDetail, 120);
		const title = detail ? `${displayName} ${detail}` : displayName;
		const rows: TspSpan[][] = [];

		if (block.isError) {
			rows.push([{ t: `⎿ ${firstErrorLine(block.result)}`, s: "error" }]);
		} else if (!block.isPartial && block.result) {
			const text = extractResultText(block.result);
			const lines = text ? text.trimEnd().split("\n").length : 0;
			rows.push([{ t: `⎿ ${lines ? lineCountLabel(lines) : "Done"} (ctrl+o expand)`, s: "dim" }]);
		}

		return {
			compact: {
				label: [{ t: title, s: "toolTitle" }],
				...(rows.length ? { rows } : {}),
			},
		};
	};

	pi.registerTranscriptPresenter((block: TranscriptBlock): TranscriptPresentation => {
		if (block.type !== "toolCall") return undefined;
		if (INTERACTIVE_NATIVE_TOOLS.has(block.toolName)) return undefined;
		if (isAgentRead(block.toolName, block.args) ||
			(block.toolName === "write" && isControlWrite(block.args, block.result?.details))) return "full";
		if (KIND_OF[block.toolName]) return presentGrouped(block);
		if (block.toolName === "todo" || block.toolName === "todo_write") {
			return block.isError ? presentGeneric(block) : "hidden";
		}
		if (block.toolName === "update_topic") {
			const args = (block.args ?? {}) as Record<string, unknown>;
			const rawTitle = typeof args.title === "string" ? args.title.trim() : "";
			const rawSummary = typeof args.summary === "string" ? args.summary.trim() : "";
			if (rawTitle || rawSummary) {
				topicEntries.set(block.id, { title: rawTitle, summary: rawSummary });
			}
			const summary = oneLine(String(rawSummary || rawTitle || ""), 200);
			return summary ? { compact: { label: [{ t: summary, s: "text" }] } } : "hidden";
		}
		if (block.toolName === "edit" || block.toolName === "write") {
			return presentFileMutation(block, activeCtx?.cwd ?? process.cwd());
		}
		if (block.toolName === "task") {
			return presentTask(block);
		}
		return presentGeneric(block);
	});

	pi.on("before_agent_start", async (event) => {
		if (event.reason !== "prompt") return undefined;
		const active = new Set(pi.getActiveTools());
		if (!active.has("read") && !active.has("edit") && !active.has("write")) return undefined;
		if (event.systemPrompt.some((part) => part.includes(FILE_TOOL_GUIDELINES_MARKER))) return undefined;
		return {
			systemPrompt: [...event.systemPrompt, FILE_TOOL_GUIDELINES_BLOCK],
		};
	});
}
