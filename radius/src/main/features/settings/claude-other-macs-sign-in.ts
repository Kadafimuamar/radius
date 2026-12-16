import { app, shell } from 'electron'

import { getRadiusBrowserBuildMetadata } from '@main/lib/build-metadata'
import { RemoteClaudeSignIn } from '@main/lib/claude-code/remote-sign-in'
import { createCredentialCloudSync } from '@main/lib/cloud-agents/credential-sync'
import { requestClaudeCodeLongLivedToken } from '@main/lib/agent-auth/provider-auth'
import { getWorkOSAuthAccessToken, signInToWorkOSAuth } from '@main/lib/workos-auth'

let signIn: RemoteClaudeSignIn | null = null

/** The app's one sign-in for Claude Code on other Macs (Settings, AI, Other Macs). */
export function claudeOtherMacsSignIn(): RemoteClaudeSignIn {
  if (!signIn) {
    const cloudSync = createCredentialCloudSync({
      isPackaged: app.isPackaged,
      releaseChannel: getRadiusBrowserBuildMetadata().releaseChannel,
      getWorkOSAccessToken: getWorkOSAuthAccessToken,
      onStepUpAuthRequired: async (signal) => {
        const res = await signInToWorkOSAuth({}, { surface: 'settings', signal })
        return Boolean(res.success && !res.pendingExternalBrowser)
      },
    })
    signIn = new RemoteClaudeSignIn({
      requestToken: (signal) => requestClaudeCodeLongLivedToken({
        signal,
        openExternal: (url) => shell.openExternal(url),
      }),
      onSignedIn: async (minted, signal) => {
        try {
          await cloudSync.syncClaudeSignIn(minted, { signal })
        } catch (error) {
          // Keep personal SSH Other Macs sign-in working even when WorkOS is signed out or cloud is unreachable.
          const explicitCloud = process.env.RADIUS_CLOUD_AGENTS_ENABLED === '1' || Boolean(process.env.RADIUS_CLOUD_AGENTS_URL?.trim())
          if (explicitCloud) throw error
          console.warn('[claude-other-macs-sign-in] best-effort cloud credential sync skipped:', error instanceof Error ? error.message : String(error))
        }
      },
      onSignedOut: async () => {
        try {
          await cloudSync.syncClaudeSignOut()
        } catch (error) {
          console.warn('[claude-other-macs-sign-in] best-effort cloud credential sign-out skipped:', error instanceof Error ? error.message : String(error))
        }
      },
    })
  }
  return signIn
}
