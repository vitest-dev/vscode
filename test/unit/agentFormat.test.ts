import type { RunnerTestFile } from 'vitest'
import { expect } from 'chai'
import { formatOutcome } from '../../packages/extension/src/agent/format'

function createFile(tasks: any[], result: any = { state: 'pass' }) {
  return { type: 'suite', name: 'a.test.ts', filepath: '/a.test.ts', tasks, result } as any
}

describe('formatOutcome', () => {
  it('prints the full name, the location and the message of a failed test', () => {
    const file: RunnerTestFile = createFile([
      {
        type: 'suite',
        name: 'suite',
        tasks: [
          { type: 'test', name: 'passes', result: { state: 'pass' } },
          { type: 'test', name: 'todo', mode: 'todo' },
          {
            type: 'test',
            name: 'fails',
            location: { line: 5, column: 1 },
            result: {
              state: 'fail',
              errors: [
                {
                  name: 'AssertionError',
                  message: 'custom message: expected 1 to be 2',
                  diff: '- 2\n+ 1',
                  stacks: [{ file: '/a.test.ts', line: 6, column: 3, method: '' }],
                },
              ],
            },
          },
        ],
      },
    ])
    const output = formatOutcome({ files: [file], unhandledErrors: [] })
    expect(output).to.include('1 passed, 1 failed, 1 skipped, 0 unhandled errors')
    expect(output).to.include('FAIL /a.test.ts:5 > suite > fails')
    expect(output).to.include('AssertionError: custom message: expected 1 to be 2')
    expect(output).to.include('- 2\n+ 1')
    expect(output).to.include('  at /a.test.ts:6:3')
  })

  it('prints errors of files that failed to import', () => {
    const file = createFile([], {
      state: 'fail',
      errors: [{ name: 'Error', message: 'no module' }],
    })
    const output = formatOutcome({ files: [file], unhandledErrors: [] })
    expect(output).to.include('FAIL /a.test.ts\nError: no module')
  })

  it('limits the size of the output', () => {
    const errors = [{ name: 'Error', message: 'x'.repeat(50_000) }]
    const tasks = Array.from({ length: 30 }, (_, i) => ({
      type: 'test',
      name: `test ${i}`,
      result: { state: 'fail', errors },
    }))
    const output = formatOutcome({ files: [createFile(tasks)], unhandledErrors: [] })
    expect(output).to.include('30 failed')
    expect(output).to.include('10 more failures are not shown')
    expect(output.length).to.be.lessThan(100_000)
  })
})
