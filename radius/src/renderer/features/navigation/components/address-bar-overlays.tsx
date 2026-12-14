import React from 'react'
import { BrowserChromeTitleText } from '@renderer/features/tabs/components/browser-chrome-title-text'
import { getBrowserTabChromeTitleAnimationIdentity } from '@renderer/features/tabs/lib/browser-tab-title'
import {
  formatAddressBarFriendlyPathTail,
  getAddressBarUrlDisplayParts,
  parseGoogleSearchUrl,
  type UrlSegments,
} from '@renderer/features/navigation/lib/url'

interface StaticUrlDisplayProps {
  displayTitle?: string | null
  displaySubtitle?: string | null
  displayPathLabel?: string | null
  displayPathLabelTrailingSlash?: boolean
  url: string
  segments: UrlSegments
  isHovered: boolean
  variant?: 'browser' | 'page-popup'
}

function staticUrlDisplayClassName(variant: StaticUrlDisplayProps['variant']): string {
  const padding = variant === 'page-popup' ? 'pl-3.5 pr-3' : 'pl-3.5 pr-28'
  return `pointer-events-none absolute inset-0 flex min-w-0 items-center overflow-hidden ${padding} text-[13px] font-normal leading-[17px] tracking-normal`
}

function formatPagePopupUrl(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const tail = `${parsed.pathname === '/' ? '' : parsed.pathname}${parsed.search}${parsed.hash}`
      return `${parsed.host}${tail}`
    }
    return url
  } catch {
    return url
  }
}

export function StaticUrlDisplay({
  displayTitle,
  displaySubtitle,
  displayPathLabel,
  displayPathLabelTrailingSlash = false,
  url,
  segments,
  isHovered,
  variant = 'browser',
}: StaticUrlDisplayProps) {
  const className = staticUrlDisplayClassName(variant)

  if (variant === 'page-popup') {
    return (
      <div
        className={className}
        style={{ color: 'var(--theme-fg-primary)' }}
      >
        <span className="min-w-0 truncate">{formatPagePopupUrl(url)}</span>
      </div>
    )
  }

  if (displayTitle?.trim()) {
    const subtitle = displaySubtitle?.trim()
    return (
      <div
        className={className}
        style={{ color: 'var(--theme-fg-primary)' }}
      >
        <BrowserChromeTitleText
          animateFromNewChat
          animationIdentity={getBrowserTabChromeTitleAnimationIdentity({
            displayTitleSource: 'chat',
            url,
          })}
          title={displayTitle.trim()}
          className="min-w-0 truncate"
        />
        {subtitle ? (
          <>
            <span className="mx-1.5 shrink-0 text-[var(--theme-fg-disabled)]">/</span>
            <span className="min-w-0 truncate text-[var(--theme-fg-muted)]">{subtitle}</span>
          </>
        ) : null}
      </div>
    )
  }

  if (!url || url === 'about:blank') {
    return null
  }

  const googleQuery = parseGoogleSearchUrl(url)
  if (googleQuery) {
    return (
      <div
        className={className}
        style={{ color: 'var(--theme-fg-primary)' }}
      >
        <span className="shrink-0">Google</span>
        <span className="mx-1.5 shrink-0 text-[var(--theme-fg-disabled)]">/</span>
        <span className="min-w-0 truncate text-[var(--theme-fg-muted)]">{googleQuery}</span>
      </div>
    )
  }

  const hasSegments = segments.host || segments.scheme

  if (!hasSegments) {
    return (
      <div
        className={className}
        style={{ color: 'var(--theme-fg-muted)' }}
      >
        <span className="min-w-0 truncate">{url}</span>
      </div>
    )
  }

  const displayParts = getAddressBarUrlDisplayParts(segments, { isHovered })
  const mutedColor = isHovered
    ? 'var(--theme-fg-muted)'
    : 'color-mix(in srgb, var(--theme-fg-muted) 74%, var(--theme-fg-disabled))'
  const friendlyPathTail = isHovered
    ? ''
    : formatAddressBarFriendlyPathTail(displayPathLabel, {
        trailingSlash: displayPathLabelTrailingSlash,
      })

  return (
    <div
      className={className}
      style={{ color: 'var(--theme-fg-primary)' }}
    >
      <span className="min-w-0 truncate">
        {displayParts.showScheme && displayParts.scheme && (
          <span style={{ color: 'var(--theme-fg-disabled)' }}>{displayParts.scheme}</span>
        )}
        {displayParts.host && <span>{displayParts.host}</span>}
        {!friendlyPathTail && displayParts.port && (
          <span style={{ color: mutedColor }}>{displayParts.port}</span>
        )}
        {friendlyPathTail ? (
          <span style={{ color: mutedColor }}>{friendlyPathTail}</span>
        ) : displayParts.tail ? (
          <span style={{ color: mutedColor }}>{displayParts.tail}</span>
        ) : null}
      </span>
    </div>
  )
}
