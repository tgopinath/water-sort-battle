// Users, profiles, statistics, rating (Elo) and progression. All functions take a db handle
// (pool or transaction) so they compose inside the real-time transaction.
import { randomBytes, createHash, randomUUID } from 'node:crypto';
import { DIFF_BY_ID } from '../shared/engine.js';

export const TIERS = [
  { name: 'Bronze', min: 0 }, { name: 'Silver', min: 1100 }, { name: 'Gold', min: 1250 },
  { name: 'Platinum', min: 1400 }, { name: 'Diamond', min: 1550 }, { name: 'Master', min: 1700 },
  { name: 'Grandmaster', min: 1900 },
];
export const tierFor = (r) => [...TIERS].reverse().find((t) => r >= t.min).name;
export const levelForXp = (xp) => Math.floor(Math.sqrt(xp / 40)) + 1;
const AVATARS = ['🐙', '🦊', '🐼', '🦄', '🐸', '🐧', '🦉', '🐳', '🦋', '🐯', '🐨', '🦁'];
const ADJ = ['Swift', 'Calm', 'Fizzy', 'Lucky', 'Clever', 'Bubbly', 'Misty', 'Brave', 'Sunny', 'Neon'];
const NOUN = ['Pourer', 'Flask', 'Potion', 'Droplet', 'Wave', 'Tide', 'Splash', 'Ripple', 'Brook', 'Vial'];

export const hashToken = (t) => createHash('sha256').update(t).digest('hex');
export const sanitizeName = (s) => String(s || '').normalize('NFKC').replace(/[^\p{L}\p{N}_ .-]/gu, '').trim().slice(0, 18);

export const byId = (db, id) => db.one('SELECT * FROM users WHERE id = ?', id);
export const byName = (db, n) => db.one('SELECT * FROM users WHERE lower(username) = lower(?)', n);
export async function byToken(db, token) {
  if (!token || typeof token !== 'string' || token.length > 100) return null;
  return db.one('SELECT * FROM users WHERE token_hash = ?', hashToken(token));
}

async function uniqueName(db, base) {
  let name = sanitizeName(base);
  if (name.length < 3) name = ADJ[Math.floor(Math.random() * ADJ.length)] + NOUN[Math.floor(Math.random() * NOUN.length)];
  let candidate = name;
  while (await byName(db, candidate)) candidate = `${name.slice(0, 14)}${Math.floor(Math.random() * 900 + 100)}`;
  return candidate;
}

export async function createGuest(db, username) {
  const id = randomUUID();
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  const name = await uniqueName(db, username);
  await db.run(`INSERT INTO users (id, username, token_hash, avatar, created_at, last_seen, is_guest) VALUES (?, ?, ?, ?, ?, ?, 1)`,
    id, name, hashToken(token), AVATARS[Math.floor(Math.random() * AVATARS.length)], now, now);
  await db.run('INSERT INTO player_statistics (player_id) VALUES (?)', id);
  return { token, user: await byId(db, id) };
}

export async function touch(db, id) {
  const now = Date.now();
  await db.run('UPDATE users SET last_seen = ? WHERE id = ?', now, id);
  await db.run('INSERT INTO activity (day, player_id) VALUES (?, ?) ON CONFLICT DO NOTHING', new Date(now).toISOString().slice(0, 10), id);
}

export async function stats(db, id) {
  const s = (await db.one('SELECT * FROM player_statistics WHERE player_id = ?', id)) || {};
  const total = s.total_matches || 0;
  return {
    totalMatches: total, wins: s.wins || 0, losses: s.losses || 0, draws: s.draws || 0,
    winRate: total ? Math.round(((s.wins || 0) / total) * 100) : 0,
    winStreak: s.win_streak || 0, bestStreak: s.best_streak || 0, bestTime: s.best_time ?? null,
    avgTime: s.timed_completions ? Math.round(s.total_time / s.timed_completions) : null,
    puzzlesSolved: s.puzzles_solved || 0,
    highestDifficulty: s.highest_level >= 0 ? Object.values(DIFF_BY_ID).find((d) => d.index === s.highest_level)?.name : null,
    disconnects: s.disconnects || 0,
  };
}

export async function publicProfile(db, u, { withStats = true, online } = {}) {
  if (!u) return null;
  const p = { id: u.id, username: u.username, avatar: u.avatar, level: u.level, xp: u.xp, rating: u.rating, tier: tierFor(u.rating),
    country: u.show_country ? u.country : null, isGuest: !!u.is_guest };
  if (online !== undefined) p.online = online;
  if (withStats) p.stats = await stats(db, u.id);
  return p;
}

export async function addXp(db, id, amount) {
  const u = await byId(db, id);
  const xp = u.xp + amount, level = levelForXp(xp);
  await db.run('UPDATE users SET xp = ?, level = ? WHERE id = ?', xp, level, id);
  return { level, leveledUp: level > u.level, xp };
}

export async function recordSolve(db, id, timeMs, difficulty) {
  const d = DIFF_BY_ID[difficulty];
  await db.run(`UPDATE player_statistics SET puzzles_solved = puzzles_solved + 1,
      best_time = CASE WHEN best_time IS NULL OR ? < best_time THEN ? ELSE best_time END,
      total_time = total_time + ?, timed_completions = timed_completions + 1,
      highest_level = GREATEST(highest_level, ?) WHERE player_id = ?`, timeMs, timeMs, timeMs, d ? d.index : -1, id);
}

export function eloDelta(ra, rb, score, difficulty, k = 32) {
  const mult = DIFF_BY_ID[difficulty]?.mult ?? 1;
  const expected = 1 / (1 + 10 ** ((rb - ra) / 400));
  return Math.round(k * mult * (score - expected));
}
