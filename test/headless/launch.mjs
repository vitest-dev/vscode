#!/usr/bin/env node
// Starts VS Code (VSCODE_TEST_EXECUTABLE) with invisible windows.
//
// VS Code has no headless mode, and the packaged Electron ignores NODE_OPTIONS,
// so the main process is paused on start and patched through the inspector.
// The windows are transparent instead of hidden because Chromium doesn't render
// hidden windows, and Playwright cannot interact with them.
import { spawn } from 'node:child_process'
import process from 'node:process'
import { createInterface } from 'node:readline'

/* global WebSocket */

// serialized and executed in the main process of VS Code
function hideWindows(electron) {
  const { app, BrowserWindow } = electron
  const { showInactive, setOpacity } = BrowserWindow.prototype
  const noop = () => {}

  // no dock icon, and the app doesn't take the focus
  app.setActivationPolicy('prohibited')
  app.dock.show = () => Promise.resolve()
  app.focus = noop

  BrowserWindow.prototype.show = showInactive
  BrowserWindow.prototype.focus = noop
  BrowserWindow.prototype.moveTop = noop
  BrowserWindow.prototype.setOpacity = noop

  app.on('browser-window-created', (_, window) => {
    setOpacity.call(window, 0)
    window.setIgnoreMouseEvents(true)
  })
}

async function patchMainProcess(url) {
  const ws = new WebSocket(url)
  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = () => reject(new Error(`Cannot connect to ${url}`))
  })

  let lastId = 0
  const requests = new Map()
  const { promise: paused, resolve: onPaused } = Promise.withResolvers()
  ws.onmessage = ({ data }) => {
    const message = JSON.parse(data)
    if (message.method === 'Debugger.paused') onPaused()
    const request = requests.get(message.id)
    if (!request) return
    requests.delete(message.id)
    const error = message.error?.message ?? message.result?.exceptionDetails?.exception?.description
    if (error) request.reject(new Error(error))
    else request.resolve(message.result)
  }
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      requests.set(++lastId, { resolve, reject })
      ws.send(JSON.stringify({ id: lastId, method, params }))
    })

  await send('Runtime.enable')
  await send('Debugger.enable')
  await send('Runtime.runIfWaitingForDebugger')
  await paused
  await send('Runtime.evaluate', {
    expression: `(${hideWindows})(require('electron'))`,
    // provides "require"
    includeCommandLineAPI: true,
  })
  await send('Debugger.resume')
  ws.close()
}

const executable = process.env.VSCODE_TEST_EXECUTABLE
if (!executable) throw new Error('VSCODE_TEST_EXECUTABLE is not defined')

// Playwright passes down its own --inspect=0
const args = process.argv.slice(2).filter((arg) => arg !== '--inspect=0')
const vscode = spawn(executable, ['--inspect-brk=0', ...args], {
  stdio: ['inherit', 'inherit', 'pipe'],
})

vscode.on('error', (error) => {
  console.error(error)
  process.exit(1)
})
vscode.on('close', (code, signal) => {
  if (signal) {
    process.removeAllListeners(signal)
    process.kill(process.pid, signal)
  } else {
    process.exit(code ?? 1)
  }
})
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => vscode.kill(signal))
}
process.on('exit', () => vscode.kill('SIGKILL'))

let patched = false
for await (const line of createInterface({ input: vscode.stderr })) {
  const url = !patched && line.match(/^Debugger listening on (ws:\/\/\S+)/)?.[1]
  if (url) {
    patched = true
    await patchMainProcess(url)
  }
  // Playwright connects as soon as it sees the url, so print it after the patch
  process.stderr.write(`${line}\n`)
}
