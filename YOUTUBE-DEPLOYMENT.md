# DuoSound single-origin deployment

## Render

DuoSound is deployed as **one Docker Web Service** and uses one public URL for both the website and backend.

- Root directory: leave blank (repository root).
- Dockerfile path: `./Dockerfile`.
- The root Dockerfile runs the Node/Express API and serves `index.html`, `youtube.html`, and `forest3d.html` from the same origin.
- API endpoints remain on the same origin: `/health`, `/api/*`, `/auth/*`, `/plays`, `/counts`, `/tracks`, and `/manual`.
- The frontend uses relative API paths. No second Render service or `DUOSOUND_API_URL` is required.

Set these variables on the **DuoSound Render Web Service**:
- `DATABASE_URL`
- `API_KEY` (optional legacy fallback for listening-statistics endpoints; a signed-in DuoSound session also authorizes them)
- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`
- `GOOGLE_REDIRECT_URI` — `https://YOUR-DUOSOUND-DOMAIN/auth/google/callback`
- `YOUTUBE_API_KEY`
- `TOKEN_ENCRYPTION_KEY` — base64-encoded 32-byte key. Do not commit or share it.
- `APP_URL` — `https://YOUR-DUOSOUND-DOMAIN`
- `APP_ORIGINS` — optional comma-separated additional trusted origins; same-origin requests work without adding a second service.

For this same-origin setup, secure cookies work over HTTPS. Keep `COOKIE_SECURE` enabled (default). `COOKIE_SAMESITE` may remain at its production default.

## Google Cloud

Enable YouTube Data API v3. Configure the OAuth client as a Web application and register the exact `GOOGLE_REDIRECT_URI` above. Keep the consent screen in Testing until the app is ready for broader access; add your Google account as a test user.

## Authentication and persistence notes

- Start Google OAuth from the top-level DuoSound page; the YouTube iframe redirects the top window to Google.
- The shell exposes account status and sign-out controls.
- Listening events are queued locally and retried after network/API failures. Event IDs make retries idempotent in PostgreSQL.
- `/health` returns database connectivity; a healthy response confirms PostgreSQL access but does not validate Google OAuth credentials.

## Included functionality

- Official YouTube Data API search and regional popular videos.
- Google OAuth, read-only account playlists and subscriptions.
- Official YouTube embedded playback.
- Existing listening-statistics endpoints retained.
- Existing 3D forest remains served as before.

YouTube Data API does not expose the personalized youtube.com Home recommendations feed. Some videos disallow embedded playback. DuoSound does not extract YouTube audio streams.
