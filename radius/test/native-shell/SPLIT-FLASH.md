# Split first-paint regression

From `radius/`, run the test through the macOS E2E runner on macOS with Screen
Recording permission:

```sh
RADIUS_E2E_FILES=test/native-shell/native-split-flash-electron.test.mjs \
pnpm test:macos-e2e
```

Prepare the checkout-pinned Electron lane with `make radius-electron-env` and
provide the temporary 100 Hz virtual display required by the test. Build the
local Electron fork and native shell addon before running it; the fix lives in
Electron's macOS WebContentsHolder. The test closes its own app afterward and
does not activate or modify an existing Radius instance.
The test-only native clock uses the Node headers recorded by the addon's build
(or `RADIUS_ELECTRON_NODE_HEADERS`).

With explicit permission to take focus, set `RADIUS_SPLIT_FLASH_ACTIVATE=1`.
Only the owned test window is activated. The prior app is restored on completion
if the user has not already switched focus elsewhere.

The test drives the production RendererTabSplitService and TabWorkspaceModel
through native tab transactions, AppKit pane geometry, and BrowserWindow
viewport attachment. It covers horizontal/vertical splits with restored and
new tabs in light/dark chrome. Synthetic pages keep colors and unsaved input
deterministic; this is not an external-site/network or full chat-app test.

ScreenCaptureKit records actual composited frames, not renderer screenshots.
An input-transparent native marker outside the page area keeps recording at
display cadence without making the guest generate additional frames.
The sampler checks the interior of both authoritative native viewport bounds
for a magenta host showing through. Gutters and rounded corners are excluded.
It also deliberately detaches the pages after the scenario: the detector must
then see magenta, proving it is sampling the right content. Insufficient frame
coverage fails rather than passing an unobserved transition.
Invalid captures are retained and retried at most twice; observed flashes and
failed calibration are never retried away.

Set `RADIUS_SPLIT_FLASH_RUN_DIR` to retain evidence at a chosen path. It contains
PNG frames, timestamps, native topology/geometry, and `result.json`. Use
`RADIUS_SPLIT_FLASH_CASE=down-restored-light` (or the analogous direction,
new/restored, dark/light combination) for a focused iteration. The unfiltered
command is the regression gate.

Current verification limitation: on this machine, both background and explicitly
focused capture runs have intermittent 50–110 ms delivery gaps. The fixed build
has shown no magenta exposure in those runs, but the strict gate deliberately
remains failing for insufficient coverage. Foreground activation and switching
to display-filtered capture did not resolve it. Do not report these runs as a
complete frame-by-frame visual pass.
