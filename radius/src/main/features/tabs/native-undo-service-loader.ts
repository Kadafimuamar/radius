import type { NativeRecentlyClosedService } from './native-recently-closed-service'

type Service = Pick<NativeRecentlyClosedService, 'close' | 'closeTabs' | 'execute' | 'dispose'>

/** Core browser input prepares this policy before exposing the window. Once
 * prepared, call native close in the command's stack: awaiting even a resolved
 * import promise allows another shortcut to capture the same active tab. Undo
 * encoding/storage may finish later without delaying the native mutation. */
export function createNativeUndoServiceLoader(loadService: () => Promise<Service>) {
  let ready: Service | undefined
  let pending: Promise<Service> | undefined
  let disposed = false
  const load = (): Promise<Service> => {
    if (disposed) return Promise.reject(Error('Native undo service is disposed'))
    if (pending) return pending
    const request = Promise.resolve().then(() => {
      if (disposed) throw Error('Native undo service is disposed')
      return loadService()
    }).then(service => {
      if (disposed) { service.dispose(); throw Error('Native undo service is disposed') }
      ready = service
      return service
    })
    pending = request
    void request.catch(() => { if (pending === request) pending = undefined })
    return request
  }
  const close: Service['close'] = (...args) => disposed ? Promise.reject(Error('Native undo service is disposed')) : ready
    ? ready.close(...args) : load().then(service => service.close(...args))
  const closeTabs: Service['closeTabs'] = (...args) => disposed ? Promise.reject(Error('Native undo service is disposed')) : ready
    ? ready.closeTabs(...args) : load().then(service => service.closeTabs(...args))
  const dispose = () => {
    if (disposed) return
    disposed = true
    ready?.dispose()
    ready = undefined
  }
  return { load, close, closeTabs, dispose }
}
