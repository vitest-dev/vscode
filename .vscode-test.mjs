import process from 'node:process'
import { parseArgs } from 'node:util'
import { defineConfig } from '@vscode/test-cli'
import { downloadAndUnzipVSCode } from '@vscode/test-electron'
import { isHeadless, resolveLaunchOptions } from './test/headless/index.mjs'

async function getHeadlessOptions() {
  // "useInstallation" disables the download, including the one of "--code-version"
  const { values } = parseArgs({
    options: { 'code-version': { type: 'string' } },
    strict: false,
  })
  const { executablePath, env } = resolveLaunchOptions(
    await downloadAndUnzipVSCode(values['code-version']),
  )
  return { useInstallation: { fromPath: executablePath }, env }
}

const launchOptions = isHeadless ? await getHeadlessOptions() : {}

const mocha = {
  ui: 'bdd',
  preload: 'tsx/cjs',
}

export default defineConfig([
  {
    ...launchOptions,
    label: 'unit',
    files: 'test/unit/**/*.test.ts',
    mocha,
  },
  {
    ...launchOptions,
    // runs the built extension, so it requires "pnpm build"
    label: 'integration',
    files: 'test/integration/**/*.test.ts',
    workspaceFolder: 'samples/agent-tools',
    mocha: { ...mocha, timeout: 60_000 },
  },
])
