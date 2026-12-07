// `.ccscx.json` (spec §9.1, §9.2): read from the Main checkout's working tree, validated with the
// failing key path named, unknown keys warned about, and the path rules for `sharedPaths` and
// `writableRoots` enforced.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CcscxError } from '../../src/core/errors'
import { loadRepoConfig } from '../../src/task/config'
import { tempDir } from '../helpers/git'

function setup(config?: unknown) {
  const main = tempDir()
  const home = tempDir()
  if (config !== undefined) writeFileSync(join(main, '.ccscx.json'), typeof config === 'string' ? config : JSON.stringify(config))
  return { main, home, load: () => loadRepoConfig(main, { home, gitCommonDir: join(main, '.git') }) }
}

function invalid(config: unknown): string {
  const { load } = setup(config)
  try {
    load()
  } catch (e) {
    expect(e).toBeInstanceOf(CcscxError)
    expect((e as CcscxError).code).toBe('config-invalid')
    return (e as CcscxError).message
  }
  throw new Error('expected config-invalid')
}

describe('loadRepoConfig', () => {
  it('gives the built-in defaults when there is no .ccscx.json', () => {
    const { main, load } = setup()
    expect(load()).toEqual({
      path: join(main, '.ccscx.json'),
      found: false,
      warnings: [],
      config: {
        sharedPaths: [],
        setup: { command: null, timeoutMinutes: 10 },
        commit: { timeoutMinutes: 10, hookFixAttempts: 2, fixUpEnvFailures: false },
        defaults: { network: false, model: null, reasoning: null },
        env: {},
        pathPrepend: [],
        shell: 'inherit',
        writableRoots: [],
        limits: { maxActiveTurns: 4 },
      },
    })
  })

  it('fills keys the file leaves out with their defaults', () => {
    const { load } = setup({
      $schema: './node_modules/ccscx.schema.json',
      setup: { command: 'npm ci' },
      commit: { hookFixAttempts: 0 },
      defaults: { network: true, model: 'gpt-5.2' },
      env: { NODE_ENV: 'test' },
      pathPrepend: ['node_modules/.bin'],
      shell: 'login',
      sharedPaths: ['.env', 'apps/*/.env.local', 'fixtures/**/big.bin'],
    })
    const r = load()
    expect(r.found).toBe(true)
    expect(r.warnings).toEqual([])
    expect(r.config).toMatchObject({
      setup: { command: 'npm ci', timeoutMinutes: 10 },
      commit: { timeoutMinutes: 10, hookFixAttempts: 0 },
      defaults: { network: true, model: 'gpt-5.2', reasoning: null },
      env: { NODE_ENV: 'test' },
      pathPrepend: ['node_modules/.bin'],
      shell: 'login',
      sharedPaths: ['.env', 'apps/*/.env.local', 'fixtures/**/big.bin'],
      limits: { maxActiveTurns: 4 },
    })
  })

  it('fails on malformed JSON', () => {
    expect(invalid('{ "env": ')).toMatch(/^\.ccscx\.json is not valid JSON/)
  })

  it.each([
    [[], /^\.ccscx\.json: expected an object/],
    [{ setup: { timeoutMinutes: '10' } }, /^\.ccscx\.json: setup\.timeoutMinutes: expected a positive number/],
    [{ commit: { hookFixAttempts: -1 } }, /^\.ccscx\.json: commit\.hookFixAttempts: expected a whole number ≥ 0/],
    [{ commit: { fixUpEnvFailures: 'true' } }, /commit\.fixUpEnvFailures: expected true or false/],
    [{ defaults: { network: 'yes' } }, /defaults\.network: expected true or false/],
    [{ defaults: { model: 5 } }, /defaults\.model: expected a string or null/],
    [{ env: { PORT: 3000 } }, /env\.PORT: expected a string/],
    [{ pathPrepend: ['bin', 7] }, /pathPrepend\[1\]: expected a string/],
    [{ shell: 'bash' }, /shell: expected "inherit" or "login"/],
    [{ sharedPaths: '.env' }, /sharedPaths: expected an array/],
    [{ limits: { maxActiveTurns: -1 } }, /limits\.maxActiveTurns: expected a whole number ≥ 0/],
    [{ setup: null }, /setup: expected an object/],
  ])('names the key path of a wrong type: %j', (config, message) => {
    expect(invalid(config)).toMatch(message)
  })

  it('reads maxActiveTurns 0 as the default cap (spec §8.1: there is no "unlimited")', () => {
    expect(setup({ limits: { maxActiveTurns: 0 } }).load().config.limits).toEqual({ maxActiveTurns: 4 })
  })

  it('warns about unknown keys, at any depth, and ignores them', () => {
    const { load } = setup({ futureKey: 1, setup: { command: 'make', retries: 3 }, limits: { maxActiveTurns: 2, perHour: 9 } })
    const r = load()
    expect(r.warnings).toEqual([
      '.ccscx.json: unknown key futureKey (ignored)',
      '.ccscx.json: unknown key setup.retries (ignored)',
      '.ccscx.json: unknown key limits.perHour (ignored)',
    ])
    expect(r.config.setup).toEqual({ command: 'make', timeoutMinutes: 10 })
    expect(r.config.limits).toEqual({ maxActiveTurns: 2 })
  })

  it.each([
    ['/etc/hosts', /sharedPaths\[0\]: must be relative to the repo root/],
    ['../sibling/.env', /sharedPaths\[0\]: must not contain \.\./],
    ['sub/../../x', /sharedPaths\[0\]: must not contain \.\./],
    ['.git/config', /sharedPaths\[0\]: must not be inside \.git/],
    ['vendor/.git', /sharedPaths\[0\]: must not be inside \.git/],
    ['!.env', /sharedPaths\[0\]: negation is not supported/],
    ['src/?.ts', /sharedPaths\[0\]: only \* and \*\* wildcards are supported/],
    ['src/[ab].ts', /sharedPaths\[0\]: only \* and \*\* wildcards are supported/],
    ['', /sharedPaths\[0\]: must not be empty/],
  ])('rejects the Shared path %j', (path, message) => {
    expect(invalid({ sharedPaths: [path] })).toMatch(message)
  })

  it('accepts writableRoots outside the Main checkout, expanding ~ and storing canonical paths', () => {
    const outside = tempDir()
    const { home, load } = setup({ writableRoots: [outside, '~/.cache', '~/.npm/_cacache/'] })
    mkdirSync(join(home, '.cache'))
    expect(load().config.writableRoots).toEqual([outside, join(home, '.cache'), join(home, '.npm/_cacache')])
  })

  it.each([
    ['the Main checkout itself', (m: string) => m, /writableRoots\[0\]: must not be inside the Main checkout/],
    ['a path inside the Main checkout', (m: string) => join(m, 'node_modules'), /writableRoots\[0\]: must not be inside the Main checkout/],
    ['the Main checkout through a trailing slash', (m: string) => `${m}/`, /writableRoots\[0\]: must not be inside the Main checkout/],
    ['the home directory', (_m: string, h: string) => h, /writableRoots\[0\]: must not be \$HOME/],
    ['~', () => '~', /writableRoots\[0\]: must not be \$HOME/],
    ['a relative path', () => 'build', /writableRoots\[0\]: must be absolute or start with ~/],
  ])('rejects a writable root that is %s', (_name, root, message) => {
    const main = tempDir()
    const home = tempDir()
    writeFileSync(join(main, '.ccscx.json'), JSON.stringify({ writableRoots: [root(main, home)] }))
    expect(() => loadRepoConfig(main, { home, gitCommonDir: join(main, '.git') })).toThrow(message)
  })

  it('rejects a writable root inside a git dir that lives outside the Main checkout', () => {
    const main = tempDir()
    const gitDir = tempDir()
    writeFileSync(join(main, '.ccscx.json'), JSON.stringify({ writableRoots: [join(gitDir, 'objects')] }))
    expect(() => loadRepoConfig(main, { home: tempDir(), gitCommonDir: gitDir })).toThrow(/writableRoots\[0\]: must not be inside the repo's \.git/)
  })

  // A root above the repo would make its hooks and git config writable from a Task (ticket 20).
  it('rejects a writable root that contains the Main checkout', () => {
    const parent = tempDir()
    const main = join(parent, 'app')
    mkdirSync(main)
    writeFileSync(join(main, '.ccscx.json'), JSON.stringify({ writableRoots: [parent] }))
    expect(() => loadRepoConfig(main, { home: tempDir(), gitCommonDir: join(main, '.git') })).toThrow(/writableRoots\[0\]: must not contain the Main checkout/)
  })

  it('rejects a writable root that contains a git dir living outside the Main checkout', () => {
    const main = tempDir()
    const parent = tempDir()
    writeFileSync(join(main, '.ccscx.json'), JSON.stringify({ writableRoots: [parent] }))
    expect(() => loadRepoConfig(main, { home: tempDir(), gitCommonDir: join(parent, 'app.git') })).toThrow(/writableRoots\[0\]: must not contain the repo's \.git/)
  })
})
