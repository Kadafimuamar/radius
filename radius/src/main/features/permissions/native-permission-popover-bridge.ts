// macOS NSPopover bridge for embedder-owned permission prompts.
//
// The renderer fires a `cv.permissions.addEventListener('<kind>', ...)`
// event when a guest page requests a permission. Browser-shell's renderer
// forwards the request to the main process, which calls into this native
// module to pop a real NSPopover anchored to the address-bar indicator
// icon — pixel-identical to Safari's native UX.
//
// JavaScript surface (mirrors macos-tab-tearout-preview's pattern):
//
//   showPermissionPopover(promptId, sourceWindowHandle, payload, onResolve)
//     - promptId            unique per-prompt id (used by hide())
//     - sourceWindowHandle  Buffer from BrowserWindow.getNativeWindowHandle()
//     - payload             { host, kind, anchorRect: {x,y,w,h} }   // local view coords
//     - onResolve           (decision: 'allow' | 'not-now' | 'dismiss') => void
//   hidePermissionPopover(promptId): boolean
//     - programmatic dismissal (tab nav cancel, embedder-side cleanup)
//
// The bridge is a thin loader; all behavior lives in the .mm so we can
// guarantee the popover renders entirely on the main thread.

import { existsSync } from 'fs'
import { join } from 'path'

import { app } from 'electron'

import type {
  PermissionPopoverKind,
  PermissionPromptBrowserSurface,
} from '@shared/permissions/contracts'

type PopoverDecision = 'allow' | 'not-now' | 'dismiss'

type AnchorRect = {
  x: number
  y: number
  width: number
  height: number
}

export type PermissionPopoverPayload = {
  /** Display hostname (e.g. 'browserleaks.com'). Falls back to "This site". */
  host: string
  /** Catalog kind without the `permission-` prefix (e.g. 'geolocation'). */
  kind: PermissionPopoverKind
  /**
   * Anchor rect in the source view's local coordinate space (DOM coords:
   * origin top-left). The renderer computes this by taking the indicator
   * icon's getBoundingClientRect and reporting it directly — the native
   * side handles the y-flip when the source view isn't flipped.
  */
  anchorRect: AnchorRect
  browserSurface?: PermissionPromptBrowserSurface
}

type NativePermissionPopoverModule = {
  showPermissionPopover: (
    promptId: string,
    sourceWindowHandle: Buffer,
    payloadJson: string,
    onResolve: (decision: string) => void,
  ) => boolean
  hidePermissionPopover: (promptId: string) => boolean
}

export type NativePermissionPopoverBridge = {
  isAvailable: () => boolean
  showPermissionPopover: (
    promptId: string,
    sourceWindowHandle: Buffer,
    payload: PermissionPopoverPayload,
  ) => Promise<PopoverDecision>
  hidePermissionPopover: (promptId: string) => boolean
}

let cachedBridgeModule: NativePermissionPopoverModule | null | undefined

function getCandidatePaths(): string[] {
  const moduleRelativePath = join(
    'native',
    'macos-permission-popover',
    'build',
    'Release',
    'permission_popover_bridge.node',
  )

  const packagedCandidate = app?.isPackaged
    ? join(process.resourcesPath, moduleRelativePath)
    : null

  const appPath =
    typeof app?.getAppPath === 'function' ? app.getAppPath() : process.cwd()
  const devCandidate = join(appPath, moduleRelativePath)

  return [packagedCandidate, devCandidate].filter(
    (value): value is string => Boolean(value),
  )
}

function loadBridgeModule(): NativePermissionPopoverModule | null {
  if (process.platform !== 'darwin') {
    return null
  }
  if (cachedBridgeModule !== undefined) return cachedBridgeModule

  for (const candidatePath of getCandidatePaths()) {
    if (!existsSync(candidatePath)) {
      continue
    }
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      cachedBridgeModule = require(candidatePath) as NativePermissionPopoverModule
      return cachedBridgeModule
    } catch (error) {
      console.error(
        '[browser-shell] failed to load permission popover bridge',
        error,
      )
    }
  }

  cachedBridgeModule = null
  return cachedBridgeModule
}

export function getNativePermissionPopoverBridge(): NativePermissionPopoverBridge {
  const module = loadBridgeModule()
  return {
    isAvailable: () => Boolean(module),
    showPermissionPopover: async (promptId, sourceWindowHandle, payload) => {
      if (!module) return 'dismiss'
      return await new Promise<PopoverDecision>((resolve) => {
        let resolved = false
        const settle = (value: PopoverDecision) => {
          if (resolved) return
          resolved = true
          resolve(value)
        }
        const ok = module.showPermissionPopover(
          promptId,
          sourceWindowHandle,
          JSON.stringify(payload),
          (decision: string) => {
            if (decision === 'allow' || decision === 'not-now') {
              settle(decision)
            } else {
              settle('dismiss')
            }
          },
        )
        if (!ok) settle('dismiss')
      })
    },
    hidePermissionPopover: (promptId) => {
      const ok = Boolean(module?.hidePermissionPopover(promptId))
      return ok
    },
  }
}
