const express = require('express');
const { Pool } = require('pg');
const { google } = require('googleapis');
const crypto = require('crypto');
const path = require('path');

const app = express();
app.set('trust proxy', 1);
// YouTube's embedded player requires an HTTP Referer identifying the embedding site.
// Keep the policy permissive enough for cross-origin YouTube iframe requests.
app.use((req, res, next) => {
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});
app.use(express.json({ limit: '1mb' }));

// Serve the complete DuoSound website and API from the same origin.
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'app.html')));

// PWA / Android (TWA) files. They are routed explicitly so the content type is always right
// and the service worker is never cached by the browser (updates must reach users at once).
app.get('/manifest.webmanifest', (req, res) => {
  res.type('application/manifest+json');
  res.set('Cache-Control', 'public, max-age=3600');
  res.sendFile(path.join(__dirname, 'public', 'manifest.webmanifest'));
});
app.get('/sw.js', (req, res) => {
  res.type('application/javascript');
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'public', 'sw.js'));
});
// Digital Asset Links: tells Android that the app com.duosound.app is allowed to open this site as a
// full-screen app (no browser bar). express.static ignores the ".well-known" folder, so it is served here.
// The fingerprint is public by nature (it is not the key itself). It belongs to the permanent signing key in
// android/duosound-upload-key.keystore.enc. More fingerprints can be added in Render as DUOSOUND_ANDROID_SHA256 (comma-separated).
const ANDROID_RELEASE_SHA256 = '40:00:95:A9:7F:98:43:B9:CD:04:C8:1C:22:36:31:8A:BE:BB:FB:AD:21:F0:E1:A1:00:31:75:DC:43:5F:56:BA';
app.get('/.well-known/assetlinks.json', (req, res) => {
  const fingerprints = [ANDROID_RELEASE_SHA256, ...(process.env.DUOSOUND_ANDROID_SHA256 || '').split(',')].map((value) => value.trim().toUpperCase()).filter((value) => /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(value));
  res.set('Cache-Control', 'public, max-age=300');
  res.json(fingerprints.length ? [{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: { namespace: 'android_app', package_name: 'com.duosound.app', sha256_cert_fingerprints: fingerprints },
  }] : []);
});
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
    await ensureProfile(session);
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
  auth.setCredentials(currentTokens);  auth.on('tokens', async (tokens) => {    try {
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
  await pool.query('ALTER TABLE plays ADD COLUMN IF NOT EXISTS google_id TEXT');  await pool.query('ALTER TABLE plays ADD COLUMN IF NOT EXISTS youtube_video_id TEXT');  await pool.query('CREATE INDEX IF NOT EXISTS plays_google_video_idx ON plays (google_id, youtube_video_id) WHERE youtube_video_id IS NOT NULL');  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS plays_event_id_unique_idx ON plays (event_id) WHERE event_id IS NOT NULL');  await pool.query('CREATE INDEX IF NOT EXISTS plays_google_started_idx ON plays (google_id, started_at DESC)');  await pool.query('CREATE INDEX IF NOT EXISTS plays_google_track_idx ON plays (google_id, track)');  await pool.query(`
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
    CREATE TABLE IF NOT EXISTS user_profiles (
      google_id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL DEFAULT 'DuoSound listener',
      forest_visibility TEXT NOT NULL DEFAULT 'friends' CHECK (forest_visibility IN ('friends','private','public')),
      created_at TIMESTAMPTZ DEFAULT now(),
      updated_at TIMESTAMPTZ DEFAULT now()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS friend_requests (
      id BIGSERIAL PRIMARY KEY,
      requester_id TEXT NOT NULL,
      recipient_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','declined')),
      created_at TIMESTAMPTZ DEFAULT now(),
      updated_at TIMESTAMPTZ DEFAULT now(),
      CHECK (requester_id <> recipient_id),
      UNIQUE (requester_id, recipient_id)
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS friendships (
      user_low TEXT NOT NULL,
      user_high TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT now(),
      PRIMARY KEY (user_low, user_high),
      CHECK (user_low < user_high)
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_blocks (
      blocker_id TEXT NOT NULL,
      blocked_id TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT now(),
      PRIMARY KEY (blocker_id, blocked_id),
      CHECK (blocker_id <> blocked_id)
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS friend_requests_recipient_idx ON friend_requests (recipient_id, status)');
  await pool.query('CREATE INDEX IF NOT EXISTS friendships_high_idx ON friendships (user_high)');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS jam_feedback (
      google_id TEXT NOT NULL,
      youtube_video_id TEXT NOT NULL,
      verdict TEXT NOT NULL CHECK (verdict IN ('song','not_song')),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (google_id, youtube_video_id)
    )
  `);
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
        'https://www.googleapis.com/auth/youtube.force-ssl',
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
    );    res.json({ region: result.rows[0].region, musicChannels: result.rows[0].music_channels });
  } catch (error) {    console.error('Preferences write failed:', error.message);
    res.status(500).json({ error: 'preferences_write_failed' });
  }
});


const jamCache = new Map();
const JAM_ALGORITHM_VERSION = 8;
app.get('/api/jam', requireSession, async (req, res) => {
  const userId = req.duoSession.google_id;
  const forceRefresh = req.query.refresh === '1';
  const cached = jamCache.get(userId);
  // Cache only results produced by the current recommendation model.
  if (cached && cached.version === JAM_ALGORITHM_VERSION &&
      !forceRefresh && Date.now() - cached.at < 3 * 60 * 60 * 1000) {
    return res.json({ ...cached.data, cached: true });
  }
  if (cached && cached.version === JAM_ALGORITHM_VERSION &&
      forceRefresh && Date.now() - cached.at < 60 * 1000) {
    return res.json({ ...cached.data, cached: true, refreshCooldown: true });
  }

  try {
    const feedbackResult = await pool.query(
      'SELECT youtube_video_id, verdict FROM jam_feedback WHERE google_id = $1',
      [userId]
    );
    const feedback = new Map(feedbackResult.rows.map(row => [row.youtube_video_id, row.verdict]));
    const history = await pool.query(
      `SELECT track, artist, youtube_video_id,
              COUNT(*) FILTER (WHERE seconds_played >= 30)::int AS plays,
              COUNT(*) FILTER (WHERE finished)::int AS completions,
              COUNT(*) FILTER (WHERE NOT finished AND seconds_played >= 8)::int AS skips,
              AVG(seconds_played)::int AS avg_seconds,
              MAX(started_at) AS last_played
       FROM plays
       WHERE google_id=$1 AND started_at >= now() - interval '180 days'
       GROUP BY track, artist, youtube_video_id
       HAVING COUNT(*) FILTER (WHERE seconds_played >= 30) > 0
          OR COUNT(*) FILTER (WHERE NOT finished AND seconds_played >= 8) >= 2
       ORDER BY plays DESC, last_played DESC
       LIMIT 500`,
      [userId]
    );
    const seeds = history.rows || [];
    // Current YouTube scrobbles store "video title — channel" and put the
    // channel name in artist. Only trust an artist explicitly present before
    // "|" or a legacy artist field that is not just the uploader/channel.
    const parseTrack = value => {
      const raw = String(value || '');
      const parts = raw.split('|');
      const titlePart = parts.length > 1 ? parts.slice(1).join('|') : parts[0];
      const channelMatch = titlePart.match(/\s+—\s+(.+)$/);
      return {
        title: titlePart.replace(/\s+—\s+.*$/, '').trim(),
        channel: channelMatch ? channelMatch[1].trim() : '',
        explicitArtist: parts.length > 1 ? parts[0].trim() : ''
      };
    };
    const songTitle = value => parseTrack(value).title;
    const isBlockedContent = value =>
      /\b(gta|grand theft auto|gameplay|gaming|walkthrough|let'?s play|trailer|teaser|cinematic|reaction|review|meme|shorts?)\b|трейлер|прохождение|геймплей|игров(ой|ого|ые)|реакци|обзор|мем|шортс/i
        .test(String(value || ''));
    const musicSeeds = seeds.filter(row => {
      const raw = String(row.track || '');
      return Number(row.plays || 0) > 0 && songTitle(raw).length > 1 && !isBlockedContent(raw);
    });

    if (!musicSeeds.length) {
      const data = {
        items: [],
        seed: null,
        message: 'Пока не хватает музыкальной истории для Jam. Послушай несколько обычных музыкальных треков в DuoSound — игровые ролики и трейлеры не будут использоваться.'
      };
      jamCache.set(userId, { at: Date.now(), version: JAM_ALGORITHM_VERSION, data });
      return res.json(data);
    }

    const normalize = value => String(value || '').toLocaleLowerCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zа-яё0-9]+/gi, ' ').trim();
    const tokens = value => normalize(value).split(/\s+/)
      .filter(token => token.length >= 3);
    const stopWords = new Set([
      'the','and','feat','with','official','audio','video','music','remix','live',
      'lyrics','visualizer','topic','records','песня','музыка','клип','официальный'
    ]);

    // Build a weighted taste profile from the whole listening history.
    const artistWeights = new Map();
    const termWeights = new Map();
    for (const row of musicSeeds) {
      const parsed = parseTrack(row.track);
      const storedArtist = String(row.artist || '').trim();
      const artistName = parsed.explicitArtist ||
        (storedArtist && normalize(storedArtist) !== normalize(parsed.channel) ? storedArtist : '');
      const plays = Math.max(1, Number(row.plays || 1));
      const completions = Number(row.completions || 0);
      const skips = Number(row.skips || 0);
      // Finishing a track is a stronger positive taste signal; leaving early is softer negative feedback.
      const engagement = Math.max(0.25, plays + completions * 1.5 - skips * 0.65);
      if (artistName && !isBlockedContent(artistName)) {
        artistWeights.set(artistName, (artistWeights.get(artistName) || 0) + engagement);
      }
      const artistTokens = new Set(tokens(artistName));
      for (const token of tokens(parsed.title)) {
        if (artistTokens.has(token) || stopWords.has(token)) continue;
        termWeights.set(token, (termWeights.get(token) || 0) + engagement);
      }
    }

    const rankedArtists = [...artistWeights.entries()]
      .sort((a, b) => b[1] - a[1]);
    // Sample broadly from the listener's strongest 50 distinct musical plays.
    const topSeeds = musicSeeds.slice().sort((a, b) => {
      const weight = row => Number(row.plays || 0) + Number(row.completions || 0) * 1.5 - Number(row.skips || 0) * 0.65;
      return weight(b) - weight(a) || String(b.last_played).localeCompare(String(a.last_played));
    }).slice(0, Math.min(50, musicSeeds.length));
    const seed = topSeeds[Math.floor(Math.random() * topSeeds.length)];
    const parsedSeed = parseTrack(seed.track);
    const storedSeedArtist = String(seed.artist || '').trim();
    const seedArtist = parsedSeed.explicitArtist ||
      (storedSeedArtist && normalize(storedSeedArtist) !== normalize(parsedSeed.channel) ? storedSeedArtist : '');
    const seedTrack = parsedSeed.title;

    const scoreCandidate = (videoId, videoTitle, channel, source, publishedAt) => {
      const titleText = normalize(videoTitle);
      const channelText = normalize(channel);
      const candidateTokens = new Set(tokens(titleText + ' ' + channelText));
      let score = source === 'discovery' ? 8 : source === 'subscription' ? 4 : 2;
      const priorListening = seeds.find(row => row.youtube_video_id === videoId);
      if (priorListening) {
        score += Math.min(12, Number(priorListening.completions || 0) * 4);
        score -= Math.min(10, Number(priorListening.skips || 0) * 2);
      }
      if (feedback.get(videoId) === 'song') score += 30;

      for (const [artistName, plays] of rankedArtists) {
        const artistText = normalize(artistName);
        if (!artistText || artistText.length < 3) continue;
        const artistTokens = tokens(artistName);
        const strength = Math.min(14, 4 + Math.log2(plays + 1) * 2);
        if (titleText.includes(artistText)) score += strength * 2.2;
        else if (channelText.includes(artistText)) score += strength * 1.5;
        else if (artistTokens.length) {
          const overlap = artistTokens.filter(token => candidateTokens.has(token)).length / artistTokens.length;
          if (overlap >= 0.5) score += strength * overlap * 0.8;
        }
      }

      for (const [token, plays] of termWeights) {
        if (candidateTokens.has(token)) score += Math.min(7, 1 + Math.log2(plays + 1) * 1.2);
      }
      if (seedArtist && titleText.includes(normalize(seedArtist))) score += 5;
      if (seedTrack && titleText.includes(normalize(seedTrack))) score += 2;

      if (/\b(official audio|official music video|lyrics|lyric video|visualizer|topic)\b/i.test(videoTitle)) score += 1.5;
      const published = Date.parse(publishedAt || '');
      if (Number.isFinite(published)) {
        const ageDays = Math.max(0, (Date.now() - published) / 86400000);
        score += Math.max(0, 2 - ageDays / 60);
      }
      return score + Math.random() * 1.25;
    };

    const youtube = authenticatedYoutube(req.duoSession);
    const candidates = new Map();
    const addItems = (items, source) => {
      for (const item of items || []) {
        const id = item.id?.videoId || item.contentDetails?.videoId || item.snippet?.resourceId?.videoId;
        if (!id || candidates.has(id)) continue;
        const snippet = item.snippet || {};
        const videoTitle = String(snippet.title || '').trim();
        const channel = snippet.videoOwnerChannelTitle || snippet.channelTitle || '';
        if (!videoTitle || isBlockedContent(videoTitle) ||
            /deleted video|private video|удалённое видео/i.test(videoTitle)) continue;
        candidates.set(id, {
          id,
          title: videoTitle,
          channel,
          thumbnail: snippet.thumbnails?.high?.url ||
            snippet.thumbnails?.medium?.url ||
            snippet.thumbnails?.default?.url || '',
          score: scoreCandidate(id, videoTitle, channel, source, snippet.publishedAt || ''),
          source,
          publishedAt: snippet.publishedAt || ''
        });
      }
    };

    // Primary discovery: search YouTube's Music category using the selected
    // musical seed. One search call per refresh keeps quota predictable.
    // Search around the randomly selected musical seed, so refreshes can
    // explore different parts of the listener's taste instead of one fixed query.
    const cleanQueryPart = value => String(value || '').replace(/["']/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90);
    const queryArtist = cleanQueryPart(seedArtist);
    const queryTrack = cleanQueryPart(seedTrack);
    const discoveryQuery = queryArtist && queryTrack
      ? '"' + queryArtist + '" "' + queryTrack + '"'
      : '"' + queryTrack + '" official audio';
    // Start the main discovery request now; collect subscriptions and playlists
    // while YouTube search is in flight instead of waiting for each source.
    const discoveryPromise = (async () => {
      try {
        const discovered = await youtube.search.list({
          part: 'snippet',
          type: 'video',
          videoCategoryId: '10',
          order: 'relevance',
          maxResults: 50,
          q: discoveryQuery
        });
        addItems(discovered.data.items, 'discovery');
      } catch (searchError) {
        // Still allow the subscription/playlist sources to work if search quota
        // is temporarily unavailable.
        console.warn('Jam discovery search failed:', searchError.message);
      }
    })();

    // Secondary discovery: followed channels plus channels explicitly marked
    // as music channels in DuoSound preferences.
    const [subscriptionsResult, preferenceResult] = await Promise.allSettled([
      youtube.subscriptions.list({ part: 'snippet', mine: true, maxResults: 50 }),
      pool.query('SELECT music_channels FROM account_preferences WHERE google_id = $1', [userId])
    ]);
    const subscriptions = subscriptionsResult.status === 'fulfilled' ? subscriptionsResult.value : { data: { items: [] } };
    if (subscriptionsResult.status === 'rejected') console.warn('Jam subscriptions source failed:', subscriptionsResult.reason?.message);
    const subscribed = (subscriptions.data.items || [])
      .map(item => ({
        id: item.snippet?.resourceId?.channelId,
        title: item.snippet?.title || ''
      }))
      .filter(item => item.id);
    const configuredChannels = preferenceResult.status === 'fulfilled' && Array.isArray(preferenceResult.value.rows[0]?.music_channels)
      ? preferenceResult.value.rows[0].music_channels : [];
    if (preferenceResult.status === 'rejected') console.warn('Jam music-channel preferences failed:', preferenceResult.reason?.message);
    const channelMap = new Map(subscribed.map(item => [item.id, item]));
    for (const id of configuredChannels) {
      if (!channelMap.has(id)) channelMap.set(id, { id, title: '' });
    }

    const channelIds = [...channelMap.keys()].slice(0, 50);
    if (channelIds.length) {
      try {
        const channelResponse = await youtube.channels.list({
          part: 'contentDetails,snippet',
          id: channelIds.join(','),
          maxResults: 50
        });
        const uploads = (channelResponse.data.items || [])
          .map(channel => ({
            id: channel.contentDetails?.relatedPlaylists?.uploads,
            title: channel.snippet?.title || channelMap.get(channel.id)?.title || ''
          }))
          .filter(channel => channel.id);
        await Promise.all(uploads.slice(0, 5).map(async channel => {
          try {
            const response = await youtube.playlistItems.list({
              part: 'snippet,contentDetails',
              playlistId: channel.id,
              maxResults: 50
            });
            addItems(response.data.items, 'subscription');
          } catch (error) {
            console.warn('Jam channel playlist failed:', channel.id, error.message);
          }
        }));
      } catch (error) {
        console.warn('Jam channel discovery failed:', error.message);
      }
    }

    // User playlists are supporting sources, not the recommendation engine.
    try {
      const playlists = await youtube.playlists.list({
        part: 'snippet,contentDetails',
        mine: true,
        maxResults: 25
      });
      const ownPlaylists = (playlists.data.items || [])
        .filter(item => Number(item.contentDetails?.itemCount || 0) > 0)
        .sort((a, b) => Number(b.contentDetails?.itemCount || 0) - Number(a.contentDetails?.itemCount || 0))
        .slice(0, 3);
      await Promise.all(ownPlaylists.map(async playlist => {
        try {
          const response = await youtube.playlistItems.list({
            part: 'snippet,contentDetails',
            playlistId: playlist.id,
            maxResults: 50
          });
          addItems(response.data.items, 'playlist');
        } catch (error) {
          console.warn('Jam user playlist failed:', playlist.id, error.message);
        }
      }));
    } catch (error) {
      console.warn('Jam user playlists source failed:', error.message);
    }

    await discoveryPromise;

    // Duration is the reliable API-side Shorts signal available to us.
    const candidateIds = [...candidates.keys()];
    const videoDetails = new Map();
    const detailBatches = [];
    for (let index = 0; index < candidateIds.length; index += 50) {
      detailBatches.push(candidateIds.slice(index, index + 50));
    }
    await Promise.all(detailBatches.map(async batch => {
      try {
        const response = await youtube.videos.list({
          part: 'snippet,contentDetails',
          id: batch.join(','),
          maxResults: 50
        });
        for (const video of response.data.items || []) {
          videoDetails.set(video.id, {
            duration: video.contentDetails?.duration || '',
            categoryId: String(video.snippet?.categoryId || ''),
            description: String(video.snippet?.description || '').slice(0, 4000),
            tags: Array.isArray(video.snippet?.tags) ? video.snippet.tags.slice(0, 30).join(' ') : ''
          });
        }
      } catch (error) {
        console.warn('Jam video details batch failed:', error.message);
      }
    }));
    const parseDuration = duration => {
      const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(duration || '');
      if (!match) return 0;
      return Number(match[1] || 0) * 3600 +
        Number(match[2] || 0) * 60 + Number(match[3] || 0);
    };
    const classifyMusic = (candidate, details) => {
      const title = normalize(candidate.title);
      const channel = normalize(candidate.channel);
      const description = normalize(details.description || '');
      const tags = normalize(details.tags || '');
      const text = title + ' ' + channel + ' ' + description + ' ' + tags;
      const negative = /\b(gameplay|walkthrough|let'?s play|speedrun|review|reaction|trailer|teaser|podcast|interview|commentary|news|tutorial|how to|meme|compilation|highlights|stream|full episode|episode)\b|\b(gta|grand theft auto)\b|прохождение|геймплей|реакци|обзор|трейлер|подкаст|интервью|новости|обучение|нарезка|стрим|серия/i;
      if (negative.test(text)) return { isMusic: false, confidence: 0, reason: 'non_music_context' };
      let score = 0;
      const signals = [];
      if (details.categoryId === '10') { score += 6; signals.push('music_category'); }
      if (/\b(official audio|official music video|music video|lyrics|lyric video|visualizer|audio|single|album|remix|live performance|acoustic|cover|karaoke|topic|vevo)\b/.test(text)) { score += 3; signals.push('music_metadata'); }
      if (/\b(official|vevo|topic|records|music|audio)\b/.test(channel)) { score += 1.5; signals.push('music_channel'); }
      if (/\b(song|track|album|artist|singer|music|lyrics|музыка|песня|альбом|исполнитель|клип)\b/.test(text)) { score += 1.5; signals.push('music_terms'); }
      if (Number(details.durationSeconds) >= 60) score += 0.5;
      return { isMusic: score >= 3, confidence: Math.min(0.99, score / 12), reason: signals.join(',') || 'weak_music_signals' };
    };
    for (const [id, candidate] of candidates) {
      const details = videoDetails.get(id) || {};
      const seconds = parseDuration(details.duration);
      const classification = classifyMusic(candidate, { ...details, durationSeconds: seconds });
      if (feedback.get(id) === 'not_song') candidates.delete(id);
      candidate.musicConfidence = classification.confidence;
      candidate.musicReason = classification.reason;
      if (!seconds || seconds < 45 ||
          /#shorts|\bshorts\b|#шортс|\bшортс\b/i.test(candidate.title) ||
          (!classification.isMusic && feedback.get(id) !== 'song')) {
        candidates.delete(id);
      }
    }

    // Avoid returning a wall of near-identical uploads from one artist/channel.
    const ranked = [...candidates.values()]
      .sort((a, b) => b.score - a.score ||
        String(b.publishedAt).localeCompare(String(a.publishedAt)));
    const selected = [];
    const channelCounts = new Map();
    const artistCounts = new Map();
    for (const item of ranked) {
      const channelKey = normalize(item.channel) || item.id;
      if ((channelCounts.get(channelKey) || 0) >= 2) continue;
      const matchedArtist = rankedArtists
        .map(([name]) => name)
        .find(name => normalize(item.title + ' ' + item.channel).includes(normalize(name)));
      const artistKey = matchedArtist ? normalize(matchedArtist) : '';
      if (artistKey && (artistCounts.get(artistKey) || 0) >= 4) continue;

      // Do not let a single familiar channel dominate the entire mix.
      selected.push(item);
      channelCounts.set(channelKey, (channelCounts.get(channelKey) || 0) + 1);
      if (artistKey) artistCounts.set(artistKey, (artistCounts.get(artistKey) || 0) + 1);
      if (selected.length >= 60) break;
    }

    const items = selected.map(({ score, source, publishedAt, ...item }) => item);
    const data = {
      items,
      seed: { track: seedTrack || seed.track, artist: seedArtist, plays: Number(seed.plays || 0) },
      message: items.length
        ? ''
        : 'Пока не удалось найти подходящую музыку по истории и музыкальным каналам. Добавь любимых исполнителей или музыкальные каналы в подписки DuoSound.'
    };
    jamCache.set(userId, { at: Date.now(), version: JAM_ALGORITHM_VERSION, data });
    if (jamCache.size > 500) jamCache.delete(jamCache.keys().next().value);
    res.json(data);
  } catch (error) {
    const result = safeError(error);
    const quotaMessage = /quotaExceeded|quota exceeded|dailyLimitExceeded/i.test(error.message || '');
    res.status(result.status).json({
      error: 'jam_unavailable',
      message: quotaMessage
        ? 'YouTube временно ограничил запросы к API. Попробуй обновить Jam позже, когда квота восстановится.'
        : 'Не удалось собрать Jam: ' + result.message
    });
  }
});

app.post('/api/jam/feedback', requireSession, async (req, res) => {
  const videoId = typeof req.body?.videoId === 'string' ? req.body.videoId : '';
  const verdict = req.body?.verdict;
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId) || !['song','not_song'].includes(verdict)) {
    return res.status(400).json({ error: 'invalid_feedback' });
  }
  try {
    await pool.query(
      `INSERT INTO jam_feedback (google_id, youtube_video_id, verdict)
       VALUES ($1,$2,$3)
       ON CONFLICT (google_id, youtube_video_id)
       DO UPDATE SET verdict=EXCLUDED.verdict, updated_at=now()`,
      [req.duoSession.google_id, videoId, verdict]
    );
    jamCache.delete(req.duoSession.google_id);
    res.json({ ok: true, verdict });
  } catch (error) {
    console.error('Jam feedback save failed:', error.message);
    res.status(500).json({ error: 'jam_feedback_failed' });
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

const relatedCache = new Map();
const aspectCache = new Map();
app.get('/api/videos/:videoId/related', async (req, res) => {  try {
    const videoId = String(req.params.videoId || '');
    if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) return res.status(400).json({ error: 'invalid_video_id' });
    const cachedRelated = relatedCache.get(videoId);
    if (cachedRelated && Date.now() - cachedRelated.at < 12 * 3600 * 1000) return res.json({ items: cachedRelated.items });
    const session = await currentSession(req);
    const youtube = session ? authenticatedYoutube(session) : google.youtube({ version: 'v3', auth: process.env.YOUTUBE_API_KEY });
    const details = await youtube.videos.list({ part: 'snippet', id: videoId, maxResults: 1 });
    const snippet = details.data.items?.[0]?.snippet;
    if (!snippet) return res.json({ items: [] });
    // relatedToVideoId was deprecated by YouTube; use title + channel as a discovery query instead.
    const query = [snippet.title, snippet.channelTitle].filter(Boolean).join(' ').slice(0, 180);
    const response = await youtube.search.list({ part: 'snippet', q: query, type: 'video', maxResults: 18, regionCode: 'FI', safeSearch: 'moderate' });
    const items = (response.data.items || []).map(item => ({
      id: item.id?.videoId, title: item.snippet?.title || '', channel: item.snippet?.channelTitle || '',
      thumbnail: item.snippet?.thumbnails?.medium?.url || item.snippet?.thumbnails?.default?.url || ''
    })).filter(item => item.id && item.id !== videoId);
    relatedCache.set(videoId, { at: Date.now(), items });
    if (relatedCache.size > 500) relatedCache.delete(relatedCache.keys().next().value);
    res.json({ items });
  } catch (error) {
    const result = safeError(error); res.status(result.status).json({ error: 'related_videos_failed', message: result.message });
  }
});

// Real aspect ratio of a video (via YouTube oEmbed) so the player window can match it.
app.get('/api/videos/:videoId/aspect', async (req, res) => {
  const videoId = String(req.params.videoId || '');
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) return res.status(400).json({ error: 'invalid_video_id' });
  const cached = aspectCache.get(videoId);
  if (cached) return res.json({ ratio: cached });
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const response = await fetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + videoId), { signal: controller.signal });
    clearTimeout(timer);
    if (!response.ok) throw new Error('oembed_' + response.status);
    const data = await response.json();
    const ratio = Number(data.width) / Number(data.height);
    if (!(ratio > 0.4 && ratio < 2.6)) throw new Error('bad_ratio');
    aspectCache.set(videoId, ratio);
    if (aspectCache.size > 2000) aspectCache.delete(aspectCache.keys().next().value);
    res.json({ ratio });
  } catch (_) {
    res.json({ ratio: 16 / 9 });
  }
});

app.get('/api/videos/:videoId/comments', requireSession, async (req, res) => {
  try {
    const videoId = String(req.params.videoId || '');
    if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) return res.status(400).json({ error: 'invalid_video_id' });
    const youtube = authenticatedYoutube(req.duoSession);
    const response = await youtube.commentThreads.list({      part: 'snippet,replies', videoId, maxResults: 30, order: 'relevance', textFormat: 'plainText'
    });
    res.json({ items: (response.data.items || []).map(item => {      const top = item.snippet?.topLevelComment?.snippet || {};
      return { author: top.authorDisplayName || 'YouTube user', text: top.textDisplay || '', likeCount: top.likeCount || 0, publishedAt: top.publishedAt || '' };
    }) });  } catch (error) {
    const result = safeError(error);
    const message = result.status === 403
      ? 'Для комментариев переподключи Google и разреши доступ к YouTube. Если автор отключил комментарии, они недоступны.'
      : result.status === 401 ? 'Сессия YouTube истекла. Войди через Google ещё раз.' : 'YouTube временно не отдаёт комментарии.';
    res.status(result.status).json({ error: 'comments_unavailable', message });
  }
});

app.post('/api/videos/:videoId/like', requireSession, async (req, res) => {
  try {
    const videoId = String(req.params.videoId || '');
    if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) return res.status(400).json({ error: 'invalid_video_id' });
    const youtube = authenticatedYoutube(req.duoSession);
    await youtube.videos.rate({ id: videoId, rating: 'like' });
    res.json({ ok: true, videoId, rating: 'like' });
  } catch (error) {
    const result = safeError(error);
    const message = result.status === 403
      ? 'Чтобы ставить лайки, переподключи Google и разреши доступ к YouTube.'
      : result.status === 401 ? 'Сессия YouTube истекла. Войди через Google ещё раз.' : 'Не удалось поставить лайк. Попробуй позже.';
    res.status(result.status).json({ error: 'video_like_failed', message });  }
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
        channel: item.snippet?.channelTitle || '',        thumbnail: item.snippet?.thumbnails?.medium?.url || item.snippet?.thumbnails?.default?.url || '',
      })).filter((item) => item.id),
    });
  } catch (error) {
    const result = safeError(error);
    res.status(result.status).json({ error: 'search_failed', message: result.message });
  }});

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



async function ensureProfile(session) {
  const id = session.google_id;
  const username = 'user_' + crypto.createHash('sha256').update(id).digest('hex').slice(0, 10);
  await pool.query(
    `INSERT INTO user_profiles (google_id, username, display_name)
     VALUES ($1, $2, $3) ON CONFLICT (google_id) DO NOTHING`,
    [id, username, session.name || 'DuoSound listener']
  );
  const result = await pool.query('SELECT google_id, username, display_name, forest_visibility FROM user_profiles WHERE google_id = $1', [id]);
  return result.rows[0];
}

app.get('/api/profile', requireSession, async (req, res) => {
  try { res.json(await ensureProfile(req.duoSession)); }
  catch (error) { console.error('Profile read failed:', error.message); res.status(500).json({ error: 'profile_failed' }); }
});

app.put('/api/profile', requireSession, async (req, res) => {
  const username = typeof req.body?.username === 'string' ? req.body.username.trim().toLowerCase() : '';
  const displayName = typeof req.body?.display_name === 'string' ? req.body.display_name.trim().slice(0, 40) : '';
  const visibility = req.body?.forest_visibility;
  if (!/^[a-z0-9_]{3,24}$/.test(username) || !displayName || !['friends','private','public'].includes(visibility)) {
    return res.status(400).json({ error: 'bad_profile', message: 'Укажи ник из 3–24 латинских букв/цифр/_, имя и допустимую приватность леса.' });
  }
  try {
    await ensureProfile(req.duoSession);
    const result = await pool.query(
      `UPDATE user_profiles SET username=$1, display_name=$2, forest_visibility=$3, updated_at=now()
       WHERE google_id=$4 RETURNING google_id, username, display_name, forest_visibility`,
      [username, displayName, visibility, req.duoSession.google_id]
    );
    res.json(result.rows[0]);
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'username_taken' });
    console.error('Profile update failed:', error.message); res.status(500).json({ error: 'profile_update_failed' });
  }
});

app.get('/api/users/search', requireSession, async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase().replace(/^@/, '') : '';
  if (q.length < 3) return res.json({ items: [] });
  try {
    await ensureProfile(req.duoSession);
    const result = await pool.query(
      `SELECT p.username, p.display_name
       FROM user_profiles p
       WHERE p.google_id <> $1 AND p.username LIKE $2
         AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE
           (b.blocker_id=$1 AND b.blocked_id=p.google_id) OR
           (b.blocker_id=p.google_id AND b.blocked_id=$1))
       ORDER BY p.username LIMIT 20`,
      [req.duoSession.google_id, q + '%']
    );
    res.json({ items: result.rows });
  } catch (error) { console.error('User search failed:', error.message); res.status(500).json({ error: 'user_search_failed' }); }
});

app.get('/api/friends', requireSession, async (req, res) => {
  try {
    await ensureProfile(req.duoSession);
    const result = await pool.query(
      `SELECT p.username, p.display_name
       FROM friendships f
       JOIN user_profiles p ON p.google_id = CASE WHEN f.user_low=$1 THEN f.user_high ELSE f.user_low END
       WHERE f.user_low=$1 OR f.user_high=$1
       ORDER BY p.username`,
      [req.duoSession.google_id]
    );
    res.json({ items: result.rows });
  } catch (error) { console.error('Friends list failed:', error.message); res.status(500).json({ error: 'friends_failed' }); }
});

app.get('/api/friends/requests', requireSession, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT r.id, r.status, r.created_at, p.username, p.display_name
       FROM friend_requests r JOIN user_profiles p ON p.google_id=r.requester_id
       WHERE r.recipient_id=$1 AND r.status='pending' ORDER BY r.created_at DESC`,
      [req.duoSession.google_id]
    );
    res.json({ items: result.rows });
  } catch (error) { console.error('Friend requests read failed:', error.message); res.status(500).json({ error: 'friend_requests_failed' }); }
});
app.post('/api/friends/requests', requireSession, async (req, res) => {
  const username = typeof req.body?.username === 'string' ? req.body.username.trim().toLowerCase().replace(/^@/, '') : '';
  if (!/^[a-z0-9_]{3,24}$/.test(username)) return res.status(400).json({ error: 'bad_username' });  try {
    await ensureProfile(req.duoSession);
    const target = await pool.query('SELECT google_id FROM user_profiles WHERE username=$1', [username]);
    if (!target.rowCount) return res.status(404).json({ error: 'user_not_found' });
    const targetId = target.rows[0].google_id;
    const me = req.duoSession.google_id;
    if (targetId === me) return res.status(400).json({ error: 'cannot_friend_self' });
    const blocked = await pool.query(
      'SELECT 1 FROM user_blocks WHERE (blocker_id=$1 AND blocked_id=$2) OR (blocker_id=$2 AND blocked_id=$1)',
      [me, targetId]
    );
    if (blocked.rowCount) return res.status(403).json({ error: 'user_unavailable' });
    const existing = await pool.query(
      'SELECT 1 FROM friendships WHERE user_low=LEAST($1,$2) AND user_high=GREATEST($1,$2)',
      [me, targetId]
    );
    if (existing.rowCount) return res.status(409).json({ error: 'already_friends' });
    const result = await pool.query(
      `INSERT INTO friend_requests (requester_id, recipient_id)
       VALUES ($1,$2) ON CONFLICT (requester_id,recipient_id)
       DO UPDATE SET status='pending', updated_at=now()
       RETURNING id, status`,
      [me, targetId]
    );
    res.status(201).json(result.rows[0]);
  } catch (error) { console.error('Friend request create failed:', error.message); res.status(500).json({ error: 'friend_request_failed' }); }
});

app.post('/api/friends/requests/:id/:action', requireSession, async (req, res) => {
  const requestId = Number(req.params.id);
  const action = req.params.action;
  if (!Number.isSafeInteger(requestId) || requestId < 1 || !['accept','decline'].includes(action)) return res.status(400).json({ error: 'bad_request' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(
      'SELECT id, requester_id, recipient_id FROM friend_requests WHERE id=$1 AND recipient_id=$2 AND status=$3 FOR UPDATE',
      [requestId, req.duoSession.google_id, 'pending']
    );
    if (!found.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'request_not_found' }); }
    const request = found.rows[0];
    const status = action === 'accept' ? 'accepted' : 'declined';
    await client.query('UPDATE friend_requests SET status=$1, updated_at=now() WHERE id=$2', [status, requestId]);
    if (action === 'accept') {
      await client.query(
        'INSERT INTO friendships (user_low,user_high) VALUES (LEAST($1,$2),GREATEST($1,$2)) ON CONFLICT DO NOTHING',
        [request.requester_id, request.recipient_id]
      );
    }
    await client.query('COMMIT');
    res.json({ ok: true, status });
  } catch (error) { await client.query('ROLLBACK'); console.error('Friend request decision failed:', error.message); res.status(500).json({ error: 'friend_request_update_failed' }); }  finally { client.release(); }});

app.delete('/api/friends/:username', requireSession, async (req, res) => {
  try {    const target = await pool.query('SELECT google_id FROM user_profiles WHERE username=$1', [String(req.params.username).toLowerCase()]);
    if (!target.rowCount) return res.status(404).json({ error: 'user_not_found' });
    await pool.query(
      'DELETE FROM friendships WHERE user_low=LEAST($1,$2) AND user_high=GREATEST($1,$2)',
      [req.duoSession.google_id, target.rows[0].google_id]
    );
    res.json({ ok: true });
  } catch (error) { console.error('Friend removal failed:', error.message); res.status(500).json({ error: 'friend_remove_failed' }); }
});

app.post('/api/users/:username/block', requireSession, async (req, res) => {
  try {
    const target = await pool.query('SELECT google_id FROM user_profiles WHERE username=$1', [String(req.params.username).toLowerCase()]);
    if (!target.rowCount || target.rows[0].google_id === req.duoSession.google_id) return res.status(404).json({ error: 'user_not_found' });
    const id = target.rows[0].google_id;
    await pool.query('INSERT INTO user_blocks (blocker_id,blocked_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [req.duoSession.google_id,id]);
    await pool.query('DELETE FROM friendships WHERE user_low=LEAST($1,$2) AND user_high=GREATEST($1,$2)', [req.duoSession.google_id,id]);
    await pool.query("UPDATE friend_requests SET status='declined',updated_at=now() WHERE status='pending' AND ((requester_id=$1 AND recipient_id=$2) OR (requester_id=$2 AND recipient_id=$1))", [req.duoSession.google_id,id]);
    res.json({ ok: true });
  } catch (error) { console.error('User block failed:', error.message); res.status(500).json({ error: 'block_failed' }); }});

app.get('/api/friends/:username/forest', requireSession, async (req, res) => {
  try {
    const target = await pool.query(
      'SELECT google_id, username, display_name, forest_visibility FROM user_profiles WHERE username=$1',
      [String(req.params.username).toLowerCase()]
    );
    if (!target.rowCount) return res.status(404).json({ error: 'user_not_found' });
    const friendId = target.rows[0].google_id;
    const me = req.duoSession.google_id;
    const friendship = await pool.query(
      'SELECT 1 FROM friendships WHERE user_low=LEAST($1,$2) AND user_high=GREATEST($1,$2)',
      [me, friendId]
    );
    const visibility = target.rows[0].forest_visibility;
    if (friendId !== me && (visibility === 'private' || (visibility === 'friends' && !friendship.rowCount))) {
      return res.status(403).json({ error: 'forest_private' });
    }
    const tracks = await pool.query(
      `SELECT track, artist,
              COUNT(*) FILTER (WHERE seconds_played >= 30)::int AS plays
       FROM plays WHERE google_id=$1 GROUP BY track,artist ORDER BY plays DESC,track ASC`,
      [friendId]
    );
    res.json({ profile: { username: target.rows[0].username, display_name: target.rows[0].display_name }, tracks: tracks.rows });
  } catch (error) { console.error('Friend forest read failed:', error.message); res.status(500).json({ error: 'forest_failed' }); }
});

// Account-scoped listening analytics. Legacy anonymous/API-key events remain
// outside personal analytics; they are never attributed to an arbitrary user.
app.get('/api/insights', requireSession, async (req, res) => {
  try {
    const id = req.duoSession.google_id;
    const [summary, topTracks, activity] = await Promise.all([
      pool.query(
        `SELECT COUNT(*) FILTER (WHERE seconds_played >= 30)::int AS plays,
                COUNT(DISTINCT track)::int AS unique_tracks,
                COUNT(DISTINCT artist)::int AS unique_artists
         FROM plays WHERE google_id = $1`, [id]
      ),
      pool.query(
        `SELECT track, artist,
                COUNT(*) FILTER (WHERE seconds_played >= 30)::int AS plays
         FROM plays WHERE google_id = $1
         GROUP BY track, artist
         ORDER BY plays DESC, track ASC
         LIMIT 100`, [id]
      ),
      pool.query(
        `SELECT date_trunc('day', started_at)::date AS day,
                COUNT(*) FILTER (WHERE seconds_played >= 30)::int AS plays
         FROM plays WHERE google_id = $1 AND started_at >= now() - interval '365 days'
         GROUP BY 1 ORDER BY 1 ASC`, [id]
      )
    ]);
    res.json({
      summary: summary.rows[0] || { plays: 0, unique_tracks: 0, unique_artists: 0 },
      top_tracks: topTracks.rows,
      activity: activity.rows
    });
  } catch (error) {
    console.error('Account insights failed:', error.message);
    res.status(500).json({ error: 'insights_failed' });
  }
});

app.get('/api/insights/track', requireSession, async (req, res) => {
  const track = typeof req.query.track === 'string' ? req.query.track.trim().slice(0, 300) : '';
  const artist = typeof req.query.artist === 'string' ? req.query.artist.trim().slice(0, 200) : '';
  if (!track) return res.status(400).json({ error: 'track_required' });
  try {
    const id = req.duoSession.google_id;
    const [summary, history] = await Promise.all([
      pool.query(
        `SELECT COUNT(*) FILTER (WHERE seconds_played >= 30)::int AS plays
         FROM plays WHERE google_id=$1 AND track=$2 AND ($3='' OR artist=$3)`,
        [id, track, artist]
      ),
      pool.query(
        `SELECT date_trunc('day',started_at)::date AS day,
                COUNT(*) FILTER (WHERE seconds_played >= 30)::int AS plays
         FROM plays WHERE google_id=$1 AND track=$2 AND ($3='' OR artist=$3)
           AND started_at >= now() - interval '365 days'
         GROUP BY 1 ORDER BY 1 ASC`,
        [id, track, artist]
      )
    ]);
    res.json({ summary: summary.rows[0], history: history.rows });
  } catch (error) { console.error('Track insights failed:', error.message); res.status(500).json({ error: 'track_insights_failed' }); }
});

// Public leaderboard shows only scrobble counts and display names.
app.get('/api/leaderboard', async (req, res) => {
  const scope = req.query.scope === 'friends' ? 'friends' : 'global';
  try {
    let result;
    if (scope === 'friends') {
      const session = await currentSession(req);
      if (!session) return res.status(401).json({ error: 'not_signed_in' });
      await ensureGoogleIdentity(session);
      await ensureProfile(session);
      result = await pool.query(
        `WITH members AS (
           SELECT $1::text AS google_id
           UNION
           SELECT CASE WHEN f.user_low=$1 THEN f.user_high ELSE f.user_low END
           FROM friendships f WHERE f.user_low=$1 OR f.user_high=$1
         )
         SELECT p.display_name,
                COUNT(DISTINCT pl.id) FILTER (WHERE pl.seconds_played >= 30)::int AS plays
         FROM members m JOIN user_profiles p ON p.google_id=m.google_id
         LEFT JOIN plays pl ON pl.google_id=m.google_id
         GROUP BY p.google_id,p.display_name
         ORDER BY plays DESC, p.display_name ASC LIMIT 100`, [session.google_id]
      );
    } else {
      result = await pool.query(
        `SELECT p.display_name,
                COUNT(DISTINCT pl.id) FILTER (WHERE pl.seconds_played >= 30)::int AS plays
         FROM user_profiles p LEFT JOIN plays pl ON pl.google_id=p.google_id
         GROUP BY p.google_id,p.display_name
         ORDER BY plays DESC, p.display_name ASC LIMIT 100`
      );
    }
    res.json({ scope, items: result.rows.map(({ display_name, plays }, index) => ({ rank:index+1, display_name, plays })) });
  } catch (error) {
    console.error('Leaderboard failed:', error.message);
    res.status(500).json({ error: 'leaderboard_failed' });
  }
});

// Existing listening statistics endpoint.
app.post('/plays', requireSession, async (req, res) => {
  const { track, artist, started_at, seconds_played, event_id, video_id } = req.body || {};
  const safeTrack = typeof track === 'string' ? track.trim().slice(0, 300) : '';
  const safeArtist = typeof artist === 'string' ? artist.trim().slice(0, 300) : '';
  const seconds = Number(seconds_played);
  const started = new Date(started_at);
  const eventId = typeof event_id === 'string' && /^[a-zA-Z0-9._:-]{8,120}$/.test(event_id) ? event_id : null;
  const videoId = typeof video_id === 'string' && /^[a-zA-Z0-9_-]{11}$/.test(video_id) ? video_id : null;
  if (!safeTrack || !safeArtist || !started_at || Number.isNaN(started.getTime()) || !Number.isFinite(seconds) || seconds < 0 || seconds > 86400 || (event_id && !eventId)) {
    return res.status(400).json({ error: 'bad_input', message: 'Track, artist, valid start time and a non-negative scrobble threshold are required.' });
  }
  try {
    const counted = seconds >= 30;
    const result = await pool.query(
      `INSERT INTO plays (track, artist, started_at, seconds_played, finished, event_id, google_id, youtube_video_id)
       SELECT $1, $2, $3, $4, false, $5, $6, $7
       WHERE NOT EXISTS (
         SELECT 1 FROM plays
         WHERE google_id = $6 AND track = $1 AND seconds_played >= 30 AND created_at > now() - interval '30 seconds'
       )
       ON CONFLICT (event_id) WHERE event_id IS NOT NULL DO NOTHING
       RETURNING id`,
      [safeTrack, safeArtist, started.toISOString(), counted ? 30 : 0, eventId, req.duoSession.google_id, videoId]
    );
    res.json({
      ok: true,
      id: result.rows[0]?.id || null,
      duplicate: result.rowCount === 0,
      counted: counted && result.rowCount > 0,
      throttled: counted && result.rowCount === 0
    });
  } catch (error) {
    console.error('Play statistics write failed:', error.message);
    res.status(500).json({ error: 'database_error', message: 'Could not save listening event.' });
  }
});

// Сколько раз сыграна каждая песня (один скроббл после 30 секунд).
app.get('/counts', requireStatsAuth, async (req, res) => {
  try {    const result = req.duoSession
      ? await pool.query(
          `SELECT track, COUNT(*) FILTER (WHERE seconds_played >= 30)::int AS plays
           FROM plays WHERE google_id = $1 GROUP BY track`, [req.duoSession.google_id]
        )      : await pool.query(
          `SELECT n.track AS track, COALESCE(c.plays, 0) AS plays
           FROM (SELECT track FROM tracks UNION SELECT track FROM plays) n
           LEFT JOIN (SELECT track, COUNT(*)::int AS plays FROM plays WHERE seconds_played >= 30 GROUP BY track) c ON c.track = n.track`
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
app.post('/manual', async (req, res, next) => {
  const adminKey = process.env.DUOSOUND_ADMIN_KEY;
  if (!adminKey || req.get('x-duosound-admin-key') !== adminKey) {
    return res.status(403).json({ error: 'forbidden', message: 'Manual forest edits are disabled for public users.' });
  }
  next();
}, async (req, res) => {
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