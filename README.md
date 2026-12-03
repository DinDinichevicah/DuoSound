# DuoSound

DuoSound is a YouTube-oriented player with Google sign-in, personal playlists and subscriptions.

## Services

- The root `Dockerfile` serves the static frontend with Nginx.
- `stats-server/` runs the Express API, Google OAuth callback and YouTube Data API requests. It also retains the existing listening-statistics endpoint.

## Required API environment variables

Set these on the Render service that runs `stats-server/`:

- `DATABASE_URL` — PostgreSQL connection string.
- `API_KEY` — existing key used by the legacy `/plays` statistics endpoint.
- `GOOGLE_CLIENT_ID` — OAuth 2.0 client ID for a Google **Web application**.
- `GOOGLE_CLIENT_SECRET` — OAuth 2.0 client secret. Keep this secret out of Git.
- `GOOGLE_REDIRECT_URI` — exact callback URL registered in Google Cloud, for example `https://duosound.onrender.com/auth/google/callback`.
- `YOUTUBE_API_KEY` — API key for public YouTube search and popular videos.
- `APP_URL` — public URL of the frontend, used after OAuth completes.
- `APP_ORIGINS` — comma-separated allowed frontend origins if there is more than one.

Optional:
- `COOKIE_SAMESITE` — defaults to `none` in production and `lax` in development. Cross-site frontend/API hosting needs HTTPS and `none`.
- `DATABASE_SSL=false` — disables PostgreSQL TLS only when your database requires it.

## Google Cloud setup

1. Create/select a Google Cloud project and enable **YouTube Data API v3**.
2. Configure the OAuth consent screen. Add your Google account as a test user while the app is in Testing.
3. Create an OAuth client ID of type **Web application**.
4. Add the exact value of `GOOGLE_REDIRECT_URI` to Authorized redirect URIs.
5. Add the frontend origin to Authorized JavaScript origins only if Google Cloud asks for it; the server-side OAuth flow uses the redirect URI.
6. Add the environment variables above to Render and redeploy the API.

The app requests the `youtube.readonly` scope plus basic OpenID profile/email. It does not request permission to edit, upload, delete, or manage videos. Google sign-in happens on Google's own page; DuoSound never asks for the Google password.

## Frontend/API hosting

Set `window.DUOSOUND_API_URL` before the frontend script if the API is hosted at a different address. The default is `https://duosound.onrender.com`. If frontend and API are on different sites, use HTTPS and configure `APP_URL`, `APP_ORIGINS`, and `COOKIE_SAMESITE=none` so the browser can send the secure session cookie.

## Current limitations

- YouTube's public Data API does not expose the personalized Home recommendations feed from youtube.com. DuoSound currently shows the region's popular videos and the signed-in user's playlists/subscriptions.
- Some YouTube videos disallow embedded playback. Those videos must be opened on YouTube.
- Public search and popular videos require a YouTube API key; private account data requires OAuth.
