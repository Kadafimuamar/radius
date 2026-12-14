import { isChatAppFavicon } from '@shared/tabs/chat-app-favicon'
import type { DragEvent as ReactDragEvent } from 'react'
import { TabAudioIndicator } from '@renderer/features/tabs/components/tab-audio-indicator'
import { TabTerminalCommandIndicator } from '@renderer/features/tabs/components/tab-terminal-command-indicator'
import { useRenderableFavicon } from '@renderer/shared/hooks/use-renderable-favicon'
import { isRadiusInternalPageFavicon } from '@renderer/features/tabs/lib/chat-page-favicon'

type SidebarFaviconVariant = 'group-chip' | 'normal' | 'split'

type SidebarFaviconProps = {
  src?: string
  variant?: SidebarFaviconVariant
}

type SidebarGroupPreviewTab = {
  favicons: string[]
  tabId: number
}

const CLOSE_ICON_PATH =
  'M4.7 4l2.15-2.15a.5.5 0 0 0-.7-.7L4 3.29 1.85 1.15a.5.5 0 1 0-.7.7L3.29 4 1.15 6.15a.5.5 0 0 0 .7.7L4 4.71l2.15 2.14a.5.5 0 0 0 .7-.7L4.71 4z'

function preventSidebarFaviconDrag(event: ReactDragEvent<HTMLImageElement>): void {
  event.preventDefault()
}

export function SidebarFavicon({ src = '', variant = 'normal' }: SidebarFaviconProps) {
  const { faviconSrc, handleFaviconError } = useRenderableFavicon(src)
  const isRadiusFavicon = isRadiusInternalPageFavicon(faviconSrc)
  const className = variant === 'split'
    ? 'tabs-sidebar__split-favicon'
    : variant === 'group-chip'
      ? 'tabs-sidebar__group-favicon-chip'
      : 'tabs-sidebar__favicon'
  const fallbackSize = variant === 'normal' ? 12 : variant === 'split' ? 10 : 9
  const fallbackOpacity = variant === 'group-chip' ? 0.45 : 0.3

  return (
    <span
      className={className}
      data-chat-app-favicon={(variant !== 'group-chip' && isChatAppFavicon(src)) || undefined}
      data-has-image={faviconSrc ? 'true' : 'false'}
      data-radius-internal-favicon={isRadiusFavicon ? 'true' : undefined}
    >
      {faviconSrc ? (
        <img
          src={faviconSrc}
          alt=""
          draggable={false}
          onError={handleFaviconError}
          onDragStart={preventSidebarFaviconDrag}
        />
      ) : (
        <svg width={fallbackSize} height={fallbackSize} viewBox="0 0 10 10" fill="currentColor">
          <circle cx="5" cy="5" r="4" opacity={fallbackOpacity} />
        </svg>
      )}
    </span>
  )
}

export function SidebarCloseIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 8 8" fill="currentColor">
      <path d={CLOSE_ICON_PATH} />
    </svg>
  )
}

export function SidebarAudioIndicator({
  audible,
  muted = false,
  onToggleMuted,
}: {
  audible: boolean
  muted?: boolean
  onToggleMuted?: () => void
}) {
  return (
    <TabAudioIndicator
      audible={audible}
      muted={muted}
      className="tabs-sidebar__audio-indicator"
      onPointerDown={onToggleMuted ? (event) => {
        event.preventDefault()
        event.stopPropagation()
      } : undefined}
      onKeyDown={onToggleMuted ? (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.stopPropagation()
      } : undefined}
      onClick={onToggleMuted ? (event) => {
        event.preventDefault()
        event.stopPropagation()
        onToggleMuted()
      } : undefined}
    />
  )
}

export function SidebarTerminalCommandIndicator({
  className = 'tabs-sidebar__audio-indicator',
  tabId,
}: {
  className?: string
  tabId: number
}) {
  return (
    <TabTerminalCommandIndicator
      tabId={tabId}
      className={className}
    />
  )
}

export function SidebarGroupFaviconPreview({
  overflowCount,
  tabs,
  variant,
}: {
  overflowCount: number
  tabs: readonly SidebarGroupPreviewTab[]
  variant: 'grid' | 'stack'
}) {
  const showOverflow = overflowCount > 0 && variant === 'grid'
  const previewTabs = showOverflow ? tabs.slice(0, 3) : tabs
  const previewCount = Math.max(1, previewTabs.length)

  return (
    <span
      className="tabs-sidebar__group-favicon-preview"
      data-count={Math.min(previewCount + (showOverflow ? 1 : 0), 4)}
      data-overflow={showOverflow ? 'true' : 'false'}
      data-variant={variant}
      aria-hidden="true"
    >
      {previewTabs.length > 0 ? previewTabs.map((tab) => (
        <SidebarFavicon key={tab.tabId} src={tab.favicons[0] || ''} variant="group-chip" />
      )) : (
        <SidebarFavicon variant="group-chip" />
      )}
      {showOverflow ? (
        <span
          key="overflow"
          className="tabs-sidebar__group-favicon-chip tabs-sidebar__group-favicon-overflow"
          data-has-image="false"
        >
          {overflowCount}
        </span>
      ) : null}
    </span>
  )
}
