// The Task's environment (spec §9.3).
import { describe, expect, it } from 'vitest'
import { mergedEnv, shellArgv } from '../../src/task/env'

describe('mergedEnv', () => {
  const base = { HOME: '/Users/me', PATH: '/usr/bin:/bin', CLAUDE_CODE_ENTRYPOINT: 'cli', CCSCX_HOME: '/x', KEEP: '1' }

  it('strips CLAUDE_* and CCSCX_*, then applies env as literals', () => {
    expect(mergedEnv(base, { env: { KEEP: '$HOME', NEW: 'v' }, pathPrepend: [] })).toEqual({
      HOME: '/Users/me',
      PATH: '/usr/bin:/bin',
      KEEP: '$HOME',
      NEW: 'v',
    })
  })

  it('strips CLAUDE_* and CCSCX_* even when the config sets them', () => {
    const env = mergedEnv(base, { env: { CLAUDE_X: '1', CCSCX_LOG: 'debug' }, pathPrepend: [] })
    expect(Object.keys(env).sort()).toEqual(['HOME', 'KEEP', 'PATH'])
  })

  it('prepends pathPrepend in order, expanding ~ and resolving relative entries against the Worktree', () => {
    const env = mergedEnv(base, { env: {}, pathPrepend: ['node_modules/.bin', '~/.volta/bin', '/opt/tool/bin'] }, '/wt/task')
    expect(env.PATH).toBe('/wt/task/node_modules/.bin:/Users/me/.volta/bin:/opt/tool/bin:/usr/bin:/bin')
  })

  it("prepends to env's own PATH when the config sets one", () => {
    expect(mergedEnv(base, { env: { PATH: '/only' }, pathPrepend: ['/first'] }).PATH).toBe('/first:/only')
  })
})

describe('shellArgv', () => {
  it('runs with /bin/sh -c for shell: inherit', () => {
    expect(shellArgv('inherit', 'npm ci', { SHELL: '/bin/zsh' })).toEqual(['/bin/sh', '-c', 'npm ci'])
  })

  it('runs with $SHELL -lc for shell: login, falling back to /bin/sh', () => {
    expect(shellArgv('login', 'npm ci', { SHELL: '/bin/zsh' })).toEqual(['/bin/zsh', '-lc', 'npm ci'])
    expect(shellArgv('login', 'npm ci', {})).toEqual(['/bin/sh', '-lc', 'npm ci'])
  })
})
