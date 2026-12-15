import type { Session } from 'electron'

type NotificationSession = Pick<Session, 'setContentSettingsPrefs' | 'getContentSettingsPrefs'>

/** Radius service UI has no Web Notification producers. Agent/task events are
 * owned and journaled in main, and native app notifications do not use this
 * page permission. Website tabs use a different session and retain their own
 * notification choices. This declares product responsibilities; Chromium still
 * decides whether a host can retire using all its normal protection rules. */
export function configureInternalHostNotifications(options: {
  hostPartition: string | undefined
  hostSession: NotificationSession
  contentSession: NotificationSession
}): boolean {
  const { hostPartition, hostSession, contentSession } = options
  if (!hostPartition || !/^(?:persist:)?browser-shell-host-[A-Za-z0-9_-]+$/.test(hostPartition)
    || hostSession === contentSession) return false

  // Clear only internal-host notification exceptions, including an old grant;
  // a default alone cannot override a more-specific persisted allow entry.
  // The fork preserves managed policy and unrelated content settings.
  hostSession.setContentSettingsPrefs({
    defaults: { notifications: 'block' },
    clearExceptions: ['notifications'],
  })
  const effective = hostSession.getContentSettingsPrefs()
  return effective.defaults.notifications === 'block'
    && (effective.exceptions.notifications ?? []).every(entry => entry.setting !== 'allow')
}
