import { expect, test } from 'vitest'

test('first', () => {
  expect('new first').toMatchInlineSnapshot(`"old first"`)
})

test('first and second', () => {
  expect('new second').toMatchInlineSnapshot(`"old second"`)
})
