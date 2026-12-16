import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  app,
  session,
  type Session,
} from 'electron'

import type { BrowserShellProfileRecord } from '@shared/profiles/contracts'
import {
  parseRadiusWebUiResourceBundleManifest,
  resolveRadiusWebUiResourceBundlesPathFromAppPath,
  type RadiusWebUiResourceBundleManifest,
} from '@shared/radius-webui-resource-bundles'

type RadiusWebUiContentViewPagesApi = {
  registerResourceBundleManifest: (
    manifest: RadiusWebUiResourceBundleManifest,
    options: { baseDirectory: string; preloadIndexes?: readonly string[] },
  ) => Promise<{
    scheme: string
    bundleCount: number
    patternCount: number
  }>
}

type RadiusWebUiResourceBundleSession = Session & {
  contentViewPages?: RadiusWebUiContentViewPagesApi
}

export interface RadiusWebUiResourceBundleRegistrationResult {
  profileId: string
  path: string
  scheme: string
  bundleCount: number
  patternCount: number
}

interface RegisterRadiusWebUiResourceBundleOptions {
  resourcesPath?: string
  sessionFactory?: (partition: string) => RadiusWebUiResourceBundleSession
  log?: Pick<Console, 'info'>
}

const RADIUS_WEBUI_RESOURCE_BUNDLES_MANIFEST_FILE = 'manifest.json'
const registrationPromises = new WeakMap<
  RadiusWebUiResourceBundleSession,
  Promise<RadiusWebUiResourceBundleRegistrationResult>
>()

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function resolveRadiusWebUiResourceBundlesPath(appPath = app.getAppPath()): string {
  return resolveRadiusWebUiResourceBundlesPathFromAppPath(appPath)
}

function readRadiusWebUiResourceBundleManifest(
  resourcesPath: string,
): RadiusWebUiResourceBundleManifest {
  const manifestPath = resolve(resourcesPath, RADIUS_WEBUI_RESOURCE_BUNDLES_MANIFEST_FILE)
  if (!existsSync(manifestPath)) {
    throw new Error(
      `built-in Radius WebUI resource bundle manifest is missing at ${manifestPath}; run \`pnpm build:radius-webui-resources\``,
    )
  }

  const manifest = parseRadiusWebUiResourceBundleManifest(
    JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown,
  )
  if (!manifest) {
    throw new Error(`built-in Radius WebUI resource bundle manifest is invalid at ${manifestPath}`)
  }
  return manifest
}

async function registerRadiusWebUiResourceBundles(
  profile: BrowserShellProfileRecord,
  browserSession: RadiusWebUiResourceBundleSession,
  resourcesPath: string,
): Promise<RadiusWebUiResourceBundleRegistrationResult> {
  const contentViewPages = browserSession.contentViewPages
  if (!contentViewPages || typeof contentViewPages.registerResourceBundleManifest !== 'function') {
    throw new Error(
      'session.contentViewPages.registerResourceBundleManifest is unavailable; Radius WebUI resource bundles require the Radius Electron fork',
    )
  }

  const manifest = readRadiusWebUiResourceBundleManifest(resourcesPath)

  for (const bundle of manifest.bundles) {
    const directory = resolve(resourcesPath, bundle.directory)
    if (!existsSync(resolve(directory, 'index.html'))) {
      throw new Error(`Radius WebUI resource bundle "${bundle.name}" is missing ${resolve(directory, 'index.html')}`)
    }
  }

  const registration = await contentViewPages.registerResourceBundleManifest(manifest, {
    baseDirectory: resourcesPath,
    preloadIndexes: ['chat'],
  })

  return {
    profileId: profile.id,
    path: resourcesPath,
    scheme: registration.scheme,
    bundleCount: registration.bundleCount,
    patternCount: registration.patternCount,
  }
}

export async function registerRadiusWebUiResourceBundlesForProfile(
  profile: BrowserShellProfileRecord,
  options: RegisterRadiusWebUiResourceBundleOptions = {},
): Promise<RadiusWebUiResourceBundleRegistrationResult> {
  const resourcesPath = resolve(options.resourcesPath ?? resolveRadiusWebUiResourceBundlesPath())
  const browserSession = options.sessionFactory?.(profile.partition) ??
    (session.fromPartition(profile.partition) as RadiusWebUiResourceBundleSession)

  const existingPromise = registrationPromises.get(browserSession)
  if (existingPromise) return existingPromise

  const promise = registerRadiusWebUiResourceBundles(profile, browserSession, resourcesPath)
  registrationPromises.set(browserSession, promise)

  try {
    const result = await promise
    const log = options.log ?? console
    log.info('[browser-shell:radius-webui-resources] registered built-in resources', {
      profileId: result.profileId,
      path: result.path,
      scheme: result.scheme,
      bundleCount: result.bundleCount,
      patternCount: result.patternCount,
    })
    return result
  } catch (error) {
    registrationPromises.delete(browserSession)
    throw new Error(`failed to register Radius WebUI resource bundles: ${errorMessage(error)}`)
  }
}

export async function registerRadiusWebUiResourceBundlesForProfiles(
  profiles: readonly BrowserShellProfileRecord[],
  options: RegisterRadiusWebUiResourceBundleOptions = {},
): Promise<RadiusWebUiResourceBundleRegistrationResult[]> {
  const results: RadiusWebUiResourceBundleRegistrationResult[] = []
  for (const profile of profiles) {
    results.push(await registerRadiusWebUiResourceBundlesForProfile(profile, options))
  }
  return results
}
