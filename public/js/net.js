// Network layer.
//  - Actions: net.send(msg) queues; POST /api/act sends them in order (one request in flight).
//  - Heartbeat: POST /api/beat (presence + server housekeeping: countdowns, bots, timeouts).
//  - Events: pushed by Firestore (onSnapshot on wsb_inbox/{uid}/ev). If the server has no
//    Firebase (memory-mode dev), GET /api/events is polled instead.
const listeners = new Map();
let token = null, uid = null, wantOpen = false, fbConfig = null;
let outbox = [], sending = false, beatTimer = null, pollTimer = null, unsub = null, fails = 0;
let since = 0;
const seen = new Set();
const FB = 'https://www.gstatic.com/firebasejs/11.0.2/';

export const net = {
  status: 'offline', clockOffset: 0, rtt: 0, fast: false, transport: 'none',
  on(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); return () => listeners.get(type).delete(fn); },
  emit(type, msg) { for (const fn of listeners.get(type) || []) fn(msg); for (const fn of listeners.get('*') || []) fn(msg); },
  serverNow: () => Date.now() + net.clockOffset,
  setToken(t) { token = t; },
  hasToken: () => !!token,
  setFirebase(cfg) { fbConfig = cfg; },
  setFast(v) { const was = net.fast; net.fast = !!v; if (v && !was && wantOpen) beat(); },
  async connect(userId) {
    if (userId) uid = userId;
    if (wantOpen) return;
    wantOpen = true; setStatus('connecting');
    since = Math.floor((net.serverNow() - 1500) * 1000);
    await beat();
    startEvents();
  },
  disconnect() {
    wantOpen = false; clearTimeout(beatTimer); clearTimeout(pollTimer); unsub?.(); unsub = null; outbox = [];
    setStatus('offline');
  },
  send(msg) { if (!wantOpen) return false; outbox.push(msg); flush(); return true; },
  async api(path, { method = 'GET', body } = {}) {
    const r = await fetch(path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    let data = null; try { data = await r.json(); } catch {}
    if (!r.ok) { const err = new Error((data && data.error) || 'http_' + r.status); err.status = r.status; err.data = data; throw err; }
    return data;
  },
};

function setStatus(s) { if (net.status !== s) { net.status = s; net.emit('status', { status: s }); } }
function clock(serverNow, t0) {
  const rtt = Date.now() - t0; net.rtt = rtt;
  const est = serverNow + rtt / 2 - Date.now();
  net.clockOffset = net.clockOffset === 0 ? est : net.clockOffset * 0.8 + est * 0.2;
}
async function post(path, body) {
  const t0 = Date.now();
  const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: JSON.stringify(body || {}) });
  if (r.status === 401) { wantOpen = false; setStatus('offline'); net.emit('closed', { code: 4401 }); throw new Error('unauthorized'); }
  if (r.status === 403) { wantOpen = false; const d = await r.json().catch(() => ({})); setStatus('offline'); net.emit('banned', { reason: d.reason }); throw new Error('banned'); }
  if (!r.ok) throw new Error('http_' + r.status);
  const d = await r.json();
  if (d.now) clock(d.now, t0);
  return d;
}

async function flush() {
  if (sending || !outbox.length || !wantOpen) return;
  sending = true;
  const msgs = outbox.splice(0, 25);
  try { await post('/api/act', { msgs }); fails = 0; setStatus('online'); }
  catch (e) { if (wantOpen) { outbox.unshift(...msgs); fails++; setStatus('connecting'); await new Promise((r) => setTimeout(r, Math.min(4000, 300 * 2 ** fails))); } }
  finally { sending = false; if (outbox.length) flush(); }
}

let firstBeat = true;
async function beat() {
  clearTimeout(beatTimer);
  if (!wantOpen) return;
  try {
    await post('/api/beat');
    fails = 0;
    const was = net.status;
    setStatus('online');
    if (firstBeat || was !== 'online') { firstBeat = false; net.emit('welcome', {}); }
  } catch { fails++; setStatus(fails > 1 ? 'offline' : 'connecting'); }
  if (wantOpen) beatTimer = setTimeout(beat, net.fast ? 1000 : document.hidden ? 8000 : 4000);
}

function deliver(ev) { net.emit(ev.t, ev); }

async function startEvents() {
  if (fbConfig) {
    try { await startFirestore(); net.transport = 'firestore'; return; }
    catch (e) { console.warn('Firestore listener unavailable, falling back to polling', e); }
  }
  net.transport = 'poll';
  pollEvents();
}

async function startFirestore() {
  const [{ initializeApp, getApps }, auth, fs] = await Promise.all([import(FB + 'firebase-app.js'), import(FB + 'firebase-auth.js'), import(FB + 'firebase-firestore.js')]);
  const app = getApps()[0] || initializeApp(fbConfig);
  const a = auth.getAuth(app);
  await a.authStateReady();
  if (a.currentUser?.uid !== uid) {
    const { firebaseToken } = await post('/api/auth/firebase');
    await auth.signInWithCustomToken(a, firebaseToken);
  }
  const db = fs.getFirestore(app);
  const q = fs.query(fs.collection(db, 'wsb_inbox', uid, 'ev'), fs.where('at', '>', since), fs.orderBy('at'));
  await new Promise((resolve, reject) => {
    let first = true;
    unsub = fs.onSnapshot(q, (snap) => {
      for (const ch of snap.docChanges()) {
        if (ch.type !== 'added' || seen.has(ch.doc.id)) continue;
        seen.add(ch.doc.id);
        if (seen.size > 2000) seen.clear();
        const d = ch.doc.data();
        try { deliver(JSON.parse(d.p)); } catch {}
      }
      if (first) { first = false; resolve(); }
    }, (err) => { if (first) reject(err); else { console.warn('listener error', err); setStatus('connecting'); restartListener(); } });
  });
}
function restartListener() {
  unsub?.(); unsub = null;
  setTimeout(() => wantOpen && startFirestore().catch(() => pollEvents()), 2000);
}

async function pollEvents() {
  clearTimeout(pollTimer);
  if (!wantOpen) return;
  try {
    const r = await net.api('/api/events?since=' + since);
    since = r.cursor;
    for (const ev of r.events) deliver(ev);
  } catch {}
  pollTimer = setTimeout(pollEvents, net.fast ? 350 : 2500);
}

window.addEventListener('online', () => { if (wantOpen) { beat(); flush(); } });
document.addEventListener('visibilitychange', () => { if (!document.hidden && wantOpen) beat(); });
