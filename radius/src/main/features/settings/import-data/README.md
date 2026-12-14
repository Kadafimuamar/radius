# Settings → Bring In

These are the production Radius Settings routes, rendered by the existing native
AppKit Settings controller. Entry points live with the data they add:

- Spaces: spaces and tabs.
- Profiles: bring a profile without importing tabs/spaces or opening it; profile
  details retain source relationships and profile-scoped data entry points.
- Passwords: bring in saved logins and browse saved metadata across regular profiles.
- Autofill: bring in cards and addresses and browse their shared metadata list.
- Extensions: extensions from another browser.

The shared detail flow keeps its owning section selected in the sidebar. Back
and Done restore the originating page, and profile entry points preselect that
profile as the destination. Ongoing history sources stay with their destination
profile. General no longer contains a separate Bring In hub.
The standalone Swift prototype is independent.

## Pipeline

1. `shared/profiles/import-sources.ts` defines browser roots and explicit Keychain
   service identities, including Chrome/Brave channels and Helium's distinct key.
2. `flow.ts` discovers public metadata, collects selected profiles/spaces and a
   destination, and requires **Bring In** before reading secrets or writing data.
3. `plan.ts` creates one account-data job per source profile. Multiple selected
   Arc spaces share it; unchecked spaces never enter the plan.
4. Readers normalize browser databases and exports into `models.ts` batches.
   `context.ts` loads keys lazily, shares them for the run, and wipes buffers when
   the flow finishes, including failures. SQLite readers use the backup API and
   make the private snapshot independent of the live WAL.
5. `writer.ts` uses Chromium password/bookmark/history services and native cookie
   setters. Cards and addresses use `chrome.autofillPrivate` in a hidden trusted
   Settings WebUI, with deduplication and readback confirmation. That window is
   destroyed after the job. There is no separate Radius password/payment vault
   and no direct destination Web Data writes.
6. `progress.ts` checkpoints completed stores and history pages. Retry keeps the
   same destination profile/space identities and resumes unfinished work within
   the running flow. Across runs, see "Bringing the same source in again".

## Bringing the same source in again

A source browser profile is identified by its browser and profile directory.
It has one destination Radius profile, and every later import goes into that
profile and adds what is new. Nothing already in the destination is replaced.

| Data | Second import |
| --- | --- |
| Profile | Reused. With several older copies of one source, the most recently opened one is used; no further copy is made. |
| Sign-ins | Only cookies the profile does not have (name, host or domain scope, path, partition). An existing cookie is never overwritten. |
| Passwords | The engine skips an origin and username it already has. |
| Cards and addresses | Deduplicated against the profile, with readback. |
| Bookmarks | Merged by folder name: an existing folder receives only its new links; no second copy of a folder is made. |
| History | Resumes after the last imported visit (`history-import-cursors.json`), per source and destination. |
| Extensions | Installed ones are skipped. |
| Spaces and tabs | An existing imported Space gains the URLs it does not have, unloaded, at the end. A Space the user deleted is created again. A Space the user moved to another Profile is still the destination while the Profile it was brought into exists: new tabs go to it there, and no second Space is made. Deleting that Profile ends the link, and the source then comes in as new. A Space that is open in a window gains them through that window, in the background and ungrouped; if no window can take them it is left alone and reported. |

Sign-ins do not gate tabs: a refused or unreadable cookie is reported beside
the Spaces that were brought in. Tabs are saved unloaded either way.

Deleting a profile also clears its Space-import receipts, import receipts and
history progress, and queues its `Partitions/profile-*` directory for removal at
the next launch (`profile-storage-removal.ts`). The older import wizard and
onboarding still create a new profile per run.

Each step reports its duration and, when it throws, its real error
(`import-diagnostics.ts`): `browser_import.settings.step` breadcrumbs and
`browser_import.settings.step.failed` issues, with source paths redacted.

The Passwords/Autofill list provides shared visibility today; management still
opens the source profile's Chromium manager. Shared native storage, global
policy, native item editing and cross-profile filling remain future work.

Onboarding also uses the shared Chromium credential readers, key context,
Safari archive parser and destination writer. Compatibility helpers remain for
older individual import entry points.

## Routes

| Route | Implementation |
| --- | --- |
| Chromium browser/profile | Dia, Arc, Chrome, Aside, Comet, Brave, Edge, Vivaldi, Chromium and Helium source catalog; profile and session discovery |
| Spaces and tabs | One destination profile per source profile; selected spaces are written to native tab-session storage; Arc emoji/colors and Chromium/Dia profile colors retained; optional open tabs are unloaded |
| Dia structure | Shared read-only SQLCipher node-tree adapter runs only after selection, preserving live-root order, pinned groups, pane identities and spaces |
| Passwords | Individual browser or All Browsers; both Chromium password databases; macOS v10 decryption; CSV for Firefox/Zen and standalone files |
| Sign-ins | Schema-aware cookie decryption, schema-24 host digest checks, expiry/attributes, partition keys and native timestamp handling |
| Cards and addresses | Encrypted local cards; modern token and legacy address schemas; native Chromium destination services |
| Safari | Export guide and file picker; newly created Downloads ZIP pickup after Open Safari; bounded ZIP validation; passwords, bookmarks, history and payment-card batches |
| Firefox/Zen | Bookmark folders and visible HTTP(S) history from places.sqlite; password export guidance |
| Bookmarks/files | HTML import/export with folders; CSV/JSON history; password CSV |
| Extensions | Selected enabled extensions; signed CRX2/CRX3 store reinstall, source-copy fallback on download or load failure; source file-access permission; fallback reported in results |
| Ongoing history | Explicit Keep history updated option; persisted source/destination selection and visit cursor; disabling stops further reads and invalidates pending reads before writes |

Safari pickup inspects archive metadata, not password contents, and only selects
the file. Import still requires Bring In. Sensitive export cleanup is a separate
**Move to Trash** action after successful import.

## Compatibility boundaries

- The new encrypted readers target macOS Chromium v10 data. Unsupported encryption
  and malformed records are reported as skipped; discovery never probes Keychain.
- Extension account state/storage and card security codes are not transferred.
- Cookies cannot preserve browser/device-bound authentication or every site's
  session. Radius retains its exclusion of known browser-bound Google cookies.
- Dia encrypted-tab support still depends on its installed GRDB/SQLCipher runtime
  and existing source-format adapter. Version-specific layouts need live checks.
- Validation uses synthetic sources and isolated destinations. It does not claim
  live compatibility with every installed version of every catalog browser.

## Validation

From `radius/`:

```sh
pnpm exec tsx --tsconfig tsconfig.test.json --test test/settings/import-data.test.ts test/settings/import-progress.test.ts test/settings/import-readers.test.ts test/settings/import-plan-history.test.ts test/settings/import-extension-package.test.ts
node scripts/test-import-destination.mjs
bash scripts/test-native-settings-imports.sh
bash scripts/test-native-settings-design.sh
pnpm build:native:addons
```

The destination test bundles the real writer, creates synthetic source profiles
for every catalog browser, and uses the installed Radius Electron engine with a
fresh temporary userData directory and mock Keychain. It checks card/address
readback and duplicate handling, password/cookie/history/bookmark writes, and
window cleanup. It never imports the user's data.

The native tests compile the real Settings controller with fixture actions and
render light/dark screenshots to `/tmp/radius-settings-import-artifacts`.
The focused import, profile regression and extension-discovery suite passes 70
tests. Changed import modules pass targeted ESLint and have no TypeScript errors;
the repository-wide typecheck still has unrelated existing errors.

The current evidence, remaining gaps and separate Electron handoff prompts are in `radius/docs/imports/fidelity-audit.md` and `radius/docs/imports/fork-prompts.md`. Do not claim universal 1:1 fidelity.
