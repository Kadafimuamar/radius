# Local upgrade runtime checks

Start `node test/upgrade/runtime-fixture.mjs` from `radius/`, then open
`http://localhost:18779/` in an isolated Radius profile using the exact candidate
Electron executable. Set `PORT` for a second origin when testing a fresh
permission decision. The server binds only to loopback and logs no form data.

The page supplies navigation, redirect/POST, popup, clipboard, split-pane input,
storage, window geometry, notification, and credential-prompt controls. Use real
Computer input for the manual checkpoint. Verify the displayed results, not
just whether a button was clicked. Keep the synthetic notification and profile
separate from normal browsing. Restart Radius to verify saved tabs, splits,
drafts and the storage marker. The synthetic cookie has a one-hour lifetime;
do not mistake removal of a session-only cookie for a persistence regression.

Run credential controls on `localhost`, their fixed relying-party ID; the IP
origins used for permission tests correctly reject that RP with SecurityError.
Credential creation requires the user to complete any private credential or
user-presence steps. Do not create persistent credentials or enable restricted
Touch ID entitlements without the required approval/provisioning. A virtual
authenticator test is not physical-device certification. A fully signed macOS
bundle is needed for native notification delivery; a linker-only signature is
not sufficient. A signed test copy must derive from the receipt-matched
candidate and must not replace the canonical output.

Keep the signed copy's identity stable across restart checks. Re-signing a
development app can require fresh Keychain approval for an existing profile.
Do not bypass that prompt or report a mock-Keychain run as real encrypted
profile validation.

Automated entry points:

```sh
node --test test/upgrade/runtime-fixture.test.mjs
pnpm test:browser-surfaces
pnpm test:release-packaging
env -u ELECTRON_RUN_AS_NODE "$RADIUS_ELECTRON_EXEC_PATH" test/native/electron-abi-smoke.cjs
```

The browser-surface suite includes the IPv4/IPv6 content-setting pattern
regression found by this fixture. For the native rebuild workflow and optional
ABI report output, see `native/README.md`.

## Fork contract checkpoint

Run the exact candidate executable with `test/upgrade/contract-checkpoint.cjs`
as its application argument. It creates a disposable profile, uses a mock
Keychain, and binds its HTTP server only to loopback. Its small host dialog
exercises actual holder `prompts.onRequest` / `respond` calls; it is not Radius's
production prompt UI. With Computer, check guest confirm Cancel and Accept,
text-prompt value propagation, Page B then Back, and another prompt after the
guest title reports `restored`. Quit only this fixture when finished.

Source gates from `radius/`:

```sh
INSPECTOR_ELECTRON_SRC_ROOT=/absolute/path/to/electron-lane/src pnpm exec tsx --tsconfig tsconfig.test.json --test test/tabs/profile-browser-collection-contract.test.ts test/tabs/source-contract.test.ts
node --test test/tabs/profile-contract-coverage.test.cjs
```

The profile-contract coverage test counts assertions, not execution paths.
Keep native failures and human gates separate.
