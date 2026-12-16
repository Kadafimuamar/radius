import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

const repoRoot = join(import.meta.dirname, '../../..')

function readRadius(path: string): Promise<string> {
  return readFile(join(repoRoot, 'radius', path), 'utf8')
}

test('Advanced settings expose Radius Browser commit attribution toggle', async () => {
  const [
    preferencesStore,
    settingsTypes,
    settingsSnapshot,
  ] = await Promise.all([
    readRadius('src/main/features/settings/settings-preferences-store.ts'),
    readRadius('src/shared/settings/types.ts'),
    readRadius('src/main/features/settings/settings-snapshot-builder.ts'),
  ])

  assert.match(preferencesStore, /addCoAuthorTrailer: true/)
  assert.match(preferencesStore, /addCoAuthorTrailer: Boolean\(next\.addCoAuthorTrailer\)/)
  assert.match(settingsTypes, /'addCoAuthorTrailer'/)
  assert.match(
    settingsSnapshot,
    /case 'advanced':[\s\S]*sectionHeader\('advanced-chat-header', 'Chat'\)[\s\S]*infoRow\('add-co-author-trailer', 'Radius Browser commit attribution'[\s\S]*checkboxValue: preferences\.addCoAuthorTrailer[\s\S]*key: 'addCoAuthorTrailer'/,
  )
})
