import type { RunnerTask, RunnerTestFile, TestError } from 'vitest'
import type {
  ExtensionEnvironment,
  ExtensionUnhandledError,
  SourceModuleDiagnostic,
} from 'vitest-vscode-shared'
import { stripVTControlCharacters } from 'node:util'
import { getErrorMessage } from '../utils'

// The output goes into the context of a language model, so it has to be bounded
const MAX_FAILURES = 20
const MAX_ERROR_LENGTH = 4_000
const MAX_STACK_FRAMES = 5
const MAX_IMPORTS = 30
const MAX_CODE_LENGTH = 30_000

export interface TestRunOutcome {
  files: RunnerTestFile[]
  unhandledErrors: ExtensionUnhandledError[]
  /** The error that prevented Vitest from starting or finishing the run. */
  error?: Error
}

export function formatOutcome(outcome: TestRunOutcome): string {
  const counts = { passed: 0, failed: 0, skipped: 0 }
  const failures: string[] = []

  const visit = (file: RunnerTestFile, task: RunnerTask, parents: string[]) => {
    const isFile = task === file
    const names = isFile ? parents : [...parents, task.name]
    if (task.type === 'test') {
      if (task.result?.state === 'pass') counts.passed++
      else if (task.result?.state === 'fail') counts.failed++
      else counts.skipped++
    }
    if (task.result?.state === 'fail' && task.result.errors?.length) {
      const location = task.location ? `:${task.location.line}` : ''
      const project = file.projectName ? ` [${file.projectName}]` : ''
      const title = [`${file.filepath}${location}${project}`, ...names].join(' > ')
      const errors = task.result.errors.map((error) => formatError(error as TestError))
      failures.push(`FAIL ${title}\n${errors.join('\n')}`)
    }
    if (task.type === 'suite') task.tasks.forEach((child) => visit(file, child, names))
  }
  outcome.files.forEach((file) => visit(file, file, []))

  for (const error of outcome.unhandledErrors) {
    const origin = [error.testPath, error.testName].filter(Boolean).join(' > ')
    failures.push(
      `UNHANDLED ERROR${origin ? ` while running ${origin}` : ''}\n${formatError(error as TestError)}`,
    )
  }

  const summary = [
    `${counts.passed} passed`,
    `${counts.failed} failed`,
    `${counts.skipped} skipped`,
    `${outcome.unhandledErrors.length} unhandled errors`,
  ].join(', ')
  const parts = [`${summary} in ${outcome.files.length} test file(s).`]
  if (outcome.error) {
    parts.push(
      `The run did not finish, this is not a passing result.\n${truncate(stripVTControlCharacters(outcome.error.message), MAX_ERROR_LENGTH)}`,
    )
  } else if (outcome.unhandledErrors.length && !counts.failed) {
    parts.push('The run failed because of unhandled errors, even though no test failed.')
  }
  parts.push(...failures.slice(0, MAX_FAILURES))
  if (failures.length > MAX_FAILURES) {
    parts.push(`${failures.length - MAX_FAILURES} more failures are not shown.`)
  }
  return parts.join('\n\n')
}

function formatError(error: TestError) {
  const parts = [getErrorMessage(error)]
  if (error.diff) parts.push(stripVTControlCharacters(error.diff))
  const stacks = error.stacks || []
  for (const { method, file, line, column } of stacks.slice(0, MAX_STACK_FRAMES)) {
    parts.push(`  at ${method ? `${method} ` : ''}${file}:${line}:${column}`)
  }
  return truncate(parts.join('\n'), MAX_ERROR_LENGTH)
}

export interface ModuleInspection {
  /** Label of the config, there can be several in the workspace. */
  config: string
  diagnostic: SourceModuleDiagnostic
  projects: ExtensionEnvironment[]
  code: { project: string; environment: string; content: string }[]
}

export function formatInspection(file: string, inspection: ModuleInspection): string {
  const { diagnostic, projects, code } = inspection
  const parts: string[] = [`Module ${file} (config: ${inspection.config})`]

  const processed = projects.flatMap((project) =>
    project.environments.map(({ name }) => (project.name ? `${project.name}/${name}` : name)),
  )
  parts.push(`Transformed in environments: ${processed.join(', ') || 'none'}`)

  const imports = [
    ...diagnostic.modules.map((module) => ({
      ...module,
      label: `${module.rawUrl} (line ${module.start.line})`,
    })),
    ...diagnostic.untrackedModules.map((module) => ({
      ...module,
      label: `${module.url} (added by a transform or Vitest)`,
    })),
  ].sort((a, b) => getImportTime(b) - getImportTime(a))

  if (imports.length) {
    const lines = imports.slice(0, MAX_IMPORTS).map((module) => {
      const external = module.external ? ', externalized' : ''
      return `- ${module.label}: total ${ms(module.totalTime)}, self ${ms(module.selfTime)}, transform ${ms(module.transformTime || 0)}${external} -> ${module.resolvedId}`
    })
    parts.push(
      `Imports, slowest first ("total" includes nested static imports, "self" does not):\n${lines.join('\n')}`,
    )
    if (imports.length > MAX_IMPORTS) {
      parts.push(`${imports.length - MAX_IMPORTS} faster imports are not shown.`)
    }
  } else {
    parts.push('No import timings were recorded for this module.')
  }

  for (const { project, environment, content } of code) {
    const label = project ? `${project}/${environment}` : environment
    parts.push(`Code executed in ${label}:\n${truncate(content, MAX_CODE_LENGTH)}`)
  }
  return parts.join('\n\n')
}

function getImportTime(module: { totalTime: number; transformTime?: number }) {
  return module.totalTime + (module.transformTime || 0)
}

function ms(time: number) {
  return `${time.toFixed(1)}ms`
}

function truncate(text: string, length: number) {
  if (text.length <= length) return text
  return `${text.slice(0, length)}\n[truncated ${text.length - length} characters]`
}
