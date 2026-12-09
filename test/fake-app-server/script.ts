// The fake app-server's script DSL. A script says what Codex does on each `turn/start`:
//
//   export default defineScript({
//     async onTurn(turn) {
//       await turn.plan([{ step: 'Read the code', status: 'inProgress' }])
//       await turn.command('npm test', { output: 'ok', exitCode: 0 })
//       await turn.streamMessage(['Tests', ' passed.'])
//       const reply = await turn.callTool('ask', { question: 'Which port?' })   // blocks until answered
//       await turn.waitFor('go')                                                  // until release('go')
//       await turn.message(`Done: ${textOf(reply)}`, 'final_answer')
//     },
//   })
//
// Returning normally completes the Turn. `return turn.fail('usageLimitExceeded', 'msg')` fails it
// with that codexErrorInfo, after an `error{willRetry:false}` notification, as Codex does (spec §4.7).
// A `turn/interrupt` rejects whatever the script is awaiting, and the Turn ends `interrupted`.
// Without `onTurn` a Turn answers "Done." and completes.
//
// Scripts for the bin are bundled on their own (test/helpers/bundle.ts bundleScript), so they should
// only import types from this directory, plus the pure helpers below.
import type {
  CodexErrorInfo,
  DynamicToolCallResponse,
  DynamicToolSpec,
  ServerNotification,
  ThreadItem,
  TurnError,
  TurnPlanStep,
  UserInput,
} from '../../src/codex/protocol'
import type { MessagePhase } from '../../src/codex/generated/MessagePhase'
import type { FileUpdateChange } from '../../src/codex/generated/v2/FileUpdateChange'
import type { PatchApplyStatus } from '../../src/codex/generated/v2/PatchApplyStatus'

/** A ThreadItem payload without its id; the fake assigns one. */
export type ItemPayload = ThreadItem extends infer T ? (T extends { id: string } ? Omit<T, 'id'> : never) : never

export type TurnOutcome = { kind: 'failed'; error: TurnError }

/** Async iterables can pause between chunks, for example at a `turn.waitFor` gate. */
export type TextChunks = Iterable<string> | AsyncIterable<string>

export type CommandResult = { output?: string; exitCode?: number; cwd?: string }

export interface FakeTurn {
  readonly threadId: string
  readonly turnId: string
  /** The thread's working directory, from `thread/start` or the latest `turn/start`. */
  readonly cwd: string
  /** 0 for the thread's first Turn. */
  readonly turnIndex: number
  readonly input: UserInput[]
  /** The text parts of `input`, joined with newlines. */
  readonly text: string
  /** The tools declared at `thread/start` (or restored by `thread/resume`). */
  readonly dynamicTools: DynamicToolSpec[]
  /** Aborted by `turn/interrupt`. */
  readonly signal: AbortSignal

  /** `turn/plan/updated`. */
  plan(steps: TurnPlanStep[], explanation?: string | null): Promise<void>
  /** An `agentMessage` item, started and completed. */
  message(text: string, phase?: MessagePhase): Promise<void>
  /** An `agentMessage` that starts empty, emits deltas, then completes with their joined text. */
  streamMessage(chunks: TextChunks, phase?: MessagePhase): Promise<void>
  /** A `reasoning` item with streamed deltas for one summary part. */
  streamReasoning(chunks: TextChunks): Promise<void>
  /** A finished `commandExecution` item. */
  command(command: string, result?: CommandResult): Promise<void>
  /** A `commandExecution` that emits output deltas before completing with their joined output. */
  streamCommand(command: string, chunks: TextChunks, result?: Omit<CommandResult, 'output'>): Promise<void>
  /** A `fileChange` item with per-file unified diffs; does not edit the files. */
  fileChange(changes: FileUpdateChange[], status?: Exclude<PatchApplyStatus, 'inProgress'>): Promise<void>
  /** Any item, started and completed. */
  item(payload: ItemPayload): Promise<ThreadItem>
  /**
   * Calls a dynamic tool: a `dynamicToolCall` item and an `item/tool/call` request to the client.
   * Resolves with the client's answer, and rejects if the client answers with an error.
   */
  callTool(tool: string, args: unknown, namespace?: string | null): Promise<DynamicToolCallResponse>
  /** Resolves once the gate is released (FakeAppServer.release or the control socket), even if earlier. */
  waitFor(gate: string): Promise<unknown>
  /** Resolves with the text of the next `turn/steer` into this Turn. */
  nextSteer(): Promise<string>
  /** An `error` notification that Codex retries, as for `rateLimitExceeded`. */
  retryableError(codexErrorInfo: CodexErrorInfo, message: string): Promise<void>
  /** Sends any notification as is. */
  notify(n: ServerNotification): Promise<void>
  /** The outcome that fails the Turn with this codexErrorInfo. Return it from onTurn. */
  fail(codexErrorInfo: CodexErrorInfo | null, message: string): TurnOutcome
}

export type FakeScript = {
  onTurn?: (turn: FakeTurn) => Promise<TurnOutcome | void> | TurnOutcome | void
  /** A hung Codex: `turn/interrupt` answers `{}` but the Turn keeps going (spec §3.2's 30 s kill). */
  ignoreInterrupt?: boolean
}

/** Identity, for type inference in script modules. */
export function defineScript(script: FakeScript): FakeScript {
  return script
}

/** The joined text of a dynamic tool answer. */
export function textOf(r: DynamicToolCallResponse): string {
  return r.contentItems.map((c) => (c.type === 'inputText' ? c.text : '')).join('')
}
