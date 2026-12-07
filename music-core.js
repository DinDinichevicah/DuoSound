/* DuoSound shared music core.
 * Source adapters (local files, YouTube IFrame) plug into this contract.
 * This module deliberately does not extract or proxy YouTube audio.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.DuoMusicCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const listeners = new Map();
  const adapters = new Map();
  const queue = [];
  let current = null;
  let state = 'paused';
  let position = 0;
  let duration = 0;

  function emit(type, detail = {}) {
    const event = Object.freeze({ type, detail, snapshot: getSnapshot() });
    const byType = listeners.get(type);
    if (byType) [...byType].forEach((fn) => fn(event));
    const all = listeners.get('*');
    if (all) [...all].forEach((fn) => fn(event));
  }

  function normalizeTrack(track) {
    if (!track || typeof track !== 'object') throw new TypeError('Track must be an object');
    const source = String(track.source || '');
    const id = String(track.id || '');
    if (!source || !id) throw new TypeError('Track requires source and id');
    return Object.freeze({
      id, source,
      title: String(track.title || 'Без названия'),
      artist: String(track.artist || ''),
      album: String(track.album || ''),
      artwork: String(track.artwork || ''),
      duration: Number.isFinite(Number(track.duration)) ? Math.max(0, Number(track.duration)) : 0,
      url: String(track.url || ''),
      metadata: Object.freeze(track.metadata && typeof track.metadata === 'object' ? { ...track.metadata } : {})
    });
  }

  function getSnapshot() {
    return Object.freeze({
      current, state, position, duration,
      queue: queue.slice(),
      queueLength: queue.length
    });
  }

  return Object.freeze({
    subscribe(type, listener) {
      if (typeof listener !== 'function') throw new TypeError('Listener must be a function');
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
      return () => listeners.get(type)?.delete(listener);
    },
    registerAdapter(source, adapter) {
      if (!source || !adapter || typeof adapter.play !== 'function') {
        throw new TypeError('Adapter requires a source name and play(track) method');
      }
      adapters.set(String(source), adapter);
      emit('adapterchange', { source: String(source), registered: true });
      return () => {
        if (adapters.get(String(source)) === adapter) {
          adapters.delete(String(source));
          emit('adapterchange', { source: String(source), registered: false });
        }
      };
    },
    enqueue(track, options = {}) {
      const item = normalizeTrack(track);
      if (options.next) queue.unshift(item);
      else queue.push(item);
      emit('queuechange', { action: 'enqueue', track: item });
      return item;
    },
    enqueueMany(tracks, options = {}) {
      const items = tracks.map(normalizeTrack);
      if (options.next) queue.unshift(...items);
      else queue.push(...items);
      emit('queuechange', { action: 'enqueue-many', tracks: items });
      return items;
    },
    replaceQueue(tracks) {
      if (!Array.isArray(tracks)) throw new TypeError('Queue must be an array');
      const items = tracks.map(normalizeTrack);
      queue.splice(0, queue.length, ...items);
      emit('queuechange', { action: 'replace', tracks: items });
      return queue.slice();
    },
    removeFromQueue(index) {
      if (!Number.isInteger(index) || index < 0 || index >= queue.length) return null;
      const removed = queue.splice(index, 1)[0];
      emit('queuechange', { action: 'remove', track: removed, index });
      return removed;
    },
    clearQueue() {
      queue.length = 0;
      emit('queuechange', { action: 'clear' });
    },
    async playTrack(track) {
      const item = normalizeTrack(track);
      const adapter = adapters.get(item.source);
      if (!adapter) throw new Error('No playback adapter registered for source: ' + item.source);
      await adapter.play(item);
      current = item;
      position = 0;
      duration = item.duration || 0;
      state = 'playing';
      emit('trackchange', { track: item });
      emit('play', { track: item });
      return item;
    },
    syncTrack(track, nextState = 'playing') {
      if (!['playing', 'paused', 'buffering', 'ended', 'error'].includes(nextState)) {
        throw new TypeError('Invalid playback state: ' + nextState);
      }
      const item = normalizeTrack(track);
      current = item;
      position = 0;
      duration = item.duration || 0;
      state = nextState;
      emit('trackchange', { track: item, external: true });
      emit(nextState, { track: item, external: true });
      return getSnapshot();
    },
    async playNext() {
      const item = queue[0];
      if (!item) {
        state = 'paused';
        emit('queueempty');
        return null;
      }
      const played = await this.playTrack(item);
      queue.shift();
      emit('queuechange', { action: 'dequeue', track: item });
      return played;
    },
    async next() {
      if (queue.length) return this.playNext();
      if (!current) return this.playNext();
      const adapter = adapters.get(current.source);
      if (!adapter || typeof adapter.next !== 'function') throw new Error('Next is not supported for source: ' + current.source);
      return adapter.next();
    },
    async previous() {
      if (!current) return null;
      const adapter = adapters.get(current.source);
      if (!adapter || typeof adapter.previous !== 'function') throw new Error('Previous is not supported for source: ' + current.source);
      return adapter.previous();
    },
    async shuffle() {
      if (!current) return false;
      const adapter = adapters.get(current.source);
      if (!adapter || typeof adapter.shuffle !== 'function') throw new Error('Shuffle is not supported for source: ' + current.source);
      return adapter.shuffle();
    },
    async toggle() {
      if (!current) return this.playNext();
      const adapter = adapters.get(current.source);
      if (!adapter) throw new Error('No playback adapter registered for source: ' + current.source);
      if (state === 'playing') {
        if (typeof adapter.pause === 'function') await adapter.pause();
        state = 'paused';
        emit('pause', { track: current });
      } else {
        if (typeof adapter.resume === 'function') await adapter.resume();
        else await adapter.play(current);
        state = 'playing';
        emit('play', { track: current });
      }
      return getSnapshot();
    },
    setPlaybackState(nextState, detail = {}) {
      if (!['playing', 'paused', 'buffering', 'ended', 'error'].includes(nextState)) return;
      state = nextState;
      emit(nextState, detail);
    },
    updateProgress(nextPosition, nextDuration = duration) {
      position = Math.max(0, Number(nextPosition) || 0);
      duration = Math.max(0, Number(nextDuration) || 0);
      emit('progress', { position, duration });
    },
    notifyEnded() {
      state = 'ended';
      emit('ended', { track: current });
      return this.playNext();
    },
    getSnapshot
  });
});
