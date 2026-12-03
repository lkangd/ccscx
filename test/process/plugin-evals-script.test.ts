// scripts/plugin-evals.mjs (`npm run test:plugin-evals`) stages plugin/ with evals/ inside, runs the eval there and copies the
// run's results back to evals/results/. The staged copy is deleted on exit, so the paths the eval itself prints are gone by then:
// the script must print where the results ended up. Run here against a fake `ccsp` on PATH, in a throwaway copy of the repo layout,
// so no model is called and the real evals/results/ is untouched.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { runNode } from '../helpers/bundle'
import { tempDir } from '../helpers/git'

const script = fileURLToPath(new URL('../../scripts/plugin-evals.mjs', import.meta.url))
const RUN = '2026-12-02T09-53-22-551Z'

/** A repo root with the script, a plugin and a suite, and a bin dir whose `ccsp` plays `claude plugin eval`. */
function fixture() {
  const root = tempDir()
  mkdirSync(join(root, 'scripts'))
  copyFileSync(script, join(root, 'scripts/plugin-evals.mjs'))
  mkdirSync(join(root, 'plugin/.claude-plugin'), { recursive: true })
  writeFileSync(join(root, 'plugin/.claude-plugin/plugin.json'), '{"name":"ccscx"}\n')
  mkdirSync(join(root, 'evals/some-case'), { recursive: true })
  writeFileSync(join(root, 'evals/some-case/prompt.md'), 'a case\n')
  const bin = tempDir()
  const argv = join(bin, 'argv')
  // The eval writes <plugin>/evals/results/<run>/, prints its staged report path, and exits 1 when a case failed.
  writeFileSync(
    join(bin, 'ccsp'),
    [
      '#!/bin/sh',
      `printf '%s\\n' "$@" > '${argv}'`,
      'dir="$8"',
      `out="$dir/evals/results/${RUN}"`,
      'mkdir -p "$out"',
      'echo "<html>report</html>" > "$out/report.html"',
      'echo "{\\"schemaVersion\\": 1}" > "$out/aggregate-result.json"',
      'echo "Report: $out/report.html"',
      'exit "$FAKE_EVAL_STATUS"',
      '',
    ].join('\n'),
  )
  chmodSync(join(bin, 'ccsp'), 0o755)
  const run = (status: number, args: string[] = []) =>
    runNode(join(root, 'scripts/plugin-evals.mjs'), args, { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_EVAL_STATUS: String(status) } })
  return { root, argv, run }
}

/** The paths printed after `label:`. */
const printed = (stdout: string, label: string) => [...stdout.matchAll(new RegExp(`^${label}: (.+)$`, 'gm'))].map((m) => m[1]!)

describe('npm run test:plugin-evals (scripts/plugin-evals.mjs)', () => {
  it('prints the copied report and aggregate result, which exist after it exits, and keeps a failed case’s exit code', async () => {
    const f = fixture()
    const r = await f.run(1)
    expect(r.code).toBe(1)
    const report = join(f.root, 'evals/results', RUN, 'report.html')
    const aggregate = join(f.root, 'evals/results', RUN, 'aggregate-result.json')
    expect(printed(r.stdout, 'Report')).toContain(report)
    expect(printed(r.stdout, 'Aggregate result')).toContain(aggregate)
    expect(readFileSync(report, 'utf8')).toContain('report')
    expect(existsSync(aggregate)).toBe(true)
  })

  it('prints them on success too, and exits 0', async () => {
    const f = fixture()
    const r = await f.run(0)
    expect(r.code).toBe(0)
    expect(printed(r.stdout, 'Report')).toContain(join(f.root, 'evals/results', RUN, 'report.html'))
  })

  it('runs the eval on the staged plugin with the user’s runner command and the arguments given', async () => {
    const f = fixture()
    await f.run(0, ['--case', 'some-case'])
    const argv = readFileSync(f.argv, 'utf8').trimEnd().split('\n')
    expect(argv.slice(0, 6)).toEqual(['-g', 'gpt-6-luna', 'claude', '--effort', 'max', 'plugin'])
    expect(argv[6]).toBe('eval')
    expect(argv.slice(8)).toEqual(['--case', 'some-case'])
  })
})
