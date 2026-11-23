import { describe, expect, it } from 'vitest'
import { createLogger, parseLevel, type LogLevel } from '../../src/core/log'
import { ManualClock } from '../helpers/manual-clock'

function setup(level: LogLevel = 'info') {
  const lines: string[] = []
  const clock = new ManualClock(Date.parse('2026-03-04T05:06:07.089Z'))
  const log = createLogger({ component: 'supervisor', level, clock, sink: { write: (l) => lines.push(l) } })
  const parsed = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>)
  return { log, lines, parsed, clock }
}

describe('logger', () => {
  it('writes one JSON object per line with ts, level, component, event and the correlation fields', () => {
    const { log, lines } = setup()
    log.info('process.start', { version: '0.1.0' })
    expect(lines).toHaveLength(1)
    expect(lines[0]!.endsWith('\n')).toBe(true)
    expect(lines[0]!.slice(0, -1)).not.toContain('\n')
    expect(JSON.parse(lines[0]!)).toEqual({
      ts: '2026-03-04T05:06:07.089Z',
      level: 'info',
      component: 'supervisor',
      event: 'process.start',
      taskId: null,
      codexSessionId: null,
      turnId: null,
      version: '0.1.0',
    })
  })

  it('puts the standard fields first, in a fixed order', () => {
    const { log, lines } = setup()
    log.info('turn.end', { outcome: 'completed', durationMs: 1234, taskId: 't1' })
    expect(Object.keys(JSON.parse(lines[0]!))).toEqual([
      'ts', 'level', 'component', 'event', 'taskId', 'codexSessionId', 'turnId', 'durationMs', 'outcome',
    ])
  })

  it('binds correlation fields on a child logger', () => {
    const { log, parsed } = setup()
    const task = log.child({ taskId: 'fix-login-k3f9', codexSessionId: 'sess-1' })
    task.child({ turnId: 'turn-2' }).info('turn.start')
    expect(parsed()[0]).toMatchObject({ taskId: 'fix-login-k3f9', codexSessionId: 'sess-1', turnId: 'turn-2' })
  })

  it('drops lines below the configured level', () => {
    const { log, parsed } = setup('warn')
    log.debug('a')
    log.info('b')
    log.warn('c')
    log.error('d')
    expect(parsed().map((l) => [l.event, l.level])).toEqual([['c', 'warn'], ['d', 'error']])
  })

  it('logs only the length of a body below debug', () => {
    const { log, lines, parsed } = setup('info')
    log.info('ask.sent', { askId: 'call-1' }, { question: 'Should I drop the users table?' })
    expect(parsed()[0]).toMatchObject({ askId: 'call-1', questionLength: 30 })
    expect(parsed()[0]).not.toHaveProperty('question')
    expect(lines[0]).not.toContain('users table')
  })

  it('logs bodies in full at debug', () => {
    const { log, parsed } = setup('debug')
    log.info('ask.sent', { askId: 'call-1' }, { question: 'Should I drop the users table?' })
    expect(parsed()[0]).toMatchObject({ question: 'Should I drop the users table?', questionLength: 30 })
  })

  it('serialises errors with their message and code', () => {
    const { log, parsed } = setup()
    const err = Object.assign(new Error('boom'), { code: 'ENOENT' })
    log.error('registry.write', { error: err })
    expect(parsed()[0]!.error).toMatchObject({ name: 'Error', message: 'boom', code: 'ENOENT' })
  })

  it('never throws when the sink fails', () => {
    const log = createLogger({
      component: 'mcp',
      level: 'info',
      clock: new ManualClock(0),
      sink: {
        write: () => {
          throw new Error('disk full')
        },
      },
    })
    expect(() => log.info('x')).not.toThrow()
  })
})

describe('CCSCX_LOG', () => {
  it.each([
    [undefined, 'info'],
    ['', 'info'],
    ['debug', 'debug'],
    ['WARN', 'warn'],
    ['error', 'error'],
    ['chatty', 'info'],
  ])('%s -> %s', (value, level) => {
    expect(parseLevel(value)).toBe(level)
  })
})
