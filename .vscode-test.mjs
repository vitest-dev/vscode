import { defineConfig } from '@vscode/test-cli'

const mocha = {
  ui: 'bdd',
  preload: 'tsx/cjs',
}

export default defineConfig([
  {
    label: 'unit',
    files: 'test/unit/**/*.test.ts',
    mocha,
  },
  {
    // runs the built extension, so it requires "pnpm build"
    label: 'integration',
    files: 'test/integration/**/*.test.ts',
    workspaceFolder: 'samples/agent-tools',
    mocha: { ...mocha, timeout: 60_000 },
  },
])
