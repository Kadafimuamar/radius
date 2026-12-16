# Agent Harness Settings Config

Agent harnesses can declare settings-page metadata with a `config.toml` file next to
their `manifest.yaml`.

The manifest still declares the runtime contract: extension id, runtime provider,
raw adapter, capabilities, and packaged binaries. Radius is the harness host, not
the agent: it launches harnesses, routes events, exposes browser tools, and shows
permission UI. `config.toml` declares the settings UI contract: the harness row,
harness-owned config/auth affordances, and any advanced setup file shown in
Settings > Agents.

Run this after editing either `manifest.yaml` or `config.toml`:

```sh
corepack pnpm -C radius generate:agent-harness-manifests
```

That command writes generated TypeScript siblings for packaged and dev builds.

## Shape

```toml
schemaVersion = 1
id = "codex"
label = "Codex"
shortLabel = "Codex"
logo = "codex"
description = "Bundled Codex app-server harness"
runtimeProvider = "codex-bridge"
runtimeLabel = "Bundled Codex app-server"
overview = "Radius launches Codex with your existing CLI setup or a Radius-managed API key."
defaultSetupLane = "codex-cli"
advancedSetupLabel = "Codex CLI config"
advancedSetupFile = "config.toml"
advancedSetupActionId = "codex.openConfig"
advancedSetupActionLabel = "Open config.toml"
models = ["GPT-5.5", "GPT-5.4", "GPT-5.4 mini"]
settings = ["Codex config.toml", "Codex auth.json", "Plan / Agent mode"]
capabilities = ["Browser tools", "File edits with Radius approvals"]

[[setupLanes]]
id = "codex-cli"
credentialSource = "codex-config"
label = "CLI"
logo = "codex"
description = "Use your existing Codex login, config.toml, and provider environment"
credentialType = "ambient"
primaryActionId = "codex.login"
primaryActionLabel = "Sign in to Codex"
default = true

[[setupLanes]]
id = "codex-api-key"
credentialSource = "codex-api-key"
label = "API Key"
logo = "codex"
description = "Save an API key for the active Codex provider"
credentialType = "api-key"
fields = ["apiKey"]
fieldApiKeyType = "secret"
fieldApiKeyPlaceholder = "API key"
fieldApiKeySaveButtonLabel = "Save"

```

## Setup Lanes

Settings actions that open a file in Radius return `{ openFilePath }` with an
absolute local path from `settings.execute`. The harness resolves and creates
its own config file; the main-process Settings router receives the result over
RPC and opens a tab in the originating Settings profile. Do not use a
process-local tab callback in a harness worker.

A setup lane is the config affordance a harness exposes in Settings > Agents.
Harnesses own their native config and auth by default so Radius matches the
provider's CLI and app-server behavior.

- `credentialType` is `oauth`, `api-key`, `ambient`, or `none`.
- `credentialSource` is the stable runtime identity stamped into a new chat.
  Changing the active setup lane changes only new chats; an existing chat keeps
  its original source, native home, credentials, and continuation.
- `fields = ["apiKey"]` declares harness-owned form fields rendered with the
  native Settings styling. Use `fieldApiKeyType`, `fieldApiKeyPlaceholder`, and
  `fieldApiKeySaveButtonLabel` for lane-specific copy. Legacy
  `inputType = "api-key"` configs are normalized into this shape.
- `configTarget` controls which config affordance opens: `auth-file`,
  `models-file`, or `agent-directory`.
- `primaryActionId`, `secondaryActionId`, and `clearActionId` point at
  harness-owned actions implemented by the runtime extension settings
  controller. Pair them with `primaryActionLabel` or `secondaryActionLabel`
  when the default button copy is not enough.
- `default = true` marks the setup lane used for the harness row's primary action.
- `piProvider` is only for an explicit Radius-owned provider lane. Do not set it
  for Codex's default native config lane, and do not use it unless the UI is
  intentionally offering Radius-owned auth as a separate lane.

For Codex, the default `CLI` lane uses the user's `CODEX_HOME` (normally
`~/.codex`), login-shell environment, and project environment. It can therefore
use a native Codex OAuth login, API key, Azure configuration, gateway, or other
provider setup. The `API Key` lane instead stores a key through Radius and uses
a separate isolated home. Radius always launches its bundled, pinned app-server;
the CLI lane does not execute an arbitrary `codex` from `PATH`.

Both lanes ask the bundled Codex app-server for its live `model/list` under the
active environment. CLI mode therefore shows the concrete models exposed by the
user's native provider configuration, including custom Azure deployments,
instead of a synthetic config-default row. Radius uses this list in the order
the app-server exposes it, preserving provider-specific labels and capabilities.
The active `config.toml` model is selected when it is present in the returned
catalog. Discovery preserves provider, runtime, resolved, canonical, and display
identities separately, together with capabilities and availability.

Radius applies developer-owned provider presentation policy after discovery.
The shared picker resolver promotes up to three canonical models before `More
Models`, filling missing slots from provider order. Codex currently promotes Sol,
Terra, and Luna. Claude promotes Fable 5.1, Opus 5, and Sonnet 5. Defaults and the
current selection do not alter those promoted rows.

Catalogs are cached under a schema-versioned key containing provider, credential
source, and a non-secret CLI/config/runtime fingerprint. Radius reapplies current
presentation policy after reading the cached discovery result. If discovery
fails, the static bundled catalog remains available.

Claude Code follows the same two-lane boundary. Its default `CLI` lane uses the
user's `CLAUDE_CONFIG_DIR` (normally `~/.claude`), login-shell environment, and
project environment, including native OAuth, Bedrock, Vertex, or Foundry setup.
The `API Key` lane injects a separately encrypted Anthropic key into a
Radius-owned isolated home. Radius still launches the bundled Claude runtime
and never copies native CLI files.

For native CLI, Bedrock, Vertex, and Foundry lanes, Radius asks the exact pinned
Claude executable for its supported models under the active environment. For the
first-party Anthropic API-key lane, Radius asks the Anthropic Models API which
models the authenticated account can use and intersects that response with the
models supported by Radius's pinned Claude runtime. The versioned Radius catalog
supplies labels and capability metadata; it never makes an unavailable provider
model selectable.

Cursor Agent SDK currently authenticates only with an API key. Radius stores
that key in the OS-encrypted harness secret store and treats it as authoritative
over an ambient `CURSOR_API_KEY` so shell environment changes cannot silently
replace a key saved through Settings.

## Secrets and migration

Secret setup fields are encrypted by the main process through `SecureJsonStore`
under keys shaped as `harness:setup-lane:field`. Decrypted values are passed only
as ephemeral internal `secretValues` for status, model discovery, submission,
and turn launch. They are excluded from renderer preferences, chat state, model
catalogs, persisted worker messages, and logs.

Radius lazily performs a one-way migration of the old Cursor auth file, Claude
`.radius-credentials.json`, and the Radius-isolated Codex API-key `auth.json`.
The encrypted value is read back and verified before plaintext is removed. A
failed or transient keychain operation leaves the legacy source in place for a
later retry. Codex migration removes only recognized credential/token metadata
from the isolated API-key home and preserves unrelated fields; it never edits
the user's Existing CLI home. No plaintext backup is retained after migration.

## Debug logging

Set `RADIUS_HARNESS_DEBUG=1` to enable structured harness diagnostics (the
existing chat debug flags also enable them). Logs include setup/source category,
native home/config paths, provider ID, endpoint host, configured model, session
create/resume state, and failure stage where available. Central recursive
redaction removes credentials, authorization/cookie values, bearer/key-shaped
text, and URL userinfo/query/fragment data. Environment diagnostics contain
variable names and presence booleans only.

## Advanced Setup

Use `advancedSetupFile` for configuration shared by the active lane rather than
as a provider-neutral form. Provider-specific endpoints, credential chains,
deployment aliases, and cloud settings remain native Codex or Claude
configuration. Radius does not add Azure-, AWS-, Bedrock-, Vertex-, or
gateway-specific setup fields.

- `advancedSetupTarget` uses the same target names as setup lanes:
  `auth-file`, `models-file`, or `agent-directory`.
- `advancedSetupActionId` routes the footer button to the harness settings
  controller instead of a Radius-owned file target.
- `advancedSetupProvider` is optional. Set it only when Radius should ensure a
  provider-specific config block before opening the file.

## BYO Harnesses

External harnesses should ship the same pair:

- `manifest.yaml` for runtime activation.
- `config.toml` for Settings > Agents.

When external harness loading is enabled, Radius can parse the same TOML schema for
third-party harnesses without changing the settings UI. A Claude app-server or a
Cursor harness can declare normal connection methods as setup lanes; if the lane
declares fields or actions, the harness extension owns the save/status/clear and
execute semantics through its runtime settings controller. Codex should point
users at their own Codex CLI config/auth files.

### Antigravity

On macOS, choose **Antigravity** in onboarding or Settings > Agents to sign
in with a personal Google account. Radius downloads the signed Google CLI
on first use. After browser sign-in, the CLI verifies access by opening an
ACP session. Radius chat uses the same Antigravity configuration.
