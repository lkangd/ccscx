# A ccscx-managed Codex under its own `CODEX_HOME`

ccscx drives Codex through the experimental `codex app-server` API. Codex has shipped 22 releases in 3 months and has removed even stable methods, and the user's own `codex` changes whenever they upgrade it. So ccscx downloads one exact Codex version, verified against a checksum embedded in its bundle, and runs only that copy by absolute path. It runs that copy under its own `CODEX_HOME` (`$CCSCX_HOME/codex-home/`), whose `auth.json` is symlinked to the user's. Under the user's `~/.codex`, every Task would inherit their MCP servers, plugins, `notify`, hooks and global `AGENTS.md`. Codex would also write trust entries into their `config.toml` and mix Task sessions into their history. The separate home keeps the repo's own Codex setup and the user's login. The only user settings that apply inside Tasks are `model`/effort, plus `~/.agents/skills`, which can't be kept out because it is keyed off `HOME`.

## Considered Options

- **The user's `codex` on PATH, exact version required**: breaks on every `brew upgrade`.
- **The user's `codex` on PATH within a version range, guarded by a feature probe**: every untested Codex release becomes a live experiment on running Tasks.
- **An npm dependency on `@openai/codex`**: ruled out because ccscx ships as one dependency-free bundle with no npm package.
- **The user's `~/.codex` as the home**: the user's MCP servers, plugins, hooks and global `AGENTS.md` make Tasks irreproducible, and Codex writes into the user's config.

## Consequences

- Task sessions are visible only with `CODEX_HOME` set. `ccscx show` prints the resume command.
- A keyring-credential user must run `codex login` once under the ccscx home.
- Changing the pin restarts the app-server, so it waits for running Turns to drain.
