// Real-time hub on a stateless platform. All live state (rooms, queue, matches, tournaments,
// presence, timers) is one JSON document locked per request (pg_advisory_xact_lock), so every
// action is processed strictly one at a time — first valid finisher wins, deterministically.
// Outgoing messages become rows in `events`, which clients poll.
import { randomUUID, randomInt } from 'node:crypto';
import {
  generatePuzzle, applyPour, isSolved, completedIndices, progressPercent, cloneBoard,
  rulesFor, solve, compactSolution, pourAmount, DIFF_BY_ID, DIFFICULTIES, MODES,
} from '../shared/engine.js';
import * as P from './players.js';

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
  disabledDifficulties: [], presenceMs: 9000, maxMatchMs: 15 * 60000,
};
const HISTORY_KEEP = 8;

function emptyState() {
  return { rooms: {}, userRoom: {}, queue: {}, matches: {}, userMatch: {}, tournaments: {}, userTour: {}, abuse: {}, presence: {}, timers: [], config: {}, lastMm: 0 };
}

/** Runs fn(hub) inside one locked transaction; returns { result, cursorBefore }. */
export async function withHub(db, fn, { lockless = false } = {}) {
  return db.tx(async (t) => {
    await t.run('SELECT pg_advisory_xact_lock(7)');
    const row = await t.one('SELECT data FROM live_state WHERE id = 1');
    const state = { ...emptyState(), ...(row?.data || {}) };
    const hub = makeHub(t, state);
    const result = await fn(hub);
    await hub.tick();
    await t.run('UPDATE live_state SET data = ?, ticked_at = ? WHERE id = 1', JSON.stringify(state), Date.now());
    if (hub.outbox.length) {
      const now = Date.now();
      // batch insert events
      const vals = hub.outbox.map(() => '(?, ?, ?)').join(', ');
      await t.q(`INSERT INTO events (user_id, payload, created_at) VALUES ${vals}`, hub.outbox.flatMap(([u, m]) => [u, JSON.stringify(m), now]));
    }
    return result;
  });
}

/** Read-only snapshot of the live document (no lock; may be a few ms stale). */
export async function readState(db) {
  const row = await db.one('SELECT data FROM live_state WHERE id = 1');
  return { ...emptyState(), ...(row?.data || {}) };
}
export const configOf = (state) => ({ ...DEFAULT_CONFIG, ...(state.config || {}) });

function makeHub(db, S) {
  const config = configOf(S);
  const outbox = [];
  const send = (uid, msg) => { if (uid && !String(uid).startsWith('bot:')) outbox.push([uid, msg]); };
  const isOnline = (uid) => !!S.presence[uid] && Date.now() - S.presence[uid] < config.presenceMs;
  const blockedEither = async (a, b) => !!(await db.one(
    'SELECT 1 AS x FROM blocks WHERE (user_id = ? AND blocked_id = ?) OR (user_id = ? AND blocked_id = ?)', a, b, b, a));
  const friendsOf = async (uid) => (await db.all(
    `SELECT CASE WHEN user_id = ? THEN friend_id ELSE user_id END AS fid FROM friendships
     WHERE (user_id = ? OR friend_id = ?) AND status = 'accepted'`, uid, uid, uid)).map((r) => r.fid);
  const flag = (playerId, matchId, kind, detail) => db.run(
    'INSERT INTO suspicious (player_id, match_id, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)', playerId, matchId, kind, JSON.stringify(detail), Date.now());
  const brief = (u) => !u ? { id: null, username: 'Unknown player', avatar: '❔', level: 0, rating: 1000, tier: 'Bronze', country: null } : ({ id: u.id, username: u.username, avatar: u.avatar, level: u.level, rating: u.rating, tier: P.tierFor(u.rating), country: u.show_country ? u.country : null });
  const err = (uid, scope, code) => { send(uid, { t: 'error', scope, code }); return null; };

  // ---------- presence ----------
  async function poll(uid) {
    const was = isOnline(uid);
    S.presence[uid] = Date.now();
    if (!was) await connect(uid);
  }
  async function connect(uid) {
    for (const f of await friendsOf(uid)) send(f, { t: 'presence', userId: uid, online: true });
    const room = S.rooms[S.userRoom[uid]];
    if (room) { const m = room.members.find((x) => x.id === uid); if (m) m.connected = true; await broadcastRoom(room); }
    const match = S.matches[S.userMatch[uid]];
    if (match) {
      const p = match.players.find((x) => x.id === uid);
      if (p && !p.connected) { p.connected = true; p.disconnectedAt = null; for (const o of match.players) if (o.id !== uid) send(o.id, { t: 'match.opponent_status', connected: true }); }
      send(uid, { t: 'match.state', match: matchView(match, uid) });
    }
    const tour = S.tournaments[S.userTour[uid]];
    if (tour) await sendTour(tour);
  }
  async function disconnect(uid) {
    delete S.presence[uid];
    delete S.queue[uid];
    for (const f of await friendsOf(uid)) send(f, { t: 'presence', userId: uid, online: false });
    const room = S.rooms[S.userRoom[uid]];
    if (room) { const m = room.members.find((x) => x.id === uid); if (m) { m.connected = false; m.disconnectedAt = Date.now(); m.ready = m.id === room.hostId; } await broadcastRoom(room); }
    const match = S.matches[S.userMatch[uid]];
    if (match && (match.status === 'playing' || match.status === 'countdown')) {
      const p = match.players.find((x) => x.id === uid);
      if (p && p.connected) {
        p.connected = false; p.disconnectedAt = Date.now();
        for (const o of match.players) if (o.id !== uid) send(o.id, { t: 'match.opponent_status', connected: false, graceUntil: Date.now() + config.graceMs });
      }
    }
  }

  // ---------- rooms ----------
  function newCode() {
    for (;;) {
      let c = '';
      for (let i = 0; i < 6; i++) c += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
      if (!S.rooms[c] && !S.tournaments[c]) return c;
    }
  }
  async function roomView(room) {
    const members = [];
    for (const m of room.members) members.push({ ...brief(await P.byId(db, m.id)), role: m.id === room.hostId ? 'host' : 'guest', ready: m.ready, connected: m.connected });
    return { code: room.code, status: room.status, difficulty: room.difficulty, mode: room.mode, hostId: room.hostId, createdAt: room.createdAt,
      expiresAt: room.touchedAt + config.roomExpiryMs, members };
  }
  async function broadcastRoom(room) { const v = await roomView(room); for (const m of room.members) send(m.id, { t: 'room.state', room: v }); }
  function closeRoom(room, reason) {
    for (const m of room.members) { delete S.userRoom[m.id]; send(m.id, { t: 'room.closed', reason }); }
    delete S.rooms[room.code];
  }
  async function leaveAll(uid) { delete S.queue[uid]; if (S.userRoom[uid]) await roomLeave(uid); }
  const busy = (uid) => { const m = S.matches[S.userMatch[uid]]; return !!m && ['countdown', 'playing'].includes(m.status); };

  async function roomCreate(uid, { difficulty = 'normal', mode = 'classic' } = {}) {
    if (busy(uid)) return err(uid, 'room', 'in_match');
    await leaveAll(uid);
    if (!DIFF_BY_ID[difficulty] || config.disabledDifficulties.includes(difficulty)) difficulty = 'normal';
    if (!MODES[mode]) mode = 'classic';
    const room = { code: newCode(), hostId: uid, difficulty, mode, status: 'waiting', createdAt: Date.now(), touchedAt: Date.now(),
      members: [{ id: uid, ready: true, connected: true }], kicked: [] };
    S.rooms[room.code] = room; S.userRoom[uid] = room.code;
    await broadcastRoom(room);
  }
  async function roomJoin(uid, code) {
    code = String(code || '').toUpperCase().trim();
    if (!/^[A-Z0-9]{6}$/.test(code)) return err(uid, 'room', 'invalid');
    const room = S.rooms[code];
    if (!room) return err(uid, 'room', 'not_found');
    if (room.members.some((m) => m.id === uid)) return broadcastRoom(room);
    if (busy(uid)) return err(uid, 'room', 'in_match');
    if (room.status === 'playing') return err(uid, 'room', 'started');
    if (room.members.length >= 2) return err(uid, 'room', 'full');
    if (room.kicked.includes(uid)) return err(uid, 'room', 'kicked');
    if (await blockedEither(uid, room.hostId)) return err(uid, 'room', 'not_found');
    if (!room.members.find((m) => m.id === room.hostId)?.connected) return err(uid, 'room', 'host_disconnected');
    await leaveAll(uid);
    room.members.push({ id: uid, ready: false, connected: true });
    room.touchedAt = Date.now(); S.userRoom[uid] = code;
    await broadcastRoom(room);
  }
  async function roomLeave(uid) {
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
    const room = S.rooms[S.userRoom[uid]];
    if (!room || room.hostId !== uid || room.status !== 'waiting') return;
    if (difficulty && DIFF_BY_ID[difficulty] && !config.disabledDifficulties.includes(difficulty)) room.difficulty = difficulty;
    if (mode && MODES[mode]) room.mode = mode;
    for (const m of room.members) if (m.id !== room.hostId) m.ready = false;
    room.touchedAt = Date.now();
    await broadcastRoom(room);
  }
  async function roomReady(uid, ready) {
    const room = S.rooms[S.userRoom[uid]];
    if (!room || room.status !== 'waiting') return;
    const m = room.members.find((x) => x.id === uid);
    if (m && uid !== room.hostId) m.ready = !!ready;
    room.touchedAt = Date.now();
    await broadcastRoom(room);
  }
  async function roomStart(uid) {
    const room = S.rooms[S.userRoom[uid]];
    if (!room || room.hostId !== uid) return;
    if (room.status !== 'waiting') return err(uid, 'room', 'started');
    if (room.members.length !== 2) return err(uid, 'room', 'need_two');
    if (!room.members.every((m) => m.ready && m.connected)) return err(uid, 'room', 'not_ready');
    room.status = 'playing';
    await createMatch({ kind: 'room', mode: room.mode, difficulty: room.difficulty, ids: room.members.map((m) => m.id), roomCode: room.code });
    await broadcastRoom(room);
  }

  // ---------- matchmaking ----------
  async function mmJoin(uid, { difficulty = 'auto', exclude } = {}) {
    if (busy(uid)) return err(uid, 'mm', 'in_match');
    const bails = (S.abuse[uid] || []).filter((t) => Date.now() - t < 10 * 60000);
    if (bails.length >= 3) return err(uid, 'mm', 'cooldown');
    await leaveAll(uid);
    if (difficulty !== 'auto' && (!DIFF_BY_ID[difficulty] || config.disabledDifficulties.includes(difficulty))) difficulty = 'auto';
    const u = await P.byId(db, uid);
    S.queue[uid] = { id: uid, rating: u.rating, difficulty, joinedAt: Date.now(), exclude: exclude || null };
    send(uid, { t: 'mm.searching', difficulty, queueSize: Object.keys(S.queue).length });
  }
  function mmCancel(uid) { delete S.queue[uid]; send(uid, { t: 'mm.cancelled' }); }
  const autoDifficulty = (rating) => DIFFICULTIES[Math.max(1, Math.min(6, Math.floor((rating - 800) / 110)))].id;

  async function mmTick() {
    const now = Date.now();
    const entries = Object.values(S.queue).sort((a, b) => a.joinedAt - b.joinedAt);
    const taken = new Set();
    for (const a of entries) {
      if (taken.has(a.id)) continue;
      if (!isOnline(a.id)) { delete S.queue[a.id]; continue; }
      if (now - a.joinedAt > config.mmTimeoutMs) { delete S.queue[a.id]; send(a.id, { t: 'mm.timeout' }); continue; }
      const winA = 150 + 25 * ((now - a.joinedAt) / 1000);
      let best = null, bestScore = Infinity;
      for (const b of entries) {
        if (b.id === a.id || taken.has(b.id) || !isOnline(b.id)) continue;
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
    if (now - S.lastMm > 2000) { // throttle "still searching" pings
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
    for (const id of ids) {
      match.players.push(mkPlayer({ ...brief(await P.byId(db, id)), isBot: false }, puzzle, rules));
      S.userMatch[id] = match.id; delete S.queue[id];
    }
    if (bot) {
      const lv = BOT_LEVELS[bot] || BOT_LEVELS.normal;
      match.players.push({ ...mkPlayer({ id: 'bot:' + bot, username: lv.name, avatar: '🤖', level: 0, rating: lv.rating, tier: 'AI', isBot: true, botLevel: bot }, puzzle, rules),
        nextAt: match.startAt + lv.delay, plan: [] });
    }
    if (match.series) match.players.forEach((p) => { match.series.wins[p.id] ??= 0; });
    S.matches[match.id] = match;
    await db.run(`INSERT INTO matches (id, room_id, mode, kind, host_id, guest_id, bot_level, puzzle_seed, difficulty, status, series_id, started_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'countdown', ?, ?)`,
      match.id, roomCode, mode, kind, ids[0], ids[1] || null, bot, puzzle.seed, difficulty, match.series?.id || null, match.startAt);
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
  const activeMatchFor = (uid, matchId) => { const mid = S.userMatch[uid]; if (!mid || (matchId && mid !== matchId)) return null; return S.matches[mid] || null; };

  async function startIfDue(match) {
    if (match.status !== 'countdown' || Date.now() < match.startAt) return;
    if (match.players.some((p) => !p.connected)) return cancelMatch(match, 'player_missing');
    match.status = 'playing';
    if (match.rules.timeLimit) match.endsAt = match.startAt + match.rules.timeLimit;
    await db.run(`UPDATE matches SET status = 'playing' WHERE id = ?`, match.id);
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
      const t = p.moveTimes.slice(-12), avg = (t[11] - t[0]) / 11;
      if (avg < 140) { p.flaggedSpeed = true; await flag(p.id, match.id, 'inhuman_speed', { avgMs: Math.round(avg) }); }
    }
    if (isSolved(p.board, match.puzzle.capacity)) {
      p.finishedAt = Date.now(); broadcastProgress(match, p);
      return finish(match, { winnerId: p.id, reason: 'completed' });
    }
    if (match.rules.moveLimit && p.moves >= match.rules.moveLimit) {
      p.out = true; broadcastProgress(match, p);
      if (match.players.every((x) => x.out || x.finishedAt)) return finishByComparison(match, 'moves_exhausted');
      return;
    }
    broadcastProgress(match, p);
  }
  async function handleMove(uid, { matchId, seq, from, to }) {
    const match = activeMatchFor(uid, matchId);
    if (!match) return send(uid, { t: 'match.ack', seq, ok: false, reason: 'no_match' });
    return applyMove(match, match.players.find((x) => x.id === uid), seq, from, to);
  }
  async function handleUndo(uid, { matchId, seq }) {
    const match = activeMatchFor(uid, matchId);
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
  async function handleChat(uid, { matchId, msgId }) {
    const match = activeMatchFor(uid, matchId) || S.matches[matchId];
    if (!match || !match.players.some((p) => p.id === uid)) return;
    const i = Number(msgId);
    if (!QUICK_CHAT[i]) return;
    if (Date.now() - (match.chatAt[uid] || 0) < 1500) return;
    match.chatAt[uid] = Date.now();
    for (const o of match.players) {
      if (o.isBot || (o.id !== uid && await blockedEither(o.id, uid))) continue;
      send(o.id, { t: 'match.chat', from: uid, text: QUICK_CHAT[i], msgId: i });
    }
  }
  async function handleForfeit(uid, { matchId }) {
    const match = activeMatchFor(uid, matchId);
    if (!match) return;
    if (match.status === 'countdown') return cancelMatch(match, 'left_countdown', uid);
    if (match.status !== 'playing') return;
    const other = match.players.find((p) => p.id !== uid);
    return finish(match, { winnerId: other.id, reason: 'forfeit', loserFlag: { id: uid, status: 'forfeit' } });
  }
  async function cancelMatch(match, reason, byId) {
    if (['finished', 'draw', 'cancelled'].includes(match.status)) return;
    if (byId) S.abuse[byId] = [...(S.abuse[byId] || []).filter((t) => Date.now() - t < 10 * 60000), Date.now()];
    match.status = 'cancelled';
    match.result = { reason, winnerId: null, draw: true, players: {} };
    await db.run(`UPDATE matches SET status = 'cancelled', end_reason = ?, completed_at = ? WHERE id = ?`, reason, Date.now(), match.id);
    for (const p of match.players) {
      if (S.userMatch[p.id] === match.id) delete S.userMatch[p.id];
      send(p.id, { t: 'match.end', matchId: match.id, result: match.result });
    }
    await reopenRoom(match);
    delete S.matches[match.id];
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
    match.status = draw ? 'draw' : 'finished';
    const end = Date.now();
    const rated = ['quick', 'room', 'tournament'].includes(match.kind) && !match.players.some((p) => p.isBot);
    const humans = match.players.filter((p) => !p.isBot);
    let pairCapped = false;
    if (rated && humans.length === 2) {
      const n = (await db.one(`SELECT COUNT(*) AS n FROM match_history WHERE player_id = ? AND opponent_id = ? AND played_at > ?`, humans[0].id, humans[1].id, end - 86400000)).n;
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
      deltas[a.id] = P.eloDelta(a.rating, b.rating, sa, match.difficulty);
      deltas[b.id] = P.eloDelta(b.rating, a.rating, 1 - sa, match.difficulty);
      if (loserFlag?.status === 'disconnected') deltas[loserFlag.id] -= 8;
    }
    await db.run(`UPDATE matches SET status = ?, end_reason = ?, winner_id = ?, completed_at = ? WHERE id = ?`, match.status, reason, winnerId, end, match.id);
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
      await db.run(`INSERT INTO player_match_stats VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (match_id, player_id) DO NOTHING`,
        match.id, p.id, p.moves, done, timeMs, status, JSON.stringify(p.moveLog));
      await db.run(`INSERT INTO match_history VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (player_id, match_id) DO NOTHING`,
        p.id, match.id, opp.isBot ? null : opp.id, opp.username, res, delta, match.difficulty, match.mode, timeMs, p.moves, end);
      const isW = res === 'win' ? 1 : 0;
      await db.run(`UPDATE player_statistics SET total_matches = total_matches + 1, wins = wins + ?, losses = losses + ?, draws = draws + ?,
          best_streak = GREATEST(best_streak, CASE WHEN ? = 1 THEN win_streak + 1 ELSE 0 END),
          win_streak = CASE WHEN ? = 1 THEN win_streak + 1 ELSE 0 END,
          disconnects = disconnects + ? WHERE player_id = ?`,
        isW, res === 'loss' ? 1 : 0, draw ? 1 : 0, isW, isW, status === 'disconnected' ? 1 : 0, p.id);
      if (timeMs != null) await P.recordSolve(db, p.id, timeMs, match.difficulty);
      if (delta) await db.run('UPDATE users SET rating = GREATEST(100, rating + ?) WHERE id = ?', delta, p.id);
      const xp = await P.addXp(db, p.id, isW ? 40 : draw ? 20 : 15);
      result.players[p.id].level = xp.level; result.players[p.id].leveledUp = xp.leveledUp;
    }
    match.result = result;
    if (match.series) result.series = { game: match.series.game, wins: match.series.wins, winner: match.series.winner || null };
    for (const p of match.players) send(p.id, { t: 'match.end', matchId: match.id, result, opponentBoard: match.players.find((x) => x !== p).board });
    match.endedAt = end;
    for (const p of match.players) { p.history = []; p.moveTimes = []; p.plan = []; }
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
    const ids = prev.players.filter((p) => !p.isBot).map((p) => p.id);
    if (!ids.every(isOnline)) {
      for (const id of ids) { send(id, { t: 'toast', text: 'Series stopped: a player left.' }); if (S.userMatch[id] === prev.id) delete S.userMatch[id]; }
      return reopenRoom(prev);
    }
    const bot = prev.players.find((p) => p.isBot)?.botLevel || null;
    await createMatch({ kind: prev.kind, mode: 'bo3', difficulty: prev.difficulty, ids, roomCode: prev.roomCode, bot, series: { ...prev.series, game: prev.series.game + 1 } });
  }
  async function reopenRoom(match) {
    const room = match.roomCode && S.rooms[match.roomCode];
    if (!room) return;
    room.status = 'waiting'; room.touchedAt = Date.now();
    for (const m of room.members) if (m.id !== room.hostId) m.ready = false;
    await broadcastRoom(room);
  }
  async function handleRematch(uid, { matchId }) {
    const match = S.matches[matchId];
    if (!match || !match.endedAt || !match.players.some((p) => p.id === uid)) return;
    if (match.roomCode && S.rooms[match.roomCode]) return send(uid, { t: 'toast', text: 'Back to the room lobby — the host can start again.' });
    if (busy(uid)) return;
    const bot = match.players.find((p) => p.isBot);
    if (bot) return void (await createMatch({ kind: 'bot', mode: match.mode, difficulty: match.difficulty, ids: [uid], bot: bot.botLevel }));
    const other = match.players.find((p) => p.id !== uid);
    if (await blockedEither(uid, other.id)) return;
    if (!match.rematch.includes(uid)) match.rematch.push(uid);
    if (match.rematch.includes(other.id)) {
      if (busy(other.id) || !isOnline(other.id)) return send(uid, { t: 'toast', text: 'Opponent is no longer available.' });
      match.rematch = [];
      await createMatch({ kind: match.kind === 'tournament' ? 'quick' : match.kind, mode: match.mode, difficulty: match.difficulty, ids: match.players.map((p) => p.id) });
    } else {
      send(other.id, { t: 'match.rematch_request', matchId, from: uid });
      send(uid, { t: 'toast', text: 'Rematch request sent.' });
    }
  }

  // ---------- bots: advanced lazily on every tick, on a fixed schedule ----------
  async function botMatch(uid, { difficulty = 'normal', botLevel = 'normal', mode = 'classic' } = {}) {
    if (busy(uid)) return err(uid, 'bot', 'in_match');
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
        bot.board.forEach((_, f) => bot.board.forEach((__, t) => { if (pourAmount(bot.board, f, t)) legal.push([f, t]); }));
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

  // ---------- tournaments ----------
  async function tourView(t) {
    const players = [];
    for (const id of t.players) players.push(brief(await P.byId(db, id)));
    return { code: t.code, hostId: t.hostId, status: t.status, difficulty: t.difficulty, round: t.round, championId: t.championId || null, players, bracket: t.bracket };
  }
  async function sendTour(t) { if (!t) return; const v = await tourView(t); for (const id of t.players) send(id, { t: 'tour.state', tour: v }); }
  async function tourCreate(uid, { difficulty = 'normal' } = {}) {
    if (busy(uid)) return;
    await leaveAll(uid); await tourLeave(uid);
    if (!DIFF_BY_ID[difficulty]) difficulty = 'normal';
    const t = { code: newCode(), hostId: uid, difficulty, status: 'waiting', round: 0, players: [uid], bracket: [], createdAt: Date.now() };
    S.tournaments[t.code] = t; S.userTour[uid] = t.code;
    await sendTour(t);
  }
  async function tourJoin(uid, code) {
    const t = S.tournaments[String(code || '').toUpperCase()];
    if (!t) return err(uid, 'tour', 'not_found');
    if (t.players.includes(uid)) return sendTour(t);
    if (t.status !== 'waiting') return err(uid, 'tour', 'started');
    if (t.players.length >= 4) return err(uid, 'tour', 'full');
    await leaveAll(uid); await tourLeave(uid);
    t.players.push(uid); S.userTour[uid] = t.code;
    await sendTour(t);
  }
  async function tourLeave(uid) {
    const t = S.tournaments[S.userTour[uid]];
    if (!t || t.status !== 'waiting') return;
    delete S.userTour[uid];
    if (t.hostId === uid) { for (const id of t.players) { delete S.userTour[id]; send(id, { t: 'tour.closed' }); } delete S.tournaments[t.code]; return; }
    t.players = t.players.filter((x) => x !== uid);
    send(uid, { t: 'tour.closed' });
    await sendTour(t);
  }
  async function tourStart(uid) {
    const t = S.tournaments[S.userTour[uid]];
    if (!t || t.hostId !== uid || t.status !== 'waiting') return;
    if (t.players.length !== 4) return err(uid, 'tour', 'need_four');
    if (!t.players.every(isOnline)) return err(uid, 'tour', 'not_ready');
    const order = [...t.players].sort(() => Math.random() - 0.5);
    t.status = 'semis'; t.round = 1;
    t.bracket = [{ round: 1, a: order[0], b: order[1], winner: null, matchId: null }, { round: 1, a: order[2], b: order[3], winner: null, matchId: null }];
    for (const slot of t.bracket) slot.matchId = (await createMatch({ kind: 'tournament', mode: 'classic', difficulty: t.difficulty, ids: [slot.a, slot.b], tourCode: t.code, round: 'Semi-final' })).id;
    await sendTour(t);
  }
  async function tourMatchDone(match, winnerId) {
    const t = S.tournaments[match.tourCode];
    if (!t) return;
    const slot = t.bracket.find((s) => s.matchId === match.id);
    if (slot) slot.winner = winnerId;
    if (t.status === 'semis' && t.bracket.filter((s) => s.round === 1).every((s) => s.winner)) {
      t.status = 'final'; t.round = 2;
      t.bracket.push({ round: 2, a: t.bracket[0].winner, b: t.bracket[1].winner, winner: null, matchId: null });
      S.timers.push({ at: Date.now() + 6000, kind: 'tourFinal', code: t.code });
    } else if (t.status === 'final' && slot?.round === 2) {
      t.status = 'finished'; t.championId = winnerId; t.finishedAt = Date.now();
    }
    await sendTour(t);
  }

  async function inviteFriend(uid, friendId) {
    const room = S.rooms[S.userRoom[uid]], t = S.tournaments[S.userTour[uid]];
    if (!room && !t) return err(uid, 'invite', 'no_room');
    if (!(await friendsOf(uid)).includes(friendId)) return err(uid, 'invite', 'not_friend');
    if (!isOnline(friendId)) return err(uid, 'invite', 'offline');
    send(friendId, { t: 'invite', from: brief(await P.byId(db, uid)), code: room ? room.code : t.code, kind: room ? 'room' : 'tour' });
    send(uid, { t: 'toast', text: 'Invitation sent.' });
  }

  // ---------- housekeeping (runs at the end of every locked request) ----------
  async function tick() {
    const now = Date.now();
    for (const uid of Object.keys(S.presence)) if (now - S.presence[uid] > config.presenceMs) await disconnect(uid);
    const due = S.timers.filter((t) => t.at <= now);
    S.timers = S.timers.filter((t) => t.at > now);
    for (const t of due) {
      if (t.kind === 'series' && S.matches[t.matchId]) await nextSeriesGame(S.matches[t.matchId]);
      if (t.kind === 'tourFinal') {
        const tr = S.tournaments[t.code]; const fin = tr?.bracket.find((s) => s.round === 2);
        if (fin && !fin.matchId) { fin.matchId = (await createMatch({ kind: 'tournament', mode: 'classic', difficulty: tr.difficulty, ids: [fin.a, fin.b], tourCode: tr.code, round: 'Final' })).id; await sendTour(tr); }
      }
    }
    for (const match of Object.values(S.matches)) {
      if (match.status === 'countdown') await startIfDue(match);
      if (match.status === 'playing') {
        await stepBots(match);
        if (match.status !== 'playing') continue;
        const gone = match.players.filter((p) => !p.connected && now - p.disconnectedAt > config.graceMs);
        if (gone.length === 2) await finish(match, { winnerId: null, reason: 'both_disconnected', draw: true });
        else if (gone.length === 1) await finish(match, { winnerId: match.players.find((p) => p !== gone[0]).id, reason: 'disconnect', loserFlag: { id: gone[0].id, status: 'disconnected' } });
        else if (match.endsAt && now >= match.endsAt) await finishByComparison(match, 'time_up');
      }
      if (match.endedAt && now - match.endedAt > 5 * 60000) {
        for (const p of match.players) if (S.userMatch[p.id] === match.id) delete S.userMatch[p.id];
        delete S.matches[match.id];
      }
    }
    for (const room of Object.values(S.rooms)) {
      if (room.status !== 'waiting') continue;
      if (now - room.touchedAt > config.roomExpiryMs) { closeRoom(room, 'expired'); continue; }
      const host = room.members.find((m) => m.id === room.hostId);
      if (host && !host.connected && now - host.disconnectedAt > config.graceMs) { closeRoom(room, 'host_disconnected'); continue; }
      for (const m of [...room.members]) if (m.id !== room.hostId && !m.connected && now - m.disconnectedAt > config.graceMs) {
        room.members = room.members.filter((x) => x !== m); delete S.userRoom[m.id]; await broadcastRoom(room);
      }
    }
    for (const t of Object.values(S.tournaments)) {
      const stale = (t.status === 'waiting' && now - t.createdAt > config.roomExpiryMs * 2) || (t.status === 'finished' && now - t.finishedAt > 10 * 60000);
      if (stale) { for (const id of t.players) { delete S.userTour[id]; send(id, { t: 'tour.closed' }); } delete S.tournaments[t.code]; }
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
      case 'match.chat': return handleChat(uid, msg);
      case 'match.forfeit': return handleForfeit(uid, msg);
      case 'match.rematch': return handleRematch(uid, msg);
      case 'match.sync': { const m = activeMatchFor(uid) || S.matches[msg.matchId]; if (m && m.players.some((p) => p.id === uid)) send(uid, { t: 'match.state', match: matchView(m, uid) }); return; }
      case 'match.leave': { const m = S.matches[S.userMatch[uid]]; if (m && m.endedAt) delete S.userMatch[uid]; return; }
      case 'tour.create': return tourCreate(uid, msg);
      case 'tour.join': return tourJoin(uid, msg.code);
      case 'tour.leave': return tourLeave(uid);
      case 'tour.start': return tourStart(uid);
      case 'friend.invite': return inviteFriend(uid, msg.friendId);
      default: return;
    }
  }

  // ---------- admin ----------
  async function adminSnapshot() {
    const queue = [];
    for (const e of Object.values(S.queue)) queue.push({ ...e, username: (await P.byId(db, e.id))?.username });
    const rooms = [];
    for (const r of Object.values(S.rooms)) rooms.push(await roomView(r));
    const tournaments = [];
    for (const t of Object.values(S.tournaments)) tournaments.push(await tourView(t));
    return {
      uptimeMs: null, online: Object.keys(S.presence).filter(isOnline).length, queue, rooms, tournaments, config,
      matches: Object.values(S.matches).filter((m) => !m.endedAt).map((m) => ({ id: m.id, kind: m.kind, mode: m.mode, difficulty: m.difficulty, status: m.status,
        startedAt: m.startAt, players: m.players.map((p) => ({ id: p.id, username: p.username, moves: p.moves, completed: completedIndices(p.board).length, total: m.puzzle.colors.length, connected: p.connected })) })),
    };
  }
  function setConfig(patch) {
    for (const k of Object.keys(DEFAULT_CONFIG)) {
      if (!(k in patch)) continue;
      const v = patch[k];
      if (k === 'disabledDifficulties') { if (Array.isArray(v)) S.config[k] = v.filter((d) => DIFF_BY_ID[d]); }
      else if (Number.isFinite(Number(v)) && Number(v) >= 1000 && Number(v) <= 3600000) S.config[k] = Number(v);
    }
    Object.assign(config, S.config);
    return configOf(S);
  }
  async function kickUser(uid, reason) {
    const mid = S.userMatch[uid];
    if (mid && S.matches[mid]) await handleForfeit(uid, { matchId: mid });
    await leaveAll(uid);
    delete S.presence[uid];
    send(uid, { t: 'banned', reason });
  }

  return { outbox, state: S, config, poll, onMessage, tick, adminSnapshot, setConfig, kickUser, isOnline, friendsOf, send };
}

/** Room availability lookup used by the Join screen (read-only). */
export async function roomLookup(db, code) {
  code = String(code || '').toUpperCase().trim();
  if (!/^[A-Z0-9]{6}$/.test(code)) return { ok: false, error: 'invalid' };
  const S = await readState(db);
  const room = S.rooms[code];
  if (!room) return { ok: false, error: 'not_found' };
  const host = await P.byId(db, room.hostId);
  const hostMember = room.members.find((m) => m.id === room.hostId);
  return { ok: true, code, status: room.status === 'playing' ? 'started' : room.members.length >= 2 ? 'full' : 'waiting',
    host: { id: host.id, username: host.username, avatar: host.avatar, level: host.level, rating: host.rating, tier: P.tierFor(host.rating) },
    hostConnected: !!hostMember?.connected, difficulty: room.difficulty, mode: room.mode };
}
