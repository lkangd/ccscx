// Shared paths (spec §5.2): `.ccscx.json` `sharedPaths` expanded against the Main checkout,
// symlinked into the Worktree, and unshared (replaced by a local copy) on request or on detection.
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { crashPoint } from '../core/crash'
import { CcscxError } from '../core/errors'
import { lstat, mkdir, readdir, readlink, rename, rm, symlink, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, normalize, relative } from 'node:path'
import { promisify } from 'node:util'
import type { SharedPathRecord, TaskDoc } from '../registry/types'
import { worktreeMissing } from './commit'
import { runGit } from './git'

const execFileP = promisify(execFile)

export type SharedPathPlan = {
  /** Paths to link, relative to the repo root, sorted. */
  paths: string[]
  /** Patterns that matched nothing in the Main checkout. */
  skipped: string[]
}

/**
 * Expands the patterns (already validated: relative, `*` and `**` only) against the Main
 * checkout's working tree. `*` matches within one path segment, dotfiles included; `**` matches any
 * number of directories. The walk never enters `.git` or follows a symlink. A match inside another
 * match is dropped, since linking the outer one shares it already.
 */
export async function expandSharedPaths(main: string, patterns: string[]): Promise<SharedPathPlan> {
  const found = new Set<string>()
  const skipped: string[] = []
  for (const pattern of patterns) {
    const before = found.size
    const hit = await walk(main, '', pattern.split('/'), found)
    if (!hit && found.size === before) skipped.push(pattern)
  }
  const sorted = [...found].sort()
  return { paths: sorted.filter((p) => !sorted.some((q) => p.startsWith(q + '/'))), skipped }
}

/** Adds the matches of `segs` below `rel` to `found`. Returns whether anything matched. */
async function walk(main: string, rel: string, segs: string[], found: Set<string>): Promise<boolean> {
  if (!segs.length) {
    if (!rel) return false
    found.add(rel)
    return true
  }
  const [seg, ...rest] = segs as [string, ...string[]]
  const at = (name: string) => (rel ? `${rel}/${name}` : name)
  if (seg === '**') {
    let hit = await walk(main, rel, rest, found)
    for (const d of await entries(join(main, rel))) {
      const child = at(d.name)
      if (d.isDirectory() && !covered(child, found)) hit = (await walk(main, child, segs, found)) || hit
    }
    return hit
  }
  if (seg.includes('*')) {
    const re = segmentPattern(seg)
    let hit = false
    for (const d of await entries(join(main, rel))) {
      if (!re.test(d.name)) continue
      if (!rest.length || d.isDirectory()) hit = (await walk(main, at(d.name), rest, found)) || hit
    }
    return hit
  }
  const st = await lstat(join(main, rel, seg)).catch(() => null)
  if (!st || (rest.length && !st.isDirectory())) return false
  return walk(main, at(seg), rest, found)
}

/** A directory's entries, minus `.git`. A missing or unreadable directory has none. */
async function entries(dir: string): Promise<Dirent[]> {
  const list = await readdir(dir, { withFileTypes: true }).catch(() => [] as Dirent[])
  return list.filter((d) => d.name !== '.git')
}

function covered(p: string, found: Set<string>): boolean {
  for (const q of found) if (p === q || p.startsWith(q + '/')) return true
  return false
}

/**
 * Symlinks each planned path into the Worktree, pointing at the Main checkout's copy, after
 * checking that git tracks none of them (in the Main checkout or at the Worktree's base). Throws a
 * CcscxError (`shared-path-tracked`, `-exists`, `-link-failed`) with the message of the
 * `shared-paths` failure. Returns the records: linked, then skipped.
 */
export async function linkSharedPaths(
  ctx: { main: string; worktree: string; env: NodeJS.ProcessEnv },
  plan: SharedPathPlan,
): Promise<SharedPathRecord[]> {
  if (plan.paths.length) {
    const spec = plan.paths.map((p) => `:(literal)${p}`)
    for (const cwd of [ctx.main, ctx.worktree]) {
      const tracked = (await runGit(['ls-files', '-z', '--', ...spec], { cwd, env: ctx.env })).split('\0').filter(Boolean)
      const hit = plan.paths.find((p) => tracked.some((t) => t === p || t.startsWith(p + '/')))
      if (hit) throw new CcscxError('shared-path-tracked', `Shared path ${hit} is tracked by git; Shared paths must be untracked (fix sharedPaths in .ccscx.json)`)
    }
  }
  for (const p of plan.paths) {
    const at = join(ctx.worktree, p)
    if (await lstat(at).catch(() => null)) throw new CcscxError('shared-path-exists', `Shared path ${p} already exists in the Worktree`)
    try {
      await mkdir(dirname(at), { recursive: true })
      await symlink(join(ctx.main, p), at)
    } catch (e) {
      throw new CcscxError('shared-path-link-failed', `linking Shared path ${p} failed: ${(e as Error).message}`)
    }
  }
  return [
    ...plan.paths.map((path): SharedPathRecord => ({ path, state: 'linked' })),
    ...plan.skipped.map((path): SharedPathRecord => ({ path, state: 'skipped' })),
  ]
}

export type ToolAnswer = { success: boolean; text: string }

/**
 * The `unshare({path})` tool (spec §4.4, §5.2), run outside the sandbox: an APFS clone of the
 * Main checkout's copy (`cp -c -R`) to a temp path beside the Worktree, then renamed over the
 * link. Updates the record in place (`by: tool`). A Shared path that already isn't a link is
 * recorded as detected and left alone.
 */
export async function unshare(worktree: string, records: SharedPathRecord[], raw: unknown, now: () => string): Promise<ToolAnswer> {
  const path = toolPath(worktree, raw)
  if (path === null) return { success: false, text: 'unshare needs {path}: a Shared path relative to the worktree root.' }
  const rec = records.find((r) => r.path === path && r.state !== 'skipped')
  if (!rec) {
    const known = records.filter((r) => r.state !== 'skipped').map((r) => r.path)
    const list = known.length ? `Its Shared paths: ${known.join(', ')}` : 'It has no Shared paths.'
    return { success: false, text: `${path} is not a Shared path of this Task. ${list}` }
  }
  const already = { success: true, text: `${path} is already a local copy in the worktree; write to it freely.` }
  if (rec.state === 'unshared') return already
  const link = join(worktree, path)
  const st = await lstat(link).catch(() => null)
  if (!st?.isSymbolicLink()) {
    Object.assign(rec, { state: 'unshared', unsharedAt: now(), by: 'detected' } satisfies Partial<SharedPathRecord>)
    return already
  }
  const source = await readlink(link)
  const temp = join(dirname(worktree), `${unshareTempPrefix(basename(worktree))}${randomBytes(4).toString('hex')}`)
  try {
    await clone(source, temp)
    // rename(2) can't put a directory over a symlink, so a directory's link goes first.
    if ((await lstat(temp)).isDirectory()) {
      await unlink(link)
      crashPoint('unshare.after-unlink')
    }
    await rename(temp, link)
  } catch (e) {
    await rm(temp, { recursive: true, force: true })
    return { success: false, text: `unsharing ${path} failed: ${(e as Error).message}` }
  }
  Object.assign(rec, { state: 'unshared', unsharedAt: now(), by: 'tool' } satisfies Partial<SharedPathRecord>)
  return {
    success: true,
    text: `${path} is now a local copy in the worktree, cloned from the main checkout. Write to it freely: changes stay in this task, and ccscx never commits it.`,
  }
}

/**
 * The name prefix of an unshare's temp clone, beside the Worktrees: `.unshare-<task-id>-<hex>`.
 * Without a Task id, the prefix every Task's clones share.
 */
export function unshareTempPrefix(taskId?: string): string {
  return taskId === undefined ? '.unshare-' : `.unshare-${taskId}-`
}

/**
 * `unshare` half-done (spec §11): a crash between unlinking a directory's link and renaming its
 * clone into place leaves `<worktreesDir>/.unshare-<id>-*`. The clone is deleted, and a linked
 * path whose link went with it is linked again (to `main()`, the Main checkout), so a replayed
 * `unshare` call can redo it. Returns the temp names removed and the paths relinked.
 */
export async function repairUnshare(
  worktree: string,
  records: SharedPathRecord[],
  main: () => Promise<string>,
): Promise<{ removed: string[]; relinked: string[] }> {
  const dir = dirname(worktree)
  const prefix = unshareTempPrefix(basename(worktree))
  let removed: string[]
  try {
    removed = (await readdir(dir)).filter((n) => n.startsWith(prefix))
  } catch {
    return { removed: [], relinked: [] }
  }
  const relinked: string[] = []
  if (!removed.length) return { removed, relinked }
  for (const t of removed) await rm(join(dir, t), { recursive: true, force: true })
  if (worktreeMissing(worktree)) return { removed, relinked }
  const mainDir = await main()
  for (const s of records) {
    if (s.state !== 'linked') continue
    const at = join(worktree, s.path)
    if (await lstat(at).catch(() => null)) continue
    await mkdir(dirname(at), { recursive: true })
    await symlink(join(mainDir, s.path), at)
    relinked.push(s.path)
  }
  return { removed, relinked }
}

/**
 * End of Turn (spec §5.4 step 3): every linked Shared path that is no longer a symlink (a package
 * manager replaced or removed it, say) is recorded as unshared, `by: detected`. It is never re-linked.
 * Returns the paths it recorded.
 */
export async function detectUnshared(worktree: string, records: SharedPathRecord[], now: () => string): Promise<string[]> {
  const found: string[] = []
  for (const rec of records) {
    if (rec.state !== 'linked') continue
    const st = await lstat(join(worktree, rec.path)).catch(() => null)
    if (st?.isSymbolicLink()) continue
    Object.assign(rec, { state: 'unshared', unsharedAt: now(), by: 'detected' } satisfies Partial<SharedPathRecord>)
    found.push(rec.path)
  }
  return found
}

/** The tool's `path`: relative to the Worktree root (`./` and a trailing `/` dropped), or absolute inside it. */
function toolPath(worktree: string, raw: unknown): string | null {
  const p = (raw as { path?: unknown } | null)?.path
  if (typeof p !== 'string' || !p.trim()) return null
  let rel = p.trim()
  if (isAbsolute(rel)) {
    rel = relative(worktree, rel)
    if (rel.startsWith('..')) return rel
  }
  return normalize(rel).replace(/\/+$/, '')
}

/** An APFS clone where the volume allows it, else a plain copy. */
async function clone(source: string, dest: string): Promise<void> {
  try {
    await execFileP('cp', ['-c', '-R', source, dest])
  } catch {
    await rm(dest, { recursive: true, force: true })
    await execFileP('cp', ['-R', source, dest])
  }
}

function segmentPattern(seg: string): RegExp {
  return new RegExp(`^${seg.split('*').map((s) => s.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`)
}

/** The Task's Shared paths that are links into the Main checkout now. */
export function linkedSharedPaths(doc: TaskDoc): string[] {
  return doc.worktree.sharedPaths.filter((s) => s.state === 'linked').map((s) => s.path)
}
