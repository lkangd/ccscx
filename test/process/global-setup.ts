import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// Process tests run the real bundle, so build it from the current sources first.
export default function setup(): void {
  const build = fileURLToPath(new URL('../../scripts/build.mjs', import.meta.url))
  execFileSync(process.execPath, [build], { stdio: 'inherit' })
}
