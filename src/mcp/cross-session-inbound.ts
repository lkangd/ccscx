import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { userHome } from '../core/paths'

const systemPolicyDir = process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode' : '/etc/claude-code'

export function settingsLocations(env: NodeJS.ProcessEnv, cwd: string, main: string, managedDir = systemPolicyDir) {
  const home = userHome(env)
  return {
    user: join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'settings.json'),
    project: join(cwd, '.claude/settings.json'),
    local: join(main === home ? cwd : main, '.claude/settings.local.json'),
    legacyLocal: join(cwd, '.claude/settings.local.json'),
    managedDir,
  }
}

function readSetting(path: string): unknown {
  try { return JSON.parse(readFileSync(path, 'utf8'))?.crossSessionInbound } catch { return undefined }
}

function managedSetting(dir: string): unknown {
  let value = readSetting(join(dir, 'managed-settings.json'))
  const dropIns = join(dir, 'managed-settings.d')
  let names: string[]
  try { names = readdirSync(dropIns) } catch { return value }
  for (const name of names.sort()) {
    if (name.startsWith('.') || !name.endsWith('.json')) continue
    const next = readSetting(join(dropIns, name))
    if (next !== undefined) value = next
  }
  return value
}

function invalid(value: unknown): boolean {
  return value !== undefined && value !== 'accept' && value !== 'hold' && value !== 'refuse'
}

// https://code.claude.com/docs/en/settings-reference#crosssessioninbound: managed replaces user,
// project/local can only tighten, and invalid values mean at least hold (refuse for managed).
export function inboundWarning(paths: ReturnType<typeof settingsLocations>): string | undefined {
  const user = readSetting(paths.user)
  const managed = managedSetting(paths.managedDir)
  const project = readSetting(paths.project)
  const rootLocal = readSetting(paths.local)
  const local = rootLocal === undefined && paths.local !== paths.legacyLocal ? readSetting(paths.legacyLocal) : rootLocal
  const policies = [managed === undefined ? user : managed, project, local]
  let blocked: 'hold' | 'refuse'
  if (invalid(managed) || policies.includes('refuse')) blocked = 'refuse'
  else if (invalid(user) || policies.some(invalid) || policies.includes('hold')) blocked = 'hold'
  else return undefined
  return `crossSessionInbound is ${blocked}; Claude Code ${blocked === 'hold' ? 'holds' : 'drops'} Task pushes. Set the blocking setting(s) to accept or leave them unset.`
}
