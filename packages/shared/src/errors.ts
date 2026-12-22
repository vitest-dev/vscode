import type { ExtensionUnhandledError } from './index'

const MAX_CAUSE_DEPTH = 5

/**
 * Unhandled errors can be anything that was thrown, so they are reduced to
 * a plain object that is safe to send through the RPC.
 */
export function serializeUnhandledError(
  error: unknown,
  parseStacks: (error: Error) => ExtensionUnhandledError['stacks'],
  depth = 0,
): ExtensionUnhandledError {
  if (typeof error !== 'object' || error === null) {
    return { name: 'Error', message: String(error) }
  }
  const err = error as Record<string, any>
  let stacks = err.stacks as ExtensionUnhandledError['stacks']
  if (!stacks && typeof err.stack === 'string') {
    try {
      stacks = parseStacks(err as Error)
    } catch {
      // the stack is only additional information
    }
  }
  return {
    name: String(err.name || 'Error'),
    message: String(err.message ?? ''),
    stack: typeof err.stack === 'string' ? err.stack : undefined,
    stacks,
    cause:
      err.cause != null && depth < MAX_CAUSE_DEPTH
        ? serializeUnhandledError(err.cause, parseStacks, depth + 1)
        : undefined,
    testPath: err.VITEST_TEST_PATH,
    testName: err.VITEST_TEST_NAME,
  }
}
