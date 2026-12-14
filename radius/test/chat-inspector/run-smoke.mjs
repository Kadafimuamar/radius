import { createRequire } from 'node:module'
import { mkdir, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const require = createRequire(import.meta.url)
const { build } = createRequire(require.resolve('vite/package.json'))('esbuild')
const fixtures = path.join(root, 'test/chat-inspector/fixtures')
const output = process.env.INSPECTOR_SMOKE_OUTPUT
const electron = process.env.RADIUS_ELECTRON_EXEC_PATH
if (!output || !electron || !process.env.CODEX_VIRTUAL_DISPLAY_ID) throw new Error('Set output, exact Electron executable and lease a virtual display.')
await mkdir(output, { recursive: true })
await build({ entryPoints: [path.join(fixtures, 'smoke-view.tsx')], outfile: path.join(output, 'view.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.html': 'text' }, tsconfig: path.join(root, 'tsconfig.test.json'), resolveExtensions: ['.tsx', '.ts', '.jsx', '.js', '.json'] })
await build({
  entryPoints: [path.join(fixtures, 'smoke-main.ts')],
  outfile: path.join(output, 'main.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  tsconfig: path.join(root, 'tsconfig.test.json'),
  resolveExtensions: ['.ts', '.tsx', '.js', '.json'],
  plugins: [{
    name: 'bundle-chat-core-source',
    setup(build) {
      // Workspace exports resolve to TypeScript with extensionless imports.
      build.onResolve({ filter: /^@inspector\/chat-core\// }, args => ({ path: require.resolve(args.path) }))
    },
  }],
})
await writeFile(path.join(output, 'bootstrap.cjs'), 'const {app,dialog}=require("electron");dialog.showErrorBox=(title,message)=>{console.error(title,message);app.exit(1)};process.on("uncaughtException",e=>{console.error(e);app.exit(1)});import("./main.mjs").catch(e=>{console.error(e);app.exit(1)});')
await writeFile(path.join(output, 'index.html'), '<!doctype html><meta charset="utf-8"><title>Inspector smoke</title><link rel="stylesheet" href="view.css"><script defer src="view.js"></script>')
const child = spawn(electron, [path.join(output, 'bootstrap.cjs')], { cwd: root, stdio: 'inherit', env: { ...process.env, NODE_PATH: path.join(root, 'node_modules'), ELECTRON_EARLY_REGISTER_SCHEMES: JSON.stringify([{ scheme: 'radius', privileges: { standard: true, secure: true } }]), INSPECTOR_SMOKE_FIXTURES: fixtures, RADIUS_HOME: path.join(output, 'radius-home') } })
const timeout = setTimeout(() => child.kill('SIGTERM'), 90_000)
child.on('error', error => { console.error(error); process.exitCode = 1 })
child.on('exit', code => { clearTimeout(timeout); process.exitCode = code ?? 1 })
