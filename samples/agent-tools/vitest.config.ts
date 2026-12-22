import { defineConfig } from 'vitest/config'

if (process.env.VITEST_E2E_FAIL_TO_START) {
  throw new Error('VITEST_E2E_FAIL_TO_START is set')
}

// Vitest waits for the reporters before it starts the tests
const slowStart = {
  onTestRunStart: () => new Promise<void>((resolve) => setTimeout(resolve, 15_000)),
}

export default defineConfig({
  test: {
    reporters: process.env.VITEST_E2E_SLOW_START ? [slowStart] : [],
  },
})
