// Fails when the committed bundle doesn't match a fresh build of the current sources.
//
//   node scripts/check-bundle.mjs [bundle-path]    default: plugin/dist/ccscx.js
import { readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { buildBundle, bundlePath, root } from './build.mjs'

const target = process.argv[2] ? resolve(process.argv[2]) : bundlePath
const shown = relative(root, target) || target

let committed
try {
  committed = readFileSync(target, 'utf8')
} catch {
  console.error(`${shown} is missing. Run \`npm run build\` and commit it.`)
  process.exit(1)
}

const fresh = await buildBundle()
if (committed !== fresh) {
  console.error(`${shown} is stale: it doesn't match a fresh build. Run \`npm run build\` and commit it.`)
  process.exit(1)
}
console.log(`${shown} matches a fresh build.`)
