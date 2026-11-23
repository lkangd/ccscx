// A fake app-server script: each Turn writes a file in the thread's cwd and ends with a final message.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defineScript } from '../../fake-app-server/script'

export default defineScript({
  async onTurn(turn) {
    writeFileSync(join(turn.cwd, `turn-${turn.turnIndex + 1}.txt`), 'done\n')
    await turn.message('Wrote the turn file.', 'final_answer')
  },
})
