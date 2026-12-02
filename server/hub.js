// Real-time hub: presence, rooms, matchmaking, authoritative matches, bots, series, tournaments.
// Single Node process = single authority; events are processed strictly in receipt order,
// which gives deterministic first-finisher resolution.
import { randomUUID, randomInt } from 'node:crypto';
import {
  generatePuzzle, applyPour, isSolved, completedIndices, progressPercent, cloneBoard,
  rulesFor, solve, compactSolution, pourAmount, DIFF_BY_ID, DIFFICULTIES, MODES, colorCount,
} from '../shared/engine.js';
import { eloDelta, tierFor } from './players.js';
import { tx } from './db.js';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const QUICK_CHAT = ['Good luck!', 'Nice move!', 'Almost there!', 'Well played!', 'Rematch?', 'GG!'];
export const BOT_LEVELS = {
  beginner: { name: 'Beginner Bot', delay: 3400, mistake: 0.25, rating: 800 },
  easy: { name: 'Easy Bot', delay: 2500, mistake: 0.15, rating: 950 },
  normal: { name: 'Normal Bot', delay: 1800, mistake: 0.08, rating: 1100 },
  hard: { name: 'Hard Bot', delay: 1250, mistake: 0.03, rating: 1300 },
  expert: { name: 'Expert Bot', delay: 850, mistake: 0, rating: 1500 },
};
const DEFAULT_CONFIG = {
  graceMs: 30000, roomExpiryMs: 15 * 60000, mmTimeoutMs: 90000, countdownMs: 5000,
  disabledDifficulties: [], heartbeatMs: 10000, maxMatchMs: 15 * 60000,
};

export function createHub({ db, players, log = () => {} }) {
  const config = { ...DEFAULT_CONFIG };
  for (const row of db.prepare('SELECT key, value FROM config').all()) {
    try { config[row.key] = JSON.parse(row.value); } catch {}
  }
  const sockets = new Map();       // userId -> ws
  const rooms = new Map();         // code -> room
  const userRoom = new Map();      // userId -> code
  const queue = new Map();         // userId -> entry
  const matches = new Map();       // matchId -> match
  const userMatch = new Map();     // userId -> matchId
  const tournaments = new Map();   // code -> tournament
  const userTour = new Map();
  const abuse = new Map();         // userId -> [timestamps of countdown bails]
  const serverStart = Date.now();

  // ---------- transport helpers ----------
  const send = (uid, msg) => {
    const ws = sockets.get(uid);
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ ...msg, now: Date.now() }));
  };
  const isOnline = (uid) => sockets.has(uid);
  const blockedEither = (a, b) => !!db.prepare(
    'SELECT 1 FROM blocks WHERE (user_id = ? AND blocked_id = ?) OR (user_id = ? AND blocked_id = ?)'
  ).get(a, b, b, a);
  const friendsOf = (uid) => db.prepare(
    `SELECT CASE WHEN user_id = ? THEN friend_id ELSE user_id END AS fid FROM friendships
     WHERE (user_id = ? OR friend_id = ?) AND status = 'accepted'`
  ).all(uid, uid, uid).map((r) => r.fid);
  const flag = (playerId, matchId, kind, detail) => db.prepare(
    'INSERT INTO suspicious (player_id, match_id, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(playerId, matchId, kind, JSON.stringify(detail), Date.now());

  function brief(u) {
    return { id: u.id, username: u.username, avatar: u.avatar, level: u.level, rating: u.rating,
      tier: tierFor(u.rating), country: u.show_country ? u.country : null };
  }

  // ---------- connection lifecycle ----------
  function connect(user, ws) {
    const prev = sockets.get(user.id);
    if (prev && prev !== ws) { try { prev.send(JSON.stringify({ t: 'session.replaced' })); prev.close(4001, 'replaced'); } catch {} }
    sockets.set(user.id, ws);
    players.touch(user.id);
    for (const f of friendsOf(user.id)) send(f, { t: 'presence', userId: user.id, online: true });
    // Re-attach to whatever the player was doing.
    const code = userRoom.get(user.id);
    if (code && rooms.has(code)) {
      const room = rooms.get(code);
      const m = room.members.find((x) => x.id === user.id);
      if (m) m.connected = true;
      broadcastRoom(room);
    }
    const mid = userMatch.get(user.id);
    if (mid && matches.has(mid)) {
      const match = matches.get(mid);
      const p = match.players.find((x) => x.id === user.id);
      if (p && !p.connected) {
        p.connected = true; p.disconnectedAt = null;
        for (const o of match.players) if (o.id !== p.id) send(o.id, { t: 'match.opponent_status', connected: true });
      }
      send(user.id, { t: 'match.state', match: matchView(match, user.id) });
    }
    if (userTour.has(user.id)) sendTour(tournaments.get(userTour.get(user.id)));
  }

  function disconnect(user, ws) {
    if (sockets.get(user.id) !== ws) return; // replaced socket
    sockets.delete(user.id);
    queue.delete(user.id);
    for (const f of friendsOf(user.id)) send(f, { t: 'presence', userId: user.id, online: false });
    const code = userRoom.get(user.id);
    if (code && rooms.has(code)) {
      const room = rooms.get(code);
      const m = room.members.find((x) => x.id === user.id);
      if (m) { m.connected = false; m.disconnectedAt = Date.now(); m.ready = false; }
      broadcastRoom(room);
    }
    const mid = userMatch.get(user.id);
    if (mid && matches.has(mid)) {
      const match = matches.get(mid);
      const p = match.players.find((x) => x.id === user.id);
      startIfDue(match);
      if (p && (match.status === 'playing' || match.status === 'countdown')) {
        p.connected = false; p.disconnectedAt = Date.now();
        for (const o of match.players) if (o.id !== p.id) send(o.id, { t: 'match.opponent_status', connected: false, graceUntil: Date.now() + config.graceMs });
      }
    }
  }

  // ---------- rooms ----------
  function newCode() {
    for (;;) {
      let c = '';
      for (let i = 0; i < 6; i++) c += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
      if (!rooms.has(c) && !tournaments.has(c)) return c;
    }
  }
  const roomView = (room) => ({
    code: room.code, status: room.status, difficulty: room.difficulty, mode: room.mode,
    hostId: room.hostId, createdAt: room.createdAt, expiresAt: room.touchedAt + config.roomExpiryMs,
    members: room.members.map((m) => ({ ...brief(players.byId(m.id)), role: m.id === room.hostId ? 'host' : 'guest', ready: m.ready, connected: m.connected })),
  });
  function broadcastRoom(room) {
    const v = roomView(room);
    for (const m of room.members) send(m.id, { t: 'room.state', room: v });
  }
  function closeRoom(room, reason) {
    for (const m of room.members) { userRoom.delete(m.id); send(m.id, { t: 'room.closed', reason }); }
    rooms.delete(room.code);
  }
  function leaveAll(uid) {
    queue.delete(uid);
    const code = userRoom.get(uid);
    if (code) roomLeave(uid);
  }
  function busy(uid) {
    const mid = userMatch.get(uid);
    return mid && matches.has(mid) && ['countdown', 'playing'].includes(matches.get(mid).status);
  }

  function roomCreate(uid, { difficulty = 'normal', mode = 'classic' } = {}) {
    if (busy(uid)) return err(uid, 'room', 'in_match');
    leaveAll(uid);
    if (!DIFF_BY_ID[difficulty] || config.disabledDifficulties.includes(difficulty)) difficulty = 'normal';
    if (!MODES[mode]) mode = 'classic';
    const room = { code: newCode(), hostId: uid, difficulty, mode, status: 'waiting', createdAt: Date.now(), touchedAt: Date.now(),
      members: [{ id: uid, ready: true, connected: true }], kicked: new Set() };
    rooms.set(room.code, room);
    userRoom.set(uid, room.code);
    broadcastRoom(room);
    return room;
  }

  function roomLookup(code) {
    code = String(code || '').toUpperCase().trim();
    if (!/^[A-Z0-9]{6}$/.test(code)) return { ok: false, error: 'invalid' };
    const room = rooms.get(code);
    if (!room) return { ok: false, error: 'not_found' };
    const host = players.byId(room.hostId);
    const hostMember = room.members.find((m) => m.id === room.hostId);
    return { ok: true, code, status: room.status === 'playing' ? 'started' : room.members.length >= 2 ? 'full' : 'waiting',
      host: brief(host), hostConnected: !!hostMember?.connected, difficulty: room.difficulty, mode: room.mode };
  }

  function roomJoin(uid, code) {
    code = String(code || '').toUpperCase().trim();
    if (!/^[A-Z0-9]{6}$/.test(code)) return err(uid, 'room', 'invalid');
    const room = rooms.get(code);
    if (!room) return err(uid, 'room', 'not_found');
    if (room.members.some((m) => m.id === uid)) { broadcastRoom(room); return room; }
    if (busy(uid)) return err(uid, 'room', 'in_match');
    if (room.status === 'playing') return err(uid, 'room', 'started');
    if (room.members.length >= 2) return err(uid, 'room', 'full');
    if (room.kicked.has(uid)) return err(uid, 'room', 'kicked');
    if (blockedEither(uid, room.hostId)) return err(uid, 'room', 'not_found');
    const hostMember = room.members.find((m) => m.id === room.hostId);
    if (!hostMember?.connected) return err(uid, 'room', 'host_disconnected');
    leaveAll(uid);
    room.members.push({ id: uid, ready: false, connected: true });
    room.touchedAt = Date.now();
    userRoom.set(uid, code);
    broadcastRoom(room);
    return room;
  }

  function roomLeave(uid) {
    const code = userRoom.get(uid);
    const room = code && rooms.get(code);
    userRoom.delete(uid);
    if (!room) return;
    if (room.hostId === uid) return closeRoom(room, 'host_left');
    room.members = room.members.filter((m) => m.id !== uid);
    send(uid, { t: 'room.closed', reason: 'left' });
    room.touchedAt = Date.now();
    broadcastRoom(room);
  }

  function roomKick(uid) {
    const room = rooms.get(userRoom.get(uid));
    if (!room || room.hostId !== uid || room.status !== 'waiting') return;
    const guest = room.members.find((m) => m.id !== uid);
    if (!guest) return;
    room.kicked.add(guest.id);
    room.members = room.members.filter((m) => m.id !== guest.id);
    userRoom.delete(guest.id);
    send(guest.id, { t: 'room.closed', reason: 'kicked' });
    broadcastRoom(room);
  }

  function roomSettings(uid, { difficulty, mode }) {
    const room = rooms.get(userRoom.get(uid));
    if (!room || room.hostId !== uid || room.status !== 'waiting') return;
    if (difficulty && DIFF_BY_ID[difficulty] && !config.disabledDifficulties.includes(difficulty)) room.difficulty = difficulty;
    if (mode && MODES[mode]) room.mode = mode;
    for (const m of room.members) if (m.id !== room.hostId) m.ready = false; // guest must re-confirm
    room.touchedAt = Date.now();
    broadcastRoom(room);
  }

  function roomReady(uid, ready) {
    const room = rooms.get(userRoom.get(uid));
    if (!room || room.status !== 'waiting') return;
    const m = room.members.find((x) => x.id === uid);
    if (m && uid !== room.hostId) m.ready = !!ready;
    room.touchedAt = Date.now();
    broadcastRoom(room);
  }

  function roomStart(uid) {
    const room = rooms.get(userRoom.get(uid));
    if (!room || room.hostId !== uid) return;
    if (room.status !== 'waiting') return err(uid, 'room', 'started');
    if (room.members.length !== 2) return err(uid, 'room', 'need_two');
    if (!room.members.every((m) => m.ready && m.connected)) return err(uid, 'room', 'not_ready');
    room.status = 'playing';
    const [a, b] = room.members.map((m) => m.id);
    createMatch({ kind: 'room', mode: room.mode, difficulty: room.difficulty, ids: [a, b], roomCode: room.code });
    broadcastRoom(room);
  }

  // ---------- matchmaking ----------
  function mmJoin(uid, { difficulty = 'auto', exclude } = {}) {
    if (busy(uid)) return err(uid, 'mm', 'in_match');
    const bails = (abuse.get(uid) || []).filter((t) => Date.now() - t < 10 * 60000);
    if (bails.length >= 3) return err(uid, 'mm', 'cooldown');
    leaveAll(uid);
    if (difficulty !== 'auto' && (!DIFF_BY_ID[difficulty] || config.disabledDifficulties.includes(difficulty))) difficulty = 'auto';
    const u = players.byId(uid);
    queue.set(uid, { id: uid, rating: u.rating, difficulty, joinedAt: Date.now(), exclude: exclude || null });
    send(uid, { t: 'mm.searching', difficulty, queueSize: queue.size });
  }
  function mmCancel(uid) { queue.delete(uid); send(uid, { t: 'mm.cancelled' }); }

  const autoDifficulty = (rating) => DIFFICULTIES[Math.max(1, Math.min(6, Math.floor((rating - 800) / 110)))].id;

  function mmTick() {
    const now = Date.now();
    const entries = [...queue.values()].sort((a, b) => a.joinedAt - b.joinedAt);
    const taken = new Set();
    for (const a of entries) {
      if (taken.has(a.id)) continue;
      if (!isOnline(a.id)) { queue.delete(a.id); continue; }
      if (now - a.joinedAt > config.mmTimeoutMs) { queue.delete(a.id); send(a.id, { t: 'mm.timeout' }); continue; }
      const winA = 150 + 25 * ((now - a.joinedAt) / 1000);
      let best = null, bestScore = Infinity;
      for (const b of entries) {
        if (b.id === a.id || taken.has(b.id) || !isOnline(b.id)) continue;
        if (a.exclude === b.id || b.exclude === a.id) continue;
        const winB = 150 + 25 * ((now - b.joinedAt) / 1000);
        const diff = Math.abs(a.rating - b.rating);
        if (diff > Math.max(winA, winB)) continue;
        const diffOk = a.difficulty === 'auto' || b.difficulty === 'auto' || a.difficulty === b.difficulty;
        const waited = Math.min(now - a.joinedAt, now - b.joinedAt) > 20000;
        if (!diffOk && !waited) continue;
        if (blockedEither(a.id, b.id)) continue;
        const score = diff + (a.difficulty === b.difficulty ? 0 : 120);
        if (score < bestScore) { best = b; bestScore = score; }
      }
      if (!best) continue;
      taken.add(a.id); taken.add(best.id);
      queue.delete(a.id); queue.delete(best.id);
      let difficulty = a.difficulty !== 'auto' ? a.difficulty : best.difficulty !== 'auto' ? best.difficulty : autoDifficulty((a.rating + best.rating) / 2);
      if (a.difficulty !== 'auto' && best.difficulty !== 'auto' && a.difficulty !== best.difficulty) {
        // compromise: the easier of the two preferences
        difficulty = DIFF_BY_ID[a.difficulty].index < DIFF_BY_ID[best.difficulty].index ? a.difficulty : best.difficulty;
      }
      createMatch({ kind: 'quick', mode: 'classic', difficulty, ids: [a.id, best.id] });
    }
    for (const e of queue.values()) send(e.id, { t: 'mm.searching', difficulty: e.difficulty, elapsed: now - e.joinedAt, queueSize: queue.size });
  }

  // ---------- matches ----------
  function createMatch({ kind, mode, difficulty, ids, roomCode = null, bot = null, series = null, tournament = null }) {
    const seed = randomInt(2 ** 31);
    const puzzle = generatePuzzle(seed, difficulty);
    const rules = rulesFor(mode === 'bo3' ? 'classic' : mode, puzzle);
    if (rules.timeLimit) rules.timeLimit = Math.min(rules.timeLimit, config.maxMatchMs);
    const now = Date.now();
    const match = {
      id: randomUUID(), kind, mode, difficulty, puzzle, rules, roomCode, tournament,
      status: 'countdown', createdAt: now, startAt: now + config.countdownMs, endsAt: null,
      series: series || (mode === 'bo3' ? { id: randomUUID(), game: 1, wins: {}, history: [] } : null),
      rematch: new Set(), chatAt: new Map(), result: null,
      players: [],
    };
    for (const id of ids) {
      const u = players.byId(id);
      match.players.push(mkPlayer({ ...brief(u), isBot: false }, puzzle, rules));
      userMatch.set(id, match.id);
      queue.delete(id);
    }
    if (bot) {
      const lv = BOT_LEVELS[bot] || BOT_LEVELS.normal;
      match.players.push(mkPlayer({ id: 'bot:' + bot, username: lv.name, avatar: '🤖', level: 0, rating: lv.rating, tier: 'AI', isBot: true, botLevel: bot }, puzzle, rules));
    }
    if (match.series) match.players.forEach((p) => { match.series.wins[p.id] ??= 0; });
    matches.set(match.id, match);
    db.prepare(`INSERT INTO matches (id, room_id, mode, kind, host_id, guest_id, bot_level, puzzle_seed, difficulty, status, series_id, started_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'countdown', ?, ?)`).run(
      match.id, roomCode, mode, kind, ids[0], ids[1] || null, bot, puzzle.seed, difficulty, match.series?.id || null, match.startAt);
    for (const p of match.players) if (!p.isBot) send(p.id, { t: 'match.found', match: matchView(match, p.id) });
    log('match', match.id, kind, mode, difficulty, ids.join(' vs '), bot || '');
    return match;
  }

  function mkPlayer(info, puzzle, rules) {
    return { ...info, board: cloneBoard(puzzle.board), history: [], moves: 0, undosLeft: rules.undo, lastSeq: 0,
      moveLog: [], moveTimes: [], finishedAt: null, out: false, connected: true, disconnectedAt: null };
  }

  function progressOf(p, match) {
    const done = completedIndices(p.board);
    return { playerId: p.id, completed: done.length, total: match.puzzle.colors.length, completedIdx: done,
      completedColors: done.map((i) => p.board[i][0]), percent: progressPercent(p.board), moves: p.moves,
      finished: !!p.finishedAt, out: p.out };
  }

  function matchView(match, viewerId) {
    const me = match.players.find((p) => p.id === viewerId);
    return {
      id: match.id, kind: match.kind, mode: match.mode, modeName: MODES[match.mode], difficulty: match.difficulty,
      difficultyName: DIFF_BY_ID[match.difficulty].name, status: match.status, startAt: match.startAt, endsAt: match.endsAt,
      rules: match.rules, capacity: match.puzzle.capacity, initial: match.puzzle.board, mystery: match.puzzle.mystery,
      roomCode: match.roomCode, series: match.series ? { game: match.series.game, wins: match.series.wins } : null,
      tournament: match.tournament ? { code: match.tournament.code, round: match.tournamentRound } : null,
      players: match.players.map((p) => ({ id: p.id, username: p.username, avatar: p.avatar, level: p.level, rating: p.rating,
        tier: p.tier, country: p.country, isBot: p.isBot, connected: p.connected, progress: progressOf(p, match) })),
      me: me ? { board: me.board, moves: me.moves, undosLeft: me.undosLeft, lastSeq: me.lastSeq, canUndo: me.history.length > 0 } : null,
      result: match.result,
    };
  }

  function broadcastProgress(match, p) {
    const prog = progressOf(p, match);
    for (const o of match.players) if (!o.isBot) send(o.id, { t: 'match.progress', matchId: match.id, progress: prog });
  }

  function activeMatchFor(uid, matchId) {
    const mid = userMatch.get(uid);
    if (!mid || (matchId && mid !== matchId)) return null;
    return matches.get(mid) || null;
  }

  function handleMove(uid, { matchId, seq, from, to }) {
    const match = activeMatchFor(uid, matchId);
    if (!match) return send(uid, { t: 'match.ack', seq, ok: false, reason: 'no_match' });
    const p = match.players.find((x) => x.id === uid);
    return applyMove(match, p, seq, from, to);
  }

  /** Countdown -> playing exactly at startAt (also called lazily so a move at GO is never refused). */
  function startIfDue(match) {
    if (match.status !== 'countdown' || Date.now() < match.startAt) return;
    match.status = 'playing';
    if (match.rules.timeLimit) match.endsAt = match.startAt + match.rules.timeLimit;
    db.prepare(`UPDATE matches SET status = 'playing' WHERE id = ?`).run(match.id);
  }

  function applyMove(match, p, seq, from, to) {
    startIfDue(match);
    const reply = (m) => !p.isBot && send(p.id, { t: 'match.ack', matchId: match.id, seq, ...m });
    seq = Number(seq);
    if (!Number.isInteger(seq) || seq <= p.lastSeq) return reply({ ok: true, duplicate: true, moves: p.moves }); // idempotent
    if (match.status !== 'playing' || Date.now() < match.startAt) return reply({ ok: false, reason: 'not_playing', board: p.board, moves: p.moves });
    if (p.finishedAt || p.out) return reply({ ok: false, reason: 'finished', board: p.board, moves: p.moves });
    from = Number(from); to = Number(to);
    if (!Number.isInteger(from) || !Number.isInteger(to)) return reply({ ok: false, reason: 'bad_move', board: p.board, moves: p.moves });
    const r = applyPour(p.board, from, to, match.puzzle.capacity);
    p.lastSeq = seq;
    if (!r) {
      if (!p.isBot) flag(p.id, match.id, 'invalid_move', { from, to });
      return reply({ ok: false, reason: 'illegal', board: p.board, moves: p.moves });
    }
    p.history.push(p.board);
    if (p.history.length > 200) p.history.shift();
    p.board = r.board;
    p.moves++;
    p.moveLog.push([from, to]);
    p.moveTimes.push(Date.now());
    reply({ ok: true, moves: p.moves, amount: r.amount });
    antiCheat(match, p);
    if (isSolved(p.board, match.puzzle.capacity)) {
      p.finishedAt = Date.now();
      broadcastProgress(match, p);
      finish(match, { winnerId: p.id, reason: 'completed' });
      return;
    }
    if (match.rules.moveLimit && p.moves >= match.rules.moveLimit) {
      p.out = true;
      broadcastProgress(match, p);
      if (match.players.every((x) => x.out || x.finishedAt)) return finishByComparison(match, 'moves_exhausted');
      return;
    }
    broadcastProgress(match, p);
  }

  function handleUndo(uid, { matchId, seq }) {
    const match = activeMatchFor(uid, matchId);
    if (!match) return;
    const p = match.players.find((x) => x.id === uid);
    startIfDue(match);
    const reply = (m) => send(uid, { t: 'match.ack', matchId: match.id, seq, undo: true, ...m });
    seq = Number(seq);
    if (!Number.isInteger(seq) || seq <= p.lastSeq) return reply({ ok: true, duplicate: true });
    p.lastSeq = seq;
    if (match.status !== 'playing' || p.finishedAt || p.out || !p.history.length || p.undosLeft <= 0) {
      return reply({ ok: false, reason: 'undo_unavailable', board: p.board, moves: p.moves, undosLeft: p.undosLeft });
    }
    p.board = p.history.pop();
    p.undosLeft--;
    p.moves++; // undo costs a move
    p.moveLog.push(['undo']);
    reply({ ok: true, board: p.board, moves: p.moves, undosLeft: p.undosLeft });
    broadcastProgress(match, p);
  }

  function antiCheat(match, p) {
    if (p.isBot || p.moveTimes.length < 12 || p.flaggedSpeed) return;
    const t = p.moveTimes.slice(-12);
    const avg = (t[t.length - 1] - t[0]) / (t.length - 1);
    if (avg < 140) { p.flaggedSpeed = true; flag(p.id, match.id, 'inhuman_speed', { avgMs: Math.round(avg) }); }
  }

  function handleChat(uid, { matchId, msgId }) {
    const match = activeMatchFor(uid, matchId) || matches.get(matchId);
    if (!match || !match.players.some((p) => p.id === uid)) return;
    const i = Number(msgId);
    if (!QUICK_CHAT[i]) return;
    const last = match.chatAt.get(uid) || 0;
    if (Date.now() - last < 1500) return;
    match.chatAt.set(uid, Date.now());
    for (const o of match.players) {
      if (o.isBot) continue;
      if (o.id !== uid && blockedEither(o.id, uid)) continue;
      send(o.id, { t: 'match.chat', from: uid, text: QUICK_CHAT[i], msgId: i });
    }
  }

  function handleForfeit(uid, { matchId }) {
    const match = activeMatchFor(uid, matchId);
    if (!match) return;
    if (match.status === 'countdown') return cancelMatch(match, 'left_countdown', uid);
    if (match.status !== 'playing') return;
    const other = match.players.find((p) => p.id !== uid);
    finish(match, { winnerId: other.id, reason: 'forfeit', loserFlag: { id: uid, status: 'forfeit' } });
  }

  function cancelMatch(match, reason, byId) {
    if (['finished', 'draw', 'cancelled'].includes(match.status)) return;
    if (byId) abuse.set(byId, [...(abuse.get(byId) || []), Date.now()]);
    match.status = 'cancelled';
    match.result = { reason, winnerId: null, draw: true, players: {} };
    db.prepare(`UPDATE matches SET status = 'cancelled', end_reason = ?, completed_at = ? WHERE id = ?`).run(reason, Date.now(), match.id);
    for (const p of match.players) {
      if (p.isBot) continue;
      if (userMatch.get(p.id) === match.id) userMatch.delete(p.id);
      send(p.id, { t: 'match.end', matchId: match.id, result: match.result });
    }
    reopenRoom(match);
    matches.delete(match.id);
  }

  function finishByComparison(match, reason) {
    const [a, b] = match.players;
    const key = (p) => [p.finishedAt ? 1 : 0, completedIndices(p.board).length, progressPercent(p.board), -p.moves];
    const ka = key(a), kb = key(b);
    for (let i = 0; i < ka.length; i++) {
      if (ka[i] > kb[i]) return finish(match, { winnerId: a.id, reason });
      if (kb[i] > ka[i]) return finish(match, { winnerId: b.id, reason });
    }
    finish(match, { winnerId: null, reason, draw: true });
  }

  /** The single place a match result is decided. Idempotent: only the first call wins. */
  function finish(match, { winnerId, reason, draw = false, loserFlag = null }) {
    if (match.status !== 'playing' && match.status !== 'countdown') return;
    match.status = draw ? 'draw' : 'finished';
    const end = Date.now();
    clearTimeout(match.botTimer);
    const rated = (match.kind === 'quick' || match.kind === 'room' || match.kind === 'tournament') && !match.players.some((p) => p.isBot);
    const humans = match.players.filter((p) => !p.isBot);
    // Pair-abuse protection: identical pair farming > 5 rated games/day earns nothing.
    let pairCapped = false;
    if (rated && humans.length === 2) {
      const n = db.prepare(`SELECT COUNT(*) n FROM match_history WHERE player_id = ? AND opponent_id = ? AND played_at > ?`)
        .get(humans[0].id, humans[1].id, end - 86400000).n;
      pairCapped = n >= 5;
      if (pairCapped && n === 5) flag(humans[0].id, match.id, 'pair_farming', { opponent: humans[1].id });
    }
    const seriesDone = match.series ? decideSeries(match, winnerId) : true;
    const result = { reason, winnerId, draw, rated: rated && !pairCapped && seriesDone, players: {}, seriesOver: seriesDone };
    const [a, b] = match.players;
    const deltas = {};
    if (result.rated) {
      const sw = match.series ? match.series.winner : winnerId;
      const sa = sw === a.id ? 1 : sw === b.id ? 0 : 0.5;
      deltas[a.id] = eloDelta(a.rating, b.rating, sa, match.difficulty);
      deltas[b.id] = eloDelta(b.rating, a.rating, 1 - sa, match.difficulty);
      if (loserFlag && loserFlag.status === 'disconnected') deltas[loserFlag.id] -= 8;
    }
    tx(db, () => {
      db.prepare(`UPDATE matches SET status = ?, end_reason = ?, winner_id = ?, completed_at = ? WHERE id = ?`)
        .run(match.status, reason, winnerId, end, match.id);
      for (const p of match.players) {
        const opp = match.players.find((x) => x !== p);
        const timeMs = p.finishedAt ? p.finishedAt - match.startAt : null;
        const status = loserFlag?.id === p.id ? loserFlag.status : p.finishedAt ? 'completed' : 'incomplete';
        const res = draw ? 'draw' : p.id === winnerId ? 'win' : 'loss';
        const delta = deltas[p.id] || 0;
        result.players[p.id] = { result: res, timeMs, moves: p.moves, completed: completedIndices(p.board).length,
          total: match.puzzle.colors.length, status, ratingChange: delta, ratingBefore: p.rating, ratingAfter: p.rating + delta };
        if (p.isBot) continue;
        db.prepare(`INSERT OR REPLACE INTO player_match_stats VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(match.id, p.id, p.moves, completedIndices(p.board).length, timeMs, status, JSON.stringify(p.moveLog));
        db.prepare(`INSERT OR IGNORE INTO match_history VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(p.id, match.id, opp.isBot ? null : opp.id, opp.username, res, delta, match.difficulty, match.mode, timeMs, p.moves, end);
        const isW = res === 'win', isL = res === 'loss';
        db.prepare(`UPDATE player_statistics SET total_matches = total_matches + 1,
            wins = wins + ?, losses = losses + ?, draws = draws + ?,
            win_streak = CASE WHEN ? THEN win_streak + 1 ELSE 0 END,
            best_streak = MAX(best_streak, CASE WHEN ? THEN win_streak + 1 ELSE 0 END),
            disconnects = disconnects + ? WHERE player_id = ?`)
          .run(isW ? 1 : 0, isL ? 1 : 0, draw ? 1 : 0, isW ? 1 : 0, isW ? 1 : 0, status === 'disconnected' ? 1 : 0, p.id);
        if (timeMs != null) players.recordSolve(p.id, timeMs, match.difficulty);
        if (delta) db.prepare('UPDATE users SET rating = MAX(100, rating + ?) WHERE id = ?').run(delta, p.id);
        const xp = players.addXp(p.id, isW ? 40 : draw ? 20 : 15);
        result.players[p.id].level = xp.level;
        result.players[p.id].leveledUp = xp.leveledUp;
      }
    });
    match.result = result;
    if (match.series) result.series = { game: match.series.game, wins: match.series.wins, winner: match.series.winner || null };
    for (const p of match.players) {
      if (p.isBot) continue;
      send(p.id, { t: 'match.end', matchId: match.id, result, opponentBoard: match.players.find((x) => x !== p).board });
    }
    log('end', match.id, reason, winnerId || 'draw');
    // keep the match addressable for rematch / chat for a while
    match.endedAt = end;
    if (match.tournament) return tourMatchDone(match, winnerId || match.players[0].id);
    if (match.series && !seriesDone) {
      setTimeout(() => nextSeriesGame(match), 5000);
      return;
    }
    reopenRoom(match);
  }

  function decideSeries(match, winnerId) {
    const s = match.series;
    if (winnerId) s.wins[winnerId] = (s.wins[winnerId] || 0) + 1;
    s.history.push(winnerId);
    const leader = Object.entries(s.wins).find(([, w]) => w >= 2);
    if (leader) { s.winner = leader[0]; return true; }
    if (s.game >= 5) { // draws can extend; cap at five games
      const [a, b] = match.players;
      s.winner = (s.wins[a.id] || 0) >= (s.wins[b.id] || 0) ? a.id : b.id;
      return true;
    }
    return false;
  }

  function nextSeriesGame(prev) {
    const ids = prev.players.filter((p) => !p.isBot).map((p) => p.id);
    if (!ids.every((id) => isOnline(id) || prev.players.find((p) => p.id === id).connected)) {
      for (const id of ids) send(id, { t: 'toast', text: 'Series stopped: a player left.' });
      for (const id of ids) if (userMatch.get(id) === prev.id) userMatch.delete(id);
      return reopenRoom(prev);
    }
    const series = { ...prev.series, game: prev.series.game + 1 };
    const bot = prev.players.find((p) => p.isBot)?.botLevel || null;
    const m = createMatch({ kind: prev.kind, mode: 'bo3', difficulty: prev.difficulty, ids, roomCode: prev.roomCode, bot, series });
    if (bot) startBot(m);
  }

  function reopenRoom(match) {
    if (!match.roomCode) return;
    const room = rooms.get(match.roomCode);
    if (!room) return;
    room.status = 'waiting';
    room.touchedAt = Date.now();
    for (const m of room.members) if (m.id !== room.hostId) m.ready = false;
    broadcastRoom(room);
  }

  function handleRematch(uid, { matchId }) {
    const match = matches.get(matchId);
    if (!match || !match.endedAt || !match.players.some((p) => p.id === uid)) return;
    if (match.roomCode && rooms.has(match.roomCode)) return send(uid, { t: 'toast', text: 'Back to the room lobby — the host can start again.' });
    if (busy(uid)) return;
    const bot = match.players.find((p) => p.isBot);
    if (bot) { const m = createMatch({ kind: 'bot', mode: match.mode, difficulty: match.difficulty, ids: [uid], bot: bot.botLevel }); startBot(m); return; }
    match.rematch.add(uid);
    const other = match.players.find((p) => p.id !== uid);
    if (blockedEither(uid, other.id)) return;
    if (match.rematch.has(other.id)) {
      if (busy(other.id) || !isOnline(other.id)) return send(uid, { t: 'toast', text: 'Opponent is no longer available.' });
      match.rematch.clear();
      createMatch({ kind: match.kind === 'tournament' ? 'quick' : match.kind, mode: match.mode, difficulty: match.difficulty, ids: [match.players[0].id, match.players[1].id] });
    } else {
      send(other.id, { t: 'match.rematch_request', matchId, from: uid });
      send(uid, { t: 'toast', text: 'Rematch request sent.' });
    }
  }

  // ---------- bots ----------
  function botMatch(uid, { difficulty = 'normal', botLevel = 'normal', mode = 'classic' } = {}) {
    if (busy(uid)) return err(uid, 'bot', 'in_match');
    leaveAll(uid);
    if (!DIFF_BY_ID[difficulty]) difficulty = 'normal';
    if (!BOT_LEVELS[botLevel]) botLevel = 'normal';
    if (!MODES[mode]) mode = 'classic';
    const m = createMatch({ kind: 'bot', mode, difficulty, ids: [uid], bot: botLevel });
    startBot(m);
  }

  function startBot(match) {
    const bot = match.players.find((p) => p.isBot);
    if (!bot) return;
    const lv = BOT_LEVELS[bot.botLevel];
    let plan = [];
    const step = () => {
      if (match.status === 'countdown') { match.botTimer = setTimeout(step, Math.max(50, match.startAt - Date.now() + 400)); return; }
      if (match.status !== 'playing' || bot.finishedAt || bot.out) return;
      // Legitimate moves only: either the next move of a solver plan, or an occasional random legal move.
      let mv = null;
      if (Math.random() < lv.mistake) {
        const legal = [];
        bot.board.forEach((_, f) => bot.board.forEach((__, t) => { if (pourAmount(bot.board, f, t)) legal.push([f, t]); }));
        if (legal.length) { mv = legal[Math.floor(Math.random() * legal.length)]; plan = []; }
      }
      if (!mv) {
        if (!plan.length) {
          const s = solve(bot.board, { maxNodes: 150000 });
          plan = s ? compactSolution(bot.board, s) : [];
        }
        mv = plan.shift();
      }
      if (!mv) return;
      applyMove(match, bot, bot.lastSeq + 1, mv[0], mv[1]);
      const jitter = 0.6 + Math.random() * 0.8;
      match.botTimer = setTimeout(step, lv.delay * jitter);
    };
    match.botTimer = setTimeout(step, match.startAt - Date.now() + lv.delay);
  }

  // ---------- tournaments (4 players, single elimination) ----------
  function tourView(t) {
    return { code: t.code, hostId: t.hostId, status: t.status, difficulty: t.difficulty, round: t.round, championId: t.championId || null,
      players: t.players.map((id) => brief(players.byId(id))), bracket: t.bracket };
  }
  function sendTour(t) { if (!t) return; const v = tourView(t); for (const id of t.players) send(id, { t: 'tour.state', tour: v }); }
  function tourCreate(uid, { difficulty = 'normal' } = {}) {
    if (busy(uid)) return;
    leaveAll(uid); tourLeave(uid);
    if (!DIFF_BY_ID[difficulty]) difficulty = 'normal';
    const t = { code: newCode(), hostId: uid, difficulty, status: 'waiting', round: 0, players: [uid], bracket: [], createdAt: Date.now() };
    tournaments.set(t.code, t); userTour.set(uid, t.code);
    sendTour(t);
  }
  function tourJoin(uid, code) {
    const t = tournaments.get(String(code || '').toUpperCase());
    if (!t) return err(uid, 'tour', 'not_found');
    if (t.players.includes(uid)) return sendTour(t);
    if (t.status !== 'waiting') return err(uid, 'tour', 'started');
    if (t.players.length >= 4) return err(uid, 'tour', 'full');
    leaveAll(uid); tourLeave(uid);
    t.players.push(uid); userTour.set(uid, t.code);
    sendTour(t);
  }
  function tourLeave(uid) {
    const t = tournaments.get(userTour.get(uid));
    if (!t) return;
    if (t.status !== 'waiting') return; // can't leave mid-bracket; disconnect rules handle it
    userTour.delete(uid);
    if (t.hostId === uid) { for (const id of t.players) { userTour.delete(id); send(id, { t: 'tour.closed' }); } tournaments.delete(t.code); return; }
    t.players = t.players.filter((x) => x !== uid);
    send(uid, { t: 'tour.closed' });
    sendTour(t);
  }
  function tourStart(uid) {
    const t = tournaments.get(userTour.get(uid));
    if (!t || t.hostId !== uid || t.status !== 'waiting') return;
    if (t.players.length !== 4) return err(uid, 'tour', 'need_four');
    if (!t.players.every(isOnline)) return err(uid, 'tour', 'not_ready');
    const order = [...t.players].sort(() => Math.random() - 0.5);
    t.status = 'semis'; t.round = 1;
    t.bracket = [
      { round: 1, a: order[0], b: order[1], winner: null, matchId: null },
      { round: 1, a: order[2], b: order[3], winner: null, matchId: null },
    ];
    for (const slot of t.bracket) {
      const m = createMatch({ kind: 'tournament', mode: 'classic', difficulty: t.difficulty, ids: [slot.a, slot.b], tournament: t });
      m.tournamentRound = 'Semi-final'; slot.matchId = m.id;
    }
    sendTour(t);
  }
  function tourMatchDone(match, winnerId) {
    const t = match.tournament;
    const slot = t.bracket.find((s) => s.matchId === match.id);
    if (slot) slot.winner = winnerId;
    if (t.status === 'semis' && t.bracket.filter((s) => s.round === 1).every((s) => s.winner)) {
      t.status = 'final'; t.round = 2;
      const [s1, s2] = t.bracket;
      const fin = { round: 2, a: s1.winner, b: s2.winner, winner: null, matchId: null };
      t.bracket.push(fin);
      setTimeout(() => {
        const m = createMatch({ kind: 'tournament', mode: 'classic', difficulty: t.difficulty, ids: [fin.a, fin.b], tournament: t });
        m.tournamentRound = 'Final'; fin.matchId = m.id;
        sendTour(t);
      }, 6000);
    } else if (t.status === 'final' && slot?.round === 2) {
      t.status = 'finished'; t.championId = winnerId;
      setTimeout(() => { for (const id of t.players) userTour.delete(id); tournaments.delete(t.code); }, 10 * 60000);
    }
    sendTour(t);
  }

  // ---------- invites ----------
  function inviteFriend(uid, friendId) {
    const room = rooms.get(userRoom.get(uid));
    const t = tournaments.get(userTour.get(uid));
    if (!room && !t) return err(uid, 'invite', 'no_room');
    if (!friendsOf(uid).includes(friendId)) return err(uid, 'invite', 'not_friend');
    if (!isOnline(friendId)) return err(uid, 'invite', 'offline');
    const u = players.byId(uid);
    send(friendId, { t: 'invite', from: brief(u), code: room ? room.code : t.code, kind: room ? 'room' : 'tour' });
    send(uid, { t: 'toast', text: 'Invitation sent.' });
  }

  function err(uid, scope, code) { send(uid, { t: 'error', scope, code }); return null; }

  // ---------- periodic housekeeping ----------
  function tick() {
    const now = Date.now();
    for (const match of matches.values()) {
      if (match.status === 'countdown' && now >= match.startAt) {
        if (match.players.some((p) => !p.connected)) { cancelMatch(match, 'player_missing'); continue; }
        startIfDue(match);
      }
      if (match.status === 'playing') {
        const gone = match.players.filter((p) => !p.connected && now - p.disconnectedAt > config.graceMs);
        if (gone.length === 2) finish(match, { winnerId: null, reason: 'both_disconnected', draw: true });
        else if (gone.length === 1) {
          const winner = match.players.find((p) => p !== gone[0]);
          finish(match, { winnerId: winner.id, reason: 'disconnect', loserFlag: { id: gone[0].id, status: 'disconnected' } });
        } else if (match.endsAt && now >= match.endsAt) finishByComparison(match, 'time_up');
      }
      if (match.endedAt && now - match.endedAt > 5 * 60000) {
        for (const p of match.players) if (userMatch.get(p.id) === match.id) userMatch.delete(p.id);
        matches.delete(match.id);
      }
    }
    for (const room of rooms.values()) {
      if (room.status === 'waiting' && now - room.touchedAt > config.roomExpiryMs) closeRoom(room, 'expired');
      const host = room.members.find((m) => m.id === room.hostId);
      if (room.status === 'waiting' && host && !host.connected && now - host.disconnectedAt > config.graceMs) closeRoom(room, 'host_disconnected');
      for (const m of [...room.members]) {
        if (m.id !== room.hostId && !m.connected && room.status === 'waiting' && now - m.disconnectedAt > config.graceMs) {
          room.members = room.members.filter((x) => x !== m); userRoom.delete(m.id); broadcastRoom(room);
        }
      }
    }
    for (const t of tournaments.values()) if (t.status === 'waiting' && now - t.createdAt > config.roomExpiryMs * 2) {
      for (const id of t.players) { userTour.delete(id); send(id, { t: 'tour.closed' }); }
      tournaments.delete(t.code);
    }
  }
  const timers = [setInterval(tick, 500), setInterval(mmTick, 1000)];

  // ---------- message router ----------
  const limiter = new WeakMap();
  function onMessage(user, ws, raw) {
    // token bucket: 20 msg/s, burst 40
    const now = Date.now();
    const b = limiter.get(ws) || { tokens: 40, at: now };
    b.tokens = Math.min(40, b.tokens + ((now - b.at) / 1000) * 20); b.at = now;
    if (b.tokens < 1) { limiter.set(ws, b); return send(user.id, { t: 'error', scope: 'rate', code: 'rate_limited' }); }
    b.tokens -= 1; limiter.set(ws, b);
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg.t !== 'string') return;
    const uid = user.id;
    switch (msg.t) {
      case 'ping': return send(uid, { t: 'pong', id: msg.id });
      case 'room.create': return void roomCreate(uid, msg);
      case 'room.join': return void roomJoin(uid, msg.code);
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
      case 'match.sync': { const m = activeMatchFor(uid) || matches.get(msg.matchId); if (m && m.players.some((p) => p.id === uid)) send(uid, { t: 'match.state', match: matchView(m, uid) }); return; }
      case 'match.leave': { const m = matches.get(userMatch.get(uid)); if (m && m.endedAt) userMatch.delete(uid); return; }
      case 'tour.create': return tourCreate(uid, msg);
      case 'tour.join': return tourJoin(uid, msg.code);
      case 'tour.leave': return tourLeave(uid);
      case 'tour.start': return tourStart(uid);
      case 'friend.invite': return inviteFriend(uid, msg.friendId);
      default: return;
    }
  }

  // ---------- admin ----------
  function adminSnapshot() {
    return {
      uptimeMs: Date.now() - serverStart, online: sockets.size, queue: [...queue.values()].map((e) => ({ ...e, username: players.byId(e.id)?.username })),
      rooms: [...rooms.values()].map(roomView),
      matches: [...matches.values()].filter((m) => !m.endedAt).map((m) => ({ id: m.id, kind: m.kind, mode: m.mode, difficulty: m.difficulty, status: m.status,
        startedAt: m.startAt, players: m.players.map((p) => ({ id: p.id, username: p.username, moves: p.moves, completed: completedIndices(p.board).length, total: m.puzzle.colors.length, connected: p.connected })) })),
      tournaments: [...tournaments.values()].map(tourView),
      config,
    };
  }
  function setConfig(patch) {
    for (const k of Object.keys(DEFAULT_CONFIG)) {
      if (!(k in patch)) continue;
      const v = patch[k];
      if (k === 'disabledDifficulties') { if (Array.isArray(v)) config[k] = v.filter((d) => DIFF_BY_ID[d]); }
      else if (Number.isFinite(Number(v)) && Number(v) >= 1000 && Number(v) <= 3600000) config[k] = Number(v);
      db.prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)').run(k, JSON.stringify(config[k]));
    }
    return config;
  }
  function kickUser(uid, reason) {
    const ws = sockets.get(uid);
    const mid = userMatch.get(uid);
    if (mid && matches.has(mid)) handleForfeit(uid, { matchId: mid });
    leaveAll(uid);
    if (ws) { try { ws.send(JSON.stringify({ t: 'banned', reason })); ws.close(4003, 'banned'); } catch {} }
  }

  function stop() { timers.forEach(clearInterval); for (const m of matches.values()) clearTimeout(m.botTimer); }

  return { connect, disconnect, onMessage, roomLookup, isOnline, adminSnapshot, setConfig, kickUser, config, stop,
    friendsOf, _state: { rooms, matches, queue, userMatch, tournaments }, notify: send };
}
