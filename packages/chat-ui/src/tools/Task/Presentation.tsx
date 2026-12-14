import * as React from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { ChevronDown, ChevronRight, CircleCheck, CircleX } from 'lucide-react'
import type { Components } from 'react-markdown'

import { normalizeCodeFencesShared } from '../../helpers/markdownHelpers'
import { formatDurationShort } from '../../helpers/streamingTextUtils'
import { BoundedStreamView } from '../../components/BoundedStreamView'
import { GradientSpinner } from '../../components/GradientSpinner'

export type TaskToolContentEntry = {
  type: 'thinking' | 'tool' | 'text'
  content: string
  startedAtMs?: number
  completedAtMs?: number
}

type ContentGroup = {
  type: 'thinking' | 'tools' | 'text'
  entries: TaskToolContentEntry[]
}

export interface TaskToolPresentationProps {
  description: string
  active: boolean
  wasCancelled: boolean
  activityText: string
  contentHistory?: TaskToolContentEntry[]
  shimmerStyle?: React.CSSProperties
  markdownComponents?: Partial<Components>
  emptyStateLabel?: React.ReactNode
}

function groupContentHistory(entries: TaskToolContentEntry[]): ContentGroup[] {
  const groups: ContentGroup[] = []

  for (const entry of entries) {
    const lastGroup = groups[groups.length - 1]
    if (entry.type === 'tool') {
      if (lastGroup?.type === 'tools') {
        lastGroup.entries.push(entry)
      } else {
        groups.push({ type: 'tools', entries: [entry] })
      }
    } else {
      groups.push({ type: entry.type, entries: [entry] })
    }
  }

  return groups
}

function generateToolGroupSummary(entries: TaskToolContentEntry[]): string {
  if (entries.length === 0) return ''

  let filesRead = 0
  let searches = 0
  let commands = 0
  let skills = 0
  let other = 0

  for (const entry of entries) {
    const content = entry.content.toLowerCase()
    if (content.includes('skill')) skills += 1
    else if (content.includes('read') || content.includes('reading')) filesRead += 1
    else if (content.includes('grep') || content.includes('search') || content.includes('searching')) searches += 1
    else if (content.includes('running') || content.includes('command') || content.includes('bash') || content.includes('listed')) commands += 1
    else other += 1
  }

  const parts: string[] = []
  if (filesRead > 0) parts.push(`${filesRead} ${filesRead === 1 ? 'file' : 'files'}`)
  if (skills > 0) parts.push(`${skills} ${skills === 1 ? 'skill' : 'skills'}`)
  if (searches > 0) parts.push(`${searches} ${searches === 1 ? 'search' : 'searches'}`)
  if (commands > 0) parts.push(`${commands} ${commands === 1 ? 'command' : 'commands'}`)
  if (other > 0) parts.push(`${other} ${other === 1 ? 'action' : 'actions'}`)

  if (parts.length === 0) return `${entries.length} ${entries.length === 1 ? 'action' : 'actions'}`
  if (parts.length === 1) return parts[0]
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`
  return `${parts.slice(0, -1).join(', ')}, and ${parts[parts.length - 1]}`
}

export function TaskToolPresentation({
  description,
  active,
  wasCancelled,
  activityText,
  contentHistory,
  shimmerStyle,
  markdownComponents,
  emptyStateLabel = 'No activity recorded.',
}: TaskToolPresentationProps) {
  const [isExpanded, setIsExpanded] = React.useState(false)
  const contentRef = React.useRef<HTMLDivElement>(null)
  const maxHeightRef = React.useRef<number>(0)

  React.useEffect(() => {
    if (!isExpanded || !contentRef.current) {
      maxHeightRef.current = 0
      return
    }

    const element = contentRef.current
    const baseMinHeight = 96
    const maxHeight = 192

    const updateHeight = () => {
      const currentMinHeight = element.style.minHeight
      element.style.minHeight = ''
      const scrollHeight = element.scrollHeight
      element.style.minHeight = currentMinHeight
      const cappedHeight = Math.min(scrollHeight, maxHeight)

      if (cappedHeight > maxHeightRef.current) {
        maxHeightRef.current = cappedHeight
        element.style.minHeight = `${Math.max(baseMinHeight, cappedHeight)}px`
      }
    }

    element.style.minHeight = `${baseMinHeight}px`
    requestAnimationFrame(updateHeight)

    const observer = new MutationObserver(() => {
      requestAnimationFrame(updateHeight)
    })
    observer.observe(element, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['open'],
    })

    return () => observer.disconnect()
  }, [isExpanded])

  const hasContent = Boolean(contentHistory && contentHistory.length > 0)
  const groupedContent = React.useMemo(() => {
    if (!contentHistory || contentHistory.length === 0) return []
    return groupContentHistory(contentHistory)
  }, [contentHistory])

  const isLoading = active && (description === 'Loading...' || description === 'Running task')

  const renderStatusIcon = () => {
    if (active) {
      return <GradientSpinner size={14} className="shrink-0 text-(--chat-browser-accent)" />
    }
    if (wasCancelled) {
      return <CircleX className="size-3.5 shrink-0 text-(--browser-chrome-icon)" />
    }
    return <CircleCheck className="size-3.5 shrink-0 text-(--chat-browser-status-success)" />
  }

  // Keep the toggle in the tab order even while its chevron is hidden. When
  // collapsed, the status icon covers it until the card is hovered or the
  // toggle gets keyboard focus.
  return (
    <div className="group/task-card overflow-hidden rounded-lg border border-(--chat-surface-border) bg-(--chat-surface-elevated) text-xs">
      <header className="flex flex-col gap-0.5 bg-(--chat-surface-muted) px-2.5 py-2">
        <div className="flex items-center gap-2">
          <span className="grid size-3.5 shrink-0 place-items-center">
            <button
              type="button"
              aria-expanded={isExpanded}
              aria-label={isExpanded ? 'Collapse task' : 'Expand task'}
              onClick={() => setIsExpanded(!isExpanded)}
              className={`peer col-start-1 row-start-1 flex size-3.5 cursor-pointer items-center justify-center text-(--browser-chrome-icon) transition-colors hover:text-(--browser-chrome-icon-hover) ${isExpanded ? '' : 'opacity-0 group-hover/task-card:opacity-100 focus-visible:opacity-100'}`}
            >
              {isExpanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
            </button>
            {isExpanded ? null : (
              <span className="pointer-events-none col-start-1 row-start-1 flex size-3.5 items-center justify-center group-hover/task-card:opacity-0 peer-focus-visible:opacity-0">
                {renderStatusIcon()}
              </span>
            )}
          </span>
          <span
            className="font-medium text-(--browser-chrome-icon)"
            style={isLoading ? shimmerStyle : undefined}
          >
            {description}
          </span>
        </div>
        <div className="truncate pl-5.5 text-[10px] text-(--browser-chrome-icon)">{activityText}</div>
      </header>

      {isExpanded ? (
        <div className="border-t border-(--chat-surface-border) bg-(--chat-canvas)">
          <div ref={contentRef} className="max-h-48 space-y-2 overflow-y-auto px-2.5 pb-2 pt-1">
            {hasContent ? (
              groupedContent.map((group, groupIndex) => {
                if (group.type === 'thinking') {
                  const entry = group.entries[0]
                  const durationMs =
                    entry.startedAtMs && entry.completedAtMs
                      ? entry.completedAtMs - entry.startedAtMs
                      : undefined
                  const durationLabel = durationMs !== undefined ? formatDurationShort(durationMs) : undefined
                  const isLastGroup = groupIndex === groupedContent.length - 1
                  const showShimmer = active && isLastGroup
                  const isGroupActive = active && isLastGroup

                  return (
                    <details
                      key={`thinking-${groupIndex}`}
                      open={isGroupActive}
                      className="group border border-transparent bg-transparent"
                      style={{ backgroundColor: 'transparent' }}
                    >
                      <summary
                        className="flex cursor-pointer list-none items-center bg-transparent text-(--browser-chrome-icon) hover:bg-transparent focus:outline-none"
                        style={{ backgroundColor: 'transparent' }}
                      >
                        <span className="flex items-center gap-1.5 text-(--browser-chrome-icon)" style={showShimmer ? shimmerStyle : undefined}>
                          <span>{isGroupActive ? 'Thinking' : 'Thought'}</span>
                          {durationLabel && !isGroupActive ? (
                            <span>for {durationLabel}</span>
                          ) : null}
                        </span>
                      </summary>
                      <div className="ml-1 mt-1 border-l border-(--chat-surface-border) pl-4">
                        <BoundedStreamView active={isGroupActive} maxHeight={128} className="text-xs text-(--browser-chrome-icon) scrollbar-hide">
                          {entry.content}
                        </BoundedStreamView>
                      </div>
                    </details>
                  )
                }

                if (group.type === 'tools') {
                  const toolSummary = generateToolGroupSummary(group.entries)
                  const isLastGroup = groupIndex === groupedContent.length - 1
                  const showShimmer = active && isLastGroup
                  const isGroupActive = active && isLastGroup

                  return (
                    <details
                      key={`tools-${groupIndex}`}
                      open={isGroupActive}
                      className="group border border-transparent bg-transparent"
                      style={{ backgroundColor: 'transparent' }}
                    >
                      <summary
                        className="flex cursor-pointer list-none items-center bg-transparent text-(--browser-chrome-icon) hover:bg-transparent focus:outline-none"
                        style={{ backgroundColor: 'transparent' }}
                      >
                        <span className="flex items-center gap-1.5 text-(--browser-chrome-icon)" style={showShimmer ? shimmerStyle : undefined}>
                          <span>{isGroupActive ? 'Exploring' : 'Explored'}</span>
                          <span>{toolSummary}</span>
                        </span>
                      </summary>
                      <div className="ml-1 mt-1 border-l border-(--chat-surface-border) pl-4">
                        <BoundedStreamView active={isGroupActive} maxHeight={128} className="space-y-0.5 scrollbar-hide">
                          {group.entries.map((entry, entryIndex) => (
                            <div key={entryIndex} className="text-xs font-medium text-(--chat-message-text)">
                              {entry.content}
                            </div>
                          ))}
                        </BoundedStreamView>
                      </div>
                    </details>
                  )
                }

                const entry = group.entries[0]
                const normalizedContent = normalizeCodeFencesShared(entry.content)
                return (
                  <div key={groupIndex} className="text-(--chat-message-text)">
                    <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
                      {normalizedContent}
                    </ReactMarkdown>
                  </div>
                )
              })
            ) : (
              <div className="italic text-[11px] text-(--browser-chrome-icon)">
                {emptyStateLabel}
              </div>
            )}
          </div>
        </div>
      ) : null}
    </div>
  )
}
