// Validates recorded app-server messages against the committed `generate-json-schema --experimental`
// output (test/fixtures/codex/<version>/schema/, spec §13.3). The schema is draft-07 and uses a small
// set of keywords, so this is a small validator for exactly that set. It throws on any keyword it
// doesn't know, so a new pin whose schema needs more can't pass by being half-checked.
import { readFileSync } from 'node:fs'
import type { WireLine } from './transcript'

export type Schema = boolean | { [k: string]: unknown }

/** Keywords that only annotate. */
const ANNOTATIONS = new Set(['$schema', 'title', 'description', 'default', 'format', 'definitions'])
const CHECKED = new Set(['type', '$ref', 'properties', 'required', 'additionalProperties', 'enum', 'anyOf', 'oneOf', 'allOf', 'items', 'minimum', 'minLength'])

/** Problems with `value` against `schema`, each `<path>: <what>`; [] when it conforms. `root` resolves `$ref`s. */
export function validate(root: object, schema: Schema, value: unknown, path = '$'): string[] {
  if (schema === true) return []
  if (schema === false) return [`${path}: not allowed`]
  for (const k of Object.keys(schema)) {
    if (!ANNOTATIONS.has(k) && !CHECKED.has(k)) throw new Error(`unsupported JSON Schema keyword "${k}" at ${path}`)
  }
  if (typeof schema.$ref === 'string') return validate(root, resolve(root, schema.$ref), value, path)

  const problems: string[] = []
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string]
    if (!types.some((t) => isType(value, t))) return [`${path}: expected ${types.join(' or ')}, got ${typeName(value)}`]
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => e === value)) {
    return [`${path}: not one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}`]
  }
  if (typeof schema.minimum === 'number' && typeof value === 'number' && value < schema.minimum) problems.push(`${path}: below the minimum ${schema.minimum}`)
  if (typeof schema.minLength === 'number' && typeof value === 'string' && value.length < schema.minLength) problems.push(`${path}: shorter than ${schema.minLength}`)

  if (isObject(value)) {
    const props = (schema.properties ?? {}) as Record<string, Schema>
    for (const [k, sub] of Object.entries(props)) if (k in value) problems.push(...validate(root, sub, value[k], `${path}.${k}`))
    for (const k of (schema.required ?? []) as string[]) if (!(k in value)) problems.push(`${path}.${k}: required`)
    const extra = schema.additionalProperties as Schema | undefined
    if (extra !== undefined) {
      for (const k of Object.keys(value)) {
        if (k in props) continue
        if (extra === false) problems.push(`${path}.${k}: not allowed (additionalProperties: false)`)
        else problems.push(...validate(root, extra, value[k], `${path}.${k}`))
      }
    }
  }
  if (Array.isArray(value) && schema.items !== undefined) {
    value.forEach((v, i) => problems.push(...validate(root, schema.items as Schema, v, `${path}[${i}]`)))
  }
  for (const sub of (schema.allOf ?? []) as Schema[]) problems.push(...validate(root, sub, value, path))
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((s) => validate(root, s as Schema, value, path).length === 0)) {
    problems.push(...closest(root, schema.anyOf as Schema[], value, path, 'anyOf'))
  }
  if (Array.isArray(schema.oneOf)) {
    const passing = schema.oneOf.filter((s) => validate(root, s as Schema, value, path).length === 0).length
    if (passing === 0) problems.push(...closest(root, schema.oneOf as Schema[], value, path, 'oneOf'))
    else if (passing > 1) problems.push(`${path}: matches ${passing} oneOf branches, not exactly one`)
  }
  return problems
}

/**
 * Why no branch matched: a tagged union's branch with the same `type`/`method` tag explains it best;
 * otherwise just say none did.
 */
function closest(root: object, branches: Schema[], value: unknown, path: string, kw: string): string[] {
  if (isObject(value)) {
    for (const tag of ['type', 'method']) {
      const branch = branches.find((b) => {
        const t = deref(root, b)
        const p = typeof t === 'object' ? ((t.properties as Record<string, { enum?: unknown[] }> | undefined)?.[tag]) : undefined
        return p?.enum?.length === 1 && p.enum[0] === value[tag]
      })
      if (branch) return validate(root, branch, value, path)
    }
  }
  return [`${path}: matches none of the ${branches.length} ${kw} branches`]
}

function deref(root: object, s: Schema): Schema {
  return typeof s === 'object' && typeof s.$ref === 'string' ? deref(root, resolve(root, s.$ref)) : s
}

function resolve(root: object, ref: string): Schema {
  if (!ref.startsWith('#/')) throw new Error(`unsupported $ref ${ref}`)
  let node: unknown = root
  for (const key of ref.slice(2).split('/')) node = isObject(node) ? node[key] : undefined
  if (node === undefined) throw new Error(`unresolvable $ref ${ref}`)
  return node as Schema
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isType(v: unknown, t: string): boolean {
  switch (t) {
    case 'object':
      return isObject(v)
    case 'array':
      return Array.isArray(v)
    case 'string':
      return typeof v === 'string'
    case 'boolean':
      return typeof v === 'boolean'
    case 'null':
      return v === null
    case 'number':
      return typeof v === 'number'
    case 'integer':
      return Number.isInteger(v)
    default:
      throw new Error(`unsupported JSON Schema type "${t}"`)
  }
}

function typeName(v: unknown): string {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  if (Number.isInteger(v)) return 'integer'
  return typeof v
}

// ---- the app-server protocol ----

/** Result types whose name doesn't follow `<X>Params` -> `<X>Response`. */
const RESULT_OVERRIDES: Record<string, string> = {
  'account/rateLimits/read': '#/definitions/v2/GetAccountRateLimitsResponse',
}

export interface CodexSchema {
  /** Problems with each line, as `line <n> (<what>): <problem>`, in order; [] when every line conforms. */
  checkLines(lines: WireLine[]): string[]
}

/** The committed schema for a Codex version (test/fixtures/codex/<version>/schema/). */
export function loadCodexSchema(version: string): CodexSchema {
  const url = new URL(`../fixtures/codex/${version}/schema/codex_app_server_protocol.schemas.json`, import.meta.url)
  return codexSchema(JSON.parse(readFileSync(url, 'utf8')) as Record<string, unknown>)
}

export function codexSchema(root: Record<string, unknown>): CodexSchema {
  const defs = root.definitions as Record<string, Schema>
  /** The oneOf branch of a union (`ClientRequest`, `ServerNotification`, ...) for each method. */
  const byMethod = (union: string): Map<string, Schema> => {
    const m = new Map<string, Schema>()
    for (const b of (defs[union] as { oneOf: { properties: { method: { enum: string[] } } }[] }).oneOf) m.set(b.properties.method.enum[0]!, b)
    return m
  }
  const unions = {
    'client request': byMethod('ClientRequest'),
    'client notification': byMethod('ClientNotification'),
    'server request': byMethod('ServerRequest'),
    'server notification': byMethod('ServerNotification'),
  }
  const resultSchema = (union: Map<string, Schema>, method: string): Schema | null => {
    if (RESULT_OVERRIDES[method]) return resolve(root, RESULT_OVERRIDES[method])
    const params = ((union.get(method) as { properties?: { params?: { $ref?: string } } } | undefined)?.properties?.params?.$ref) ?? ''
    if (!params.endsWith('Params')) return null
    try {
      return resolve(root, `${params.slice(0, -'Params'.length)}Response`)
    } catch {
      return null
    }
  }

  return {
    checkLines(lines) {
      const problems: string[] = []
      const pending = new Map<string, string>() // `<conn>:<requester>:<id>` -> method
      lines.forEach((line, i) => {
        const at = (what: string, p: string) => problems.push(`line ${i + 1} (${what}): ${p}`)
        const msg = line.msg as Record<string, unknown>
        const other = line.from === 'client' ? 'server' : 'client'
        if (typeof msg.method === 'string') {
          const kind = `${line.from} ${'id' in msg ? 'request' : 'notification'}` as keyof typeof unions
          const branch = unions[kind].get(msg.method)
          if (!branch) return at(`${kind} ${msg.method}`, 'not a method in the schema')
          for (const p of validate(root, branch, msg)) at(`${kind} ${msg.method}`, p)
          if ('id' in msg) pending.set(`${line.conn}:${line.from}:${String(msg.id)}`, msg.method)
          return
        }
        if ('error' in msg) {
          for (const p of validate(root, defs.JSONRPCError!, msg)) at(`${line.from} error`, p)
          pending.delete(`${line.conn}:${other}:${String(msg.id)}`)
          return
        }
        const key = `${line.conn}:${other}:${String(msg.id)}`
        const method = pending.get(key)
        if (!method) return at(`${line.from} result`, `no ${other} request with id ${String(msg.id)} on connection ${line.conn}`)
        pending.delete(key)
        const schema = resultSchema(unions[`${other} request`], method)
        if (!schema) return at(`${line.from} result of ${method}`, 'the schema has no result type for this method')
        for (const p of validate(root, schema, msg.result)) at(`${line.from} result of ${method}`, p)
      })
      return problems
    },
  }
}
