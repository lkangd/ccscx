// What "a fake script still matches its transcript" means (spec §13.3): the same sequence of
// methods and notification types, once the model-dependent noise is left out.
import { describe, expect, it } from 'vitest'
import { contractDiff, contractOf, envSecrets, parseTranscript, redact, serializeTranscript, type WireLine } from '../contract/transcript'

const c = (msg: object, conn = 1): WireLine => ({ conn, from: 'client', msg: msg as WireLine['msg'] })
const s = (msg: object, conn = 1): WireLine => ({ conn, from: 'server', msg: msg as WireLine['msg'] })
const item = (type: string, extra: object = {}) => s({ method: 'item/completed', params: { threadId: 't', turnId: 'u', item: { type, id: 'i', ...extra } } })

/** A Turn as Codex might record it: response before turn/started, deltas and reasoning in between. */
const turn: WireLine[] = [
  c({ id: 1, method: 'initialize', params: {} }),
  s({ id: 1, result: {} }),
  c({ method: 'initialized' }),
  s({ method: 'remoteControl/status/changed', params: {} }),
  c({ id: 2, method: 'thread/start', params: {} }),
  s({ id: 2, result: { thread: { id: 't' } } }),
  s({ method: 'thread/started', params: { thread: { id: 't' } } }),
  c({ id: 3, method: 'account/rateLimits/read' }),
  c({ id: 4, method: 'turn/start', params: { threadId: 't' } }),
  s({ id: 3, result: {} }),
  s({ id: 4, result: { turn: { id: 'u' } } }),
  s({ method: 'thread/status/changed', params: { threadId: 't', status: { type: 'active', activeFlags: [] } } }),
  s({ method: 'turn/started', params: { threadId: 't', turn: { id: 'u' } } }),
  item('userMessage'),
  item('reasoning'),
  s({ method: 'item/agentMessage/delta', params: { threadId: 't', delta: 'x' } }),
  s({ method: 'item/started', params: { threadId: 't', item: { type: 'commandExecution' } } }),
  item('commandExecution'),
  item('commandExecution'),
  s({ method: 'thread/tokenUsage/updated', params: { threadId: 't' } }),
  s({ id: 0, method: 'item/tool/call', params: { threadId: 't', tool: 'ask' } }),
  c({ id: 0, result: { success: true, contentItems: [] } }),
  item('agentMessage'),
  s({ method: 'error', params: { threadId: 't', willRetry: true, error: {} } }),
  s({ method: 'turn/completed', params: { threadId: 't', turn: { id: 'u', status: 'completed' } } }),
]

describe('contractOf', () => {
  it('keeps the methods ccscx depends on, in order, and drops deltas, reasoning and runs of the same item type', () => {
    expect(contractOf(turn).thread).toEqual([
      '→ thread/start',
      '← thread/start result',
      '← thread/started',
      '→ turn/start',
      '← turn/start result',
      '← thread/status/changed active',
      '← turn/started',
      '← item/completed userMessage',
      '← item/completed commandExecution',
      '← item/tool/call ask',
      '→ item/tool/call result',
      '← item/completed agentMessage',
      '← error willRetry=true',
      '← turn/completed completed',
    ])
  })

  it('keeps connection-level calls apart, as a set, since their timing against a Turn varies', () => {
    expect(contractOf(turn).global).toEqual([
      '← account/rateLimits/read result',
      '← initialize result',
      '→ account/rateLimits/read',
      '→ initialize',
      '→ initialized',
    ])
  })

  it('names an error answer by the request it answers', () => {
    const lines = [c({ id: 9, method: 'turn/steer', params: { threadId: 't' } }), s({ id: 9, error: { code: -32600, message: 'no active turn to steer' } })]
    expect(contractOf(lines).thread).toEqual(['→ turn/steer', '← turn/steer error -32600'])
  })
})

describe('contractDiff', () => {
  it('is null when the replay matches, whatever the noise around it', () => {
    const quieter = turn.filter((l) => !/delta|reasoning|tokenUsage|remoteControl/.test(JSON.stringify(l.msg)))
    expect(contractDiff(turn, quieter)).toBeNull()
  })

  it('shows where the fake goes its own way', () => {
    const noAsk = turn.filter((l) => !JSON.stringify(l.msg).includes('item/tool/call') && !('result' in l.msg && l.from === 'client'))
    expect(contractDiff(turn, noAsk)).toBe(
      [
        'the fake replay does not match the transcript (- transcript only, + fake only):',
        '  ← item/completed commandExecution',
        '- ← item/tool/call ask',
        '- → item/tool/call result',
        '  ← item/completed agentMessage',
      ].join('\n'),
    )
  })

  it('reports connection-level calls only one side made', () => {
    const extra = [...turn, c({ id: 20, method: 'account/read', params: {} })]
    expect(contractDiff(turn, extra)).toBe('connection-level calls differ (- transcript only, + fake only):\n+ → account/read')
  })
})

describe('transcript files', () => {
  it('round-trip: a header line, then one message per line', () => {
    const header = { scenario: 'x', codexVersion: '0.168.0', model: 'm', reasoning: 'low', recordedAt: '2026-11-25T00:00:00.000Z' }
    const text = serializeTranscript(header, turn.slice(0, 2))
    expect(text.split('\n')).toEqual([JSON.stringify({ header }), JSON.stringify(turn[0]), JSON.stringify(turn[1]), ''])
    expect(parseTranscript(text)).toEqual({ header, lines: turn.slice(0, 2) })
  })

  it('redact replaces every occurrence of the private strings, longest first, inside any value', () => {
    const lines = [s({ id: 1, result: { account: { email: 'me@corp.example', cwd: '/tmp/ccx-ab/repo/sub' } } })]
    expect(redact(lines, [['/tmp/ccx-ab', '<ccscx-home>'], ['/tmp/ccx-ab/repo', '<repo>'], ['me@corp.example', 'user@example.invalid']])).toEqual([
      s({ id: 1, result: { account: { email: 'user@example.invalid', cwd: '<repo>/sub' } } }),
    ])
  })

  it("redact never lets the Task environment through: it may hold the user's credentials", () => {
    const start = c({ id: 2, method: 'thread/start', params: { config: { 'shell_environment_policy.set': { OPENAI_API_KEY: 'sk-1', PATH: '/bin' } } } })
    expect(redact([start], [])).toEqual([c({ id: 2, method: 'thread/start', params: { config: { 'shell_environment_policy.set': { '<redacted>': 'the Task environment' } } } })])
  })

  it('envSecrets names the credential-looking variables, so their values are redacted wherever they turn up', () => {
    expect(envSecrets({ GITHUB_TOKEN: 'ghp_abcdefgh', MY_API_KEY: 'k-12345678', PATH: '/usr/bin:/bin', SHORT_KEY: 'x' })).toEqual([
      ['ghp_abcdefgh', '<$GITHUB_TOKEN>'],
      ['k-12345678', '<$MY_API_KEY>'],
    ])
  })
})
