import assert from 'node:assert/strict'

export function chatSurfaceStateSeed(index) {
  assert(Number.isInteger(index) && index >= 0 && index < 3)
  return { selection:{anchor:120+index*40,focus:60+index*20},scrollFraction:.2+index*.2 }
}

/** Read only the selected test surface. Never focus, select, scroll or repair it. */
export function readChatSurfaceState({ conversationId, surfaceId, anchorKey }) {
  const { document, location, localStorage, URL, performance } = globalThis
  const url = new URL(location.href)
  if (url.searchParams.get('id') !== conversationId || url.searchParams.get('surfaceId') !== surfaceId)
    throw Error('Wrong conversation or surface URL')
  const editor = document.querySelector('[contenteditable="true"]')
  const scroller = document.querySelector('[data-streaming-style-part="chat-scroll-container"]')
  if (!editor || !scroller) throw Error('Missing real composer or transcript')
  const selection = document.getSelection()
  const offset = (node, index) => {
    if (!node || !editor.contains(node)) return null
    const range = document.createRange()
    range.selectNodeContents(editor)
    range.setEnd(node, index)
    return range.toString().length
  }
  const viewport = scroller.getBoundingClientRect()
  const rows = [...scroller.querySelectorAll('[data-message-key]')]
  const anchor = anchorKey
    ? rows.find(row => row.getAttribute('data-message-key') === anchorKey)
    : rows.find(row => {
      const bounds = row.getBoundingClientRect()
      return bounds.bottom > viewport.top + 20 && bounds.top < viewport.bottom
    })
  if (!anchor) throw Error('Original transcript anchor is not mounted')
  const key = `browser-shell.chat.page-state.v1:${encodeURIComponent(surfaceId + '\u0000' + conversationId)}`
  const stored = JSON.parse(localStorage.getItem(key) ?? 'null')
  if (!stored || stored.chatId !== conversationId || !Array.isArray(stored.composer?.imageAttachments))
    throw Error('Surface-local persisted composer is unavailable')
  return {
    conversationId, surfaceId, origin: performance.timeOrigin,
    draft: editor.textContent,
    selection: { anchor: offset(selection?.anchorNode, selection?.anchorOffset),
      focus: offset(selection?.focusNode, selection?.focusOffset) },
    scroll: { anchorKey: anchor.getAttribute('data-message-key'),
      anchorOffset: anchor.getBoundingClientRect().top - viewport.top,
      top: scroller.scrollTop, height: scroller.scrollHeight, client: scroller.clientHeight },
    storedDraft: stored.composer.draft,
    attachments: stored.composer.imageAttachments.map(item => ({ id:item.id, name:item.originalName,
      mimeType:item.mimeType, size:item.size })),
    attachmentTitles: [...document.querySelectorAll('[data-chat-input-shell] [data-attachment-card-title]')]
      .map(node => node.textContent).filter(name => name?.startsWith('state-fixture-')),
  }
}

/** Independently inspect the actual attachment cache; never replace missing data. */
export async function readChatAttachmentHashes(ids) {
  const { indexedDB, crypto, setTimeout, clearTimeout } = globalThis
  const databases = await indexedDB.databases()
  if (!databases.some(database => database.name === 'browser-shell-chat-images'))
    throw Error('Attachment database does not exist')
  let db, finished = false, timer
  try {
    const records = await Promise.race([
      new Promise((resolve, reject) => {
        const request = indexedDB.open('browser-shell-chat-images')
        request.onupgradeneeded = () => { request.transaction.abort(); reject(Error('Unexpected attachment database upgrade')) }
        request.onerror = () => reject(request.error)
        request.onsuccess = () => {
          db = request.result
          if (finished) { db.close(); return }
          try {
            const transaction = db.transaction('attachments', 'readonly'), records = new Array(ids.length)
            transaction.onerror = () => reject(transaction.error)
            transaction.onabort = () => reject(transaction.error ?? Error('Attachment read aborted'))
            transaction.oncomplete = () => resolve(records)
            ids.forEach((id, index) => {
              const item = transaction.objectStore('attachments').get(id)
              item.onsuccess = () => { records[index] = item.result }
              item.onerror = () => reject(item.error)
            })
          } catch (error) { reject(error) }
        }
      }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Attachment read timed out')), 2500) }),
    ])
    return await Promise.all(records.map(async (record, index) => {
      if (!record || record.id !== ids[index] || !record.blob) throw Error('Missing attachment bytes')
      const bytes = await record.blob.arrayBuffer()
      const digest = await crypto.subtle.digest('SHA-256', bytes)
      return { id:record.id, bytes:bytes.byteLength,
        sha256:[...new Uint8Array(digest)].map(byte=>byte.toString(16).padStart(2,'0')).join('') }
    }))
  } finally { finished = true; clearTimeout(timer); db?.close() }
}

/** Warm surface correctness only: a retained document must not lose user state. */
export function assertChatSurfaceRoundTrip(before, after) {
  assert(before.draft.length > 0 && before.draft === before.storedDraft)
  assert(Number.isInteger(before.selection.anchor) && Number.isInteger(before.selection.focus))
  assert.notEqual(before.selection.anchor, before.selection.focus, 'Seed a noncollapsed selection')
  assert(before.scroll.height > before.scroll.client && before.scroll.top > 0)
  assert(before.attachments.length > 0 && before.attachmentHashes.length === before.attachments.length)
  for (const key of ['conversationId','surfaceId','origin','draft','storedDraft','selection','attachments','attachmentTitles','attachmentHashes'])
    assert.deepEqual(after[key], before[key], `Surface state changed: ${key}`)
  assert.equal(after.scroll.anchorKey, before.scroll.anchorKey, 'Returned to a different message')
  assert(Number.isFinite(after.scroll.anchorOffset) && Number.isFinite(before.scroll.anchorOffset))
  assert(Math.abs(after.scroll.anchorOffset - before.scroll.anchorOffset) <= 2,
    'Transcript message moved by more than two CSS pixels after returning')
}

/** A cache miss must really create a new document, while retaining the same
 * user-state requirements. Never weaken the warm checks to make cold pass. */
export function assertChatSurfaceColdUndo(before, after) {
  assert(Number.isFinite(after.origin) && after.origin > before.origin,
    'Cold undo must create a later document, not reuse the live cache')
  assertChatSurfaceRoundTrip({ ...before, origin: after.origin }, after)
}
