import { join } from 'node:path'
import type { RadiusAutomationCommand } from '@sandbox-technologies/radius-cli/protocol'
import { AppContractError, type JsonObject } from '../../../shared/apps/contract'
import { createElectronAppHost } from './electron-host'
import { createAppAgentHost } from './agent-host'
import { RadiusAppsService, readAppTrustKeys } from './service'
import { QuickJsAppWorkerExecutor } from './worker-executor'
import { radiusAppsEnabled } from './feature-gate'

export interface RadiusAppsBootstrapOptions {
  userData: string
  preloadDirectory: string
  defaultProfileId: string
  profiles(): readonly string[]
  sendToRenderer(command: RadiusAutomationCommand, windowId?: string): Promise<unknown>
  rendererReady(windowId: string): boolean
}
/** No implicit install, grants, model calls, schedule enablement or catalog
 * download occurs at startup. Restored grants and enabled jobs remain local. */
export async function startRadiusApps(options: RadiusAppsBootstrapOptions): Promise<RadiusAppsService | undefined> {
  if (!radiusAppsEnabled()) return undefined
  const service = new RadiusAppsService({
    root: join(options.userData, 'radius-apps-v2'),
    defaultProfileId: options.defaultProfileId,
    profiles: options.profiles,
    worker: new QuickJsAppWorkerExecutor(),
    trustKeys: await readAppTrustKeys(process.env.RADIUS_APPS_TRUST_KEYS_FILE),
    catalog: { endpoint: process.env.RADIUS_APPS_CATALOG_URL, allowLoopbackHttp: process.env.RADIUS_APPS_ALLOW_LOOPBACK_HTTP === '1' },
    createHost(profileId, runtime, dispatchAdmin) {
      const host = createElectronAppHost({ profileId, runtime, dispatchAdmin, sendToRenderer: options.sendToRenderer, rendererReady: options.rendererReady,
        preloadPath: join(options.preloadDirectory, 'apps.js'), adminPreloadPath: join(options.preloadDirectory, 'apps-admin.js') })
      return {
        ...host,
        ...createAppAgentHost({ listHarnesses: async () => {
          const { listRuntimeManagedAgentExtensions } = await import('../../lib/agent-runtime/extensions/service')
          return listRuntimeManagedAgentExtensions()
        } }),
        async readActivity({ since, until, fields }) {
          const start = Date.parse(since); const end = Date.parse(until)
          if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 26 * 60 * 60 * 1000 || fields.some(field => !['title', 'createdAt', 'updatedAt'].includes(field))) throw new AppContractError('INVALID_ARGUMENT', 'Invalid scoped activity query')
          const { getChatConversationIndexStore } = await import('../../lib/chat/chat-conversation-index')
          return getChatConversationIndexStore().listRecent(500)
            .filter(item => item.profileId === profileId && item.updatedAt >= start && item.updatedAt < end && !item.archived)
            .map(item => Object.fromEntries(fields.map(field => [field, field === 'title' ? item.label.slice(0, 1000) : new Date(item[field as 'createdAt' | 'updatedAt']).toISOString()])) as JsonObject)
        },
      }
    },
  })
  try { await service.start(); return service } catch (error) { await service.close(); throw error }
}
