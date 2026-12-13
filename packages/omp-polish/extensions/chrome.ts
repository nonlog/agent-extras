import type { ComposerChromeContext, ComposerShape, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

const SPINNER_VERB = Symbol.for("pi-spinner-verbs.verb");
const SPINNER_VERB_CONSUMER = Symbol.for("pi-spinner-verbs.verb.consumer");

function formatTokens(n: number): string {
	return n < 1000 ? `${n}` : `${(n / 1000).toFixed(1)}k`;
}

function toolPhase(name: string, args: any): string {
	const rawPath = String(args?.path ?? args?.file_path ?? "");
	const file = rawPath.split(/[\\/]/).pop() ?? "";
	switch (name) {
		case "bash":
			return `Running ${String(args?.command ?? "").split(/\r?\n/)[0].slice(0, 60)}`;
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

function fullRule(cx: ComposerChromeContext): string {
	return cx.border(cx.box.horizontal.repeat(cx.width));
}

/** Claude Code-style composer shape with ❯ prompt and no built-in status bar (replaced by omp-polish footer). */
const polishComposerShape: ComposerShape & { readonly label: string } = {
	id: "omp-polish",
	label: "OMP Polish (Claude)",
	description: "Clean horizontal rules with ❯ prompt; hides built-in status band for omp-polish footer",
	bottomBar: "none",
	sideBorders: false,
	gutter: "❯ ",
	paddingX: 0,
	sideWidth: (paddingX) => paddingX,
	top: fullRule,
	row: (cx) => [cx.gutter + cx.text + cx.pad],
	bottom: fullRule,
};

export default function ompPolishChrome(pi: ExtensionAPI) {
	pi.setLabel("omp-polish: chrome");
	pi.registerComposerShape(polishComposerShape);

	let tokens = 0;
	let streamed = 0;
	let phase = "Thinking";
	let timer: ReturnType<typeof setInterval> | undefined;

	const show = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		const verb = (globalThis as any)[SPINNER_VERB] as string | undefined;
		const outTokens = tokens + Math.round(streamed / 4);
		const label = verb ? `${verb}…` : `${phase}…`;
		// Plain text (no raw ANSI) so both Tern native UI and terminal shimmer render cleanly.
		ctx.ui.setWorkingMessage(outTokens > 0 ? `${label} · ↓ ${formatTokens(outTokens)} tokens` : label);
	};

	const stopTimer = () => {
		if (timer) {
			clearInterval(timer);
			timer = undefined;
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		(globalThis as any)[SPINNER_VERB_CONSUMER] = true;
		if (process.env.OMP_POLISH_COMPOSER !== "0") {
			ctx.ui.composer?.setShape("omp-polish");
		}
	});

	pi.on("agent_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		tokens = 0;
		streamed = 0;
		phase = "Thinking";
		show(ctx);
		stopTimer();
		timer = setInterval(() => show(ctx), 1000);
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
	});

	pi.on("message_end", async (event) => {
		if (event.message.role !== "assistant") return;
		tokens += (event.message as any).usage?.output ?? 0;
		streamed = 0;
	});

	pi.on("tool_execution_start", async (event, ctx) => {
		if (!ctx.hasUI) return;
		phase = toolPhase(event.toolName, event.args);
		show(ctx);
	});

	pi.on("tool_execution_end", async () => {
		phase = "Thinking";
	});

	pi.on("agent_end", async (_event, ctx) => {
		stopTimer();
		if (ctx.hasUI) ctx.ui.setWorkingMessage();
	});

	pi.on("session_shutdown", async () => {
		stopTimer();
		delete (globalThis as any)[SPINNER_VERB_CONSUMER];
	});
}
