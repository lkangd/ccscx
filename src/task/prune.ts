// `prune` (spec §10.1 retention, §12): what it removes, found and then deleted by the Supervisor.
// It removes `cleaned-up` Registry records, their Codex rollouts in the ccscx Codex home, and
// installed Codex versions other than the pin and any a running process still uses. It never
// touches live Tasks, branches, logs or `~/.codex`: the only files it deletes are Registry
// documents, rollout files under `<codexHome>/sessions` and `archived_sessions`, and version
// directories under `$CCSCX_HOME/codex`, and it never follows a symlink.
import { spawnSync } from 'node:child_process'
import { lstatSync, readdirSync, rmSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { TaskDoc } from '../registry/types'

/** `tasks` and `codexVersions` narrow it to what a human confirmed after a dry run. */
export type PruneParams = { olderThan?: string; dryRun?: boolean; tasks?: string[]; codexVersions?: string[] }

/** What was (or, with `dryRun`, would be) removed. */
export type PruneResult = { dryRun: boolean; records: string[]; rollouts: string[]; codexVersions: string[] }

export type PrunePlanInput = {
  /** Every readable Task document. Only `cleaned-up` ones are candidates. */
  docs: TaskDoc[]
  now: number
  /** Only records cleaned up at least this long ago; null = all. */
  olderThanMs: number | null
  /** `$CCSCX_HOME/codex-home`. */
  codexHome: string
  /** `$CCSCX_HOME/codex`. */
  codexDir: string
  /** The pinned version, always kept. */
  pin: string
  /** Versions a running process uses, kept too. */
  inUse: Set<string>
  only?: { tasks?: string[]; codexVersions?: string[] }
}

export function prunePlan(o: PrunePlanInput): Omit<PruneResult, 'dryRun'> {
  const cutoff = o.olderThanMs === null ? Number.POSITIVE_INFINITY : o.now - o.olderThanMs
  const pruned = o.docs.filter(
    (d) =>
      d.status === 'cleaned-up' &&
      Date.parse(d.cleanup?.at ?? d.updatedAt) <= cutoff &&
      (!o.only?.tasks || o.only.tasks.includes(d.id)),
  )
  const sessions = new Set(pruned.flatMap((d) => (d.codexSessionId ? [d.codexSessionId] : [])))
  const rollouts = ['sessions', 'archived_sessions'].flatMap((dir) => files(join(o.codexHome, dir))).filter((f) => sessions.has(sessionOf(f) ?? ''))
  const codexVersions = dirs(o.codexDir).filter(
    (v) => !v.startsWith('.') && v !== o.pin && !o.inUse.has(v) && (!o.only?.codexVersions || o.only.codexVersions.includes(v)),
  )
  return { records: pruned.map((d) => d.id).sort(), rollouts: rollouts.sort(), codexVersions: codexVersions.sort() }
}

/** Deletes a plan's rollouts and Codex versions. The records go through the Registry. */
export function removeFiles(plan: Pick<PruneResult, 'rollouts' | 'codexVersions'>, codexDir: string): void {
  for (const f of plan.rollouts) {
    try {
      unlinkSync(f)
    } catch {
      // gone already
    }
  }
  for (const v of plan.codexVersions) rmSync(join(codexDir, v), { recursive: true, force: true })
}

/** The session id at the end of `rollout-<timestamp>-<uuid>.jsonl`. */
function sessionOf(path: string): string | null {
  const m = /rollout-.*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(\.[a-z0-9]+)?$/i.exec(path)
  return m ? m[1]! : null
}

/** Every regular file under `dir`, never through a symlink. */
function files(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    let names: string[]
    try {
      names = readdirSync(d)
    } catch {
      return
    }
    for (const n of names) {
      const p = join(d, n)
      const st = lstatSync(p)
      if (st.isDirectory()) walk(p)
      else if (st.isFile()) out.push(p)
    }
  }
  walk(dir)
  return out
}

/** The real directories in `dir` (not symlinks). */
function dirs(dir: string): string[] {
  try {
    return readdirSync(dir).filter((n) => lstatSync(join(dir, n)).isDirectory())
  } catch {
    return []
  }
}

/**
 * The installed versions some running process was started from (`<codexDir>/<v>/…`): an app-server
 * this or another repo's Supervisor runs, a `codex resume`, anything. From `ps`.
 */
export function codexVersionsInUse(codexDir: string): Set<string> {
  const r = spawnSync('ps', ['-axww', '-o', 'command='], { encoding: 'utf8' })
  const out = new Set<string>()
  const prefix = `${codexDir}/`
  for (const line of (r.stdout ?? '').split('\n')) {
    let i = line.indexOf(prefix)
    while (i >= 0) {
      const v = line.slice(i + prefix.length).split('/')[0]
      if (v) out.add(v)
      i = line.indexOf(prefix, i + 1)
    }
  }
  return out
}
