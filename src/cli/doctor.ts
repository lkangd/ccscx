// `ccscx doctor [--json] [-C <path>]` (spec §11, §12): report-only. Unlike every other command it
// also runs outside a repo, where it reports `not-a-repo` as a failed check. Exit 0 when nothing
// failed (warnings included), 3 when a check failed, 2 for a usage error.
import { resolve } from 'node:path'
import type { Handler } from '../dispatch'
import { doctorText, runDoctor } from '../doctor/doctor'

const USAGE = 'ccscx doctor [--json] [-C <path>]'

export const doctorCommand: Handler = async (args, io) => {
  let json = false
  let dir = '.'
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === '--json') json = true
    else if (a === '-C' && args[i + 1] !== undefined) dir = args[++i]!
    else {
      io.stderr.write(`ccscx doctor: ${a === '-C' ? '-C needs a value' : `unexpected argument '${a}'`}\nUsage: ${USAGE}\n`)
      return 2
    }
  }
  const report = await runDoctor({ cwd: resolve(io.cwd ?? process.cwd(), dir), env: io.env })
  io.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : doctorText(report))
  return report.ok ? 0 : 3
}
