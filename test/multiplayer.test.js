// End-to-end tests against the real API handler on the in-memory store, using clients that
// act/beat like the browser and read events through the polling fallback.
import test from 'node:test';
import assert from 'node:assert/strict';
process.env.WSB_STORE = 'memory';
process.env.ADMIN_TOKEN = 'test-admin';
const { startServer } = await import('../server/index.js');
const { solve, compactSolution, applyPour } = await import('../shared/engine.js');

let srv, base;
test.before(async () => {
  srv = await startServer({ port: 0, quiet: true });
  base = `http://localhost:${srv.port}`;
  await fetch(base + '/api/admin/config', { method: 'PUT', headers: { 'x-admin-token': 'test-admin' }, body: JSON.stringify({ countdownMs: 1000, graceMs: 1500, presenceMs: 1500 }) });
});
test.after(async () => { await srv.close(); });

async function guest(name) {
  return (await fetch(base + '/api/auth/guest', { method: 'POST', body: JSON.stringify({ username: name }) })).json();
}
function client(token) {
  const inbox = [], waiters = [], out = [];
  let since = 0, alive = true, busy = false, lastBeat = 0;
  const H = { authorization: 'Bearer ' + token };
  const pump = async () => {
    if (!alive || busy) return;
    busy = true;
    try {
      if (out.length) await fetch(base + '/api/act', { method: 'POST', headers: H, body: JSON.stringify({ msgs: out.splice(0) }) });
      if (Date.now() - lastBeat > 300) { lastBeat = Date.now(); await fetch(base + '/api/beat', { method: 'POST', headers: H, body: '{}' }); }
      const d = await (await fetch(`${base}/api/events?since=${since}`, { headers: H })).json();
      since = d.cursor;
      for (const m of d.events) {
        const w = waiters.find((x) => x.pred(m));
        if (w) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); } else inbox.push(m);
      }
    } finally { busy = false; }
  };
  const iv = setInterval(pump, 60);
  return {
    inbox,
    send: (m) => { out.push(m); },
    wait: (pred, ms = 6000) => new Promise((resolve, reject) => {
      const i = inbox.findIndex(pred);
      if (i >= 0) return resolve(inbox.splice(i, 1)[0]);
      const w = { pred, resolve };
      waiters.push(w);
      setTimeout(() => { if (waiters.includes(w)) reject(new Error('timeout waiting: ' + pred + ' inbox=' + JSON.stringify(inbox.map((m) => m.t)))); }, ms);
    }),
    open: async () => { since = Date.now() * 1000 - 1; await pump(); },
    close: () => { alive = false; clearInterval(iv); },
  };
}
const type = (t) => (m) => m.t === t;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function playToEnd(c, match, seqStart = 1) {
  let board = match.me.board.map((b) => b.slice());
  const plan = compactSolution(board, solve(board));
  let seq = seqStart;
  for (const [f, t] of plan) { c.send({ t: 'match.move', matchId: match.id, seq: seq++, from: f, to: t }); board = applyPour(board, f, t).board; }
  return seq;
}

test('room: create, join, third rejected, same puzzle, progress, first finisher wins, stats persist', async () => {
  const [A, B, C] = await Promise.all([guest('Alice'), guest('Bob'), guest('Carol')]);
  const a = client(A.token), b = client(B.token), c = client(C.token);
  await Promise.all([a.open(), b.open(), c.open()]);

  a.send({ t: 'room.create', difficulty: 'easy' });
  const code = (await a.wait(type('room.state'))).room.code;
  assert.match(code, /^[A-Z0-9]{6}$/);
  const look = await (await fetch(`${base}/api/rooms/${code}`)).json();
  assert.equal(look.status, 'waiting');
  assert.equal(look.host.username, 'Alice');

  b.send({ t: 'room.join', code });
  await b.wait((m) => m.t === 'room.state' && m.room.members.length === 2);
  c.send({ t: 'room.join', code });
  assert.equal((await c.wait(type('error'))).code, 'full');

  a.send({ t: 'room.start' });
  assert.equal((await a.wait(type('error'))).code, 'not_ready');
  b.send({ t: 'room.ready', ready: true });
  await a.wait((m) => m.t === 'room.state' && m.room.members.every((x) => x.ready));
  a.send({ t: 'room.start' });

  const fa = await a.wait(type('match.found'));
  const fb = await b.wait(type('match.found'));
  assert.equal(fa.match.id, fb.match.id);
  assert.deepEqual(fa.match.initial, fb.match.initial, 'same puzzle for both');

  a.send({ t: 'match.move', matchId: fa.match.id, seq: 1, from: 0, to: 4 });
  assert.equal((await a.wait(type('match.ack'))).ok, false, 'moves before GO are rejected');
  await sleep(1200);

  const bb = fb.match.me.board;
  let mv = null;
  for (let f = 0; f < bb.length && !mv; f++) for (let t = 0; t < bb.length && !mv; t++) if (applyPour(bb, f, t)) mv = [f, t];
  b.send({ t: 'match.move', matchId: fb.match.id, seq: 1, from: mv[0], to: mv[1] });
  const prog = await a.wait((m) => m.t === 'match.progress' && m.progress.playerId === B.user.id);
  assert.equal(prog.progress.moves, 1);
  assert.equal(prog.progress.board, undefined, 'opponent board not exposed');

  b.send({ t: 'match.move', matchId: fb.match.id, seq: 1, from: mv[0], to: mv[1] });
  assert.equal((await b.wait((m) => m.t === 'match.ack' && m.duplicate)).moves, 1, 'duplicate seq is idempotent');

  b.send({ t: 'match.move', matchId: fb.match.id, seq: 2, from: 0, to: 0 });
  const bad = await b.wait((m) => m.t === 'match.ack' && m.seq === 2);
  assert.equal(bad.ok, false);
  assert.ok(Array.isArray(bad.board));

  playToEnd(a, fa.match, 2);
  const endA = await a.wait(type('match.end'), 10000);
  const endB = await b.wait(type('match.end'), 10000);
  assert.equal(endA.result.winnerId, A.user.id);
  assert.equal(endB.result.winnerId, A.user.id);
  assert.equal(endB.result.players[B.user.id].result, 'loss');
  assert.ok(endA.result.players[A.user.id].ratingChange > 0);
  assert.ok(endB.result.players[B.user.id].ratingChange < 0);

  const me = await (await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + A.token } })).json();
  assert.equal(me.stats.wins, 1);
  const hist = await (await fetch(base + '/api/history', { headers: { authorization: 'Bearer ' + B.token } })).json();
  assert.equal(hist.length, 1);
  assert.equal(hist[0].result, 'loss');
  assert.ok(await srv.store.get('wsb_matches/' + fa.match.id), 'match record persisted');
  assert.equal((await srv.store.query('wsb_history', { where: [['matchId', '==', fa.match.id]] })).length, 2, 'one history row per player');

  const back = await a.wait((m) => m.t === 'room.state' && m.room.status === 'waiting');
  assert.equal(back.room.members.length, 2);
  a.close(); b.close(); c.close();
});

test('matchmaking pairs two strangers and never pairs a player with themselves', async () => {
  const [A, B] = await Promise.all([guest('Mia'), guest('Noah')]);
  const a = client(A.token), b = client(B.token);
  await Promise.all([a.open(), b.open()]);
  a.send({ t: 'mm.join', difficulty: 'auto' });
  await a.wait(type('mm.searching'));
  a.send({ t: 'mm.join', difficulty: 'auto' });
  await sleep(800);
  assert.ok(!a.inbox.some((m) => m.t === 'match.found'), 'no self-match');
  b.send({ t: 'mm.join', difficulty: 'normal' });
  const fa = await a.wait(type('match.found'));
  const fb = await b.wait(type('match.found'));
  assert.equal(fa.match.id, fb.match.id);
  assert.equal(fa.match.difficulty, 'normal');
  a.send({ t: 'match.forfeit', matchId: fa.match.id });
  assert.equal((await b.wait(type('match.end'))).result.reason, 'left_countdown');
  a.close(); b.close();
});

test('disconnect: coming back inside grace resumes; staying away forfeits', async () => {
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
  a.close(); // stop polling = disconnected
  const st = await b.wait((m) => m.t === 'match.opponent_status' && m.connected === false, 8000);
  assert.ok(st.graceUntil > Date.now());
  a = client(A.token); await a.open();
  const resumed = await a.wait(type('match.state'));
  assert.equal(resumed.match.id, fa.match.id);
  await b.wait((m) => m.t === 'match.opponent_status' && m.connected === true);
  a.close();
  const end = await b.wait(type('match.end'), 10000);
  assert.equal(end.result.winnerId, B.user.id);
  assert.equal(end.result.reason, 'disconnect');
  b.close();
});

test('bot match is labeled as AI and the bot only makes legal moves', async () => {
  const A = await guest('Solo');
  const a = client(A.token); await a.open();
  a.send({ t: 'bot.start', difficulty: 'beginner', botLevel: 'expert' });
  const f = await a.wait(type('match.found'));
  const bot = f.match.players.find((p) => p.isBot);
  assert.ok(bot && /Bot/.test(bot.username));
  const end = await a.wait(type('match.end'), 25000);
  assert.equal(end.result.winnerId, bot.id);
  assert.equal(end.result.rated, false);
  a.close();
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
  assert.equal((await fetch(base + '/api/solo/start', { method: 'POST', headers: H, body: JSON.stringify({ kind: 'daily' }) })).status, 409);
});

test('leaderboard, friends and admin endpoints respond', async () => {
  const [A, B] = await Promise.all([guest('Lee'), guest('Max')]);
  const H = { authorization: 'Bearer ' + A.token };
  assert.equal((await (await fetch(base + '/api/friends', { method: 'POST', headers: H, body: JSON.stringify({ username: 'Max' }) })).json()).status, 'pending');
  await fetch(`${base}/api/friends/${A.user.id}/accept`, { method: 'POST', headers: { authorization: 'Bearer ' + B.token } });
  const f = await (await fetch(base + '/api/friends', { headers: H })).json();
  assert.equal(f.friends.length, 1);
  for (const scope of ['global', 'friends', 'weekly', 'monthly', 'country', 'difficulty', 'daily', 'endless']) {
    const r = await fetch(`${base}/api/leaderboard?scope=${scope}`, { headers: H });
    assert.equal(r.status, 200, scope);
  }
  const ov = await (await fetch(base + '/api/admin/overview', { headers: { 'x-admin-token': 'test-admin' } })).json();
  assert.ok(ov.registered >= 2);
  assert.equal((await fetch(base + '/api/admin/overview')).status, 401);
});
