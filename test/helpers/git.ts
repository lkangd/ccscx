import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** A temp directory, canonicalised (macOS tmpdir lives behind the /var -> /private/var symlink). */
export function tempDir(prefix = 'ccscx-test-'): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)))
}

/**
 * A short temp directory under /tmp, for a `CCSCX_HOME` that holds unix sockets: macOS caps
 * socket paths at 104 bytes, and its default tmpdir is too deep for `run/<hash>/supervisor.sock`.
 */
export function shortTempDir(prefix = 'ccx-'): string {
  return realpathSync(mkdtempSync(join('/tmp', prefix)))
}

/** Runs git in `cwd` with a fixed identity and no signing, independent of the user's config. Returns trimmed stdout. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=ccscx test', '-c', 'user.email=test@ccscx.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim()
}

/** A fresh git repo on branch `main` with one commit. Returns its canonical path. */
export function makeRepo(parent = '/var/tmp'): string {
  // Under /var/tmp, not the default tmpdir: Codex's workspace-write sandbox allows writing
  // TMPDIR (the default tmpdir) and, on macOS seatbelt, /tmp itself, so a Shared path symlinked
  // back into a repo there would never be blocked and the live scenarios premised on that block
  // would not hold (test:live). /var/tmp is world-writable but in neither writable root.
  const dir = realpathSync(mkdtempSync(join(parent, 'ccscx-repo-')))
  git(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'README.md'), '# test repo\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-q', '-m', 'initial')
  return dir
}
