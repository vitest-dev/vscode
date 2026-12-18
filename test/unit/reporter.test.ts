import { expect } from 'chai'
import type { RunnerTaskResultPack } from 'vitest'
import type { TestCase, Vitest } from 'vitest/node'
import type { VitestWorkerRPC, WorkerInitMetadata } from '../../packages/shared/src'
import { VSCodeReporter } from '../../packages/worker/src/reporter'

const failure = { state: 'fail', errors: [{ message: 'Assertion failed' }] } as const

function createReporter(fails: boolean) {
  const reporter = new VSCodeReporter({} as WorkerInitMetadata, false)
  const task = { id: 'test', type: 'test', fails }
  const updates: RunnerTaskResultPack[] = []

  reporter.initRpc({
    onTaskUpdate: (packs: RunnerTaskResultPack[]) => updates.push(...packs),
  } as unknown as VitestWorkerRPC)
  reporter.onInit({
    config: {},
    projects: [],
    state: { idMap: new Map([[task.id, task]]) },
  } as unknown as Vitest)

  return { reporter, task, updates }
}

describe('VS Code test.fails results', () => {
  it('does not send a provisional failure before an expected failure passes', () => {
    const { reporter, task, updates } = createReporter(true)

    reporter.onTaskUpdate([[task.id, { state: 'run' }, {}]])
    // Vitest 4.1 can send this before it inverts the expectation.
    reporter.onTaskUpdate([[task.id, { state: 'fail', errors: [...failure.errors] }, {}]])
    reporter.onTaskUpdate([[task.id, { state: 'pass' }, {}]])

    expect(updates.map(([, result]) => result?.state)).to.deep.equal(['run', 'pass'])
  })

  it('sends the final failure when a test expected to fail passes unexpectedly', () => {
    const { reporter, task, updates } = createReporter(true)
    const result = { state: 'fail', errors: [{ message: 'Expect test to fail' }] } as const

    reporter.onTaskUpdate([[task.id, { ...result, errors: [...result.errors] }, {}]])
    expect(updates).to.be.empty
    reporter.onTestCaseResult({
      task: { ...task, result },
      result: () => ({ state: 'failed' }),
    } as unknown as TestCase)

    expect(updates).to.deep.equal([[task.id, result, {}]])
  })

  it('continues to send regular failures immediately', () => {
    const { reporter, task, updates } = createReporter(false)

    reporter.onTaskUpdate([[task.id, { state: 'fail', errors: [...failure.errors] }, {}]])

    expect(updates).to.deep.equal([[task.id, failure, {}]])
  })
})
