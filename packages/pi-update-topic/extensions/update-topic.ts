// Registers a lightweight `update_topic(summary)` Codex-style commentary tool
// so models that stay silent during tool loops (Gemini 4, DeepSeek, Muse, Claude)
// emit concise, high-signal delta updates without redundant headers or filler.
// Adapted for both native Pi TUI and Tern/tpi (`tern-agents-ui`).

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"

const TOPIC_PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    summary: {
      type: "string",
      description:
        "One crisp Codex-style sentence in the user's language stating the concrete finding/root cause just confirmed and the immediate next step. Never restate a plan or repeat what you are still searching.",
    },
  },
  required: ["summary"],
} as const

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "update_topic",
    label: "Progress",
    description:
      "Emit a single concise Codex-style progress sentence ({summary}) during multi-step work. " +
      "Call ONLY when you have a concrete new finding/root cause, right before a non-trivial edit/command, or on a real blocker. " +
      "NEVER call on a fixed step count, NEVER repeat what you are still searching/checking without new facts, and skip if you already wrote visible text in this turn.",
    promptSnippet:
      "Emit 1 concise Codex-style sentence ({summary}) ONLY on concrete new findings, before edits, or on blockers; never repeat plans.",
    parameters: TOPIC_PARAMETERS as any,
    async execute(_toolCallId: string, params: any, _signal: any, _onUpdate: any, ctx: any) {
      const title = typeof params?.title === "string" ? params.title.trim() : ""
      const summary = typeof params?.summary === "string" ? params.summary.trim() : ""
      const status = title || (summary.length > 48 ? summary.slice(0, 48) + "…" : summary)
      if (status) {
        try {
          ctx?.ui?.setStatus?.("topic", status)
        } catch {}
      }
      return {
        content: [{ type: "text", text: "ok" }],
        details: { title, summary },
      }
    },
    renderCall(args: any, theme: any) {
      const title = typeof args?.title === "string" ? args.title.trim() : ""
      const summary = typeof args?.summary === "string" ? args.summary.trim() : ""
      const head = title ? (theme?.bold ? theme.bold(title) : title) : ""
      const text = head && summary ? `${head}\n${summary}` : (summary || head || "Progress")
      return {
        render: () => [text],
        invalidate: () => {},
      }
    },
    renderResult() {
      return {
        render: () => [],
        invalidate: () => {},
      }
    },
  } as any)

  pi.on("agent_end", (_event: any, ctx: any) => {
    try {
      ctx?.ui?.setStatus?.("topic", undefined)
    } catch {}
  })
}
