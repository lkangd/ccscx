// supervisor.lock (spec §2.4): keeps a repo to one Supervisor. Created exclusively (a whole temp
// file hard-linked into place, so it is never seen empty) and holding {pid, processStartTime, version}. It is stale when that pid is dead or now belongs to a process
// with another start time (pid reuse). A taker writes a temp lock, renames it over the stale one,
// then re-reads it to confirm it won.
import { execFileSync } from 'node:child_process'
import { linkSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { type Clock, systemClock } from '../core/clock'
import { crashPoint } from '../core/crash'

export type LockInfo = { pid: number; processStartTime: string | null; version: string }

export type LockResult = { ok: true; info: LockInfo; release(): void } | { ok: false; holder: LockInfo }

/** A lock file this young that doesn't parse may be mid-write by its creator, so it isn't stale yet. */
const FRESH_UNPARSEABLE_MS = 2_000
/** How long a taker waits after its rename before confirming, so a racing taker's rename lands first. */
const TAKEOVER_SETTLE_MS = 30

/**
 * The start time of a live process as `ps` prints it (fixed locale and UTC, so every process reads
 * the same string), or null when there is no such process.
 */
export function processStartTime(pid: number): string | null {
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: process.env.PATH ?? '/bin:/usr/bin', LC_ALL: 'C', TZ: 'UTC' },
    }).trim()
    return out || null
  } catch {
    return null
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Whether the process a lock names is still the one that wrote it. */
export function isHolderLive(info: LockInfo): boolean {
  if (!Number.isInteger(info.pid) || info.pid <= 0 || !isAlive(info.pid)) return false
  return processStartTime(info.pid) === info.processStartTime
}

function readInfo(path: string): { text: string; info: LockInfo | null } | null {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  try {
    const v = JSON.parse(text) as LockInfo
    return { text, info: typeof v?.pid === 'number' ? v : null }
  } catch {
    return { text, info: null }
  }
}

function sameHolder(a: LockInfo | null, b: LockInfo): boolean {
  return !!a && a.pid === b.pid && a.processStartTime === b.processStartTime
}

/** Takes the lock for this process, or reports the live holder. */
export async function acquireLock(path: string, opts: { version: string; clock?: Clock }): Promise<LockResult> {
  const clock = opts.clock ?? systemClock
  const me: LockInfo = { pid: process.pid, processStartTime: processStartTime(process.pid), version: opts.version }
  const body = JSON.stringify(me)
  const won = (): LockResult => ({
    ok: true,
    info: me,
    release: () => {
      if (sameHolder(readInfo(path)?.info ?? null, me)) unlinkSync(path)
    },
  })

  for (let attempt = 0; attempt < 5; attempt++) {
    // O_EXCL semantics with no empty-file window: the whole lock is written to a temp file, then
    // hard-linked into place, which fails with EEXIST if a lock is already there.
    const created = `${path}.new-${process.pid}`
    writeFileSync(created, body)
    try {
      linkSync(created, path)
      crashPoint('lock.created')
      return won()
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    } finally {
      rmSync(created, { force: true })
    }

    const current = readInfo(path)
    if (!current) continue // released in between; try O_EXCL again
    if (current.info && isHolderLive(current.info)) return { ok: false, holder: current.info }
    if (!current.info && ageMs(path, clock) < FRESH_UNPARSEABLE_MS) {
      return { ok: false, holder: { pid: 0, processStartTime: null, version: 'unknown' } }
    }

    // Stale: replace it, unless someone replaced it since we looked.
    const temp = `${path}.tmp-${process.pid}`
    writeFileSync(temp, body)
    if (readInfo(path)?.text !== current.text) {
      unlinkSync(temp)
      continue
    }
    renameSync(temp, path)
    await new Promise<void>((r) => clock.setTimeout(r, TAKEOVER_SETTLE_MS))
    const confirmed = readInfo(path)?.info ?? null
    if (sameHolder(confirmed, me)) return won()
    if (confirmed && isHolderLive(confirmed)) return { ok: false, holder: confirmed }
  }
  throw new Error(`could not take ${path}`)
}

function ageMs(path: string, clock: Clock): number {
  try {
    return clock.now() - statSync(path).mtimeMs
  } catch {
    return Infinity
  }
}
