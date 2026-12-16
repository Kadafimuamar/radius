// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { Editor } from '@tiptap/react'
import { expect, it, vi } from 'vitest'
import { TipTapEditor } from '../TipTapEditor'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it.each([
  'Surface 👩‍💻 ' + 'draft '.repeat(5500),
  '  leading  and trailing \t ',
  '\nfirst\n\nlast\n',
  'Use <section> &amp; literally, not HTML ',
])('restores draft text exactly on mount and asynchronous hydration (%#)', async (draft) => {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const editorRef = { current: null as Editor | null }
  const onChange = vi.fn()
  try {
    await act(async () => { root.render(<TipTapEditor value={draft} onChange={onChange} editorRef={editorRef} />) })
    expect(editorRef.current!.getText()).toBe(draft)
    await act(async () => { root.render(<TipTapEditor key="cold" value="" onChange={onChange} editorRef={editorRef} />) })
    await act(async () => { root.render(<TipTapEditor key="cold" value={draft} onChange={onChange} editorRef={editorRef} />) })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    expect(editorRef.current!.getText()).toBe(draft)
    expect(onChange).not.toHaveBeenCalled()
  } finally {
    await act(async () => { root.unmount() })
    container.remove()
  }
})

it('preserves whitespace and rich links when restoring saved HTML', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const editorRef = { current: null as Editor | null }
  const html = '<p>  Read <a href="https://example.com/">the docs</a>  </p>'
  try {
    await act(async () => { root.render(<TipTapEditor value="" htmlValue={html} onChange={() => {}} editorRef={editorRef} />) })
    expect(editorRef.current!.getText()).toBe('  Read the docs  ')
    await act(async () => { root.render(<TipTapEditor value="" htmlValue={html.replace('Read', 'Check')} onChange={() => {}} editorRef={editorRef} />) })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    expect(editorRef.current!.getText()).toBe('  Check the docs  ')
    expect(editorRef.current!.getHTML()).toContain('href="https://example.com/"')
  } finally {
    await act(async () => { root.unmount() })
    container.remove()
  }
})
