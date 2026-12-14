import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Plugin } from 'vite'

/** Attach to the main-process Vite build, not preload or renderer builds. */
export function createAppWorkerPlugin(): Plugin {
  let rootDir: string | undefined
  return {
    name: 'radius:app-worker',
    apply: 'build',
    configResolved(config) { rootDir = config.root },
    buildStart() {
      if (!rootDir) throw new Error('[app-worker] Vite root was not resolved')
      this.addWatchFile(resolve(rootDir, 'src/main/features/apps/worker-thread.ts'))
      this.addWatchFile(resolve(rootDir, 'scripts/build-app-worker.mjs'))
    },
    async writeBundle(output) {
      if (!rootDir) throw new Error('[app-worker] Vite root was not resolved')
      // Rollup's final destination wins over build.outDir/config defaults.
      // Relative Rollup output paths, like Rollup itself, use the process cwd.
      const outDir = output.dir ? resolve(output.dir) : output.file ? dirname(resolve(output.file)) : undefined
      if (!outDir) throw new Error('[app-worker] The main bundle has no output directory')
      const helperUrl = pathToFileURL(resolve(rootDir, 'scripts/build-app-worker.mjs')).href
      // Resolve after config bundling: import.meta.url in a temporary bundled
      // Vite config must not redirect this to another checkout or output tree.
      const { buildAppWorker } = await import(helperUrl) as {
        buildAppWorker(options: { rootDir: string; outDir: string }): Promise<{ inputs: string[] }>
      }
      const result = await buildAppWorker({ rootDir, outDir })
      for (const path of result.inputs) this.addWatchFile(path)
    },
  }
}
