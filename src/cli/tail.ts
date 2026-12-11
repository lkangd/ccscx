// `ccscx tail [task] [--follow] [--until-idle]` (spec §12). Without `--follow` it reads the
// Registry only. With it, it then subscribes to the Supervisor as a read-only observer (`observe`)
// and prints each `progress` notification's events; `--until-idle` exits when the Task leaves
// `running`: `idle` 0, `awaiting-reply` 0 with the open Asks printed, `failed` 1.
import { connectSupervisor, type SupervisorClient } from '../supervisor/client'
import { every, systemClock } from '../core/clock'
import { CcscxError } from '../core/errors'
import type { Repo } from '../core/repo'
import { resolveTimings } from '../core/timings'
import type { Registry } from '../registry/store'
import type { TaskDoc } from '../registry/types'
import { recentEvents, type TaskEvent } from '../task/events'
import type { ProgressNotification } from '../task/observers'
import { openAsks } from '../task/messaging'
import { unknownTask } from '../task/status'
import type { Io } from '../dispatch'


export type TailOptions = {
  io: Io
  repo: Repo
  registry: Registry
  task?: string
  follow: boolean
  untilIdle: boolean
  json: boolean
  /** Set once a connection is made, so the caller closes it. */
  onClient?: (c: SupervisorClient) => void
  /** Ends `--follow` with exit 0 (^C). Default: SIGINT. */
  signal?: AbortSignal
}

/** Statuses `--until-idle` waits through. */
const WAITING: readonly string[] = ['starting', 'running', 'awaiting-slot']

export async function tail(o: TailOptions): Promise<number> {
  const print = printer(o)
  if (!o.follow) {
    const docs = o.task ? [readTask(o.registry, o.task)] : allTasks(o.registry)
    const events = docs.flatMap((d) => recentEvents(d))
    for (const e of sortEvents(events)) print.event(e)
    return 0
  }
  return follow(o, print)
}

function follow(o: TailOptions, print: Printer): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    let done = false
    let client: SupervisorClient | null = null
    let stopChecking: (() => void) | null = null
    const finish = (code: number) => {
      if (done) return
      done = true
      stopChecking?.()
      o.signal?.removeEventListener('abort', onAbort)
      process.off('SIGINT', onAbort)
      resolve(code)
    }
    const onAbort = () => finish(0)
    const fail = (e: unknown) => {
      if (done) return
      done = true
      stopChecking?.()
      o.signal?.removeEventListener('abort', onAbort)
      process.off('SIGINT', onAbort)
      reject(e)
    }
    if (o.signal) o.signal.addEventListener('abort', onAbort, { once: true })
    else process.once('SIGINT', onAbort)

    const onProgress = (p: ProgressNotification) => {
      if (done || (o.task && p.task !== o.task)) return
      for (const e of p.events) print.event(e)
      if (!o.untilIdle || WAITING.includes(p.status)) return
      if (p.status === 'awaiting-reply') print.asks(o.registry.read(p.task), p.status)
      else print.end(p.task, p.status)
      finish(p.status === 'idle' || p.status === 'awaiting-reply' ? 0 : 1)
    }
    const observe = (automatic = false) => client!.request('observe', o.task ? { task: o.task } : {}, { automatic })
    // Watching again by itself, it never spawns a Supervisor during a crash loop: it stops and says
    // so (spec §2.4). Other failures are retried at the next check.
    const reobserve = () => {
      if (done) return
      observe(true).catch((e: unknown) => {
        if (e instanceof CcscxError && e.code === 'supervisor-crash-loop') fail(e)
      })
    }
    void (async () => {
      try {
        client = await connectSupervisor({
          repo: o.repo,
          env: o.io.env,
          ownerId: null,
          onNotification: (method, params) => {
            if (method === 'progress') onProgress(params as ProgressNotification)
          },
        })
        o.onClient?.(client)
        // A Supervisor the client respawned after a crash is observed again at once.
        client.onReconnect(reobserve)
        // A Supervisor lost before it answers is handled like a later drop: the check below observes
        // it again, or reports a crash loop.
        await observe().catch((e: unknown) => {
          if (!(e instanceof CcscxError && e.code === 'supervisor-disconnected')) throw e
        })
        // A Supervisor that went away (a restart, a crash) is observed again once it is back.
        if (!done) stopChecking = every(o.io.clock ?? systemClock, resolveTimings(o.io.env).tailReconnectMs, () => {
          if (!client!.connected) reobserve()
        })
      } catch (e) {
        fail(e)
      }
    })()
  })
}

function readTask(registry: Registry, id: string): TaskDoc {
  const doc = registry.read(id)
  if (!doc) throw unknownTask(id)
  return doc
}

/** Every readable Task but the cleaned-up ones, as `list` shows them. */
function allTasks(registry: Registry): TaskDoc[] {
  return registry.list().flatMap((e) => (e.state === 'ok' && e.doc.status !== 'cleaned-up' ? [e.doc] : []))
}

function sortEvents(events: TaskEvent[]): TaskEvent[] {
  return events.map((e, i) => ({ e, i })).sort((a, b) => a.e.at.localeCompare(b.e.at) || a.i - b.i).map((x) => x.e)
}

type Printer = {
  event(e: TaskEvent): void
  asks(doc: TaskDoc | null, status: string): void
  end(task: string, status: string): void
}

/** Human lines, or NDJSON with `--json`. Ids are colour-coded when every Task shows, on a TTY without NO_COLOR. */
function printer(o: TailOptions): Printer {
  const out = (s: string) => o.io.stdout.write(`${s}\n`)
  const tty = !!(o.io.stdout as { isTTY?: boolean }).isTTY
  const colour = !o.task && tty && !o.io.env.NO_COLOR
  // A re-observe after a reconnect sends the history again; print each event once.
  const printed = new Set<string>()
  return {
    event(e) {
      const sig = `${e.task}\0${e.at}\0${e.verb}\0${e.text}`
      if (printed.has(sig)) return
      printed.add(sig)
      if (o.json) return out(JSON.stringify(e))
      out(`${clock(e.at)} ${colour ? paint(e.task) : e.task} ${e.verb} ${e.text}`)
    },
    asks(doc, status) {
      const asks = doc ? openAsks(doc).map((a) => ({ ask: a.id, question: a.question })) : []
      if (o.json) return out(JSON.stringify({ task: doc?.id ?? o.task, status, openAsks: asks }))
      const id = doc?.id ?? o.task
      for (const a of asks) out(`${id} awaits a reply to ${a.ask}: ${a.question}`)
      out(`→ ccscx reply ${id}${asks.length > 1 ? ' --ask <id>' : ''} <text>`)
    },
    end(task, status) {
      if (o.json) out(JSON.stringify({ task, status }))
      else out(`${task} is ${status}`)
    },
  }
}

const clock = (iso: string) => new Date(iso).toTimeString().slice(0, 8)

const COLOURS = [31, 32, 33, 34, 35, 36, 91, 92, 93, 94, 95, 96]

function paint(id: string): string {
  let h = 0
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return `\x1b[${COLOURS[h % COLOURS.length]}m${id}\x1b[0m`
}
