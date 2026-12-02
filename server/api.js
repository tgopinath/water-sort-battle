// HTTP API (REST + polling real-time endpoint). Runs as a Vercel function and in the local dev server.
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { openDb } from './db.js';
import * as P from './players.js';
import { withHub, readState, configOf, roomLookup, BOT_LEVELS } from './hub.js';
import { generatePuzzle, replay, DIFFICULTIES, DIFF_BY_ID, MODES, hashSeed } from '../shared/engine.js';

const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const today = () => new Date().toISOString().slice(0, 10);
const dailyDifficulty = (day) => ['normal', 'medium', 'hard', 'expert', 'hard', 'master', 'medium'][new Date(day + 'T00:00:00Z').getUTCDay()];
const endlessDifficulty = (level) => DIFFICULTIES[Math.min(DIFFICULTIES.length - 1, Math.floor((level - 1) / 2))].id;
const SOUND_FILES = (process.env.SOUND_FILES || '').split(',').filter(Boolean); // recorded sounds present in /public/sounds

function json(res, code, body) {
  res.statusCode = code;
  res.setHeader('content-type', 'application/json');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(body));
}
async function readBody(req) {
  if (req.body !== undefined) return typeof req.body === 'string' ? (req.body ? JSON.parse(req.body) : {}) : req.body || {};
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 64 * 1024) throw new Error('too_large'); chunks.push(c); }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
}
const ipHits = new Map();
function rateLimited(ip) {
  const now = Date.now(); const w = ipHits.get(ip) || { n: 0, at: now };
  if (now - w.at > 60000) { w.n = 0; w.at = now; }
  w.n++; ipHits.set(ip, w);
  return w.n > 900; // per warm instance; polling ~2.5 req/s per player
}
let adminTokenMemo = null;
function adminToken() {
  if (process.env.ADMIN_TOKEN) return process.env.ADMIN_TOKEN;
  if (!adminTokenMemo) adminTokenMemo = randomBytes(18).toString('base64url');
  return adminTokenMemo;
}
export const localAdminToken = adminToken;

export async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.searchParams.get('__p') != null ? '/api/' + url.searchParams.get('__p') : url.pathname;
  const m = req.method;
  res.setHeader('x-content-type-options', 'nosniff');
  try {
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0] || req.socket?.remoteAddress || '?';
    if (rateLimited(ip)) return json(res, 429, { error: 'rate_limited' });
    let body = {};
    if (['POST', 'PATCH', 'PUT'].includes(m)) { try { body = await readBody(req); } catch { return json(res, 400, { error: 'bad_request' }); } }
    const db = await openDb();
    return await route(db, req, res, p, m, url, body);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: 'server_error' });
  }
}

async function authUser(db, req) {
  const h = req.headers.authorization || '';
  const u = await P.byToken(db, h.startsWith('Bearer ') ? h.slice(7) : null);
  return u && !u.banned ? u : null;
}
function isAdmin(req) {
  const a = Buffer.from(String(req.headers['x-admin-token'] || '')), b = Buffer.from(adminToken());
  return a.length === b.length && timingSafeEqual(a, b);
}

async function leaderboard(db, scope, user, { difficulty, country }, online) {
  const limit = 50;
  const row = (r) => ({ id: r.id, username: r.username, avatar: r.avatar, rating: r.rating, tier: P.tierFor(r.rating), level: r.level,
    country: r.show_country ? r.country : null, value: r.value, online: online(r.id) });
  if (scope === 'friends' && user) {
    const ids = [user.id, ...(await db.all(`SELECT CASE WHEN user_id = ? THEN friend_id ELSE user_id END AS fid FROM friendships WHERE (user_id = ? OR friend_id = ?) AND status = 'accepted'`, user.id, user.id, user.id)).map((r) => r.fid)];
    return (await db.q(`SELECT *, rating AS value FROM users WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY rating DESC`, ids)).map(row);
  }
  if (scope === 'weekly' || scope === 'monthly') {
    const since = Date.now() - (scope === 'weekly' ? 7 : 30) * 86400000;
    return (await db.all(`SELECT u.id, u.username, u.avatar, u.rating, u.level, u.country, u.show_country,
        SUM(CASE WHEN h.result = 'win' THEN 3 WHEN h.result = 'draw' THEN 1 ELSE 0 END) AS pts,
        SUM(CASE WHEN h.result = 'win' THEN 1 ELSE 0 END) AS value
      FROM match_history h JOIN users u ON u.id = h.player_id WHERE h.played_at > ? AND u.banned = 0
      GROUP BY u.id ORDER BY pts DESC, u.rating DESC LIMIT ?`, since, limit)).map(row);
  }
  if (scope === 'country') {
    const c = country || user?.country;
    if (!c) return [];
    return (await db.all(`SELECT *, rating AS value FROM users WHERE country = ? AND show_country = 1 AND banned = 0 ORDER BY rating DESC LIMIT ?`, c, limit)).map(row);
  }
  if (scope === 'difficulty') {
    const d = DIFF_BY_ID[difficulty] ? difficulty : 'normal';
    return (await db.all(`SELECT u.id, u.username, u.avatar, u.rating, u.level, u.country, u.show_country, MIN(h.time_ms) AS value
      FROM match_history h JOIN users u ON u.id = h.player_id WHERE h.difficulty = ? AND h.result = 'win' AND h.time_ms IS NOT NULL AND u.banned = 0
      GROUP BY u.id ORDER BY value ASC LIMIT ?`, d, limit)).map(row);
  }
  if (scope === 'daily') {
    return (await db.all(`SELECT u.*, d.time_ms AS value, d.moves FROM daily_results d JOIN users u ON u.id = d.player_id
      WHERE d.day = ? AND u.banned = 0 ORDER BY d.time_ms ASC, d.moves ASC LIMIT ?`, today(), limit)).map((r) => ({ ...row(r), moves: r.moves }));
  }
  if (scope === 'endless') {
    return (await db.all(`SELECT u.id, u.username, u.avatar, u.rating, u.level, u.country, u.show_country, MAX(e.levels) AS value
      FROM endless_scores e JOIN users u ON u.id = e.player_id WHERE u.banned = 0 GROUP BY u.id ORDER BY value DESC LIMIT ?`, limit)).map(row);
  }
  return (await db.all(`SELECT *, rating AS value FROM users WHERE banned = 0 ORDER BY rating DESC LIMIT ?`, limit)).map(row);
}

async function route(db, req, res, p, m, url, body) {
  if (p === '/api/config' && m === 'GET') {
    const cfg = configOf(await readState(db));
    return json(res, 200, { googleClientId: GOOGLE_CLIENT_ID || null, appleEnabled: false, difficulties: DIFFICULTIES.filter((d) => !cfg.disabledDifficulties.includes(d.id)),
      modes: MODES, bots: Object.fromEntries(Object.entries(BOT_LEVELS).map(([k, v]) => [k, v.name])), graceMs: cfg.graceMs, serverNow: Date.now() });
  }
  if (p === '/api/sounds' && m === 'GET') return json(res, 200, SOUND_FILES);
  if (p === '/api/healthz') return json(res, 200, { ok: true });
  if (p === '/api/auth/guest' && m === 'POST') {
    const { token, user } = await P.createGuest(db, body.username);
    return json(res, 200, { token, user: await P.publicProfile(db, user) });
  }
  if (p === '/api/auth/google' && m === 'POST') {
    if (!GOOGLE_CLIENT_ID) return json(res, 400, { error: 'google_not_configured' });
    const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(String(body.credential || ''))).catch(() => null);
    const info = r && r.ok ? await r.json() : null;
    if (!info || info.aud !== GOOGLE_CLIENT_ID || !info.sub || info.email_verified === 'false') return json(res, 401, { error: 'invalid_google_token' });
    const existing = await db.one('SELECT * FROM users WHERE google_sub = ?', info.sub);
    const current = await authUser(db, req);
    if (existing) {
      if (existing.banned) return json(res, 403, { error: 'banned' });
      const token = randomBytes(32).toString('base64url');
      await db.run('UPDATE users SET token_hash = ? WHERE id = ?', P.hashToken(token), existing.id);
      return json(res, 200, { token, user: await P.publicProfile(db, await P.byId(db, existing.id)) });
    }
    if (current) {
      await db.run('UPDATE users SET google_sub = ?, email = ?, is_guest = 0 WHERE id = ?', info.sub, info.email || null, current.id);
      return json(res, 200, { user: await P.publicProfile(db, await P.byId(db, current.id)), linked: true });
    }
    const { token, user } = await P.createGuest(db, info.given_name || info.name);
    await db.run('UPDATE users SET google_sub = ?, email = ?, is_guest = 0 WHERE id = ?', info.sub, info.email || null, user.id);
    return json(res, 200, { token, user: await P.publicProfile(db, await P.byId(db, user.id)) });
  }
  const rm = p.match(/^\/api\/rooms\/([A-Za-z0-9]{1,12})$/);
  if (rm && m === 'GET') return json(res, 200, await roomLookup(db, rm[1]));

  const live = await readState(db);
  const cfg = configOf(live);
  const online = (id) => !!live.presence[id] && Date.now() - live.presence[id] < cfg.presenceMs;

  if (p === '/api/leaderboard' && m === 'GET') {
    return json(res, 200, { scope: url.searchParams.get('scope') || 'global', rows: await leaderboard(db, url.searchParams.get('scope'), await authUser(db, req),
      { difficulty: url.searchParams.get('difficulty'), country: url.searchParams.get('country') }, online) });
  }
  const pu = p.match(/^\/api\/users\/([\w-]{36})$/);
  if (pu && m === 'GET') {
    const u = await P.byId(db, pu[1]);
    return u ? json(res, 200, await P.publicProfile(db, u, { online: online(u.id) })) : json(res, 404, { error: 'not_found' });
  }

  // ----- admin -----
  if (p.startsWith('/api/admin/')) {
    if (!isAdmin(req)) return json(res, 401, { error: 'unauthorized' });
    const now = Date.now();
    const c = async (sql, ...a) => (await db.one(sql, ...a)).n;
    if (p === '/api/admin/overview') {
      const snap = await withHub(db, (hub) => hub.adminSnapshot());
      return json(res, 200, {
        registered: await c('SELECT COUNT(*) AS n FROM users'), banned: await c('SELECT COUNT(*) AS n FROM users WHERE banned = 1'),
        active24h: await c('SELECT COUNT(*) AS n FROM users WHERE last_seen > ?', now - 86400000),
        dau: await c('SELECT COUNT(DISTINCT player_id) AS n FROM activity WHERE day >= ?', today()),
        wau: await c('SELECT COUNT(DISTINCT player_id) AS n FROM activity WHERE day >= ?', new Date(now - 7 * 86400000).toISOString().slice(0, 10)),
        completedMatches: await c(`SELECT COUNT(*) AS n FROM matches WHERE status IN ('finished','draw')`),
        avgDurationMs: Number((await db.one(`SELECT AVG(completed_at - started_at) AS a FROM matches WHERE status = 'finished' AND completed_at > started_at`)).a) || 0,
        popularDifficulty: (await db.one(`SELECT difficulty, COUNT(*) AS n FROM matches GROUP BY difficulty ORDER BY n DESC LIMIT 1`))?.difficulty || null,
        byDifficulty: (await db.all(`SELECT difficulty, COUNT(*) AS n FROM matches GROUP BY difficulty`)).map((r) => ({ ...r, n: Number(r.n) })),
        openReports: await c(`SELECT COUNT(*) AS n FROM reports WHERE status = 'open'`),
        suspicious24h: await c('SELECT COUNT(*) AS n FROM suspicious WHERE created_at > ?', now - 86400000),
        live: snap,
      });
    }
    if (p === '/api/admin/reports') return json(res, 200, await db.all(`SELECT r.*, a.username AS reporter, b.username AS reported, b.banned
        FROM reports r LEFT JOIN users a ON a.id = r.reporter_id LEFT JOIN users b ON b.id = r.reported_id ORDER BY (r.status = 'open') DESC, r.created_at DESC LIMIT 200`));
    const ar = p.match(/^\/api\/admin\/reports\/(\d+)$/);
    if (ar && m === 'POST') { await db.run('UPDATE reports SET status = ? WHERE id = ?', ['open', 'resolved', 'dismissed'].includes(body.status) ? body.status : 'resolved', Number(ar[1])); return json(res, 200, { ok: true }); }
    const ab = p.match(/^\/api\/admin\/ban\/([\w-]{36})$/);
    if (ab && m === 'POST') {
      await db.run('UPDATE users SET banned = ?, ban_reason = ? WHERE id = ?', body.banned ? 1 : 0, body.reason || null, ab[1]);
      if (body.banned) await withHub(db, (hub) => hub.kickUser(ab[1], body.reason || 'banned'));
      return json(res, 200, { ok: true });
    }
    if (p === '/api/admin/users') {
      const rows = await db.all(`SELECT u.id, u.username, u.rating, u.level, u.banned, u.ban_reason, u.is_guest, u.created_at, u.last_seen, s.total_matches, s.wins, s.disconnects
        FROM users u LEFT JOIN player_statistics s ON s.player_id = u.id WHERE u.username ILIKE ? ORDER BY u.last_seen DESC LIMIT 100`, '%' + (url.searchParams.get('q') || '') + '%');
      return json(res, 200, rows.map((u) => ({ ...u, online: online(u.id) })));
    }
    if (p === '/api/admin/matches') return json(res, 200, await db.all(`SELECT m.*, h.username AS host, g.username AS guest, w.username AS winner
        FROM matches m LEFT JOIN users h ON h.id = m.host_id LEFT JOIN users g ON g.id = m.guest_id LEFT JOIN users w ON w.id = m.winner_id
        ORDER BY m.started_at DESC LIMIT 200`));
    if (p === '/api/admin/suspicious') return json(res, 200, await db.all(`SELECT s.*, u.username FROM suspicious s LEFT JOIN users u ON u.id = s.player_id ORDER BY s.created_at DESC LIMIT 200`));
    if (p === '/api/admin/config' && m === 'GET') return json(res, 200, cfg);
    if (p === '/api/admin/config' && m === 'PUT') return json(res, 200, await withHub(db, (hub) => hub.setConfig(body)));
    return json(res, 404, { error: 'not_found' });
  }

  // ----- authenticated -----
  const me = await authUser(db, req);
  if (!me) {
    const h = req.headers.authorization || '';
    const u = await P.byToken(db, h.startsWith('Bearer ') ? h.slice(7) : null);
    if (u?.banned) return json(res, 403, { error: 'banned', reason: u.ban_reason });
    return json(res, 401, { error: 'unauthorized' });
  }

  // real-time: send queued actions + receive events in one round trip
  if (p === '/api/rt' && m === 'POST') {
    const msgs = Array.isArray(body.msgs) ? body.msgs.slice(0, 25) : [];
    let cursor = Number(body.since) || 0;
    if (!cursor) cursor = Number((await db.one('SELECT COALESCE(MAX(id), 0) AS id FROM events')).id);
    await withHub(db, async (hub) => {
      await hub.poll(me.id);
      for (const msg of msgs) await hub.onMessage(me.id, msg);
    });
    const rows = await db.all('SELECT id, payload FROM events WHERE user_id = ? AND id > ? ORDER BY id LIMIT 300', me.id, cursor);
    if (Math.random() < 0.02) await db.run('DELETE FROM events WHERE created_at < ?', Date.now() - 5 * 60000);
    if (Math.random() < 0.05) await P.touch(db, me.id);
    const last = rows.length ? rows[rows.length - 1].id : cursor;
    return json(res, 200, { cursor: last, now: Date.now(), events: rows.map((r) => (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload)) });
  }

  if (p === '/api/me' && m === 'GET') { await P.touch(db, me.id); return json(res, 200, await P.publicProfile(db, me)); }
  if (p === '/api/me' && m === 'PATCH') {
    if (body.username !== undefined) {
      const n = P.sanitizeName(body.username);
      if (n.length < 3) return json(res, 400, { error: 'name_too_short' });
      const taken = await P.byName(db, n);
      if (taken && taken.id !== me.id) return json(res, 409, { error: 'name_taken' });
      await db.run('UPDATE users SET username = ? WHERE id = ?', n, me.id);
    }
    if (typeof body.avatar === 'string' && [...body.avatar].length <= 2) await db.run('UPDATE users SET avatar = ? WHERE id = ?', body.avatar, me.id);
    if (body.country !== undefined) await db.run('UPDATE users SET country = ? WHERE id = ?', /^[A-Z]{2}$/.test(body.country) ? body.country : null, me.id);
    if (body.showCountry !== undefined) await db.run('UPDATE users SET show_country = ? WHERE id = ?', body.showCountry ? 1 : 0, me.id);
    return json(res, 200, await P.publicProfile(db, await P.byId(db, me.id)));
  }
  if (p === '/api/history' && m === 'GET') return json(res, 200, await db.all(`SELECT * FROM match_history WHERE player_id = ? ORDER BY played_at DESC LIMIT 50`, me.id));
  if (p === '/api/recent-opponents' && m === 'GET') {
    const rows = await db.all(`SELECT opponent_id, MAX(played_at) AS at FROM match_history WHERE player_id = ? AND opponent_id IS NOT NULL
      GROUP BY opponent_id ORDER BY at DESC LIMIT 15`, me.id);
    const out = [];
    for (const r of rows) out.push({ ...(await P.publicProfile(db, await P.byId(db, r.opponent_id), { withStats: false, online: online(r.opponent_id) })), lastPlayed: r.at });
    return json(res, 200, out);
  }
  if (p === '/api/friends' && m === 'GET') {
    const rows = await db.all(`SELECT * FROM friendships WHERE user_id = ? OR friend_id = ?`, me.id, me.id);
    const blocked = (await db.all('SELECT blocked_id FROM blocks WHERE user_id = ?', me.id)).map((r) => r.blocked_id);
    const out = { friends: [], incoming: [], outgoing: [], blocked: [] };
    for (const id of blocked) out.blocked.push(await P.publicProfile(db, await P.byId(db, id), { withStats: false }));
    for (const r of rows) {
      const other = r.user_id === me.id ? r.friend_id : r.user_id;
      const prof = await P.publicProfile(db, await P.byId(db, other), { withStats: false, online: online(other) });
      if (r.status === 'accepted') out.friends.push(prof); else if (r.friend_id === me.id) out.incoming.push(prof); else out.outgoing.push(prof);
    }
    out.friends.sort((a, b) => b.online - a.online || b.rating - a.rating);
    return json(res, 200, out);
  }
  const notify = (uid, msg) => withHub(db, (hub) => hub.send(uid, msg));
  if (p === '/api/friends' && m === 'POST') {
    const target = body.userId ? await P.byId(db, body.userId) : await P.byName(db, P.sanitizeName(body.username));
    if (!target || target.id === me.id) return json(res, 404, { error: 'not_found' });
    if (await db.one('SELECT 1 AS x FROM blocks WHERE user_id = ? AND blocked_id = ?', target.id, me.id)) return json(res, 404, { error: 'not_found' });
    const reverse = await db.one('SELECT * FROM friendships WHERE user_id = ? AND friend_id = ?', target.id, me.id);
    if (reverse) await db.run(`UPDATE friendships SET status = 'accepted' WHERE user_id = ? AND friend_id = ?`, target.id, me.id);
    else await db.run(`INSERT INTO friendships VALUES (?, ?, 'pending', ?) ON CONFLICT DO NOTHING`, me.id, target.id, Date.now());
    await notify(target.id, { t: 'friends.changed' });
    return json(res, 200, { ok: true, status: reverse ? 'accepted' : 'pending' });
  }
  const fa = p.match(/^\/api\/friends\/([\w-]{36})(\/accept)?$/);
  if (fa && m === 'POST' && fa[2]) {
    await db.run(`UPDATE friendships SET status = 'accepted' WHERE user_id = ? AND friend_id = ?`, fa[1], me.id);
    await notify(fa[1], { t: 'friends.changed' });
    return json(res, 200, { ok: true });
  }
  if (fa && m === 'DELETE') {
    await db.run('DELETE FROM friendships WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)', me.id, fa[1], fa[1], me.id);
    await notify(fa[1], { t: 'friends.changed' });
    return json(res, 200, { ok: true });
  }
  const bl = p.match(/^\/api\/block\/([\w-]{36})$/);
  if (bl && m === 'POST') {
    await db.tx(async (t) => {
      await t.run('INSERT INTO blocks VALUES (?, ?, ?) ON CONFLICT DO NOTHING', me.id, bl[1], Date.now());
      await t.run('DELETE FROM friendships WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)', me.id, bl[1], bl[1], me.id);
    });
    return json(res, 200, { ok: true });
  }
  if (bl && m === 'DELETE') { await db.run('DELETE FROM blocks WHERE user_id = ? AND blocked_id = ?', me.id, bl[1]); return json(res, 200, { ok: true }); }
  if (p === '/api/report' && m === 'POST') {
    if (!(await P.byId(db, body.userId)) || body.userId === me.id) return json(res, 404, { error: 'not_found' });
    const reason = String(body.reason || '').slice(0, 200) || 'unspecified';
    if ((await db.one('SELECT COUNT(*) AS n FROM reports WHERE reporter_id = ? AND created_at > ?', me.id, Date.now() - 3600000)).n >= 10) return json(res, 429, { error: 'too_many_reports' });
    await db.run('INSERT INTO reports (reporter_id, reported_id, match_id, reason, created_at) VALUES (?, ?, ?, ?, ?)', me.id, body.userId, body.matchId || null, reason, Date.now());
    return json(res, 200, { ok: true });
  }

  // ----- solo sessions: server times + replays the move list -----
  if (p === '/api/solo/start' && m === 'POST') {
    const kind = ['practice', 'daily', 'endless'].includes(body.kind) ? body.kind : 'practice';
    let difficulty = DIFF_BY_ID[body.difficulty] ? body.difficulty : 'normal';
    let seed = Math.floor(Math.random() * 2 ** 31), meta = {};
    if (kind === 'daily') {
      const day = today();
      if (await db.one('SELECT 1 AS x FROM daily_results WHERE day = ? AND player_id = ?', day, me.id)) return json(res, 409, { error: 'daily_done' });
      difficulty = dailyDifficulty(day); seed = hashSeed('daily-' + day); meta = { day };
    }
    if (kind === 'endless') { meta = { level: 1, startedAt: Date.now() }; difficulty = endlessDifficulty(1); }
    const puzzle = generatePuzzle(seed, difficulty);
    const id = randomUUID();
    await db.run('INSERT INTO solo_sessions VALUES (?, ?, ?, ?, ?, ?, 0, ?)', id, me.id, kind, puzzle.seed, difficulty, Date.now(), JSON.stringify(meta));
    return json(res, 200, { sessionId: id, kind, difficulty, board: puzzle.board, capacity: puzzle.capacity, mystery: puzzle.mystery, meta, solutionLength: puzzle.solutionLength });
  }
  if (p === '/api/solo/finish' && m === 'POST') {
    const s = await db.one('SELECT * FROM solo_sessions WHERE id = ? AND player_id = ?', String(body.sessionId), me.id);
    if (!s || s.finished) return json(res, 404, { error: 'no_session' });
    const puzzle = generatePuzzle(s.seed, s.difficulty);
    const moves = Array.isArray(body.moves) ? body.moves.filter((x) => Array.isArray(x) && x.length === 2).slice(0, 2000) : [];
    const r = replay(puzzle.board, moves);
    if (!r.ok || !r.solved) {
      await db.run('INSERT INTO suspicious (player_id, kind, detail, created_at) VALUES (?, ?, ?, ?)', me.id, 'bad_solo_replay', JSON.stringify({ kind: s.kind, at: r.at }), Date.now());
      return json(res, 400, { error: 'invalid_solution' });
    }
    const timeMs = Date.now() - s.started_at;
    const meta = JSON.parse(s.meta || '{}');
    await db.run('UPDATE solo_sessions SET finished = 1 WHERE id = ?', s.id);
    await P.recordSolve(db, me.id, timeMs, s.difficulty);
    const out = { ok: true, timeMs, moves: moves.length, xp: await P.addXp(db, me.id, s.kind === 'daily' ? 30 : 10) };
    if (s.kind === 'daily') {
      await db.run('INSERT INTO daily_results VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING', meta.day, me.id, timeMs, moves.length, Date.now());
      out.rank = Number((await db.one('SELECT COUNT(*) AS n FROM daily_results WHERE day = ? AND (time_ms < ? OR (time_ms = ? AND moves < ?))', meta.day, timeMs, timeMs, moves.length)).n) + 1;
    }
    if (s.kind === 'endless') {
      const level = (meta.level || 1) + 1, difficulty = endlessDifficulty(level);
      const next = generatePuzzle(Math.floor(Math.random() * 2 ** 31), difficulty);
      const id = randomUUID(), nm = { level, startedAt: meta.startedAt };
      await db.run('INSERT INTO solo_sessions VALUES (?, ?, ?, ?, ?, ?, 0, ?)', id, me.id, 'endless', next.seed, difficulty, Date.now(), JSON.stringify(nm));
      out.next = { sessionId: id, difficulty, board: next.board, capacity: next.capacity, mystery: next.mystery, meta: nm };
    }
    return json(res, 200, out);
  }
  if (p === '/api/solo/endless/stop' && m === 'POST') {
    const s = await db.one(`SELECT * FROM solo_sessions WHERE id = ? AND player_id = ? AND kind = 'endless'`, String(body.sessionId), me.id);
    if (!s) return json(res, 404, { error: 'no_session' });
    const meta = JSON.parse(s.meta || '{}');
    const levels = (meta.level || 1) - 1;
    await db.run('UPDATE solo_sessions SET finished = 1 WHERE id = ?', s.id);
    if (levels > 0) await db.run('INSERT INTO endless_scores (player_id, levels, time_ms, created_at) VALUES (?, ?, ?, ?)', me.id, levels, Date.now() - meta.startedAt, Date.now());
    return json(res, 200, { levels, best: Number((await db.one('SELECT MAX(levels) AS b FROM endless_scores WHERE player_id = ?', me.id)).b) || 0 });
  }
  if (p === '/api/daily' && m === 'GET') {
    const day = today();
    const mine = await db.one('SELECT * FROM daily_results WHERE day = ? AND player_id = ?', day, me.id);
    return json(res, 200, { day, difficulty: dailyDifficulty(day), done: !!mine, mine: mine || null,
      players: Number((await db.one('SELECT COUNT(*) AS n FROM daily_results WHERE day = ?', day)).n) });
  }
  return json(res, 404, { error: 'not_found' });
}
