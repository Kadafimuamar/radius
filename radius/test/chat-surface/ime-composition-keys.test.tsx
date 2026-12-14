// @vitest-environment jsdom

import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ProjectGitCreateBranchModal } from '../../src/renderer/features/project-git/components/project-git-create-branch-modal'
import { useNewtabMenuState } from '../../src/renderer/internal-pages/newtab/use-newtab-menu-state'
import { ProjectDropdown } from '../../src/renderer/internal-pages/newtab/components/project-dropdown'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true

// While an input method (Japanese, Chinese, Korean...) is composing, Return
// commits the candidate and Esc cancels it. Those keys belong to the input
// method, not to the surrounding UI.
function pressKey(target: EventTarget, key: string, isComposing: boolean) {
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', {
      key,
      isComposing,
      keyCode: isComposing ? 229 : 0,
      bubbles: true,
      cancelable: true,
    }))
  })
}

describe('input method composition keys', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    document.body.innerHTML = ''
  })

  describe('create branch dialog', () => {
    function renderModal() {
      const onSubmit = vi.fn()
      const onClose = vi.fn()
      act(() => {
        root.render(
          <ProjectGitCreateBranchModal
            branchNames={[]}
            classPrefix="test"
            error={null}
            isCreating={false}
            value="feature/にほん"
            onChange={() => {}}
            onClose={onClose}
            onSubmit={onSubmit}
          />,
        )
      })
      const input = document.querySelector<HTMLInputElement>('#test-branch-name')
      expect(input).not.toBeNull()
      return { input: input!, onSubmit, onClose }
    }

    it('lets Return commit the composition instead of creating the branch', () => {
      const { input, onSubmit } = renderModal()
      pressKey(input, 'Enter', true)
      expect(onSubmit).not.toHaveBeenCalled()
      pressKey(input, 'Enter', false)
      expect(onSubmit).toHaveBeenCalledTimes(1)
    })

    it('lets Esc cancel the composition instead of closing the dialog', () => {
      const { input, onClose } = renderModal()
      pressKey(input, 'Escape', true)
      expect(onClose).not.toHaveBeenCalled()
      pressKey(input, 'Escape', false)
      expect(onClose).toHaveBeenCalledTimes(1)
    })
  })

  describe('new tab project dropdown search', () => {
    function renderDropdown() {
      const onSelectRecentProject = vi.fn()
      const onDismiss = vi.fn()
      function Harness() {
        const triggerRef = React.useRef<HTMLButtonElement | null>(null)
        const { activeMenu, cardRef, portalOwnerId, toggleMenu, closeMenu } = useNewtabMenuState()
        return (
          <div ref={cardRef}>
            <button ref={triggerRef} type="button" onClick={() => toggleMenu('project')}>Project</button>
            <ProjectDropdown
              isOpen={activeMenu === 'project'}
              menuId="project"
              portalOwnerId={portalOwnerId}
              triggerRef={triggerRef}
              recentProjects={[{ path: '/tmp/radius', name: 'radius', lastOpened: 1 }]}
              archivedProjects={[]}
              attachedProjectPath={null}
              attachedProjectLabel={null}
              onRequestArchiveRecentProject={() => {}}
              onRestoreArchivedProject={() => {}}
              onRequestDeleteArchivedProject={() => {}}
              onSelectRecentProject={onSelectRecentProject}
              onPickProject={() => {}}
              onClearAttachedProject={() => {}}
              onDismiss={() => {
                onDismiss()
                closeMenu()
              }}
            />
          </div>
        )
      }
      act(() => root.render(<Harness />))
      act(() => container.querySelector('button')!.click())
      const input = document.querySelector<HTMLInputElement>('input')
      expect(input).not.toBeNull()
      return { input: input!, onSelectRecentProject, onDismiss }
    }

    it('lets Return commit the composition instead of picking a project', () => {
      const { input, onSelectRecentProject } = renderDropdown()
      pressKey(input, 'ArrowDown', false)
      pressKey(input, 'ArrowDown', true)
      pressKey(input, 'Enter', true)
      expect(onSelectRecentProject).not.toHaveBeenCalled()
      pressKey(input, 'Enter', false)
      expect(onSelectRecentProject).toHaveBeenCalledTimes(1)
    })

    it('lets Esc cancel the composition instead of dismissing the dropdown', () => {
      const { input, onDismiss } = renderDropdown()
      pressKey(input, 'Escape', true)
      expect(onDismiss).not.toHaveBeenCalled()
      expect(input.isConnected).toBe(true)
      pressKey(input, 'Escape', false)
      expect(onDismiss).toHaveBeenCalled()
      expect(input.isConnected).toBe(false)
    })
  })
})
