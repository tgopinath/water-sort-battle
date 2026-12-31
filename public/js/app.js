// Colour Pour Challenge — app shell, screens and game controllers.
import { net } from './net.js';
import { autoGoogleToken, googleToken, googleSupport, googleSignOut, warmGoogle } from './google.js';
import { sound } from './sound.js';
import { BoardView } from './board.js';
import { confetti } from './fx.js';
import { t, setLang } from './i18n.js';
import { journey, account } from './journey.js';
import { getLevel, LEVEL_COUNT, WORLDS, WORLD_SIZE, worldOf, starGoals, starsFor } from '/shared/levels.js';
import {
  applyPour, isSolved, completedIndices, progressPercent, generatePuzzle, DIFFICULTIES, DIFF_BY_ID, cloneBoard, MODES, colorCount, hintFor, isStuck,
} from '/shared/engine.js';

// ---------- state ----------
const $app = document.getElementById('app');
const store = {
  get(k, d) { try { const v = localStorage.getItem('wsb.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('wsb.' + k, JSON.stringify(v)); } catch {} },
};
const DEFAULT_SETTINGS = { sound: true, music: false, vibration: true, sfxVolume: 0.8, musicVolume: 0.4, theme: 'dark', lang: 'en',
  quality: 'high', reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches, symbols: false, notifications: false, lastDifficulty: 'normal' };
const S = {
  token: store.get('token', null), user: null, config: null, settings: { ...DEFAULT_SETTINGS, ...store.get('settings', {}) },
  room: null, tour: null, match: null, mm: null, game: null, friends: null, lbScope: 'global', lbDiff: 'normal',
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const art = (n, cls = '') => `<img class="art ${cls}" src="/img/${n}.webp" alt="" draggable="false">`;
const starRow = (n, cls = '') => `<span class="stars ${cls}" aria-label="${n} of 3 stars">${[1, 2, 3].map((k) => art('star', k <= n ? '' : 'off')).join('')}</span>`;
const fmtTime = (ms) => { if (ms == null) return '—'; const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const flagOf = (cc) => cc ? String.fromCodePoint(...[...cc].map((c) => 127397 + c.charCodeAt(0))) : '';
const COUNTRIES = 'AR AU BD BR CA CN DE EG ES FR GB ID IN IT JP KE KR LK MX MY NG NL NP NZ PH PK PL RU SA SE SG TH TR UA US VN ZA'.split(' ');

function applySettings() {
  const s = S.settings;
  document.documentElement.dataset.theme = s.theme;
  document.documentElement.classList.toggle('reduced', !!s.reducedMotion);
  setLang('en'); // on-screen languages come from the shared switcher in /lang
  if (s.lang && s.lang !== 'en') { if (!localStorage.getItem('bt.lang')) window.BTLang?.set(s.lang); s.lang = 'en'; }
  sound.configure({ sound: s.sound, music: s.music, vibration: s.vibration, sfxVolume: s.sfxVolume, musicVolume: s.musicVolume });
  S.game?.board?.setSettings({ quality: s.quality, reducedMotion: s.reducedMotion, symbols: s.symbols });
  document.querySelector('meta[name=theme-color]').content = s.theme === 'light' ? '#efeaff' : '#120c2b';
}
function saveSettings(patch) { Object.assign(S.settings, patch); store.set('settings', S.settings); applySettings(); }

// ---------- toasts / overlays ----------
function toast(text, { err = false, action, ms = 3200 } = {}) {
  const el = document.createElement('div');
  el.className = 'toast' + (err ? ' err' : '');
  el.innerHTML = `<div class="grow">${esc(text)}</div>`;
  if (action) { const b = document.createElement('button'); b.className = 'btn sm violet'; b.textContent = action.label; b.onclick = () => { action.run(); el.remove(); }; el.append(b); }
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), action ? ms * 2.5 : ms);
}
let overlayEl = null;
function overlay(html, { bottom = false, dismiss = true, onClose } = {}) {
  closeOverlay();
  overlayEl = document.createElement('div');
  overlayEl.className = 'overlay' + (bottom ? ' bottom' : '');
  overlayEl.innerHTML = html;
  overlayEl.onclick = (e) => { if (dismiss && e.target === overlayEl) { closeOverlay(); onClose?.(); } };
  overlayEl._back = () => { if (dismiss) { closeOverlay(); onClose?.(); } else overlayEl.querySelector('[data-x]')?.click(); };
  document.body.append(overlayEl);
  return overlayEl;
}
function closeOverlay() { overlayEl?.remove(); overlayEl = null; }

const ERRORS = {
  invalid: 'That room code is not valid.', not_found: 'No room with that code.', full: 'Room Full — this match already has two players.',
  started: 'That match has already started.', host_disconnected: 'The host has disconnected.', kicked: 'You were removed from this room.',
  in_match: 'Finish your current match first.', not_ready: 'Both players must be ready.', need_two: 'Waiting for a second player.',
  need_four: 'A tournament needs exactly 4 players.', cooldown: 'Matchmaking paused for a few minutes after leaving several matches early.',
  rate_limited: 'Slow down a little.', offline: 'That friend is offline.', no_room: 'Create a room first, then invite.', not_friend: 'Only friends can be invited.',
  expired: 'The room expired.', host_left: 'The host closed the room.', left: 'You left the room.',
};

// ---------- difficulty picker ----------
function pickDifficulty({ title = t('difficulty'), modes = false, bots = false, cta = 'Continue', autoOption = false } = {}) {
  return new Promise((resolve) => {
    let diff = autoOption ? 'auto' : S.settings.lastDifficulty, mode = 'classic', bot = 'normal';
    const diffs = S.config?.difficulties || DIFFICULTIES;
    const draw = () => {
      const el = overlay(`<div class="sheet stack">
        <h3>${esc(title)}</h3>
        <div class="diffgrid">${autoOption ? `<button data-d="auto" class="${diff === 'auto' ? 'on' : ''}"><b>Auto</b><span>by rating</span></button>` : ''}
          ${diffs.map((d) => `<button data-d="${d.id}" class="${d.id === diff ? 'on' : ''}"><b>${d.name}</b><span>${d.colors} colours · ${d.colors + d.empty} bottles${d.mystery ? ' · ❓' : ''}</span></button>`).join('')}</div>
        ${modes ? `<div class="field"><label>${t('mode')}</label><div class="seg">${Object.entries(MODES).map(([k, v]) => `<button data-m="${k}" class="${k === mode ? 'on' : ''}">${v}</button>`).join('')}</div>
          <div class="small muted">${modeHelp(mode)}</div></div>` : ''}
        ${bots ? `<div class="field"><label>AI opponent</label><div class="seg">${Object.entries(S.config?.bots || {}).map(([k, v]) => `<button data-b="${k}" class="${k === bot ? 'on' : ''}">🤖 ${v}</button>`).join('')}</div></div>` : ''}
        <div class="row"><button class="btn ghost grow" data-x>${t('cancel')}</button><button class="btn primary grow" data-go>${esc(cta)}</button></div>
      </div>`, { bottom: true, onClose: () => resolve(null) });
      el.querySelectorAll('[data-d]').forEach((b) => b.onclick = () => { diff = b.dataset.d; draw(); });
      el.querySelectorAll('[data-m]').forEach((b) => b.onclick = () => { mode = b.dataset.m; draw(); });
      el.querySelectorAll('[data-b]').forEach((b) => b.onclick = () => { bot = b.dataset.b; draw(); });
      el.querySelector('[data-x]').onclick = () => { closeOverlay(); resolve(null); };
      el.querySelector('[data-go]').onclick = () => { closeOverlay(); if (diff !== 'auto') saveSettings({ lastDifficulty: diff }); resolve({ difficulty: diff, mode, bot }); };
    };
    draw();
  });
}
const modeHelp = (m) => ({ classic: 'First to sort every bottle wins. 5 undos.', speed: 'Beat the clock. When time is up, most bottles completed wins.',
  limited: 'A fixed number of moves each — plan carefully. No undo.', bo3: 'Three different puzzles. First to two wins takes the series.' }[m]);

// ---------- shell ----------
const TABS = [['play', '🎮'], ['ranks', '🏆'], ['friends', '👥'], ['profile', '🙂']];
function shell(title, body, { tab = null, back = false, full = false, actions = '' } = {}) {
  $app.innerHTML = `
    <header class="appbar">
      ${back ? `<button class="iconbtn" data-a="back" aria-label="Back">‹</button>` : ''}
      <h1>${title}</h1>
      <span class="conn ${net.status}" id="conn"><i></i>${net.status === 'online' ? 'Online' : net.status === 'connecting' ? 'Connecting' : 'Offline'}</span>
      ${actions}
    </header>
    <main class="${full ? 'full' : ''}">${body}</main>
    ${tab ? `<nav class="tabs"><div class="inner">${TABS.map(([k, ic]) => `<button data-a="tab" data-v="${k}" class="${k === tab ? 'on' : ''}"><b>${ic}</b>${t(k)}${k === 'friends' && S.friends?.incoming?.length ? `<span class="badge">${S.friends.incoming.length}</span>` : ''}</button>`).join('')}</div></nav>` : ''}`;
  document.body.classList.toggle('hide-tabs', !tab);
}
function avatar(p, lg = false, online) {
  return `<div class="avatar ${lg ? 'lg' : ''}">${esc(p.avatar || '🙂')}${online !== undefined ? `<i class="dot ${online ? 'on' : ''}"></i>` : ''}</div>`;
}
function playerLine(p, extra = '') {
  return `${avatar(p, false, p.online)}<div class="grow"><div><b>${esc(p.username)}</b> ${p.country ? flagOf(p.country) : ''}</div>
    <div class="small muted">Lv ${p.level ?? '–'} · ${p.rating ?? ''} <span class="tier ${p.tier}">${esc(p.tier || '')}</span></div></div>${extra}`;
}

// ---------- router ----------
const routes = {};
function go(path, replace = false) {
  if (location.hash === '#' + path) return render();
  if (replace) { history.replaceState(null, '', '#' + path); render(); } else location.hash = path; // hashchange renders
}
window.addEventListener('hashchange', () => render());
function current() { return (location.hash.slice(1) || '/play').split('/').filter(Boolean); }
function render() {
  if (!S.user) return onboarding();
  const [r, ...rest] = current();
  net.setFast(['match', 'room', 'mm', 'tour', 'join'].includes(r) || !!S.room || !!S.tour || !!S.mm);
  if (S.game?.online && !S.game.ended && r !== 'match') { // Android back during a live match -> confirm instead of silently leaving
    history.pushState(null, '', '#/match'); actions.forfeit(); return;
  }
  if (S.game && r !== 'match' && r !== 'solo') endGameView();
  if (r !== 'match' && r !== 'solo') closeOverlay();
  (routes[r] || routes.play)(...rest);
}
document.addEventListener('click', (e) => {
  const a = e.target.closest('[data-a]');
  if (!a) return;
  sound.unlock();
  const h = actions[a.dataset.a];
  if (h) { e.preventDefault(); h(a.dataset.v, a); }
});
const actions = {
  back: () => (history.length > 1 ? history.back() : go('/play')),
  tab: (v) => go('/' + v),
};

// Android app: the phone's back button closes a popup, asks before leaving a live match, steps back a screen, or puts the app away.
const nativeApp = window.Capacitor?.isNativePlatform?.() ? window.Capacitor.Plugins?.App : null;
nativeApp?.addListener('backButton', () => {
  const [r] = current();
  if (S.game?.ended) return actions.forfeit();
  if (overlayEl) return overlayEl._back();
  if (S.game) return actions.forfeit();
  if (!S.user || r === 'play') return nativeApp.minimizeApp();
  if (['ranks', 'friends', 'profile'].includes(r)) return go('/play', true);
  actions.back();
});

// ---------- onboarding ----------
function onboarding() {
  document.body.classList.add('hide-tabs');
  $app.innerHTML = `<main><div class="stack" style="max-width:420px;margin:calc(16px + var(--safe-top)) auto 0;text-align:center">
    <img class="heroimg" src="/img/hero.webp" width="1152" height="645" alt="">
    <h1 style="font-size:34px;margin:4px 0 0" class="logo">Colour Pour Challenge</h1>
    <p class="muted" style="margin:0">Pour, sort and race. 120 levels on your own, or the same puzzle against a friend.</p>
    <div class="field" style="text-align:left"><label for="nm">Choose a player name</label>
      <input id="nm" class="input" maxlength="18" placeholder="e.g. FizzyPotion" autocomplete="nickname"></div>
    <button class="btn primary block" id="guest">Play</button>
    <div id="gbtn"></div>
    <p class="small muted" style="margin:0">Play right away, or use Google to keep your progress on every device.</p>
  </div></main>`;
  document.getElementById('guest').onclick = async () => {
    sound.unlock();
    try {
      const r = await net.api('/api/auth/guest', { method: 'POST', body: { username: document.getElementById('nm').value } });
      signedIn(r.token, r.user);
    } catch { // no connection: start on this device, get an account later
      S.user = { id: 'local', local: true, username: document.getElementById('nm').value.trim() || 'Player', avatar: '🙂', level: 1, xp: 0, rating: 1000, tier: 'Bronze', isGuest: true, stats: {} };
      store.set('lastUser', S.user); journey.use('local'); go('/play', true); toast('You are offline. Journey and Practice work; racing starts once you are back online.');
    }
  };
  renderGoogle(document.getElementById('gbtn'));
  if (S.config?.google) autoGoogleToken().then((token) => { if (token && !S.user) actions.google(null, null, token); });
}
function signedIn(token, user, carry = S.user?.local ? 'local' : null) {
  if (S.user && S.user.id !== user.id) { net.disconnect(); S.room = S.tour = S.mm = null; } // events must follow the new player
  S.token = token; S.user = user; store.set('token', token); store.set('lastUser', user);
  net.setToken(token); net.connect(user.id); journey.use(user.id, user.journey, carry); account.start();
  if (!location.hash || location.hash === '#') go('/play', true); else render();
}
/** An offline player gets a real guest account as soon as the server answers. */
let upgrading = false;
async function upgradeLocal() {
  if (!S.user?.local || upgrading || S.game) return;
  upgrading = true;
  try { const r = await net.api('/api/auth/guest', { method: 'POST', body: { username: S.user.username } }); signedIn(r.token, r.user); } catch {} finally { upgrading = false; }
}
window.addEventListener('online', upgradeLocal);
const G_LOGO = '<svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59a14.5 14.5 0 0 1 0-9.18l-7.98-6.19a24 24 0 0 0 0 21.56l7.98-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>';
function renderGoogle(el) {
  if (!el || !S.config?.google) return; // offline: nothing to sign in to
  if (googleSupport() === 'update') { el.innerHTML = '<div class="small muted">Get the newest version of the app to sign in with Google.</div>'; return; }
  warmGoogle(S.config.google)?.catch(() => {});
  el.innerHTML = `<button class="btn google block" data-a="google">${G_LOGO}<span>Continue with Google</span></button>`;
}
let signingIn = false;
actions.lang = () => window.BTLang?.open();
window.addEventListener('bt:lang', () => { if (document.querySelector('[data-a="lang"]')) render(); });

actions.google = async (_, btn, ready) => {
  if (signingIn && nativeApp) return; // on the web a second tap reopens the popup (Google reports a closed one only after some seconds)
  signingIn = true; btn?.setAttribute('aria-busy', 'true');
  try {
    const credential = ready || await googleToken(S.config?.google);
    if (!credential) return;
    await journey.flush(); // stars earned on this device reach the server before the two are joined
    const from = S.user?.isGuest ? S.user.id : null, username = document.getElementById('nm')?.value || S.user?.username;
    const r = await net.api('/api/auth/google', { method: 'POST', body: { credential, username } });
    if (r.token) signedIn(r.token, r.user, from);
    else { S.user = r.user; store.set('lastUser', r.user); journey.use(r.user.id, r.user.journey); render(); }
    toast(r.linked ? 'Google linked. Your progress now follows you.' : r.merged || from === 'local' ? 'Signed in. Progress from this device was added.' : `Welcome, ${r.user.username}!`);
  } catch (e) {
    console.warn('google sign-in', e);
    const blocked = /popup-blocked/.test(e?.code || '');
    toast(blocked ? 'Your browser blocked the Google window. Allow pop-ups and try again.' : e?.message === 'banned' ? 'This account is suspended.' : 'Google sign-in did not finish. Please try again.', { err: true });
  } finally { signingIn = false; btn?.removeAttribute('aria-busy'); }
};

// ---------- home ----------
routes.play = async () => {
  const u = S.user, st = u.stats || {}, jn = journey.cleared();
  shell(`<span class="logo">Colour Pour Challenge</span>`, `
    <div class="card row" style="margin-top:6px">
      ${avatar(u, true)}
      <div class="grow"><div style="font-size:18px;font-weight:600">${esc(u.username)} ${u.country ? flagOf(u.country) : ''}</div>
        <div class="small muted">Level ${u.level} · ${u.rating} <span class="tier ${u.tier}">${u.tier}</span></div>
        <div class="small muted">${st.wins || 0}W · ${st.losses || 0}L · ${st.winRate || 0}% win</div></div>
      <button class="iconbtn" data-a="settings" aria-label="Settings">⚙️</button>
    </div>
    ${S.room ? `<button class="btn violet block" style="margin-top:12px" data-a="toroom">↩ Back to room ${S.room.code}</button>` : ''}
    ${S.tour ? `<button class="btn violet block" style="margin-top:12px" data-a="totour">↩ Back to tournament ${S.tour.code}</button>` : ''}
    <button class="jhero" data-a="journeyPlay" style="margin-top:14px">
      <img src="/img/hero.webp" alt="" draggable="false">
      <span class="jtext"><b>${t('journey')}</b><span>${jn > 0 ? `Level ${journey.next()} · ${WORLDS[worldOf(journey.next())].name}` : `${LEVEL_COUNT} levels · ${WORLDS.length} worlds`}</span></span>
      <span class="jgo">${jn > 0 ? t('continue') : t('play')}</span>
    </button>
    <div class="grid2 home-grid" style="margin-top:12px">
      <button class="tile quick" data-a="quick">${art('quick')}<div><b>${t('quick')}</b><br><span>${t('quickSub')}</span></div></button>
      <button class="tile" data-a="journeyMap">${art('journey')}<div><b>${t('map')}</b><br><span>⭐ ${journey.total()} / ${LEVEL_COUNT * 3}</span></div></button>
      <button class="tile" data-a="friendsRoom">${art('friends')}<div><b>${t('withFriends')}</b><br><span>${t('withFriendsSub')}</span></div></button>
      <button class="tile" data-a="joinRoom">${art('join')}<div><b>${t('join')}</b><br><span>${t('joinSub')}</span></div></button>
      <button class="tile" data-a="daily">${art('daily')}<div><b>${t('daily')}</b><br><span id="dailySub">${t('dailySub')}</span></div></button>
      <button class="tile" data-a="practice">${art('practice')}<div><b>${t('practice')}</b><br><span>${t('practiceSub')}</span></div></button>
      <button class="tile" data-a="bot">${art('bot')}<div><b>${t('bots')}</b><br><span>${t('botsSub')}</span></div></button>
      <button class="tile" data-a="endless">${art('endless')}<div><b>${t('endless')}</b><br><span>${t('endlessSub')}</span></div></button>
      <button class="tile" data-a="tour">${art('tour')}<div><b>${t('tour')}</b><br><span>${t('tourSub')}</span></div></button>
    </div>`, { tab: 'play' });
  net.api('/api/daily').then((d) => { const el = document.getElementById('dailySub'); if (el) el.textContent = d.done ? `Done today ✓ · ${DIFF_BY_ID[d.difficulty].name}` : `${DIFF_BY_ID[d.difficulty].name} · ${d.players} played`; }).catch(() => {});
  refreshMe();
};
async function refreshMe() {
  if (!S.token) return upgradeLocal();
  try { const me = await net.api('/api/me'); const changed = JSON.stringify(me) !== JSON.stringify(S.user); S.user = me; store.set('lastUser', me); journey.use(me.id, me.journey); if (changed && current()[0] === 'play') routes.play(); } catch (e) { if (e.status === 401) signOut(); }
}
function signOut() { googleSignOut(); store.set('token', null); store.set('lastUser', null); S.token = null; S.user = null; net.disconnect(); render(); }

Object.assign(actions, {
  settings: () => go('/settings'), history: () => go('/history'), toroom: () => go('/room'), totour: () => go('/tour'),
  quick: async () => {
    if (!online()) return;
    const r = await pickDifficulty({ title: 'Quick Match', autoOption: true, cta: 'Find opponent' });
    if (!r) return;
    S.mm = { difficulty: r.difficulty, since: Date.now(), elapsed: 0 };
    net.send({ t: 'mm.join', difficulty: r.difficulty });
    go('/mm');
  },
  friendsRoom: async () => {
    if (!online()) return;
    const r = await pickDifficulty({ title: t('withFriends'), modes: true, cta: 'Create Room' });
    if (r) { net.send({ t: 'room.create', difficulty: r.difficulty, mode: r.mode }); go('/room'); }
  },
  joinRoom: () => go('/join'),
  practice: async () => { const r = await pickDifficulty({ title: t('practice'), cta: 'Start' }); if (r) startSolo('practice', r.difficulty); },
  daily: () => startSolo('daily'),
  endless: () => startSolo('endless'),
  bot: async () => {
    if (!online()) return;
    const r = await pickDifficulty({ title: t('bots'), modes: true, bots: true, cta: 'Start vs AI' });
    if (r) net.send({ t: 'bot.start', difficulty: r.difficulty, botLevel: r.bot, mode: r.mode });
  },
  tour: () => go('/tour'),
});
function online() {
  if (net.status === 'online') return true;
  if (S.user?.local) upgradeLocal();
  toast(net.status === 'connecting' ? 'Connecting… try again in a moment.' : 'You are offline — reconnecting…', { err: true });
  return false;
}

// ---------- journey map ----------
routes.journey = () => {
  const next = journey.next();
  shell(t('journey'), `<div class="jmap">
    <div class="card row"><div>${art('journey', 'big')}</div><div class="grow"><b style="font-size:18px">${journey.cleared()} / ${LEVEL_COUNT} levels</b>
      <div class="pbar"><i style="width:${(journey.cleared() / LEVEL_COUNT) * 100}%"></i></div></div><div class="center"><b style="font-size:18px">${journey.total()}</b><div class="small muted">of ${LEVEL_COUNT * 3} ⭐</div></div></div>
    ${WORLDS.map((w, i) => {
      const from = i * WORLD_SIZE + 1, open = journey.open(from);
      return `<section class="world ${open ? '' : 'locked'}" style="--tint:${w.tint}"><h2>${i + 1}. ${w.name}${open ? '' : ` <span class="small muted">Finish ${WORLDS[i - 1].name} first</span>`}</h2>
        <div class="levels">${Array.from({ length: WORLD_SIZE }, (_, k) => { const n = from + k, st = journey.stars(n), ok = journey.open(n);
          return `<button class="lvl ${st ? 'done' : ''} ${n === next && !st ? 'now' : ''}" data-a="journeyLevel" data-v="${n}" ${ok ? '' : 'disabled'} aria-label="Level ${n}${ok ? `, ${st} stars` : ', locked'}"><b>${n}</b>${st ? starRow(st) : ''}</button>`; }).join('')}</div></section>`;
    }).join('')}</div>`, { back: true });
  document.querySelector('.lvl.now')?.scrollIntoView({ block: 'center' });
};
function startLevel(n) {
  const lv = getLevel(Number(n));
  if (!lv || !journey.open(lv.level)) return go('/journey', true);
  launchSolo({ kind: 'journey', level: lv.level, par: lv.par, board: lv.board, mystery: lv.mystery, difficulty: 'normal', offline: true });
}
Object.assign(actions, {
  journeyMap: () => go('/journey'),
  journeyPlay: () => startLevel(journey.next()),
  journeyLevel: (n) => { closeOverlay(); startLevel(n); },
  journeyBack: () => { closeOverlay(); leaveMatch('/journey'); },
  howTo: () => {
    const el = overlay(`<div class="sheet stack"><h3>How to play</h3>
      <div class="how">${art('practice')}<div>Tap a bottle to pick it up, then tap another to pour.</div></div>
      <div class="how">${art('join')}<div>You can only pour onto the <b>same colour</b>, or into an empty bottle.</div></div>
      <div class="how">${art('trophy')}<div>Fill every bottle with a single colour to win.</div></div>
      <div class="how">${art('quick')}<div>In a race, both players get the same bottles. The first to finish wins.</div></div>
      <button class="btn primary" data-x>Got it</button></div>`, { bottom: true });
    el.querySelector('[data-x]').onclick = closeOverlay;
  },
});

// ---------- join ----------
routes.join = (prefill = '') => {
  shell(t('join'), `<div class="stack" style="max-width:460px;margin:10px auto">
    <div class="card stack">
      <div class="field"><label for="code">Room ID</label><input id="code" class="input code-input" maxlength="6" autocomplete="off" autocapitalize="characters" spellcheck="false" value="${esc(prefill)}" placeholder="••••••"></div>
      <div class="row"><button class="btn ghost grow" id="paste">📋 Paste</button><button class="btn primary grow" id="joinBtn" disabled>Join</button></div>
      <div id="look" class="small muted center">Ask your friend for their 6-character code.</div>
    </div></div>`, { back: true });
  const inp = document.getElementById('code'), look = document.getElementById('look'), btn = document.getElementById('joinBtn');
  let timer;
  const check = async () => {
    const code = inp.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    inp.value = code; btn.disabled = true;
    if (code.length < 6) { look.textContent = 'Ask your friend for their 6-character code.'; return; }
    look.textContent = 'Checking…';
    try {
      const r = await net.api('/api/rooms/' + code);
      if (!r.ok) { look.innerHTML = `❌ ${ERRORS[r.error] || 'Room not available.'}`; return; }
      const label = { waiting: '🟢 Waiting for a player', full: '🔴 Room full', started: '🟠 Match in progress' }[r.status];
      look.innerHTML = `<div class="row" style="justify-content:center">${avatar(r.host)}<div style="text-align:left"><b>${esc(r.host.username)}</b>'s room<br>${label} · ${DIFF_BY_ID[r.difficulty].name} · ${MODES[r.mode]}${r.hostConnected ? '' : '<br>⚠️ Host disconnected'}</div></div>`;
      btn.disabled = r.status !== 'waiting' || !r.hostConnected;
    } catch { look.textContent = '⚠️ Network problem — check your connection.'; }
  };
  inp.oninput = () => { clearTimeout(timer); timer = setTimeout(check, 250); };
  document.getElementById('paste').onclick = async () => { try { inp.value = (await navigator.clipboard.readText()).trim(); check(); } catch { inp.focus(); toast('Long-press the field to paste.'); } };
  btn.onclick = () => { if (!online()) return; net.send({ t: 'room.join', code: inp.value }); go('/room'); };
  if (prefill) check(); else setTimeout(() => inp.focus(), 50);
};

// ---------- room lobby ----------
routes.room = () => {
  const r = S.room;
  if (!r) {
    shell('Room', `<div class="searching"><div class="spinner"></div><div class="muted">Opening room…</div></div>`, { back: true });
    setTimeout(() => { if (!S.room && current()[0] === 'room') go('/play', true); }, 6000);
    return;
  }
  const me = r.members.find((m) => m.id === S.user.id);
  const isHost = r.hostId === S.user.id;
  const guest = r.members.find((m) => m.role === 'guest');
  const canStart = isHost && guest && guest.ready && guest.connected;
  shell(isHost ? 'Your Room' : 'Room Lobby', `<div class="stack" style="max-width:560px;margin:6px auto">
    <div class="card stack">
      <div class="small muted center">ROOM ID</div>
      <div class="roomcode">${r.code}</div>
      <div class="row"><button class="btn ghost grow" data-a="copyCode">📋 ${t('copy')}</button><button class="btn violet grow" data-a="shareCode">📤 ${t('share')}</button></div>
      <div class="row"><button class="btn ghost grow" data-a="inviteFriend">👥 Invite a friend</button></div>
    </div>
    <div class="card stack">
      ${r.members.map((m) => `<div class="row">${playerLine({ ...m, online: m.connected }, `<div class="center small">${m.role === 'host' ? '👑 Host' : m.ready ? '<b style="color:var(--ok)">✓ Ready</b>' : '<span class="muted">Not ready</span>'}
        ${isHost && m.role === 'guest' && r.status === 'waiting' ? '<br><button class="btn sm danger" data-a="kick">Kick</button>' : ''}</div>`)}</div>`).join('<hr style="border:0;border-top:1px solid var(--line);width:100%">')}
      ${!guest ? `<div class="searching" style="padding:10px"><div class="flask">🧪</div><div class="muted">${t('waitingGuest')}</div></div>` : ''}
    </div>
    <div class="card stack">
      <div class="row"><div class="grow"><div class="small muted">${t('difficulty')}</div><b>${DIFF_BY_ID[r.difficulty].name}</b> <span class="small muted">${DIFF_BY_ID[r.difficulty].colors} colours</span></div>
      <div class="grow"><div class="small muted">${t('mode')}</div><b>${MODES[r.mode]}</b></div>
      ${isHost ? `<button class="btn sm ghost" data-a="roomSettings">Change</button>` : ''}</div>
      <div class="small muted">${modeHelp(r.mode)}</div>
    </div>
    ${r.status === 'playing' ? `<div class="card center muted">Match in progress…</div>` : isHost
      ? `<button class="btn primary block" data-a="roomStart" ${canStart ? '' : 'disabled'}>${t('start')}</button>
         <div class="small muted center">${!guest ? 'Share the code to invite a friend.' : !guest.ready ? 'Waiting for your guest to tap Ready.' : 'Everyone is ready!'}</div>
         <button class="btn danger block" data-a="roomLeave">Cancel Room</button>`
      : `<button class="btn ${me?.ready ? 'ghost' : 'green'} block" data-a="roomReady">${me?.ready ? t('notReady') : t('ready')}</button>
         <button class="btn danger block" data-a="roomLeave">${t('leave')}</button>`}
  </div>`, { back: true });
};
Object.assign(actions, {
  copyCode: async () => { try { await navigator.clipboard.writeText(S.room.code); toast('Room ID copied.'); } catch { toast(S.room.code); } },
  shareCode: async () => {
    const url = `${location.origin}/#/join/${S.room.code}`;
    const text = `Join my Colour Pour Challenge room: ${S.room.code}`;
    if (navigator.share) { try { await navigator.share({ title: 'Colour Pour Challenge', text, url }); } catch {} }
    else { try { await navigator.clipboard.writeText(`${text} ${url}`); toast('Invite link copied.'); } catch {} }
  },
  kick: () => net.send({ t: 'room.kick' }),
  roomReady: () => { const me = S.room.members.find((m) => m.id === S.user.id); net.send({ t: 'room.ready', ready: !me.ready }); },
  roomStart: () => net.send({ t: 'room.start' }),
  roomLeave: () => { net.send({ t: 'room.leave' }); S.room = null; go('/play', true); },
  roomSettings: async () => { const r = await pickDifficulty({ title: 'Room settings', modes: true, cta: 'Save' }); if (r) net.send({ t: 'room.settings', difficulty: r.difficulty, mode: r.mode }); },
  inviteFriend: async () => {
    let f; try { f = await net.api('/api/friends'); } catch { return; }
    const onl = f.friends.filter((x) => x.online);
    const el = overlay(`<div class="sheet stack"><h3>Invite a friend</h3>
      ${onl.length ? `<div class="list">${onl.map((p) => `<div class="item">${playerLine(p, `<button class="btn sm violet" data-inv="${p.id}">Invite</button>`)}</div>`).join('')}</div>`
        : `<div class="empty">No friends online right now.<br>Share the room code instead.</div>`}
      <button class="btn ghost" data-x>Close</button></div>`, { bottom: true });
    el.querySelector('[data-x]').onclick = closeOverlay;
    el.querySelectorAll('[data-inv]').forEach((b) => b.onclick = () => { net.send({ t: 'friend.invite', friendId: b.dataset.inv }); b.disabled = true; b.textContent = 'Sent'; });
  },
});

// ---------- matchmaking ----------
routes.mm = () => {
  if (!S.mm) return go('/play', true);
  const timedOut = S.mm.timeout;
  shell(t('quick'), `<div class="stack" style="max-width:460px;margin:0 auto">
    <div class="card searching">
      ${timedOut ? `<div style="font-size:64px">🌙</div><h3>No one around right now</h3><div class="muted center small">We never swap in a bot for a real opponent. Keep searching, or play a clearly-labeled AI.</div>`
        : `<div class="flask">⚗️</div><div class="spinner"></div><h3>${t('searching')}</h3>
           <div class="muted small" id="mmInfo">${S.mm.difficulty === 'auto' ? 'Auto difficulty' : DIFF_BY_ID[S.mm.difficulty].name} · matching by skill rating</div>
           <div class="timer" id="mmT">0:00</div>`}
    </div>
    ${timedOut ? `<button class="btn primary block" data-a="mmAgain">Keep searching</button><button class="btn ghost block" data-a="bot">🤖 Play an AI bot instead</button>` : ''}
    <button class="btn danger block" data-a="mmCancel">${t('cancel')}</button></div>`, { back: true });
};
Object.assign(actions, {
  mmCancel: () => { net.send({ t: 'mm.cancel' }); S.mm = null; go('/play', true); },
  mmAgain: () => { S.mm = { difficulty: S.mm.difficulty, since: Date.now() }; net.send({ t: 'mm.join', difficulty: S.mm.difficulty }); routes.mm(); },
});
setInterval(() => { const el = document.getElementById('mmT'); if (el && S.mm) el.textContent = fmtTime(Date.now() - S.mm.since); }, 500);

// ---------- tournament ----------
routes.tour = () => {
  const tr = S.tour;
  if (!tr) {
    shell(t('tour'), `<div class="stack" style="max-width:460px;margin:6px auto">
      <div class="card stack"><h3>Host a tournament</h3><div class="small muted">Four players, two semi-finals, one final. Winners advance automatically.</div>
        <button class="btn primary" data-a="tourCreate">Create Tournament</button></div>
      <div class="card stack"><h3>Join with a code</h3><input id="tcode" class="input code-input" maxlength="6" placeholder="••••••" autocapitalize="characters">
        <button class="btn violet" data-a="tourJoin">Join</button></div></div>`, { back: true });
    return;
  }
  const isHost = tr.hostId === S.user.id;
  const name = (id) => esc(tr.players.find((p) => p.id === id)?.username || '—');
  shell(t('tour'), `<div class="stack" style="max-width:560px;margin:6px auto">
    <div class="card stack"><div class="small muted center">TOURNAMENT CODE</div><div class="roomcode">${tr.code}</div>
      <div class="center small muted">${DIFF_BY_ID[tr.difficulty].name} · ${tr.players.length}/4 players · ${tr.status}</div>
      ${tr.status === 'waiting' ? `<button class="btn ghost" data-a="inviteFriend">👥 Invite a friend</button>` : ''}</div>
    <div class="card"><div class="list">${tr.players.map((p) => `<div class="item">${playerLine(p, p.id === tr.hostId ? '👑' : '')}</div>`).join('')}</div></div>
    ${tr.bracket.length ? `<div class="card stack"><h3>Bracket</h3><div class="bracket">${tr.bracket.filter((s) => s.round === 1).map((s) => `<div class="slot">Semi-final<br><span class="${s.winner === s.a ? 'w' : ''}">${name(s.a)}</span> vs <span class="${s.winner === s.b ? 'w' : ''}">${name(s.b)}</span></div>`).join('')}</div>
      ${tr.bracket.filter((s) => s.round === 2).map((s) => `<div class="slot center">🏆 Final: <span class="${s.winner === s.a ? 'w' : ''}">${name(s.a)}</span> vs <span class="${s.winner === s.b ? 'w' : ''}">${name(s.b)}</span></div>`).join('')}
      ${tr.championId ? `<div class="center" style="font-size:20px">👑 Champion: <b>${name(tr.championId)}</b></div>` : ''}</div>` : ''}
    ${tr.status === 'waiting' && isHost ? `<button class="btn primary block" data-a="tourStart" ${tr.players.length === 4 ? '' : 'disabled'}>Start Tournament</button>` : ''}
    ${tr.status === 'waiting' ? `<button class="btn danger block" data-a="tourLeave">${isHost ? 'Cancel Tournament' : t('leave')}</button>` : ''}
    ${tr.status === 'finished' ? `<button class="btn ghost block" data-a="tourDone">Close</button>` : ''}
  </div>`, { back: true });
};
Object.assign(actions, {
  tourCreate: async () => { if (!online()) return; const r = await pickDifficulty({ title: t('tour'), cta: 'Create' }); if (r) net.send({ t: 'tour.create', difficulty: r.difficulty }); },
  tourJoin: () => { if (!online()) return; net.send({ t: 'tour.join', code: document.getElementById('tcode').value.toUpperCase() }); },
  tourStart: () => net.send({ t: 'tour.start' }),
  tourLeave: () => { net.send({ t: 'tour.leave' }); S.tour = null; go('/play', true); },
  tourDone: () => { S.tour = null; go('/play', true); },
});

// ---------- game controller ----------
class Game {
  constructor({ online, view, solo }) {
    this.online = online; this.view = view; this.solo = solo;
    this.seq = 0; this.pending = []; this.moves = 0; this.moveLog = []; this.history = []; this.ended = false;
    this.board = null; this.opp = null;
    this.myBoard = cloneBoard(online ? view.me.board : solo.board);
    this.initial = cloneBoard(online ? view.initial : solo.board);
    this.mystery = online ? view.mystery : solo.mystery;
    this.startedAt = online ? view.startAt : Date.now();
    this.undosLeft = online ? view.me.undosLeft : Infinity;
    this.hints = 0; this.plan = []; this.coach = !online && solo.kind === 'journey' && solo.level === 1;
    this.canHint = !online && ['journey', 'practice'].includes(solo.kind);
    if (online) { this.seq = view.me.lastSeq; this.moves = view.me.moves; }
  }
  get me() { return this.view?.players.find((p) => p.id === S.user.id); }
  get them() { return this.view?.players.find((p) => p.id !== S.user.id); }
  mount() {
    const v = this.view, online = this.online;
    const me = online ? this.me : { ...S.user, progress: null };
    const them = online ? this.them : null;
    const title = online ? `${v.modeName} · ${v.difficultyName}${v.series ? ` · Game ${v.series.game}` : ''}${v.tournament ? ` · ${v.tournament.round || ''}` : ''}`
      : this.solo.kind === 'journey' ? `Level ${this.solo.level} · ${WORLDS[worldOf(this.solo.level)].name}`
      : `${{ practice: t('practice'), daily: t('daily'), endless: `${t('endless')} · Level ${this.solo.meta?.level || 1}` }[this.solo.kind]} · ${DIFF_BY_ID[this.solo.difficulty].name}`;
    document.body.classList.add('hide-tabs');
    $app.innerHTML = `<div class="match">
      <div class="mhead">
        <div class="pcard">${avatar(me)}<div class="grow"><div class="nm">${esc(me.username)}${online ? ` <span class="small muted">(${t('you')})</span>` : ''}</div>
          <div class="sub" id="meSub"></div><div class="pbar"><i id="meBar"></i></div></div></div>
        <div class="timer" id="clock">0:00<small>${esc(title)}</small></div>
        ${them ? `<div class="pcard right">${avatar(them, false, them.connected)}<div class="grow"><div class="nm">${them.isBot ? '🤖 ' : ''}${esc(them.username)} ${them.country ? flagOf(them.country) : ''}</div>
          <div class="sub" id="opSub"></div><div class="pbar"><i id="opBar"></i></div></div></div>` : `<div class="pcard right"><div class="grow"><div class="sub" id="soloInfo"></div></div></div>`}
      </div>
      <div class="mbody">
        <div class="mine"><div class="coach" id="coach" role="status"></div><canvas class="boardcv" id="cvMe" aria-label="Your bottles"></canvas><div id="myBubble"></div></div>
        ${them ? `<div class="theirs" id="theirs"><h4>${esc(them.username)}'s board — completed bottles only</h4><canvas class="boardcv" id="cvOp"></canvas><div id="opBubble"></div><div id="opStatus"></div></div>` : ''}
      </div>
      <div class="mstats" id="mstats"></div>
      ${online && them && !them.isBot ? `<div class="chatbar">${['Good luck!', 'Nice move!', 'Almost there!', 'Well played!', 'Rematch?', 'GG!'].map((m, i) => `<button data-a="chat" data-v="${i}">${m}</button>`).join('')}</div>` : ''}
      <div class="mfoot">
        <button class="btn" id="undoBtn" data-a="undo">↶ ${t('undo')}</button>
        ${them ? `<button class="btn peek" data-a="peek">👀 Peek</button>` : ''}
        <button class="btn" data-a="restart">⟲ ${t('restart')}</button>
        ${this.canHint ? `<button class="btn hintbtn" data-a="hint">${art('hint')} ${t('hint')}</button>` : ''}
        ${!online && this.solo.kind === 'endless' ? `<button class="btn" data-a="endlessStop">⏹ Stop</button>` : ''}
        <button class="btn danger" data-a="forfeit">${t('forfeit')}</button>
      </div></div>`;
    this.board = new BoardView(document.getElementById('cvMe'), {
      sound, settings: { quality: S.settings.quality, reducedMotion: S.settings.reducedMotion, symbols: S.settings.symbols },
      onMove: (f, to) => this.move(f, to),
      onComplete: () => this.hud(),
      onSelect: () => this.coachText(),
      onPourDone: () => this.afterPour(),
    });
    this.board.setBoard(this.myBoard, { mystery: this.mystery });
    if (online && document.getElementById('cvOp')) {
      this.opp = new BoardView(document.getElementById('cvOp'), { interactive: false, frosted: true, settings: { quality: 'low' } });
      this.opp.setBoard(this.initial);
      this.opp.setCompletedKnown(them.progress?.completedIdx || []);
    }
    this.tick = setInterval(() => this.clock(), 250);
    this.hud(); this.clock(); this.intro();
    if (online && net.serverNow() < v.startAt) this.countdown();
  }
  // ----- guidance: tutorial, hints and dead ends -----
  coachText(html) {
    const el = document.getElementById('coach'); if (!el) return;
    if (html === undefined) {
      if (!this.coach || this.ended) return;
      const sel = this.board.selected, h = this.board.hint;
      html = !h ? '' : sel < 0 ? (this.moves ? 'Good! Now pick up the glowing bottle.' : 'Tap the glowing bottle to pick it up.')
        : sel === h.from ? 'Now tap the other glowing bottle to pour.' : 'Not that one. Tap it again to put it down.';
    }
    el.innerHTML = html; el.classList.toggle('on', !!html);
  }
  intro() {
    if (this.online || this.solo.kind !== 'journey') return;
    if (this.coach) { this.showHint(true); return; }
    const tips = { 2: 'Pour onto the same colour, or into an empty bottle.', 3: 'Stuck? Undo is free. A hint shows the way, but caps the level at 2 stars.', 81: 'Mystery bottles: a hidden colour shows once it reaches the top.' };
    if (tips[this.solo.level]) this.coachText(tips[this.solo.level]);
  }
  showHint(free = false) {
    if (this.ended || this.board.isBusy()) return;
    if (!this.plan.length) {
      const h = hintFor(this.myBoard);
      if (h.dead) return this.deadEnd('This position can no longer be solved.');
      if (!h.plan?.length) return toast('No hint for this one. Try an undo.');
      this.plan = h.plan;
    }
    if (!free) { this.hints++; sound.select(); }
    this.board.deselect(true);
    this.board.hint = { from: this.plan[0][0], to: this.plan[0][1] };
    this.coachText(); this.hud();
  }
  afterPour() {
    if (this.ended || isSolved(this.myBoard) || this.board.isBusy()) return;
    if (this.coach) this.showHint(true);
    if (isStuck(this.myBoard)) this.deadEnd('No useful pours left.');
  }
  deadEnd(text) {
    const canUndo = this.online ? this.undosLeft > 0 && this.view.rules.undo > 0 : this.history.length > 0;
    const b = (a, label) => `<button class="btn sm violet" data-a="${a}">${label}</button>`;
    this.coachText(`${text} ${canUndo ? b('undo', t('undo')) : ''} ${b('restart', t('restart'))}`);
  }
  restart() {
    if (this.ended) return;
    if (this.online) { net.send({ t: 'match.restart', matchId: this.view.id, seq: ++this.seq }); this.pending = []; this.coachText(''); return; }
    this.myBoard = cloneBoard(this.initial); this.history = []; this.moveLog = []; this.moves = 0; this.plan = [];
    if (this.solo.offline) { this.startedAt = Date.now(); this.hints = 0; } // server-timed runs keep their clock
    this.board.setBoard(this.myBoard, { mystery: this.mystery }); this.coachText(''); this.hud(); this.intro();
  }
  clock() {
    const el = document.getElementById('clock'); if (!el) return;
    const now = this.online ? net.serverNow() : Date.now();
    const v = this.view;
    let ms = now - this.startedAt, warn = false;
    if (this.online && v.endsAt) { ms = v.endsAt - now; warn = ms < 15000; }
    else if (this.online && v.rules.timeLimit && now >= v.startAt) { ms = v.startAt + v.rules.timeLimit - now; warn = ms < 15000; }
    if (this.online && now < v.startAt) ms = 0;
    if (this.ended && this.endMs != null) ms = this.endMs;
    el.firstChild.textContent = fmtTime(ms);
    el.classList.toggle('warn', warn && !this.ended);
  }
  hud() {
    const total = this.online ? this.view.initial.filter((b) => b.length).length : colorCount(this.initial);
    const done = completedIndices(this.myBoard).length;
    const pct = progressPercent(this.myBoard);
    const lim = this.online ? this.view.rules.moveLimit : 0;
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.innerHTML = v; };
    set('meSub', `${done}/${total} ${t('bottles')} · ${pct}%`);
    const bar = document.getElementById('meBar'); if (bar) bar.style.width = pct + '%';
    set('mstats', `<span>${t('you').toUpperCase()}: <b>${done} / ${total}</b> BOTTLES</span>
      ${this.online && this.them ? `<span>·</span><span>${t('opponent').toUpperCase()}: <b>${this.them.progress?.completed ?? 0} / ${total}</b></span>` : ''}
      <span>·</span><span>${t('moves')}: <b>${this.moves}${lim ? ' / ' + lim : ''}</b></span>`);
    if (this.online && this.them) {
      const p = this.them.progress || {};
      set('opSub', `${p.completed ?? 0}/${total} · ${p.percent ?? 0}% · ${p.moves ?? 0} mv${p.out ? ' · out of moves' : ''}`);
      const ob = document.getElementById('opBar'); if (ob) ob.style.width = (p.percent ?? 0) + '%';
    }
    if (!this.online && this.solo.kind === 'journey') { const g = starGoals(this.solo.par); set('soloInfo', `${starRow(starsFor(this.solo.par, this.moves, this.hints))}<div>3 stars: ${g.three} moves</div>`); }
    else if (!this.online) set('soloInfo', this.solo.kind === 'daily' ? 'Everyone gets this puzzle today' : this.solo.offline ? 'Offline practice' : '');
    const ub = document.getElementById('undoBtn');
    if (ub) {
      const can = !this.ended && (this.online ? this.undosLeft > 0 && this.view.rules.undo > 0 : this.history.length > 0);
      ub.disabled = !can;
      ub.textContent = `↶ ${t('undo')}${this.online && this.view.rules.undo ? ` (${this.undosLeft})` : ''}`;
    }
  }
  countdown() {
    const v = this.view;
    const me = this.me, them = this.them;
    this.board.locked = true;
    const vsUntil = Math.min(v.startAt - 3000, Date.now() + 1400);
    if (Date.now() < vsUntil - 300) {
      overlay(`<div class="vs"><div class="side">${avatar(me, true)}<div><b>${esc(me.username)}</b></div><div class="small">${me.rating} <span class="tier ${me.tier}">${me.tier}</span></div></div>
        <div class="v">VS</div><div class="side">${avatar(them, true)}<div><b>${them.isBot ? '🤖 ' : ''}${esc(them.username)}</b> ${them.country ? flagOf(them.country) : ''}</div>
        <div class="small">${them.isBot ? 'AI opponent' : `Lv ${them.level} · ${them.rating}`} <span class="tier ${them.tier}">${them.tier}</span></div></div></div>`, { dismiss: false });
    }
    let last = null;
    const step = () => {
      if (this.ended || !this.board) return;
      const left = v.startAt - net.serverNow();
      if (left <= 0) {
        overlay(`<div class="countdown">GO!</div>`, { dismiss: false }); sound.go();
        this.board.locked = false;
        setTimeout(() => { if (overlayEl?.querySelector('.countdown')) closeOverlay(); }, 600);
        return;
      }
      const n = Math.ceil(left / 1000);
      if (n <= 3 && n !== last && Date.now() >= vsUntil) { last = n; overlay(`<div class="countdown">${n}</div>`, { dismiss: false }); sound.tick(); }
      this.cd = setTimeout(step, 50);
    };
    step();
  }
  move(from, to) {
    if (this.ended) return false;
    if (this.online && net.serverNow() < this.view.startAt) return false;
    const r = applyPour(this.myBoard, from, to);
    if (!r) return false;
    const before = this.myBoard;
    this.plan = this.plan.length && this.plan[0][0] === from && this.plan[0][1] === to ? this.plan.slice(1) : [];
    if (!this.coach) this.coachText('');
    this.myBoard = r.board; this.moves++;
    this.board.pour(from, to, r.board);
    if (this.online) {
      const seq = ++this.seq;
      this.pending.push({ seq, from, to });
      net.send({ t: 'match.move', matchId: this.view.id, seq, from, to });
    } else { this.history.push(before); this.moveLog.push([from, to]); }
    this.hud();
    if (isSolved(this.myBoard)) this.onLocalSolved();
    return true;
  }
  undo() {
    if (this.ended) return;
    if (this.online) {
      if (this.board.isBusy() || this.undosLeft <= 0) return;
      net.send({ t: 'match.undo', matchId: this.view.id, seq: ++this.seq });
      return;
    }
    if (!this.history.length || this.board.isBusy()) return;
    this.myBoard = this.history.pop(); this.moveLog.pop(); this.moves = this.moveLog.length; this.plan = []; this.coachText('');
    this.board.setBoard(this.myBoard, { keepHidden: true }); sound.tap(); this.hud();
    if (this.coach) this.showHint(true);
  }
  onAck(m) {
    this.pending = this.pending.filter((p) => p.seq > m.seq);
    if (m.undo && m.ok) { this.myBoard = m.board; this.moves = m.moves; this.undosLeft = m.undosLeft; this.board.setBoard(m.board, m.restart ? { mystery: this.mystery } : { keepHidden: true }); this.coachText(''); sound.tap(); this.hud(); return; }
    if (m.undo && !m.ok) { this.undosLeft = m.undosLeft ?? this.undosLeft; this.hud(); return; }
    if (m.ok) { if (typeof m.moves === 'number') this.moves = Math.max(this.moves, m.moves); return; }
    if (m.board) { // server rejected -> authoritative resync
      this.pending = []; this.myBoard = m.board; this.moves = m.moves ?? this.moves;
      const apply = () => (this.board.isBusy() ? setTimeout(apply, 100) : this.board.setBoard(this.myBoard, { keepHidden: true }));
      apply(); this.hud();
      if (m.reason === 'illegal') toast('Move was out of sync — board restored.', { err: true });
    }
  }
  onState(view) { // reconnect: authoritative state, then replay unacknowledged moves
    this.view = view;
    const lastSeq = view.me.lastSeq;
    this.pending = this.pending.filter((p) => p.seq > lastSeq);
    let b = cloneBoard(view.me.board), moves = view.me.moves;
    const resend = [];
    for (const p of this.pending) { const r = applyPour(b, p.from, p.to); if (!r) break; b = r.board; moves++; resend.push(p); }
    this.pending = resend; this.myBoard = b; this.moves = moves; this.undosLeft = view.me.undosLeft; this.seq = Math.max(lastSeq, ...resend.map((p) => p.seq), this.seq);
    for (const p of resend) net.send({ t: 'match.move', matchId: view.id, seq: p.seq, from: p.from, to: p.to });
    if (!this.board.isBusy()) this.board.setBoard(b, { keepHidden: true });
    if (this.them) this.opp?.setCompletedKnown(this.them.progress?.completedIdx || []);
    this.hud();
    if (view.result) this.onEnd({ result: view.result });
  }
  onProgress(prog) {
    const p = this.view.players.find((x) => x.id === prog.playerId);
    if (!p) return;
    const prev = p.progress?.completed || 0;
    p.progress = prog;
    if (p.id !== S.user.id) {
      if (prog.completed > prev) { sound.opponentBottle(); this.opp?.setCompletedKnown(prog.completedIdx); }
      if (prog.finished) toast(`${p.username} finished!`);
    }
    this.hud();
  }
  async onLocalSolved() {
    this.board.locked = true; this.coachText('');
    if (this.online) { this.endMs = net.serverNow() - this.view.startAt; return; } // server decides the winner
    this.ended = true; this.endMs = Date.now() - this.startedAt;
    const s = this.solo;
    if (s.offline) { setTimeout(() => this.soloResult({ timeMs: this.endMs, moves: this.moves }), 900); return; }
    try {
      const r = await net.api('/api/solo/finish', { method: 'POST', body: { sessionId: s.sessionId, moves: this.moveLog } });
      setTimeout(() => this.soloResult(r), 900);
    } catch (e) { toast('Could not verify the solution: ' + e.message, { err: true }); }
  }
  soloResult(r) {
    sound.stopAll(); sound.victory(); confetti(120);
    const s = this.solo;
    if (s.kind === 'journey') {
      const got = starsFor(s.par, r.moves, this.hints), best = journey.record(s.level, got, this.moveLog, this.hints), g = starGoals(s.par);
      const last = s.level === LEVEL_COUNT, worldEnd = s.level % WORLD_SIZE === 0 && journey.worldDone(worldOf(s.level));
      account.checkJourney();
      overlay(`<div class="sheet stack result center">${worldEnd ? art('trophy', 'trophyimg') : ''}${starRow(got, 'big')}
        <h2>${worldEnd ? `${WORLDS[worldOf(s.level)].name} cleared!` : got === 3 ? 'Perfect pour!' : 'Level cleared!'}</h2>
        <div class="muted">Level ${s.level} · ${r.moves} move${r.moves === 1 ? '' : 's'} · ${fmtTime(r.timeMs)}${best && got > 1 ? ' · new best' : ''}</div>
        ${got < 3 ? `<div class="small muted">${this.hints ? 'Finish without a hint' : `Finish in ${g.three} moves or fewer`} for 3 stars.</div>` : ''}
        ${last ? '' : `<button class="btn primary" data-a="journeyLevel" data-v="${s.level + 1}">Next level</button>`}
        <div class="row"><button class="btn ghost grow" data-a="journeyLevel" data-v="${s.level}">⟲ ${t('playAgain')}</button><button class="btn ghost grow" data-a="journeyBack">${t('map')}</button></div></div>`, { dismiss: false });
      return;
    }
    if (s.kind === 'daily') account.trophy('daily', 'Daily Pourer', '📅');
    if (s.kind === 'endless' && s.meta.level >= 5) account.trophy('endless-5', 'Endless Five', '🌊');
    if (s.kind === 'endless' && r.next) {
      const el = overlay(`<div class="sheet stack result center">${art('endless', 'trophyimg')}<h2>Level ${s.meta.level} cleared!</h2>
        <div class="muted">${fmtTime(r.timeMs)} · ${r.moves} moves · next: ${DIFF_BY_ID[r.next.difficulty].name}</div>
        <button class="btn primary" data-n>Next level →</button><button class="btn ghost" data-a="endlessStop">Stop and save score</button></div>`, { dismiss: false });
      el.querySelector('[data-n]').onclick = () => { closeOverlay(); launchSolo({ ...r.next, kind: 'endless' }); };
      return;
    }
    overlay(`<div class="sheet stack result center">${art('trophy', 'trophyimg')}<h2>Solved!</h2>
      <div class="grid3"><div class="stat"><b>${fmtTime(r.timeMs)}</b><span>Time</span></div><div class="stat"><b>${r.moves}</b><span>Moves</span></div>
      <div class="stat"><b>${r.rank ? '#' + r.rank : DIFF_BY_ID[s.difficulty].name}</b><span>${r.rank ? 'Today' : 'Difficulty'}</span></div></div>
      ${r.xp?.leveledUp ? `<div class="delta up">⬆ Level up! Level ${r.xp.level}</div>` : ''}
      ${s.kind === 'practice' ? `<button class="btn primary" data-a="practiceAgain" data-v="${s.difficulty}">${t('playAgain')}</button>` : ''}
      ${s.kind === 'daily' ? `<button class="btn violet" data-a="dailyBoard">See today's leaderboard</button>` : ''}
      <button class="btn ghost" data-a="home">${t('lobby')}</button></div>`, { dismiss: false });
  }
  onEnd({ result, opponentBoard }) {
    if (this.endShown) return; this.endShown = true;
    this.ended = true; this.board.locked = true;
    clearTimeout(this.cd);
    this.view.result = result;
    const mine = result.players?.[S.user.id];
    if (mine?.timeMs != null) this.endMs = mine.timeMs;
    this.clock();
    const show = () => {
      sound.stopAll();
      if (result.reason === 'left_countdown' || result.reason === 'player_missing') {
        overlay(`<div class="sheet stack center"><div style="font-size:56px">🚪</div><h2>Match cancelled</h2><div class="muted">A player left before the start. No rating change.</div>
          <button class="btn primary" data-a="${this.view.roomCode ? 'toroom' : 'home'}">${t('lobby')}</button></div>`, { dismiss: false });
        return;
      }
      const won = result.winnerId === S.user.id, draw = result.draw;
      const opp = this.them;
      const winner = this.view.players.find((p) => p.id === result.winnerId);
      if (won) { account.trophy('first-win', 'First Win', '🏆'); if (result.series && result.seriesOver) account.trophy('best-of-three', 'Series Winner', '🥇'); if (this.view.tournament?.round === 'Final') account.trophy('champion', 'Tournament Champion', '👑'); }
      if (won) { sound.victory(); confetti(); } else if (!draw) sound.defeat();
      const reason = { completed: '', disconnect: `${esc(opp?.username)} disconnected.`, forfeit: won ? `${esc(opp?.username)} left the match.` : 'You left the match.',
        time_up: 'Time is up — most bottles completed wins.', moves_exhausted: 'Out of moves — best progress wins.', both_disconnected: 'Both players disconnected.' }[result.reason] || '';
      const d = mine?.ratingChange || 0;
      const series = result.series;
      const seriesLine = series ? `<div class="card small">Best of three: <b>${series.wins[S.user.id] || 0} – ${series.wins[opp.id] || 0}</b>${result.seriesOver ? (series.winner === S.user.id ? ' · You win the series! 🏆' : ' · Series lost') : ' · next game starting…'}</div>` : '';
      const actionsHtml = this.view.tournament ? `<button class="btn primary" data-a="totour">Back to bracket</button>`
        : series && !result.seriesOver ? `<div class="muted small">Next puzzle in a few seconds…</div>`
        : this.view.roomCode ? `<button class="btn primary" data-a="toroom">${t('playAgain')} (room)</button><button class="btn ghost" data-a="home">${t('lobby')}</button>`
        : `<button class="btn primary" data-a="rematch">${won ? t('playAgain') : t('rematch')}</button>
           ${this.view.kind === 'quick' ? `<button class="btn violet" data-a="findAnother">Find Another Match</button>` : ''}
           <button class="btn ghost" data-a="home">${t('lobby')}</button>`;
      overlay(`<div class="sheet stack result">
        ${draw ? '<div class="trophy">🤝</div>' : art(won ? 'trophy' : 'spill', 'trophyimg')}
        <h2>${won ? t('victory') : draw ? t('draw') : t('defeat')}</h2>
        ${winner ? `<div class="row" style="justify-content:center">${avatar(winner)}<div><b>${esc(winner.username)}</b><div class="small muted">${won ? 'You sorted it first!' : 'Opponent won'}</div></div></div>` : ''}
        ${reason ? `<div class="center muted small">${reason}</div>` : ''}
        <div class="grid3">
          <div class="stat"><b>${fmtTime(mine?.timeMs)}</b><span>${mine?.timeMs != null ? 'Completion time' : 'Not completed'}</span></div>
          <div class="stat"><b>${mine?.moves ?? this.moves}</b><span>Total moves</span></div>
          <div class="stat"><b>${mine?.completed ?? 0}/${mine?.total ?? '–'}</b><span>Bottles</span></div>
        </div>
        <div class="center small muted">${this.view.difficultyName} · ${this.view.modeName}</div>
        ${result.rated ? `<div class="delta ${d >= 0 ? 'up' : 'down'}">${d >= 0 ? '+' : ''}${d} rating → ${mine.ratingAfter}</div>` : `<div class="center small muted">${this.view.kind === 'bot' ? 'AI matches are unrated.' : series && !result.seriesOver ? 'Rating is applied when the series ends.' : 'Unrated match.'}</div>`}
        ${mine?.leveledUp ? `<div class="delta up">⬆ Level up! Level ${mine.level}</div>` : ''}
        ${seriesLine}
        ${actionsHtml}
        ${opp && !opp.isBot ? `<div class="row"><button class="btn sm ghost grow" data-a="addFriend" data-v="${opp.id}">➕ Add friend</button><button class="btn sm ghost grow" data-a="report" data-v="${opp.id}">⚑ Report</button></div>` : ''}
      </div>`, { dismiss: false });
      refreshMe();
    };
    // let a final pour finish before the result card covers it
    setTimeout(show, this.board.isBusy() ? 900 : 300);
  }
  destroy() { clearInterval(this.tick); clearTimeout(this.cd); this.board?.destroy(); this.opp?.destroy(); sound.stopAll(); }
}
function endGameView() { S.game?.destroy(); S.game = null; }

Object.assign(actions, {
  undo: () => S.game?.undo(),
  restart: () => {
    const g = S.game; if (!g || g.ended || g.board.isBusy() || (!g.moves && !g.moveLog.length)) return;
    if (!g.online) return g.restart();
    if (net.serverNow() < g.view.startAt) return;
    const el = overlay(`<div class="sheet stack center"><h3>Start this puzzle again?</h3><div class="muted small">Your bottles go back to the start. The clock${g.view.rules.moveLimit ? ' and your move count keep' : ' keeps'} going.</div>
      <div class="row"><button class="btn ghost grow" data-x>${t('cancel')}</button><button class="btn primary grow" data-y>${t('restart')}</button></div></div>`);
    el.querySelector('[data-x]').onclick = closeOverlay;
    el.querySelector('[data-y]').onclick = () => { closeOverlay(); if (S.game === g) g.restart(); };
  },
  hint: () => S.game?.showHint(),
  peek: () => document.getElementById('theirs')?.classList.toggle('open'),
  chat: (i) => { if (S.game?.online) net.send({ t: 'match.chat', matchId: S.game.view.id, msgId: Number(i) }); },
  forfeit: () => {
    const g = S.game;
    if (!g) return go('/play');
    if (!g.online || g.ended) { if (!g.online && g.solo.kind === 'endless' && !g.ended) return actions.endlessStop(); closeOverlay(); return leaveMatch(g.solo?.kind === 'journey' ? '/journey' : '/play'); }
    const el = overlay(`<div class="sheet stack center"><h3>Leave this match?</h3><div class="muted small">Leaving counts as a loss${g.view.kind === 'bot' ? '' : ' and costs rating'}.</div>
      <div class="row"><button class="btn ghost grow" data-x>Stay</button><button class="btn danger grow" data-y>Leave</button></div></div>`);
    el.querySelector('[data-x]').onclick = closeOverlay;
    el.querySelector('[data-y]').onclick = () => { closeOverlay(); net.send({ t: 'match.forfeit', matchId: g.view.id }); };
  },
  home: () => { closeOverlay(); leaveMatch(); },
  rematch: () => { if (S.game?.online) net.send({ t: 'match.rematch', matchId: S.game.view.id }); },
  findAnother: () => {
    const opp = S.game?.them?.id; const diff = S.game?.view.difficulty;
    closeOverlay(); leaveMatch();
    S.mm = { difficulty: diff || 'auto', since: Date.now() }; net.send({ t: 'mm.join', difficulty: S.mm.difficulty, exclude: opp }); go('/mm');
  },
  practiceAgain: (d) => { closeOverlay(); startSolo('practice', d); },
  dailyBoard: () => { closeOverlay(); S.lbScope = 'daily'; leaveMatch('/ranks'); },
  endlessStop: async () => {
    const g = S.game; if (!g) return;
    try {
      const r = await net.api('/api/solo/endless/stop', { method: 'POST', body: { sessionId: g.solo.sessionId } });
      overlay(`<div class="sheet stack center">${art('endless', 'trophyimg')}<h2>${r.levels} level${r.levels === 1 ? '' : 's'} cleared</h2><div class="muted">Personal best: ${r.best}</div>
        <button class="btn primary" data-a="home">${t('lobby')}</button></div>`, { dismiss: false });
    } catch { closeOverlay(); leaveMatch(); }
  },
});
function leaveMatch(to = '/play') {
  const roomCode = S.game?.view?.roomCode;
  if (S.game?.online) net.send({ t: 'match.leave' });
  S.match = null; endGameView();
  if (S.room && to === '/play' && roomCode) to = '/room';
  go(to, true);
}

routes.match = () => {
  if (!S.match) return go('/play', true);
  if (S.game && S.game.view?.id === S.match.id) return; // already mounted
  endGameView();
  S.game = new Game({ online: true, view: S.match });
  S.game.mount();
};
routes.solo = () => { if (!S.game) go('/play', true); };

async function startSolo(kind, difficulty) {
  let session;
  try { session = await net.api('/api/solo/start', { method: 'POST', body: { kind, difficulty } }); }
  catch (e) {
    if (e.message === 'daily_done') { toast("You've already played today's challenge — see you tomorrow!"); S.lbScope = 'daily'; return go('/ranks'); }
    if (kind !== 'practice') return toast('This mode needs a connection.', { err: true });
    const p = generatePuzzle(Math.floor(Math.random() * 2 ** 31), difficulty);
    session = { kind, difficulty, board: p.board, mystery: p.mystery, offline: true };
  }
  launchSolo({ ...session, kind });
}
function launchSolo(session) {
  endGameView();
  closeOverlay();
  if (current()[0] !== 'solo') history.pushState(null, '', '#/solo');
  S.game = new Game({ online: false, solo: session });
  S.game.mount();
}

// ---------- history ----------
routes.history = async () => {
  shell('Match History', `<div id="hist" class="card"><div class="spinner"></div></div>`, { back: true });
  try {
    const rows = await net.api('/api/history');
    document.getElementById('hist').innerHTML = rows.length ? `<div class="list">${rows.map((h) => `<div class="item">
      <div style="font-size:24px">${h.result === 'win' ? '🏆' : h.result === 'draw' ? '🤝' : '💧'}</div>
      <div class="grow"><b>${h.result.toUpperCase()}</b> vs ${esc(h.opponent_name || '—')}<div class="small muted">${DIFF_BY_ID[h.difficulty]?.name} · ${MODES[h.mode] || h.mode} · ${new Date(h.played_at).toLocaleString()}</div></div>
      <div class="center small"><b class="${h.rating_change >= 0 ? '' : ''}" style="color:${h.rating_change > 0 ? 'var(--ok)' : h.rating_change < 0 ? 'var(--bad)' : 'var(--muted)'}">${h.rating_change > 0 ? '+' : ''}${h.rating_change}</b><br><span class="muted">${fmtTime(h.time_ms)} · ${h.moves}mv</span></div>
      ${h.opponent_id ? `<button class="iconbtn" data-a="report" data-v="${h.opponent_id}" aria-label="Report">⚑</button>` : ''}</div>`).join('')}</div>`
      : `<div class="empty">No matches yet. Try a Quick Match!</div>`;
  } catch { document.getElementById('hist').innerHTML = `<div class="empty">Offline.</div>`; }
};

// ---------- leaderboards ----------
const LB_SCOPES = [['global', 'Global'], ['friends', 'Friends'], ['weekly', 'Weekly'], ['monthly', 'Monthly'], ['country', 'Country'], ['difficulty', 'By difficulty'], ['daily', 'Daily'], ['journey', 'Journey'], ['endless', 'Endless']];
routes.ranks = async () => {
  const sc = S.lbScope;
  shell(t('ranks'), `<div class="seg" style="margin:4px 0 10px">${LB_SCOPES.map(([k, v]) => `<button data-a="lb" data-v="${k}" class="${k === sc ? 'on' : ''}">${v}</button>`).join('')}</div>
    ${sc === 'difficulty' ? `<div class="seg" style="margin-bottom:10px">${DIFFICULTIES.map((d) => `<button data-a="lbd" data-v="${d.id}" class="${d.id === S.lbDiff ? 'on' : ''}">${d.name}</button>`).join('')}</div>` : ''}
    <div class="card" id="lb"><div class="spinner"></div></div>
    <h2>Ranking tiers</h2><div class="card small muted">Bronze &lt;1100 · Silver 1100 · Gold 1250 · Platinum 1400 · Diamond 1550 · Master 1700 · Grandmaster 1900+. Elo rating, scaled by puzzle difficulty; leaving or disconnecting costs extra.</div>`, { tab: 'ranks' });
  try {
    const q = new URLSearchParams({ scope: sc, difficulty: S.lbDiff });
    const { rows } = await net.api('/api/leaderboard?' + q);
    const label = { global: 'rating', friends: 'rating', country: 'rating', weekly: 'wins', monthly: 'wins', difficulty: 'best win', daily: 'time', journey: 'stars', endless: 'levels' }[sc];
    const val = (r) => (sc === 'difficulty' || sc === 'daily' ? fmtTime(r.value) : r.value);
    document.getElementById('lb').innerHTML = rows.length ? `<div class="list">${rows.map((r, i) => `<div class="item" style="${r.id === S.user.id ? 'background:var(--card2);border-radius:12px' : ''}">
      <div class="rank r${i + 1}">${i < 3 ? ['🥇', '🥈', '🥉'][i] : i + 1}</div>${playerLine(r, `<div class="center"><b>${val(r)}</b><div class="small muted">${label}</div></div>`)}</div>`).join('')}</div>`
      : `<div class="empty">${sc === 'country' && !S.user.country ? 'Set your country in Settings to see your country board.' : 'Nobody here yet — be the first!'}</div>`;
  } catch { document.getElementById('lb').innerHTML = `<div class="empty">Offline.</div>`; }
};
Object.assign(actions, { lb: (v) => { S.lbScope = v; routes.ranks(); }, lbd: (v) => { S.lbDiff = v; routes.ranks(); } });

// ---------- friends ----------
routes.friends = async () => {
  shell(t('friends'), `<div class="card stack" style="margin-top:4px"><div class="row"><input id="fname" class="input grow" placeholder="Add by username" maxlength="18"><button class="btn violet" data-a="addFriendName">Add</button></div></div>
    <div id="fr"><div class="spinner" style="margin-top:20px"></div></div>`, { tab: 'friends' });
  try {
    const [f, recent] = await Promise.all([net.api('/api/friends'), net.api('/api/recent-opponents')]);
    S.friends = f;
    const inv = S.room || S.tour;
    document.getElementById('fr').innerHTML = `
      ${f.incoming.length ? `<h2>Requests</h2><div class="card list">${f.incoming.map((p) => `<div class="item">${playerLine(p, `<button class="btn sm green" data-a="acceptFriend" data-v="${p.id}">Accept</button><button class="btn sm ghost" data-a="removeFriend" data-v="${p.id}">✕</button>`)}</div>`).join('')}</div>` : ''}
      <h2>Friends (${f.friends.length})</h2>
      <div class="card list">${f.friends.length ? f.friends.map((p) => `<div class="item">${playerLine(p, `${inv && p.online ? `<button class="btn sm violet" data-a="invite" data-v="${p.id}">Invite</button>` : ''}<button class="iconbtn" data-a="friendMenu" data-v="${p.id}" aria-label="More">⋯</button>`)}</div>`).join('')
        : `<div class="empty">Add friends by username, or from the result screen after a match.</div>`}</div>
      ${f.outgoing.length ? `<h2>Sent</h2><div class="card list">${f.outgoing.map((p) => `<div class="item">${playerLine(p, `<span class="small muted">Pending</span><button class="btn sm ghost" data-a="removeFriend" data-v="${p.id}">Cancel</button>`)}</div>`).join('')}</div>` : ''}
      <h2>Recent opponents</h2>
      <div class="card list">${recent.length ? recent.map((p) => `<div class="item">${playerLine(p, `<button class="btn sm ghost" data-a="addFriend" data-v="${p.id}">➕</button><button class="iconbtn" data-a="friendMenu" data-v="${p.id}">⋯</button>`)}</div>`).join('') : `<div class="empty">Play a match to see opponents here.</div>`}</div>
      ${f.blocked.length ? `<h2>Blocked</h2><div class="card list">${f.blocked.map((p) => `<div class="item">${playerLine(p, `<button class="btn sm ghost" data-a="unblock" data-v="${p.id}">Unblock</button>`)}</div>`).join('')}</div>` : ''}`;
  } catch { document.getElementById('fr').innerHTML = `<div class="empty">Offline.</div>`; }
};
Object.assign(actions, {
  addFriendName: async () => {
    const n = document.getElementById('fname').value.trim(); if (!n) return;
    try { const r = await net.api('/api/friends', { method: 'POST', body: { username: n } }); toast(r.status === 'accepted' ? 'You are now friends!' : 'Friend request sent.'); routes.friends(); }
    catch { toast('No player with that name.', { err: true }); }
  },
  addFriend: async (id) => { try { const r = await net.api('/api/friends', { method: 'POST', body: { userId: id } }); toast(r.status === 'accepted' ? 'You are now friends!' : 'Friend request sent.'); } catch { toast('Could not add friend.', { err: true }); } },
  acceptFriend: async (id) => { await net.api(`/api/friends/${id}/accept`, { method: 'POST' }); routes.friends(); },
  removeFriend: async (id) => { await net.api(`/api/friends/${id}`, { method: 'DELETE' }); routes.friends(); },
  unblock: async (id) => { await net.api(`/api/block/${id}`, { method: 'DELETE' }); routes.friends(); },
  invite: (id) => net.send({ t: 'friend.invite', friendId: id }),
  friendMenu: (id) => {
    const el = overlay(`<div class="sheet stack"><button class="btn" data-k="remove">Remove friend</button><button class="btn danger" data-k="block">Block player</button>
      <button class="btn danger" data-k="report">Report player</button><button class="btn ghost" data-k="x">Close</button></div>`, { bottom: true });
    el.querySelector('[data-k=x]').onclick = closeOverlay;
    el.querySelector('[data-k=remove]').onclick = async () => { closeOverlay(); await actions.removeFriend(id); };
    el.querySelector('[data-k=block]').onclick = async () => { closeOverlay(); await net.api(`/api/block/${id}`, { method: 'POST' }); toast('Player blocked. They can no longer invite, chat with or be matched with you.'); routes.friends(); };
    el.querySelector('[data-k=report]').onclick = () => actions.report(id);
  },
  report: (id) => {
    const reasons = ['Cheating / impossible speed', 'Offensive username', 'Leaving matches on purpose', 'Harassment in quick chat', 'Other'];
    const el = overlay(`<div class="sheet stack"><h3>Report player</h3>${reasons.map((r, i) => `<button class="btn ghost" data-r="${i}">${r}</button>`).join('')}<button class="btn" data-x>${t('cancel')}</button></div>`, { bottom: true });
    el.querySelector('[data-x]').onclick = closeOverlay;
    el.querySelectorAll('[data-r]').forEach((b) => b.onclick = async () => {
      try { await net.api('/api/report', { method: 'POST', body: { userId: id, reason: reasons[b.dataset.r], matchId: S.game?.view?.id } }); toast('Thanks — our team will review it.'); } catch { toast('Could not send report.', { err: true }); }
      closeOverlay();
    });
  },
});

// ---------- profile & settings ----------
routes.profile = async () => {
  const u = S.user, st = u.stats || {};
  const xpNext = (u.level) ** 2 * 40, xpPrev = (u.level - 1) ** 2 * 40;
  shell(t('profile'), `<div class="stack" style="margin-top:4px">
    <div class="card stack center">
      <button class="avatar lg" style="margin:0 auto;border:0;cursor:pointer" data-a="pickAvatar" aria-label="Change avatar">${esc(u.avatar)}</button>
      <div style="font-size:22px;font-weight:600">${esc(u.username)} ${u.country ? flagOf(u.country) : ''} <button class="iconbtn" style="display:inline-grid;width:36px;height:36px" data-a="rename" aria-label="Rename">✏️</button></div>
      <div><span class="tier ${u.tier}" style="font-size:14px">${u.tier}</span> · ${u.rating} rating</div>
      <div class="small muted">Level ${u.level}</div><div class="pbar"><i style="width:${Math.round(((u.xp - xpPrev) / Math.max(1, xpNext - xpPrev)) * 100)}%"></i></div>
      ${u.isGuest ? '<div class="small muted">Your progress is only on this device. Sign in to keep it everywhere.</div><div id="glink"></div>' : '<div class="small muted">✓ Saved with Google on all your devices</div>'}
    </div>
    <div class="grid3">
      <div class="stat"><b>${st.totalMatches || 0}</b><span>Matches</span></div><div class="stat"><b>${st.wins || 0}</b><span>Victories</span></div><div class="stat"><b>${st.losses || 0}</b><span>Defeats</span></div>
      <div class="stat"><b>${st.winRate || 0}%</b><span>Win rate</span></div><div class="stat"><b>${fmtTime(st.bestTime)}</b><span>Best time</span></div><div class="stat"><b>${fmtTime(st.avgTime)}</b><span>Avg time</span></div>
      <div class="stat"><b>${st.puzzlesSolved || 0}</b><span>Puzzles solved</span></div><div class="stat"><b>${esc(st.highestDifficulty || '—')}</b><span>Highest level</span></div><div class="stat"><b>${st.winStreak || 0} / ${st.bestStreak || 0}</b><span>Streak / best</span></div>
    </div>
    <button class="btn block" data-a="history">📜 Match History</button>
    <button class="btn block" data-a="settings">⚙️ ${t('settings')}</button>
    <button class="btn block" data-a="howTo">❓ How to play</button>
    <button class="btn ghost block" data-a="signout">Sign out on this device</button>
  </div>`, { tab: 'profile' });
  if (u.isGuest) renderGoogle(document.getElementById('glink'));
};
Object.assign(actions, {
  pickAvatar: () => {
    const list = ['🐙', '🦊', '🐼', '🦄', '🐸', '🐧', '🦉', '🐳', '🦋', '🐯', '🐨', '🦁', '🐲', '🐝', '🦀', '🌵', '🍉', '⭐', '🌈', '🧪'];
    const el = overlay(`<div class="sheet stack"><h3>Choose avatar</h3><div class="grid3" style="grid-template-columns:repeat(5,1fr)">${list.map((a) => `<button class="avatar lg" style="border:0;cursor:pointer;margin:auto" data-av="${a}">${a}</button>`).join('')}</div></div>`, { bottom: true });
    el.querySelectorAll('[data-av]').forEach((b) => b.onclick = async () => { S.user = await net.api('/api/me', { method: 'PATCH', body: { avatar: b.dataset.av } }); closeOverlay(); routes.profile(); });
  },
  rename: () => {
    const el = overlay(`<div class="sheet stack"><h3>Change name</h3><input class="input" id="rn" maxlength="18" value="${esc(S.user.username)}"><button class="btn primary" data-s>Save</button></div>`, { bottom: true });
    el.querySelector('[data-s]').onclick = async () => {
      try { S.user = await net.api('/api/me', { method: 'PATCH', body: { username: el.querySelector('#rn').value } }); closeOverlay(); routes.profile(); }
      catch (e) { toast(e.message === 'name_taken' ? 'That name is taken.' : 'Name must be at least 3 letters.', { err: true }); }
    };
  },
  signout: () => { if (confirm(S.user?.isGuest ? 'Sign out? You are playing as a guest, so this progress will be lost. Sign in with Google first to keep it.' : 'Sign out? Your progress stays saved with your Google account.')) signOut(); },
});

routes.settings = () => {
  const s = S.settings, u = S.user;
  const sw = (k, label, sub = '') => `<label class="switch"><div><div>${label}</div>${sub ? `<div class="small muted">${sub}</div>` : ''}</div><input type="checkbox" class="toggle" data-set="${k}" ${s[k] ? 'checked' : ''}></label>`;
  shell(t('settings'), `<div class="stack" style="max-width:560px;margin:4px auto">
    <h2>Sound</h2><div class="card">
      ${sw('sound', 'Sound effects')}<div class="switch"><span>Effects volume</span><input type="range" min="0" max="1" step="0.05" value="${s.sfxVolume}" data-range="sfxVolume"></div>
      ${sw('music', 'Music', 'Soft ambient pad')}<div class="switch"><span>Music volume</span><input type="range" min="0" max="1" step="0.05" value="${s.musicVolume}" data-range="musicVolume"></div>
      ${sw('vibration', 'Vibration', 'On supported phones')}</div>
    <h2>Display</h2><div class="card">
      <div class="switch"><span>Theme</span><div class="seg"><button data-theme="dark" class="${s.theme === 'dark' ? 'on' : ''}">Dark</button><button data-theme="light" class="${s.theme === 'light' ? 'on' : ''}">Light</button></div></div>
      <div class="switch"><span>Language</span><button class="btn sm" data-a="lang">${esc(window.BTLang?.languages.find((l) => l[0] === window.BTLang.current)?.[1] || 'English')}</button></div>
      <div class="switch"><span>Animation quality</span><select class="input" style="width:auto" data-sel="quality">${['high', 'medium', 'low'].map((q) => `<option ${q === s.quality ? 'selected' : ''}>${q}</option>`).join('')}</select></div>
      ${sw('reducedMotion', 'Reduced animation', 'Faster pours, no particles')}
      ${sw('symbols', 'Colour symbols', 'Shapes on each liquid — helps colour-blind players')}</div>
    <h2>Privacy</h2><div class="card">
      <div class="switch"><span>Country</span><select class="input" style="width:auto" data-country><option value="">Not set</option>${COUNTRIES.map((c) => `<option value="${c}" ${c === u.country ? 'selected' : ''}>${flagOf(c)} ${c}</option>`).join('')}</select></div>
      <label class="switch"><div><div>Show my country</div><div class="small muted">To opponents and on country leaderboards</div></div><input type="checkbox" class="toggle" data-showcountry ${u.country === null && u.isGuest ? '' : 'checked'}></label></div>
    <h2>Notifications</h2><div class="card">${sw('notifications', 'Invite notifications', 'Alert me when a friend invites me while the app is in the background')}</div>
    <h2>Account</h2><div class="card stack">${u.isGuest ? '<div id="glink"></div>' : '<div>✓ Signed in with Google</div>'}<div class="small muted">Player ID: ${esc(u.id)}</div><button class="btn ghost" data-a="rename">Change name</button><button class="btn danger" data-a="signout">Sign out</button></div>
  </div>`, { back: true });
  if (u.isGuest) renderGoogle(document.getElementById('glink'));
  $app.querySelectorAll('[data-set]').forEach((el) => el.onchange = async () => {
    const k = el.dataset.set;
    if (k === 'notifications' && el.checked && 'Notification' in window) { const p = await Notification.requestPermission(); if (p !== 'granted') { el.checked = false; toast('Notifications are blocked in your browser.'); } }
    saveSettings({ [k]: el.checked });
  });
  $app.querySelectorAll('[data-range]').forEach((el) => el.oninput = () => saveSettings({ [el.dataset.range]: Number(el.value) }));
  $app.querySelectorAll('[data-theme]').forEach((el) => el.onclick = () => { saveSettings({ theme: el.dataset.theme }); routes.settings(); });
  $app.querySelectorAll('[data-sel]').forEach((el) => el.onchange = () => { saveSettings({ [el.dataset.sel]: el.value }); routes.settings(); });
  $app.querySelector('[data-country]').onchange = async (e) => { S.user = await net.api('/api/me', { method: 'PATCH', body: { country: e.target.value } }); };
  $app.querySelector('[data-showcountry]').onchange = async (e) => { S.user = await net.api('/api/me', { method: 'PATCH', body: { showCountry: e.target.checked } }); };
};

// ---------- realtime events ----------
net.on('status', ({ status }) => {
  const el = document.getElementById('conn');
  if (el) { el.className = 'conn ' + status; el.lastChild.textContent = status === 'online' ? 'Online' : status === 'connecting' ? 'Connecting' : 'Offline'; }
});
net.on('welcome', (m) => { if (m.user) S.user = m.user; journey.flush(); });
net.on('closed', ({ code }) => { if (code === 4001) toast('Signed in on another tab or device.', { err: true }); if (code === 4401) signOut(); });
net.on('banned', (m) => { overlay(`<div class="sheet center stack"><h2>Account suspended</h2><div class="muted">${esc(m.reason || '')}</div></div>`, { dismiss: false }); });
net.on('session.replaced', () => {});
net.on('error', (m) => {
  toast(ERRORS[m.code] || 'Something went wrong.', { err: true });
  if (m.scope === 'room' && current()[0] === 'room' && !S.room) go('/join', true);
  if (m.scope === 'mm') { S.mm = null; if (current()[0] === 'mm') go('/play', true); }
});
net.on('toast', (m) => toast(m.text));
net.on('room.state', (m) => { const was = S.room; S.room = m.room; if (current()[0] === 'room') routes.room(); else if (!was && !S.game) go('/room'); });
net.on('room.closed', (m) => { S.room = null; if (m.reason !== 'left') toast(ERRORS[m.reason] || 'Room closed.'); if (current()[0] === 'room') go('/play', true); });
net.on('mm.searching', (m) => { if (S.mm) S.mm.queueSize = m.queueSize; });
net.on('mm.timeout', () => { if (S.mm) { S.mm.timeout = true; if (current()[0] === 'mm') routes.mm(); } });
net.on('mm.cancelled', () => {});
net.on('match.found', (m) => {
  S.mm = null; closeOverlay();
  S.match = m.match;
  if (S.game && S.game.view?.id !== m.match.id) endGameView();
  if (current()[0] === 'match') routes.match(); else go('/match');
});
net.on('match.state', (m) => {
  S.match = m.match;
  if (S.game?.online && S.game.view.id === m.match.id) S.game.onState(m.match);
  else if (!m.match.result) { if (current()[0] === 'match') routes.match(); else go('/match'); }
});
net.on('match.ack', (m) => { if (S.game?.online && m.matchId === S.game.view.id) S.game.onAck(m); });
net.on('match.progress', (m) => { if (S.game?.online && m.matchId === S.game.view.id) S.game.onProgress(m.progress); });
net.on('match.end', (m) => { if (S.game?.online && m.matchId === S.game.view.id) S.game.onEnd(m); else if (S.match?.id === m.matchId) S.match.result = m.result; });
net.on('match.chat', (m) => {
  const mine = m.from === S.user.id; sound.chat();
  const host = document.getElementById(mine ? 'myBubble' : (innerWidth > 760 ? 'opBubble' : 'myBubble'));
  if (!host) return;
  host.innerHTML = `<div class="bubble" style="${mine ? 'left' : 'right'}:8px">${mine ? '' : '💬 '}${esc(m.text)}</div>`;
  clearTimeout(host._t); host._t = setTimeout(() => (host.innerHTML = ''), 2600);
});
net.on('match.opponent_status', (m) => {
  const el = document.getElementById('opStatus');
  if (!m.connected) {
    toast(`Opponent disconnected — they have ${Math.round((m.graceUntil - Date.now()) / 1000)}s to come back. Keep playing!`);
    if (el) el.innerHTML = `<div class="oppstatus">Reconnecting…</div>`;
  } else { toast('Opponent reconnected.'); if (el) el.innerHTML = ''; }
});
net.on('match.rematch_request', (m) => toast('Your opponent wants a rematch!', { action: { label: 'Accept', run: () => net.send({ t: 'match.rematch', matchId: m.matchId }) } }));
net.on('tour.state', (m) => { S.tour = m.tour; if (current()[0] === 'tour') routes.tour(); else if (!S.game || S.game.ended) { if (current()[0] !== 'match') go('/tour'); } });
net.on('tour.closed', () => { S.tour = null; if (current()[0] === 'tour') go('/play', true); });
net.on('presence', () => { if (current()[0] === 'friends') routes.friends(); });
net.on('friends.changed', async () => { try { S.friends = await net.api('/api/friends'); if (current()[0] === 'friends') routes.friends(); } catch {} });
net.on('invite', (m) => {
  const text = `${m.from.username} invited you to ${m.kind === 'tour' ? 'a tournament' : 'a room'} (${m.code})`;
  toast(text, { action: { label: 'Join', run: () => net.send({ t: m.kind === 'tour' ? 'tour.join' : 'room.join', code: m.code }) } });
  if (document.hidden && S.settings.notifications && 'Notification' in window && Notification.permission === 'granted') new Notification('Colour Pour Challenge', { body: text, icon: '/img/icon-192.png' });
});

// ---------- boot ----------
if (new URLSearchParams(location.search).has('debug')) window.__wsb = { S, net, solve: null };
async function boot() {
  applySettings();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  if (S.token) net.setToken(S.token);
  const mine = S.token ? net.api('/api/me') : null; mine?.catch(() => {}); // asked for together with the settings, so start-up waits once
  try {
    const t0 = Date.now();
    S.config = await net.api('/api/config');
    net.clockOffset = S.config.serverNow + (Date.now() - t0) / 2 - Date.now();
    net.setFirebase(S.config.firebase);
  } catch { S.config = null; }
  if (S.token) {
    try { S.user = await mine; net.connect(S.user.id); journey.use(S.user.id, S.user.journey); }
    catch (e) {
      if (e.status === 401) { S.token = null; store.set('token', null); }
      else { S.user = store.get('lastUser', null); if (S.user) { net.connect(S.user.id); journey.use(S.user.id); } }
    }
  }
  if (!S.token) { const l = store.get('lastUser', null); if (l?.local) { S.user = l; journey.use('local'); upgradeLocal(); } }
  if (S.user) { store.set('lastUser', S.user); account.start(); }
  journey.onChange(() => { if (['play', 'journey'].includes(current()[0])) render(); });
  const [r, code] = current();
  if (r === 'join' && code && !S.user) store.set('pendingJoin', code);
  render();
  document.addEventListener('pointerdown', () => sound.unlock(), { once: true });
}
boot();
