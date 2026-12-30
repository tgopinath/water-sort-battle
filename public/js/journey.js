// Journey progress: { level: stars }. Kept on this device per player, sent to the game server
// (which replays the moves), and mirrored to the player's Baniantree account through the games-site SDK.
import { net } from './net.js';
import { LEVEL_COUNT, WORLDS, WORLD_SIZE, totalStars } from '/shared/levels.js';

const read = (k, d) => { try { return JSON.parse(localStorage.getItem('wsb.' + k)) ?? d; } catch { return d; } };
const write = (k, v) => { try { localStorage.setItem('wsb.' + k, JSON.stringify(v)); } catch {} };
let uid = null, stars = {}, queue = [], flushing = false, onChange = () => {};

const merge = (other) => {
  let changed = false;
  for (const [k, v] of Object.entries(other || {})) {
    const n = Number(k);
    if (Number.isInteger(n) && n >= 1 && n <= LEVEL_COUNT && [1, 2, 3].includes(v) && (stars[n] || 0) < v) { stars[n] = v; changed = true; }
  }
  if (changed) write('journey.' + uid, stars);
  return changed;
};

export const journey = {
  /** Switch to a player. `carryFrom` moves an offline player's progress to their new account. */
  use(id, serverStars, carryFrom) {
    if (id !== uid) {
      uid = id; stars = read('journey.' + id, {}); queue = read('journeyQ.' + id, []);
      if (carryFrom) { merge(read('journey.' + carryFrom, {})); queue = [...read('journeyQ.' + carryFrom, []), ...queue]; write('journeyQ.' + uid, queue); }
    }
    merge(serverStars);
    journey.flush();
  },
  onChange(fn) { onChange = fn; },
  stars: (n) => stars[n] || 0,
  total: () => totalStars(stars),
  cleared: () => Object.keys(stars).length,
  /** First level not cleared yet (the last level once everything is done). */
  next() { for (let n = 1; n <= LEVEL_COUNT; n++) if (!stars[n]) return n; return LEVEL_COUNT; },
  open: (n) => n === 1 || !!stars[n - 1] || !!stars[n],
  worldDone(w) { for (let n = w * WORLD_SIZE + 1; n <= (w + 1) * WORLD_SIZE; n++) if (!stars[n]) return false; return true; },
  /** Records a finish. Returns true when it is a new best for the level. */
  record(level, got, moves, hints) {
    const better = merge({ [level]: got });
    if (better) {
      queue = queue.filter((q) => q.level !== level); queue.push({ level, moves, hints }); write('journeyQ.' + uid, queue);
      journey.flush(); account.sync();
    }
    return better;
  },
  async flush() {
    if (flushing || !queue.length || !net.hasToken()) return;
    flushing = true;
    try {
      while (queue.length) {
        const q = queue[0], who = uid;
        try { await net.api('/api/journey', { method: 'POST', body: q }); }
        catch (e) { if (!(e.status >= 400 && e.status < 500) || e.status === 401 || e.status === 429) break; }
        if (who !== uid) break;
        queue = queue.filter((x) => x !== q); write('journeyQ.' + uid, queue);
      }
    } finally { flushing = false; }
  },
};
window.addEventListener('online', () => journey.flush());

// ---------- Baniantree account (games.baniantreee.com) ----------
const sdk = () => window.Baniantree;
export const account = {
  async start() {
    if (!sdk()) { document.getElementById('bt-sdk')?.addEventListener('load', () => sdk() && account.start(), { once: true }); return; }
    try { const d = await sdk().load(); if (d?.v === 1 && merge(d.stars)) onChange(); account.sync(); } catch {}
  },
  sync() {
    if (!sdk() || !journey.cleared()) return;
    try { sdk().save({ v: 1, stars }); sdk().score(journey.total()); } catch {}
  },
  trophy(id, title, emoji) { try { sdk()?.trophy(id, title, emoji); } catch {} },
  checkJourney() {
    if (journey.cleared() >= 1) account.trophy('first-pour', 'First Pour', '🧪');
    WORLDS.forEach((w, i) => { if (journey.worldDone(i)) account.trophy('world-' + w.id, w.name + ' cleared', '🌈'); });
    if (journey.total() >= 100) account.trophy('stars-100', '100 Stars', '⭐');
    if (journey.total() >= LEVEL_COUNT * 3) account.trophy('stars-all', 'Every Star', '👑');
  },
};
