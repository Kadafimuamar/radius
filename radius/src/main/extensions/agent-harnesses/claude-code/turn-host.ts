import { CLAUDE_CODE_DEFAULT_RUNTIME_MODEL_ID } from '@shared/claude-code/claude-code-runtime'
import type { HarnessTurnHost } from '../../../lib/agent-runtime/extensions/types'
import { getClaudeCodeSessionStore } from '../../../lib/claude-code/session-map'
import { claudeSessionRuntime } from '../../../lib/claude-code/session-runtime'

export const claudeTurnHost: HarnessTurnHost = {
  defaultModel: CLAUDE_CODE_DEFAULT_RUNTIME_MODEL_ID,
  runIdPrefix: 'claude-run',
  productSkills: true,
  remoteHost: (id, cwd) => getClaudeCodeSessionStore().getTurnRemoteHost(id, cwd),
  prepare(request) {
    // Supersede an in-flight retry even before the new session is attached.
    claudeSessionRuntime.recordConversationActivity(request.conversationId)
    if (request.request.restartPolicy === 'replace-active') {
      return claudeSessionRuntime.run(value => value.prepareRefusalRetry(request))
    }
    return undefined
  },
}
