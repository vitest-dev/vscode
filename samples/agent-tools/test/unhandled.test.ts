import { expect, test } from 'vitest'

test('passes', async () => {
  Promise.reject(new Error('nobody handles me'))
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(1).toBe(1)
})
