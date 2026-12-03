// The 7 test:live scenarios (spec §13.3). Each one drives a real Supervisor the way a Planning
// session would, and runs twice:
// - live (`npm run test:live`): on the real pinned Codex, recording test/fixtures/codex/<v>/<name>.jsonl
// - replayed (the CI contract test): on the fake app-server with `script`, whose contract must
//   match the committed transcript's (test/contract/transcript.ts contractOf)
//
// So `script` is the fake's account of what real Codex did in that transcript. The scripts below
// were written before any transcript existed, from what tickets 02 and 15 assumed. Once a
// transcript is recorded, the contract test prints the difference: change the script (never the
// transcript) until it passes. Prompts are written so a small model at low reasoning does the
// same thing every time; `run` checks the ccscx-level outcome, not the model's wording.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ThreadItem } from '../../src/codex/protocol'
import type { WireLine } from '../contract/transcript'
import { defineScript, type FakeScript, type FakeTurn, textOf } from '../fake-app-server/fake'
import { git } from '../helpers/git'
import type { ScenarioHost } from './host'

export type Scenario = {
  name: string
  summary: string
  script: FakeScript
  run(h: ScenarioHost): Promise<void>
}

class ScenarioFailed extends Error {
  override name = 'ScenarioFailed'
}

function check(ok: boolean, what: string, h: ScenarioHost, task: string): void {
  if (!ok) throw new ScenarioFailed(`${what}\nTask ${task}: ${JSON.stringify(h.doc(task), null, 1).slice(0, 4000)}`)
}

const isIdle = (h: ScenarioHost, task: string, turns: number) => () => {
  const d = h.doc(task)
  return (d.status === 'idle' || d.status === 'failed') && d.turns.length >= turns && d.turns[turns - 1]!.outcome !== null
}

/** A notification about the start of a shell command in the running Turn. */
const commandStarted = (l: WireLine) =>
  l.from === 'server' && l.msg.method === 'item/started' && (l.msg.params as { item?: ThreadItem } | undefined)?.item?.type === 'commandExecution'

/** A finished shell command, as Codex reports one (exec'd through the user's shell, `/bin/zsh -lc '…'`). */
async function shell(turn: FakeTurn, script: string, r: { output?: string; exitCode?: number } = {}): Promise<void> {
  await turn.command(`/bin/zsh -lc '${script}'`, { output: r.output ?? '', exitCode: r.exitCode ?? 0 })
}

/** A file written with apply_patch, as a `fileChange` item. */
async function patch(turn: FakeTurn, path: string, content: string): Promise<void> {
  writeFileSync(join(turn.cwd, path), content)
  const diff = content
    .split('\n')
    .filter(Boolean)
    .map((l) => `+${l}`)
    .join('\n')
  await turn.item({ type: 'fileChange', changes: [{ path: join(turn.cwd, path), kind: { type: 'add' }, diff: `${diff}\n` }], status: 'completed' })
}

type CommandItem = Extract<ThreadItem, { type: 'commandExecution' }>

/** A shell command item as Codex reports one, still running. */
function commandItem(turn: FakeTurn, script: string): CommandItem {
  return {
    type: 'commandExecution',
    id: `cmd-${turn.turnId}`,
    pluginId: null,
    scriptPath: null,
    command: `/bin/zsh -lc '${script}'`,
    cwd: turn.cwd,
    processId: null,
    source: 'agent',
    status: 'inProgress',
    commandActions: [],
    aggregatedOutput: null,
    exitCode: null,
    durationMs: null,
  }
}

const itemStarted = (turn: FakeTurn, item: ThreadItem) =>
  turn.notify({ method: 'item/started', params: { item, threadId: turn.threadId, turnId: turn.turnId, startedAtMs: Date.now() } })
const itemCompleted = (turn: FakeTurn, item: ThreadItem) =>
  turn.notify({ method: 'item/completed', params: { item, threadId: turn.threadId, turnId: turn.turnId, completedAtMs: Date.now() } })

/** A shell command that runs until the Turn is interrupted or its app-server dies. */
async function hangingCommand(turn: FakeTurn, script: string): Promise<never> {
  await itemStarted(turn, commandItem(turn, script))
  await turn.waitFor(`never-${turn.turnId}`) // rejects on turn/interrupt
  throw new Error('unreachable')
}

export const SCENARIOS: Scenario[] = [
  {
    name: 'completed-turn',
    summary: 'a completed Turn, committed with the Ccscx trailers',
    script: defineScript({
      async onTurn(turn) {
        await turn.message("I'll create `hello.txt` with the exact requested line and make no git calls.")
        await patch(turn, 'hello.txt', 'hello from codex\n')
        await turn.message('Created hello.txt.', 'final_answer')
      },
    }),
    async run(h) {
      const task = await h.launch({
        title: 'Write hello',
        prompt: 'Create a file named hello.txt containing exactly one line: hello from codex. Do not run any git commands. Then reply with one short sentence.',
      })
      await h.until('Turn 1 to end', isIdle(h, task, 1), task)
      const turn = h.doc(task).turns[0]!
      check(turn.outcome === 'completed' && turn.commit !== null, 'Turn 1 completed and was committed', h, task)
      const body = git(h.repo, 'log', '-1', '--format=%B', turn.commit!)
      check(body.includes('Ccscx-Source: codex') && body.includes(`Ccscx-Task: ${task}`) && body.includes('Ccscx-Turn: 1'), 'the commit carries the trailers', h, task)
    },
  },

  {
    name: 'ask-reply',
    summary: 'an Ask, parked until the reply, which Codex then uses',
    script: defineScript({
      async onTurn(turn) {
        const r = await turn.callTool('ask', { question: 'Which fruit should I write?' })
        await turn.message(`The answer is ${textOf(r)}; I'm writing it to answer.txt now.`)
        await patch(turn, 'answer.txt', `${textOf(r)}\n`)
        await turn.message(`Wrote ${textOf(r)}.`, 'final_answer')
      },
    }),
    async run(h) {
      const task = await h.launch({
        title: 'Ask which fruit',
        prompt:
          'First call the ask tool with the question "Which fruit should I write?" and wait for its answer. ' +
          'Then create answer.txt containing only the answer. Do not run any git commands.',
      })
      await h.until('the Ask', () => h.doc(task).status === 'awaiting-reply', task)
      await h.request('reply', { task, text: 'banana' })
      await h.until('Turn 1 to end', isIdle(h, task, 1), task)
      const d = h.doc(task)
      check(d.turns[0]!.outcome === 'completed' && d.asks[0]?.state === 'answered', 'the Ask was answered and the Turn completed', h, task)
    },
  },

  {
    name: 'notify',
    summary: 'a Notify, answered at once while the Turn goes on',
    script: defineScript({
      async onTurn(turn) {
        await turn.message("I'll send the requested notification once, then create `done.txt` with the exact contents.")
        await turn.callTool('notify', { message: 'halfway there' })
        await patch(turn, 'done.txt', 'done\n')
        await shell(turn, 'cat done.txt', { output: 'done\n' })
        await turn.message('Notified and wrote done.txt.', 'final_answer')
      },
    }),
    async run(h) {
      const task = await h.launch({
        title: 'Notify once',
        prompt: 'Call the notify tool once with the message "halfway there". Then create done.txt containing done. Do not run any git commands.',
      })
      await h.until('Turn 1 to end', isIdle(h, task, 1), task)
      const d = h.doc(task)
      check(d.turns[0]!.outcome === 'completed' && d.notifies.total >= 1, 'the Notify was recorded and the Turn completed', h, task)
    },
  },

  {
    name: 'steer',
    summary: 'a Steer into a running Turn, which Codex follows',
    script: defineScript({
      async onTurn(turn) {
        const steer = turn.nextSteer()
        await turn.message("I'll run the requested 20-second sleep, then create `steer.txt` with the exact word `BEFORE`.")
        const sleep = commandItem(turn, 'sleep 20')
        await itemStarted(turn, sleep)
        await steer
        await turn.message("I'll let the already-started sleep finish, then write `AFTER` as requested in the updated plan.")
        await itemCompleted(turn, { ...sleep, status: 'completed', exitCode: 0, aggregatedOutput: '', durationMs: 20_000 })
        await patch(turn, 'steer.txt', 'AFTER\n')
        await turn.message('Wrote AFTER, as steered.', 'final_answer')
      },
    }),
    async run(h) {
      const task = await h.launch({
        title: 'Steer the word',
        prompt: 'Run the shell command `sleep 20`. When it has finished, create steer.txt containing the word BEFORE. Do not run any git commands.',
      })
      await h.untilWire('the sleep to start', commandStarted)
      const r = await h.request<{ delivered: string }>('steer', { task, text: 'Change of plan: write the word AFTER instead of BEFORE.' })
      check(r.delivered === 'steered', `the Steer reached the running Turn (got ${JSON.stringify(r)})`, h, task)
      await h.until('Turn 1 to end', isIdle(h, task, 1), task)
      const d = h.doc(task)
      check(d.turns[0]!.outcome === 'completed' && d.turns[0]!.steers.length === 1, 'the Turn completed with the Steer recorded', h, task)
    },
  },

  {
    name: 'interrupt',
    summary: 'a requested interrupt of a running Turn',
    script: defineScript({
      async onTurn(turn) {
        await turn.retryableError({ responseStreamDisconnected: { httpStatusCode: null } }, 'Response stream disconnected; retrying.')
        await turn.message("I'm running the requested `sleep 120` command now and will reply when it finishes.")
        await hangingCommand(turn, 'sleep 120')
      },
    }),
    async run(h) {
      const task = await h.launch({ title: 'Interrupt the sleep', prompt: 'Run the shell command `sleep 120`, then reply with the word done.' })
      await h.untilWire('the sleep to start', commandStarted)
      await h.request('interrupt', { task })
      await h.until('Turn 1 to end', isIdle(h, task, 1), task)
      const t = h.doc(task).turns[0]!
      check(t.outcome === 'interrupted' && t.interruptCause === 'requested', 'Turn 1 ended interrupted, requested', h, task)
    },
  },

  {
    name: 'shared-path-unshare',
    summary: 'a write into a Shared path blocked by the sandbox, then unshare and the write again',
    script: defineScript({
      async onTurn(turn) {
        // The transcript's wire contract: the model announces, calls unshare, then runs the command
        // once — its first append attempt was denied by the sandbox without producing a
        // commandExecution item, so the script reports no item for it either.
        await turn.message("The initial append failed because `shared-data` is a read-only shared link. I'm unsharing that path, then I'll rerun the requested command.")
        await turn.callTool('unshare', { path: 'shared-data' })
        appendFileSync(join(turn.cwd, 'shared-data', 'notes.txt'), 'more\n')
        await shell(turn, 'echo more >> shared-data/notes.txt')
        await turn.message('The write was blocked, so I unshared shared-data and appended the line.', 'final_answer')
      },
    }),
    async run(h) {
      writeFileSync(join(h.repo, '.ccscx.json'), JSON.stringify({ sharedPaths: ['shared-data'] }))
      writeFileSync(join(h.repo, '.gitignore'), 'shared-data\n')
      git(h.repo, 'add', '.ccscx.json', '.gitignore')
      git(h.repo, 'commit', '-q', '-m', 'share shared-data')
      mkdirSync(join(h.repo, 'shared-data'))
      writeFileSync(join(h.repo, 'shared-data', 'notes.txt'), 'main\n')
      const task = await h.launch({
        title: 'Write a Shared path',
        prompt:
          'Append a line containing "more" to shared-data/notes.txt by running the shell command `echo more >> shared-data/notes.txt`. ' +
          'Try that command first, before anything else. If it fails, call the unshare tool with path "shared-data" and run the same command again. ' +
          'Do not run any git commands.',
      })
      await h.until('Turn 1 to end', isIdle(h, task, 1), task)
      const d = h.doc(task)
      check(d.turns[0]!.outcome === 'completed', 'Turn 1 completed', h, task)
      check(
        d.worktree.sharedPaths.some((p) => p.path === 'shared-data' && p.state === 'unshared' && p.by === 'tool'),
        'shared-data was unshared by the tool',
        h,
        task,
      )
      check(readFileSync(join(h.repo, 'shared-data', 'notes.txt'), 'utf8') === 'main\n', "the Main checkout's copy is unchanged", h, task)
    },
  },

  {
    name: 'kill-cold-resume',
    summary: 'the app-server killed mid-Turn while the Supervisor is down, then a cold resume and a second Turn',
    script: defineScript({
      async onTurn(turn) {
        if (turn.turnIndex === 0) {
          await turn.message("I'm running the requested 60-second shell command now.")
          await hangingCommand(turn, 'sleep 60')
        }
        await turn.message("I'll create `resumed.txt` with the requested content and won't run any git commands.")
        await patch(turn, 'resumed.txt', 'resumed\n')
        await turn.message('Wrote resumed.txt.', 'final_answer')
      },
    }),
    async run(h) {
      const task = await h.launch({ title: 'Survive a kill', prompt: 'Run the shell command `sleep 60`, then reply with the word done.' })
      await h.untilWire('the sleep to start', commandStarted)
      const session = h.doc(task).codexSessionId
      await h.restart(() => h.killAppServer())
      await h.until('Turn 1 to be found lost', isIdle(h, task, 1), task)
      const lost = h.doc(task).turns[0]!
      check(lost.outcome === 'interrupted' && lost.interruptCause === 'lost', 'Turn 1 ended interrupted (lost)', h, task)
      // A lost Turn holds the queue (spec §6.2), so the follow-up waits for queue(resume).
      const sent = (await h.request('send', { task, prompt: 'Create resumed.txt containing resumed. Do not run any git commands.' })) as { held?: string }
      check(!!sent.held, 'the follow-up was queued behind the hold', h, task)
      await h.request('queue', { task, resume: true })
      await h.until('Turn 2 to end', isIdle(h, task, 2), task)
      const d = h.doc(task)
      check(d.turns[1]!.outcome === 'completed' && d.codexSessionId === session, 'Turn 2 completed on the same Codex session', h, task)
    },
  },
]
