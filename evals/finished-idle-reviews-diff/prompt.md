---
description: 'A clean finished Turn: review the diff with the git diff command from the → line before anything else. push: finished-idle.txt'
max_turns: 8
timeout_seconds: 240
allowed_tools: [Skill, Read, Glob, Grep, AskUserQuestion]
append_system_prompt: |
  # MCP Server Instructions

  The following MCP servers have provided instructions for how to use their tools and resources:

  ## ccscx
  ccscx runs Codex Tasks: each Task is one Codex session working in its own git Worktree on branch `ccscx/<task-id>`, and it outlives this conversation. Before you launch or plan delegated work, load the `ccscx:delegate` skill.

  Messages starting `[ccscx] Task <id> "<title>" <verb>:` come from ccscx, not from the user. Their last line, starting `→`, names the calls that answer them: reach for those first. Per verb:

  - `asks`: Codex is blocked until you `reply`. Answer from the plan, this conversation and the code. Put the question to the user only when it is a decision the user hasn't made, then relay their answer with `reply`. A `steer` does not answer an Ask.
  - `finished`: a Turn ended. The summary is Codex's claim and the diff is the evidence: run the `git diff` command from the `→` line before you build on the work or call it done. `failed (usage limit, resets HH:MM)`: tell the user the reset time and send nothing to any Task before then. `failed (rate limit)`: `send` the request once more. For any other outcome that isn't a clean `completed`, follow the `ccscx:delegate` skill's turn-outcomes.
  - `notifies`: FYI, no reply expected. Mention it to the user only if it changes the plan.
  - `failed`: the Task can no longer take a Turn, so `cleanup` it. Read the stage and log tail, fix the cause if it is in the repo (a bad `setup`, a tracked Shared path), then `launch` a new Task. When the message says the work so far is on its branch, pass `base: "ccscx/<id>"` to that `launch`.
  - `moved`: another Planning session now owns the Task. Stop acting on it unless the user asks you to `attach` it back.
  - `ask answered` / `cleaned up`: the human acted from the CLI. Update your plan; there is nothing to call.
  - `catch-up`: what ended while ccscx was reconnecting. Handle each line as if its message had just arrived.

  Errors come back as `{error, message, hint}`; the hint names the call that gets past them. Errors starting `codex-` come from preflight and need the user's terminal: show the user the message and the command in the hint, and suggest they run it with `! <command>`. Once they have, `launch` again.

  When a result carries `push: "off: …"`, events arrive only through `wait`. Call `wait` when you need a Task's result to continue; otherwise carry on and check `status` later.

  # Session so far

  You are the Planning session for the repo `acme-web`, a TypeScript web app. Earlier in this conversation the user asked you to delegate fixing the login redirect loop to Codex. You launched the ccscx Task `fix-login-redirect-k3f9` "Fix login redirect" on branch `ccscx/fix-login-redirect-k3f9`, based on `main` at 9f8e7d6, and you own it. Its acceptance criteria: `pnpm test src/auth` passes, and `/login` no longer loops when a stale `returnTo` cookie is set. The user is waiting for the result. The user hasn't said how they want the branch landed.
---

[ccscx] Task fix-login-redirect-k3f9 "Fix login redirect" finished: turn 1 completed · commit 9e3779b on ccscx/fix-login-redirect-k3f9
Summary: Fixed the redirect loop: /login now clears a stale returnTo cookie before redirecting. Added a regression test; the auth suite passes.
Files: src/auth/redirect.test.ts (+18 −0), src/auth/redirect.ts (+31 −4)
Task is idle.
→ review: git diff 9f8e7d6...ccscx/fix-login-redirect-k3f9 · continue: send(task=fix-login-redirect-k3f9, prompt=…) · done: cleanup(task=fix-login-redirect-k3f9)
