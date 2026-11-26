// `ccscx logs [task] [--follow] [--level] [--since] [--raw] [--all-sources]` (spec §2.5, §12).
// Read-only: it reads `$CCSCX_HOME/logs/<repo-hash>/` and never starts a Supervisor. The JSONL
// logs (`supervisor.log` and its rotations, `mcp-*.log`) are merged by `ts`; the plain-text ones
// (`setup-<task>.log`, `app-server.log`) follow, each line prefixed with its file name.
import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { every, systemClock } from '../core/clock'
import type { LogLevel } from '../core/log'
import { resolveTimings } from '../core/timings'
import type { Io } from '../dispatch'

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }
export const LOG_LEVELS = Object.keys(RANK) as LogLevel[]

export type LogsOptions = {
  io: Io
  logsDir: string
  task?: string
  level: LogLevel
  /** Only lines at or after this time (ms). */
  since: number | null
  raw: boolean
  allSources: boolean
  follow: boolean
  /** Ends `--follow` with exit 0 (^C). Default: SIGINT. */
  signal?: AbortSignal
}

type Source = { name: string; jsonl: boolean; offset: number; partial: string }

/** The files to read, oldest rotation first. */
function sources(o: LogsOptions): { name: string; jsonl: boolean }[] {
  let names: string[]
  try {
    names = readdirSync(o.logsDir)
  } catch {
    return []
  }
  const rotations = (base: string) =>
    names
      .filter((n) => n === base || new RegExp(`^${base.replace(/[.]/g, '\\.')}\\.\\d+$`).test(n))
      .sort((a, b) => generation(b, base) - generation(a, base))
  const out = rotations('supervisor.log').map((name) => ({ name, jsonl: true }))
  if (o.allSources) {
    for (const n of names.filter((n) => /^mcp-\d+\.log(\.\d+)?$/.test(n)).sort()) out.push({ name: n, jsonl: true })
  }
  if (o.task) out.push(...rotations(`setup-${o.task}.log`).map((name) => ({ name, jsonl: false })))
  if (o.allSources) out.push(...rotations('app-server.log').map((name) => ({ name, jsonl: false })))
  return out
}

/** `x.log` is generation 0, `x.log.1` is 1, … (higher is older). */
function generation(name: string, base: string): number {
  return name === base ? 0 : Number(name.slice(base.length + 1))
}

export async function logs(o: LogsOptions): Promise<number> {
  const out = (s: string) => o.io.stdout.write(`${s}\n`)
  const open = new Map<string, Source>()
  const read = () => {
    const json: { ts: string; line: string; i: number }[] = []
    const plain: string[] = []
    for (const s of sources(o)) {
      let src = open.get(s.name)
      if (!src) open.set(s.name, (src = { ...s, offset: 0, partial: '' }))
      for (const raw of newLines(o.logsDir, src)) {
        if (!src.jsonl) {
          plain.push(o.raw ? raw : `${s.name}: ${raw}`)
          continue
        }
        const shown = jsonLine(raw, o)
        if (shown) json.push({ ts: shown.ts, line: shown.text, i: json.length })
      }
    }
    json.sort((a, b) => a.ts.localeCompare(b.ts) || a.i - b.i)
    for (const j of json) out(j.line)
    for (const p of plain) out(p)
  }
  read()
  if (!o.follow) return 0
  await new Promise<void>((resolve) => {
    const cancel = every(o.io.clock ?? systemClock, resolveTimings(o.io.env).logsFollowPollMs, read)
    const stop = () => {
      cancel()
      process.off('SIGINT', stop)
      resolve()
    }
    if (o.signal) o.signal.addEventListener('abort', stop, { once: true })
    else process.once('SIGINT', stop)
  })
  return 0
}

/** The complete lines appended since the last read. A file that shrank was rotated: read it from the start. */
function newLines(dir: string, src: Source): string[] {
  const path = join(dir, src.name)
  let size: number
  try {
    size = statSync(path).size
  } catch {
    return []
  }
  if (size < src.offset) {
    src.offset = 0
    src.partial = ''
  }
  if (size === src.offset) return []
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(size - src.offset)
    const n = readSync(fd, buf, 0, buf.length, src.offset)
    src.offset += n
    const text = src.partial + buf.subarray(0, n).toString('utf8')
    const lines = text.split('\n')
    src.partial = lines.pop() ?? ''
    return lines.filter((l) => l.length > 0)
  } finally {
    closeSync(fd)
  }
}

const SHOWN_ELSEWHERE = new Set(['ts', 'level', 'component', 'event', 'taskId', 'codexSessionId', 'turnId'])

/** A JSONL line after the filters, pretty or raw; null when filtered out. Unparseable lines show as they are. */
function jsonLine(raw: string, o: LogsOptions): { ts: string; text: string } | null {
  let l: Record<string, unknown>
  try {
    l = JSON.parse(raw)
  } catch {
    return o.task ? null : { ts: '', text: raw }
  }
  const ts = typeof l.ts === 'string' ? l.ts : ''
  if (o.task && l.taskId !== o.task) return null
  if ((RANK[l.level as LogLevel] ?? RANK.info) < RANK[o.level]) return null
  if (o.since !== null && !(Date.parse(ts) >= o.since)) return null
  if (o.raw) return { ts, text: raw }
  const words = [clock(ts), String(l.level ?? '').padEnd(5), String(l.component ?? ''), String(l.event ?? '')]
  if (!o.task && l.taskId) words.push(`task=${l.taskId}`)
  for (const [k, v] of Object.entries(l)) if (!SHOWN_ELSEWHERE.has(k) && v !== null && v !== undefined) words.push(`${k}=${value(v)}`)
  return { ts, text: words.join(' ') }
}

function value(v: unknown): string {
  if (typeof v === 'string') return /^[^\s"=]+$/.test(v) ? v : JSON.stringify(v)
  return JSON.stringify(v)
}

function clock(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '??:??:??.???'
  return `${d.toTimeString().slice(0, 8)}.${String(d.getMilliseconds()).padStart(3, '0')}`
}
