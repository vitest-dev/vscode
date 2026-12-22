import process from 'node:process'
import { fileURLToPath } from 'node:url'

// Only on macOS, so the window doesn't get in the way of local runs.
// Windows and Linux always show it; use xvfb-run to hide it on Linux.
export const isHeadless =
  process.platform === 'darwin' && process.env.HEADED !== 'true' && !process.env.PWDEBUG

/**
 * Returns the executable and the environment variables to start VS Code with.
 * @param {string} executablePath
 * @returns {{ executablePath: string, env: Record<string, string> }}
 */
export function resolveLaunchOptions(executablePath) {
  if (!isHeadless) return { executablePath, env: {} }
  return {
    executablePath: fileURLToPath(new URL('./launch.mjs', import.meta.url)),
    env: { VSCODE_TEST_EXECUTABLE: executablePath },
  }
}
