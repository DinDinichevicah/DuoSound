# DuoSound unified architecture

## Product decision
DuoSound is one application with one navigation shell, one persistent playback surface, and three first-class areas: Music, YouTube, and Forest.

## Current implementation baseline (main)
- `index.html` owns local-file playback, listening statistics, and the Forest 3D iframe bridge.
- `youtube.html` is a separate page with YouTube search/account/library and its own embedded player.
- `forest3d.html` owns the Three.js scene and currently receives `bulk` / `upsert` messages from the main page.
- `stats-server/server.js` serves the website and authenticated YouTube Data API routes from one origin.

## Target structure
- `index.html`: application shell, sidebar navigation, content outlet, persistent player.
- `music-core.js`: source-agnostic track model, queue, playback state, event bus, and adapter registry.
- Local adapter: wraps HTMLAudioElement and object URLs for user-selected local files.
- YouTube adapter: wraps the official YouTube IFrame Player API; never downloads or extracts YouTube audio.
- YouTube views: search, popular discovery, account, playlists, playlist items, subscriptions, and embedded playback.
- Forest view: keep `forest3d.html` and its Three.js implementation intact; host it as a first-class app section and feed it normalized music events.

## Shared track contract
A track has `id`, `source` (`local` or `youtube`), `title`, `artist`, optional `album`, `artwork`, `duration`, `url`, and source-specific `metadata`.

## Shared playback events
`trackchange`, `play`, `pause`, `progress`, `ended`, `queuechange`, and `adapterchange`.

## Forest integration contract
The Forest consumes source-neutral events only. Both local and YouTube tracks produce the same track-start, progress, pause, and end events. Forest growth/statistics should be keyed by a stable track identity rather than display title alone. Existing tree generation, geometry, layout, and interaction code must not be rewritten as part of the shell integration.

## Delivery sequence
1. Establish the shared core contract (this branch).
2. Build the unified navigation shell and embed the existing YouTube view without a full-page navigation.
3. Move local and YouTube playback behind source adapters and a shared queue.
4. Connect normalized play/progress/end events to Forest while preserving the existing scene.
5. Add capabilities incrementally and verify OAuth, quota handling, mobile layout, and deployment.

## Constraints
- Keep the existing `main` branch deployable; changes land through a pull request.
- Do not modify Render settings or production secrets as part of frontend work.
- YouTube playback remains within the official embedded player and applicable YouTube API terms.
- Do not claim features are integrated until both adapters and Forest event handling are wired and tested.
