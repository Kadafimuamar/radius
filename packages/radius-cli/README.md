# Radius CLI

Command-line automation for live Radius browser windows, groups, tabs, and splits.

## Install

The npm package currently supports macOS and requires Node.js 20 or newer.

```sh
npm install --global @sandbox-technologies/radius-cli
```

Radius also bundles this same CLI and can install an app-owned `radius` launcher that
does not require a separate Node.js installation.

## Use

Start Radius, then run commands such as:

```sh
radius doctor
radius window list
radius tab open https://example.com
radius tab open radius://chat/ --project-path /path/to/project-or-worktree
```

Project-aware chat opens use the same project group and workspace metadata as
chats opened from the Radius UI. Relative project paths are resolved from the
CLI process's current working directory.

`radius --version` prints the CLI package version. `radius version` reports the
connected Radius application version.

## Move tabs and groups

Discover stable IDs first, then move an existing tab or an entire group:

```sh
radius space list --json
radius group list --json
radius tab list --json
radius tab move tab_123 --group group_research
radius tab move tab_123 --group group_research --index 0
radius tab move tab_123 --ungrouped
radius tab move tab_123 --space space-work --timeout-ms 60000 --json
radius group move group_research --space space-work --timeout-ms 60000 --json
```

Use IDs returned by the list commands, not names. `--window` selects the source
window and defaults to `RADIUS_WINDOW_ID` when set. The destination group must be
in that window. Choose exactly one of `--group`, `--ungrouped`, or `--space`.
`--index` is a zero-based insertion position within the destination group after
removing the moved tabs; omit it to append. Split panes move together; use
`tab separate` first if the user wants to move just one pane.

Space transfers preserve live tabs, split layouts, and whole-group metadata, and
do not switch the active Space or close the source Space. Transfers are limited
to Spaces in the same Profile. Empty groups cannot be transferred. `space list`
reports `current`, `canMoveTo`, and the live `windowIds` on the source surface;
an unopened destination has no window yet and is prepared during the transfer.

Move receipts (`--json`) include `movedTabIds`. Space receipts also include
`spaceId`, `sourceWindowId`, and `destinationWindowIds`. To place a tab in a group
in another Space, first transfer it, then run `group list --window <destination>`
and `tab move <tab-id> --window <destination> --group <group-id>`. This overrides
the originating `RADIUS_WINDOW_ID`; subsequent commands must use the new window.

Use `--if-workspace-revision <revision>` to reject stale moves. Native rejection
and unavailable resources fail without reporting success. On a timeout, inspect
both windows before retrying: timing out does not cancel an in-flight transfer.
These commands require an app advertising `tabs.move`, `groups.move`, and
`spaces.list` / `spaces.get` in its automation capabilities.

The CLI is released through Release Kit. npm installations update through npm;
app-owned installations update with the Radius application.

## Radius Apps (schema 2)

`apps` manages installed app bundles and invokes their typed actions. The existing
singular `app` resource, `radius version`, tab/group/window commands, and event
stream are unchanged. The connected host must advertise `apps.call: 1` in its
capability handshake; older hosts fail before app commands are dispatched.

### Local developer loop (bounded preview)

Use an already-running development host and explicitly choose a persistent
development profile. `apps dev` never falls back to the startup/everyday profile,
creates a profile, or launches Radius. `--instance` additionally pins the host
when more than one process is running.

```sh
radius apps dev ./examples/radius-apps-v2/reading-queue --profile DEVELOPMENT_PROFILE_ID
# For an app project with a bundle/radius-app.json layout:
radius apps dev ./apps/morning-brief --profile DEVELOPMENT_PROFILE_ID
# Reuse explicitly created private state when opening a stateful view:
radius apps dev ./examples/radius-apps-v2/reading-queue --profile DEVELOPMENT_PROFILE_ID --app-instance INSTANCE_ID
```

`apps dev` is local-only: the CLI, bundle and Radius host must be on the same
Mac. Exact-byte remote bundle transfer is not supported. `--on MACHINE` with
`apps dev` is rejected with `INVALID_REQUEST` (exit 2) before any SSH/Amika
connection or local host request. It never forwards a local bundle path to
another Mac or falls back to a local profile. `--machine` is also rejected;
there is no implicit default remote machine. Run locally with an explicit
`--profile`; `--instance` selects a local Radius instance, not another Mac.

`PATH` may be a bundle directory, its `radius-app.json`, or an app project
directory containing `bundle/`. A root `radius-app.json` takes precedence; an
invalid root manifest never falls back to `bundle/`. Bundle/project roots and the
selected `bundle/` must not be symlinks. The host still validates all paths and
bytes with its no-follow snapshot checks. Only the selected bundle is watched;
the CLI does not build source, run npm scripts, unpack archives, or follow URLs.
The `apps/morning-brief` example above describes the public app-project layout;
this checkout's bundled example is `examples/radius-apps-v2/morning-brief`.

The loop polls `apps.review` every second (after the preceding iteration finishes),
using the host's canonical digest, not mtimes or a second CLI digest implementation.
New/deleted files, atomic saves, and same-version byte edits are validated. It
displays the reviewed manifest, requested permissions, digest, profile and current
installation before asking for approval. **Each changed digest needs explicit
approval; there is no `--yes` blanket consent.** Installation requests no grants
and disables agent delegation. Updates never grant new permissions or change
delegation; the host retains only unchanged grants, disables all trigger bindings,
and revokes old views. Existing enabled bindings are not disabled merely by
starting an unchanged watch; choose a dedicated profile and inspect them first.
The CLI never configures/enables schedules, invokes models/actions, or cancels runs.

Install uses `expectedDigest`; update also uses the reviewed installation's
`expectedEpoch` and `expectedReleaseDigest`. Edits or authority changes during
consent fail closed. Local app versions are left exactly as authored: the host
allows a new immutable digest at the same local version. Published catalog
identities are never modified. A changed manifest app ID, or removal/replacement
of the selected installation, stops watch instead of silently installing another
app. Unchanged bytes do not update epochs or repeatedly open tabs.

`apps.describe` inspection is emitted after activation, including the host's
action availability, execution profiles and any generation metadata. The CLI does
not substitute a fake report, agent runtime, or provider call when generation is
unavailable. A missing host inspection/open capability is an error, not evidence
of execution support. Read detailed receipts explicitly with
`radius apps run RUN_ID --profile DEVELOPMENT_PROFILE_ID`.

Opening defaults to `main`, if declared; select another with `--view VIEW`.
Use `--no-open` for inspection only. For stateful views the CLI explains how to
create/select state with `apps call instances.create`/`instances.list` and pass
`--app-instance`; it never creates state implicitly or enables disabled installs.
Opening an app view loads its authored UI under ordinary host permissions; no
security policy or hot-reload execution shortcut is introduced.

For noninteractive use, review the bundle first with the same explicit profile,
then approve exactly that digest for one iteration:

```sh
radius apps call apps.review --profile DEVELOPMENT_PROFILE_ID --input '{"path":"/absolute/path/to/app/bundle"}' --json
radius apps dev /absolute/path/to/app --profile DEVELOPMENT_PROFILE_ID --once --expected-digest REVIEWED_SHA256 --no-open --jsonl
```

Without a terminal, an install/update needing approval exits `CONSENT_REQUIRED`
unless `--once --expected-digest` exactly matches the host review. `--once` by
itself does not approve anything. Once mode exits nonzero for validation, install,
update, inspection or open failures. An install can already have committed before
an inspection/open failure; inspect the selected profile before retrying.

Watch reports invalid edits and update failures on stderr, keeping the last
installed snapshot. An install/update for the same failed or declined digest is
**not retried until restart**, even if a `RUN_CONFLICT` clears or those bytes
reappear after other edits. Different bytes require fresh approval. There is no
hidden autorun. Read-only inspection (`apps.describe`) is different: nonfatal
failures are retried on later polls until that installation revision is inspected
successfully. A failed `views.open` is never automatically retried for the same
revision, because an ambiguous reply may already have created the view. Inspect
the host before restarting to retry an opening. Once mode does not retry reads.
Run metadata/status/error-code changes are observed through `runs.list`, including
while edits are invalid or updates blocked. Failed/cancelled/interrupted receipts
are visible on stderr; receipt observation alone does not change the process exit
code or retry work. Authentication, profile, identity and protocol failures stop
the loop. Repeated errors are deduplicated independently for the reload and
run-inspection phases; only success in the same phase resets its error state.
Installation/update timeouts are ambiguous: the host may have committed.

`--jsonl` emits one event per line (`watching`, `review`, `installed`, `updated`,
`inspection`, `opened`, `view-skipped`, `declined`, `run`, `error`, `stopped`).
`--json` is once-only and pretty-prints the same sequence of records, not one
aggregate JSON value. Errors use stderr; host error codes/details are preserved.
`--timeout-ms` bounds each request, not an app run. Ctrl-C/SIGTERM releases polling,
prompts and sockets (exit 130/143), but leaves installed state and views intact.
An already-sent host operation may still finish; shutdown is not cancellation or
rollback and never uninstalls, disables, cancels runs, or closes unrelated views.

This is **not production-ready, unlimited hot reload**. Every successful review
stages immutable bytes, even before consent; repeated identical content shares a
digest, but edited snapshots accumulate and this command provides no garbage
collection. The current host advertises a **64 MiB `storeBytes` budget** for
artifact/ledger paths; the bundle snapshot store does not enforce that as an
aggregate review quota. Do not assume disk growth is capped at 64 MiB. The native
acceptance lane also has a **64-partition process-lifetime ceiling**: opening
replacement views consumes that budget, other app-view openings count too, and
closing/revoking views does not recycle it. `--no-open` avoids native allocations,
not snapshot growth. Stop on resource limits; restart the chosen development host
manually when appropriate. The CLI neither bypasses caps nor deletes host stores.
Production readiness needs host-owned snapshot retention/quota and safe native
partition lifecycle work, outside this CLI's scope.

### Other app commands

```sh
radius apps list --json
radius apps describe install_example --json
radius apps install ./examples/radius-apps-v2/reading-queue --grant queueState,selectedPage --json
radius apps invoke install_example list --app-instance instance_example --input '{}' --json
radius apps run run_example --json
radius apps open install_example main --app-instance instance_example
```

Replace example IDs with IDs returned by your host. Installation never creates
an instance, invokes an action, or enables a schedule. Create instances explicitly
with `apps call instances.create` (below). Install/update paths in friendly
commands are resolved against the CLI's working directory.

| Friendly command | Host operation |
| --- | --- |
| `apps list` | `apps.list` |
| `apps describe INSTALLATION` | `apps.describe` |
| `apps install PATH [--grant IDS] [--allow-agent-invocation true\|false]` | `apps.install` |
| `apps enable INSTALLATION` / `apps disable INSTALLATION` | `apps.enable` / `apps.disable` |
| `apps remove INSTALLATION` | `apps.remove` |
| `apps update INSTALLATION PATH` | `apps.update` |
| `apps grants INSTALLATION --grant IDS [--allow-agent-invocation true\|false]` | `apps.grants` |
| `apps invoke INSTALLATION ACTION [--input JSON]` | `apps.invoke` |
| `apps run RUN_ID` | `runs.get` |
| `apps open INSTALLATION [VIEW]` | `views.open` (default view: `main`) |

`--grant` takes comma-separated **manifest requirement IDs**, such as
`queueState,selectedPage`, not capability strings such as `storage.instance`.
Omitting it on install requests no grants. `apps grants` replaces the entire
grant set; `--grant ''` explicitly revokes all grants. Inspect the app's requested
scopes before approving them. Allowing agent invocation is a separate user
decision, not implied by an app's agent-backed implementation.

`--instance` selects the running **Radius host process** by ID, channel, or PID,
as it does for existing CLI commands. `--app-instance` on `invoke`/`open` selects
the app's private state. Ambient `RADIUS_WINDOW_ID`, `RADIUS_GROUP_ID`, and
`RADIUS_TAB_ID` do not populate app operation input. For a tab-context action,
pass a caller-bound handle explicitly with `--context HANDLE`.

Invocations return an admission receipt with an `id`, not completed effects. Read the receipt
with `apps run RUN_ID`; it includes status, result/error and recorded effects.
A failed run may already have committed effects. The CLI does not poll, retry,
cancel, undo, or automatically open results. Receipt retrieval succeeds even if
the retrieved run's status is `failed`; inspect its JSON `status` in scripts.

`invoke` generates an idempotency key unless `--idempotency-key KEY` is supplied.
Use an explicit stable key for a deliberate retry of the *same* invocation
within the host's retention window. Repeating a command without a key creates
new work; changing arguments under the same key is a host conflict.

### Generic operations

`apps call OPERATION --input JSON` forwards a strict JSON object unchanged as
operation input. Unlike friendly install/update, it does not resolve paths.
Use absolute bundle paths in generic requests. Unknown operation names are left
to host discovery/validation, so this remains an escape hatch for new operations.

```sh
radius apps call instances.create --input '{"installationId":"install_example","configuration":{"title":"Research"}}' --json
radius apps call instances.list --input '{"installationId":"install_example"}' --json
radius apps call instances.destroy --input '{"instanceId":"instance_example"}' --json
radius apps call contexts.create --input '{"tabId":"tab_12","windowId":"window_1"}' --json
radius apps invoke install_example addSelectedPage --app-instance instance_example --context context_example --idempotency-key save-page-1 --json
radius apps call runs.list --input '{"installationId":"install_example"}' --json
radius apps call runs.cancel --input '{"runId":"run_example"}' --json
radius apps call artifacts.list --input '{"installationId":"install_example"}' --json
radius apps call artifacts.open --input '{"artifactId":"artifact_example"}' --json
radius apps call triggers.list --input '{"installationId":"install_example"}' --json
radius apps call triggers.configure --input '{"installationId":"install_example","instanceId":"instance_example","trigger":"morning","enabled":false,"timeZone":"America/Los_Angeles"}' --json
radius apps call events.list --input '{"installationId":"install_example","after":0}' --json
```

The generic shape on the wire is always:

```json
{
  "resource": "apps",
  "verb": "call",
  "options": { "operation": "apps.list", "input": {} }
}
```

`triggers.configure` also accepts `localTime`, `timeZone`, and `delivery` when
the host supports that configuration. Enabling a trigger and any background
artifact delivery require explicit user authorization. Examples never enable
schedules during installation or startup.

### Authentication, validation, and output

The existing socket transport token establishes the caller. There is no
`--role`, `options.role`, or environment-variable role override. Agent tokens
may use only host-authorized, non-administrative runtime operations; they cannot
install, change grants, approve updates, or enable schedules. The host is the
final authority for operation schemas, grants, captured targets, and effects.
The CLI performs argument validation, not a separate authorization policy.

`--input` rejects non-object roots, malformed JSON, duplicate keys, unsafe prototype-related
keys, non-finite numbers, nesting beyond 32 levels, and payloads over 128 KiB.
It is data, never shell code. Quote JSON for your shell and keep secrets out of
command-line arguments/history. The host still validates each operation schema.

`--json` prints success data on stdout; failures are `{ "error": { "code",
"message", "details" } }` on stderr. `--jsonl` prints compact single-line JSON.
Exit codes retain existing semantics: `2` invalid arguments, `3` not found,
`4` conflicts, `5` connection/authentication/protocol errors, `1` other failures.
`--timeout-ms N` bounds a transport request, not the admitted run's lifetime.
`--launch` retains the existing explicit macOS host-launch behavior.

Authored bundles and walkthroughs live in `examples/radius-apps-v2/`: Reading
Queue (worker, private state, UI, events), Focus Layout (native split and optional
unsent draft), and Morning Brief (restricted agent descriptor, disabled schedule,
HTML artifact). They require the schema-2 host and are not schema-1 conversions.

Morning Brief is a valid installable bundle, but production native generation is
currently unavailable: the native harness 0.164 profile has no verified hard
usage budget, so `agentAvailable` is false and the host returns actionable
`CAPABILITY_UNAVAILABLE`. Installation does not imply execution support. There
is no fake-report output or ordinary-chat/provider fallback.

Focus Layout's split-only action is supported. Its `splitAndDraft` action is
currently unavailable before admission: the experimental native adapter has no
surface-bound create-if-empty draft primitive or separate draft-destination
capture. The omitted `createDraft` port prevents even the initial split for that
action; no partial native work is presented as available.

### Profiles and the hosted catalog

`radius apps manage` opens the trusted, user-only Apps management page.
`radius apps catalog --json` reads the configured hosted catalog.
`radius apps install-catalog DIGEST --grant REQUIREMENT_IDS` requests a host-side
release download and installation. The digest must be lowercase SHA-256 hex.
Large signed release envelopes are not sent over the CLI socket; the host fetches
them and verifies them with its own trust roots. Catalog-provided keys are never
installation authority. Review verified release permissions in management before
choosing grants; discovery summaries alone are untrusted display metadata.

For a local reviewed installation, first call `apps call apps.review --input
'{"path":"/absolute/path/to/app"}' --json`, then pass its returned digest to
`apps install /absolute/path/to/app --expected-digest DIGEST --grant IDS`.
The host refuses installation if the authoring directory no longer matches
the reviewed snapshot. Use the same explicit `--profile` for both calls.

All `apps` commands accept `--profile PROFILE_ID`, which sets the explicit host
profile independently of `--instance` (the running process) and `--app-instance`
(app state). Without it, the host uses its fixed startup profile, never the
currently focused profile. The CLI does not infer a profile from ambient context.
