// The Task's effective config and environment (spec §9). Until `.ccscx.json` is read (ticket 09),
// every Task snapshots the built-in defaults.
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { TaskConfigSnapshot } from '../registry/types'

export const DEFAULT_TASK_CONFIG: TaskConfigSnapshot = {
  sharedPaths: [],
  setup: { command: null, timeoutMinutes: 10 },
  commit: { timeoutMinutes: 10, hookFixAttempts: 2 },
  env: {},
  pathPrepend: [],
  shell: 'inherit',
  writableRoots: [],
}

/**
 * The environment for setup, hooks and Codex's commands (spec §9.3): the inherited one without
 * `CLAUDE_*` and `CCSCX_*`, then `env` as literals, then `pathPrepend` in front of PATH (`~`
 * expanded, relative entries against the Worktree root).
 */
export function mergedEnv(
  base: NodeJS.ProcessEnv,
  config: Pick<TaskConfigSnapshot, 'env' | 'pathPrepend'>,
  worktreeRoot?: string,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !/^(CLAUDE|CCSCX)_/.test(k)) out[k] = v
  Object.assign(out, config.env)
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
