import { readFileSync } from 'node:fs'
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

  it('every human CLI command in --help is named in the README', async () => {
    const { io, out } = capture()
    await run(['--help'], io)
    const cmds = [...out.stdout.matchAll(/^ {2}([a-z]+) {2,}/gm)].map((m) => m[1]!).filter((c) => c !== 'mcp' && c !== 'supervisor')
    expect(cmds).toContain('doctor')
    const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8')
    const cli = readme.split('\n').find((l) => l.startsWith('The human CLI is a second view'))!
    expect(cmds.filter((c) => !new RegExp(`\`(ccscx )?${c}[\` ]`).test(cli))).toEqual([])
  })
})
