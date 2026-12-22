import type * as vscode from 'vscode'
import type { RunHandle } from './apiProcess'
import type { ExtensionDiagnostic } from './diagnostic'
import type { ImportsBreakdownProvider } from './importsBreakdownProvider'
import type { TestTree } from './testTree'
import type { TraceViewManager } from './traceView'
import { VitestProcessAPI } from './apiProcess'
import { log } from './log'
import type { TestRunObserver } from './runner'
import {
  ContinuousTestRunner,
  getRelatedFiles,
  getRequestedItems,
  markRunAsErrored,
  TestRunner,
} from './runner'
import { getTestData, TestFile, TestFolder } from './testTreeData'
import { showVitestError } from './utils'

/**
 * Per-process run queue. Ensures only one test run is active at a time per process API.
 * Creates a fresh TestRunner + process for each run, like the debug flow does.
 */
export class RunQueue {
  private currentRun: Promise<void> | undefined
  private pendingQueue: {
    runTests: () => Promise<void>
    resolveWithoutRunning: () => void
  }[] = []

  private disposed = false

  private continuousHandle: ContinuousHandle | undefined
  private continuousPromise: Promise<ContinuousHandle> | undefined
  private continuousRequests = new Set<vscode.TestRunRequest>()

  constructor(
    private readonly controller: vscode.TestController,
    private readonly testRunProfile: vscode.TestRunProfile,
    private readonly tree: TestTree,
    private readonly api: VitestProcessAPI,
    private readonly diagnostic: ExtensionDiagnostic | undefined,
    private readonly importsBreakdown: ImportsBreakdownProvider,
    private readonly traceViewManager: TraceViewManager,
  ) {}

  public isContinuousTestItem(testItem: vscode.TestItem): boolean {
    for (const req of this.continuousRequests) {
      if (!req.include) {
        return true
      }
      for (const item of req.include) {
        if (includesTestItem(item, testItem)) {
          return true
        }
      }
    }
    return false
  }

  async enqueue(
    request: vscode.TestRunRequest,
    token: vscode.CancellationToken,
    coverage: boolean,
    observer?: TestRunObserver,
  ) {
    if (request.continuous) return this.startContinuousRun(request, token, coverage)
    if (token.isCancellationRequested) return

    if (!this.currentRun) {
      return this.executeRun(request, token, coverage, observer)
    }

    log.verbose?.('Queueing a new test run to execute when the current one is finished.')
    return new Promise<void>((resolve) => {
      const pendingRun = {
        runTests: () => {
          cancellation.dispose()
          return this.executeRun(request, token, coverage, observer)
        },
        resolveWithoutRunning: () => {
          cancellation.dispose()
          resolve()
        },
      }
      const cancellation = token.onCancellationRequested(() => {
        const index = this.pendingQueue.indexOf(pendingRun)
        if (index === -1) return
        log.verbose?.('The queued test run was cancelled before it started.')
        this.pendingQueue.splice(index, 1)
        pendingRun.resolveWithoutRunning()
      })
      this.pendingQueue.push(pendingRun)
    })
  }

  private async executeRun(
    request: vscode.TestRunRequest,
    token: vscode.CancellationToken,
    coverage: boolean,
    observer?: TestRunObserver,
  ) {
    this.currentRun = this.spawnAndRun(request, token, coverage, observer)

    try {
      await this.currentRun
    } catch (err: any) {
      if (!token.isCancellationRequested) {
        if (!isRpcClosedError(err)) showVitestError('Failed to run tests', err)
        observer?.onError?.(toRunError(err))
      }
    } finally {
      this.currentRun = undefined
      this.drainQueue()
    }
  }

  private async spawnAndRun(
    request: vscode.TestRunRequest,
    token: vscode.CancellationToken,
    coverage: boolean,
    observer?: TestRunObserver,
  ) {
    // Each "run" click creates a new process to run tests
    // We don't reuse the established process because it's harder to track
    const api = new VitestProcessAPI(this.api.config)
    // TODO: pass down profile instead of creating a new one, same for coverage/runner - or just disable coverage continuous?
    let handle: RunHandle
    try {
      handle = await api.spawnForRun({
        coverage,
        // performance optimization to avoid creating unused projects
        projects: getProjectsFromRequest(request),
        related: getRelatedFiles(request),
      })
    } catch (err: any) {
      if (!token.isCancellationRequested) this.reportStartupError(request, toRunError(err))
      throw err
    }

    if (token.isCancellationRequested) {
      log.verbose?.('The test run was cancelled while the process was starting.')
      await handle.dispose()
      return
    }

    const runner = this.createRunner(handle, api, observer)
    // the test run has its own token, but it is not connected to this one
    // if the run was not started by VS Code (by a command, for example)
    const cancellation = token.onCancellationRequested(() => runner.cancel())
    try {
      await runner.runTests(request)
      if (!token.isCancellationRequested) await observer?.beforeDispose?.(api)
    } catch (err: any) {
      if (!token.isCancellationRequested) runner.fail(toRunError(err))
      throw err
    } finally {
      cancellation.dispose()
      runner.dispose()
      await handle.dispose()
    }
  }

  // the process never started, so there is no runner that could create a test run
  private reportStartupError(request: vscode.TestRunRequest, error: Error) {
    const run = this.controller.createTestRun(request)
    markRunAsErrored(run, getRequestedItems(this.controller, this.api.tag, request), error)
    run.end()
  }

  private drainQueue() {
    if (this.disposed) {
      this.pendingQueue.forEach((p) => p.resolveWithoutRunning())
      this.pendingQueue.length = 0
      return
    }
    const next = this.pendingQueue.shift()
    if (next) {
      log.verbose?.(`Running next tests in the queue`)
      next.runTests().then(next.resolveWithoutRunning, next.resolveWithoutRunning)
    }
  }

  private continuousTimer: NodeJS.Timeout | undefined

  private async startContinuousRun(
    request: vscode.TestRunRequest,
    token: vscode.CancellationToken,
    coverage: boolean,
  ) {
    this.continuousRequests.add(request)

    token.onCancellationRequested(() => {
      this.continuousRequests.delete(request)
      log.verbose?.('Continuous request was cancelled')

      if (this.continuousRequests.size) {
        clearTimeout(this.continuousTimer)
        const handle = this.continuousHandle
        handle?.runner.syncWatcher().catch((error) => {
          log.error('Failed to update the watcher state', error)
        })
        return
      }

      if (this.continuousTimer) {
        return
      }

      this.continuousTimer = setTimeout(() => {
        if (!this.continuousRequests.size && this.continuousHandle) {
          log.verbose?.('Stopping the continuous process because there are no more requests.')
          this.continuousHandle.dispose()
        }
        this.continuousTimer = undefined
      }, 1000)
    })

    const handle = await this.spawnForContinuesRun(coverage)

    // it's possible that request was cancelled before we spawn the process
    if (this.continuousRequests.size) {
      await handle.runner.syncWatcher()
    } else {
      log.verbose?.('Closing the continues process because requests were cancelled.')
      await handle.dispose()
    }
  }

  private async spawnForContinuesRun(coverage: boolean) {
    if (this.continuousHandle) {
      return this.continuousHandle
    }
    if (this.continuousPromise) {
      return await this.continuousPromise
    }

    this.continuousPromise = (async () => {
      const handle = await this.api.spawnForRun({ coverage })
      const runner = this.createContinuousRunner(handle)

      const offExit = handle.process.onExit(() => {
        // Unexpected exit, make sure we cleanup the state
        if (this.continuousHandle) {
          showVitestError('The process exited unexpectedly')
          runner.dispose()
          this.continuousHandle = undefined
        }
      })

      this.continuousHandle = {
        runner,
        dispose: async () => {
          offExit()
          this.continuousHandle = undefined
          runner.dispose()
          await handle.dispose()
        },
      }
      return this.continuousHandle
    })().finally(() => (this.continuousPromise = undefined))

    return this.continuousPromise
  }

  private createRunner(handle: RunHandle, api: VitestProcessAPI, observer?: TestRunObserver) {
    return new TestRunner(
      handle,
      this.controller,
      this.tree,
      api,
      this.diagnostic,
      this.importsBreakdown,
      this.traceViewManager,
      observer,
    )
  }

  private createContinuousRunner(handle: RunHandle) {
    return new ContinuousTestRunner(
      handle,
      this.controller,
      this.tree,
      this.api,
      this.diagnostic,
      this.importsBreakdown,
      this.traceViewManager,
      this.testRunProfile,
      this.continuousRequests,
    )
  }

  dispose() {
    this.disposed = true
    this.pendingQueue.forEach((p) => p.resolveWithoutRunning())
    this.pendingQueue.length = 0
    this.api.cancelRun()
  }
}

function isRpcClosedError(error: any) {
  return !!error?.message?.startsWith('[birpc] rpc is closed')
}

function toRunError(error: any): Error {
  if (isRpcClosedError(error)) {
    return new Error('The Vitest process exited before the tests finished.')
  }
  return error instanceof Error ? error : new Error(String(error))
}

interface ContinuousHandle {
  runner: ContinuousTestRunner
  dispose: () => Promise<void>
}

function includesTestItem(item: vscode.TestItem, testItem: vscode.TestItem): boolean {
  if (item === testItem) {
    return true
  }
  for (const [, child] of item.children) {
    if (includesTestItem(child, testItem)) {
      return true
    }
  }
  return false
}

function getProjectsFromRequest(request: vscode.TestRunRequest): string[] | undefined {
  const include = request.include
  if (!include?.length) return undefined
  const projects = new Set<string>()
  for (const test of include) {
    const data = getTestData(test)
    if (data instanceof TestFolder) return undefined
    const project = data instanceof TestFile ? data.project : data.file.project
    projects.add(project)
  }
  return [...projects]
}
