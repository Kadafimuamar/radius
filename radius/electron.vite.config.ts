import { readFileSync } from 'node:fs'
import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin, loadEnv, type UserConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { createAppWorkerPlugin } from './build/app-worker-plugin'
import { RADIUS_MAIN_ESM_SHIM } from './scripts/radius-vite-esm-shim.ts'

import {
  buildMainSentryDefines,
  buildRendererSentryDefines,
  createSentrySourceMapPlugin,
  readPackageVersion,
  readSentrySourceMapsEnabled,
} from './build/radius-vite-sentry.ts'
import {
  buildRadiusViteAliases,
  RADIUS_VITE_DEDUPE,
  RADIUS_VITE_RESOLVE_EXTENSIONS,
  type RadiusViteAlias,
} from './build/radius-vite-aliases.ts'

// Path back to the inspector monorepo's `packages/` directory. Radius installs
// as a standalone package, so we resolve the chat-related packages
// directly from source via Vite aliases rather than `pnpm` workspace
// resolution. `@inspector/ui` and `@inspector/logger` are stubbed in
// `src/renderer/shared/inspector-stubs/` to avoid pulling the full
// Radius design system / consola into the bundle.
//
// Radius lives at the monorepo root. Override with INSPECTOR_REPO to point at a
// different checkout.
const PACKAGES_DIR = process.env.INSPECTOR_REPO
  ? resolve(process.env.INSPECTOR_REPO, 'packages')
  : resolve(__dirname, '../packages')
const RELEASE_KIT_PACKAGES_DIR = process.env.INSPECTOR_REPO
  ? resolve(process.env.INSPECTOR_REPO, 'release-kit/packages')
  : resolve(__dirname, '../release-kit/packages')
const STUBS_DIR = resolve(__dirname, 'src/renderer/shared/inspector-stubs')
const RENDER_PROBE_ENABLED = process.env.BROWSER_SHELL_RENDER_PROBE === '1'
const packageMetadata = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8')) as Record<string, unknown>
const packageVersion = readPackageVersion(packageMetadata)
const enableSourceMaps = readSentrySourceMapsEnabled()
const rendererSentryDefines = buildRendererSentryDefines(packageMetadata)
const bundledMainDeps = [
  '@inspector/brand-icons',
  '@inspector/browser-runtime',
  // electron-vite externalizes dependencies by their root package name. Excluding
  // only the SDK subpaths leaves the entire ReleaseKit CLI (and app-builder-bin)
  // as a production runtime dependency, so exclude the package root here.
  '@sandbox-technologies/release-kit',
  '@inspector/chat-core',
  '@inspector/contracts',
  '@inspector/logger',
  '@inspector/observability',
  '@inspector/profile-extractor',
  '@sandbox-technologies/radius-cli/protocol',
  '@sandbox-technologies/radius-cli/machines',
  'yaml',
]
const renderProbeAliases: RadiusViteAlias[] = RENDER_PROBE_ENABLED
  ? [
      // React 19's profiling entry exports the client APIs and imports
      // bare `react-dom` internally for shared internals, so only the
      // client entry can be swapped without creating a self-import cycle.
      { find: 'react-dom/client', replacement: resolve(__dirname, 'node_modules/react-dom/profiling') },
    ]
  : []

// `@inspector/chat-ui` is reached only through its public surface: the
// root barrel (`@inspector/chat-ui`) plus the per-area subpath exports
// declared in `packages/chat-ui/package.json#exports`
// (`/tools`, `/contexts`, `/UserMessage`, etc.). Deep `/src/...` imports
// are no longer permitted — see the package's `no-restricted-imports`
// lint rule. Vite resolves the public subpaths via the `exports` map; no
// alias is needed here.
const alias = buildRadiusViteAliases({
  rootDir: __dirname,
  packagesDir: PACKAGES_DIR,
  releaseKitPackagesDir: RELEASE_KIT_PACKAGES_DIR,
  stubsDir: STUBS_DIR,
  includeMainPreloadAliases: true,
  includeWorkspaceMainOnlyAliases: true,
  prependAliases: renderProbeAliases,
})

// Build-time auth config required by `src/main/lib/workos-auth/auth.ts`.
// Vite inlines `import.meta.env.MAIN_VITE_*` into the main bundle during
// build; when a var is unset the build still succeeds and the packaged app
// throws at launch instead. Fail the build here so a misconfigured build
// environment (e.g. ReleaseKit project env vars) can never ship.
const REQUIRED_MAIN_BUILD_ENV = [
  'MAIN_VITE_WORKOS_CLIENT_ID',
  'MAIN_VITE_INSPECTOR_API_BASE_URL',
]

function assertRequiredMainBuildEnv(mode: string): void {
  const fileEnv = loadEnv(mode, __dirname, '')
  const present = REQUIRED_MAIN_BUILD_ENV.filter(
    (name) => Boolean((process.env[name] ?? fileEnv[name])?.trim()),
  )
  const missing = REQUIRED_MAIN_BUILD_ENV.filter(
    (name) => !(process.env[name] ?? fileEnv[name])?.trim(),
  )
  // Hosted WorkOS auth + backend API are optional (default OFF) in open-source /
  // local builds. Require both only when RADIUS_REQUIRE_HOSTED_BUILD_ENV=1 or
  // when one of the pair is configured without the other.
  const requireHosted = process.env.RADIUS_REQUIRE_HOSTED_BUILD_ENV === '1'
  if (missing.length > 0 && (requireHosted || present.length > 0)) {
    throw new Error(
      `Missing required Radius build env: ${missing.join(', ')}. ` +
        'Set both hosted env vars (or leave both unset for a local/OSS build) — ' +
        'see radius/.env.example.',
    )
  }

  const mainWorkOSClientId = (process.env.MAIN_VITE_WORKOS_CLIENT_ID ?? fileEnv.MAIN_VITE_WORKOS_CLIENT_ID)?.trim()
  const radiusWorkOSClientId = (process.env.RADIUS_WORKOS_CLIENT_ID ?? fileEnv.RADIUS_WORKOS_CLIENT_ID)?.trim()
  const inspectorWorkOSClientId =
    (process.env.INSPECTOR_WORKOS_CLIENT_ID ?? fileEnv.INSPECTOR_WORKOS_CLIENT_ID)?.trim()
  if (
    mainWorkOSClientId &&
    radiusWorkOSClientId &&
    inspectorWorkOSClientId &&
    mainWorkOSClientId === inspectorWorkOSClientId &&
    mainWorkOSClientId !== radiusWorkOSClientId
  ) {
    throw new Error(
      'MAIN_VITE_WORKOS_CLIENT_ID points at the legacy WorkOS application. ' +
        'Set MAIN_VITE_WORKOS_CLIENT_ID to RADIUS_WORKOS_CLIENT_ID for Radius release builds.',
    )
  }
}

const config: UserConfig = {
  main: {
    // These Radius workspace packages are shipped only as raw TypeScript.
    // Letting `externalizeDepsPlugin` mark them external makes the production
    // main.js do a runtime package import, which Node then resolves to source
    // files in node_modules and cannot load reliably in Electron.
    //
    // Excluding them forces Vite to follow the aliases above and inline the
    // source into the main/preload bundles.
    plugins: [
      externalizeDepsPlugin({ exclude: bundledMainDeps }),
      createAppWorkerPlugin(),
      createSentrySourceMapPlugin(packageVersion),
    ].filter(Boolean),
    resolve: { alias, extensions: [...RADIUS_VITE_RESOLVE_EXTENSIONS] },
    define: buildMainSentryDefines(),
    build: {
      sourcemap: enableSourceMaps,
      rollupOptions: {
        output: { banner: RADIUS_MAIN_ESM_SHIM },
        input: {
          main: resolve(__dirname, 'src/main/index.ts'),
          'rampart-model-worker': resolve(__dirname, 'src/main/features/rampart/model-worker.ts'),
          'agent-host': resolve(__dirname, 'src/main/lib/agent-runtime/host/agent-host-entry.ts'),
          'agent-harness-worker': resolve(__dirname, 'src/main/lib/agent-runtime/extensions/agent-harness-worker.ts'),
          'browser-import-discovery-worker': resolve(
            __dirname,
            'src/main/features/profiles/import/browser-import-discovery-worker.ts',
          ),
          'browser-import-read-worker': resolve(__dirname, 'src/main/features/profiles/import/browser-import-read-worker.ts'),
          'project-git-worker': resolve(__dirname, 'src/main/lib/project-git/project-git-worker.ts'),
          'chat-storage-worker': resolve(__dirname, 'src/main/lib/chat/chat-storage-worker.ts'),
          'recently-closed-worker': resolve(__dirname, 'src/main/features/tabs/recently-closed-storage-worker.ts')
        }
      }
    }
  },
  preload: {
    plugins: [{
      name: 'radius:non-tty-preload-build-output',
      config() {
        // electron-vite 5's isolated-entry progress logger calls TTY methods
        // even for piped/CI output. Preserve real terminals; omit cursor
        // movement when stdout is a pipe. Remove when its logger is TTY-safe.
        if (!process.stdout.isTTY) {
          process.stdout.moveCursor ??= () => false
          process.stdout.clearLine ??= () => false
          process.stdout.cursorTo ??= () => false
        }
      },
    }],
    resolve: { alias, extensions: [...RADIUS_VITE_RESOLVE_EXTENSIONS] },
    build: {
      // Sandboxed preloads cannot require sibling chunks or npm packages.
      // The host and ContentView entries share contracts, so each must inline
      // those dependencies instead of Rollup extracting a common chunk.
      isolatedEntries: true,
      externalizeDeps: false,
      sourcemap: enableSourceMaps,
      rollupOptions: {
        input: {
          preload: resolve(__dirname, 'src/preload/index.ts'),
          apps: resolve(__dirname, 'src/preload/apps.ts'),
          'apps-admin': resolve(__dirname, 'src/preload/apps-admin.ts'),
          'dialog-window': resolve(__dirname, 'src/preload/dialog-window.ts'),
          'contentview-keybindings': resolve(__dirname, 'src/preload/contentview-keybindings.ts')
        },
        output: {
          format: 'cjs',
          entryFileNames: '[name].js'
        }
      }
    }
  },
  renderer: {
    root: './src/renderer',
    resolve: {
      alias,
      extensions: [...RADIUS_VITE_RESOLVE_EXTENSIONS],
      // Dedupe React so files resolved from the monorepo's packages/
      // (via aliases above) share the same React instance as
      // browser-shell instead of picking up the monorepo's hoisted copy.
      dedupe: [...RADIUS_VITE_DEDUPE],
    },
    build: {
      minify: RENDER_PROBE_ENABLED ? false : undefined,
      sourcemap: enableSourceMaps,
      rollupOptions: {
        input: {
          renderer: resolve(__dirname, 'src/renderer/index.html')
        }
      }
    },
    server: {
      port: Number(process.env.VITE_DEV_PORT ?? 5180)
    },
    define: rendererSentryDefines,
    worker: {
      format: 'es'
    },
    plugins: [react(), tailwindcss(), createSentrySourceMapPlugin(packageVersion)].filter(Boolean)
  }
}

export default defineConfig(({ command, mode }) => {
  if (command === 'build') assertRequiredMainBuildEnv(mode)
  return config
})
