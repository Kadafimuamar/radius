import type { McpUiDisplayMode, McpUiHostContext, McpUiStyleVariableKey } from '@inspector/chat-core/mcp-apps'
import type { VisualizationSnapshot } from '@inspector/chat-core/visualization'
import { visualizationBackground } from './visualization-theme'

const LIGHT_VARIABLES: Partial<Record<McpUiStyleVariableKey, string>> = {
  '--color-background-primary': '#ffffff',
  '--color-background-secondary': '#f6f6f7',
  '--color-background-tertiary': '#ededf0',
  '--color-background-inverse': '#18181b',
  '--color-background-ghost': 'transparent',
  '--color-background-info': '#eff6ff',
  '--color-background-danger': '#fef2f2',
  '--color-background-success': '#f0fdf4',
  '--color-background-warning': '#fffbeb',
  '--color-background-disabled': '#f4f4f5',
  '--color-text-primary': '#18181b',
  '--color-text-secondary': '#52525b',
  '--color-text-tertiary': '#71717a',
  '--color-text-inverse': '#fafafa',
  '--color-text-info': '#1d4ed8',
  '--color-text-danger': '#b91c1c',
  '--color-text-success': '#15803d',
  '--color-text-warning': '#b45309',
  '--color-text-disabled': '#a1a1aa',
  '--color-text-ghost': '#52525b',
  '--color-border-primary': 'rgba(24, 24, 27, 0.14)',
  '--color-border-secondary': 'rgba(24, 24, 27, 0.08)',
  '--color-border-tertiary': 'rgba(24, 24, 27, 0.05)',
  '--color-border-inverse': 'rgba(255, 255, 255, 0.2)',
  '--color-ring-primary': '#2563eb',
}

const DARK_VARIABLES: Partial<Record<McpUiStyleVariableKey, string>> = {
  '--color-background-primary': '#1c1c1e',
  '--color-background-secondary': '#262629',
  '--color-background-tertiary': '#313136',
  '--color-background-inverse': '#fafafa',
  '--color-background-ghost': 'transparent',
  '--color-background-info': 'rgba(59, 130, 246, 0.16)',
  '--color-background-danger': 'rgba(239, 68, 68, 0.16)',
  '--color-background-success': 'rgba(34, 197, 94, 0.16)',
  '--color-background-warning': 'rgba(245, 158, 11, 0.16)',
  '--color-background-disabled': '#27272a',
  '--color-text-primary': '#f4f4f5',
  '--color-text-secondary': '#a1a1aa',
  '--color-text-tertiary': '#71717a',
  '--color-text-inverse': '#18181b',
  '--color-text-info': '#93c5fd',
  '--color-text-danger': '#fca5a5',
  '--color-text-success': '#86efac',
  '--color-text-warning': '#fcd34d',
  '--color-text-disabled': '#52525b',
  '--color-text-ghost': '#a1a1aa',
  '--color-border-primary': 'rgba(255, 255, 255, 0.14)',
  '--color-border-secondary': 'rgba(255, 255, 255, 0.08)',
  '--color-border-tertiary': 'rgba(255, 255, 255, 0.05)',
  '--color-border-inverse': 'rgba(24, 24, 27, 0.2)',
  '--color-ring-primary': '#60a5fa',
}

const SHARED_VARIABLES: Partial<Record<McpUiStyleVariableKey, string>> = {
  '--font-sans': '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
  '--font-mono': 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  '--font-weight-normal': '400',
  '--font-weight-medium': '500',
  '--font-weight-semibold': '600',
  '--font-weight-bold': '700',
  '--font-text-xs-size': '11px',
  '--font-text-xs-line-height': '16px',
  '--font-text-sm-size': '12.5px',
  '--font-text-sm-line-height': '18px',
  '--font-text-md-size': '14px',
  '--font-text-md-line-height': '20px',
  '--font-text-lg-size': '16px',
  '--font-text-lg-line-height': '24px',
  '--font-heading-xs-size': '13px',
  '--font-heading-sm-size': '15px',
  '--font-heading-md-size': '18px',
  '--font-heading-lg-size': '22px',
  '--border-radius-xs': '4px',
  '--border-radius-sm': '6px',
  '--border-radius-md': '8px',
  '--border-radius-lg': '12px',
  '--border-radius-xl': '16px',
  '--border-radius-full': '9999px',
  '--border-width-regular': '1px',
  '--shadow-hairline': '0 0 0 1px rgba(0, 0, 0, 0.06)',
  '--shadow-sm': '0 1px 2px rgba(0, 0, 0, 0.08)',
  '--shadow-md': '0 4px 12px rgba(0, 0, 0, 0.12)',
  '--shadow-lg': '0 12px 28px rgba(0, 0, 0, 0.18)',
}

export function buildMcpAppHostStyleVariables(
  theme: 'light' | 'dark',
  container: Element | null,
): Partial<Record<McpUiStyleVariableKey, string>> {
  const base = theme === 'dark' ? DARK_VARIABLES : LIGHT_VARIABLES
  const background = visualizationBackground(container)
  let computedFont: string | undefined
  let computedColor: string | undefined
  if (container && typeof getComputedStyle === 'function') {
    const styles = getComputedStyle(container)
    if (styles.fontFamily) computedFont = styles.fontFamily
    if (styles.color) computedColor = styles.color
  }
  return {
    ...SHARED_VARIABLES,
    ...base,
    ...(background ? { '--color-background-primary': background } : {}),
    ...(computedColor ? { '--color-text-primary': computedColor } : {}),
    ...(computedFont ? { '--font-sans': computedFont } : {}),
  }
}

export function buildMcpAppHostContext(input: {
  theme: 'light' | 'dark'
  displayMode: McpUiDisplayMode
  container: Element | null
  snapshot?: VisualizationSnapshot | null
}): McpUiHostContext {
  const variables = buildMcpAppHostStyleVariables(input.theme, input.container)
  const rect = input.container?.getBoundingClientRect?.()
  const maxWidth = rect && rect.width > 0 ? Math.round(rect.width) : undefined
  const toolName = input.snapshot?.mcpToolName ?? input.snapshot?.rendererName
  let timeZone: string | undefined
  try {
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  } catch { /* ignore */ }
  return {
    theme: input.theme,
    styles: { variables },
    displayMode: input.displayMode,
    availableDisplayModes: ['inline', 'fullscreen'],
    containerDimensions: {
      ...(maxWidth ? { maxWidth } : {}),
      maxHeight: 20000,
    },
    locale: typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'en-US',
    ...(timeZone ? { timeZone } : {}),
    platform: 'desktop',
    deviceCapabilities: { touch: false, hover: true },
    ...(toolName ? { toolInfo: { tool: { name: toolName } } } : {}),
  }
}
