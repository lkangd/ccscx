# One Supervisor per repo, with a Codex app-server that outlives it

Tasks have to outlive the Planning session, and each Turn's auto-commit and Registry update have to happen when the Turn ends, even if no one is Attached. So each repo gets one detached ccscx **Supervisor**. It is the only writer of Task state and the only client of its own `codex app-server --listen unix://…`. That app-server runs in its own process group, so a Supervisor crash or upgrade never costs a running Turn: the restarted Supervisor rejoins every thread with `thread/resume` and receives any pending Asks again. The Planning session uses a thin stdio MCP server for Task ownership and control. It's a child of Claude Code and therefore the only process the inbox socket reliably accepts posts from.

For read-only Transcripts, the Task pane mod starts `ccscx transcript` as a CLI child. Like `ccscx tail`, it connects to the Supervisor without an owner and does not attach, take over, or post to the inbox. The CLI child streams output to the pane independently of MCP tool calls and lets the pane stop the subscription when it closes or changes Tasks.

## Considered Options

- **One supervisor and app-server per Task**: better isolation and per-Task environment, but N processes and no single place to route Asks or enforce caps.
- **No ccscx daemon** (the app-server is the only detached process, and the Attached client does Turn-end work lazily): auto-commits get delayed, the Registry drifts while no one is Attached, and concurrent Planning sessions race to do the same work.
- **One global Supervisor across repos**: doesn't fit a Registry that lives per repo.
- **Attaching to Codex's own managed daemon**: it auto-updates and restarts mid-work, and it is shared with the user's TUI.
