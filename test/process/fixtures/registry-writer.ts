// Rewrites one Task document in a loop, alternating very different sizes, then prints "done".
//   registry-writer <registry-dir> <count>
import { writeSync } from 'node:fs'
import { Registry } from '../../../src/registry/store'
import { makeTaskDoc } from '../../helpers/task-doc'

const [dir, count] = process.argv.slice(2)
const registry = new Registry(dir!)
for (let i = 0; i < Number(count); i++) {
  const size = i % 2 === 0 ? 200_000 : 10
  // The title encodes its own length, so a reader can tell a whole document from a torn one.
  registry.write(makeTaskDoc({ id: 'loop-0000', title: `${i}:${size}:${'x'.repeat(size)}` }))
}
writeSync(1, 'done\n')
