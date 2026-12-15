/* eslint-disable @typescript-eslint/no-require-imports -- Owned Electron runtime fixture. */
/* global require, process, console, __dirname */
const { app, BrowserWindow } = require('electron')
const { readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

if (!process.env.PERF_PROFILE || !process.env.PERF_OUTPUT) throw new Error('Owned profile and output required')
app.setPath('userData', process.env.PERF_PROFILE)
app.whenReady().then(async () => {
  app.dock?.hide()
  const window = new BrowserWindow({ show: false, webPreferences: {
    contextIsolation: true, sandbox: true, nodeIntegration: false,
    preload: join(__dirname, 'host-product-lifecycle-preload.cjs'),
  } })
  try {
    await window.loadURL('data:text/html,<title>Lifecycle transport fixture</title>')
    const source = readFileSync(join(__dirname, 'host-product-lifecycle-renderer.js'), 'utf8')
    const result = await window.webContents.executeJavaScript(source + '\nRadiusHostLifecycleTest.run()')
    if (!result?.passed) throw new Error('Lifecycle transport fixture did not pass')
    result.versions = process.versions
    result.scope = 'Real native lifecycle registration and sandboxed contextBridge with production Radius adapters; operation invocations are controlled. Not whole-product quiescence, native retirement or memory qualification.'
    writeFileSync(join(process.env.PERF_OUTPUT, 'host-product-lifecycle-consumer.json'), JSON.stringify(result, null, 2))
    console.log('HOST_PRODUCT_LIFECYCLE passed', JSON.stringify(result))
  } finally { window.destroy() }
  app.exit(0)
}).catch(error => { console.error(error); app.exit(1) })
