// Google sign-in: linking, joining two devices, and refusing bad tokens. Google's token check is replaced by a stub.
import test from 'node:test';
import assert from 'node:assert/strict';
process.env.WSB_STORE = 'memory'; process.env.ADMIN_TOKEN = 'test-admin'; process.env.GOOGLE_CLIENT_ID = 'our-client';
const real = globalThis.fetch;
globalThis.fetch = (u, o) => {
  if (!String(u).startsWith('https://oauth2.googleapis.com/')) return real(u, o);
  const [sub, aud = 'our-client'] = decodeURIComponent(String(u).split('id_token=')[1]).split('|');
  return Promise.resolve(sub ? new Response(JSON.stringify({ sub, aud, email: 'someone@example.com', given_name: 'Realname', email_verified: 'true' })) : new Response('{}', { status: 400 }));
};
const { startServer } = await import('../server/index.js');
const { solve, compactSolution } = await import('../shared/engine.js');
const { getLevel } = await import('../shared/levels.js');
let srv, base;
test.before(async () => { srv = await startServer({ port: 0, quiet: true }); base = `http://localhost:${srv.port}`; });
test.after(() => srv.close());
const call = async (token, path, body) => { const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: token ? { authorization: 'Bearer ' + token } : {}, body: body && JSON.stringify(body) }); return { status: r.status, data: await r.json() }; };
const guest = async (username) => (await call(null, '/api/auth/guest', { username })).data;
const play = (token, level, hints = 0) => { const b = getLevel(level).board; return call(token, '/api/journey', { level, moves: compactSolution(b, solve(b)), hints }); };
const google = (token, credential, username) => call(token, '/api/auth/google', { credential, username });

test('a guest links Google and keeps the same player', async () => {
  const g = await guest('Linker'); await play(g.token, 1);
  const r = await google(g.token, 'A');
  assert.equal(r.data.linked, true); assert.equal(r.data.user.id, g.user.id); assert.equal(r.data.user.isGuest, false); assert.deepEqual(r.data.user.journey, { 1: 3 });
  assert.equal((await call(g.token, '/api/me')).status, 200);
});

test('a second device: progress is joined once, best stars win, the guest leaves the leaderboard', async () => {
  const one = await guest('PhoneOne'); await play(one.token, 1, 1); await play(one.token, 2); await google(one.token, 'B');
  const two = await guest('PhoneTwo'); await play(two.token, 1); await play(two.token, 2);
  const r = (await google(two.token, 'B')).data;
  assert.equal(r.merged, true); assert.equal(r.user.id, one.user.id); assert.deepEqual(r.user.journey, { 1: 3, 2: 3 });
  assert.equal(r.user.journeyStars, 6); assert.equal(r.user.xp, 30); // 6 stars x 5, shared stars paid once
  const again = (await google(two.token, 'B')).data; // the retired guest cannot be added twice
  assert.equal(again.merged, false); assert.equal(again.user.xp, 30);
  assert.deepEqual((await call(one.token, '/api/me')).data.journey, { 1: 3, 2: 3 });
  const ids = (await call(r.token, '/api/leaderboard?scope=journey')).data.rows.map((x) => x.id);
  assert.ok(ids.includes(one.user.id)); assert.ok(!ids.includes(two.user.id));
});

test('a new device without a guest gets the account back; no real name or email is stored', async () => {
  const a = (await google(null, 'C')).data; await play(a.token, 1);
  assert.notEqual(a.user.username, 'Realname'); assert.ok(!JSON.stringify(a.user).includes('example.com'));
  const b = (await google(null, 'C')).data;
  assert.equal(b.user.id, a.user.id); assert.deepEqual(b.user.journey, { 1: 3 }); assert.equal(b.merged, false);
});

test('one signed-in account is never merged into or relinked to another', async () => {
  const a = (await google(null, 'D', 'Dee')).data; await play(a.token, 1);
  const b = (await google(a.token, 'E')).data;
  assert.notEqual(b.user.id, a.user.id); assert.deepEqual(b.user.journey, {});
  assert.equal((await google(null, 'D')).data.user.id, a.user.id);
});

test('linking the same Google account on two devices at once makes one account', async () => {
  const x = await guest('RaceX'), y = await guest('RaceY'); await play(x.token, 1); await play(y.token, 2);
  const [p, q] = (await Promise.all([google(x.token, 'F'), google(y.token, 'F')])).map((r) => r.data);
  assert.equal(p.user.id, q.user.id);
  assert.deepEqual((await google(null, 'F')).data.user.journey, { 1: 3, 2: 3 });
});

test('bad or foreign tokens are refused', async () => {
  assert.equal((await google(null, '')).status, 401);
  assert.equal((await google(null, 'G|some-other-app')).status, 401);
});
