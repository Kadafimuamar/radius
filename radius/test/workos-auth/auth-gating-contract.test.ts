import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const appSource = readFileSync(join(process.cwd(), 'src/renderer/app/App.tsx'), 'utf8')
const packageJsonSource = readFileSync(join(process.cwd(), 'package.json'), 'utf8')
const builderConfigSource = readFileSync(join(process.cwd(), 'electron-builder.yml'), 'utf8')
const settingsSnapshotSource = readFileSync(
  join(process.cwd(), 'src/main/features/settings/settings-snapshot-builder.ts'),
  'utf8',
)
const workOSSignupRouteSource = readFileSync(
  join(process.cwd(), '../website/src/app/api/auth/workos/signup/route.ts'),
  'utf8',
)
const workOSPasswordRouteSource = readFileSync(
  join(process.cwd(), '../website/src/app/api/auth/workos/password/route.ts'),
  'utf8',
)
const workOSExchangeRouteSource = readFileSync(
  join(process.cwd(), '../website/src/app/api/auth/workos/exchange/route.ts'),
  'utf8',
)
const workOSVerifySource = readFileSync(
  join(process.cwd(), '../website/src/lib/workos-verify.ts'),
  'utf8',
)
const workOSMainSource = readFileSync(
  join(process.cwd(), 'src/main/lib/workos-auth/index.ts'),
  'utf8',
)
const workOSAuthSource = readFileSync(
  join(process.cwd(), 'src/main/lib/workos-auth/auth.ts'),
  'utf8',
)
const workOSAuthDebugSource = readFileSync(
  join(process.cwd(), 'src/main/lib/workos-auth/debug.ts'),
  'utf8',
)
const secureJsonStoreSource = readFileSync(
  join(process.cwd(), 'src/main/lib/storage/secure-json-store.ts'),
  'utf8',
)
const mainProcessSource = readFileSync(join(process.cwd(), 'src/main/index.ts'), 'utf8')
const settingsRouterSource = readFileSync(
  join(process.cwd(), 'src/main/features/settings/settings-router.ts'),
  'utf8',
)
const nativeSettingsBridgeSource = readFileSync(
  join(process.cwd(), 'src/main/features/settings/native-settings-bridge.ts'),
  'utf8',
)
const nativeNuxSource = readFileSync(
  join(process.cwd(), 'native/macos-settings/src/controllers/nux/nux_window_controller.inc.mm'),
  'utf8',
)
const nativeNuxAuthControlsSource = readFileSync(
  join(process.cwd(), 'native/macos-settings/src/ui/nux_auth_controls.inc.mm'),
  'utf8',
)
const workOSContractsSource = readFileSync(
  join(process.cwd(), 'src/shared/workos-auth/contracts.ts'),
  'utf8',
)
const authGateSource = readFileSync(join(process.cwd(), 'src/renderer/app/AuthGate.tsx'), 'utf8')
const authSessionStoreSource = readFileSync(
  join(process.cwd(), 'src/renderer/features/auth/renderer-auth-session-store.ts'),
  'utf8',
)
const contentViewRuntimeSource = readFileSync(
  join(process.cwd(), 'src/renderer/features/tabs/hooks/use-contentview-runtime.ts'),
  'utf8',
)
const newtabCommandServiceSource = readFileSync(
  join(process.cwd(), 'src/renderer/features/tabs/runtime/renderer-newtab-command-service.ts'),
  'utf8',
)
const newtabCommandsSource = readFileSync(
  join(process.cwd(), 'src/shared/internal-pages/newtab-commands.ts'),
  'utf8',
)
const newtabPageContractSource = readFileSync(
  join(process.cwd(), 'src/shared/internal-pages/contracts/chat.ts'),
  'utf8',
)
const newtabHostBridgeSource = readFileSync(
  join(process.cwd(), 'src/renderer/features/tabs/internal-pages/newtab-host-bridge.ts'),
  'utf8',
)
const newtabPageSource = readFileSync(
  join(process.cwd(), 'src/renderer/internal-pages/newtab/NewTab.tsx'),
  'utf8',
)
const browserShellCssSource = readFileSync(
  join(process.cwd(), 'src/renderer/shared/styles/browser-shell.css'),
  'utf8',
)
const authGateAssetsCssSource = readFileSync(
  join(process.cwd(), 'src/renderer/shared/styles/auth-gate-assets.css'),
  'utf8',
)
const websiteDevServerSource = readFileSync(
  join(process.cwd(), '../website/scripts/dev-server.js'),
  'utf8',
)
const rootMakefileSource = readFileSync(join(process.cwd(), '../Makefile'), 'utf8')

test('WorkOS auth state gates the Radius renderer with a branded sign-in screen', () => {
  assert.match(authGateSource, /import \{ GithubOriginalIcon, GoogleOriginalIcon \} from '@devicon\/react'/)
  assert.match(authGateSource, /import \{ ArrowLeft, Eye, EyeOff \} from 'lucide-react'/)
  assert.match(appSource, /import \{ AuthGate \} from '.\/AuthGate'/)
  assert.match(appSource, /<AuthGate>\s*<AppShell \/>\s*<\/AuthGate>/)
  assert.match(authSessionStoreSource, /window\.browserShell\.auth\.getSession\(\)/)
  assert.match(authSessionStoreSource, /window\.browserShell\.auth\.onChanged\(listener\)/)
  assert.match(authGateSource, /rendererAuthSessionStore/)
  assert.match(authGateSource, /React\.useSyncExternalStore\(/)
  assert.match(authGateSource, /if \(session\.authenticated\) return <>\{children\}<\/>/)
  assert.match(authGateSource, /React\.useState<AuthMode>\('signup'\)/)
  assert.match(authGateSource, /data-auth-mode=\{mode\}/)
  assert.match(authGateSource, /className="radius-auth-gate__credential-stack"/)
  assert.ok(
    authGateSource.indexOf('className="radius-auth-gate__credential-stack"') < authGateSource.indexOf('className="radius-auth-gate__title"')
      && authGateSource.indexOf('className="radius-auth-gate__title"') < authGateSource.indexOf('<span>Email</span>'),
    'title should live inside the credential stack so it moves with the first field',
  )
  assert.match(authGateSource, /className="radius-auth-gate__lower"/)
  assert.match(authGateSource, /function NuxAuthBackdrop\(\)/)
  assert.match(authGateSource, /function nuxAuthBackdropCellHash/)
  assert.match(authGateSource, /NUX_AUTH_BACKDROP_GRID_SIZE = 32/)
  assert.match(authGateSource, /className="radius-auth-gate__image-canvas"/)
  assert.match(authGateSource, /<NuxAuthBackdrop \/>/)
  assert.doesNotMatch(authGateSource, /radius-logo-mask radius-auth-gate__logo/)
  assert.match(authGateSource, /window\.browserShell\.auth\.passwordSignIn/)
  assert.match(authGateSource, /window\.browserShell\.auth\.passwordSignUp/)
  assert.match(authGateSource, /window\.browserShell\.auth\.verifyEmail/)
  assert.match(authGateSource, /type EmailVerificationState = \{/)
  assert.match(authGateSource, /result\.reason === 'email-verification-required'[\s\S]*setEmailVerification/)
  assert.match(authGateSource, /pendingAuthenticationToken: result\.pendingAuthenticationToken/)
  assert.match(authGateSource, /setPending\('verify-email'\)/)
  assert.match(authGateSource, /data-auth-step=\{emailVerification \? 'verify-email' : 'credentials'\}/)
  assert.match(authGateSource, /className="radius-auth-gate__back-button"/)
  assert.match(authGateSource, /<ArrowLeft aria-hidden="true"/)
  assert.match(authGateSource, /aria-label=\{emailVerification\.mode === 'signup' \? 'Back to create account' : 'Back to sign in'\}/)
  assert.match(authGateSource, /A verification code has been sent to/)
  assert.match(authGateSource, /<span>\{emailVerification\.email\}<\/span>/)
  assert.match(authGateSource, /<span>Verification code<\/span>/)
  assert.match(authGateSource, /autoComplete="one-time-code"/)
  assert.match(authGateSource, /function getPasswordAuthErrorMessage/)
  assert.match(authGateSource, /An account already exists for \$\{email\}/)
  assert.match(authGateSource, /use the Google or GitHub button/)
  assert.match(authGateSource, /That email and password do not match/)
  assert.match(authGateSource, /<span>Email<\/span>/)
  assert.match(authGateSource, /<span>Password<\/span>/)
  assert.match(authGateSource, /<span>Confirm Password<\/span>/)
  assert.doesNotMatch(authGateSource, /<span>Name<\/span>/)
  assert.doesNotMatch(authGateSource, /aria-label="Name"/)
  assert.match(authGateSource, /aria-label="Confirm Password"/)
  assert.match(authGateSource, /Passwords do not match/)
  assert.match(authGateSource, /type=\{showPassword \? 'text' : 'password'\}/)
  assert.match(authGateSource, /aria-label=\{showPassword \? 'Hide password' : 'Show password'\}/)
  assert.match(authGateSource, /aria-pressed=\{showPassword\}/)
  assert.match(authGateSource, /<Eye aria-hidden="true"/)
  assert.match(authGateSource, /<EyeOff aria-hidden="true"/)
  assert.ok(
    (authGateSource.match(/className="radius-auth-gate__password-toggle"/g) ?? []).length >= 2,
    'both password fields should have visibility toggles',
  )
  assert.match(authGateSource, /Create an account/)
  assert.match(authGateSource, /Sign in/)
  assert.doesNotMatch(authGateSource, /Continue with SSO/)
  assert.match(authGateSource, /className="radius-auth-gate__social-row"/)
  assert.match(workOSContractsSource, /'GitHubOAuth'/)
  assert.match(authGateSource, /const startGitHubAuth = React\.useCallback/)
  assert.match(authGateSource, /provider: 'GitHubOAuth'/)
  assert.match(authGateSource, /void startGitHubAuth\(\)/)
  assert.doesNotMatch(authGateSource, /provider: 'authkit'[\s\S]{0,120}pending === 'github'/)
  assert.doesNotMatch(authGateSource, /void startHostedAuth\('github'\)/)
  assert.match(authGateSource, /<GoogleOriginalIcon className="radius-auth-gate__provider-icon"/)
  assert.match(authGateSource, /<GithubOriginalIcon className="radius-auth-gate__provider-icon"/)
  assert.match(authGateSource, /Google/)
  assert.match(authGateSource, /GitHub/)
  assert.ok(
    authGateSource.indexOf('className="radius-auth-gate__social-row"') < authGateSource.indexOf('className="radius-auth-gate__signup"'),
    'account mode toggle should render below the social auth buttons',
  )
  assert.ok(
    authGateSource.indexOf('className="radius-auth-gate__lower"') < authGateSource.indexOf('className="radius-auth-gate__error"'),
    'auth errors should append below the credential and social controls',
  )
  assert.match(browserShellCssSource, /\.radius-auth-gate\s*\{/)
  assert.match(browserShellCssSource, /font-family: var\(--radius-font-display\)/)
  assert.match(browserShellCssSource, /text-transform: none/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__title \{[\s\S]*min-height: 1\.9rem;/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__title-row \{/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__back-button \{/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__hint \{/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__hint \{[\s\S]*display: grid;/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__card \{[\s\S]*position: relative;/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__card\[data-auth-step='verify-email'\] \.radius-auth-gate__credential-stack \{[\s\S]*align-content: start;/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__stack \{[\s\S]*gap: 0;/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__credential-stack \{[\s\S]*min-height: 300px;[\s\S]*align-content: end;/)
  assert.doesNotMatch(browserShellCssSource, /\.radius-auth-gate__card\[data-auth-mode='signin'\] \.radius-auth-gate__credential-stack/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__lower \{[\s\S]*display: grid;[\s\S]*gap: 12px;/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__confirm-slot/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__confirm-slot \{[\s\S]*grid-template-rows: 0fr;[\s\S]*min-height: 0;[\s\S]*margin-top: -12px;/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__confirm-slot\[data-visible='true'\] \{[\s\S]*grid-template-rows: 1fr;[\s\S]*min-height: 56px;[\s\S]*margin-top: 0;/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__field input:focus \+ span/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__field input:not\(:placeholder-shown\) \+ span/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__field input:focus \{[^}]*border-color: rgb\(0 0 0 \/ 0\.12\);[^}]*\}/)
  assert.doesNotMatch(browserShellCssSource, /\.radius-auth-gate__field input:focus \{[^}]*box-shadow:/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__password-toggle/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__social-row/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__provider-icon/)
  assert.match(browserShellCssSource, /height: 56px;/)
  assert.match(browserShellCssSource, /border-radius: 8px;/)
  assert.match(browserShellCssSource, /height: 40px;/)
  assert.match(browserShellCssSource, /padding: 0 18px;/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__primary \{[\s\S]*width: 100%;[\s\S]*max-width: none;/)
  assert.match(browserShellCssSource, /grid-template-columns: minmax\(0, 1fr\) minmax\(0, 1fr\)/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__signup \{[\s\S]*display: flex;[\s\S]*justify-content: center;[\s\S]*white-space: nowrap;/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__signup button \{[\s\S]*text-align: center;/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__error \{[\s\S]*position: absolute;[\s\S]*top: calc\(100% \+ 12px\);[\s\S]*right: 48px;[\s\S]*left: 48px;/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__error \{[\s\S]*border: 0;[\s\S]*background: transparent;[\s\S]*text-align: center;/)
  assert.match(browserShellCssSource, /@media \(max-width: 520px\) \{[\s\S]*\.radius-auth-gate__error \{[\s\S]*right: 28px;[\s\S]*left: 28px;/)
  assert.match(browserShellCssSource, /grid-template-columns: minmax\(480px, 1fr\) minmax\(420px, 1fr\)/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__image-pane \{[\s\S]*background: #1a1a1a;/)
  assert.match(browserShellCssSource, /\.radius-auth-gate__image-canvas \{[\s\S]*width: 100%;[\s\S]*height: 100%;/)
  assert.match(authGateAssetsCssSource, /FKGroteskTrial-Regular\.otf/)
  assert.match(authGateAssetsCssSource, /FKGroteskTrial-Medium\.otf/)
  assert.match(authGateAssetsCssSource, /--radius-font-display: 'Radius NUX FK Grotesk'/)
  assert.match(authGateAssetsCssSource, /--radius-font-sans: 'Radius NUX FK Grotesk'/)
  assert.doesNotMatch(authGateAssetsCssSource, /Atelia/)
  assert.doesNotMatch(authGateAssetsCssSource, /ocean_waves_auth\.png/)
  assert.doesNotMatch(authGateAssetsCssSource, /wildflower_trail_cliffs\.png/)
  assert.doesNotMatch(authGateAssetsCssSource, /cardboard_paper_texture\.png/)
  assert.doesNotMatch(authGateAssetsCssSource, /vintage-letter\.png/)
  assert.doesNotMatch(authGateAssetsCssSource, /wax-stamp\.png/)
  assert.doesNotMatch(authGateAssetsCssSource, /round-logo-on-white\.png/)
  assert.doesNotMatch(authGateAssetsCssSource, /logo_outlines\.svg/)
})

test('WorkOS login completion advances the NUX once the newtab page is ready', () => {
  assert.match(workOSContractsSource, /WORKOS_AUTH_LOGIN_COMPLETED_EVENT/)
  assert.match(workOSContractsSource, /WORKOS_AUTH_LOGIN_COMPLETED_STORAGE_KEY/)
  assert.match(authSessionStoreSource, /window\.sessionStorage\.setItem\(WORKOS_AUTH_LOGIN_COMPLETED_STORAGE_KEY, '1'\)/)
  assert.match(authSessionStoreSource, /window\.dispatchEvent\(new CustomEvent\(WORKOS_AUTH_LOGIN_COMPLETED_EVENT\)\)/)
  assert.match(authSessionStoreSource, /initialEventRevision === this\.eventRevision/)
  assert.match(authSessionStoreSource, /!options\.initial && !wasAuthenticated && session\.authenticated/)
  assert.match(authGateSource, /rendererAuthSessionStore\.acceptSession/)
  assert.doesNotMatch(authGateSource, /window\.browserShell\.auth\.onChanged/)
  assert.doesNotMatch(authGateSource, /window\.browserShell\.auth\.getSession/)

  assert.match(newtabCommandsSource, /NEWTAB_AUTH_COMPLETED_CHANNEL/)
  assert.match(newtabCommandsSource, /NEWTAB_AUTH_COMPLETED_DOM_EVENT/)
  assert.match(newtabPageContractSource, /\[NEWTAB_AUTH_COMPLETED_CHANNEL\]: channel<\{ authenticated: true \}>/)
  assert.match(newtabHostBridgeSource, /export function postAuthCompletedToNewtabPage/)
  assert.match(newtabHostBridgeSource, /fanOutInternalPageMessage\(wc, NEWTAB_AUTH_COMPLETED_CHANNEL/)
  assert.match(newtabPageSource, /\[NEWTAB_AUTH_COMPLETED_CHANNEL\]: \(payload\) =>/)
  assert.match(newtabPageSource, /new CustomEvent\(NEWTAB_AUTH_COMPLETED_DOM_EVENT/)

  assert.match(newtabCommandServiceSource, /private readonly readyTabIds = new Set<number>\(\)/)
  assert.match(newtabCommandServiceSource, /private consumePendingAuthCompleted\(/)
  assert.match(newtabCommandServiceSource, /storage\?\.getItem\(WORKOS_AUTH_LOGIN_COMPLETED_STORAGE_KEY\) === '1'/)
  assert.match(newtabCommandServiceSource, /binding\.manager\.list\(\)\.filter\(\(handle\) => this\.readyTabIds\.has\(handle\.id\)\)/)
  assert.match(newtabCommandServiceSource, /postAuthCompletedToNewtabPage\(handle as NewtabHostWebContents\)/)
  assert.match(newtabCommandServiceSource, /storage\?\.removeItem\(WORKOS_AUTH_LOGIN_COMPLETED_STORAGE_KEY\)/)
  assert.match(newtabCommandServiceSource, /eventTarget\.addEventListener\(WORKOS_AUTH_LOGIN_COMPLETED_EVENT, listener\)/)
  assert.match(newtabCommandServiceSource, /this\.readyTabIds\.add\(browserTabId\)/)
  assert.match(newtabCommandServiceSource, /this\.consumePendingAuthCompleted\(owner, generation, 'newtab-ready'\)/)
  assert.doesNotMatch(contentViewRuntimeSource, /readyNewtabIdsRef|consumePendingAuthCompletedForNux/)
})

test('WorkOS auth state remains reported by native settings', () => {
  assert.match(settingsSnapshotSource, /getWorkOSAuthSession/)
  assert.match(
    settingsSnapshotSource,
    /fields: workOSAuthSession\.authenticated && workOSAuthSession\.user/,
  )
  assert.match(settingsSnapshotSource, /actionPayload: \{ type: 'connect-workos-auth', screenHint: 'sign-in' \}/)
})

test('WorkOS auth session persists in SecureJsonStore without Electron safeStorage', () => {
  assert.match(workOSAuthSource, /import \{ SecureJsonStore \} from '\.\.\/storage\/secure-json-store'/)
  assert.match(
    workOSAuthSource,
    /new SecureJsonStore<WorkOSAuthStoreSchema>\(\{[\s\S]*fileName: 'workos-auth-session\.json'[\s\S]*validate: isWorkOSAuthStoreSchema/,
  )
  assert.doesNotMatch(workOSAuthSource, /import Store from 'electron-store'/)
  assert.doesNotMatch(workOSAuthSource, /safeStorage/)
  assert.doesNotMatch(workOSAuthSource, /encryptionKey/)
  assert.doesNotMatch(workOSAuthSource, /Radius Safe Storage/)
})

test('WorkOS signup errors identify the existing auth provider when possible', () => {
  assert.match(workOSVerifySource, /export async function getWorkOSUserIdentities/)
  assert.match(workOSVerifySource, /workos\.userManagement\.getUserIdentities\(userId\)/)
  assert.match(workOSSignupRouteSource, /getWorkOSUserIdentities/)
  assert.match(workOSSignupRouteSource, /case 'GoogleOAuth':\s+return 'Google'/)
  assert.match(workOSSignupRouteSource, /case 'GitHubOAuth':\s+return 'GitHub'/)
  assert.match(workOSSignupRouteSource, /An account already exists for \$\{email\} using \$\{providerList\}/)
  assert.match(workOSSignupRouteSource, /Continue with \$\{providerList\} instead/)
})

test('WorkOS password auth handles required email verification as a code step', () => {
  assert.match(workOSVerifySource, /export function getEmailVerificationPendingToken/)
  assert.match(workOSVerifySource, /collectWorkOSErrorRecords/)
  assert.match(workOSVerifySource, /'email_verification_required'/)
  assert.match(workOSVerifySource, /const seen = new Set<Record<string, unknown>>\(\)/)
  assert.match(workOSVerifySource, /const record = readRecord\(value\);\s+if \(!record \|\| seen\.has\(record\)\) return;\s+seen\.add\(record\);/)
  assert.match(workOSVerifySource, /pendingAuthenticationToken/)
  assert.match(workOSVerifySource, /pending_authentication_token/)
  assert.match(workOSVerifySource, /parseJsonRecord/)
  assert.match(workOSSignupRouteSource, /needsEmailVerification: true/)
  assert.match(workOSSignupRouteSource, /pendingAuthenticationToken/)
  assert.match(workOSSignupRouteSource, /email: normalizedEmail/)
  assert.match(workOSPasswordRouteSource, /needsEmailVerification: true/)
  assert.match(workOSPasswordRouteSource, /pendingAuthenticationToken/)
  assert.match(workOSPasswordRouteSource, /email: normalizedEmail/)
  assert.match(nativeSettingsBridgeSource, /export type NativeNuxAuthStep = 'credentials' \| 'verify-email'/)
  assert.match(nativeSettingsBridgeSource, /authStep\?: NativeNuxAuthStep/)
  assert.match(nativeSettingsBridgeSource, /\| \{ type: 'auth-verify-email'; code: string \}/)
  assert.match(nativeSettingsBridgeSource, /\| \{ type: 'auth-verification-back' \}/)
  assert.match(nativeSettingsBridgeSource, /if \(parsed\.type === 'auth-verify-email'\) \{[\s\S]*?const code = requiredString\(parsed\.code\)/)
  assert.match(mainProcessSource, /let nativeNuxPendingEmailVerification: \{[\s\S]*?pendingAuthenticationToken: string[\s\S]*?\} \| null = null/)
  assert.match(mainProcessSource, /result\.reason === 'email-verification-required'[\s\S]*?nativeNuxPendingEmailVerification = \{[\s\S]*?pendingAuthenticationToken: result\.pendingAuthenticationToken/)
  assert.match(mainProcessSource, /authStep: 'verify-email'[\s\S]*?email: verificationEmail/)
  assert.match(mainProcessSource, /async function handleNativeNuxVerifyEmail\(action: Extract<NativeNuxAction, \{ type: 'auth-verify-email' \}>\)/)
  assert.match(mainProcessSource, /verifyWorkOSAuthEmail\(\{[\s\S]*?pendingAuthenticationToken: pendingVerification\.pendingAuthenticationToken,[\s\S]*?code: action\.code/)
  assert.match(mainProcessSource, /function handleNativeNuxEmailVerificationBack\(\): void \{[\s\S]*?nativeNuxPendingEmailVerification = null/)
  assert.doesNotMatch(mainProcessSource, /authStep: 'verify-email',[^}]*pendingAuthenticationToken/)
  assert.match(nativeNuxSource, /RadiusNuxAuthIsVerificationStep/)
  assert.match(nativeNuxSource, /RadiusNuxAuthVerificationSubmitText/)
  assert.match(nativeNuxSource, /RadiusNuxAuthVerificationBackText/)
  assert.match(nativeNuxSource, /RadiusNuxAuthVerificationLayoutForPane/)
  assert.match(nativeNuxSource, /renderAuthFormSceneWithMode:\(NSString\*\)mode email:\(NSString\*\)email error:\(NSString\*\)error busy:\(BOOL\)busy authStep:\(NSString\*\)authStep/)
  assert.match(nativeNuxSource, /RadiusNuxDisplayText\(@"Verify email"\)/)
  assert.match(nativeNuxSource, /A verification code has been sent to/)
  assert.match(nativeNuxSource, /placeholder:@"Verification code"/)
  assert.match(nativeNuxSource, /submitAuthVerificationCode:/)
  assert.match(nativeNuxSource, /@"type" : @"auth-verify-email"/)
  assert.match(nativeNuxSource, /@"type" : @"auth-verification-back"/)
  assert.match(nativeNuxSource, /handleAuthTabKeyEquivalent/)
  // Return inside any auth field must submit the step's primary button rather
  // than falling through to NSTextField end-editing (which only re-selects text).
  assert.match(nativeNuxSource, /if \(\[phase isEqualToString:@"auth"\]\) \{[\s\S]*?return self\.authSubmitButton;/)
  assert.match(nativeNuxSource, /if \(primary\) \{[\s\S]*?button\.keyEquivalent = @"\\r";/)
  // Return in email/password advances to the next field; only the last field submits.
  assert.match(nativeNuxSource, /if \(\[self advanceAuthFieldForReturnKey\]\) return YES;/)
  assert.match(nativeNuxSource, /- \(BOOL\)advanceAuthFieldForReturnKey \{[\s\S]*?if \(index \+ 1 >= fields\.count\) return NO;[\s\S]*?\[self\.panel makeFirstResponder:nextField\];/)
  assert.match(nativeNuxSource, /authKeyboardNavigationFields/)
  assert.match(nativeNuxSource, /appendAuthKeyboardNavigationField:self\.authEmailField/)
  assert.match(nativeNuxSource, /appendAuthKeyboardNavigationField:self\.authPasswordField/)
  assert.match(nativeNuxSource, /appendAuthKeyboardNavigationField:self\.authConfirmField/)
  assert.match(nativeNuxSource, /appendAuthKeyboardNavigationField:self\.authVerificationCodeField/)
  assert.match(nativeNuxSource, /firstResponder == field \|\| firstResponder == field\.currentEditor/)
  assert.match(nativeNuxSource, /RadiusNuxTabNavigationDirectionForKeyEvent\(event\)/)
  assert.match(nativeNuxSource, /\[nextField selectText:self\]/)
  assert.match(nativeNuxSource, /handlePrimaryReturnKeyEquivalent:event\] \|\|[\s\S]*?handleAuthTabKeyEquivalent:event\] \|\|[\s\S]*?handleEmbeddedImportTabKeyEquivalent:event/)
  assert.match(nativeNuxAuthControlsSource, /if \(event\.clickCount >= 2\) \{[\s\S]*?\[self selectText:self\];[\s\S]*?return;/)
  assert.match(nativeNuxAuthControlsSource, /BOOL selectAllText = event\.clickCount >= 2;/)
  assert.match(nativeNuxAuthControlsSource, /NSUInteger inputLength = active\.stringValue\.length;/)
  assert.match(nativeNuxAuthControlsSource, /selectAllText \? NSMakeRange\(0, inputLength\) : NSMakeRange\(inputLength, 0\)/)
  assert.match(
    nativeNuxAuthControlsSource,
    /field\.font = secure\s+\? RadiusNuxSecureTextFont\(17\.0\)\s+: RadiusNuxSansFont\(17\.0, NSFontWeightRegular\);/,
  )
})

test('WorkOS OAuth identity linking routes email verification into the code step', () => {
  // WorkOS refuses to attach a new OAuth identity (e.g. GitHub after a Google
  // signup) until the user proves inbox access. The backend must hand the
  // pending token back instead of forcing a doomed OAuth restart, and both
  // sign-in surfaces must reuse the existing verify-email code step.
  assert.match(workOSExchangeRouteSource, /needsEmailVerification: true,\s+pendingAuthenticationToken,\s+email,\s+\} satisfies WorkOSAuthEmailVerificationRequiredResponse/)
  assert.match(workOSExchangeRouteSource, /if \(repair\?\.changed\) \{/)
  assert.doesNotMatch(workOSExchangeRouteSource, /Email verification is only supported for email\/password sign-in/)
  assert.doesNotMatch(workOSAuthSource, /Email verification is only supported for email\/password sign-in/)
  assert.match(workOSAuthSource, /class WorkOSAuthEmailVerificationRequiredError extends Error/)
  assert.match(workOSAuthSource, /if \(auth\.needsEmailVerification\) \{[\s\S]*?throw new WorkOSAuthEmailVerificationRequiredError\(\{[\s\S]*?pendingAuthenticationToken: auth\.pendingAuthenticationToken,[\s\S]*?email: auth\.email,/)
  assert.match(workOSAuthSource, /if \(error instanceof WorkOSAuthEmailVerificationRequiredError\) \{[\s\S]*?pendingEmailVerification: error\.pendingEmailVerification,/)
  assert.match(workOSMainSource, /if \(callbackResult\.pendingEmailVerification\) \{[\s\S]*?success: false,[\s\S]*?pendingEmailVerification: callbackResult\.pendingEmailVerification,/)
  assert.match(workOSContractsSource, /success: false\s+error: string[\s\S]*?pendingEmailVerification\?: BrowserShellWorkOSAuthPendingEmailVerification/)
  assert.match(mainProcessSource, /showNativeNuxOAuthEmailVerification\(bridge, result\.pendingEmailVerification, action\.mode, action\.email\)/)
  assert.match(mainProcessSource, /function showNativeNuxOAuthEmailVerification\([\s\S]*?nativeNuxPendingEmailVerification = \{[\s\S]*?pendingAuthenticationToken: verification\.pendingAuthenticationToken,[\s\S]*?authStep: 'verify-email'/)
  assert.equal((authGateSource.match(/if \(result\.pendingEmailVerification\) \{\s+setEmailVerification\(\{/g) ?? []).length, 2)
  // Settings has no code-entry UI: it hands the pending token to the AuthGate
  // over the auth-changed channel instead of dropping it.
  assert.match(workOSMainSource, /export function handOffWorkOSAuthPendingEmailVerification\(/)
  assert.match(settingsRouterSource, /handOffWorkOSAuthPendingEmailVerification\(result\.pendingEmailVerification\)/)
  assert.match(authGateSource, /pendingEmailVerification=\{session\.pendingEmailVerification \?\? null\}/)
  assert.match(authGateSource, /externalEmailVerification\?\.pendingAuthenticationToken/)
})

test('WorkOS sign-out clears local state without opening an external logout error page', () => {
  assert.match(workOSMainSource, /async function signOutWorkOSBrowserSession/)
  assert.match(workOSMainSource, /fetch\(url, \{[\s\S]*redirect: 'manual'/)
  assert.match(workOSMainSource, /await signOutWorkOSBrowserSession\(sessionId\)/)
  assert.match(workOSMainSource, /await clearSession\(\)[\s\S]*await emitWorkOSAuthChanged\(\)/)
  assert.doesNotMatch(workOSMainSource, /shell\.openExternal\(getLogoutUrl\(sessionId\)\)/)
})

test('WorkOS in-app sign-in deduplicates callbacks and preserves NUX focus behavior', () => {
  assert.match(workOSMainSource, /const handledWorkOSAuthCallbackUrls = new Map<string, number>\(\)/)
  assert.match(workOSMainSource, /export function shouldHandleWorkOSAuthOpenUrlCallback\(url: string\): boolean/)
  assert.match(workOSMainSource, /callback-url:open-url-ignored-already-handled/)
  assert.match(workOSMainSource, /rememberHandledWorkOSAuthCallbackUrl\(rawUrl\)/)
  assert.match(workOSMainSource, /if \(options\.focusFirstWindowOnSuccess !== false\) \{\s*focusFirstWindow\(\)\s*\}/)
  assert.match(mainProcessSource, /shouldHandleWorkOSAuthOpenUrlCallback/)
  assert.match(mainProcessSource, /if \(!shouldHandleWorkOSAuthOpenUrlCallback\(url\)\) return/)
  assert.match(workOSMainSource, /focusSourceWindowOnClose: options\.focusFirstWindowOnCallback !== false/)
  assert.match(
    mainProcessSource,
    /signInToWorkOSAuth\([\s\S]{0,500}provider: action\.provider[\s\S]{0,500}focusFirstWindowOnCallback: false,[\s\S]{0,120}surface: 'nux'/,
  )
  assert.doesNotMatch(workOSAuthSource, /inflightCallbacks/)
  assert.doesNotMatch(workOSAuthSource, /callbackResults/)
})

test('WorkOS uses the default browser on sign-in pages and supports the popup for other surfaces', () => {
  assert.match(builderConfigSource, /protocols:[\s\S]*name: Radius WorkOS Auth[\s\S]*schemes:[\s\S]*- radius-workos-auth/)
  assert.doesNotMatch(packageJsonSource, /ensure-workos-auth-dev-protocol/)
  assert.match(workOSMainSource, /openAuthWindow\?: \(/)
  assert.match(workOSMainSource, /sign-in:radius-window:start/)
  assert.match(workOSMainSource, /await runtime\.openAuthWindow\(url, \{/)
  assert.doesNotMatch(workOSMainSource, /provider === 'GitHubOAuth'[\s\S]{0,80}external-browser/)
  assert.doesNotMatch(workOSMainSource, /startMacAuthSession/)
  assert.match(workOSMainSource, /shell\.openExternal\(url\)/)
  assert.match(workOSMainSource, /sign-in:external-browser:start/)
  assert.match(workOSMainSource, /if \(runtime\.openAuthWindow && !options\.openInDefaultBrowser\)/)
  assert.match(workOSMainSource, /signIn: \(request\) => signInToWorkOSAuth\(request, \{ openInDefaultBrowser: true \}\)/)
  assert.match(mainProcessSource, /surface: 'nux',\s+openInDefaultBrowser: true,\s+onExternalCallback:/)
  assert.match(mainProcessSource, /function openWorkOSAuthPagePopup\(/)
  assert.match(mainProcessSource, /const popupWindow = new BrowserWindow\(\{/)
  assert.match(mainProcessSource, /const WORKOS_AUTH_POPUP_PARTITION = 'persist:radius-workos-auth'/)
  assert.match(mainProcessSource, /partition: WORKOS_AUTH_POPUP_PARTITION/)
  assert.ok(
    mainProcessSource.indexOf('popupWindow.destroy()')
      < mainProcessSource.indexOf('resolveAfterTeardown()', mainProcessSource.indexOf('popupWindow.destroy()')),
    'OAuth popup must be destroyed before the callback result resolves',
  )
  assert.match(mainProcessSource, /popupWindow\.webContents\.setWindowOpenHandler/)
  assert.match(mainProcessSource, /targetEvents\.on\('will-navigate', onWillNavigate\)/)
  assert.match(mainProcessSource, /isWorkOSAuthCallbackUrl\(rawUrl\)/)
  assert.match(mainProcessSource, /openAuthWindow: openWorkOSAuthPagePopup/)
  assert.match(workOSMainSource, /signal\?: AbortSignal/)
  assert.match(mainProcessSource, /options\.signal\?\.addEventListener\('abort', onAbort/)
  assert.match(mainProcessSource, /const onAbort = \(\) => settle\(\{ type: 'canceled' \}\)/)
  assert.doesNotMatch(
    mainProcessSource,
    /function openWorkOSAuthPagePopup\([\s\S]*?createAndRegisterManagedWindow\([\s\S]*?function installPagePopupCompletionMonitor/,
  )
  assert.match(workOSContractsSource, /pendingExternalBrowser\?: boolean/)
  assert.match(workOSContractsSource, /pendingEmailVerification/)
  assert.doesNotMatch(authGateSource, /if \([^)]*pendingExternalBrowser/)
  assert.match(authGateSource, /startEmailVerification/)
  assert.match(authGateSource, /Verification code/)
  assert.match(authGateSource, /verifyEmail/)
  assert.match(workOSMainSource, /callback-url:open-url-received/)
  assert.match(mainProcessSource, /app\.on\('open-url'[\s\S]{0,160}isWorkOSAuthCallbackUrl\(url\)/)
  assert.match(mainProcessSource, /extractWorkOSAuthCallbackUrlsFromArgv\(process\.argv\)/)
  assert.match(
    workOSAuthSource,
    /await updateWorkOSAuthStore\(\(current\) => \(\{[\s\S]*pkce: \{[\s\S]*provider,[\s\S]*loginHint[\s\S]*providerRetryCount/,
  )
  assert.match(workOSAuthSource, /new SecureJsonStore<WorkOSAuthStoreSchema>/)
  assert.doesNotMatch(workOSAuthSource, /safeStorage/)
  assert.doesNotMatch(workOSAuthSource, /electron-store/)
  assert.match(secureJsonStoreSource, /safeStorage\.encryptStringAsync/)
  assert.match(secureJsonStoreSource, /safeStorage\.decryptStringAsync/)
  assert.match(secureJsonStoreSource, /safeStorage\.encryptString\(/)
  assert.match(secureJsonStoreSource, /safeStorage\.decryptString\(/)
  assert.match(secureJsonStoreSource, /refusing to write plaintext/)
  assert.doesNotMatch(secureJsonStoreSource, /fs\.writeFile\(filePath,\s*(plaintext|Buffer\.from\(plaintext\))/)
  assert.match(workOSAuthSource, /workos\.userManagement\.getAuthorizationUrl\(\{[\s\S]*provider,[\s\S]*state,/)
  assert.doesNotMatch(workOSAuthSource, /prompt/)
  assert.match(workOSAuthSource, /expectedAuthenticationMethod/)
  assert.match(workOSAuthSource, /pendingEmailVerification/)
  assert.match(workOSAuthSource, /retryAuthentication/)
  assert.match(workOSAuthSource, /callback:oauth-email-verification-bypassed:retry/)
  assert.match(workOSAuthSource, /callback:email-verification-required/)
  assert.match(workOSAuthSource, /MAX_PROVIDER_MISMATCH_RETRIES/)
  assert.match(workOSAuthSource, /shouldRetryProviderAfterAuthenticationMethodMismatch/)
  assert.match(workOSAuthSource, /getLogoutUrl\(brokerSessionId, retryAuthorizationUrl\)/)
  assert.match(workOSMainSource, /callback-url:retry-authorization:start/)
  assert.match(workOSMainSource, /openWorkOSAuthorizationUrl\(result\.retryExternalUrl/)
  assert.match(workOSMainSource, /callbackResult\.retryExternalUrl[\s\S]*pendingExternalBrowser: true/)
  assert.match(workOSExchangeRouteSource, /getEmailVerificationPendingToken/)
  assert.match(workOSExchangeRouteSource, /isTrustedOAuthAuthenticationMethod/)
  assert.match(workOSExchangeRouteSource, /markWorkOSUserEmailVerifiedByEmail/)
  assert.match(workOSExchangeRouteSource, /oauth-email-verification-bypassed/)
  assert.match(workOSExchangeRouteSource, /needsEmailVerification: true/)
  assert.doesNotMatch(workOSMainSource, /native-auth-session/)
})

test('WorkOS OAuth logs one redacted attempt across renderer, popup, exchange, and window teardown', () => {
  assert.match(workOSContractsSource, /debugRequestId\?: string/)
  assert.match(authGateSource, /debugRequestId = `oauth-google-\$\{crypto\.randomUUID\(\)\}`/)
  assert.match(workOSMainSource, /attemptId: request\.debugRequestId\?\.trim\(\) \|\| `oauth-\$\{randomUUID\(\)\}`/)
  assert.match(workOSAuthDebugSource, /new AsyncLocalStorage<WorkOSAuthDebugContext>\(\)/)
  assert.match(workOSAuthDebugSource, /!app\.isPackaged \|\| process\.env\.RADIUS_WORKOS_AUTH_DEBUG === '1'/)
  assert.match(workOSAuthDebugSource, /console\.info\(AUTH_LOG_PREFIX, JSON\.stringify\(payload\)\)/)
  assert.match(mainProcessSource, /log\('constructed'/)
  assert.match(mainProcessSource, /log\('callback-detected'/)
  assert.match(mainProcessSource, /log\('teardown:destroy-complete'/)
  assert.match(mainProcessSource, /observeWindowCloseDiagnostics\(window,/)
  assert.match(mainProcessSource, /main:window-all-closed:quit-request/)
  assert.match(workOSAuthSource, /callback:exchange:start/)
  assert.match(workOSMainSource, /auth-changed:window-send:start/)
  assert.match(
    mainProcessSource,
    /log\('callback-detected', \{\s*navigation: workOSAuthPopupUrlSummary\(rawUrl\)/,
  )
})

test('closing the sole OAuth BrowserWindow does not quit while native startup NUX owns the app', () => {
  assert.match(
    mainProcessSource,
    /app\.on\('window-all-closed'[\s\S]{0,500}if \(startupNativeNuxInProgress && !appQuitRequested\) \{[\s\S]{0,300}focusNuxWindow\(\)[\s\S]{0,300}if \(nativeNuxFocused\) return/,
  )
  const guardIndex = mainProcessSource.indexOf("main:window-all-closed:native-nux-guard")
  const quitIndex = mainProcessSource.indexOf("main:window-all-closed:quit-request")
  assert.ok(guardIndex >= 0 && guardIndex < quitIndex, 'native NUX guard must run before app.quit()')
})

test('the local auth backend survives detached terminals and stale listeners are restarted', () => {
  assert.match(websiteDevServerSource, /stdio: \['ignore', 'pipe', 'pipe'\]/)
  assert.match(websiteDevServerSource, /function drainAndForward\(source, destination, isWritable\)/)
  assert.match(websiteDevServerSource, /process\.stdout\.on\('error'/)
  assert.match(websiteDevServerSource, /process\.stderr\.on\('error'/)
  assert.match(rootMakefileSource, /BACKEND_IS_LOCAL=0/)
  assert.match(rootMakefileSource, /Found unresponsive local website backend on port/)
  assert.match(rootMakefileSource, /BACKEND_READY" -eq 0[\s\S]*?BACKEND_IS_LOCAL" -eq 1/)
  assert.match(rootMakefileSource, /\/api\/anthropic/)
  assert.match(rootMakefileSource, /"endpoint":"\/api\/anthropic\/v1\/messages"/)
  assert.match(rootMakefileSource, /Refusing to launch against an unidentified or unresponsive service/)
  assert.match(rootMakefileSource, /kill -TERM "-\$\$_pgid"/)
})
