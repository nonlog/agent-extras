# omp-polish

Oh My Pi (`omp` 19.5+) adaptation of [`pi-polish`](../pi-polish): Claude Code-style compact tool grouping, live working status line, optional rich footer widget, and file-tool guidelines built on OMP's native reactive TUI / Tern extension APIs.

## What's adapted vs. native in OMP

| Feature | `pi-polish` (Pi) | `omp-polish` (OMP 19.5+) |
|---|---|---|
| Consecutive `bash`/`read`/`grep`/`find`/`glob`/`ls` folding | Custom `ToolRenderers` | Native `pi.registerTranscriptPresenter` (`compact` + `hidden`), works in both plain terminals and Tern |
| Generic / MCP / `codemode` compact rows | Custom `ToolRenderers` | Native `pi.registerTranscriptPresenter` with error preservation and `ctrl+o` full expansion |
| `edit` / `write` syntax-highlighted diffs | Custom Shiki `DiffView` | Delegates to OMP's native rich diff cards (`"full"`) |
| File-tool guidelines (`read`/`edit`/`write` over `bash`) | `before_agent_start` `toolGuidelines` | `before_agent_start` `systemPrompt` append |
| Live working status line (phase + output tokens + `pi-spinner-verbs` interop) | ANSI `setWorkingMessage` + `setWorkingIndicator` | Plain-text `setWorkingMessage` (works cleanly with OMP shimmer + Tern native working row) |
| `❯` prompt composer chrome | Prototype-patched `CustomEditor` | Registers `"omp-polish"` via `pi.registerComposerShape` (or use OMP's built-in `claude` shape) |
| Rich 2-line footer (`cwd \| brand Model level \| 16-cell bar`, `session \| branch [↑N] runtime`) | Prototype-patched `FooterComponent` | `belowEditor` `ExtensionRows` widget via `ctx.ui.setWidget` + `/polish-footer auto\|on\|off` (`auto` skips Tern) |
| Image paste `[Image #N]` chips | Patched `Editor` paste registry | Handled natively by OMP's composer |
| Collapsed thinking blocks | Patched `AssistantMessageComponent` | Handled natively by OMP (`hideThinkingBlock`) |
| Custom crab header | `ctx.ui.setHeader` | Not hookable in OMP 19.5 (`setHeader` is a no-op) |

## Installation

1. Link or copy `packages/omp-polish` into `~/.omp/agent/extensions/omp-polish`:
   ```powershell
   New-Item -ItemType Junction -Path "$HOME\.omp\agent\extensions\omp-polish" -Target "<path-to-agent-extras>\packages\omp-polish"
   ```
2. Enable transcript presenters in `~/.omp/agent/config.yml`:
   ```yaml
   extensionRenderers:
     transcriptPresenters: true
   ```
3. Restart `omp` or run `/reload`.

## Commands & Environment Variables

- `/polish-footer auto|on|off` — toggle the rich 2-line `belowEditor` status widget (persisted in `~/.omp/agent/omp-polish.json`; `auto` enables it in plain terminals and disables it inside Tern).
- `OMP_POLISH_COMPOSER=1` — automatically switch the terminal composer to the `omp-polish` (`❯`) shape on session start.

## Testing

```powershell
bun test packages/omp-polish/tests/omp-polish.test.ts
```
