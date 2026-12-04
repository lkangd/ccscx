// The Task events `ccscx tail` shows (spec §12): derived from a Task document, so the history
// without `--follow` comes straight from the Registry, and the Supervisor's observer stream is the
// difference between two writes of the same document, plus the Progress deltas (§3.5) a running
// Turn produces between writes.
import type { ProgressSnapshot, TaskDoc, Turn } from '../registry/types'
import { cut } from './messaging'
import { chainGoesOn, chainRoot, turnLine } from './ownership'
import { short } from '../push/render'

/** One line of `tail`: `HH:MM:SS <task> <verb> <text>`. `at` is ISO. */
export type TaskEvent = { at: string; task: string; verb: string; text: string }

/** An event with the identity it is de-duplicated by across writes. */
type Keyed = TaskEvent & { key: string }

/** `tail` text is one line of at most 200 chars (spec §8.4). */
export const TAIL_TEXT_MAX = 200

export const oneLine = (s: string) => cut(s.replace(/\s+/g, ' ').trim(), TAIL_TEXT_MAX)

/** Every event the document records, oldest first. */
export function taskEvents(doc: TaskDoc): TaskEvent[] {
  return keyedEvents(doc).map(({ key: _, ...e }) => e)
}

/** The last `n` events of one Task, oldest first. */
export function recentEvents(doc: TaskDoc, n = 20): TaskEvent[] {
  return taskEvents(doc).slice(-n)
}

/** The keys of the events a document records, the baseline the next write is compared with. */
export function eventKeys(doc: TaskDoc): Set<string> {
  return new Set(keyedEvents(doc).map((e) => e.key))
}

/** The events in `doc` that weren't there at the write the keys came from. */
export function newEvents(seen: Set<string>, doc: TaskDoc): TaskEvent[] {
  return keyedEvents(doc).flatMap(({ key, ...e }) => (seen.has(key) ? [] : [e]))
}

function keyedEvents(doc: TaskDoc): Keyed[] {
  const out: Keyed[] = []
  const add = (key: string, at: string | null | undefined, verb: string, text: string) => {
    if (at) out.push({ key, at, task: doc.id, verb, text: oneLine(text) })
  }
  add('launched', doc.createdAt, 'launched', `"${doc.title}" on ${doc.worktree.branch}`)
  for (const t of doc.turns) {
    add(`started:${t.n}`, t.startedAt, 'started', startedText(t))
    if (t.preTurnCommit) add(`manual:${t.n}`, t.startedAt, 'manual', `changes before turn ${t.n} committed as ${short(t.preTurnCommit)}`)
    t.steers.forEach((s, i) => add(`steered:${t.n}:${i}`, s.at, 'steered', `turn ${t.n}: ${s.text}`))
    for (const a of doc.asks.filter((a) => a.turn === t.n)) {
      add(`asked:${a.id}`, a.askedAt, 'asked', `${a.id}: ${a.question}`)
      if (a.state === 'answered') add(`answered:${a.id}`, a.repliedAt, 'answered', `${a.id}: ${a.reply ?? ''}`)
    }
    if (!t.endedAt) continue
    // A hook-fix chain ends as one Turn, as its `finished` push says (spec §7.4): the root's line
    // with the last fix-up's outcome and commit. The Turns before its end only say a fix-up follows.
    if (chainGoesOn(doc, t)) add(`hook-failed:${t.n}`, t.endedAt, 'hook-failed', `turn ${t.n}: the commit hooks failed; a fix-up turn follows`)
    else {
      const root = chainRoot(doc, t)
      const fix = root.hookFixResult
      const hookTail = fix?.result === 'gave-up' ? fix.hookOutputTail.trim().split('\n').pop()?.slice(-100) : undefined
      add(`ended:${t.n}`, t.endedAt, 'ended', turnLine(root, doc, hookTail))
    }
  }
  const first = doc.notifies.total - doc.notifies.recent.length
  doc.notifies.recent.forEach((m, i) => add(`notify:${first + i + 1}`, m.at, 'notify', m.message))
  for (const q of doc.queue.items) add(`queued:${q.id}:${q.enqueuedAt}`, q.enqueuedAt, 'queued', `${q.id} ${q.kind}: ${q.prompt}`)
  const held = doc.queue.held
  if (held) add(`held:${held.atTurn}:${held.reason}`, doc.turns[held.atTurn - 1]?.endedAt, 'held', `the queue after turn ${held.atTurn} (${held.reason})`)
  if (doc.slotWait)
    add(`waiting:${doc.slotWait.requestedAt}`, doc.slotWait.requestedAt, 'waiting', doc.slotWait.reason === 'cap' ? 'for a slot (the Active Turn cap)' : 'for the Codex upgrade')
  if (doc.failure) add(`failed:${doc.failure.stage}`, doc.updatedAt, 'failed', `${doc.failure.stage}: ${doc.failure.message}`)
  if (doc.cleanup?.state === 'done') add('cleaned-up', doc.cleanup.at ?? doc.updatedAt, 'cleaned-up', cleanedUpText(doc))
  // Stable: events at the same instant keep the order they happen in.
  return out.map((e, i) => ({ e, i })).sort((a, b) => a.e.at.localeCompare(b.e.at) || a.i - b.i).map((x) => x.e)
}

function startedText(t: Turn): string {
  if (t.kind === 'hook-fix' && t.hookFix) return `turn ${t.n} (fix-up ${t.hookFix.attempt} for turn ${t.hookFix.rootTurn})`
  return `turn ${t.n}${t.kind === 'initial' ? '' : ` (${t.kind})`}: ${t.prompt}`
}

function cleanedUpText(doc: TaskDoc): string {
  const c = doc.cleanup!
  const branch = doc.worktree.branch
  if (!c.branchTip) return `worktree removed; ${branch} was never created`
  return `worktree removed; ${branch} ${c.branchDeleted ? 'deleted' : `kept at ${c.branchTip.slice(0, 7)}`}`
}

/**
 * What changed in a running Turn's Progress (spec §12 `--follow`): a plan step changing state, a
 * file touched for the first time in the Turn, each command, each commentary line.
 */
export function progressEvents(task: string, before: ProgressSnapshot | null, after: ProgressSnapshot, at: string): TaskEvent[] {
  const out: TaskEvent[] = []
  const add = (verb: string, text: string) => out.push({ at, task, verb, text: oneLine(text) })
  const was = new Map((before?.plan ?? []).map((s) => [s.step, s.status]))
  for (const s of after.plan) if (was.get(s.step) !== s.status) add('plan', `${s.step} → ${s.status}`)
  const touched = new Set((before?.filesTouched ?? []).map((f) => f.path))
  for (const f of after.filesTouched) if (!touched.has(f.path)) add('file', f.path)
  const c = after.lastCommand
  const b = before?.lastCommand ?? null
  if (c && (c.command !== b?.command || c.exitCode !== b?.exitCode)) {
    if (c.exitCode === null) add('command', c.command)
    else if (b?.command !== c.command || b.exitCode !== null) add('command', `${c.command} (exit ${c.exitCode})`)
    else if (c.exitCode !== 0) add('command', `${c.command} exited ${c.exitCode}`)
  }
  if (after.commentary && after.commentary !== before?.commentary) add('commentary', after.commentary)
  return out
}
