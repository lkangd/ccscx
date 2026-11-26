// The record of unclean Supervisor exits (spec §2.4): a client that sees supervisor.sock drop
// without `exiting` adds that Supervisor's pid here. Three within `crashLoopWindowMs` is a crash
// loop: clients stop respawning automatically, and `doctor` reports it. Shared by every client of
// the repo, so one crash seen by several clients counts once.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { CcscxPaths } from '../core/paths'

export type SupervisorCrash = { pid: number; at: number }

/** The number of unclean exits that makes a crash loop. */
export const CRASH_LOOP_EXITS = 3

export function crashesPath(paths: CcscxPaths): string {
  return join(paths.runDir, 'supervisor-crashes.json')
}

/** The unclean exits recorded within `windowMs` of `now`, oldest first. */
export function readCrashes(paths: CcscxPaths, now: number, windowMs: number): SupervisorCrash[] {
  let list: unknown
  try {
    list = JSON.parse(readFileSync(crashesPath(paths), 'utf8'))
  } catch {
    return []
  }
  if (!Array.isArray(list)) return []
  return list.filter(
    (c): c is SupervisorCrash => typeof c?.pid === 'number' && typeof c?.at === 'number' && now - c.at <= windowMs && c.at <= now,
  )
}

/** Records one unclean exit (once per pid) and returns the exits now within the window. */
export function recordCrash(paths: CcscxPaths, pid: number, now: number, windowMs: number): SupervisorCrash[] {
  const crashes = readCrashes(paths, now, windowMs)
  if (!crashes.some((c) => c.pid === pid)) crashes.push({ pid, at: now })
  const file = crashesPath(paths)
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(crashes))
  renameSync(tmp, file)
  return crashes
}

export function inCrashLoop(paths: CcscxPaths, now: number, windowMs: number): boolean {
  return readCrashes(paths, now, windowMs).length >= CRASH_LOOP_EXITS
}
