import assert from 'node:assert/strict'
import test from 'node:test'

import {
  RendererNativeWebContentsKeybindingService,
} from '../../src/renderer/lib/shortcuts/renderer-native-web-contents-keybinding-service.ts'
import type { WebsiteKeybindingEventDetail } from '../../src/renderer/lib/shortcuts/keybindings-state.ts'
import { PAGE_WINDOW_DRAG_CHANNEL, type WindowDragBeginRequest } from '../../src/shared/window/contracts'
import {
  clearSyntheticInputFor,
  recordSyntheticInputEvent,
} from '../../src/renderer/features/contentview/lib/synthetic-input-gate.ts'

class FakeWebContents extends EventTarget {
  readonly isDestroyed = false

  constructor(readonly id: number) {
    super()
  }

  emit(payload: unknown, inDetail = false): void {
    const event = new Event('ipc-message') as Event & {
      channel?: string
      args?: unknown
      detail?: { channel: string; args: unknown }
    }
    if (inDetail) {
      event.detail = { channel: 'browser-shell:keybinding-event', args: payload }
    } else {
      event.channel = 'browser-shell:keybinding-event'
      event.args = payload
    }
    this.dispatchEvent(event)
  }
}

function target(value: FakeWebContents): ElectronWebContents {
  return value as unknown as ElectronWebContents
}

test('native WebContents keybindings follow the authoritative visible target set', () => {
  const dispatched: WebsiteKeybindingEventDetail[] = []
  const service = new RendererNativeWebContentsKeybindingService({
    dispatch: (detail) => dispatched.push(detail),
  })
  const first = new FakeWebContents(1)
  const second = new FakeWebContents(2)

  service.updateTargets([target(first), target(second), target(first)])
  first.emit([{ accelerator: 'Command+L', defaultPrevented: false }])
  second.emit({ accelerator: 'Command+F', defaultPrevented: true }, true)
  assert.deepEqual(dispatched, [
    { accelerator: 'Command+L', defaultPrevented: false },
    { accelerator: 'Command+F', defaultPrevented: true },
  ])

  service.updateTargets([target(second)])
  first.emit({ accelerator: 'Command+T', defaultPrevented: false })
  second.emit({ accelerator: 'Command+W' })
  assert.deepEqual(dispatched.at(-1), {
    accelerator: 'Command+W',
    defaultPrevented: false,
  })
  assert.equal(dispatched.length, 3)

  service.release()
  second.emit({ accelerator: 'Command+R', defaultPrevented: false })
  assert.equal(dispatched.length, 3)
})

test('native WebContents keybindings replace reused ids and ignore malformed IPC', () => {
  const dispatched: WebsiteKeybindingEventDetail[] = []
  const service = new RendererNativeWebContentsKeybindingService({
    dispatch: (detail) => dispatched.push(detail),
  })
  const stale = new FakeWebContents(7)
  const current = new FakeWebContents(7)

  service.updateTargets([target(stale)])
  service.updateTargets([target(current)])
  stale.emit({ accelerator: 'Command+1' })
  current.dispatchEvent(new Event('ipc-message'))
  current.emit({ accelerator: '' })
  current.emit({ accelerator: 'Command+2', defaultPrevented: 1 })

  assert.deepEqual(dispatched, [{
    accelerator: 'Command+2',
    defaultPrevented: false,
  }])
})

test('page drag requests use the bound visible handle, reject bad coordinates, and stop after release', () => {
  const requests: WindowDragBeginRequest[] = []
  const service = new RendererNativeWebContentsKeybindingService({ dispatch: () => {}, beginPageWindowDrag: request => requests.push(request) })
  const tab = new FakeWebContents(7)
  const send = (payload: unknown) => tab.dispatchEvent(Object.assign(new Event('ipc-message'), {
    channel: PAGE_WINDOW_DRAG_CHANNEL, args: [payload],
  }))
  service.updateTargets([target(tab)])
  send({ screenX: 10, screenY: 20, pageWebContentsId: 900 })
  send({ screenX: NaN, screenY: 20 })
  send({ screenX: '10', screenY: 20 })
  send(null)
  assert.deepEqual(requests, [{ screenX: 10, screenY: 20, pageWebContentsId: 7 }])
  service.release()
  send({ screenX: 10, screenY: 20 })
  assert.equal(requests.length, 1)
})

// Harness keys arrive through CDP, so the page forwards them like user keys.
// The native path must honor the same synthetic-input gate as the DOM host.
test('native WebContents keybindings drop shortcuts while the harness is typing into that tab', () => {
  const dispatched: WebsiteKeybindingEventDetail[] = []
  const service = new RendererNativeWebContentsKeybindingService({
    dispatch: (detail) => dispatched.push(detail),
  })
  const driven = new FakeWebContents(31)
  const other = new FakeWebContents(32)
  service.updateTargets([target(driven), target(other)])

  try {
    recordSyntheticInputEvent({ targetWebContentsId: 31, kind: 'key', holdMs: 60_000 })
    driven.emit({ accelerator: 'Esc' })
    other.emit({ accelerator: 'Command+F' })
    assert.deepEqual(dispatched, [{ accelerator: 'Command+F', defaultPrevented: false }])

    clearSyntheticInputFor(31)
    driven.emit({ accelerator: 'Esc' })
    assert.deepEqual(dispatched.at(-1), { accelerator: 'Esc', defaultPrevented: false })
    assert.equal(dispatched.length, 2)
  } finally {
    clearSyntheticInputFor(31)
    service.release()
  }
})
