import { defineScript } from '../../fake-app-server/script'

export default defineScript({ async onTurn(turn) {
  await turn.fileChange([{ path: 'large.txt', kind: { type: 'add' }, diff: '+' + 'x'.repeat(1024 * 1024) }])
  await turn.message('After the large patch.', 'final_answer')
} })
