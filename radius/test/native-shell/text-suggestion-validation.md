# macOS Messages autofill regression

This suite runs the built Radius app against the exact Electron lane selected by
`make radius-electron-env`. Build that lane and Radius first. The recorded build
receipt and artifact hashes identify the binary tested; they do not rebuild it.
The test requires an isolated virtual display and an isolated Radius profile.

## Unattended geometry coverage

```sh
RADIUS_E2E_FILES=test/native-shell/text-suggestion-anchor-radius-e2e.test.mjs \
pnpm --dir radius test:macos-e2e
```

Checks 21 real-app cases: username, ordinary text and OTP fields; window moves,
scrolling, field reflow, sidebar collapse/restore, resizing, zoom and tab changes.
Several cases preserve focus so a stale cached field position cannot pass.
The native probe calls the actual AppKit text-input client and compares it with
independent page/window/DOM geometry. It also runs the production compatibility
helper's eight geometry cases and 16 JavaScript assertion tests.

`result.json` deliberately reports `messagesPopupTested: false`. Correct caret
geometry alone does not prove that Apple's separate popup uses those coordinates.

## Supervised real Messages coverage

```sh
RADIUS_TEXT_ANCHOR_LIVE_MESSAGES=1 \
RADIUS_TEXT_ANCHOR_EXPECTED_CODES=619384,726153,835274 \
pnpm --dir radius test:text-suggestions:e2e
```

Wait for `LIVE MESSAGES CHECK READY`. This mode omits the mock keychain and keeps
the app open for about ten minutes. Using Messages, send a fresh dummy code to
your own conversation, then focus a blank field on the local test page. Click
off and back onto the field if necessary. Click the actual “Fill code” popup.
Repeat with the other codes/fields, including a collapsed-sidebar layout. Avoid
concurrent keyboard/mouse input into this test app.

The suite does not send messages, inspect the Messages database, manufacture a
popup, or inject code values. `messages-validation.json` passes only when every
expected code follows an observed native popup inside the page, produces a new
trusted input event in the same field, and leaves the other inputs unchanged.
Visually verify the code displayed in each native popup before clicking it.
Writing `live-complete.json` in the printed evidence directory ends the live
phase early; missing expected fills still fail the test.

Optional `RADIUS_TEXT_ANCHOR_SCREENSHOTS=1` captures the owned window during
geometry checks, but such captures can omit system-owned popup windows. The
standalone `text-suggestion-display-capture.mm` helper can capture a display for
supervised inspection only with the user's permission: it may include unrelated
private content. Inspect every saved image and crop to the test window before
sharing. Do not label geometry-only screenshots as real Messages validation.

## Fix boundary

The Electron lane patches preserve the real `firstRectForCharacterRange` caret
contract and normalize the observed double-subtracted inset only at the system
OTP panel handoff. The latter uses a private macOS compatibility hook, excluded
from MAS builds and guarded by OS availability, runtime signature, responder
identity and exact geometry. Revalidate after OS updates; this is not a universal
popup-position override.
