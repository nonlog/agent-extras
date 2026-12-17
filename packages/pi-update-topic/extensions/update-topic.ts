// Registers a lightweight `update_topic(summary)` Codex-style commentary tool
// plus a silent-turn nudge so models that stay silent during tool loops (like
// Gemini 4) reliably emit concise, high-signal delta updates without spamming.
// Adapted for both native Pi TUI and Tern/tpi (`tern-agents-ui`).

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { wrapTextWithAnsi } from "@earendil-works/pi-tui"

const SILENT_TURNS_BEFORE_NUDGE = 2

const NUDGE_TEXT =
  "\n[Progress reminder: You have run multiple consecutive silent tool rounds. " +
  "Alongside your next tool call, call update_topic({ summary }) with ONE crisp Codex-style sentence " +
  "in the user's language stating the concrete finding you just confirmed and your immediate next step. " +
  "Do not repeat plans without new facts.]"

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
  let silentToolTurns = 0
  let nudgePending = false

  pi.registerTool({
    name: "update_topic",
    label: "Progress",
    description:
      "Emit a single concise Codex-style progress sentence ({summary}) during multi-step work. " +
      "Call once when starting multi-step work, whenever you confirm a concrete finding/root cause, right before edits/installs/commands that change state, or on a blocker. " +
      "Never repeat what you are still searching without new facts, and skip if you already wrote visible text in this turn.",
    promptSnippet:
      "Emit 1 concise Codex-style sentence ({summary}) at multi-step start, on concrete new findings, before state-changing actions, or on blockers.",
    parameters: TOPIC_PARAMETERS as any,
    async execute(_toolCallId: string, params: any, _signal: any, _onUpdate: any, ctx: any) {
      silentToolTurns = 0
      nudgePending = false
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
        render: (width: number) => wrapTextWithAnsi(text, Math.max(1, width)),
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

  pi.on("agent_start", () => {
    silentToolTurns = 0
    nudgePending = false
  })

  pi.on("message_end", (event: any) => {
    const msg = event?.message
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return

    let hasUpdateTopic = false
    let hasVisibleText = false
    let hasOtherToolCall = false

    for (const part of msg.content) {
      if (!part || typeof part !== "object") continue
      if (part.type === "toolCall") {
        if (part.name === "update_topic") hasUpdateTopic = true
        else hasOtherToolCall = true
      } else if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
        hasVisibleText = true
      }
    }

    if (hasUpdateTopic || hasVisibleText) {
      silentToolTurns = 0
      nudgePending = false
    } else if (hasOtherToolCall) {
      silentToolTurns += 1
      if (silentToolTurns >= SILENT_TURNS_BEFORE_NUDGE) {
        nudgePending = true
      }
    }
  })

  pi.on("tool_result", (event: any) => {
    if (!nudgePending) return
    if (event?.parentToolCallId) return
    if (event?.toolName === "update_topic") return

    nudgePending = false
    silentToolTurns = 0

    const prevContent = Array.isArray(event?.content) ? event.content : []
    const nextContent = [...prevContent, { type: "text", text: NUDGE_TEXT }]
    const result: Record<string, unknown> = { content: nextContent }
    if (event?.structuredContent !== undefined) {
      result.structuredContent = event.structuredContent
    }
    return result as any
  })

  pi.on("agent_end", (_event: any, ctx: any) => {
    silentToolTurns = 0
    nudgePending = false
    try {
      ctx?.ui?.setStatus?.("topic", undefined)
    } catch {}
  })
}
