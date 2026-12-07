// A Task as the Supervisor holds it in memory (`Live`), and the in-memory side of its running
// Turn (`LiveTurn`): what the Task service, its slot gate and its startup recovery share.
import { join } from 'node:path'
import type { CodexConnection } from '../codex/adapter'
import type { DynamicToolCallResponse, ThreadItem, TurnError } from '../codex/protocol'
import type { Timer } from '../core/clock'
import { canonicalPath } from '../core/paths'
import type { FinishedEvent, HumanNote, NextState } from '../push/render'
import type { Actor, TaskDoc, Turn } from '../registry/types'
import type { ProgressState } from './progress'

/** A Task this Supervisor is working on. `doc` is the source of truth; the Registry copy follows it. */
export type Live = {
  doc: TaskDoc
  /** The canonical thread cwd: the Worktree root or its `cwd` subpath. */
  threadCwd: string
  turn: LiveTurn | null
  progressTimer: Timer | null
  lastProgressWrite: number
  /** The thread's latest token total, so each Turn's Progress counts its own tokens. */
  threadTokens: number
  /** The pending `ask` calls, by callId: answering one unblocks Codex. */
  askWaiters: Map<string, (r: DynamicToolCallResponse) => void>
  /** The Notify coalescing window (spec §6.4), and the total already pushed or parked. */
  notifyTimer: Timer | null
  notifiesPushed: number
  /** Set while the Task waits in the repo FIFO (spec §8.1): `grant` starts its Turn, `cancel` drops the wait. */
  waiter: { grant: () => void; cancel: () => void } | null
  /** The app-server connection its thread was started or resumed on; any other needs `thread/resume` first. */
  resumedOn: CodexConnection | null
}

export type LiveTurn = {
  record: Turn
  /** The app-server connection the Turn runs on. */
  conn: CodexConnection
  /** Every item Codex completed in this Turn, in order. */
  items: ThreadItem[]
  /** The last `error{willRetry: false}`, for the failure cause. */
  lastError: TurnError | null
  systemError: boolean
  progress: ProgressState
  ended: boolean
  /** Settles once `turn/start` is about to go out, after the pre-Turn commit (or the Turn ended first). */
  sent: Promise<void>
  resolveSent: () => void
  /** True while `turn/start` is out and unanswered: the only time an event may tell the Turn its id. */
  starting: boolean
  /** The other Turns' ids whose events this Turn ignored (logged once each). */
  ignoredTurnIds: Set<string>
  /** The check `thread/status/changed` idle arms, in case `turn/completed` never comes. */
  endCheck: Timer | null
  /** Settles once `turn/start` has answered (either way). */
  accepted: Promise<void>
  resolveAccepted: () => void
  /** Resolves when the end-of-Turn pipeline is done, with the queued Turn it started, if any. */
  done: Promise<TurnEnd>
  resolveDone: (e: TurnEnd) => void
  /** Resolves as soon as the Turn has stopped (`turn/completed`, or lost), before the pipeline. */
  stopped: Promise<void>
  resolveStopped: () => void
  /** Set by `interrupt` before `turn/interrupt` is sent. `silent`: a forced cleanup's, never pushed. */
  interrupt: { by: Actor; silent?: true } | null
  /** The queue items the CLI added while this Turn ran, for the `Human:` line (spec §7.4). */
  humanQueued: Set<string>
}

/** `finished`: the Turn's `finished` event as it stood at step 6, for an `interrupt` result. */
export type TurnEnd = { started: { item: string; n: number } | null; event: TurnEndedEvent; finished: FinishedEvent }

/**
 * A Turn that just ended, as the end-of-Turn pipeline hands it to listeners (the `finished` push).
 * `inResult`: the owner's own `interrupt` call returns the body, so nothing is pushed (spec §7.3).
 */
export type TurnEndedEvent = {
  task: TaskDoc
  turn: Turn
  next: NextState
  human?: HumanNote
  inResult: boolean
  /** The root Turn of the hook-fix chain this Turn belongs to (itself, for a root that gave up at once). */
  chainRoot?: Turn
  /** The chain goes on with a fix-up Turn: no push until it ends (spec §5.4 step 6). */
  chainContinues?: boolean
}

/** A Task as this Supervisor holds it in memory, from its document. */
export function newLive(doc: TaskDoc): Live {
  return {
    doc,
    threadCwd: canonicalPath(join(doc.worktree.path, doc.worktree.cwd)),
    turn: null,
    progressTimer: null,
    lastProgressWrite: 0,
    threadTokens: 0,
    askWaiters: new Map(),
    notifyTimer: null,
    notifiesPushed: 0,
    waiter: null,
    resumedOn: null,
  }
}

/** The in-memory side of a Turn record: what its start, its events and its end hang off. */
export function newLiveTurn(record: Turn, conn: CodexConnection, threadTokens: number): LiveTurn {
  let resolveAccepted!: () => void
  let resolveDone!: (e: TurnEnd) => void
  let resolveStopped!: () => void
  let resolveSent!: () => void
  return {
    record,
    conn,
    items: [],
    lastError: null,
    systemError: false,
    progress: { retryAttempts: 0, tokenBaseline: threadTokens, threadTokens },
    ended: false,
    sent: new Promise<void>((r) => (resolveSent = r)),
    resolveSent: () => resolveSent(),
    starting: false,
    ignoredTurnIds: new Set(),
    endCheck: null,
    accepted: new Promise<void>((r) => (resolveAccepted = r)),
    resolveAccepted: () => resolveAccepted(),
    done: new Promise<TurnEnd>((r) => (resolveDone = r)),
    resolveDone: (e) => resolveDone(e),
    stopped: new Promise<void>((r) => (resolveStopped = r)),
    resolveStopped: () => resolveStopped(),
    interrupt: null,
    humanQueued: new Set(),
  }
}
