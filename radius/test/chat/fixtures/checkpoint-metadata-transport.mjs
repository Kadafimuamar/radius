/** Runs inside the actual packaged host renderer. All calls use its real
 * isolated preload API; no direct ipcMain handler or alternate SQLite owner. */
export async function exerciseCheckpointMetadataTransport(api, profileId) {
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const rejects = async action => { try { await action(); return false } catch { return true } }
  check(typeof api.lookupChatConversations === 'function', 'Missing batch metadata preload API')
  const prefix = `checkpoint-${Date.now()}`
  const entries = Array.from({ length: 500 }, (_, index) => ({
    conversationId: `${prefix}-${index}`, sessionId: `${prefix}-${index}`,
    scopeId: `no-project:${profileId}:${prefix}`, persistenceRootPath: `${prefix}-${index}`,
    profileId, label: `Checkpoint ${index}`, preview: 'Do not hydrate transcript previews',
    createdAt: 1, updatedAt: 2, lastUsedAt: 2, workspaceKind: 'no-project', archived: index === 1,
    runtime: { status: 'conversation-scoped', selection: { model: 'original-model' } },
  }))
  const foreign = { ...entries[0], conversationId: `${prefix}-foreign`, profileId: `${profileId}-foreign` }
  check((await api.upsertChatConversations({ conversations: [...entries, foreign] })).ok, 'Fixture write failed')
  const request = { profileId, conversationIds: [...entries.map(entry => entry.conversationId), foreign.conversationId, `${prefix}-missing`] }
  const snapshot = await api.lookupChatConversations(request)
  check(snapshot?.length === 500, 'Snapshot dropped or leaked a row')
  check(snapshot.every((entry, index) => entry.conversationId === entries[index].conversationId), 'Snapshot order mismatch')
  check(snapshot.every(entry => entry.preview === ''), 'Snapshot loaded transcript previews')
  check(snapshot[1].archived === true, 'Archived row was lost to a menu filter')
  check(await api.lookupChatConversations({ ...request, profileId: foreign.profileId }) === null, 'Sender profile mismatch was accepted')
  check(await rejects(() => api.lookupChatConversations({ profileId, conversationIds: Array(4097).fill('too-many') })), 'Oversized snapshot request accepted')
  const current = { ...entries[0], label: 'Newer durable rename', runtime: {
    status: 'conversation-scoped', selection: { model: 'newer-model' },
  } }
  await api.upsertChatConversations({ conversations: [current] })
  const cached = { cachedMetadata: true, cachedMetadataProfileId: profileId, backfillRuntime: true }
  await api.upsertChatConversations({ ...cached, conversations: [entries[0]] })
  let found = await api.lookupChatConversation({ conversationId: current.conversationId })
  check(found.label === current.label && found.runtime.selection.model === 'newer-model', 'Checkpoint replay overwrote newer metadata')
  await api.upsertChatConversations({ ...cached, backfillRuntime: false, conversations: [{ ...entries[0], runtime: {
    status: 'conversation-scoped', selection: { model: 'explicit-user-model' },
  } }] })
  found = await api.lookupChatConversation({ conversationId: current.conversationId })
  check(found.label === current.label && found.runtime.selection.model === 'explicit-user-model', 'Explicit runtime edit changed metadata or was lost')
  check(await rejects(() => api.upsertChatConversations({ ...cached, cachedMetadataProfileId: foreign.profileId, conversations: [entries[0]] })), 'Cached write crossed sender profile')
  const missing = { ...entries[0], conversationId: `${prefix}-deleted` }
  check(await rejects(() => api.upsertChatConversations({ ...cached, conversations: [{ ...entries[0], lastUsedAt: 999 }, missing] })), 'Missing cached identity was acknowledged')
  check(await api.lookupChatConversation({ conversationId: missing.conversationId }) === null, 'Deleted row was resurrected')
  found = await api.lookupChatConversation({ conversationId: current.conversationId })
  check(found.lastUsedAt === 2, 'Refused cached batch partially committed')
  await api.upsertChatConversations({ conversations: [{ ...current, label: 'Explicit user rename' }] })
  check((await api.lookupChatConversation({ conversationId: current.conversationId })).label === 'Explicit user rename', 'Explicit rename was lost')
  return { passed: true, count: snapshot.length, ordered: true, previewsOmitted: true, archivedRetained: true,
    profileIsolation: true, boundedRequest: true, newerMetadataPreserved: true, explicitRuntimeAndRename: true,
    deletedRowNotResurrected: true, batchRollback: true, transport: 'actual packaged renderer preload/main/storage-worker' }
}
