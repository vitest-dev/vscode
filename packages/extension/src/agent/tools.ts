import type { VitestProcessAPI } from '../apiProcess'
import type { RunQueue } from '../runQueue'
import type { TestTree } from '../testTree'
import type { ModuleInspection, TestRunOutcome } from './format'
import { existsSync } from 'node:fs'
import { basename, isAbsolute, normalize, relative } from 'pathe'
import * as vscode from 'vscode'
import { log } from '../log'
import { getTestData, TestCase, TestFile, TestSuite } from '../testTreeData'
import { formatInspection, formatOutcome } from './format'

export interface AgentToolsContext {
  tree: TestTree
  /** Resolves when the configs are loaded. */
  ready: () => Promise<void>
  getRunners: () => AgentRunner[]
}

export interface AgentRunner {
  api: VitestProcessAPI
  queue: RunQueue
  profile: vscode.TestRunProfile
}

interface RelatedTestsInput {
  files: string[]
}

interface UpdateSnapshotsInput {
  files: string[]
  testNames?: string[]
}

interface InspectModuleInput {
  file: string
  testFiles?: string[]
  includeCode?: boolean
}

/**
 * VS Code already has a "runTests" tool that works with any test controller.
 * These tools only cover what is specific to Vitest.
 */
export function registerAgentTools(context: AgentToolsContext): vscode.Disposable[] {
  // the API is available since 1.95
  if (!vscode.lm?.registerTool) return []

  return [
    vscode.lm.registerTool<RelatedTestsInput>('vitest_runRelatedTests', {
      prepareInvocation: ({ input }) => ({
        invocationMessage: `Running tests related to ${listFiles(input.files)}`,
        confirmationMessages: {
          title: 'Run related tests?',
          message: `Vitest will run every test that imports ${listFiles(input.files)}.`,
        },
      }),
      invoke: ({ input }, token) => toResult(runRelatedTests(context, input, token)),
    }),
    vscode.lm.registerTool<UpdateSnapshotsInput>('vitest_updateSnapshots', {
      prepareInvocation: ({ input }) => {
        const tests = input.testNames?.length
          ? `the tests ${input.testNames.map(code).join(', ')}`
          : 'every test'
        return {
          invocationMessage: `Updating snapshots in ${listFiles(input.files)}`,
          confirmationMessages: {
            title: 'Update snapshots?',
            message: `Vitest will run ${tests} in ${listFiles(input.files)} and **overwrite** the stored snapshots with the current output.`,
          },
        }
      },
      invoke: ({ input }, token) => toResult(updateSnapshots(context, input, token)),
    }),
    vscode.lm.registerTool<InspectModuleInput>('vitest_inspectModule', {
      prepareInvocation: ({ input }) => ({
        invocationMessage: `Inspecting ${listFiles([input.file])}`,
        confirmationMessages: {
          title: 'Run tests to inspect a module?',
          message: input.testFiles?.length
            ? `Vitest will run ${listFiles(input.testFiles)} to inspect how ${listFiles([input.file])} is processed.`
            : `Vitest will run the tests that import ${listFiles([input.file])} to inspect how it is processed.`,
        },
      }),
      invoke: ({ input }, token) => toResult(inspectModule(context, input, token)),
    }),
  ]
}

async function runRelatedTests(
  context: AgentToolsContext,
  input: RelatedTestsInput,
  token: vscode.CancellationToken,
) {
  const files = validateFiles(input.files)
  await context.ready()
  const outcomes = await Promise.all(
    groupByRunner(context, files).map(([runner, files]) =>
      run(runner, createRequest(runner, undefined, { related: files }), token),
    ),
  )
  const outcome = mergeOutcomes(outcomes)
  if (!outcome.files.length && !outcome.error && !outcome.unhandledErrors.length) {
    return 'No tests import these files, so nothing was run. This is not a passing result.'
  }
  return formatOutcome(outcome)
}

async function updateSnapshots(
  context: AgentToolsContext,
  input: UpdateSnapshotsInput,
  token: vscode.CancellationToken,
) {
  const files = validateFiles(input.files)
  await context.ready()

  const items: vscode.TestItem[] = []
  const foundNames = new Set<string>()
  const availableNames = new Set<string>()
  for (const file of files) {
    for (const fileItem of getTestFileItems(context, file)) {
      if (!input.testNames?.length) {
        items.push(fileItem)
        continue
      }
      await context.tree.discoverTestsInFile(fileItem)
      items.push(...findTests(fileItem, input.testNames, foundNames, availableNames))
    }
  }
  // updating is destructive, so never fall back to a wider selection
  const missingNames = input.testNames?.filter((name) => !foundNames.has(name))
  if (missingNames?.length) {
    throw new Error(
      `No snapshots were updated. These tests do not exist: ${missingNames.join(', ')}. Available tests: ${[...availableNames].slice(0, 50).join(', ') || 'none'}.`,
    )
  }
  throwIfCancelled(token)

  const outcomes = await Promise.all(
    context.getRunners().map((runner) => {
      const include = items.filter((item) => item.tags.includes(runner.api.tag))
      if (!include.length) return undefined
      return run(runner, createRequest(runner, include, { updateSnapshots: true }), token)
    }),
  )
  const outcome = mergeOutcomes(outcomes)
  const note = outcome.error
    ? ''
    : '\n\nSnapshots now match the current output. Review the diff of the snapshot files and inline snapshots to confirm that every change is intended.'
  return formatOutcome(outcome) + note
}

async function inspectModule(
  context: AgentToolsContext,
  input: InspectModuleInput,
  token: vscode.CancellationToken,
) {
  const [file] = validateFiles([input.file])
  const testFiles = input.testFiles?.length ? validateFiles(input.testFiles) : undefined
  await context.ready()

  // Vite processes files on demand and the process is closed after every run,
  // so the module can only be inspected as a part of a run that imports it
  const testItems = testFiles
    ? testFiles.flatMap((testFile) => getTestFileItems(context, testFile))
    : context.tree.getFileTestItems(file)
  const targets = testItems.length
    ? context
        .getRunners()
        .map((runner) => ({
          runner,
          include: testItems.filter((item) => item.tags.includes(runner.api.tag)),
        }))
        .filter(({ include }) => include.length)
        .map(({ runner, include }) => ({ runner, request: createRequest(runner, include) }))
    : groupByRunner(context, [file]).map(([runner, related]) => ({
        runner,
        request: createRequest(runner, undefined, { related }),
      }))

  const inspections: ModuleInspection[] = []
  const outcomes = await Promise.all(
    targets.map(({ runner, request }) =>
      run(runner, request, token, async (api) => {
        const inspection = await getInspection(api, file, !!input.includeCode)
        if (inspection) inspections.push(inspection)
      }),
    ),
  )
  const outcome = mergeOutcomes(outcomes)
  const result = inspections.length
    ? inspections.map((inspection) => formatInspection(file, inspection)).join('\n\n')
    : `Vitest did not process ${file}. Either the executed tests do not import it, or it was externalized, or the installed Vitest version does not support module diagnostics.`
  return `${result}\n\nTest run: ${formatOutcome(outcome)}`
}

async function getInspection(
  api: VitestProcessAPI,
  file: string,
  includeCode: boolean,
): Promise<ModuleInspection | undefined> {
  const [diagnostic, projects] = await Promise.all([
    api.getSourceModuleDiagnostic(file),
    api.getModuleEnvironments(file),
  ])

  // the browser has its own module graph that is not listed in the environments
  const code: ModuleInspection['code'] = []
  for (const project of projects) {
    const isBrowser = api.config.projects.some((p) => p.name === project.name && p.browser)
    if (isBrowser) {
      const content = await api.getTransformedModule(project.name, '__browser__', file)
      if (content != null) {
        project.environments.push({ name: 'browser', transformTimestamp: 0 })
        if (includeCode) code.push({ project: project.name, environment: 'browser', content })
      }
    }
    if (!includeCode) continue
    for (const { name } of project.environments) {
      if (isBrowser && name === 'browser') continue
      const content = await api.getTransformedModule(project.name, name, file)
      if (content != null) code.push({ project: project.name, environment: name, content })
    }
  }

  const isProcessed =
    diagnostic.modules.length ||
    diagnostic.untrackedModules.length ||
    projects.some((project) => project.environments.length)
  if (!isProcessed) return undefined
  return {
    config: relative(api.workspaceFolder.uri.fsPath, api.id) || api.prefix,
    diagnostic,
    projects,
    code,
  }
}

async function run(
  { queue }: AgentRunner,
  request: vscode.TestRunRequest,
  token: vscode.CancellationToken,
  beforeDispose?: (api: VitestProcessAPI) => Promise<void>,
): Promise<TestRunOutcome> {
  const outcome: TestRunOutcome = { files: [], unhandledErrors: [] }
  await queue.enqueue(request, token, false, {
    onFinished(files, unhandledErrors) {
      outcome.files.push(...files)
      outcome.unhandledErrors.push(...unhandledErrors)
    },
    onError(error) {
      outcome.error = error
    },
    beforeDispose,
  })
  throwIfCancelled(token)
  return outcome
}

function mergeOutcomes(outcomes: (TestRunOutcome | undefined)[]): TestRunOutcome {
  const defined = outcomes.filter((outcome) => outcome != null)
  const errors = defined.flatMap((outcome) => outcome.error ?? [])
  return {
    files: defined.flatMap((outcome) => outcome.files),
    unhandledErrors: defined.flatMap((outcome) => outcome.unhandledErrors),
    error: errors.length ? new Error(errors.map((error) => error.message).join('\n\n')) : undefined,
  }
}

function createRequest(
  { profile }: AgentRunner,
  include: vscode.TestItem[] | undefined,
  options: { related?: string[]; updateSnapshots?: true } = {},
) {
  const request = new vscode.TestRunRequest(include, undefined, profile, false, true)
  return Object.assign(request, options)
}

function groupByRunner(context: AgentToolsContext, files: string[]): [AgentRunner, string[]][] {
  const groups: [AgentRunner, string[]][] = []
  const covered = new Set<string>()
  for (const runner of context.getRunners()) {
    const root = runner.api.workspaceFolder.uri.fsPath
    const included = files.filter((file) => {
      const path = relative(root, file)
      return !path.startsWith('..') && !isAbsolute(path)
    })
    included.forEach((file) => covered.add(file))
    if (included.length) groups.push([runner, included])
  }
  const outside = files.filter((file) => !covered.has(file))
  if (outside.length) {
    throw new Error(
      `No Vitest config is loaded for these files: ${outside.join(', ')}. Use the test command of the project instead.`,
    )
  }
  return groups
}

function getTestFileItems(context: AgentToolsContext, file: string) {
  const items = context.tree.getFileTestItems(file)
  if (items.length) return items

  // the file could be created just now, before the file watcher processed it
  for (const { api } of context.getRunners()) {
    for (const metadata of api.getPotentialTestFileMetadata(file)) {
      context.tree.getOrCreateFileTestItem(api, metadata, file)
    }
  }
  const newItems = context.tree.getFileTestItems(file)
  if (!newItems.length) throw new Error(`${file} is not a test file in any loaded Vitest config.`)
  return newItems
}

/** Finds tests and suites by their name or by the full name joined with " > ". */
function findTests(
  fileItem: vscode.TestItem,
  names: string[],
  foundNames: Set<string>,
  availableNames: Set<string>,
) {
  const found: vscode.TestItem[] = []
  const visit = (item: vscode.TestItem, parents: string[]) => {
    const data = getTestData(item)
    if (data instanceof TestFile) {
      item.children.forEach((child) => visit(child, parents))
      return
    }
    if (!(data instanceof TestCase || data instanceof TestSuite)) return
    const path = [...parents, item.label]
    const fullName = path.join(' > ')
    availableNames.add(fullName)
    const matches = names.filter((name) => name === item.label || name === fullName)
    matches.forEach((name) => foundNames.add(name))
    if (matches.length) found.push(item)
    // continue even if the suite is matched to find every requested name
    item.children.forEach((child) => visit(child, path))
  }
  visit(fileItem, [])
  return found
}

function validateFiles(files: string[]) {
  if (!files?.length) throw new Error('Provide at least one file.')
  return files.map((file) => {
    if (!isAbsolute(file)) throw new Error(`Expected an absolute path, received "${file}".`)
    if (!existsSync(file)) throw new Error(`The file does not exist: ${file}`)
    return normalize(file)
  })
}

function throwIfCancelled(token: vscode.CancellationToken) {
  if (token.isCancellationRequested) throw new vscode.CancellationError()
}

async function toResult(text: Promise<string>) {
  try {
    return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(await text)])
  } catch (error) {
    if (!(error instanceof vscode.CancellationError)) log.error('[AGENT]', error)
    throw error
  }
}

// inputs are not validated yet when the confirmation is shown
function listFiles(files: string[] | undefined) {
  return files?.map((file) => code(basename(file))).join(', ') || 'no files'
}

function code(text: string) {
  return `\`${text.replaceAll('`', "'")}\``
}
