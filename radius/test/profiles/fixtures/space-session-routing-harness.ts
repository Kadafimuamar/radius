import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import { spaceForInitialBrowserWindow } from '../../../src/main/features/profiles/window-manager/profile-space-selection'

/** Exercise the shipped main-process entry points with injected Electron
 * boundaries, rather than duplicating the restore/selection algorithm. */
export function loadSpaceSessionRouting(context: Record<string, unknown>, sourceFile: string | URL = new URL('../../../src/main/index.ts', import.meta.url), additionalNames: readonly string[] = []) {
  const source = readFileSync(sourceFile, 'utf8')
  const tree = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true)
  const names = new Set(['spaceForWindow', 'spaceSessionReference', 'createSpaceRuntime',
    'createAndRegisterManagedWindow', 'reserveBrowserSessionRestore', 'restoreProfileBrowserWindows',
    'restoreInitialBrowserWindows', 'restoreUpdateRestartBrowserWindows', 'shouldPersistWindowTabSession',
    'claimSpaceSession', 'didPersistWindowTabSession', 'shouldSkipPreparedSpaceSnapshot', 'prepareAppQuit', 'prepareUpdateRestartBrowserRestore', ...additionalNames])
  const declarations = tree.statements.filter(statement => ts.isFunctionDeclaration(statement) && names.has(statement.name?.text ?? ''))
  if (declarations.length !== names.size) throw new Error('Missing production session routing function')
  const code = ts.transpileModule(declarations.map(statement => statement.getText(tree)).join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  context.spaceForInitialBrowserWindow ??= spaceForInitialBrowserWindow
  context.deletingProfileId ??= null
  context.browserWindowRuntimes ??= new Map()
  context.ensureBrowserPresentationSurface ??= () => {}
  context.beginSpaceOperation ??= () => ({ finish() {} })
  context.externalLinkWindowHistory ??= { observe() {} }
  context.recordUpdateRestartReadiness ??= () => {}
  return vm.runInContext(`${code}\n({${[...names].join(',')}})`, vm.createContext(context))
}
