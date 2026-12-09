# ccscx

ccscx lets a Claude Code session delegate **Tasks** to Codex and stay in touch with them the way it would with a background subagent. Each Task is one Codex session working in its own git Worktree on branch `ccscx/<task-id>`. Codex runs unattended in its workspace-write sandbox, ccscx commits its work after every Turn, and the results come back into the Claude Code conversation as `[ccscx]` messages: a Turn finished, Codex asks a question, Codex sends a note. Tasks outlive the session that launched them; a later session can list them and take them over.

ccscx v1 is local, single-user and macOS-only (arm64 and x64). Codex is the only worker.

## Install

You need macOS, Node 22 or later, git, Claude Code, and a ChatGPT account that can use Codex.

The plugin starts its MCP server through `plugin/run.sh`, which uses the `node` on your `PATH` if it is 22 or later. Otherwise it uses the newest Node 22+ that nvm, fnm, volta, asdf, mise or Homebrew installed, so a repo whose `.nvmrc` pins an older Node still works. Set `CCSCX_NODE` to a Node binary to choose one yourself.

1. In Claude Code, add the marketplace and install the plugin at user scope:

   ```
   /plugin marketplace add lkangd/ccscx
   /plugin install ccscx
   ```

   Nothing is installed per repo. The plugin brings the `ccscx` MCP server, the `delegate` skill and `ccscx.schema.json`.

2. Optionally, put the human CLI on your `PATH`:

   ```sh
   export PATH="$HOME/.ccscx/bin:$PATH"
   ```

   The MCP server writes the shim `~/.ccscx/bin/ccscx` each time a Claude Code session starts, so it appears only after you have opened Claude Code once with the plugin. Until then, run it through the launcher: `sh <plugin dir>/run.sh <command>`.

3. Log in to Codex for ccscx, if needed. ccscx runs its own pinned Codex binary under its own Codex home, `~/.ccscx/codex-home`, and never touches your own `codex` install. If `~/.codex/auth.json` exists, ccscx links it in and there is nothing to do. Otherwise (for example when your Codex login lives in the keychain), the first `launch` fails with `codex-not-logged-in` and gives you the one-time command, which looks like:

   ```sh
   CODEX_HOME=~/.ccscx/codex-home ~/.ccscx/codex/<version>/bin/codex login
   ```

   ccscx downloads the pinned Codex release on the first `launch` and checks its SHA256 against the one built into the plugin.

`CCSCX_HOME` (default `~/.ccscx`) moves everything ccscx keeps: the shim, logs, Worktrees, the Codex binary and home, and the Task records' location.

## Use

Ask Claude Code to delegate ("give the CSV export to Codex", "build these three pieces in parallel"). The `delegate` skill covers when to use Codex rather than a subagent, how to write the Task prompt, and how to review each finished Turn. The tools are `launch`, `status`, `send`, `steer`, `reply`, `interrupt`, `queue`, `cleanup`, `wait` and `attach`.

ccscx never merges. A Task's branch stays after `cleanup` until you delete it, so you merge, rebase or open a PR from it the way you normally work.

The human CLI is a second view of the same Tasks: `ccscx list`, `show`, `tail -f`, `transcript`, `logs`, `path`, `prune`, `doctor`, and the twins of the tools (`launch`, `send`, `steer`, `reply`, `interrupt`, `queue`, `cleanup`). Run `ccscx --help` for the list. The CLI acts on any Task without taking it over from its session.

`ccscx transcript <task> --follow --json` prints the last three Turns, then streams Turn updates, agent messages, and command output as NDJSON. It stays open while the Task is idle and exits when the Task is cleaned up or fails.

When something is off (Codex won't start, a Task is stuck, the shim is missing), run `ccscx doctor` in the repo. It checks the pinned Codex, its login and Codex home, the Supervisor, the shim and `PATH`, the effective `.ccscx.json`, the Task records and the Worktrees, and prints the exact command for each fix. It only reports and never changes anything; it exits 3 when a check fails. `ccscx prune` removes the records of cleaned-up Tasks and Codex versions no longer in use.

## Per-repo config: `.ccscx.json`

An optional, committed `.ccscx.json` at the repo root configures the Tasks of that repo. It is read from the Main checkout's working tree at each `launch` and snapshotted into the Task, so editing it affects new Tasks only. Every key is optional; these are the defaults:

```json
{
  "$schema": "https://raw.githubusercontent.com/lkangd/ccscx/v0.2.2/plugin/ccscx.schema.json",
  "sharedPaths": [],
  "setup": { "command": null, "timeoutMinutes": 10 },
  "commit": { "timeoutMinutes": 10, "hookFixAttempts": 2, "fixUpEnvFailures": false },
  "defaults": { "network": false, "model": null, "reasoning": null },
  "env": {},
  "pathPrepend": [],
  "shell": "inherit",
  "writableRoots": [],
  "limits": { "maxActiveTurns": 4 }
}
```

- `sharedPaths`: untracked files or directories (`node_modules`, `.env`) linked read-only from the Main checkout into each Worktree. `*` and `**` work. Codex can make one writable with its `unshare` tool, which swaps the link for a copy-on-write clone.
  If an ignored `node_modules` would be missing, `launch` and `doctor` show the `.ccscx.json` line to add (for example, `"sharedPaths": ["node_modules"]`). Commit hooks may need these dependencies too. Add any ignored generated directories your build needs explicitly; ccscx cannot infer them.
- `setup.command`: run once per Task, outside the sandbox, before Codex starts. A non-zero exit fails the Task.
- `commit`: the commit timeout (hooks included), and how many fix-up Turns Codex gets when a hook rejects its work (`0` turns that off).
  A missing command or module leaves the work uncommitted and holds the queue without a fix-up Turn. Set `commit.fixUpEnvFailures` to `true` to allow the usual fix-up attempts for these failures too.
- `defaults`: network, model and reasoning for Tasks that don't set them at `launch`. Model and reasoning otherwise fall back to `model` / `model_reasoning_effort` in your `~/.codex/config.toml`.
- `writableRoots`: extra absolute or `~` paths the sandbox may write. None may be inside the repo or contain it.
- `limits.maxActiveTurns`: how many Turns may run at once in the repo. More wait in a queue, in order.

The schema in the plugin has the full rules; editors that read `$schema` will flag typos. A malformed file fails `launch` with `config-invalid`; an unknown key is only a warning.

### The environment of a Task

Setup, hooks and Codex's commands all get the same environment:

- the base is the environment the Supervisor inherited from the Claude Code session (or the CLI) that started it
- then `env`, as literal values (no `$VAR` expansion)
- then `pathPrepend`, prepended to `PATH`. `~` is expanded, and relative entries resolve against the Worktree root, so `"pathPrepend": ["node_modules/.bin"]` works
- `CLAUDE_*` and `CCSCX_*` variables are always removed

`"shell": "login"` runs setup and hooks through `$SHELL -lc`, for tools set up by your shell profile, such as nvm.

### Toolchain recipes

Codex's sandbox makes Shared paths read-only, so a tool that writes into a shared `node_modules` fails inside a Task. These recipes cover the common cases:

- **Vite** (build, dev server, and Vitest with a config file): the default config loader writes `node_modules/.vite-temp`. Use `--configLoader runner` in the scripts Codex runs, for example `"build": "vite build --configLoader runner"`. The dev server's dependency optimizer writes `node_modules/.vite`, so give it a Worktree-local cache:

  ```js
  // vite.config.ts
  export default defineConfig({ cacheDir: process.env.VITE_CACHE_DIR || 'node_modules/.vite' })
  ```

  and in `.ccscx.json`:

  ```json
  { "env": { "VITE_CACHE_DIR": ".vite-cache" } }
  ```

  and add `.vite-cache` to `.gitignore`.
- **Vitest 5** fails on its very first run on a machine, because it can't create its API token from inside the sandbox. Run `npx vitest run` once yourself, outside the sandbox (in your terminal, or as part of `setup.command`). Later runs only read the token.
- **Dev servers and tests that bind a port** need the network: `"defaults": { "network": true }`, or `launch(network: true)` for one Task. The sandbox blocks binding a local port when the network is off.
- **Installing packages** writes into `node_modules`: the Task needs `network: true`, and Codex unshares `node_modules` first.

## Known gaps

- `codex app-server` and its dynamic tools are experimental. ccscx pins an exact Codex version for that reason, and a protocol change can break a pin bump.
- Delivering `[ccscx]` messages into the conversation relies on Claude Code's inbox socket, which the MCP server inherits. Its behaviour is observed, not documented. When the socket is missing or refuses messages, ccscx says so in its first tool result and the session uses `wait` instead.
- An Ask left open for hours has not been verified against Codex's own limits on long tool calls.
- Setup commands and git hooks run outside the sandbox and can write through Shared-path links into the Main checkout (a cache under `node_modules/.cache`, for example).
- If the per-repo Supervisor crashes while no client is connected, it stays down until the next ccscx call.
- `cleanup(deleteBranch: true)` doesn't detect a squash merge of several commits; it refuses with `unmerged` and needs `force`.
- `~/.agents/skills` applies inside Tasks, because Codex finds it through `HOME`.

## Development

- `npm ci`, then `npm run build` writes the CLI to `plugin/dist/ccscx.js` and the `/ccscx-tasks` hooks module to `plugin/hooks/register.js`. Commit changed bundles; CI checks both with `npm run check:bundle`.
- `npm test` runs the unit, integration and process tiers. `npm run typecheck` runs `tsc`. `npm run test:probe` downloads the pinned Codex and checks it without spending quota.
- `npm run test:plugin` runs the Task pane tests with Claude Code (CI pins the version in `.github/workflows/ci.yml`), staging the CLI's transcript goldens beside the tests so both suites use the same frames. Run `claude plugin validate plugin` to check the packaged module. Once `claude --plugin-dir ./plugin` has loaded the module and written its API types, `npm run typecheck:plugin` checks the pane source and tests against those types.
- `CCSCX_LIVE=1 npm run test:live` runs 7 real Codex Turns (`gpt-5.6-luna` at `low` reasoning; `CCSCX_LIVE_MODEL` and `CCSCX_LIVE_REASONING` change that), spending quota, and records their transcripts to `test/fixtures/codex/<version>/`. The contract test in `npm test` then checks the fake app-server against them. Run it, and the Claude Code smoke checklist, before every pin bump and release: see [`docs/live-smoke-checklist.md`](docs/live-smoke-checklist.md).
- `npm run test:plugin-evals` runs the local-only `claude plugin eval` suite in `evals/` (kept out of `plugin/` so it doesn't ship; the script stages a copy of the plugin with the suite inside): each case feeds the agent a recorded `[ccscx]` message and checks its next tool call. It runs the eval as `ccsp -g gpt-6-luna claude --effort max plugin eval …`, copies each run to `evals/results/<run>/` and prints the paths of its `report.html` and `aggregate-result.json` (the paths the eval itself prints are in the deleted staging copy); it exits 1 when a case failed. Extra flags go after `--` (`-- --case <name> --runs 1`). It makes real model calls on your account, so it is not part of CI.
- [`GLOSSARY.md`](GLOSSARY.md) defines the domain terms, and [`docs/adr/`](docs/adr/) records the architecture decisions.
