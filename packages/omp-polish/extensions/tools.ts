import { relative } from "node:path";
import type { ExtensionAPI, ExtensionContext, TranscriptBlock, TranscriptPresentation } from "@oh-my-pi/pi-coding-agent";
import type { TspSpan } from "@oh-my-pi/pi-wire";

// Encourage models to use native file tools so edits render as rich diffs instead of opaque bash mutations.
const FILE_TOOL_GUIDELINES_MARKER = "<!-- omp-polish:file-tool-guidelines -->";
const FILE_TOOL_GUIDELINES_BLOCK = [
	FILE_TOOL_GUIDELINES_MARKER,
	"Prefer native file tools over shell commands:",
	"- Use `read` to view file contents instead of `cat`, `head`, `tail`, or `sed -n` in `bash`.",
	"- Use `edit` to change existing files instead of `bash`: never modify files with `sed -i`, `perl -pi`, inline python/node scripts, or shell redirection.",
	"- Use `write` to create new files or fully rewrite small ones instead of `cat <<EOF`, `echo`/`printf` redirection, or `tee` (`write` creates missing parent directories automatically).",
].join("\n");

type Kind = "bash" | "read" | "search" | "list";
const KIND_OF: Record<string, Kind> = {
	bash: "bash",
	read: "read",
	grep: "search",
	find: "search",
	glob: "search",
	ls: "list",
};

const VERBS: Record<Kind, [done: string, running: string, one: string, many: string]> = {
	bash: ["Ran", "Running", "shell command", "shell commands"],
	read: ["Read", "Reading", "file", "files"],
	search: ["Searched", "Searching", "pattern", "patterns"],
	list: ["Listed", "Listing", "directory", "directories"],
};

// Built-in tools with rich native UIs that should remain untouched ("full" / undefined).
const FULL_NATIVE_TOOLS = new Set([
	"edit",
	"write",
	"ast_edit",
	"ast_grep",
	"ask",
	"questionnaire",
	"task",
	"todo",
	"todo_write",
	"plan",
	"exit_plan_mode",
	"submit_result",
	"web_search",
	"fetch",
	"read_url",
	"lsp",
	"python",
	"eval",
	"notebook",
	"browser",
	"debug",
	"wait",
	"yield",
	"goal",
	"vibe",
	"propose",
	"resolve",
	"github",
	"gitlab",
	"memory",
	"irc",
]);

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

function presentFileMutation(
	block: Extract<TranscriptBlock, { type: "toolCall" }>,
	cwd: string,
): TranscriptPresentation {
	const args = (block.args ?? {}) as Record<string, unknown>;
	const target = shortPath(args.path ?? args.file_path, cwd);
	const isWrite = block.toolName === "write";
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
		const oldLines = countTextLines(args.old_text ?? args.oldText);
		const newLines = countTextLines(args.new_text ?? args.newText);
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
}

function isGenericCompactTool(toolName: string): boolean {
	if (toolName === "codemode") return true;
	if (toolName.startsWith("mcp__")) return true;
	return !KIND_OF[toolName] && !FULL_NATIVE_TOOLS.has(toolName);
}

export default function ompPolishTools(pi: ExtensionAPI) {
	pi.setLabel("omp-polish: tools");

	const groupOf = new Map<string, Group>();
	let current: Group | undefined;
	let activeCtx: ExtensionContext | undefined;
	let warnedDisabledPresenter = false;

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
		if (existing) return existing;
		current ??= { members: [] };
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
		current = undefined;
	};

	const rebuildFromBranch = (ctx: ExtensionContext) => {
		reset();
		activeCtx = ctx;
		const cwd = ctx.cwd;
		const errorByCallId = new Map<string, string>();
		const branch = ctx.sessionManager.getBranch();

		for (const entry of branch) {
			if (entry.type !== "message") continue;
			const msg = entry.message as any;
			if (msg.role === "toolResult" && msg.isError && typeof msg.toolCallId === "string") {
				errorByCallId.set(msg.toolCallId, firstErrorLine(msg));
			}
		}

		for (const entry of branch) {
			if (entry.type !== "message") continue;
			const msg = entry.message as any;
			if (msg.role === "user") current = undefined;
			if (msg.role !== "assistant") continue;
			for (const part of msg.content ?? []) {
				if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
					current = undefined;
				}
				if (part.type !== "toolCall") continue;
				if (KIND_OF[part.name]) {
					const errLine = errorByCallId.get(part.id);
					assign(part.id, part.name, part.arguments, cwd, true, errLine !== undefined, errLine);
				} else {
					current = undefined;
				}
			}
		}
		current = undefined;

		if (ctx.hasUI) {
			ctx.ui.setToolsExpanded(false);
			refreshIds([...groupOf.keys()]);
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
		if (msg.role === "assistant" && (msg.content ?? []).some((c: any) => c.type === "text" && c.text?.trim())) {
			current = undefined;
		}
	});

	pi.on("tool_execution_start", async (event, ctx) => {
		activeCtx = ctx;
		if (!KIND_OF[event.toolName]) {
			current = undefined;
			return;
		}
		const group = assign(event.toolCallId, event.toolName, event.args, ctx.cwd);
		refreshMember(group, event.toolCallId);
	});

	pi.on("tool_execution_end", async (event, ctx) => {
		activeCtx = ctx;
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

	const presentGrouped = (block: Extract<TranscriptBlock, { type: "toolCall" }>): TranscriptPresentation => {
		const group = groupOf.get(block.id);
		if (!group) {
			const singleLabel = toolLabel(block.toolName, block.args, activeCtx?.cwd ?? process.cwd());
			const rows: TspSpan[][] = [];
			if (block.isError) rows.push([{ t: `⎿ ${firstErrorLine(block.result)}`, s: "error" }]);
			return {
				compact: {
					label: [{ t: singleLabel, s: "toolTitle" }],
					...(rows.length ? { rows } : {}),
				},
			};
		}

		// Non-head members fold into the head unless they errored (errors always stay visible).
		if (group.members[0].id !== block.id) {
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
			const active = [...group.members].reverse().find((m) => !m.done) ?? group.members[group.members.length - 1];
			labelSpans.push({ t: `${groupSummary(group, true)}…`, s: "toolTitle" });
			if (failed > 0) labelSpans.push({ t: ` · ${failed} failed`, s: "error" });
			rows.push([{ t: `⎿ ${active.label}`, s: "dim" }]);
		} else {
			const text = group.members.length === 1 ? group.members[0].label : groupSummary(group, false);
			labelSpans.push({ t: text, s: "toolTitle" });
			if (failed > 0) labelSpans.push({ t: ` · ${failed} failed`, s: "error" });
			labelSpans.push({ t: "  (ctrl+o expand)", s: "dim" });
		}

		if (group.members[0].error) {
			rows.push([{ t: `⎿ ${group.members[0].errorLine ?? firstErrorLine(block.result)}`, s: "error" }]);
		}

		return {
			compact: {
				label: labelSpans,
				...(rows.length ? { rows } : {}),
			},
		};
	};

	const presentGeneric = (block: Extract<TranscriptBlock, { type: "toolCall" }>): TranscriptPresentation => {
		const args = (block.args ?? {}) as Record<string, unknown>;
		const shortName = block.toolName.split("__").pop() ?? block.toolName;
		const detail = oneLine(
			String(args.command ?? args.path ?? args.query ?? args.code ?? args.url ?? ""),
			120,
		);
		const title = detail ? `${shortName} ${detail}` : shortName;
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
		if (KIND_OF[block.toolName]) return presentGrouped(block);
		if (block.toolName === "todo" || block.toolName === "todo_write") {
			return block.isError ? presentGeneric(block) : "hidden";
		}
		if (block.toolName === "edit" || block.toolName === "write") {
			return presentFileMutation(block, activeCtx?.cwd ?? process.cwd());
		}
		if (isGenericCompactTool(block.toolName)) return presentGeneric(block);
		return undefined;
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
