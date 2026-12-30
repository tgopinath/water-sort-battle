// HTTP API: REST + real-time actions. Runs as a Vercel function and in the local dev server.
// Real-time flow: POST /api/act (actions) and POST /api/beat (heartbeat + housekeeping);
// events reach the browser through a Firestore listener on wsb_inbox/{uid}/ev
// (GET /api/events is the polling fallback used by tests and memory-mode dev).
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { openStore, P } from './store.js';
import { getLevel } from '../shared/levels.js';
import * as Pl from './players.js';
import { withHub, loadConfig, saveConfig, roomLookup, BOT_LEVELS, presencePath } from './hub.js';
import { generatePuzzle, replay, DIFFICULTIES, DIFF_BY_ID, MODES, hashSeed } from '../shared/engine.js';

// Web client of the shared gopinath-apps project (public). The website's popup and the Android account picker both issue ID tokens for it.
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '649205795156-up7svm7qan80v0ddbi079205287oj6dc.apps.googleusercontent.com';
// Public web config of the shared gopinath-apps project (safe to ship; access is enforced by rules).
const FIREBASE_WEB = process.env.FIREBASE_WEB_CONFIG ? JSON.parse(process.env.FIREBASE_WEB_CONFIG) : {
  apiKey: 'AIzaSyAAfa2HyBS5G2Jduael4xCK-Dx2QNncWms', authDomain: 'gopinath-apps.firebaseapp.com', projectId: 'gopinath-apps',
  storageBucket: 'gopinath-apps.firebasestorage.app', messagingSenderId: '649205795156', appId: '1:649205795156:web:4c862128a89af5e98ae0c1',
};
const today = () => new Date().toISOString().slice(0, 10);
const dailyDifficulty = (day) => ['normal', 'medium', 'hard', 'expert', 'hard', 'master', 'medium'][new Date(day + 'T00:00:00Z').getUTCDay()];
const endlessDifficulty = (level) => DIFFICULTIES[Math.min(DIFFICULTIES.length - 1, Math.floor((level - 1) / 2))].id;
const SOUND_FILES = (process.env.SOUND_FILES || '').split(',').filter(Boolean);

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
  return w.n > 600;
}
let adminMemo = null;
const adminToken = () => process.env.ADMIN_TOKEN || (adminMemo ??= randomBytes(18).toString('base64url'));
export const localAdminToken = adminToken;
function isAdmin(req) {
  const a = Buffer.from(String(req.headers['x-admin-token'] || '')), b = Buffer.from(adminToken());
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.searchParams.get('__p') != null ? '/api/' + url.searchParams.get('__p') : url.pathname;
  res.setHeader('x-content-type-options', 'nosniff');
  try {
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0] || req.socket?.remoteAddress || '?';
    if (rateLimited(ip)) return json(res, 429, { error: 'rate_limited' });
    let body = {};
    if (['POST', 'PATCH', 'PUT'].includes(req.method)) { try { body = await readBody(req); } catch { return json(res, 400, { error: 'bad_request' }); } }
    const store = await openStore();
    return await route(store, req, res, p, req.method, url, body);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: 'server_error' });
  }
}

async function authUser(store, req) {
  const h = req.headers.authorization || '';
  return Pl.byToken(store, h.startsWith('Bearer ') ? h.slice(7) : null);
}
const firebaseToken = async (store, uid) => (store.auth ? store.auth.createCustomToken(uid) : null);
async function onlineSet(store, ids, cfg) {
  if (!ids.length) return new Set();
  const docs = await store.getMany(ids.map(presencePath));
  return new Set(ids.filter((id, i) => docs[i] && Date.now() - docs[i].at < cfg.presenceMs));
}

async function leaderboard(store, scope, user, { difficulty, country }, cfg) {
  const LIMIT = 50;
  let rows;
  const users = `${P}users`;
  if (scope === 'friends' && user) {
    const fr = (await store.query(`${P}friends`, { where: [['users', 'array-contains', user.id]] })).filter((r) => r.status === 'accepted');
    const ids = [user.id, ...fr.map((r) => r.users.find((x) => x !== user.id))];
    rows = (await store.getMany(ids.map(Pl.U))).map((u, i) => u && { id: ids[i], ...u, value: u.rating }).filter(Boolean).sort((a, b) => b.value - a.value);
  } else if (scope === 'weekly' || scope === 'monthly') {
    const [k, w, pts] = scope === 'weekly' ? ['weekKey', 'weekWins', 'weekPts'] : ['monthKey', 'monthWins', 'monthPts'];
    rows = (await store.query(users, { where: [[k, '==', scope === 'weekly' ? Pl.weekKey() : Pl.monthKey()]] }))
      .filter((u) => (u[pts] || 0) > 0).map((u) => ({ ...u, value: u[w] || 0, pts: u[pts] || 0 }))
      .sort((a, b) => b.pts - a.pts || b.rating - a.rating);
  } else if (scope === 'country') {
    const c = country || user?.country;
    if (!c) return [];
    rows = (await store.query(users, { where: [['country', '==', c]] })).filter((u) => u.showCountry).map((u) => ({ ...u, value: u.rating })).sort((a, b) => b.value - a.value);
  } else if (scope === 'difficulty') {
    const d = DIFF_BY_ID[difficulty] ? difficulty : 'normal';
    rows = (await store.query(users, { orderBy: [`bestWin.${d}`, 'asc'], limit: LIMIT * 2 })).map((u) => ({ ...u, value: u.bestWin[d] }));
  } else if (scope === 'daily') {
    const ds = (await store.query(`${P}daily`, { where: [['day', '==', today()]] })).sort((a, b) => a.timeMs - b.timeMs || a.moves - b.moves).slice(0, LIMIT * 2);
    const us = await store.getMany(ds.map((d) => Pl.U(d.uid)));
    rows = ds.map((d, i) => us[i] && { id: d.uid, ...us[i], value: d.timeMs, moves: d.moves }).filter(Boolean);
  } else if (scope === 'journey') {
    rows = (await store.query(users, { orderBy: ['journeyStars', 'desc'], limit: LIMIT * 2 })).filter((u) => u.journeyStars > 0).map((u) => ({ ...u, value: u.journeyStars }));
  } else if (scope === 'endless') {
    rows = (await store.query(users, { orderBy: ['endlessBest', 'desc'], limit: LIMIT * 2 })).filter((u) => u.endlessBest > 0).map((u) => ({ ...u, value: u.endlessBest }));
  } else {
    rows = (await store.query(users, { orderBy: ['rating', 'desc'], limit: LIMIT * 2 })).map((u) => ({ ...u, value: u.rating }));
  }
  rows = rows.filter((u) => !u.banned && !u.mergedInto).slice(0, LIMIT);
  const on = await onlineSet(store, rows.map((r) => r.id), cfg);
  return rows.map((r) => ({ id: r.id, username: r.username, avatar: r.avatar, rating: r.rating, tier: Pl.tierFor(r.rating), level: r.level,
    country: r.showCountry ? r.country : null, value: r.value, moves: r.moves, online: on.has(r.id) }));
}

async function route(store, req, res, p, m, url, body) {
  const cfg = await loadConfig(store);
  if (p === '/api/config' && m === 'GET') {
    return json(res, 200, { google: FIREBASE_WEB, appleEnabled: false, firebase: store.kind === 'firestore' ? FIREBASE_WEB : null,
      difficulties: DIFFICULTIES.filter((d) => !cfg.disabledDifficulties.includes(d.id)), modes: MODES,
      bots: Object.fromEntries(Object.entries(BOT_LEVELS).map(([k, v]) => [k, v.name])), graceMs: cfg.graceMs, serverNow: Date.now() });
  }
  if (p === '/api/sounds' && m === 'GET') return json(res, 200, SOUND_FILES);
  if (p === '/api/healthz') return json(res, 200, { ok: true, store: store.kind });
  if (p === '/api/auth/guest' && m === 'POST') {
    const { token, user } = await Pl.createGuest(store, body.username);
    return json(res, 200, { token, user: Pl.publicProfile(user), firebaseToken: await firebaseToken(store, user.id) });
  }
  if (p === '/api/auth/google' && m === 'POST') {
    const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(String(body.credential || ''))).catch(() => null);
    const info = r && r.ok ? await r.json() : null;
    if (!info || info.aud !== GOOGLE_CLIENT_ID || !info.sub || info.email_verified === 'false') return json(res, 401, { error: 'invalid_google_token' });
    // Only Google's opaque account number is kept: no email, no real name (names show on public leaderboards).
    const ref = `${P}google/${info.sub}`, current = await authUser(store, req), guest = current?.isGuest && !current.mergedInto && !current.banned ? current : null;
    const claim = (uid) => store.tx(async (t) => { const l = await t.get(ref); if (l) return l.uid; t.set(ref, { uid }); return uid; });
    let link = await store.get(ref);
    if (!link && guest) {
      const uid = await claim(guest.id);
      if (uid === guest.id) {
        await store.set(Pl.U(guest.id), { isGuest: false }, true);
        const u = await Pl.byId(store, guest.id);
        return json(res, 200, { user: { ...Pl.publicProfile(u), journey: u.journey || {} }, linked: true });
      }
      link = { uid }; // the same Google account was linked on another device a moment ago
    }
    if (!link) {
      const made = await Pl.createGuest(store, body.username, { isGuest: false });
      link = { uid: await claim(made.user.id) };
    }
    const u = await Pl.byId(store, link.uid);
    if (!u || u.banned) return json(res, 403, { error: 'banned' });
    const merged = guest ? await Pl.mergeGuest(store, guest.id, u.id) : false;
    const now = merged ? await Pl.byId(store, u.id) : u;
    return json(res, 200, { token: await Pl.issueToken(store, u.id), user: { ...Pl.publicProfile(now), journey: now.journey || {} }, merged, firebaseToken: await firebaseToken(store, u.id) });
  }
  const rm = p.match(/^\/api\/rooms\/([A-Za-z0-9]{1,12})$/);
  if (rm && m === 'GET') return json(res, 200, await roomLookup(store, rm[1]));
  if (p === '/api/leaderboard' && m === 'GET') {
    return json(res, 200, { scope: url.searchParams.get('scope') || 'global', rows: await leaderboard(store, url.searchParams.get('scope'), await authUser(store, req),
      { difficulty: url.searchParams.get('difficulty'), country: url.searchParams.get('country') }, cfg) });
  }
  const pu = p.match(/^\/api\/users\/([\w-]{36})$/);
  if (pu && m === 'GET') {
    const u = await Pl.byId(store, pu[1]);
    return u ? json(res, 200, Pl.publicProfile(u, { online: (await onlineSet(store, [u.id], cfg)).has(u.id) })) : json(res, 404, { error: 'not_found' });
  }

  // ----- admin -----
  if (p.startsWith('/api/admin/')) {
    if (!isAdmin(req)) return json(res, 401, { error: 'unauthorized' });
    const now = Date.now();
    if (p === '/api/admin/overview') {
      const live = await withHub(store, (hub) => hub.adminSnapshot());
      const recent = await store.query(`${P}matches`, { orderBy: ['createdAt', 'desc'], limit: 500 });
      const fin = recent.filter((x) => x.status === 'finished' && x.completedAt > x.startedAt);
      const byDiff = {};
      for (const x of recent) byDiff[x.difficulty] = (byDiff[x.difficulty] || 0) + 1;
      const weekAgo = new Date(now - 7 * 86400000).toISOString().slice(0, 10);
      const wauRows = await store.query(`${P}activity`, { where: [['day', '>=', weekAgo]] });
      return json(res, 200, {
        registered: await store.count(`${P}users`), banned: await store.count(`${P}users`, { where: [['banned', '==', true]] }),
        active24h: await store.count(`${P}users`, { where: [['lastSeen', '>', now - 86400000]] }),
        dau: await store.count(`${P}activity`, { where: [['day', '==', today()]] }), wau: new Set(wauRows.map((r) => r.uid)).size,
        completedMatches: recent.filter((x) => x.status === 'finished' || x.status === 'draw').length,
        avgDurationMs: fin.length ? fin.reduce((s, x) => s + (x.completedAt - x.startedAt), 0) / fin.length : 0,
        popularDifficulty: Object.entries(byDiff).sort((a, b) => b[1] - a[1])[0]?.[0] || null,
        byDifficulty: Object.entries(byDiff).map(([difficulty, n]) => ({ difficulty, n })),
        openReports: await store.count(`${P}reports`, { where: [['status', '==', 'open']] }),
        suspicious24h: await store.count(`${P}suspicious`, { where: [['createdAt', '>', now - 86400000]] }),
        live,
      });
    }
    if (p === '/api/admin/reports') {
      const rows = await store.query(`${P}reports`, { orderBy: ['createdAt', 'desc'], limit: 200 });
      const ids = [...new Set(rows.flatMap((r) => [r.reporterId, r.reportedId]))];
      const us = await store.getMany(ids.map(Pl.U)); const name = Object.fromEntries(ids.map((id, i) => [id, us[i]]));
      return json(res, 200, rows.sort((a, b) => (b.status === 'open') - (a.status === 'open')).map((r) => ({ id: r.id, created_at: r.createdAt, reason: r.reason, status: r.status,
        reporter: name[r.reporterId]?.username, reported: name[r.reportedId]?.username, reported_id: r.reportedId, banned: name[r.reportedId]?.banned ? 1 : 0 })));
    }
    const ar = p.match(/^\/api\/admin\/reports\/([\w-]+)$/);
    if (ar && m === 'POST') { await store.set(`${P}reports/${ar[1]}`, { status: ['open', 'resolved', 'dismissed'].includes(body.status) ? body.status : 'resolved' }, true); return json(res, 200, { ok: true }); }
    const ab = p.match(/^\/api\/admin\/ban\/([\w-]{36})$/);
    if (ab && m === 'POST') {
      await store.set(Pl.U(ab[1]), { banned: !!body.banned, banReason: body.reason || null }, true);
      if (body.banned) await withHub(store, (hub) => hub.kickUser(ab[1], body.reason || 'banned'));
      return json(res, 200, { ok: true });
    }
    if (p === '/api/admin/users') {
      const q = (url.searchParams.get('q') || '').toLowerCase();
      const rows = q ? await store.query(`${P}users`, { orderBy: ['usernameLower', 'asc'], startAt: q, endAt: q + '', limit: 100 })
        : await store.query(`${P}users`, { orderBy: ['lastSeen', 'desc'], limit: 100 });
      const on = await onlineSet(store, rows.map((r) => r.id), cfg);
      return json(res, 200, rows.map((u) => ({ id: u.id, username: u.username, rating: u.rating, level: u.level, banned: u.banned ? 1 : 0, ban_reason: u.banReason,
        is_guest: u.isGuest ? 1 : 0, created_at: u.createdAt, last_seen: u.lastSeen, total_matches: u.stats?.totalMatches, wins: u.stats?.wins, disconnects: u.stats?.disconnects, online: on.has(u.id) })));
    }
    if (p === '/api/admin/matches') {
      const rows = await store.query(`${P}matches`, { orderBy: ['createdAt', 'desc'], limit: 200 });
      return json(res, 200, rows.map((x) => ({ id: x.id, kind: x.kind, mode: x.mode, difficulty: x.difficulty, status: x.status, end_reason: x.endReason,
        started_at: x.startedAt, completed_at: x.completedAt, host: x.hostName, guest: x.botLevel ? null : x.guestName, bot_level: x.botLevel,
        winner: x.winnerId ? (x.winnerId.startsWith('bot:') ? 'AI' : x.winnerId === x.playerIds?.[0] ? x.hostName : x.guestName) : null })));
    }
    if (p === '/api/admin/suspicious') {
      const rows = await store.query(`${P}suspicious`, { orderBy: ['createdAt', 'desc'], limit: 200 });
      const ids = [...new Set(rows.map((r) => r.playerId).filter(Boolean))];
      const us = await store.getMany(ids.map(Pl.U)); const name = Object.fromEntries(ids.map((id, i) => [id, us[i]?.username]));
      return json(res, 200, rows.map((r) => ({ created_at: r.createdAt, player_id: r.playerId, username: name[r.playerId], kind: r.kind, detail: r.detail })));
    }
    if (p === '/api/admin/config' && m === 'GET') return json(res, 200, cfg);
    if (p === '/api/admin/config' && m === 'PUT') return json(res, 200, await saveConfig(store, body));
    return json(res, 404, { error: 'not_found' });
  }

  // ----- authenticated -----
  const me = await authUser(store, req);
  if (!me) return json(res, 401, { error: 'unauthorized' });
  if (me.banned) return json(res, 403, { error: 'banned', reason: me.banReason });

  if (p === '/api/auth/firebase' && m === 'POST') return json(res, 200, { firebaseToken: await firebaseToken(store, me.id), uid: me.id });
  if (p === '/api/act' && m === 'POST') {
    const msgs = Array.isArray(body.msgs) ? body.msgs.slice(0, 25) : [];
    // A batch of moves for one match only locks that match; anything else also uses the lobby.
    await withHub(store, async (hub) => { for (const msg of msgs) await hub.onMessage(me.id, msg); });
    return json(res, 200, { ok: true, now: Date.now() });
  }
  if (p === '/api/beat' && m === 'POST') {
    await withHub(store, async (hub) => { await hub.beat(me.id); await hub.tick(me.id); });
    if (Math.random() < 0.05) await Pl.touch(store, me.id);
    if (Math.random() < 0.03) { // prune this player's delivered events
      const old = await store.query(`${P}inbox/${me.id}/ev`, { where: [['at', '<', (Date.now() - 5 * 60000) * 1000]], limit: 200 });
      if (old.length) await store.batch(old.map((r) => ({ path: `${P}inbox/${me.id}/ev/${r.id}`, del: true })));
    }
    return json(res, 200, { ok: true, now: Date.now() });
  }
  if (p === '/api/events' && m === 'GET') {
    const since = Number(url.searchParams.get('since')) || 0;
    const rows = since ? await store.query(`${P}inbox/${me.id}/ev`, { where: [['at', '>', since]], orderBy: ['at', 'asc'], limit: 300 }) : [];
    return json(res, 200, { cursor: rows.length ? rows[rows.length - 1].at : since || Date.now() * 1000, now: Date.now(), events: rows.map((r) => JSON.parse(r.p)) });
  }

  if (p === '/api/me' && m === 'GET') { await Pl.touch(store, me.id); return json(res, 200, { ...Pl.publicProfile(me), journey: me.journey || {} }); }
  if (p === '/api/me' && m === 'PATCH') {
    if (body.username !== undefined) {
      const r = await Pl.rename(store, me.id, me.username, body.username);
      if (r.error) return json(res, r.error === 'name_taken' ? 409 : 400, { error: r.error });
    }
    const patch = {};
    if (typeof body.avatar === 'string' && [...body.avatar].length <= 2) patch.avatar = body.avatar;
    if (body.country !== undefined) patch.country = /^[A-Z]{2}$/.test(body.country) ? body.country : null;
    if (body.showCountry !== undefined) patch.showCountry = !!body.showCountry;
    if (Object.keys(patch).length) await store.set(Pl.U(me.id), patch, true);
    return json(res, 200, Pl.publicProfile(await Pl.byId(store, me.id)));
  }
  const history = async () => (await store.query(`${P}history`, { where: [['playerId', '==', me.id]] })).sort((a, b) => b.playedAt - a.playedAt);
  if (p === '/api/history' && m === 'GET') {
    return json(res, 200, (await history()).slice(0, 50).map((h) => ({ match_id: h.matchId, opponent_id: h.opponentId, opponent_name: h.opponentName, result: h.result,
      rating_change: h.ratingChange, difficulty: h.difficulty, mode: h.mode, time_ms: h.timeMs, moves: h.moves, played_at: h.playedAt })));
  }
  if (p === '/api/recent-opponents' && m === 'GET') {
    const seen = new Map();
    for (const h of await history()) if (h.opponentId && !seen.has(h.opponentId)) seen.set(h.opponentId, h.playedAt);
    const ids = [...seen.keys()].slice(0, 15);
    const us = await store.getMany(ids.map(Pl.U)), on = await onlineSet(store, ids, cfg);
    return json(res, 200, ids.map((id, i) => us[i] && { ...Pl.publicProfile({ id, ...us[i] }, { withStats: false, online: on.has(id) }), lastPlayed: seen.get(id) }).filter(Boolean));
  }
  const pairId = (a, b) => [a, b].sort().join('_');
  const notify = (uid, msg) => withHub(store, (hub) => hub.send(uid, msg));
  if (p === '/api/friends' && m === 'GET') {
    const rows = await store.query(`${P}friends`, { where: [['users', 'array-contains', me.id]] });
    const blocked = (await store.query(`${P}blocks`, { where: [['by', '==', me.id]] })).map((r) => r.blocked);
    const others = rows.map((r) => r.users.find((x) => x !== me.id));
    const all = [...new Set([...others, ...blocked])];
    const us = await store.getMany(all.map(Pl.U)), on = await onlineSet(store, all, cfg);
    const prof = (id) => { const u = us[all.indexOf(id)]; return u && Pl.publicProfile({ id, ...u }, { withStats: false, online: on.has(id) }); };
    const out = { friends: [], incoming: [], outgoing: [], blocked: blocked.map(prof).filter(Boolean) };
    rows.forEach((r, i) => {
      const pr = prof(others[i]); if (!pr) return;
      if (r.status === 'accepted') out.friends.push(pr); else if (r.to === me.id) out.incoming.push(pr); else out.outgoing.push(pr);
    });
    out.friends.sort((a, b) => b.online - a.online || b.rating - a.rating);
    return json(res, 200, out);
  }
  if (p === '/api/friends' && m === 'POST') {
    const target = body.userId ? await Pl.byId(store, body.userId) : await Pl.byName(store, body.username);
    if (!target || target.id === me.id) return json(res, 404, { error: 'not_found' });
    if (await store.get(`${P}blocks/${target.id}_${me.id}`)) return json(res, 404, { error: 'not_found' });
    const id = pairId(me.id, target.id);
    const cur = await store.get(`${P}friends/${id}`);
    let status = 'pending';
    if (cur && cur.status === 'pending' && cur.to === me.id) { status = 'accepted'; await store.set(`${P}friends/${id}`, { status }, true); }
    else if (cur) status = cur.status;
    else await store.set(`${P}friends/${id}`, { users: [me.id, target.id], from: me.id, to: target.id, status, createdAt: Date.now() });
    await notify(target.id, { t: 'friends.changed' });
    return json(res, 200, { ok: true, status });
  }
  const fa = p.match(/^\/api\/friends\/([\w-]{36})(\/accept)?$/);
  if (fa && m === 'POST' && fa[2]) {
    const id = pairId(me.id, fa[1]); const cur = await store.get(`${P}friends/${id}`);
    if (cur && cur.to === me.id) await store.set(`${P}friends/${id}`, { status: 'accepted' }, true);
    await notify(fa[1], { t: 'friends.changed' });
    return json(res, 200, { ok: true });
  }
  if (fa && m === 'DELETE') { await store.del(`${P}friends/${pairId(me.id, fa[1])}`); await notify(fa[1], { t: 'friends.changed' }); return json(res, 200, { ok: true }); }
  const bl = p.match(/^\/api\/block\/([\w-]{36})$/);
  if (bl && m === 'POST') {
    await store.batch([{ path: `${P}blocks/${me.id}_${bl[1]}`, data: { by: me.id, blocked: bl[1], createdAt: Date.now() } }, { path: `${P}friends/${pairId(me.id, bl[1])}`, del: true }]);
    return json(res, 200, { ok: true });
  }
  if (bl && m === 'DELETE') { await store.del(`${P}blocks/${me.id}_${bl[1]}`); return json(res, 200, { ok: true }); }
  if (p === '/api/report' && m === 'POST') {
    if (!(await Pl.byId(store, body.userId)) || body.userId === me.id) return json(res, 404, { error: 'not_found' });
    const recent = (await store.query(`${P}reports`, { where: [['reporterId', '==', me.id]] })).filter((r) => r.createdAt > Date.now() - 3600000).length;
    if (recent >= 10) return json(res, 429, { error: 'too_many_reports' });
    await store.add(`${P}reports`, { reporterId: me.id, reportedId: body.userId, matchId: body.matchId || null, reason: String(body.reason || '').slice(0, 200) || 'unspecified', status: 'open', createdAt: Date.now() });
    return json(res, 200, { ok: true });
  }

  // ----- solo sessions: the server times the run and replays the move list -----
  if (p === '/api/solo/start' && m === 'POST') {
    const kind = ['practice', 'daily', 'endless'].includes(body.kind) ? body.kind : 'practice';
    let difficulty = DIFF_BY_ID[body.difficulty] ? body.difficulty : 'normal';
    let seed = Math.floor(Math.random() * 2 ** 31), meta = {};
    if (kind === 'daily') {
      const day = today();
      if (await store.get(`${P}daily/${day}_${me.id}`)) return json(res, 409, { error: 'daily_done' });
      difficulty = dailyDifficulty(day); seed = hashSeed('daily-' + day); meta = { day };
    }
    if (kind === 'endless') { meta = { level: 1, startedAt: Date.now() }; difficulty = endlessDifficulty(1); }
    const puzzle = generatePuzzle(seed, difficulty);
    const id = randomUUID();
    await store.set(`${P}solo/${id}`, { uid: me.id, kind, seed: puzzle.seed, difficulty, startedAt: Date.now(), finished: false, meta });
    return json(res, 200, { sessionId: id, kind, difficulty, board: puzzle.board, capacity: puzzle.capacity, mystery: puzzle.mystery, meta, solutionLength: puzzle.solutionLength });
  }
  if (p === '/api/solo/finish' && m === 'POST') {
    const sid = String(body.sessionId || '');
    const s = sid && await store.get(`${P}solo/${sid}`);
    if (!s || s.uid !== me.id || s.finished) return json(res, 404, { error: 'no_session' });
    const puzzle = generatePuzzle(s.seed, s.difficulty);
    const moves = Array.isArray(body.moves) ? body.moves.filter((x) => Array.isArray(x) && x.length === 2).slice(0, 2000) : [];
    const r = replay(puzzle.board, moves);
    if (!r.ok || !r.solved) {
      await store.add(`${P}suspicious`, { playerId: me.id, kind: 'bad_solo_replay', detail: JSON.stringify({ kind: s.kind, at: r.at }), createdAt: Date.now() });
      return json(res, 400, { error: 'invalid_solution' });
    }
    const timeMs = Date.now() - s.startedAt;
    await store.set(`${P}solo/${sid}`, { finished: true }, true);
    const out = { ok: true, timeMs, moves: moves.length, xp: await Pl.recordSoloSolve(store, me.id, timeMs, s.difficulty, s.kind === 'daily' ? 30 : 10) };
    if (s.kind === 'daily') {
      await store.set(`${P}daily/${s.meta.day}_${me.id}`, { day: s.meta.day, uid: me.id, timeMs, moves: moves.length, createdAt: Date.now() });
      const all = await store.query(`${P}daily`, { where: [['day', '==', s.meta.day]] });
      out.rank = all.filter((d) => d.timeMs < timeMs || (d.timeMs === timeMs && d.moves < moves.length)).length + 1;
    }
    if (s.kind === 'endless') {
      const level = (s.meta.level || 1) + 1, difficulty = endlessDifficulty(level);
      const next = generatePuzzle(Math.floor(Math.random() * 2 ** 31), difficulty);
      const id = randomUUID(), nm = { level, startedAt: s.meta.startedAt };
      await store.set(`${P}solo/${id}`, { uid: me.id, kind: 'endless', seed: next.seed, difficulty, startedAt: Date.now(), finished: false, meta: nm });
      out.next = { sessionId: id, difficulty, board: next.board, capacity: next.capacity, mystery: next.mystery, meta: nm };
    }
    return json(res, 200, out);
  }
  // Journey levels are fixed and playable offline; the server replays the moves before it saves the stars.
  if (p === '/api/journey' && m === 'POST') {
    const lv = getLevel(Number(body.level));
    if (!lv) return json(res, 404, { error: 'no_level' });
    const moves = Array.isArray(body.moves) ? body.moves.filter((x) => Array.isArray(x) && x.length === 2).slice(0, 2000) : [];
    if (!replay(lv.board, moves).solved) return json(res, 400, { error: 'invalid_solution' });
    return json(res, 200, await Pl.recordJourney(store, me.id, lv.level, moves.length, Number(body.hints) || 0));
  }
  if (p === '/api/solo/endless/stop' && m === 'POST') {
    const sid = String(body.sessionId || '');
    const s = sid && await store.get(`${P}solo/${sid}`);
    if (!s || s.uid !== me.id || s.kind !== 'endless') return json(res, 404, { error: 'no_session' });
    const levels = (s.meta.level || 1) - 1;
    await store.set(`${P}solo/${sid}`, { finished: true }, true);
    const best = Math.max(me.endlessBest || 0, levels);
    if (levels > (me.endlessBest || 0)) await store.set(Pl.U(me.id), { endlessBest: levels }, true);
    return json(res, 200, { levels, best });
  }
  if (p === '/api/daily' && m === 'GET') {
    const day = today();
    const mine = await store.get(`${P}daily/${day}_${me.id}`);
    return json(res, 200, { day, difficulty: dailyDifficulty(day), done: !!mine, mine: mine || null, players: await store.count(`${P}daily`, { where: [['day', '==', day]] }) });
  }
  return json(res, 404, { error: 'not_found' });
}
