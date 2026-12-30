import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const NOTIFY_TIMEOUT_MS = 3000;
const ASK_USER_PROMPT_EVENT = "rpiv:ask-user:prompt";

type AskUserPromptPayload = {
  questions?: Array<{ question?: string }>;
};

function assistantText(message: any): string {
  if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return "";
  return message.content
    .filter((block: any) => block?.type === "text" && typeof block.text === "string")
    .map((block: any) => block.text)
    .join("\n")
    .trim();
}

function questionSummary(data: unknown): string {
  if (!data || typeof data !== "object") return "";
  const questions = (data as AskUserPromptPayload).questions;
  if (!Array.isArray(questions) || questions.length === 0) return "";
  const first = typeof questions[0]?.question === "string" ? questions[0].question.trim() : "";
  if (!first) return "";
  const remaining = questions.length - 1;
  if (remaining <= 0) return first;
  return `${first}\n+${remaining} more ${remaining === 1 ? "question" : "questions"}`;
}

function notifierScript(): string | undefined {
  if (process.env.AI_CLI_NOTIFY_SCRIPT) return process.env.AI_CLI_NOTIFY_SCRIPT;
  const packageScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "shared", "notify.ps1");
  if (existsSync(packageScript)) return packageScript;
  const home = process.env.USERPROFILE || process.env.HOME;
  if (!home) return undefined;
  return path.join(home, ".agent-hooks", "windows-notify", "shared", "notify.ps1");
}

function isWindowsTerminal(): boolean {
  if (!process.env.WT_SESSION?.trim()) return false;
  if (process.env.TERM_PROGRAM?.trim()) return false;
  const otherVars = [
    "REX_SESSION",
    "TERN_SESSION",
    "HERDR_SESSION",
    "WEZTERM_EXECUTABLE",
    "ALACRITTY_SOCKET",
    "KITTY_WINDOW_ID",
    "ConEmuPID",
  ];
  for (const name of otherVars) {
    if (process.env[name]?.trim()) return false;
  }
  return true;
}

function shouldOnlyNotifyInWindowsTerminal(scriptPath: string): boolean {
  const configPath = path.resolve(path.dirname(scriptPath), "..", "notify-config.json");
  if (!existsSync(configPath)) return true;
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8"));
    if (typeof parsed?.onlyInWindowsTerminal === "boolean") {
      return parsed.onlyInWindowsTerminal;
    }
  } catch {
    // Invalid optional config must never break notifications.
  }
  return true;
}

async function notify(payload: Record<string, unknown>): Promise<void> {
  if (process.platform !== "win32") return;
  const script = notifierScript();
  if (!script) return;
  const force = Boolean(payload.force) || process.env.AI_CLI_NOTIFY_FORCE === "1";
  if (!force && shouldOnlyNotifyInWindowsTerminal(script) && !isWindowsTerminal()) return;

  const systemRoot = process.env.SystemRoot || process.env.WINDIR;
  const powershell = systemRoot
    ? path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe";

  await new Promise<void>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        powershell,
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
        { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] },
      );
    } catch {
      resolve();
      return;
    }

    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      resolve();
    };
    const timeout = setTimeout(() => {
      try { child.kill(); } catch {}
      finish();
    }, NOTIFY_TIMEOUT_MS);

    child.once("error", finish);
    child.once("close", finish);
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

export default function (pi: any) {
  const isOmpHost = typeof pi?.pi?.getAgentDir === "function";
  if (isOmpHost) pi.setLabel?.("windows-cli-notify");
  const sourceName = isOmpHost ? "OMP" : "Pi";
  let lastAssistantMessage = "";
  let lastCwd = "";

  pi.on("agent_start", (_event, ctx) => {
    lastAssistantMessage = "";
    lastCwd = ctx.cwd;
  });

  pi.on("turn_end", (event, ctx) => {
    const text = assistantText(event.message);
    if (!text) return;
    lastAssistantMessage = text;
    lastCwd = ctx.cwd;
  });

  pi.events?.on?.(ASK_USER_PROMPT_EVENT, (data: unknown) => {
    const message = questionSummary(data);
    if (!message) return;
    void notify({
      source: sourceName,
      event: "needs_input",
      title: `${sourceName} needs input`,
      message,
      cwd: lastCwd || process.cwd(),
    }).catch(() => {});
  });

  const sendComplete = async (_event: any, ctx: any) => {
    const message = lastAssistantMessage.trim();
    if (!message) return;
    const cwd = lastCwd || ctx.cwd;
    lastAssistantMessage = "";
    await notify({
      source: sourceName,
      event: "complete",
      title: `${sourceName} completed`,
      message,
      cwd,
    });
  };
  pi.on("agent_settled", sendComplete);
  if (isOmpHost) pi.on("agent_end", sendComplete);
}