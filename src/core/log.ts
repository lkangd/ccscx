// Structured JSONL logging (spec §2.5). Every line carries ts, level, component, event and the
// correlation fields taskId, codexSessionId and turnId (null when they don't apply), plus
// durationMs where it applies, so one Task can be followed across processes.
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Clock } from './clock'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

/** The level from `CCSCX_LOG`: debug, info, warn or error, case-insensitive. Anything else is info. */
export function parseLevel(value: string | undefined): LogLevel {
  const v = value?.trim().toLowerCase()
  return v && Object.hasOwn(RANK, v) ? (v as LogLevel) : 'info'
}

export type Correlation = { taskId?: string | null; codexSessionId?: string | null; turnId?: string | null }

export type LogFields = Correlation & { durationMs?: number } & Record<string, unknown>

/**
 * Prompt and message bodies. At debug they are logged in full; at every level each also adds
 * `<key>Length`, which is all that is logged below debug.
 */
export type LogBodies = Record<string, string>

export interface Logger {
  debug(event: string, fields?: LogFields, bodies?: LogBodies): void
  info(event: string, fields?: LogFields, bodies?: LogBodies): void
  warn(event: string, fields?: LogFields, bodies?: LogBodies): void
  error(event: string, fields?: LogFields, bodies?: LogBodies): void
  /** A logger with `context` bound into every line, e.g. `log.child({ taskId })`. */
  child(context: LogFields): Logger
}

export interface LogSink {
  /** Receives one complete line, newline included. */
  write(line: string): void
}

export type LoggerOptions = { component: string; level: LogLevel; sink: LogSink; clock: Clock; context?: LogFields }

export function createLogger(opts: LoggerOptions): Logger {
  const { component, level, sink, clock } = opts
  const context = opts.context ?? {}
  const emit = (lineLevel: LogLevel, event: string, fields: LogFields = {}, bodies: LogBodies = {}) => {
    if (RANK[lineLevel] < RANK[level]) return
    try {
      const { taskId, codexSessionId, turnId, durationMs, ...rest } = { ...context, ...fields }
      const line: Record<string, unknown> = {
        ts: new Date(clock.now()).toISOString(),
        level: lineLevel,
        component,
        event,
        taskId: taskId ?? null,
        codexSessionId: codexSessionId ?? null,
        turnId: turnId ?? null,
      }
      if (durationMs !== undefined) line.durationMs = durationMs
      for (const [k, v] of Object.entries(rest)) line[k] = v instanceof Error ? serializeError(v) : v
      for (const [k, body] of Object.entries(bodies)) {
        if (level === 'debug') line[k] = body
        line[`${k}Length`] = body.length
      }
      sink.write(`${JSON.stringify(line)}\n`)
    } catch {
      // Logging never takes a process down.
    }
  }
  return {
    debug: (e, f, b) => emit('debug', e, f, b),
    info: (e, f, b) => emit('info', e, f, b),
    warn: (e, f, b) => emit('warn', e, f, b),
    error: (e, f, b) => emit('error', e, f, b),
    child: (more) => createLogger({ ...opts, context: { ...context, ...more } }),
  }
}

function serializeError(err: Error): Record<string, unknown> {
  const out: Record<string, unknown> = { name: err.name, message: err.message }
  const code = (err as { code?: unknown }).code
  if (code !== undefined) out.code = code
  if (err.stack) out.stack = err.stack
  return out
}

/** A sink that discards everything. */
export const nullSink: LogSink = { write: () => {} }

/**
 * Appends lines to a file synchronously (so a line written before a crash is on disk), creating
 * its directory. When the file passes `maxBytes` it is rotated: `x.log` -> `x.log.1` -> ... ->
 * `x.log.<keep>`, and the oldest is dropped.
 */
export function fileSink(path: string, opts: { maxBytes?: number; keep?: number } = {}): LogSink {
  const maxBytes = opts.maxBytes ?? 10 * 1024 * 1024
  const keep = Math.max(1, opts.keep ?? 3)
  mkdirSync(dirname(path), { recursive: true })
  let size = sizeOf(path)
  return {
    write(line) {
      if (size > 0 && size + Buffer.byteLength(line) > maxBytes) {
        for (let i = keep - 1; i >= 1; i--) tryRename(`${path}.${i}`, `${path}.${i + 1}`)
        tryRename(path, `${path}.1`)
        size = sizeOf(path)
      }
      appendFileSync(path, line)
      size += Buffer.byteLength(line)
    },
  }
}

function sizeOf(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

function tryRename(from: string, to: string): void {
  try {
    renameSync(from, to)
  } catch {
    // missing generation
  }
}
