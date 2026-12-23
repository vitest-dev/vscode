import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type WebSocket from 'ws'
import type { ResolvedMeta } from '../apiProcess'
import type { VitestPackage } from './pkg'
import type { ExtensionWorkerProcess } from './types'
import type { ProcessSpawnOptions } from './ws'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { WebSocketServer } from 'ws'
import type { AddressInfo } from 'node:net'
import { createBoundServer, loopbackHost } from '../net'
import { getConfig } from '../config'
import { workerPath } from '../constants'
import { createErrorLogger, log } from '../log'
import { findRuntimeExecutable, formatPkg, showVitestError } from '../utils'
import { waitForWsConnection } from './ws'

export async function createVitestProcess(pkg: VitestPackage, options?: ProcessSpawnOptions) {
  const pnpLoader = pkg.loader
  const pnp = pkg.pnp
  if (pnpLoader && !pnp) throw new Error('pnp file is required if loader option is used')
  const env = getConfig().env || {}
  const folderConfig = getConfig(pkg.folder)
  const runtimeArgs = folderConfig.nodeExecArgs || []
  const execArgv =
    pnpLoader && pnp
      ? [
          '--require',
          pnp,
          '--experimental-loader',
          pathToFileURL(pnpLoader).toString(),
          ...runtimeArgs,
        ]
      : runtimeArgs
  const executable = await findRuntimeExecutable(pkg.runtime, pkg.cwd)
  if (executable.endsWith('.CMD')) {
    log.error(`Executable resolved to CMD instead of EXE. The PATH: ${process.env.PATH}`)
  }
  let executablePath = workerPath
  if (folderConfig.runtime === 'deno') {
    execArgv.push('-A')
    executablePath = pathToFileURL(workerPath).toString()
  }
  if (folderConfig.runtime === 'bun') {
    execArgv.push('--bun')
  }
  const arvString = execArgv.join(' ')
  const script = `${executable} ${arvString ? `${arvString} ` : ''}${executablePath}`.trim()
  log.info('[API]', `Running ${formatPkg(pkg)} with "${script}"`)
  const logLevel = folderConfig.logLevel
  const server = await createBoundServer()
  const { port } = server.address() as AddressInfo
  const wss = new WebSocketServer({ server })
  const wsAddress = `ws://${loopbackHost}:${port}`
  const vitest = spawn(executable, [...execArgv, executablePath], {
    env: {
      ...process.env,
      ...env,
      VITEST_VSCODE_LOG: env.VITEST_VSCODE_LOG ?? process.env.VITEST_VSCODE_LOG ?? logLevel,
      VITEST_VSCODE: 'true',
      // same env var as `startVitest`
      // https://github.com/vitest-dev/vitest/blob/5c7e9ca05491aeda225ce4616f06eefcd068c0b4/packages/vitest/src/node/cli/cli-api.ts
      TEST: 'true',
      VITEST_WS_ADDRESS: wsAddress,
      VITEST: 'true',
      NODE_ENV: env.NODE_ENV ?? process.env.NODE_ENV ?? 'test',
      FORCE_COLOR: '1',
    },
    cwd: pkg.cwd,
  })

  vitest.on('exit', () => {
    server.close(createErrorLogger('Failed to close server'))
  })

  vitest.stdout?.on('data', (d) => {
    const content = d.toString()
    log.worker('info', content)
  })
  vitest.stderr?.on('data', (chunk) => {
    const string = chunk.toString()
    log.worker('error', string)
    if (string.startsWith(' MISSING DEPENDENCY')) {
      const error = string.split(/\r?\n/, 1)[0].slice(' MISSING DEPENDENCY'.length)
      showVitestError(error)
    }
  })

  return new Promise<ResolvedMeta>((resolve, reject) => {
    function onExit(code: number | null) {
      reject(new Error(`Vitest process exited with code ${code}`))
    }

    function onError(error: Error) {
      reject(error)
      log.error('Current PATH:', process.env.PATH)
    }

    vitest.on('exit', onExit)
    vitest.on('error', onError)

    waitForWsConnection(wss, pkg, 'child_process', options)
      .then(
        (meta) => {
          const process = new ExtensionChildProcess(vitest, meta.ws)
          resolve({
            ...meta,
            process,
          })
        },
        (error) => {
          vitest.kill()
          reject(error)
        },
      )
      .finally(() => {
        vitest.off('exit', onExit)
        vitest.off('error', onError)
      })
  })
}

class ExtensionChildProcess implements ExtensionWorkerProcess {
  constructor(
    private child: ChildProcessWithoutNullStreams,
    ws: WebSocket,
  ) {
    // stop the process if websocket connection was somehow closed
    ws.on('close', () => {
      if (!child.killed) {
        child.kill()
      }
    })
  }

  get closed(): boolean {
    return this.child.exitCode != null
  }

  kill() {
    this.child.kill()
  }

  onExit(listener: (code: number | null) => void, options?: { once?: boolean }) {
    const method = options?.once ? 'once' : 'on'
    this.child[method]('exit', listener)
    return () => {
      this.child.off('exit', listener)
    }
  }
}
