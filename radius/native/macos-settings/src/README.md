# macOS settings native bridge

`macos_settings_bridge.mm` is intentionally kept as the single node-gyp
translation unit for this addon. The implementation is split into focused
`.inc.mm` slices and imported from that entrypoint so existing static helpers,
Objective-C classes, and N-API callbacks keep the same linkage behavior while
the source is organized by responsibility.

Directory guide:

- `bridge/`: callback state, N-API argument/result glue, and addon exports.
- `common/`: snapshot parsing, asset lookup, color, image, and drawing helpers.
- `controllers/`: `PreferencesWindowController` lifecycle, rendering, actions,
  and modal ownership.
- `dialogs/`: browser import dialog state and subflows.
- `menus/`: profile and site menu helpers plus N-API menu surfaces.
- `ui/`: reusable AppKit views used by settings panes and dialogs.

Large UI assets stay outside the native translation unit. For example, the
settings Metal hero shader lives at `assets/settings/hero/metal_hero_shader.metal`
and is loaded through the common settings asset resolver so development and
packaged builds use the same resource path.

## NUX pointer ownership

- `RadiusNuxCanDragFromView` is the shared drag policy for standalone and
  browser-hosted onboarding. Only known passive containers can start a window
  drag; controls, editors, modal scrims and unknown custom views retain input.
  Check ancestors too: a decorative child inside a button is not a drag area.
- Shared action buttons own their full rectangle and decorative descendants.
  AppKit cell tracking owns press/release, drag-out cancellation and disabled
  behavior; do not synthesize a second action from a mouse-down handler.
- Auth field hosts own padding and focus, while the native field editor owns
  caret placement and selection. The password eye is a separate 44-point target.
- Do not animate only a live control's layer position/bounds: AppKit hit-tests
  its model frame. Commit interactive geometry immediately and animate passive
  copy/opacity with the shared interaction duration (respecting Reduced Motion).
- Preview layout must settle without rebuilding unchanged controls. Preserve
  identity between pointer-down and pointer-up, including inside scroll views.

`RADIUS_DEBUG_NUX_INPUT=1` traces native mouse routing and responder class names;
it does not record text, credentials, URLs or key events. For regression tests,
`radius/scripts/test-native-nux-settings.sh input` requires a leased display from
the virtual-display-lab wrapper. It dispatches real AppKit down/drag/up sequences
through a visible native onboarding host with a browser-like sibling. It checks
fields, actions, modal blocking, clipping, resize and stable preview identity in
light/dark mode. It stubs external actions and physical window movement; it is
not an Electron/Chromium compositor or inactive-app activation test.

## Settings UI library

`ui/settings_design_system.inc.mm` owns Radius's native settings presentation.
It reconstructs the layout observed in the installed reference app settings app; it does
not contain reference app source, icons, fonts, or other bundled assets.
`RadiusSettingsIconView` in `ui/settings_icons.inc.mm` uses the approved
**Radius · Miniatures** family from `prototypes/radius-icon-library`: original
Airbnb-inspired objects with warm materials and upright alignment. The SVG
masters live in `../artwork/miniatures/`; 24-point masters omit cast shadows,
while 56-point page illustrations retain depth. Both include light/dark variants.

Run `node radius/scripts/build-settings-icons.mjs` from the repository root to
regenerate the committed native artwork using Radius's existing Sharp dependency.
Three-times-resolution PNG data is embedded in the addon and decoded on demand
into cached, non-template NSImages. The packaged app and standalone stub need no
external paths or runtime SVG renderer. Selection never tints the artwork.
Increased Contrast and unknown plugin roles retain the system-symbol fallback.
The snapshot's SF Symbol names remain semantic hints for row-specific artwork.

- `RadiusSettingsSidebarView`: a 180-point sidebar with native search and table
  navigation, keyboard selection, and an empty-results message. Supply `items`
  containing `paneId`, `label`, `icon` (an SF Symbol name), `searchText`, and an
  optional `group` (adds 12 points between groups), then
  call `reloadItems`. Set `selectedPaneId` and call `synchronizeSelection` for
  navigation originating outside the sidebar. `onSelect` receives a pane ID.
- `RadiusSettingsPageView`: an opaque, adaptive, top-down page background.
- `RadiusSettingsGroup(frame, flipped)`: a rounded adaptive group. Use `YES`
  for top-down layouts, or `NO` for existing bottom-up AppKit renderers.
- `RadiusSettingsRowView`: a top-down accessibility group for each setting.
- `RadiusSettingsDividerView`: an inset divider that follows appearance.
- Shared metrics define page margins, group insets, radii and row heights.
  Group colors live in `common/drawing.inc.mm`; high contrast adds an outline.
- `ui/settings_navigation_controls.inc.mm` owns the 32-point search capsule,
  neutral sidebar selection, and inset capsule segments. These retain native
  AppKit editing, segment tracking, keyboard behavior and accessibility. Ordinary
  toggles use small native switches, measured with `sizeToFit` so their drawing
  and alignment agree with their frames.

Custom page/header drawing intersects invalidation rectangles with view bounds.
On current macOS, an unclipped dirty rectangle can extend outside a view and
paint over adjacent sidebar content even when its accessibility tree is intact.

For ordinary settings pages, use the existing `rows` snapshot contract and
`renderRowsPane:`. A `section-header` starts a group; rows support native
switches, popup menus, segmented controls, values and action buttons. Descriptions
wrap beneath their labels unless `showsDescription` is explicitly false. Actions
still use the existing payload bridge. Privacy supplies presentation-only
`enabled` values for controls that depend on content blocking.

The bridge keeps the names `toolbarItems` and `rebuildToolbar` for compatibility;
they now feed the sidebar. Account and generic panes use the group primitives;
specialized tab previews, provider setup, shortcut recording, and profile lists
retain their action contracts. Profiles and Agents use full-width lists with
detail navigation; Shortcuts use full-width groups with inline recorders.

`ui/settings_controls.inc.mm` provides action buttons, inset text fields,
multiline editors, radio choice rows, disclosures, notes, feature intros,
searchable/captioned/nested menus, arrowless content popovers, floating question
cards, and native form sheets. `settings_color_editor.inc.mm` provides a
procedural color-stop field, palette and texture sliders for library consumers.
Color and texture changes have separate callbacks; persistence belongs to the
consumer. It is demonstrated in the catalogue, not wired to profile colors.

Additional row presentation fields:

- `compact`, `leadingIcon`, `enabled`: density, Radius icon, availability.
- `kind: disclosure`: whole-row target using `actionPayload`.
- `kind: note`: wrapping secondary text.
- `kind: input` / `slider` / `editor`: `inputValue`; input `placeholder`;
  slider `minimum`/`maximum`. Changes emit the payload with `value` replaced.
- `kind: radio`: `selected`, caption and action payload.
- `buttonEnabled`, `prominent`: action-button presentation.
- Menu options accept `description`, `disabled`, `separatorBefore` and nested
  `children`. Filtering preserves the same native field editor.
- Switch rows can also carry `menuOptions` or `shortcutCommandId` and
  `shortcutDisplay` for compound controls.
- A row pane can set `introTitle` and `introDescription` for a feature intro.


### Validation

Run `pnpm test:settings:native` from `radius/` on macOS. It compiles the real
AppKit controller into a disposable test executable and checks navigation,
search, captions, row order, payload bindings, privacy dependencies, specialized
pane rendering and appearance. It never opens the user's profile or calls
settings callbacks. By default it uses the local Electron checkout's N-API
headers; set `RADIUS_NODE_HEADERS` to a directory containing `node_api.h` if
that checkout is elsewhere.

For an interactive fixture preview, run the same command with `--preview`
through the repository's `virtual-display-run` wrapper. The harness requires a
leased display and positions the window there before showing it. This preview
uses fixture values, not the running browser's preferences.

### Fast standalone settings development

From `radius/`, run:

```sh
pnpm dev:settings
pnpm dev:settings --pane privacy --theme dark
pnpm dev:settings:catalog
pnpm dev:settings --catalog --check
```

This opens **Radius Settings Stub**, a separate native app that compiles the
same `PreferencesWindowController` and UI slices as Radius. It needs macOS and
N-API headers (normally found in the local Electron source or Node installation),
but does not launch Electron, Vite, a backend, or sign-in services. The default
fixture is `../preview/fixture.json` relative to this document's directory.
Fixture asset paths beginning with `@assets/` resolve against `radius/assets/`.

The launcher watches the native `src/` and `preview/` directories. A successful
build reopens the preview and restores its page, search, theme, simulated
preferences and window position. Compiler errors leave the previous window open.
The build and session state live in a disposable temporary directory, separate
from the production addon. Closing the window or pressing Ctrl+C stops the watcher.

Theme, checkbox/switch, popup and segmented preference actions update only the
fixture. Profile creation/rename/deletion/default/color and shortcut recording,
reset and conflict-policy changes also replay locally across rebuilds. External
actions are logged in the terminal and never reach the real
browser. Use **Preview → Light / Dark / System** or **Reset Fixture (⌘R)** to
compare states. `--fixture /absolute/path.json` selects another snapshot;
`--no-watch` disables rebuilding; `--check` builds and validates every fixture
pane plus simulated appearance/privacy changes, then exits without showing a window.

For agent iteration, after the virtual-display skill's ColorSync dry run:

```sh
pnpm dev:settings:isolated
pnpm dev:settings:isolated --catalog
```

The isolated command leases the existing virtual-display runner, places the
window on that display before showing it, and avoids activating the app. The
lease lasts until the watcher exits. It uses the same fixture and watch workflow.

The window uses full-size content and a transparent, hidden titlebar. Sidebar
material reaches the top edge; `RadiusSettingsChromeHeight` reserves room for
native window buttons and a draggable top area without a separate title strip.

### Page organization

The shared `src/shared/settings/presentation.ts` arranges existing snapshot rows
into General, Appearance, Shortcuts, AI, Spaces, Profiles, Privacy, Extensions,
Developers, Account and About. The registry owns navigation labels and legacy
aliases (`tabs`/`layout` → Appearance). Preference keys and action payloads stay
the same. Appearance owns the theme picker; native appearance updates apply to
all panes without replacing the active control. The fixture follows this same
organization, and the catalogue adds Segments, Controls, Menus and Layouts.

### Material and scrolling ownership

`ui/settings_materials.inc.mm` isolates macOS 26 native glass, fallback
materials, and overlay scrollbar policy. `RadiusSettingsPageChromeView` is an
in-window material above the full-height page scroll view. The 52-point content
inset supplies initial clearance while allowing scrolled content underneath.
Do not reintroduce a second titlebar or a legacy scrollbar gutter.

`RadiusSettingsPopUpButton` owns its menu editor, fixed anchoring side, previous
responder, and parent observers. Chooser search deliberately differs from
sidebar search. `RadiusSettingsPopover` shares screen-edge clamping and supports
reanchoring and content-size updates. Route history includes space/profile/agent IDs
and scroll positions; use `visitSettingsRoute:` for user detail navigation rather
than setting detail booleans directly. The standalone stub persists these routes
through rebuilds. Numeric rows support `stepper` and `slider`, with `minimum`,
`maximum`, `step`, `valueSuffix`, and `valuePrecision` presentation fields.

Settings reserves ⌘[ / ⌘] for Back / Forward through a controller-owned local
key monitor, before Electron's browser menu handles key equivalents. It scopes
events to the settings window and its child panels, preserves shortcut recorder
ownership, commits focused inline edits, and closes transient choosers on route
changes. History boundaries and blocking dialogs consume the chords without
navigating the background browser. Command-arrow text editing stays native.
The monitor is installed once per controller and removed on deallocation; it
continues to work when the persistent settings controller is closed and reopened.

### Spaces, Profiles and Shortcuts details

Spaces is a separate section backed by `SpaceRegistry`. It uses the shared intro,
44-point disclosure rows, grouped Name/Look/Sign-ins controls, and a full-page
Add Space draft. The profile chooser appears only during creation; the detail
page links to the associated Profile. Rename and palette edits preserve the
Space ID, profile partition and tab sessions. Open Space uses the existing
window/session owner. The stub simulates create/edit and includes two Spaces
sharing one Profile. Run `pnpm dev:settings --pane spaces` for quick iteration.
Draft name/profile/color survive Back/Forward and live rebuilds; Cancel removes
the draft from forward history. Names must contain 1–80 trimmed characters.


Profiles uses full-page drafts and an inline identity editor, followed by Look,
sign-in information and profile-specific settings. The draft is discarded on
Cancel, with no backend mutation. Rename menu actions focus the inline field.
The creation payload still accepts only a name and optional source-window ID.

Shortcuts adopts Rex's measured 39-point rows and 160×24 filled recorders. A plain
28-point filter stays in a 104-point top area while results scroll below it.
The editor survives filtering; glyph and modifier searches match exact chords.
Context/accessibility actions retain Radius conflict policies and clear/reset,
and Reset All opens the shared confirmation card. See the audit for reference
evidence and the Rex interactions that remain unverified.

Small menus and content popovers share `RadiusSettingsPopupSurface`: native
behind-window Menu material, a single adaptive hairline and 12-point corners.
Choices use 6-point insets, 28-point rows and a 176-point minimum width. The
selected checkmark is independent of the sole pointer/keyboard highlight;
hover updates the keyboard target and disabled choices never become active.

### Segmented selection motion

`RadiusSettingsSegmentedControl` keeps its selected lens in a native glass
backdrop below the cell labels. The lens translates at a constant width over
`RadiusSettingsSelectionDuration` (200 ms), an explicit exception to the usual
80 ms interaction token based on the captured reference app selector. Its cubic timing
curve is fitted to observed positions; it is not recovered SwiftUI source.
Target/action dispatch remains immediate, with native cell tracking, keyboard
selection and accessibility. Rapid changes start at the visible position.
Backing-layer positions are converted relative to the view's model geometry;
AppKit can flatten the row into a differently positioned ancestor layer.

Theme-only Appearance snapshots retain the existing control and rows. When a
structural change requires a rebuild, motion restoration preserves the original
start time, origin and easing phase rather than restarting the remaining travel.
Initial layout, Reduced Motion, hidden controls and removal settle or clear
animations. The fixture host uses the production snapshot update path.

### Space Look and identity

`RadiusSettingsColorEditor` is the shared 288-point Look editor. Its color
points, palette sets, appearance, Glass/transparency, grain, Shift with tabs,
and site tint emit validated `SpaceLook` data. The Drawings section is no longer shown. Preview actions
update native browser paint without disk writes; release and discrete selection
commit through `applySpaceSettingsAction`. Closing clears transient preview.
Keep the editor mounted across snapshot refreshes and rebind its anchor. Child
menus belong to the same popup window tree, so More → Reset preserves it.

`RadiusSettingsSpaceIconPicker` uses system emoji and SF Symbols with search,
categories and a remembered selection. A native `NSCollectionView` virtualizes
the eight-column grid: it requests viewport items and dequeues reusable cells,
while AppKit owns its offscreen reuse cache. The immutable emoji catalogue is
initialized once; filtering retains references to its rows and keeps the scroll
view and document alive. Rebinding clears old glyphs, images, hover state and
identities. Arrow navigation remains native; Return/Space activates the selected
item. The selected identity is persisted and shown in settings and the Space strip. `RadiusSettingsSpaceList`
supports native drag sessions, a destination indicator and 80 ms row reflow,
plus accessible Move Up/Down actions. The registry validates the entire ID list
before an atomic reorder. Saved order drives the strip and numbered shortcuts;
keycaps use the user's effective bindings, including disabled shortcuts.

The standalone preview replays actions with stable Space IDs, preserving edits
and reorder across rebuilds. For native end-to-end checks, run
`test/profiles/space-look-electron.test.mjs` through the virtual-display skill
with `RADIUS_ELECTRON_EXEC_PATH` pinned to the resolved executable and
`RADIUS_NODE_HEADERS` pointing to its Node headers. The test uses isolated data,
production AppKit controls and the actual native browser bridge.

### Sync

`render_sync.inc.mm` presents Sync as its own sidebar page. The centered setup
screen leads to the existing Radius sign-in and recovery-file enrollment actions.
Configured devices have a status/Sync Now row, What Syncs, Synced Profiles, remote
tabs, device overflow menus, recovery export/import, and local turn-off/resume.
Detail routes participate in settings Back/Forward history. The snapshot contains
presentation flags and action rows only; root/device secrets never enter AppKit.

Use `pnpm dev:settings --pane sync --sync-state off` to iterate. Other preview
states are `signed-out`, `on`, `paused`, `revoked`, and `error`; add `--theme dark`
for dark appearance. Preview enrollment, categories, profile linking, turn-off,
and removal only change fixture state, without accounts, recovery files, or HTTP.

The current service syncs profile preferences, bookmarks (when the Electron
`Session.syncBookmarks` API exists), and remote tab lists. It does not sync
Spaces, chats, history, passwords, or website sessions. Missing bookmark support
is shown next to the disabled switch; an already-enabled switch remains available
to turn that category off after an engine downgrade.
