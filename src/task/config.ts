// The per-repo config `.ccscx.json` (spec §9.1, §9.2) and the model/reasoning precedence (§4.5).
// It is read from the Main checkout's working tree at `launch`, validated, and snapshotted into
// the Task (`doc.config`, `doc.options`); the Task never reads the file again. `limits` is the
// exception: ticket 12 reads it live.
import { readFileSync } from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'
import { CcscxError } from '../core/errors'
import { canonicalPath } from '../core/paths'
import type { TaskConfigSnapshot, TaskDoc } from '../registry/types'

export const CONFIG_FILE = '.ccscx.json'

export type TaskOptions = TaskDoc['options']

/** The effective `.ccscx.json`: every key, defaults filled in. */
export type RepoConfig = TaskConfigSnapshot & {
  defaults: TaskOptions
  limits: { maxActiveTurns: number }
}

export type LoadedRepoConfig = {
  /** Where the file is (or would be). */
  path: string
  found: boolean
  config: RepoConfig
  /** Unknown keys, as `launch` warnings. */
  warnings: string[]
}

export type ConfigContext = {
  /** The user's home, for `~` and the `$HOME` rule. */
  home: string
  /** The repo's git common dir. A writable root inside or above it is invalid. */
  gitCommonDir?: string
}

export const DEFAULT_REPO_CONFIG: RepoConfig = {
  sharedPaths: [],
  setup: { command: null, timeoutMinutes: 10 },
  commit: { timeoutMinutes: 10, hookFixAttempts: 2, fixUpEnvFailures: false },
  defaults: { network: false, model: null, reasoning: null },
  env: {},
  pathPrepend: [],
  shell: 'inherit',
  writableRoots: [],
  limits: { maxActiveTurns: 4 },
}

/** The Task snapshot of a config: everything but `defaults` (resolved into `options`) and `limits` (read live). */
export function taskSnapshot(config: RepoConfig): TaskConfigSnapshot {
  const { defaults: _d, limits: _l, ...snapshot } = structuredClone(config)
  return snapshot
}

export const DEFAULT_TASK_CONFIG: TaskConfigSnapshot = taskSnapshot(DEFAULT_REPO_CONFIG)

/**
 * Reads and validates `<mainCheckout>/.ccscx.json`. A missing file is all defaults. Malformed JSON
 * or a wrong value throws `config-invalid` naming the key path; an unknown key is a warning.
 */
export function loadRepoConfig(mainCheckout: string, ctx: ConfigContext): LoadedRepoConfig {
  const path = join(mainCheckout, CONFIG_FILE)
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { path, found: false, config: structuredClone(DEFAULT_REPO_CONFIG), warnings: [] }
    throw new CcscxError('config-invalid', `${CONFIG_FILE} can't be read: ${(e as Error).message}`)
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (e) {
    throw new CcscxError('config-invalid', `${CONFIG_FILE} is not valid JSON: ${(e as Error).message}`)
  }
  const v = new Validator(canonicalPath(mainCheckout), ctx)
  const config = v.config(raw)
  return { path, found: true, config, warnings: v.warnings }
}

type Obj = Record<string, unknown>

class Validator {
  warnings: string[] = []
  private home: string
  private gitDir: string | null

  constructor(
    private main: string,
    ctx: ConfigContext,
  ) {
    this.home = canonicalPath(ctx.home)
    this.gitDir = ctx.gitCommonDir ? canonicalPath(ctx.gitCommonDir) : null
  }

  config(raw: unknown): RepoConfig {
    const d = DEFAULT_REPO_CONFIG
    const o = this.object(raw, '', ['$schema', ...Object.keys(d)])
    if (o.$schema !== undefined && typeof o.$schema !== 'string') this.fail('$schema', 'expected a string')
    const setup = this.object(o.setup === undefined ? {} : o.setup, 'setup', Object.keys(d.setup))
    const commit = this.object(o.commit === undefined ? {} : o.commit, 'commit', Object.keys(d.commit))
    const defaults = this.object(o.defaults === undefined ? {} : o.defaults, 'defaults', Object.keys(d.defaults))
    const limits = this.object(o.limits === undefined ? {} : o.limits, 'limits', Object.keys(d.limits))
    return {
      sharedPaths: this.strings(o.sharedPaths, 'sharedPaths', d.sharedPaths).map((p, i) => this.sharedPath(p, `sharedPaths[${i}]`)),
      setup: {
        command: this.nullableString(setup.command, 'setup.command', d.setup.command),
        timeoutMinutes: this.positive(setup.timeoutMinutes, 'setup.timeoutMinutes', d.setup.timeoutMinutes),
      },
      commit: {
        timeoutMinutes: this.positive(commit.timeoutMinutes, 'commit.timeoutMinutes', d.commit.timeoutMinutes),
        hookFixAttempts: this.whole(commit.hookFixAttempts, 'commit.hookFixAttempts', d.commit.hookFixAttempts, 0),
        fixUpEnvFailures: this.boolean(commit.fixUpEnvFailures, 'commit.fixUpEnvFailures', d.commit.fixUpEnvFailures),
      },
      defaults: {
        network: this.boolean(defaults.network, 'defaults.network', d.defaults.network),
        model: this.nullableString(defaults.model, 'defaults.model', d.defaults.model),
        reasoning: this.nullableString(defaults.reasoning, 'defaults.reasoning', d.defaults.reasoning),
      },
      env: this.env(o.env),
      pathPrepend: this.strings(o.pathPrepend, 'pathPrepend', d.pathPrepend).map((p, i) => (p ? p : this.fail(`pathPrepend[${i}]`, 'must not be empty'))),
      shell: this.shell(o.shell),
      writableRoots: this.strings(o.writableRoots, 'writableRoots', d.writableRoots).map((r, i) => this.writableRoot(r, `writableRoots[${i}]`)),
      // 0 means the default: there is no "unlimited" (spec §8.1).
      limits: { maxActiveTurns: this.whole(limits.maxActiveTurns, 'limits.maxActiveTurns', d.limits.maxActiveTurns, 0) || d.limits.maxActiveTurns },
    }
  }

  private fail(path: string, message: string): never {
    throw new CcscxError('config-invalid', `${CONFIG_FILE}: ${path ? `${path}: ` : ''}${message}`)
  }

  private object(v: unknown, path: string, known: string[]): Obj {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) this.fail(path, 'expected an object')
    for (const k of Object.keys(v)) if (!known.includes(k)) this.warnings.push(`${CONFIG_FILE}: unknown key ${path ? `${path}.` : ''}${k} (ignored)`)
    return v as Obj
  }

  private strings(v: unknown, path: string, dflt: string[]): string[] {
    if (v === undefined) return [...dflt]
    if (!Array.isArray(v)) this.fail(path, 'expected an array of strings')
    return v.map((s, i) => (typeof s === 'string' ? s : this.fail(`${path}[${i}]`, 'expected a string')))
  }

  private nullableString(v: unknown, path: string, dflt: string | null): string | null {
    if (v === undefined) return dflt
    if (v !== null && typeof v !== 'string') this.fail(path, 'expected a string or null')
    return v === '' ? null : v
  }

  private boolean(v: unknown, path: string, dflt: boolean): boolean {
    if (v === undefined) return dflt
    if (typeof v !== 'boolean') this.fail(path, 'expected true or false')
    return v
  }

  private positive(v: unknown, path: string, dflt: number): number {
    if (v === undefined) return dflt
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) this.fail(path, 'expected a positive number')
    return v
  }

  private whole(v: unknown, path: string, dflt: number, min: number): number {
    if (v === undefined) return dflt
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min) this.fail(path, `expected a whole number ≥ ${min}`)
    return v
  }

  private env(v: unknown): Record<string, string> {
    if (v === undefined) return {}
    if (typeof v !== 'object' || v === null || Array.isArray(v)) this.fail('env', 'expected an object of strings')
    const out: Record<string, string> = {}
    for (const [k, s] of Object.entries(v)) {
      if (typeof s !== 'string') this.fail(`env.${k}`, 'expected a string')
      if (!k || k.includes('=')) this.fail(`env.${k}`, 'not a valid variable name')
      out[k] = s
    }
    return out
  }

  private shell(v: unknown): 'inherit' | 'login' {
    if (v === undefined) return DEFAULT_REPO_CONFIG.shell
    if (v !== 'inherit' && v !== 'login') this.fail('shell', 'expected "inherit" or "login"')
    return v
  }

  /** Spec §9.1: relative to the repo root, `*` and `**` only, no negation, no `..`, nothing in `.git`. */
  private sharedPath(p: string, path: string): string {
    if (!p) this.fail(path, 'must not be empty')
    if (isAbsolute(p) || p.startsWith('~')) this.fail(path, 'must be relative to the repo root')
    if (p.startsWith('!')) this.fail(path, 'negation is not supported')
    if (/[?[\]{}]/.test(p)) this.fail(path, 'only * and ** wildcards are supported')
    const parts = p.split('/').filter((s) => s !== '' && s !== '.')
    if (parts.includes('..')) this.fail(path, 'must not contain ..')
    if (parts.includes('.git')) this.fail(path, 'must not be inside .git')
    if (!parts.length) this.fail(path, 'must name a path below the repo root')
    return parts.join('/')
  }

  /** Spec §9.1: absolute or `~`; not inside the Main checkout or its `.git`, not `$HOME`, and not above either (ticket 20). Stored canonical. */
  private writableRoot(r: string, path: string): string {
    let abs: string
    if (r === '~' || r.startsWith('~/')) abs = join(this.home, r.slice(1))
    else if (isAbsolute(r)) abs = r
    else this.fail(path, 'must be absolute or start with ~')
    const c = canonicalPath(abs)
    if (within(c, this.main)) this.fail(path, `must not be inside the Main checkout (${this.main})`)
    if (this.gitDir && within(c, this.gitDir)) this.fail(path, `must not be inside the repo's .git (${this.gitDir})`)
    if (c === this.home) this.fail(path, 'must not be $HOME')
    // Above the repo, it would make the hooks and git config writable from a Task (ticket 20).
    if (within(this.main, c)) this.fail(path, `must not contain the Main checkout (${this.main})`)
    if (this.gitDir && within(this.gitDir, c)) this.fail(path, `must not contain the repo's .git (${this.gitDir})`)
    return c
  }
}

function within(p: string, dir: string): boolean {
  return p === dir || p.startsWith(dir.endsWith(sep) ? dir : dir + sep)
}

/** The model and reasoning the user set in `<home>/.codex/config.toml`. Nothing else is read from it (spec §4.5). */
export function userCodexDefaults(home: string): { model: string | null; reasoning: string | null } {
  let text: string
  try {
    text = readFileSync(join(home, '.codex', 'config.toml'), 'utf8')
  } catch {
    return { model: null, reasoning: null }
  }
  const top = topLevelStrings(text)
  return { model: top.get('model') || null, reasoning: top.get('model_reasoning_effort') || null }
}

/**
 * The top-level `key = "string"` pairs of a TOML document, up to its first table header. Not a
 * TOML parser: a value it can't read as a one-line basic or literal string is skipped.
 */
function topLevelStrings(text: string): Map<string, string> {
  const out = new Map<string, string>()
  let multiline: string | null = null
  for (const line of text.split(/\r?\n/)) {
    if (multiline) {
      if (line.includes(multiline)) multiline = null
      continue
    }
    const t = line.trim()
    if (t.startsWith('[')) break
    const m = /^("?)([A-Za-z0-9_-]+)\1\s*=\s*(.*)$/.exec(t)
    if (!m) continue
    const value = m[3]!
    const fence = value.startsWith('"""') ? '"""' : value.startsWith("'''") ? "'''" : null
    if (fence) {
      if (!value.slice(3).includes(fence)) multiline = fence
      continue
    }
    const s = tomlString(value)
    if (s !== null) out.set(m[2]!, s)
  }
  return out
}

function tomlString(v: string): string | null {
  let m = /^'([^']*)'\s*(#.*)?$/.exec(v)
  if (m) return m[1]!
  m = /^"((?:[^"\\]|\\.)*)"\s*(#.*)?$/.exec(v)
  if (!m) return null
  try {
    const json = m[1]!.replace(/\\U([0-9A-Fa-f]{8})/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    return JSON.parse(`"${json}"`) as string
  } catch {
    return null
  }
}

export type LaunchOverrides = { network?: boolean; model?: string | null; reasoning?: string | null }

/**
 * `options` for a new Task (spec §4.5, §9.2): network, model and reasoning each from the `launch`
 * params, else `.ccscx.json` `defaults`, else (model and reasoning) the user's Codex config, else
 * null, which leaves the pinned Codex's built-in default.
 */
export function resolveOptions(
  launch: LaunchOverrides,
  defaults: TaskOptions,
  user: { model: string | null; reasoning: string | null },
): TaskOptions {
  return {
    network: launch.network ?? defaults.network,
    model: launch.model || defaults.model || user.model || null,
    reasoning: launch.reasoning || defaults.reasoning || user.reasoning || null,
  }
}
