// The Task service: the Supervisor's Task logic (spec §3, §4.3, §4.4, §5.1, §5.4). It owns the
// live Tasks in memory, is the only writer of their Registry documents, and drives Codex through
// the AppServerHost. Request methods: `launch` and `status`.
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, normalize } from 'node:path'
import { type AdoptedStopper, AppServerHost, type AppServerLauncher, versionFromUserAgent } from '../codex/app-server'
import type { CodexPin } from '../codex/install'
import { CodexPreflight } from '../codex/preflight'
import type { CodexConnection } from '../codex/adapter'
import type {
  ClientParams,
  DynamicToolCallResponse,
  ServerNotification,
  ServerRequestParams,
  ThreadItem,
  Turn as CodexTurn,
  TurnError,
} from '../codex/protocol'
import type { Clock, Timer } from '../core/clock'
import { CcscxError } from '../core/errors'
import type { Logger } from '../core/log'
import { canonicalPath } from '../core/paths'
import { resolveRepo } from '../core/repo'
import { DEFAULT_TIMINGS, type Timings } from '../core/timings'
import { ACTIVE_TURN_STATUSES, type FailureStage, type TaskDoc, type Turn, type TurnKind } from '../registry/types'
import type { Connection, Supervisor } from '../supervisor/supervisor'
import { installPushes } from '../push/supervisor'
import { codexCommitMessage, commitWorktree, filesTouched, type OutcomeLabel } from './commit'
import { DEFAULT_TASK_CONFIG, type LaunchOverrides, loadRepoConfig, resolveOptions, taskSnapshot, userCodexDefaults } from './config'
import { mergedEnv } from './env'
import { runGit, tryGit } from './git'
import { newTaskId } from './ids'
import { applyNotification, newProgress, type ProgressState } from './progress'
import { runSetup } from './setup'
import { detectUnshared, expandSharedPaths, linkSharedPaths, type SharedPathPlan, type ToolAnswer, unshare } from './shared-paths'
import { DYNAMIC_TOOLS, firstTurnText, textInput } from './prompt'
import { type CatchUp, catchUp, requireOwner, turnLine, undelivered } from './ownership'
import { type TaskListFacts, type TaskStatusFacts, taskList, taskStatus, unknownTask } from './status'
import type { CatchUpTask } from '../push/render'
import { sendToOwnerId } from '../push/supervisor'

export type TaskServiceOptions = {
  /** The environment the Supervisor inherited from the client that spawned it (spec §9.3). */
  env: NodeJS.ProcessEnv
  clock: Clock
  log: Logger
  timings?: Timings
  /** Starts the app-server. Default: spawn the pinned binary. */
  launcher?: AppServerLauncher
  /** The Codex to install on demand. Default: the pin this bundle was built with. */
  codexPin?: CodexPin
  /** Stops an adopted old-version app-server once it has drained. Default: by its app-server.pid. */
  stopAdopted?: AdoptedStopper
}

export type LaunchParams = {
  title: string
  prompt: string
  /** A commit-ish to branch from. Default: HEAD of `checkout`. */
  base?: string
  /** A subpath of the Worktree for the thread's cwd (monorepos). */
  cwd?: string
  /** These three override `.ccscx.json` `defaults` (spec §4.5, §9.2). Nothing else can be overridden per Task. */
  network?: boolean
  model?: string | null
  reasoning?: string | null
  /** The caller's checkout (any worktree of the repo). Default: the Main checkout. */
  checkout?: string
  /**
   * The MCP server's inbox socket (`CLAUDE_CODE_MESSAGING_SOCKET`), null when it has none. Preflight
   * warns when it is missing (spec §7.2 check 6). Left out by the CLI, which has no inbox.
   */
  inboxSocket?: string | null
}

export type LaunchResult = {
  task: string
  status: 'starting'
  branch: string
  base: string
  worktree: string
  warnings?: string[]
  note: string
}

/** `verbose` adds the Task's snapshot (`options`, `config`; spec §9.2). */
export type StatusParams = { task?: string; verbose?: boolean }

/** `task` is a Task id or a Codex session ID. */
export type AttachParams = { task?: string }

export type SendParams = { task?: string; prompt?: string }

export type SendResult = { started: true; turn: number }

/** A Task this Supervisor is working on. `doc` is the source of truth; the Registry copy follows it. */
type Live = {
  doc: TaskDoc
  /** The canonical thread cwd: the Worktree root or its `cwd` subpath. */
  threadCwd: string
  turn: LiveTurn | null
  progressTimer: Timer | null
  lastProgressWrite: number
  /** The thread's latest token total, so each Turn's Progress counts its own tokens. */
  threadTokens: number
}

type LiveTurn = {
  record: Turn
  /** Every item Codex completed in this Turn, in order. */
  items: ThreadItem[]
  /** The last `error{willRetry: false}`, for the failure cause. */
  lastError: TurnError | null
  progress: ProgressState
  ended: boolean
}

/** A Turn that just ended, as the end-of-Turn pipeline hands it to listeners (ticket 05's `finished` push). */
export type TurnEndedEvent = { task: TaskDoc; turn: Turn }

const MAX_ID_TRIES = 20
const DIRTY_PATHS_SHOWN = 5

export function installTaskService(sup: Supervisor, o: TaskServiceOptions): TaskService {
  const svc = new TaskService(sup, o)
  sup.handle('launch', (p, conn) => svc.launch(p as LaunchParams, conn))
  sup.handle('status', (p, conn) => svc.status((p ?? {}) as StatusParams, conn))
  sup.handle('attach', (p, conn) => svc.attach((p ?? {}) as AttachParams, conn))
  sup.handle('send', (p, conn) => svc.send((p ?? {}) as SendParams, conn))
  installPushes(sup, svc, o.log)
  return svc
}

export class TaskService {
  readonly appServer: AppServerHost
  readonly preflight: CodexPreflight
  private live = new Map<string, Live>()
  private byThread = new Map<string, Live>()
  private timings: Timings
  private closing = false

  constructor(
    private sup: Supervisor,
    private o: TaskServiceOptions,
  ) {
    this.timings = o.timings ?? DEFAULT_TIMINGS
    this.appServer = new AppServerHost({
      paths: sup.paths,
      env: o.env,
      clock: o.clock,
      timings: this.timings,
      log: o.log,
      launcher: o.launcher,
      binary: () => {
        const bin = this.preflight.binary()
        if (!bin) throw new CcscxError('codex-not-installed', `Codex ${this.preflight.pin.version} is not installed`)
        return bin
      },
      stopAdopted: o.stopAdopted,
      activeTurns: () => sup.registry.list().filter((e) => e.state === 'ok' && ACTIVE_TURN_STATUSES.includes(e.doc.status)).length,
    })
    this.appServer.onConnect((conn) => this.subscribe(conn))
    this.preflight = new CodexPreflight({ paths: sup.paths, env: o.env, host: this.appServer, clock: o.clock, log: o.log, pin: o.codexPin })
  }

  /** Stops timers and the Codex connection. With `stopAppServer`, also stops a server it started. */
  async close(opts: { stopAppServer?: boolean } = {}): Promise<void> {
    this.closing = true
    for (const l of this.live.values()) if (l.progressTimer) this.o.clock.clearTimeout(l.progressTimer)
    if (opts.stopAppServer ?? true) await this.appServer.stop()
  }

  // ---- launch ----

  async launch(p: LaunchParams, conn: Connection): Promise<LaunchResult> {
    if (typeof p?.title !== 'string' || !p.title.trim()) throw new CcscxError('bad-params', 'launch needs a title')
    if (typeof p.prompt !== 'string' || !p.prompt.trim()) throw new CcscxError('bad-params', 'launch needs a prompt')
    const overrides = launchOverrides(p)
    const main = await this.mainCheckout()
    const checkout = await this.checkout(p.checkout ?? main)
    if (p.inboxSocket !== undefined && p.inboxSocket !== null && typeof p.inboxSocket !== 'string') {
      throw new CcscxError('bad-params', 'inboxSocket must be a path or null')
    }
    const preflightWarnings = await this.preflight.atLaunch({ inboxSocket: p.inboxSocket })
    // .ccscx.json, always from the Main checkout's working tree, snapshotted into the Task (spec §9.2).
    const home = this.o.env.HOME || homedir()
    const repoConfig = loadRepoConfig(main, { home, gitCommonDir: this.sup.repo.identity })
    const options = resolveOptions(overrides, repoConfig.config.defaults, userCodexDefaults(home))
    const config = taskSnapshot(repoConfig.config)
    const env = mergedEnv(this.o.env, DEFAULT_TASK_CONFIG)
    const g = { cwd: checkout, env }

    const baseSpec = p.base ?? 'HEAD'
    const baseCommit = (await tryGit(['rev-parse', '--verify', '--quiet', `${baseSpec}^{commit}`], g))?.trim()
    if (!baseCommit) throw new CcscxError('bad-base', `base '${baseSpec}' is not a commit in this repo`)
    const baseBranch = p.base === undefined ? await currentBranch(g) : await branchOf(p.base, g)
    const subpath = threadSubpath(p.cwd)

    const warnings: string[] = [...repoConfig.warnings, ...preflightWarnings]
    // Expanded against the Main checkout now, so a skipped Shared path warns in the result (spec §5.2, §7.1).
    const sharedPlan = await expandSharedPaths(main, config.sharedPaths)
    for (const s of sharedPlan.skipped) warnings.push(`Shared path ${s} is not in the Main checkout; skipped`)
    // Launched from the Main checkout, its Shared paths do reach the Worktree, through the links.
    const linked = checkout === main ? sharedPlan.paths : []
    const dirtyPaths = porcelainPaths(await runGit(['status', '--porcelain=v1', '-z', '--untracked-files=all'], g)).filter(
      (d) => !linked.some((s) => d === s || d.startsWith(s + '/')),
    )
    if (dirtyPaths.length) {
      const shown = dirtyPaths.slice(0, DIRTY_PATHS_SHOWN).join(', ')
      const more = dirtyPaths.length > DIRTY_PATHS_SHOWN ? ', …' : ''
      warnings.push(`base checkout has ${dirtyPaths.length} uncommitted changes; they are not in the Worktree: ${shown}${more}`)
    }

    mkdirSync(this.sup.paths.worktreesDir, { recursive: true })
    const worktreesDir = realpathSync(this.sup.paths.worktreesDir)
    let id = ''
    for (let i = 0; ; i++) {
      if (i === MAX_ID_TRIES) throw new CcscxError('task-id-exhausted', 'could not pick a free Task id; try another title')
      id = newTaskId(p.title)
      const taken =
        this.live.has(id) ||
        this.sup.registry.read(id) !== null ||
        (await tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/ccscx/${id}`], g)) !== null ||
        existsSync(join(worktreesDir, id))
      if (!taken) break
    }
    const worktree = join(worktreesDir, id)
    const branch = `ccscx/${id}`
    const at = this.iso()
    const doc: TaskDoc = {
      schemaVersion: 1,
      id,
      title: p.title.trim(),
      status: 'starting',
      createdAt: at,
      updatedAt: at,
      ownerId: conn.ownerId,
      codexSessionId: null,
      codexVersion: null,
      options,
      config,
      worktree: { path: worktree, branch, baseCommit, baseBranch, cwd: subpath, sharedPaths: [] },
      failure: null,
      recoveryError: null,
      slotWait: null,
      turns: [],
      queue: { held: null, items: [] },
      asks: [],
      notifies: { total: 0, recent: [] },
      delivery: { notifiesDelivered: 0, turnsDelivered: 0 },
      progress: null,
      cleanup: null,
    }
    const live: Live = { doc, threadCwd: join(worktree, subpath), turn: null, progressTimer: null, lastProgressWrite: 0, threadTokens: 0 }
    this.live.set(id, live)
    this.save(live)
    this.log(live).info('task.created', { ownerId: doc.ownerId, baseCommit, baseBranch, branch }, { prompt: p.prompt })
    void this.start(live, p.prompt, checkout, { main, sharedPlan })

    const result: LaunchResult = {
      task: id,
      status: 'starting',
      branch,
      base: baseBranch ? `${baseBranch} @ ${baseCommit.slice(0, 7)}` : baseCommit.slice(0, 7),
      worktree,
      note: 'Codex is starting. The end of each Turn arrives as a [ccscx] push; status(task) shows progress meanwhile.',
    }
    if (warnings.length) result.warnings = warnings
    return result
  }

  /** The caller's checkout, which must be a worktree of this Supervisor's repo. */
  private async checkout(dir: string): Promise<string> {
    let repo
    try {
      repo = await resolveRepo(dir, this.o.env)
    } catch {
      throw new CcscxError('not-a-repo', `not inside a git repo: ${dir}`)
    }
    if (repo.identity !== this.sup.repo.identity) throw new CcscxError('other-repo', `${dir} is not a checkout of this Supervisor's repo`)
    return realpathSync(dir)
  }

  private async mainCheckout(): Promise<string> {
    const out = await runGit(['worktree', 'list', '--porcelain'], { cwd: this.sup.repo.identity, env: this.o.env })
    const first = out.split('\n').find((l) => l.startsWith('worktree '))
    if (!first) throw new CcscxError('not-a-repo', 'the repo has no main checkout')
    return canonicalPath(first.slice('worktree '.length))
  }

  // ---- starting ----

  private async start(live: Live, prompt: string, checkout: string, prep: { main: string; sharedPlan: SharedPathPlan }): Promise<void> {
    const { doc } = live
    const env = this.envOf(doc)
    try {
      await runGit(['worktree', 'add', '-b', doc.worktree.branch, doc.worktree.path, doc.worktree.baseCommit], { cwd: checkout, env })
      await runGit(['worktree', 'lock', '--reason', `ccscx task ${doc.id}`, doc.worktree.path], { cwd: checkout, env })
      live.threadCwd = canonicalPath(live.threadCwd)
      this.log(live).info('worktree.created', { path: doc.worktree.path })
    } catch (e) {
      return this.fail(live, 'worktree', (e as Error).message)
    }
    // Shared paths (spec §5.2), then the setup command (§5.3), before thread/start.
    try {
      doc.worktree.sharedPaths = await linkSharedPaths({ main: prep.main, worktree: doc.worktree.path, env }, prep.sharedPlan)
      this.save(live)
      this.log(live).info('shared-paths.linked', { linked: prep.sharedPlan.paths.length, skipped: prep.sharedPlan.skipped.length })
    } catch (e) {
      return this.fail(live, 'shared-paths', (e as Error).message)
    }
    const setup = doc.config.setup
    if (setup.command) {
      const logPath = join(this.sup.paths.logsDir, `setup-${doc.id}.log`)
      this.log(live).info('setup.started', { logPath })
      const r = await runSetup({
        command: setup.command,
        shell: doc.config.shell,
        cwd: doc.worktree.path,
        env,
        logPath,
        timeoutMs: setup.timeoutMinutes * 60_000,
        clock: this.o.clock,
      })
      if (!r.ok) return this.fail(live, 'setup', r.message, r.logTail)
      this.log(live).info('setup.finished', { durationMs: r.durationMs })
    }

    // The pinned Codex, installed on demand (spec §4.1), then whatever preflight couldn't check
    // before it was there (§7.2).
    let bin: string
    try {
      bin = await this.preflight.install(() => this.setInstalling(live, `installing codex ${this.preflight.pin.version}`))
    } catch (e) {
      return this.fail(live, 'codex-install', (e as Error).message)
    } finally {
      if (live.doc.progress?.installing) this.setInstalling(live, null)
    }
    try {
      await this.preflight.complete(bin)
    } catch (e) {
      const code = e instanceof CcscxError ? e.code : ''
      const stage: FailureStage = code === 'codex-version-mismatch' || code === 'codex-config-invalid' ? 'codex-install' : 'thread-start'
      return this.fail(live, stage, (e as Error).message)
    }

    let conn: CodexConnection
    try {
      // An adopted app-server on another Codex version keeps its running Turns; new ones wait
      // for it to drain and be swapped for the pinned one (spec §4.6). The wait isn't capped.
      if (await this.appServer.draining()) {
        doc.status = 'awaiting-slot'
        doc.slotWait = { reason: 'codex-upgrade', requestedAt: this.iso() }
        this.save(live)
        this.log(live).info('task.awaiting-slot', { reason: 'codex-upgrade' })
        this.sup.kick()
      }
      conn = await this.appServer.connection()
    } catch (e) {
      const stage: FailureStage = e instanceof CcscxError && e.code === 'codex-not-installed' ? 'codex-install' : 'thread-start'
      return this.fail(live, stage, (e as Error).message)
    }
    doc.slotWait = null
    try {
      const r = await conn.request('thread/start', this.threadStartParams(doc, live.threadCwd))
      doc.codexSessionId = r.thread.id
      doc.codexVersion = versionFromUserAgent(conn.serverInfo.userAgent)
      this.byThread.set(r.thread.id, live)
    } catch (e) {
      return this.fail(live, 'thread-start', (e as Error).message)
    }
    this.log(live).info('thread.started', { codexVersion: doc.codexVersion })
    const text = firstTurnText(prompt, { branch: doc.worktree.branch, sharedPaths: linkedSharedPaths(doc) })
    await this.startTurn(live, conn, 'initial', prompt, text)
  }

  private threadStartParams(doc: TaskDoc, cwd: string): ClientParams<'thread/start'> {
    const s = this.fixedSettings(doc)
    return {
      cwd,
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
      ...(doc.options.model ? { model: doc.options.model } : {}),
      config: {
        'sandbox_workspace_write.network_access': s.network,
        'sandbox_workspace_write.writable_roots': s.writableRoots,
        'shell_environment_policy.set': s.env,
        ...(doc.options.reasoning ? { model_reasoning_effort: doc.options.reasoning } : {}),
      },
      dynamicTools: DYNAMIC_TOOLS,
    }
  }

  private turnStartParams(live: Live, text: string): ClientParams<'turn/start'> {
    const { doc } = live
    const s = this.fixedSettings(doc)
    return {
      threadId: doc.codexSessionId!,
      input: textInput(text),
      cwd: live.threadCwd,
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: s.writableRoots, networkAccess: s.network, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
      ...(doc.options.model ? { model: doc.options.model } : {}),
      ...(doc.options.reasoning ? { effort: doc.options.reasoning as ClientParams<'turn/start'>['effort'] } : {}),
    }
  }

  /** The settings of spec §4.3 that go on every thread and Turn call, whatever any config layer says. */
  private fixedSettings(doc: TaskDoc) {
    const writableRoots = [doc.worktree.path, ...doc.config.writableRoots.map((r) => canonicalPath(r))]
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(this.envOf(doc))) if (v !== undefined) env[k] = v
    return { network: doc.options.network, writableRoots, env }
  }

  // ---- Turns ----

  private async startTurn(live: Live, conn: CodexConnection, kind: TurnKind, prompt: string, text: string): Promise<void> {
    const { doc } = live
    const record: Turn = {
      n: doc.turns.length + 1,
      kind,
      codexTurnId: null,
      prompt,
      steers: [],
      startedAt: this.iso(),
      endedAt: null,
      outcome: null,
      finalMessage: null,
      filesTouched: [],
      preTurnCommit: null,
      commit: null,
      commitError: null,
      hookFix: null,
    }
    doc.turns.push(record)
    doc.status = 'running'
    doc.progress = newProgress({ n: record.n, startedAt: record.startedAt }, record.startedAt)
    live.turn = {
      record,
      items: [],
      lastError: null,
      progress: { retryAttempts: 0, tokenBaseline: live.threadTokens, threadTokens: live.threadTokens },
      ended: false,
    }
    this.save(live) // the Turn record is written before turn/start (spec §10.1)
    this.sup.kick()
    try {
      const r = await conn.request('turn/start', this.turnStartParams(live, text))
      record.codexTurnId ??= r.turn.id
      if (!live.turn.ended) this.save(live) // the acknowledged Turn id, for recovery (spec §11)
      this.log(live).info('turn.started', { n: record.n, kind, promptLength: text.length }, { prompt: text })
    } catch (e) {
      // Codex never took the Turn. It still ends through the pipeline, as a failed Turn.
      this.log(live).error('turn.start-failed', { n: record.n, err: e })
      live.turn.lastError = { message: (e as Error).message, codexErrorInfo: null, additionalDetails: null, misalignment: null }
      await this.endTurn(live, null)
    }
  }

  private subscribe(conn: CodexConnection): void {
    conn.onNotification((n) => {
      const threadId = (n.params as { threadId?: string } | undefined)?.threadId
      const live = threadId ? this.byThread.get(threadId) : undefined
      if (live) this.onNotification(live, n)
    })
    conn.onServerRequest('item/tool/call', (p) => this.onToolCall(p))
  }

  /** Codex's dynamic tool calls (spec §4.4), routed by thread like notifications. */
  private async onToolCall(p: ServerRequestParams<'item/tool/call'>): Promise<DynamicToolCallResponse> {
    const live = this.byThread.get(p.threadId)
    if (!live) return toolAnswer({ success: false, text: `ccscx has no Task for thread ${p.threadId}` })
    switch (p.tool) {
      case 'unshare':
        return toolAnswer(await this.unshareTool(live, p.arguments))
      default:
        return toolAnswer({ success: false, text: `ccscx has no tool named ${p.tool}` })
    }
  }

  private async unshareTool(live: Live, args: unknown): Promise<ToolAnswer> {
    const { doc } = live
    const r = await unshare(doc.worktree.path, doc.worktree.sharedPaths, args, () => this.iso())
    this.save(live) // the record, before Codex writes to the copy
    this.log(live).info('shared-path.unshare', { path: (args as { path?: unknown } | null)?.path ?? null, success: r.success })
    return r
  }

  private onNotification(live: Live, n: ServerNotification): void {
    const turn = live.turn
    if (!turn || turn.ended) return
    const turnId = (n.params as { turnId?: string }).turnId ?? (n.params as { turn?: CodexTurn }).turn?.id
    if (turnId && turn.record.codexTurnId && turnId !== turn.record.codexTurnId) return // another Turn's late event
    if (turnId) turn.record.codexTurnId ??= turnId

    if (n.method === 'item/completed') turn.items.push(n.params.item)
    if (n.method === 'error' && !n.params.willRetry) turn.lastError = n.params.error
    if (n.method === 'turn/completed') return void this.endTurn(live, n.params.turn)

    const progress = live.doc.progress
    if (!progress) return
    const changed = applyNotification(progress, turn.progress, n, this.iso())
    live.threadTokens = turn.progress.threadTokens
    if (changed) this.saveProgressSoon(live)
  }

  /** Writes Progress at most every `progressWriteMs` while a Turn runs (spec §10.1). */
  private saveProgressSoon(live: Live): void {
    if (live.progressTimer) return
    const wait = live.lastProgressWrite + this.timings.progressWriteMs - this.o.clock.now()
    if (wait <= 0) return this.save(live)
    live.progressTimer = this.o.clock.setTimeout(() => {
      live.progressTimer = null
      this.save(live)
    }, wait)
  }

  // ---- the end-of-Turn pipeline (spec §5.4) ----

  /**
   * One code path for every outcome. `codexTurn` is Codex's view of the ended Turn, or null when
   * it never started.
   */
  private async endTurn(live: Live, codexTurn: CodexTurn | null): Promise<void> {
    const turn = live.turn!
    turn.ended = true
    const { doc } = live
    const record = turn.record
    record.endedAt = this.iso()
    applyOutcome(record, codexTurn, turn.lastError)
    if (doc.progress?.tokens) record.tokens = { ...doc.progress.tokens }

    // 1. The final message, from the Turn's items.
    const items = codexTurn?.items.length ? codexTurn.items : turn.items
    record.finalMessage = finalMessage(items)

    // 2. The commit, with hooks. (Hook failures and the hook-fix chain: ticket 11.)
    const env = this.envOf(doc)
    const outcome = outcomeLabel(record)
    const result = await commitWorktree(
      {
        worktree: doc.worktree.path,
        env,
        excludes: doc.worktree.sharedPaths.filter((s) => s.state !== 'skipped').map((s) => s.path),
        timeoutMs: doc.config.commit.timeoutMinutes * 60_000,
      },
      (staged) =>
        codexCommitMessage({
          taskId: doc.id,
          n: record.n,
          outcome,
          codexSessionId: doc.codexSessionId!,
          finalMessage: record.finalMessage,
          plan: doc.progress?.plan ?? [],
          files: staged,
        }),
    )
    record.commit = result.commit
    record.commitError = result.commitError
    if (result.commit) this.log(live).info('commit.made', { n: record.n, commit: result.commit, source: 'codex' })
    else if (result.commitError) this.log(live).error('commit.failed', { n: record.n, commitError: result.commitError })
    else this.log(live).info('commit.empty', { n: record.n })

    // 3. Detect unshared Shared paths. The commit already left them out, linked or not.
    const detected = await detectUnshared(doc.worktree.path, doc.worktree.sharedPaths, () => this.iso())
    if (detected.length) this.log(live).info('shared-path.detected-unshared', { paths: detected })

    // 4. filesTouched from git.
    try {
      record.filesTouched = await filesTouched(doc.worktree.path, env, record.commit)
    } catch (e) {
      this.log(live).error('turn.files-touched-failed', { n: record.n, err: e })
    }

    // 5. The Turn record, before any push or next turn/start. The queue (ticket 08) is held or
    //    advanced here; for now every Turn leaves the Task idle.
    doc.status = 'idle'
    live.turn = null
    this.save(live)
    this.log(live).info('turn.ended', {
      n: record.n,
      turnId: record.codexTurnId,
      outcome,
      durationMs: Date.parse(record.endedAt) - Date.parse(record.startedAt),
      tokens: record.tokens?.total ?? null,
    })

    // 6. The `finished` push (ticket 05) hangs off this event.
    for (const fn of this.turnEndedListeners) {
      try {
        fn({ task: doc, turn: record })
      } catch (e) {
        this.log(live).error('turn.listener-failed', { err: e })
      }
    }

    // 7. Advance the queue (ticket 08).
    this.sup.kick()
  }

  private turnEndedListeners = new Set<(e: TurnEndedEvent) => void>()

  /** Called once per ended Turn, after its record is written. Returns the unsubscribe function. */
  onTurnEnded(fn: (e: TurnEndedEvent) => void): () => void {
    this.turnEndedListeners.add(fn)
    return () => this.turnEndedListeners.delete(fn)
  }

  /** A Task's current document: the live one, else the Registry's. */
  doc(id: string): TaskDoc | null {
    return this.live.get(id)?.doc ?? this.sup.registry.read(id)
  }

  /**
   * Advances the delivery watermarks (spec §6.6), on the owner's ack only (or an `attach`, whose
   * result is the delivery). They never move back.
   */
  markDelivered(id: string, w: { turns?: number; notifies?: number; asks?: string[] }): void {
    const doc = this.doc(id)
    if (!doc) return
    let changed = false
    if (w.turns !== undefined && w.turns > doc.delivery.turnsDelivered) {
      doc.delivery.turnsDelivered = w.turns
      changed = true
    }
    if (w.notifies !== undefined && w.notifies > doc.delivery.notifiesDelivered) {
      doc.delivery.notifiesDelivered = w.notifies
      changed = true
    }
    for (const a of doc.asks)
      if (!a.delivered && w.asks?.includes(a.id)) {
        a.delivered = true
        changed = true
      }
    if (changed) this.update(doc)
  }

  // ---- ownership (spec §3.4) ----

  /** A Task by id or Codex session ID: the live document, else the Registry's. */
  private find(ref: string): TaskDoc | null {
    const byId = this.live.get(ref)?.doc ?? (TASK_ID.test(ref) ? this.sup.registry.read(ref) : null)
    if (byId) return byId
    for (const l of this.live.values()) if (l.doc.codexSessionId === ref) return l.doc
    for (const e of this.sup.registry.list()) if (e.state === 'ok' && e.doc.codexSessionId === ref) return this.doc(e.id)
    return null
  }

  /** The Task `ref` names, if the caller may act on it (the `not-owner` guard). */
  private owned(ref: unknown, conn: Connection): TaskDoc {
    if (typeof ref !== 'string' || !ref) throw new CcscxError('bad-params', 'needs a task')
    const doc = this.find(ref)
    if (!doc) throw unknownTask(ref)
    requireOwner(doc, conn, this.attached(doc))
    return doc
  }

  /**
   * `attach(task)`: takes the Task from anyone and returns the catch-up (spec §6.6, §7.1). The
   * result is the delivery, so the watermarks advance; a still-Attached previous owner gets `moved`.
   */
  attach(p: AttachParams, conn: Connection): CatchUp {
    if (typeof p.task !== 'string' || !p.task) throw new CcscxError('bad-params', 'attach needs a task')
    if (!conn.ownerId) throw new CcscxError('not-a-session', 'only a Planning session can attach; the CLI acts on any Task without owning it')
    const doc = this.find(p.task)
    if (!doc) throw new CcscxError('unknown-task', `no Task or Codex session "${p.task}" in this repo`, [{ call: 'status' }, ' lists every Task'])
    if (doc.status === 'cleaned-up') throw new CcscxError('cleaned-up', `Task ${doc.id} was cleaned up`)
    const prev = doc.ownerId
    const prevAttached = !!prev && prev !== conn.ownerId && this.attached(doc)
    const r = catchUp(doc)
    doc.ownerId = conn.ownerId
    doc.delivery.turnsDelivered = Math.max(doc.delivery.turnsDelivered, ...doc.turns.filter((t) => t.endedAt).map((t) => t.n))
    doc.delivery.notifiesDelivered = Math.max(doc.delivery.notifiesDelivered, doc.notifies.total)
    for (const a of doc.asks) if (a.state === 'open') a.delivered = true
    this.update(doc)
    this.o.log
      .child({ taskId: doc.id, codexSessionId: doc.codexSessionId })
      .info('task.attached', { ownerId: conn.ownerId, previousOwner: prev, previousAttached: prevAttached, turnsWhileAway: r.turnsWhileAway.length })
    if (prev === conn.ownerId) r.note = 'already yours'
    else if (prev) {
      r.previousOwner = prevAttached ? 'another Planning session (still open; it has been told)' : 'another Planning session (gone)'
      if (prevAttached) {
        const sent = sendToOwnerId(this.sup, prev, { kind: 'moved', task: pushTask(doc), seq: this.o.clock.now() })
        this.o.log.child({ taskId: doc.id }).info('push.sent', { kind: 'moved', ownerId: prev, connections: sent })
      }
    }
    return r
  }

  /**
   * `send(task, prompt)`: a follow-up Turn on an idle Task. Queueing behind an active Turn is
   * ticket 08; until then a busy Task refuses with `task-busy`.
   */
  async send(p: SendParams, conn: Connection): Promise<SendResult> {
    const doc = this.owned(p.task, conn)
    if (typeof p.prompt !== 'string' || !p.prompt.trim()) throw new CcscxError('bad-params', 'send needs a prompt')
    if (doc.status === 'cleaned-up') throw new CcscxError('cleaned-up', `Task ${doc.id} was cleaned up`)
    if (doc.status === 'failed')
      throw new CcscxError('task-failed', `Task ${doc.id} failed (${doc.failure?.stage ?? 'unknown'}); it can only be cleaned up`, [
        { call: 'cleanup', args: { task: doc.id } },
        ' removes it',
      ])
    if (doc.status !== 'idle') throw new CcscxError('task-busy', `Task ${doc.id} is ${doc.status}; queueing a follow-up Turn behind it is not built yet`)
    const live = this.live.get(doc.id)
    if (!live || !doc.codexSessionId)
      throw new CcscxError('task-not-loaded', `Task ${doc.id} was started by an earlier Supervisor; resuming its Codex session is not built yet`)
    const codex = await this.appServer.connection()
    const n = doc.turns.length + 1
    void this.startTurn(live, codex, 'follow-up', p.prompt, p.prompt)
    return { started: true, turn: n }
  }

  /** Every Task the owner has something undelivered on, for its reconnect catch-up (spec §6.6). */
  undeliveredFor(ownerId: string): CatchUpTask[] {
    const out: CatchUpTask[] = []
    for (const e of this.sup.registry.list()) {
      if (e.state !== 'ok') continue
      const doc = this.doc(e.id)!
      if (doc.ownerId !== ownerId) continue
      const u = undelivered(doc)
      if (!u) continue
      out.push({
        task: pushTask(doc),
        status: doc.status,
        turns: u.turns.map((t) => ({ n: t.n, line: turnLine(t) })),
        asks: u.asks,
        notifies: { new: u.notifies.new, last: u.notifies.last, total: doc.notifies.total },
      })
    }
    return out
  }

  /** Writes a document: through the live Task if this Supervisor runs it, else straight to the Registry. */
  private update(doc: TaskDoc): void {
    const live = this.live.get(doc.id)
    if (live) this.save(live)
    else {
      doc.updatedAt = this.iso()
      this.sup.registry.write(doc)
    }
  }

  // ---- helpers ----

  /** Progress `installing codex <version>` while `starting` (spec §3.5). */
  private setInstalling(live: Live, text: string | null): void {
    live.doc.progress ??= newProgress(null, this.iso())
    live.doc.progress.installing = text
    live.doc.progress.lastActivityAt = this.iso()
    this.save(live)
  }

  private fail(live: Live, stage: FailureStage, message: string, logTail?: string): void {
    live.doc.status = 'failed'
    live.doc.failure = logTail ? { stage, message, logTail } : { stage, message }
    this.save(live)
    this.log(live).error('task.failed', { stage, message })
    for (const fn of this.failedListeners) {
      try {
        fn(live.doc)
      } catch (e) {
        this.log(live).error('task.listener-failed', { err: e })
      }
    }
    this.sup.kick()
  }

  private failedListeners = new Set<(task: TaskDoc) => void>()

  /** Called once when a Task fails, after the failure is written (the `failed` push). Returns the unsubscribe function. */
  onTaskFailed(fn: (task: TaskDoc) => void): () => void {
    this.failedListeners.add(fn)
    return () => this.failedListeners.delete(fn)
  }

  private save(live: Live): void {
    if (this.closing) return
    const at = this.iso()
    live.doc.updatedAt = at
    if (live.doc.progress) live.doc.progress.writtenAt = at
    if (live.progressTimer) this.o.clock.clearTimeout(live.progressTimer)
    live.progressTimer = null
    live.lastProgressWrite = this.o.clock.now()
    this.sup.registry.write(live.doc)
  }

  private envOf(doc: TaskDoc): NodeJS.ProcessEnv {
    return mergedEnv(this.o.env, doc.config, doc.worktree.path)
  }

  private log(live: Live) {
    return this.o.log.child({ taskId: live.doc.id, codexSessionId: live.doc.codexSessionId, turnId: live.turn?.record.codexTurnId ?? null })
  }

  private iso(): string {
    return new Date(this.o.clock.now()).toISOString()
  }

  // ---- status ----

  /** One Task's snapshot (spec §7.1), or one line of facts per Task. Rendering is the caller's job. */
  status(p: StatusParams, caller: { ownerId: string | null } = { ownerId: null }): TaskStatusFacts | { tasks: TaskListFacts[] } {
    const attached = (doc: TaskDoc) => this.attached(doc)
    if (!p.task) return taskList(this.sup.registry.list(), { attached, caller, docOf: (id) => this.live.get(id)?.doc })
    const doc = this.live.get(p.task)?.doc ?? this.sup.registry.read(p.task)
    if (!doc) throw unknownTask(p.task)
    return taskStatus(doc, { attached: this.attached(doc), now: this.o.clock.now(), verbose: p.verbose === true })
  }

  private attached(doc: TaskDoc): boolean {
    return !!doc.ownerId && this.sup.connections().some((c) => c.ownerId === doc.ownerId)
  }
}

/** Sets the outcome and its cause from Codex's ended Turn (spec §3.2). */
function applyOutcome(record: Turn, codexTurn: CodexTurn | null, lastError: TurnError | null): void {
  const status = codexTurn?.status ?? 'failed'
  if (status === 'completed') record.outcome = 'completed'
  else if (status === 'failed') {
    record.outcome = 'failed'
    record.failureCause = failureCause(codexTurn?.error ?? lastError)
  } else {
    // `interrupted`, or still `inProgress` in a Turn that ended anyway. ccscx requests interrupts
    // only through `interrupt` (ticket 08), which marks the Turn first; anything else was lost.
    record.outcome = 'interrupted'
    record.interruptCause ??= 'lost'
  }
}

function failureCause(error: TurnError | null): NonNullable<Turn['failureCause']> {
  const info = error?.codexErrorInfo
  if (info === 'usageLimitExceeded') return 'usage-limit' // resetsAt: ticket 13
  if (info === 'rateLimitExceeded') return 'rate-limit'
  if (info && typeof info === 'object' && 'responseTooManyFailedAttempts' in info) {
    const status = (info as { responseTooManyFailedAttempts: { httpStatusCode: number | null } }).responseTooManyFailedAttempts.httpStatusCode
    if (status === 429) return 'rate-limit'
  }
  return 'error'
}

function outcomeLabel(record: Turn): OutcomeLabel {
  if (record.outcome === 'interrupted') return `interrupted (${record.interruptCause ?? 'lost'})`
  return record.outcome === 'completed' ? 'completed' : 'failed'
}

/**
 * The Turn's final agent message: the last `final_answer`, else the last message with no phase
 * (older models don't set one). Commentary never counts.
 */
function finalMessage(items: ThreadItem[]): string | null {
  const messages = items.filter((i): i is Extract<ThreadItem, { type: 'agentMessage' }> => i.type === 'agentMessage')
  const final = messages.findLast((m) => m.phase === 'final_answer') ?? messages.findLast((m) => m.phase === null)
  const text = final?.text.trim()
  return text ? text : null
}

/** The `launch` params that override `.ccscx.json` `defaults`, type-checked. */
function launchOverrides(p: LaunchParams): LaunchOverrides {
  if (p.network !== undefined && typeof p.network !== 'boolean') throw new CcscxError('bad-params', 'network must be true or false')
  for (const k of ['model', 'reasoning'] as const) {
    if (p[k] !== undefined && p[k] !== null && typeof p[k] !== 'string') throw new CcscxError('bad-params', `${k} must be a string`)
  }
  return { network: p.network, model: p.model, reasoning: p.reasoning }
}

function threadSubpath(cwd: string | undefined): string {
  if (cwd === undefined || cwd === '' || cwd === '.') return ''
  const n = normalize(cwd).replace(/\/+$/, '')
  if (isAbsolute(n) || n === '..' || n.startsWith('../')) throw new CcscxError('bad-params', `cwd must be a subpath of the Worktree: ${cwd}`)
  return n
}

async function currentBranch(g: { cwd: string; env: NodeJS.ProcessEnv }): Promise<string | null> {
  return (await tryGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], g))?.trim() || null
}

async function branchOf(commitish: string, g: { cwd: string; env: NodeJS.ProcessEnv }): Promise<string | null> {
  const full = (await tryGit(['rev-parse', '--symbolic-full-name', commitish], g))?.trim()
  return full?.startsWith('refs/heads/') ? full.slice('refs/heads/'.length) : null
}

/** The paths in `git status --porcelain=v1 -z` output. A rename or copy entry is followed by its source path. */
function porcelainPaths(out: string): string[] {
  const entries = out.split('\0')
  const paths: string[] = []
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!
    if (e.length < 4) continue
    paths.push(e.slice(3))
    if (e[0] === 'R' || e[0] === 'C') i++
  }
  return paths
}

const TASK_ID = /^[a-z0-9][a-z0-9-]*$/

function pushTask(doc: TaskDoc) {
  return { id: doc.id, title: doc.title, branch: doc.worktree.branch, baseCommit: doc.worktree.baseCommit }
}

function linkedSharedPaths(doc: TaskDoc): string[] {
  return doc.worktree.sharedPaths.filter((s) => s.state === 'linked').map((s) => s.path)
}

/** A dynamic tool's answer, as Codex reads it. */
function toolAnswer(a: ToolAnswer): DynamicToolCallResponse {
  return { success: a.success, contentItems: [{ type: 'inputText', text: a.text }] }
}
