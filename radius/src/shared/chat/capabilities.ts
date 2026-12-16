import type { BrowserShellRuntimeProvider } from './contracts'
import { CODEX_BRIDGE_PROVIDER_ID } from '../codex/codex-bridge-runtime'

export interface BrowserShellChatCapabilities {
  images: boolean
  attachments: boolean
  pdfs: boolean
  mcp: boolean
  skills: boolean
  checkpoints: boolean
}

export interface BrowserShellRuntimeCapabilityOptions {
  mcpAvailable?: boolean
}

const UNSUPPORTED_CAPABILITIES: BrowserShellChatCapabilities = {
  images: false,
  attachments: false,
  pdfs: false,
  mcp: false,
  skills: false,
  checkpoints: false,
}

export function getBrowserShellRuntimeCapabilities(
  provider?: BrowserShellRuntimeProvider | null,
  options: BrowserShellRuntimeCapabilityOptions = {},
): BrowserShellChatCapabilities {
  if (provider === 'antigravity') {
    return { ...UNSUPPORTED_CAPABILITIES, images: true, attachments: true, pdfs: true, mcp: true }
  }
  if (provider === CODEX_BRIDGE_PROVIDER_ID) {
    return {
      ...UNSUPPORTED_CAPABILITIES,
      images: true,
      attachments: true,
      pdfs: true,
      mcp: options.mcpAvailable === true,
      skills: true,
    }
  }
  void options
  return { ...UNSUPPORTED_CAPABILITIES }
}

/**
 * Returns true when the given (provider, model) pair is expected to
 * accept image input. Today this delegates to the runtime-level
 * capability flag, but the signature accepts a model id so callers can
 * be retrofitted when a harness exposes per-model vision metadata.
 */
export function supportsVision(
  provider?: BrowserShellRuntimeProvider | null,
  _modelId?: string | null,
): boolean {
  void _modelId
  return getBrowserShellRuntimeCapabilities(provider).images
}
