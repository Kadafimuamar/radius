import * as React from 'react'
import { createPortal } from 'react-dom'
import {
  Archive,
  Check,
  ChevronRight,
  FolderPlus,
  FolderX,
  History,
  RotateCcw,
  Search,
  Trash2,
} from 'lucide-react'

import type {
  NewtabArchivedProject,
  NewtabRecentProject,
} from '@shared/internal-pages/newtab-commands'
import { WorkspaceIcon } from '@renderer/features/workspaces/components/workspace-icon'
import {
  filterRecentProjects,
  nextHighlightedIndex,
  projectDetailCardPosition,
  type DropdownPosition,
} from './project-dropdown.helpers'
import { ProjectDetailCard } from './project-detail-card'
import { logNewtabSplitDebug } from '../debug-log'
import { useDropdownLifecycle } from './use-dropdown-lifecycle'

interface ProjectDropdownProps {
  isOpen: boolean
  placement?: 'above' | 'below'
  triggerRef: React.RefObject<HTMLButtonElement | null>
  recentProjects: ReadonlyArray<NewtabRecentProject>
  archivedProjects: ReadonlyArray<NewtabArchivedProject>
  attachedProjectPath: string | null
  attachedProjectLabel: string | null
  menuId?: string
  portalOwnerId?: string
  onRequestArchiveRecentProject: (project: NewtabRecentProject) => void
  onRestoreArchivedProject: (project: NewtabArchivedProject) => void
  onRequestDeleteArchivedProject: (project: NewtabArchivedProject) => void
  onSelectRecentProject: (project: NewtabRecentProject) => void
  onPickProject: () => void
  onClearAttachedProject: () => void
  onDismiss: () => void
}

type FooterAction = {
  id: 'add' | 'clear'
  label: string
  icon: React.ComponentType<{ size?: number; strokeWidth?: number }>
  onSelect: () => void
  disabled?: boolean
}

const DROPDOWN_WIDTH = 280
const DROPDOWN_VERTICAL_GAP = 1
const VIEWPORT_PADDING = 8
const DETAIL_CARD_WIDTH = 248
const DETAIL_CARD_HEIGHT = 76
const DETAIL_CARD_GAP = 4

type DetailCardState = {
  project: NewtabRecentProject
  position: ReturnType<typeof projectDetailCardPosition>
  dropdownPosition: DropdownPosition
}

function summarizeElement(node: EventTarget | Element | null | undefined) {
  if (!(node instanceof Element)) return null
  const rect = node.getBoundingClientRect()
  const style = window.getComputedStyle(node)
  return {
    tag: node.tagName,
    id: node.id || '',
    className: typeof node.className === 'string' ? node.className : '',
    text: (node.textContent || '').trim().slice(0, 80),
    hover: node.matches(':hover'),
    background: style.backgroundColor,
    color: style.color,
    pointerEvents: style.pointerEvents,
    zIndex: style.zIndex,
    rect: {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    },
  }
}

function logProjectDropdown(label: string, data: Record<string, unknown> = {}) {
  logNewtabSplitDebug('project-dropdown', 'H9', label, data)
}

function logPointerEvent(label: string, event: React.PointerEvent | React.MouseEvent, extra: Record<string, unknown> = {}) {
  const elementAtPoint = document.elementFromPoint(event.clientX, event.clientY)
  logProjectDropdown(label, {
    eventType: event.type,
    clientX: Math.round(event.clientX),
    clientY: Math.round(event.clientY),
    target: summarizeElement(event.target),
    currentTarget: summarizeElement(event.currentTarget),
    elementFromPoint: summarizeElement(elementAtPoint),
    activeElement: summarizeElement(document.activeElement),
    ...extra,
  })
}

/**
 * The recent-projects dropdown that anchors to the project pill on the
 * newtab card. Renders through a portal to escape the project strip's
 * stacking context — otherwise the chat input's drop shadow (painted at a
 * higher z-index than `.newtab-controls`) covers the top of the panel and
 * makes it look anchored to the bottom of the shadow rather than the button.
 */
export function ProjectDropdown({
  isOpen,
  placement = 'below',
  triggerRef,
  recentProjects,
  archivedProjects,
  attachedProjectPath,
  attachedProjectLabel,
  menuId,
  portalOwnerId,
  onRequestArchiveRecentProject,
  onRestoreArchivedProject,
  onRequestDeleteArchivedProject,
  onSelectRecentProject,
  onPickProject,
  onClearAttachedProject,
  onDismiss,
}: ProjectDropdownProps) {
  const [archivedExpanded, setArchivedExpanded] = React.useState(false)
  const [detailCard, setDetailCard] = React.useState<DetailCardState | null>(null)
  const inputRef = React.useRef<HTMLInputElement | null>(null)
  const dropdownRef = React.useRef<HTMLDivElement | null>(null)
  const {
    position,
    query,
    setQuery,
    highlightedIndex,
    setHighlightedIndex,
  } = useDropdownLifecycle({
    isOpen,
    triggerRef,
    dropdownRef,
    inputRef,
    width: DROPDOWN_WIDTH,
    verticalGap: DROPDOWN_VERTICAL_GAP,
    viewportPadding: VIEWPORT_PADDING,
    onDismiss,
  })

  const handleQueryChange = React.useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      setQuery(event.target.value)
      setHighlightedIndex(-1)
    },
    [setHighlightedIndex, setQuery],
  )

  const filteredProjects = React.useMemo(
    () => filterRecentProjects(recentProjects, query),
    [recentProjects, query],
  )
  const filteredArchivedProjects = React.useMemo(
    () => filterRecentProjects(archivedProjects, query) as NewtabArchivedProject[],
    [archivedProjects, query],
  )
  const showArchivedProjects = archivedExpanded || query.trim().length > 0
  const detailCardId = `${menuId || 'newtab-project'}-detail-card`

  const showProjectDetailCard = React.useCallback((
    project: NewtabRecentProject,
    row: HTMLElement,
  ) => {
    if (project.kind !== 'worktree' || !position || typeof window === 'undefined') return
    const rowRect = row.getBoundingClientRect()
    setDetailCard({
      project,
      dropdownPosition: position,
      position: projectDetailCardPosition({
        rowTop: rowRect.top,
        dropdownLeft: position.left,
        dropdownWidth: DROPDOWN_WIDTH,
        cardWidth: DETAIL_CARD_WIDTH,
        cardHeight: DETAIL_CARD_HEIGHT,
        gap: DETAIL_CARD_GAP,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        viewportPadding: VIEWPORT_PADDING,
      }),
    })
  }, [position])

  const hideProjectDetailCard = React.useCallback((projectPath?: string) => {
    setDetailCard((current) =>
      !projectPath || current?.project.path === projectPath ? null : current,
    )
  }, [])
  const visibleDetailCard = detailCard?.dropdownPosition === position ? detailCard : null

  React.useEffect(() => {
    logProjectDropdown(isOpen ? 'open' : 'closed', {
      menuId,
      portalOwnerId,
      position,
      highlightedIndex,
      trigger: summarizeElement(triggerRef.current),
      dropdown: summarizeElement(dropdownRef.current),
    })
  }, [dropdownRef, highlightedIndex, isOpen, menuId, portalOwnerId, position, triggerRef])

  React.useEffect(() => {
    if (!isOpen) return
    let lastLoggedAt = 0
    const handleDocumentPointerMove = (event: PointerEvent) => {
      const now = performance.now()
      if (now - lastLoggedAt < 100) return
      lastLoggedAt = now
      const dropdown = dropdownRef.current
      const elementAtPoint = document.elementFromPoint(event.clientX, event.clientY)
      const dropdownRect = dropdown?.getBoundingClientRect()
      const insideDropdownRect = Boolean(
        dropdownRect &&
          event.clientX >= dropdownRect.left &&
          event.clientX < dropdownRect.right &&
          event.clientY >= dropdownRect.top &&
          event.clientY < dropdownRect.bottom,
      )
      if (!insideDropdownRect && !dropdown?.contains(elementAtPoint)) return
      logProjectDropdown('document-pointermove-capture', {
        clientX: Math.round(event.clientX),
        clientY: Math.round(event.clientY),
        insideDropdownRect,
        target: summarizeElement(event.target),
        elementFromPoint: summarizeElement(elementAtPoint),
        dropdown: summarizeElement(dropdown),
        highlightedIndex,
      })
    }
    document.addEventListener('pointermove', handleDocumentPointerMove, true)
    return () => document.removeEventListener('pointermove', handleDocumentPointerMove, true)
  }, [dropdownRef, highlightedIndex, isOpen])

  const hasAttachedProject = Boolean(attachedProjectPath || attachedProjectLabel)

  const footerActions = React.useMemo<FooterAction[]>(
    () => [
      {
        id: 'add',
        label: 'Add new project',
        icon: FolderPlus,
        onSelect: onPickProject,
      },
      {
        id: 'clear',
        label: "Don't work in a project",
        icon: FolderX,
        onSelect: onClearAttachedProject,
        disabled: !hasAttachedProject,
      },
    ],
    [hasAttachedProject, onClearAttachedProject, onPickProject],
  )

  const enabledFooterActions = footerActions.filter((action) => !action.disabled)
  const navigableCount = filteredProjects.length + enabledFooterActions.length
  const projectCount = filteredProjects.length

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    // While an input method is composing, Return, Esc and the arrow keys pick
    // or cancel its candidates; leave them to it.
    if (event.nativeEvent.isComposing) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (navigableCount === 0) return
      setHighlightedIndex((prev) => nextHighlightedIndex(prev, 'next', navigableCount))
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (navigableCount === 0) return
      setHighlightedIndex((prev) => nextHighlightedIndex(prev, 'previous', navigableCount))
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      if (highlightedIndex < 0) return
      if (highlightedIndex < projectCount) {
        const project = filteredProjects[highlightedIndex]
        if (project) onSelectRecentProject(project)
        return
      }
      const action = enabledFooterActions[highlightedIndex - projectCount]
      action?.onSelect()
    }
  }

  if (!isOpen || !position || typeof document === 'undefined') return null

  const opensAbove = placement === 'above'
  const menuTop = opensAbove
    ? (triggerRef.current?.getBoundingClientRect().top ?? position.top) - DROPDOWN_VERTICAL_GAP
    : position.top
  const availableHeight = opensAbove
    ? menuTop - VIEWPORT_PADDING
    : window.innerHeight - menuTop - VIEWPORT_PADDING

  return createPortal(
    <>
      <div
        ref={dropdownRef}
        className="newtab-project-dropdown"
        role="menu"
        data-newtab-menu={menuId}
        data-newtab-menu-owner={portalOwnerId}
        style={{
          position: 'fixed',
          top: menuTop,
          left: position.left,
          width: DROPDOWN_WIDTH,
          maxHeight: Math.max(72, availableHeight),
          overflowY: 'auto',
          transform: opensAbove ? 'translateY(-100%)' : undefined,
        }}
      >
      <div className="newtab-project-dropdown-search">
        <Search size={14} strokeWidth={1.8} aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={handleQueryChange}
          onKeyDown={handleKeyDown}
          aria-label="Search projects"
          placeholder="Search projects"
          spellCheck={false}
          autoComplete="off"
        />
      </div>

      <div
        className="newtab-project-dropdown-list"
        onMouseLeave={() => {
          setHighlightedIndex(-1)
          hideProjectDetailCard()
        }}
        onScroll={() => hideProjectDetailCard()}
      >
        {filteredProjects.length === 0 && !(query.trim() && filteredArchivedProjects.length > 0) ? (
          <div className="newtab-project-dropdown-empty">
            {recentProjects.length === 0 ? 'No recent projects' : 'No matching projects'}
          </div>
        ) : (
          filteredProjects.map((project, index) => {
            const isSelected = project.path === attachedProjectPath
            const isHighlighted = index === highlightedIndex
            const canArchive = project.kind === 'worktree'
            return (
              <div
                key={project.path}
                role="none"
                className="newtab-project-dropdown-row"
                onMouseEnter={(event) => showProjectDetailCard(project, event.currentTarget)}
                onMouseLeave={() => hideProjectDetailCard(project.path)}
                onFocus={(event) => showProjectDetailCard(project, event.currentTarget)}
                onBlur={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                    hideProjectDetailCard(project.path)
                  }
                }}
              >
                <button
                  type="button"
                  role="menuitem"
                  title={canArchive ? undefined : project.path}
                  aria-describedby={visibleDetailCard?.project.path === project.path ? detailCardId : undefined}
                  className={`newtab-project-dropdown-item${canArchive ? ' has-end-action' : ''}${isHighlighted ? ' is-highlighted' : ''}`}
                  onClick={() => onSelectRecentProject(project)}
                  onPointerMove={(event) => logPointerEvent('project-row-pointermove', event, {
                    index,
                    projectPath: project.path,
                    isHighlighted,
                    highlightedIndex,
                  })}
                  onMouseEnter={(event) => {
                    logPointerEvent('project-row-mouseenter', event, {
                      index,
                      projectPath: project.path,
                      wasHighlighted: isHighlighted,
                      highlightedIndex,
                    })
                    setHighlightedIndex(index)
                  }}
                >
                  <WorkspaceIcon
                    fallback="folder-closed"
                    size={14}
                    strokeWidth={1.8}
                    workspace={project}
                  />
                  <span className="newtab-project-dropdown-item-name">{project.name}</span>
                  {isSelected ? (
                    <Check
                      size={14}
                      strokeWidth={2}
                      aria-hidden="true"
                      className="newtab-project-dropdown-item-check"
                    />
                  ) : null}
                </button>
                {canArchive ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="newtab-project-dropdown-archive"
                    aria-label={`Archive ${project.name}`}
                    title={`Archive ${project.name}`}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation()
                      onRequestArchiveRecentProject(project)
                    }}
                    onMouseEnter={() => setHighlightedIndex(index)}
                  >
                    <Archive size={14} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            )
          })
        )}

        {archivedProjects.length > 0 ? (
          <div className="newtab-project-dropdown-archived">
            <button
              type="button"
              className="newtab-project-dropdown-archived-toggle"
              aria-expanded={showArchivedProjects}
              onClick={() => setArchivedExpanded((expanded) => !expanded)}
            >
              <ChevronRight
                size={13}
                strokeWidth={1.8}
                aria-hidden="true"
                className={showArchivedProjects ? 'is-expanded' : undefined}
              />
              <History size={13} strokeWidth={1.8} aria-hidden="true" />
              <span>Archived</span>
              <span className="newtab-project-dropdown-archived-count">
                {archivedProjects.length}
              </span>
            </button>

            {showArchivedProjects ? (
              <div className="newtab-project-dropdown-archived-list">
                {filteredArchivedProjects.length === 0 ? (
                  <div className="newtab-project-dropdown-archived-empty">
                    No matching archived worktrees
                  </div>
                ) : filteredArchivedProjects.map((project) => (
                  <div
                    key={project.path}
                    role="none"
                    className="newtab-project-dropdown-archived-row"
                    onMouseEnter={(event) => showProjectDetailCard(project, event.currentTarget)}
                    onMouseLeave={() => hideProjectDetailCard(project.path)}
                    onFocus={(event) => showProjectDetailCard(project, event.currentTarget)}
                    onBlur={(event) => {
                      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                        hideProjectDetailCard(project.path)
                      }
                    }}
                  >
                    <WorkspaceIcon
                      fallback="folder-closed"
                      size={14}
                      strokeWidth={1.8}
                      workspace={project}
                    />
                    <span className="newtab-project-dropdown-item-name">{project.name}</span>
                    <button
                      type="button"
                      role="menuitem"
                      className="newtab-project-dropdown-archived-action"
                      aria-label={`Restore ${project.name}`}
                      aria-describedby={visibleDetailCard?.project.path === project.path ? detailCardId : undefined}
                      title={`Restore ${project.name}`}
                      onClick={() => onRestoreArchivedProject(project)}
                    >
                      <RotateCcw size={13} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="newtab-project-dropdown-archived-action is-delete"
                      aria-label={`Permanently delete ${project.name}`}
                      aria-describedby={visibleDetailCard?.project.path === project.path ? detailCardId : undefined}
                      title={`Permanently delete ${project.name}`}
                      onClick={() => onRequestDeleteArchivedProject(project)}
                    >
                      <Trash2 size={13} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="newtab-project-dropdown-divider" aria-hidden="true" />

      <div className="newtab-project-dropdown-footer">
        {footerActions.map((action) => {
          const Icon = action.icon
          const enabledIndex = enabledFooterActions.indexOf(action)
          const navIndex = enabledIndex === -1 ? -1 : projectCount + enabledIndex
          const isHighlighted = navIndex !== -1 && highlightedIndex === navIndex
          return (
            <button
              key={action.id}
              type="button"
              role="menuitem"
              disabled={action.disabled}
              className={`newtab-project-dropdown-item${isHighlighted ? ' is-highlighted' : ''}`}
              onClick={action.onSelect}
              onPointerMove={(event) => logPointerEvent('footer-row-pointermove', event, {
                actionId: action.id,
                navIndex,
                isHighlighted,
                highlightedIndex,
              })}
              onMouseEnter={(event) => {
                logPointerEvent('footer-row-mouseenter', event, {
                  actionId: action.id,
                  navIndex,
                  wasHighlighted: isHighlighted,
                  highlightedIndex,
                })
                if (navIndex !== -1) setHighlightedIndex(navIndex)
              }}
            >
              <Icon size={14} strokeWidth={1.8} aria-hidden="true" />
              <span className="newtab-project-dropdown-item-name">{action.label}</span>
            </button>
          )
        })}
      </div>
      </div>
      {visibleDetailCard ? (
        <ProjectDetailCard
          id={detailCardId}
          project={visibleDetailCard.project}
          position={visibleDetailCard.position}
        />
      ) : null}
    </>,
    document.body,
  )
}
