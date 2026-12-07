import { join } from 'node:path'
import { vi } from 'vitest'

vi.mock(import('../../src/mcp/cross-session-inbound'), async (load) => {
  const actual = await load()
  return {
    ...actual,
    settingsLocations: (env, cwd, main) => actual.settingsLocations(env, cwd, main, join(env.CCSCX_HOME!, 'managed-claude-settings')),
  }
})
