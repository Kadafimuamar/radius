import { parse } from 'smol-toml'
import { isDeepStrictEqual } from 'node:util'
import { isConfigRecord } from '@shared/actions/contracts'

/** TOML owns parsing/validation. This scanner only finds statement boundaries
 * so an edit can preserve comments, quoting and all untouched source bytes. */
function statements(source: string): Array<{ start: number; end: number; equals: number; codeEnd: number }> {
  const result: Array<{ start: number; end: number; equals: number; codeEnd: number }> = []
  let start = 0, equals = -1, codeEnd = 0, depth = 0
  let quote = '', triple = false, comment = false
  for (let i = 0; i <= source.length; i++) {
    const c = source[i]
    if (i === source.length || (c === '\n' && !quote && depth === 0)) {
      result.push({ start, end: i < source.length ? i + 1 : i, equals, codeEnd })
      start = i + 1; equals = -1; codeEnd = start; comment = false
      continue
    }
    if (comment) { if (c === '\n') comment = false; continue }
    if (quote) {
      codeEnd = i + 1
      if (quote === '"' && c === '\\') { i++; codeEnd = i + 1; continue }
      if (c === quote && (!triple || source.slice(i, i + 3) === quote.repeat(3))) {
        if (triple) { i += 2; while (source[i + 1] === quote) i++; codeEnd = i + 1 }
        quote = ''; triple = false
      }
      continue
    }
    if (c === '#') { comment = true; continue }
    if (c === '"' || c === "'") {
      quote = c; triple = source.slice(i, i + 3) === c.repeat(3)
      if (triple) i += 2
    } else if (c === '[' || c === '{') depth++
    else if (c === ']' || c === '}') depth--
    else if (c === '=' && equals < 0) equals = i
    if (c && !/\s/.test(c)) codeEnd = i + 1
  }
  return result
}

function keyPath(key: string): string[] {
  let value: unknown = parse(`${key} = 0`)
  const result: string[] = []
  while (isConfigRecord(value)) {
    const entries = Object.entries(value)
    if (entries.length !== 1) throw new Error('Invalid configuration key.')
    result.push(entries[0][0]); value = entries[0][1]
  }
  return result
}

function prefix(a: readonly string[], b: readonly string[]): boolean {
  return a.length <= b.length && a.every((part, index) => part === b[index])
}

function encodeKey(key: string): string { return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key) }

function encode(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return String(value)
  if (Array.isArray(value)) return `[${value.map(encode).join(', ')}]`
  if (value instanceof Date) return value.toISOString()
  if (isConfigRecord(value)) return `{ ${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)} = ${encode(item)}`).join(', ')} }`
  throw new Error('Unsupported TOML value.')
}

function getAt(value: unknown, path: readonly string[]): unknown {
  for (const key of path) value = isConfigRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined
  return value
}

/** TOML tables have no prototype semantics. smol-toml returns null-prototype
 * tables, while JSON migrations and Settings provide ordinary objects. Keep
 * exact own keys and strict leaf values; do not coerce arbitrary class objects. */
function sameTomlValue(actual: unknown, expected: unknown): boolean {
  if (isDeepStrictEqual(actual, expected)) return true
  const table = (value: unknown): boolean => isConfigRecord(value) &&
    (Object.getPrototypeOf(value) === null || Object.getPrototypeOf(value) === Object.prototype)
  if (Array.isArray(actual) && Array.isArray(expected)) {
    if (actual.length !== expected.length || Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)) return false
  } else if (!table(actual) || !table(expected)) return false
  const a = actual as Record<PropertyKey, unknown>, b = expected as Record<PropertyKey, unknown>
  const keys = (value: object) => Reflect.ownKeys(value).filter(key => Object.prototype.propertyIsEnumerable.call(value, key))
  const actualKeys = keys(a), expectedKeys = new Set(keys(b))
  return actualKeys.length === expectedKeys.size && actualKeys.every(key => expectedKeys.has(key) && sameTomlValue(a[key], b[key]))
}

export function patchConfigToml(source: string, path: readonly string[], value: unknown): string {
  if (!path.length || path.some(key => ['__proto__', 'prototype', 'constructor'].includes(key))) throw new Error('Invalid configuration path.')
  const lastKey = path[path.length - 1]
  const document = parse(source)
  const previous = getAt(document, path)
  if (sameTomlValue(previous, value)) return source
  // A hand-written [table] and a GUI-written inline table have identical
  // semantics. Edit their leaves so both shapes remain round-trip editable.
  if (isConfigRecord(previous) && isConfigRecord(value)) {
    let next = source
    for (const key of new Set([...Object.keys(previous), ...Object.keys(value)])) {
      next = patchConfigToml(next, [...path, key], value[key])
    }
    return next
  }
  const nodes = statements(source)
  let section: string[] = []
  let candidate = { path: [] as string[], offset: 0 }
  let next = source
  let replaced = false
  for (const node of nodes) {
    const text = source.slice(node.start, node.codeEnd).trim()
    if (!text) continue
    if (text.startsWith('[')) {
      const array = text.startsWith('[[')
      section = keyPath(text.slice(array ? 2 : 1, array ? -2 : -1))
      // We never patch individual array-of-table members by an ambiguous path.
      if (array) section = ['@array', ...section]
      if (prefix(section, path.slice(0, -1)) && section.length >= candidate.path.length) {
        candidate = { path: section, offset: node.end }
      }
      continue
    }
    if (node.equals < 0) continue
    const entry = [...section, ...keyPath(source.slice(node.start, node.equals).trim())]
    if (!prefix(entry, path)) continue
    let replacement = value
    if (entry.length < path.length) {
      const parent = structuredClone(getAt(document, entry))
      if (!isConfigRecord(parent)) throw new Error(`Cannot write ${path.join('.')}: parent is not a table.`)
      let cursor = parent
      for (const part of path.slice(entry.length, -1)) {
        if (!isConfigRecord(cursor[part])) cursor[part] = {}
        cursor = cursor[part] as Record<string, unknown>
      }
      const key = lastKey
      if (value === undefined) delete cursor[key]
      else cursor[key] = value
      replacement = parent
    }
    next = replacement === undefined
      ? source.slice(0, node.start) + source.slice(node.codeEnd)
      : source.slice(0, node.equals + 1) + ` ${encode(replacement)}` + source.slice(node.codeEnd)
    replaced = true
    break
  }
  if (!replaced) {
    if (value === undefined) {
      if (!isConfigRecord(previous)) return source
      // Remove a declared table and its descendants, preserving unrelated
      // sections and comments. Inline ancestors were handled above.
      let section: string[] = []
      const spans: Array<{ start: number; end: number }> = []
      for (const node of nodes) {
        const text = source.slice(node.start, node.codeEnd).trim()
        if (!text) continue
        if (text.startsWith('[')) {
          const array = text.startsWith('[[')
          section = keyPath(text.slice(array ? 2 : 1, array ? -2 : -1))
          if (prefix(path, section)) spans.push({ start: node.start, end: node.codeEnd })
        } else if (node.equals >= 0) {
          const entry = [...section, ...keyPath(source.slice(node.start, node.equals).trim())]
          if (prefix(path, entry)) spans.push({ start: node.start, end: node.codeEnd })
        }
      }
      for (const span of spans.reverse()) next = next.slice(0, span.start) + next.slice(span.end)
      if (getAt(parse(next), path) !== undefined) throw new Error(`Could not safely remove ${path.join('.')}. Edit it in config.toml.`)
      return next
    }
    const parent = path.slice(0, -1)
    if (candidate.path.length === 0 && parent.length > 0 && getAt(document, parent) === undefined) {
      // Defining an implicit super-table after its children is legal TOML.
      next = `${source}${source.endsWith('\n') || !source ? '' : '\n'}\n[${parent.map(encodeKey).join('.')}]\n${encodeKey(lastKey)} = ${encode(value)}\n`
    } else {
      const key = path.slice(candidate.path.length).map(encodeKey).join('.')
      next = source.slice(0, candidate.offset) + `${key} = ${encode(value)}\n` + source.slice(candidate.offset)
    }
  }
  // A scanner defect or unsupported hand-authored shape must never corrupt a file.
  const parsed = parse(next)
  if (!sameTomlValue(getAt(parsed, path), value)) throw new Error(`Could not safely update ${path.join('.')}. Edit it in config.toml.`)
  return next
}
