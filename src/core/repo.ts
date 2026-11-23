// Repo identity (spec §2.2): every worktree of a repo, a Task's own Worktree included,
// resolves to the same identity and so to the same Supervisor and Registry.
import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import { CcscxError } from './errors'
import { shortHash } from './paths'

export type Repo = {
  /** The canonical path of `git rev-parse --git-common-dir`. */
  identity: string
  /** `<repo-hash>`: a short hash of the identity, used in run, log and worktree paths. */
  hash: string
}

/** Resolves the repo containing `cwd`. Rejects with `not-a-repo` outside a git repo. */
export async function resolveRepo(cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<Repo> {
  const out = await new Promise<string>((ok, fail) => {
    execFile('git', ['rev-parse', '--git-common-dir'], { cwd, env, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) fail(new CcscxError('not-a-repo', `not inside a git repo: ${cwd}${stderr ? ` (${stderr.trim()})` : ''}`))
      else ok(stdout.trim())
    })
  })
  // git prints the common dir relative to cwd when it can; the realpath settles symlinks.
  const identity = await realpath(resolve(cwd, out))
  return { identity, hash: shortHash(identity) }
}
