import assert from 'node:assert/strict'
import test from 'node:test'
import { loadChatAppAfterBoot } from '../../src/renderer/internal-pages/chat/boot-app-load'

function fixture(visibilityState: DocumentVisibilityState = 'visible') {
  class Page extends EventTarget { visibilityState = visibilityState }
  const page = new Page()
  let serial = 0, starts = 0
  const frames = new Map<number, () => void>(), tasks = new Map<number, () => void>()
  const delays: number[] = []
  const clock = {
    requestAnimationFrame: (callback: () => void) => { frames.set(++serial, callback); return serial },
    cancelAnimationFrame: (id: number) => { frames.delete(id) },
    setTimeout: (callback: () => void, delay: number) => { delays.push(delay); tasks.set(++serial, callback); return serial },
    clearTimeout: (id: number) => { tasks.delete(id) },
  }
  const flush = (queue: Map<number, () => void>) => {
    for (const [id, run] of [...queue]) { queue.delete(id); run() }
  }
  return { page, clock, frames, tasks, delays, start: () => { starts++ }, starts: () => starts,
    frame: () => flush(frames), task: () => flush(tasks),
    hide: () => { page.visibilityState = 'hidden'; page.dispatchEvent(new Event('visibilitychange')) } }
}

test('visible boot yields through a rendering opportunity before heavy evaluation', () => {
  const f = fixture()
  loadChatAppAfterBoot(f.start, f.clock, f.page)
  assert.equal(f.starts(), 0)
  assert.equal(f.tasks.size, 0)
  f.frame()
  assert.equal(f.starts(), 0, 'rAF itself precedes paint; do not evaluate inside it')
  assert.deepEqual(f.delays, [0], 'No animation-duration or arbitrary input delay')
  f.task()
  assert.equal(f.starts(), 1)
  f.hide(); f.frame(); f.task()
  assert.equal(f.starts(), 1)
})

test('hidden warm surfaces load immediately without waiting for animation frames', () => {
  const f = fixture('hidden')
  loadChatAppAfterBoot(f.start, f.clock, f.page)
  assert.equal(f.starts(), 1)
  assert.equal(f.frames.size, 0)
  assert.equal(f.tasks.size, 0)
})

test('hiding before the rendering opportunity cancels its frame and loads once', () => {
  const f = fixture()
  loadChatAppAfterBoot(f.start, f.clock, f.page)
  f.hide()
  assert.equal(f.starts(), 1)
  assert.equal(f.frames.size, 0)
  assert.equal(f.tasks.size, 0)
  f.page.visibilityState = 'visible'
  f.hide(); f.frame(); f.task()
  assert.equal(f.starts(), 1)
})

test('hiding after the frame retires the pending task without double loading', () => {
  const f = fixture()
  loadChatAppAfterBoot(f.start, f.clock, f.page)
  f.frame()
  assert.equal(f.tasks.size, 1)
  f.hide()
  assert.equal(f.starts(), 1)
  assert.equal(f.tasks.size, 0)
  f.task()
  assert.equal(f.starts(), 1)
})
