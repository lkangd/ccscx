import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import { Registry } from '../../src/registry/store'
import { bundleScript, runNode } from '../helpers/bundle'
import { tempDir } from '../helpers/git'
import { makeTaskDoc } from '../helpers/task-doc'

let writer: string
beforeAll(async () => {
  writer = await bundleScript(fileURLToPath(new URL('./fixtures/registry-writer.ts', import.meta.url)))
})

describe('Registry writes', () => {
  it('never show a reader a torn document while another process writes in a loop', async () => {
    const dir = join(tempDir(), 'ccscx', 'registry')
    const registry = new Registry(dir)
    registry.write(makeTaskDoc({ id: 'loop-0000', title: '0:0:' }))

    const done = runNode(writer, [dir, '400'])
    let finished = false
    void done.then(() => (finished = true))

    let reads = 0
    const seen = new Set<string>()
    while (!finished) {
      const doc = registry.read('loop-0000') // throws task-unreadable on a torn document
      const [i, size, body] = doc!.title.split(':')
      expect(body!.length).toBe(Number(size))
      seen.add(i!)
      reads++
      await new Promise((r) => setImmediate(r))
    }
    const r = await done
    expect(r).toMatchObject({ code: 0, stdout: 'done\n' })
    expect(reads).toBeGreaterThan(20)
    expect(seen.size).toBeGreaterThan(5)
    expect(registry.list().map((e) => e.id)).toEqual(['loop-0000'])
  })
})
