// Codex usage (spec §4.7, §8.3): the account's rate-limit windows, read with
// `account/rateLimits/read` when the Supervisor connects to an app-server and merged from every
// sparse `account/rateLimits/updated`. Windows are identified by their duration, never by the
// primary/secondary slot. Usage is per account, not per repo, so the snapshot lives in
// `$CCSCX_HOME/usage.json`, where read-only CLI commands find it without a Supervisor.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { RateLimitSnapshot } from './generated/v2/RateLimitSnapshot'
import type { GetAccountRateLimitsResponse } from './generated/v2/GetAccountRateLimitsResponse'

export type UsageWindow = { usedPercent: number; windowDurationMins: number; resetsAt: number | null }

/**
 * `chatgpt`: the windows of each metered bucket, keyed by `limitId` (`codex` is the default one).
 * `api-key`: Codex can't read usage under API-key auth, and ccscx shows none.
 */
export type UsageState = { auth: 'chatgpt'; buckets: Record<string, UsageWindow[]>; updatedAt: string } | { auth: 'api-key'; updatedAt: string }

const DEFAULT_BUCKET = 'codex'
const WARN_PERCENT = 90
const DAY_MS = 24 * 60 * 60_000

/** Merges a snapshot: a window replaces the one of the same duration, and a null slot clears nothing. */
export function mergeSnapshot(state: UsageState | null, snap: RateLimitSnapshot, at: string): UsageState {
  const buckets = state?.auth === 'chatgpt' ? structuredClone(state.buckets) : {}
  const key = snap.limitId ?? DEFAULT_BUCKET
  const windows = buckets[key] ?? []
  for (const w of [snap.primary, snap.secondary]) {
    if (!w || w.windowDurationMins === null) continue
    const next = { usedPercent: w.usedPercent, windowDurationMins: w.windowDurationMins, resetsAt: w.resetsAt }
    const i = windows.findIndex((x) => x.windowDurationMins === w.windowDurationMins)
    if (i >= 0) windows[i] = next
    else windows.push(next)
  }
  windows.sort((a, b) => a.windowDurationMins - b.windowDurationMins)
  buckets[key] = windows
  return { auth: 'chatgpt', buckets, updatedAt: at }
}

/** The state from an `account/rateLimits/read` answer. */
export function fromRead(r: GetAccountRateLimitsResponse, at: string): UsageState {
  let state = mergeSnapshot(null, r.rateLimits, at)
  for (const snap of Object.values(r.rateLimitsByLimitId ?? {})) if (snap) state = mergeSnapshot(state, snap, at)
  return state
}

/** `5h`, `weekly`, `daily`, else `90m` / `12h` / `3d`. */
export function windowLabel(mins: number): string {
  if (mins === 10_080) return 'weekly'
  if (mins === 1_440) return 'daily'
  if (mins % 1_440 === 0) return `${mins / 1_440}d`
  if (mins % 60 === 0) return `${mins / 60}h`
  return `${mins}m`
}

/** `14:05` within a day, else the weekday (`Mon`), in local time. */
export function resetText(resetsAtS: number, now: number): string {
  const d = new Date(resetsAtS * 1000)
  if (d.getTime() - now < DAY_MS) return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  return d.toLocaleDateString('en-US', { weekday: 'short' })
}

/** The default bucket's windows that haven't reset yet: after a reset, the old percentage means nothing. */
function current(state: UsageState | null, now: number): UsageWindow[] {
  if (state?.auth !== 'chatgpt') return []
  return (state.buckets[DEFAULT_BUCKET] ?? []).filter((w) => w.resetsAt === null || w.resetsAt * 1000 > now)
}

/** `codex usage: 5h 62% (resets 14:05) · weekly 31% (resets Mon)`, or null (API-key auth, nothing known). */
export function usageHeader(state: UsageState | null, now: number): string | null {
  const windows = current(state, now)
  if (!windows.length) return null
  const parts = windows.map((w) => `${windowLabel(w.windowDurationMins)} ${Math.round(w.usedPercent)}%${w.resetsAt ? ` (resets ${resetText(w.resetsAt, now)})` : ''}`)
  return `codex usage: ${parts.join(' · ')}`
}

/** When the exhausted windows reset (the last of them), or null when nothing is exhausted. */
export function exhaustedUntil(state: UsageState | null, now: number, all = false): number | null {
  if (state?.auth !== 'chatgpt') return null
  const windows = all ? Object.values(state.buckets).flat().filter((w) => w.resetsAt === null || w.resetsAt * 1000 > now) : current(state, now)
  const hit = windows.filter((w) => w.usedPercent >= 100 && w.resetsAt !== null)
  return hit.length ? Math.max(...hit.map((w) => w.resetsAt!)) : null
}

/**
 * Result warnings (spec §7.1): `codex usage limit reached until 14:05` (launch, send, queue(resume)),
 * and with `nearLimit` (launch) `codex usage at 92% of the 5h window (resets 14:05)`.
 */
export function usageWarnings(state: UsageState | null, now: number, o: { nearLimit?: boolean } = {}): string[] {
  const until = exhaustedUntil(state, now)
  if (until !== null) return [`codex usage limit reached until ${resetText(until, now)}`]
  if (!o.nearLimit) return []
  return current(state, now)
    .filter((w) => w.usedPercent >= WARN_PERCENT)
    .map((w) => `codex usage at ${Math.round(w.usedPercent)}% of the ${windowLabel(w.windowDurationMins)} window${w.resetsAt ? ` (resets ${resetText(w.resetsAt, now)})` : ''}`)
}

/** Reads `usage.json`; null when there is none or it can't be read. */
export function readUsage(file: string): UsageState | null {
  try {
    const s = JSON.parse(readFileSync(file, 'utf8')) as UsageState
    return s && (s.auth === 'chatgpt' || s.auth === 'api-key') ? s : null
  } catch {
    return null
  }
}

/** Writes `usage.json` by temp file and rename, so a reader never sees a torn file. */
export function writeUsage(file: string, state: UsageState): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, `${JSON.stringify(state)}\n`)
  renameSync(tmp, file)
}

/** The API-key answer to `account/rateLimits/read` (codex 0.168). */
export const isApiKeyRefusal = (message: string): boolean => /chatgpt authentication required/i.test(message)
