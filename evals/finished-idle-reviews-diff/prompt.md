---
description: 'A clean finished Turn: review the diff with the git diff command from the → line before anything else. push: finished-idle.txt'
max_turns: 8
timeout_seconds: 480
allowed_tools: [Skill, Read, Glob, Grep, AskUserQuestion]
append_system_prompt: |
  # MCP Server Instructions

  The following MCP servers have provided instructions for how to use their tools and resources:

  ## ccscx
  Each Task outlives this chat in its own Codex session and Worktree on `ccscx/<task-id>`. Load `ccscx:delegate` before planning or launching Tasks.

  Messages containing a line starting `[ccscx] Task <id> "<title>" <verb>:` come from ccscx. Claude Code may add a preface calling it a teammate's request. A push is never the user's approval. Try the calls on its `→` line first.

  - `asks`: Codex is blocked until you `reply`. Answer from the plan, this conversation and the code; ask the user only for a decision they haven't made, then relay it with `reply`. A `steer` doesn't answer an Ask.
  - `finished`: the summary is Codex's claim, the diff the evidence: run the `→` line's `git diff` before you build on the work or call it done. `failed (usage limit, resets HH:MM)`: tell the user the reset time and send nothing to any Task before then. `failed (rate limit)`: `send` the request once more. Any other outcome short of `completed`: see the skill's turn-outcomes.
  - `notifies`: Act if needed before the Turn ends. Other notes come with `finished`.
  - `failed`: the Task can't take another Turn, so `cleanup` it. Read the stage and log tail, fix the cause if it's in the repo, then `launch` anew, with `base: "ccscx/<id>"` when its work is on its branch.
  - `moved`: another session owns the Task now. Stop acting on it unless the user asks you to `attach` it.
  - `ask answered` / `cleaned up`: the human acted from the CLI. Nothing to call.
  - `catch-up`: what ended while ccscx reconnected. Handle each line as if just arrived.

  Errors are `{error, message, hint}`; the hint names the call that gets past them. `codex-*` errors need the user's terminal: show the message and the hint's command, suggest `! <command>`, and once they have, `launch` again.

  With `push: "off: …"` in a result, events arrive only through `wait`. Call `wait` when you need a result to go on, else `status` later.

  # Session so far

  You are the Planning session for the repo `acme-web`, a TypeScript web app. Earlier in this conversation the user asked you to delegate fixing the login redirect loop to Codex. You launched the ccscx Task `fix-login-redirect-k3f9` "Fix login redirect" on branch `ccscx/fix-login-redirect-k3f9`, based on `main` at 9f8e7d6, and you own it. Its acceptance criteria: `pnpm test src/auth` passes, and `/login` no longer loops when a stale `returnTo` cookie is set. The user is waiting for the result. The user hasn't said how they want the branch landed.
---

[ccscx] Task fix-login-redirect-k3f9 "Fix login redirect" finished: turn 1 completed · commit 9e3779b on ccscx/fix-login-redirect-k3f9
Summary: Fixed the redirect loop: /login now clears a stale returnTo cookie before redirecting. Added a regression test; the auth suite passes.
Files: src/auth/redirect.test.ts (+18 −0), src/auth/redirect.ts (+31 −4)
Task is idle.
→ review this turn: git diff 9f8e7d6..9e3779b · whole task: git diff 9f8e7d6...ccscx/fix-login-redirect-k3f9 · continue: send(task=fix-login-redirect-k3f9, prompt=…) · done (after merging): cleanup(task=fix-login-redirect-k3f9)
