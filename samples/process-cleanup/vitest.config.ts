import { appendFileSync } from 'node:fs'
import { defineConfig } from 'vitest/config'

// the config is loaded by the worker process, the e2e test checks that it exits
appendFileSync(new URL('./processes.txt', import.meta.url), `${process.pid} ${process.ppid}\n`)

if (process.env.VITEST_E2E_FAIL_TO_START) {
  throw new Error('VITEST_E2E_FAIL_TO_START is set')
}

export default defineConfig({})
