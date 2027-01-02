import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionUiHost } from "@oh-my-pi/pi-coding-agent";
import { ACTIVE_SESSION_KEY, FOOTER_SYNC_KEY, FOOTER_WAKE_KEY, isNativeTspHost } from "./painters.js";

function visibleWidth(text: string): number {
	if (typeof Bun !== "undefined" && typeof Bun.stringWidth === "function") {
		return Bun.stringWidth(text);
	}
	return text.replace(/\x1b\[[0-9;]*m/g, "").length;
}

const ANSI_TOKEN = /\x1b\[[0-9;]*m/g;

function truncate(text: string, maxCols: number, ellipsis = "…"): string {
	if (maxCols <= 0) return "";
	if (visibleWidth(text) <= maxCols) return text;
	const ellWidth = visibleWidth(ellipsis);
	const budget = Math.max(0, maxCols - ellWidth);
	let out = "";
	let cols = 0;
	let hasAnsi = false;
	let i = 0;
	while (i < text.length) {
		ANSI_TOKEN.lastIndex = i;
		const esc = ANSI_TOKEN.exec(text);
		if (esc && esc.index === i) {
			out += esc[0];
			hasAnsi = true;
			i += esc[0].length;
			continue;
		}
		const cp = text.codePointAt(i)!;
		const ch = String.fromCodePoint(cp);
		const w = visibleWidth(ch);
		if (cols + w > budget) break;
		out += ch;
		cols += w;
		i += ch.length;
	}
	return `${out}${hasAnsi ? "\x1b[0m" : ""}${ellipsis}`;
}

const WIDGET_KEY = "omp-polish-footer";
const RESET = "\x1b[0m";
type Rgb = [number, number, number];
const fg = (c: Rgb) => `\x1b[22;1;38;2;${c[0]};${c[1]};${c[2]}m`;

// Unicode Icons (Nerd Font & Block Elements, matching pi-polish)
const FOLDER = "\uf07b";
const BRANCH_ICON = "\ue725";
const DISK = "\uf1c0";
const THINKING = "\uec10";
const SOLID = "\u2588";
const SHADE = "\u2592";
const AGENT_ICON = "\ue1a9";

const CWD_COLOR: Rgb = [215, 175, 0];
const AGENT_COLOR: Rgb = [106, 159, 204];
const BRANCH_COLOR: Rgb = [175, 255, 95];
const SEP_COLOR: Rgb = [95, 95, 95];
const SUCCESS_COLOR: Rgb = [74, 222, 128];
const WARNING_COLOR: Rgb = [251, 191, 36];

type Brand = { prefix: string; icon: string; label: string; rgb: Rgb };
const BRANDS: Brand[] = [
	{ prefix: "deepseek", icon: "\ue1ad", label: "DeepSeek", rgb: [77, 107, 254] },
	{ prefix: "claude", icon: "\ue1a0", label: "Claude", rgb: [217, 119, 87] },
	{ prefix: "codex", icon: "\ue1a1", label: "Codex", rgb: [16, 163, 127] },
	{ prefix: "gpt", icon: "\ue1af", label: "GPT", rgb: [16, 163, 127] },
	{ prefix: "openai", icon: "\ue1af", label: "OpenAI", rgb: [16, 163, 127] },
	{ prefix: "gemini", icon: "\ue1ae", label: "Gemini", rgb: [66, 133, 244] },
	{ prefix: "glm", icon: "\ue1b7", label: "GLM", rgb: [59, 110, 245] },
	{ prefix: "muse", icon: "\ue1b9", label: "Muse", rgb: [0, 130, 251] },
	{ prefix: "kimi", icon: "\u{F30DD}", label: "Kimi", rgb: [23, 131, 255] },
	{ prefix: "qwen", icon: "\ue1b0", label: "Qwen", rgb: [97, 92, 237] },
	{ prefix: "grok", icon: "\ue1b1", label: "Grok", rgb: [201, 201, 209] },
	{ prefix: "minimax", icon: "\ue1bc", label: "MiniMax", rgb: [242, 63, 93] },
	{ prefix: "mimo", icon: "\ue1bd", label: "MiMo", rgb: [255, 105, 0] },
	{ prefix: "mistral", icon: "\u{f30da}", label: "Mistral", rgb: [255, 112, 0] },
	{ prefix: "llama", icon: "\u{f30d4}", label: "Llama", rgb: [0, 130, 251] },
	{ prefix: "doubao", icon: "\u{f306b}", label: "Doubao", rgb: [51, 112, 255] },
	{ prefix: "hunyuan", icon: "\u{f309a}", label: "Hunyuan", rgb: [0, 82, 217] },
	{ prefix: "step", icon: "\u{f312d}", label: "StepFun", rgb: [59, 130, 246] },
	{ prefix: "nvidia", icon: "\u{f30ee}", label: "NVIDIA", rgb: [118, 185, 0] },
	{ prefix: "perplexity", icon: "\u{f30fd}", label: "Perplexity", rgb: [32, 184, 205] },
	{ prefix: "cohere", icon: "\u{f304c}", label: "Cohere", rgb: [57, 89, 77] },
	{ prefix: "ollama", icon: "\u{f30f0}", label: "Ollama", rgb: [229, 231, 235] },
];
const FALLBACK_BRAND: Brand = { prefix: "", icon: "\u{F09D1}", label: "", rgb: [156, 163, 175] };

const LEVEL_COLORS: Record<string, Rgb> = {
	none: [107, 114, 128],
	off: [107, 114, 128],
	auto: [34, 211, 238],
	dynamic: [34, 211, 238],
	minimal: [56, 189, 248],
	low: [74, 222, 128],
	medium: [251, 191, 36],
	high: [251, 146, 60],
	xhigh: [248, 113, 113],
	max: [192, 132, 252],
};

interface RuntimeDef {
	name: string;
	files: readonly string[];
	folders?: readonly string[];
	env?: string;
}

const RUNTIMES: readonly RuntimeDef[] = [
	{ name: "bun", files: ["bun.lock", "bun.lockb"] },
	{ name: "nodejs", files: ["package.json", ".nvmrc", ".node-version"] },
	{ name: "rust", files: ["Cargo.toml"] },
	{ name: "go", files: ["go.mod"] },
	{ name: "python", files: ["pyproject.toml", "requirements.txt", "setup.py", "Pipfile", ".python-version"] },
	{ name: "ruby", files: ["Gemfile", ".ruby-version"] },
	{ name: "java", files: ["pom.xml", "build.gradle", "build.gradle.kts", ".java-version"] },
	{ name: "swift", files: ["Package.swift"] },
	{ name: "kotlin", files: ["build.gradle.kts", "settings.gradle.kts"] },
	{ name: "cpp", files: ["CMakeLists.txt", "Makefile"] },
	{ name: "deno", files: ["deno.json", "deno.jsonc", "deno.lock"] },
	{ name: "php", files: ["composer.json"] },
	{ name: "zig", files: ["build.zig"] },
	{ name: "lua", files: ["stylua.toml", ".luarc.json"] },
	{ name: "dotnet", files: ["global.json", "Directory.Build.props"] },
];

const RUNTIME_ICONS: Record<string, string> = {
	nodejs: "\ue718",
	rust: "\ue7a8",
	go: "\ue626",
	python: "\ue73c",
	ruby: "\ue739",
	java: "\ue256",
	cpp: "\ue61d",
	swift: "\ue755",
	kotlin: "\ue634",
	deno: "\ue7fb",
	bun: "\ue76f",
	php: "\ue73d",
	lua: "\ue620",
	zig: "\ue6a9",
};

interface GitInfo {
	branch: string;
	ahead: number;
	behind: number;
}

const NO_GIT: GitInfo = { branch: "", ahead: 0, behind: 0 };
const RUNTIME_TTL_MS = 30_000;
const GIT_TTL_MS = 5_000;

function formatTokens(count: number): string {
	if (count < 1000) return `${count}`;
	if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
	if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
	return `${Math.round(count / 1_000_000)}M`;
}

function displayName(id: string): string {
	const bare = id.includes("/") ? id.split("/").pop()! : id;
	const brand = BRANDS.find((b) => bare.toLowerCase().startsWith(b.prefix));
	const rest = (brand ? bare.slice(brand.prefix.length) : bare).replace(/^[-_]/, "");
	const words: string[] = [];
	for (const raw of rest.split(/[-_]/).filter(Boolean)) {
		const previous = words[words.length - 1] ?? "";
		if (/^\d+$/.test(raw) && /^\d+$/.test(previous)) words[words.length - 1] = `${previous}.${raw}`;
		else words.push(raw[0].toUpperCase() + raw.slice(1));
	}
	return [brand?.label, ...words].filter(Boolean).join(" ");
}

function lerpPressureColor(percent: number): Rgb {
	const p = Math.max(0, Math.min(100, percent));
	const cGreen: Rgb = [74, 222, 128];
	const cYellow: Rgb = [251, 191, 36];
	const cRed: Rgb = [248, 113, 113];
	if (p <= 40) return cGreen;
	if (p <= 70) {
		const t = (p - 40) / 30;
		return [
			Math.round(cGreen[0] + (cYellow[0] - cGreen[0]) * t),
			Math.round(cGreen[1] + (cYellow[1] - cGreen[1]) * t),
			Math.round(cGreen[2] + (cYellow[2] - cGreen[2]) * t),
		];
	}
	const t = (p - 70) / 30;
	return [
		Math.round(cYellow[0] + (cRed[0] - cYellow[0]) * t),
		Math.round(cYellow[1] + (cRed[1] - cYellow[1]) * t),
		Math.round(cYellow[2] + (cRed[2] - cYellow[2]) * t),
	];
}

function renderBar(cells: number, percent: number, color: Rgb): string {
	const filled = Math.round((Math.max(0, Math.min(100, percent)) / 100) * cells);
	const empty = cells - filled;
	const barFilled = filled > 0 ? `${fg(color)}${SOLID.repeat(filled)}${RESET}` : "";
	const barEmpty = empty > 0 ? `${fg(SEP_COLOR)}${SHADE.repeat(empty)}${RESET}` : "";
	return `${fg(SEP_COLOR)}[${RESET}${barFilled}${barEmpty}${fg(SEP_COLOR)}]${RESET}`;
}

function parseGitStatus(out: string): GitInfo {
	const info: GitInfo = { ...NO_GIT };
	for (const line of out.split("\n")) {
		if (!line.startsWith("## ")) continue;
		const rest = line.slice(3).trim();
		if (rest.startsWith("HEAD (no branch)")) {
			info.branch = "HEAD";
			break;
		}
		if (rest.startsWith("No commits yet on ")) {
			info.branch = rest.slice("No commits yet on ".length).trim();
			break;
		}
		const m = /^(\S+?)(?:\.\.\.\S+)?(?:\s+\[(.*)\])?$/.exec(rest);
		if (m) {
			info.branch = m[1];
			const ahead = m[2]?.match(/\bahead (\d+)\b/);
			const behind = m[2]?.match(/\bbehind (\d+)\b/);
			if (ahead) info.ahead = Number(ahead[1]);
			if (behind) info.behind = Number(behind[1]);
		}
		break;
	}
	return info;
}

function gitStatusText(g: GitInfo): string {
	if (g.ahead > 0 && g.behind > 0) return `${fg(SEP_COLOR)}[${RESET}${fg(WARNING_COLOR)}\u2195${g.ahead}/${g.behind}${RESET}${fg(SEP_COLOR)}]${RESET}`;
	if (g.ahead > 0) return `${fg(SEP_COLOR)}[${RESET}${fg(SUCCESS_COLOR)}\u2191${g.ahead}${RESET}${fg(SEP_COLOR)}]${RESET}`;
	if (g.behind > 0) return `${fg(SEP_COLOR)}[${RESET}${fg(WARNING_COLOR)}\u2193${g.behind}${RESET}${fg(SEP_COLOR)}]${RESET}`;
	return "";
}

function truncatePath(p: string, maxCols: number): string {
	const s = String(p);
	if (visibleWidth(s) <= maxCols) return s;
	if (maxCols <= 1) return "…";
	const m = /^[A-Za-z]:[\\/]/.exec(s);
	const drive = m ? m[0] : "";
	const budget = maxCols - visibleWidth(drive) - 1;
	if (budget <= 0) return truncate(s, maxCols, "…");
	const rest = s.slice(drive.length);
	const sep = s.match(/[\\/]/)?.[0] ?? "\\";
	const parts = rest.split(/[\\/]/).filter(Boolean);
	let tail = "";
	let w = 0;
	for (let i = parts.length - 1; i >= 0; i--) {
		const seg = sep + parts[i];
		const pw = visibleWidth(seg);
		if (w + pw > budget) break;
		tail = seg + tail;
		w += pw;
	}
	return tail ? `${drive}…${tail}` : truncate(s, maxCols, "…");
}

type FooterMode = "auto" | "on" | "off";
const MODES: readonly FooterMode[] = ["auto", "on", "off"];

function readConfig(path: string): Record<string, unknown> {
	try {
		const raw = JSON.parse(readFileSync(path, "utf8"));
		if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
	} catch {}
	return {};
}

function saveFooterMode(path: string, mode: FooterMode): void {
	const config = { ...readConfig(path), footer: mode };
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { flag: "wx", mode: 0o600 });
		renameSync(tmp, path);
	} finally {
		rmSync(tmp, { force: true });
	}
}

function isTernHost(): boolean {
	return isNativeTspHost();
}

export default function ompPolishFooter(pi: ExtensionAPI, configPath?: string) {
	const resolvedConfigPath = configPath ?? join(pi.pi?.getAgentDir?.() ?? join(homedir(), ".omp", "agent"), "omp-polish.json");
	pi.setLabel("omp-polish: footer");

	let mode: FooterMode = (() => {
		const saved = readConfig(resolvedConfigPath).footer;
		return MODES.includes(saved as FooterMode) ? (saved as FooterMode) : "auto";
	})();

	let activeCtx: ExtensionContext | undefined;
	let activeHost: ExtensionUiHost | undefined;
	let runtimeCache: { cwd: string; at: number; name: string | null } | null = null;
	let gitCache: { cwd: string; at: number; info: GitInfo } | null = null;
	let gitBusy = false;
	let lastRenderedSig = "";
	let lastNotifiedSig = "";
	let wakeScheduled = false;
	let watchTimer: ReturnType<typeof setInterval> | undefined;

	const clearWatchTimer = () => {
		if (watchTimer !== undefined) {
			clearInterval(watchTimer);
			watchTimer = undefined;
		}
	};

	const readThinkingDisplay = (model: any): { label: string; colorKey: string; sig: string } => {
		if (!model?.reasoning) return { label: "", colorKey: "off", sig: "" };
		const effective = String(pi.getThinkingLevel() ?? "off");
		let configured: string | undefined;
		try {
			const sess = (globalThis as any)[ACTIVE_SESSION_KEY];
			const raw = typeof sess?.configuredThinkingLevel === "function" ? sess.configuredThinkingLevel() : undefined;
			if (typeof raw === "string" && raw) configured = raw;
		} catch {}
		if (configured === "auto") {
			const label = effective && effective !== "off" && effective !== "auto" ? `auto (${effective})` : "auto";
			return { label, colorKey: "auto", sig: `auto:${effective}` };
		}
		return { label: effective, colorKey: effective, sig: effective };
	};

	const computeSig = (ctx = activeCtx): string => {
		if (!ctx) return "";
		const m = ctx.model;
		const key = m ? `${(m as any).provider ?? ""}/${m.id}` : "no-model";
		const level = readThinkingDisplay(m).sig;
		const sName = pi.getSessionName() ?? "";
		return `${key}|${level}|${sName}`;
	};

	const shouldShow = (): boolean => {
		if (mode === "on") return true;
		if (mode === "off") return false;
		// Auto: skip in Tern (which has its own native composer/status bar), show in plain terminals.
		return !isTernHost();
	};

	const runtimeFor = (cwd: string): string | null => {
		const now = Date.now();
		if (!runtimeCache || runtimeCache.cwd !== cwd || now - runtimeCache.at >= RUNTIME_TTL_MS) {
			const match = RUNTIMES.find(
				(def) =>
					(def.env && process.env[def.env]) ||
					def.files.some((f) => existsSync(join(cwd, f))) ||
					(def.folders?.some((f) => existsSync(join(cwd, f))) ?? false),
			);
			runtimeCache = { cwd, at: now, name: match?.name ?? null };
		}
		return runtimeCache.cwd === cwd ? runtimeCache.name : null;
	};

	const gitFor = (cwd: string): GitInfo => {
		const now = Date.now();
		const fresh = gitCache && gitCache.cwd === cwd && now - gitCache.at < GIT_TTL_MS;
		if (!fresh && !gitBusy) {
			gitBusy = true;
			execFile(
				"git",
				["--no-optional-locks", "status", "--porcelain=v1", "--branch"],
				{ cwd, timeout: 4000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
				(err, stdout) => {
					gitBusy = false;
					gitCache = { cwd, at: Date.now(), info: err ? { ...NO_GIT } : parseGitStatus(String(stdout)) };
					activeHost?.requestRender();
				},
			);
		}
		return gitCache && gitCache.cwd === cwd ? gitCache.info : NO_GIT;
	};

	const renderLines = (width: number): string[] => {
		const ctx = activeCtx;
		if (!ctx || width <= 0) return [];
		const cwd = ctx.cwd || process.cwd();
		const model = ctx.model;
		const id = model?.id ?? "no-model";
		const bare = id.includes("/") ? id.split("/").pop()! : id;
		const brand = BRANDS.find((b) => bare.toLowerCase().startsWith(b.prefix)) ?? FALLBACK_BRAND;

		const SEP = `${fg(SEP_COLOR)} | ${RESET}`;
		const SEP_WIDTH = 3;

		const thinkingInfo = readThinkingDisplay(model);
		lastRenderedSig = computeSig(ctx);
		lastNotifiedSig = lastRenderedSig;
		let modelText = `${fg(brand.rgb)}${brand.icon} ${displayName(id)}${RESET}`;
		if (model?.reasoning) {
			const levelColor = LEVEL_COLORS[thinkingInfo.colorKey] ?? LEVEL_COLORS.off;
			modelText += ` ${fg(levelColor)}${THINKING} ${thinkingInfo.label}${RESET}`;
		}

		const usage = ctx.getContextUsage?.();
		const used = usage?.tokens ?? 0;
		const win = usage?.contextWindow ?? model?.contextWindow ?? 0;
		const percent = usage?.percent ?? (win > 0 ? (used / win) * 100 : 0);
		const pressureColor = lerpPressureColor(percent);
		const countsText = `${formatTokens(used)}/${formatTokens(win)}`;

		const cwdText = `${fg(CWD_COLOR)}${FOLDER} ${cwd}${RESET}`;
		const progressPrefix = `${fg(pressureColor)}${DISK}${RESET} `;
		const progressCounts = `${fg(pressureColor)}${countsText}${RESET}`;
		const wideProgress = `${progressPrefix}${renderBar(16, percent, pressureColor)}\u00a0${progressCounts}`;
		const wideModel = modelText
			.replaceAll(" ", "\u00a0")
			.replace(`${brand.icon}\u00a0`, `${brand.icon} `)
			.replace(`${THINKING}\u00a0`, `${THINKING} `);
		const wideLine = `${cwdText}${SEP}${wideModel}${SEP}${wideProgress}`;
		const narrow = visibleWidth(wideLine) > width;

		const lines: string[] = [];
		if (narrow) {
			const cells = Math.min(16, Math.max(0, width - visibleWidth(`${DISK} [] ${countsText}`)));
			const bar = cells >= 4 ? `${renderBar(cells, percent, pressureColor)} ` : "";
			const displayCwd = truncatePath(cwd, Math.max(0, width - visibleWidth(`${FOLDER} `)));
			lines.push(`${fg(CWD_COLOR)}${FOLDER} ${displayCwd}${RESET}`, modelText, `${progressPrefix}${bar}${progressCounts}`);
		} else {
			lines.push(wideLine);
		}

		const sessionName = pi.getSessionName();
		const git = gitFor(cwd);
		const titlePart = sessionName ? `${fg(AGENT_COLOR)}${AGENT_ICON} ${sessionName}${RESET}` : "";
		const gitPart = git.branch ? `${fg(BRANCH_COLOR)}${BRANCH_ICON} ${git.branch}${RESET}` : "";
		const statusPart = git.branch ? gitStatusText(git) : "";
		const runtimeName = git.branch ? runtimeFor(cwd) : null;
		const runtimePart = runtimeName ? `${fg(SUCCESS_COLOR)}${RUNTIME_ICONS[runtimeName] ?? "\uf120"}${RESET}` : "";
		const rightBlock = [gitPart, statusPart, runtimePart].filter(Boolean).join(" ");

		if (titlePart && rightBlock && !narrow) {
			const available = width - visibleWidth(rightBlock) - SEP_WIDTH;
			const title = available > 4 ? truncate(titlePart, available, "...") : titlePart;
			lines.push(`${title}${SEP}${rightBlock}`);
		} else if (titlePart && rightBlock && visibleWidth(`${titlePart}${SEP}${rightBlock}`) <= width) {
			lines.push(`${titlePart}${SEP}${rightBlock}`);
		} else {
			lines.push(...[titlePart, rightBlock].filter(Boolean));
		}

		return lines.map((line) => truncate(line, width, "…"));
	};

	const syncWidget = (ctx: ExtensionContext) => {
		activeCtx = ctx;
		if (!ctx.hasUI) return;
		if (!shouldShow()) {
			clearWatchTimer();
			activeHost = undefined;
			ctx.ui.setWidget(WIDGET_KEY, undefined, { placement: "belowEditor" });
			return;
		}
		ctx.ui.setWidget(
			WIDGET_KEY,
			(ui) => {
				activeHost = ui;
				clearWatchTimer();
				watchTimer = setInterval(wakeIfChanged, 200);
				(watchTimer as any).unref?.();
				return {
					render: (width: number) => {
						if (width <= 6) return renderLines(width);
						return renderLines(width - 2).map((line) => ` ${line}`);
					},
					dispose: () => {
						if (activeHost === ui) {
							activeHost = undefined;
							clearWatchTimer();
						}
					},
				};
			},
			{ placement: "belowEditor" },
		);
	};

	pi.on("session_start", async (_event, ctx) => syncWidget(ctx));
	pi.on("session_switch", async (_event, ctx) => syncWidget(ctx));
	pi.on("agent_end", async (_event, ctx) => {
		activeCtx = ctx;
		activeHost?.requestRender();
	});
	pi.on("turn_end", async (_event, ctx) => {
		activeCtx = ctx;
		activeHost?.requestRender();
	});
	pi.on("message_end", async (_event, ctx) => {
		activeCtx = ctx;
		activeHost?.requestRender();
	});
	const wakeIfChanged = () => {
		if (!activeCtx) return;
		if (!shouldShow()) {
			syncWidget(activeCtx);
			return;
		}
		if (!activeHost || wakeScheduled) return;
		const sig = computeSig();
		if (!sig || sig === lastRenderedSig || sig === lastNotifiedSig) return;
		lastNotifiedSig = sig;
		wakeScheduled = true;
		queueMicrotask(() => {
			wakeScheduled = false;
			activeHost?.requestRender();
		});
	};
	const syncFromHost = () => {
		if (activeCtx) syncWidget(activeCtx);
	};
	(globalThis as any)[FOOTER_WAKE_KEY] = wakeIfChanged;
	(globalThis as any)[FOOTER_SYNC_KEY] = syncFromHost;

	pi.on("model_select" as any, async (_event: any, ctx: ExtensionContext) => {
		activeCtx = ctx;
		activeHost?.requestRender();
	});
	pi.on("thinking_level_changed" as any, async (_event: any, ctx: ExtensionContext) => {
		if (ctx) activeCtx = ctx;
		activeHost?.requestRender();
	});
	pi.on("session_shutdown", async () => {
		clearWatchTimer();
		if ((globalThis as any)[FOOTER_WAKE_KEY] === wakeIfChanged) {
			delete (globalThis as any)[FOOTER_WAKE_KEY];
		}
		if ((globalThis as any)[FOOTER_SYNC_KEY] === syncFromHost) {
			delete (globalThis as any)[FOOTER_SYNC_KEY];
		}
		activeHost = undefined;
		activeCtx = undefined;
	});

	pi.registerCommand("polish-footer", {
		description: "切换 omp-polish 富状态栏挂件：auto（非 Tern 自动启用）/ on / off",
		getArgumentCompletions: (prefix) =>
			MODES.filter((v) => v.startsWith(prefix)).map((v) => ({ value: v, label: v })),
		handler: async (args, ctx) => {
			const choice = (args.trim() || (await ctx.ui.select("omp-polish 状态栏", [...MODES]))) as FooterMode | undefined;
			if (!choice) return;
			if (!MODES.includes(choice)) {
				ctx.ui.notify("用法：/polish-footer auto|on|off", "error");
				return;
			}
			saveFooterMode(resolvedConfigPath, choice);
			mode = choice;
			syncWidget(ctx);
			ctx.ui.notify(`omp-polish 状态栏：${mode}`, "info");
		},
	});
}