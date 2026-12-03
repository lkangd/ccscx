// The local-only `claude plugin eval` suite (evals/, outside the plugin so it never ships; spec §13.3): each case feeds the agent a
// recorded [ccscx] push and checks its next tool call. These checks keep the suite honest without
// running it: the pushes are the golden files, the mocked ccscx server lists the real tools, and
// every case carries the real server instructions. `npm run sync:evals` rewrites the generated parts.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { COMMANDS, MCP_TOOLS, toolDefinition } from '../../src/commands/table'
import { MCP_INSTRUCTIONS } from '../../src/mcp/instructions'

const EVALS = fileURLToPath(new URL('../../evals/', import.meta.url))
const GOLDEN = fileURLToPath(new URL('../golden/push/', import.meta.url))
const TOOL_PREFIX = 'mcp__plugin_ccscx_ccscx__'

/** How Claude Code puts a server's instructions into the system prompt. */
const INSTRUCTIONS_SECTION = `# MCP Server Instructions\n\nThe following MCP servers have provided instructions for how to use their tools and resources:\n\n## ccscx\n${MCP_INSTRUCTIONS}`

type Case = { name: string; dir: string; frontmatter: string; body: string; systemPrompt: string; graders: string[] }

function cases(): Case[] {
  return readdirSync(EVALS)
    .filter((d) => existsSync(join(EVALS, d, 'prompt.md')))
    .map((name) => {
      const dir = join(EVALS, name)
      const text = readFileSync(join(dir, 'prompt.md'), 'utf8')
      const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text)
      if (!m) throw new Error(`${name}/prompt.md has no frontmatter`)
      const [, frontmatter, body] = m as unknown as [string, string, string]
      const graderDir = join(dir, 'graders')
      const graders = existsSync(graderDir) ? readdirSync(graderDir).map((f) => readFileSync(join(graderDir, f), 'utf8')) : []
      return { name, dir, frontmatter, body: body.trim(), systemPrompt: blockScalar(frontmatter, 'append_system_prompt'), graders }
    })
}

/** A `key: |` block scalar, indented two spaces, as the suite writes them. */
function blockScalar(frontmatter: string, key: string): string {
  const lines = frontmatter.split('\n')
  const start = lines.indexOf(`${key}: |`)
  if (start < 0) return ''
  const out: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (line !== '' && !line.startsWith('  ')) break
    out.push(line.slice(2))
  }
  return out.join('\n').trimEnd()
}

const pushOf = (c: Case) => /^description: .*push: ([\w-]+\.txt)/m.exec(c.frontmatter)?.[1]

describe('plugin eval suite', () => {
  it('mocks the ccscx server with the real tools/list', () => {
    const saved = JSON.parse(readFileSync(join(EVALS, 'mocks/ccscx/_tools.json'), 'utf8')) as unknown
    expect(saved).toEqual({ tools: MCP_TOOLS.map(toolDefinition) })
  })

  it('answers every tool from a mock, and mocks only real tools', () => {
    const mocked = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.md') && !f.startsWith('_')).map((f) => f.slice(0, -3)) : [])
    expect(mocked(join(EVALS, 'mocks/ccscx')).sort()).toEqual(MCP_TOOLS.map((t) => t.name).sort())
    for (const c of cases()) for (const tool of mocked(join(c.dir, 'mocks/ccscx'))) expect(Object.keys(COMMANDS), `${c.name}: ${tool}`).toContain(tool)
  })

  it('gives every case the real server instructions, then its session context', () => {
    for (const c of cases()) {
      expect(c.systemPrompt.startsWith(`${INSTRUCTIONS_SECTION}\n\n# Session so far\n`), `${c.name}: run npm run sync:evals`).toBe(true)
    }
  })

  it('feeds each push case its golden push text', () => {
    for (const c of cases()) {
      const push = pushOf(c)
      if (push) expect(c.body, c.name).toBe(readFileSync(join(GOLDEN, push), 'utf8').trim())
    }
  })

  it('covers every push verb, a codex-not-logged-in error and a usage-limit finished', () => {
    const all = cases()
    const verbs = all.map((c) => (pushOf(c) ? /^\[ccscx\] Task \S+ "[^"]*" ([a-z -]+):/.exec(c.body)?.[1] : null))
    for (const verb of ['finished', 'asks', 'notifies', 'failed', 'moved', 'ask answered', 'cleaned up']) expect(verbs, verb).toContain(verb)
    expect(all.map(pushOf)).toContain('finished-usage-limit.txt')
    const errorMocks = all.flatMap((c) => {
      const dir = join(c.dir, 'mocks/ccscx')
      return existsSync(dir) ? readdirSync(dir).map((f) => readFileSync(join(dir, f), 'utf8')) : []
    })
    expect(errorMocks.some((m) => /^error: true$/m.test(m) && m.includes('"error": "codex-not-logged-in"'))).toBe(true)
  })

  it('shows the Task running in a notifies case, as it is when a Notify arrives', () => {
    // A `status` that reads idle with turn 1 done invites a follow-up `send` the push never asked for.
    const notifies = cases().filter((c) => / notifies: /.test(c.body.split('\n')[0] ?? ''))
    expect(notifies.length).toBeGreaterThan(0)
    for (const c of notifies) {
      const own = join(c.dir, 'mocks/ccscx/status.md')
      const status = JSON.parse(readFileSync(existsSync(own) ? own : join(EVALS, 'mocks/ccscx/status.md'), 'utf8')) as { status: string; turn?: string }
      expect(status, c.name).toMatchObject({ status: 'running', turn: expect.stringMatching(/^1 /) })
    }
  })

  it('answers a send to a held Task with the hold, and shows the hold in status, as the Supervisor does', () => {
    // A `send` mock that says `started` after a push that says the queue is held teaches the agent to skip the resume.
    const mock = (c: Case, tool: string) => {
      const own = join(c.dir, `mocks/ccscx/${tool}.md`)
      return JSON.parse(readFileSync(existsSync(own) ? own : join(EVALS, `mocks/ccscx/${tool}.md`), 'utf8')) as Record<string, unknown>
    }
    const held = cases().flatMap((c) => {
      const after = /^Queue held (after turn \d+ \([\w-]+\)): new sends wait until you resume it\.$/m.exec(c.body)?.[1]
      return after ? [{ c, after }] : []
    })
    expect(held.map(({ c }) => c.name)).toEqual(expect.arrayContaining(['finished-usage-limit-waits', 'finished-rate-limit-resends-once']))
    for (const { c, after } of held) {
      expect(mock(c, 'send'), c.name).toMatchObject({ queued: true, held: `the queue is held ${after}; queue(task=fix-login-redirect-k3f9, resume=true) runs it` })
      expect(mock(c, 'status'), c.name).toMatchObject({ status: 'idle', queue: { held: after, items: [] } })
    }
  })

  it('grades with tools the session has', () => {
    for (const c of cases()) {
      expect(c.graders.length, c.name).toBeGreaterThan(0)
      for (const g of c.graders) {
        for (const [, tool] of g.matchAll(/^\s*(?:tool|before|after): (\S+)$/gm)) {
          if (tool!.startsWith(TOOL_PREFIX)) expect(Object.keys(COMMANDS), `${c.name}: ${tool}`).toContain(tool!.slice(TOOL_PREFIX.length))
          else expect(['Bash', 'Skill', 'AskUserQuestion'], `${c.name}: ${tool}`).toContain(tool)
        }
      }
    }
  })

  it('keeps run results out of git, and the suite out of the plugin that ships', () => {
    const ignore = readFileSync(fileURLToPath(new URL('../../.gitignore', import.meta.url)), 'utf8')
    expect(ignore).toMatch(/^evals\/results\/$/m)
    expect(statSync(EVALS).isDirectory()).toBe(true)
    expect(existsSync(fileURLToPath(new URL('../../plugin/evals', import.meta.url)))).toBe(false)
  })
})
