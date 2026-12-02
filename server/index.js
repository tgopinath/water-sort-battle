// Water Sort Battle server: static files + REST API + WebSocket real-time hub.
import http from 'node:http';
import { readFile, writeFile, stat, readdir } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join, extname, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { openDb, tx } from './db.js';
import { makePlayers, sanitizeName, hashToken, tierFor } from './players.js';
import { createHub, BOT_LEVELS } from './hub.js';
import { generatePuzzle, replay, DIFFICULTIES, DIFF_BY_ID, MODES, hashSeed } from '../shared/engine.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export function startServer({ port = Number(process.env.PORT) || 8787, dbFile = process.env.DB_FILE || join(ROOT, 'data', 'wsb.sqlite'), quiet = false } = {}) {
  const log = quiet ? () => {} : (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
  const db = openDb(dbFile);
  const players = makePlayers(db);
  const hub = createHub({ db, players, log });

  let adminToken = process.env.ADMIN_TOKEN;
  const tokenFile = join(ROOT, 'data', 'admin-token.txt');
  if (!adminToken && dbFile !== ':memory:') {
    if (existsSync(tokenFile)) adminToken = readFileSync(tokenFile, 'utf8').trim();
    else { adminToken = randomBytes(18).toString('base64url'); writeFile(tokenFile, adminToken + '\n', { mode: 0o600 }); }
  }
  if (!adminToken) adminToken = randomBytes(18).toString('base64url');
  const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';

  // ---------- helpers ----------
  const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png',
    '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.txt': 'text/plain; charset=utf-8', '.ico': 'image/x-icon' };
  const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
  const readBody = (req) => new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 64 * 1024) { reject(new Error('too_large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}); } catch { reject(new Error('bad_json')); } });
    req.on('error', reject);
  });
  const ipHits = new Map();
  function rateLimited(ip) {
    const now = Date.now(); const w = ipHits.get(ip) || { n: 0, at: now };
    if (now - w.at > 60000) { w.n = 0; w.at = now; }
    w.n++; ipHits.set(ip, w);
    return w.n > 240;
  }
  function authUser(req) {
    const h = req.headers.authorization || '';
    const tok = h.startsWith('Bearer ') ? h.slice(7) : null;
    const u = players.byToken(tok);
    return u && !u.banned ? u : null;
  }
  function isAdmin(req) {
    const t = String(req.headers['x-admin-token'] || '');
    const a = Buffer.from(t), b = Buffer.from(adminToken);
    return a.length === b.length && timingSafeEqual(a, b);
  }
  const today = () => new Date().toISOString().slice(0, 10);
  const dailyDifficulty = (day) => ['normal', 'medium', 'hard', 'expert', 'hard', 'master', 'medium'][new Date(day + 'T00:00:00Z').getUTCDay()];
  const endlessDifficulty = (level) => DIFFICULTIES[Math.min(DIFFICULTIES.length - 1, Math.floor((level - 1) / 2))].id;

  async function serveStatic(req, res, pathname) {
    let rel = pathname === '/' ? '/index.html' : pathname === '/admin' ? '/admin.html' : pathname;
    const base = rel.startsWith('/shared/') ? ROOT : join(ROOT, 'public');
    const file = normalize(join(base, rel));
    if (!file.startsWith(base)) { res.writeHead(403); return res.end(); }
    try {
      const st = await stat(file);
      if (!st.isFile()) throw 0;
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream', 'cache-control': rel === '/sw.js' ? 'no-cache' : 'no-cache' });
      res.end(body);
    } catch {
      // SPA fallback
      if (!extname(rel)) { const body = await readFile(join(ROOT, 'public', 'index.html')); res.writeHead(200, { 'content-type': MIME['.html'] }); return res.end(body); }
      res.writeHead(404); res.end('not found');
    }
  }

  // ---------- leaderboards ----------
  function leaderboard(scope, user, { difficulty, country } = {}) {
    const limit = 50;
    const row = (r) => ({ id: r.id, username: r.username, avatar: r.avatar, rating: r.rating, tier: tierFor(r.rating), level: r.level,
      country: r.show_country ? r.country : null, value: r.value, online: hub.isOnline(r.id) });
    if (scope === 'friends' && user) {
      const ids = [user.id, ...hub.friendsOf(user.id)];
      return db.prepare(`SELECT *, rating AS value FROM users WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY rating DESC`).all(...ids).map(row);
    }
    if (scope === 'weekly' || scope === 'monthly') {
      const since = Date.now() - (scope === 'weekly' ? 7 : 30) * 86400000;
      return db.prepare(`SELECT u.*, SUM(CASE WHEN h.result = 'win' THEN 3 WHEN h.result = 'draw' THEN 1 ELSE 0 END) + SUM(h.rating_change) * 0 AS pts,
          SUM(CASE WHEN h.result = 'win' THEN 1 ELSE 0 END) AS value
        FROM match_history h JOIN users u ON u.id = h.player_id WHERE h.played_at > ? AND u.banned = 0
        GROUP BY u.id ORDER BY pts DESC, u.rating DESC LIMIT ?`).all(since, limit).map(row);
    }
    if (scope === 'country') {
      const c = country || user?.country;
      if (!c) return [];
      return db.prepare(`SELECT *, rating AS value FROM users WHERE country = ? AND show_country = 1 AND banned = 0 ORDER BY rating DESC LIMIT ?`).all(c, limit).map(row);
    }
    if (scope === 'difficulty') {
      const d = DIFF_BY_ID[difficulty] ? difficulty : 'normal';
      return db.prepare(`SELECT u.*, MIN(h.time_ms) AS value FROM match_history h JOIN users u ON u.id = h.player_id
        WHERE h.difficulty = ? AND h.result = 'win' AND h.time_ms IS NOT NULL AND u.banned = 0
        GROUP BY u.id ORDER BY value ASC LIMIT ?`).all(d, limit).map(row);
    }
    if (scope === 'daily') {
      return db.prepare(`SELECT u.*, d.time_ms AS value, d.moves FROM daily_results d JOIN users u ON u.id = d.player_id
        WHERE d.day = ? AND u.banned = 0 ORDER BY d.time_ms ASC, d.moves ASC LIMIT ?`).all(today(), limit).map((r) => ({ ...row(r), moves: r.moves }));
    }
    if (scope === 'endless') {
      return db.prepare(`SELECT u.*, MAX(e.levels) AS value FROM endless_scores e JOIN users u ON u.id = e.player_id WHERE u.banned = 0
        GROUP BY u.id ORDER BY value DESC LIMIT ?`).all(limit).map(row);
    }
    return db.prepare(`SELECT *, rating AS value FROM users WHERE banned = 0 ORDER BY rating DESC LIMIT ?`).all(limit).map(row);
  }

  // ---------- REST router ----------
  async function api(req, res, url) {
    const p = url.pathname;
    const m = req.method;
    const ip = req.socket.remoteAddress;
    if (rateLimited(ip)) return json(res, 429, { error: 'rate_limited' });
    const body = m === 'POST' || m === 'PATCH' || m === 'PUT' ? await readBody(req).catch(() => null) : {};
    if (body === null) return json(res, 400, { error: 'bad_request' });

    if (p === '/api/config' && m === 'GET') {
      return json(res, 200, { googleClientId: GOOGLE_CLIENT_ID || null, appleEnabled: false, difficulties: DIFFICULTIES.filter((d) => !hub.config.disabledDifficulties.includes(d.id)),
        modes: MODES, bots: Object.fromEntries(Object.entries(BOT_LEVELS).map(([k, v]) => [k, v.name])), graceMs: hub.config.graceMs, serverNow: Date.now() });
    }
    if (p === '/api/sounds' && m === 'GET') { // which optional recorded sounds exist (avoids 404 probing)
      const files = await readdir(join(ROOT, 'public', 'sounds')).catch(() => []);
      return json(res, 200, files.filter((f) => /\.(mp3|ogg|wav)$/.test(f)).map((f) => f.replace(/\.\w+$/, '')));
    }
    if (p === '/api/auth/guest' && m === 'POST') {
      const { token, user } = players.createGuest(body.username);
      return json(res, 200, { token, user: players.publicProfile(user) });
    }
    if (p === '/api/auth/google' && m === 'POST') {
      if (!GOOGLE_CLIENT_ID) return json(res, 400, { error: 'google_not_configured' });
      const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(String(body.credential || ''))).catch(() => null);
      const info = r && r.ok ? await r.json() : null;
      if (!info || info.aud !== GOOGLE_CLIENT_ID || !info.sub || info.email_verified === 'false') return json(res, 401, { error: 'invalid_google_token' });
      const existing = players.q.byGoogle.get(info.sub);
      const current = authUser(req);
      if (existing) {
        if (existing.banned) return json(res, 403, { error: 'banned' });
        const token = randomBytes(32).toString('base64url');
        db.prepare('UPDATE users SET token_hash = ? WHERE id = ?').run(hashToken(token), existing.id);
        return json(res, 200, { token, user: players.publicProfile(players.byId(existing.id)), linked: false });
      }
      if (current) { // secure linking: guest account is upgraded in place, keeping its stats
        db.prepare('UPDATE users SET google_sub = ?, email = ?, is_guest = 0 WHERE id = ?').run(info.sub, info.email || null, current.id);
        return json(res, 200, { user: players.publicProfile(players.byId(current.id)), linked: true });
      }
      const { token, user } = players.createGuest(info.given_name || info.name);
      db.prepare('UPDATE users SET google_sub = ?, email = ?, is_guest = 0 WHERE id = ?').run(info.sub, info.email || null, user.id);
      return json(res, 200, { token, user: players.publicProfile(players.byId(user.id)) });
    }
    const rm = p.match(/^\/api\/rooms\/([A-Za-z0-9]{1,12})$/);
    if (rm && m === 'GET') return json(res, 200, hub.roomLookup(rm[1]));
    if (p === '/api/leaderboard' && m === 'GET') {
      return json(res, 200, { scope: url.searchParams.get('scope') || 'global', rows: leaderboard(url.searchParams.get('scope'), authUser(req),
        { difficulty: url.searchParams.get('difficulty'), country: url.searchParams.get('country') }) });
    }
    const pu = p.match(/^\/api\/users\/([\w-]{36})$/);
    if (pu && m === 'GET') {
      const u = players.byId(pu[1]);
      return u ? json(res, 200, players.publicProfile(u, { online: hub.isOnline(u.id) })) : json(res, 404, { error: 'not_found' });
    }

    // ----- admin -----
    if (p.startsWith('/api/admin/')) {
      if (!isAdmin(req)) return json(res, 401, { error: 'unauthorized' });
      const now = Date.now();
      if (p === '/api/admin/overview') {
        const c = (sql, ...a) => db.prepare(sql).get(...a).n;
        const dayAgo = new Date(now - 86400000).toISOString().slice(0, 10);
        const weekAgo = new Date(now - 7 * 86400000).toISOString().slice(0, 10);
        return json(res, 200, {
          registered: c('SELECT COUNT(*) n FROM users'), banned: c('SELECT COUNT(*) n FROM users WHERE banned = 1'),
          active24h: c('SELECT COUNT(*) n FROM users WHERE last_seen > ?', now - 86400000),
          dau: c('SELECT COUNT(DISTINCT player_id) n FROM activity WHERE day >= ?', dayAgo === today() ? today() : today()),
          wau: c('SELECT COUNT(DISTINCT player_id) n FROM activity WHERE day >= ?', weekAgo),
          completedMatches: c(`SELECT COUNT(*) n FROM matches WHERE status IN ('finished','draw')`),
          avgDurationMs: db.prepare(`SELECT AVG(completed_at - started_at) a FROM matches WHERE status = 'finished' AND completed_at > started_at`).get().a || 0,
          popularDifficulty: db.prepare(`SELECT difficulty, COUNT(*) n FROM matches GROUP BY difficulty ORDER BY n DESC LIMIT 1`).get()?.difficulty || null,
          byDifficulty: db.prepare(`SELECT difficulty, COUNT(*) n FROM matches GROUP BY difficulty`).all(),
          openReports: c(`SELECT COUNT(*) n FROM reports WHERE status = 'open'`),
          suspicious24h: c('SELECT COUNT(*) n FROM suspicious WHERE created_at > ?', now - 86400000),
          live: hub.adminSnapshot(),
        });
      }
      if (p === '/api/admin/reports') return json(res, 200, db.prepare(`SELECT r.*, a.username reporter, b.username reported, b.banned
          FROM reports r LEFT JOIN users a ON a.id = r.reporter_id LEFT JOIN users b ON b.id = r.reported_id ORDER BY r.status = 'open' DESC, r.created_at DESC LIMIT 200`).all());
      const ar = p.match(/^\/api\/admin\/reports\/(\d+)$/);
      if (ar && m === 'POST') { db.prepare('UPDATE reports SET status = ? WHERE id = ?').run(['open', 'resolved', 'dismissed'].includes(body.status) ? body.status : 'resolved', Number(ar[1])); return json(res, 200, { ok: true }); }
      const ab = p.match(/^\/api\/admin\/ban\/([\w-]{36})$/);
      if (ab && m === 'POST') {
        db.prepare('UPDATE users SET banned = ?, ban_reason = ? WHERE id = ?').run(body.banned ? 1 : 0, body.reason || null, ab[1]);
        if (body.banned) hub.kickUser(ab[1], body.reason || 'banned');
        return json(res, 200, { ok: true });
      }
      if (p === '/api/admin/users') {
        const qy = '%' + (url.searchParams.get('q') || '') + '%';
        return json(res, 200, db.prepare(`SELECT u.id, u.username, u.rating, u.level, u.banned, u.ban_reason, u.is_guest, u.created_at, u.last_seen, s.total_matches, s.wins, s.disconnects
          FROM users u LEFT JOIN player_statistics s ON s.player_id = u.id WHERE u.username LIKE ? ORDER BY u.last_seen DESC LIMIT 100`).all(qy)
          .map((u) => ({ ...u, online: hub.isOnline(u.id) })));
      }
      if (p === '/api/admin/matches') return json(res, 200, db.prepare(`SELECT m.*, h.username host, g.username guest, w.username winner
          FROM matches m LEFT JOIN users h ON h.id = m.host_id LEFT JOIN users g ON g.id = m.guest_id LEFT JOIN users w ON w.id = m.winner_id
          ORDER BY m.started_at DESC LIMIT 200`).all());
      if (p === '/api/admin/suspicious') return json(res, 200, db.prepare(`SELECT s.*, u.username FROM suspicious s LEFT JOIN users u ON u.id = s.player_id ORDER BY s.created_at DESC LIMIT 200`).all());
      if (p === '/api/admin/config' && m === 'GET') return json(res, 200, hub.config);
      if (p === '/api/admin/config' && m === 'PUT') return json(res, 200, hub.setConfig(body));
      return json(res, 404, { error: 'not_found' });
    }

    // ----- authenticated -----
    const me = authUser(req);
    if (!me) return json(res, 401, { error: 'unauthorized' });
    players.touch(me.id);

    if (p === '/api/me' && m === 'GET') return json(res, 200, players.publicProfile(me));
    if (p === '/api/me' && m === 'PATCH') {
      if (body.username !== undefined) {
        const n = sanitizeName(body.username);
        if (n.length < 3) return json(res, 400, { error: 'name_too_short' });
        const taken = players.q.byName.get(n);
        if (taken && taken.id !== me.id) return json(res, 409, { error: 'name_taken' });
        db.prepare('UPDATE users SET username = ? WHERE id = ?').run(n, me.id);
      }
      if (typeof body.avatar === 'string' && [...body.avatar].length <= 2) db.prepare('UPDATE users SET avatar = ? WHERE id = ?').run(body.avatar, me.id);
      if (body.country !== undefined) db.prepare('UPDATE users SET country = ? WHERE id = ?').run(/^[A-Z]{2}$/.test(body.country) ? body.country : null, me.id);
      if (body.showCountry !== undefined) db.prepare('UPDATE users SET show_country = ? WHERE id = ?').run(body.showCountry ? 1 : 0, me.id);
      return json(res, 200, players.publicProfile(players.byId(me.id)));
    }
    if (p === '/api/history' && m === 'GET') {
      return json(res, 200, db.prepare(`SELECT * FROM match_history WHERE player_id = ? ORDER BY played_at DESC LIMIT 50`).all(me.id));
    }
    if (p === '/api/recent-opponents' && m === 'GET') {
      const rows = db.prepare(`SELECT opponent_id, MAX(played_at) at FROM match_history WHERE player_id = ? AND opponent_id IS NOT NULL
        GROUP BY opponent_id ORDER BY at DESC LIMIT 15`).all(me.id);
      return json(res, 200, rows.map((r) => ({ ...players.publicProfile(players.byId(r.opponent_id), { withStats: false, online: hub.isOnline(r.opponent_id) }), lastPlayed: r.at })));
    }
    if (p === '/api/friends' && m === 'GET') {
      const rows = db.prepare(`SELECT * FROM friendships WHERE user_id = ? OR friend_id = ?`).all(me.id, me.id);
      const blocked = db.prepare('SELECT blocked_id FROM blocks WHERE user_id = ?').all(me.id).map((r) => r.blocked_id);
      const out = { friends: [], incoming: [], outgoing: [], blocked: blocked.map((id) => players.publicProfile(players.byId(id), { withStats: false })) };
      for (const r of rows) {
        const other = r.user_id === me.id ? r.friend_id : r.user_id;
        const prof = players.publicProfile(players.byId(other), { withStats: false, online: hub.isOnline(other) });
        if (r.status === 'accepted') out.friends.push(prof);
        else if (r.friend_id === me.id) out.incoming.push(prof);
        else out.outgoing.push(prof);
      }
      out.friends.sort((a, b) => b.online - a.online || b.rating - a.rating);
      return json(res, 200, out);
    }
    if (p === '/api/friends' && m === 'POST') {
      const target = body.userId ? players.byId(body.userId) : players.q.byName.get(sanitizeName(body.username));
      if (!target || target.id === me.id) return json(res, 404, { error: 'not_found' });
      if (db.prepare('SELECT 1 FROM blocks WHERE user_id = ? AND blocked_id = ?').get(target.id, me.id)) return json(res, 404, { error: 'not_found' });
      const reverse = db.prepare('SELECT * FROM friendships WHERE user_id = ? AND friend_id = ?').get(target.id, me.id);
      if (reverse) { db.prepare(`UPDATE friendships SET status = 'accepted' WHERE user_id = ? AND friend_id = ?`).run(target.id, me.id); }
      else db.prepare(`INSERT OR IGNORE INTO friendships VALUES (?, ?, 'pending', ?)`).run(me.id, target.id, Date.now());
      hub.notify(target.id, { t: 'friends.changed' });
      return json(res, 200, { ok: true, status: reverse ? 'accepted' : 'pending' });
    }
    const fa = p.match(/^\/api\/friends\/([\w-]{36})(\/accept)?$/);
    if (fa && m === 'POST' && fa[2]) {
      db.prepare(`UPDATE friendships SET status = 'accepted' WHERE user_id = ? AND friend_id = ?`).run(fa[1], me.id);
      hub.notify(fa[1], { t: 'friends.changed' });
      return json(res, 200, { ok: true });
    }
    if (fa && m === 'DELETE') {
      db.prepare('DELETE FROM friendships WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)').run(me.id, fa[1], fa[1], me.id);
      hub.notify(fa[1], { t: 'friends.changed' });
      return json(res, 200, { ok: true });
    }
    const bl = p.match(/^\/api\/block\/([\w-]{36})$/);
    if (bl && m === 'POST') {
      tx(db, () => {
        db.prepare('INSERT OR IGNORE INTO blocks VALUES (?, ?, ?)').run(me.id, bl[1], Date.now());
        db.prepare('DELETE FROM friendships WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)').run(me.id, bl[1], bl[1], me.id);
      });
      return json(res, 200, { ok: true });
    }
    if (bl && m === 'DELETE') { db.prepare('DELETE FROM blocks WHERE user_id = ? AND blocked_id = ?').run(me.id, bl[1]); return json(res, 200, { ok: true }); }
    if (p === '/api/report' && m === 'POST') {
      if (!players.byId(body.userId) || body.userId === me.id) return json(res, 404, { error: 'not_found' });
      const reason = String(body.reason || '').slice(0, 200) || 'unspecified';
      const recent = db.prepare('SELECT COUNT(*) n FROM reports WHERE reporter_id = ? AND created_at > ?').get(me.id, Date.now() - 3600000).n;
      if (recent >= 10) return json(res, 429, { error: 'too_many_reports' });
      db.prepare('INSERT INTO reports (reporter_id, reported_id, match_id, reason, created_at) VALUES (?, ?, ?, ?, ?)').run(me.id, body.userId, body.matchId || null, reason, Date.now());
      return json(res, 200, { ok: true });
    }

    // ----- solo sessions (practice / daily / endless): server times + replays the move list -----
    if (p === '/api/solo/start' && m === 'POST') {
      const kind = ['practice', 'daily', 'endless'].includes(body.kind) ? body.kind : 'practice';
      let difficulty = DIFF_BY_ID[body.difficulty] ? body.difficulty : 'normal';
      let seed = Math.floor(Math.random() * 2 ** 31), meta = {};
      if (kind === 'daily') {
        const day = today();
        if (db.prepare('SELECT 1 FROM daily_results WHERE day = ? AND player_id = ?').get(day, me.id)) return json(res, 409, { error: 'daily_done' });
        difficulty = dailyDifficulty(day); seed = hashSeed('daily-' + day); meta = { day };
      }
      if (kind === 'endless') { meta = { level: 1, startedAt: Date.now() }; difficulty = endlessDifficulty(1); }
      const puzzle = generatePuzzle(seed, difficulty);
      const id = randomUUID();
      db.prepare('INSERT INTO solo_sessions VALUES (?, ?, ?, ?, ?, ?, 0, ?)').run(id, me.id, kind, puzzle.seed, difficulty, Date.now(), JSON.stringify(meta));
      return json(res, 200, { sessionId: id, kind, difficulty, board: puzzle.board, capacity: puzzle.capacity, mystery: puzzle.mystery, meta, solutionLength: puzzle.solutionLength });
    }
    if (p === '/api/solo/finish' && m === 'POST') {
      const s = db.prepare('SELECT * FROM solo_sessions WHERE id = ? AND player_id = ?').get(String(body.sessionId), me.id);
      if (!s || s.finished) return json(res, 404, { error: 'no_session' });
      const puzzle = generatePuzzle(s.seed, s.difficulty);
      const moves = Array.isArray(body.moves) ? body.moves.filter((x) => Array.isArray(x) && x.length === 2).slice(0, 2000) : [];
      const r = replay(puzzle.board, moves);
      if (!r.ok || !r.solved) {
        db.prepare('INSERT INTO suspicious (player_id, kind, detail, created_at) VALUES (?, ?, ?, ?)').run(me.id, 'bad_solo_replay', JSON.stringify({ kind: s.kind, at: r.at }), Date.now());
        return json(res, 400, { error: 'invalid_solution' });
      }
      const timeMs = Date.now() - s.started_at;
      const meta = JSON.parse(s.meta || '{}');
      db.prepare('UPDATE solo_sessions SET finished = 1 WHERE id = ?').run(s.id);
      players.recordSolve(me.id, timeMs, s.difficulty);
      const xp = players.addXp(me.id, s.kind === 'daily' ? 30 : 10);
      const out = { ok: true, timeMs, moves: moves.length, xp };
      if (s.kind === 'daily') {
        db.prepare('INSERT OR IGNORE INTO daily_results VALUES (?, ?, ?, ?, ?)').run(meta.day, me.id, timeMs, moves.length, Date.now());
        out.rank = db.prepare('SELECT COUNT(*) n FROM daily_results WHERE day = ? AND (time_ms < ? OR (time_ms = ? AND moves < ?))').get(meta.day, timeMs, timeMs, moves.length).n + 1;
      }
      if (s.kind === 'endless') {
        const level = (meta.level || 1) + 1;
        const difficulty = endlessDifficulty(level);
        const next = generatePuzzle(Math.floor(Math.random() * 2 ** 31), difficulty);
        const id = randomUUID();
        const nm = { level, startedAt: meta.startedAt };
        db.prepare('INSERT INTO solo_sessions VALUES (?, ?, ?, ?, ?, ?, 0, ?)').run(id, me.id, 'endless', next.seed, difficulty, Date.now(), JSON.stringify(nm));
        out.next = { sessionId: id, difficulty, board: next.board, capacity: next.capacity, mystery: next.mystery, meta: nm };
      }
      return json(res, 200, out);
    }
    if (p === '/api/solo/endless/stop' && m === 'POST') {
      const s = db.prepare(`SELECT * FROM solo_sessions WHERE id = ? AND player_id = ? AND kind = 'endless'`).get(String(body.sessionId), me.id);
      if (!s) return json(res, 404, { error: 'no_session' });
      const meta = JSON.parse(s.meta || '{}');
      const levels = (meta.level || 1) - 1;
      db.prepare('UPDATE solo_sessions SET finished = 1 WHERE id = ?').run(s.id);
      if (levels > 0) db.prepare('INSERT INTO endless_scores (player_id, levels, time_ms, created_at) VALUES (?, ?, ?, ?)').run(me.id, levels, Date.now() - meta.startedAt, Date.now());
      const best = db.prepare('SELECT MAX(levels) b FROM endless_scores WHERE player_id = ?').get(me.id).b || 0;
      return json(res, 200, { levels, best });
    }
    if (p === '/api/daily' && m === 'GET') {
      const day = today();
      const mine = db.prepare('SELECT * FROM daily_results WHERE day = ? AND player_id = ?').get(day, me.id);
      return json(res, 200, { day, difficulty: dailyDifficulty(day), done: !!mine, mine: mine || null,
        players: db.prepare('SELECT COUNT(*) n FROM daily_results WHERE day = ?').get(day).n });
    }
    return json(res, 404, { error: 'not_found' });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    try {
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      if (url.pathname === '/healthz') return json(res, 200, { ok: true });
      return await serveStatic(req, res, url.pathname);
    } catch (e) {
      log('error', e);
      if (!res.headersSent) json(res, 500, { error: 'server_error' });
    }
  });

  // ---------- WebSocket ----------
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/ws') return socket.destroy();
    const user = players.byToken(url.searchParams.get('token'));
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (!user) { ws.close(4401, 'unauthorized'); return; }
      if (user.banned) { ws.send(JSON.stringify({ t: 'banned', reason: user.ban_reason })); ws.close(4003, 'banned'); return; }
      ws.isAlive = true;
      ws.on('pong', () => { ws.isAlive = true; });
      ws.on('message', (data) => { ws.isAlive = true; hub.onMessage(players.byId(user.id), ws, data.toString()); });
      ws.on('close', () => hub.disconnect(user, ws));
      ws.on('error', () => {});
      ws.send(JSON.stringify({ t: 'welcome', user: players.publicProfile(players.byId(user.id)), now: Date.now() }));
      hub.connect(players.byId(user.id), ws);
    });
  });
  // heartbeat: drop sockets that miss two pings
  const hb = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch {}
    }
  }, hub.config.heartbeatMs);

  return new Promise((resolve) => {
    server.listen(port, () => {
      const actual = server.address().port;
      log(`Water Sort Battle on http://localhost:${actual}  (admin: /admin)`);
      resolve({ server, port: actual, db, hub, adminToken, close: () => { clearInterval(hb); hub.stop(); wss.close(); server.close(); db.close(); } });
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) startServer();
