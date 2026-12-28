# Shadow mobile client

This package wraps the shared `app/` renderer with Capacitor. It is a **client
of an already-running Main**, not a Node runtime, Main, Child executor, shell
worker, or offline agent. Native platform sources are checked in; the Capacitor
8.5.2 CLI generated the Android and iOS/SPM projects. Only bundled renderer assets
are loaded. Do not add `server.url`, arbitrary navigation, TLS certificate bypasses, or a downloaded web application.

`app.shadow.mobile` is a development publisher identifier. **Choose and register
the definitive publisher-owned Android application ID and Apple bundle ID before
a store release**, then update the Capacitor config, Android namespace/application
ID and Java package, Xcode bundle ID, signing profile, and workflow profile check
together. An already published app cannot freely change identity.

Upgrade the bundled app and Main together. Live updates require authenticated
`POST /api/live/ws` with the paired bearer followed by a WebSocket upgrade on
the same path using a one-use proof, never the bearer. Older SSE clients are
unsupported. See [phone listener and WSS proxy requirements](../docs/mobile.md).

## Encrypted Android connection

Use **Create encrypted Android invitation** in Main's phone settings. Paste the complete `Shadow-Phone/2` invitation in the Android app on the same LAN without enabling LAN HTTP. This requires the matching Main with encrypted connections enabled. See [phone access, route refresh, revocation and private Relay](../docs/mobile.md#android-encrypted-phone-access-over-iroh). The `ShadowIroh` Capacitor plugin uses the official `computer.iroh:iroh-android:2.0.0` bindings; its separate Keystore-protected endpoint identity is never exported to the WebView. No desktop execution capability is registered.

For an installable **internal test APK**, run `pnpm mobile:build` then `cd mobile/android` and `sh gradlew --no-daemon :app:assembleInternal` (`gradlew.bat` on Windows). The APK under `app/build/outputs/apk/internal/` is non-debuggable but signed with the local Android debug key. This is not publisher signing. Use the same local signing identity for updates. Use `:app:testDebugUnitTest` for native connection policy tests.

## Connect via the separate HTTP(S) listener (iOS or compatible Android clients)

No environment variables are needed on Main: open **Nodes → Phone access** in
the authorized desktop app, acknowledge unencrypted LAN HTTP, and enable access.
Use its automatically selected address and generated pairing code in this app;
enable **Allow LAN HTTP** here too. Main saves the opt-in, restores the listener
on restart, and exposes session disconnect controls. The desktop management
entry stays local. See [phone access and HTTPS deployment](../docs/mobile.md).
Main never changes your system firewall. Do not forward the phone port publicly.

Pairing codes are single-use and expire in five minutes. A successfully paired
phone has no fixed authorization expiry and stays paired across normal Main and
phone app restarts, until removed on Main or disconnected on the phone. The
version-2 credential explicitly records `expiresAt: null` inside the existing
native secure-storage container; do not change the Keychain account/service,
Keystore alias or encrypted-envelope version for this protocol change. Valid old
version-1 credentials are accepted and migrate only after authenticated
verification by the new Main. Expired or lost old in-memory grants require one
new pairing. Install an updated phone app for the new protocol. File-access
tickets still expire after one minute. Offline disconnect clears the local
credential but cannot confirm remote revocation; remove the session on Main too.

## Reproducible setup and build

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm mobile:build
pnpm mobile:check
pnpm test:mobile
```

Requirements:

| Tool | Version / requirement |
| --- | --- |
| Node / pnpm | Node 24.15+ / pnpm 12.3.1 (root manifest) |
| Capacitor core, CLI, Android, iOS | Exactly 8.5.2 |
| Capacitor App lifecycle plugin | Exactly 8.1.1 |
| Android | JDK 21, SDK platform/build-tools 36, Gradle wrapper 8.14.3, AGP 8.13.0, min SDK 24 |
| iOS | macOS with Xcode 26; deployment target iOS 15; Swift Package Manager, no CocoaPods |

The build command runs Vite with `--mode mobile --outDir dist-mobile`, records a
mobile-only build marker in `app/dist-mobile`, then runs `cap sync` for both
projects. Capacitor's `webDir` is `../app/dist-mobile`. This output is isolated
from `app/dist`, which Main serves to normal browser clients: a mobile build must
never replace that web application. No backend build is included.
CI can use `pnpm --filter @shadow/mobile build:web` to generate only this
mode-specific web bundle, then sync it on each native runner.
`pnpm mobile:sync` accepts only a marked mobile bundle. `sync` must run after every renderer/dependency change
and before native compilation. It regenerates Capacitor config, plugin lists,
web assets, Gradle dependency paths, and the SPM package. Never commit copied web
assets, native build outputs, signing keys, or machine-specific SDK paths.

```sh
pnpm mobile:android # Build web assets, sync, compile an Android release APK
pnpm mobile:ios     # Build web assets, sync, compile an unsigned iOS simulator app (macOS)
# Equivalent explicit package commands:
pnpm --filter @shadow/mobile build:android
pnpm --filter @shadow/mobile build:ios
```

These commands perform native toolchain preflight and **exit nonzero** if a
required tool is missing or native compilation fails. Android requires
`ANDROID_HOME` (or `ANDROID_SDK_ROOT`) pointing to the SDK with platform 36 and
build-tools 36.0.0, plus JDK 21 on `JAVA_HOME`/`PATH`. iOS requires macOS, selected
Xcode 26+, and its iOS Simulator SDK. They do not merely open an IDE or report
success when an IDE cannot launch. To work interactively, open `mobile/android`
in Android Studio or `mobile/ios/App/App.xcodeproj` in Xcode yourself.

Direct native validation after `mobile:build`:

```sh
# Windows: use .\gradlew.bat in mobile\android.
cd mobile/android
bash gradlew --no-daemon :app:assembleRelease :app:assembleDebugAndroidTest :app:lintRelease
# With a disposable Android emulator/device connected:
bash gradlew --no-daemon :app:connectedDebugAndroidTest

# macOS, from repository root:
xcodebuild -project mobile/ios/App/App.xcodeproj -scheme App \
  -configuration Release -sdk iphonesimulator \
  -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath mobile/ios/DerivedData CODE_SIGNING_ALLOWED=NO build
```

The APK without signing inputs is **unsigned**, not installable distribution.
The simulator `.app` is **not** a device IPA. `mobile:check` and `test:mobile`
validate source/configuration contracts; they do not compile native languages,
exercise Keychain/Keystore, or establish device/browser parity.

## Credential bridge

The renderer registers `ShadowCredentials` with Capacitor and uses only:

```ts
get(): Promise<{ value: string | null }>
set(options: { value: string }): Promise<void>
remove(): Promise<void>
```

One opaque UTF-8 record is limited to 16 KiB. Android stores an AES-256-GCM
envelope in private SharedPreferences and keeps its key in Android Keystore.
The record is explicitly excluded from cloud backup and device transfer;
application backup is also disabled. Removal deletes both record and key.
iOS uses a non-synchronizing Keychain generic password with
`AfterFirstUnlockThisDeviceOnly` accessibility. It may survive uninstall on the
same device; Disconnect must remove it. Neither platform silently falls back to
plaintext or weaker storage when a key, record, or native plugin fails.

The plugin is app-local: Android registers it before bridge initialization;
iOS uses a custom bridge view controller registered in the main storyboard and
includes both Swift source files in the Xcode target. The message composer uses the system photo/video picker and
requests microphone access for audio attachments. Android delegates photos and
videos to camera apps without a camera permission. iOS declares camera,
microphone and local-network usage descriptions. No broad storage permission
is requested.
Native protected storage protects the persisted secret, not JavaScript executing
inside a compromised renderer; authentication and authorization remain Main's
responsibility.

Before distribution, run device tests for empty/get/set/remove/restart, a
16-KiB Unicode boundary and oversize rejection, locked-device behavior, corrupt
Android ciphertext/missing key, backup/restore exclusion, explicit disconnect,
and resume reconnect on both platforms. Keychain/Keystore failure must remain a
visible pairing error. Trusted HTTPS is the default for connections; do not work
around self-signed or expired certificates by weakening TLS.

## CI artifacts and signing

Use the **Shadow release build** workflow (`.github/workflows/release-check.yml`)
and select `mobile` or `all` for a branch test build. Relevant pull requests
automatically validate all targets; ordinary pushes do not start a second
release run. `mobile-release.yml` now contains reusable native jobs, not a
separate manual entrypoint. GitHub-hosted runners supply the native SDKs; local
Android or iOS toolchains are not required for this CI path:

* Ubuntu compiles the unsigned release APK and Android device-test APK, and runs
  lint. The device tests cover actual Keystore storage, round trips, removal,
  UTF-8 limits, corrupt records, and missing keys; run them on a disposable
  device/emulator with `:app:connectedDebugAndroidTest` (not run by CI).
* macOS/Xcode 26 compiles a release simulator app without code signing.
* Typechecks and the mobile-mode Vite build run once in shared preparation.
  Both native platforms verify that same-run bundle, sync Capacitor and run the
  mobile suite. Linux uses Xvfb so the
  renderer tests execute instead of silently skipping for a missing display.
* Artifacts are accurately named `android-unsigned-validation-apk` and
  `ios-simulator-validation`, retained for 14 days. Neither is store distribution.

pnpm/Electron downloads, Gradle's user home/build cache and Swift package
downloads are cached. Gradle validation enables `--build-cache`; signed jobs
only read native caches. Swift's cache does not include compiled Xcode
DerivedData, credentials, profiles or signed products. Installed `node_modules`
and mobile/desktop web bundles are never interchanged. See the
[shared build and cache boundaries](../docs/release.md#shared-build-and-cache-boundaries).

Only an explicit manual dispatch of **Shadow release build**, selecting
`mobile`/`all` with `signed_android` or `signed_ios`, enables a
signed job after its native validation passes. Configure the GitHub environment
**`mobile-release` with protected reviewers and trusted branch restrictions**;
PR validation never receives signing secrets. Missing secrets fail the requested
job instead of producing an unsigned file labeled as signed.

Android environment secrets:

* `SHADOW_ANDROID_KEYSTORE_BASE64`: base64-encoded upload keystore.
* `SHADOW_ANDROID_STORE_PASSWORD`, `SHADOW_ANDROID_KEY_ALIAS`,
  `SHADOW_ANDROID_KEY_PASSWORD`: its credentials.

The signed artifacts are `android-signed-release-aab` (store) and
`android-signed-direct-apk` (GitHub distribution). For local signing set the
three credential environment variables and `SHADOW_ANDROID_KEYSTORE_PATH` to an
absolute path, then run `:app:bundleRelease`. All four signing variables must be
present together. `SHADOW_BUILD_NUMBER` overrides Android's development
`versionCode` (default 3); CI uses the workflow run number.

### Android in-app updates (sideloaded APKs)

Use `:app:assembleDirect` with the signing inputs above for a publisher-signed
APK. Increment `versionName` in `android/app/build.gradle` (stable `X.Y.Z`)
and use a strictly increasing `SHADOW_BUILD_NUMBER`. Extract the signed APK
from the Actions artifact and attach **`Shadow-X.Y.Z-android.apk`** to a public
non-prerelease `vX.Y.Z` or `X.Y.Z` in `ci010/shadow`. The workflow does not
publish automatically. Keep the application ID and signing certificate fixed.
A locally debug-signed internal install cannot upgrade to a differently signed
publisher build; do not uninstall without accounting for loss of local data.

Direct, internal and debug APKs check the 30 most recent GitHub releases once
on activity startup by default. Use the phone connection settings to toggle
this or check manually. The native prompt shows the newest matching version,
size and release notes. Only after confirmation does Shadow download into
private cache and check the GitHub SHA-256 digest, size, package, version name,
increasing version code and installed signing certificates. Allow installation
from Shadow if Android asks, then confirm in the system installer. A cancelled
or interrupted download must be restarted. Store `release` builds do not
register this bridge or request package installation permission.

iOS environment secrets:

* `SHADOW_IOS_CERTIFICATE_BASE64`: exported Apple Distribution certificate with
  private key, in PKCS#12 format.
* `SHADOW_IOS_CERTIFICATE_PASSWORD`: the nonempty PKCS#12 password.
* `SHADOW_IOS_PROFILE_BASE64`: matching **App Store** provisioning profile.
* `SHADOW_IOS_TEAM_ID`: Apple Developer team ID.

The workflow checks profile team, bundle identity, and distribution type, imports
the certificate into a dedicated runner keychain, archives for a generic iOS
device, and exports using `app-store-connect` manual signing. The artifact is
`ios-app-store-signed-ipa`. The build number uses the workflow run number.
Signing material is removed in an unconditional cleanup step. No store upload
or publication occurs. Ensure build numbers exceed existing store versions,
including when moving between workflows/repositories.

Store publication still requires definitive publisher identifiers, developer
accounts, privacy disclosures, export-compliance decisions, store metadata,
review, signed-device testing, and operational Main connectivity. CI compilation
and a signed artifact do not prove release readiness or background execution.

## Artwork

Regenerate the Android launcher PNGs from `app/src/assets/shadow-logo.png` with
`node scripts/android-icons.ts`. The adaptive layer fills the launcher mask;
legacy and round PNGs have their own silhouettes. Verify with
`node --test scripts/android-icons_test.ts`. The iOS icon and splash resources
use the PWA artwork on opaque backgrounds. These are build inputs, not a separate mobile UI.
Revisit high-resolution publisher artwork before store submission.

## Explicit trusted-LAN HTTP (unencrypted)

Prefer HTTPS. For an isolated trusted LAN only, start Main with
`SHADOW_MOBILE_ALLOW_LAN_HTTP=1`, `SHADOW_MOBILE_ORIGIN=http://192.168.1.10:3125`
and `SHADOW_MOBILE_PORT=3125` (substitute the actual local interface IP).
This requires a Main restart; it binds only the mobile ingress to that IP, not
the owner/admin gateway. Without this opt-in HTTPS still requires a loopback TLS
reverse proxy. Generate a fresh one-use code with the trusted Main CLI; also set
`SHADOW_MOBILE_ALLOW_LAN_HTTP=1` in the CLI process so it explicitly accepts the
private HTTP address returned by Main.
On the phone explicitly check **Allow LAN HTTP**, enter the same origin and pair.
Only RFC1918 IPv4, 127/8 loopback, IPv6 ULA and ::1 numeric literals are accepted;
DNS names, public IPs and link-local addresses are rejected. Peer addresses come
from TCP, never forwarded headers. No HTTPS error triggers HTTP fallback.

HTTP exposes pairing codes, bearer credentials, conversations and files to network
observation or tampering. Secure storage does not protect traffic. Disconnect and
re-pair with HTTPS after testing; the HTTP opt-in is saved only with that exact
origin's secure credential record and defaults off for new pairing.
Android must permit cleartext and mixed content for dynamic LAN IPs; this is a
platform capability, not authorization. The application origin/peer validation
and redirect rejection remain enforced. iOS uses NSAllowsLocalNetworking only,
not NSAllowsArbitraryLoads; real iOS LAN behavior requires device validation.
