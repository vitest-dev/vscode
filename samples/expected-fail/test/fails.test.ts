import { expect, test } from 'vitest'

// Vitest throttles task updates by 100ms, a slower test
// reports "fail" before the result is inverted
const wait = () => new Promise((resolve) => setTimeout(resolve, 250))

test.fails('expected failure', async () => {
  await wait()
  expect(1 + 1).toBe(3)
})

test.fails('unexpected pass', async () => {
  await wait()
  expect(1 + 1).toBe(2)
})
