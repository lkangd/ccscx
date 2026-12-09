import type { EngineInterface, McpToolResult } from 'claude-code'
import type { OwnerView } from '../core/owner-view'
import { registryPathParts, tasksDirName } from '../registry/layout'

export const ccscxServer = 'plugin:ccscx:ccscx'

export function readOwners(result: McpToolResult): Map<string, OwnerView> | undefined {
  if (result.isError) return
  let data = result.structuredContent
  if (data === undefined) {
    const block = result.content[0]
    if (block?.type !== 'text' || typeof block.text !== 'string') return
    try {
      data = JSON.parse(block.text)
    } catch {
      return
    }
  }
  if (!data || typeof data !== 'object' || !('owners' in data) || !Array.isArray(data.owners)) return
  const owners = new Map<string, OwnerView>()
  for (const entry of data.owners) {
    if (!entry || typeof entry !== 'object') return
    const { task, owner } = entry
    if (typeof task !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(task)) return
    if (owner !== 'you' && owner !== 'attached' && owner !== 'gone' && owner !== 'nobody') return
    owners.set(task, owner)
  }
  return owners
}

declare const __REGISTRY_PATH_PROGRAM__: string

export async function registryTasksDir($: EngineInterface, valid: () => boolean): Promise<string | undefined> {
  const git = await $.process.run(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'])
  const common = git.stdout.replace(/\r?\n$/, '')
  if (!valid() || git.exitCode !== 0 || !common) return
  const CCSCX_HOME = await $.env.get('CCSCX_HOME')
  if (!valid()) return
  if (!CCSCX_HOME) return [common.replace(/\/$/, ''), ...registryPathParts(), tasksDirName].join('/')
  const node = await $.env.get('CCSCX_NODE') || 'node'
  if (!valid()) return
  const home = await $.process.run([node, '-e', __REGISTRY_PATH_PROGRAM__, '--', common], { env: { CCSCX_HOME } })
  const registry = home.stdout.replace(/\r?\n$/, '')
  if (home.exitCode === 0 && registry) return `${registry}/${tasksDirName}`
}
