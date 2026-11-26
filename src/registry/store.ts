// The Registry store (spec §10.1): one JSON document per Task at `<registry>/tasks/<id>.json`.
// Only the Supervisor writes, by temp file + fsync + rename + directory fsync, so a reader in any
// process sees either the old document or the new one, never a torn one. Anyone may read.
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { CcscxError } from '../core/errors'
import { migrateDoc, schemaVersionOf } from './migrate'
import type { TaskDoc } from './types'

export type ListEntry =
  | { id: string; state: 'ok'; doc: TaskDoc }
  | { id: string; state: 'unreadable'; error: string }
  | { id: string; state: 'too-new'; schemaVersion: number }

/** What `prepare()` did at Supervisor startup. */
export type PrepareReport = { tempsRemoved: number; migrated: string[]; unreadable: string[]; tooNew: string[] }

const ID_RE = /^[a-z0-9][a-z0-9-]*$/
const TEMP_RE = /^\..+\.json\.tmp-\d+$/

function checkId(id: string): void {
  if (!ID_RE.test(id)) throw new CcscxError('bad-task-id', `not a Task id: ${JSON.stringify(id)}`)
}

export class Registry {
  /** `dir` is the Registry directory from `registryDir()`, e.g. `<git-common-dir>/ccscx/registry`. */
  constructor(readonly dir: string) {}

  get tasksDir(): string {
    return join(this.dir, 'tasks')
  }

  private file(id: string): string {
    checkId(id)
    return join(this.tasksDir, `${id}.json`)
  }

  /**
   * Reads one Task, migrated forward in memory. Null when there is no document. Throws
   * `registry-too-new` for a newer schemaVersion and `task-unreadable` for a corrupt document.
   */
  read(id: string): TaskDoc | null {
    let text: string
    try {
      text = readFileSync(this.file(id), 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
    return migrateDoc(parse(id, text)).doc
  }

  /** Every Task document, sorted by id. Temp files are skipped; bad documents are listed, not thrown. */
  list(): ListEntry[] {
    return this.ids().map((id) => this.entry(id))
  }

  /** Writes one document atomically. Supervisor only. */
  write(doc: TaskDoc): void {
    const target = this.file(doc.id)
    mkdirSync(this.tasksDir, { recursive: true })
    const temp = join(this.tasksDir, `.${doc.id}.json.tmp-${process.pid}`)
    const fd = openSync(temp, 'w')
    try {
      writeSync(fd, `${JSON.stringify(doc, null, 2)}\n`)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(temp, target)
    fsyncDir(this.tasksDir)
  }

  /** Deletes one document (`prune`, spec §12). Supervisor only. False if it wasn't there. */
  remove(id: string): boolean {
    try {
      unlinkSync(this.file(id))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw err
    }
    fsyncDir(this.tasksDir)
    return true
  }

  /**
   * Supervisor startup step 1 (spec §2.4): delete leftover temp files and migrate every older
   * document forward in place. Newer and unreadable documents are left untouched and reported.
   */
  prepare(): PrepareReport {
    const report: PrepareReport = { tempsRemoved: 0, migrated: [], unreadable: [], tooNew: [] }
    for (const name of this.names()) {
      if (!TEMP_RE.test(name)) continue
      try {
        unlinkSync(join(this.tasksDir, name))
        report.tempsRemoved++
      } catch {
        // already gone
      }
    }
    for (const id of this.ids()) {
      let text: string
      try {
        text = readFileSync(this.file(id), 'utf8')
      } catch {
        report.unreadable.push(id)
        continue
      }
      try {
        const { doc, migrated } = migrateDoc(parse(id, text))
        if (migrated) {
          this.write(doc)
          report.migrated.push(id)
        }
      } catch (err) {
        if (err instanceof CcscxError && err.code === 'registry-too-new') report.tooNew.push(id)
        else report.unreadable.push(id)
      }
    }
    return report
  }

  private entry(id: string): ListEntry {
    try {
      const doc = this.read(id)
      if (!doc) return { id, state: 'unreadable', error: 'document vanished' }
      return { id, state: 'ok', doc }
    } catch (err) {
      if (err instanceof CcscxError && err.code === 'registry-too-new') {
        let schemaVersion = 0
        try {
          schemaVersion = schemaVersionOf(JSON.parse(readFileSync(this.file(id), 'utf8')))
        } catch {
          // rewritten in between; report what we know
        }
        return { id, state: 'too-new', schemaVersion }
      }
      return { id, state: 'unreadable', error: err instanceof Error ? err.message : String(err) }
    }
  }

  private names(): string[] {
    try {
      return readdirSync(this.tasksDir)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
  }

  private ids(): string[] {
    return this.names()
      .filter((n) => n.endsWith('.json') && !n.startsWith('.'))
      .map((n) => n.slice(0, -'.json'.length))
      .filter((id) => ID_RE.test(id))
      .sort()
  }
}

function parse(id: string, text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new CcscxError('task-unreadable', `Registry document for ${id} is not valid JSON`)
  }
}

function fsyncDir(dir: string): void {
  const fd = openSync(dir, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}
