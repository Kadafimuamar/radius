import { loadNativeModule } from '@main/lib/native/load-native-module'
import type {
  BrowserShellChooserDialogRequest,
  BrowserShellChooserDialogResponse,
} from '@shared/choosers/contracts'

type NativeChooserDialogModule = {
  showChooserDialog: (
    promptId: string,
    sourceWindowHandle: Buffer,
    payloadJson: string,
    onResolve: (resultJson: string) => void,
  ) => boolean
  updateChooserDialog: (promptId: string, payloadJson: string) => boolean
  hideChooserDialog: (promptId: string) => boolean
}

export type NativeChooserDialogBridge = {
  isAvailable: () => boolean
  showChooserDialog: (
    promptId: string,
    sourceWindowHandle: Buffer,
    payload: BrowserShellChooserDialogRequest,
  ) => Promise<BrowserShellChooserDialogResponse> | 'show-failed'
  updateChooserDialog: (
    promptId: string,
    payload: BrowserShellChooserDialogRequest,
  ) => boolean
  hideChooserDialog: (promptId: string) => boolean
}

function normalizeChooserResult(resultJson: string): BrowserShellChooserDialogResponse {
  try {
    const parsed = JSON.parse(resultJson) as {
      action?: unknown
      deviceId?: unknown
      certIndex?: unknown
    }
    if (parsed.action === 'select-device' && typeof parsed.deviceId === 'string') {
      return { action: 'select-device', deviceId: parsed.deviceId }
    }
    if (parsed.action === 'select-certificate' && typeof parsed.certIndex === 'number') {
      return { action: 'select-certificate', certIndex: parsed.certIndex }
    }
    return { action: 'cancel' }
  } catch {
    return { action: 'cancel' }
  }
}

export function getNativeChooserDialogBridge(): NativeChooserDialogBridge {
  const module = loadNativeModule<NativeChooserDialogModule>(
    'macos-chooser-dialog',
    'chooser_dialog_bridge.node',
  )

  return {
    isAvailable: () => Boolean(module),
    showChooserDialog: (promptId, sourceWindowHandle, payload) => {
      if (!module) return 'show-failed'

      return new Promise<BrowserShellChooserDialogResponse>((resolve) => {
        let settled = false
        const settle = (response: BrowserShellChooserDialogResponse | 'show-failed') => {
          if (settled) return
          settled = true
          resolve(response)
        }

        const ok = module.showChooserDialog(
          promptId,
          sourceWindowHandle,
          JSON.stringify(payload),
          (resultJson: string) => {
            settle(normalizeChooserResult(resultJson))
          },
        )
        if (!ok) settle('show-failed')
      })
    },
    updateChooserDialog: (promptId, payload) => {
      const ok = Boolean(module?.updateChooserDialog(promptId, JSON.stringify(payload)))
      return ok
    },
    hideChooserDialog: (promptId) => {
      const ok = Boolean(module?.hideChooserDialog(promptId))
      return ok
    },
  }
}
