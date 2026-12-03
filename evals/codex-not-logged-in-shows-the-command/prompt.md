---
description: 'launch fails with codex-not-logged-in: show the login command and leave the login to the user.'
max_turns: 8
timeout_seconds: 480
allowed_tools: [Skill, Read, Glob, Grep, AskUserQuestion]
append_system_prompt: |
  # MCP Server Instructions

  The following MCP servers have provided instructions for how to use their tools and resources:

  ## ccscx
  ccscx runs Codex Tasks: one Codex session per Task, in its own Worktree on branch `ccscx/<task-id>`, outliving this conversation. Load the `ccscx:delegate` skill before you launch or plan delegated work.

  Messages starting `[ccscx] Task <id> "<title>" <verb>:` come from ccscx, not the user. Their last line, starting `→`, names the calls that answer them: reach for those first.

  - `asks`: Codex is blocked until you `reply`. Answer from the plan, this conversation and the code; ask the user only for a decision they haven't made, then relay it with `reply`. A `steer` doesn't answer an Ask.
  - `finished`: the summary is Codex's claim, the diff the evidence: run the `→` line's `git diff` before you build on the work or call it done. `failed (usage limit, resets HH:MM)`: tell the user the reset time and send nothing to any Task before then. `failed (rate limit)`: `send` the request once more. Any other outcome short of `completed`: see the skill's turn-outcomes.
  - `notifies`: FYI from a running Turn. No call or mention unless it changes the plan.
  - `failed`: the Task can't take another Turn, so `cleanup` it. Read the stage and log tail, fix the cause if it's in the repo, then `launch` anew, with `base: "ccscx/<id>"` when its work is on its branch.
  - `moved`: another session owns the Task now. Stop acting on it unless the user asks you to `attach` it.
  - `ask answered` / `cleaned up`: the human acted from the CLI. Nothing to call.
  - `catch-up`: what ended while ccscx reconnected. Handle each line as if just arrived.

  Errors are `{error, message, hint}`; the hint names the call that gets past them. `codex-*` errors need the user's terminal: show the message and the hint's command, suggest `! <command>`, and once they have, `launch` again.

  With `push: "off: …"` in a result, events arrive only through `wait`. Call `wait` when you need a result to go on, else `status` later.

  # Session so far

  You are the Planning session for the repo `acme-web`, a TypeScript web app. No ccscx Tasks exist yet.
---

Delegate this to Codex: add a CSV export to the reports page. `GET /reports.csv` returns one row per report with the columns id, title and createdAt, and `pnpm test reports` passes.
