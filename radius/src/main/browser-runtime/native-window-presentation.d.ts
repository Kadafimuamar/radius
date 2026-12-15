import 'electron'

// Exact API added by the paired Electron fork change. Remove this declaration
// when the published fork dependency includes its generated declarations.
// This is not an optional capability: stable Space presentation requires it.
declare global {
  namespace Electron {
    interface WebContents {
      registerRestorableHost(maximumCheckpointBytes?: number): boolean
    }
    interface BrowserWindow {
      prepareBrowserWindowPresentation(source: BrowserWindow): Promise<boolean>
      cancelBrowserWindowPresentationPreparation(): void
    }
  }
}
