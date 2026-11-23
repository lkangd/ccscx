/** An error with a stable machine-readable code, shown to tools and the CLI as `{error: code, message}`. */
export class CcscxError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'CcscxError'
  }
}
