import { CODEX_BRIDGE_DEFAULT_RUNTIME_MODEL_ID } from '@shared/codex/codex-bridge-runtime'
import type { HarnessTurnHost } from '../../../lib/agent-runtime/extensions/types'
import { getCodexBridgeThreadStore } from '../../../lib/codex/thread-map'
import { remoteProjectOf } from '../../../lib/remote-macs/remote-project'

export const codexTurnHost: HarnessTurnHost = {
  defaultModel: CODEX_BRIDGE_DEFAULT_RUNTIME_MODEL_ID,
  runIdPrefix: 'codex-run',
  waitForSteerReady: true,
  productSkills: true,
  remoteHost(id, cwd) {
    const store = getCodexBridgeThreadStore()
    return store.getLocation(id)?.host ?? (store.getCodexThreadId(id) ? undefined : remoteProjectOf(cwd)?.host)
  },
}
