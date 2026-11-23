import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Registry } from '../../src/registry/store'
import { tempDir } from '../helpers/git'
import { makeTaskDoc } from '../helpers/task-doc'

function freshRegistry() {
  const dir = join(tempDir(), 'ccscx', 'registry')
  return { dir, registry: new Registry(dir) }
}

describe('Registry store', () => {
  it('reads back a written document', () => {
    const { registry } = freshRegistry()
    const doc = makeTaskDoc({ id: 'fix-login-k3f9', title: 'Fix login' })
    registry.write(doc)
    expect(registry.read('fix-login-k3f9')).toEqual(doc)
  })

  it('returns null for a Task it has no document for', () => {
    const { registry } = freshRegistry()
    expect(registry.read('nope-0000')).toBeNull()
  })

  it('stores one document per Task under tasks/<id>.json and leaves no temp file', () => {
    const { dir, registry } = freshRegistry()
    registry.write(makeTaskDoc({ id: 'a-1111' }))
    registry.write(makeTaskDoc({ id: 'b-2222' }))
    registry.write(makeTaskDoc({ id: 'a-1111', title: 'again' }))
    expect(readdirSync(join(dir, 'tasks')).sort()).toEqual(['a-1111.json', 'b-2222.json'])
    expect(JSON.parse(readFileSync(join(dir, 'tasks', 'a-1111.json'), 'utf8')).title).toBe('again')
  })

  it('lists every document and skips temp files', () => {
    const { dir, registry } = freshRegistry()
    registry.write(makeTaskDoc({ id: 'a-1111' }))
    registry.write(makeTaskDoc({ id: 'b-2222' }))
    writeFileSync(join(dir, 'tasks', '.c-3333.json.tmp-999'), '{"half')
    const entries = registry.list()
    expect(entries.map((e) => [e.id, e.state]).sort()).toEqual([
      ['a-1111', 'ok'],
      ['b-2222', 'ok'],
    ])
  })

  it('lists an unparseable document as unreadable and keeps going', () => {
    const { dir, registry } = freshRegistry()
    registry.write(makeTaskDoc({ id: 'a-1111' }))
    writeFileSync(join(dir, 'tasks', 'broken-0000.json'), '{"schemaVersion": 1, "id": ')
    const byId = Object.fromEntries(registry.list().map((e) => [e.id, e.state]))
    expect(byId).toEqual({ 'a-1111': 'ok', 'broken-0000': 'unreadable' })
    expect(() => registry.read('broken-0000')).toThrow(expect.objectContaining({ code: 'task-unreadable' }))
  })

  it('refuses a document with a newer schemaVersion and leaves it untouched', () => {
    const { dir, registry } = freshRegistry()
    registry.write(makeTaskDoc({ id: 'a-1111' }))
    const file = join(dir, 'tasks', 'future-0000.json')
    const bytes = JSON.stringify({ schemaVersion: 2, id: 'future-0000', somethingNew: true })
    writeFileSync(file, bytes)
    const mtime = statSync(file).mtimeMs

    expect(() => registry.read('future-0000')).toThrow(
      expect.objectContaining({ code: 'registry-too-new', message: 'ccscx is older than this Registry; upgrade' }),
    )
    expect(registry.list().find((e) => e.id === 'future-0000')).toMatchObject({ state: 'too-new', schemaVersion: 2 })
    const report = registry.prepare()
    expect(report.tooNew).toEqual(['future-0000'])

    expect(readFileSync(file, 'utf8')).toBe(bytes)
    expect(statSync(file).mtimeMs).toBe(mtime)
  })

  it('prepare() deletes leftover temp files', () => {
    const { dir, registry } = freshRegistry()
    registry.write(makeTaskDoc({ id: 'a-1111' }))
    writeFileSync(join(dir, 'tasks', '.a-1111.json.tmp-4242'), '{"half')
    const report = registry.prepare()
    expect(report.tempsRemoved).toBe(1)
    expect(readdirSync(join(dir, 'tasks'))).toEqual(['a-1111.json'])
  })

  it('rejects a Task id that is not a plain slug', () => {
    const { registry } = freshRegistry()
    expect(() => registry.write(makeTaskDoc({ id: '../escape' }))).toThrow(expect.objectContaining({ code: 'bad-task-id' }))
    expect(() => registry.read('../escape')).toThrow(expect.objectContaining({ code: 'bad-task-id' }))
  })
})
