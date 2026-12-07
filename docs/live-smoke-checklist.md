# Live checks: test:live and the Claude Code smoke checklist

Some of what ccscx relies on can only be seen against the real thing: a real Codex Turn, and a real
interactive Claude Code session (spec §13.3). None of it runs in CI. Do both parts before every
Codex pin bump and every release, and record the results at the bottom.

## Part 1: `test:live`, the Codex transcripts

It runs the 7 scenarios on the pinned Codex and spends real quota: `gpt-5.6-luna` at `low`
reasoning by default, a handful of short Turns. Each scenario gets its own temp repo and temp
`CCSCX_HOME`. Your `~/.codex/config.toml`, skills and environment don't apply (the Supervisor gets
only `PATH`, `SHELL`, `TMPDIR`, `LANG`, `USER`, `LOGNAME`, `TERM`). The login is the one ccscx
itself would use, linked into each temp Codex home: `$CCSCX_HOME/codex-home/auth.json` (default
`~/.ccscx/codex-home/auth.json`), else `~/.codex/auth.json`. Codex may refresh tokens through that
link, as it does under ccscx (spec §4.2).

1. Log in once if you never have: `CODEX_HOME=~/.ccscx/codex-home ~/.ccscx/codex/0.168.0/bin/codex login`.
   Without a login, test:live stops before anything starts and prints this command.
2. Run `CCSCX_LIVE=1 npm run test:live`. It installs the pinned Codex into `~/.ccscx/codex/` first
   if it isn't there, as the Supervisor would. To run one scenario: `CCSCX_LIVE=1 npm run test:live -- -t ask-reply`.
   For another model or effort, set `CCSCX_LIVE_MODEL` and `CCSCX_LIVE_REASONING`.
3. Each scenario writes `test/fixtures/codex/0.168.0/<scenario>.jsonl`. A failed one writes
   `<scenario>.failed.jsonl` (gitignored) and prints the Supervisor log path. A small model sometimes
   ignores the prompt, so rerun a failed scenario once before you conclude anything.
4. Check the transcripts before you commit them. Paths, the account email and id, the Task
   environment and credential-looking values are redacted, but read them anyway:
   `grep -n -i -E 'key|token|secret|@' test/fixtures/codex/0.168.0/*.jsonl`.
5. Run `npx vitest run test/integration/codex-contract.test.ts`. For each transcript whose fake
   script doesn't match, it prints a diff (`-` transcript only, `+` fake only). Fix the script in
   `test/live/scenarios.ts`, never the transcript, until the test passes. Then commit the transcripts
   and the scripts together.

What each transcript settles. These are behaviours the fake assumed (tickets 02 and 15) and nobody
has checked against a live Turn:

| Assumption in the fake or in ccscx | Transcript |
| - | - |
| `turn/start`'s response comes before `turn/started`; per Turn: `thread/status/changed active`, `turn/started`, the userMessage item, the work, `turn/completed`, `thread/status/changed idle` | every scenario |
| How a file write shows up (`fileChange` from apply_patch, or a shell command) | `completed-turn` |
| `item/tool/call` for a dynamic tool arrives between `item/started` and `item/completed` of a `dynamicToolCall` item, and the reply arrives as `inputText` | `ask-reply`, `notify` |
| A Steer produces a `userMessage` item in the running Turn, and `turn/steer` answers `{turnId}` | `steer` |
| `turn/interrupt` is answered before or after `turn/completed interrupted`; what happens to the running command item | `interrupt` |
| A sandbox-blocked write into a Shared path's link: exit code and output, or a failed `fileChange` | `shared-path-unshare` |
| After a SIGKILL, a fresh app-server answers `thread/resume {excludeTurns}` for the thread, and `thread/turns/list` reads the killed Turn back as `interrupted` (not `inProgress`); the items `thread/turns/list` returns | `kill-cold-resume` |

Not covered by a scenario, still unverified:
- a second `turn/start` while a Turn is active (the fake refuses it; Codex may treat it as a Steer)
- a pending `item/tool/call` replayed to the next client that `thread/resume`s, after the one that held it disconnected
- `no rollout found for thread id X` as the signal for a rollout that is gone (only seen on threads that never had a Turn)
- the fake binds a plain socket, while Codex makes `app-server.sock` a symlink alias

## Part 2: the Claude Code smoke checklist

Against a real, interactive Claude Code session. Use a scratch git repo (`git init`, one commit), the
plugin loaded from this checkout (`npm run build`, then `claude --plugin-dir <this repo>/plugin`, or
installed as in the README), and Codex logged in as in Part 1. Every item spends a little Codex quota.
The MCP server logs to `~/.ccscx/logs/<repo-hash>/mcp-<pid>.log` (`ccscx doctor` prints the paths).

1. **The MCP child inherits the inbox socket.** Ask Claude to `launch` a small Task ("create
   hello.txt with one line"). The `launch` result must not carry `push: "off: …"`, and the MCP log
   has no `no inbox socket` warning. If push is off, write down `CLAUDE_CODE_MESSAGING_SOCKET` as
   Claude's Bash tool sees it (`echo $CLAUDE_CODE_MESSAGING_SOCKET`) and the session's permission mode.
2. **Instructions delivered.** Before any ccscx call, ask Claude "what do the ccscx MCP server
   instructions say about `asks` messages?". It should answer from the instructions (reply with
   `reply(task=…, text=…)`), not guess. Then, when a push arrives, it acts on it as they say.
3. **Idle wake.** Launch a Task, then stop typing and leave the session idle. When the Turn ends, a
   new turn must start by itself with `[ccscx] Task <id> "…" finished: …`, and Claude reacts to it
   without input. The MCP log shows `inbox.posted` then `push.acked`.
4. **Mid-turn delivery.** The inbox is read between tool calls (research 02, experiment B), so the
   Claude turn needs a tool call that returns after the post. Claude Code blocks a standalone
   `sleep 30`, so use a wait it allows. In one message, ask Claude to launch a Task whose prompt makes
   Codex call `notify` early ("call notify with 'starting', then create a.txt"), then run
   `node -e "setTimeout(()=>{},30000)"` in Bash, then run `date -u` in Bash. Pass: the
   `[ccscx] … notifies:` message appears in the same Claude turn, right after the first tool call
   that returns after the MCP log's `inbox.posted` for that Notify (compare the log's `ts` with the
   `date -u` output), and no extra turn starts for it. Usually that is the `node` wait. If Codex is
   slow and the post comes after the wait returns, it should appear after `date -u`. Either way,
   write down the `inbox.posted` time and which tool call the message followed.
   A post with no later tool call in that turn is delivered when the turn ends, as designed (it starts
   the next turn, as in item 3). That case is not a failure, but it doesn't test this item; run it again.
5. **An Ask, round trip.** Launch a Task that must ask ("call ask with 'Which name?' before writing
   name.txt"). The `asks:` push arrives, Claude answers with `reply` (or asks you), and the Task ends
   `completed` with the answer in name.txt.
6. **The inbox post rule (ticket 05's assumption).** ccscx treats a post as delivered when Claude
   Code closes the connection, or after 2 s with no error. In the MCP log, every `inbox.posted`
   should have a matching message in the conversation, and there should be no `inbox.post-failed`
   or `inbox.gave-up`. Note how long Claude Code kept the connection open, if the log shows it.
7. **Held or refused messages.** In a `bypassPermissions` session (`claude --dangerously-skip-permissions`),
   launch a Task and let it finish. Note whether the push arrives, needs approval, or never comes.
   With `crossSessionInbound` unset, Claude Code should deliver its own child's push. An effective
   `hold` or `refuse` applies even to that child; check `doctor` and the launch warnings.
8. **Codex login, the hint** (optional: only possible without a `~/.codex/auth.json`, which ccscx
   would link). Start Claude Code with an empty ccscx home, `CCSCX_HOME=$(mktemp -d) claude --plugin-dir …`.
   `launch` must fail `codex-not-logged-in`, and Claude must show the `CODEX_HOME=… login` command
   and suggest running it with `!`.
9. **Peer framing.** Inspect a delivered push in the transcript. Regardless of Claude Code's preface
   or footer, verify the full `[ccscx] Task <id> "<title>" <verb>:` line and its `→` action line
   are intact. Record the Claude Code version (`claude --version`) alongside the result.

## Results

Copy this block for each run.

```
Date:
Claude Code version: 2.1.311
ccscx version / commit:
Codex: 0.168.0
Model / reasoning for test:live: gpt-5.6-luna / low

Part 1, test:live
  completed-turn:        pass / fail / rerun  (notes)
  ask-reply:
  notify:
  steer:
  interrupt:
  shared-path-unshare:
  kill-cold-resume:
  contract test after fixing the scripts: pass / fail
  fake scripts changed:

Part 2, smoke checklist
  1 MCP child inherits the socket:
  2 instructions delivered:
  3 idle wake:
  4 mid-turn delivery:
  5 Ask round trip:
  6 inbox post rule:
  7 bypassPermissions session:
  8 codex-not-logged-in hint:
  9 peer framing (full push and action lines, Claude Code version):

Surprises:
```

### Run 1

```text
Date: 2026-12-03
Claude Code version: 2.1.326 (ccsp -g gpt-6-luna claude)
ccscx version / commit: 0.1.0 / 41e5702
Codex: 0.168.0
Model / reasoning for test:live: gpt-5.6-luna / low

Part 1, test:live (prior run; transcripts recorded in 3c7d215, not regenerated)
  completed-turn:        pass
  ask-reply:             pass
  notify:                pass
  steer:                 pass
  interrupt:             pass
  shared-path-unshare:   pass
  kill-cold-resume:      pass
  contract test after fixing the scripts: pass; rerun on this tip: 25 passed, 1 skipped
  fake scripts changed: recorded commentary and verification steps; aligned idle/completed,
    interrupt and resume ordering with the live transcripts.

Part 2, smoke checklist (/mcp: connected, 10 tools)
  1 MCP child inherits the socket: pass. socket-smoke-h01l launch had no push-off field or socket warning.
  2 instructions delivered: pass. Before a call, Claude described reply vs steer, and later used reply.
  3 idle wake: pass. The launch turn ended at 09:08:58 UTC. The finished push at 09:09:01 woke
    Claude without input; Claude initiated a diff review. The MCP log shows posted then acked.
  4 mid-turn delivery: fail as exercised. Claude Code blocked standalone `sleep 30`. The MCP
    posted mid-notify-yacv's `starting` during the turn, but it appeared in the transcript after
    the turn ended. Delivery during a running Bash command remains unverified.
  5 Ask round trip: pass. ask-smoke-4uj8 asked “Which name?”; Claude replied, and commit fabaad8
    contains name.txt with Rowan.
  6 inbox post rule: pass. All five normal-session posts matched conversation messages and were
    acked. No post-failed or gave-up. The log did not report socket-open duration.
  7 bypassPermissions session: pass. bypass-smoke-sxou finished (f1205b1); the push appeared in
    the separate session and was acked without an approval prompt.
  8 codex-not-logged-in hint: skip. ~/.codex/auth.json exists.

Surprises: A successful inbox post during a Claude turn did not establish same-turn delivery.
```

### Run 2

```text
Date: 2026-12-03
Claude Code version: 2.1.326 (ccsp -g gpt-6-luna claude)
ccscx version / commit: 0.1.0 / e4c4e4d (A rerun); a42eb25 (B and C)
Codex: 0.168.0

Part 2, smoke checklist
  4 mid-turn delivery: pass — inbox.posted 2026-12-04T02:08:39.687Z for notify-test-kkjj.
    The Node wait was the first tool to return after the post (02:09:16.974Z). The transcript
    recorded absorbed_mid_turn at 02:09:17.874Z, before date -u printed 02:09:28 UTC.
    Same turn: yes. No inbox.post-failed. The finished push also arrived without prompting.

Re-acceptance
  3.6 hook gives up: pass (hook-gives-up-s75g). Asks replied: 1. Hook checksum OK. Two fix-ups,
    one ended line with NOT committed (hook-failed) and “pre-commit: always fails”. Held after
    turn 3; send exited 0 and queued q1 without starting another turn.
  4.4 missing Worktree: pass (gone-3c99). First send: “ccscx: worktree-missing: Task gone-3c99
    failed: …”, cleanup hint, exit 1. Doctor identified the missing Worktree, suggested cleanup,
    and exited 0 (warnings only).

Surprises: On a42eb25, show included the hook output but tail omitted it. Fixed the ended line,
  rebuilt, and repeated 3.6 with a fresh Task and Supervisor before marking it pass.
```
