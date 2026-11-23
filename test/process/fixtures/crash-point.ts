// Prints, passes the crash point 'fixture.middle', prints again.
import { writeSync } from 'node:fs'
import { crashPoint } from '../../../src/core/crash'

writeSync(1, 'before\n')
crashPoint('fixture.middle')
writeSync(1, 'after\n')
