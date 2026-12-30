// Journey saving and in-match restart, through the real API handler on the in-memory store.
import test from 'node:test';
import assert from 'node:assert/strict';
process.env.WSB_STORE = 'memory'; process.env.ADMIN_TOKEN = 'test-admin';
const { startServer } = await import('../server/index.js');
const { solve, compactSolution, applyPour, replay } = await import('../shared/engine.js');
const { getLevel, starsFor } = await import('../shared/levels.js');
let srv, base;
test.before(async () => {
  srv = await startServer({ port: 0, quiet: true }); base = `http://localhost:${srv.port}`;
  await fetch(base + '/api/admin/config', { method: 'PUT', headers: { 'x-admin-token': 'test-admin' }, body: JSON.stringify({ countdownMs: 1000 }) });
});
test.after(() => srv.close());
const call = async (token, path, body) => { const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: token ? { authorization: 'Bearer ' + token } : {}, body: body && JSON.stringify(body) }); return { status: r.status, data: await r.json() }; };

test('journey: verified, best stars kept, ranked, forged or unknown levels refused', async () => {
  const { token, user } = (await call(null, '/api/auth/guest', { username: 'Mapper' })).data;
  const lv = getLevel(1), moves = compactSolution(lv.board, solve(lv.board));
  const hinted = (await call(token, '/api/journey', { level: 1, moves, hints: 1 })).data;
  assert.equal(hinted.stars, 2); assert.equal(hinted.journeyStars, 2);
  const clean = (await call(token, '/api/journey', { level: 1, moves, hints: 0 })).data;
  assert.equal(clean.stars, starsFor(lv.par, moves.length)); assert.equal(clean.journey[1], 3);
  const again = (await call(token, '/api/journey', { level: 1, moves, hints: 1 })).data;
  assert.equal(again.best, 3); assert.equal(again.journeyStars, 3); assert.equal(again.xp, null);
  assert.equal((await call(token, '/api/journey', { level: 2, moves })).status, 400);
  assert.equal((await call(token, '/api/journey', { level: 999, moves })).status, 404);
  assert.deepEqual((await call(token, '/api/me')).data.journey, { 1: 3 });
  const lb = (await call(token, '/api/leaderboard?scope=journey')).data.rows;
  assert.equal(lb[0].id, user.id); assert.equal(lb[0].value, 3);
});

test('restart in a match: bottles go back, moves still count, and the match can still be won', async () => {
  const { token } = (await call(null, '/api/auth/guest', { username: 'Restarter' })).data;
  let since = Date.now() * 1000 - 1; const got = [];
  const act = (...msgs) => call(token, '/api/act', { msgs });
  const until = async (pred) => { for (let i = 0; i < 80; i++) { await call(token, '/api/beat', {}); const d = (await call(token, '/api/events?since=' + since)).data; since = d.cursor; got.push(...d.events); const k = got.findIndex(pred); if (k >= 0) return got.splice(k, 1)[0]; await new Promise((r) => setTimeout(r, 60)); } throw new Error('timeout ' + pred); };
  await act({ t: 'bot.start', difficulty: 'beginner', botLevel: 'beginner', mode: 'limited' });
  const m = (await until((e) => e.t === 'match.found')).match;
  const plan = compactSolution(m.initial, solve(m.initial)), id = m.id;
  await new Promise((r) => setTimeout(r, Math.max(0, m.startAt - Date.now() + 80)));
  await act({ t: 'match.move', matchId: id, seq: 1, from: plan[0][0], to: plan[0][1] }, { t: 'match.restart', matchId: id, seq: 2 });
  const ack = await until((e) => e.t === 'match.ack' && e.restart);
  assert.deepEqual(ack.board, m.initial); assert.equal(ack.moves, 1);
  let b = m.initial, seq = 3; const msgs = [];
  for (const [f, t] of plan) { msgs.push({ t: 'match.move', matchId: id, seq: seq++, from: f, to: t }); b = applyPour(b, f, t).board; }
  assert.ok(replay(m.initial, plan).solved);
  await act(...msgs);
  const end = await until((e) => e.t === 'match.end');
  assert.equal(end.result.reason, 'completed'); assert.ok(!String(end.result.winnerId).startsWith('bot:'));
});
