import { readdir, readFile, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { tryGit } from './git'
import { expandSharedPaths } from './shared-paths'

async function packageRoot(main: string, subpath: string): Promise<string> {
  let dir = subpath
  while (dir && dir !== '.') {
    if ((await stat(join(main, dir, 'package.json')).catch(() => null))?.isFile()) return dir
    dir = dirname(dir)
  }
  return ''
}

async function hookConfig(dir: string): Promise<boolean> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const configFile = /^(?:\.?lefthook\.(?:ya?ml|toml|json)|\.pre-commit-config\.yaml)$/
  if (entries.some((entry) => entry.isDirectory() && entry.name === '.husky' || entry.isFile() && configFile.test(entry.name))) return true
  if (!entries.some((entry) => entry.name === 'package.json' && entry.isFile())) return false
  try {
    return Object.hasOwn(JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')), 'husky')
  } catch {
    return false
  }
}

async function huskyScripts(main: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const path = await tryGit(['rev-parse', '--git-path', 'hooks'], { cwd: main, env })
  if (!path) return false
  const hooks = resolve(main, path.trimEnd())
  for (const entry of await readdir(hooks, { withFileTypes: true }).catch(() => [])) {
    if (entry.name.endsWith('.sample')) continue
    const script = join(hooks, entry.name)
    const target = entry.isSymbolicLink() ? await stat(script).catch(() => null) : entry
    if (target?.isFile() && /husky-run|husky\.sh/.test(await readFile(script, 'utf8').catch(() => ''))) return true
  }
  return false
}

export async function ignoredDependencyWarnings(main: string, subpath: string, patterns: string[], env: NodeJS.ProcessEnv, expanded?: string[]): Promise<string[]> {
  const pkg = await packageRoot(main, subpath)
  const roots = pkg ? ['', pkg] : ['']
  const missing: string[] = []
  for (const root of roots) {
    const path = join(root, 'node_modules')
    if (!(await stat(join(main, path)).catch(() => null))?.isDirectory()) continue
    expanded ??= (await expandSharedPaths(main, patterns)).paths
    if (expanded.some((shared) => path === shared || path.startsWith(shared + '/'))) continue
    if (await tryGit(['check-ignore', '-q', '--', path], { cwd: main, env }) !== null) missing.push(path)
  }
  if (!missing.length) return []
  const configs = await Promise.all(roots.map((root) => hookConfig(join(main, root))))
  const hooks = configs.some(Boolean) || await huskyScripts(main, env)
  const line = '"sharedPaths": [' + [...patterns, ...missing].map((path) => JSON.stringify(path)).join(', ') + ']'
  return [`The Worktree will lack gitignored ${missing.join(', ')}.${hooks ? ' Its commit hooks need these dependencies; commits will fail without them.' : ''} In .ccscx.json, set ${line}. Add any ignored generated directories the Task needs, too.`]
}
