// The client <-> Supervisor protocol over supervisor.sock (spec §2.3). `hello` and the `exiting`
// notification must stay the same across protocol versions, so any client can talk to any
// Supervisor well enough to find out it can't use it.

/** Bump when a method, param or result changes incompatibly. Same protocol = works whatever the semver. */
export const PROTOCOL_VERSION = 1

export type HelloParams = {
  version: string
  protocolVersion: number
  /** MCP servers only: the UUID they generated at startup (spec §3.4). */
  ownerId?: string | null
}

export type HelloResult = {
  version: string
  protocolVersion: number
  pid: number
  /** Turns that are running or awaiting a reply, repo-wide. */
  activeTurns: number
  /** True when this Supervisor is older than the client and exits right after answering, so the client starts a current one. */
  restarting: boolean
}

export type ExitReason = 'idle' | 'superseded' | 'shutdown' | 'signal'

/** Notification sent to every connection just before a clean exit. No `exiting` before a close means a crash. */
export type ExitingParams = {
  reason: ExitReason
  /**
   * The ids of this connection's requests that were already running when the Supervisor began to
   * stop. Any other request it never ran, so the client can resend it to the next Supervisor.
   */
  inFlight?: (number | string)[]
}
