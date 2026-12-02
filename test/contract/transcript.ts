// A `test:live` transcript (spec §13.3): every app-server message in both directions, one JSON
// object per line, in the order the Supervisor saw them, after a header line.
//
// "A fake script matches its transcript" means both produce the same contract (contractOf): the
// methods and notification types ccscx depends on, in order, per Task thread. Left out, because
// they depend on the model or on timing rather than on the protocol:
// - notifications ccscx doesn't act on (deltas, token usage, rate-limit updates, plan and diff
//   updates, MCP and remote-control status, warnings), and `item/started`
// - `reasoning` items, and repeats: a run of the same token counts once (three commands in a row
//   match one)
// - connection-level calls (initialize, account reads, thread/loaded/list, thread/read), whose
//   timing against a Turn varies: they are compared as a set

/** One message. `conn` numbers the Supervisor's app-server connections in the order they opened. */
export type WireLine = { conn: number; from: 'client' | 'server'; msg: Record<string, unknown> }

export type TranscriptHeader = {
  scenario: string
  codexVersion: string
  model: string
  reasoning: string
  recordedAt: string
  /** What else a reader should know, e.g. that a fixture is synthetic. */
  note?: string
}

export type Transcript = { header: TranscriptHeader; lines: WireLine[] }

export function serializeTranscript(header: TranscriptHeader, lines: WireLine[]): string {
  return [JSON.stringify({ header }), ...lines.map((l) => JSON.stringify(l))].join('\n') + '\n'
}

export function parseTranscript(text: string): Transcript {
  const [first, ...rest] = text.split('\n').filter((l) => l.trim() !== '')
  const head = first ? (JSON.parse(first) as { header?: TranscriptHeader }) : {}
  if (!head.header) throw new Error('a transcript starts with a {"header": …} line')
  return { header: head.header, lines: rest.map((l) => JSON.parse(l) as WireLine) }
}

/**
 * Replaces every occurrence of each private string (paths, the account email) in any string value,
 * longest first, and the Task environment ccscx hands Codex (`shell_environment_policy.set`, spec
 * §9.3), which is the Supervisor's whole inherited environment.
 */
export function redact(lines: WireLine[], pairs: [secret: string, placeholder: string][]): WireLine[] {
  const ordered = pairs.filter(([s]) => s.length > 0).sort((a, b) => b[0].length - a[0].length)
  const scrub = (v: unknown, key?: string): unknown => {
    if (key === 'shell_environment_policy.set' && v && typeof v === 'object') return { '<redacted>': 'the Task environment' }
    if (typeof v === 'string') return ordered.reduce((t, [secret, ph]) => t.split(secret).join(ph), v)
    if (Array.isArray(v)) return v.map((x) => scrub(x))
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x, k)]))
    return v
  }
  return lines.map((l) => ({ ...l, msg: scrub(l.msg) as WireLine['msg'] }))
}

/** Values of credential-looking variables (`*KEY*`, `*TOKEN*`, ...), to redact wherever they turn up. */
export function envSecrets(env: NodeJS.ProcessEnv): [string, string][] {
  return Object.entries(env)
    .filter(([k, v]) => /KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|COOKIE|SESSION/i.test(k) && typeof v === 'string' && v.length >= 8)
    .map(([k, v]) => [v!, `<$${k}>`])
}

/** Connection-level methods: compared as a set, not in sequence. */
// `account/rateLimits/read` is left out: its result reflects OpenAI's backend availability (a
// throttled backend answers -32603), not anything the fake or ccscx does, so comparing it pins
// transient outages into the contract.
const GLOBAL = new Set(['initialize', 'initialized', 'account/read', 'thread/loaded/list', 'thread/read'])

/** Connection-level calls the contract does not track at all, in neither direction. */
const UNTRACKED = new Set(['account/rateLimits/read'])

/** The server notifications in the contract, each with the detail that makes up its token. */
const NOTIFICATIONS: Record<string, (p: Record<string, any>) => string | null> = {
  // `thread/started` is left out: real Codex emits it whenever the thread creation settles, which
  // races ccscx's first `turn/start`, so its position in a recorded transcript differs between
  // runs and pins nothing about the fake.
  'thread/status/changed': (p) => p.status?.type ?? '?',
  'thread/status/changed': (p) => p.status?.type ?? '?',
  'turn/started': () => '',
  'turn/completed': (p) => p.turn?.status ?? '?',
  'item/completed': (p) => (p.item?.type === 'reasoning' ? null : (p.item?.type ?? '?')),
  error: (p) => `willRetry=${p.willRetry}`,
}

export type Contract = { thread: string[]; global: string[] }

export function contractOf(lines: WireLine[]): Contract {
  const thread: string[] = []
  const global = new Set<string>()
  const requests = new Map<string, string>() // `<conn>:<requester>:<id>` -> method
  const push = (method: string, token: string) => {
    if (GLOBAL.has(method)) global.add(token)
    else if (thread.at(-1) !== token) thread.push(token)
  }
  for (const line of lines) {
    const msg = line.msg as Record<string, any>
    const arrow = line.from === 'client' ? '→' : '←'
    if (typeof msg.method === 'string') {
      if (UNTRACKED.has(msg.method)) continue
      if ('id' in msg) {
        requests.set(`${line.conn}:${line.from}:${String(msg.id)}`, msg.method)
        const detail = msg.method === 'item/tool/call' ? ` ${msg.params?.tool}` : ''
        push(msg.method, `${arrow} ${msg.method}${detail}`)
      } else if (line.from === 'client') {
        push(msg.method, `→ ${msg.method}`)
      } else {
        const detail = NOTIFICATIONS[msg.method]?.((msg.params ?? {}) as Record<string, any>)
        if (detail === undefined || detail === null) continue
        push(msg.method, `← ${msg.method}${detail ? ` ${detail}` : ''}`)
      }
      continue
    }
    const key = `${line.conn}:${line.from === 'client' ? 'server' : 'client'}:${String(msg.id)}`
    const method = requests.get(key)
    requests.delete(key)
    // A result whose call was not tracked (untracked, or from before the recording) has no token.
    if (method === undefined || UNTRACKED.has(method)) continue
    push(method, 'error' in msg ? `${arrow} ${method} error ${msg.error?.code}` : `${arrow} ${method} result`)
  }
  return { thread, global: [...global].sort() }
}

/** null when the replay has the transcript's contract; else a readable diff. */
export function contractDiff(recorded: WireLine[], replayed: WireLine[]): string | null {
  const a = contractOf(recorded)
  const b = contractOf(replayed)
  const out: string[] = []
  const thread = diffLines(a.thread, b.thread)
  if (thread) out.push(`the fake replay does not match the transcript (- transcript only, + fake only):\n${thread}`)
  const onlyA = a.global.filter((t) => !b.global.includes(t)).map((t) => `- ${t}`)
  const onlyB = b.global.filter((t) => !a.global.includes(t)).map((t) => `+ ${t}`)
  if (onlyA.length || onlyB.length) out.push(`connection-level calls differ (- transcript only, + fake only):\n${[...onlyA, ...onlyB].join('\n')}`)
  return out.length ? out.join('\n\n') : null
}

/** A line diff (LCS) with one line of context around each change; null when equal. */
function diffLines(a: string[], b: string[]): string | null {
  const n = a.length
  const m = b.length
  const lcs = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
  const ops: { op: ' ' | '-' | '+'; text: string }[] = []
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) ops.push({ op: ' ', text: a[i++]! }), j++
    else if (j < m && (i === n || lcs[i]![j + 1]! >= lcs[i + 1]![j]!)) ops.push({ op: '+', text: b[j++]! })
    else ops.push({ op: '-', text: a[i++]! })
  }
  if (ops.every((o) => o.op === ' ')) return null
  const changed = (k: number) => ops[k] !== undefined && ops[k].op !== ' '
  const keep = ops.map((_, k) => changed(k) || changed(k - 1) || changed(k + 1))
  const lines: string[] = []
  ops.forEach((o, k) => {
    if (keep[k]) lines.push(`${o.op} ${o.text}`)
    else if (keep[k - 1]) lines.push('  …')
  })
  while (lines.at(-1) === '  …') lines.pop()
  return lines.join('\n')
}
