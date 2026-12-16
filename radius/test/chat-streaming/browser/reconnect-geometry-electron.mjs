import { app, BrowserWindow } from 'electron'
import console from 'node:console'
import process from 'node:process'
import { clearTimeout, setTimeout } from 'node:timers'

app.commandLine.appendSwitch('use-mock-keychain')
app.setPath('userData', process.argv[3])
const timeout = setTimeout(() => {
  console.error('Timed out loading the reconnect geometry fixture')
  app.exit(1)
}, 30000)
app.whenReady().then(async () => {
  app.dock?.hide()
  const window = new BrowserWindow({
    show: false,
    width: 900,
    height: 700,
    webPreferences: { backgroundThrottling: false, offscreen: true },
  })
  window.webContents.on('console-message', (event) => {
    if (event.level === 'error') console.error(event.message)
  })
  await window.loadURL(process.argv[2])
  const result = await window.webContents.executeJavaScript('window.reconnectGeometryResults')
  clearTimeout(timeout)
  process.stdout.write(`RECONNECT_GEOMETRY=${JSON.stringify(result)}\n`, () => app.exit(0))
}).catch((error) => {
  console.error(error)
  app.exit(1)
})
