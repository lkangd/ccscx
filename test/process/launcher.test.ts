// How Claude Code starts the MCP server: plugin/.mcp.json runs plugin/run.sh, which picks a Node 22+
// even when the repo's version manager put an older `node` first on PATH.
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { VERSION } from '../../src/version'
import { shortTempDir, tempDir } from '../helpers/git'

const pluginRoot = fileURLToPath(new URL('../../plugin', import.meta.url))

/** A fake `node` at `path`: answers `--version` with `version`, and otherwise prints which one ran and with what. */
function fakeNode(path: string, version: string): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; exit 0; fi\necho "ran ${path} $*"\n`)
  chmodSync(path, 0o755)
  return path
}

describe('plugin/.mcp.json', () => {
  it('starts a server that answers initialize when the node on PATH is too old but nvm has Node 22+', async () => {
    const home = tempDir()
    const oldBin = join(tempDir(), 'bin')
    fakeNode(join(oldBin, 'node'), 'v14.18.1')
    const nvmNode = join(home, '.nvm', 'versions', 'node', `v${process.versions.node}`, 'bin', 'node')
    mkdirSync(dirname(nvmNode), { recursive: true })
    symlinkSync(process.execPath, nvmNode)

    const manifest = JSON.parse(readFileSync(join(pluginRoot, '.mcp.json'), 'utf8')) as {
      mcpServers: { ccscx: { command: string; args: string[] } }
    }
    const { command, args } = manifest.mcpServers.ccscx
    const expand = (s: string) => s.replaceAll('${CLAUDE_PLUGIN_ROOT}', pluginRoot)
    const env: NodeJS.ProcessEnv = { HOME: home, PATH: `${oldBin}:/usr/bin:/bin`, CCSCX_HOME: shortTempDir(), HOMEBREW_PREFIX: tempDir() }
    const child = spawn(expand(command), args.map(expand), { cwd: home, env, stdio: ['pipe', 'pipe', 'pipe'] })
    try {
      let stdout = ''
      let stderr = ''
      child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d))
      const reply = new Promise<string>((resolve, reject) => {
        child.stdout.setEncoding('utf8').on('data', (d: string) => {
          stdout += d
          if (stdout.includes('\n')) resolve(stdout.slice(0, stdout.indexOf('\n')))
        })
        child.on('close', (code) => reject(new Error(`exited ${code} before replying; stdout: ${stdout} stderr: ${stderr}`)))
      })
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } })}\n`,
      )
      const msg = JSON.parse(await reply) as { id: number; result: { serverInfo: { name: string; version: string } } }
      expect(msg.result.serverInfo).toEqual({ name: 'ccscx', version: VERSION })
    } finally {
      child.kill('SIGKILL')
    }
  })
})

describe('plugin/run.sh', () => {
  /** Runs `sh plugin/run.sh ...args` in an isolated HOME, with `PATH` = `pathDirs` + the system dirs. */
  function launch(home: string, args: string[], opts: { pathDirs?: string[]; env?: NodeJS.ProcessEnv } = {}) {
    const env = { HOME: home, PATH: [...(opts.pathDirs ?? []), '/usr/bin', '/bin'].join(':'), HOMEBREW_PREFIX: join(home, 'brew'), ...opts.env }
    return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn('sh', [join(pluginRoot, 'run.sh'), ...args], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d))
      child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d))
      child.on('error', reject)
      child.on('close', (code) => resolve({ code, stdout, stderr }))
    })
  }
  const bundle = join(pluginRoot, 'dist', 'ccscx.js')

  it('runs the newest nvm Node 22+ by version, not by name, when PATH has an old one', async () => {
    const home = tempDir()
    const oldBin = join(home, 'old')
    fakeNode(join(oldBin, 'node'), 'v14.18.1')
    const nvm = join(home, '.nvm', 'versions', 'node')
    for (const v of ['v20.19.4', 'v22.10.0', 'v22.9.0', 'v18.20.4']) fakeNode(join(nvm, v, 'bin', 'node'), v)

    const r = await launch(home, ['list', '--json'], { pathDirs: [oldBin] })

    expect(r).toEqual({ code: 0, stdout: `ran ${join(nvm, 'v22.10.0', 'bin', 'node')} ${bundle} list --json\n`, stderr: '' })
  })

  it.each([
    ['fnm', 'Library/Application Support/fnm/node-versions/v22.3.0/installation/bin/node', 'v22.3.0'],
    ['fnm (XDG)', '.local/share/fnm/node-versions/v22.3.0/installation/bin/node', 'v22.3.0'],
    ['volta', '.volta/tools/image/node/22.3.0/bin/node', 'v22.3.0'],
    ['asdf', '.asdf/installs/nodejs/22.3.0/bin/node', 'v22.3.0'],
    ['mise', '.local/share/mise/installs/node/22.3.0/bin/node', 'v22.3.0'],
    ['Homebrew', 'brew/bin/node', 'v24.1.0'],
    ['Homebrew keg', 'brew/opt/node@22/bin/node', 'v22.3.0'],
  ])('finds a Node 22+ installed by %s', async (_, rel, version) => {
    const home = tempDir()
    const node = fakeNode(join(home, rel), version)

    const r = await launch(home, ['mcp'])

    expect(r).toEqual({ code: 0, stdout: `ran ${node} ${bundle} mcp\n`, stderr: '' })
  })

  it('runs CCSCX_NODE over a newer node on PATH', async () => {
    const home = tempDir()
    const pathBin = join(home, 'path-bin')
    fakeNode(join(pathBin, 'node'), 'v24.1.0')
    const chosen = fakeNode(join(home, 'chosen', 'node'), 'v22.3.0')

    const r = await launch(home, ['mcp'], { pathDirs: [pathBin], env: { CCSCX_NODE: chosen } })

    expect(r).toEqual({ code: 0, stdout: `ran ${chosen} ${bundle} mcp\n`, stderr: '' })
  })

  it('refuses a CCSCX_NODE older than 22 instead of falling back to the node on PATH', async () => {
    const home = tempDir()
    const pathBin = join(home, 'path-bin')
    fakeNode(join(pathBin, 'node'), 'v24.1.0')
    const chosen = fakeNode(join(home, 'chosen', 'node'), 'v20.19.4')

    const r = await launch(home, ['mcp'], { pathDirs: [pathBin], env: { CCSCX_NODE: chosen } })

    expect(r).toEqual({
      code: 1,
      stdout: '',
      stderr: `ccscx: node-unsupported: CCSCX_NODE is ${chosen} (v20.19.4), but ccscx needs Node 22 or later. Point CCSCX_NODE at a Node 22+, or unset it.\n`,
    })
  })

  it('refuses a CCSCX_NODE that is not a runnable node', async () => {
    const home = tempDir()
    const missing = join(home, 'nope', 'node')

    const r = await launch(home, ['mcp'], { env: { CCSCX_NODE: missing } })

    expect(r).toEqual({
      code: 1,
      stdout: '',
      stderr: `ccscx: node-unsupported: CCSCX_NODE is ${missing} (not a runnable node), but ccscx needs Node 22 or later. Point CCSCX_NODE at a Node 22+, or unset it.\n`,
    })
  })

  it('names the old node on PATH when no Node 22+ is installed anywhere', async () => {
    const home = tempDir()
    const oldBin = join(home, 'old')
    const old = fakeNode(join(oldBin, 'node'), 'v14.18.1')
    fakeNode(join(home, '.nvm', 'versions', 'node', 'v20.19.4', 'bin', 'node'), 'v20.19.4')

    const r = await launch(home, ['mcp'], { pathDirs: [oldBin] })

    expect(r).toEqual({
      code: 1,
      stdout: '',
      stderr: `ccscx: node-unsupported: ccscx needs Node 22 or later, but the node on PATH is ${old} (v14.18.1), and nvm, fnm, volta, asdf, mise and Homebrew have none. Install Node 22+, or set CCSCX_NODE to one.\n`,
    })
  })

  it('says so when there is no node on PATH and none installed', async () => {
    const r = await launch(tempDir(), ['mcp'])

    expect(r).toEqual({
      code: 1,
      stdout: '',
      stderr: `ccscx: node-unsupported: ccscx needs Node 22 or later, but there is no node on PATH, and nvm, fnm, volta, asdf, mise and Homebrew have none. Install Node 22+, or set CCSCX_NODE to one.\n`,
    })
  })
})
