// Codex's workspace-write sandbox (spec §4.3). Besides the writable roots ccscx sends, it makes
// /tmp and $TMPDIR writable unless told not to, and it only keeps a `.git` directly under a
// writable root read-only. So a repo below /tmp or $TMPDIR would have its git dir (hooks, config)
// and its Main checkout writable from a Task (ticket 20); the temp root is taken away then.
import { sep } from 'node:path'
import { canonicalPath } from '../core/paths'

export type TmpExclusions = { excludeSlashTmp: boolean; excludeTmpdirEnvVar: boolean }

/** The typed policy `turn/start` sends (and the probe tier runs a command under). */
export function workspaceWritePolicy(o: { writableRoots: string[]; network: boolean; tmp: TmpExclusions }) {
  return { type: 'workspaceWrite' as const, writableRoots: o.writableRoots, networkAccess: o.network, ...o.tmp }
}

/**
 * Which temp roots to exclude so that none of `protectedPaths` (the git common dir, the Main
 * checkout) is writable. `env` is the app-server's: Codex reads `TMPDIR` from it.
 */
export function tmpExclusions(protectedPaths: string[], env: NodeJS.ProcessEnv): TmpExclusions {
  const paths = protectedPaths.map(canonicalPath)
  const below = (root: string) => {
    const r = canonicalPath(root)
    const prefix = r.endsWith(sep) ? r : r + sep
    return paths.some((p) => p === r || p.startsWith(prefix))
  }
  return { excludeSlashTmp: below('/tmp'), excludeTmpdirEnvVar: !!env.TMPDIR && below(env.TMPDIR) }
}
