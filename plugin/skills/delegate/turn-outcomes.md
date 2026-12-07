# Turn outcomes other than a clean `completed`

Find the case in the `finished` message's first line and its `Hooks:`, `Human:` and `Next:` lines. Every case leaves the Task `idle` (or running its next Queued Turn) and able to take another Turn. An `interrupted` or `failed` Turn, and hooks that still fail, also hold the queue: see **Queue held** below before you `send`.

| What the message says | What happened | What to do |
| - | - | - |
| `interrupted (requested by human)` | The user stopped it from the CLI. | Ask the user what they want next before sending more. |
| `interrupted (lost)` | Codex's app-server died or hung mid-Turn. Any partial work is committed. | Review the diff, then `send` "continue from where you stopped" with the remaining criteria. |
| `failed (usage limit, resets HH:MM)` | The Codex account's quota is spent. | Tell the user the reset time. Send nothing to any Task before then; it would fail the same way. |
| `failed (rate limit)` | Short-term throttling that outlasted Codex's own retries. | `send` the same request once more, then `queue(task, resume: true)` to run it. If it fails again, tell the user. |
| `failed` (no cause given) | Codex hit an error. | Read the summary. `send` a retry once if it looks transient; otherwise report it. |
| `NOT committed (hook-failed)` | The repo's hooks rejected the work of an interrupted or failed Turn, or of any Turn when the repo turns fix-up Turns off. The work is in the Worktree. | Nothing yet: the next Turn's commit retries it. |
| `NOT committed (hook-env)` | A hook reported a missing command or module. The work stays uncommitted and the queue is held; no fix-up Turn follows. | Read the hook output. For new Tasks, add the missing dependency to `sharedPaths` or install it with `setup.command` in `.ccscx.json`. For this Task, repair its Worktree (for example, link the missing dependency), then `queue(task, resume: true)`; if the queue is empty, `send` a retry before resuming. Alternatively, preserve any work you need, `cleanup`, and `launch` again with the corrected config. |
| `NOT committed (branch-switched)` | Someone checked out another branch inside the Worktree. | Tell the user. ccscx commits again once HEAD is back on `ccscx/<id>`. |
| `NOT committed (hooks-changed: …)` | The repo's git hooks or hook config changed while Codex ran. ccscx ran no hook and made no commit. The work is in the Worktree. | Tell the user which files changed and don't `send` more work until they've checked them. ccscx keeps refusing to commit until the hooks are restored. |
| `NOT committed (<other error>)` | A git problem such as a stale `index.lock` or a full disk. | Tell the user the error; the next commit point retries. |
| `no changes, so no commit` | Codex changed nothing. | Read the summary: it may have found the work already done, or be stuck. |
| `Hooks: … fixed it.` | Hooks failed after the Turn, and Codex fixed them in fix-up Turns. | Review as usual. The fix-ups are part of the diff. |
| `Hooks: … still fails after N fix-up turn(s)` | The hooks still refuse the work. It is uncommitted and the queue is held. | Read the hook output tail. `send` a fix with the cause spelled out, or ask the user if the hook itself looks wrong. |
| `Hooks: the hook-fix chain ended …` | A fix-up Turn was interrupted or failed. | As for that outcome; the hooks still need fixing. |
| `Human: steered ×N, queued turn M` | The user steered or queued from the CLI during the Turn. | Take their changes into your plan. |

**Queue held** (`Queue held: k queued turn(s) wait for you.`): after anything but a clean `completed`, queued Turns wait. Check they still make sense after this outcome, then `queue(task, resume: true)`, or `queue(task, drop: "<item>" | "all")`. With nothing queued the message reads `Queue held after turn N (<reason>): new sends wait until you resume it.`: a `send` or late Steer now comes back with `held` and waits too, so follow it with `queue(task, resume: true)`, as the `→` line says.

**Waiting for a slot** (`Next: queued turn N waits for a slot`, or `awaiting-slot` in a `launch`, `send` or `status` result): the repo's cap on Active Turns is reached, or a Codex upgrade is draining. The Turn starts by itself. To give it priority, ask the user before interrupting another Task.

**Usage warnings** (`codex usage at 9x% of the … window` or `codex usage limit reached until HH:MM`) in a `launch`, `send` or `queue` result: tell the user before starting more Tasks.
