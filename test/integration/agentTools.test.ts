import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { expect } from 'chai'
import * as vscode from 'vscode'

describe('agent tools', () => {
  const root = vscode.workspace.workspaceFolders![0].uri.fsPath
  const file = (path: string) => resolve(root, path)
  // CI also runs these tests with Vitest 3
  const vitestVersion: string = createRequire(file('package.json'))('vitest/package.json').version
  const isLegacy = Number(vitestVersion.split('.')[0]) < 4

  async function invoke(name: string, input: object, token?: vscode.CancellationToken) {
    const result = await vscode.lm.invokeTool(
      name,
      { input, toolInvocationToken: undefined },
      token,
    )
    return result.content.map((part) => (part as vscode.LanguageModelTextPart).value).join('\n')
  }

  async function getError(promise: Promise<unknown>) {
    return promise.then(
      () => expect.fail('expected the tool to fail'),
      (error) => String(error.message),
    )
  }

  before(async () => {
    await vscode.extensions.getExtension('vitest.explorer')!.activate()
  })

  describe('vitest_runRelatedTests', () => {
    it('runs only the tests that import the file', async () => {
      const output = await invoke('vitest_runRelatedTests', { files: [file('src/math.ts')] })
      expect(output).to.equal(
        '1 passed, 0 failed, 0 skipped, 0 unhandled errors in 1 test file(s).',
      )
    })

    it('does not report success if nothing imports the file', async () => {
      const output = await invoke('vitest_runRelatedTests', { files: [file('src/unused.ts')] })
      expect(output).to.include('No tests import these files')
    })

    it('reports unhandled errors when every test passes', async () => {
      const output = await invoke('vitest_runRelatedTests', {
        files: [file('test/unhandled.test.ts')],
      })
      expect(output).to.include('1 passed, 0 failed, 0 skipped, 1 unhandled errors')
      expect(output).to.include('The run failed because of unhandled errors')
      expect(output).to.include('nobody handles me')
      expect(output).to.match(/unhandled\.test\.ts:4:\d+/)
    })

    it('rejects files that are missing or are not covered by a config', async () => {
      expect(
        await getError(invoke('vitest_runRelatedTests', { files: [file('src/missing.ts')] })),
      ).to.include('does not exist')
      expect(await getError(invoke('vitest_runRelatedTests', { files: [__filename] }))).to.include(
        'No Vitest config is loaded',
      )
    })

    it('does not start a queued run that was cancelled', async () => {
      const source = new vscode.CancellationTokenSource()
      const start = Date.now()
      const running = invoke('vitest_runRelatedTests', { files: [file('src/math.ts')] })
      const queued = getError(
        invoke('vitest_runRelatedTests', { files: [file('test/slow.test.ts')] }, source.token),
      )
      setTimeout(() => source.cancel(), 50)
      await queued
      expect(await running).to.include('1 passed')

      const output = await invoke('vitest_runRelatedTests', { files: [file('src/math.ts')] })
      expect(output).to.include('1 passed')
      expect(Date.now() - start).to.be.lessThan(20_000)
    })

    for (const delay of [200, 500, 1500]) {
      it(`stops when the request is cancelled after ${delay}ms`, async () => {
        const source = new vscode.CancellationTokenSource()
        // the sample test takes 30 seconds
        const files = [file('test/slow.test.ts')]
        const start = Date.now()
        const running = getError(invoke('vitest_runRelatedTests', { files }, source.token))
        const queued = getError(invoke('vitest_runRelatedTests', { files }, source.token))
        setTimeout(() => source.cancel(), delay)
        await Promise.all([running, queued])

        // the queue is not blocked by the cancelled runs
        const output = await invoke('vitest_runRelatedTests', { files: [file('src/math.ts')] })
        expect(output).to.include('1 passed')
        expect(Date.now() - start).to.be.lessThan(20_000)
      })
    }

    it('stops when Vitest ignores the cancellation', async () => {
      const config = vscode.workspace.getConfiguration('vitest')
      const target = vscode.ConfigurationTarget.Global
      // Vitest forgets about the cancellation if it is requested before the tests start
      await config.update('nodeEnv', { VITEST_E2E_SLOW_START: 'true' }, target)
      try {
        const source = new vscode.CancellationTokenSource()
        const start = Date.now()
        const running = getError(
          invoke('vitest_runRelatedTests', { files: [file('test/slow.test.ts')] }, source.token),
        )
        setTimeout(() => source.cancel(), 4_000)
        await running
        await config.update('nodeEnv', undefined, target)

        const output = await invoke('vitest_runRelatedTests', { files: [file('src/math.ts')] })
        expect(output).to.include('1 passed')
        expect(Date.now() - start).to.be.lessThan(14_000)
      } finally {
        await config.update('nodeEnv', undefined, target)
      }
    })

    it('reports why Vitest failed to start', async () => {
      const config = vscode.workspace.getConfiguration('vitest')
      const target = vscode.ConfigurationTarget.Global
      await config.update('nodeEnv', { VITEST_E2E_FAIL_TO_START: 'true' }, target)
      try {
        const output = await invoke('vitest_runRelatedTests', { files: [file('src/math.ts')] })
        expect(output).to.include('this is not a passing result')
        expect(output).to.include('VITEST_E2E_FAIL_TO_START is set')
      } finally {
        await config.update('nodeEnv', undefined, target)
      }
    })
  })

  describe('vitest_updateSnapshots', () => {
    const testFile = file('test/snapshot.test.ts')
    const original = readFileSync(testFile, 'utf-8')
    afterEach(() => writeFileSync(testFile, original))

    it('updates only the requested test', async () => {
      const output = await invoke('vitest_updateSnapshots', {
        files: [testFile],
        testNames: ['first'],
      })
      expect(output).to.include('1 passed, 0 failed')
      const content = readFileSync(testFile, 'utf-8')
      expect(content).to.include('`"new first"`')
      expect(content).to.include('`"old second"`')
    })

    it('does not update anything if one of the tests is not found', async () => {
      const error = await getError(
        invoke('vitest_updateSnapshots', { files: [testFile], testNames: ['first', 'unknown'] }),
      )
      expect(error).to.include('These tests do not exist: unknown')
      expect(error).to.include('first and second')
      expect(readFileSync(testFile, 'utf-8')).to.equal(original)
    })

    it('works with a file that was just created', async () => {
      const newFile = file('test/created.test.ts')
      writeFileSync(newFile, original)
      try {
        const output = await invoke('vitest_updateSnapshots', { files: [newFile] })
        expect(output).to.include('2 passed, 0 failed')
        expect(readFileSync(newFile, 'utf-8')).to.include('`"new second"`')
      } finally {
        if (existsSync(newFile)) rmSync(newFile)
      }
    })
  })

  describe('vitest_inspectModule', () => {
    before(function () {
      if (isLegacy) this.skip()
    })

    it('returns import timings of a test file', async () => {
      const output = await invoke('vitest_inspectModule', { file: file('test/math.test.ts') })
      expect(output).to.match(/- \.\.\/src\/math \(line 2\): total [\d.]+ms/)
      expect(output).to.include('samples/agent-tools/src/math.ts')
      expect(output).to.not.include('Code executed in')
      expect(output).to.include('1 passed')
    })

    it('returns the transformed code of a source file', async () => {
      const output = await invoke('vitest_inspectModule', {
        file: file('src/math.ts'),
        includeCode: true,
      })
      expect(output).to.include('Code executed in')
      expect(output).to.include('const sum = (a, b) => a + b')
      expect(output).to.include('1 passed')
    })
  })

  describe('built-in "runTests" tool', () => {
    before(function () {
      if (!vscode.lm.tools.some((tool) => tool.name === 'runTests')) this.skip()
    })

    it('sees unhandled errors', async () => {
      const output = await invoke('runTests', { files: [file('test/unhandled.test.ts')] })
      expect(output).to.include('failed=1')
      expect(output).to.include('nobody handles me')
    })

    it('sees why Vitest failed to start', async () => {
      const config = vscode.workspace.getConfiguration('vitest')
      const target = vscode.ConfigurationTarget.Global
      await config.update('nodeEnv', { VITEST_E2E_FAIL_TO_START: 'true' }, target)
      try {
        const output = await invoke('runTests', { files: [file('test/math.test.ts')] })
        expect(output).to.include('VITEST_E2E_FAIL_TO_START is set')
      } finally {
        await config.update('nodeEnv', undefined, target)
      }
    })
  })
})
