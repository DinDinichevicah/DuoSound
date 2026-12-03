const express = require('express');
const { Pool } = require('pg');

const app = express();
app.use(express.json());

// Разрешаем запросы из браузера с других адресов (например, с сайта плеера)
app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Headers', 'Content-Type, x-api-key');
  res.set('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

// Таблица создаётся сама при запуске сервера, если её ещё нет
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
}

app.get('/', (req, res) => {
  res.send('DuoSound stats: ok');
});

// Запись одного прослушивания. Ключ API защищает от чужих записей.
app.post('/plays', async (req, res) => {
  if (req.get('x-api-key') !== process.env.API_KEY) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  const { track, artist, started_at, seconds_played, finished } = req.body || {};
  if (!track || !artist || !started_at || typeof seconds_played !== 'number') {
    return res.status(400).json({ error: 'bad input' });
  }
  await pool.query(
    'INSERT INTO plays (track, artist, started_at, seconds_played, finished) VALUES ($1, $2, $3, $4, $5)',
    [track, artist, started_at, Math.round(seconds_played), Boolean(finished)]
  );
  res.json({ ok: true });
});

const PORT = process.env.PORT || 10000;

// Сначала открываем порт, чтобы Render видел, что сервис работает
app.listen(PORT, () => console.log('Stats server on port ' + PORT));

// Потом подключаемся к базе; ошибки будут видны в логах
init()
  .then(() => console.log('Database ready'))
  .catch((err) => console.error('Database error:', err.message));
