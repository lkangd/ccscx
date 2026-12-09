import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { ThreadItemsListResponse } from '../../src/codex/generated/v2/ThreadItemsListResponse'
import type { ClientParams, ClientResponses, ServerNotification } from '../../src/codex/protocol'
import { RpcPeer } from '../../src/codex/rpc'
import { wsConnect } from '../../src/codex/ws'
import { defineScript, startFakeAppServer, type FakeScript } from '../fake-app-server/fake'
import { tempDir } from '../helpers/git'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type Responses = ClientResponses & { 'thread/items/list': ThreadItemsListResponse }

async function start(dir: string, script?: FakeScript) {
  const fake = await startFakeAppServer({ socketPath: join(dir, 'rpc.sock'), stateDir: join(dir, 'state'), script })
  cleanups.push(() => fake.close())
  const seen: ServerNotification[] = []
  const conn = new RpcPeer(await wsConnect(fake.socketPath), {
    onNotification: (method, params) => seen.push({ method, params } as ServerNotification),
  })
  cleanups.push(() => conn.close())
  const request = <Method extends keyof Responses>(method: Method, params: ClientParams<Method>) =>
    conn.request(method, params) as Promise<Responses[Method]>
  await request('initialize', {
    clientInfo: { name: 'ccscx-test', title: null, version: '0.0.0' },
    capabilities: { experimentalApi: true, requestAttestation: false },
  })
  conn.notify('initialized')
  return { fake, request, seen }
}

function stateDir() {
  const dir = tempDir('ccscx-')
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function startTurn(client: Awaited<ReturnType<typeof start>>, threadId: string) {
  const { turn } = await client.request('turn/start', { threadId, input: [{ type: 'text', text: 'go', text_elements: [] }] })
  return { threadId, turnId: turn.id }
}

async function expectTurnCompleted(seen: ServerNotification[], turnId: string) {
  await vi.waitFor(() => expect(seen.find((note) => note.method === 'turn/completed' && note.params.turn.id === turnId))
    .toMatchObject({ params: { turn: { status: 'completed' } } }))
}

it('plays deltas and reads the completed items back from cursor-paged history', async () => {
  const changes = [{ path: 'answer.txt', kind: { type: 'add' as const }, diff: '--- /dev/null\n+++ b/answer.txt\n@@ -0,0 +1 @@\n+42\n' }]
  const plan = [{ step: 'Verify the answer', status: 'completed' as const }]
  const client = await start(stateDir(), defineScript({
    async onTurn(turn) {
      await turn.streamMessage(['The answer', ' is 42.'], 'final_answer')
      await turn.streamReasoning(['Read', ' the file.'])
      await turn.streamCommand('check-answer', (async function* () {
        yield 'checking\n'
        await turn.waitFor('finish command')
        yield 'ok\n'
      })())
      await turn.fileChange(changes)
      await turn.plan(plan, 'Verified locally')
      await turn.item({ type: 'webSearch', query: 'example', action: null, results: null })
    },
  }))
  const { fake, request, seen } = client
  const { thread } = await request('thread/start', { cwd: '/tmp' })
  const ids = await startTurn(client, thread.id)
  await vi.waitFor(() => expect(seen).toContainEqual(expect.objectContaining({ method: 'item/commandExecution/outputDelta' })))
  const partial = await request('thread/items/list', ids)
  expect(partial.data.map(({ item }) => item.type)).toEqual(['userMessage', 'agentMessage', 'reasoning'])
  fake.release('finish command')
  await expectTurnCompleted(seen, ids.turnId)

  const page = await request('thread/items/list', { ...ids, limit: 3 })
  expect(page.nextCursor).toEqual(expect.any(String))
  const rest = await request('thread/items/list', { ...ids, limit: 3, cursor: page.nextCursor })
  expect(rest.nextCursor).toBeNull()
  const entries = [...page.data, ...rest.data]
  const completed = seen.filter((note) => note.method === 'item/completed')
  expect(entries.map(({ turnId }) => turnId)).toEqual(completed.map(({ params }) => params.turnId))
  expect(entries.map(({ item }) => item)).toEqual(completed.map(({ params }) => params.item))
  expect(new Set(entries.map(({ item }) => item.id)).size).toBe(6)
  expect(entries.map(({ item }) => item)).toMatchObject([
    { type: 'userMessage' },
    { type: 'agentMessage', text: 'The answer is 42.', phase: 'final_answer' },
    { type: 'reasoning', summary: ['Read the file.'], content: [] },
    { type: 'commandExecution', status: 'completed', exitCode: 0, aggregatedOutput: 'checking\nok\n' },
    { type: 'fileChange', status: 'completed', changes },
    { type: 'webSearch', query: 'example' },
  ])
  expect(seen).toContainEqual({ method: 'turn/plan/updated', params: { ...ids, explanation: 'Verified locally', plan } })
  expect(seen).toContainEqual({
    method: 'item/reasoning/summaryPartAdded', params: { ...ids, itemId: entries[2]!.item.id, summaryIndex: 0 },
  })

  const streams = [
    { entry: entries[1]!, start: { text: '' }, method: 'item/agentMessage/delta', chunks: ['The answer', ' is 42.'], extra: {} },
    { entry: entries[2]!, start: { summary: [] }, method: 'item/reasoning/summaryTextDelta', chunks: ['Read', ' the file.'], extra: { summaryIndex: 0 } },
    { entry: entries[3]!, start: { status: 'inProgress', exitCode: null }, method: 'item/commandExecution/outputDelta', chunks: ['checking\n', 'ok\n'], extra: {} },
  ]
  for (const { entry, start, method, chunks, extra } of streams) {
    const itemId = entry.item.id
    const startIndex = seen.findIndex((note) => note.method === 'item/started' && note.params.item.id === itemId)
    const endIndex = seen.findIndex((note) => note.method === 'item/completed' && note.params.item.id === itemId)
    expect(startIndex).toBeGreaterThanOrEqual(0)
    expect(endIndex).toBeGreaterThan(startIndex)
    expect(seen[startIndex]).toMatchObject({ params: { ...ids, item: { id: itemId, ...start } } })
    expect(seen[endIndex]).toMatchObject({ params: ids })
    expect(seen.slice(startIndex + 1, endIndex).filter((note) => note.method === method))
      .toEqual(chunks.map((delta) => ({ method, params: { ...ids, itemId, delta, ...extra } })))
  }
})

it('recovers a completed item from a running Turn and keeps its id across a cold resume', async () => {
  const dir = stateDir()
  const output = `HEAD${'x'.repeat(70_000)}TAIL`
  const before = await start(dir, defineScript({
    async onTurn(turn) {
      await turn.streamCommand('print-output', [output])
      await turn.waitFor('stay active')
    },
  }))
  const { thread } = await before.request('thread/start', { cwd: '/tmp' })
  const firstTurn = await startTurn(before, thread.id)
  await vi.waitFor(() => expect(before.seen).toContainEqual(expect.objectContaining({
    method: 'item/completed',
    params: expect.objectContaining({ item: expect.objectContaining({ type: 'commandExecution', aggregatedOutput: output }) }),
  })))
  const first = await before.request('thread/items/list', firstTurn)
  expect(first.data).toHaveLength(2)
  const command = first.data[1]?.item
  if (command?.type !== 'commandExecution') throw new Error('expected a saved command item')
  expect(command.aggregatedOutput).toMatch(/^HEADx+\n\.\.\. command output truncated for persistence \.\.\.\nx+TAIL$/)
  expect(Buffer.byteLength(command.aggregatedOutput!)).toBe(65_536)
  await before.fake.close()

  const after = await start(dir)
  expect(await after.request('thread/items/list', firstTurn)).toEqual(first)
  await after.request('thread/resume', { threadId: thread.id, excludeTurns: true })
  const nextTurn = await startTurn(after, thread.id)
  await expectTurnCompleted(after.seen, nextTurn.turnId)
  const next = await after.request('thread/items/list', nextTurn)
  expect(next.data).toHaveLength(2)
  expect(next.data.every(({ turnId }) => turnId === nextTurn.turnId)).toBe(true)
  expect(new Set([...first.data, ...next.data].map(({ item }) => item.id)).size).toBe(4)
})
