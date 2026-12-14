import { AppContractError, type AppTriggerBinding } from '../../../shared/apps/contract'

const formats = new Map<string, Intl.DateTimeFormat>()
const instants = new Map<string, number>()
export function appTimeZone(value: unknown): string {
  if (typeof value !== 'string' || value.length > 100) throw new AppContractError('INVALID_ARGUMENT', 'An IANA timezone is required')
  try { return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone }
  catch { throw new AppContractError('INVALID_ARGUMENT', 'Invalid IANA timezone') }
}
export function appLocalTime(value: unknown): string {
  if (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new AppContractError('INVALID_ARGUMENT', 'Daily time must be HH:MM')
  return value
}
function localParts(at: number, zone: string): { date: string; time: string } {
  let format = formats.get(zone)
  if (!format) {
    format = new Intl.DateTimeFormat('en-CA', { timeZone: appTimeZone(zone), calendar: 'iso8601', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    if (formats.size >= 128) formats.clear()
    formats.set(zone, format)
  }
  const p = Object.fromEntries(format.formatToParts(at).map(p => [p.type, p.value]))
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` }
}
export function appLocalDate(at: number, zone: string): string { return localParts(at, zone).date }
export function nextAppDate(date: string): string { return new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10) }

/** First matching wall time in a fold; first valid time after a gap. */
export function appDailyInstant(date: string, time: string, zone: string): number {
  appLocalTime(time); appTimeZone(zone)
  const wall = Date.parse(`${date}T${time}:00Z`)
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 10) !== date) throw new AppContractError('INVALID_ARGUMENT', 'Invalid calendar date')
  const key = `${date}/${time}/${zone}`
  const cached = instants.get(key)
  if (cached !== undefined) return cached
  const offsets = new Set<number>()
  for (const hours of [-36, -18, 0, 18, 36]) {
    const at = wall + hours * 3_600_000
    const local = localParts(at, zone)
    offsets.add(Date.parse(`${local.date}T${local.time}:00Z`) - at)
  }
  const candidates = [...offsets].map(offset => wall - offset).filter(at => {
    const local = localParts(at, zone)
    return local.date === date && local.time === time
  })
  let result = Math.min(...candidates)
  if (!Number.isFinite(result)) {
    for (let at = wall - 36 * 3_600_000; at <= wall + 36 * 3_600_000; at += 60_000) {
      const local = localParts(at, zone)
      if (local.date === date && local.time >= time) { result = at; break }
    }
  }
  if (!Number.isFinite(result)) throw new AppContractError('INVALID_ARGUMENT', 'The requested local calendar day does not exist')
  if (instants.size >= 2048) instants.clear()
  instants.set(key, result)
  return result
}
export function dueAppTrigger(binding: AppTriggerBinding, at: number): { date: string; instant: number } | null {
  if (!binding.enabled || !binding.timeZone || !binding.localTime) return null
  const date = appLocalDate(at, binding.timeZone)
  if ((binding.effectiveDate && date < binding.effectiveDate) || binding.occurrences.includes(date)) return null
  const instant = appDailyInstant(date, binding.localTime, binding.timeZone)
  return at >= instant ? { date, instant } : null
}
export function appPreviousDay(at: number, zone: string): { since: string; until: string } {
  const date = appLocalDate(at, zone)
  const previous = new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10)
  return { since: new Date(appDailyInstant(previous, '00:00', zone)).toISOString(), until: new Date(appDailyInstant(date, '00:00', zone)).toISOString() }
}
