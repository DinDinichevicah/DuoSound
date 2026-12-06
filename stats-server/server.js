const express = require('express');
const { Pool } = require('pg');
const { google } = require('googleapis');
const crypto = require('crypto');
const path = require('path');

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));

// Serve the complete DuoSound website and API from the same origin.
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'app.html')));
app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }));

const allowedOrigins = [...new Set([
  process.env.APP_URL || '',
  ...(process.env.APP_ORIGINS || '').split(','),
].map((value) => value.trim().replace(/\/+$/, '')).filter(Boolean))];

app.use((req, res, next) => {
  const origin = req.get('origin');
  let sameOrigin = false;
  if (origin) {
    try {
      // Same-origin browser requests must work even when APP_URL is configured
      // for a different public alias. Compare against the actual host serving
      // this request before applying the cross-origin allowlist.
      sameOrigin = new URL(origin).host === req.get('host');
    } catch (_) {
      return res.status(403).json({ error: 'invalid_origin' });
    }
  }
  const explicitlyAllowed = origin && allowedOrigins.includes(origin);
  if (origin && !sameOrigin && !explicitlyAllowed) {
    return res.status(403).json({ error: 'origin_not_allowed' });
  }
  if (origin && explicitlyAllowed && !sameOrigin) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Credentials', 'true');
  }
  res.set('Access-Control-Allow-Headers', 'Content-Type, x-api-key');
  res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

if (!process.env.DATABASE_URL) {
  console.error('FATAL: DATABASE_URL is not configured. DuoSound cannot persist data without PostgreSQL.');
}
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false },
});
pool.on('error', (error) => console.error('Unexpected PostgreSQL pool error:', error.message));

const PORT = process.env.PORT || 10000;
const COOKIE_SECURE = process.env.COOKIE_SECURE === 'false' ? false : true;
const COOKIE_SAMESITE = process.env.COOKIE_SAMESITE || (COOKIE_SECURE ? 'none' : 'lax');
const SESSION_COOKIE = 'duosound_session';
const STATE_COOKIE = 'duosound_oauth_state';
const SESSION_MAX_AGE = 30 * 24 * 60 * 60 * 1000;
const FRONTEND_URL = (process.env.APP_URL || 'https://duosound.onrender.com').replace(/\/+$/, '');
const REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI || `https://duosound.onrender.com/auth/google/callback`;

function cookieOptions(maxAge) {
  return {
    httpOnly: true,
    secure: COOKIE_SECURE,
    sameSite: COOKIE_SAMESITE,
    path: '/',
    maxAge,
  };
}

function oauthClient() {
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
    throw new Error('Google OAuth is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.');
  }
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    REDIRECT_URI
  );
}

function tokenEncryptionKey() {
  const encoded = process.env.TOKEN_ENCRYPTION_KEY;
  if (!encoded) throw new Error('Set TOKEN_ENCRYPTION_KEY to a base64-encoded 32-byte key.');
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32) throw new Error('TOKEN_ENCRYPTION_KEY must decode to exactly 32 bytes.');
  return key;
}

function encryptTokens(tokens) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', tokenEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(tokens), 'utf8'), cipher.final()]);
  return {
    __encrypted: true,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: encrypted.toString('base64'),
  };
}

function decryptTokens(payload) {
  // Accept pre-encryption sessions during a rolling deployment.
  if (!payload?.__encrypted) return payload;
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    tokenEncryptionKey(),
    Buffer.from(payload.iv, 'base64')
  );
  decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(payload.data, 'base64')),
    decipher.final(),
  ]);
  return JSON.parse(decrypted.toString('utf8'));
}

function youtubeClient(auth) {
  return google.youtube({ version: 'v3', auth });
}

async function currentSession(req) {
  const id = req.cookies?.[SESSION_COOKIE] || readCookie(req, SESSION_COOKIE);
  if (!id) return null;
  const result = await pool.query(
    'SELECT session_id, google_id, email, name, picture, tokens FROM user_sessions WHERE session_id = $1 AND expires_at > now()',
    [id]
  );
  return result.rows[0] || null;
}

function readCookie(req, name) {
  const header = req.headers.cookie || '';
  const item = header.split(';').map((part) => part.trim()).find((part) => part.startsWith(name + '='));
  return item ? decodeURIComponent(item.slice(name.length + 1)) : null;
}

async function requireStatsAuth(req, res, next) {
  try {
    const session = await currentSession(req);
    if (session) {
      await ensureGoogleIdentity(session);
      req.duoSession = session;
      return next();
    }
    if (process.env.API_KEY && req.get('x-api-key') === process.env.API_KEY) {
      req.statsApiKey = true;
      return next();
    }
    return res.status(401).json({ error: 'unauthorized' });
  } catch (error) {
    console.error('Statistics auth failed:', error.message);
    res.status(500).json({ error: 'statistics_auth_failed' });
  }
}

async function ensureGoogleIdentity(session) {
  if (session.google_id) return session.google_id;

  // Sessions created before account-level preferences was introduced may not
  // have google_id yet. Recover it from the already-authorized Google token.
  const auth = oauthClient();
  const currentTokens = decryptTokens(session.tokens);
  auth.setCredentials(currentTokens);
  auth.on('tokens', async (tokens) => {
    try {
      const updated = { ...currentTokens, ...tokens };
      await pool.query(
        'UPDATE user_sessions SET tokens = $1 WHERE session_id = $2',
        [encryptTokens(updated), session.session_id]
      );
    } catch (error) {
      console.error('Legacy session token refresh save failed:', error.message);
    }
  });

  const profile = await google.oauth2({ auth, version: 'v2' }).userinfo.get();
  const googleId = String(profile.data.id || '');
  if (!googleId) throw new Error('Google did not return an account ID');

  await pool.query(
    'UPDATE user_sessions SET google_id = $1 WHERE session_id = $2',
    [googleId, session.session_id]
  );
  session.google_id = googleId;
  return googleId;
}

async function requireSession(req, res, next) {
  try {
    const session = await currentSession(req);
    if (!session) return res.status(401).json({ error: 'not_signed_in' });
    await ensureGoogleIdentity(session);
    req.duoSession = session;
    next();
  } catch (error) {
    console.error('Session lookup/identity recovery failed:', error.message);
    res.status(401).json({
      error: 'account_identity_unavailable',
      message: 'Не удалось подтвердить Google-аккаунт. Выйди и войди через Google ещё раз.',
    });
  }
}

function authenticatedYoutube(session) {
  const auth = oauthClient();
  const currentTokens = decryptTokens(session.tokens);
  auth.setCredentials(currentTokens);
  auth.on('tokens', async (tokens) => {
    try {
      const updated = { ...currentTokens, ...tokens };
      await pool.query('UPDATE user_sessions SET tokens = $1 WHERE session_id = $2', [encryptTokens(updated), session.session_id]);
    } catch (error) {
      console.error('Token refresh save failed:', error.message);
    }
  });
  return youtubeClient(auth);
}

function safeError(error) {
  const status = error.code === 401 || error.code === 403 ? Number(error.code) : 500;
  return { status, message: error.message || 'YouTube API request failed' };
}

async function init() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS plays (
      id SERIAL PRIMARY KEY,
      track TEXT NOT NULL,
      artist TEXT NOT NULL,
      started_at TIMESTAMPTZ NOT NULL,
      seconds_played INTEGER NOT NULL,
      finished BOOLEAN NOT NULL,
      created_at TIMESTAMPTZ DEFAULT now()
    )
  `);
  await pool.query('ALTER TABLE plays ADD COLUMN IF NOT EXISTS event_id TEXT');
  await pool.query('ALTER TABLE plays ADD COLUMN IF NOT EXISTS google_id TEXT');
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS plays_event_id_unique_idx ON plays (event_id) WHERE event_id IS NOT NULL');
  await pool.query('CREATE INDEX IF NOT EXISTS plays_google_started_idx ON plays (google_id, started_at DESC)');
  await pool.query('CREATE INDEX IF NOT EXISTS plays_google_track_idx ON plays (google_id, track)');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS tracks (track TEXT PRIMARY KEY)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS manual_counts (track TEXT PRIMARY KEY, plays INTEGER NOT NULL)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_sessions (
      session_id TEXT PRIMARY KEY,
      google_id TEXT,
      email TEXT,
      name TEXT,
      picture TEXT,
      tokens JSONB NOT NULL,
      created_at TIMESTAMPTZ DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL
    )
  `);
  await pool.query('ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS google_id TEXT');
  await pool.query('CREATE INDEX IF NOT EXISTS user_sessions_expiry_idx ON user_sessions (expires_at)');
  await pool.query('CREATE INDEX IF NOT EXISTS user_sessions_google_id_idx ON user_sessions (google_id)');
  // Preferences belong to the Google account, not to a temporary login session.
  // This table intentionally has no cascading FK to user_sessions, so logout cannot erase them.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS account_preferences (
      google_id TEXT PRIMARY KEY,
      region TEXT NOT NULL DEFAULT 'FI',
      music_channels JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_at TIMESTAMPTZ DEFAULT now()
    )
  `);
}

app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, database: 'connected' });
  } catch (error) {
    console.error('Health check database failure:', error.message);
    res.status(503).json({ ok: false, database: 'disconnected' });
  }
});

// Google OAuth: the application never receives or stores the user's Google password.
app.get('/auth/google', (req, res) => {
  try {
    const state = crypto.randomBytes(24).toString('hex');
    res.cookie(STATE_COOKIE, state, cookieOptions(10 * 60 * 1000));
    const authUrl = oauthClient().generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: true,
      state,
      scope: [
        'openid',
        'email',
        'profile',
        'https://www.googleapis.com/auth/youtube.readonly',
      ],
    });
    res.redirect(authUrl);
  } catch (error) {
    res.status(500).send(error.message);
  }
});

app.get('/auth/google/callback', async (req, res) => {
  try {
    const expectedState = readCookie(req, STATE_COOKIE);
    res.clearCookie(STATE_COOKIE, { ...cookieOptions(0), maxAge: undefined });
    if (!expectedState || !req.query.state || req.query.state !== expectedState) {
      return res.status(400).send('OAuth state check failed. Return to DuoSound and try again.');
    }
    if (req.query.error) {
      return res.redirect(`${FRONTEND_URL}/?auth=denied`);
    }

    const client = oauthClient();
    const { tokens } = await client.getToken(String(req.query.code || ''));
    client.setCredentials(tokens);
    const oauth2 = google.oauth2({ auth: client, version: 'v2' });
    const profile = await oauth2.userinfo.get();
    const sessionId = crypto.randomBytes(32).toString('hex');

    await pool.query(
      `INSERT INTO user_sessions (session_id, google_id, email, name, picture, tokens, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, now() + interval '30 days')`,
      [
        sessionId,
        String(profile.data.id || ''),
        profile.data.email || null,
        profile.data.name || null,
        profile.data.picture || null,
        encryptTokens(tokens),
      ]
    );

    res.cookie(SESSION_COOKIE, sessionId, cookieOptions(SESSION_MAX_AGE));
    res.redirect(`${FRONTEND_URL}/?auth=success`);
  } catch (error) {
    console.error('Google OAuth callback failed:', error.message);
    res.redirect(`${FRONTEND_URL}/?auth=error`);
  }
});

app.post('/auth/logout', async (req, res) => {
  try {
    const id = readCookie(req, SESSION_COOKIE);
    if (id) await pool.query('DELETE FROM user_sessions WHERE session_id = $1', [id]);
    res.clearCookie(SESSION_COOKIE, { ...cookieOptions(0), maxAge: undefined });
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: 'logout_failed' });
  }
});

app.get('/api/account', requireSession, (req, res) => {
  const { email, name, picture } = req.duoSession;
  res.json({ signedIn: true, email, name, picture });
});

// User choices live on the server and follow the signed-in DuoSound account.
app.get('/api/preferences', requireSession, async (req, res) => {
  try {
    const result = await pool.query('SELECT region, music_channels FROM account_preferences WHERE google_id = $1', [req.duoSession.google_id]);
    const row = result.rows[0] || {};
    res.json({ region: row.region || 'FI', musicChannels: row.music_channels || [] });
  } catch (error) {
    console.error('Preferences read failed:', error.message);
    res.status(500).json({ error: 'preferences_read_failed' });
  }
});

app.put('/api/preferences', requireSession, async (req, res) => {
  const allowedRegions = new Set(['FI','RU','US','GB','DE','FR','SE','NO','DK','PL','UA','JP','KR','BR','CA','AU','ES','IT','NL','TR','IN']);
  const region = String(req.body?.region || 'FI').toUpperCase();
  const channels = Array.isArray(req.body?.musicChannels) ? req.body.musicChannels : [];
  const musicChannels = [...new Set(channels.filter(item => typeof item === 'string' && /^[a-zA-Z0-9_-]{6,40}$/.test(item)))].slice(0, 100);
  if (!allowedRegions.has(region)) return res.status(400).json({ error: 'invalid_region' });
  try {
    if (!req.duoSession.google_id) return res.status(401).json({ error: 'account_identity_missing', message: 'Please sign in again to save account preferences.' });
    const result = await pool.query(
      `INSERT INTO account_preferences (google_id, region, music_channels)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (google_id) DO UPDATE SET region = EXCLUDED.region, music_channels = EXCLUDED.music_channels, updated_at = now()
       RETURNING region, music_channels`,
      [req.duoSession.google_id, region, JSON.stringify(musicChannels)]
    );
    res.json({ region: result.rows[0].region, musicChannels: result.rows[0].music_channels });
  } catch (error) {
    console.error('Preferences write failed:', error.message);
    res.status(500).json({ error: 'preferences_write_failed' });
  }
});

app.get('/api/channels/:channelId/videos', requireSession, async (req, res) => {
  try {
    const channelId = String(req.params.channelId || '');
    if (!/^[a-zA-Z0-9_-]{6,40}$/.test(channelId)) return res.status(400).json({ error: 'invalid_channel_id' });
    const youtube = authenticatedYoutube(req.duoSession);
    const response = await youtube.search.list({ part: 'snippet', channelId, type: 'video', order: 'date', maxResults: 24 });
    res.json({ items: (response.data.items || []).map(item => ({
      id: item.id?.videoId,
      title: item.snippet?.title || '',
      channel: item.snippet?.channelTitle || '',
      thumbnail: item.snippet?.thumbnails?.medium?.url || item.snippet?.thumbnails?.default?.url || ''
    })).filter(item => item.id) });
  } catch (error) {
    const result = safeError(error);
    res.status(result.status).json({ error: 'channel_videos_failed', message: result.message });
  }
});

app.get('/api/playlists', requireSession, async (req, res) => {
  try {
    const youtube = authenticatedYoutube(req.duoSession);
    const response = await youtube.playlists.list({
      part: 'snippet,contentDetails,status',
      mine: true,
      maxResults: 50,
      pageToken: req.query.pageToken || undefined,
    });
    res.json({
      items: (response.data.items || []).map((item) => ({
        id: item.id,
        title: item.snippet?.title || 'Без названия',
        description: item.snippet?.description || '',
        thumbnail: item.snippet?.thumbnails?.medium?.url || item.snippet?.thumbnails?.default?.url || '',
        count: item.contentDetails?.itemCount ?? 0,
        privacy: item.status?.privacyStatus || 'unknown',
      })),
      nextPageToken: response.data.nextPageToken || null,
    });
  } catch (error) {
    const result = safeError(error);
    res.status(result.status).json({ error: 'playlists_failed', message: result.message });
  }
});

app.get('/api/playlists/:playlistId/videos', requireSession, async (req, res) => {
  try {
    const youtube = authenticatedYoutube(req.duoSession);
    const response = await youtube.playlistItems.list({
      part: 'snippet,contentDetails',
      playlistId: req.params.playlistId,
      maxResults: 50,
      pageToken: req.query.pageToken || undefined,
    });
    res.json({
      items: (response.data.items || []).map((item) => ({
        id: item.contentDetails?.videoId || item.snippet?.resourceId?.videoId,
        title: item.snippet?.title || 'Удалённое или недоступное видео',
        channel: item.snippet?.videoOwnerChannelTitle || item.snippet?.channelTitle || '',
        thumbnail: item.snippet?.thumbnails?.medium?.url || item.snippet?.thumbnails?.default?.url || '',
      })).filter((item) => item.id),
      nextPageToken: response.data.nextPageToken || null,
    });
  } catch (error) {
    const result = safeError(error);
    res.status(result.status).json({ error: 'playlist_videos_failed', message: result.message });
  }
});

app.get('/api/subscriptions', requireSession, async (req, res) => {
  try {
    const youtube = authenticatedYoutube(req.duoSession);
    const response = await youtube.subscriptions.list({
      part: 'snippet',
      mine: true,
      maxResults: 50,
      pageToken: req.query.pageToken || undefined,
    });
    res.json({
      items: (response.data.items || []).map((item) => ({
        id: item.snippet?.resourceId?.channelId,
        title: item.snippet?.title || '',
        description: item.snippet?.description || '',
        thumbnail: item.snippet?.thumbnails?.default?.url || '',
      })).filter((item) => item.id),
      nextPageToken: response.data.nextPageToken || null,
    });
  } catch (error) {
    const result = safeError(error);
    res.status(result.status).json({ error: 'subscriptions_failed', message: result.message });
  }
});

// Public YouTube search and popular videos use a server-side API key.
app.get('/api/search', async (req, res) => {
  if (!process.env.YOUTUBE_API_KEY) {
    return res.status(503).json({ error: 'youtube_api_key_missing', message: 'Set YOUTUBE_API_KEY on the API server.' });
  }
  const query = String(req.query.q || '').trim().slice(0, 120);
  if (!query) return res.json({ items: [] });
  try {
    const youtube = youtubeClient(process.env.YOUTUBE_API_KEY);
    const response = await youtube.search.list({
      part: 'snippet',
      q: query,
      type: 'video',
      maxResults: 20,
      safeSearch: 'moderate',
    });
    res.json({
      items: (response.data.items || []).map((item) => ({
        id: item.id?.videoId,
        title: item.snippet?.title || '',
        channel: item.snippet?.channelTitle || '',
        thumbnail: item.snippet?.thumbnails?.medium?.url || item.snippet?.thumbnails?.default?.url || '',
      })).filter((item) => item.id),
    });
  } catch (error) {
    const result = safeError(error);
    res.status(result.status).json({ error: 'search_failed', message: result.message });
  }
});

app.get('/api/home', async (req, res) => {
  if (!process.env.YOUTUBE_API_KEY) {
    return res.status(503).json({ error: 'youtube_api_key_missing', message: 'Set YOUTUBE_API_KEY on the API server.' });
  }
  try {
    const youtube = youtubeClient(process.env.YOUTUBE_API_KEY);
    const response = await youtube.videos.list({
      part: 'snippet,contentDetails,statistics',
      chart: 'mostPopular',
      regionCode: String(req.query.region || 'FI').slice(0, 2).toUpperCase(),
      maxResults: 24,
    });
    res.json({
      items: (response.data.items || []).map((item) => ({
        id: item.id,
        title: item.snippet?.title || '',
        channel: item.snippet?.channelTitle || '',
        thumbnail: item.snippet?.thumbnails?.medium?.url || item.snippet?.thumbnails?.high?.url || '',
      })),
      source: 'popular',
    });
  } catch (error) {
    const result = safeError(error);
    res.status(result.status).json({ error: 'home_failed', message: result.message });
  }
});


// Account-scoped listening analytics. Legacy anonymous/API-key events remain
// outside personal analytics; they are never attributed to an arbitrary user.
app.get('/api/insights', requireSession, async (req, res) => {
  try {
    const id = req.duoSession.google_id;
    const [summary, topTracks, activity] = await Promise.all([
      pool.query(
        `SELECT COUNT(*) FILTER (WHERE seconds_played >= 30 OR finished)::int AS plays,
                COALESCE(SUM(seconds_played), 0)::bigint AS seconds_listened,
                COUNT(DISTINCT track)::int AS unique_tracks,
                COUNT(DISTINCT artist)::int AS unique_artists
         FROM plays WHERE google_id = $1`, [id]
      ),
      pool.query(
        `SELECT track, artist,
                COUNT(*) FILTER (WHERE seconds_played >= 30 OR finished)::int AS plays,
                COALESCE(SUM(seconds_played), 0)::bigint AS seconds_listened
         FROM plays WHERE google_id = $1
         GROUP BY track, artist
         ORDER BY plays DESC, seconds_listened DESC, track ASC
         LIMIT 100`, [id]
      ),
      pool.query(
        `SELECT date_trunc('day', started_at)::date AS day,
                COUNT(*) FILTER (WHERE seconds_played >= 30 OR finished)::int AS plays,
                COALESCE(SUM(seconds_played), 0)::bigint AS seconds_listened
         FROM plays WHERE google_id = $1 AND started_at >= now() - interval '365 days'
         GROUP BY 1 ORDER BY 1 ASC`, [id]
      )
    ]);
    res.json({
      summary: summary.rows[0] || { plays: 0, seconds_listened: 0, unique_tracks: 0, unique_artists: 0 },
      top_tracks: topTracks.rows,
      activity: activity.rows
    });
  } catch (error) {
    console.error('Account insights failed:', error.message);
    res.status(500).json({ error: 'insights_failed' });
  }
});

// Public leaderboard exposes aggregate listening counts and a display label only.
// Forest contents, track history and listening-time details are not exposed here.
app.get('/api/leaderboard', async (req, res) => {
  const scope = req.query.scope === 'friends' ? 'friends' : 'global';
  if (scope === 'friends') {
    return res.status(501).json({ error: 'friends_leaderboard_not_ready', message: 'Friends leaderboard will be enabled with the friends system.' });
  }
  try {
    const result = await pool.query(
      `SELECT p.google_id,
              COALESCE(NULLIF(p.name, ''), NULLIF(p.email, ''), 'DuoSound listener') AS display_name,
              COUNT(*) FILTER (WHERE pl.seconds_played >= 30 OR pl.finished)::int AS plays
       FROM user_sessions p
       JOIN plays pl ON pl.google_id = p.google_id
       WHERE p.expires_at > now()
       GROUP BY p.google_id, p.name, p.email
       ORDER BY plays DESC, display_name ASC
       LIMIT 100`
    );
    // Collapse multiple active sessions for the same Google account in SQL.
    res.json({ scope: 'global', items: result.rows.map(({ google_id, display_name, plays }, index) => ({ rank: index + 1, user_id: google_id, display_name, plays })) });
  } catch (error) {
    console.error('Global leaderboard failed:', error.message);
    res.status(500).json({ error: 'leaderboard_failed' });
  }
});

// Existing listening statistics endpoint.
app.post('/plays', requireStatsAuth, async (req, res) => {
  const { track, artist, started_at, seconds_played, finished, event_id } = req.body || {};
  const safeTrack = typeof track === 'string' ? track.trim().slice(0, 300) : '';
  const safeArtist = typeof artist === 'string' ? artist.trim().slice(0, 300) : '';
  const seconds = Number(seconds_played);
  const started = new Date(started_at);
  const eventId = typeof event_id === 'string' && /^[a-zA-Z0-9._:-]{8,120}$/.test(event_id) ? event_id : null;
  if (!safeTrack || !safeArtist || !started_at || Number.isNaN(started.getTime()) || !Number.isFinite(seconds) || seconds < 0 || seconds > 86400 || (event_id && !eventId)) {
    return res.status(400).json({ error: 'bad_input', message: 'Track, artist, valid start time and non-negative listening seconds are required.' });
  }
  try {
    const result = await pool.query(
      `INSERT INTO plays (track, artist, started_at, seconds_played, finished, event_id, google_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (event_id) WHERE event_id IS NOT NULL DO NOTHING
       RETURNING id`,
      [safeTrack, safeArtist, started.toISOString(), Math.round(seconds), Boolean(finished), eventId, req.duoSession?.google_id || null]
    );
    res.json({
      ok: true,
      id: result.rows[0]?.id || null,
      duplicate: result.rowCount === 0,
      counted: seconds >= 30 || Boolean(finished)
    });
  } catch (error) {
    console.error('Play statistics write failed:', error.message);
    res.status(500).json({ error: 'database_error', message: 'Could not save listening event.' });
  }
});

// Сколько раз сыграна каждая песня (считаем только нормальные прослушивания: 30 сек или дослушано)
app.get('/counts', requireStatsAuth, async (req, res) => {
  try {
    const result = req.duoSession
      ? await pool.query(
          `SELECT track, COUNT(*) FILTER (WHERE seconds_played >= 30 OR finished)::int AS plays
           FROM plays WHERE google_id = $1 GROUP BY track`, [req.duoSession.google_id]
        )
      : await pool.query(
          `SELECT n.track AS track, COALESCE(m.plays, c.plays, 0) AS plays
           FROM (SELECT track FROM tracks UNION SELECT track FROM plays) n
           LEFT JOIN (SELECT track, COUNT(*)::int AS plays FROM plays WHERE seconds_played >= 30 OR finished GROUP BY track) c ON c.track = n.track
           LEFT JOIN manual_counts m ON m.track = n.track`
        );
    const out = {};
    for (const row of result.rows) out[row.track] = row.plays;
    res.json(out);
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: 'db' });
  }
});

// Сохраняет названия песен, которые открыты в плеере
app.post('/tracks', requireStatsAuth, async (req, res) => {
  const raw = req.body && Array.isArray(req.body.names) ? req.body.names : [];
  const names = raw.filter((n) => typeof n === 'string' && n.length > 0 && n.length < 300).slice(0, 500);
  try {
    if (names.length) {
      await pool.query('INSERT INTO tracks (track) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING', [names]);
    }
    res.json({ ok: true, received: names.length });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: 'db' });
  }
});

// Ручная правка числа прослушиваний для песни
app.post('/manual', requireStatsAuth, async (req, res) => {
  const { track, plays } = req.body || {};
  if (!track || typeof plays !== 'number' || plays < 0) {
    return res.status(400).json({ error: 'bad input' });
  }
  try {
    await pool.query(
      'INSERT INTO manual_counts (track, plays) VALUES ($1, $2) ON CONFLICT (track) DO UPDATE SET plays = EXCLUDED.plays',
      [track, Math.round(plays)]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: 'db' });
  }
});


async function start() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required; refusing to start without durable storage.');
  await init();
  await pool.query('SELECT 1');
  app.listen(PORT, () => console.log('DuoSound API on port ' + PORT + ' — PostgreSQL ready'));
}

start().catch((error) => {
  console.error('DuoSound startup failed:', error.message);
  process.exit(1);
});
