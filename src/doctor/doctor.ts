// `ccscx doctor` (spec §11 "`doctor` reports", §7.2, §12). It reports everything that needs a
// human decision and prints the exact commands; it never repairs. It is report-only: it never
// starts a Supervisor or an app-server, and changes no file and no git state. A Supervisor that is
// already running is asked (hello, then `doctor`) for what only it knows: its version, its cached
// preflight, and the app-server it is connected to.
//
// A check is `ok`, `warn` (exit 0), `fail` (exit 3), or `skip` (it can't be checked from here).
import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { findCodexBinary, readPidFile } from '../codex/app-server'
import { installedCodexPath, PINNED_CODEX, platformPackage } from '../codex/install'
import { checkStartupConfig } from '../codex/startup-config'
import { readUsage, usageHeader } from '../codex/usage'
import { CcscxError } from '../core/errors'
import { type CcscxPaths, canonicalPath, ccscxPaths, registryDir, resolveHome, userHome } from '../core/paths'
import { type Repo, resolveRepo } from '../core/repo'
import { compareSemver } from '../core/semver'
import { resolveTimings } from '../core/timings'
import { inboundWarning, settingsLocations } from '../mcp/cross-session-inbound'
import { CURRENT_SCHEMA_VERSION } from '../registry/migrate'
import { type ListEntry, Registry } from '../registry/store'
import { connectSupervisor, type SupervisorClient } from '../supervisor/client'
import { CRASH_LOOP_EXITS, readCrashes } from '../supervisor/crashes'
import { isHolderLive, type LockInfo, processStartTime } from '../supervisor/lock'
import { type HelloResult, PROTOCOL_VERSION } from '../supervisor/protocol'
import { DEFAULT_REPO_CONFIG, loadRepoConfig, type RepoConfig } from '../task/config'
import { mergedEnv } from '../task/env'
import { ignoredDependencyWarnings } from '../task/ignored-dependencies'
import { unshareTempPrefix } from '../task/shared-paths'
import type { DoctorFacts } from '../task/service'
import { VERSION } from '../version'

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skip'

export type Check = { check: string; status: CheckStatus; text: string; commands?: string[] }

export type DoctorReport = {
  /** False when any check failed (exit 3). */
  ok: boolean
  version: string
  protocolVersion: number
  /** The Main checkout, or null outside a repo. */
  repo: string | null
  /** The Codex usage header (spec §8.3), when known. */
  usage?: string
  checks: Check[]
  /** The effective `.ccscx.json`, defaults filled in, when it is valid. */
  config?: RepoConfig
  /** The PATH setup, hooks and Codex's commands get (spec §9.3). */
  taskPath: string
  /** `shell: login` runs setup and hooks through `$SHELL -lc`, whose profile can change that PATH. */
  loginShell: boolean
}

export type DoctorOptions = { cwd: string; env: NodeJS.ProcessEnv; now?: number }

/** What a running Supervisor told us, or null when none runs (or it can't be asked). */
type SupervisorView = { lock: LockInfo; hello: HelloResult | null; facts: DoctorFacts | null } | null

export async function runDoctor(o: DoctorOptions): Promise<DoctorReport> {
  const { env } = o
  const now = o.now ?? Date.now()
  const homeInfo = resolveHome(env)
  const home = homeInfo.home
  const userDir = userHome(env)
  const checks: Check[] = []
  const add = (check: string, status: CheckStatus, text: string, commands?: string[]) =>
    checks.push({ check, status, text, ...(commands?.length ? { commands } : {}) })

  // 1. Inside a git repo. Everything repo-level below needs one; the rest still runs.
  let repo: Repo | null = null
  let main: string | null = null
  try {
    repo = await resolveRepo(o.cwd, env)
    main = await mainCheckout(repo, env)
    add('git repo', 'ok', main)
  } catch (e) {
    add('git repo', 'fail', e instanceof CcscxError ? e.message : String(e), ['cd into a git repo, or pass -C <path>'])
  }
  const paths = ccscxPaths(home, repo?.hash ?? '')
  const supervisor = repo ? await askSupervisor(repo, paths, env) : null
  const facts = supervisor?.facts ?? null

  // 2 to 6: the preflight checks, without the writes preflight makes (it links auth.json).
  const bin = codexChecks({ env, home, paths, userHome: userDir, facts, add })
  if (bin === undefined) add('codex version and config', 'skip', 'no usable Codex binary')
  else await versionCheck({ bin, env, home, paths, add })
  loginCheck({ bin: bin ?? null, home, paths, userHome: userDir, facts, add })
  homeCheck({ paths, facts, add })
  inboxCheck(env, add)
  const inbound = inboundWarning(settingsLocations(env, o.cwd, main ?? o.cwd))
  add('crossSessionInbound', inbound ? 'fail' : 'ok', inbound ?? 'no blocking file setting')
  agentsSkillsCheck(userDir, add)

  if (repo) {
    supervisorCheck(supervisor, paths, add)
    crashLoopCheck(paths, env, now, add)
    appServerCheck(paths, supervisor, add)
  }
  pathChecks({ env, home, paths, add })

  let config: RepoConfig | undefined
  if (repo && main) {
    try {
      const loaded = loadRepoConfig(main, { home: userDir, gitCommonDir: repo.identity })
      add('repo config', 'ok', loaded.found ? loaded.path : `no ${loaded.path}, so the defaults apply`)
      for (const w of loaded.warnings) add('repo config', 'warn', w, [`$EDITOR ${sh(loaded.path)}`])
      config = loaded.config
    } catch (e) {
      if (!(e instanceof CcscxError)) throw e
      add('repo config', 'fail', `${e.message}; launch refuses it (config-invalid)`, [`$EDITOR ${sh(join(main, '.ccscx.json'))}`])
    }
  }
  const effective = config ?? DEFAULT_REPO_CONFIG
  if (main && config) {
    const subpath = o.cwd === main ? '' : (await git(['rev-parse', '--show-prefix'], o.cwd, env))?.trimEnd() ?? ''
    for (const warning of await ignoredDependencyWarnings(main, subpath, config.sharedPaths, env)) add('ignored dependencies', 'warn', warning)
  }
  const taskEnv = mergedEnv(env, effective, main ?? undefined)
  await toolChecks(taskEnv, main ?? o.cwd, add)

  if (repo && main) {
    const registry = new Registry(registryDir(repo.identity, homeInfo))
    const entries = registryChecks(registry, add)
    if (entries) {
      recoveryChecks(entries, add)
      await worktreeChecks({ entries, registry, main, paths, env, supervisorRunning: !!supervisor, add })
    }
  }

  const usage = repo ? usageHeader(readUsage(paths.usage), now) : null
  return {
    ok: !checks.some((c) => c.status === 'fail'),
    version: VERSION,
    protocolVersion: PROTOCOL_VERSION,
    repo: main,
    ...(usage ? { usage } : {}),
    checks,
    ...(config ? { config } : {}),
    taskPath: taskEnv.PATH ?? '',
    loginShell: effective.shell === 'login',
  }
}

type Add = (check: string, status: CheckStatus, text: string, commands?: string[]) => void

/** A shell word: quoted only when it has to be. */
export function sh(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

async function mainCheckout(repo: Repo, env: NodeJS.ProcessEnv): Promise<string> {
  const out = await git(['worktree', 'list', '--porcelain'], repo.identity, env)
  const first = out?.split('\n').find((l) => l.startsWith('worktree '))
  if (!first) throw new CcscxError('not-a-repo', `the repo at ${repo.identity} has no main checkout`)
  return canonicalPath(first.slice('worktree '.length))
}

/** git without optional locks (so it never rewrites the index); null when it fails. */
function git(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise((ok) => {
    execFile('git', ['--no-optional-locks', ...args], { cwd, env, encoding: 'utf8' }, (err, stdout) => ok(err ? null : stdout))
  })
}

// ---- preflight (spec §7.2) ----

/** Check 2. Returns the binary, null when it isn't installed yet, or undefined when it can't be used. */
function codexChecks(o: { env: NodeJS.ProcessEnv; home: string; paths: CcscxPaths; userHome: string; facts: DoctorFacts | null; add: Add }): string | null | undefined {
  const v = PINNED_CODEX.version
  let bin: string | null
  try {
    bin = findCodexBinary(o.env, o.home, v)
  } catch (e) {
    o.add('codex binary', 'fail', `${(e as Error).message} (codex-not-installed)`, ['unset CCSCX_CODEX_PATH'])
    return undefined
  }
  if (bin) {
    o.add('codex binary', 'ok', `${bin} (${o.env.CCSCX_CODEX_PATH ? 'CCSCX_CODEX_PATH' : 'installed'})`)
    return bin
  }
  if (platformPackage(PINNED_CODEX)) {
    o.add('codex binary', 'ok', `not installed yet; the first launch installs Codex ${v} at ${installedCodexPath(o.home, v)}`)
    return null
  }
  o.add(
    'codex binary',
    'fail',
    `Codex ${v} is not installed and ccscx has no package for ${process.platform}-${process.arch} (macOS arm64 and x64 only): set CCSCX_CODEX_PATH to a Codex ${v} binary (codex-not-installed)`,
  )
  return undefined
}

/** Check 3: `<bin> app-server --print-startup-config` under the ccscx Codex home. */
async function versionCheck(o: { bin: string | null; env: NodeJS.ProcessEnv; home: string; paths: CcscxPaths; add: Add }): Promise<void> {
  const v = PINNED_CODEX.version
  if (!o.bin) {
    o.add('codex version and config', 'skip', 'Codex is not installed yet; the first launch checks it')
    return
  }
  // Codex writes under its CODEX_HOME as it starts (its arg0 temp dir, logs), and doctor writes
  // nothing there: it runs against a temp home outside $CCSCX_HOME holding a copy of the ccscx
  // Codex home's config files, or nothing when that home doesn't exist yet. Removed afterwards.
  const homeExists = existsSync(o.paths.codexHome)
  const codexHome = mkdtempSync(join(tmpdir(), 'ccscx-doctor-'))
  try {
    if (homeExists) copyConfigFiles(o.paths.codexHome, codexHome)
    await checkStartupConfig({ bin: o.bin, codexHome, env: o.env, version: v, shownHome: o.paths.codexHome })
    o.add(
      'codex version and config',
      'ok',
      homeExists ? `Codex ${v} under ${o.paths.codexHome}` : `Codex ${v}; the ccscx Codex home ${o.paths.codexHome} doesn't exist yet (the first launch creates it)`,
    )
  } catch (e) {
    if (!(e instanceof CcscxError)) throw e
    const override = !!o.env.CCSCX_CODEX_PATH
    if (e.code === 'codex-config-invalid') {
      o.add('codex version and config', 'fail', `${e.message} (codex-config-invalid)`, [
        `$EDITOR ${sh(join(o.paths.codexHome, 'config.toml'))}`,
        `CODEX_HOME=${sh(o.paths.codexHome)} ${sh(o.bin)} app-server --print-startup-config`,
      ])
    } else if (override) {
      o.add('codex version and config', 'fail', `${e.message}: point CCSCX_CODEX_PATH at Codex ${v}, or unset it (codex-version-mismatch)`, ['unset CCSCX_CODEX_PATH'])
    } else {
      o.add('codex version and config', 'fail', `${e.message}: remove it, and the next launch installs Codex ${v} again (codex-version-mismatch)`, [
        `rm -rf ${sh(join(o.home, 'codex', v))}`,
      ])
    }
  } finally {
    rmSync(codexHome, { recursive: true, force: true })
  }
}

/** The `*.toml` files at the top of a Codex home (`config.toml` and the like), read and written as copies. */
function copyConfigFiles(from: string, to: string): void {
  for (const name of readdirSync(from)) {
    if (!name.endsWith('.toml')) continue
    try {
      if (statSync(join(from, name)).isFile()) writeFileSync(join(to, name), readFileSync(join(from, name)))
    } catch {
      // unreadable: Codex would fail on it too, and says so
    }
  }
}

/** Check 4, by file (preflight's `account/read` needs an app-server; a running Supervisor's cached pass counts). */
function loginCheck(o: { bin: string | null; home: string; paths: CcscxPaths; userHome: string; facts: DoctorFacts | null; add: Add }): void {
  const homeAuth = join(o.paths.codexHome, 'auth.json')
  const userAuth = join(o.userHome, '.codex', 'auth.json')
  const command = `CODEX_HOME=${sh(o.paths.codexHome)} ${sh(o.bin ?? installedCodexPath(o.home, PINNED_CODEX.version))} login`
  let st: ReturnType<typeof lstatSync> | null = null
  try {
    st = lstatSync(homeAuth)
  } catch {
    // none
  }
  if (st && !st.isSymbolicLink()) return o.add('codex login', 'ok', `${homeAuth} (a login made under the ccscx Codex home)`)
  if (st?.isSymbolicLink() && existsSync(homeAuth)) return o.add('codex login', 'ok', `${homeAuth} links to ${readlinkSync(homeAuth)}`)
  if (existsSync(userAuth)) return o.add('codex login', 'ok', `${userAuth}; the next launch links it into the ccscx Codex home`)
  if (o.facts?.preflightPassed) return o.add('codex login', 'ok', 'no auth.json, but the Supervisor’s account/read found a login (keyring credentials)')
  if (o.bin) {
    return o.add(
      'codex login',
      'warn',
      `no auth.json in ${o.paths.codexHome} or ${join(o.userHome, '.codex')}; launch fails with codex-not-logged-in unless Codex has keyring credentials for the ccscx Codex home`,
      [command],
    )
  }
  o.add('codex login', 'fail', `Codex is not logged in for ccscx: no auth.json in ${o.paths.codexHome} or ${join(o.userHome, '.codex')} (codex-not-logged-in)`, [
    command,
    `CODEX_HOME=${sh(o.paths.codexHome)} codex login`,
  ])
}

/** Check 5: only an app-server that is up can say which home it runs under. */
function homeCheck(o: { paths: CcscxPaths; facts: DoctorFacts | null; add: Add }): void {
  const server = o.facts?.appServer
  if (!server) return o.add('codex home', 'skip', 'no app-server is up; launch checks it')
  let want = o.paths.codexHome
  try {
    want = realpathSync(want)
  } catch {
    // compare with the path as it is
  }
  if (server.codexHome === want) return o.add('codex home', 'ok', `the app-server runs under ${want}`)
  const pid = readPidFile(o.paths.appServerPid)
  o.add(
    'codex home',
    'fail',
    `the app-server on ${o.paths.appServerSock} runs under CODEX_HOME=${server.codexHome}, not the ccscx Codex home ${want} (codex-home-mismatch)`,
    pid ? [`kill -TERM -${pid.pid}`] : [],
  )
}

/** Check 6, for the environment doctor runs in. */
function inboxCheck(env: NodeJS.ProcessEnv, add: Add): void {
  const sock = env.CLAUDE_CODE_MESSAGING_SOCKET
  if (!sock) return add('inbox socket', 'skip', 'CLAUDE_CODE_MESSAGING_SOCKET is not set here (Claude Code sets it for its sessions)')
  if (existsSync(sock)) return add('inbox socket', 'ok', sock)
  add('inbox socket', 'warn', `${sock} is missing: [ccscx] pushes cannot reach this session, so use wait(task) to hear back`)
}

/** Spec §4.2: `~/.agents/skills` is keyed off HOME, so it can't be kept out of Tasks. */
function agentsSkillsCheck(userHome: string, add: Add): void {
  const dir = join(userHome, '.agents', 'skills')
  let names: string[] = []
  try {
    names = readdirSync(dir).sort()
  } catch {
    // none
  }
  if (!names.length) return add('~/.agents/skills', 'ok', 'empty, so nothing leaks into Tasks')
  add('~/.agents/skills', 'warn', `${dir} holds ${plural(names.length, 'entry', 'entries')} (${names.join(', ')}) that Codex loads inside every Task, through HOME`, [
    `ls -la ${sh(dir)}`,
  ])
}

// ---- Supervisor, crash loop, app-server ----

function readLock(path: string): LockInfo | null {
  try {
    const v = JSON.parse(readFileSync(path, 'utf8')) as LockInfo
    return typeof v?.pid === 'number' ? v : null
  } catch {
    return null
  }
}

/**
 * The running Supervisor, asked without changing it: no spawn, no respawn, and a hello that never
 * claims a newer version than its own (a newer client makes an idle Supervisor restart, spec §2.3).
 */
async function askSupervisor(repo: Repo, paths: CcscxPaths, env: NodeJS.ProcessEnv): Promise<SupervisorView> {
  const lock = readLock(paths.supervisorLock)
  if (!lock || !isHolderLive(lock)) return null
  let client: SupervisorClient | null = null
  try {
    client = await connectSupervisor({
      repo,
      env,
      ownerId: null,
      respawn: false,
      version: typeof lock.version === 'string' && compareSemver(VERSION, lock.version) > 0 ? lock.version : VERSION,
      spawnSupervisor: () => {
        throw new CcscxError('no-supervisor', 'doctor never starts a Supervisor')
      },
    })
    const hello = client.hello
    const facts = hello.protocolVersion === PROTOCOL_VERSION ? await client.request<DoctorFacts>('doctor').catch(() => null) : null
    return { lock, hello, facts }
  } catch {
    return { lock, hello: null, facts: null }
  } finally {
    await client?.close().catch(() => {})
  }
}

function supervisorCheck(s: SupervisorView, paths: CcscxPaths, add: Add): void {
  if (!s) return add('supervisor', 'ok', 'not running (the first call that needs it starts it)')
  const { lock, hello } = s
  if (!hello) {
    return add('supervisor', 'fail', `pid ${lock.pid} holds ${paths.supervisorLock} but nothing answers on ${paths.supervisorSock}`, [`kill ${lock.pid}`])
  }
  const them = `pid ${hello.pid}, ccscx ${hello.version} (protocol ${hello.protocolVersion})`
  if (hello.protocolVersion === PROTOCOL_VERSION) {
    return add('supervisor', 'ok', hello.version === VERSION ? them : `${them}; this CLI is ccscx ${VERSION}, same protocol`)
  }
  const mismatch = `${them}, but this CLI is ccscx ${VERSION} (protocol ${PROTOCOL_VERSION}), so clients refuse every action`
  const order = compareSemver(hello.version, VERSION)
  if (order > 0) return add('supervisor', 'fail', `${mismatch}: update the ccscx plugin and restart Claude Code`)
  // Same semver: nothing restarts it on its own (a dev build). It exits cleanly on SIGTERM.
  if (order === 0) return add('supervisor', 'fail', `${mismatch}: stop it, and the next call starts a matching one`, [`kill ${hello.pid}`])
  if (hello.activeTurns > 0) {
    return add('supervisor', 'fail', `${mismatch}: ${plural(hello.activeTurns, 'Turn')} still running on ccscx ${hello.version}; it restarts once they end`)
  }
  add('supervisor', 'warn', `${mismatch}: no Turn is active, so the next call restarts it`)
}

function crashLoopCheck(paths: CcscxPaths, env: NodeJS.ProcessEnv, now: number, add: Add): void {
  const windowMs = resolveTimings(env).crashLoopWindowMs
  const crashes = readCrashes(paths, now, windowMs)
  const minutes = Math.round(windowMs / 60_000)
  if (crashes.length >= CRASH_LOOP_EXITS) {
    return add(
      'crash loop',
      'fail',
      `the Supervisor exited uncleanly ${crashes.length} times in ${minutes} min, so clients no longer restart it on their own (supervisor-crash-loop); see ${join(paths.logsDir, 'supervisor.log')}. The next explicit call still tries`,
      ['ccscx logs --level warn'],
    )
  }
  add('crash loop', 'ok', crashes.length ? `${plural(crashes.length, 'unclean exit')} in the last ${minutes} min (${CRASH_LOOP_EXITS} make a loop)` : 'none')
}

function appServerCheck(paths: CcscxPaths, s: SupervisorView, add: Add): void {
  const server = s?.facts?.appServer
  const pid = readPidFile(paths.appServerPid)
  const start = pid ? processStartTime(pid.pid) : null
  const live = !!pid && start !== null && start === pid.processStartTime
  if (live && !s) {
    return add('app-server', 'warn', `pid ${pid.pid} runs with no Supervisor (an orphan); the next Supervisor adopts it and stops it on its idle exit`, [
      `kill -TERM -${pid.pid}`,
    ])
  }
  if (server) return add('app-server', 'ok', `Codex ${server.version ?? '(unknown version)'}, connected to the Supervisor${live ? ` (pid ${pid!.pid})` : ''}`)
  if (live) return add('app-server', 'ok', `pid ${pid!.pid}, the Supervisor's`)
  add('app-server', 'ok', 'none running')
}

// ---- PATH, shim, node and git ----

function pathChecks(o: { env: NodeJS.ProcessEnv; home: string; paths: CcscxPaths; add: Add }): void {
  const binDir = join(o.home, 'bin')
  const onPath = (o.env.PATH ?? '').split(':').some((p) => p && isAbsolute(p) && canonicalPath(p) === binDir)
  if (onPath) o.add('ccscx on PATH', 'ok', binDir)
  else o.add('ccscx on PATH', 'warn', `${binDir} is not on PATH, so the CLI needs its full path, ${o.paths.shim}`, [`export PATH="${binDir}:$PATH"`])

  let text: string
  try {
    text = readFileSync(o.paths.shim, 'utf8')
  } catch {
    return o.add('shim', 'warn', `no ${o.paths.shim} yet: the ccscx MCP server writes it, so open Claude Code once (or run node <plugin>/dist/ccscx.js)`)
  }
  const field = (name: string) => text.split('\n').find((l) => l.startsWith(`# ${name}=`))?.slice(name.length + 3) ?? null
  const version = text.split('\n').find((l) => l.startsWith('# ccscx-shim version='))?.slice('# ccscx-shim version='.length) ?? '?'
  const bundle = field('bundle')
  const node = field('node')
  const reopen = 'open Claude Code once: its ccscx MCP server rewrites the shim'
  if (!bundle || !existsSync(bundle)) return o.add('shim', 'fail', `${o.paths.shim} runs ${bundle ?? '(no bundle recorded)'}, which is gone; ${reopen}`)
  if (!node || !existsSync(node)) return o.add('shim', 'fail', `${o.paths.shim} runs node ${node ?? '(none recorded)'}, which is gone; ${reopen}`)
  o.add('shim', 'ok', `${o.paths.shim} runs ${bundle} (ccscx ${version}) with ${node}`)
}

/** The first executable `name` on `path` (absolute entries only). */
function which(name: string, path: string): string | null {
  for (const dir of path.split(':')) {
    if (!dir || !isAbsolute(dir)) continue
    const p = join(dir, name)
    try {
      if (statSync(p).isFile()) {
        accessSync(p, constants.X_OK)
        return p
      }
    } catch {
      // not here
    }
  }
  return null
}

function versionOf(bin: string, cwd: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise((ok) => {
    execFile(bin, ['--version'], { cwd, env, encoding: 'utf8', timeout: 10_000 }, (err, stdout) => ok(err ? null : stdout.trim().split('\n')[0] || null))
  })
}

async function toolChecks(taskEnv: NodeJS.ProcessEnv, cwd: string, add: Add): Promise<void> {
  const path = taskEnv.PATH ?? ''
  for (const [name, missing] of [
    ['node', 'warn'],
    ['git', 'fail'],
  ] as const) {
    const bin = which(name, path)
    if (!bin) {
      add(name, missing, `not on the task PATH, so setup commands and hooks${name === 'git' ? ', and ccscx’s own commits,' : ''} that need it fail`, [
        `add its directory to pathPrepend in .ccscx.json`,
      ])
      continue
    }
    const v = await versionOf(bin, existsSync(cwd) ? cwd : '/', taskEnv)
    add(name, 'ok', v ? `${bin} (${v})` : `${bin} (it doesn't answer --version)`)
  }
}

// ---- Registry, recovery errors, Worktrees ----

function registryChecks(registry: Registry, add: Add): ListEntry[] | null {
  let entries: ListEntry[]
  try {
    entries = registry.list()
  } catch (e) {
    add('registry', 'fail', `${registry.tasksDir} can't be read: ${(e as Error).message}`, [`ls -ld ${sh(registry.tasksDir)}`])
    return null
  }
  let problems = 0
  for (const e of entries) {
    const file = join(registry.tasksDir, `${e.id}.json`)
    if (e.state === 'unreadable') {
      problems++
      add('registry', 'fail', `${file} is unreadable (${e.error}); set it aside to drop the record (its branch and Worktree stay)`, [`mv ${sh(file)} ${sh(`${file}.unreadable`)}`])
    } else if (e.state === 'too-new') {
      problems++
      add(
        'registry',
        'fail',
        `${file} has schemaVersion ${e.schemaVersion}, newer than ccscx ${VERSION} understands (up to ${CURRENT_SCHEMA_VERSION}): update the ccscx plugin and restart Claude Code`,
      )
    }
  }
  if (!problems) add('registry', 'ok', entries.length ? `${plural(entries.length, 'Task')} in ${registry.dir}` : `no Tasks yet (${registry.dir})`)
  return entries
}

function recoveryChecks(entries: ListEntry[], add: Add): void {
  const failed = entries.flatMap((e) => (e.state === 'ok' && e.doc.recoveryError ? [e.doc] : []))
  if (!failed.length) return add('recovery errors', 'ok', 'none')
  for (const doc of failed) {
    add('recovery error', 'warn', `${doc.id}: ${doc.recoveryError}`, [`ccscx show ${doc.id}`, `ccscx logs ${doc.id} --level warn`])
  }
}

/** The gitdir a Worktree's `.git` file points to, or null when it has none. */
function gitdirOf(worktree: string): string | null {
  try {
    const m = /^gitdir: (.+)$/m.exec(readFileSync(join(worktree, '.git'), 'utf8'))
    return m ? resolve(worktree, m[1]!.trim()) : null
  } catch {
    return null
  }
}

async function worktreeChecks(o: {
  entries: ListEntry[]
  registry: Registry
  main: string
  paths: CcscxPaths
  env: NodeJS.ProcessEnv
  supervisorRunning: boolean
  add: Add
}): Promise<void> {
  const { add, main } = o
  const gitC = `git -C ${sh(main)}`
  let problems = 0
  let count = 0
  const claimed = new Set<string>()
  for (const e of o.entries) {
    if (e.state !== 'ok') {
      claimed.add(join(o.paths.worktreesDir, e.id)) // its record can't be read, but it is one
      continue
    }
    const doc = e.doc
    if (doc.status === 'cleaned-up') continue
    const path = doc.worktree.path
    claimed.add(canonicalPath(path))
    if (!existsSync(path)) {
      // A `starting` Task's Worktree may not be made yet.
      if (doc.status === 'starting' && o.supervisorRunning) continue
      problems++
      add(
        'worktree record without a directory',
        'warn',
        `${doc.id}: ${path} is gone (worktree-missing); its work stays on ${doc.worktree.branch}, which a new Task can take as its base`,
        [`ccscx cleanup ${doc.id}`, `ccscx launch --title <t> --base ${doc.worktree.branch} <text>`],
      )
      continue
    }
    count++
    const gitdir = gitdirOf(path)
    if (!gitdir || !existsSync(join(gitdir, 'HEAD'))) {
      problems++
      add(
        'worktree git link',
        'fail',
        `${doc.id}: ${join(path, '.git')} points to ${gitdir ?? '(nothing)'}, which is gone (did the repo move?)`,
        [`${gitC} worktree repair ${sh(path)}`],
      )
    }
  }

  let names: string[] = []
  try {
    names = readdirSync(o.paths.worktreesDir).sort()
  } catch {
    // no Worktrees yet
  }
  const known = new Set(
    (await git(['worktree', 'list', '--porcelain'], main, o.env))
      ?.split('\n')
      .filter((l) => l.startsWith('worktree '))
      .map((l) => canonicalPath(l.slice('worktree '.length))) ?? [],
  )
  for (const name of names) {
    const path = join(o.paths.worktreesDir, name)
    if (name.startsWith(unshareTempPrefix())) {
      problems++
      add('unshare temp clone', 'warn', `${path} is left over from an unshare cut short`, [`rm -rf ${sh(path)}`])
      continue
    }
    if (claimed.has(canonicalPath(path))) continue
    problems++
    add(
      'worktree without a record',
      'warn',
      `${path} belongs to no Task in the Registry`,
      known.has(canonicalPath(path)) ? [`${gitC} worktree unlock ${sh(path)}`, `${gitC} worktree remove ${sh(path)}`] : [`rm -rf ${sh(path)}`],
    )
  }
  if (!problems) add('worktrees', 'ok', count ? `${count}, each with its record and intact git links` : 'none')
}

// ---- rendering ----

const LABEL: Record<CheckStatus, string> = { ok: 'ok', warn: 'warn', fail: 'FAIL', skip: 'skip' }

export function doctorText(r: DoctorReport): string {
  const out = [`ccscx doctor · ccscx ${r.version} (protocol ${r.protocolVersion})`]
  if (r.usage) out.push(r.usage)
  out.push('')
  for (const c of r.checks) {
    out.push(`${LABEL[c.status].padEnd(5)} ${c.check}: ${c.text}`)
    for (const cmd of c.commands ?? []) out.push(`      → ${cmd}`)
  }
  out.push('')
  if (r.config) {
    out.push('effective config:')
    for (const line of JSON.stringify(r.config, null, 2).split('\n')) out.push(`  ${line}`)
  }
  out.push(`task PATH: ${r.taskPath}${r.loginShell ? ' (setup and hooks run through $SHELL -lc, whose profile can change it)' : ''}`)
  out.push('')
  const failed = r.checks.filter((c) => c.status === 'fail').length
  const warned = r.checks.filter((c) => c.status === 'warn').length
  const parts = [...(failed ? [`${plural(failed, 'check')} failed`] : []), ...(warned ? [plural(warned, 'warning')] : [])]
  out.push(parts.length ? parts.join(', ') : 'all checks passed')
  return `${out.join('\n')}\n`
}
