// Named durations, shortened in child-process tests with CCSCX_TEST_TIMINGS (spec §13.2),
// e.g. CCSCX_TEST_TIMINGS='{"supervisorIdleMs":200}'. In-process tests use the Clock instead.
import { CcscxError } from './errors'

/** Every duration ccscx waits on that a process test may need to shorten. Add new ones here. */
export const DEFAULT_TIMINGS = {
  modelListTimeoutMs: 5_000,
  /** How long launches reuse a failed catalog lookup before trying again. */
  modelListBackoffMs: 3 * 60_000,
  /** §2.4: the Supervisor exits after this long with nothing to keep it up. */
  supervisorIdleMs: 10 * 60_000,
  /** §2.4: a request held during startup reconciliation fails with `supervisor-recovering` after this. */
  recoveringHoldMs: 30_000,
  /** §11: an interrupt with no `turn/completed` after this kills the app-server. */
  interruptKillMs: 30_000,
  /** §2.4: the window in which 3 unclean Supervisor exits count as a crash loop. */
  crashLoopWindowMs: 10 * 60_000,
  /**
   * §11: a Turn still open this long after Codex reported its thread idle is looked up in the
   * rollout, and ended from it if Codex finished it (a lost `turn/completed`, ticket 22).
   */
  turnEndCheckMs: 10_000,
  /** §10.1: the most often Progress is written while a Turn runs. */
  progressWriteMs: 2_000,
  /** §2.4: how long a client keeps trying to reach a Supervisor it (re)spawned before giving up. */
  supervisorStartMs: 10_000,
  /** §2.1: how long a freshly spawned app-server has to start listening on its socket. */
  appServerStartMs: 10_000,
  /** §4.6: how often an adopted old-version app-server is asked whether its Turns have drained. */
  codexDrainPollMs: 2_000,
  /** §6.5: a failed inbox post is retried after this, then after 4× this (3 attempts over ~10 s). */
  inboxRetryMs: 2_000,
  /** A WebSocket peer that doesn't answer our close frame within this is dropped. */
  wsCloseGraceMs: 1_000,
  /** `ccscx logs --follow`: how often the log files are re-read. */
  logsFollowPollMs: 250,
  /** `ccscx tail --follow`: how often a Supervisor that went away is looked for again. */
  tailReconnectMs: 500,
}

export type Timings = typeof DEFAULT_TIMINGS

export function resolveTimings(env: NodeJS.ProcessEnv): Timings {
  const raw = env.CCSCX_TEST_TIMINGS
  if (!raw) return { ...DEFAULT_TIMINGS }
  const bad = (why: string) => new CcscxError('bad-test-timings', `CCSCX_TEST_TIMINGS: ${why}`)
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw bad('not valid JSON')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw bad('expected a JSON object')
  const out: Timings = { ...DEFAULT_TIMINGS }
  for (const [k, v] of Object.entries(parsed)) {
    if (!Object.hasOwn(DEFAULT_TIMINGS, k)) throw bad(`unknown timing '${k}'`)
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw bad(`'${k}' must be a non-negative number of ms`)
    out[k as keyof Timings] = v
  }
  return out
}
