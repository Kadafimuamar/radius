export const RUNTIME_DEFAULT_INTELLIGENCE_LEVEL = 'xhigh'
export const RUNTIME_DEFAULT_SPEED = 'standard'

export type RuntimeIntelligenceLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'
export type RuntimeSpeed = 'standard' | 'fast'

export type RuntimeIntelligenceOption = {
  id: RuntimeIntelligenceLevel
  label: string
}

export type RuntimeSpeedOption = {
  id: RuntimeSpeed
  label: string
  description: string
}

export const RUNTIME_INTELLIGENCE_OPTIONS: readonly RuntimeIntelligenceOption[] = [
  { id: 'off', label: 'Off' },
  { id: 'minimal', label: 'Minimal' },
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'xhigh', label: 'Extra High' },
] as const

export const RUNTIME_SPEED_OPTIONS: readonly RuntimeSpeedOption[] = [
  {
    id: 'standard',
    label: 'Standard',
    description: 'Default speed, normal usage',
  },
  {
    id: 'fast',
    label: 'Fast',
    description: '1.5x speed, increased usage',
  },
] as const

// `max` and `ultra` are harness-specific levels, not generic Pi/Codex menu
// options. Keep them parseable in the shared runtime contract while individual
// model catalogs decide whether to advertise them.
const RUNTIME_INTELLIGENCE_LEVEL_IDS = new Set<RuntimeIntelligenceLevel>([
  ...RUNTIME_INTELLIGENCE_OPTIONS.map((option) => option.id),
  'max',
  'ultra',
])
const RUNTIME_SPEED_IDS = new Set(RUNTIME_SPEED_OPTIONS.map((option) => option.id))

export function isRuntimeIntelligenceLevel(value?: string | null): value is RuntimeIntelligenceLevel {
  return Boolean(value && RUNTIME_INTELLIGENCE_LEVEL_IDS.has(value as RuntimeIntelligenceLevel))
}

export function isRuntimeSpeed(value?: string | null): value is RuntimeSpeed {
  return Boolean(value && RUNTIME_SPEED_IDS.has(value as RuntimeSpeed))
}

export function parseRuntimeIntelligenceLevel(
  value?: string | null,
): RuntimeIntelligenceLevel {
  const trimmed = value?.trim()
  if (isRuntimeIntelligenceLevel(trimmed)) {
    return trimmed as RuntimeIntelligenceLevel
  }
  return RUNTIME_DEFAULT_INTELLIGENCE_LEVEL
}

export function parseRuntimeSpeed(value?: string | null): RuntimeSpeed {
  const trimmed = value?.trim()
  if (isRuntimeSpeed(trimmed)) {
    return trimmed as RuntimeSpeed
  }
  return RUNTIME_DEFAULT_SPEED
}

export function labelForRuntimeIntelligenceLevel(
  level?: string | null,
): string {
  const parsed = parseRuntimeIntelligenceLevel(level)
  if (parsed === 'max') return 'Max'
  if (parsed === 'ultra') return 'Ultra'
  return RUNTIME_INTELLIGENCE_OPTIONS.find((option) => option.id === parsed)?.label ?? 'Extra High'
}
