// Named crash markers for process-level crash tests (spec §13.2, §11). Inert in production:
// only when CCSCX_TEST_CRASH_AT equals the name does the process SIGKILL itself, with no
// cleanup, exactly as a real crash would.

/** Name each point `<component>.<step>`, e.g. `crashPoint('commit.after-commit')`. */
export function crashPoint(name: string): void {
  if (process.env.CCSCX_TEST_CRASH_AT === name) process.kill(process.pid, 'SIGKILL')
}
