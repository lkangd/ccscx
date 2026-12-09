import { expect, it } from 'vitest'
import { systemClock } from '../../src/core/clock'
import type { Turn } from '../../src/registry/types'
import type { Connection } from '../../src/supervisor/supervisor'
import type { TranscriptFrame } from '../../src/supervisor/transcript-protocol'
import { turnSnapshot } from '../../src/task/transcript-mapper'
import { TRANSCRIPT_QUEUE_LIMIT } from '../../src/task/transcript-queue'
import { Transcripts } from '../../src/task/transcripts'
import { makeTaskDoc } from '../helpers/task-doc'

const largeTurn: Turn = {
  n: 1, kind: 'initial', codexTurnId: null, prompt: 'x'.repeat(TRANSCRIPT_QUEUE_LIMIT),
  steers: [], startedAt: '', endedAt: null, outcome: null, filesTouched: [], finalMessage: null,
  preTurnCommit: null, commit: null, commitError: null, hookFix: null,
}

function connection() {
  const frames: TranscriptFrame[] = []
  let drain: (() => void) | undefined
  const conn = {
    id: 1, ownerId: null, hello: null, closed: new Promise<void>(() => {}), writable: true as boolean, bufferedBytes: 0,
    onDrain(listener: () => void) {
      drain = listener
      return () => { drain = undefined }
    },
    waitWritable: async () => { throw new Error('Unexpected write wait') },
    notify(_, params) { frames.push(params as TranscriptFrame) },
  } satisfies Connection
  const resume = () => { conn.writable = true; drain?.() }
  return { conn, frames, resume }
}

it('sends an oversized backfill frame directly to a writable connection with no backlog', async () => {
  const doc = makeTaskDoc({ turns: [largeTurn] })
  const transcripts = new Transcripts(() => doc, async () => { throw new Error('Unexpected Codex request') }, systemClock)
  const { conn, frames } = connection()
  await transcripts.subscribe({ task: doc.id }, conn)
  expect(frames.map(({ type }) => type)).toEqual(['hello', 'item', 'live'])
  expect(frames[1]).toMatchObject({ kind: 'turn', prompt: largeTurn.prompt })
})

it('reports transcript-queue-full if a blocked reader cannot accept a reliable frame', async () => {
  const doc = makeTaskDoc()
  const transcripts = new Transcripts(() => doc, async () => { throw new Error('Unexpected Codex request') }, systemClock)
  const { conn, frames, resume } = connection()
  await transcripts.subscribe({ task: doc.id }, conn)
  conn.writable = false
  transcripts.sideItem(doc.id, turnSnapshot(largeTurn))
  expect(frames.map(({ type }) => type)).toEqual(['hello', 'live'])
  resume()
  expect(frames.at(-1)).toMatchObject({ type: 'error', code: 'transcript-queue-full' })
})
