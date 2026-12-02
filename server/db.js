// Persistence: SQLite via Node's built-in node:sqlite (zero native deps).
// Schema mirrors the Postgres design in db/postgres.sql so it can be swapped.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const MIGRATIONS = [
  // 1 — core tables
  `CREATE TABLE users (
     id TEXT PRIMARY KEY,
     username TEXT NOT NULL UNIQUE COLLATE NOCASE,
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
     created_at INTEGER NOT NULL,
     last_seen INTEGER NOT NULL
   );
   CREATE INDEX idx_users_rating ON users(rating DESC);
   CREATE INDEX idx_users_country ON users(country, rating DESC);

   CREATE TABLE matches (
     id TEXT PRIMARY KEY,
     room_id TEXT,
     mode TEXT NOT NULL,
     kind TEXT NOT NULL,              -- room | quick | bot | tournament
     host_id TEXT NOT NULL REFERENCES users(id),
     guest_id TEXT,                   -- NULL for bot matches
     bot_level TEXT,
     puzzle_seed INTEGER NOT NULL,
     difficulty TEXT NOT NULL,
     status TEXT NOT NULL,            -- countdown | playing | finished | draw | cancelled
     end_reason TEXT,
     winner_id TEXT,
     series_id TEXT,
     started_at INTEGER,
     completed_at INTEGER
   );
   CREATE INDEX idx_matches_status ON matches(status);
   CREATE INDEX idx_matches_completed ON matches(completed_at);

   CREATE TABLE player_match_stats (
     match_id TEXT NOT NULL REFERENCES matches(id),
     player_id TEXT NOT NULL,
     moves INTEGER NOT NULL DEFAULT 0,
     completed_bottles INTEGER NOT NULL DEFAULT 0,
     completion_time INTEGER,
     completion_status TEXT NOT NULL, -- completed | incomplete | disconnected | forfeit
     move_log TEXT,
     PRIMARY KEY (match_id, player_id)
   );

   CREATE TABLE friendships (
     user_id TEXT NOT NULL REFERENCES users(id),
     friend_id TEXT NOT NULL REFERENCES users(id),
     status TEXT NOT NULL,            -- pending | accepted
     created_at INTEGER NOT NULL,
     PRIMARY KEY (user_id, friend_id),
     CHECK (user_id <> friend_id)
   );

   CREATE TABLE blocks (
     user_id TEXT NOT NULL, blocked_id TEXT NOT NULL, created_at INTEGER NOT NULL,
     PRIMARY KEY (user_id, blocked_id)
   );

   CREATE TABLE reports (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     reporter_id TEXT NOT NULL, reported_id TEXT NOT NULL, match_id TEXT,
     reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL
   );

   CREATE TABLE player_statistics (
     player_id TEXT PRIMARY KEY REFERENCES users(id),
     total_matches INTEGER NOT NULL DEFAULT 0,
     wins INTEGER NOT NULL DEFAULT 0,
     losses INTEGER NOT NULL DEFAULT 0,
     draws INTEGER NOT NULL DEFAULT 0,
     win_streak INTEGER NOT NULL DEFAULT 0,
     best_streak INTEGER NOT NULL DEFAULT 0,
     best_time INTEGER,
     total_time INTEGER NOT NULL DEFAULT 0,
     timed_completions INTEGER NOT NULL DEFAULT 0,
     puzzles_solved INTEGER NOT NULL DEFAULT 0,
     highest_level INTEGER NOT NULL DEFAULT -1,
     disconnects INTEGER NOT NULL DEFAULT 0
   );

   CREATE TABLE match_history (
     player_id TEXT NOT NULL, match_id TEXT NOT NULL, opponent_id TEXT, opponent_name TEXT,
     result TEXT NOT NULL, rating_change INTEGER NOT NULL DEFAULT 0, difficulty TEXT NOT NULL,
     mode TEXT NOT NULL, time_ms INTEGER, moves INTEGER, played_at INTEGER NOT NULL,
     PRIMARY KEY (player_id, match_id)
   );
   CREATE INDEX idx_history_player ON match_history(player_id, played_at DESC);
   CREATE INDEX idx_history_period ON match_history(played_at);

   CREATE TABLE daily_results (
     day TEXT NOT NULL, player_id TEXT NOT NULL, time_ms INTEGER NOT NULL, moves INTEGER NOT NULL,
     created_at INTEGER NOT NULL, PRIMARY KEY (day, player_id)
   );
   CREATE TABLE endless_scores (
     id INTEGER PRIMARY KEY AUTOINCREMENT, player_id TEXT NOT NULL, levels INTEGER NOT NULL,
     time_ms INTEGER NOT NULL, created_at INTEGER NOT NULL
   );
   CREATE INDEX idx_endless ON endless_scores(levels DESC, time_ms ASC);
   CREATE TABLE solo_sessions (
     id TEXT PRIMARY KEY, player_id TEXT NOT NULL, kind TEXT NOT NULL, seed INTEGER NOT NULL,
     difficulty TEXT NOT NULL, started_at INTEGER NOT NULL, finished INTEGER NOT NULL DEFAULT 0,
     meta TEXT
   );
   CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE suspicious (
     id INTEGER PRIMARY KEY AUTOINCREMENT, player_id TEXT, match_id TEXT, kind TEXT NOT NULL,
     detail TEXT, created_at INTEGER NOT NULL
   );
   CREATE TABLE activity (day TEXT NOT NULL, player_id TEXT NOT NULL, PRIMARY KEY (day, player_id));`,
];

export function openDb(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER)');
  const done = new Set(db.prepare('SELECT version FROM schema_migrations').all().map((r) => r.version));
  MIGRATIONS.forEach((sql, i) => {
    const v = i + 1;
    if (done.has(v)) return;
    db.exec('BEGIN');
    try {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(v, Date.now());
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  });
  return db;
}

export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}
