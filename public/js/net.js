// Network layer: REST helper + WebSocket with heartbeat, auto-reconnect and clock-offset estimation.
const listeners = new Map();
let ws = null, token = null, retry = 0, pingTimer = null, wantOpen = false, lastPong = 0;
export const net = {
  status: 'offline', // offline | connecting | online
  clockOffset: 0,    // serverNow - localNow
  rtt: 0,
  on(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); return () => listeners.get(type).delete(fn); },
  emit(type, msg) { for (const fn of listeners.get(type) || []) fn(msg); for (const fn of listeners.get('*') || []) fn(msg); },
  serverNow: () => Date.now() + net.clockOffset,
  setToken(t) { token = t; },
  connect() {
    wantOpen = true;
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
    setStatus('connecting');
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(token)}`);
    ws.onopen = () => { retry = 0; setStatus('online'); lastPong = Date.now(); startPing(); };
    ws.onmessage = (e) => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.now) {
        const est = m.now - Date.now();
        net.clockOffset = net.clockOffset === 0 ? est : net.clockOffset * 0.8 + est * 0.2;
      }
      if (m.t === 'pong') { lastPong = Date.now(); if (m.id) net.rtt = Date.now() - m.id; }
      net.emit(m.t, m);
    };
    ws.onclose = (e) => {
      clearInterval(pingTimer);
      setStatus('offline');
      if (e.code === 4003 || e.code === 4401 || e.code === 4001) { wantOpen = false; net.emit('closed', { code: e.code }); return; }
      if (wantOpen) setTimeout(() => net.connect(), Math.min(8000, 400 * 2 ** retry++));
    };
    ws.onerror = () => {};
  },
  disconnect() { wantOpen = false; ws && ws.close(); },
  send(msg) {
    if (ws && ws.readyState === 1) { ws.send(JSON.stringify(msg)); return true; }
    return false;
  },
  async api(path, { method = 'GET', body } = {}) {
    const r = await fetch(path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    let data = null; try { data = await r.json(); } catch {}
    if (!r.ok) { const err = new Error((data && data.error) || 'http_' + r.status); err.status = r.status; err.data = data; throw err; }
    return data;
  },
};
function setStatus(s) { net.status = s; net.emit('status', { status: s }); }
function startPing() {
  clearInterval(pingTimer);
  pingTimer = setInterval(() => {
    net.send({ t: 'ping', id: Date.now() });
    if (Date.now() - lastPong > 25000 && ws) ws.close(); // dead link -> reconnect
  }, 5000);
}
window.addEventListener('online', () => wantOpen && net.connect());
document.addEventListener('visibilitychange', () => { if (!document.hidden && wantOpen) net.connect(); });
