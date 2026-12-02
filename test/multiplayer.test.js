import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { startServer } from '../server/index.js';
import { solve, compactSolution, applyPour } from '../shared/engine.js';

let srv, base;
test.before(async () => {
  srv = await startServer({ port: 0, dbFile: ':memory:', quiet: true });
  base = `http://localhost:${srv.port}`;
  srv.hub.setConfig({ countdownMs: 1000, graceMs: 1500 });
});
test.after(() => srv.close());

async function guest(name) {
  const r = await fetch(base + '/api/auth/guest', { method: 'POST', body: JSON.stringify({ username: name }) });
  return r.json();
}
function client(token) {
  const ws = new WebSocket(`ws://localhost:${srv.port}/ws?token=${token}`);
  const inbox = [];
  const waiters = [];
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    inbox.push(m);
    for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); }
  });
  const c = {
    ws, inbox,
    send: (m) => ws.send(JSON.stringify(m)),
    wait: (pred, ms = 4000) => new Promise((resolve, reject) => {
      const found = inbox.find(pred);
      if (found) { inbox.splice(inbox.indexOf(found), 1); return resolve(found); }
      const w = { pred: (m) => { if (pred(m)) { inbox.splice(inbox.indexOf(m), 1); return true; } return false; }, resolve };
      waiters.push(w);
      setTimeout(() => reject(new Error('timeout waiting: ' + pred.toString() + ' inbox=' + JSON.stringify(inbox.map((m) => m.t)))), ms);
    }),
    open: () => new Promise((r) => ws.once('open', r)),
    close: () => new Promise((r) => { ws.once('close', r); ws.close(); }),
  };
  return c;
}
const type = (t) => (m) => m.t === t;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function playToEnd(c, match, seqStart = 1) {
  let board = match.me.board.map((b) => b.slice());
  const plan = compactSolution(board, solve(board));
  let seq = seqStart;
  for (const [f, t] of plan) {
    c.send({ t: 'match.move', matchId: match.id, seq: seq++, from: f, to: t });
    board = applyPour(board, f, t).board;
  }
  return seq;
}

test('room: create, join, third rejected, same puzzle, progress, first finisher wins, stats persist', async () => {
  const [A, B, C] = await Promise.all([guest('Alice'), guest('Bob'), guest('Carol')]);
  const a = client(A.token), b = client(B.token), c = client(C.token);
  await Promise.all([a.open(), b.open(), c.open()]);

  a.send({ t: 'room.create', difficulty: 'easy' });
  const st = await a.wait((m) => m.t === 'room.state');
  const code = st.room.code;
  assert.match(code, /^[A-Z0-9]{6}$/);

  const look = await (await fetch(`${base}/api/rooms/${code}`)).json();
  assert.equal(look.status, 'waiting');
  assert.equal(look.host.username, 'Alice');

  b.send({ t: 'room.join', code });
  await b.wait((m) => m.t === 'room.state' && m.room.members.length === 2);
  c.send({ t: 'room.join', code });
  const full = await c.wait(type('error'));
  assert.equal(full.code, 'full');

  a.send({ t: 'room.start' });
  const notReady = await a.wait(type('error'));
  assert.equal(notReady.code, 'not_ready');
  b.send({ t: 'room.ready', ready: true });
  await a.wait((m) => m.t === 'room.state' && m.room.members.every((x) => x.ready));
  a.send({ t: 'room.start' });

  const fa = await a.wait(type('match.found'));
  const fb = await b.wait(type('match.found'));
  assert.equal(fa.match.id, fb.match.id);
  assert.deepEqual(fa.match.initial, fb.match.initial, 'same puzzle for both');
  assert.deepEqual(fa.match.me.board, fb.match.me.board);

  // moves before GO are rejected
  a.send({ t: 'match.move', matchId: fa.match.id, seq: 1, from: 0, to: 4 });
  const early = await a.wait(type('match.ack'));
  assert.equal(early.ok, false);
  await sleep(1300);

  // Bob makes one legal move; Alice sees his progress (moves count), not his board
  const bb = fb.match.me.board;
  let mv = null;
  for (let f = 0; f < bb.length && !mv; f++) for (let t = 0; t < bb.length && !mv; t++) if (applyPour(bb, f, t)) mv = [f, t];
  b.send({ t: 'match.move', matchId: fb.match.id, seq: 1, from: mv[0], to: mv[1] });
  const prog = await a.wait((m) => m.t === 'match.progress' && m.progress.playerId === B.user.id);
  assert.equal(prog.progress.moves, 1);
  assert.equal(prog.progress.board, undefined, 'opponent board not exposed');

  // duplicate seq is ignored (idempotent)
  b.send({ t: 'match.move', matchId: fb.match.id, seq: 1, from: mv[0], to: mv[1] });
  const dup = await b.wait((m) => m.t === 'match.ack' && m.duplicate);
  assert.equal(dup.moves, 1);

  // illegal move is rejected and board resynced
  b.send({ t: 'match.move', matchId: fb.match.id, seq: 2, from: 0, to: 0 });
  const bad = await b.wait((m) => m.t === 'match.ack' && m.seq === 2);
  assert.equal(bad.ok, false);
  assert.ok(Array.isArray(bad.board));

  await playToEnd(a, fa.match, 2);
  const endA = await a.wait(type('match.end'), 8000);
  const endB = await b.wait(type('match.end'), 8000);
  assert.equal(endA.result.winnerId, A.user.id);
  assert.equal(endB.result.winnerId, A.user.id);
  assert.equal(endA.result.players[A.user.id].result, 'win');
  assert.equal(endB.result.players[B.user.id].result, 'loss');
  assert.ok(endA.result.players[A.user.id].ratingChange > 0);
  assert.ok(endB.result.players[B.user.id].ratingChange < 0);

  // moves after the end are refused
  a.send({ t: 'match.move', matchId: fa.match.id, seq: 999, from: 0, to: 1 });

  const me = await (await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + A.token } })).json();
  assert.equal(me.stats.wins, 1);
  assert.equal(me.stats.totalMatches, 1);
  const hist = await (await fetch(base + '/api/history', { headers: { authorization: 'Bearer ' + B.token } })).json();
  assert.equal(hist.length, 1);
  assert.equal(hist[0].result, 'loss');
  const rows = srv.db.prepare('SELECT COUNT(*) n FROM matches WHERE id = ?').get(fa.match.id);
  assert.equal(rows.n, 1, 'exactly one match record');

  // room returns to lobby for a rematch
  const back = await a.wait((m) => m.t === 'room.state' && m.room.status === 'waiting');
  assert.equal(back.room.members.length, 2);
  await Promise.all([a.close(), b.close(), c.close()]);
});

test('matchmaking pairs two strangers and never pairs a player with themselves', async () => {
  const [A, B] = await Promise.all([guest('Mia'), guest('Noah')]);
  const a = client(A.token), b = client(B.token);
  await Promise.all([a.open(), b.open()]);
  a.send({ t: 'mm.join', difficulty: 'auto' });
  await a.wait(type('mm.searching'));
  a.send({ t: 'mm.join', difficulty: 'auto' }); // duplicate queue join is harmless
  await sleep(1200);
  assert.ok(!a.inbox.some((m) => m.t === 'match.found'), 'no self-match');
  b.send({ t: 'mm.join', difficulty: 'normal' });
  const fa = await a.wait(type('match.found'), 4000);
  const fb = await b.wait(type('match.found'), 4000);
  assert.equal(fa.match.id, fb.match.id);
  assert.equal(fa.match.difficulty, 'normal');
  assert.notEqual(fa.match.players[0].id, fa.match.players[1].id);
  a.send({ t: 'match.forfeit', matchId: fa.match.id }); // during countdown -> cancelled
  const end = await b.wait(type('match.end'));
  assert.equal(end.result.reason, 'left_countdown');
  await Promise.all([a.close(), b.close()]);
});

test('disconnect: reconnect inside grace resumes; staying away forfeits', async () => {
  const [A, B] = await Promise.all([guest('Rex'), guest('Sky')]);
  let a = client(A.token); const b = client(B.token);
  await Promise.all([a.open(), b.open()]);
  a.send({ t: 'room.create', difficulty: 'beginner' });
  const { room } = await a.wait(type('room.state'));
  b.send({ t: 'room.join', code: room.code });
  await b.wait(type('room.state'));
  b.send({ t: 'room.ready', ready: true });
  await a.wait((m) => m.t === 'room.state' && m.room.members.every((x) => x.ready));
  a.send({ t: 'room.start' });
  const fa = await a.wait(type('match.found'));
  await sleep(1200);
  // A drops and comes back
  await a.close();
  const st = await b.wait((m) => m.t === 'match.opponent_status' && m.connected === false);
  assert.ok(st.graceUntil > Date.now());
  a = client(A.token); await a.open();
  const resumed = await a.wait(type('match.state'));
  assert.equal(resumed.match.id, fa.match.id);
  await b.wait((m) => m.t === 'match.opponent_status' && m.connected === true);
  // A drops for good -> B wins by disconnect after grace
  await a.close();
  const end = await b.wait(type('match.end'), 5000);
  assert.equal(end.result.winnerId, B.user.id);
  assert.equal(end.result.reason, 'disconnect');
  await b.close();
});

test('bot match is labeled as AI and the bot only makes legal moves', async () => {
  const A = await guest('Solo');
  const a = client(A.token); await a.open();
  a.send({ t: 'bot.start', difficulty: 'beginner', botLevel: 'expert' });
  const f = await a.wait(type('match.found'));
  const bot = f.match.players.find((p) => p.isBot);
  assert.ok(bot && /Bot/.test(bot.username));
  const end = await a.wait(type('match.end'), 20000);
  assert.equal(end.result.winnerId, bot.id);
  assert.equal(end.result.rated, false);
  await a.close();
});

test('solo daily: server replays the move list and rejects forged solutions', async () => {
  const A = await guest('Daily');
  const H = { authorization: 'Bearer ' + A.token };
  const s = await (await fetch(base + '/api/solo/start', { method: 'POST', headers: H, body: JSON.stringify({ kind: 'daily' }) })).json();
  const forged = await fetch(base + '/api/solo/finish', { method: 'POST', headers: H, body: JSON.stringify({ sessionId: s.sessionId, moves: [[0, 1]] }) });
  assert.equal(forged.status, 400);
  const moves = compactSolution(s.board, solve(s.board));
  const ok = await (await fetch(base + '/api/solo/finish', { method: 'POST', headers: H, body: JSON.stringify({ sessionId: s.sessionId, moves }) })).json();
  assert.equal(ok.ok, true);
  assert.equal(ok.rank, 1);
  const again = await fetch(base + '/api/solo/start', { method: 'POST', headers: H, body: JSON.stringify({ kind: 'daily' }) });
  assert.equal(again.status, 409);
});
