// Runs the local-only plugin eval suite (evals/, spec §13.3) against the plugin in plugin/.
// `ccsp -g gpt-6-luna claude --effort high plugin eval <dir>` reads the suite from `<dir>/evals/`, but the suite lives at the repo
// root so it never ships inside the plugin. So this stages a throwaway copy of plugin/ with the
// suite inside, runs the eval there with the arguments given, and copies the run's results back
// to evals/results/ (gitignored). It makes real model calls; it is never part of CI.
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const stage = mkdtempSync(join(tmpdir(), 'ccscx-plugin-evals-'))
const plugin = join(stage, 'ccscx')
let status = 1
try {
  cpSync(join(root, 'plugin'), plugin, { recursive: true })
  cpSync(join(root, 'evals'), join(plugin, 'evals'), { recursive: true, filter: (src) => !src.startsWith(join(root, 'evals', 'results')) })
  const r = spawnSync('ccsp', ['-g', 'gpt-6-luna', 'claude', '--effort', 'max', 'plugin', 'eval', plugin, ...process.argv.slice(2)], { stdio: 'inherit' })
  if (r.error) throw r.error
  status = r.status ?? 1
  const results = join(plugin, 'evals', 'results')
  if (existsSync(results)) cpSync(results, join(root, 'evals', 'results'), { recursive: true })
} finally {
  rmSync(stage, { recursive: true, force: true })
}
process.exit(status)
