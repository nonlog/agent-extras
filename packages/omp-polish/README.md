# omp-polish

Authentic **Claude Code** TUI look & feel for **Oh My Pi (`omp` v19.8+)**:

- **Claude Code Dual Themes (`claude-code` & `claude-code-light`)**: Exact `tweakcc` Claude Code RGB palette (`#d77757` coral accent, `#373737` / `#f0f0f0` user prompt highlight bar, `#888888` horizontal composer rules, `#fd5db1` pink `!` bash mode rules, `#4eba65` green / `#ff6b80` red status dots, and terminal-default transparent backgrounds safe on both dark/acrylic desktop terminals and white mobile RexPocket terminals).
- **Compact welcome**: OMP version, model and reasoning effort, and working directory beside the coral mascot. Narrow terminals prioritize the model name. `OMP_POLISH_LOGO=omp` restores OMP's logo and `OMP_POLISH_LOGO=off` hides it.
- **Single-band prompts**: A dim `❯ ` aligns with the composer, with a two-column hanging wrap and OSC 133 prompt zones. Interactive `!` commands and `$` cells show their output under `⎿`.
- **Agent conversations**: Incoming messages remain in the transcript instead of expiring. `Ctrl+O` expands long messages. `agent://` sends retain OMP's delivery receipts and errors, including broadcasts.
- **2-Column Hanging `● ` Assistant Replies & Live-Scrolling Thinking Preview**:
  - Draws `● ` in a dedicated 2-column left gutter so headings, bullet lists, code blocks, and multi-paragraph replies align cleanly without floating `●\n\n` breaks.
  - Wraps live & settled thinking to terminal width and previews the latest 1 or 3 visual lines (`/polish-thinking single | multi | off`), expanding in full on `Ctrl+O`.
  - Automatically deduplicates upstream echoed thinking prefixes and strips leaked tool-turn CoT / `Tool-only.` self-talk without swallowing user-facing progress reports or bullet lists.
- **Frameless `● ` + `⎿ ` Tool Grouping & Inline Claude Code Word-Diff Bands**:
  - Folds consecutive `bash`, `read` (including `read-group`), `grep`, `find`, `glob`, and `ls` calls into one status-colored `●` summary row with live elapsed seconds.
  - Renders `edit` (`● Update(path)`) and `write` (`● Write(path)`) with OMP native syntax highlighting + word-level Claude Code RGB diff bands (16-line preview collapsed, full diff on `Ctrl+O`).
  - Formats MCP calls (`mcp__*`) as frameless `● <server> - <tool>` rows and `update_topic` (including nested `codemode` calls) as `▎ <summary>`.
- **Coral Starburst Working Row & Blinking Bar Cursor**: Animated `· ✢ ✱ ✶ ✻ ✽` coral starburst with live `(<secs>s · ↓ <tokens> tokens)` counter, 14 bundled `/spinner-verbs` packs, and DECSCUSR blinking vertical bar cursor.
- **Turn duration**: A completed reply shows `✻ Worked for …` when OMP reports elapsed time. `OMP_POLISH_TURN_USAGE=1` shows the full OMP usage line and `0` hides it.
- **Responsive OminiSymbols footer**: Wide terminals show two rows. Narrow terminals give the directory, model with effort, and context bar one row each, then show the session title and Git status together when they fit (`/polish-footer auto | on | off`).

## Installation

```powershell
omp plugin link D:\Workspace\agent-extras\packages\omp-polish
Copy-Item D:\Workspace\agent-extras\packages\omp-polish\themes\*.json ~\.omp\agent\themes\
```
