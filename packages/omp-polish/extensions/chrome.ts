import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ComposerChromeContext, ComposerShape, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
	formatTokensCompact,
	IMPLICIT_TOPIC_PREFIX,
	installClaudePainters,
	isClaudePaintersInstalled,
	REPLY_MARKER,
	WORKING_STATE_KEY,
	type WorkingStateSnapshot,
} from "./painters.js";
import { installModelMetricsHydration } from "./model-metrics.js";
import { cleanAssistantTextForDisplay, registerThinking } from "./thinking.js";

const SPINNER_VERB = Symbol.for("pi-spinner-verbs.verb");
const SPINNER_VERB_CONSUMER = Symbol.for("pi-spinner-verbs.verb.consumer");
const WORKING_LEAD_RE = /^(\s*)(?:\x1b\[[0-9;]*m)*\s*[^\s\x1b]+(?:\x1b\[[0-9;]*m)* /;
const BLOCK_MARKDOWN_RE = /^(?:#{1,6}\s|```|~~~|>\s|[-*+]\s|\d+\.\s|\|)/;
const SPINNER_VERBS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "spinner-verbs");
const OMP_POLISH_CONFIG = join(homedir(), ".omp", "agent", "omp-polish.json");
const CLAUDE_SETTINGS = join(homedir(), ".claude", "settings.json");
const PI_SETTINGS = join(homedir(), ".pi", "agent", "settings.json");

type SpinnerVerbsSetting =
	| string
	| boolean
	| {
			mode?: "append" | "replace";
			verbs?: string[];
	  };

interface ResolvedSpinnerConfig {
	source: string;
	label: string;
	verbs: string[];
}

function readJsonFile(path: string): Record<string, unknown> | undefined {
	try {
		if (!existsSync(path)) return undefined;
		const raw = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

export function listSpinnerVerbPacks(dir = SPINNER_VERBS_DIR): string[] {
	try {
		if (!existsSync(dir)) return [];
		return readdirSync(dir)
			.filter((name) => name.endsWith(".json"))
			.map((name) => name.slice(0, -5))
			.sort();
	} catch {
		return [];
	}
}

function loadVerbPack(packName: string, dir = SPINNER_VERBS_DIR): string[] {
	try {
		const filePath = join(dir, `${packName}.json`);
		if (!existsSync(filePath)) return [];
		const parsed = JSON.parse(readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
		const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.verbs) ? parsed.verbs : [];
		return list.filter((item: unknown): item is string => typeof item === "string" && item.trim().length > 0);
	} catch {
		return [];
	}
}

function dedupeVerbs(verbs: string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const v of verbs) {
		const trimmed = v.trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		out.push(trimmed);
	}
	return out;
}

export function resolveSpinnerVerbs(
	setting: SpinnerVerbsSetting | undefined,
	source = "default",
	dir = SPINNER_VERBS_DIR,
): ResolvedSpinnerConfig {
	const base = loadVerbPack("claude-code", dir);
	if (setting === false) {
		return { source, label: "off", verbs: [] };
	}
	if (typeof setting === "string") {
		const name = setting.trim().toLowerCase();
		if (!name || name === "off" || name === "none" || name === "disabled") {
			return { source, label: "off", verbs: [] };
		}
		if (name === "claude-code") {
			return { source, label: "claude-code", verbs: dedupeVerbs(base) };
		}
		const pack = loadVerbPack(name, dir);
		if (pack.length > 0) {
			return { source, label: name, verbs: dedupeVerbs([...base, ...pack]) };
		}
		return { source, label: "claude-code", verbs: dedupeVerbs(base) };
	}
	if (setting && typeof setting === "object") {
		const custom = Array.isArray(setting.verbs)
			? setting.verbs.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
			: [];
		if (setting.mode === "replace") {
			return {
				source,
				label: `custom (replace, ${custom.length})`,
				verbs: dedupeVerbs(custom),
			};
		}
		return {
			source,
			label: custom.length > 0 ? `custom (append, +${custom.length})` : "claude-code",
			verbs: dedupeVerbs([...base, ...custom]),
		};
	}
	return { source: "default", label: "claude-code", verbs: dedupeVerbs(base) };
}

function loadActiveSpinnerConfig(configPath = OMP_POLISH_CONFIG): ResolvedSpinnerConfig {
	const ompCfg = readJsonFile(configPath);
	if (ompCfg && "spinnerVerbs" in ompCfg) {
		return resolveSpinnerVerbs(ompCfg.spinnerVerbs as SpinnerVerbsSetting, "omp-polish.json");
	}
	if (configPath === OMP_POLISH_CONFIG) {
		const claudeCfg = readJsonFile(CLAUDE_SETTINGS);
		if (claudeCfg && "spinnerVerbs" in claudeCfg) {
			return resolveSpinnerVerbs(claudeCfg.spinnerVerbs as SpinnerVerbsSetting, "~/.claude/settings.json");
		}
		const piCfg = readJsonFile(PI_SETTINGS);
		if (piCfg && "spinnerVerbs" in piCfg) {
			return resolveSpinnerVerbs(piCfg.spinnerVerbs as SpinnerVerbsSetting, "~/.pi/agent/settings.json");
		}
	}
	return resolveSpinnerVerbs("claude-code", "default");
}

function saveSpinnerVerbPreference(value: string, configPath = OMP_POLISH_CONFIG): void {
	const existing = readJsonFile(configPath) ?? {};
	existing.spinnerVerbs = value;
	mkdirSync(dirname(configPath), { recursive: true });
	writeFileSync(configPath, `${JSON.stringify(existing, null, 2)}\n`, "utf8");
}

function pickRandomVerb(verbs: readonly string[], previous?: string): string | undefined {
	if (verbs.length === 0) return undefined;
	if (verbs.length === 1) return verbs[0];
	let candidate = verbs[Math.floor(Math.random() * verbs.length)];
	if (candidate === previous) {
		candidate = verbs[(verbs.indexOf(candidate) + 1) % verbs.length];
	}
	return candidate;
}

/**
 * Fallback Markdown `● ` formatter when terminal role painters are not active (e.g. Tern TSP or unit tests).
 * When `installClaudePainters()` is active in a terminal, `paintClaudeAssistant` draws `● ` into a dedicated
 * 2-column hanging gutter so block Markdown (`## Heading`, `- list`, code fences) aligns cleanly without `●\n\n`.
 */
export function formatClaudeAssistantText(text: string): string | undefined {
	if (!text || !text.trim()) return undefined;
	const trimmed = text.replace(/^\s+/, "");
	if (trimmed.startsWith(`${REPLY_MARKER} `) || trimmed.startsWith(`${REPLY_MARKER}\n`)) return undefined;
	if (BLOCK_MARKDOWN_RE.test(trimmed)) return `${REPLY_MARKER}\n\n${trimmed}`;
	return `${REPLY_MARKER} ${trimmed}`;
}

function isTernHost(): boolean {
	return Boolean(
		process.env.TERN_PANE ||
			process.env.TERN_PANE_SOCKET ||
			process.env.TERN_SESSION ||
			process.env.TERN_PANE_ID ||
			process.env.TERM_PROGRAM === "Tern",
	);
}

function toolPhase(name: string, args: any): string {
	const rawPath = String(args?.path ?? args?.file_path ?? "");
	const file = rawPath.split(/[\\/]/).pop() ?? "";
	switch (name) {
		case "bash":
			return `Running ${String(args?.command ?? "").split(/\r?\n/)[0]!.slice(0, 60)}`;
		case "read":
			return file ? `Reading ${file}` : "Reading file";
		case "edit":
			return file ? `Editing ${file}` : "Editing file";
		case "write":
			return file ? `Writing ${file}` : "Writing file";
		case "grep":
		case "find":
		case "glob":
			return `Searching for ${String(args?.pattern ?? "").slice(0, 40)}`;
		case "task":
			return "Running subagent";
		case "ask":
		case "questionnaire":
			return "Waiting for your answer";
		default:
			return `Running ${name.split("__").pop() ?? name}`;
	}
}

function insetRule(cx: ComposerChromeContext): string {
	// 1-col left/right outer margin matching OMP's native cards (`Ask`) and transcript rail
	if (cx.width <= 4) return cx.border(cx.box.horizontal.repeat(cx.width));
	return ` ${cx.border(cx.box.horizontal.repeat(cx.width - 2))} `;
}

/** Claude Code-style composer shape: 1-col inset horizontal rules, ❯ prompt at col 1, no built-in status band. */
const polishComposerShape: ComposerShape & { readonly label: string } = {
	id: "omp-polish",
	label: "OMP Polish (Claude Code)",
	description: "Claude Code horizontal rules (#888888, pink in ! bash mode) with ❯ prompt and omp-polish 2-line footer",
	bottomBar: "none",
	sideBorders: false,
	gutter: "❯ ",
	paddingX: 1,
	sideWidth: (paddingX) => paddingX,
	top: insetRule,
	row: (cx) => [`${" ".repeat(cx.paddingX)}${cx.gutter}${cx.text}${cx.pad}${" ".repeat(cx.paddingX)}`],
	bottom: insetRule,
};

/** Replace OMP's leading interrupt-key glyph (`⎋` / `Esc`) on a working row with a Claude Code spinner frame. */
export function replaceWorkingLeadWithSpinner(row: string, spinner: string): string {
	if (!row) return row;
	if (WORKING_LEAD_RE.test(row)) {
		return row.replace(WORKING_LEAD_RE, (_m, pad: string) => `${pad}${spinner} `);
	}
	return `${spinner} ${row}`;
}

export function isToolTurnAssistantMessage(message: any): boolean {
	if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return false;
	return message.content.some((part: any) => part?.type === "toolCall");
}

export default function ompPolishChrome(pi: ExtensionAPI, configPath = OMP_POLISH_CONFIG) {
	pi.setLabel("omp-polish: chrome");
	pi.registerComposerShape(polishComposerShape);
	void installClaudePainters();

	registerThinking(pi, configPath);

	pi.registerAssistantTextRenderer((context: any) => {
		const cleaned = cleanAssistantTextForDisplay(context);
		const effective = cleaned !== undefined ? cleaned : context.text;
		if (!effective || !effective.trim()) return cleaned === "" ? "" : undefined;
		// When terminal role painters are active (non-Tern), paintClaudeAssistant draws ● in a 2-col gutter,
		// and renders any leaked plain text from tool-calling turns as a Claude topic callout band.
		if (isClaudePaintersInstalled() && !isTernHost()) {
			if (isToolTurnAssistantMessage(context?.message)) {
				return `${IMPLICIT_TOPIC_PREFIX}${effective.trim()}`;
			}
			return cleaned;
		}
		const formatted = formatClaudeAssistantText(effective);
		return formatted ?? cleaned;
	});

	let spinnerConfig = loadActiveSpinnerConfig(configPath);
	let activeVerb: string | undefined;
	let startedAt = 0;
	let tokens = 0;
	let streamed = 0;
	let phase = "Thinking";
	let lastWorkingMsg: string | undefined;
	let lastStreamUpdateAt = 0;
	let warnedDisabledAssistantText = false;

	const getLabel = (): string => {
		const verb = ((globalThis as any)[SPINNER_VERB] as string | undefined) ?? activeVerb;
		return verb ? `${verb}…` : `${phase}…`;
	};

	const getOutTokens = (): number => tokens + Math.round(streamed / 4);

	const publishWorkingState = (active: boolean) => {
		if (!active) {
			delete (globalThis as any)[WORKING_STATE_KEY];
			return;
		}
		const snapshot: WorkingStateSnapshot = {
			active: true,
			startedAt,
			getLabel,
			getTokens: getOutTokens,
		};
		(globalThis as any)[WORKING_STATE_KEY] = snapshot;
	};

	const rotateVerb = () => {
		const next = pickRandomVerb(spinnerConfig.verbs, activeVerb);
		activeVerb = next;
		if (next) {
			(globalThis as any)[SPINNER_VERB] = next;
		} else {
			delete (globalThis as any)[SPINNER_VERB];
		}
	};

	const show = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		publishWorkingState(true);
		const label = getLabel();
		const outTokens = getOutTokens();
		const next = outTokens > 0 ? `${label} · ↓ ${formatTokensCompact(outTokens)} tokens` : label;
		if (next === lastWorkingMsg) return;
		lastWorkingMsg = next;
		ctx.ui.setWorkingMessage(next);
	};

	const clearWorking = (ctx?: ExtensionContext) => {
		activeVerb = undefined;
		lastWorkingMsg = undefined;
		publishWorkingState(false);
		delete (globalThis as any)[SPINNER_VERB];
		if (ctx?.hasUI) ctx.ui.setWorkingMessage();
	};

	pi.registerCommand("spinner-verbs", {
		description: "View or switch omp-polish spinner verb packs (e.g. /spinner-verbs breaking-bad | claude-code | off)",
		getArgumentCompletions: (prefix: string) => {
			const choices = [...listSpinnerVerbPacks(), "off"];
			const lower = prefix.trim().toLowerCase();
			return choices
				.filter((name) => !lower || name.toLowerCase().startsWith(lower))
				.map((name) => ({ value: name, label: name }));
		},
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			const packs = listSpinnerVerbPacks();
			if (!arg || arg === "list" || arg === "status") {
				ctx.ui.notify(
					`spinner-verbs: ${spinnerConfig.label} (${spinnerConfig.verbs.length} verbs, from ${spinnerConfig.source}). Packs: ${packs.join(", ")}, off`,
					"info",
				);
				return;
			}
			if (arg !== "off" && arg !== "none" && !packs.includes(arg)) {
				ctx.ui.notify(`Unknown spinner-verbs pack "${arg}". Available: ${packs.join(", ")}, off`, "warning");
				return;
			}
			const value = arg === "none" ? "off" : arg;
			saveSpinnerVerbPreference(value, configPath);
			spinnerConfig = loadActiveSpinnerConfig(configPath);
			ctx.ui.notify(
				`spinner-verbs set to ${spinnerConfig.label} (${spinnerConfig.verbs.length} verbs)`,
				"info",
			);
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		void installModelMetricsHydration((ctx as any)?.modelRegistry);
		if (!ctx.hasUI) return;
		if (process.env.OMP_POLISH_COMPOSER !== "0") {
			ctx.ui.composer?.setShape("omp-polish");
		}
		await installClaudePainters();
		if (process.stdout?.isTTY && !isTernHost() && process.env.OMP_POLISH_BAR_CURSOR !== "0") {
			process.stdout.write("\x1b[5 q");
		}
		spinnerConfig = loadActiveSpinnerConfig(configPath);
		(globalThis as any)[SPINNER_VERB_CONSUMER] = true;
		const enabled = pi.pi?.cfgExtensionAssistantTextRenderers?.get?.(pi.pi.settings);
		if (enabled === false && !warnedDisabledAssistantText) {
			warnedDisabledAssistantText = true;
			ctx.ui.notify(
				"omp-polish: 请在 ~/.omp/agent/config.yml 开启 extensionRenderers.assistantText: true 以启用思考去重与 Claude Code 回复样式。",
				"warning",
			);
		}
	});

	pi.on("agent_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		startedAt = Date.now();
		tokens = 0;
		streamed = 0;
		phase = "Thinking";
		lastWorkingMsg = undefined;
		lastStreamUpdateAt = 0;
		rotateVerb();
		show(ctx);
	});

	pi.on("turn_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		rotateVerb();
		show(ctx);
	});

	pi.on("message_update", async (event, ctx) => {
		if (!ctx.hasUI || event.message.role !== "assistant") return;
		const parts = (event.message as any).content ?? [];
		const last = parts[parts.length - 1];
		phase =
			last?.type === "text"
				? "Responding"
				: last?.type === "toolCall"
					? "Preparing a tool call"
					: "Thinking";
		streamed = parts.reduce((n: number, c: any) => n + (c.text?.length ?? c.thinking?.length ?? 0), 0);
		const now = Date.now();
		if (now - lastStreamUpdateAt >= 1000) {
			lastStreamUpdateAt = now;
			show(ctx);
		}
	});

	pi.on("message_end", async (event, ctx) => {
		if (event.message.role !== "assistant") return;
		tokens += (event.message as any).usage?.output ?? 0;
		streamed = 0;
		if (ctx.hasUI) show(ctx);
	});

	pi.on("tool_execution_start", async (event, ctx) => {
		if (!ctx.hasUI) return;
		phase = toolPhase(event.toolName, event.args);
		show(ctx);
	});

	pi.on("tool_execution_end", async (_event, ctx) => {
		phase = "Thinking";
		if (ctx.hasUI) show(ctx);
	});

	pi.on("agent_end", async (_event, ctx) => {
		clearWorking(ctx);
	});

	pi.on("session_shutdown", async () => {
		clearWorking();
		if (process.stdout?.isTTY && !isTernHost() && process.env.OMP_POLISH_BAR_CURSOR !== "0") {
			process.stdout.write("\x1b[0 q");
		}
		delete (globalThis as any)[SPINNER_VERB_CONSUMER];
	});
}
