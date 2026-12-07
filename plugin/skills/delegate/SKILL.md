---
name: delegate
description: Delegate implementation work to Codex as a ccscx Task that runs in its own git worktree and branch, in parallel and in the background. Use when the user says delegate, hand off, or give it to Codex; when a plan has well-specified pieces that can be built in parallel; or to pick up, review, continue or clean up a Task from an earlier session.
---

# Delegate to Codex

A Task is a Codex colleague with its own Worktree, working on branch `ccscx/<task-id>` cut from a base commit. It starts cold: it sees the repo at that commit and your prompt, nothing of this conversation. It keeps running when this session ends, and its results come back to you as `[ccscx]` messages, like a background subagent's.

## 1. Choose Codex or a subagent

Delegate to Codex when the work is **build work with a checkable finish**: a feature, a refactor, a migration, a test suite, with acceptance criteria you can state now. Codex earns its keep when the pieces run in parallel, when the work is long, or when it should keep going after this session.

Use a subagent instead when the work is exploration, research or review, when it needs the uncommitted state of this checkout, when it needs this session's tools or MCP servers, or when it is a few minutes' edit you'd make faster yourself.

Split a plan into Tasks that touch separate files where you can. Two Tasks editing the same files will conflict when their branches meet. When parallel Tasks each need to add to one shared file (a registry, a constants file, an index), land those additions first, yourself or in an earlier Task, and base the parallel Tasks on that commit; or give each Task its own new file for its additions and combine them after merging. Telling each Task to "append at the end" still conflicts.

## 2. Write the Task

Call `launch(title, prompt, base?, cwd?, network?, model?, reasoning?)`.

- **title**: a short imperative ("Add CSV export to reports"). Its first three words become the Task id.
- **prompt**: a brief for a capable engineer who has never seen this conversation. Cover, in this order:
  1. **Goal**: what to build and why, in two or three sentences.
  2. **Context**: the files, functions and decisions it needs, with paths. Paste the decisions; it can't read this conversation.
  3. **Scope**: what to change, and what to leave alone (public APIs, other packages, files another Task owns).
  4. **Acceptance criteria**: the commands that must pass and the behaviour that must hold. Make them checkable: "`pnpm test reports` passes and `/reports.csv` returns one row per report".
  5. **When to Ask**: the decisions you want to make yourself ("Ask before adding a dependency"). Everything else it decides.

  ccscx commits after every Turn and tells Codex about `ask`, `notify` and Shared paths, so the prompt can stay on the work.
- **base**: defaults to this checkout's HEAD commit. Uncommitted changes are not carried, and the result warns when there are some: commit first if the Task needs them. To stack on another Task's work, pass its branch (`base: "ccscx/<id>"`).
- **cwd**: a subdirectory for monorepo work. The whole Worktree stays writable.
- **network**: off unless `.ccscx.json` says otherwise. Turn it on when the Task must install packages, fetch, or bind ports for a dev server.
- **model / reasoning**: leave unset unless the user asked; the repo and the user's Codex config decide.
  If the user names a model informally, pass it through as given; the `model-unknown` hint suggests the exact ID.

Before the first `launch` in a repo, use `ccscx doctor` to check for ignored dependencies the Worktree would lack. Offer the user the suggested `.ccscx.json` change before starting a Task that needs them. That config is committed to their repo; don't add it without their agreement.

`launch` returns at once with the Task id, branch and Worktree path. Read its `warnings`, including on the first launch. If it flags missing dependencies, offer the same config fix for future Tasks. Pass on other warnings that matter to the user, such as a dirty base, skipped Shared paths or Codex usage near its limit.

## 3. While it runs

Do other work. Results are pushed to you, so there is no need to poll. Call `status(task)` when you want Progress (plan, files touched, latest commentary), or `status()` for every Task in the repo.

A `notifies` message is Codex telling you something while its Turn keeps running; the Turn's `finished` message follows. It needs no call: no `reply`, `steer` or `send`, and no new work for the Task. Act only when it changes the plan: `steer` when Codex is heading outside the agreed scope, and tell the user when it changes what they will get.

- **`steer(task, text)`**: correct the Turn that is running now ("use the existing `formatDate` helper"). Codex reads it mid-work. If the Turn has just ended, the Steer becomes the next Turn by itself.
- **`send(task, prompt)`**: the next piece of work, or a follow-up after a review. It starts at once, or queues behind the running Turn.
- **`interrupt(task)`**: stop a Turn that is going wrong in a way a Steer won't fix, or that the user called off. The result carries the Turn's summary and files, and no `finished` message follows. Interrupting holds the queue; `queue(task, resume: true)` or `queue(task, drop: …)` moves it on.
- **`wait(tasks?, timeout?)`**: block until the next event. Use it only when you can't continue without a Task's result, or when push is off.

A Task in `awaiting-slot` is waiting for one of the repo's Active Turns to end (the cap is `limits.maxActiveTurns` in `.ccscx.json`, default 4), or for a Codex upgrade to drain. It starts by itself; leave the other Tasks running.

## 4. Review each finished Turn

A `finished` message carries the outcome, the commit, Codex's summary, the files with +/− counts, and the `git diff` command. The summary is a claim and the diff is the evidence:

1. Read the diff with the command given, against the acceptance criteria from the prompt.
2. Run the acceptance commands in the Worktree when they are cheap, or when the diff alone doesn't settle them. `status(task)` gives its path. Run them while the Task is `idle`, so you and Codex aren't building at once. The repo's hooks already ran at commit. Make changes through `send`, so Codex knows about them.
3. Decide:
   - **Gaps or mistakes**: `send` a follow-up naming each one, with file and line.
   - **Done**: report to the user with the branch name and what you checked.

For a `finished` that isn't a clean `completed` (interrupted, failed, rate- or usage-limited, not committed, a hook fix-up, a held queue), read [turn-outcomes.md](turn-outcomes.md) and follow its row.

## 5. Finish the Task

ccscx doesn't merge. Merge, rebase or open a PR from the branch the way the user works; when they haven't said, report the branch and ask.

Call `cleanup(task)` once the branch is merged or the user drops the work. It removes the Worktree and keeps the branch. Pass `deleteBranch: true` after a merge. Never pass `force: true` on a first call. Use it only after `cleanup` refuses (`task-busy`, `unmerged`, or `uncommitted`) and the user agrees to override that refusal.

## Picking up a Task from another session

`status()` lists every Task in the repo and who owns it. A session acts only on Tasks it owns: `attach(task)` takes one over (a Task id or a Codex session ID) and returns a catch-up of open Asks, Turns that ended while nobody was there, Notifies and the queue. Handle the catch-up as if each item had just arrived.
