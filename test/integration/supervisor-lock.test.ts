import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { acquireLock, processStartTime } from '../../src/supervisor/lock'
import { tempDir } from '../helpers/git'

const children: { kill(): void }[] = []
afterEach(() => {
  for (const c of children.splice(0)) c.kill()
})

/** A live process that is not this one. */
async function liveProcess(): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  children.push(child)
  await new Promise((r) => child.once('spawn', r))
  return child.pid!
}

/** The pid of a process that has exited. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  await new Promise((r) => child.once('exit', r))
  return child.pid!
}

const readLock = (path: string) => JSON.parse(readFileSync(path, 'utf8'))

describe('supervisor.lock', () => {
  it('is created with this process pid, start time and version', async () => {
    const path = join(tempDir(), 'supervisor.lock')
    const r = await acquireLock(path, { version: '1.2.3' })
    expect(r.ok).toBe(true)
    expect(readLock(path)).toEqual({ pid: process.pid, processStartTime: processStartTime(process.pid), version: '1.2.3' })
  })

  it('is refused while another live process holds it, and left untouched', async () => {
    const path = join(tempDir(), 'supervisor.lock')
    const pid = await liveProcess()
    const holder = { pid, processStartTime: processStartTime(pid), version: '0.9.0' }
    writeFileSync(path, JSON.stringify(holder))
    const r = await acquireLock(path, { version: '1.2.3' })
    expect(r).toEqual({ ok: false, holder })
    expect(readLock(path)).toEqual(holder)
  })

  it('is taken over when its pid is dead', async () => {
    const path = join(tempDir(), 'supervisor.lock')
    writeFileSync(path, JSON.stringify({ pid: await deadPid(), processStartTime: 'Thu Jan  1 00:00:00 2026', version: '0.9.0' }))
    const r = await acquireLock(path, { version: '1.2.3' })
    expect(r.ok).toBe(true)
    expect(readLock(path)).toMatchObject({ pid: process.pid, version: '1.2.3' })
  })

  it('is taken over when its pid was reused by a process with another start time', async () => {
    const path = join(tempDir(), 'supervisor.lock')
    const pid = await liveProcess()
    writeFileSync(path, JSON.stringify({ pid, processStartTime: 'Thu Jan  1 00:00:00 2026', version: '0.9.0' }))
    const r = await acquireLock(path, { version: '1.2.3' })
    expect(r.ok).toBe(true)
    expect(readLock(path)).toMatchObject({ pid: process.pid, version: '1.2.3' })
  })

  it('is released only by its holder', async () => {
    const path = join(tempDir(), 'supervisor.lock')
    const r = await acquireLock(path, { version: '1.2.3' })
    if (!r.ok) throw new Error('expected the lock')
    r.release()
    expect(existsSync(path)).toBe(false)

    const again = await acquireLock(path, { version: '1.2.3' })
    if (!again.ok) throw new Error('expected the lock')
    const pid = await liveProcess()
    const other = { pid, processStartTime: processStartTime(pid), version: '2.0.0' }
    writeFileSync(path, JSON.stringify(other)) // someone else took it over
    again.release()
    expect(readLock(path)).toEqual(other)
  })

  it('reads a start time for a live process and null for a dead one', async () => {
    expect(processStartTime(process.pid)).toMatch(/\d{4}$/)
    expect(processStartTime(await deadPid())).toBeNull()
  })
})
