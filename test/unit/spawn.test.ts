import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { AddressInfo } from 'node:net'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { expect } from 'chai'
import { Uri } from 'vscode'
import { WebSocketServer } from 'ws'
import type { VitestPackage } from '../../packages/extension/src/spawn/pkg'
import { createBoundServer } from '../../packages/extension/src/net'
import { waitForChildProcessConnection } from '../../packages/extension/src/spawn/child_process'

function createMockPkg(): VitestPackage {
  const cwd = tmpdir()
  return {
    folder: {
      uri: Uri.file(cwd),
      name: 'test-workspace',
      index: 0,
    },
    prefix: 'test:vitest.config.ts',
    vitestNodePath: `${cwd}/node_modules/vitest/dist/node.js`,
    vitestPackageJsonPath: `${cwd}/node_modules/vitest/package.json`,
    id: `${cwd}/vitest.config.ts`,
    cwd,
    version: '5.0.0',
    name: 'test',
    runtime: 'node',
  }
}

async function waitForExit(child: ChildProcessWithoutNullStreams) {
  if (child.exitCode == null && child.signalCode == null) {
    await once(child, 'exit')
  }
}

describe('waitForChildProcessConnection', () => {
  it('kills worker process and closes ws server when worker reports startup error', async () => {
    const server = await createBoundServer()
    const { port } = server.address() as AddressInfo
    const wss = new WebSocketServer({ server })
    const wsModulePath = require.resolve('ws')
    const workerScript = [
      'const { WebSocket } = require(process.argv[1]);',
      'const ws = new WebSocket(process.env.VITEST_WS_ADDRESS);',
      'ws.on("message", () => { ws.send(JSON.stringify({ type: "error", error: "REQUIRED_VAR not set" })); });',
      'setInterval(() => {}, 10000);',
    ].join(' ')

    const child = spawn(process.execPath, ['-e', workerScript, wsModulePath], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        VITEST_WS_ADDRESS: `ws://localhost:${port}`,
      },
    })

    try {
      let caught: Error | undefined
      try {
        await waitForChildProcessConnection(child, server, wss, createMockPkg())
      } catch (err) {
        caught = err as Error
      }

      expect(caught).to.be.an('error')
      expect(caught!.message).to.include('Vitest failed to start')
      expect(caught!.message).to.include('REQUIRED_VAR not set')

      await waitForExit(child)
      expect(child.exitCode != null || child.signalCode != null).to.equal(true)
      expect(server.listening).to.equal(false)
      expect(child.listenerCount('exit')).to.equal(0)
      expect(child.listenerCount('error')).to.equal(0)
      expect(wss.listenerCount('close')).to.equal(0)
    } finally {
      if (child.exitCode == null && child.signalCode == null) {
        child.kill()
      }
      wss.close()
      server.close()
    }
  })

  it('closes ws server and detaches listeners when child exits before ws connection', async () => {
    const server = await createBoundServer()
    const wss = new WebSocketServer({ server })
    const child = spawn(process.execPath, ['-e', 'process.exit(1)'], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
      },
    })

    try {
      let caught: Error | undefined
      try {
        await waitForChildProcessConnection(child, server, wss, createMockPkg())
      } catch (err) {
        caught = err as Error
      }

      expect(caught).to.be.an('error')
      expect(caught!.message).to.include('Vitest process exited with code 1')
      expect(server.listening).to.equal(false)
      expect(child.listenerCount('exit')).to.equal(0)
      expect(child.listenerCount('error')).to.equal(0)
      expect(wss.listenerCount('close')).to.equal(0)
    } finally {
      if (child.exitCode == null && child.signalCode == null) {
        child.kill()
      }
      wss.close()
      server.close()
    }
  })
})
