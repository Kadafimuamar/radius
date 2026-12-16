#!/usr/bin/env node

const {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} = require('node:fs')
const path = require('node:path')
const { checkInternalPageChannels } = require('./lib/check-internal-page-channels.cjs')

const appRoot = path.join(__dirname, '..')
const internalPagesOut = path.join(appRoot, 'out', 'internal-pages')
const resourcesOut = path.join(appRoot, 'out', 'radius-webui-resources')
const radiusCoreSurfacesConfigPath = path.join(
  appRoot,
  'src',
  'shared',
  'radius-core-surfaces',
  'surfaces.json',
)
const radiusCoreSurfacesConfig = JSON.parse(readFileSync(radiusCoreSurfacesConfigPath, 'utf8'))
const radiusCoreCapabilitiesConfigPath = path.join(
  appRoot,
  'src',
  'shared',
  'radius-core-surfaces',
  'capabilities.json',
)
const radiusCoreCapabilitiesConfig = JSON.parse(readFileSync(radiusCoreCapabilitiesConfigPath, 'utf8'))
const radiusWebUiSchemeConfig = JSON.parse(readFileSync(path.join(
  appRoot,
  'src',
  'shared',
  'radius-webui-resource-bundles',
  'scheme.json',
), 'utf8'))
const RADIUS_WEBUI_SCHEME = radiusWebUiSchemeConfig.scheme
const RADIUS_WEBUI_SCHEME_PRIVILEGES = radiusWebUiSchemeConfig.privileges
const THEME_BOOTSTRAP_SCRIPT_NAME = 'radius-core-theme-bootstrap.js'
const radiusCoreBridgeSourceDir = path.join(appRoot, 'src', 'shared', 'radius-core-surfaces', 'bridge')
const RADIUS_CORE_THEME_BOOTSTRAP_SCRIPT = readFileSync(
  path.join(radiusCoreBridgeSourceDir, 'theme-bootstrap.js'),
  'utf8',
).trimEnd()

const SURFACES = radiusCoreSurfacesConfig.surfaces
const CHANNEL_GROUPS = radiusCoreCapabilitiesConfig.channelGroups
const SURFACE_CAPABILITIES = radiusCoreCapabilitiesConfig.surfaces

function usage() {
  console.log(`Usage:
  pnpm build:radius-webui-resources
  pnpm check:radius-webui-resources
  pnpm list:radius-webui-resources

Options:
  --check    Validate configured WebUI resources without writing output
  --list     Print native radius:// route ownership
  --help     Show this help text
`)
}

function readArgs(argv) {
  const options = {
    checkOnly: false,
    help: false,
    listOnly: false,
  }
  for (const arg of argv) {
    if (arg === '--check') {
      options.checkOnly = true
    } else if (arg === '--list') {
      options.listOnly = true
    } else if (arg === '--help' || arg === '-h') {
      options.help = true
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  if (options.checkOnly && options.listOnly) {
    throw new Error('Use either --check or --list, not both.')
  }
  return options
}

function isRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
}

function readStringArray(value) {
  if (!Array.isArray(value)) return []
  return value
    .map((entry) => String(entry || '').trim())
    .filter(Boolean)
}

function unique(values) {
  return [...new Set(values.filter(Boolean))]
}

function readSurfaceCapabilities(surface) {
  const capabilities = SURFACE_CAPABILITIES?.[surface.name]
  if (!capabilities) {
    throw new Error(`Missing Radius WebUI capabilities for surface: ${surface.name}`)
  }
  return capabilities
}

function resolveCapabilityGroups(groupNames, surfaceName, kind) {
  const values = []
  for (const groupName of groupNames ?? []) {
    const group = CHANNEL_GROUPS?.[groupName]
    if (!Array.isArray(group)) {
      throw new Error(`Missing Radius WebUI ${kind} channel group "${groupName}" for ${surfaceName}`)
    }
    values.push(...group)
  }
  return unique(values)
}

function writeJson(filePath, value) {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`)
}

function surfaceOutputDir(surface) {
  return path.join(resourcesOut, 'pages', surface.name)
}

function surfaceRelativeDirectory(surface) {
  return path.posix.join('pages', surface.name)
}

function normalizeRoutePattern(pattern, surfaceName) {
  const value = String(pattern || '').trim()
  if (!value) return ''
  if (/^[a-z][a-z0-9+.-]*:/iu.test(value)) {
    throw new Error(
      `Radius WebUI pattern for ${surfaceName} must be scheme-relative, got "${value}"`,
    )
  }
  return value.startsWith('/') ? value : `/${value}`
}

function surfacePatterns(surface) {
  const webUiResource = isRecord(surface.webUiResource) ? surface.webUiResource : {}
  const patterns = readStringArray(webUiResource.patterns)
    .map((pattern) => normalizeRoutePattern(pattern, surface.name))
    .filter(Boolean)
  return unique(patterns.length > 0 ? patterns : [`/${surface.name}`])
}

function isWebUiResourceSurface(surface) {
  const webUiResource = isRecord(surface.webUiResource) ? surface.webUiResource : {}
  return webUiResource.enabled !== false
}

function activeWebUiSurfaces() {
  const surfaces = SURFACES.filter(isWebUiResourceSurface)
  const seenPatterns = new Map()
  for (const surface of surfaces) {
    for (const pattern of surfacePatterns(surface)) {
      const existing = seenPatterns.get(pattern)
      if (existing) {
        throw new Error(
          `Duplicate Radius WebUI pattern "${pattern}" declared by ${existing} and ${surface.name}`,
        )
      }
      seenPatterns.set(pattern, surface.name)
    }
  }
  return surfaces
}

function surfaceBridgeConfig(surface) {
  const capabilities = readSurfaceCapabilities(surface)
  return {
    allowedEmbedderChannels: resolveCapabilityGroups(
      capabilities.hostChannelGroups,
      surface.name,
      'host',
    ),
    allowedPageChannels: resolveCapabilityGroups(
      capabilities.pageChannelGroups,
      surface.name,
      'page',
    ),
  }
}

function copySurface(surface) {
  const sourcePage = String(surface.sourcePage || surface.name)
  const sourceDir = path.join(internalPagesOut, sourcePage)
  const targetDir = surfaceOutputDir(surface)
  validateSurfaceBuildInput(surface)
  mkdirSync(targetDir, { recursive: true })
  cpSync(sourceDir, targetDir, {
    recursive: true,
    filter: (source) => path.basename(source) !== '.radius-stamp.json',
  })
  writeFileSync(
    path.join(targetDir, THEME_BOOTSTRAP_SCRIPT_NAME),
    `${RADIUS_CORE_THEME_BOOTSTRAP_SCRIPT}\n`,
  )
}

function validateSurfaceBuildInput(surface) {
  const sourcePage = String(surface.sourcePage || surface.name)
  const sourceDir = path.join(internalPagesOut, sourcePage)
  if (!existsSync(path.join(sourceDir, 'index.html'))) {
    throw new Error(
      `Missing built internal page for ${sourcePage}; run \`pnpm build:internal-pages\` first.`,
    )
  }
}

function injectThemeBootstrap(surface) {
  const indexPath = path.join(surfaceOutputDir(surface), 'index.html')
  let html = readFileSync(indexPath, 'utf8')
  if (html.includes(THEME_BOOTSTRAP_SCRIPT_NAME)) return

  // The chat theme is parser-blocking. Include the same trusted script in
  // its document so it can resolve storage while the React module compiles.
  const bootstrapMarkup = surface.name === 'chat'
    ? `<script>${RADIUS_CORE_THEME_BOOTSTRAP_SCRIPT.replace(/<\/script/giu, '<\\/script')}</script>`
    : `<script src="./${THEME_BOOTSTRAP_SCRIPT_NAME}"></script>`
  const firstPaintBoundary = html.search(/<script\s+type="module"|<link\s+rel="stylesheet"|<\/head>/u)
  if (firstPaintBoundary >= 0) {
    html = `${html.slice(0, firstPaintBoundary)}    ${bootstrapMarkup}\n    ${html.slice(firstPaintBoundary)}`
  } else {
    html = `${bootstrapMarkup}\n${html}`
  }
  writeFileSync(indexPath, html)
}

function buildSurface(surface) {
  copySurface(surface)
  injectThemeBootstrap(surface)
}

function manifestBundleForSurface(surface) {
  return {
    name: surface.name,
    sourcePage: surface.sourcePage || surface.name,
    title: surface.title,
    patterns: surfacePatterns(surface),
    directory: surfaceRelativeDirectory(surface),
    placements: surface.placements,
    restore: surface.restore,
    requiredPermissions: surface.requiredPermissions,
    bridge: surfaceBridgeConfig(surface),
  }
}

function createResourceBundleManifest() {
  return {
    schemaVersion: 1,
    scheme: RADIUS_WEBUI_SCHEME,
    privileges: RADIUS_WEBUI_SCHEME_PRIVILEGES,
    permissions: radiusCoreSurfacesConfig.permissions,
    bundles: activeWebUiSurfaces().map(manifestBundleForSurface),
  }
}

function main() {
  const options = readArgs(process.argv.slice(2))
  if (options.help) {
    usage()
    return
  }

  const webUiSurfaces = activeWebUiSurfaces()

  if (options.listOnly) {
    for (const surface of webUiSurfaces) {
      console.log(`${surface.name}: ${surfacePatterns(surface).join(', ')}`)
    }
    return
  }

  checkInternalPageChannels(appRoot)

  for (const surface of webUiSurfaces) {
    readSurfaceCapabilities(surface)
    validateSurfaceBuildInput(surface)
  }

  if (options.checkOnly) {
    console.log(`[radius-webui-resources] checked ${webUiSurfaces.length} bundles`)
    return
  }

  rmSync(resourcesOut, { recursive: true, force: true })
  mkdirSync(resourcesOut, { recursive: true })

  for (const surface of webUiSurfaces) {
    buildSurface(surface)
  }

  writeJson(path.join(resourcesOut, 'manifest.json'), createResourceBundleManifest())

  console.log(`[radius-webui-resources] built ${resourcesOut}`)
}

module.exports = { createResourceBundleManifest }

if (require.main === module) {
  try {
    main()
  } catch (error) {
    console.error('[radius-webui-resources] failed:', error instanceof Error ? error.message : error)
    usage()
    process.exit(1)
  }
}
