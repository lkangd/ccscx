// The Supervisor's side of pushes (spec §2.3, §5.4 step 6, §6.6): each push event goes, as a `push`
// notification, to the owner's connection only. The MCP server renders and posts it, then acks it
// with `ack`; only the ack advances the delivery watermark. With nobody Attached nothing is sent,
// and the event waits for a catch-up (ticket 06).
import { CcscxError } from '../core/errors'
import type { Logger } from '../core/log'
import type { TaskDoc } from '../registry/types'
import type { Connection, Supervisor } from '../supervisor/supervisor'
import type { TaskService, TurnEndedEvent } from '../task/service'
import { unknownTask } from '../task/status'
import type { FinishedEvent, PushEvent, PushKey } from './render'

export function installPushes(sup: Supervisor, tasks: TaskService, log: Logger): void {
  tasks.onTurnEnded((e) => onTurnEnded(sup, tasks, log, e))
  sup.handle('ack', (p, conn) => ack(tasks, conn, p as PushKey))
}

function onTurnEnded(sup: Supervisor, tasks: TaskService, log: Logger, { task, turn }: TurnEndedEvent): void {
  const l = log.child({ taskId: task.id, codexSessionId: task.codexSessionId, turnId: turn.codexTurnId })
  // An interrupt the owner asked for returns the body in its own result (ticket 08): no push, delivered.
  if (turn.outcome === 'interrupted' && turn.interruptCause === 'requested' && turn.interruptedBy === 'owner') {
    tasks.markDelivered(task.id, { turns: turn.n })
    return
  }
  const event: FinishedEvent = {
    kind: 'finished',
    task: { id: task.id, title: task.title, branch: task.worktree.branch, baseCommit: task.worktree.baseCommit },
    turn: structuredClone(turn),
    plan: structuredClone(task.progress?.plan ?? []),
    next: { kind: 'idle' }, // ticket 08: `started` / `held`
  }
  const sent = sendToOwner(sup, task, event)
  if (sent) l.info('push.sent', { kind: 'finished', n: turn.n, connections: sent })
  else l.info('push.parked', { kind: 'finished', n: turn.n, ownerId: task.ownerId })
}

/** Sends to every connection presenting the Task's ownerId. Returns how many there were. */
export function sendToOwner(sup: Supervisor, task: TaskDoc, event: PushEvent): number {
  if (!task.ownerId) return 0
  const owners = sup.connections().filter((c) => c.ownerId === task.ownerId)
  for (const c of owners) c.notify('push', event)
  return owners.length
}

function ack(tasks: TaskService, conn: Connection, key: PushKey): { acked: true } {
  if (typeof key?.task !== 'string' || key.kind !== 'finished' || typeof key.turn !== 'number')
    throw new CcscxError('bad-params', 'ack needs {task, kind: "finished", turn}')
  const doc = tasks.doc(key.task)
  if (!doc) throw unknownTask(key.task)
  if (!conn.ownerId || conn.ownerId !== doc.ownerId) throw new CcscxError('not-owner', `Task ${key.task} is not yours`)
  tasks.markDelivered(key.task, { turns: key.turn })
  return { acked: true }
}
