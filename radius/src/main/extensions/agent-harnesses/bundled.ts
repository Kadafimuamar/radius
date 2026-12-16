import { claudeTurnHost } from './claude-code/turn-host'
import { codexTurnHost } from './codex/turn-host'
import { CURSOR_AGENT_DEFAULT_RUNTIME_MODEL_ID } from '@shared/cursor/cursor-agent-runtime'
import { codexAgentHarnessExtensionModule } from './codex/index.ts'
import { cursorAgentHarnessExtensionModule } from './cursor/index.ts'
import {
  agentHarnessManifestSourceLabel as codexAgentHarnessManifestSourceLabel,
  agentHarnessManifestYaml as codexAgentHarnessManifestYaml,
} from './codex/manifest.generated.ts'
import {
  agentHarnessManifestSourceLabel as cursorAgentHarnessManifestSourceLabel,
  agentHarnessManifestYaml as cursorAgentHarnessManifestYaml,
} from './cursor/manifest.generated.ts'
import {
  agentHarnessSettingsConfigSourceLabel as codexAgentHarnessSettingsConfigSourceLabel,
  agentHarnessSettingsConfigToml as codexAgentHarnessSettingsConfigToml,
} from './codex/config.generated.ts'
import { claudeCodeAgentHarnessExtensionModule } from './claude-code/index.ts'
import {
  agentHarnessManifestSourceLabel as claudeCodeAgentHarnessManifestSourceLabel,
  agentHarnessManifestYaml as claudeCodeAgentHarnessManifestYaml,
} from './claude-code/manifest.generated.ts'
import {
  agentHarnessSettingsConfigSourceLabel as claudeCodeAgentHarnessSettingsConfigSourceLabel,
  agentHarnessSettingsConfigToml as claudeCodeAgentHarnessSettingsConfigToml,
} from './claude-code/config.generated.ts'
import {
  agentHarnessSettingsConfigSourceLabel as cursorAgentHarnessSettingsConfigSourceLabel,
  agentHarnessSettingsConfigToml as cursorAgentHarnessSettingsConfigToml,
} from './cursor/config.generated.ts'
import { antigravityAgentHarnessExtensionModule } from './antigravity/index.ts'
import {
  agentHarnessManifestSourceLabel as antigravityAgentHarnessManifestSourceLabel,
  agentHarnessManifestYaml as antigravityAgentHarnessManifestYaml,
} from './antigravity/manifest.generated.ts'
import {
  agentHarnessSettingsConfigSourceLabel as antigravityAgentHarnessSettingsConfigSourceLabel,
  agentHarnessSettingsConfigToml as antigravityAgentHarnessSettingsConfigToml,
} from './antigravity/config.generated.ts'

import { createCodexBridgeModelCatalog } from '@shared/codex/codex-bridge-model-catalog'
import { createCursorAgentModelCatalog } from '@shared/cursor/cursor-agent-model-catalog'
import type { BundledAgentHarnessExtensionDefinition } from '@main/lib/agent-runtime/extensions/plugin-types.ts'
import type { AgentHarnessSettingsConfigSource } from '@shared/agent-runtime/harness-settings-catalog.ts'

const antigravitySupported = process.platform === 'darwin' && (process.arch === 'arm64' || process.arch === 'x64')

export const BUNDLED_AGENT_HARNESS_EXTENSIONS: readonly BundledAgentHarnessExtensionDefinition[] = [
  {
    manifestYaml: codexAgentHarnessManifestYaml,
    module: codexAgentHarnessExtensionModule,
    turnHost: codexTurnHost,
    sourceLabel: codexAgentHarnessManifestSourceLabel,
    modelCatalog: (input = {}) => createCodexBridgeModelCatalog(input.preferences),
  },
  {
    manifestYaml: claudeCodeAgentHarnessManifestYaml,
    module: claudeCodeAgentHarnessExtensionModule,
    turnHost: claudeTurnHost,
    sourceLabel: claudeCodeAgentHarnessManifestSourceLabel,
  },
  ...(antigravitySupported ? [{
    manifestYaml: antigravityAgentHarnessManifestYaml,
    module: antigravityAgentHarnessExtensionModule,
    sourceLabel: antigravityAgentHarnessManifestSourceLabel,
  }] : []),
  {
    manifestYaml: cursorAgentHarnessManifestYaml,
    module: cursorAgentHarnessExtensionModule,
    turnHost: { defaultModel: CURSOR_AGENT_DEFAULT_RUNTIME_MODEL_ID },
    sourceLabel: cursorAgentHarnessManifestSourceLabel,
    modelCatalog: (input = {}) => createCursorAgentModelCatalog(input.preferences),
  },
]

export const BUNDLED_AGENT_HARNESS_SETTINGS_CONFIGS: readonly AgentHarnessSettingsConfigSource[] = [
  {
    toml: codexAgentHarnessSettingsConfigToml,
    sourceLabel: codexAgentHarnessSettingsConfigSourceLabel,
  },
  {
    toml: claudeCodeAgentHarnessSettingsConfigToml,
    sourceLabel: claudeCodeAgentHarnessSettingsConfigSourceLabel,
  },
  ...(antigravitySupported ? [{
    toml: antigravityAgentHarnessSettingsConfigToml,
    sourceLabel: antigravityAgentHarnessSettingsConfigSourceLabel,
  }] : []),
  {
    toml: cursorAgentHarnessSettingsConfigToml,
    sourceLabel: cursorAgentHarnessSettingsConfigSourceLabel,
  },
]
