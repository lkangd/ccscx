// The Supervisor's side of pushes (spec §2.3, §5.4 step 6, §6.6): each push event goes, as a `push`
// notification, to the owner's connection only. The MCP server renders and posts it, then acks it
// with `ack`; only the ack advances the delivery watermark. With nobody Attached nothing is sent,
// and the event waits for a catch-up: the `attach` result, or the one post an owner gets when it
// reconnects with its ownerId (only what it has not acked; nothing if nothing is undelivered).
import { CcscxError } from '../core/errors'
import type { Logger } from '../core/log'
import type { TaskDoc, Turn } from '../registry/types'
import type { Connection, Supervisor } from '../supervisor/supervisor'
import type { TaskService, TurnEndedEvent } from '../task/service'
import { chainEnd, chainNotes, terminalTurnNotes, undeliveredTurns } from '../task/ownership'
import { unknownTask } from '../task/status'
import { turnDiffBases } from '../task/turn-diff'
import type { CatchUpEvent, FailedEvent, FinishedEvent, PushEvent, PushKey } from './render'

let catchUpSeq = 0

export function installPushes(sup: Supervisor, tasks: TaskService, log: Logger): void {
  tasks.onTurnEnded((e) => onTurnEnded(sup, tasks, log, e))
  tasks.onTaskFailed((task) => onTaskFailed(sup, log, task))
  sup.handle('ack', (p, conn) => ack(tasks, log, conn, p as PushKey))
  sup.onOwnerHello((conn) => {
    const parts = tasks.undeliveredFor(conn.ownerId!)
    if (!parts.length) return
    const event: CatchUpEvent = { kind: 'catch-up', seq: ++catchUpSeq, tasks: parts }
    conn.notify('push', event)
    log.info('push.sent', { kind: 'catch-up', connId: conn.id, tasks: parts.map((t) => t.task.id), turns: parts.reduce((n, t) => n + t.turns.length, 0) })
  })
}

function onTurnEnded(sup: Supervisor, tasks: TaskService, log: Logger, e: TurnEndedEvent): void {
  const { task, turn } = e
  const l = log.child({ taskId: task.id, codexSessionId: task.codexSessionId, turnId: turn.codexTurnId })
  // A hook-fix chain is pushed once, when it ends (spec §5.4 step 6).
  if (e.chainContinues) {
    l.info('push.held', { kind: 'finished', n: turn.n, reason: 'hook-fix-chain' })
    return
  }
  // An interrupt the owner asked for returns the body in its own result: no push, and delivered.
  if (e.inResult) {
    tasks.markDelivered(task.id, { turns: turn.n })
    l.info('push.in-result', { kind: 'finished', n: turn.n })
    return
  }
  const event = finishedEvent(e)
  const sent = sendToOwner(sup, task, event)
  if (sent) l.info('push.sent', { kind: 'finished', n: turn.n, connections: sent })
  else l.info('push.parked', { kind: 'finished', n: turn.n, ownerId: task.ownerId })
}

function pushTurn({ heldNotes: _notes, ...turn }: Turn): Turn {
  return structuredClone(turn.kind === 'hook-fix' ? { ...turn, finalMessage: null } : turn)
}

/** The `finished` event of an ended Turn: a snapshot, so later changes to the Task don't leak in. */
export function finishedEvent({ task, turn, next, human, chainRoot }: TurnEndedEvent): FinishedEvent {
  const root = chainRoot ?? turn
  let turnBase: string | undefined
  if (turn.commit) {
    for (const entry of turnDiffBases(task)) {
      if (entry.turn.n === root.n) {
        turnBase = entry.base
        break
      }
    }
  }
  return {
    kind: 'finished',
    task: { id: task.id, title: task.title, branch: task.worktree.branch, baseCommit: task.worktree.baseCommit },
    turn: pushTurn(turn),
    turnBase,
    notes: chainNotes(task, root, turn),
    plan: structuredClone(task.progress?.plan ?? []),
    next,
    ...(human ? { human: structuredClone(human) } : {}),
    ...(chainRoot ? { chainRoot: pushTurn(chainRoot) } : {}),
  }
}

let failedSeq = 0

/**
 * `failed` (spec §7.3). There is no watermark for it: an owner who isn't Attached sees the failure
 * in the `attach` result or `status` instead.
 */
function onTaskFailed(sup: Supervisor, log: Logger, task: TaskDoc): void {
  if (!task.failure) return
  const event: FailedEvent = {
    kind: 'failed',
    task: { id: task.id, title: task.title, branch: task.worktree.branch, baseCommit: task.worktree.baseCommit },
    failure: structuredClone(task.failure),
    seq: ++failedSeq,
    turnNotes: terminalTurnNotes(task),
  }
  const sent = sendToOwner(sup, task, event)
  const l = log.child({ taskId: task.id, codexSessionId: task.codexSessionId })
  if (sent) l.info('push.sent', { kind: 'failed', stage: task.failure.stage, connections: sent })
  else l.info('push.parked', { kind: 'failed', stage: task.failure.stage, ownerId: task.ownerId })
}

/** Sends to every connection presenting the Task's ownerId. Returns how many there were. */
export function sendToOwner(sup: Supervisor, task: TaskDoc, event: PushEvent): number {
  return task.ownerId ? sendToOwnerId(sup, task.ownerId, event) : 0
}

/** Sends to every connection presenting `ownerId`. Returns how many there were. */
export function sendToOwnerId(sup: Supervisor, ownerId: string, event: PushEvent): number {
  const owners = sup.connections().filter((c) => c.ownerId === ownerId)
  for (const c of owners) c.notify('push', event)
  return owners.length
}

function ack(tasks: TaskService, log: Logger, conn: Connection, key: PushKey): { acked: true } {
  if (key?.kind === 'failed') {
    const doc = typeof key.task === 'string' ? tasks.doc(key.task) : null
    if (doc?.status === 'failed' && conn.ownerId && conn.ownerId === doc.ownerId) {
      const notes = terminalTurnNotes(doc)
      if (notes) tasks.markDelivered(doc.id, { turns: notes.turn })
    }
    return { acked: true }
  }
  if (key?.kind === 'moved' || key?.kind === 'cleaned-up') return { acked: true }
  if (key?.kind === 'catch-up' && Array.isArray(key.tasks)) {
    for (const t of key.tasks) {
      const doc = typeof t?.task === 'string' ? tasks.doc(t.task) : null
      // A Task attached elsewhere since the post: its new owner got the catch-up in its attach result.
      if (!doc || !conn.ownerId || doc.ownerId !== conn.ownerId) {
        log.warn('push.ack-skipped', { taskId: t?.task ?? null, kind: 'catch-up', ownerId: conn.ownerId })
        continue
      }
      const turns = t.turnIds ?? undeliveredTurns(doc).map((root) => chainEnd(doc, root).n).filter((end) => end <= t.turns)
      tasks.markDelivered(t.task, { turns, notifies: t.notifies, asks: t.asks })
    }
    return { acked: true }
  }
  if (key?.kind === 'ask-answered') return { acked: true } // news only: no watermark
  const bad = () =>
    new CcscxError(
      'bad-params',
      'ack needs {task, kind: "finished", turn}, {task, kind: "asks", ask}, {task, kind: "notifies", total}, {task, kind: "moved", seq} or {kind: "catch-up", tasks}',
    )
  if (key?.kind !== 'finished' && key?.kind !== 'asks' && key?.kind !== 'notifies') throw bad()
  const id = key.kind === 'finished' ? key.turn : key.kind === 'asks' ? key.ask : key.total
  if (typeof key.task !== 'string' || typeof id !== (key.kind === 'asks' ? 'string' : 'number')) throw bad()
  const doc = tasks.doc(key.task)
  if (!doc) throw unknownTask(key.task)
  if (!conn.ownerId || conn.ownerId !== doc.ownerId) throw new CcscxError('not-owner', `Task ${key.task} is not yours`)
  if (key.kind === 'finished') tasks.markDelivered(key.task, { turns: key.turn })
  else if (key.kind === 'asks') tasks.markDelivered(key.task, { asks: [key.ask] })
  else tasks.markDelivered(key.task, { notifies: key.total })
  return { acked: true }
}
