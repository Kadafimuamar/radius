# Browser performance follow-up — implementation checkpoint

## Current test base — December 16, 2026

Radius #456 now integrates `main` at
`4bfa320b194c9bcceee356dc360f2548325e9c01` (0.1.109-nightly.30), including
the merged streaming-reducer, workspace-file-search, chat rendering and instant
native tab-selection improvements. The Antigravity merge preserves initial
packet ordering and the latest handler rebinding; its deterministic test and
the updated settings harness pass. Unmerged chat-stack PRs are not included.

Electron #282 merged into `stable` at
`94edb8a1338472aecf323711db83bcd5d238fcd1`; this includes #283's resource-budget
work. #284 integrates that stable commit and targets `stable` directly. Its
Greptile callback-retention fix is therefore included in the next test source.

Revalidation on the merged source: 243 Radius streaming/Antigravity/navigation
tests, 27 settings tests, 219 shared chat-core/markdown tests, and 61 chat-UI
tests pass. Targeted conflict-file ESLint passes. Direct native XCTest exits 0
with 58 passes and three display-dependent skips. The full `pnpm build:app`
production-resource build passes at `34a8c0bf35adecc0b376abbdc82fd836fb4c491e`.
See `current-main-build-qualification.json` for artifact identities and limits.
Fresh exact-fork packaging/runtime and full combined-profile acceptance remain
separate gates.

All receipts and timings below remain tied to their original commits. In
particular, the packaged Radius `9b382834` / Electron `a338f373` runs and the
locally patched header-snapshot app do **not** validate this new source pair.
Future comparisons must rebuild from the merged commits, record fresh artifact
hashes, and compare the updated baseline and candidate under the same workload.
Do not reuse old benchmark numbers as evidence for current-main chat behavior.

For the current requirement-by-requirement status, see
`browser-performance-acceptance-audit.json`. The sections below are historical
checkpoints: their source identities and limitations remain applicable, but
statements that a later-implemented mechanism is still pending are not current
release status. Historical stack descriptions below predate #282's stable merge.

This is part of the five-workstream performance effort, not its completion report.
The remaining work and runtime gates must not be inferred from passing unit tests.

## Video evidence — scoped warm-tab correctness demo

https://github.com/user-attachments/assets/6a16dfaf-89f6-405e-b51d-893e27b0c656

Production app source `249c134d` on exact fork `062ddeaf`: outgoing page →
correctly seeded chat controls → naturally focused typed text. Reviewed actual
ScreenCaptureKit samples, encoded at original timestamps: 1.261 s, 550×380,
40 delivered frames. This is one 96-GiB host correctness run, not a slow-machine
before/after performance comparison. The fixture separately checks exactly one
cold fallback; that step is not shown in this short clip. See
`native-shell-row-cache-qualification.json` for source/build and evidence hashes.

## Current implementation checkpoint

The main-owned native-shell boundary now reuses sanitized, recursively frozen
tab rows. A 500-tab selection preserves 498 output row identities instead of
reallocating every title/icon/indicator record before the delta writer. Mutable
inputs, shallow-frozen children, getters, custom prototypes and coercible values
stay on the ordinary validation path; renderer IPC retains fresh ownership.
Active flags still derive from the current authoritative active ID, and native
rejection keeps the last accepted delta base. Weak keys do not retain closed
tabs or old revisions. This removes repeated row allocation/normalization, not
the remaining order/layout scans, so it is not an end-to-end O(changes) claim.
Five focused cache cases and the actual shell-boundary integration pass. The
broad native-shell suite passes 1,664 tests with one existing skip; targeted
ESLint passes. Node typechecking against `9feefdca` remains 140 baseline/140
candidate diagnostics, zero added. The complete production build and isolated
warm-tab runtime fixture also pass after this source change; the receipt and
scoped clip above do not replace the remaining full-product performance gates.

Native prewarm follow-up: the app now marks only its pristine warm-newtab
surface disposable and consumes `getBrowserPrewarmBudget()` plus the coalesced
native admission event. It stops optional refill when denied, resumes when
notified, and preserves presentation/burst holds and prepared-page validity.
No app-side RAM polling, victim selection or duplicate ownership model is added.
This requires draft sandbox-technologies/electron#284, stacked on
sandbox-technologies/electron#283 and sandbox-technologies/electron#282, and must not ship against
the older fork. All 74 focused warm/seed/boot contracts and targeted lint pass.
The exact native Preview builds for both Mac architectures. Its ARM64 runtime
passes four prewarm scenarios, seven detached-surface regressions and both
Radius consumers on 2-CPU/4-GiB hardware. Full-product first-frame qualification
is still pending; native receipts are in Electron #284.
After correcting the new event's declaration boundary, identical-dependency
node typechecking against `dcedd0b8` reports 140 baseline and 140 candidate
diagnostics, zero added. The full typecheck is not green.
The complete production `build:app` pipeline also passes for this integration;
`native-prewarm-app-build-qualification.json` pins the output tree. Build success
does not substitute for product runtime/frame evidence.
The production-built app now also passes an isolated warm-tab fixture on the
exact new fork with the entire host document held unloaded. The fixture requires
native quota participation and natural focus (no test-side focus repair), one
promotion, preserved seed/model/effort, actual captured replacement pixels and
typed input. Injected rejection produces exactly one cold fallback. The first
short capture proved behavior but stopped before new-page pixels appeared; it
is retained as incomplete evidence. The corrected post-roll was reviewed.
See `native-prewarm-product-qualification.json`. This host-side single run is
not the constrained-machine percentile/RSS matrix or before/after video gate.

Structural journal follow-up: the real Radius consumer fixture now requires
create/close/reorder to arrive as coherent sparse deltas and preserve untouched
record identity through the session/AppKit projection. It depends on Electron
source `7567ffa02e3f7ba8fe7d348da13915e3ec0e9fdc`. That exact ARM64 Preview now
passes the extended consumer and 33 native tests in the 2-CPU/4-GiB VM. See
`native-structural-observation-qualification.json`. This is not full-product
frame/typing/RSS qualification. Earlier receipts below remain scoped to their
recorded input and artifact hashes.

The same structural binary subsequently passed 248 native regressions, both
Radius consumers and the real Node/Objective-C++/Swift shell bridge in the
constrained VM. See `native-structural-observation-broad-qualification.json`.
This does not qualify full-product latency or native dialog cleanup (the
optional test addon was unavailable).

The focused warm-surface, native promotion, boot-shell and presentation-seed
checks now pass 70/70 with the exact Electron source explicitly supplied.
One formerly skipped source contract still expected the old untyped gin
`SetMethod` syntax; it now verifies the exact templated promotion binding.
The initial command omitted `tsconfig.test.json` and failed alias resolution;
the corrected invocation passes with no skips. These are unit/source contracts,
not first-frame latency or process-wide prewarm-budget qualification.

## Current checkpoint: consume the fork-owned store

Supersedes the earlier application-journal ownership described below. Electron
now supplies `BrowserWindow.createBrowserTabStore()`; the Radius driver requires
it explicitly. Cursor validation, atomic recovery, changed-record comparison,
deep ownership/freezing and observer-token suppression are no longer application
responsibilities. Radius adopts owned model identities and forwards contiguous
change envelopes, or an already-owned full snapshot on a delivery gap. It keeps
authorization, capabilities and product delivery revisions. Non-Electron test
drivers may still provide snapshots; there is no old-fork production fallback.

The native-shell suite passes 1,661 tests with one skipped. Former journal unit
tests moved to the fork; application tests now prohibit duplicate cloning and
cover store delegation, delivery gaps, errors, close and reentrancy. The package
typecheck and focused ESLint pass. Full node comparison against `a334f159` remains
140 baseline/140 candidate/zero added diagnostics. The generated fork API and
type smoke pass. Exact fork source `c8b1208c` built for both Mac architectures.
Its hash-verified ARM64 Preview passed 28 native tests and the real Radius
store/session/AppKit-projection consumer in a 2-CPU/4-GiB Tart VM. Twenty warm
selections each delivered two changed records; unchanged echoes caused no reads.
See `fork-owned-tab-store-qualification.json`. The broader run passed 246 native
tests plus real Radius consumers and the native shell bridge; see
`fork-owned-tab-store-broad-qualification.json`.

The subsequent Space-focus update requires `focusActiveBrowserTabViewport()`.
Radius no longer fetches active identity and metadata to resolve a native focus
target. Four delegation/error tests pass; the configured broad native-shell
suite passes 1,654 tests with one skipped. A first invocation omitted the test
tsconfig and failed path-alias resolution; the corrected run uses
`tsx --tsconfig tsconfig.test.json`. Node checking retains the same 107 top-level
TypeScript errors as the preceding store-source check (the only text difference
is union-member ordering), with none added in this change. The new native
primitive's exact source `b53a39f276` now passes three focus tests and 28 native
performance contracts in the 2-CPU/4-GiB VM, along with the Radius consumers.
See `native-active-pane-focus-qualification.json`; its retry waits for document
readiness before comparing focus invariants. The full app build for `e66eea98`
also passes; its separate receipt is `native-active-focus-app-build-qualification.json`.
These are not full-product frame, typing or memory-pressure acceptance.

The preceding favicon work is also retained: native journal upserts limit page
reconciliation to changed records, and the owned read-only image facade supplies
a revision so unrelated selection no longer scans/copies every cached image.
This does not impose a memory budget. The earlier shortcut fixture failure is
repaired; its tests now exercise native split routing and stale-target guards.

Native presentation transactions, safe resource budgets, bounded prewarming,
remaining full layout work and complete frame/typing/memory qualification remain
open. This is not a release-ready or end-to-end speedup claim.

## Space-switch critical path

- Ported the existing deferred runtime-persistence work into the clean branch.
  Selection updates memory immediately and queues atomic latest-wins saves.
  An obsolete asynchronous preparation cannot overwrite a newer explicit edit.
  Failed saves remain retryable. Normal quit and update restart flush pending saves.
- Profile-selection changes reuse the installed application and Dock menus.
  A rebuild-time index lets selection touch only the previous and next profile
  entries. Menu actions consult the current selection, not the profile captured
  at installation. Actual profile/configuration changes still rebuild menus.
- No animation timing, input delay, or native tab authority changed.

## Bounded initial Space preparation

Ordinary first-show and incoming-link/chat delivery now await only the target
Space page. Idle preparation creates at most its two adjacent catalog pages,
instead of instantiating every catalog entry. The native sidebar already obtains
its complete catalog independently and can request a cold neighbour on demand.
An explicit full-catalog preparation API remains available for bulk diagnostics.

A regression with 105 catalog entries previously instantiated all 105 during
the first idle pass; it now creates the selected Space and its sole neighbour.
This proves construction cardinality in the controller, not an RSS or paint-time
claim. Eviction/resource budgets for previously visited or protected runtimes
are still pending; this checkpoint does not impose a global live-Space limit.

## Incremental native shell transport

The main-owned, last-accepted state now supplies the base for revisioned native
shell deltas. Selection/metadata sends only changed fields and rows. Structural
changes send the new native order and changed/new rows, not every retained row.
Swift reuses unchanged decoded values and checks identity, revision, row indexes,
duplicate entries and the supported field set before applying anything.

A rejected cursor recovers with exactly one full snapshot. Rejected recovery
does not advance the owner's base. Optional field removal explicitly resets to
the full decoder's defaults. A required versioned addon entry point and Swift
symbol prevent an old full-only decoder from treating a delta as empty state.
Initial snapshots and same-revision catalog refreshes remain full updates.

This reduces wire serialization and decoding, but it is **not an end-to-end
O(changes) claim**: diff discovery/sanitization still scans rows, Swift array
replacement can copy retained storage, and the existing AppKit update/layout
path still runs. The native observation journal and targeted native layout
remain part of the full effort.

### Delta validation

- Six transport tests and six production bridge tests pass, including fallback,
  missing optional fields, structural edits and stale-addon rejection.
- Twelve Swift protocol/decoder tests pass. The full-field fixture and each
  optional reset are compared with normal full-snapshot decoding.
- Broad native-shell TypeScript suite: **1,642 passed, 1 skipped, 1 existing
  failure** in the unchanged managed/non-terminal Action-shortcut fixture.
  That fixture returns no synchronized model; this is not a green full suite.
- Focused ESLint, native changed-line lint and all native addon builds pass.
  Node typecheck remains **140 baseline/140 candidate/zero added diagnostics**
  against `d3ea794bbace6b98dac29fa76b14079430907666`.
- A synthetic 500-tab selection payload is under 1% of the full snapshot when
  background titles/icons are large. This is a payload assertion, not a
  measured visible-frame or memory speedup.
- The real Node → Objective-C++ → Swift path passed in a **2-CPU/4-GiB Tart
  guest** against exact fork Preview source
  `52cdaca85e6587f8a90ee82e5789950a5e321e46`
  (`45.7.0-sandbox.2.0.62`, Chromium 156). Selection, insertion, removal,
  stale-cursor rejection, one-full-snapshot recovery, return to deltas and
  destroyed-shell rejection passed. The fixture never uses global input.
  This is an attached native-shell protocol test, not full Radius first-paint
  qualification. Build/test hashes are in `native-shell-delta-qualification.json`.

## Validation at this checkpoint

### Native observation journal consumer

The Electron driver now requires `getBrowserTabObservation`. The main-owned
session reads changed native records using an opaque cursor, clones/freezes
only changed metadata, and preserves untouched row, order, group and layout
identities. Command completion still performs an immediate authoritative read;
the optimization does not predict selection or delay input.

Unknown cursors, malformed deltas, foreign/duplicate rows and unsupported
structural payloads request one full snapshot. Failed recovery or cloning does
not advance the committed cursor. Empty/equal deltas advance it without a UI
publication. Non-Electron snapshot drivers remain supported; an Electron fork
missing the new API fails explicitly.

This requires the new native journal at Electron source
`319a78b9113a9a67fc63ee6985a85c0867de5011`, requested as artifact-only Preview
`candidate_eQOiYKLB8MH0khBMylHbcKAP`. That build succeeded for both Mac
architectures. The dedicated VM fixture compares the real Radius
consumer against independent native snapshots, checks warm selection/metadata
delta cardinality, unchanged notification echoes and structural recovery.
It passed on the hash-verified ARM64 artifact in the 2-CPU/4-GiB VM, alongside
all 24 focused native tests. Twenty warm selections each returned only two tab
records; metadata returned one, and unchanged echoes caused no reads.
`native-observation-journal-qualification.json` preserves exact identities and
outcomes. This is not a full application frame-time or native-paint result.

- Journal/driver focused tests: 50 passed.
- Broad native-shell suite: 1,659 passed, 1 skipped, the same 1 existing
  managed/non-terminal Action-shortcut fixture failure.
- Browser-runtime package typecheck and focused ESLint pass. Full node
  typecheck: 140 baseline/140 candidate/zero added diagnostics versus
  `df14c3e2348fbf41e255db6cecc88e4dc59d9663`.
- The public state array still copies references when changed records arrive;
  full layout replacement, structural recovery, AppKit projection/diff and
  targeted native layout remain work. This is not end-to-end O(changes).

- Profile, application-menu, quit and restart suites: **1,025 passed, 2 skipped**.
  The skipped checks are not claimed as exercised runtime behavior.
- Regression tests cover no synchronous selection save, latest-wins races,
  explicit edits superseding queued writes, write failure/retry, UTF-8 atomic
  flush, immediate in-memory selection, separate user-data roots, quit/restart
  integration, current-profile menu actions, and no menu-tree walk on selection.
- Focused ESLint and the browser-runtime package typecheck pass.
- Full node TypeScript diagnostic comparison against source
  `669ff12de6965fcbbdc6c0d0db00eacad3aaec51`, using identical installed dependencies:
  **140 baseline diagnostics, 140 candidate diagnostics, zero added**. The broad
  typecheck is not green; position-only shifts were excluded from comparison.
- The clean baseline production bundle and all 25 native addons build locally.
  These build checks are not a full packaged-app or visual performance test.

## Full effort still open

### Incremental AppKit projection

The session marks native-journal updates whose tab order/membership is unchanged.
The main adapter fences that hint by both delivery revisions and the exact
previous model. The projection cache then updates state indexes and structural
metadata keys only for changed records, and reprojects only dirty rows plus the
old/new active rows. Unknown bases and full snapshots rebuild normally; mutable
favicon maps are checked by value, not trusted by object identity.

Unchanged visible rows and complete row arrays retain identity, including when
nonvisual metadata changes. A changed row array no longer needs a second
whole-array equality scan before publishing. Rejected bridge updates preserve
pending row changes for the next accepted publication.

The focused projection/session suite passes 83 tests. A 500-tab test rejects
whole-state traversal on a metadata delta and verifies one checked/projected
row; selection projects exactly two. Independent full projection matches the
incremental results, including stale-base recovery and in-place favicon edits.
This is an algorithmic cardinality check, not a measured input-to-frame gain.
The real VM consumer exercised this projection at Radius source `9d8b4639`.
The broad native-shell suite now has 1,664 passes, 1 skip and the same existing
shortcut fixture failure. The complete `build:app` pipeline passed, including
native addons, internal pages, WebUI/extension resources and packaging lint.
`incremental-app-build-qualification.json` records the built output tree.

Remaining costs include array-reference copies, mutable favicon-map scans,
group presentation and active-layout lookup, native-shell sanitization/diff,
native layout work and the older native aggregate emitter. No end-to-end
O(changes) or complete first-frame/memory qualification is claimed.

1. Revisioned incremental native observations, Radius fold and AppKit updates.
2. Native ownership validation reuse, including exact-source compiled runtime
   checks for transfer, hosted surfaces, destruction and live restore. The
   broader 239-test native VM suite passes for source `52cdaca85e6587f8a90ee82e5789950a5e321e46`,
   including transfer, split, retained frame/freezing, privacy and PiP lifecycle.
   The new observation-journal source and full-product qualification remain open.
3. Full warm-Space handoff measurements and remaining readiness/focus work.
4. Bounded live Space runtimes and byte/resource budgets, preserving calls,
   media, unsaved state and in-flight work.
5. First correct editable new-tab/chat frame, bounded seeded prewarming and one
   authoritative focus handoff.

Two native API baseline runs completed in a 2-CPU/4-GiB Tart guest against the
previous qualified release-grade Preview. They exclude AppKit paint and full
notification processing. The first overlapped a host addon build and is only
diagnostic. Neither substitutes for the required fresh/restored 1/30/40/70
input-to-frame matrix, typing-under-switching checks or memory-pressure tests.

The old multitab benchmark is absent from current main. Its full-product
acceptance path needs adaptation to the main-owned runtime; its budgets are not
waived. No end-to-end speedup or memory reduction is claimed at this checkpoint.

Radius #455 merged on December 14, 2026. This PR now targets `main` and includes
its current translation, split-arrow, composer and other fixes. Its only source
merge conflict was in the shortcut-routing test; the resolution preserves both
the main-owned split assertion and stale/empty-target coverage. The newly
integrated Space-menu fixture now returns real Menu-shaped items for the indexed
menu implementation. This still requires the draft fork APIs: main's released
`.62` dependency is not the same source as the exact-source `.62` Preview used
for qualification. Version strings alone are not sufficient build identity.
No new production publication or dependency rollout is authorized by these
qualification receipts.
