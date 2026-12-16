import {performance} from 'node:perf_hooks'

/** Serialized into a disposable fixture's main process. Observe only its source
 * window. No payloads, lifecycle leases, native selection or policy changes. */
export function installWindowSelectionTiming(ipcMain, window, limit = 8192) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 8192) throw Error('Invalid sample limit')
  const channel = 'browser-runtime:command', handlers = ipcMain._invokeHandlers
  const originalHandler = handlers?.get(channel), originalSelect = window.selectBrowserTab
  if (typeof originalHandler !== 'function' || typeof originalSelect !== 'function')
    throw Error('Window selection observation unavailable')
  const own = Object.hasOwn(window, 'selectBrowserTab'), events = []
  let count = 0, omitted = 0, inFlight = 0, cleanupResult
  const start = kind => ({kind, at: Date.now(), start: performance.now()})
  const finish = (event, failed) => {
    count++
    if (events.length < limit) events.push({kind:event.kind, at:event.at, elapsedMs:performance.now()-event.start, failed})
    else omitted++
  }
  const wrappedSelect = function (...args) {
    const event = start('native-select-call');let failed = true
    try {const result = originalSelect.apply(this,args);failed=false;return result}
    finally {finish(event,failed)}
  }
  const wrappedHandler = function (event, token, command, ...rest) {
    if (event?.sender !== window.webContents || command?.type !== 'select')
      return originalHandler.call(this,event,token,command,...rest)
    const timing = start('main-selection-handler');inFlight++
    try {
      const value = originalHandler.call(this,event,token,command,...rest)
      return Promise.resolve(value).then(
        result => {finish(timing,false);inFlight--;return result},
        error => {finish(timing,true);inFlight--;throw error})
    } catch (error) {finish(timing,true);inFlight--;throw error}
  }
  window.selectBrowserTab = wrappedSelect
  if (window.selectBrowserTab !== wrappedSelect) throw Error('Cannot observe native selection method')
  handlers.set(channel,wrappedHandler)
  const snapshot = () => ({count,omitted,inFlight,events:events.map(event=>({...event})),
    scope:'Diagnostic-only main-handler and nested synchronous native-call wall time, not presented-frame latency. No command payload retention. Do not sum nested spans.'})
  const cleanup = () => {
    if (cleanupResult) return {...cleanupResult,alreadyCleaned:true}
    const handlerOwned = handlers.get(channel) === wrappedHandler, methodOwned = window.selectBrowserTab === wrappedSelect
    if (handlerOwned) handlers.set(channel,originalHandler)
    if (methodOwned) {if(own)window.selectBrowserTab=originalSelect;else delete window.selectBrowserTab}
    cleanupResult = {restored:handlerOwned&&methodOwned,inFlight}
    return {...cleanupResult}
  }
  return {snapshot,cleanup}
}
