import { describe, expect, it } from 'vitest'
import { run } from '../../src/dispatch'
import { VERSION } from '../../src/version'

function capture() {
  const out = { stdout: '', stderr: '' }
  const io = {
    stdout: { write: (s: string) => (out.stdout += s) },
    stderr: { write: (s: string) => (out.stderr += s) },
    env: {},
  }
  return { io, out }
}

describe('subcommand dispatch', () => {
  it('prints the version', async () => {
    const { io, out } = capture()
    expect(await run(['--version'], io)).toBe(0)
    expect(out.stdout).toBe(`${VERSION}\n`)
  })

  it('prints usage naming the entry points for --help', async () => {
    const { io, out } = capture()
    expect(await run(['--help'], io)).toBe(0)
    for (const cmd of ['mcp', 'supervisor', 'list', 'launch', 'doctor']) expect(out.stdout).toContain(cmd)
  })

  it('fails an unknown command as a usage error (exit 2)', async () => {
    const { io, out } = capture()
    expect(await run(['frobnicate'], io)).toBe(2)
    expect(out.stderr).toContain("unknown command 'frobnicate'")
  })

  it.each(['mcp', 'supervisor', 'list', 'show', 'launch', 'send', 'steer', 'reply', 'interrupt', 'queue',
    'cleanup', 'tail', 'logs', 'prune', 'doctor', 'path'])('knows %s (a stub for now)', async (cmd) => {
    const { io, out } = capture()
    expect(await run([cmd], io)).toBe(1)
    expect(out.stderr).toContain(`ccscx ${cmd}: not implemented yet`)
  })
})
