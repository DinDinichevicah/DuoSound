# DuoSound Android — implementation plan

Status: PWA foundation added; Android packaging not generated yet.
Website: https://duosound.onrender.com/
Proposed Android application ID: `com.duosound.app`

## Chosen approach: Trusted Web Activity (TWA)

DuoSound remains one web product. The Android application launches the production website in a Trusted Web Activity backed by the user's browser. It does not create a second frontend, API, database, or account system.

Why TWA instead of an embedded Android WebView:
- The existing Google OAuth flow must not run inside an embedded WebView. Google blocks OAuth authorization in embedded user agents.
- TWA renders the actual website using the browser, so the existing same-origin API and browser session remain the source of truth.
- The official YouTube IFrame Player continues to run in a supported browser environment rather than being embedded in a second WebView.
- The website can continue to be deployed independently; the APK is a lightweight launcher for the same product.

## Current foundation

- `manifest.webmanifest` describes the standalone app entry point.
- `sw.js` is registered from `app.html`.
- The service worker intentionally does not cache requests or responses. OAuth, account data, API responses and media must continue to follow normal browser network/security behavior.
- The root Dockerfile copies the manifest, service worker and icon into the production static directory.
- Forest visual QA path filters include the PWA assets.

## Remaining implementation steps

1. Generate the Android TWA project with Bubblewrap from the deployed manifest.
2. Add Android launcher resources and a stable application ID.
3. Create a persistent signing key outside the repository and configure it as protected GitHub Actions secrets. Never commit a release keystore or passwords.
4. Build a debug APK in CI first; then create a signed release APK once signing secrets are configured.
5. Publish the Digital Asset Links statement at `/.well-known/assetlinks.json` using the SHA-256 fingerprint of the actual release signing certificate. Until this association is valid, Chrome may show a Custom Tab toolbar instead of a verified fullscreen TWA.
6. Test install, launch, navigation/back behavior, Google sign-in, account persistence, YouTube IFrame playback, forest rendering, local library behavior and Android media controls on a real device.
7. Confirm Render serves `/manifest.webmanifest`, `/sw.js`, `/icons/duosound.svg` and `/.well-known/assetlinks.json` with correct content types and paths.

## Important constraints and open checks

- TWA content is browser-owned. The native host app does not directly read the web page's cookies or localStorage.
- The existing Google OAuth callback currently returns to the website. This is compatible with a browser-backed TWA flow; do not move OAuth into an embedded WebView.
- Background playback and notification controls must be verified on actual Android/Chrome versions. Browser Media Session support is not proof that every device exposes identical controls.
- Local audio files currently live in browser IndexedDB. Do not promise that a browser library is automatically shared with Android's system file picker or native storage.
- Keep YouTube playback within the official YouTube IFrame Player. Do not extract or proxy YouTube audio.
- The APK should be distributed directly to the user via Telegram, not published to Google Play unless that decision changes.

## Build status

No APK is claimed to exist yet. The repository now contains the first PWA packaging prerequisites; Android project generation, signing, Digital Asset Links and device QA remain.
