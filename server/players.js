// Users, profiles, statistics, rating (Elo) and progression.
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

export function makePlayers(db) {
  const q = {
    byTokenHash: db.prepare('SELECT * FROM users WHERE token_hash = ?'),
    byId: db.prepare('SELECT * FROM users WHERE id = ?'),
    byName: db.prepare('SELECT * FROM users WHERE username = ?'),
    byGoogle: db.prepare('SELECT * FROM users WHERE google_sub = ?'),
    insert: db.prepare(`INSERT INTO users (id, username, token_hash, avatar, created_at, last_seen, is_guest)
                        VALUES (?, ?, ?, ?, ?, ?, 1)`),
    insertStats: db.prepare('INSERT INTO player_statistics (player_id) VALUES (?)'),
    stats: db.prepare('SELECT * FROM player_statistics WHERE player_id = ?'),
    seen: db.prepare('UPDATE users SET last_seen = ? WHERE id = ?'),
    activity: db.prepare('INSERT OR IGNORE INTO activity (day, player_id) VALUES (?, ?)'),
  };

  function uniqueName(base) {
    let name = sanitizeName(base);
    if (name.length < 3) name = ADJ[Math.floor(Math.random() * ADJ.length)] + NOUN[Math.floor(Math.random() * NOUN.length)];
    let candidate = name, n = 1;
    while (q.byName.get(candidate)) candidate = `${name.slice(0, 14)}${Math.floor(Math.random() * 900 + 100)}`, n++;
    return candidate;
  }

  function createGuest(username) {
    const id = randomUUID();
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    const name = uniqueName(username);
    q.insert.run(id, name, hashToken(token), AVATARS[Math.floor(Math.random() * AVATARS.length)], now, now);
    q.insertStats.run(id);
    return { token, user: q.byId.get(id) };
  }

  function byToken(token) {
    if (!token || typeof token !== 'string' || token.length > 100) return null;
    return q.byTokenHash.get(hashToken(token)) || null;
  }
  const byId = (id) => q.byId.get(id) || null;

  function touch(id) {
    const now = Date.now();
    q.seen.run(now, id);
    q.activity.run(new Date(now).toISOString().slice(0, 10), id);
  }

  function stats(id) {
    const s = q.stats.get(id) || {};
    const total = s.total_matches || 0;
    return {
      totalMatches: total, wins: s.wins || 0, losses: s.losses || 0, draws: s.draws || 0,
      winRate: total ? Math.round(((s.wins || 0) / total) * 100) : 0,
      winStreak: s.win_streak || 0, bestStreak: s.best_streak || 0,
      bestTime: s.best_time ?? null,
      avgTime: s.timed_completions ? Math.round(s.total_time / s.timed_completions) : null,
      puzzlesSolved: s.puzzles_solved || 0,
      highestDifficulty: s.highest_level >= 0 ? Object.values(DIFF_BY_ID).find((d) => d.index === s.highest_level)?.name : null,
      disconnects: s.disconnects || 0,
    };
  }

  function publicProfile(u, { withStats = true, online } = {}) {
    if (!u) return null;
    const p = {
      id: u.id, username: u.username, avatar: u.avatar, level: u.level, xp: u.xp,
      rating: u.rating, tier: tierFor(u.rating), country: u.show_country ? u.country : null,
      isGuest: !!u.is_guest,
    };
    if (online !== undefined) p.online = online;
    if (withStats) p.stats = stats(u.id);
    return p;
  }

  /** Adds XP, recomputes level. Returns { level, leveledUp }. */
  function addXp(id, amount) {
    const u = byId(id);
    const xp = u.xp + amount;
    const level = levelForXp(xp);
    db.prepare('UPDATE users SET xp = ?, level = ? WHERE id = ?').run(xp, level, id);
    return { level, leveledUp: level > u.level, xp };
  }

  /** Records a puzzle completion (any mode) into statistics. */
  function recordSolve(id, timeMs, difficulty) {
    const d = DIFF_BY_ID[difficulty];
    db.prepare(`UPDATE player_statistics SET puzzles_solved = puzzles_solved + 1,
        best_time = CASE WHEN best_time IS NULL OR ? < best_time THEN ? ELSE best_time END,
        total_time = total_time + ?, timed_completions = timed_completions + 1,
        highest_level = MAX(highest_level, ?) WHERE player_id = ?`).run(timeMs, timeMs, timeMs, d ? d.index : -1, id);
  }

  return { createGuest, byToken, byId, touch, stats, publicProfile, addXp, recordSolve, uniqueName, q };
}

// ---------- Elo ----------
export function eloDelta(ra, rb, score, difficulty, k = 32) {
  const mult = DIFF_BY_ID[difficulty]?.mult ?? 1;
  const expected = 1 / (1 + 10 ** ((rb - ra) / 400));
  return Math.round(k * mult * (score - expected));
}
