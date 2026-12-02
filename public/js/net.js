// Network layer for a serverless backend: REST helper + an ordered polling channel.
// net.send() queues an action; one POST /api/rt at a time carries queued actions and returns
// new events, so actions and events stay strictly ordered. Polls fast during live play.
const listeners = new Map();
let token = null, wantOpen = false, inflight = false, timer = null, since = 0, fails = 0, outbox = [];
const FAST_MS = 350, IDLE_MS = 2500;

export const net = {
  status: 'offline', // offline | connecting | online
  clockOffset: 0,
  rtt: 0,
  fast: false,
  on(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); return () => listeners.get(type).delete(fn); },
  emit(type, msg) { for (const fn of listeners.get(type) || []) fn(msg); for (const fn of listeners.get('*') || []) fn(msg); },
  serverNow: () => Date.now() + net.clockOffset,
  setToken(t) { token = t; },
  setFast(v) { const was = net.fast; net.fast = !!v; if (v && !was) kick(0); },
  connect() { if (wantOpen && net.status !== 'offline') return; wantOpen = true; if (net.status === 'offline') setStatus('connecting'); kick(0); },
  disconnect() { wantOpen = false; clearTimeout(timer); since = 0; outbox = []; setStatus('offline'); },
  send(msg) { if (!wantOpen) return false; outbox.push(msg); kick(0); return true; },
  async api(path, { method = 'GET', body } = {}) {
    const r = await fetch(path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    let data = null; try { data = await r.json(); } catch {}
    if (!r.ok) { const err = new Error((data && data.error) || 'http_' + r.status); err.status = r.status; err.data = data; throw err; }
    return data;
  },
};

function setStatus(s) { if (net.status !== s) { net.status = s; net.emit('status', { status: s }); } }
function kick(delay) {
  if (!wantOpen) return;
  clearTimeout(timer);
  if (inflight) { if (delay === 0) pendingNow = true; return; }
  timer = setTimeout(pump, delay);
}
let pendingNow = false;
async function pump() {
  if (!wantOpen || inflight) return;
  inflight = true; pendingNow = false;
  const msgs = outbox.splice(0, 25);
  const t0 = Date.now();
  let ok = false;
  try {
    const r = await fetch('/api/rt', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: JSON.stringify({ since, msgs }) });
    if (r.status === 401) { wantOpen = false; setStatus('offline'); net.emit('closed', { code: 4401 }); return; }
    if (r.status === 403) { wantOpen = false; const d = await r.json().catch(() => ({})); setStatus('offline'); net.emit('banned', { reason: d.reason }); return; }
    if (!r.ok) throw new Error('http_' + r.status);
    const data = await r.json();
    const rtt = Date.now() - t0;
    net.rtt = rtt;
    const est = data.now + rtt / 2 - Date.now();
    net.clockOffset = net.clockOffset === 0 ? est : net.clockOffset * 0.8 + est * 0.2;
    const firstConnect = net.status !== 'online';
    since = data.cursor; fails = 0; ok = true;
    setStatus('online');
    if (firstConnect) net.emit('welcome', {});
    for (const ev of data.events) net.emit(ev.t, ev);
  } catch {
    outbox.unshift(...msgs); // retry in order; the server de-duplicates by seq
    fails++;
    setStatus(fails > 1 ? 'offline' : 'connecting');
  } finally {
    inflight = false;
    if (wantOpen) {
      const next = !ok ? Math.min(8000, 400 * 2 ** fails) : pendingNow || outbox.length ? 0 : net.fast ? FAST_MS : IDLE_MS;
      timer = setTimeout(pump, document.hidden && !net.fast ? Math.max(next, 4000) : next);
    }
  }
}
window.addEventListener('online', () => kick(0));
document.addEventListener('visibilitychange', () => { if (!document.hidden) kick(0); });
