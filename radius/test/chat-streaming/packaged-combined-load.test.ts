import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { combinedPageHtml, readLoopbackMedia, stopLoopbackMedia } from './fixtures/packaged-combined-load-probe.mjs'

test('combined browser page is deterministic, substantial and has no external resources', () => {
  const html = combinedPageHtml()
  assert.equal(html, combinedPageHtml())
  assert.equal((html.match(/<p>/g) ?? []).length, 500)
  assert(html.includes('id="document"'))
  assert(html.includes('<canvas'))
  assert(html.includes('<video muted'))
  assert(!/https?:|src=|getUserMedia/.test(html))
})

test('serialized media observation uses actual inbound stats and preserves missing counters', async () => {
  const video = { paused: false, currentTime: 12 }
  const media = { receiver: { connectionState: 'connected', getStats: async () => new Map([
    ['audio', { type: 'inbound-rtp', kind: 'audio', bytesReceived: 800, totalSamplesReceived: 48000 }],
    ['video', { type: 'inbound-rtp', kind: 'video', bytesReceived: 1000, framesDecoded: 24 }],
    ['outbound', { type: 'outbound-rtp', kind: 'video', bytesSent: 2000 }],
  ]) }, audio: { state: 'running' }, video, errors: [], presentedFrames: 20, maxFrameCallbackGapMs: 80 }
  const value = await runInNewContext(`(${readLoopbackMedia.toString()})()`, {
    window: { __combinedMedia: media }, document: { pictureInPictureElement: video },
  })
  assert.equal(value.inbound.length, 2)
  assert.equal(value.inbound[0].totalSamplesReceived, 48000)
  assert.equal(value.inbound[1].framesDecoded, 24)
  assert.equal(value.inbound[0].framesDecoded, undefined)
  assert.equal(value.pip, true)
  await assert.rejects(runInNewContext(`(${readLoopbackMedia.toString()})()`, { window: {} }), /not running/)
})

test('serialized media cleanup releases PiP, clocks, tracks and both local peers', async () => {
  const calls: string[] = []
  const track = () => ({ stop: () => calls.push('track') })
  const media = { timer: 9, callback: 10, video: { cancelVideoFrameCallback: (id: number) => calls.push('frame-' + id), srcObject: {} },
    stream: { getTracks: () => [track(), track()] }, received: { getTracks: () => [track(), track()] },
    sender: { close: () => calls.push('sender') }, receiver: { close: () => calls.push('receiver') },
    oscillator: { stop: () => calls.push('oscillator') }, audio: { close: async () => calls.push('audio') } }
  const window: { __combinedMedia?: typeof media } = { __combinedMedia: media }
  const context = { window, clearInterval: (id: number) => calls.push('timer-' + id),
    document: { pictureInPictureElement: media.video, exitPictureInPicture: async () => calls.push('pip') } }
  await runInNewContext(`(${stopLoopbackMedia.toString()})()`, context)
  assert.deepEqual(calls, ['pip', 'timer-9', 'frame-10', 'track', 'track', 'track', 'track', 'sender', 'receiver', 'oscillator', 'audio'])
  assert.equal(window.__combinedMedia, undefined)
  assert.equal(media.video.srcObject, null)
  await runInNewContext(`(${stopLoopbackMedia.toString()})()`, context)
  assert.equal(calls.length, 11)
})
