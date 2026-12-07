import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = JSON.parse(await readFile(path.join(root, 'fixtures/songs300.json'), 'utf8'));
const source = await readFile(path.resolve(root, '../forest3d.html'), 'utf8');
const deployed = await readFile(path.join(root, 'public/forest3d.html'), 'utf8');
const deployedIndex = await readFile(path.join(root, 'public/index.html'), 'utf8');
const youtube = await readFile(path.resolve(root, '../youtube.html'), 'utf8');
const indexPage = await readFile(path.resolve(root, '../index.html'), 'utf8');
const appShell = await readFile(path.resolve(root, '../app.html'), 'utf8');
const server = await readFile(path.join(root, 'server.js'), 'utf8');
const forest3dSource = await readFile(path.resolve(root, '../forest3d.html'), 'utf8');

test('fixture contains 300 unique tracks with valid plays and moods', () => {
  assert.equal(fixture.length, 300);
  assert.equal(new Set(fixture.map(song => song.name)).size, 300);
  for (const song of fixture) {
    assert.ok(song.name.length > 0);
    assert.ok(Number.isInteger(song.plays) && song.plays >= 0 && song.plays <= 1000);
    assert.ok(['energetic', 'sad', 'calm'].includes(song.mood));
  }
});

test('root and deployed frontend copies stay byte-identical', () => {
  assert.equal(source, deployed);
  assert.equal(indexPage, deployedIndex);
});

test('forest preserves the core growth contract and uses local Three.js', () => {
  for (const marker of [
    'const MAX_BRANCHES = 1000',
    'const MAX_PARTICLES = 1000',
    'const MAX_FIREFLIES = 500',
    'const MAX_LIANAS = 100',
    'const MIN_HEIGHT = 1.2',
    'const HEIGHT_RANGE = 24',
    "d.type === 'bulk'",
    "d.type === 'upsert'",
    "d.type === 'now-playing'"
  ]) assert.ok(source.includes(marker), `Missing contract marker: ${marker}`);
  assert.ok(source.includes('body.embed #ui, body.embed #help'));
  assert.ok(source.includes('body.embed #bar .row:nth-child(2)'));
  assert.ok(source.includes('/vendor/three/build/three.module.js'));
  assert.ok(source.includes('/vendor/three/examples/jsm/'));
  assert.ok(!source.includes('cdn.jsdelivr.net/npm/three@'));
});

test('YouTube playback creates and highlights the matching forest tree', () => {
  assert.ok(youtube.includes("track:session.title+' — '+(session.channel||'YouTube')"));
  assert.ok(appShell.includes("data.type==='duosound:track'||(data.type==='duosound:state'&&data.source===activeSource)"));
  assert.ok(indexPage.includes("e.data.source === 'youtube' && e.data.artist"));
  assert.ok(indexPage.includes("type: 'now-playing'"));
  assert.ok(source.includes("d.type === 'now-playing'"));
  assert.ok(server.includes("SELECT track FROM tracks UNION SELECT track FROM plays"));
  assert.ok(server.includes("WHERE seconds_played >= 30"));
  assert.ok(!server.includes("seconds_played >= 30 OR finished"));
  assert.ok(server.includes('const counted = seconds >= 30;'));
  assert.ok(server.includes('counted ? 30 : 0'));
  assert.ok(server.includes('SELECT $1, $2, $3, $4, false, $5, $6'));
  assert.ok(!server.includes('seconds_listened'));
  assert.ok(!appShell.includes('Время прослушивания'));
});


test('Google OAuth is launched at the top level and account status is visible in the app shell', () => {
  assert.ok(appShell.includes('id="accountStatus"'));
  assert.ok(appShell.includes("window.location.assign('/auth/google')"));
  assert.ok(youtube.includes("window.top.location.href = API + '/auth/google'"));
});

test('YouTube listening writes are queued locally and retried with idempotent event IDs', () => {
  assert.ok(youtube.includes("duosound.youtube.play-outbox.v1"));
  assert.ok(youtube.includes('flushYoutubeOutbox'));
  assert.ok(youtube.includes('event_id:eventId'));
  assert.ok(server.includes('ALTER TABLE plays ADD COLUMN IF NOT EXISTS event_id TEXT'));
  assert.ok(server.includes('plays_event_id_unique_idx'));
  assert.ok(server.includes('ON CONFLICT (event_id) WHERE event_id IS NOT NULL DO NOTHING'));
});

test('Public forest is read-only and manual count edits are admin-gated', () => {
  assert.ok(indexPage.includes('duosound.stats-outbox.v1'));
  assert.ok(indexPage.includes('queueStatsWrite'));
  assert.ok(!indexPage.includes("queueStatsWrite('/manual'"));
  assert.ok(!indexPage.includes('saveManual('));
  assert.ok(server.includes("app.post('/manual', async"));
  assert.ok(server.includes('DUOSOUND_ADMIN_KEY'));
  assert.ok(server.includes("app.post('/plays', requireSession"));
  assert.ok(server.includes("interval '30 seconds'"));
  assert.ok(forest3dSource.includes('remoteForestMode || embed'));
  assert.ok(forest3dSource.includes('e.source !== parent || e.origin !== location.origin'));
});


test('embedded YouTube player is unified, responsive, and hides developer diagnostics', () => {
  assert.ok(youtube.includes('get("embed")==="1"'));
  assert.ok(youtube.includes('body.embed>.top,body.embed>.layout>aside'));
  assert.ok(youtube.includes('id="relatedAsideGrid"'));
  assert.ok(youtube.includes('id="youtubeQueue"'));
  assert.ok(!youtube.includes('<details id="diagnostics"'));
  assert.ok(appShell.includes('/youtube.html?embed=1'));
  assert.ok(appShell.includes('body.has-track .playerbar'));
});

test('YouTube recommendations use supported search queries and video likes use OAuth', () => {
  assert.ok(server.includes("app.get('/api/videos/:videoId/related'"));
  assert.ok(server.includes('youtube.search.list({ part: \'snippet\', q: query'));
  assert.ok(!server.includes('relatedToVideoId: videoId'));
  assert.ok(server.includes("app.post('/api/videos/:videoId/like'"));
  assert.ok(server.includes('youtube.videos.rate({ id: videoId, rating: \'like\' })'));
  assert.ok(server.includes('https://www.googleapis.com/auth/youtube.force-ssl'));
  assert.ok(youtube.includes('id="likeVideo"'));
});

test('same-origin API requests are not rejected by a mismatched APP_URL alias', () => {
  assert.ok(server.includes("new URL(origin).host === req.get('host')"));
  assert.ok(server.includes("if (origin && !sameOrigin && !explicitlyAllowed)"));
  assert.ok(server.includes("app.post('/auth/logout'"));
});


test('YouTube restores page, tab, playlist and queue per browser tab', () => {
  assert.ok(youtube.includes('duosound.youtube.page.v1'));
  assert.ok(youtube.includes('duosound.youtube.player-tab.v1'));
  assert.ok(youtube.includes('duosound.youtube.playback.v1'));
  assert.ok(youtube.includes('duosound.youtube.playlist-id.v1'));
  assert.ok(youtube.includes('writeSaved(PAGE_STATE_KEY,page)'));
  assert.ok(youtube.indexOf('id="musicChannelsGrid"') < youtube.indexOf('id="subscriptionsGrid"'));
  assert.ok(youtube.includes("$(k+'Panel')?.classList.toggle"));
});

test('YouTube скроббл фиксируется на сервере и извещает музыкальный лес', () => {
  // Плеер шлёт в оболочку событие начала трека и остановки через одну точку отправки.
  assert.ok(youtube.includes("postToParent({ type: 'duosound:track', source: 'youtube'"));
  assert.ok(youtube.includes("postToParent({ type: 'duosound:state', source: 'youtube', state: 'paused' });"));
  // Успешный скроббл (≥30 сек) уведомляет оболочку, а оболочка — лес.
  assert.ok(youtube.includes("postToParent({type:'duosound:stats-updated',source:'youtube'}"));
  assert.ok(appShell.includes("data.type==='duosound:stats-updated'||data.type==='duosound:track'"));
  assert.ok(appShell.includes('forest.contentWindow.postMessage(data,location.origin)'));
  // Сервер считает прослушивание только после 30-секундного порога и привязывает к видео.
  assert.ok(server.includes('const counted = seconds >= 30;'));
  assert.ok(server.includes('COUNT(*) FILTER (WHERE seconds_played >= 30)'));
  assert.ok(server.includes('youtube_video_id'));
  // Лес принимает реальные данные по треку: создание/обновление дерева и подсветка сейчас играющего.
  assert.ok(indexPage.includes("type: 'upsert'"));
  assert.ok(indexPage.includes("counts[name] || 0"));
  assert.ok(source.includes("d.type === 'upsert'"));
  assert.ok(source.includes("d.type === 'now-playing'"));
  // Только реальные метаданные YouTube: id, название, канал, обложка — без выдуманных аудиопризнаков.
  assert.ok(youtube.includes("' — '+(session.channel||'YouTube')"));
  assert.ok(youtube.includes('i.ytimg.com/vi/'));
  assert.ok(!server.includes('seconds_listened'));
});

test('Локальный плеер использует общий транспортный адаптер', () => {
  assert.ok(indexPage.includes("type: 'duosound:request-command', source: 'local', action"));
  assert.ok(indexPage.includes("event.data.type === 'duosound:play-track'"));
  assert.ok(indexPage.includes("if (action === 'shuffle') shuffleLocal()"));
  assert.ok(indexPage.includes("function publishLocalQueue()"));
  assert.ok(indexPage.includes("source: 'local', items, currentIndex: orderPosition"));
  assert.ok(appShell.includes("musicCore.registerAdapter('local'"));
  assert.ok(appShell.includes("event.source===musicFrame.contentWindow && data.source==='local'"));
  assert.ok(appShell.includes("if(method && musicCore && activeSource==='local')"));
  assert.ok(appShell.includes("sendTo('local',{type:'duosound:command',action:'next'})"));
  assert.ok(appShell.includes("data.source==='youtube'||data.source==='local'"));
  assert.ok(appShell.includes("activeQueueSource==='local'"));
});

test('Единый поток музыкальных событий: плеер → оболочка → лес, без дублирования архитектуры', () => {
  // Оба источника говорят оболочке на одном языке; оболочка пересылает лесу без зависания на источнике.
  assert.ok(youtube.includes("postToParent({type:'duosound:queue',source:'youtube',items:youtubeQueue.slice(0,50)"));
  assert.ok(youtube.includes("currentIndex:currentQueueIndex"));
  assert.ok(youtube.includes("if(event.data.action==='shuffle'){shuffleYoutubeQueue();return;}"));
  assert.ok(indexPage.includes("source: 'local', state: 'playing'"));
  assert.ok(indexPage.includes("source: 'local', state: 'paused'"));
  assert.ok(indexPage.includes("source: 'local', position: player.currentTime || 0"));
  assert.ok(appShell.includes('sendTo('));
  assert.ok(appShell.includes('activeSource'));
  // Плеер, подписки, музыкальные подписки, плейлисты, очередь и перемешивание остаются на своих местах.
  assert.ok(youtube.includes('id="youtubeQueue"'));
  assert.ok(youtube.includes('id="musicChannelsGrid"'));
  assert.ok(youtube.includes("function playPlaylist(playlistId)"));
  assert.ok(youtube.includes('shuffleVideos'));
  assert.ok(appShell.includes('/youtube.html?embed=1'));
  assert.ok(appShell.includes('body.has-track .playerbar'));
});
