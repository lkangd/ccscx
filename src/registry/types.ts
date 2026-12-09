// The v1 Registry document (spec §10.2). One TaskDoc per Task, stored as
// `<registry>/tasks/<id>.json` and written only by the Supervisor.

import type { CodexErrorInfo } from '../codex/protocol'

export type TaskStatus = 'starting' | 'running' | 'awaiting-reply' | 'awaiting-slot' | 'idle' | 'failed' | 'cleaned-up'

export type FailureStage =
  | 'worktree'
  | 'shared-paths'
  | 'setup'
  | 'codex-install'
  | 'thread-start'
  | 'worktree-missing'
  | 'codex-session-missing'

export type TurnKind = 'initial' | 'follow-up' | 'late-steer' | 'hook-fix'
export type TurnOutcome = 'completed' | 'interrupted' | 'failed'
export type Actor = 'owner' | 'cli'

export type SharedPathRecord = {
  path: string
  state: 'linked' | 'unshared' | 'skipped'
  unsharedAt?: string
  by?: 'tool' | 'detected'
}

export type TaskConfigSnapshot = {
  sharedPaths: string[]
  setup: { command: string | null; timeoutMinutes: number }
  commit: { timeoutMinutes: number; hookFixAttempts: number; fixUpEnvFailures: boolean }
  env: Record<string, string>
  pathPrepend: string[]
  shell: 'inherit' | 'login'
  writableRoots: string[]
}

export type QueueItem = {
  id: string
  kind: 'follow-up' | 'late-steer' | 'hook-fix'
  prompt: string
  enqueuedAt: string
  by: 'owner' | 'cli' | 'supervisor'
}

export type AskRecord = {
  /** Codex's callId. */
  id: string
  turn: number
  question: string
  askedAt: string
  delivered: boolean
  state: 'open' | 'answered' | 'closed'
  reply?: string
  repliedAt?: string
  repliedBy?: Actor
}

export type NotifyRecord = { message: string; at: string }

/** The pull-only Progress of the current Turn (spec §3.5), plus when it was written. */
export type ProgressSnapshot = {
  writtenAt: string
  turn: { n: number; startedAt: string } | null
  plan: { step: string; status: 'pending' | 'inProgress' | 'completed' }[]
  /** Live from `turn/diff/updated`; the Turn record's `filesTouched` comes from git. */
  filesTouched: { path: string; added: number; removed: number }[]
  /** The latest commentary agent message, about 300 chars. */
  commentary: string | null
  lastCommand: { command: string; exitCode: number | null } | null
  tokens: { total: number; contextPct: number } | null
  notifiesSinceCheck: number
  /** `attempt n/5 (rate limit)` while Codex retries by itself. */
  retrying: string | null
  /** `installing codex <version>` while `starting`. */
  installing: string | null
  lastActivityAt: string
}

export type Turn = {
  heldNotes?: string[]
  endedWithTask?: true
  /** 1-based; matches the Ccscx-Turn trailer. */
  n: number
  kind: TurnKind
  codexTurnId: string | null
  prompt: string
  steers: { text: string; at: string; by: Actor }[]
  notifies?: NotifyRecord[]
  transcriptPositions?: Record<string, string | null>
  startedAt: string
  endedAt: string | null
  outcome: null | TurnOutcome
  interruptCause?: 'requested' | 'lost'
  interruptedBy?: Actor
  failureCause?: 'usage-limit' | 'rate-limit' | 'model-not-found' | 'error'
  failureMessage?: string
  codexErrorInfo?: CodexErrorInfo | null
  /** With `usage-limit`. */
  resetsAt?: string
  /** The commit message and the hand-back summary. */
  finalMessage: string | null
  tokens?: { total: number; contextPct: number }
  /** Computed from git. */
  filesTouched: { path: string; added: number; removed: number }[]
  /** The manual-edits commit. */
  preTurnCommit: string | null
  commit: string | null
  commitError: null | 'hook-failed' | 'hook-env' | 'branch-switched' | (string & {})
  /** On fix-up Turns. */
  hookFix: null | { rootTurn: number; attempt: number }
  /**
   * What git runs at commit time (hook files, exec config) as of the Turn's start, or carried over
   * from the previous Turn while that one's commit was refused `hooks-changed`. The Turn's commit
   * points run nothing while it differs. Not in spec §10.2; absent on older records (no check).
   */
  hooksBaseline?: Record<string, string>
  /** On the root Turn of a hook-fix chain. */
  hookFixResult?: {
    attempts: number
    result: 'committed' | 'gave-up' | 'hook-env'
    hookOutputTail: string
    /** The hook that failed (`pre-commit`, `commit-msg`, …), when git said which. Not in spec §10.2. */
    hook?: string
  }
}

export type TaskDoc = {
  schemaVersion: 1
  /** e.g. fix-login-k3f9 */
  id: string
  title: string
  status: TaskStatus
  createdAt: string
  updatedAt: string
  /** null = created from the CLI and never attached. */
  ownerId: string | null
  /** null until thread/start succeeds. */
  codexSessionId: string | null
  /** The Codex version it last ran on. */
  codexVersion: string | null
  /** Resolved at launch (§4.5). */
  options: { network: boolean; model: string | null; reasoning: string | null }
  /** The effective .ccscx.json snapshot at launch, minus limits. */
  config: TaskConfigSnapshot
  worktree: {
    /** Canonical realpath. */
    path: string
    /** ccscx/<id> */
    branch: string
    baseCommit: string
    baseBranch: string | null
    /** Subpath; '' = root. */
    cwd: string
    sharedPaths: SharedPathRecord[]
  }
  failure: null | { stage: FailureStage; message: string; logTail?: string }
  recoveryError: string | null
  slotWait: null | { reason: 'cap' | 'codex-upgrade'; requestedAt: string }
  turns: Turn[]
  queue: {
    held: null | { reason: 'interrupted' | 'failed' | 'hook-fix-gave-up'; atTurn: number }
    items: QueueItem[]
  }
  asks: AskRecord[]
  /** `recent` holds the last 50, each message at most 2,000 chars. */
  notifies: {
    total: number
    recent: (NotifyRecord & { turn: number })[]
    urgent?: { total: number; last: string[] }
  }
  delivery: { notifiesDelivered: number; turnsDelivered: number; turnsDeliveredAhead?: number[] }
  progress: ProgressSnapshot | null
  cleanup: null | {
    state: 'intent' | 'done'
    deleteBranch: boolean
    forced: boolean
    at?: string
    branchTip?: string
    branchDeleted?: boolean
  }
  /**
   * The first Turn's prompt, and the Steers sent before it starts (spec §6.1), from `launch` until
   * Turn 1's record is written. Persisted so a first Turn waiting for a slot survives a restart
   * (spec §8.1). Not in spec §10.2; absent on documents written before it existed.
   */
  firstTurn?: { prompt: string; steers: Turn['steers'] }
}

/** A Task in one of these statuses has an Active Turn (spec §3.3). */
export const ACTIVE_TURN_STATUSES: readonly TaskStatus[] = ['running', 'awaiting-reply']
