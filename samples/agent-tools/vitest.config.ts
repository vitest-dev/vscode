import { defineConfig } from 'vitest/config'

if (process.env.VITEST_E2E_FAIL_TO_START) {
  throw new Error('VITEST_E2E_FAIL_TO_START is set')
}

export default defineConfig({})
