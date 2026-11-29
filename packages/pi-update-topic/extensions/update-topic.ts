// Registers a lightweight `update_topic(title, summary)` progress-reporting tool
// modeled after Gemini CLI's Topic Updates so models that stay silent during tool
// loops (Gemini 4, DeepSeek, Muse, Claude) report concise phase progress cleanly.
// Adapted for both native Pi TUI and Tern/tpi (`tern-agents-ui`).

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"

const TOPIC_PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    title: {
      type: "string",
      description: "Short phase title in the user's language (3-12 words), e.g. '定位 Helium 配置问题'.",
    },
    summary: {
      type: "string",
      description: "Concise 1-2 sentence progress update covering what was found and what you are doing next.",
    },
  },
  required: ["title", "summary"],
} as const

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "update_topic",
    label: "Progress",
    description:
      "Publish a brief phase progress update to the user during multi-step work (title + 1-2 sentence summary). " +
      "Call at the start of a multi-step task, when transitioning phases (every 3-6 tool calls), or on unexpected blockers. " +
      "Skip if you already wrote a brief visible progress note in text in the same turn.",
    promptSnippet:
      "Report concise phase progress ({title, summary}) on multi-step tasks (start, phase changes, or every 3-6 tool calls).",
    parameters: TOPIC_PARAMETERS as any,
    async execute(_toolCallId: string, params: any, _signal: any, _onUpdate: any, ctx: any) {
      const title = typeof params?.title === "string" ? params.title.trim() : ""
      const summary = typeof params?.summary === "string" ? params.summary.trim() : ""
      if (title) {
        try {
          ctx?.ui?.setStatus?.("topic", title)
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
      const head = title ? (theme?.bold ? theme.bold(title) : title) : "Progress"
      const text = summary ? `${head}\n${summary}` : head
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
