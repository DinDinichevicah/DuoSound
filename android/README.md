# DuoSound Android TWA

This directory contains the Bubblewrap Trusted Web Activity configuration for the existing DuoSound website.

- Android application ID: `com.duosound.app`
- Website origin: `https://duosound.onrender.com`
- Entry point: `/?source=android`
- Browser fallback: Custom Tabs (not an embedded WebView)

## Generate the Android project

Install Node.js 20+, Java 17 and Android command-line tools, then run:

```bash
npm install --global @bubblewrap/cli
bubblewrap update --manifest=android
```

Bubblewrap generates the Android Gradle project from `twa-manifest.json`. Then run `bubblewrap build --manifest=android`.

## Signing and Digital Asset Links

The permanent signing key is stored **encrypted** (AES-256) as `duosound-upload-key.keystore.enc`. It opens only with the password saved in the GitHub secret `ANDROID_KEYSTORE_PASSWORD`. The plain keystore must never be committed (`.gitignore` blocks it). Keep a separate backup of the key and its password: if either is lost, the app can no longer be updated over an installed copy.

The key fingerprint (public, not secret) is built into `stats-server/server.js` and served at `/.well-known/assetlinks.json`, so the installed app opens full-screen without the browser bar. Without the secret the workflow signs with a temporary test key instead.

## Device QA

Test Google sign-in, account persistence, navigation/back, YouTube IFrame playback, forest rendering, and Android media controls on a physical Android device. A successful build alone does not establish background playback or media-control behavior.
