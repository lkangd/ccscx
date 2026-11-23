import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createLogger, fileSink } from '../../src/core/log'
import { tempDir } from '../helpers/git'
import { ManualClock } from '../helpers/manual-clock'

const read = (p: string) => readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l).event as string)

describe('log file sink', () => {
  it('creates the log directory and appends JSONL', () => {
    const path = join(tempDir(), 'logs', 'abc', 'supervisor.log')
    const log = createLogger({ component: 'supervisor', level: 'info', clock: new ManualClock(0), sink: fileSink(path) })
    log.info('process.start')
    log.info('process.exit')
    expect(read(path)).toEqual(['process.start', 'process.exit'])
  })

  it('rotates by size and keeps a fixed number of old files', () => {
    const path = join(tempDir(), 'supervisor.log')
    const sink = fileSink(path, { maxBytes: 250, keep: 2 })
    const log = createLogger({ component: 'supervisor', level: 'info', clock: new ManualClock(0), sink })
    // Each line is ~130 bytes, so every file holds one line.
    for (const e of ['e1', 'e2', 'e3', 'e4']) log.info(e)
    expect(read(path)).toEqual(['e4'])
    expect(read(`${path}.1`)).toEqual(['e3'])
    expect(read(`${path}.2`)).toEqual(['e2'])
    expect(existsSync(`${path}.3`)).toBe(false)
  })

  it('continues an existing file after a restart', () => {
    const path = join(tempDir(), 'mcp-1.log')
    const mk = () => createLogger({ component: 'mcp', level: 'info', clock: new ManualClock(0), sink: fileSink(path) })
    mk().info('first')
    mk().info('second')
    expect(read(path)).toEqual(['first', 'second'])
  })
})
