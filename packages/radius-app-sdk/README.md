# Public Radius Apps SDK exporter

The browser owns the authoritative manifest, schema and release algorithms. This
package exports a versioned, zero-dependency ESM distribution for independent app
repositories. It does not ship the browser runtime, IPC, principal construction,
private profile access, signing keys or agent harnesses.

From the Radius checkout (with Radius build dependencies installed):

```sh
node packages/radius-app-sdk/scripts/export.mjs --out /absolute/new/sdk-directory
```

The output is an installable `@radius/apps-sdk` package. The default entry is
browser-safe; `@radius/apps-sdk/release` is Node-only offline verification. Each
export records the upstream Git commit, relevant source hashes, compiler
versions, API version, package version and output hashes in `SOURCE.json`.
The output directory must not exist. No network, registry publication, signing,
dependency installation or host mutation is performed.

For the first experimental apps repository this distribution is vendored under
`vendor/apps-sdk`, so a fresh clone never needs this private monorepo. Update it
as one reviewed dependency change; do not edit generated code downstream. A
later registry release can replace the file dependency without changing app code.

Run `pnpm exec tsx --tsconfig tsconfig.test.json --test test/apps/public-sdk.test.ts`
from `radius/` to verify public/host validation and release compatibility.

## App-view lifecycle (experimental.3)

`getRadiusApp()` still accepts the original four-method bridge (`describe`,
`invoke`, `getRun`, `events`). `RadiusAppViewLifecycle` adds six named methods,
optional on `RadiusAppView` so existing hosts and four-method test doubles remain
compatible. Check each method before using it; there is no generic call fallback:

```ts
import { getRadiusApp } from '@radius/apps-sdk'

const app = getRadiusApp()
if (typeof app.getInstance === 'function' && typeof app.listRuns === 'function') {
  const instance = await app.getInstance()
  const runs = await app.listRuns()
  // instance is null when this document has no bound instance.
}
```

`getInstance()` returns only the bound instance's metadata and configuration,
never its state. It does not discover another instance for a root view. A missing
or inaccessible bound instance rejects; only an unbound view returns `null`.
`listRuns()` and `cancelRun(runId)` return public run metadata, without results,
inputs, configuration, context or exception text. Use the original `getRun` to
read a result under the runtime's current permissions.

`listArtifacts()` requires an existing `artifacts.read` grant and returns metadata,
not HTML, file paths or internal integrity fields. `openArtifact(artifactId)`
requires a separate `artifacts.open` grant and returns the host's view receipt.
`listTriggers()` returns read-only snapshots of owned bindings; it cannot create,
configure, enable or schedule a trigger. Lists stay within the owning installation
and, when bound, its instance. Unbound lists retain the runtime's existing
installation-wide scope. Run/artifact IDs cannot cross a bound instance.

The host injects installation/instance identity and checks the current main-frame
document and its private nonce on every request and reply. No method accepts an
owner, principal, grant, schedule, configuration mutation or arbitrary operation.

`AppDescription.generation` is optional for older hosts. It reports the
`restricted-generation` profile, availability and reason, subscription
authentication and execution controls (timeout and per-instance concurrency).
No hard token/USD budget is required for subscription execution. This describes capability,
not permission to invoke an action; check `actions[name].unavailable` as well.
New agent receipts contain `authentication: 'subscription'`; historical receipts
may retain `usageBudget`. Those legacy ceilings are not measured usage or new
subscription requirements. `APP_GENERATION_LIMITS` remains a deprecated legacy
constant for historical consumers; use `APP_GENERATION_POLICY` for the current
auth contract. Provider usage limits apply; auth/usage failures do not switch
accounts or fall back to API billing.

The public SDK is MIT licensed (see LICENSE), as approved by the repository
owner on November 16, 2026. The exported distribution includes the license and
its provenance hash. This grant covers this package and the included exported
SDK source; it does not relicense the rest of the Radius browser repository.
