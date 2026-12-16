import { CODEX_BRIDGE_PROVIDER_ID } from '@shared/codex/codex-bridge-runtime'
import { CLAUDE_CODE_PROVIDER_ID } from '@shared/claude-code/claude-code-runtime'
import { CURSOR_AGENT_PROVIDER_ID } from '@shared/cursor/cursor-agent-runtime'
import type { BrandIconName } from '@inspector/brand-icons/glyphs'
import { type BrowserShellRuntimeSelection } from '@shared/chat/contracts'

export function runtimeProviderIconName(provider: string): BrandIconName | undefined {
  if (provider === CODEX_BRIDGE_PROVIDER_ID) return 'openai'
  if (provider === CLAUDE_CODE_PROVIDER_ID) return 'claude'
  if (provider === CURSOR_AGENT_PROVIDER_ID) return 'cursor'
  if (provider === 'gemini-cli' || provider === 'antigravity') return 'gemini'
  return undefined
}

export function runtimeModelIconName(selection: Partial<BrowserShellRuntimeSelection>): BrandIconName | undefined {
  return selection.provider ? runtimeProviderIconName(selection.provider) : undefined
}
