// Fails when either committed bundle doesn't match a fresh build of the current sources.
//
//   node scripts/check-bundle.mjs [cli-bundle-path] [hooks-bundle-path]
import { readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { buildBundle, buildPaneBundle, bundlePath, paneBundlePath, root } from './build.mjs'

const targets = [
  [process.argv[2] ? resolve(process.argv[2]) : bundlePath, buildBundle],
  [process.argv[3] ? resolve(process.argv[3]) : paneBundlePath, buildPaneBundle],
]

for (const [target, build] of targets) {
  const shown = relative(root, target) || target
  let committed
  try {
    committed = readFileSync(target, 'utf8')
  } catch {
    console.error(`${shown} is missing. Run \`npm run build\` and commit it.`)
    process.exit(1)
  }

  if (committed !== await build()) {
    console.error(`${shown} is stale: it doesn't match a fresh build. Run \`npm run build\` and commit it.`)
    process.exit(1)
  }
  console.log(`${shown} matches a fresh build.`)
}
