/**
 * AgentConnectBanner — shown above the chat input when a message was held
 * because its provider is not connected, or when the model picker's connect
 * button was used. It says which account to connect and starts that sign-in;
 * a held message sends itself once the provider is connected.
 *
 * Uses the shared chat status banner shell, like the error banner, so it only
 * owns the connect copy and action wiring.
 */

import * as React from 'react'

import type { AgentConnectBannerState } from '../hooks/use-agent-connect-gate'
import { ChatStatusBanner, ChatStatusBannerAction } from './chat-status-banner'

interface AgentConnectBannerProps {
  banner: AgentConnectBannerState | null
}

export function AgentConnectBanner({ banner }: AgentConnectBannerProps) {
  // Keep the last prompt on screen while the banner animates out.
  const [lastBanner, setLastBanner] = React.useState(banner)
  if (banner && banner !== lastBanner) setLastBanner(banner)
  const shown = banner ?? lastBanner
  if (!shown) return null

  const signingIn = shown.busy && shown.prompt.action === 'sign-in'

  return (
    <ChatStatusBanner
      show={!!banner}
      bannerKey="agent-connect-banner"
      onDismiss={shown.onDismiss}
    >
      <div
        className="flex flex-col gap-3 px-4 pb-4 pt-4"
        data-agent-connect-banner={shown.prompt.provider}
      >
        <div className="min-w-0 pr-8">
          <div className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
            {shown.prompt.title}
          </div>
          <div className="mt-1 text-sm leading-snug text-neutral-500 dark:text-neutral-400">
            {!signingIn
              ? shown.prompt.description
              : shown.holdsMessage
                ? 'Finish signing in. Your message sends when you are connected.'
                : 'Finish signing in to start chatting.'}
          </div>
          {shown.error ? (
            <div className="mt-1 text-sm leading-snug text-red-600 dark:text-red-400" role="alert">
              {shown.error}
            </div>
          ) : null}
        </div>
        <div className="flex justify-end">
          <ChatStatusBannerAction onClick={shown.onConnect}>
            {signingIn ? 'Open sign-in again' : shown.prompt.actionLabel}
          </ChatStatusBannerAction>
        </div>
      </div>
    </ChatStatusBanner>
  )
}
