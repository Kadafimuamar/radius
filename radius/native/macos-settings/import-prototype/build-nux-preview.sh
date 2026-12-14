#!/bin/bash
# Compile the existing Radius import/sidebar preview as an embeddable dylib.
# No standalone application, server, browser engine, or window is launched.
set -euo pipefail
prototype_root="$(cd "$(dirname "$0")" && pwd)"
settings_root="$(cd "$prototype_root/.." && pwd)"
browser_sources="$settings_root/../macos-native-browser-shell/src/swift/Sources/RadiusNativeTabs"
pane_sources="$settings_root/../pane-kit/Sources/RadiusPaneKit"
output_root="${1:-$settings_root/build/Release}"
architecture="${2:-${RELEASE_KIT_ARCH:-${npm_config_arch:-$(uname -m)}}}"
case "$architecture" in arm64|aarch64) architecture=arm64 ;; x64|x86_64|amd64) architecture=x86_64 ;; *) echo "Unsupported macOS architecture: $architecture" >&2; exit 1 ;; esac
if [[ "$(uname -s)" != Darwin ]]; then echo 'NUX native preview requires macOS.' >&2; exit 1; fi
mkdir -p "$output_root"
output_root="$(cd "$output_root" && pwd)"
build_root="$(mktemp -d "${TMPDIR:-/tmp}/radius-nux-preview.XXXXXX")"
trap 'rm -rf "$build_root"' EXIT
staging_bundle="$build_root/RadiusNuxPreviewResources.bundle"
python3 "$prototype_root/prepare-resources.py" "$staging_bundle"
cp "$settings_root/../../../packages/brand/src/assets/logos/logomark-solid.png" \
  "$staging_bundle/Contents/Resources/AuthLogomark.png"
node "$prototype_root/build-nux-terminal.mjs" "$staging_bundle/Contents/Resources/TerminalPreview.html"
node "$prototype_root/build-nux-chat.mjs" "$staging_bundle/Contents/Resources/ChatPreview.html"
# Use the same themed glyph as a conversation tab in the live browser.
(
  cd "$settings_root/../.."
  node --import tsx --input-type=module - "$staging_bundle/Contents/Resources" <<'JS'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getChatPageConversationFaviconDataUri } from './src/renderer/features/tabs/lib/chat-page-favicon.ts'
for (const theme of ['light', 'dark']) {
  writeFileSync(join(process.argv[2], `ChatFavicon-${theme}.txt`), getChatPageConversationFaviconDataUri(theme))
}
JS
)
# Captured system chooser artwork is supplied by the isolated fixture capture,
# not synthesized or fetched. Keep incomplete local builds diagnosable.
for appearance in light dark; do
  asset="$settings_root/../../assets/settings/nux/project-folder-picker-$appearance.png"
  if [[ -f "$asset" ]]; then
    cp "$asset" "$staging_bundle/Contents/Resources/"
  else
    echo "Folder chooser artwork not yet available: $asset" >&2
  fi
done
licenses="$settings_root/../../../packages/ghostty-terminal/vendor"
mkdir -p "$staging_bundle/Contents/Resources/Licenses"
cp "$licenses/GHOSTTY-LICENSE" "$staging_bundle/Contents/Resources/Licenses/GHOSTTY-LICENSE"
cp "$licenses/ghostty-web/LICENSE" "$staging_bundle/Contents/Resources/Licenses/GHOSTTY-WEB-LICENSE"
python3 "$prototype_root/prepare-nux-picker.py" "$build_root/BrowserPickerHost.generated.swift"
# The shared extractor prepares an app-shaped resource bundle. Correct only
# its bundle metadata here; all extracted source and artwork remain unchanged.
/usr/libexec/PlistBuddy -c 'Set :CFBundleIdentifier com.radius.nux-preview-resources' "$staging_bundle/Contents/Info.plist"
/usr/libexec/PlistBuddy -c 'Set :CFBundleName Radius NUX Preview Resources' "$staging_bundle/Contents/Info.plist"
/usr/libexec/PlistBuddy -c 'Set :CFBundlePackageType BNDL' "$staging_bundle/Contents/Info.plist"
/usr/libexec/PlistBuddy -c 'Delete :CFBundleExecutable' "$staging_bundle/Contents/Info.plist"
/usr/libexec/PlistBuddy -c 'Set :LSMinimumSystemVersion 13.0' "$staging_bundle/Contents/Info.plist"

# The shared tab style imports PaneKit's timing contract. Compile its actual
# value/motion sources, without the AppKit PaneHostView: the preview must not
# register a second copy of that native class beside the browser shell.
# Link statically so the preview gains no unbundled runtime dylib dependency.
xcrun swiftc -swift-version 6 -parse-as-library -whole-module-optimization \
  -emit-object -emit-module -module-name RadiusPaneKit \
  -emit-module-path "$build_root/RadiusPaneKit.swiftmodule" \
  -target "$architecture-apple-macosx13.0" -module-cache-path "$build_root/module-cache" \
  "$pane_sources/PaneLayout.swift" "$pane_sources/PaneGeometry.swift" \
  "$pane_sources/PaneDragSession.swift" "$pane_sources/PaneMotion.swift" \
  -o "$build_root/RadiusPaneKit.o"

xcrun swiftc -swift-version 5 -parse-as-library -emit-library -module-name RadiusNuxPreview \
  -target "$architecture-apple-macosx13.0" \
  -module-cache-path "$build_root/module-cache" \
  -I "$build_root" "$build_root/RadiusPaneKit.o" \
  -framework AppKit -framework SwiftUI \
  "$browser_sources/RadiusTabStyle.swift" "$browser_sources/RadiusTabChromeLayout.swift" \
  "$browser_sources/RadiusNativeSpaces.swift" "$browser_sources/RadiusNativeTooltip.swift" \
  "$browser_sources/RadiusNativeTabChromeGlyphs.generated.swift" \
  "$browser_sources/RadiusNativeChatIndicatorsView.swift" \
  "$browser_sources/RadiusNativeTextRendering.swift" "$browser_sources/RadiusNativeTabPrimitives.swift" \
  "$browser_sources/RadiusNativeGlassEffectView.swift" "$browser_sources/RadiusNativeTabSelectionSurface.swift" \
  "$browser_sources/RadiusNativeBlankPageArtwork.swift" "$build_root/BrowserBlankPage.generated.swift" \
  "$build_root/BrowserGroups.generated.swift" "$build_root/BrowserNavigation.generated.swift" \
  "$browser_sources/RadiusNativeGroupHeaderChrome.swift" "$browser_sources/RadiusNativeGroupHeaderView.swift" \
  "$browser_sources/RadiusNativeGroupNameSkeletonView.swift" \
  "$browser_sources/RadiusNativeGroupFaviconRasterizer.swift" "$browser_sources/RadiusNativeTabChromeButton.swift" \
  "$browser_sources/RadiusNativeProjectFolderIcon.swift" "$browser_sources/RadiusNativeProjectFolderArtwork.generated.swift" \
  "$browser_sources/RadiusNativeSpaceLook.swift" "$build_root/BrowserPickerHost.generated.swift" \
  "$browser_sources/RadiusNativeSpaceDotColor.swift" \
  "$browser_sources/RadiusNativePaneHeaderAppearance.swift" \
  "$browser_sources/RadiusNativePaneFavicon.swift" \
  "$build_root/BrowserBackdropTheme.generated.swift" "$browser_sources/RadiusNativeSpaceBackdropPresentation.swift" \
  "$browser_sources/RadiusNativeInlineTabTitle.swift" "$browser_sources/RadiusNativeTabAudioButton.swift" \
  "$browser_sources/RadiusNativeTabFaviconView.swift" \
  "$browser_sources/RadiusNativeFaviconLoadingMotion.swift" \
  "$browser_sources/RadiusNativeSplitTitleHeader.swift" "$browser_sources/RadiusNativeSplitTitleLabel.swift" \
  "$browser_sources/RadiusRowAnimationClock.swift" \
  "$browser_sources/RadiusNativeOmniboxEditor.swift" "$browser_sources/RadiusNativeOmniboxSession.swift" \
  "$browser_sources/RadiusNativeOmniboxBehavior.swift" "$browser_sources/RadiusNativeOmniboxRowPresentation.swift" \
  "$browser_sources/RadiusNativeOmniboxPanelChrome.swift" "$browser_sources/RadiusNativeOmniboxPanelPaintView.swift" \
  "$browser_sources/RadiusNativeOmniboxGlowView.swift" "$browser_sources/RadiusNativeOmniboxSelectionHighlight.swift" \
  "$browser_sources/RadiusNativeOmniboxSubmitButton.swift" "$browser_sources/RadiusNativeOmniboxActionsBadge.swift" \
  "$browser_sources/RadiusNativeOmniboxShortcutLabel.swift" "$browser_sources/RadiusNativeOmniboxFooterView.swift" \
  "$browser_sources/RadiusNativeOmniboxTerminalGlyph.swift" "$browser_sources/RadiusNativeSidebarActionButton.swift" \
  "$browser_sources/RadiusNativeActionColor.swift" "$browser_sources/RadiusNativeActionIcons.swift" \
  "$browser_sources/RadiusNativeActionIconOptics.swift" "$browser_sources/RadiusNativeFileIcon.swift" \
  "$browser_sources/RadiusNativeFileIconCatalog.generated.swift" \
  "$prototype_root/RadiusSidebarImportPreview.swift" "$prototype_root/RadiusNuxKeychainPrompt.swift" \
  "$prototype_root/RadiusNuxFolderAccessPrompt.swift" \
  "$prototype_root/ImportModel.swift" "$prototype_root/SettingsStyle.swift" \
  "$build_root/SettingsTokens.generated.swift" "$prototype_root/RadiusNuxPrototypeBridge.swift" \
  "$prototype_root/RadiusNuxTutorialGlassView.swift" \
  -Xlinker -install_name -Xlinker '@rpath/libradius-nux-preview.dylib' \
  -o "$build_root/libradius-nux-preview.dylib"
codesign --force --sign - "$build_root/libradius-nux-preview.dylib" >/dev/null
ditto "$staging_bundle" "$output_root/RadiusNuxPreviewResources.bundle"
mv "$build_root/libradius-nux-preview.dylib" "$output_root/libradius-nux-preview.dylib"
echo "Built existing Radius sidebar/blank-page preview: $output_root/libradius-nux-preview.dylib"
