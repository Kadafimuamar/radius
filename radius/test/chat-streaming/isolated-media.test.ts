import assert from 'node:assert/strict'
import test from 'node:test'
import { isolatedMediaProfile, assertMediaSample } from './fixtures/isolated-media-probe.mjs'

test('media controls vary PiP and Space switching without silently adding chat or changing duration', () => {
  const foreground = isolatedMediaProfile('foreground'), pip = isolatedMediaProfile('pip'), spaces = isolatedMediaProfile('spaces')
  assert.deepEqual([foreground.pip, pip.pip, spaces.pip], [false, true, true])
  assert.deepEqual([foreground.switchSpaces, pip.switchSpaces, spaces.switchSpaces], [false, false, true])
  for (const profile of [foreground, pip, spaces]) {
    assert.equal(profile.durationMs, 64000)
    assert.equal(profile.sampleCadenceMs, 8000)
    assert.equal(profile.switchCadenceMs, 2000)
  }
  assert.throws(() => isolatedMediaProfile('unknown'))
})

test('media samples require actual decoded audio/video and the requested PiP state', () => {
  const value = { connection: 'connected', audioContext: 'running', pip: true, paused: false, errors: [], currentTime: 1,
    inbound: [{ kind: 'audio', bytesReceived: 200, totalSamplesReceived: 4800 }, { kind: 'video', bytesReceived: 800, framesDecoded: 3 }] }
  assert.doesNotThrow(() => assertMediaSample(value, isolatedMediaProfile('pip')))
  assert.throws(() => assertMediaSample(value, isolatedMediaProfile('foreground')))
  assert.throws(() => assertMediaSample({ ...value, audioContext: 'suspended' }, isolatedMediaProfile('pip')))
  assert.throws(() => assertMediaSample({ ...value, paused: true }, isolatedMediaProfile('pip')))
  assert.throws(() => assertMediaSample({ ...value, inbound: [{ kind: 'audio', bytesReceived: 200 }, value.inbound[1]] }, isolatedMediaProfile('pip')))
  assert.throws(() => assertMediaSample({ ...value, inbound: [value.inbound[0], { ...value.inbound[1], framesDecoded: 0 }] }, isolatedMediaProfile('pip')))
})
