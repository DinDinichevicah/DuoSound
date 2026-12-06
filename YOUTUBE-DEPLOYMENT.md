# DuoSound YouTube integration deployment

## Render services

The static website and Node API are separate deployables:
- Website: root `Dockerfile` (Nginx). It serves `index.html`, `youtube.html`, and `forest3d.html`.
- API: set the Render service root directory to `stats-server` and use its Dockerfile.

Set the following variables on the **API service**:
- `DATABASE_URL`
- `API_KEY` (keeps the existing local-listening statistics endpoints working)
- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`
- `GOOGLE_REDIRECT_URI` — exact API URL plus `/auth/google/callback`
- `YOUTUBE_API_KEY`
- `TOKEN_ENCRYPTION_KEY` — a base64-encoded 32-byte key; generate with `openssl rand -base64 32`. Do not commit or share it.
- `APP_URL` — exact public website origin, e.g. `https://YOUR-WEBSITE.onrender.com`
- `APP_ORIGINS` — comma-separated website origins allowed to call the API; include the website origin.

If the API and website have different Render URLs, set `window.DUOSOUND_API_URL` to the API URL before the application script in `youtube.html`. The current default is `https://duosound.onrender.com`; verify that this is the API service URL, not merely the static website URL.

Optional:
- `COOKIE_SAMESITE=none` for cross-site website/API hosting over HTTPS (default in production).
- `COOKIE_SECURE=false` only for local HTTP development.
- `DATABASE_SSL=false` only if the database requires disabling TLS.

## Google Cloud

Enable YouTube Data API v3. Configure the OAuth client as a Web application and register the exact `GOOGLE_REDIRECT_URI` above. Keep the consent screen in Testing until the app is ready for broader use; add your Google account as a test user.

## Included functionality

- Official YouTube Data API search and regional popular videos.
- Google OAuth sign-in, read-only account playlists and subscriptions.
- Official YouTube embedded playback.
- Existing `/plays`, `/counts`, `/tracks`, and `/manual` statistics endpoints retained.
- Existing forest remains served as before.

YouTube Data API does not expose the personalized youtube.com Home recommendations feed. Some videos also disallow embedded playback. DuoSound does not extract YouTube audio streams.
