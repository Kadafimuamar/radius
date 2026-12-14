# Browser performance follow-up — implementation checkpoint

This is part of the five-workstream performance effort, not its completion report.
The remaining work and runtime gates must not be inferred from passing unit tests.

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

## Validation at this checkpoint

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

1. Revisioned incremental native observations, Radius fold and AppKit updates.
2. Native ownership validation reuse, including exact-source compiled runtime
   checks for transfer, hosted surfaces, destruction and live restore.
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

The branch retains the pending Radius #455 changes and requires its fork API
dependency rollout. New native changes are qualified separately using immutable
artifact-only Previews, never by assuming an older executable contains them.
