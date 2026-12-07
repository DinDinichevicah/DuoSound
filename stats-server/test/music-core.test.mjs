import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const DuoMusicCore = require('../../music-core.js');

function makeAdapter(overrides = {}) {
  const calls = [];
  const adapter = {
    play: async (track) => { calls.push({ method: 'play', track }); },
    pause: async () => { calls.push({ method: 'pause' }); },
    resume: async () => { calls.push({ method: 'resume' }); },
    ...overrides
  };
  return { adapter, calls };
}

function freshCore() {
  // Перезагружаем модуль, чтобы каждый тест получил своё замыкание
  // (очередь, текущий трек, подписчики, адаптеры не утекают между тестами).
  const resolved = require.resolve('../../music-core.js');
  delete require.cache[resolved];
  return require(resolved);
}

test('DuoMusicCore exposes the shared music contract', (t) => {
  const core = freshCore();
  assert.ok(typeof core.subscribe === 'function');
  assert.ok(typeof core.registerAdapter === 'function');
  assert.ok(typeof core.enqueue === 'function');
  assert.ok(typeof core.enqueueMany === 'function');
  assert.ok(typeof core.playTrack === 'function');
  assert.ok(typeof core.playNext === 'function');
  assert.ok(typeof core.toggle === 'function');
  assert.ok(typeof core.getSnapshot === 'function');
});

test('registerAdapter accepts a source with play(track) and emits adapterchange', (t) => {
  const core = freshCore();
  const events = [];
  core.subscribe('adapterchange', (e) => events.push(e));
  const { adapter } = makeAdapter();
  const unregister = core.registerAdapter('youtube', adapter);
  assert.equal(core.getSnapshot().queueLength, 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'adapterchange');
  assert.equal(events[0].detail.source, 'youtube');
  assert.equal(events[0].detail.registered, true);
  unregister();
  assert.equal(events[1].detail.registered, false);
  assert.throws(() => core.registerAdapter('', adapter));
  assert.throws(() => core.registerAdapter('x', {}) );
});

test('playTrack routes to the adapter, sets playing state and emits events', async (t) => {
  const core = freshCore();
  const { adapter, calls } = makeAdapter();
  core.registerAdapter('local', adapter);
  const track = { source: 'local', id: 'file-1', title: 'Песня', artist: 'Исполнитель', duration: 120 };
  const events = [];
  core.subscribe('trackchange', (e) => events.push(e));
  core.subscribe('play', (e) => events.push(e));
  const result = await core.playTrack(track);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'play');
  assert.equal(calls[0].track.id, 'file-1');
  assert.equal(result.id, 'file-1');
  assert.equal(core.getSnapshot().state, 'playing');
  assert.equal(core.getSnapshot().current.title, 'Песня');
  assert.equal(core.getSnapshot().duration, 120);
  assert.equal(events.length, 2);
  assert.equal(events[0].type, 'trackchange');
  assert.equal(events[1].type, 'play');
});

test('playTrack rejects without a registered adapter', async (t) => {
  const core = freshCore();
  await assert.rejects(
    core.playTrack({ source: 'youtube', id: 'abc11', title: 'Трек' }),
    /No playback adapter registered/
  );
});

test('playNext dequeues the queue and plays; empty queue pauses', async (t) => {
  const core = freshCore();
  const { adapter } = makeAdapter();
  core.registerAdapter('youtube', adapter);
  await core.enqueueMany([
    { source: 'youtube', id: 'a', title: 'A' },
    { source: 'youtube', id: 'b', title: 'B' }
  ]);
  assert.equal(core.getSnapshot().queueLength, 2);
  const played = await core.playNext();
  assert.equal(played.id, 'a');
  assert.equal(core.getSnapshot().queueLength, 1);
  await core.playNext();
  assert.equal(core.getSnapshot().current.id, 'b');
  const empty = await core.playNext();
  assert.equal(empty, null);
  assert.equal(core.getSnapshot().state, 'paused');
});

test('toggle pauses and resumes through the adapter', async (t) => {
  const core = freshCore();
  const { adapter, calls } = makeAdapter();
  core.registerAdapter('local', adapter);
  await core.playTrack({ source: 'local', id: '1', title: 'Трек' });
  await core.toggle();
  assert.equal(calls[calls.length - 1].method, 'pause');
  assert.equal(core.getSnapshot().state, 'paused');
  await core.toggle();
  assert.equal(calls[calls.length - 1].method, 'resume');
  assert.equal(core.getSnapshot().state, 'playing');
});

test('toggle without a track starts the next queued item', async (t) => {
  const core = freshCore();
  const { adapter } = makeAdapter();
  core.registerAdapter('local', adapter);
  await core.enqueue({ source: 'local', id: 'q1', title: 'Очередь' });
  const result = await core.toggle();
  assert.equal(result.id, 'q1');
  assert.equal(core.getSnapshot().state, 'playing');
  assert.equal(core.getSnapshot().queueLength, 0);
});

test('setPlaybackState accepts only valid states', (t) => {
  const core = freshCore();
  core.setPlaybackState('buffering', { source: 'youtube' });
  assert.equal(core.getSnapshot().state, 'buffering');
  core.setPlaybackState('not-a-state');
  assert.equal(core.getSnapshot().state, 'buffering');
  core.setPlaybackState('ended', { track: { id: 'x' } });
  assert.equal(core.getSnapshot().state, 'ended');
});

test('updateProgress emits position and duration', (t) => {
  const core = freshCore();
  const events = [];
  core.subscribe('progress', (e) => events.push(e));
  core.updateProgress(45, 120);
  const snap = core.getSnapshot();
  assert.equal(snap.position, 45);
  assert.equal(snap.duration, 120);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'progress');
  assert.equal(events[0].detail.position, 45);
});

test('notifyEnded marks ended and plays the next queue item', async (t) => {
  const core = freshCore();
  const { adapter } = makeAdapter();
  core.registerAdapter('local', adapter);
  await core.enqueue({ source: 'local', id: 'next', title: 'Следующий' });
  await core.playTrack({ source: 'local', id: 'first', title: 'Первый' });
  const endedEvents = [];
  core.subscribe('ended', (e) => endedEvents.push(e));
  const next = await core.notifyEnded();
  assert.equal(endedEvents.length, 1);
  assert.equal(next.id, 'next');
  assert.equal(core.getSnapshot().state, 'playing');
  assert.equal(core.getSnapshot().current.id, 'next');
});

test('enqueue, enqueueMany, removeFromQueue, clearQueue emit queuechange', (t) => {
  const core = freshCore();
  const events = [];
  core.subscribe('queuechange', (e) => events.push(e));
  core.enqueue({ source: 'local', id: '1', title: 'Один' });
  core.enqueueMany([{ source: 'local', id: '2', title: 'Два' }, { source: 'local', id: '3', title: 'Три' }], { next: true });
  assert.equal(core.getSnapshot().queue.map((t) => t.id).join(','), '2,3,1');
  const removed = core.removeFromQueue(1);
  assert.equal(removed.id, '3');
  core.clearQueue();
  assert.equal(core.getSnapshot().queueLength, 0);
  assert.equal(events.filter((e) => e.type === 'queuechange').length, 4);
  assert.equal(core.removeFromQueue(999), null);
});

test('normalizeTrack validates source and id, fills defaults and freezes metadata', (t) => {
  const core = freshCore();
  assert.throws(() => core.enqueue({ source: 'local' }), TypeError);
  assert.throws(() => core.enqueue({ id: '1' }), TypeError);
  const meta = { foo: 'bar' };
  const item = core.enqueue({
    source: 'youtube',
    id: 'dQw4w9WgXcQ',
    title: undefined,
    artist: undefined,
    metadata: meta
  });
  assert.equal(item.title, 'Без названия');
  assert.equal(item.artist, '');
  assert.deepEqual(item.metadata, { foo: 'bar' });
  assert.notStrictEqual(item.metadata, meta);
  assert.throws(() => { item.title = 'x'; }, TypeError);
});

test('getSnapshot returns frozen current state', (t) => {
  const core = freshCore();
  const snap = core.getSnapshot();
  assert.equal(snap.current, null);
  assert.equal(snap.state, 'paused');
  assert.equal(snap.position, 0);
  assert.equal(snap.duration, 0);
  assert.equal(snap.queueLength, 0);
  assert.ok(Array.isArray(snap.queue));
  assert.throws(() => { snap.queueLength = 999; }, TypeError);
});

test('events include a snapshot and unsubscribe stops listeners', async (t) => {
  const core = freshCore();
  const { adapter } = makeAdapter();
  core.registerAdapter('local', adapter);
  const all = [];
  core.subscribe('*', (e) => all.push(e));
  core.subscribe('play', () => {});
  core.enqueue({ source: 'local', id: 'q', title: 'Q' });
  assert.ok(all.some((e) => e.type === 'queuechange'));
  assert.ok(all.every((e) => e.snapshot));
  let trackChanges = 0;
  const unsub = core.subscribe('trackchange', () => { trackChanges += 1; });
  unsub();
  await core.playTrack({ source: 'local', id: 'unsubbed', title: 'Не должен приходить' });
  assert.equal(trackChanges, 0);
});


test('syncTrack adopts playback from an external source without a fake adapter', () => {
  const core = freshCore();
  const events = [];
  core.subscribe('*', event => events.push(event.type));
  const snapshot = core.syncTrack({
    source: 'youtube',
    id: 'video-1',
    title: 'YouTube track',
    artist: 'Channel',
    duration: 180
  }, 'playing');
  assert.equal(snapshot.current.id, 'video-1');
  assert.equal(snapshot.state, 'playing');
  assert.equal(snapshot.duration, 180);
  assert.deepEqual(events, ['trackchange', 'playing']);
  assert.throws(() => core.syncTrack({ source: 'local', id: 'x' }, 'unknown'), /Invalid playback state/);
});

test('playNext keeps the queued item when its adapter fails', async () => {
  const core = freshCore();
  core.registerAdapter('local', {
    play: async () => { throw new Error('device unavailable'); }
  });
  core.enqueue({ source: 'local', id: 'retry-me', title: 'Retry me' });
  await assert.rejects(core.playNext(), /device unavailable/);
  assert.equal(core.getSnapshot().queueLength, 1);
  assert.equal(core.getSnapshot().queue[0].id, 'retry-me');
});


test('replaceQueue atomically mirrors an external queue and emits one event', () => {
  const core = freshCore();
  const events = [];
  core.subscribe('queuechange', event => events.push(event));
  core.enqueue({ source: 'local', id: 'old', title: 'Old' });
  events.length = 0;
  const result = core.replaceQueue([
    { source: 'youtube', id: 'next-a', title: 'Next A' },
    { source: 'youtube', id: 'next-b', title: 'Next B' }
  ]);
  assert.deepEqual(result.map(track => track.id), ['next-a', 'next-b']);
  assert.deepEqual(core.getSnapshot().queue.map(track => track.id), ['next-a', 'next-b']);
  assert.equal(events.length, 1);
  assert.equal(events[0].detail.action, 'replace');
  assert.throws(() => core.replaceQueue(null), /Queue must be an array/);
});


test('next plays the shared queued track before delegating to the source adapter', async () => {
  const core = freshCore();
  const calls = [];
  core.registerAdapter('youtube', {
    play: async track => calls.push('play:' + track.id),
    next: async () => calls.push('adapter-next')
  });
  core.syncTrack({ source: 'youtube', id: 'current', title: 'Current' }, 'playing');
  core.enqueue({ source: 'youtube', id: 'queued', title: 'Queued' });
  await core.next();
  assert.deepEqual(calls, ['play:queued']);
  assert.equal(core.getSnapshot().current.id, 'queued');
  assert.equal(core.getSnapshot().queueLength, 0);
  await core.next();
  assert.deepEqual(calls, ['play:queued', 'adapter-next']);
});

test('transport commands are delegated to the current source adapter', async () => {
  const core = freshCore();
  const calls = [];
  core.registerAdapter('youtube', {
    play: async () => {},
    pause: async () => calls.push('pause'),
    resume: async () => calls.push('resume'),
    next: async () => calls.push('next'),
    previous: async () => calls.push('previous'),
    shuffle: async () => calls.push('shuffle')
  });
  core.syncTrack({ source: 'youtube', id: 'current', title: 'Current' }, 'playing');
  await core.next();
  await core.previous();
  await core.shuffle();
  await core.toggle();
  assert.deepEqual(calls, ['next', 'previous', 'shuffle', 'pause']);
});
