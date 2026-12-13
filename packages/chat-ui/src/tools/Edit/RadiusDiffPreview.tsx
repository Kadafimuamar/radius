import * as React from 'react'
import { parseDiffFromFile, type FileDiffMetadata } from '@pierre/diffs'
import { FileDiff as PierreFileDiff, PatchDiff } from '@pierre/diffs/react'

const RADIUS_DIFF_THEME = { dark: 'github-dark', light: 'github-light' } as const

const RADIUS_DIFF_HEADER_CSS = /* css */ `
[data-diffs-header] {
  display: none;
}

[data-code] {
  box-sizing: border-box;
  scrollbar-width: none;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}

[data-code]::-webkit-scrollbar {
  width: 0;
  height: 0;
}
`

const RADIUS_DIFF_STYLE = {
  '--diffs-font-family': "ui-monospace, 'SF Mono', SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', monospace",
  '--diffs-font-size': '12px',
  '--diffs-line-height': '22px',
  '--diffs-tab-size': '2',
  '--diffs-header-font-family': "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', 'Noto Sans', 'Liberation Sans', Arial, sans-serif",
  '--diffs-font-features': 'normal',
  '--diffs-min-number-column-width': '3ch',
  '--diffs-light': '#1A1C1F',
  '--diffs-light-bg': '#FFFFFF',
  '--diffs-dark': '#FFFFFF',
  '--diffs-dark-bg': '#181818',
  '--diffs-fg-number-override': 'light-dark(rgb(107, 114, 128), rgb(156, 163, 175))',
  '--diffs-addition-color-override': 'light-dark(#0EA54F, #5ECC71)',
  '--diffs-deletion-color-override': 'light-dark(#D93036, #FF6762)',
  '--diffs-modified-color-override': 'light-dark(#339CFF, #69B1FF)',
  '--diffs-bg-context-override': 'light-dark(#F7F7F8, color-mix(in lab, var(--diffs-bg) 92.5%, var(--diffs-mixer)))',
  '--diffs-bg-hover-override': 'light-dark(#F2F3F5, color-mix(in lab, var(--diffs-bg) 91%, var(--diffs-mixer)))',
  '--diffs-bg-addition-override': 'light-dark(#EAF7ED, color-mix(in lab, var(--diffs-bg) 80%, var(--diffs-addition-base)))',
  '--diffs-bg-addition-number-override': 'light-dark(#DFF1E5, color-mix(in lab, var(--diffs-bg) 85%, var(--diffs-addition-base)))',
  '--diffs-bg-addition-hover-override': 'light-dark(#DDF2E5, color-mix(in lab, var(--diffs-bg) 70%, var(--diffs-addition-base)))',
  '--diffs-bg-addition-emphasis-override': 'light-dark(rgba(14, 165, 79, 0.12), rgb(from var(--diffs-addition-base) r g b / 0.2))',
  '--diffs-bg-deletion-override': 'light-dark(#FBE9E8, color-mix(in lab, var(--diffs-bg) 80%, var(--diffs-deletion-base)))',
  '--diffs-bg-deletion-number-override': 'light-dark(#F7DAD8, color-mix(in lab, var(--diffs-bg) 85%, var(--diffs-deletion-base)))',
  '--diffs-bg-deletion-hover-override': 'light-dark(#F6D6D4, color-mix(in lab, var(--diffs-bg) 75%, var(--diffs-deletion-base)))',
  '--diffs-bg-deletion-emphasis-override': 'light-dark(rgba(217, 48, 54, 0.12), rgb(from var(--diffs-deletion-base) r g b / 0.2))',
  '--diffs-selection-color-override': 'light-dark(#339CFF, #69B1FF)',
  '--diffs-bg-selection-override': 'light-dark(rgba(51, 156, 255, 0.18), color-mix(in lab, var(--diffs-bg) 75%, var(--diffs-selection-base)))',
  '--diffs-bg-selection-number-override': 'light-dark(rgba(51, 156, 255, 0.32), color-mix(in lab, var(--diffs-bg) 60%, var(--diffs-selection-base)))',
  '--diffs-gap-inline': '8px',
  '--diffs-gap-block': '8px',
  display: 'block',
  minWidth: 0,
  fontWeight: 400,
  fontSynthesisWeight: 'none',
} as React.CSSProperties

type RadiusDiffThemeType = 'light' | 'dark'

const RADIUS_DIFF_OPTIONS = {
  diffStyle: 'unified',
  diffIndicators: 'bars',
  hunkSeparators: 'simple',
  expansionLineCount: 80,
  collapsedContextThreshold: 3,
  lineDiffType: 'word-alt',
  overflow: 'scroll',
  disableBackground: false,
  theme: RADIUS_DIFF_THEME,
  unsafeCSS: RADIUS_DIFF_HEADER_CSS,
} as const

function useRadiusDiffOptions(themeType: RadiusDiffThemeType) {
  return React.useMemo(
    () => ({
      ...RADIUS_DIFF_OPTIONS,
      themeType,
    }),
    [themeType],
  )
}

function createContentPreviewMetadata(
  fileName: string,
  oldContent: string,
  newContent: string,
): FileDiffMetadata | undefined {
  try {
    return parseDiffFromFile(
      { name: fileName, contents: oldContent },
      { name: fileName, contents: newContent },
      { context: 3 },
    )
  } catch {
    return undefined
  }
}

export default function RadiusDiffPreview({
  patch,
  fileName,
  oldContent,
  newContent,
  themeType,
}: {
  patch: string
  fileName?: string
  oldContent: string
  newContent: string
  themeType: RadiusDiffThemeType
}) {
  const options = useRadiusDiffOptions(themeType)
  const metadata = React.useMemo(
    () => fileName === undefined ? undefined : createContentPreviewMetadata(fileName, oldContent, newContent),
    [fileName, oldContent, newContent],
  )

  if (metadata) {
    return (
      <PierreFileDiff
        fileDiff={metadata}
        options={options}
        style={RADIUS_DIFF_STYLE}
        disableWorkerPool
      />
    )
  }
  if (!patch) return null

  return (
    <PatchDiff
      patch={patch}
      options={options}
      style={RADIUS_DIFF_STYLE}
      disableWorkerPool
    />
  )
}
