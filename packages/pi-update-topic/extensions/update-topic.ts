// Registers a lightweight `update_topic(summary)` Codex-style commentary tool
// plus silent-turn and plain-prose nudges so all models (Gemini, Muse, Claude,
// DeepSeek, GPT) consistently emit intermediate progress via `update_topic`
// during tool loops rather than mixing plain text and topic cards.
// Adapted for both native Pi TUI and Tern/tpi (`tern-agents-ui`).

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { wrapTextWithAnsi } from "@earendil-works/pi-tui"

const SILENT_TURNS_BEFORE_NUDGE = 2

const SILENT_NUDGE_TEXT =
  "\n[Progress reminder: You have run multiple consecutive silent tool rounds. " +
  "Alongside your next tool call, call update_topic({ summary }) with ONE crisp Codex-style sentence " +
  "in the user's language stating the concrete finding you just confirmed and your immediate next step. " +
  "Do not repeat plans without new facts, and do not emit plain text progress updates during tool turns.]"

const PROSE_NUDGE_TEXT =
  "\n[Progress reminder: Do not output plain assistant text for progress updates during tool-calling turns. " +
  "Emit intermediate progress exclusively via update_topic({ summary }) alongside your tool calls, " +
  "and reserve plain assistant text strictly for the final answer or direct user-facing questions.]"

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
  let nudgeMode: "silent" | "prose" | null = null

  pi.registerTool({
    name: "update_topic",
    label: "Progress",
    description:
      "Emit a single concise Codex-style progress sentence ({summary}) during multi-step work. " +
      "Call once when starting multi-step work, whenever you confirm a concrete finding/root cause, right before edits/installs/commands that change state, or on a blocker. " +
      "Use update_topic exclusively instead of plain assistant text for all intermediate progress updates during tool-calling turns; reserve plain text only for the final answer or direct user-facing questions. " +
      "Never repeat what you are still searching without new facts.",
    promptSnippet:
      "Emit 1 concise Codex-style sentence ({summary}) at multi-step start, on concrete new findings, before state-changing actions, or on blockers (use instead of plain prose in tool turns).",
    parameters: TOPIC_PARAMETERS as any,
    async execute(_toolCallId: string, params: any, _signal: any, _onUpdate: any, ctx: any) {
      silentToolTurns = 0
      nudgeMode = null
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
    nudgeMode = null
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

    if (hasUpdateTopic) {
      silentToolTurns = 0
      nudgeMode = null
    } else if (hasOtherToolCall && hasVisibleText) {
      silentToolTurns = 0
      nudgeMode = "prose"
    } else if (hasOtherToolCall) {
      silentToolTurns += 1
      if (silentToolTurns >= SILENT_TURNS_BEFORE_NUDGE) {
        nudgeMode = "silent"
      }
    } else {
      silentToolTurns = 0
      nudgeMode = null
    }
  })

  pi.on("tool_result", (event: any) => {
    if (!nudgeMode) return
    if (event?.parentToolCallId) return
    if (event?.toolName === "update_topic") return

    const reminder = nudgeMode === "prose" ? PROSE_NUDGE_TEXT : SILENT_NUDGE_TEXT
    nudgeMode = null
    silentToolTurns = 0

    const prevContent = Array.isArray(event?.content) ? event.content : []
    const nextContent = [...prevContent, { type: "text", text: reminder }]
    const result: Record<string, unknown> = { content: nextContent }
    if (event?.structuredContent !== undefined) {
      result.structuredContent = event.structuredContent
    }
    return result as any
  })

  pi.on("agent_end", (_event: any, ctx: any) => {
    silentToolTurns = 0
    nudgeMode = null
    try {
      ctx?.ui?.setStatus?.("topic", undefined)
    } catch {}
  })
}
