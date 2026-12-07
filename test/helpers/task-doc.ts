import type { TaskDoc } from '../../src/registry/types'

/** A valid v1 TaskDoc for tests: an idle Task with no Turns. Override any top-level field. */
export function makeTaskDoc(overrides: Partial<TaskDoc> = {}): TaskDoc {
  const id = overrides.id ?? 'fix-login-k3f9'
  const at = '2026-01-01T00:00:00.000Z'
  return {
    schemaVersion: 1,
    id,
    title: 'Fix login',
    status: 'idle',
    createdAt: at,
    updatedAt: at,
    ownerId: null,
    codexSessionId: null,
    codexVersion: null,
    options: { network: false, model: null, reasoning: null },
    config: {
      sharedPaths: [],
      setup: { command: null, timeoutMinutes: 10 },
      commit: { timeoutMinutes: 5, hookFixAttempts: 2, fixUpEnvFailures: false },
      env: {},
      pathPrepend: [],
      shell: 'inherit',
      writableRoots: [],
    },
    worktree: {
      path: `/tmp/worktrees/${id}`,
      branch: `ccscx/${id}`,
      baseCommit: '0'.repeat(40),
      baseBranch: 'main',
      cwd: '',
      sharedPaths: [],
    },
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
    ...overrides,
  }
}
