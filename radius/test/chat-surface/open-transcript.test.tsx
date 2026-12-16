// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { chatBootstrapSnapshot } from '../../src/renderer/internal-pages/chat/bootstrap-snapshot'
import { takeOpeningRoot } from '../../src/renderer/internal-pages/chat/chat-root'
import { openTranscript } from '../../src/renderer/internal-pages/chat/open-transcript'

it('commits formatted Markdown on the first visible render of a saved tail', async () => {
  const app = document.createElement('div')
  app.id = 'app'
  document.body.append(app)
  let deliver!: (value: unknown) => void
  chatBootstrapSnapshot.connect({
    onMessage(_channel, receive) { deliver = receive; return () => {} },
    postMessage() {},
  }, 'long', null)
  const route = { chatId: 'long', exists: true }
  const metadata = { activeTurnIndex: 4999, turnId: 't' }
  const messages = [
    { id: 'u', role: 'user', metadata, parts: [{ type: 'text', text: 'Round 5000' }] },
    { id: 'a', role: 'assistant', metadata, parts: [{ type: 'text', text: '**Update 5000**\n\nSaved reply' }] },
  ]
  const visible: string[] = []
  const observer = new MutationObserver(() => {
    if (app.textContent?.includes('Update 5000')) visible.push(app.textContent)
  })
  observer.observe(app, { subtree: true, childList: true, characterData: true })
  try {
    deliver({ route, session: { openingTail: true, messages } })
    expect(openTranscript('long', { accent: '#8ddfba', inSplitPane: true })).toBe(true)
    expect(app.textContent).not.toContain('**Update 5000**')
    await vi.waitFor(() => expect(app.querySelector('strong')?.textContent).toBe('Update 5000'))
    expect(visible.length).toBeGreaterThan(0)
    expect(visible.every(text => !text.includes('**'))).toBe(true)
    expect(chatBootstrapSnapshot.read('long')).toBeNull()
  } finally {
    observer.disconnect()
    deliver({ route, session: { messages } })
    takeOpeningRoot()?.unmount()
    app.remove()
  }
})
