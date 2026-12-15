import { defaultSpaceLook } from '../../src/shared/profiles/space-look'
import assert from 'node:assert/strict'
import test from 'node:test'
import { SpaceRegistry, type SpaceStoreData } from '../../src/main/features/profiles/registry/space-registry'
import type { BrowserShellProfileRecord } from '../../src/shared/profiles/contracts'

const profiles: BrowserShellProfileRecord[] = [{ id: 'default', name: 'Default', avatar: '',
  partition: 'persist:profile-default', createdAtMs: 1 }]
function fixture(initial: unknown = null) {
  let data = initial, sequence = 0
  const registry = new SpaceRegistry({ profiles: () => profiles, load: () => data,
    save: next => { data = structuredClone(next) }, uuid: () => `id-${++sequence}`, now: () => 10 })
  return { registry, saved: () => data as SpaceStoreData }
}
test('multiple Space color drafts commit atomically and preserve identities', () => {
  const f = fixture()
  const a = f.registry.create({ profileId: 'default', name: 'A', color: 'blue' })
  const b = f.registry.create({ profileId: 'default', name: 'B', color: 'green' })
  const first = { ...defaultSpaceLook(), colors: [{ hex: '#112233', x: .2, y: .3 }] }
  const second = { ...defaultSpaceLook(), colors: [{ hex: '#445566', x: .5, y: .6 }] }
  let writes = 0
  const registry = new SpaceRegistry({ profiles: () => profiles, load: f.saved, save: () => { writes++ } })
  registry.updateLooks({ [a.id]: first, [b.id]: second })
  assert.equal(writes, 1)
  assert.deepEqual(registry.get(a.id)?.look, first)
  assert.deepEqual(registry.get(b.id)?.look, second)
  assert.throws(() => registry.updateLooks({ [a.id]: second, missing: first }))
  assert.deepEqual(registry.get(a.id)?.look, first)
  assert.equal(writes, 1)
  const failure = new SpaceRegistry({ profiles: () => profiles, load: f.saved, save: () => { throw Error('disk full') } })
  const before = failure.snapshotForImport()
  assert.throws(() => failure.updateLooks({ [a.id]: first, [b.id]: second }))
  assert.deepEqual(failure.snapshotForImport(), before)
})
test('Dot clears an emoji or symbol, persists across reload, and preserves the Space color', () => {
  const f = fixture()
  const space = f.registry.create({ profileId: 'default', name: 'Work', color: 'purple', icon: '🧪' })
  for (const icon of ['🧪', 'symbol:leaf']) {
    f.registry.update(space.id, { icon })
    assert.equal(f.registry.update(space.id, { name: 'Work' }).icon, icon, 'Omitting icon preserves it')
    assert.equal(f.registry.update(space.id, { icon: '' }).icon, undefined)
    const reloaded = new SpaceRegistry({ profiles: () => profiles, load: f.saved, save() {} })
    assert.equal(reloaded.get(space.id)?.icon, undefined)
    assert.equal(reloaded.get(space.id)?.color, 'purple')
  }
  assert.equal(f.registry.create({ profileId: 'default', name: 'Dot', color: 'blue', icon: '' }).icon, undefined)
})

test('legacy windows belong to the initial Space without rewriting tab or Profile data', () => {
  const f = fixture()
  assert.equal(f.registry.spaceForSession('default', 'window-legacy')?.id, 'default')
  assert.equal(f.registry.list().length, 1)
  assert.equal(profiles[0].partition, 'persist:profile-default')
  assert.equal(new SpaceRegistry({ profiles: () => profiles, load: f.saved, save() {} }).list().length, 1)
})
test('multiple Spaces share a Profile but never adopt each other’s window sessions', () => {
  const { registry } = fixture()
  const work = registry.create({ profileId: 'default', name: ' Work ', color: 'purple' })
  const play = registry.create({ profileId: 'default', name: 'Play', color: 'green' })
  assert.equal(work.name, 'Work')
  assert.equal(work.icon, undefined)
  assert.ok(registry.project(work.id).every(space => space.icon === undefined))
  assert.equal(work.profileId, play.profileId)
  const first = registry.newWindowSessionId(work.id), second = registry.newWindowSessionId(play.id)
  assert.notEqual(first, second)
  assert.equal(registry.spaceForSession('default', first)?.id, work.id)
  assert.equal(registry.spaceForSession('default', second)?.id, play.id)
  assert.equal(registry.spaceForSession('other', first), null)
  assert.equal(registry.spaceForSession('default', 'space:unknown:window'), null)
  assert.equal(registry.project(play.id).filter(space => space.active).length, 1)
})
test('invalid names, deleted Profiles and invalid colors cannot create Spaces', () => {
  const { registry } = fixture()
  for (const input of [{ profileId: 'missing', name: 'Work', color: 'blue' },
    { profileId: 'default', name: ' ', color: 'blue' },
    { profileId: 'default', name: 'x'.repeat(81), color: 'blue' },
    { profileId: 'default', name: 'Work', color: 'invalid' }]) {
    assert.throws(() => registry.create(input as never))
  }
  assert.equal(registry.list().length, 1)
})
test('private Profiles cannot enter the retained Space catalog by migration, creation, reassignment or restored data', () => {
  const privateProfile: BrowserShellProfileRecord = { ...profiles[0], id: 'private-profile',
    partition: 'private-session', offTheRecord: true }
  const available = [...profiles, privateProfile]
  let data: SpaceStoreData | null = null
  const registry = new SpaceRegistry({ profiles: () => available, load: () => data,
    save: value => { data = structuredClone(value) } })
  const standard = registry.list()
  assert.equal(standard.length, 1)
  assert.equal(standard[0].profileId, 'default')
  assert.throws(() => registry.create({ profileId: privateProfile.id, name: 'Private', color: 'blue' }))
  assert.throws(() => registry.setProfile(standard[0].id, privateProfile.id))
  assert.equal(registry.spaceForSession(privateProfile.id, 'private-window'), null)
  assert.equal(registry.list().some(space => space.profileId === privateProfile.id), false)
  const injected = { ...standard[0], id: 'private-space', profileId: privateProfile.id }
  const restored = new SpaceRegistry({ profiles: () => available,
    load: () => ({ version: 1, spaces: [...standard, injected] }), save() {} })
  assert.equal(restored.get(injected.id), null)
  assert.equal(restored.spaceForSession(privateProfile.id, 'space:private-space:window'), null)
  assert.deepEqual(restored.list(), standard)
})
test('a failed save leaves the in-memory catalog unchanged', () => {
  const f = fixture(); f.registry.list()
  const registry = new SpaceRegistry({ profiles: () => profiles, load: f.saved,
    save() { throw new Error('disk full') } })
  assert.throws(() => registry.create({ profileId: 'default', name: 'Work', color: 'blue' }), /disk full/)
  assert.equal(registry.list().length, 1)
})
test('corrupt catalogs are never silently replaced with an empty catalog', () => {
  assert.throws(() => fixture({ version: 2, spaces: [] }), /not overwritten/)
  assert.throws(() => fixture({ version: 1, spaces: [{ id: 'bad' }] }), /not overwritten/)
})

test('settings edits preserve Space identity, Profile and existing sessions across reload', () => {
  const f = fixture()
  const space = f.registry.create({ profileId: 'default', name: 'Work', color: 'blue' })
  const session = f.registry.newWindowSessionId(space.id)
  const updated = f.registry.update(space.id, { name: ' Projects ', color: 'purple' })
  assert.deepEqual(updated, { ...space, name: 'Projects', color: 'purple', look: defaultSpaceLook('purple') })
  assert.equal(f.registry.spaceForSession('default', session)?.name, 'Projects')
  const reloaded = new SpaceRegistry({ profiles: () => profiles, load: f.saved, save() {} })
  assert.deepEqual(reloaded.get(space.id), updated)
  assert.equal(reloaded.spaceForSession('default', session)?.id, space.id)
  assert.equal(profiles[0].name, 'Default')
})
test('invalid settings edits and failed writes leave the Space unchanged', () => {
  const f = fixture()
  const original = f.registry.list()[0]
  for (const patch of [{ name: ' ' }, { name: 'x'.repeat(81) }, { color: 'invalid' }]) {
    assert.throws(() => f.registry.update(original.id, patch))
    assert.deepEqual(f.registry.get(original.id), original)
  }
  assert.throws(() => f.registry.update('missing', { name: 'New' }))
  const registry = new SpaceRegistry({ profiles: () => profiles, load: f.saved,
    save() { throw new Error('disk full') } })
  assert.throws(() => registry.update(original.id, { name: 'New' }), /disk full/)
  assert.deepEqual(registry.get(original.id), original)
})


test('Space look and icons survive reload and never alias caller-owned objects', () => {
  const f = fixture(), look = defaultSpaceLook('purple')
  look.colors.push({ hex: '#123456', x: 0.8, y: 0.7 })
  look.drawings = 'life'; look.grain = 0.4; look.shiftWithTabs = true
  const space = f.registry.create({ profileId: 'default', name: 'Research', color: 'purple', icon: '🧪', look })
  look.colors[0].hex = '#000000'; space.look!.colors[0].x = 0
  const stored = f.registry.get(space.id)!
  assert.notEqual(stored.look!.colors[0].hex, '#000000')
  assert.notEqual(stored.look!.colors[0].x, 0)
  const updated = f.registry.update(space.id, { icon: 'symbol:leaf', look: { ...stored.look, transparency: 0.3 } })
  const reloaded = new SpaceRegistry({ profiles: () => profiles, load: f.saved, save() {} })
  assert.deepEqual(reloaded.get(space.id), updated)
  assert.equal(reloaded.project(space.id).find(s => s.id === space.id)?.icon, 'symbol:leaf')
  for (const patch of [{ icon: 'two words' }, { look: { ...stored.look, colors: [] } }, { look: { ...stored.look, grain: NaN } }]) {
    assert.throws(() => f.registry.update(space.id, patch))
    assert.deepEqual(f.registry.get(space.id), updated)
  }
})

test('reordering is durable, exact and atomic without changing sessions or profiles', () => {
  const f = fixture()
  const a = f.registry.create({ profileId: 'default', name: 'A', color: 'blue' })
  const b = f.registry.create({ profileId: 'default', name: 'B', color: 'green' })
  const session = f.registry.newWindowSessionId(a.id)
  const order = [b.id, 'default', a.id]
  f.registry.reorder(order)
  assert.deepEqual(f.registry.list().map(s => s.id), order)
  const reload = new SpaceRegistry({ profiles: () => profiles, load: f.saved, save() {} })
  assert.deepEqual(reload.project(a.id).map(s => s.id), order)
  assert.equal(reload.spaceForSession('default', session)?.id, a.id)
  for (const invalid of [[a.id], [a.id, a.id, b.id], [a.id, b.id, 'missing']]) {
    assert.throws(() => f.registry.reorder(invalid), /order changed/)
    assert.deepEqual(f.registry.list().map(s => s.id), order)
  }
  const failed = new SpaceRegistry({ profiles: () => profiles, load: f.saved, save() { throw Error('disk full') } })
  assert.throws(() => failed.reorder([...order].reverse()), /disk full/)
  assert.deepEqual(failed.list().map(s => s.id), order)
})


test('live Look preview is isolated from disk and rolls back or commits atomically', () => {
  const f = fixture(), space = f.registry.list()[0], look = defaultSpaceLook('green')
  const before = structuredClone(f.saved())
  const original = f.registry.project(space.id)[0]
  assert.equal(original.icon, undefined)
  f.registry.previewLook(space.id, look)
  assert.equal(f.registry.project(space.id)[0].color, look.colors[0].hex)
  assert.deepEqual(f.registry.effectiveLook(space.id), look)
  assert.deepEqual(f.saved(), before)
  f.registry.previewLook(space.id, null)
  assert.equal(f.registry.effectiveLook(space.id), null)
  assert.deepEqual(f.registry.project(space.id)[0], original)
  f.registry.previewLook(space.id, look)
  f.registry.update(space.id, { look })
  f.registry.previewLook(space.id, null)
  assert.deepEqual(f.registry.effectiveLook(space.id), look)
  assert.equal(f.registry.project(space.id)[0].color, look.colors[0].hex)
  const reloaded = new SpaceRegistry({ profiles: () => profiles, load: f.saved, save() {} })
  assert.deepEqual(reloaded.project(space.id), f.registry.project(space.id))
})

test('deleting the original Space does not recreate it or reassign its sessions', () => {
  const f = fixture()
  const work = f.registry.create({ name: 'Work', color: 'blue', profileId: 'default' })
  const deletedSession = f.registry.newWindowSessionId('default')
  f.registry.remove('default')
  const reloaded = new SpaceRegistry({ profiles: () => profiles, load: f.saved, save() {} })
  assert.deepEqual(reloaded.list().map(space => space.id), [work.id])
  assert.equal(reloaded.spaceForSession('default', deletedSession), null)
  assert.equal(reloaded.spaceForSession('default', 'legacy-session'), null)
  assert.equal(reloaded.canRemove(work.id), false)
  assert.throws(() => reloaded.remove(work.id), /at least one/)
})

test('switching sign-in Profile retains Space identity without creating a source replacement', () => {
  let saved: SpaceStoreData | null = null
  const available = [...profiles, { ...profiles[0], id: 'work', name: 'Work', partition: 'persist:work' }]
  const registry = new SpaceRegistry({ profiles: () => available, load: () => saved, save: data => { saved = data }, uuid: () => 'replacement' })
  registry.list()
  registry.update('default', { icon: '🧪', name: 'Research' })
  registry.setProfile('default', 'work')
  assert.equal(registry.get('default')?.name, 'Research')
  assert.equal(registry.get('default')?.icon, '🧪')
  assert.equal(registry.get('default')?.profileId, 'work')
  assert.equal(registry.list().filter(space => space.profileId === 'default').length, 0)
  assert.equal(new Set(registry.list().map(space => space.id)).size, registry.list().length)
  const reloaded = new SpaceRegistry({ profiles: () => available, load: () => saved, save() {} })
  assert.equal(reloaded.get('default')?.profileId, 'work')
  assert.throws(() => registry.setProfile('default', 'missing'), /existing Profile/)
})

test('footer ordering persists across reload and preserves slots omitted from this window', () => {
  const f = fixture()
  const a = f.registry.create({ profileId: 'default', name: 'A', color: 'blue' })
  const b = f.registry.create({ profileId: 'default', name: 'B', color: 'blue' })
  const c = f.registry.create({ profileId: 'default', name: 'C', color: 'blue' })
  f.registry.reorderVisible([c.id, a.id])
  const expected = ['default', c.id, b.id, a.id]
  assert.deepEqual(f.registry.list().map(space => space.id), expected)
  assert.deepEqual(new SpaceRegistry({ profiles: () => profiles, load: f.saved, save() {} }).list().map(space => space.id), expected)
  for (const ids of [[a.id, a.id], ['deleted', a.id], [a.id]]) assert.throws(() => f.registry.reorderVisible(ids))
  const failed = new SpaceRegistry({ profiles: () => profiles, load: f.saved, save() { throw new Error('disk full') } })
  assert.throws(() => failed.reorderVisible([a.id, c.id]), /disk full/)
  assert.deepEqual(failed.list().map(space => space.id), expected)
})


test('the last Space for a Profile can be deleted without recreating it or removing its sign-ins', () => {
  const available = [...profiles, { ...profiles[0], id: 'work', name: 'Work', partition: 'persist:work' }]
  let saved: SpaceStoreData | null = null
  const registry = new SpaceRegistry({ profiles: () => available, load: () => saved, save: data => { saved = data }, uuid: () => 'new' })
  const session = registry.newWindowSessionId('work')
  assert.equal(registry.canRemove('work'), true)
  registry.remove('work')
  assert.deepEqual(registry.list().map(space => space.id), ['default'])
  assert.equal(registry.get('work'), null)
  const reload = new SpaceRegistry({ profiles: () => available, load: () => saved, save: data => { saved = data }, uuid: () => 'new' })
  assert.deepEqual(reload.list().map(space => space.id), ['default'])
  assert.equal(reload.spaceForSession('work', session), null)
  assert.equal(reload.spaceForSession('work', 'legacy-session'), null)
  assert.equal(available[1].partition, 'persist:work')
  // Reusing the profile is explicit; a new Space cannot adopt deleted sessions.
  const next = reload.create({ profileId: 'work', name: 'Research', color: 'blue' })
  assert.equal(next.profileId, 'work')
  assert.notEqual(next.id, 'work')
  assert.equal(reload.spaceForSession('work', session), null)
})

test('new profiles and explicitly empty catalogs stay without Spaces until assigned', () => {
  const available = [...profiles]
  let saved: SpaceStoreData | null = null
  const registry = new SpaceRegistry({ profiles: () => available, load: () => saved, save: data => { saved = data } })
  registry.list()
  available.push({ ...profiles[0], id: 'unused', name: 'Unused' })
  assert.deepEqual(registry.list().map(space => space.profileId), ['default'])
  const empty = new SpaceRegistry({ profiles: () => available, load: () => ({ version: 1, spaces: [] }), save() { throw new Error('Reads must not recreate Spaces') } })
  assert.deepEqual(empty.list(), [])
  assert.equal(empty.get('unused'), null)
})

test('legacy migration waits for profiles and retries atomically after a failed save', () => {
  const available: BrowserShellProfileRecord[] = []
  let fail = true
  const registry = new SpaceRegistry({ profiles: () => available, load: () => null, save() { if (fail) throw new Error('disk full') } })
  assert.deepEqual(registry.list(), [])
  available.push(...profiles)
  assert.throws(() => registry.list(), /disk full/)
  fail = false
  assert.equal(registry.list()[0].id, 'default')
  available.push({ ...profiles[0], id: 'later' })
  assert.equal(registry.list().length, 1)
})

test('reassigning the only global Space preserves it and permits reusing the old profile', () => {
  const available = [...profiles, { ...profiles[0], id: 'unused' }]
  const registry = new SpaceRegistry({ profiles: () => available, load: () => ({ version: 1, spaces: [
    { id: 'original', profileId: 'default', name: 'Reading', color: 'blue', createdAtMs: 1 },
  ] }), save() {} })
  registry.setProfile('original', 'unused')
  assert.equal(registry.list().length, 1)
  assert.equal(registry.canRemove('original'), false)
  registry.setProfile('original', 'default')
  assert.equal(registry.get('original')?.profileId, 'default')
})
