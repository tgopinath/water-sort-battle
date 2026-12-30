// Canvas board renderer: glass bottles, volume-correct liquid under tilt, pour streams,
// waves, bubbles, splashes, completion glow. Logic state is authoritative; this only animates.
import { COLORS, CAPACITY, pourAmount, topGroup, isBottleComplete, cloneBoard } from '/shared/engine.js';

const TAU = Math.PI * 2;
const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);
const easeOut = (t) => 1 - (1 - t) ** 3;
// Glossy trays, one colour per row (as on the game's card art).
const TRAYS = [['#5cc8ff', '#1f86e8', '#0f4fa8'], ['#ff7ac0', '#e0308c', '#8f1460'], ['#b794ff', '#7c4dff', '#43239c']];
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;

function shade(hex, amt) {
  const n = parseInt(hex.slice(1), 16);
  let r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  if (amt > 0) { r += (255 - r) * amt; g += (255 - g) * amt; b += (255 - b) * amt; }
  else { r *= 1 + amt; g *= 1 + amt; b *= 1 + amt; }
  return `rgb(${r | 0},${g | 0},${b | 0})`;
}

// --- polygon helpers (volume-preserving liquid under rotation) ---
function clipBelow(poly, Y) { // keep part with y >= Y
  const out = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const ina = a[1] >= Y, inb = b[1] >= Y;
    if (ina) out.push(a);
    if (ina !== inb) { const t = (Y - a[1]) / (b[1] - a[1]); out.push([a[0] + (b[0] - a[0]) * t, Y]); }
  }
  return out;
}
function area(poly) {
  let s = 0;
  for (let i = 0; i < poly.length; i++) { const a = poly[i], b = poly[(i + 1) % poly.length]; s += a[0] * b[1] - b[0] * a[1]; }
  return Math.abs(s) / 2;
}

export class BoardView {
  constructor(canvas, opts = {}) {
    this.c = canvas; this.ctx = canvas.getContext('2d');
    this.opts = { interactive: true, frosted: false, cap: CAPACITY, ...opts };
    this.sound = opts.sound || null;
    this.settings = { quality: 'high', reducedMotion: false, symbols: false, ...(opts.settings || {}) };
    this.bottles = []; this.board = []; this.selected = -1; this.anims = []; this.particles = [];
    this.mystery = false; this.locked = false; this.hint = null; this.completedKnown = new Set();
    this.time = 0; this.running = true; this.last = performance.now();
    this.resize = this.resize.bind(this);
    this.ro = new ResizeObserver(this.resize); this.ro.observe(canvas);
    if (this.opts.interactive) canvas.addEventListener('pointerdown', (e) => this.onPointer(e));
    this.loop = this.loop.bind(this); requestAnimationFrame(this.loop);
    // Background tabs throttle rAF; advance animations on wall-clock time so a pour never blocks play.
    this.watchdog = setInterval(() => { const now = performance.now(); if (now - this.last > 250) this.frame(now, false); }, 200);
  }
  destroy() { this.running = false; clearInterval(this.watchdog); this.ro.disconnect(); this.sound?.pourStop(true); }
  setSettings(s) { Object.assign(this.settings, s); }
  get speed() { return this.settings.reducedMotion ? 0.45 : this.settings.quality === 'low' ? 0.7 : 1; }

  /** Replace the board. Keeps per-bottle animation objects when the count matches. */
  setBoard(board, { mystery = this.mystery, keepHidden = false } = {}) {
    this.board = cloneBoard(board);
    this.mystery = mystery;
    const n = board.length;
    if (this.bottles.length !== n) this.bottles = board.map(() => ({ x: 0, y: 0, mx: 0, my: 0, angle: 0, lift: 0, shake: 0, glow: 0, bounce: 0, wave: 0, busy: 0, layers: [], hidden: 0, complete: false }));
    board.forEach((b, i) => {
      const bt = this.bottles[i];
      bt.layers = b.map((c) => ({ c, a: 1 }));
      bt.busy = 0;
      bt.complete = isBottleComplete(b, this.opts.cap);
      if (!keepHidden) bt.hidden = mystery ? Math.max(0, b.length - topGroup(b).count) : 0;
      else bt.hidden = Math.min(bt.hidden, Math.max(0, b.length - topGroup(b).count));
    });
    this.anims = []; this.selected = -1; this.hint = null;
    this.sound?.pourStop(true);
    this.resize();
  }
  setCompletedKnown(idx) { // frosted/opponent view
    for (const i of idx) if (!this.completedKnown.has(i)) { this.completedKnown.add(i); if (this.bottles[i]) this.bottles[i].glow = 1; }
  }
  isBusy() { return this.anims.length > 0; }

  resize() {
    const r = this.c.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.w = r.width; this.h = r.height; this.dpr = dpr;
    this.c.width = Math.max(1, Math.round(r.width * dpr)); this.c.height = Math.max(1, Math.round(r.height * dpr));
    const n = this.bottles.length; if (!n) return;
    const ratio = 2.9; let best = null;
    for (let rows = 1; rows <= 3; rows++) {
      const per = Math.ceil(n / rows);
      const W = Math.min((this.w - 12) / (per * 1.36 + 0.3), (this.h - 24) / (rows * (ratio + 1.2)), this.opts.frosted ? 44 : 84);
      if (!best || W > best.W * 1.06) best = { rows, per, W };
    }
    const { rows, per, W } = best;
    this.W = W; this.H = W * ratio; this.iw = W * 0.86; this.nw = W * 0.56;
    const gapX = W * 1.36, rowH = this.H + W * 1.2;
    const totalH = rows * rowH;
    const top = Math.max(8, (this.h - totalH) / 2) + W * 0.78;
    for (let i = 0; i < n; i++) {
      const row = Math.floor(i / per);
      const inRow = Math.min(per, n - row * per);
      const x0 = this.w / 2 - ((inRow - 1) * gapX) / 2;
      const b = this.bottles[i];
      b.x = x0 + (i - row * per) * gapX; b.y = top + row * rowH;
      if (!b.busy) { b.mx = b.x; b.my = b.y; }
    }
    // interior polygon in local coords (mouth at origin, body along +y)
    this.poly = this.profile(this.nw, this.iw, this.H, W * 0.2, W * 0.5, W * 0.2);
    this.outer = this.profile(W * 0.7, W, this.H + W * 0.07, W * 0.18, W * 0.46, W * 0.27);
    this.topPad = W * 0.52;
    this.unitVol = area(clipBelow(this.poly, this.topPad)) / this.opts.cap;
  }

  /** Bottle outline: neck (width n) to y0, curved shoulder to y1, body (width b), rounded base. */
  profile(n, b, H, y0, y1, r) {
    const right = [[n / 2, 0], [n / 2, y0]];
    for (let k = 1; k <= 8; k++) { const t = k / 8, e = t * t * (3 - 2 * t); right.push([n / 2 + (b - n) / 2 * e, y0 + (y1 - y0) * t]); }
    for (let k = 0; k <= 6; k++) { const a = (k / 6) * Math.PI / 2; right.push([b / 2 - r + Math.cos(a) * r, H - r + Math.sin(a) * r]); }
    return [...right.map(([x, y]) => [-x, y]), ...right.reverse()];
  }
  // --- geometry ---
  worldPoly(b) {
    const c = Math.cos(b.angle), s = Math.sin(b.angle), my = b.my - b.lift + b.bounce;
    const mx = b.mx + b.shake;
    return this.poly.map(([x, y]) => [mx + x * c - y * s, my + x * s + y * c]);
  }
  surfaceY(P, vol) {
    let lo = Infinity, hi = -Infinity;
    for (const p of P) { if (p[1] < lo) lo = p[1]; if (p[1] > hi) hi = p[1]; }
    if (vol <= 0) return hi + 1;
    for (let i = 0; i < 24; i++) { const mid = (lo + hi) / 2; if (area(clipBelow(P, mid)) > vol) lo = mid; else hi = mid; }
    return (lo + hi) / 2;
  }
  /** Tilt at which the surface reaches the lip for a given volume (radians, >0). */
  angleFor(vol) {
    let lo = 0, hi = Math.PI * 0.75;
    for (let i = 0; i < 20; i++) {
      const th = (lo + hi) / 2, c = Math.cos(th), s = Math.sin(th);
      const P = this.poly.map(([x, y]) => [x * c - y * s, x * s + y * c]);
      if (area(clipBelow(P, 0)) > vol) lo = th; else hi = th;
    }
    return (lo + hi) / 2;
  }
  volume(b) { return b.layers.reduce((s, l) => s + l.a, 0) * this.unitVol; }

  // --- input ---
  hit(x, y) {
    for (let i = 0; i < this.bottles.length; i++) {
      const b = this.bottles[i];
      if (Math.abs(x - b.x) < this.W * 0.68 && y > b.y - this.W * 0.7 && y < b.y + this.H + this.W * 0.4) return i;
    }
    return -1;
  }
  onPointer(e) {
    if (this.locked) return;
    const r = this.c.getBoundingClientRect();
    const i = this.hit(e.clientX - r.left, e.clientY - r.top);
    this.sound?.unlock?.();
    if (i < 0) { if (this.selected >= 0) this.deselect(); return; }
    this.tapBottle(i);
  }
  tapBottle(i) {
    const b = this.bottles[i];
    if (b.busy) return;
    if (this.selected < 0) {
      if (!this.board[i].length || b.complete) { b.shake = 0.001; this.shakeT(i, 0.5); return; }
      this.selected = i; this.sound?.select(); this.sound?.lift(); this.opts.onSelect?.(i);
      return;
    }
    if (this.selected === i) { this.deselect(); return; }
    const from = this.selected;
    if (pourAmount(this.board, from, i, this.opts.cap) > 0) {
      const ok = this.opts.onMove ? this.opts.onMove(from, i) : true;
      if (ok !== false) this.selected = -1;
    } else {
      this.sound?.error(); this.shakeT(i, 1); this.deselect(true);
      this.opts.onInvalid?.(from, i);
    }
  }
  deselect(silent) { if (this.selected >= 0 && !silent) this.sound?.tap(); this.selected = -1; }
  shakeT(i, k) { this.anims.push({ type: 'shake', i, t: 0, dur: 320, k }); }

  /** Animate a validated pour. Call after the logical board was updated by the controller. */
  pour(from, to, nextBoard) {
    this.hint = null;
    const amount = pourAmount(this.board, from, to, this.opts.cap);
    if (!amount) { this.setBoard(nextBoard, { keepHidden: true }); return; }
    const src = this.bottles[from], dst = this.bottles[to];
    const color = this.board[from][this.board[from].length - 1];
    this.board = cloneBoard(nextBoard);
    src.busy++; dst.busy++;
    const dstTop = dst.layers[dst.layers.length - 1];
    if (!dstTop || dstTop.c !== color) dst.layers.push({ c: color, a: 0 });
    const dir = dst.x >= src.x ? 1 : -1;
    const sp = this.speed;
    this.anims.push({ type: 'pour', from, to, amount, color, dir, t: 0, phase: 'go',
      dGo: 280 / sp, dPour: (260 + 230 * amount) / sp, dBack: 300 / sp,
      srcStart: src.layers.reduce((s, l) => s + l.a, 0), dstStart: dst.layers.reduce((s, l) => s + l.a, 0),
      moved: 0, headT: 0, tailT: 0, splashed: false, startX: src.mx, startY: src.my, startLift: src.lift });
    this.sound?.creak();
  }

  // --- loop ---
  loop(now) {
    if (!this.running) return;
    this.frame(now, true);
    requestAnimationFrame(this.loop);
  }
  frame(now, draw) {
    const elapsed = Math.max(0, now - this.last); this.last = now;
    // animations follow real time (sub-stepped so phases never skip); physics is clamped
    let left = Math.min(elapsed, 5000);
    while (left > 0) { const step = Math.min(50, left); this.time += step; this.update(step); left -= step; }
    if (draw) this.draw();
  }
  update(dt) {
    const sel = this.selected;
    this.bottles.forEach((b, i) => {
      if (!b.busy) {
        const target = i === sel ? this.W * 0.55 : 0;
        b.lift += (target - b.lift) * Math.min(1, dt / 70);
        b.mx += (b.x - b.mx) * Math.min(1, dt / 60); b.my += (b.y - b.my) * Math.min(1, dt / 60);
        b.angle *= Math.max(0, 1 - dt / 60);
      }
      b.glow = Math.max(0, b.glow - dt / 1600);
      b.wave = Math.max(0, b.wave - dt / 900);
      b.bounce *= Math.max(0, 1 - dt / 120);
    });
    for (const a of [...this.anims]) {
      a.t += dt;
      if (a.type === 'shake') {
        const b = this.bottles[a.i], p = a.t / a.dur;
        b.shake = Math.sin(p * Math.PI * 6) * (1 - p) * this.W * 0.12 * a.k;
        if (p >= 1) { b.shake = 0; this.anims.splice(this.anims.indexOf(a), 1); }
      } else if (a.type === 'pour') this.stepPour(a, dt);
    }
    // particles
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.life -= dt; if (p.life <= 0) { this.particles.splice(i, 1); continue; }
      p.vy += (p.g ?? 0.0012) * dt; p.x += p.vx * dt; p.y += p.vy * dt;
    }
    // ambient bubbles in liquid (high quality only)
    if (this.settings.quality === 'high' && !this.settings.reducedMotion && !this.opts.frosted && Math.random() < dt / 260) {
      const i = Math.floor(Math.random() * this.bottles.length), b = this.bottles[i];
      if (b.layers.length && !b.busy) {
        const vol = this.volume(b); const P = this.worldPoly(b); const sy = this.surfaceY(P, vol);
        this.spawn({ x: b.mx + (Math.random() - 0.5) * this.iw * 0.6, y: b.my - b.lift + this.H - this.W * 0.3, vx: 0, vy: -0.02, g: -0.00003, life: 1400, r: 1 + Math.random() * 1.6, kind: 'bubble', minY: sy + 2 });
      }
    }
  }
  spawn(p) { if (this.particles.length < 220 && this.settings.quality !== 'low' && !this.settings.reducedMotion) this.particles.push(p); }

  pourPose(a, src, dst, th) {
    const gap = this.H * 0.14 + this.W * 0.4;
    const lipX = dst.x, lipY = dst.y - gap;
    // lip is the neck's edge, local (dir*w/2, 0); place mouth so the lip sits above the destination's mouth
    // lip = local (dir*w/2, 0) rotated by dir*th  ->  (dir*w/2*cos th, w/2*sin th)
    return { mx: lipX - a.dir * (this.nw / 2) * Math.cos(th) - a.dir * this.nw * 0.1, my: lipY - (this.nw / 2) * Math.sin(th) };
  }

  stepPour(a, dt) {
    const src = this.bottles[a.from], dst = this.bottles[a.to];
    const unit = this.unitVol;
    const remainStart = a.srcStart * unit;
    const thStart = a.thStart ??= this.angleFor(remainStart) + 0.05;
    if (a.phase === 'go') {
      const p = ease(clamp(a.t / a.dGo, 0, 1));
      const th = thStart * p;
      const pose = this.pourPose(a, src, dst, thStart);
      src.mx = lerp(a.startX, pose.mx, p); src.my = lerp(a.startY - a.startLift, pose.my, p); src.lift = 0;
      src.angle = a.dir * th;
      if (a.t >= a.dGo) { a.phase = 'pour'; a.t = 0; this.sound?.pourStart(a.dstStart / this.opts.cap, a.amount); }
    } else if (a.phase === 'pour') {
      const p = clamp(a.t / a.dPour, 0, 1);
      a.headT = clamp(a.t / (90 / this.speed), 0, 1);
      const flow = ease(clamp((a.t - 60 / this.speed) / (a.dPour - 60 / this.speed), 0, 1));
      const moved = a.amount * flow;
      // move liquid between visual layers
      const sTop = src.layers[src.layers.length - 1], dTop = dst.layers[dst.layers.length - 1];
      const d = moved - a.moved; a.moved = moved;
      if (sTop) sTop.a -= d;
      if (dTop) dTop.a += d;
      while (src.layers.length && src.layers[src.layers.length - 1].a <= 1e-4) {
        const rest = src.layers.pop().a; // carry rounding into the next layer of same color
        if (src.layers.length && rest < 0 && src.layers[src.layers.length - 1].c === a.color) src.layers[src.layers.length - 1].a += rest;
      }
      const remain = src.layers.reduce((s, l) => s + l.a, 0) * unit;
      const th = Math.max(this.angleFor(remain) + 0.06, thStart);
      src.angle = a.dir * th;
      const pose = this.pourPose(a, src, dst, th);
      src.mx = pose.mx; src.my = pose.my;
      dst.wave = Math.max(dst.wave, 0.8);
      this.sound?.pourFill((a.dstStart + moved) / this.opts.cap);
      if (a.headT >= 1 && !a.splashed) { a.splashed = true; this.sound?.splash(Math.min(1.2, 0.6 + a.amount * 0.2)); }
      if (a.headT >= 1 && Math.random() < dt / 30) {
        const sy = this.surfaceY(this.worldPoly(dst), this.volume(dst));
        this.spawn({ x: dst.x + (Math.random() - 0.5) * this.iw * 0.4, y: sy, vx: (Math.random() - 0.5) * 0.08, vy: -0.08 - Math.random() * 0.08, life: 380, r: 1.2 + Math.random() * 1.5, color: COLORS[a.color].hex, kind: 'drop' });
        this.spawn({ x: dst.x + (Math.random() - 0.5) * this.iw * 0.5, y: Math.min(sy + this.W * 0.6, dst.y + this.H - this.W * 0.15), vx: 0, vy: -0.03, g: -0.00004, life: 700, r: 1 + Math.random(), kind: 'bubble', minY: sy + 1 });
      }
      if (p >= 1) {
        a.phase = 'back'; a.t = 0; a.backX = src.mx; a.backY = src.my; a.backAngle = src.angle;
        this.sound?.pourStop(); this.sound?.drops();
        // normalise layers to whole units of the logical state
        this.syncBottle(a.from); this.syncBottle(a.to);
        for (let k = 0; k < 3; k++) this.spawn({ x: dst.x, y: dst.y - this.H * 0.1 - k * 6, vx: (Math.random() - 0.5) * 0.02, vy: 0.05, life: 500, r: 1.6, color: COLORS[a.color].hex, kind: 'drop' });
      }
    } else {
      const p = ease(clamp(a.t / a.dBack, 0, 1));
      a.tailT = clamp(a.t / (140 / this.speed), 0, 1);
      src.mx = lerp(a.backX, src.x, p); src.my = lerp(a.backY, src.y, p); src.angle = lerp(a.backAngle, 0, p);
      if (a.t >= a.dBack) {
        src.angle = 0; src.mx = src.x; src.my = src.y; src.busy--; dst.busy--; src.bounce = this.W * 0.12;
        this.anims.splice(this.anims.indexOf(a), 1);
        this.sound?.tap();
        const wasComplete = dst.complete;
        dst.complete = isBottleComplete(this.board[a.to], this.opts.cap);
        src.complete = isBottleComplete(this.board[a.from], this.opts.cap);
        if (dst.complete && !wasComplete) this.celebrate(a.to);
        this.opts.onPourDone?.(a.from, a.to);
      }
    }
  }
  syncBottle(i) {
    const b = this.bottles[i], logical = this.board[i];
    b.layers = logical.map((c) => ({ c, a: 1 }));
    if (this.mystery) b.hidden = Math.min(b.hidden, Math.max(0, logical.length - topGroup(logical).count));
  }
  celebrate(i) {
    const b = this.bottles[i]; b.glow = 1;
    this.sound?.complete();
    const col = COLORS[this.board[i][0]]?.hex || '#fff';
    for (let k = 0; k < 26; k++) {
      const a = Math.random() * TAU, sp = 0.05 + Math.random() * 0.18;
      this.spawn({ x: b.x, y: b.y + this.H * 0.4, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 0.08, g: 0.0003, life: 700 + Math.random() * 400, r: 1.5 + Math.random() * 2, color: k % 3 ? col : '#fff', kind: 'spark' });
    }
    this.opts.onComplete?.(i);
  }

  // --- drawing ---
  draw() {
    if (!(this.W > 0)) return; // the board has no size yet (screen still opening)
    const { ctx } = this; const dpr = this.dpr || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, this.w, this.h);
    if (!this.bottles.length || !this.poly) return;
    // shelves
    const rowsY = [...new Set(this.bottles.map((b) => Math.round(b.y)))];
    for (const y of rowsY) {
      const inRow = this.bottles.filter((b) => Math.round(b.y) === y);
      const x0 = Math.min(...inRow.map((b) => b.x)) - this.W, x1 = Math.max(...inRow.map((b) => b.x)) + this.W;
      this.drawTray(x0 + this.W * 0.18, y + this.H + this.W * 0.02, x1 - x0 - this.W * 0.36, TRAYS[rowsY.indexOf(y) % TRAYS.length]);
    }
    const pours = this.anims.filter((a) => a.type === 'pour');
    const top = new Set(pours.map((a) => a.from));
    this.bottles.forEach((b, i) => { if (!top.has(i)) this.drawBottle(i); });
    for (const a of pours) this.drawStream(a);
    for (const i of top) this.drawBottle(i);
    this.drawParticles();
  }
  roundRect(x, y, w, h, r) { const c = this.ctx; c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath(); }

  drawTray(x, y, w, [hi, mid, lo]) {
    const { ctx, W } = this, h = W * 0.34, r = W * 0.15;
    ctx.save();
    ctx.fillStyle = 'rgba(8,2,30,0.35)'; this.roundRect(x + W * 0.12, y + h * 0.75, w - W * 0.24, h * 0.7, r); ctx.fill();
    ctx.fillStyle = lo; // feet
    for (const fx of [x + W * 0.35, x + w - W * 0.75]) { this.roundRect(fx, y + h * 0.7, W * 0.4, h * 0.6, r * 0.6); ctx.fill(); }
    const g = ctx.createLinearGradient(0, y, 0, y + h);
    g.addColorStop(0, hi); g.addColorStop(0.3, mid); g.addColorStop(1, lo);
    if (this.settings.quality === 'high') { ctx.shadowColor = mid; ctx.shadowBlur = W * 0.3; }
    ctx.fillStyle = g; this.roundRect(x, y, w, h, r); ctx.fill();
    ctx.shadowBlur = 0;
    ctx.fillStyle = 'rgba(0,0,30,0.22)'; this.roundRect(x + W * 0.1, y + h * 0.12, w - W * 0.2, h * 0.24, h * 0.12); ctx.fill(); // recess the bottles stand in
    ctx.fillStyle = 'rgba(255,255,255,0.5)'; this.roundRect(x + W * 0.16, y + h * 0.5, w - W * 0.32, h * 0.1, h * 0.05); ctx.fill();
    ctx.restore();
  }

  pathPoly(P) { const c = this.ctx; c.beginPath(); c.moveTo(P[0][0], P[0][1]); for (let k = 1; k < P.length; k++) c.lineTo(P[k][0], P[k][1]); c.closePath(); }

  drawBottle(i) {
    const { ctx } = this; const b = this.bottles[i]; const W = this.W, H = this.H, w = this.iw;
    const P = this.worldPoly(b);
    const valid = this.selected >= 0 && this.selected !== i && pourAmount(this.board, this.selected, i, this.opts.cap) > 0;
    const isSel = this.selected === i;
    const ca = Math.cos(b.angle), sa = Math.sin(b.angle), ox = b.mx + b.shake, oy = b.my - b.lift + b.bounce;
    const outer = this.outer.map(([x, y]) => [ox + x * ca - y * sa, oy + x * sa + y * ca]);
    const hinted = this.hint && (this.hint.from === i || this.hint.to === i) && !b.busy;
    // glow (completed / selected / valid target)
    const glowCol = b.complete || this.completedKnown.has(i) ? COLORS[this.board[i][0]]?.hex : null;
    if (glowCol || isSel || valid || hinted) {
      ctx.save();
      ctx.shadowColor = isSel ? '#fff' : hinted ? '#ffd84d' : valid ? '#7dffb2' : glowCol;
      ctx.shadowBlur = isSel ? 18 : hinted ? 18 + Math.sin(this.time / 160) * 8 : valid ? 12 + Math.sin(this.time / 160) * 4 : 10 + b.glow * 30;
      ctx.strokeStyle = isSel ? 'rgba(255,255,255,0.9)' : hinted ? '#ffe27a' : valid ? 'rgba(125,255,178,0.8)' : glowCol;
      ctx.lineWidth = isSel || valid || hinted ? 3 : 1.5 + b.glow * 2;
      this.pathPoly(outer); ctx.stroke(); ctx.restore();
    }
    // back glass
    ctx.save();
    this.pathPoly(outer);
    ctx.fillStyle = 'rgba(190,215,255,0.13)'; ctx.fill();
    ctx.restore();
    // liquid
    const frosted = this.opts.frosted && !this.completedKnown.has(i);
    if (b.layers.length) {
      ctx.save(); this.pathPoly(P); ctx.clip();
      let minX = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const p of P) { minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]); maxY = Math.max(maxY, p[1]); }
      let cum = 0; let prevY = maxY + 2;
      const n = b.layers.length;
      for (let k = 0; k < n; k++) {
        const L = b.layers[k]; cum += Math.max(0, L.a);
        const y = this.surfaceY(P, cum * this.unitVol);
        const hidden = k < b.hidden;
        const base = frosted ? '#8f86c9' : hidden ? '#3a3456' : COLORS[L.c].hex;
        const g = ctx.createLinearGradient(minX, 0, maxX, 0);
        g.addColorStop(0, shade(base, -0.28)); g.addColorStop(0.35, shade(base, 0.12)); g.addColorStop(0.65, base); g.addColorStop(1, shade(base, -0.35));
        ctx.fillStyle = g;
        ctx.beginPath();
        if (k === n - 1 && !frosted) { // wavy top surface
          const amp = (b.wave * 2.4 + 0.5 * (this.settings.quality === 'high' ? 1 : 0)) * (this.settings.reducedMotion ? 0 : 1);
          ctx.moveTo(minX - 4, prevY + 1.5);
          for (let x = minX - 4; x <= maxX + 4; x += 3) ctx.lineTo(x, y + Math.sin(x / (W * 0.18) + this.time / 140) * amp);
          ctx.lineTo(maxX + 4, prevY + 1.5);
        } else ctx.rect(minX - 4, y, maxX - minX + 8, prevY - y + 1.5);
        ctx.fill();
        if (k === n - 1) { // surface seen slightly from above when upright, a bright line when tilted
          if (Math.abs(b.angle) < 0.05) {
            ctx.fillStyle = shade(base, 0.42); ctx.beginPath(); ctx.ellipse((minX + maxX) / 2, y + W * 0.01, w / 2, W * 0.075, 0, 0, TAU); ctx.fill();
          } else { ctx.fillStyle = 'rgba(255,255,255,0.3)'; ctx.fillRect(minX - 4, y - 0.5, maxX - minX + 8, 2); }
        } else if (Math.abs(b.angle) < 0.05 && b.layers[k + 1].c !== L.c) { // soft band where two colours meet
          ctx.fillStyle = 'rgba(255,255,255,0.16)'; ctx.fillRect(minX - 4, y, maxX - minX + 8, Math.max(1, W * 0.03));
        }
        if (hidden && Math.abs(b.angle) < 0.05) {
          ctx.fillStyle = 'rgba(255,255,255,0.45)'; ctx.font = `700 ${W * 0.38}px "BT Emoji", system-ui`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.fillText('?', b.mx, (y + prevY) / 2);
        } else if (this.settings.symbols && !frosted && Math.abs(b.angle) < 0.05 && L.a > 0.6) {
          ctx.fillStyle = 'rgba(0,0,0,0.38)'; ctx.font = `${W * 0.32}px "BT Emoji", system-ui`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.fillText(COLORS[L.c].sym, b.mx, (y + prevY) / 2);
        }
        prevY = y;
      }
      if (frosted) { ctx.fillStyle = 'rgba(255,255,255,0.10)'; for (let yy = prevY; yy < maxY; yy += 6) ctx.fillRect(minX - 4, yy, maxX - minX + 8, 2); }
      ctx.restore();
    }
    // front glass: wall, highlights, rim
    ctx.save();
    ctx.lineWidth = Math.max(1.4, W * 0.05); ctx.lineJoin = 'round';
    const gs = ctx.createLinearGradient(ox - W / 2 * ca, oy - W / 2 * sa, ox + W / 2 * ca, oy + W / 2 * sa);
    const light = document.documentElement.dataset.theme === 'light'; // white glass disappears on a pale background
    gs.addColorStop(0, light ? 'rgba(92,84,168,0.8)' : 'rgba(235,245,255,0.85)'); gs.addColorStop(0.5, light ? 'rgba(120,112,190,0.45)' : 'rgba(200,220,255,0.35)'); gs.addColorStop(1, light ? 'rgba(92,84,168,0.7)' : 'rgba(235,245,255,0.7)');
    ctx.strokeStyle = gs; this.pathPoly(outer); ctx.stroke();
    ctx.translate(ox, oy); ctx.rotate(b.angle);
    const hl = ctx.createLinearGradient(-w * 0.42, 0, -w * 0.18, 0);
    hl.addColorStop(0, 'rgba(255,255,255,0.1)'); hl.addColorStop(0.5, 'rgba(255,255,255,0.55)'); hl.addColorStop(1, 'rgba(255,255,255,0.05)');
    ctx.fillStyle = hl; this.roundRect(-w * 0.41, W * 0.62, w * 0.17, H - W * 1.05, w * 0.085); ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.2)'; this.roundRect(w * 0.31, W * 0.75, w * 0.07, H * 0.42, w * 0.035); ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.35)'; ctx.beginPath(); ctx.ellipse(-w * 0.27, W * 0.42, w * 0.05, w * 0.1, 0.7, 0, TAU); ctx.fill();
    // cork on completed bottles, behind the rim
    if (b.complete || (this.opts.frosted && this.completedKnown.has(i))) {
      const cg = ctx.createLinearGradient(-w / 2, 0, w / 2, 0); cg.addColorStop(0, '#a8703f'); cg.addColorStop(0.45, '#efb878'); cg.addColorStop(1, '#8f5a30');
      ctx.fillStyle = cg; this.roundRect(-W * 0.31, -W * 0.36, W * 0.62, W * 0.5, W * 0.1); ctx.fill();
      ctx.fillStyle = 'rgba(255,240,210,0.45)'; this.roundRect(-W * 0.24, -W * 0.33, W * 0.48, W * 0.07, W * 0.035); ctx.fill();
    }
    const rg = ctx.createLinearGradient(0, -W * 0.1, 0, W * 0.1);
    rg.addColorStop(0, 'rgba(255,255,255,0.95)'); rg.addColorStop(0.5, 'rgba(190,215,255,0.55)'); rg.addColorStop(1, 'rgba(235,245,255,0.8)');
    ctx.fillStyle = rg; this.roundRect(-W * 0.43, -W * 0.09, W * 0.86, W * 0.18, W * 0.09); ctx.fill();
    ctx.restore();
    // valid-target arrow
    // Hint: the arrow sits on the bottle to pick up, then on the one to pour into.
    const hintArrow = hinted && (this.selected === this.hint.from ? this.hint.to === i : this.hint.from === i);
    if ((valid && !(this.hint && this.selected === this.hint.from) || hintArrow) && !this.opts.frosted) {
      ctx.save(); ctx.fillStyle = hintArrow ? '#ffd84d' : 'rgba(125,255,178,0.9)';
      const y = b.y - W * (hintArrow ? 0.4 : 0.3) + Math.sin(this.time / 180) * 3;
      ctx.beginPath(); ctx.moveTo(b.x - W * 0.18, y - W * 0.14); ctx.lineTo(b.x + W * 0.18, y - W * 0.14); ctx.lineTo(b.x, y + W * 0.06); ctx.closePath(); ctx.fill();
      ctx.restore();
    }
  }

  drawStream(a) {
    if (a.phase === 'go' || (a.phase === 'back' && a.tailT >= 1)) return;
    const { ctx } = this; const src = this.bottles[a.from], dst = this.bottles[a.to];
    const th = Math.abs(src.angle), c = Math.cos(src.angle), s = Math.sin(src.angle);
    const lx = a.dir * this.nw / 2, my = src.my - src.lift;
    const lip = [src.mx + lx * c, my + lx * s];
    const surf = this.surfaceY(this.worldPoly(dst), this.volume(dst));
    const y0 = lip[1], y1 = surf;
    const head = a.phase === 'pour' ? a.headT : 1, tail = a.phase === 'back' ? a.tailT : 0;
    const yStart = lerp(y0, y1, tail), yEnd = lerp(y0, y1, head);
    if (yEnd <= yStart) return;
    const col = COLORS[a.color].hex;
    const wid = this.iw * (a.phase === 'back' ? 0.18 * (1 - tail) : 0.26) + 1;
    ctx.save();
    ctx.beginPath();
    const segs = 14;
    const pts = [];
    for (let k = 0; k <= segs; k++) {
      const t = k / segs, y = lerp(yStart, yEnd, t);
      const off = Math.sin(y / 9 + this.time / 60) * 0.9 * (this.settings.reducedMotion ? 0 : 1);
      // gravity curve: the stream leaves the lip with a little horizontal speed
      const fall = (y - y0) / Math.max(1, y1 - y0);
      const x = lerp(lip[0], dst.x, Math.sqrt(clamp(fall, 0, 1))) + off;
      pts.push([x, y]);
    }
    ctx.moveTo(pts[0][0] - wid / 2, pts[0][1]);
    for (const p of pts) ctx.lineTo(p[0] - wid / 2 * (0.85 + 0.15 * Math.sin(p[1] / 5)), p[1]);
    for (let k = pts.length - 1; k >= 0; k--) ctx.lineTo(pts[k][0] + wid / 2, pts[k][1]);
    ctx.closePath();
    const g = ctx.createLinearGradient(lip[0] - wid, 0, lip[0] + wid, 0);
    g.addColorStop(0, shade(col, -0.2)); g.addColorStop(0.5, shade(col, 0.25)); g.addColorStop(1, shade(col, -0.2));
    ctx.fillStyle = g; ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.35)'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(pts[0][0] - wid * 0.15, pts[0][1]); for (const p of pts) ctx.lineTo(p[0] - wid * 0.15, p[1]); ctx.stroke();
    ctx.restore();
  }

  drawParticles() {
    const { ctx } = this;
    for (const p of this.particles) {
      if (p.kind === 'bubble' && p.minY !== undefined && p.y < p.minY) { p.life = 0; continue; }
      const alpha = Math.min(1, p.life / 300);
      ctx.globalAlpha = p.kind === 'bubble' ? alpha * 0.55 : alpha;
      ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, TAU);
      if (p.kind === 'bubble') { ctx.strokeStyle = '#fff'; ctx.lineWidth = 0.8; ctx.stroke(); }
      else { ctx.fillStyle = p.color || '#fff'; ctx.fill(); }
    }
    ctx.globalAlpha = 1;
  }
}
