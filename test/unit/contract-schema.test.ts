// The contract test's schema check (spec §13.3): each recorded message is validated against the
// committed `generate-json-schema --experimental` output for its direction and kind.
import { describe, expect, it } from 'vitest'
import { CODEX_VERSION } from '../../src/codex/pin'
import { loadCodexSchema, validate } from '../contract/schema'

const schema = loadCodexSchema(CODEX_VERSION)

describe('validate (the draft-07 subset the Codex schema uses)', () => {
  const root = {
    definitions: {
      Kind: { enum: ['a', 'b'], type: 'string' },
      Thing: {
        type: 'object',
        required: ['kind', 'n'],
        properties: { kind: { $ref: '#/definitions/Kind' }, n: { type: 'integer', minimum: 0 }, tags: { type: 'array', items: { type: 'string' } } },
        additionalProperties: false,
      },
      Either: { oneOf: [{ type: 'string' }, { type: 'integer' }] },
    },
  }
  const thing = { $ref: '#/definitions/Thing' }

  it('accepts a conforming value', () => {
    expect(validate(root, thing, { kind: 'a', n: 2, tags: ['x'] })).toEqual([])
  })

  it('names the path and the rule that failed', () => {
    expect(validate(root, thing, { kind: 'c', n: -1, tags: [3], extra: true })).toEqual([
      '$.kind: not one of "a", "b"',
      '$.n: below the minimum 0',
      '$.tags[0]: expected string, got integer',
      '$.extra: not allowed (additionalProperties: false)',
    ])
    expect(validate(root, thing, { kind: 'a' })).toEqual(['$.n: required'])
  })

  it('needs exactly one oneOf branch', () => {
    expect(validate(root, { $ref: '#/definitions/Either' }, 3)).toEqual([])
    expect(validate(root, { $ref: '#/definitions/Either' }, 3.5)).toEqual(['$: matches none of the 2 oneOf branches'])
  })

  it('refuses a keyword it does not implement, so a new schema cannot pass by accident', () => {
    expect(() => validate(root, { type: 'string', pattern: '^x' }, 'x')).toThrow(/unsupported JSON Schema keyword "pattern"/)
  })
})

describe(`the committed Codex ${CODEX_VERSION} schema`, () => {
  const client = (msg: Record<string, unknown>) => ({ conn: 1, from: 'client' as const, msg })
  const server = (msg: Record<string, unknown>) => ({ conn: 1, from: 'server' as const, msg })

  it('validates a client request by its method, and rejects bad params', () => {
    expect(schema.checkLines([client({ id: 1, method: 'turn/interrupt', params: { threadId: 't', turnId: 'u' } })])).toEqual([])
    expect(schema.checkLines([client({ id: 2, method: 'turn/interrupt', params: { threadId: 't' } })])).toEqual([
      'line 1 (client request turn/interrupt): $.params.turnId: required',
    ])
  })

  it('validates a response against the result type of its request, found by connection and id', () => {
    const req = client({ id: 7, method: 'turn/interrupt', params: { threadId: 't', turnId: 'u' } })
    expect(schema.checkLines([req, server({ id: 7, result: {} })])).toEqual([])
    expect(schema.checkLines([req, server({ id: 7, result: 'no' })])).toEqual([
      'line 2 (server result of turn/interrupt): $: expected object, got string',
    ])
    expect(schema.checkLines([req, { conn: 2, from: 'server', msg: { id: 7, result: {} } }])).toEqual([
      'line 2 (server result): no client request with id 7 on connection 2',
    ])
  })

  it('validates server notifications, server requests and error answers', () => {
    expect(schema.checkLines([server({ method: 'turn/nope', params: {} })])).toEqual([
      'line 1 (server notification turn/nope): not a method in the schema',
    ])
    expect(schema.checkLines([server({ id: 3, error: { code: -32600, message: 'no active turn to steer' } })])).toEqual([])
    expect(schema.checkLines([server({ id: 4, error: { message: 'x' } })])).toEqual(['line 1 (server error): $.error.code: required'])
    const call = { threadId: 't', turnId: 'u', callId: 'c', tool: 'ask', arguments: {} }
    expect(schema.checkLines([server({ id: 0, method: 'item/tool/call', params: call }), client({ id: 0, result: { success: true, contentItems: [] } })])).toEqual(
      [],
    )
  })
})
