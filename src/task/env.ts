// The Task's environment (spec §9.3), built from its config snapshot (`doc.config`).
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { TaskConfigSnapshot } from '../registry/types'

const STRIPPED = /^(CLAUDE|CCSCX)_/

/** The glob patterns Codex's `shell_environment_policy.exclude` takes for the stripped keys. */
export const STRIPPED_PATTERNS = ['CLAUDE_*', 'CCSCX_*'] as const

/** `env` without `CLAUDE_*` and ccscx's own `CCSCX_*` internals (spec §9.3). */
export function withoutInternals(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !STRIPPED.test(k)) out[k] = v
  return out
}

/**
 * The environment for setup, hooks and Codex's commands (spec §9.3): the inherited one, then
 * `env` as literals, then `pathPrepend` in front of PATH (`~` expanded, relative entries against
 * the Worktree root). `CLAUDE_*` and `CCSCX_*` are always stripped, `env`'s own included.
 */
export function mergedEnv(
  base: NodeJS.ProcessEnv,
  config: Pick<TaskConfigSnapshot, 'env' | 'pathPrepend'>,
  worktreeRoot?: string,
): NodeJS.ProcessEnv {
  const out = withoutInternals({ ...base, ...config.env })
  if (config.pathPrepend.length) {
    const home = base.HOME || homedir()
    const entries = config.pathPrepend.map((p) => {
      const expanded = p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : p
      return isAbsolute(expanded) || !worktreeRoot ? expanded : resolve(worktreeRoot, expanded)
    })
    out.PATH = [...entries, ...(out.PATH ? [out.PATH] : [])].join(':')
  }
  return out
}

/**
 * The argv that runs a setup command or a commit (with its hooks) under the Task's `shell`
 * setting (spec §9.3): `/bin/sh -c` for `inherit`, `$SHELL -lc` for `login`, so profile-managed
 * tooling such as nvm is on PATH. `env` is the merged environment the command runs with.
 */
export function shellArgv(shell: TaskConfigSnapshot['shell'], command: string, env: NodeJS.ProcessEnv): [string, ...string[]] {
  if (shell === 'login') return [env.SHELL || '/bin/sh', '-lc', command]
  return ['/bin/sh', '-c', command]
}
