/**
 * A call that gets past an error, in tool terms: `{call: 'attach', args: {task: 'x'}}`. The MCP
 * server renders it as `attach(task=x)`, the CLI as its own command (spec §7.1, §12).
 */
export type HintCall = { call: string; args?: Record<string, string | number | boolean> }

/** A structured hint: text and calls, joined in order. */
export type Hint = (string | HintCall)[]

/** An error with a stable machine-readable code, shown to tools and the CLI as `{error: code, message, hint?}`. */
export class CcscxError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly hint?: Hint,
  ) {
    super(message)
    this.name = 'CcscxError'
  }
}
