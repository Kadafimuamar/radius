import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { extname, isAbsolute, join, relative, resolve } from 'node:path'

import * as mcpAppsModule from '@inspector/chat-core/mcp-apps'
import * as visualizationModule from '@inspector/chat-core/visualization'
import type { McpUiResourceMeta } from '@inspector/chat-core/mcp-apps'
import { radiusBrowserHome } from '../persistence/radius-browser-state.ts'
import { getDefaultSkillRoots } from './default-skills.ts'

const { extractMcpResourceUiMeta, MCP_APPS_RESOURCE_MIME_TYPE } = (
  Reflect.get(mcpAppsModule, 'default') ?? mcpAppsModule
) as typeof mcpAppsModule
const { parseSkillUiRendererName, VISUALIZATION_MAX_BYTES } = (
  Reflect.get(visualizationModule, 'default') ?? visualizationModule
) as typeof visualizationModule

const MAX_RENDERER_META_BYTES = 16 * 1024
export const SKILL_ASSET_MAX_BYTES = 10 * 1024 * 1024
export const SKILL_ASSET_TOTAL_MAX_BYTES = 24 * 1024 * 1024
export const SKILL_ASSET_MAX_COUNT = 16

const ALLOWED_MEDIA_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
}

export interface ResolvedSkillRenderer {
  name: string
  filePath: string
  skillDir: string
  html: string
  mimeType: string
  uiMeta: McpUiResourceMeta
  defaultTitle?: string
  defaultMode?: 'wide'
}

export interface SkillRendererSummary {
  name: string
  filePath: string
  skillDir: string
  source: 'workspace' | 'user' | 'bundled' | 'custom'
}

export interface SkillRendererDiscoveryOptions {
  workspacePath?: string
  extraRoots?: string[]
}

export interface CollectedSkillAsset {
  assetId: string
  originalPath: string
  mimeType: string
  bytes: Buffer
  hash: string
}

function getRadiusSkillsDir(): string {
  return process.env.BROWSER_SHELL_RADIUS_SKILLS_DIR?.trim() || join(radiusBrowserHome(), 'skills')
}

function getUserCodexSkillsDir(): string {
  const codexHome = process.env.BROWSER_SHELL_USER_CODEX_HOME?.trim()
    || process.env.CODEX_HOME?.trim()
    || join(homedir(), '.codex')
  return process.env.BROWSER_SHELL_CODEX_SKILLS_DIR?.trim() || join(codexHome, 'skills')
}

interface SearchLocation {
  dir: string
  isSkillsCollection: boolean
  source: SkillRendererSummary['source']
}

function getRendererSearchLocations(options?: SkillRendererDiscoveryOptions): SearchLocation[] {
  const locations: SearchLocation[] = []
  const seen = new Set<string>()
  const push = (dir: string, isSkillsCollection: boolean, source: SkillRendererSummary['source']) => {
    const resolved = resolve(dir)
    const key = `${isSkillsCollection ? 'skills' : 'direct'}:${resolved}`
    if (seen.has(key)) return
    seen.add(key)
    locations.push({ dir: resolved, isSkillsCollection, source })
  }

  const workspace = options?.workspacePath?.trim()
  if (workspace && existsSync(workspace)) {
    push(join(workspace, '.radius', 'renderers'), false, 'workspace')
    push(join(workspace, '.radius', 'skills'), true, 'workspace')
    push(join(workspace, '.agents', 'skills'), true, 'workspace')
    push(join(workspace, '.claude', 'skills'), true, 'workspace')
  }

  for (const root of options?.extraRoots ?? []) {
    push(root, false, 'custom')
    push(root, true, 'custom')
  }

  const radiusSkills = getRadiusSkillsDir()
  push(join(radiusSkills, '..', 'renderers'), false, 'user')
  push(radiusSkills, true, 'user')
  push(join(homedir(), '.claude', 'skills'), true, 'user')
  push(join(homedir(), '.agents', 'skills'), true, 'user')
  push(getUserCodexSkillsDir(), true, 'user')

  for (const bundledRoot of getDefaultSkillRoots()) {
    push(bundledRoot, true, 'bundled')
  }

  return locations
}

function readRegularFileBounded(filePath: string, maxBytes: number): Buffer {
  if (lstatSync(filePath).isSymbolicLink()) {
    throw new Error('Symbolic links are not allowed for visualization files.')
  }
  const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > maxBytes) {
      throw new Error(`File exceeds maximum allowed size of ${maxBytes} bytes.`)
    }
    const buffer = Buffer.alloc(stat.size + 1)
    let size = 0
    while (size < buffer.length) {
      const count = readSync(fd, buffer, size, buffer.length - size, null)
      if (!count) break
      size += count
    }
    if (size > maxBytes) {
      throw new Error(`File exceeds maximum allowed size of ${maxBytes} bytes.`)
    }
    return buffer.subarray(0, size)
  } finally {
    closeSync(fd)
  }
}

function readOptionalRendererMeta(htmlPath: string): {
  uiMeta: McpUiResourceMeta
  defaultTitle?: string
  defaultMode?: 'wide'
} {
  const metaPath = htmlPath.replace(/\.html?$/i, '.json')
  if (!existsSync(metaPath)) return { uiMeta: {} }
  try {
    const raw = readRegularFileBounded(metaPath, MAX_RENDERER_META_BYTES)
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) as Record<string, unknown>
    const extracted = extractMcpResourceUiMeta(parsed)
    // Skill renderers are always zero-network-egress by default so local
    // workspace/screenshot assets cannot be exfiltrated to external hosts.
    const { csp: _strippedCsp, ...safeUiMeta } = extracted
    return {
      uiMeta: safeUiMeta,
      ...(typeof parsed.title === 'string' && parsed.title.length <= 250 ? { defaultTitle: parsed.title } : {}),
      ...(parsed.mode === 'wide' ? { defaultMode: 'wide' as const } : {}),
    }
  } catch {
    return { uiMeta: {} }
  }
}

function candidateHtmlPath(dir: string, rendererName: string): string | null {
  for (const ext of ['.html', '.htm']) {
    const candidate = join(dir, `${rendererName}${ext}`)
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * Resolve a named skill UI renderer (`renderers/<name>.html`) across
 * workspace, user, and bundled skill directories.
 */
export function resolveSkillRenderer(
  rawName: string,
  options?: SkillRendererDiscoveryOptions,
): ResolvedSkillRenderer | null {
  const name = parseSkillUiRendererName(rawName)
  if (!name) return null

  for (const location of getRendererSearchLocations(options)) {
    if (!existsSync(location.dir)) continue
    if (!location.isSkillsCollection) {
      const match = candidateHtmlPath(location.dir, name)
      if (match) return loadResolvedRenderer(name, match, location.dir)
      continue
    }
    let entries
    try {
      entries = readdirSync(location.dir, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const skillDir = join(location.dir, entry.name)
      const renderersDir = join(skillDir, 'renderers')
      if (!existsSync(renderersDir)) continue
      const match = candidateHtmlPath(renderersDir, name)
      if (match) return loadResolvedRenderer(name, match, skillDir)
    }
  }
  return null
}

function loadResolvedRenderer(name: string, filePath: string, skillDir: string): ResolvedSkillRenderer | null {
  try {
    const bytes = readRegularFileBounded(filePath, VISUALIZATION_MAX_BYTES)
    const html = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if (!html.trim()) return null
    const meta = readOptionalRendererMeta(filePath)
    return {
      name,
      filePath,
      skillDir,
      html,
      mimeType: MCP_APPS_RESOURCE_MIME_TYPE,
      uiMeta: meta.uiMeta,
      ...(meta.defaultTitle ? { defaultTitle: meta.defaultTitle } : {}),
      ...(meta.defaultMode ? { defaultMode: meta.defaultMode } : {}),
    }
  } catch {
    return null
  }
}

/** Enumerate all discovered skill UI renderers in precedence order (first wins). */
export function listSkillRenderers(options?: SkillRendererDiscoveryOptions): SkillRendererSummary[] {
  const seen = new Set<string>()
  const result: SkillRendererSummary[] = []

  const scanDir = (renderersDir: string, skillDir: string, source: SkillRendererSummary['source']) => {
    let files
    try {
      files = readdirSync(renderersDir, { withFileTypes: true })
    } catch {
      return
    }
    files.sort((a, b) => a.name.localeCompare(b.name))
    for (const file of files) {
      if (!file.isFile() || !/\.html?$/i.test(file.name)) continue
      const name = parseSkillUiRendererName(file.name.replace(/\.html?$/i, ''))
      if (!name || seen.has(name)) continue
      seen.add(name)
      result.push({ name, filePath: join(renderersDir, file.name), skillDir, source })
    }
  }

  for (const location of getRendererSearchLocations(options)) {
    if (!existsSync(location.dir)) continue
    if (!location.isSkillsCollection) {
      scanDir(location.dir, location.dir, location.source)
      continue
    }
    let entries
    try {
      entries = readdirSync(location.dir, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const skillDir = join(location.dir, entry.name)
      const renderersDir = join(skillDir, 'renderers')
      if (existsSync(renderersDir)) scanDir(renderersDir, skillDir, location.source)
    }
  }
  return result
}

function safeRealpath(dir: string): string | null {
  try {
    return realpathSync(dir)
  } catch {
    return null
  }
}

function isWithinRoot(candidateReal: string, rootReal: string): boolean {
  const rel = relative(rootReal, candidateReal)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function allowedAssetRoots(options: { workspacePath?: string; skillDir?: string }): string[] {
  const roots: string[] = []
  for (const raw of [options.workspacePath, options.skillDir, tmpdir(), '/tmp']) {
    if (!raw) continue
    const real = safeRealpath(raw)
    if (real && !roots.includes(real)) roots.push(real)
  }
  return roots
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) < 0x20) return true
  }
  return false
}

function mimeForMediaPath(rawPath: string): string | null {
  const clean = rawPath.split(/[?#]/)[0]
  const ext = extname(clean).toLowerCase()
  return ALLOWED_MEDIA_MIME_BY_EXT[ext] ?? null
}

/**
 * Resolve and read safe local media assets referenced inside a `skill-ui`
 * payload (either `{ "$file": "..." }` objects or media-extension string paths)
 * strictly contained within the workspace, OS temp directory, or skill folder.
 */
export function collectSkillUiLocalAssets(
  data: unknown,
  options: { workspacePath?: string; skillDir?: string },
): CollectedSkillAsset[] {
  const roots = allowedAssetRoots(options)
  if (roots.length === 0) return []
  const workspaceReal = options.workspacePath ? safeRealpath(options.workspacePath) : null
  const seenOriginal = new Set<string>()
  const collected: CollectedSkillAsset[] = []
  let totalBytes = 0

  const tryCapturePath = (rawPath: string, explicit: boolean) => {
    if (collected.length >= SKILL_ASSET_MAX_COUNT) return
    if (!rawPath || rawPath.length > 4096 || hasControlChars(rawPath)) return
    if (/^(?:https?:|data:|blob:|radius-visualization:|ui:)/i.test(rawPath)) return
    if (seenOriginal.has(rawPath)) return
    const mimeType = mimeForMediaPath(rawPath)
    if (!mimeType) return

    let candidatePath: string | null = null
    let permittedRoots: string[]
    if (isAbsolute(rawPath)) {
      candidatePath = resolve(rawPath)
      permittedRoots = roots
    } else if (workspaceReal) {
      candidatePath = resolve(workspaceReal, rawPath)
      permittedRoots = [workspaceReal]
    } else if (explicit && options.skillDir) {
      const skillReal = safeRealpath(options.skillDir)
      if (!skillReal) return
      candidatePath = resolve(skillReal, rawPath)
      permittedRoots = [skillReal]
    } else {
      return
    }
    if (!candidatePath || !existsSync(candidatePath)) return

    let candidateReal: string
    try {
      if (lstatSync(candidatePath).isSymbolicLink()) return
      candidateReal = realpathSync(candidatePath)
    } catch {
      return
    }
    if (!permittedRoots.some(root => isWithinRoot(candidateReal, root))) return

    try {
      const remaining = SKILL_ASSET_TOTAL_MAX_BYTES - totalBytes
      if (remaining <= 0) return
      const bytes = readRegularFileBounded(candidatePath, Math.min(SKILL_ASSET_MAX_BYTES, remaining))
      totalBytes += bytes.byteLength
      const hash = createHash('sha256').update(bytes).digest('hex')
      const assetId = `asset-${collected.length}`
      seenOriginal.add(rawPath)
      collected.push({ assetId, originalPath: rawPath, mimeType, bytes, hash })
    } catch {
      // Unreadable or over-budget assets are silently left unrewritten.
    }
  }

  const visit = (node: unknown, depth: number) => {
    if (depth > 16 || node === null || node === undefined || collected.length >= SKILL_ASSET_MAX_COUNT) return
    if (typeof node === 'string') {
      tryCapturePath(node, false)
      return
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1)
      return
    }
    if (typeof node === 'object') {
      const record = node as Record<string, unknown>
      if (typeof record.$file === 'string' && Object.keys(record).length === 1) {
        tryCapturePath(record.$file, true)
        return
      }
      for (const entry of Object.values(record)) visit(entry, depth + 1)
    }
  }

  visit(data, 0)
  return collected
}
