// A Supervisor client process: connects (spawning the Supervisor from the given bundle if none
// answers), prints the hello result as one JSON line, stays connected for holdMs, then exits.
//   client <repo-dir> <bundle-path> <hold-ms>
import { writeSync } from 'node:fs'
import { connectSupervisor } from '../../../src/supervisor/client'

async function main() {
  const [repoDir, bundlePath, holdMs] = process.argv.slice(2)
  const client = await connectSupervisor({ cwd: repoDir!, bundlePath: bundlePath! })
  writeSync(1, `${JSON.stringify(client.hello)}\n`)
  await new Promise((r) => setTimeout(r, Number(holdMs)))
  await client.close()
}

main().catch((err) => {
  writeSync(2, `${err instanceof Error ? err.stack : String(err)}\n`)
  process.exit(1)
})
