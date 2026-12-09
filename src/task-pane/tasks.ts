import type { EngineInterface, McpToolResult } from 'claude-code'
import type { OwnerView } from '../core/owner-view'
import type { TaskDoc } from '../registry/types'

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

const homeNamespace = `
const { realpathSync } = require('node:fs')
const { resolve, join, dirname, basename } = require('node:path')
const { homedir } = require('node:os')
const { createHash } = require('node:crypto')
function canonical(path) {
  try { return realpathSync(path) } catch {
    const parent = dirname(path)
    return parent === path ? path : join(canonical(parent), basename(path))
  }
}
const home = canonical(resolve(process.env.CCSCX_HOME))
const defaultHome = canonical(resolve(process.env.HOME || homedir(), '.ccscx'))
console.log(home === defaultHome ? 'ccscx' : 'ccscx-' + createHash('sha256').update(home).digest('hex').slice(0, 12))
`

export async function registryTasksDir($: EngineInterface, valid: () => boolean): Promise<string | undefined> {
  const git = await $.process.run(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'])
  const common = git.stdout.trim()
  if (!valid() || git.exitCode !== 0 || !common) return
  let namespace = 'ccscx'
  if (await $.env.get('CCSCX_HOME')) {
    if (!valid()) return
    const node = await $.env.get('CCSCX_NODE') || 'node'
    if (!valid()) return
    const home = await $.process.run([node, '-e', homeNamespace])
    namespace = home.stdout.trim()
    if (home.exitCode !== 0 || !/^ccscx(?:-[0-9a-f]{12})?$/.test(namespace)) return
  }
  return `${common}/${namespace}/registry/tasks`
}

export type TaskRow = { id: string; title: string; createdAt: number }

export async function taskRow($: EngineInterface, dir: string | undefined, id: string): Promise<TaskRow | undefined> {
  const fallback = { id, title: id, createdAt: Infinity }
  if (!dir) return fallback
  try {
    const doc = JSON.parse(await $.fs.read(`${dir}/${id}.json`)) as Partial<TaskDoc>
    if (doc.status === 'cleaned-up') return
    const createdAt = typeof doc.createdAt === 'string' ? Date.parse(doc.createdAt) : NaN
    return { id, title: typeof doc.title === 'string' && doc.title ? doc.title : id, createdAt: Number.isFinite(createdAt) ? createdAt : Infinity }
  } catch {
    return fallback
  }
}
