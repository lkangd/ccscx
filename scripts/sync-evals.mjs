// Refreshes the generated parts of the plugin eval suite (plugin/evals/) from the built bundle:
// the mocked ccscx server's `_tools.json` (its real tools/list) and, in every case's
// `append_system_prompt`, the server instructions as Claude Code shows them. The case's own
// `# Session so far` context is kept. Run `npm run build` first; test/unit/plugin-evals.test.ts
// fails until the suite matches the source.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const evals = join(root, 'plugin/evals')
const MARKER = '# Session so far'

/** initialize + tools/list against the bundle's MCP server, in a throwaway CCSCX_HOME outside any repo. */
async function serverFacts() {
  const home = mkdtempSync(join(tmpdir(), 'ccscx-sync-evals-'))
  try {
    const child = spawn(process.execPath, [join(root, 'plugin/dist/ccscx.js'), 'mcp'], {
      cwd: home,
      env: { PATH: process.env.PATH, HOME: home, CCSCX_HOME: home },
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    const replies = new Map()
    let buf = ''
    const done = new Promise((resolve, reject) => {
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (d) => {
        buf += d
        for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
          const msg = JSON.parse(buf.slice(0, i))
          buf = buf.slice(i + 1)
          replies.set(msg.id, msg.result)
          if (replies.size === 2) resolve()
        }
      })
      child.on('exit', (code) => reject(new Error(`ccscx mcp exited ${code} before answering`)))
    })
    const send = (msg) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`)
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'sync-evals', version: '0' } } })
    send({ method: 'notifications/initialized' })
    send({ id: 2, method: 'tools/list' })
    await done
    child.stdin.end()
    return { instructions: replies.get(1).instructions, tools: replies.get(2).tools }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

const { instructions, tools } = await serverFacts()
const section = `# MCP Server Instructions\n\nThe following MCP servers have provided instructions for how to use their tools and resources:\n\n## ccscx\n${instructions}`

writeFileSync(join(evals, 'mocks/ccscx/_tools.json'), `${JSON.stringify({ tools }, null, 2)}\n`)

for (const name of readdirSync(evals)) {
  const file = join(evals, name, 'prompt.md')
  if (!existsSync(file)) continue
  const text = readFileSync(file, 'utf8')
  const lines = text.split('\n')
  const start = lines.indexOf('append_system_prompt: |')
  if (start < 0) throw new Error(`${name}/prompt.md: no append_system_prompt block`)
  let end = start + 1
  while (end < lines.length && (lines[end] === '' || lines[end].startsWith('  '))) end++
  const block = lines.slice(start + 1, end).map((l) => l.slice(2)).join('\n')
  const at = block.indexOf(MARKER)
  if (at < 0) throw new Error(`${name}/prompt.md: append_system_prompt has no "${MARKER}" section`)
  const next = `${section}\n\n${block.slice(at).trimEnd()}`
  const indented = next.split('\n').map((l) => (l ? `  ${l}` : ''))
  writeFileSync(file, [...lines.slice(0, start + 1), ...indented, ...lines.slice(end)].join('\n'))
}
console.log(`synced ${tools.length} tools and the instructions (${instructions.length} chars) into plugin/evals`)
