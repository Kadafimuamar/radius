import assert from 'node:assert/strict'
import test from 'node:test'
import { metadataForNativeTabCreation, nativeGroupProject, nativeProductGroups, nativeTabInitialTitle } from '../../src/main/browser-runtime/tab-creation-policy'
import { browserShellTabExtrasFromMetadata } from '../../src/shared/tabs/tab-extras'
import { projectIdForRootPath } from '../../src/shared/workspaces/project-record'
import type { BrowserWindowModel } from '@inspector/browser-runtime'

test('native chat creation starts with its product title, never its implementation or seed URL', () => {
  for (const url of ['radius://chat/', 'radius://chat/?radiusPresentationSeed=opaque&initialComposerFocus=1']) {
    assert.equal(nativeTabInitialTitle(url), 'New Chat')
  }
  for (const url of ['https://example.test/', 'https://example.test/radius://chat/', 'radius://settings/', 'about:blank', 'not a URL']) {
    assert.equal(nativeTabInitialTitle(url), undefined, 'ordinary documents retain native title policy')
  }
})

function model(): BrowserWindowModel {
  return { revision: 7, layoutRevision: 3, ids: [11], activeTabId: 11,
    states: [{ id: 11, groupId: 5, metadata: { radius: { tabExtras: { projectPath: '/wrong-folder' } } } }],
    groups: [{ id: 5, title: 'Project', collapsed: false, metadataJson: JSON.stringify({ radius: { group: {
      id: 'saved-project', kind: 'project-chat', projectId: projectIdForRootPath('/correct-folder'), workspaceKind: 'project',
    } } }) }], layout: { slots: [], activeSlotId: null, focusedCellId: null },
  }
}

test('ordinary and after-tab creation do not inherit an unrelated native group or project', () => {
  const metadata = { surface: 'newtab' }
  assert.equal(metadataForNativeTabCreation(model(), undefined, metadata), metadata)
  assert.equal(metadataForNativeTabCreation(model(), { afterTabId: 11 }, metadata), metadata)
  const forbidden = () => { throw Error('Unrelated native window state must not be read') }
  assert.equal(metadataForNativeTabCreation(forbidden, undefined, metadata), metadata)
  assert.equal(metadataForNativeTabCreation(forbidden, { afterTabId: 11 }, metadata), metadata)
})

test('grouped and split creation seed the native group folder, even when member extras name another folder', () => {
  for (const placement of [{ groupId: 5 }, { splitTabId: 11, direction: 'right' as const }]) {
    let reads = 0
    const value = metadataForNativeTabCreation(() => { reads++; return model() }, placement, { surface: 'newtab' })
    assert.equal(reads, 1)
    assert.equal(browserShellTabExtrasFromMetadata(value)?.projectPath, '/correct-folder')
    assert.equal((value as { surface: string }).surface, 'newtab')
  }
})

test('empty project groups seed workspace identity without requiring a renderer or member handle', () => {
  const native = model(); native.states = []; native.ids = []; native.activeTabId = null
  const result = metadataForNativeTabCreation(native, { groupId: 5 }, undefined)
  assert.equal(browserShellTabExtrasFromMetadata(result)?.projectPath, '/correct-folder')
})

test('fresh split panes inherit only the workspace, never the source conversation or scratch state', () => {
  const native = model()
  native.groups = []
  native.states[0] = { id: 11, metadata: { radius: { tabExtras: { projectPath: '/repo', projectLabel: 'Repo',
    persistenceRootPath: '/repo', workspaceId: 'worktree', activeConversationId: 'old-chat',
    chatPageContext: { chatId: 'old-chat', page: { url: 'https://old.test' } }, startChatRuntime: { model: 'old' } } } } }
  const extras = browserShellTabExtrasFromMetadata(metadataForNativeTabCreation(native, { splitTabId: 11, direction: 'right' }, undefined))
  assert.equal(extras?.projectPath, '/repo')
  assert.equal(extras?.workspaceId, 'worktree')
  assert.equal(extras?.activeConversationId, undefined)
  assert.equal(extras?.chatPageContext, undefined)
  native.states[0].metadata = { radius: { tabExtras: { activeConversationId: 'scratch-chat', persistenceRootPath: '/scratch/old' } } }
  const scratch = browserShellTabExtrasFromMetadata(metadataForNativeTabCreation(native, { splitTabId: 11, direction: 'right' }, undefined))
  assert.equal(scratch?.activeConversationId, undefined)
  assert.equal(scratch?.persistenceRootPath, undefined)
})

test('missing native targets and unresolved project annotations fail without changing the native model', () => {
  const native = model(), before = structuredClone(native)
  assert.throws(() => metadataForNativeTabCreation(native, { groupId: 999 }, undefined), /group/)
  assert.throws(() => metadataForNativeTabCreation(native, { splitTabId: 999, direction: 'right' }, undefined), /anchor/)
  assert.deepEqual(native, before)
  native.groups[0].metadataJson = JSON.stringify({ radius: { group: { kind: 'project-chat', projectId: 'opaque-unresolved' } } })
  assert.throws(() => metadataForNativeTabCreation(native, { groupId: 5 }, undefined), /unresolved/)
})

test('native project observations decode canonical identities and retain only matching workspace annotations', () => {
  const native = model()
  assert.equal(nativeGroupProject(native, nativeProductGroups(native)[0])?.projectPath, '/correct-folder')
  native.states[0].metadata = { radius: { tabExtras: { projectPath: '/correct-folder', workspaceId: 'worktree-id',
    workspaceKind: 'worktree', sourceProjectPath: '/source-folder' } } }
  const project = nativeGroupProject(native, nativeProductGroups(native)[0])
  assert.equal(project?.workspaceId, 'worktree-id')
  assert.equal(project?.sourceProjectPath, '/source-folder')
  native.groups[0].metadataJson = JSON.stringify({ radius: { group: { kind: 'project-chat', projectId: '/not-an-identity' } } })
  assert.equal(nativeGroupProject(native, nativeProductGroups(native)[0]), undefined)
})
