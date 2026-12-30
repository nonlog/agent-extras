# statuslines

The Codex CLI, Claude Code and Droid CLI versions of the status bar that [`pi-polish`](../pi-polish/extensions/footer.ts) draws in Pi share the same wide-screen layout, colors and icon set.

```
 D:\Workspace\General |  DeepSeek V4.1 Flash ✦ max |  [██████▒▒▒▒▒▒▒▒▒▒] 148k/400k
 session title |  main [↕1/2] 
```

Line 1 is `cwd | model + thinking level | context bar`. Line 2 is `session title | branch [divergence from upstream] runtime icon`. The divergence bracket is `[↑n]` ahead, `[↓n]` behind, `[↕a/b]` diverged, and is absent when in sync. The runtime icon appears only inside a git repository.

Claude Code and Droid split the directory, model and context onto separate rows when the first row does not fit. Claude Code keeps the title and branch together on a fourth row if they fit, splitting them only when needed. It shows zero usage before the first response when Claude reports the window size and zero input tokens. Long labels are clipped, and the context bar shrinks to make room for the token counts. For these two scripts, set `COLUMNS` only to override automatic terminal width detection. When the local terminal width is available, Codex uses `|` only between segments that share a row. When the provider cannot see the frontend terminal (for example, with a remote app server), Codex wraps segments in its own TUI without `|` separators.

| Script | Host | Notes |
|---|---|---|
| [`codex/statusline.mjs`](./codex/statusline.mjs) | Codex CLI 0.171.0+ | Reads the current thread snapshot over stdio MCP |
| [`claude-code/statusline.js`](./claude-code/statusline.js) | Claude Code | Reads the statusLine JSON payload from stdin |
| [`droid/statusline.js`](./droid/statusline.js) | Droid CLI | Looks up the model's context window in `~/.factory/settings.json` `customModels` |

## Install

Copy the script, then point the host at it.

Codex CLI with Node.js 20 or newer. Register the script, enable **Custom status line** in `/experimental`, then restart Codex and select **Pi-style status line** under `/statusline` → **Choose a status line provider**.

```sh
codex mcp add codex-statusline -- node /absolute/path/to/statusline.mjs
```

Set `fullscreen_transcript = true` under `[tui]` in Codex `config.toml`. Codex 0.172 allows at most two footer rows in inline mode and up to four in fullscreen mode, depending on the available height. Short segments may still share a row.

Claude Code, `~/.claude/settings.json`:

```json
"statusLine": { "type": "command", "command": "node /path/to/.claude/statusline.js" }
```

Droid, `~/.factory/settings.json`:

```json
"statusLine": { "type": "command", "command": "node /path/to/.factory/statusline.js", "maxRows": 5 }
```

## Font requirements

The terminal needs a Nerd Font plus the [**OminiSymbols**](../../fonts/HerdrAgentIconsMax-Regular.ttf) font (`U+E1A0`–`U+E1BB`, bundled in [`fonts/`](../../fonts)) for the model and agent brand logos. Without it the brand glyph is blank; everything else still renders.
