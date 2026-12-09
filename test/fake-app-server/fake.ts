// The scripted fake app-server: a wire-level stand-in for `codex app-server --listen unix://PATH`.
// It speaks the same framing (WebSocket over the unix socket) and the same JSON-RPC dialect, and
// every message it sends or answers is typed from the generated protocol (src/codex/protocol.ts),
// so a protocol change in a new pin fails the typecheck here too. What Codex does inside a Turn
// comes from a script (./script.ts).
//
// Behaviour copied from codex 0.168 (probed with a real app-server, no Turns):
// - errors are -32600 with Codex's messages ("no active turn to steer", "no rollout found for
//   thread id X", "thread not loaded: X"); unknown methods are -32600 too.
// - `thread/started` follows the `thread/start` response.
// - a thread isn't materialized (no rollout) until its first Turn: `thread/resume`, `thread/turns/list`
//   and `thread/read {includeTurns}` fail before then.
// - `initialize.userAgent` is `<clientInfo.name>/<version> (...)`.
// Assumed, not yet checked against a live Turn (ticket 19's transcripts will pin these down): the
// order of `turn/start`'s response and `turn/started`, the notifications inside a Turn, the answer
// to `turn/interrupt` arriving before the Turn ends, and a Turn left `inProgress` by a dead server
// reading back as `interrupted`.
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { dirname, join } from 'node:path'
import { CODEX_VERSION } from '../../src/codex/pin'
import type {
  ClientParams,
  ClientResponses,
  CodexErrorInfo,
  DynamicToolCallResponse,
  DynamicToolSpec,
  ServerNotification,
  ServerRequest,
  ServerResponses,
  Thread,
  ThreadItem,
  Turn,
  TurnError,
  UserInput,
} from '../../src/codex/protocol'
import type { MessagePhase } from '../../src/codex/generated/MessagePhase'
import type { SandboxMode } from '../../src/codex/generated/v2/SandboxMode'
import type { SandboxPolicy } from '../../src/codex/generated/v2/SandboxPolicy'
import type { ThreadItemsListResponse } from '../../src/codex/generated/v2/ThreadItemsListResponse'
import { RpcClosedError, RpcError, RpcPeer, type RpcMessage } from '../../src/codex/rpc'
import { wsAccept, type WebSocketChannel } from '../../src/codex/ws'
import { listSavedItems } from './history'
import type { CommandResult, FakeScript, FakeTurn, ItemPayload, TextChunks, TurnOutcome } from './script'

export { defineScript, textOf } from './script'
export type { FakeScript, FakeTurn } from './script'

const INVALID_REQUEST = -32600
const METHOD_NOT_FOUND = -32601

type Handled = ClientResponses & { 'thread/items/list': ThreadItemsListResponse }
type HandledMethod = keyof Handled

export type WireRecord = { conn: number; dir: 'in' | 'out'; msg: RpcMessage }

export type FakeAppServerOptions = {
  socketPath: string
  script?: FakeScript
  /** Where rollouts persist, so `thread/read` and `thread/resume` work across restarts. In memory if unset. */
  stateDir?: string
  /** The Codex version `initialize.userAgent` reports. Defaults to the pin. */
  version?: string
  /** The home `initialize.codexHome` reports. Default `/fake/codex-home`. */
  codexHome?: string
  /** What `account/read` reports. Default: a ChatGPT login; `null` = nobody logged in. */
  account?: FakeAccount | null
  modelIds?: () => string[] | Promise<string[]>
  /**
   * What `account/rateLimits/read` answers. Default: a snapshot with no windows (no header).
   * `'api-key'` refuses it as Codex does under API-key auth.
   */
  rateLimits?: ClientResponses['account/rateLimits/read'] | 'api-key'
  now?: () => number
  /**
   * Runs before each client request is handled, so a test can make something happen first, e.g.
   * end the Turn a `turn/steer` was meant for (the late-Steer race, spec §6.1).
   */
  beforeRequest?: (method: string, params: unknown) => Promise<void> | void
  /** A notification this returns true for is never sent: a lost event (ticket 22's safety net). */
  dropNotification?: (n: ServerNotification) => boolean
}

export type FakeAccount = NonNullable<ClientResponses['account/read']['account']>

const EMPTY_RATE_LIMITS: ClientResponses['account/rateLimits/read'] = {
  ordinaryUsageAllowed: true,
  rateLimits: {
    limitId: 'codex',
    limitName: null,
    normalModelSlug: null,
    primary: null,
    secondary: null,
    credits: null,
    individualLimit: null,
    spendControlReached: null,
    planType: null,
    rateLimitReachedType: null,
  },
  rateLimitsByLimitId: null,
  rateLimitResetCredits: null,
  accountId: null,
  rateLimitUpsell: null,
}

export const FAKE_ACCOUNT: FakeAccount = { type: 'chatgpt', email: 'fake@example.invalid', planType: 'pro', workspaceName: null }

export interface FakeAppServer {
  readonly socketPath: string
  /** Every message on every connection, in order, from the fake's side: `in` came from a client. */
  readonly wire: WireRecord[]
  /** Releases a gate a script waits on with `turn.waitFor(gate)`. Latches if nobody waits yet. */
  release(gate: string, value?: unknown): void
  /** Drops every client connection without a close frame, as a crashing peer would. */
  dropConnections(): void
  status(): FakeStatus
  /** Stops listening, drops every connection and abandons running Turns. */
  close(): Promise<void>
}

export type FakeStatus = {
  connections: number
  threads: { id: string; turns: number; activeTurnId: string | null }[]
}

type Conn = { n: number; peer: RpcPeer; channel: WebSocketChannel; initialized: boolean; clientName: string }

type PendingCall = {
  params: Extract<ServerRequest, { method: 'item/tool/call' }>['params']
  sentTo: Conn | null
  resolve: (r: ServerResponses['item/tool/call']) => void
  reject: (e: Error) => void
}

type ActiveTurn = {
  turn: Turn
  abort: AbortController
  steers: string[]
  steerWaiters: ((text: string) => void)[]
}

type ThreadState = {
  thread: Thread // `turns` kept empty; the turns live below
  turns: Turn[]
  dynamicTools: DynamicToolSpec[]
  active: ActiveTurn | null
  subscribers: Set<Conn>
  pendingCalls: Set<PendingCall>
  /** The thread's latest `thread/tokenUsage/updated`, replayed to a client that resumes it. */
  tokenUsage?: Extract<ServerNotification, { method: 'thread/tokenUsage/updated' }>
}

type StoredThread = { thread: Thread; turns: Turn[]; dynamicTools: DynamicToolSpec[] }

class Interrupted extends Error {
  constructor() {
    super('turn interrupted')
  }
}

const textOfInput = (input: UserInput[]) =>
  input.flatMap((i) => (i.type === 'text' ? [i.text] : [])).join('\n')

export async function startFakeAppServer(opts: FakeAppServerOptions): Promise<FakeAppServer> {
  const now = opts.now ?? Date.now
  const version = opts.version ?? CODEX_VERSION
  const script = opts.script ?? {}
  const wire: WireRecord[] = []
  const conns = new Set<Conn>()
  const threads = new Map<string, ThreadState>()
  const gates = new Map<string, { released: boolean; value: unknown; waiters: ((v: unknown) => void)[] }>()
  let connCount = 0
  let itemCount = 0
  let closing = false

  if (opts.stateDir) mkdirSync(opts.stateDir, { recursive: true })
  const storePath = (id: string) => join(opts.stateDir!, `${encodeURIComponent(id)}.json`)
  const memoryStore = new Map<string, string>()

  // ---- rollout store ----
  function persist(ts: ThreadState) {
    if (ts.turns.length === 0) return // not materialized until the first Turn
    const doc = JSON.stringify({ thread: ts.thread, turns: ts.turns, dynamicTools: ts.dynamicTools } satisfies StoredThread)
    if (!opts.stateDir) return void memoryStore.set(ts.thread.id, doc)
    const tmp = `${storePath(ts.thread.id)}.tmp-${process.pid}`
    writeFileSync(tmp, doc)
    renameSync(tmp, storePath(ts.thread.id))
  }

  function loadStored(id: string): StoredThread | null {
    let text: string | undefined
    if (opts.stateDir) {
      try {
        text = readFileSync(storePath(id), 'utf8')
      } catch {
        return null
      }
    } else text = memoryStore.get(id)
    if (text === undefined) return null
    const doc = JSON.parse(text) as StoredThread
    // A Turn that was running when its server died never finished.
    for (const t of doc.turns) if (t.status === 'inProgress') t.status = 'interrupted'
    return doc
  }

  // ---- gates ----
  function gate(name: string) {
    let g = gates.get(name)
    if (!g) gates.set(name, (g = { released: false, value: undefined, waiters: [] }))
    return g
  }
  function release(name: string, value?: unknown) {
    const g = gate(name)
    g.released = true
    g.value = value
    for (const w of g.waiters.splice(0)) w(value)
  }

  // ---- sending ----
  function send(ts: ThreadState, n: ServerNotification) {
    if (n.method === 'thread/tokenUsage/updated') ts.tokenUsage = n
    if (opts.dropNotification?.(n)) return
    for (const c of ts.subscribers) c.peer.notify(n.method, n.params)
  }

  function sendCall(ts: ThreadState, call: PendingCall) {
    const target = [...ts.subscribers][0]
    if (!target) return // replayed when a client resumes the thread
    call.sentTo = target
    const request: Omit<Extract<ServerRequest, { method: 'item/tool/call' }>, 'id'> = { method: 'item/tool/call', params: call.params }
    target.peer.request(request.method, request.params).then(
      (r) => call.resolve(r as DynamicToolCallResponse),
      (e: Error) => {
        if (e instanceof RpcClosedError) {
          call.sentTo = null // the client went away; keep it for the next one
          if (!closing) sendCall(ts, call)
        } else call.reject(e)
      },
    )
  }

  // ---- threads ----
  function makeThread(id: string, cwd: string): Thread {
    const t = Math.floor(now() / 1000)
    return {
      id,
      environments: [{ environmentId: 'local', cwd, runtimeWorkspaceRoots: [cwd] }] as Thread['environments'],
      extra: null,
      sessionId: id,
      forkedFromId: null,
      parentThreadId: null,
      preview: '',
      ephemeral: false,
      section: null,
      sectionEnteredAt: null,
      projectId: null,
      historyMode: 'paginated',
      modelProvider: 'openai',
      model: 'gpt-fake',
      reasoningEffort: null,
      createdAt: t,
      updatedAt: t,
      recencyAt: t,
      status: { type: 'idle' },
      path: opts.stateDir ? storePath(id) : null,
      cwd,
      cliVersion: version,
      originator: 'ccscx',
      source: 'vscode',
      canAcceptDirectInput: true,
      threadSource: null,
      agentNickname: null,
      agentRole: null,
      gitInfo: null,
      name: null,
      daybreakEnabled: null,
      turns: [],
    }
  }

  function sandboxPolicy(mode: SandboxMode | null | undefined, cwd: string): SandboxPolicy {
    if (mode === 'danger-full-access') return { type: 'dangerFullAccess' }
    if (mode === 'read-only') return { type: 'readOnly', networkAccess: false }
    return { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
  }

  function threadSettings(ts: ThreadState, p: { sandbox?: SandboxMode | null; approvalPolicy?: ClientParams<'thread/start'>['approvalPolicy'] }) {
    return {
      model: ts.thread.model ?? 'gpt-fake',
      modelProvider: ts.thread.modelProvider,
      serviceTier: null,
      disabledPluginIds: [],
      cwd: ts.thread.cwd,
      runtimeWorkspaceRoots: [ts.thread.cwd],
      instructionSources: [],
      approvalPolicy: p.approvalPolicy ?? 'on-request',
      approvalsReviewer: 'user' as const,
      sandbox: sandboxPolicy(p.sandbox, ts.thread.cwd),
      activePermissionProfile: null,
      reasoningEffort: ts.thread.reasoningEffort,
      multiAgentMode: 'explicitRequestOnly' as const,
    }
  }

  function withTurns(ts: ThreadState, include: boolean): Thread {
    return { ...ts.thread, status: ts.active ? { type: 'active', activeFlags: [] } : { type: 'idle' }, turns: include ? structuredClone(ts.turns) : [] }
  }

  function loaded(id: string): ThreadState {
    const ts = threads.get(id)
    if (!ts) throw new RpcError(INVALID_REQUEST, `thread not loaded: ${id}`)
    return ts
  }

  function materialized(ts: ThreadState, what: string) {
    if (ts.turns.length === 0)
      throw new RpcError(INVALID_REQUEST, `thread ${ts.thread.id} is not materialized yet; ${what} is unavailable before first user message`)
  }

  // ---- Turns ----
  function nextItemId() {
    return `item_${++itemCount}`
  }

  async function runTurn(ts: ThreadState, active: ActiveTurn, input: UserInput[]) {
    const { turn, abort } = active
    const turnId = turn.id
    const threadId = ts.thread.id
    const guard = <T>(p: Promise<T>): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        if (abort.signal.aborted) return reject(new Interrupted())
        abort.signal.addEventListener('abort', () => reject(new Interrupted()), { once: true })
        p.then(resolve, reject)
      })
    const checkInterrupted = () => {
      if (abort.signal.aborted) throw new Interrupted()
    }
    const emitItem = async (payload: ItemPayload, finish?: (itemId: string) => Promise<ItemPayload>): Promise<ThreadItem> => {
      checkInterrupted()
      const startedAtMs = now()
      const item = { ...payload, id: nextItemId() } as ThreadItem
      send(ts, { method: 'item/started', params: { item, threadId, turnId, startedAtMs } })
      const finalItem = finish ? { ...await finish(item.id), id: item.id } : item
      if (finish) checkInterrupted()
      const done = { ...finalItem, startedAtMs, completedAtMs: now() } as ThreadItem
      turn.items.push(done)
      if (finish) persist(ts)
      send(ts, { method: 'item/completed', params: { item: done, threadId, turnId, completedAtMs: done.completedAtMs! } })
      return done
    }
    const streamText = async (chunks: TextChunks, emit: (delta: string) => void): Promise<string> => {
      const text: string[] = []
      for await (const delta of chunks) {
        checkInterrupted()
        emit(delta)
        text.push(delta)
      }
      return text.join('')
    }
    const messageItem = (text: string, phase: MessagePhase): ItemPayload =>
      ({ type: 'agentMessage', text, phase, memoryCitation: null, delivery: null, questions: null })
    const commandItem = (command: string, result: CommandResult = {}): Extract<ItemPayload, { type: 'commandExecution' }> => ({
      type: 'commandExecution',
      pluginId: null,
      scriptPath: null,
      command,
      cwd: result.cwd ?? ts.thread.cwd,
      processId: null,
      source: 'agent',
      status: (result.exitCode ?? 0) === 0 ? 'completed' : 'failed',
      commandActions: [],
      aggregatedOutput: result.output ?? '',
      exitCode: result.exitCode ?? 0,
      durationMs: 1,
    })

    const ctx: FakeTurn = {
      threadId,
      turnId,
      cwd: ts.thread.cwd,
      turnIndex: ts.turns.length - 1,
      input,
      text: textOfInput(input),
      dynamicTools: ts.dynamicTools,
      signal: abort.signal,
      async plan(steps, explanation = null) {
        if (abort.signal.aborted) throw new Interrupted()
        send(ts, { method: 'turn/plan/updated', params: { threadId, turnId, explanation, plan: steps } })
      },
      async message(text, phase = 'commentary') {
        await emitItem(messageItem(text, phase))
      },
      async streamMessage(chunks, phase = 'commentary') {
        await emitItem(messageItem('', phase), async (itemId) => {
          const text = await streamText(chunks, (delta) =>
            send(ts, { method: 'item/agentMessage/delta', params: { threadId, turnId, itemId, delta } }))
          return messageItem(text, phase)
        })
      },
      async streamReasoning(chunks) {
        const base = { type: 'reasoning' as const, content: [] }
        await emitItem({ ...base, summary: [] }, async (itemId) => {
          const params = { threadId, turnId, itemId, summaryIndex: 0 }
          send(ts, { method: 'item/reasoning/summaryPartAdded', params })
          const summary = await streamText(chunks, (delta) =>
            send(ts, { method: 'item/reasoning/summaryTextDelta', params: { ...params, delta } }))
          return { ...base, summary: [summary] }
        })
      },
      async command(command, result) {
        await emitItem(commandItem(command, result))
      },
      async streamCommand(command, chunks, result) {
        const completed = commandItem(command, result)
        await emitItem({ ...completed, status: 'inProgress', aggregatedOutput: null, exitCode: null, durationMs: null }, async (itemId) => {
          const aggregatedOutput = await streamText(chunks, (delta) =>
            send(ts, { method: 'item/commandExecution/outputDelta', params: { threadId, turnId, itemId, delta } }))
          return { ...completed, aggregatedOutput }
        })
      },
      async fileChange(changes, status = 'completed') {
        const base = { type: 'fileChange' as const, changes }
        await emitItem({ ...base, status: 'inProgress' }, async () => ({ ...base, status }))
      },
      item: (payload) => emitItem(payload),
      async callTool(tool, args, namespace = null) {
        if (abort.signal.aborted) throw new Interrupted()
        const id = nextItemId()
        const startedAtMs = now()
        const base = { type: 'dynamicToolCall' as const, id, namespace, tool, arguments: args as never, durationMs: null }
        send(ts, {
          method: 'item/started',
          params: { item: { ...base, status: 'inProgress', contentItems: null, success: null }, threadId, turnId, startedAtMs },
        })
        const finish = (r: DynamicToolCallResponse | null) => {
          const item: ThreadItem = {
            ...base,
            status: r?.success ? 'completed' : 'failed',
            contentItems: r?.contentItems ?? null,
            success: r?.success ?? false,
            durationMs: now() - startedAtMs,
            startedAtMs,
            completedAtMs: now(),
          }
          turn.items.push(item)
          send(ts, { method: 'item/completed', params: { item, threadId, turnId, completedAtMs: item.completedAtMs! } })
        }
        const answer = new Promise<DynamicToolCallResponse>((resolve, reject) => {
          const call: PendingCall = {
            params: { threadId, turnId, callId: id, namespace, tool, arguments: args as never },
            sentTo: null,
            resolve: (r) => {
              ts.pendingCalls.delete(call)
              resolve(r)
            },
            reject: (e) => {
              ts.pendingCalls.delete(call)
              reject(e)
            },
          }
          ts.pendingCalls.add(call)
          abort.signal.addEventListener('abort', () => ts.pendingCalls.delete(call), { once: true })
          sendCall(ts, call)
        })
        try {
          const r = await guard(answer)
          finish(r)
          return r
        } catch (e) {
          if (!(e instanceof Interrupted)) finish(null)
          throw e
        }
      },
      waitFor(name) {
        const g = gate(name)
        if (g.released) return Promise.resolve(g.value)
        return guard(new Promise((r) => g.waiters.push(r)))
      },
      nextSteer() {
        const queued = active.steers.shift()
        if (queued !== undefined) return Promise.resolve(queued)
        return guard(new Promise<string>((r) => active.steerWaiters.push(r)))
      },
      async retryableError(codexErrorInfo, message) {
        send(ts, { method: 'error', params: { error: turnError(codexErrorInfo, message), willRetry: true, threadId, turnId } })
      },
      async notify(n) {
        send(ts, n)
      },
      fail: (codexErrorInfo, message): TurnOutcome => ({ kind: 'failed', error: turnError(codexErrorInfo, message) }),
    }

    let outcome: TurnOutcome | void = undefined
    try {
      outcome = await guard(Promise.resolve(script.onTurn ? script.onTurn(ctx) : ctx.message('Done.', 'final_answer')))
      turn.status = outcome?.kind === 'failed' ? 'failed' : 'completed'
    } catch (e) {
      if (e instanceof Interrupted) {
        turn.status = 'interrupted'
        // Real Codex answers the `turn/interrupt` request before it winds the Turn down, so let
        // the response frame go out first.
        await new Promise((resolve) => setTimeout(resolve, 0))
      } else {
        turn.status = 'failed'
        outcome = ctx.fail('other', `fake script error: ${(e as Error).message}`)
      }
    }
    if (closing) return
    if (outcome?.kind === 'failed') {
      turn.error = outcome.error
      send(ts, { method: 'error', params: { error: outcome.error, willRetry: false, threadId, turnId } })
    }
    turn.completedAt = Math.floor(now() / 1000)
    turn.durationMs = now() - (turn.startedAt ?? 0) * 1000
    ts.active = null
    ts.thread.updatedAt = turn.completedAt
    persist(ts)
    // Real Codex winds a Turn down as: `thread/status/changed` idle first, then `turn/completed`
    // (the recorded transcripts' order).
    send(ts, { method: 'thread/status/changed', params: { threadId, status: { type: 'idle' } } })
    send(ts, { method: 'turn/completed', params: { threadId, turn: structuredClone(turn) } })
  }

  // ---- request handlers ----
  type Handler<M extends HandledMethod> = (c: Conn, p: ClientParams<M>) => Handled[M] | Promise<Handled[M]>
  const handlers: { [M in HandledMethod]?: Handler<M> } = {
    initialize(c, p) {
      if (c.initialized) throw new RpcError(INVALID_REQUEST, 'Already initialized')
      c.initialized = true
      c.clientName = p.clientInfo.name
      return { userAgent: `${p.clientInfo.name}/${version} (fake app-server)`, codexHome: opts.codexHome ?? '/fake/codex-home', platformFamily: 'unix', platformOs: 'macos' }
    },

    'account/read'() {
      const account = opts.account === undefined ? FAKE_ACCOUNT : opts.account
      return { account, requiresOpenaiAuth: true, workspaceRouting: null }
    },

    async 'model/list'() {
      const ids = await (opts.modelIds?.() ?? ['gpt-6.2-sol', 'gpt-6.2-astra'])
      return {
        data: ids.map((id, index) => ({
          id, model: id, displayName: id, description: id, hidden: false, isDefault: index === 0,
          upgrade: null, upgradeInfo: null, availabilityNux: null, modelSpecialty: null, multiAgentVersion: null,
          supportedReasoningEfforts: [], defaultReasoningEffort: 'medium', inputModalities: ['text'], supportsPersonality: false,
          additionalSpeedTiers: [], serviceTiers: [], defaultServiceTier: null, availableAccessPrograms: null,
        })), nextCursor: null,
      }
    },

    'account/rateLimits/read'() {
      if (opts.rateLimits === 'api-key') throw new RpcError(INVALID_REQUEST, 'chatgpt authentication required to read rate limits')
      return opts.rateLimits ?? EMPTY_RATE_LIMITS
    },

    'thread/loaded/list'() {
      return { data: [...threads.keys()], nextCursor: null }
    },

    'thread/start'(c, p) {
      const id = randomUUID()
      const ts: ThreadState = {
        thread: makeThread(id, p.cwd ?? process.cwd()),
        turns: [],
        dynamicTools: p.dynamicTools ?? [],
        active: null,
        subscribers: new Set([c]),
        pendingCalls: new Set(),
      }
      if (p.model) ts.thread.model = p.model
      threads.set(id, ts)
      setImmediate(() => send(ts, { method: 'thread/started', params: { thread: withTurns(ts, false) } }))
      return { thread: withTurns(ts, false), ...threadSettings(ts, p) }
    },

    'thread/resume'(c, p) {
      let ts = threads.get(p.threadId)
      if (!ts) {
        const stored = loadStored(p.threadId)
        if (!stored) throw new RpcError(INVALID_REQUEST, `no rollout found for thread id ${p.threadId}`)
        ts = { ...stored, active: null, subscribers: new Set(), pendingCalls: new Set() }
        for (const turn of stored.turns) {
          for (const item of turn.items) {
            const sequence = /^item_(\d+)$/.exec(item.id)?.[1]
            if (sequence) itemCount = Math.max(itemCount, Number(sequence))
          }
        }
        ts.thread = { ...stored.thread, turns: [] }
        threads.set(p.threadId, ts)
      }
      if (ts.turns.length === 0) throw new RpcError(INVALID_REQUEST, `no rollout found for thread id ${p.threadId}`)
      ts.subscribers.add(c)
      // Real Codex reports the restart-interrupted Turn's idle status before it answers the resume
      // (the kill-cold-resume transcript's order).
      if (ts.turns.at(-1)?.status === 'interrupted')
        send(ts, { method: 'thread/status/changed', params: { threadId: ts.thread.id, status: { type: 'idle' } } })
      // Real Codex replays a loaded thread's latest token usage to the resuming client, tagged with the
      // id of the Turn it came from (an old one), before it answers: the 2026-12-02 acceptance run's
      // follow-up after a Supervisor restart on an adopted app-server (ticket 22).
      if (ts.tokenUsage) c.peer.notify(ts.tokenUsage.method, ts.tokenUsage.params)
      if (p.cwd) ts.thread.cwd = p.cwd
      // Pending server requests are replayed to a client that rejoins the thread.
      const replay = [...ts.pendingCalls].filter((call) => call.sentTo === null)
      setImmediate(() => replay.forEach((call) => sendCall(ts, call)))
      return {
        thread: withTurns(ts, !p.excludeTurns),
        ...threadSettings(ts, p),
        collaborationMode: null,
        initialTurnsPage: null,
        turnsBackwardsCursor: null,
        itemsBackwardsCursor: null,
      }
    },

    'thread/read'(_c, p) {
      let ts = threads.get(p.threadId)
      if (!ts) {
        const stored = loadStored(p.threadId)
        if (!stored) throw new RpcError(INVALID_REQUEST, `thread not loaded: ${p.threadId}`)
        ts = { ...stored, active: null, subscribers: new Set(), pendingCalls: new Set() }
      }
      if (p.includeTurns) materialized(ts, 'includeTurns')
      return { thread: withTurns(ts, !!p.includeTurns), readState: null }
    },

    'thread/turns/list'(_c, p) {
      const ts = threads.get(p.threadId)
      const turns = ts ? (materialized(ts, 'thread/turns/list'), ts.turns) : loadStored(p.threadId)?.turns
      if (!turns) throw new RpcError(INVALID_REQUEST, `thread not loaded: ${p.threadId}`)
      const data = structuredClone(turns)
      if (p.sortDirection === 'desc') data.reverse()
      return { data, nextCursor: null, backwardsCursor: null }
    },

    'thread/items/list'(_c, p) {
      const turns = threads.get(p.threadId)?.turns ?? loadStored(p.threadId)?.turns
      if (!turns?.length) throw new RpcError(INVALID_REQUEST, `no rollout found for thread id ${p.threadId}`)
      return listSavedItems(turns, p)
    },

    'turn/start'(_c, p) {
      const ts = loaded(p.threadId)
      if (ts.active) throw new RpcError(INVALID_REQUEST, `fake app-server: a turn is already active on ${p.threadId}`)
      if (p.cwd) ts.thread.cwd = p.cwd
      const startedAt = Math.floor(now() / 1000)
      const turn: Turn = {
        id: randomUUID(),
        rootTurnId: null,
        items: [],
        itemsView: 'full',
        status: 'inProgress',
        error: null,
        startedAt,
        completedAt: null,
        durationMs: null,
      }
      turn.rootTurnId = turn.id
      const active: ActiveTurn = { turn, abort: new AbortController(), steers: [], steerWaiters: [] }
      ts.active = active
      ts.turns.push(turn)
      if (!ts.thread.preview) ts.thread.preview = textOfInput(p.input).slice(0, 200)
      const response = { turn: structuredClone(turn) }
      setImmediate(() => {
        const threadId = ts.thread.id
        send(ts, { method: 'thread/status/changed', params: { threadId, status: { type: 'active', activeFlags: [] } } })
        send(ts, { method: 'turn/started', params: { threadId, turn: structuredClone(turn) } })
        const userMessage = { type: 'userMessage' as const, id: nextItemId(), clientId: p.clientUserMessageId ?? null, content: p.input }
        send(ts, { method: 'item/started', params: { item: userMessage, threadId, turnId: turn.id, startedAtMs: now() } })
        turn.items.push(userMessage)
        send(ts, { method: 'item/completed', params: { item: userMessage, threadId, turnId: turn.id, completedAtMs: now() } })
        persist(ts)
        void runTurn(ts, active, p.input)
      })
      return response
    },

    'turn/steer'(_c, p) {
      const ts = loaded(p.threadId)
      const active = ts.active
      if (!active) throw new RpcError(INVALID_REQUEST, 'no active turn to steer')
      if (active.turn.id !== p.expectedTurnId)
        throw new RpcError(INVALID_REQUEST, `expected active turn id ${p.expectedTurnId} but found ${active.turn.id}`)
      const text = textOfInput(p.input)
      const item = { type: 'userMessage' as const, id: nextItemId(), clientId: p.clientUserMessageId ?? null, content: p.input }
      const threadId = ts.thread.id
      setImmediate(() => {
        send(ts, { method: 'item/started', params: { item, threadId, turnId: active.turn.id, startedAtMs: now() } })
        active.turn.items.push(item)
        send(ts, { method: 'item/completed', params: { item, threadId, turnId: active.turn.id, completedAtMs: now() } })
        const waiter = active.steerWaiters.shift()
        if (waiter) waiter(text)
        else active.steers.push(text)
      })
      return { turnId: active.turn.id }
    },

    'turn/interrupt'(_c, p) {
      const ts = loaded(p.threadId)
      if (!ts.active || ts.active.turn.id !== p.turnId) throw new RpcError(INVALID_REQUEST, 'no active turn to interrupt')
      if (!script.ignoreInterrupt) ts.active.abort.abort()
      return {}
    },
  }

  async function dispatch(c: Conn, method: string, params: unknown): Promise<unknown> {
    if (method !== 'initialize' && !c.initialized) throw new RpcError(INVALID_REQUEST, 'Not initialized')
    const handler = handlers[method as HandledMethod] as Handler<HandledMethod> | undefined
    if (!handler) throw new RpcError(METHOD_NOT_FOUND, `fake app-server does not implement ${method}`)
    await opts.beforeRequest?.(method, params)
    return handler(c, params as never)
  }

  // ---- listening ----
  mkdirSync(dirname(opts.socketPath), { recursive: true })
  rmSync(opts.socketPath, { force: true })
  const sockets = new Set<Socket>()
  const server: Server = createServer((socket) => {
    if (closing) return void socket.destroy()
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    wsAccept(socket).then(
      (channel) => {
        const n = ++connCount
        const conn: Conn = {
          n,
          channel,
          initialized: false,
          clientName: '',
          peer: new RpcPeer(channel, {
            onRequest: (method, params) => dispatch(conn, method, params),
            tap: (dir, msg) => wire.push({ conn: n, dir, msg }),
          }),
        }
        conns.add(conn)
        channel.onClose(() => {
          conns.delete(conn)
          for (const ts of threads.values()) ts.subscribers.delete(conn)
        })
      },
      () => socket.destroy(),
    )
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.socketPath, () => {
      server.off('error', reject)
      resolve()
    })
  })

  return {
    socketPath: opts.socketPath,
    wire,
    release,
    dropConnections() {
      for (const c of conns) c.channel.destroy()
    },
    status: () => ({
      connections: conns.size,
      threads: [...threads.values()].map((ts) => ({ id: ts.thread.id, turns: ts.turns.length, activeTurnId: ts.active?.turn.id ?? null })),
    }),
    async close() {
      if (closing) return
      closing = true
      for (const ts of threads.values()) ts.active?.abort.abort()
      const stopped = new Promise<void>((r) => server.close(() => r()))
      for (const s of sockets) s.destroy()
      await stopped
    },
  }
}

function turnError(codexErrorInfo: CodexErrorInfo | null, message: string): TurnError {
  return { message, codexErrorInfo, additionalDetails: null, misalignment: null }
}
