import { defineRadiusExtensionManifest } from '@inspector/chat-core'

import { BROWSER_HARNESS_EXTENSION_ID } from './browser-harness-ids.ts'

export { BROWSER_HARNESS_EXTENSION_ID }

export const browserHarnessExtensionManifest = defineRadiusExtensionManifest({
  id: BROWSER_HARNESS_EXTENSION_ID,
  name: 'Radius Browser Harness',
  version: '0.1.0',
  trustLevel: 'builtin',
  permissions: [
    'agent.tools',
    'browser.tabs.read',
    'browser.tabs.write',
    'browser.page.read',
    'browser.page.write',
    'browser.page.inject',
    'browser.navigation',
    'filesystem.read',
    'filesystem.write',
  ],
  metadata: {
    builtIn: true,
    learnedArtifacts: ['helpers', 'domain-skills', 'interaction-skills', 'workflow-skills'],
  },
})
