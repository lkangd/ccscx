// What git runs at a commit point, fingerprinted (spec §5.4, ticket 20). Hooks and `git add`'s
// filters run outside the sandbox with the merged environment, so a Task that could change them
// would run code outside the sandbox. The sandbox keeps the repo's git dir read-only (§4.3); this
// is the check behind it: the commit point compares the fingerprint with the one taken when the
// Turn started and runs nothing when they differ.
import { createHash } from 'node:crypto'
import { type Dirent, lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { runGit, tryGit } from './git'

/**
 * One entry per hook file (its absolute path: mode and content digest) and per git config key that
 * decides what runs at commit time (`git config <key>`: its values). `*.sample` files are left out:
 * git never runs them, and a rename that drops the suffix shows up as a new entry.
 */
export type HooksSnapshot = Record<string, string>

/** Keys whose values make git run something during `git add` / `git commit`. */
const EXEC_CONFIG = /^(core\.hookspath|core\.fsmonitor|hook\.|filter\.|include\.|includeif\.)/i
const MAX_DEPTH = 3
const MAX_ENTRIES = 500

/** The hooks dir (per `core.hooksPath`) and the exec config, as git in `worktree` sees them. */
export async function hooksSnapshot(worktree: string, env: NodeJS.ProcessEnv): Promise<HooksSnapshot> {
  const g = { cwd: worktree, env }
  const snap: HooksSnapshot = {}
  const [hooksPath, config] = await Promise.all([runGit(['rev-parse', '--git-path', 'hooks'], g), tryGit(['config', '--list', '-z'], g)])
  walk(resolve(worktree, hooksPath.trim()), 0, snap)
  for (const entry of (config ?? '').split('\0')) {
    const nl = entry.indexOf('\n')
    const key = nl < 0 ? entry : entry.slice(0, nl)
    if (!key || !EXEC_CONFIG.test(key)) continue
    const label = `git config ${key}`
    const value = nl < 0 ? '' : entry.slice(nl + 1)
    snap[label] = label in snap ? `${snap[label]}\n${value}` : value
  }
  return snap
}

function walk(dir: string, depth: number, snap: HooksSnapshot): void {
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return // no hooks dir: nothing runs
  }
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (Object.keys(snap).length >= MAX_ENTRIES) return
    const p = join(dir, e.name)
    if (e.isDirectory()) {
      if (depth < MAX_DEPTH) walk(p, depth + 1, snap)
    } else if (!e.name.endsWith('.sample')) snap[p] = fileDigest(p)
  }
}

function fileDigest(p: string): string {
  try {
    const st = lstatSync(p)
    const link = st.isSymbolicLink() ? `link ${readlinkSync(p)} ` : ''
    let content = 'unreadable'
    try {
      content = createHash('sha256').update(readFileSync(p)).digest('hex').slice(0, 16)
    } catch {}
    return `${link}${(st.mode & 0o7777).toString(8)} ${content}`
  } catch {
    return 'gone'
  }
}

/** The entries that differ between two snapshots: changed, added or removed. */
export function hooksChanged(before: HooksSnapshot, after: HooksSnapshot): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  return [...keys].filter((k) => before[k] !== after[k]).sort()
}

/** The Turn record's `commitError` for a refused commit: `hooks-changed: <what>`. */
export function hooksChangedError(changed: string[]): string {
  const shown = changed.slice(0, 3).join(', ')
  const more = changed.length > 3 ? ` and ${changed.length - 3} more` : ''
  return `hooks-changed: ${shown}${more} changed while Codex ran; ccscx ran no hooks and made no commit`
}

export function isHooksChanged(commitError: string | null | undefined): boolean {
  return !!commitError?.startsWith('hooks-changed')
}
