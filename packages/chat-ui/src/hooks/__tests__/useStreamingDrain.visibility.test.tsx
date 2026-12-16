// @vitest-environment jsdom

import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useStreamingDrain } from '../useStreamingDrain'
import { useSettleStreamingTokenFades } from '../useSettleStreamingTokenFades'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function StreamingProbe({ text }: { text: string }) {
  const containerRef = React.useRef<HTMLDivElement | null>(null)
  const { displayText, settledVersion } = useStreamingDrain({ text, isFinal: false, segmentKey: 'visibility-test' })
  useSettleStreamingTokenFades(containerRef, settledVersion, Boolean(text))
  return <div ref={containerRef} data-settled-version={settledVersion}>
    {displayText.split('').map((character, index) => <span key={index}>{character}</span>)}
  </div>
}

describe('hidden text settlement and foreground streaming', () => {
  let container: HTMLDivElement
  let root: Root
  let frameId: number
  let frameTime: number
  let frames: Map<number, FrameRequestCallback>
  let finishToken: ReturnType<typeof vi.fn>
  let visibilityDescriptor: PropertyDescriptor | undefined

  function setVisibility(state: DocumentVisibilityState) {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    document.dispatchEvent(new Event('visibilitychange'))
  }

  async function advanceFrame() {
    frameTime += 16
    await act(async () => {
      vi.advanceTimersByTime(16)
      const pending = [...frames.values()]
      frames.clear()
      for (const callback of pending) callback(frameTime)
    })
  }

  beforeEach(() => {
    vi.useFakeTimers()
    frameId = 0
    frameTime = 0
    frames = new Map()
    finishToken = vi.fn()
    visibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    setVisibility('visible')
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++frameId, callback)
      return frameId
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
    Object.defineProperty(HTMLElement.prototype, 'getAnimations', {
      configurable: true,
      value: () => [{ animationName: 'streaming-token-in', finish: finishToken }],
    })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    Reflect.deleteProperty(HTMLElement.prototype, 'getAnimations')
    if (visibilityDescriptor) Object.defineProperty(document, 'visibilityState', visibilityDescriptor)
    else Reflect.deleteProperty(document, 'visibilityState')
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('shows naturally paced words on receipt without waiting for an animation frame', async () => {
    const prefix = 'First'
    await act(async () => root.render(<StreamingProbe text={prefix} />))
    for (const suffix of [' word', ' word repeated', ' word repeated again.']) {
      await act(async () => root.render(<StreamingProbe text={prefix + suffix} />))
      expect(container.textContent).toBe(prefix + suffix)
    }
  })

  it.each([80, 120, 400])('settles all %i hidden characters while preserving animation for new foreground text', async (hiddenChars) => {
    const head = 'Already shown. '
    const restoredText = head + 'x'.repeat(hiddenChars)
    await act(async () => root.render(<StreamingProbe text={head} />))
    await act(async () => vi.advanceTimersByTime(300))
    await act(async () => setVisibility('hidden'))
    finishToken.mockClear()
    // Hidden text settles in the commit that delivers it and its token fades
    // are finished right away, so the hidden DOM is what the first frame after
    // return will show.
    await act(async () => root.render(<StreamingProbe text={restoredText} />))
    expect(container.textContent).toBe(restoredText)
    expect(container.firstElementChild?.getAttribute('data-settled-version')).toBe('1')
    expect(finishToken).toHaveBeenCalled()

    await act(async () => setVisibility('visible'))
    expect(container.textContent).toBe(restoredText)
    expect(container.firstElementChild?.getAttribute('data-settled-version')).toBe('1')

    for (let frame = 0; frame < 16; frame++) await advanceFrame()
    finishToken.mockClear()
    for (let frame = 0; frame < 20; frame++) await advanceFrame()
    expect(container.textContent).toBe(restoredText)
    expect(finishToken).not.toHaveBeenCalled()

    const foregroundText = restoredText + ' New foreground words.'.repeat(4)
    await act(async () => root.render(<StreamingProbe text={foregroundText} />))
    expect(container.textContent).toBe(restoredText)
    await advanceFrame()
    await advanceFrame()
    expect(container.textContent?.length).toBeGreaterThan(restoredText.length)
    expect(container.textContent?.length).toBeLessThan(foregroundText.length)
    expect(container.firstElementChild?.getAttribute('data-settled-version')).toBe('1')
    expect(finishToken).not.toHaveBeenCalled()
  })
})
