// Users, profiles, statistics, rating (Elo) and progression on the document store.
// Collections: wsb_users/{uid}, wsb_tokens/{sha256(token)} -> {uid}, wsb_names/{lowercase name} -> {uid}.
import { randomBytes, createHash, randomUUID } from 'node:crypto';
import { DIFF_BY_ID } from '../shared/engine.js';
import { P as PRE } from './store.js';
import { starsFor, totalStars, getLevel } from '../shared/levels.js';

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

export const U = (id) => `${PRE}users/${id}`;
export const hashToken = (t) => createHash('sha256').update(t).digest('hex');
export const sanitizeName = (s) => String(s || '').normalize('NFKC').replace(/[^\p{L}\p{N}_ .-]/gu, '').trim().slice(0, 18);
export const weekKey = (t = Date.now()) => { const d = new Date(t); const day = Math.floor(t / 86400000); return `${d.getUTCFullYear()}w${Math.floor((day + 3) / 7)}`; };
export const monthKey = (t = Date.now()) => new Date(t).toISOString().slice(0, 7);

export const STATS0 = { totalMatches: 0, wins: 0, losses: 0, draws: 0, winStreak: 0, bestStreak: 0, bestTime: null, totalTime: 0,
  timedCompletions: 0, puzzlesSolved: 0, highestLevel: -1, disconnects: 0 };

export async function byId(db, id) { if (!id || String(id).startsWith('bot:')) return null; const u = await db.get(U(id)); return u ? { id, ...u } : null; }
export async function byName(db, name) {
  const n = await db.get(`${PRE}names/${sanitizeName(name).toLowerCase()}`);
  return n ? byId(db, n.uid) : null;
}
export async function byToken(db, token) {
  if (!token || typeof token !== 'string' || token.length > 100) return null;
  const t = await db.get(`${PRE}tokens/${hashToken(token)}`);
  return t ? byId(db, t.uid) : null;
}

async function claimName(db, base, uid) {
  let name = sanitizeName(base);
  if (name.length < 3) name = ADJ[Math.floor(Math.random() * ADJ.length)] + NOUN[Math.floor(Math.random() * NOUN.length)];
  for (let i = 0; i < 20; i++) {
    const candidate = i === 0 ? name : `${name.slice(0, 14)}${Math.floor(Math.random() * 900 + 100)}`;
    const ok = await db.tx(async (t) => {
      const ref = `${PRE}names/${candidate.toLowerCase()}`;
      if (await t.get(ref)) return false;
      t.set(ref, { uid });
      return true;
    });
    if (ok) return candidate;
  }
  throw new Error('no_name');
}

export async function rename(db, uid, oldName, wanted) {
  const n = sanitizeName(wanted);
  if (n.length < 3) return { error: 'name_too_short' };
  return db.tx(async (t) => {
    const ref = `${PRE}names/${n.toLowerCase()}`;
    const cur = await t.get(ref);
    if (cur && cur.uid !== uid) return { error: 'name_taken' };
    const u = await t.get(U(uid));
    if (oldName && oldName.toLowerCase() !== n.toLowerCase()) t.del(`${PRE}names/${oldName.toLowerCase()}`);
    t.set(ref, { uid });
    t.set(U(uid), { ...u, username: n, usernameLower: n.toLowerCase() });
    return { ok: true };
  });
}

export async function createGuest(db, username, extra = {}) {
  const id = randomUUID();
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  const name = await claimName(db, username, id);
  const user = { username: name, usernameLower: name.toLowerCase(), avatar: AVATARS[Math.floor(Math.random() * AVATARS.length)],
    country: null, showCountry: true, level: 1, xp: 0, rating: 1000, isGuest: true, banned: false, banReason: null,
    createdAt: now, lastSeen: now, stats: { ...STATS0 }, bestWin: {}, endlessBest: 0, ...extra };
  await db.set(U(id), user);
  await db.set(`${PRE}tokens/${hashToken(token)}`, { uid: id });
  return { token, user: { id, ...user } };
}
export async function issueToken(db, uid) {
  const token = randomBytes(32).toString('base64url');
  await db.set(`${PRE}tokens/${hashToken(token)}`, { uid });
  return token;
}

export async function touch(db, id) {
  const now = Date.now();
  await db.batch([
    { path: U(id), data: { lastSeen: now }, merge: true },
    { path: `${PRE}activity/${new Date(now).toISOString().slice(0, 10)}_${id}`, data: { day: new Date(now).toISOString().slice(0, 10), uid: id } },
  ]);
}

export function stats(u) {
  const s = { ...STATS0, ...(u.stats || {}) };
  return {
    totalMatches: s.totalMatches, wins: s.wins, losses: s.losses, draws: s.draws,
    winRate: s.totalMatches ? Math.round((s.wins / s.totalMatches) * 100) : 0,
    winStreak: s.winStreak, bestStreak: s.bestStreak, bestTime: s.bestTime,
    avgTime: s.timedCompletions ? Math.round(s.totalTime / s.timedCompletions) : null,
    puzzlesSolved: s.puzzlesSolved,
    highestDifficulty: s.highestLevel >= 0 ? Object.values(DIFF_BY_ID).find((d) => d.index === s.highestLevel)?.name : null,
    disconnects: s.disconnects,
  };
}
export function publicProfile(u, { withStats = true, online } = {}) {
  if (!u) return null;
  const p = { id: u.id, username: u.username, avatar: u.avatar, level: u.level, xp: u.xp, rating: u.rating, tier: tierFor(u.rating),
    country: u.showCountry ? u.country : null, isGuest: !!u.isGuest };
  if (online !== undefined) p.online = online;
  if (withStats) { p.stats = stats(u); p.journeyStars = u.journeyStars || 0; }
  return p;
}

/** Pure helpers that mutate a user object (used inside transactions). */
export function applyXp(u, amount) {
  const before = u.level;
  u.xp = (u.xp || 0) + amount; u.level = levelForXp(u.xp);
  return { level: u.level, leveledUp: u.level > before, xp: u.xp };
}
export function applySolve(u, timeMs, difficulty) {
  const s = (u.stats = { ...STATS0, ...(u.stats || {}) });
  const d = DIFF_BY_ID[difficulty];
  s.puzzlesSolved++;
  if (s.bestTime == null || timeMs < s.bestTime) s.bestTime = timeMs;
  s.totalTime += timeMs; s.timedCompletions++;
  s.highestLevel = Math.max(s.highestLevel, d ? d.index : -1);
}

/** Records a solo completion (practice/daily/endless) in one transaction. */
export async function recordSoloSolve(db, uid, timeMs, difficulty, xp) {
  return db.tx(async (t) => {
    const u = await t.get(U(uid));
    applySolve(u, timeMs, difficulty);
    const r = applyXp(u, xp);
    t.set(U(uid), u);
    return r;
  });
}

/** Keeps the best stars per Journey level; XP is paid for each newly earned star. */
export async function recordJourney(db, uid, level, moves, hints) {
  const stars = starsFor(getLevel(level).par, moves, hints);
  return db.tx(async (t) => {
    const u = await t.get(U(uid));
    const journey = { ...(u.journey || {}) }, before = journey[level] || 0, gained = Math.max(0, stars - before);
    let xp = null;
    if (gained) {
      journey[level] = stars; u.journey = journey; u.journeyStars = totalStars(journey);
      if (!before) { u.stats = { ...STATS0, ...(u.stats || {}) }; u.stats.puzzlesSolved++; }
      xp = applyXp(u, gained * 5);
      t.set(U(uid), u);
    }
    return { ok: true, stars, best: Math.max(stars, before), journey, journeyStars: u.journeyStars || 0, xp };
  });
}

/**
 * Signing in on a device that was played as a guest: folds the guest's progress into the account and retires the guest.
 * Best stars, times and streaks win; XP and match counts add up (stars both had are paid once). Runs once per guest.
 */
export async function mergeGuest(db, guestId, intoId) {
  if (guestId === intoId) return false;
  return db.tx(async (t) => {
    const g = await t.get(U(guestId)), u = await t.get(U(intoId));
    if (!g || !u || !g.isGuest || g.mergedInto || g.banned) return false;
    const a = u.journey || {}, b = g.journey || {}, journey = { ...a };
    for (const [k, v] of Object.entries(b)) journey[k] = Math.max(journey[k] || 0, v);
    const shared = totalStars(a) + totalStars(b) - totalStars(journey);
    applyXp(u, Math.max(0, (g.xp || 0) - shared * 5));
    u.journey = journey; u.journeyStars = totalStars(journey);
    u.endlessBest = Math.max(u.endlessBest || 0, g.endlessBest || 0);
    const s = { ...STATS0, ...(u.stats || {}) }, h = { ...STATS0, ...(g.stats || {}) };
    if (!s.totalMatches && h.totalMatches) { u.rating = g.rating; s.winStreak = h.winStreak; } // otherwise the account keeps its own rating
    for (const k of ['totalMatches', 'wins', 'losses', 'draws', 'totalTime', 'timedCompletions', 'puzzlesSolved', 'disconnects']) s[k] += h[k];
    s.bestStreak = Math.max(s.bestStreak, h.bestStreak); s.highestLevel = Math.max(s.highestLevel, h.highestLevel);
    if (h.bestTime != null && (s.bestTime == null || h.bestTime < s.bestTime)) s.bestTime = h.bestTime;
    u.stats = s; u.bestWin = { ...(u.bestWin || {}) };
    for (const [k, v] of Object.entries(g.bestWin || {})) if (!u.bestWin[k] || v < u.bestWin[k]) u.bestWin[k] = v;
    t.set(U(intoId), u);
    t.set(U(guestId), { ...g, mergedInto: intoId });
    return true;
  });
}

export function eloDelta(ra, rb, score, difficulty, k = 32) {
  const mult = DIFF_BY_ID[difficulty]?.mult ?? 1;
  const expected = 1 / (1 + 10 ** ((rb - ra) / 400));
  return Math.round(k * mult * (score - expected));
}
