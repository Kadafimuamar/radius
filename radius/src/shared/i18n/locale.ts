export const LOCALE_PREFERENCES = ['en', 'zh-CN', 'system'] as const
export type LocalePreference = (typeof LOCALE_PREFERENCES)[number]

export const SUPPORTED_LOCALES = ['en', 'zh-CN'] as const
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number]

export const DEFAULT_LOCALE_PREFERENCE: LocalePreference = 'en'
export const DEFAULT_LOCALE: SupportedLocale = 'en'

export function isLocalePreference(value: unknown): value is LocalePreference {
  return value === 'en' || value === 'zh-CN' || value === 'system'
}

export function isSupportedLocale(value: unknown): value is SupportedLocale {
  return value === 'en' || value === 'zh-CN'
}

export function normalizeLocalePreference(value: unknown): LocalePreference {
  return isLocalePreference(value) ? value : DEFAULT_LOCALE_PREFERENCE
}

function isSimplifiedChineseSystemLocale(rawLocale: string | null | undefined): boolean {
  if (typeof rawLocale !== 'string') return false
  const normalized = rawLocale.trim().toLowerCase().replace(/_/g, '-')
  if (normalized !== 'zh' && !normalized.startsWith('zh-')) return false
  const subtags = normalized.split('-').slice(1)
  // Fall back to English for Traditional Chinese locales until a zh-TW / zh-Hant catalog exists.
  if (subtags.includes('hant')) return false
  if (subtags.includes('hans')) return true
  if (subtags.some((tag) => tag === 'tw' || tag === 'hk' || tag === 'mo')) return false
  return true
}

export function resolveRadiusLocale(
  preference?: LocalePreference | string | null,
  systemLocale?: string | null,
): SupportedLocale {
  if (preference === 'zh-CN') return 'zh-CN'
  if (preference === 'en') return 'en'
  if (preference === 'system') {
    return isSimplifiedChineseSystemLocale(systemLocale) ? 'zh-CN' : 'en'
  }
  return DEFAULT_LOCALE
}
