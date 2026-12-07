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

Do not commit a keystore or passwords. The release keystore must be created once, backed up securely, and stored as protected CI secrets before making distributable release builds. The same key must be used for every update.

After the release certificate exists, add its SHA-256 fingerprint to `twa-manifest.json` with Bubblewrap's `fingerprint add` command and publish the generated Digital Asset Links JSON at `/.well-known/assetlinks.json` on the website origin. Until that exact certificate/package association is live, Chrome may display the Custom Tab toolbar instead of a verified fullscreen TWA.

## Device QA

Test Google sign-in, account persistence, navigation/back, YouTube IFrame playback, forest rendering, and Android media controls on a physical Android device. A successful build alone does not establish background playback or media-control behavior.
