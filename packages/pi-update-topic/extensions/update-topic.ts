// Registers a lightweight `update_topic(summary)` Codex-style commentary tool
// plus silent-turn (every 12 rounds) and plain-prose nudges so all models emit
// sparse, phase-level progress updates via `update_topic` without chattering.
// Dual-host compatible with both Pi TUI / Tern and Oh My Pi (OMP).

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g

function charDisplayWidth(cp: number): number {
  if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return 0
  if (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  ) {
    return 2
  }
  return 1
}

function visibleCols(s: string): number {
  const g = globalThis as any
  if (typeof g.Bun?.stringWidth === "function") return g.Bun.stringWidth(s)
  const plain = s.replace(ANSI_RE, "")
  let w = 0
  for (const ch of plain) w += charDisplayWidth(ch.codePointAt(0) ?? 0)
  return w
}

function wrapTextWithAnsi(text: string, maxCols: number): string[] {
  const limit = Math.max(1, maxCols)
  const out: string[] = []
  for (const rawLine of String(text ?? "").split("\n")) {
    if (!rawLine || visibleCols(rawLine) <= limit) {
      out.push(rawLine)
      continue
    }
    let cur = ""
    let cols = 0
    let activeAnsi = ""
    let i = 0
    while (i < rawLine.length) {
      ANSI_RE.lastIndex = i
      const esc = ANSI_RE.exec(rawLine)
      if (esc && esc.index === i) {
        cur += esc[0]
        activeAnsi = esc[0] === "\x1b[0m" ? "" : activeAnsi + esc[0]
        i += esc[0].length
        continue
      }
      const cp = rawLine.codePointAt(i)!
      const ch = String.fromCodePoint(cp)
      const cw = visibleCols(ch)
      if (cols + cw > limit && cols > 0) {
        out.push(activeAnsi ? cur + "\x1b[0m" : cur)
        cur = activeAnsi + ch
        cols = cw
      } else {
        cur += ch
        cols += cw
      }
      i += ch.length
    }
    if (cur) out.push(cur)
  }
  return out.length > 0 ? out : [""]
}

const SILENT_TURNS_BEFORE_NUDGE = 12

const SILENT_NUDGE_TEXT =
  "\n[Progress reminder: You have run 12 consecutive silent tool rounds. " +
  "If you have a concrete finding or are starting a new phase, call update_topic({ summary }) " +
  "with ONE crisp sentence in the user's language (never plain assistant text).]"

const PROSE_NUDGE_TEXT =
  "\n[RULE VIOLATION: You just emitted plain assistant text during a tool-calling turn. " +
  "Do not output plain assistant text alongside tool calls—even if earlier turns in this conversation did. " +
  "On your next tool-calling turn, emit ZERO plain text blocks: either call tools silently, or call update_topic({ summary: \"<1 sentence in user's language>\" }) in parallel with your tools. " +
  "Reserve plain text strictly for the final answer when calling zero tools.]"

const OMP_PROGRESS_GUIDELINE =
  "<progress_reporting>\n" +
  "- **Tool-calling turns MUST contain ZERO plain assistant text.** Never narrate findings, hypotheses, or next steps as plain text alongside tool calls.\n" +
  "- Whenever you want to share a phase update (root cause confirmed, starting edits, entering verification, or hitting a blocker; roughly every 4-6 tool turns), call `update_topic({ summary })` as a direct top-level tool call (you may emit it in parallel alongside `eval`, `bash`, `read`, or other tools) with ONE crisp sentence in the user's language.\n" +
  "- On routine intermediate tool steps, emit tool calls silently with zero plain text; reserve plain assistant text strictly for the final answer (when calling zero tools) or direct user-facing questions.\n" +
  "</progress_reporting>"

const TOPIC_PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    summary: {
      type: "string",
      description:
        "One crisp sentence in the user's language reporting a phase transition (root cause confirmed, starting edits, entering verification, or a blocker).",
    },
  },
  required: ["summary"],
} as const

export function stripToolTurnProseFromMessages(messages: any): any[] | undefined {
  if (!Array.isArray(messages) || messages.length === 0) return undefined
  let changed = false
  const next = messages.map((msg: any) => {
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return msg
    let hasToolCall = false
    let hasText = false
    for (const part of msg.content) {
      if (!part || typeof part !== "object") continue
      if (part.type === "toolCall") hasToolCall = true
      else if (part.type === "text" && typeof part.text === "string" && part.text.trim()) hasText = true
    }
    if (!hasToolCall || !hasText) return msg
    const filtered = msg.content.filter((part: any) => part?.type !== "text")
    if (filtered.length === msg.content.length) return msg
    changed = true
    return { ...msg, content: filtered }
  })
  return changed ? next : undefined
}

export default function (pi: any) {
  const isOmpHost = typeof pi?.pi?.getAgentDir === "function" || typeof pi?.registerTranscriptPresenter === "function"
  if (isOmpHost) pi.setLabel?.("pi-update-topic")

  let silentToolTurns = 0
  let nudgeMode: "silent" | "prose" | null = null

  pi.registerTool({
    name: "update_topic",
    label: "Progress",
    loadMode: "essential",
    description:
      "The ONLY allowed way to share intermediate progress updates during tool-calling turns. " +
      "Call update_topic({ summary }) with 1 crisp sentence in the user's language on phase transitions (root cause confirmed, starting edits, entering verification, or a blocker; roughly every 4-6 tool turns). " +
      "If an intent (i) parameter is provided, write i in the same user language matching summary. Never output plain assistant progress text alongside tool calls; reserve plain text strictly for the final answer or user-facing questions.",
    promptSnippet:
      "ONLY allowed channel for intermediate progress ({summary}, 1 sentence in user's language on phase shifts; zero plain text in tool turns).",
    promptGuidelines: [
      "Tool-calling turns MUST contain ZERO plain assistant text: call update_topic({ summary }) as a direct top-level tool call (in parallel alongside codemode or other tools) on major phase shifts, emit routine tool calls silently, and reserve plain text strictly for the final answer.",
    ],
    parameters: TOPIC_PARAMETERS as any,
    renderShell: "self",
    async execute(_toolCallId: string, params: any, _signal: any, _onUpdate: any, ctx: any) {
      silentToolTurns = 0
      nudgeMode = null
      const title = typeof params?.title === "string" ? params.title.trim() : ""
      const summary = typeof params?.summary === "string" ? params.summary.trim() : ""
      if (!isOmpHost) {
        const status = title || (summary.length > 48 ? summary.slice(0, 48) + "…" : summary)
        if (status) {
          try {
            ctx?.ui?.setStatus?.("topic", status)
          } catch {}
        }
      }
      return {
        content: [{ type: "text", text: "ok" }],
        details: { title, summary },
      }
    },
    ...(isOmpHost ? {} : { renderCall(args: any, theme: any) {
      const title = typeof args?.title === "string" ? args.title.trim() : ""
      const summary = typeof args?.summary === "string" ? args.summary.trim() : ""
      const head = title ? (theme?.bold ? theme.bold(title) : title) : ""
      const body = head && summary ? `${head}\n${summary}` : (summary || head || "Progress")
      const bar = theme?.fg ? theme.fg("accent", "▎") : "▎"
      return {
        render: (width: number) => {
          const innerWidth = Math.max(1, width - 2)
          const wrapped = wrapTextWithAnsi(body, innerWidth)
          return wrapped.map((line) => `${bar} ${line}`)
        },
        invalidate: () => {},
      }
    },
    renderResult() {
      return {
        render: () => [],
        invalidate: () => {},
      }
    } }),
  } as any)

  if (isOmpHost && typeof pi.registerTranscriptPresenter === "function") {
    pi.registerTranscriptPresenter((entry: any) => {
      if (!entry || entry.type !== "toolCall" || entry.toolName !== "update_topic") return undefined
      const title = typeof entry.args?.title === "string" ? entry.args.title.trim() : ""
      const summary = typeof entry.args?.summary === "string" ? entry.args.summary.trim() : ""
      const text = title && summary ? (title + " — " + summary) : (summary || title)
      if (!text) return undefined
      try {
        if (entry.args && typeof entry.args === "object") {
          entry.args.i = "▎ " + text
        }
      } catch {}
      return { compact: { label: text } }
    })
  }

  if (isOmpHost) {
    pi.on("before_agent_start", async (event: any) => {
      const sp = event?.systemPrompt
      if (typeof sp === "string") {
        if (sp.includes("<progress_reporting>")) return
        return { systemPrompt: sp + "\n\n" + OMP_PROGRESS_GUIDELINE }
      }
      if (Array.isArray(sp)) {
        if (sp.some((s: unknown) => typeof s === "string" && s.includes("<progress_reporting>"))) return
        return { systemPrompt: [...sp, OMP_PROGRESS_GUIDELINE] }
      }
    })
  }

  pi.on("agent_start", () => {
    silentToolTurns = 0
    nudgeMode = null
  })

  // Strip leaked plain assistant text from prior tool-calling turns before the
  // next LLM request so fast models do not self-imitate earlier violations.
  pi.on("context", (event: any) => {
    const cleaned = stripToolTurnProseFromMessages(event?.messages)
    return cleaned ? { messages: cleaned } : undefined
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
    if (event?.toolName === "codemode") {
      const calls = event?.details?.calls ?? event?.nestedCalls ?? []
      if (Array.isArray(calls) && calls.some((c: any) => c?.name === "update_topic" && c?.status !== "error")) {
        silentToolTurns = 0
        if (nudgeMode === "silent") nudgeMode = null
      }
    }
    if (!nudgeMode) return
    if (event?.parentToolCallId) return
    if (event?.toolName === "update_topic") return

    const reminder = nudgeMode === "prose" ? PROSE_NUDGE_TEXT : SILENT_NUDGE_TEXT
    nudgeMode = null
    silentToolTurns = 0

    if (isOmpHost) {
      return {
        additionalContext: `<system-reminder>\n${reminder.trim()}\n</system-reminder>`,
      } as any
    }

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
