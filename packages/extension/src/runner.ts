import type { ParsedStack, RunnerTask, RunnerTaskResult, RunnerTestFile, TestError } from 'vitest'
import type { ExtensionTestSpecification, ExtensionUnhandledError } from 'vitest-vscode-shared'
import type { RunHandle, VitestProcessAPI } from './apiProcess'
import type { ExtensionDiagnostic } from './diagnostic'
import type { ImportsBreakdownProvider } from './importsBreakdownProvider'
import type { TestTree } from './testTree'
import type { TraceViewManager } from './traceView'
import crypto from 'node:crypto'
import path from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { basename, normalize, relative } from 'pathe'
import { normalizeDriveLetter } from 'vitest-vscode-shared'
import * as vscode from 'vscode'
import { getConfig } from './config'
import { coverageContext } from './coverage'
import { log } from './log'
import { getTestData, TestCase, TestFile, TestFolder, TestSuite } from './testTreeData'
import { getErrorMessage, showVitestError } from './utils'

// Local copy of `getTasks` from `@vitest/runner/utils`. The extension host
// must not bundle `@vitest/runner` because the extension supports multiple
// Vitest majors and the bundled copy would not match the user's version.
function getTasks(task: RunnerTask): RunnerTask[] {
  if (task.type === 'test') {
    return [task]
  }
  return [task, ...task.tasks.flatMap(getTasks)]
}

export interface TestRunObserver {
  onFinished?: (files: RunnerTestFile[], unhandledErrors: ExtensionUnhandledError[]) => void
  onError?: (error: Error) => void
  /** Called after the tests finished, but before the process is closed. */
  beforeDispose?: (api: VitestProcessAPI) => Promise<void>
}

// Vitest <5 can report the failure of `test.fails` before it inverts the result,
// and VS Code doesn't allow changing the state from "failed" to "passed".
// The duration is set only after the result is inverted.
function isProvisionalFailure(test: vscode.TestItem, result: RunnerTaskResult) {
  const data = getTestData(test)
  return (
    data instanceof TestCase &&
    data.fails &&
    result.state === 'fail' &&
    result.duration === undefined
  )
}

export class TestRunner extends vscode.Disposable {
  protected testRun: vscode.TestRun | undefined
  // The request tied to the testRun
  protected testRunRequest: vscode.TestRunRequest | undefined
  private cancelledRun: vscode.TestRun | undefined
  private cancelTimer: NodeJS.Timeout | undefined
  // "true" until the process confirms that the tests finished,
  // the test run can end sooner if it is cancelled
  private isRunning = false

  protected disposables: vscode.Disposable[] = []

  constructor(
    protected readonly handle: RunHandle,
    protected readonly controller: vscode.TestController,
    protected readonly tree: TestTree,
    protected readonly api: VitestProcessAPI,
    protected readonly diagnostic: ExtensionDiagnostic | undefined,
    protected readonly importsBreakdown: ImportsBreakdownProvider,
    protected readonly traceViewManager?: TraceViewManager,
    observer?: TestRunObserver,
  ) {
    super(() => {
      log.verbose?.('Disposing test runner')
      this.clearCancelTimer()
      this.endTestRun()
      this.disposables.forEach((d) => d.dispose())
      this.disposables = []
      log.offWorkerLog(this.onWorkerLog)
    })

    log.onWorkerLog(this.onWorkerLog)

    handle.handlers.onTestRunStart((files) => {
      if (!files.length) return

      files.forEach((file) => {
        const uri = vscode.Uri.file(file)
        this.diagnostic?.deleteDiagnostic(uri)
      })
    })

    handle.handlers.onTaskUpdate((packs) => {
      packs.forEach(([testId, result]) => {
        const test = this.tree.getTestItemByTaskId(testId)
        if (!test) {
          log.error('Cannot find task during onTaskUpdate', testId)
          return
        }
        const testRun = this.testRun
        // there is no test run for collected tests
        if (!testRun) {
          log.verbose?.(`There is no test run for "${test.label}"`)
          return
        }
        this.markResult(testRun, test, result)
      })
    })

    handle.handlers.onCollected((file, collecting) => {
      this.tree.collectFile(this.api, file)
      if (collecting) return

      this.importsBreakdown.refreshCurrentDecorations()

      getTasks(file).forEach((task) => {
        const test = this.tree.getTestItemByTask(task)
        if (!test) {
          log.error(`Test data not found for "${task.name}"`)
          return
        }
        const testRun = this.testRun
        if (!testRun) return

        if (task.mode === 'skip' || task.mode === 'todo') {
          const include = this.testRunRequest?.include
          if (this.testRunRequest && (!include || this.isTestIncluded(test, include))) {
            log.verbose?.(`Marking "${test.label}" as skipped`)
            testRun.skipped(test)
          } else {
            log.verbose?.(`Ignore "${test.label}" during collection`)
          }
        } else if (!task.result && task.type !== 'suite') {
          log.verbose?.(`Enqueuing "${test.label}"`)
          testRun.enqueued(test)
        } else {
          this.markResult(testRun, test, task.result)
        }
      })
    })

    handle.handlers.onTestRunEnd(
      async (files, unhandledError, collecting, coverage, errors = []) => {
        if (!collecting) {
          // report before the first "await", the run can be disposed while we wait
          this.reportUnhandledErrors(files, errors)
          observer?.onFinished?.(files, errors)
        }

        const htmlReportPath = this.api.config.htmlReportPath
        if (!collecting && htmlReportPath) {
          await this.traceViewManager?.update(this.api.id, htmlReportPath, files, this.tree)
        }
        const testRun = this.testRun

        if (!testRun) {
          if (unhandledError) log.error(unhandledError)
          this.endTestRun()
          return
        }

        if (coverage) {
          await this.reportCoverage(coverage).catch((err) => {
            showVitestError(`Failed to report coverage. ${err.message}`, err)
          })
        }

        if (unhandledError) testRun.appendOutput(formatTestOutput(unhandledError))

        if (!collecting) this.endTestRun()
      },
    )

    handle.handlers.onConsoleLog((consoleLog) => {
      const testRun = this.testRun
      if (!testRun) {
        return
      }

      const config = getConfig()
      const test = consoleLog.taskId ? this.tree.getTestItemByTaskId(consoleLog.taskId) : undefined
      const loc = consoleLog.parsedLocation
      testRun.appendOutput(
        formatTestOutput(consoleLog.content),
        config.showInlineConsoleLog && loc
          ? new vscode.Location(
              vscode.Uri.file(loc.file),
              new vscode.Position(loc.line, loc.column),
            )
          : undefined,
        test,
      )
    })
  }

  private onWorkerLog = (message: string) => {
    if (this.testRun) {
      this.testRun.appendOutput(formatTestOutput(message))
    } else if (message) {
      // So we don't lose the log. Ideally, we should start runner sooner
      log.verbose?.('[WORKER]', stripVTControlCharacters(message))
    }
  }

  protected endTestRun() {
    if (this.testRun) {
      log.verbose?.('Ending test run', this.testRun.name || '')
      this.testRun?.end()
      this.testRun = undefined
    }
    this.testRunRequest = undefined
  }

  private reportUnhandledErrors(files: RunnerTestFile[], errors: ExtensionUnhandledError[]) {
    const testRun = this.testRun
    if (!testRun || !errors.length) return

    const messages = new Map<vscode.TestItem, vscode.TestMessage[]>()
    for (const error of errors) {
      // the error might happen outside of any test file, but it still fails the run
      const file = files.find((f) => f.filepath === error.testPath) ?? files[0]
      const item = (file && this.tree.getTestItemByTask(file)) ?? this.testRunRequest?.include?.[0]
      if (!item) {
        testRun.appendOutput(formatTestOutput(`${unhandledErrorMessage(error)}\n`))
        continue
      }
      const message = testMessageForTestError(item, error as TestError)
      message.message = unhandledErrorMessage(error)
      messages.set(item, [...(messages.get(item) || []), message])
    }
    messages.forEach((itemMessages, item) => {
      if (item.uri) this.diagnostic?.addDiagnostic(item.uri, itemMessages)
      testRun.errored(item, itemMessages)
    })
  }

  /** Reports an error that prevented the current run from finishing. */
  public fail(error: Error) {
    if (!this.testRun) return
    markRunAsErrored(
      this.testRun,
      getRequestedItems(this.controller, this.api.tag, this.testRunRequest),
      error,
    )
  }

  public cancel() {
    if (!this.testRun || this.cancelledRun === this.testRun) return
    this.cancelledRun = this.testRun
    this.triggerCancel(this.testRunRequest)
  }

  private triggerCancel(request?: vscode.TestRunRequest) {
    const timeout = getConfig(this.api.workspaceFolder).forceCancelTimeout
    this.clearCancelTimer()
    this.cancelTimer = setTimeout(() => this.forceCancel(timeout), timeout)

    this.cancelRun().then(() => {
      // Vitest ignores the cancellation if it is still starting the run, and there is
      // no way to tell that from the response, so keep the timer until the tests finish
      if (!this.isRunning) this.clearCancelTimer()
      this.endTestRun()
    })

    log.verbose?.('Test run was cancelled manually for', labelTestItems(request?.include))
  }

  private forceCancel(timeout: number) {
    log.error(`Triggering a force cancel timeout (${timeout}ms).`)
    // the second cancellation terminates the test workers
    this.cancelRun()

    if (!this.isRunning || !this.handle.kill) return
    this.cancelTimer = setTimeout(() => {
      log.error('The tests are still running after the force cancel, killing the Vitest process.')
      // end the run first, otherwise the closed process is reported as an error
      this.endTestRun()
      this.handle.kill?.()
    }, timeout)
  }

  private async cancelRun() {
    try {
      await this.api.cancelRun()
    } catch (err) {
      // the process can be closed before it responds
      log.verbose?.('Failed to cancel the test run', String(err))
    }
  }

  private clearCancelTimer() {
    clearTimeout(this.cancelTimer)
    this.cancelTimer = undefined
  }

  public async runTests(request: vscode.TestRunRequest) {
    this.isRunning = true
    try {
      await this.startTests(request)
    } finally {
      this.isRunning = false
      this.clearCancelTimer()
    }
  }

  private async startTests(request: vscode.TestRunRequest) {
    const tests = request.include || []
    const files = getTestFiles(tests)

    const testFiles = files.filter((f) => !(typeof f === 'string' ? f : f[1]).endsWith('/'))
    const testRunName = testFiles.length === 1 ? this.relative(testFiles[0]) : undefined
    const run = (this.testRun = this.createCancellableTestRun(request, testRunName))
    this.testRunRequest = request

    const testItems = request.include || this.controller.items
    function enqueue(test: vscode.TestItem) {
      const testData = getTestData(test)
      // we only change the state of test cases to keep the correct test count
      if (testData instanceof TestCase && !testData.dynamic) {
        log.verbose?.(`Enqueuing "${test.label}"`)
        run.enqueued(test)
      }
      test.children.forEach(enqueue)
    }
    // it's not known which tests are related until Vitest starts running them
    const related = getRelatedFiles(request)
    if (!related) testItems.forEach((test) => enqueue(test))

    const runTests = (files?: ExtensionTestSpecification[] | string[], testNamePatern?: string) =>
      'updateSnapshots' in request
        ? this.handle.rpc.updateSnapshots(files, testNamePatern)
        : this.handle.rpc.runTests(files, testNamePatern)

    if (!tests.length) {
      const root = this.api.workspaceFolder.uri.fsPath
      log.info(
        related
          ? `Running tests related to ${related.map((f) => this.relative(f)).join(', ')}`
          : `Running all tests in ${basename(root)}`,
      )
      await runTests()
    } else {
      const testNamePatern = formatTestPattern(tests)
      if (testNamePatern)
        log.info(`Running ${files.length} file(s) with name pattern: ${testNamePatern}`)
      else
        log.info(
          `Running ${files.length} file(s):`,
          files.map((f) => {
            if (typeof f === 'string') return this.relative(f)
            const parts = [this.relative(f)]
            if (f[0]) parts.push(`[${f[0]}]`)
            if (f[2]?.testNamePattern) parts.push(`(${f[2].testNamePattern})`)
            return parts.join(' ')
          }),
        )
      await runTests(files, testNamePatern)
    }
  }

  private isTestIncluded(
    test: vscode.TestItem,
    include: readonly vscode.TestItem[] | vscode.TestItemCollection,
  ) {
    for (const _item of include) {
      const item = 'id' in _item ? _item : _item[1]
      if (item === test) return true
      if (this.isTestIncluded(test, item.children)) return true
    }
    return false
  }

  protected createCancellableTestRun(request: vscode.TestRunRequest, name?: string) {
    const run = (this.testRun = this.controller.createTestRun(request, name))

    run.token.onCancellationRequested(() => {
      if (this.testRun === run) this.cancel()
    })

    return run
  }

  public async reportCoverage(coverage: any) {
    const testRun = this.testRun
    if (!testRun) return

    // TODO: quick patch, coverage shouldn't report negative columns
    function ensureLoc(loc: any) {
      if (!loc) return
      if (loc.start?.column && loc.start.column < 0) loc.start.column = 0
      if (loc.end?.column && loc.end.column < 0) loc.end.column = 0
    }
    for (const file in coverage) {
      if ('data' in coverage[file]) {
        coverage[file] = coverage[file].data
      }

      const fileCoverage = coverage[file]
      for (const key in fileCoverage.branchMap) {
        const branch = fileCoverage.branchMap[key]
        ensureLoc(branch.loc)
        branch.locations?.forEach((loc: any) => ensureLoc(loc))
      }
    }

    await coverageContext.applyJson(testRun, coverage)
  }

  private markTestCase(testRun: vscode.TestRun, test: vscode.TestItem, result: RunnerTaskResult) {
    if (isProvisionalFailure(test, result)) {
      log.verbose?.(`Ignoring the failure of "${test.label}" until the test is finished`)
      return
    }

    setTestErrors(test, result.errors as TestError[])

    switch (result.state) {
      case 'fail': {
        const errors =
          result.errors?.map((err) => testMessageForTestError(test, err as TestError)) || []
        if (!errors.length) {
          log.verbose?.(`Test failed, but no errors found for "${test.label}"`)
          return
        }
        if (test.uri) this.diagnostic?.addDiagnostic(test.uri, errors)
        log.verbose?.(`Marking "${test.label}" as failed with ${errors.length} errors`)
        testRun.failed(test, errors, result.duration)
        break
      }
      case 'pass':
        log.verbose?.(`Marking "${test.label}" as passed`)
        testRun.passed(test, result.duration)
        break
      case 'todo':
      case 'skip':
        log.verbose?.(`Marking "${test.label}" as skipped`)
        testRun.skipped(test)
        break
      case 'only':
      case 'run':
      case 'queued':
        log.verbose?.(`Marking "${test.label}" as running (state is ${result.state})`)
        testRun.started(test)
        break
      default: {
        const _never: never = result.state
        log.error('Unknown test result for', `${test.label}: ${result.state}`)
      }
    }
  }

  // we only change the state of test cases to keep the correct test count
  // ignoring test files, test folders and suites - these only report syntax errors
  private markNonTestCase(
    testRun: vscode.TestRun,
    test: vscode.TestItem,
    result?: RunnerTaskResult,
  ) {
    if (!result) {
      log.verbose?.(`No task result for "${test.label}", ignoring`)
      return
    }

    // errors in a suite are stored only if it happens during discovery
    const errors = result.errors?.map((err) => testMessageForTestError(test, err as TestError))
    if (!errors?.length) {
      log.verbose?.(`No errors found for "${test.label}"`)
      return
    }
    log.verbose?.(`Marking "${test.label}" as failed with ${errors.length} errors`)
    testRun.errored(test, errors, result?.duration)
  }

  private markResult(testRun: vscode.TestRun, test: vscode.TestItem, result?: RunnerTaskResult) {
    const isTestCase = getTestData(test) instanceof TestCase

    if (!isTestCase) {
      this.markNonTestCase(testRun, test, result)
      return
    }

    if (!result) {
      log.verbose?.(`No task result for "${test.label}", assuming the test just started running`)
      testRun.started(test)
      return
    }

    this.markTestCase(testRun, test, result)
  }

  protected relative(file: string | ExtensionTestSpecification) {
    return relative(this.api.workspaceFolder.uri.fsPath, typeof file === 'string' ? file : file[1])
  }
}

export class ContinuousTestRunner extends TestRunner {
  constructor(
    handle: RunHandle,
    controller: vscode.TestController,
    tree: TestTree,
    api: VitestProcessAPI,
    diagnostic: ExtensionDiagnostic | undefined,
    importsBreakdown: ImportsBreakdownProvider,
    traceViewManager: TraceViewManager,
    private readonly testRunProfile: vscode.TestRunProfile,
    private readonly continuousRequests: Set<vscode.TestRunRequest>,
  ) {
    super(handle, controller, tree, api, diagnostic, importsBreakdown, traceViewManager)
    handle.handlers.onTestRunStart((files) => {
      this.startTestRun(files)
      log.verbose?.(
        'Starting a test run because',
        ...files.map((f) => this.relative(f)),
        'triggered a watch rerun event',
      )
    })
  }

  public async syncWatcher() {
    if (!this.continuousRequests.size) {
      return
    }

    const include = Array.from(this.continuousRequests, (r) => r.include || []).flat()

    if (!include.length) {
      await this.handle.rpc.watchTests()
      log.info('[RUNNER]', 'Watching all test files')
    } else {
      const files = getTestFiles(include)
      const testNamePatern = formatContinuousTestPattern(include)
      await this.handle.rpc.watchTests(files, testNamePatern)
      log.info(
        '[RUNNER]',
        'Watching test files:',
        files.map((f) => this.relative(f)).join(', '),
        testNamePatern ? `with pattern ${testNamePatern}` : '',
      )
    }
  }

  private async startTestRun(files: string[], request = this.createContinuousRequest()) {
    if (this.testRun) {
      return
    }

    if (!files.length) {
      log.verbose?.('Started an empty test run. This should not happen...')
      return
    }

    if (!request) {
      log.verbose?.('No test run request found for', ...files.map((f) => this.relative(f)))
      return
    }

    const name = files.length > 1 ? undefined : this.relative(files[0])

    this.testRunRequest = request
    const run = this.createCancellableTestRun(request, name)

    for (const file of files) {
      if (file.at(-1) === '/') {
        const files = this.getTestFilesInFolder(file)
        this.startTestRun(files, request)
        continue
      }

      // during test collection, we don't have test runs
      if (request.include && !this.isFileIncluded(file, request.include)) continue

      const testItems = request.include || this.tree.getFileTestItems(file)
      function enqueue(test: vscode.TestItem) {
        const testData = getTestData(test)
        // we only change the state of test cases to keep the correct test count
        if (
          testData instanceof TestCase &&
          !testData.dynamic &&
          files.includes(testData.file.filepath)
        ) {
          log.verbose?.(`Enqueuing "${test.label}"`)
          run.enqueued(test)
        }
        if (testData instanceof TestFile) {
          // ignore tests in another files, this is relevant for continuous runs
          if (!files.includes(testData.filepath)) {
            return
          }
        }
        test.children.forEach(enqueue)
      }
      testItems.forEach((test) => enqueue(test))
    }
  }

  private isFileIncluded(
    file: string,
    include: readonly vscode.TestItem[] | vscode.TestItemCollection,
  ) {
    for (const _item of include) {
      const item = 'id' in _item ? _item : _item[1]
      const data = getTestData(item)
      if (data instanceof TestFile) {
        if (data.filepath === file) return true
      } else if (data instanceof TestFolder) {
        if (this.isFileIncluded(file, item.children)) return true
      } else {
        if (data.file.filepath === file) return true
      }
    }
    return false
  }

  private getTestFilesInFolder(path: string) {
    const folder = this.tree.getOrCreateFolderTestItem(this.api, path)
    const items = this.tree.getFolderFiles(folder)
    return [...new Set(items.map((item) => (getTestData(item) as TestFile).filepath))]
  }

  // It is important to create new requests every time the file is changed,
  // Otherwise it becomes stale.
  private createContinuousRequest() {
    if (!this.continuousRequests.size) return undefined
    const include = []
    for (const request of this.continuousRequests) {
      include.push(...(request.include || []))
    }
    return new vscode.TestRunRequest(
      include.length ? include : undefined,
      undefined,
      this.testRunProfile,
      true,
    )
  }
}

export function getRelatedFiles(request: vscode.TestRunRequest): string[] | undefined {
  return 'related' in request ? (request.related as string[]) : undefined
}

export function getRequestedItems(
  controller: vscode.TestController,
  tag: vscode.TestTag,
  request: vscode.TestRunRequest | undefined,
): readonly vscode.TestItem[] {
  if (request?.include) return request.include
  return Array.from(controller.items, ([, item]) => item).filter((item) => item.tags.includes(tag))
}

/**
 * Attaches the error to the requested tests. Without this the run just looks empty:
 * the user has to open the output, and tools that read test results never see the reason.
 */
export function markRunAsErrored(
  run: vscode.TestRun,
  items: readonly vscode.TestItem[],
  error: Error,
) {
  const message = stripVTControlCharacters(error.message)
  run.appendOutput(formatTestOutput(`${message}\n`))
  items.forEach((item, index) => {
    // the error is the same for every item, don't repeat a possibly long stack trace
    const text =
      index === 0 ? message : `The tests did not run, see the error in "${items[0].label}".`
    run.errored(item, new vscode.TestMessage(text))
  })
}

function unhandledErrorMessage(error: ExtensionUnhandledError) {
  const origin = error.testName ? ` (the last running test was "${error.testName}")` : ''
  return `Unhandled error${origin}: ${getErrorMessage(error as TestError)}`
}

function setTestErrors(test: vscode.TestItem, errors: TestError[] | undefined) {
  const data = getTestData(test)
  if (data instanceof TestCase) {
    data.setErrors(errors)
  }
}

export function testMessageForTestError(
  testItem: vscode.TestItem,
  error: TestError | undefined,
): vscode.TestMessage {
  if (!error) return new vscode.TestMessage('Unknown error')

  let diffError: TestError | undefined = error
  while (
    diffError &&
    (diffError.actual == null ||
      diffError.expected == null ||
      diffError.actual === 'undefined' ||
      diffError.expected === 'undefined')
  ) {
    diffError = diffError.cause
  }

  const message = getErrorMessage(error)
  const testMessage = diffError
    ? vscode.TestMessage.diff(message, diffError.expected!, diffError.actual!)
    : new vscode.TestMessage(message)

  setMessageStackFramesFromErrorStacks(testMessage, error.stacks)

  const location = parseLocationFromStacks(testItem, error.stacks ?? [])
  if (location) {
    const position = new vscode.Position(location.line - 1, location.column - 1)
    testMessage.location = new vscode.Location(vscode.Uri.file(location.path), position)
  }
  const errorId = crypto.randomUUID()
  error.__vscode_id = errorId
  testMessage.contextValue = errorId
  return testMessage
}

export interface DebuggerLocation {
  path: string
  line: number
  column: number
}

function getSourceFilepathAndLocationFromStack(stack: ParsedStack): {
  sourceFilepath?: string
  line: number
  column: number
} {
  return {
    sourceFilepath: stack.file.replace(/\//g, path.sep),
    line: stack.line,
    column: stack.column,
  }
}

function parseLocationFromStacks(
  testItem: vscode.TestItem,
  stacks: ParsedStack[],
): DebuggerLocation | undefined {
  if (stacks.length === 0) return undefined

  const targetFilepath = normalizeDriveLetter(testItem.uri!.fsPath)
  for (const stack of stacks) {
    const { sourceFilepath, line, column } = getSourceFilepathAndLocationFromStack(stack)
    const sourceNormalizedPath = sourceFilepath && normalizeDriveLetter(sourceFilepath)
    if (sourceNormalizedPath !== targetFilepath || Number.isNaN(column) || Number.isNaN(line))
      continue

    return {
      path: sourceNormalizedPath,
      line,
      column,
    }
  }

  log.verbose?.('Could not find a valid stack for', testItem.label, JSON.stringify(stacks, null, 2))
}

function setMessageStackFramesFromErrorStacks(
  testMessage: vscode.TestMessage,
  stacks: ParsedStack[] | undefined,
) {
  // Error stack frames are available only in ^1.93
  if (!('TestMessageStackFrame' in vscode)) return
  if (!stacks || stacks.length === 0) return

  const TestMessageStackFrame = vscode.TestMessageStackFrame

  const frames = stacks.map((stack) => {
    const { sourceFilepath, line, column } = getSourceFilepathAndLocationFromStack(stack)
    const sourceUri = sourceFilepath ? vscode.Uri.file(sourceFilepath) : undefined
    return new TestMessageStackFrame(
      stack.method,
      sourceUri,
      new vscode.Position(line - 1, column - 1),
    )
  })

  testMessage.stackTrace = frames
}

function getTestFiles(tests: readonly vscode.TestItem[]): string[] | ExtensionTestSpecification[] {
  // if there is a folder, we can't limit the tests to a specific project
  const hasFolder = tests.some((test) => getTestData(test) instanceof TestFolder)
  if (hasFolder) {
    return [
      ...new Set(
        tests
          .map((test) => {
            const data = getTestData(test)
            const fsPath = normalize(test.uri!.fsPath)
            if (data instanceof TestFolder) return `${fsPath}/`
            return fsPath
          })
          .filter(Boolean) as string[],
      ),
    ]
  }
  const testSpecs: ExtensionTestSpecification[] = []
  const testFiles = new Map<string, ExtensionTestSpecification>()
  for (const test of tests) {
    const fsPath = normalize(test.uri!.fsPath)
    const data = getTestData(test)
    // just to type guard, actually not possible to have
    if (data instanceof TestFolder) continue
    const project = data instanceof TestFile ? data.project : data.file.project
    const key = `${project}\0${fsPath}`
    if (testFiles.has(key)) {
      const specification = testFiles.get(key)!
      if (data instanceof TestCase || data instanceof TestSuite) {
        const options = specification[2]!
        if (options.testNamePattern === '.+') {
          options.testNamePattern = data.getTestNamePattern()
        } else {
          options.testNamePattern += `|${data.getTestNamePattern()}`
        }
      }
      continue
    }
    const specification: ExtensionTestSpecification = [
      project,
      fsPath,
      {
        // run every test by default
        testNamePattern: data instanceof TestFile ? '.+' : data.getTestNamePattern(),
      },
    ]
    testFiles.set(key, specification)
    testSpecs.push(specification)
  }
  return testSpecs
}

function formatContinuousTestPattern(tests: readonly vscode.TestItem[], patterns: string[] = []) {
  for (const test of tests) {
    const data = getTestData(test)!
    // file or a folder, try to include every test in there
    if (!('getTestNamePattern' in data)) {
      formatContinuousTestPattern(
        Array.from(test.children, (t) => t[1]),
        patterns,
      )
      continue
    }
    patterns.push(data.getTestNamePattern())
  }
  if (!patterns.length) return undefined
  return patterns.join('|')
}

function formatTestPattern(tests: readonly vscode.TestItem[], patterns: string[] = []) {
  for (const test of tests) {
    const data = getTestData(test)!
    if (!('getTestNamePattern' in data)) {
      return
    }
    patterns.push(data.getTestNamePattern())
  }
  if (!patterns.length) return undefined
  return patterns.join('|')
}

function formatTestOutput(output: string) {
  return output.replace(/(?<!\r)\n/g, '\r\n')
}

function labelTestItems(items: readonly vscode.TestItem[] | undefined) {
  if (!items?.length) return '<all tests>'
  return items.map((p) => `"${p.label}"`).join(', ')
}
