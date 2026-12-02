// Postgres persistence. Production: Neon (DATABASE_URL). Local dev / tests: embedded PGlite,
// so the project still runs with zero setup. Queries use `?` placeholders (converted to $n).
const MIGRATIONS = [
  `CREATE TABLE users (
     id TEXT PRIMARY KEY,
     username TEXT NOT NULL,
     email TEXT UNIQUE,
     google_sub TEXT UNIQUE,
     apple_sub TEXT UNIQUE,
     token_hash TEXT NOT NULL UNIQUE,
     avatar TEXT NOT NULL DEFAULT '🐙',
     country TEXT,
     show_country INTEGER NOT NULL DEFAULT 1,
     level INTEGER NOT NULL DEFAULT 1,
     xp INTEGER NOT NULL DEFAULT 0,
     rating INTEGER NOT NULL DEFAULT 1000,
     is_guest INTEGER NOT NULL DEFAULT 1,
     banned INTEGER NOT NULL DEFAULT 0,
     ban_reason TEXT,
     created_at BIGINT NOT NULL,
     last_seen BIGINT NOT NULL
   );
   CREATE UNIQUE INDEX idx_users_name ON users (lower(username));
   CREATE INDEX idx_users_rating ON users (rating DESC);
   CREATE INDEX idx_users_country ON users (country, rating DESC);

   CREATE TABLE matches (
     id TEXT PRIMARY KEY, room_id TEXT, mode TEXT NOT NULL, kind TEXT NOT NULL,
     host_id TEXT NOT NULL REFERENCES users(id), guest_id TEXT, bot_level TEXT,
     puzzle_seed BIGINT NOT NULL, difficulty TEXT NOT NULL, status TEXT NOT NULL, end_reason TEXT,
     winner_id TEXT, series_id TEXT, started_at BIGINT, completed_at BIGINT
   );
   CREATE INDEX idx_matches_status ON matches (status);
   CREATE INDEX idx_matches_started ON matches (started_at DESC);

   CREATE TABLE player_match_stats (
     match_id TEXT NOT NULL REFERENCES matches(id), player_id TEXT NOT NULL,
     moves INTEGER NOT NULL DEFAULT 0, completed_bottles INTEGER NOT NULL DEFAULT 0,
     completion_time BIGINT, completion_status TEXT NOT NULL, move_log TEXT,
     PRIMARY KEY (match_id, player_id)
   );
   CREATE TABLE friendships (
     user_id TEXT NOT NULL REFERENCES users(id), friend_id TEXT NOT NULL REFERENCES users(id),
     status TEXT NOT NULL, created_at BIGINT NOT NULL,
     PRIMARY KEY (user_id, friend_id), CHECK (user_id <> friend_id)
   );
   CREATE INDEX idx_friend_rev ON friendships (friend_id);
   CREATE TABLE blocks (user_id TEXT NOT NULL, blocked_id TEXT NOT NULL, created_at BIGINT NOT NULL, PRIMARY KEY (user_id, blocked_id));
   CREATE TABLE reports (
     id SERIAL PRIMARY KEY, reporter_id TEXT NOT NULL, reported_id TEXT NOT NULL, match_id TEXT,
     reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', created_at BIGINT NOT NULL
   );
   CREATE TABLE player_statistics (
     player_id TEXT PRIMARY KEY REFERENCES users(id),
     total_matches INTEGER NOT NULL DEFAULT 0, wins INTEGER NOT NULL DEFAULT 0, losses INTEGER NOT NULL DEFAULT 0,
     draws INTEGER NOT NULL DEFAULT 0, win_streak INTEGER NOT NULL DEFAULT 0, best_streak INTEGER NOT NULL DEFAULT 0,
     best_time BIGINT, total_time BIGINT NOT NULL DEFAULT 0, timed_completions INTEGER NOT NULL DEFAULT 0,
     puzzles_solved INTEGER NOT NULL DEFAULT 0, highest_level INTEGER NOT NULL DEFAULT -1, disconnects INTEGER NOT NULL DEFAULT 0
   );
   CREATE TABLE match_history (
     player_id TEXT NOT NULL, match_id TEXT NOT NULL, opponent_id TEXT, opponent_name TEXT,
     result TEXT NOT NULL, rating_change INTEGER NOT NULL DEFAULT 0, difficulty TEXT NOT NULL,
     mode TEXT NOT NULL, time_ms BIGINT, moves INTEGER, played_at BIGINT NOT NULL,
     PRIMARY KEY (player_id, match_id)
   );
   CREATE INDEX idx_history_player ON match_history (player_id, played_at DESC);
   CREATE INDEX idx_history_period ON match_history (played_at);
   CREATE TABLE daily_results (day TEXT NOT NULL, player_id TEXT NOT NULL, time_ms BIGINT NOT NULL, moves INTEGER NOT NULL, created_at BIGINT NOT NULL, PRIMARY KEY (day, player_id));
   CREATE TABLE endless_scores (id SERIAL PRIMARY KEY, player_id TEXT NOT NULL, levels INTEGER NOT NULL, time_ms BIGINT NOT NULL, created_at BIGINT NOT NULL);
   CREATE INDEX idx_endless ON endless_scores (levels DESC, time_ms ASC);
   CREATE TABLE solo_sessions (
     id TEXT PRIMARY KEY, player_id TEXT NOT NULL, kind TEXT NOT NULL, seed BIGINT NOT NULL,
     difficulty TEXT NOT NULL, started_at BIGINT NOT NULL, finished INTEGER NOT NULL DEFAULT 0, meta TEXT
   );
   CREATE TABLE suspicious (id SERIAL PRIMARY KEY, player_id TEXT, match_id TEXT, kind TEXT NOT NULL, detail TEXT, created_at BIGINT NOT NULL);
   CREATE TABLE activity (day TEXT NOT NULL, player_id TEXT NOT NULL, PRIMARY KEY (day, player_id));
   -- real-time layer (replaces in-memory server state so stateless functions can serve it)
   CREATE TABLE live_state (id INTEGER PRIMARY KEY, data JSONB NOT NULL, ticked_at BIGINT NOT NULL DEFAULT 0);
   INSERT INTO live_state (id, data) VALUES (1, '{}');
   CREATE TABLE events (id BIGSERIAL PRIMARY KEY, user_id TEXT NOT NULL, payload JSONB NOT NULL, created_at BIGINT NOT NULL);
   CREATE INDEX idx_events_user ON events (user_id, id);`,
];

const toPg = (sql) => { let i = 0; return sql.replace(/\?/g, () => '$' + ++i); };
// pg returns BIGINT as string; normalise numeric-looking bigint columns back to numbers.
const fix = (rows) => rows.map((r) => { for (const k in r) if (typeof r[k] === 'string' && /^-?\d{1,15}$/.test(r[k]) && BIGINT_COLS.has(k)) r[k] = Number(r[k]); return r; });
const BIGINT_COLS = new Set(['created_at', 'last_seen', 'puzzle_seed', 'seed', 'started_at', 'completed_at', 'completion_time', 'best_time', 'total_time',
  'time_ms', 'played_at', 'ticked_at', 'id', 'n', 'a', 'b', 'value', 'at', 'pts', 'moves']);

function wrap(exec) {
  const q = async (sql, params = []) => fix((await exec(toPg(sql), params)).rows);
  return { q, one: async (sql, ...p) => (await q(sql, p))[0] || null, all: (sql, ...p) => q(sql, p), run: (sql, ...p) => q(sql, p) };
}

let cached = null;
export async function openDb(url = process.env.DATABASE_URL) {
  if (cached) return cached;
  cached = (async () => {
    let base;
    if (url) {
      const pg = (await import('pg')).default;
      url = url.replace(/sslmode=(require|prefer|verify-ca)/, 'sslmode=verify-full'); // explicit; silences pg's alias warning
      const pool = new pg.Pool({ connectionString: url, max: 3, idleTimeoutMillis: 10000, ssl: url.includes('localhost') ? false : undefined });
      base = wrap((s, p) => pool.query(s, p));
      base.tx = async (fn) => {
        const c = await pool.connect();
        try { await c.query('BEGIN'); const r = await fn(wrap((s, p) => c.query(s, p))); await c.query('COMMIT'); return r; }
        catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
      };
      base.close = () => pool.end();
    } else {
      const { PGlite } = await import('@electric-sql/pglite');
      const dir = process.env.PGLITE_DIR; // unset = in-memory
      const lite = new PGlite(dir);
      let chain = Promise.resolve(); // PGlite is single-connection: serialise transactions
      base = wrap((s, p) => lite.query(s, p));
      base.tx = (fn) => {
        const run = chain.then(() => lite.transaction((t) => fn(wrap((s, p) => t.query(s, p)))));
        chain = run.catch(() => {});
        return run;
      };
      base.close = () => lite.close();
    }
    await base.run('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at BIGINT)');
    await base.tx(async (t) => {
      await t.run('SELECT pg_advisory_xact_lock(42)');
      const done = new Set((await t.all('SELECT version FROM schema_migrations')).map((r) => r.version));
      for (let i = 0; i < MIGRATIONS.length; i++) {
        if (done.has(i + 1)) continue;
        for (const stmt of MIGRATIONS[i].split(/;\s*\n/).map((s) => s.trim()).filter(Boolean)) await t.run(stmt);
        await t.run('INSERT INTO schema_migrations VALUES (?, ?)', i + 1, Date.now());
      }
    });
    return base;
  })();
  try { return await cached; } catch (e) { cached = null; throw e; }
}
export function resetDbCache() { cached = null; }
