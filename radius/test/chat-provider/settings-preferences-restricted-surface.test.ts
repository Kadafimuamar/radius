import test from 'node:test'
import assert from 'node:assert/strict'

test('restricted internal pages keep the presentation seed when settings IPC is unavailable', async () => {
  let asyncReadCount = 0
  ;(globalThis as { window?: unknown }).window = {
    browserShell: {
      getSettingsPreferences: async () => {
        asyncReadCount += 1
        throw new Error('MISSING_CAPABILITY')
      },
      onSettingsPreferencesUpdated: () => () => {},
    },
  }

  const { settingsPreferencesStore } = await import(
    '../../src/renderer/features/settings/state/settings-preferences-store.ts'
  )

  const unsubscribe = settingsPreferencesStore.subscribe(() => {})
  await Promise.resolve()

  assert.equal(asyncReadCount, 1, 'the desktop bridge can be async-only')
  assert.equal(settingsPreferencesStore.getSnapshot().hydrated, false)
  assert.equal(settingsPreferencesStore.getSnapshot().declaredChatDefaults, null)
  unsubscribe()
})
