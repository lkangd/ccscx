# ccscx

A local tool that lets a Claude Code session hand implementation work to Codex and stay in touch with it, the way it would with its own subagent.

## Language

**Task**:
A unit of work the planning session assigns to Codex: a prompt plus the context needed to carry it out.
_Avoid_: Job, Codex instance, assignment

**Worktree**:
The isolated git worktree and branch dedicated to one Task, branched from its base: by default the commit checked out where the Task was launched.
_Avoid_: Sandbox, workspace, checkout

**Codex session**:
Codex's own resumable conversation thread for a Task, identified by Codex's session ID.
_Avoid_: Codex instance, thread, conversation

**Turn**:
One exchange sent into a Codex session and Codex's work in response to it; continuing a Task means sending it another Turn.
_Avoid_: Message, run

**Queued Turn**:
A follow-up Turn sent while the Task's current Turn is still running; it starts once that Turn completes.
_Avoid_: Pending Turn, backlog

**Turn outcome**:
How a Turn ended: completed, interrupted, or failed. A Task whose Turn has ended, whatever the outcome, is ready for another Turn.
_Avoid_: Result, exit status

**Active Turn**:
A Turn that is running or waiting on an Ask. A repo limits how many it has at once; a Turn beyond that limit waits for one to end before it starts.
_Avoid_: Slot, running job

**Progress**:
What can be seen of a Task's current Turn while it runs: its plan, the files it has touched, and its latest commentary. It is read on demand, never pushed.
_Avoid_: Log, activity feed, events

**Transcript**:
Everything a Task's **Codex session** did, **Turn** by Turn: its messages, reasoning summaries, commands with their output and file edits, along with the **Asks**, **Notifies** and **Steers** that went with them. Unlike **Progress**, it covers every Turn, not just the current one.
_Avoid_: Log, history, rollout, session

**Registry**:
The durable record of every Task, its Worktree, its Codex session, its status and its progress.
_Avoid_: Database, log, ledger

**Planning session**:
The Claude Code session that breaks work down and assigns Tasks.
_Avoid_: Parent, orchestrator, main session

**Main checkout**:
The user's own working tree of the repo, which Tasks must never modify.
_Avoid_: Main repo, project dir, original worktree

**Supervisor**:
The long-lived ccscx process for one repo that keeps that repo's Tasks running and answers for them while no Planning session is present.
_Avoid_: Daemon, server, worker

**Shared path**:
A path inside a Worktree that is a symlink back into the Main checkout (such as installed dependencies), shared read-only. A Task that needs to change one **unshares** it, replacing the link with its own copy for the rest of the Task.
_Avoid_: Linked dependency, shared dir

### Communication

**Ask**:
A message from Codex to the Planning session that holds the Turn until the Planning session replies.
_Avoid_: Question, approval request

**Notify**:
A message from Codex to the Planning session that Codex sends without waiting.
_Avoid_: Ping, update

**Steer**:
A message from the Planning session delivered into a Turn while it is running. A Steer that arrives after its Turn has ended becomes the next Turn instead.
_Avoid_: Interrupt, inject

**Interrupt**:
Stopping a running Turn without replacing it; the Task keeps its Codex session and can take another Turn.
_Avoid_: Cancel, kill, abort

**Attached**:
The state of a Task whose owning Planning session is currently present to receive its Asks and Notifies. A Task has at most one owning Planning session at a time.
_Avoid_: Connected, online

## Relationships

- One **Task** has exactly one **Worktree** and exactly one **Codex session**.
- A **Codex session** carries one or more **Turns**; reusing a session means continuing the same **Task**, never starting a different one.
- A **Planning session** may have many **Tasks** running concurrently.
- A **Task** is owned by at most one **Planning session** at a time; another Planning session takes it over by attaching to it.
- A repo has at most one **Supervisor**, which runs every **Task** in that repo.
