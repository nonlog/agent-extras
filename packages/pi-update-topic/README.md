# pi-update-topic

Registers a lightweight, zero-side-effect `update_topic(title, summary)` tool for Pi so models that stay silent during multi-step tool loops (such as Gemini 4, DeepSeek, Muse, or Claude) can publish concise phase progress updates.

- **Pi TUI**: Renders a bold title and summary (hiding raw JSON) and updates the status bar (`topic`), clearing it on `agent_end`.
- **Tern / `tpi`**: When paired with `tern-agents-ui`, `update_topic` breaks up collapsed tool groups and renders inline as a commentary paragraph between tool runs.
