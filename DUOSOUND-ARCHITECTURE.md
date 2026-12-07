# DuoSound architecture

## Product structure

DuoSound is served from one Node/Express origin and uses one unified application shell.

- `app.html` owns navigation, the persistent playback bar, and account status.
- `youtube.html` owns YouTube discovery, Google account library access, and the official YouTube IFrame player.
- `index.html` owns local-file playback, scrobble statistics, and the bridge to the 3D forest.
- `forest3d.html` owns the Three.js forest scene and receives `bulk`, `upsert`, and `now-playing` messages.
- `music-core.js` provides the shared source-neutral track and playback event contract.
- `stats-server/server.js` serves the website, OAuth, YouTube Data API routes, and PostgreSQL-backed persistence.

The root `Dockerfile` copies the root frontend files into `stats-server/public`. The checked-in `stats-server/public/index.html` and `stats-server/public/forest3d.html` copies must remain synchronized with their root sources.

## Authentication

Google OAuth is initiated as a top-level navigation, never inside the YouTube iframe. The server stores encrypted OAuth tokens in PostgreSQL and issues the `duosound_session` HTTP-only cookie. Account preferences are keyed by Google account ID.

The unified shell displays whether a Google account is signed in and provides login/logout controls.

## Persistence contract

- Google account preferences (`region`, `music_channels`) are stored in `account_preferences`.
- Scrobble events, registered track names, and manual play-count overrides are stored in PostgreSQL.
- A scrobble is counted only after at least 30 seconds; DuoSound does not claim to measure total listening time across external platforms. The legacy seconds column is retained for database compatibility but new events store only a 30-second threshold marker or zero.
- YouTube and local listening writes are queued in browser local storage and retried after transient failures.
- Listening events carry an idempotency key so retrying a request cannot count the same event twice.
- Manual forest growth is written once when the user releases the tree, not on every animation tick.
- PostgreSQL is mandatory. The server refuses to start without `DATABASE_URL`; `/health` checks database connectivity.

## Playback and forest contract

A track has `id`, `source` (`local` or `youtube`), `title`, `artist`, optional `album`, `artwork`, `duration`, `url`, and source-specific `metadata`.

The forest receives the normalized song identity, listening count, mood, and active playback focus. One tree represents one track; its branches represent counted listens. YouTube playback stays in the official embedded player; DuoSound does not extract or proxy YouTube audio.

## Known persistence boundaries

- Local audio files are stored in the browser's IndexedDB library and are not uploaded to the server. They remain available after reload in the same browser profile; clearing browser site data or changing devices removes that local copy. Filenames and listening events can be recorded separately.
- Browser-only presentation preferences such as camera/zoom and some legacy layout values remain local to the browser.
- Listening statistics are currently shared by the single deployed DuoSound database, while YouTube account preferences are account-scoped.

## Deployment invariants

- One Render Docker Web Service serves both frontend and API on the same origin.
- `DATABASE_URL`, Google OAuth credentials, and `TOKEN_ENCRYPTION_KEY` are required for persistent Google account functionality.
- Keep secrets out of the repository.
- Run the Forest QA workflow for changes to the forest, server, or deployment files.
