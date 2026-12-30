// Real-time hub on Firestore. Authority runs in Firestore transactions:
//  - wsb_live/lobby       rooms, queue, tournaments, user->match index, timers, config
//  - wsb_matches/{id}     one authoritative match (boards, moves, result); never read by clients
//  - wsb_presence/{uid}   heartbeat timestamps (written outside transactions)
//  - wsb_inbox/{uid}/ev/* events pushed to that player (clients listen with onSnapshot)
// A match's moves only lock that match's document, so matches never contend with each other.
import { randomUUID, randomInt } from 'node:crypto';
import {
  generatePuzzle, applyPour, isSolved, completedIndices, progressPercent, cloneBoard,
  rulesFor, solve, compactSolution, pourAmount, DIFF_BY_ID, DIFFICULTIES, MODES,
} from '../shared/engine.js';
import * as Pl from './players.js';
import { P } from './store.js';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const QUICK_CHAT = ['Good luck!', 'Nice move!', 'Almost there!', 'Well played!', 'Rematch?', 'GG!'];
export const BOT_LEVELS = {
  beginner: { name: 'Beginner Bot', delay: 3400, mistake: 0.25, rating: 800 },
  easy: { name: 'Easy Bot', delay: 2500, mistake: 0.15, rating: 950 },
  normal: { name: 'Normal Bot', delay: 1800, mistake: 0.08, rating: 1100 },
  hard: { name: 'Hard Bot', delay: 1250, mistake: 0.03, rating: 1300 },
  expert: { name: 'Expert Bot', delay: 850, mistake: 0, rating: 1500 },
};
export const DEFAULT_CONFIG = {
  graceMs: 30000, roomExpiryMs: 15 * 60000, mmTimeoutMs: 90000, countdownMs: 5000,
  disabledDifficulties: [], presenceMs: 10000, maxMatchMs: 15 * 60000,
};
export const LOBBY = `${P}live/lobby`;
export const matchPath = (id) => `${P}matches/${id}`;
export const presencePath = (uid) => `${P}presence/${uid}`;
const HISTORY_KEEP = 8;
const emptyLobby = () => ({ rooms: {}, userRoom: {}, queue: {}, userMatch: {}, activeMatches: {}, tournaments: {}, userTour: {}, abuse: {}, timers: [], config: {}, lastMm: 0 });
export const CONFIG = `${P}live/config`;
let cfgCache = { at: 0, v: null };
/** Admin-tunable settings live in their own small doc (read outside transactions, cached 5 s). */
export async function loadConfig(store, fresh = false) {
  if (!fresh && cfgCache.v && Date.now() - cfgCache.at < 5000) return cfgCache.v;
  const d = await store.get(CONFIG);
  cfgCache = { at: Date.now(), v: { ...DEFAULT_CONFIG, ...(d || {}) } };
  return cfgCache.v;
}
export async function saveConfig(store, patch) {
  const cur = await loadConfig(store, true);
  const next = { ...cur };
  for (const k of Object.keys(DEFAULT_CONFIG)) {
    if (!(k in patch)) continue;
    const v = patch[k];
    if (k === 'disabledDifficulties') { if (Array.isArray(v)) next[k] = v.filter((d) => DIFF_BY_ID[d]); }
    else if (Number.isFinite(Number(v)) && Number(v) >= 1000 && Number(v) <= 3600000) next[k] = Number(v);
  }
  await store.set(CONFIG, next);
  cfgCache = { at: Date.now(), v: next };
  return next;
}

let evCounter = 0;
const evAt = () => Date.now() * 1000 + (evCounter = (evCounter + 1) % 1000);

/** Reads the lobby outside any transaction (for lookups, admin views). */
export async function readLobby(store) {
  const d = await store.get(LOBBY);
  return { ...emptyLobby(), ...(d ? JSON.parse(d.json) : {}) };
}

/**
 * Runs fn(hub) inside one Firestore transaction (retried on contention), then delivers the
 * events it produced. Events are written only after a successful commit.
 */
export async function withHub(store, fn) {
  const presenceCache = new Map();
  const cfg = await loadConfig(store);
  let outbox = [];
  const result = await store.tx(async (t) => {
    const hub = makeHub(store, t, presenceCache, cfg);
    const r = await fn(hub);
    await hub.commit();
    outbox = hub.outbox;
    return r;
  });
  if (outbox.length) {
    await store.batch(outbox.map(([uid, msg]) => ({ path: `${P}inbox/${uid}/ev/${randomUUID().replace(/-/g, '').slice(0, 20)}`, data: { at: evAt(), p: JSON.stringify(msg) } })));
  }
  return result;
}

function makeHub(store, t, presenceCache, cfg) {
  let S = null, lobbyJson = null;
  const M = {}, matchJson = {};
  const outbox = [];
  const config = cfg;

  async function L() {
    if (!S) {
      const d = await t.get(LOBBY);
      lobbyJson = d?.json || null;
      S = { ...emptyLobby(), ...(d ? JSON.parse(d.json) : {}) };
    }
    return S;
  }
  async function getMatch(id) {
    if (!id) return null;
    if (!(id in M)) { const d = await t.get(matchPath(id)); matchJson[id] = d?.json || null; M[id] = d ? JSON.parse(d.json) : null; }
    return M[id];
  }
  async function commit() {
    if (S) { const j = JSON.stringify(S); if (j !== lobbyJson) t.set(LOBBY, { json: j, updatedAt: Date.now() }); }
    for (const [id, m] of Object.entries(M)) {
      if (!m) continue;
      const j = JSON.stringify(m);
      if (j === matchJson[id]) continue;
      const humans = m.players.filter((p) => !p.isBot);
      t.set(matchPath(id), { json: j, status: m.status, kind: m.kind, mode: m.mode, difficulty: m.difficulty, createdAt: m.createdAt,
        startedAt: m.startAt, completedAt: m.endedAt || null, endReason: m.result?.reason || null, winnerId: m.result?.winnerId || null,
        hostName: humans[0]?.username || null, guestName: m.players[1]?.username || null, botLevel: m.players.find((p) => p.isBot)?.botLevel || null,
        playerIds: humans.map((p) => p.id), roomCode: m.roomCode || null, updatedAt: Date.now() });
    }
  }

  const send = (uid, msg) => { if (uid && !String(uid).startsWith('bot:')) outbox.push([uid, msg]); };
  async function presenceOf(uid) {
    if (!presenceCache.has(uid)) presenceCache.set(uid, (await store.get(presencePath(uid)))?.at || 0);
    return presenceCache.get(uid);
  }
  const isOnline = async (uid) => Date.now() - (await presenceOf(uid)) < config.presenceMs;
  const blockedEither = async (a, b) => (await store.getMany([`${P}blocks/${a}_${b}`, `${P}blocks/${b}_${a}`])).some(Boolean);
  async function friendsOf(uid) {
    const rows = await store.query(`${P}friends`, { where: [['users', 'array-contains', uid]] });
    return rows.filter((r) => r.status === 'accepted').map((r) => r.users.find((x) => x !== uid));
  }
  const flag = (playerId, matchId, kind, detail) => store.add(`${P}suspicious`, { playerId, matchId, kind, detail: JSON.stringify(detail), createdAt: Date.now() });
  const brief = (u) => (!u ? { id: null, username: 'Unknown player', avatar: '❔', level: 0, rating: 1000, tier: 'Bronze', country: null }
    : { id: u.id, username: u.username, avatar: u.avatar, level: u.level, rating: u.rating, tier: Pl.tierFor(u.rating), country: u.showCountry ? u.country : null });
  const userCache = new Map();
  const userBrief = async (id) => { if (!userCache.has(id)) userCache.set(id, brief(await Pl.byId(store, id))); return userCache.get(id); };
  const err = (uid, scope, code) => { send(uid, { t: 'error', scope, code }); return null; };

  // ---------- presence / heartbeat ----------
  async function beat(uid) {
    const prev = await presenceOf(uid);
    const now = Date.now();
    presenceCache.set(uid, now);
    await store.set(presencePath(uid), { at: now });
    if (now - prev >= config.presenceMs) await connect(uid);
  }
  async function connect(uid) {
    const S = await L();
    for (const f of await friendsOf(uid)) send(f, { t: 'presence', userId: uid, online: true });
    const room = S.rooms[S.userRoom[uid]];
    if (room) { const m = room.members.find((x) => x.id === uid); if (m) m.connected = true; await broadcastRoom(room); }
    const match = await getMatch(S.userMatch[uid]);
    if (match) {
      const p = match.players.find((x) => x.id === uid);
      if (p && !p.connected) { p.connected = true; p.disconnectedAt = null; for (const o of match.players) if (o.id !== uid) send(o.id, { t: 'match.opponent_status', connected: true }); }
      send(uid, { t: 'match.state', match: matchView(match, uid) });
    }
    const tour = S.tournaments[S.userTour[uid]];
    if (tour) await sendTour(tour);
  }

  // ---------- rooms ----------
  function newCode(S) {
    for (;;) {
      let c = '';
      for (let i = 0; i < 6; i++) c += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
      if (!S.rooms[c] && !S.tournaments[c]) return c;
    }
  }
  async function roomView(room) {
    const members = [];
    for (const m of room.members) members.push({ ...(await userBrief(m.id)), role: m.id === room.hostId ? 'host' : 'guest', ready: m.ready, connected: m.connected });
    return { code: room.code, status: room.status, difficulty: room.difficulty, mode: room.mode, hostId: room.hostId, createdAt: room.createdAt,
      expiresAt: room.touchedAt + config.roomExpiryMs, members };
  }
  async function broadcastRoom(room) { const v = await roomView(room); for (const m of room.members) send(m.id, { t: 'room.state', room: v }); }
  async function closeRoom(room, reason) {
    const S = await L();
    for (const m of room.members) { delete S.userRoom[m.id]; send(m.id, { t: 'room.closed', reason }); }
    delete S.rooms[room.code];
  }
  async function leaveAll(uid) { const S = await L(); delete S.queue[uid]; if (S.userRoom[uid]) await roomLeave(uid); }
  async function busy(uid) {
    const S = await L();
    const a = S.activeMatches[S.userMatch[uid]];
    return !!a && ['countdown', 'playing'].includes(a.status);
  }

  async function roomCreate(uid, { difficulty = 'normal', mode = 'classic' } = {}) {
    if (await busy(uid)) return err(uid, 'room', 'in_match');
    await leaveAll(uid);
    const S = await L();
    if (!DIFF_BY_ID[difficulty] || config.disabledDifficulties.includes(difficulty)) difficulty = 'normal';
    if (!MODES[mode]) mode = 'classic';
    const room = { code: newCode(S), hostId: uid, difficulty, mode, status: 'waiting', createdAt: Date.now(), touchedAt: Date.now(),
      members: [{ id: uid, ready: true, connected: true }], kicked: [] };
    S.rooms[room.code] = room; S.userRoom[uid] = room.code;
    await broadcastRoom(room);
  }
  async function roomJoin(uid, code) {
    const S = await L();
    code = String(code || '').toUpperCase().trim();
    if (!/^[A-Z0-9]{6}$/.test(code)) return err(uid, 'room', 'invalid');
    const room = S.rooms[code];
    if (!room) return err(uid, 'room', 'not_found');
    if (room.members.some((m) => m.id === uid)) return broadcastRoom(room);
    if (await busy(uid)) return err(uid, 'room', 'in_match');
    if (room.status === 'playing') return err(uid, 'room', 'started');
    if (room.members.length >= 2) return err(uid, 'room', 'full');
    if (room.kicked.includes(uid)) return err(uid, 'room', 'kicked');
    if (await blockedEither(uid, room.hostId)) return err(uid, 'room', 'not_found');
    if (!(await isOnline(room.hostId))) return err(uid, 'room', 'host_disconnected');
    await leaveAll(uid);
    room.members.push({ id: uid, ready: false, connected: true });
    room.touchedAt = Date.now(); S.userRoom[uid] = code;
    await broadcastRoom(room);
  }
  async function roomLeave(uid) {
    const S = await L();
    const room = S.rooms[S.userRoom[uid]];
    delete S.userRoom[uid];
    if (!room) return;
    if (room.hostId === uid) return closeRoom(room, 'host_left');
    room.members = room.members.filter((m) => m.id !== uid);
    send(uid, { t: 'room.closed', reason: 'left' });
    room.touchedAt = Date.now();
    await broadcastRoom(room);
  }
  async function roomKick(uid) {
    const S = await L();
    const room = S.rooms[S.userRoom[uid]];
    if (!room || room.hostId !== uid || room.status !== 'waiting') return;
    const guest = room.members.find((m) => m.id !== uid);
    if (!guest) return;
    room.kicked.push(guest.id);
    room.members = room.members.filter((m) => m.id !== guest.id);
    delete S.userRoom[guest.id];
    send(guest.id, { t: 'room.closed', reason: 'kicked' });
    await broadcastRoom(room);
  }
  async function roomSettings(uid, { difficulty, mode }) {
    const S = await L();
    const room = S.rooms[S.userRoom[uid]];
    if (!room || room.hostId !== uid || room.status !== 'waiting') return;
    if (difficulty && DIFF_BY_ID[difficulty] && !config.disabledDifficulties.includes(difficulty)) room.difficulty = difficulty;
    if (mode && MODES[mode]) room.mode = mode;
    for (const m of room.members) if (m.id !== room.hostId) m.ready = false;
    room.touchedAt = Date.now();
    await broadcastRoom(room);
  }
  async function roomReady(uid, ready) {
    const S = await L();
    const room = S.rooms[S.userRoom[uid]];
    if (!room || room.status !== 'waiting') return;
    const m = room.members.find((x) => x.id === uid);
    if (m && uid !== room.hostId) m.ready = !!ready;
    room.touchedAt = Date.now();
    await broadcastRoom(room);
  }
  async function roomStart(uid) {
    const S = await L();
    const room = S.rooms[S.userRoom[uid]];
    if (!room || room.hostId !== uid) return;
    if (room.status !== 'waiting') return err(uid, 'room', 'started');
    if (room.members.length !== 2) return err(uid, 'room', 'need_two');
    for (const m of room.members) m.connected = await isOnline(m.id);
    if (!room.members.every((m) => m.ready && m.connected)) { await broadcastRoom(room); return err(uid, 'room', 'not_ready'); }
    room.status = 'playing';
    await createMatch({ kind: 'room', mode: room.mode, difficulty: room.difficulty, ids: room.members.map((m) => m.id), roomCode: room.code });
    await broadcastRoom(room);
  }

  // ---------- matchmaking ----------
  async function mmJoin(uid, { difficulty = 'auto', exclude } = {}) {
    const S = await L();
    if (await busy(uid)) return err(uid, 'mm', 'in_match');
    const bails = (S.abuse[uid] || []).filter((x) => Date.now() - x < 10 * 60000);
    if (bails.length >= 3) return err(uid, 'mm', 'cooldown');
    await leaveAll(uid);
    if (difficulty !== 'auto' && (!DIFF_BY_ID[difficulty] || config.disabledDifficulties.includes(difficulty))) difficulty = 'auto';
    const u = await Pl.byId(store, uid);
    S.queue[uid] = { id: uid, rating: u.rating, difficulty, joinedAt: Date.now(), exclude: exclude || null };
    send(uid, { t: 'mm.searching', difficulty, queueSize: Object.keys(S.queue).length });
  }
  async function mmCancel(uid) { const S = await L(); delete S.queue[uid]; send(uid, { t: 'mm.cancelled' }); }
  const autoDifficulty = (rating) => DIFFICULTIES[Math.max(1, Math.min(6, Math.floor((rating - 800) / 110)))].id;

  async function mmTick() {
    const S = await L();
    const now = Date.now();
    const entries = Object.values(S.queue).sort((a, b) => a.joinedAt - b.joinedAt);
    if (!entries.length) return;
    const taken = new Set();
    for (const a of entries) {
      if (taken.has(a.id)) continue;
      if (!(await isOnline(a.id))) { delete S.queue[a.id]; continue; }
      if (now - a.joinedAt > config.mmTimeoutMs) { delete S.queue[a.id]; send(a.id, { t: 'mm.timeout' }); continue; }
      const winA = 150 + 25 * ((now - a.joinedAt) / 1000);
      let best = null, bestScore = Infinity;
      for (const b of entries) {
        if (b.id === a.id || taken.has(b.id) || !S.queue[b.id] || !(await isOnline(b.id))) continue;
        if (a.exclude === b.id || b.exclude === a.id) continue;
        const diff = Math.abs(a.rating - b.rating);
        if (diff > Math.max(winA, 150 + 25 * ((now - b.joinedAt) / 1000))) continue;
        const diffOk = a.difficulty === 'auto' || b.difficulty === 'auto' || a.difficulty === b.difficulty;
        if (!diffOk && Math.min(now - a.joinedAt, now - b.joinedAt) <= 20000) continue;
        if (await blockedEither(a.id, b.id)) continue;
        const score = diff + (a.difficulty === b.difficulty ? 0 : 120);
        if (score < bestScore) { best = b; bestScore = score; }
      }
      if (!best) continue;
      taken.add(a.id); taken.add(best.id);
      delete S.queue[a.id]; delete S.queue[best.id];
      let difficulty = a.difficulty !== 'auto' ? a.difficulty : best.difficulty !== 'auto' ? best.difficulty : autoDifficulty((a.rating + best.rating) / 2);
      if (a.difficulty !== 'auto' && best.difficulty !== 'auto' && a.difficulty !== best.difficulty)
        difficulty = DIFF_BY_ID[a.difficulty].index < DIFF_BY_ID[best.difficulty].index ? a.difficulty : best.difficulty;
      await createMatch({ kind: 'quick', mode: 'classic', difficulty, ids: [a.id, best.id] });
    }
    if (now - S.lastMm > 3000) {
      S.lastMm = now;
      const size = Object.keys(S.queue).length;
      for (const e of Object.values(S.queue)) send(e.id, { t: 'mm.searching', difficulty: e.difficulty, elapsed: now - e.joinedAt, queueSize: size });
    }
  }

  // ---------- matches ----------
  function mkPlayer(info, puzzle, rules) {
    return { ...info, board: cloneBoard(puzzle.board), history: [], moves: 0, undosLeft: rules.undo, lastSeq: 0,
      moveLog: [], moveTimes: [], finishedAt: null, out: false, connected: true, disconnectedAt: null };
  }
  async function createMatch({ kind, mode, difficulty, ids, roomCode = null, bot = null, series = null, tourCode = null, round = null }) {
    const S = await L();
    const seed = randomInt(2 ** 31);
    const puzzle = generatePuzzle(seed, difficulty);
    const rules = rulesFor(mode === 'bo3' ? 'classic' : mode, puzzle);
    if (rules.timeLimit) rules.timeLimit = Math.min(rules.timeLimit, config.maxMatchMs);
    const now = Date.now();
    const match = {
      id: randomUUID(), kind, mode, difficulty, puzzle: { seed: puzzle.seed, board: puzzle.board, capacity: puzzle.capacity, colors: puzzle.colors, mystery: puzzle.mystery },
      rules, roomCode, tourCode, round, status: 'countdown', createdAt: now, startAt: now + config.countdownMs, endsAt: null,
      series: series || (mode === 'bo3' ? { id: randomUUID(), game: 1, wins: {}, history: [] } : null),
      rematch: [], chatAt: {}, result: null, endedAt: null, players: [],
    };
    for (const id of ids) { match.players.push(mkPlayer({ ...(await userBrief(id)), isBot: false }, puzzle, rules)); S.userMatch[id] = match.id; delete S.queue[id]; }
    if (bot) {
      const lv = BOT_LEVELS[bot] || BOT_LEVELS.normal;
      match.players.push({ ...mkPlayer({ id: 'bot:' + bot, username: lv.name, avatar: '🤖', level: 0, rating: lv.rating, tier: 'AI', isBot: true, botLevel: bot }, puzzle, rules),
        nextAt: match.startAt + lv.delay, plan: [] });
    }
    if (match.series) match.players.forEach((p) => { match.series.wins[p.id] ??= 0; });
    M[match.id] = match; matchJson[match.id] = null;
    S.activeMatches[match.id] = { status: 'countdown', players: ids, startAt: match.startAt };
    for (const p of match.players) send(p.id, { t: 'match.found', match: matchView(match, p.id) });
    return match;
  }
  function progressOf(p, match) {
    const done = completedIndices(p.board);
    return { playerId: p.id, completed: done.length, total: match.puzzle.colors.length, completedIdx: done,
      completedColors: done.map((i) => p.board[i][0]), percent: progressPercent(p.board), moves: p.moves, finished: !!p.finishedAt, out: p.out };
  }
  function matchView(match, viewerId) {
    const me = match.players.find((p) => p.id === viewerId);
    return {
      id: match.id, kind: match.kind, mode: match.mode, modeName: MODES[match.mode], difficulty: match.difficulty,
      difficultyName: DIFF_BY_ID[match.difficulty].name, status: match.status, startAt: match.startAt, endsAt: match.endsAt,
      rules: match.rules, capacity: match.puzzle.capacity, initial: match.puzzle.board, mystery: match.puzzle.mystery,
      roomCode: match.roomCode, series: match.series ? { game: match.series.game, wins: match.series.wins } : null,
      tournament: match.tourCode ? { code: match.tourCode, round: match.round } : null,
      players: match.players.map((p) => ({ id: p.id, username: p.username, avatar: p.avatar, level: p.level, rating: p.rating,
        tier: p.tier, country: p.country, isBot: p.isBot, connected: p.connected, progress: progressOf(p, match) })),
      me: me ? { board: me.board, moves: me.moves, undosLeft: me.undosLeft, lastSeq: me.lastSeq, canUndo: me.history.length > 0 } : null,
      result: match.result,
    };
  }
  function broadcastProgress(match, p) {
    const prog = progressOf(p, match);
    for (const o of match.players) send(o.id, { t: 'match.progress', matchId: match.id, progress: prog });
  }
  /** Loads the caller's match by id (from the message) without touching the lobby. */
  async function myMatch(uid, matchId) {
    if (!matchId) { const S = await L(); matchId = S.userMatch[uid]; }
    const m = await getMatch(matchId);
    return m && m.players.some((p) => p.id === uid) ? m : null;
  }

  async function setActive(match) { const S = await L(); if (S.activeMatches[match.id]) S.activeMatches[match.id].status = match.status; }
  async function startIfDue(match) {
    if (match.status !== 'countdown' || Date.now() < match.startAt) return;
    for (const p of match.players) if (!p.isBot && !(await isOnline(p.id))) return cancelMatch(match, 'player_missing');
    match.status = 'playing';
    if (match.rules.timeLimit) match.endsAt = match.startAt + match.rules.timeLimit;
  }

  async function applyMove(match, p, seq, from, to) {
    await startIfDue(match);
    const reply = (m) => send(p.id, { t: 'match.ack', matchId: match.id, seq, ...m });
    seq = Number(seq);
    if (!Number.isInteger(seq) || seq <= p.lastSeq) return reply({ ok: true, duplicate: true, moves: p.moves });
    if (match.status !== 'playing') return reply({ ok: false, reason: 'not_playing', board: p.board, moves: p.moves });
    if (p.finishedAt || p.out) return reply({ ok: false, reason: 'finished', board: p.board, moves: p.moves });
    from = Number(from); to = Number(to);
    if (!Number.isInteger(from) || !Number.isInteger(to)) return reply({ ok: false, reason: 'bad_move', board: p.board, moves: p.moves });
    const r = applyPour(p.board, from, to, match.puzzle.capacity);
    p.lastSeq = seq;
    if (!r) { if (!p.isBot) await flag(p.id, match.id, 'invalid_move', { from, to }); return reply({ ok: false, reason: 'illegal', board: p.board, moves: p.moves }); }
    p.history.push(p.board); if (p.history.length > HISTORY_KEEP) p.history.shift();
    p.board = r.board; p.moves++; p.moveLog.push([from, to]); p.moveTimes.push(Date.now());
    if (p.moveTimes.length > 16) p.moveTimes.shift();
    reply({ ok: true, moves: p.moves, amount: r.amount });
    if (!p.isBot && p.moveTimes.length >= 12 && !p.flaggedSpeed) {
      const ts = p.moveTimes.slice(-12), avg = (ts[11] - ts[0]) / 11;
      if (avg < 140) { p.flaggedSpeed = true; await flag(p.id, match.id, 'inhuman_speed', { avgMs: Math.round(avg) }); }
    }
    if (isSolved(p.board, match.puzzle.capacity)) { p.finishedAt = Date.now(); broadcastProgress(match, p); return finish(match, { winnerId: p.id, reason: 'completed' }); }
    if (match.rules.moveLimit && p.moves >= match.rules.moveLimit) {
      p.out = true; broadcastProgress(match, p);
      if (match.players.every((x) => x.out || x.finishedAt)) return finishByComparison(match, 'moves_exhausted');
      return;
    }
    broadcastProgress(match, p);
  }
  async function handleMove(uid, { matchId, seq, from, to }) {
    const match = await myMatch(uid, matchId);
    if (!match) return send(uid, { t: 'match.ack', seq, ok: false, reason: 'no_match' });
    await tickMatch(match);
    if (match.status !== 'playing' && match.status !== 'countdown') return send(uid, { t: 'match.ack', matchId: match.id, seq, ok: false, reason: 'finished', board: match.players.find((x) => x.id === uid).board });
    return applyMove(match, match.players.find((x) => x.id === uid), seq, from, to);
  }
  async function handleUndo(uid, { matchId, seq }) {
    const match = await myMatch(uid, matchId);
    if (!match) return;
    await startIfDue(match);
    const p = match.players.find((x) => x.id === uid);
    const reply = (m) => send(uid, { t: 'match.ack', matchId: match.id, seq, undo: true, ...m });
    seq = Number(seq);
    if (!Number.isInteger(seq) || seq <= p.lastSeq) return reply({ ok: true, duplicate: true });
    p.lastSeq = seq;
    if (match.status !== 'playing' || p.finishedAt || p.out || !p.history.length || p.undosLeft <= 0)
      return reply({ ok: false, reason: 'undo_unavailable', board: p.board, moves: p.moves, undosLeft: p.undosLeft });
    p.board = p.history.pop(); p.undosLeft--; p.moves++; p.moveLog.push(['undo']);
    reply({ ok: true, board: p.board, moves: p.moves, undosLeft: p.undosLeft });
    broadcastProgress(match, p);
  }
  /** Back to the starting bottles. The clock and the move count keep running, so it is never an advantage. */
  async function handleRestart(uid, { matchId, seq }) {
    const match = await myMatch(uid, matchId);
    if (!match) return;
    await startIfDue(match);
    const p = match.players.find((x) => x.id === uid);
    const reply = (m) => send(uid, { t: 'match.ack', matchId: match.id, seq, undo: true, ...m });
    seq = Number(seq);
    if (!Number.isInteger(seq) || seq <= p.lastSeq) return reply({ ok: true, duplicate: true, board: p.board, moves: p.moves, undosLeft: p.undosLeft });
    p.lastSeq = seq;
    if (match.status !== 'playing' || p.finishedAt || p.out) return reply({ ok: false, reason: 'restart_unavailable', board: p.board, moves: p.moves, undosLeft: p.undosLeft });
    p.board = cloneBoard(match.puzzle.board); p.history = []; p.moveLog.push(['restart']);
    reply({ ok: true, restart: true, board: p.board, moves: p.moves, undosLeft: p.undosLeft });
    broadcastProgress(match, p);
  }
  async function handleChat(uid, { matchId, msgId }) {
    const match = await myMatch(uid, matchId);
    if (!match) return;
    const i = Number(msgId);
    if (!QUICK_CHAT[i] || Date.now() - (match.chatAt[uid] || 0) < 1500) return;
    match.chatAt[uid] = Date.now();
    for (const o of match.players) {
      if (o.isBot || (o.id !== uid && await blockedEither(o.id, uid))) continue;
      send(o.id, { t: 'match.chat', from: uid, text: QUICK_CHAT[i], msgId: i });
    }
  }
  async function handleForfeit(uid, { matchId }) {
    const match = await myMatch(uid, matchId);
    if (!match) return;
    if (match.status === 'countdown') return cancelMatch(match, 'left_countdown', uid);
    if (match.status !== 'playing') return;
    return finish(match, { winnerId: match.players.find((p) => p.id !== uid).id, reason: 'forfeit', loserFlag: { id: uid, status: 'forfeit' } });
  }
  async function cancelMatch(match, reason, byId) {
    if (['finished', 'draw', 'cancelled'].includes(match.status)) return;
    const S = await L();
    if (byId) S.abuse[byId] = [...(S.abuse[byId] || []).filter((x) => Date.now() - x < 10 * 60000), Date.now()];
    match.status = 'cancelled'; match.endedAt = Date.now();
    match.result = { reason, winnerId: null, draw: true, players: {} };
    for (const p of match.players) { if (S.userMatch[p.id] === match.id) delete S.userMatch[p.id]; send(p.id, { t: 'match.end', matchId: match.id, result: match.result }); }
    delete S.activeMatches[match.id];
    await reopenRoom(match);
  }
  function finishByComparison(match, reason) {
    const [a, b] = match.players;
    const key = (p) => [p.finishedAt ? 1 : 0, completedIndices(p.board).length, progressPercent(p.board), -p.moves];
    const ka = key(a), kb = key(b);
    for (let i = 0; i < ka.length; i++) {
      if (ka[i] > kb[i]) return finish(match, { winnerId: a.id, reason });
      if (kb[i] > ka[i]) return finish(match, { winnerId: b.id, reason });
    }
    return finish(match, { winnerId: null, reason, draw: true });
  }

  /** The single place a match result is decided. Idempotent: only the first call wins. */
  async function finish(match, { winnerId, reason, draw = false, loserFlag = null }) {
    if (match.status !== 'playing' && match.status !== 'countdown') return;
    const S = await L();
    match.status = draw ? 'draw' : 'finished';
    const end = Date.now();
    const rated = ['quick', 'room', 'tournament'].includes(match.kind) && !match.players.some((p) => p.isBot);
    const humans = match.players.filter((p) => !p.isBot);
    let pairCapped = false;
    if (rated && humans.length === 2) {
      const rows = await store.query(`${P}history`, { where: [['playerId', '==', humans[0].id], ['opponentId', '==', humans[1].id]] });
      const n = rows.filter((r) => r.playedAt > end - 86400000).length;
      pairCapped = n >= 5;
      if (n === 5) await flag(humans[0].id, match.id, 'pair_farming', { opponent: humans[1].id });
    }
    const seriesDone = match.series ? decideSeries(match, winnerId) : true;
    const result = { reason, winnerId, draw, rated: rated && !pairCapped && seriesDone, players: {}, seriesOver: seriesDone };
    const [a, b] = match.players;
    const deltas = {};
    if (result.rated) {
      const sw = match.series ? match.series.winner : winnerId;
      const sa = sw === a.id ? 1 : sw === b.id ? 0 : 0.5;
      deltas[a.id] = Pl.eloDelta(a.rating, b.rating, sa, match.difficulty);
      deltas[b.id] = Pl.eloDelta(b.rating, a.rating, 1 - sa, match.difficulty);
      if (loserFlag?.status === 'disconnected') deltas[loserFlag.id] -= 8;
    }
    const wk = Pl.weekKey(end), mk = Pl.monthKey(end);
    for (const p of match.players) {
      const opp = match.players.find((x) => x !== p);
      const timeMs = p.finishedAt ? p.finishedAt - match.startAt : null;
      const status = loserFlag?.id === p.id ? loserFlag.status : p.finishedAt ? 'completed' : 'incomplete';
      const res = draw ? 'draw' : p.id === winnerId ? 'win' : 'loss';
      const delta = deltas[p.id] || 0;
      const done = completedIndices(p.board).length;
      result.players[p.id] = { result: res, timeMs, moves: p.moves, completed: done, total: match.puzzle.colors.length, status,
        ratingChange: delta, ratingBefore: p.rating, ratingAfter: p.rating + delta };
      if (p.isBot) continue;
      t.set(`${P}history/${p.id}_${match.id}`, { playerId: p.id, matchId: match.id, opponentId: opp.isBot ? null : opp.id, opponentName: opp.username,
        result: res, ratingChange: delta, difficulty: match.difficulty, mode: match.mode, timeMs, moves: p.moves, status, playedAt: end });
      const u = await t.get(Pl.U(p.id));
      if (!u) continue;
      const s = (u.stats = { ...Pl.STATS0, ...(u.stats || {}) });
      s.totalMatches++;
      if (res === 'win') { s.wins++; s.winStreak++; s.bestStreak = Math.max(s.bestStreak, s.winStreak); } else s.winStreak = 0;
      if (res === 'loss') s.losses++;
      if (draw) s.draws++;
      if (status === 'disconnected') s.disconnects++;
      if (timeMs != null) Pl.applySolve(u, timeMs, match.difficulty);
      if (res === 'win' && timeMs != null) { u.bestWin = u.bestWin || {}; if (!u.bestWin[match.difficulty] || timeMs < u.bestWin[match.difficulty]) u.bestWin[match.difficulty] = timeMs; }
      if (u.weekKey !== wk) { u.weekKey = wk; u.weekWins = 0; u.weekPts = 0; }
      if (u.monthKey !== mk) { u.monthKey = mk; u.monthWins = 0; u.monthPts = 0; }
      const pts = res === 'win' ? 3 : draw ? 1 : 0;
      u.weekWins += res === 'win' ? 1 : 0; u.weekPts += pts; u.monthWins += res === 'win' ? 1 : 0; u.monthPts += pts;
      if (delta) u.rating = Math.max(100, u.rating + delta);
      const xp = Pl.applyXp(u, res === 'win' ? 40 : draw ? 20 : 15);
      t.set(Pl.U(p.id), u);
      result.players[p.id].level = xp.level; result.players[p.id].leveledUp = xp.leveledUp;
    }
    match.result = result;
    if (match.series) result.series = { game: match.series.game, wins: match.series.wins, winner: match.series.winner || null };
    for (const p of match.players) send(p.id, { t: 'match.end', matchId: match.id, result, opponentBoard: match.players.find((x) => x !== p).board });
    match.endedAt = end;
    for (const p of match.players) { p.history = []; p.moveTimes = []; p.plan = []; }
    if (S.activeMatches[match.id]) S.activeMatches[match.id] = { ...S.activeMatches[match.id], status: match.status, endedAt: end };
    if (match.tourCode) return tourMatchDone(match, winnerId || match.players[0].id);
    if (match.series && !seriesDone) { S.timers.push({ at: end + 5000, kind: 'series', matchId: match.id }); return; }
    await reopenRoom(match);
  }
  function decideSeries(match, winnerId) {
    const s = match.series;
    if (winnerId) s.wins[winnerId] = (s.wins[winnerId] || 0) + 1;
    s.history.push(winnerId);
    const leader = Object.entries(s.wins).find(([, w]) => w >= 2);
    if (leader) { s.winner = leader[0]; return true; }
    if (s.game >= 5) { const [a, b] = match.players; s.winner = (s.wins[a.id] || 0) >= (s.wins[b.id] || 0) ? a.id : b.id; return true; }
    return false;
  }
  async function nextSeriesGame(prev) {
    const S = await L();
    const ids = prev.players.filter((p) => !p.isBot).map((p) => p.id);
    for (const id of ids) if (!(await isOnline(id))) {
      for (const x of ids) { send(x, { t: 'toast', text: 'Series stopped: a player left.' }); if (S.userMatch[x] === prev.id) delete S.userMatch[x]; }
      return reopenRoom(prev);
    }
    const bot = prev.players.find((p) => p.isBot)?.botLevel || null;
    await createMatch({ kind: prev.kind, mode: 'bo3', difficulty: prev.difficulty, ids, roomCode: prev.roomCode, bot, series: { ...prev.series, game: prev.series.game + 1 } });
  }
  async function reopenRoom(match) {
    const S = await L();
    const room = match.roomCode && S.rooms[match.roomCode];
    if (!room) return;
    room.status = 'waiting'; room.touchedAt = Date.now();
    for (const m of room.members) if (m.id !== room.hostId) m.ready = false;
    await broadcastRoom(room);
  }
  async function handleRematch(uid, { matchId }) {
    const S = await L();
    const match = await getMatch(matchId);
    if (!match || !match.endedAt || !match.players.some((p) => p.id === uid)) return;
    if (match.roomCode && S.rooms[match.roomCode]) return send(uid, { t: 'toast', text: 'Back to the room lobby — the host can start again.' });
    if (await busy(uid)) return;
    const bot = match.players.find((p) => p.isBot);
    if (bot) return void (await createMatch({ kind: 'bot', mode: match.mode, difficulty: match.difficulty, ids: [uid], bot: bot.botLevel }));
    const other = match.players.find((p) => p.id !== uid);
    if (await blockedEither(uid, other.id)) return;
    if (!match.rematch.includes(uid)) match.rematch.push(uid);
    if (match.rematch.includes(other.id)) {
      if ((await busy(other.id)) || !(await isOnline(other.id))) return send(uid, { t: 'toast', text: 'Opponent is no longer available.' });
      match.rematch = [];
      await createMatch({ kind: match.kind === 'tournament' ? 'quick' : match.kind, mode: match.mode, difficulty: match.difficulty, ids: match.players.map((p) => p.id) });
    } else {
      send(other.id, { t: 'match.rematch_request', matchId, from: uid });
      send(uid, { t: 'toast', text: 'Rematch request sent.' });
    }
  }

  // ---------- bots (advanced on the human's heartbeat, on a fixed schedule) ----------
  async function botMatch(uid, { difficulty = 'normal', botLevel = 'normal', mode = 'classic' } = {}) {
    if (await busy(uid)) return err(uid, 'bot', 'in_match');
    await leaveAll(uid);
    if (!DIFF_BY_ID[difficulty]) difficulty = 'normal';
    if (!BOT_LEVELS[botLevel]) botLevel = 'normal';
    if (!MODES[mode]) mode = 'classic';
    await createMatch({ kind: 'bot', mode, difficulty, ids: [uid], bot: botLevel });
  }
  async function stepBots(match) {
    const bot = match.players.find((p) => p.isBot);
    if (!bot || match.status !== 'playing') return;
    const lv = BOT_LEVELS[bot.botLevel];
    let guard = 0;
    while (match.status === 'playing' && !bot.finishedAt && !bot.out && bot.nextAt <= Date.now() && guard++ < 6) {
      let mv = null;
      if (Math.random() < lv.mistake) {
        const legal = [];
        bot.board.forEach((_, f) => bot.board.forEach((__, to) => { if (pourAmount(bot.board, f, to)) legal.push([f, to]); }));
        if (legal.length) { mv = legal[Math.floor(Math.random() * legal.length)]; bot.plan = []; }
      }
      if (!mv) {
        if (!bot.plan?.length) { const s = solve(bot.board, { maxNodes: 150000 }); bot.plan = s ? compactSolution(bot.board, s) : []; }
        mv = bot.plan.shift();
      }
      if (!mv) return;
      await applyMove(match, bot, bot.lastSeq + 1, mv[0], mv[1]);
      bot.nextAt += lv.delay * (0.6 + Math.random() * 0.8);
    }
  }

  /** Per-match housekeeping: countdown, bots, disconnect grace, time limit. */
  async function tickMatch(match) {
    if (!match || match.endedAt) return;
    const before = match.status;
    await tickMatchInner(match);
    if (match.status !== before && !match.endedAt) await setActive(match);
  }
  async function tickMatchInner(match) {
    const now = Date.now();
    await startIfDue(match);
    if (match.status !== 'playing') return;
    await stepBots(match);
    if (match.status === 'playing') {
      for (const p of match.players) {
        if (p.isBot) continue;
        const on = await isOnline(p.id);
        if (!on && p.connected) {
          p.connected = false; p.disconnectedAt = (await presenceOf(p.id)) + config.presenceMs || now;
          for (const o of match.players) if (o.id !== p.id) send(o.id, { t: 'match.opponent_status', connected: false, graceUntil: p.disconnectedAt + config.graceMs });
        } else if (on && !p.connected) {
          p.connected = true; p.disconnectedAt = null;
          for (const o of match.players) if (o.id !== p.id) send(o.id, { t: 'match.opponent_status', connected: true });
        }
      }
      const gone = match.players.filter((p) => !p.isBot && !p.connected && now - p.disconnectedAt > config.graceMs);
      const humans = match.players.filter((p) => !p.isBot).length;
      if (gone.length && gone.length === humans && humans === 2) await finish(match, { winnerId: null, reason: 'both_disconnected', draw: true });
      else if (gone.length === 1 && humans === 2) await finish(match, { winnerId: match.players.find((p) => p !== gone[0]).id, reason: 'disconnect', loserFlag: { id: gone[0].id, status: 'disconnected' } });
      else if (gone.length === 1 && humans === 1) await finish(match, { winnerId: match.players.find((p) => p.isBot).id, reason: 'disconnect', loserFlag: { id: gone[0].id, status: 'disconnected' } });
      else if (match.endsAt && now >= match.endsAt) await finishByComparison(match, 'time_up');
    }
  }

  // ---------- tournaments ----------
  async function tourView(tr) {
    const players = [];
    for (const id of tr.players) players.push(await userBrief(id));
    return { code: tr.code, hostId: tr.hostId, status: tr.status, difficulty: tr.difficulty, round: tr.round, championId: tr.championId || null, players, bracket: tr.bracket };
  }
  async function sendTour(tr) { if (!tr) return; const v = await tourView(tr); for (const id of tr.players) send(id, { t: 'tour.state', tour: v }); }
  async function tourCreate(uid, { difficulty = 'normal' } = {}) {
    if (await busy(uid)) return;
    await leaveAll(uid); await tourLeave(uid);
    const S = await L();
    if (!DIFF_BY_ID[difficulty]) difficulty = 'normal';
    const tr = { code: newCode(S), hostId: uid, difficulty, status: 'waiting', round: 0, players: [uid], bracket: [], createdAt: Date.now() };
    S.tournaments[tr.code] = tr; S.userTour[uid] = tr.code;
    await sendTour(tr);
  }
  async function tourJoin(uid, code) {
    const S = await L();
    const tr = S.tournaments[String(code || '').toUpperCase()];
    if (!tr) return err(uid, 'tour', 'not_found');
    if (tr.players.includes(uid)) return sendTour(tr);
    if (tr.status !== 'waiting') return err(uid, 'tour', 'started');
    if (tr.players.length >= 4) return err(uid, 'tour', 'full');
    await leaveAll(uid); await tourLeave(uid);
    tr.players.push(uid); S.userTour[uid] = tr.code;
    await sendTour(tr);
  }
  async function tourLeave(uid) {
    const S = await L();
    const tr = S.tournaments[S.userTour[uid]];
    if (!tr || tr.status !== 'waiting') return;
    delete S.userTour[uid];
    if (tr.hostId === uid) { for (const id of tr.players) { delete S.userTour[id]; send(id, { t: 'tour.closed' }); } delete S.tournaments[tr.code]; return; }
    tr.players = tr.players.filter((x) => x !== uid);
    send(uid, { t: 'tour.closed' });
    await sendTour(tr);
  }
  async function tourStart(uid) {
    const S = await L();
    const tr = S.tournaments[S.userTour[uid]];
    if (!tr || tr.hostId !== uid || tr.status !== 'waiting') return;
    if (tr.players.length !== 4) return err(uid, 'tour', 'need_four');
    for (const id of tr.players) if (!(await isOnline(id))) return err(uid, 'tour', 'not_ready');
    const order = [...tr.players].sort(() => Math.random() - 0.5);
    tr.status = 'semis'; tr.round = 1;
    tr.bracket = [{ round: 1, a: order[0], b: order[1], winner: null, matchId: null }, { round: 1, a: order[2], b: order[3], winner: null, matchId: null }];
    for (const slot of tr.bracket) slot.matchId = (await createMatch({ kind: 'tournament', mode: 'classic', difficulty: tr.difficulty, ids: [slot.a, slot.b], tourCode: tr.code, round: 'Semi-final' })).id;
    await sendTour(tr);
  }
  async function tourMatchDone(match, winnerId) {
    const S = await L();
    const tr = S.tournaments[match.tourCode];
    if (!tr) return;
    const slot = tr.bracket.find((s) => s.matchId === match.id);
    if (slot) slot.winner = winnerId;
    if (tr.status === 'semis' && tr.bracket.filter((s) => s.round === 1).every((s) => s.winner)) {
      tr.status = 'final'; tr.round = 2;
      tr.bracket.push({ round: 2, a: tr.bracket[0].winner, b: tr.bracket[1].winner, winner: null, matchId: null });
      S.timers.push({ at: Date.now() + 6000, kind: 'tourFinal', code: tr.code });
    } else if (tr.status === 'final' && slot?.round === 2) { tr.status = 'finished'; tr.championId = winnerId; tr.finishedAt = Date.now(); }
    await sendTour(tr);
  }
  async function inviteFriend(uid, friendId) {
    const S = await L();
    const room = S.rooms[S.userRoom[uid]], tr = S.tournaments[S.userTour[uid]];
    if (!room && !tr) return err(uid, 'invite', 'no_room');
    if (!(await friendsOf(uid)).includes(friendId)) return err(uid, 'invite', 'not_friend');
    if (!(await isOnline(friendId))) return err(uid, 'invite', 'offline');
    send(friendId, { t: 'invite', from: await userBrief(uid), code: room ? room.code : tr.code, kind: room ? 'room' : 'tour' });
    send(uid, { t: 'toast', text: 'Invitation sent.' });
  }

  // ---------- heartbeat housekeeping ----------
  async function tick(uid) {
    const S = await L();
    const now = Date.now();
    // the caller's own match
    if (S.userMatch[uid]) await tickMatch(await getMatch(S.userMatch[uid]));
    // due timers
    const due = S.timers.filter((x) => x.at <= now);
    if (due.length) {
      S.timers = S.timers.filter((x) => x.at > now);
      for (const tm of due) {
        if (tm.kind === 'series') { const m = await getMatch(tm.matchId); if (m) await nextSeriesGame(m); }
        if (tm.kind === 'tourFinal') {
          const tr = S.tournaments[tm.code]; const fin = tr?.bracket.find((s) => s.round === 2);
          if (fin && !fin.matchId) { fin.matchId = (await createMatch({ kind: 'tournament', mode: 'classic', difficulty: tr.difficulty, ids: [fin.a, fin.b], tourCode: tr.code, round: 'Final' })).id; await sendTour(tr); }
        }
      }
    }
    // the caller's room: presence of members, expiry
    const room = S.rooms[S.userRoom[uid]];
    if (room && room.status === 'waiting') {
      let changed = false;
      for (const m of [...room.members]) {
        const on = await isOnline(m.id);
        if (on !== m.connected) { m.connected = on; if (!on) { m.disconnectedAt = Date.now(); if (m.id !== room.hostId) m.ready = false; } changed = true; }
        if (!on && m.id !== room.hostId && now - (m.disconnectedAt || now) > config.graceMs) { room.members = room.members.filter((x) => x !== m); delete S.userRoom[m.id]; changed = true; }
      }
      if (changed) await broadcastRoom(room);
    }
    // global sweeps (cheap: only lobby data + a few presence reads)
    for (const r of Object.values(S.rooms)) {
      if (r.status !== 'waiting') continue;
      if (now - r.touchedAt > config.roomExpiryMs) { await closeRoom(r, 'expired'); continue; }
      if (r.hostId !== uid && !(await isOnline(r.hostId)) && now - (await presenceOf(r.hostId)) > config.graceMs + config.presenceMs) await closeRoom(r, 'host_disconnected');
    }
    for (const tr of Object.values(S.tournaments)) {
      const stale = (tr.status === 'waiting' && now - tr.createdAt > config.roomExpiryMs * 2) || (tr.status === 'finished' && now - tr.finishedAt > 10 * 60000);
      if (stale) { for (const id of tr.players) { delete S.userTour[id]; send(id, { t: 'tour.closed' }); } delete S.tournaments[tr.code]; }
    }
    // retire finished matches from the index; resolve abandoned ones (both players gone)
    let swept = 0;
    for (const [id, a] of Object.entries(S.activeMatches)) {
      if (a.endedAt && now - a.endedAt > 5 * 60000) {
        for (const pid of a.players) if (S.userMatch[pid] === id) delete S.userMatch[pid];
        delete S.activeMatches[id];
      } else if (!a.endedAt && swept < 1 && now - a.startAt > 20000 && !a.players.includes(uid)) {
        let anyOnline = false;
        for (const pid of a.players) if (await isOnline(pid)) anyOnline = true;
        if (!anyOnline) { swept++; await tickMatch(await getMatch(id)); }
      }
    }
    await mmTick();
  }

  // ---------- message router ----------
  async function onMessage(uid, msg) {
    if (!msg || typeof msg.t !== 'string') return;
    switch (msg.t) {
      case 'room.create': return roomCreate(uid, msg);
      case 'room.join': return roomJoin(uid, msg.code);
      case 'room.leave': return roomLeave(uid);
      case 'room.kick': return roomKick(uid);
      case 'room.ready': return roomReady(uid, msg.ready);
      case 'room.settings': return roomSettings(uid, msg);
      case 'room.start': return roomStart(uid);
      case 'mm.join': return mmJoin(uid, msg);
      case 'mm.cancel': return mmCancel(uid);
      case 'bot.start': return botMatch(uid, msg);
      case 'match.move': return handleMove(uid, msg);
      case 'match.undo': return handleUndo(uid, msg);
      case 'match.restart': return handleRestart(uid, msg);
      case 'match.chat': return handleChat(uid, msg);
      case 'match.forfeit': return handleForfeit(uid, msg);
      case 'match.rematch': return handleRematch(uid, msg);
      case 'match.sync': { const m = await myMatch(uid, msg.matchId); if (m) send(uid, { t: 'match.state', match: matchView(m, uid) }); return; }
      case 'match.leave': { const S = await L(); const a = S.activeMatches[S.userMatch[uid]]; if (!a || a.endedAt) delete S.userMatch[uid]; return; }
      case 'tour.create': return tourCreate(uid, msg);
      case 'tour.join': return tourJoin(uid, msg.code);
      case 'tour.leave': return tourLeave(uid);
      case 'tour.start': return tourStart(uid);
      case 'friend.invite': return inviteFriend(uid, msg.friendId);
      default: return;
    }
  }
  /** Match messages only lock the match document; everything else uses the lobby. */
  const isMatchOnly = (msg) => ['match.move', 'match.undo', 'match.restart', 'match.chat'].includes(msg?.t) && msg.matchId;

  // ---------- admin ----------
  async function adminSnapshot() {
    const S = await L();
    const queue = [];
    for (const e of Object.values(S.queue)) queue.push({ ...e, username: (await userBrief(e.id)).username });
    const rooms = [];
    for (const r of Object.values(S.rooms)) rooms.push(await roomView(r));
    const tournaments = [];
    for (const tr of Object.values(S.tournaments)) tournaments.push(await tourView(tr));
    const matches = [];
    for (const [id, a] of Object.entries(S.activeMatches)) {
      if (a.endedAt) continue;
      const m = await getMatch(id);
      if (!m) continue;
      matches.push({ id, kind: m.kind, mode: m.mode, difficulty: m.difficulty, status: m.status, startedAt: m.startAt,
        players: m.players.map((p) => ({ id: p.id, username: p.username, moves: p.moves, completed: completedIndices(p.board).length, total: m.puzzle.colors.length, connected: p.connected })) });
    }
    const online = (await store.query(`${P}presence`, { where: [['at', '>', Date.now() - config.presenceMs]] })).length;
    return { uptimeMs: null, online, queue, rooms, tournaments, config, matches };
  }
  async function kickUser(uid, reason) {
    const S = await L();
    const m = await getMatch(S.userMatch[uid]);
    if (m && !m.endedAt) await handleForfeit(uid, { matchId: m.id });
    await leaveAll(uid);
    send(uid, { t: 'banned', reason });
  }

  return { outbox, commit, beat, tick, onMessage, isMatchOnly, adminSnapshot, kickUser, send, lobby: L, get config() { return config; } };
}

/** Room availability lookup used by the Join screen (read-only). */
export async function roomLookup(store, code) {
  code = String(code || '').toUpperCase().trim();
  if (!/^[A-Z0-9]{6}$/.test(code)) return { ok: false, error: 'invalid' };
  const S = await readLobby(store);
  const room = S.rooms[code];
  if (!room) return { ok: false, error: 'not_found' };
  const host = await Pl.byId(store, room.hostId);
  const cfg = await loadConfig(store);
  const hostAt = (await store.get(presencePath(room.hostId)))?.at || 0;
  return { ok: true, code, status: room.status === 'playing' ? 'started' : room.members.length >= 2 ? 'full' : 'waiting',
    host: host ? { id: host.id, username: host.username, avatar: host.avatar, level: host.level, rating: host.rating, tier: Pl.tierFor(host.rating) } : null,
    hostConnected: Date.now() - hostAt < cfg.presenceMs, difficulty: room.difficulty, mode: room.mode };
}
