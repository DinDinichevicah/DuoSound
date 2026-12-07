/* DuoSound service worker: network-only by design.
   Media, OAuth and account responses must never be cached by this worker. */
const DUOSOUND_SW_VERSION = 'duosound-shell-v1';

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key.startsWith('duosound-') && key !== DUOSOUND_SW_VERSION).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

// Deliberately do not cache requests: playback, OAuth cookies and API data
// remain under the browser's normal network and security policies.
self.addEventListener('fetch', () => {});
