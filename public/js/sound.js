// Sound manager. Procedural Web Audio by default (no network needed during play).
// Drop licensed files into /public/sounds/<name>.mp3 (see sounds/README.md) and they
// are preloaded at start and used instead of the synthesized version.
const FILE_SOUNDS = ['pour', 'splash', 'drops', 'tap', 'complete', 'victory', 'defeat', 'error', 'tick', 'go', 'creak', 'select'];

class SoundManager {
  constructor() {
    this.ctx = null; this.sfxVol = 0.8; this.musicVol = 0.4; this.sfxOn = true; this.musicOn = false; this.vibrateOn = true;
    this.buffers = {}; this.pour = null; this.pourRefs = 0; this.music = null; this.noise = null; this.active = new Set();
  }
  configure({ sound, music, vibration, sfxVolume, musicVolume }) {
    if (sound !== undefined) this.sfxOn = sound;
    if (vibration !== undefined) this.vibrateOn = vibration;
    if (sfxVolume !== undefined) this.sfxVol = sfxVolume;
    if (musicVolume !== undefined) { this.musicVol = musicVolume; if (this.musicGain) this.musicGain.gain.value = this.musicVol * 0.18; }
    if (this.sfxBus) this.sfxBus.gain.value = this.sfxOn ? this.sfxVol : 0;
    if (music !== undefined) { this.musicOn = music; music ? this.startMusic() : this.stopMusic(); }
  }
  /** Must be called from a user gesture (browser autoplay rules). */
  unlock() {
    if (this.ctx) { if (this.ctx.state === 'suspended') this.ctx.resume(); return; }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    this.ctx = new AC();
    this.sfxBus = this.ctx.createGain(); this.sfxBus.gain.value = this.sfxOn ? this.sfxVol : 0; this.sfxBus.connect(this.ctx.destination);
    const len = this.ctx.sampleRate * 2;
    this.noise = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
    const d = this.noise.getChannelData(0);
    let b0 = 0, b1 = 0; // pinkish noise sounds more like water than white noise
    for (let i = 0; i < len; i++) { const w = Math.random() * 2 - 1; b0 = 0.99765 * b0 + w * 0.099; b1 = 0.963 * b1 + w * 0.2965; d[i] = (b0 + b1 + w * 0.18) * 0.3; }
    this.preload();
    if (this.musicOn) this.startMusic();
  }
  async preload() {
    let present = [];
    try { present = await (await fetch('/api/sounds')).json(); } catch { return; }
    await Promise.all(FILE_SOUNDS.filter((n) => present.includes(n)).map(async (n) => {
      try {
        const r = await fetch(`/sounds/${n}.mp3`, { cache: 'force-cache' });
        if (!r.ok || !(r.headers.get('content-type') || '').includes('audio')) return;
        this.buffers[n] = await this.ctx.decodeAudioData(await r.arrayBuffer());
      } catch {}
    }));
  }
  get ok() { return this.ctx && this.sfxOn && this.ctx.state === 'running'; }
  vibrate(p) { if (this.vibrateOn && navigator.vibrate) try { navigator.vibrate(p); } catch {} }

  playFile(name, vol = 1, rate = 1) {
    const b = this.buffers[name]; if (!b) return false;
    const s = this.ctx.createBufferSource(); s.buffer = b; s.playbackRate.value = rate;
    const g = this.ctx.createGain(); g.gain.value = vol; s.connect(g).connect(this.sfxBus); s.start();
    this.track(s); return true;
  }
  track(node) { this.active.add(node); node.onended = () => this.active.delete(node); }
  tone(freq, dur, { type = 'sine', vol = 0.2, at = 0, glide = 0, attack = 0.005 } = {}) {
    const t = this.ctx.currentTime + at;
    const o = this.ctx.createOscillator(); o.type = type; o.frequency.setValueAtTime(freq, t);
    if (glide) o.frequency.exponentialRampToValueAtTime(Math.max(40, freq * glide), t + dur);
    const g = this.ctx.createGain(); g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(vol, t + attack); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(this.sfxBus); o.start(t); o.stop(t + dur + 0.02); this.track(o);
  }
  noiseBurst(dur, { freq = 2000, q = 1, vol = 0.3, type = 'bandpass', at = 0 } = {}) {
    const t = this.ctx.currentTime + at;
    const s = this.ctx.createBufferSource(); s.buffer = this.noise; s.playbackRate.value = 1;
    const f = this.ctx.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q;
    const g = this.ctx.createGain(); g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    s.connect(f).connect(g).connect(this.sfxBus); s.start(t, Math.random()); s.stop(t + dur + 0.02); this.track(s);
  }

  // ---- gameplay events ----
  select() { if (!this.ok) return; this.vibrate(8); if (this.playFile('select', 0.7)) return; this.tone(2600, 0.08, { vol: 0.09 }); this.tone(3900, 0.06, { vol: 0.04, type: 'triangle' }); }
  lift() { if (!this.ok) return; this.noiseBurst(0.12, { freq: 5200, q: 3, vol: 0.05 }); }
  creak() { if (!this.ok) return; if (this.playFile('creak', 0.5)) return; this.tone(320, 0.14, { type: 'sawtooth', vol: 0.025, glide: 1.25, attack: 0.03 }); }
  tap() { if (!this.ok) return; if (this.playFile('tap', 0.6)) return; this.tone(2100, 0.1, { vol: 0.08 }); this.tone(3150, 0.07, { vol: 0.03, type: 'triangle', at: 0.005 }); }
  error() { if (!this.ok) return; this.vibrate([30, 40, 30]); if (this.playFile('error', 0.6)) return; this.tone(220, 0.09, { type: 'square', vol: 0.05 }); this.tone(185, 0.12, { type: 'square', vol: 0.05, at: 0.1 }); }
  splash(intensity = 1) { if (!this.ok) return; if (this.playFile('splash', 0.35 * intensity, 0.9 + Math.random() * 0.2)) return; this.noiseBurst(0.22, { freq: 1500, q: 0.7, vol: 0.12 * intensity }); }
  drops() {
    if (!this.ok) return; if (this.playFile('drops', 0.6)) return;
    [0, 0.09, 0.2].forEach((at, i) => this.tone(1400 - i * 180 + Math.random() * 120, 0.09, { vol: 0.05, at, glide: 1.6 }));
  }
  complete() {
    if (!this.ok) return; this.vibrate([20, 30, 40]); if (this.playFile('complete', 0.8)) return;
    [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => { this.tone(f, 0.5, { vol: 0.08, at: i * 0.07 }); this.tone(f * 2, 0.3, { vol: 0.02, at: i * 0.07 + 0.01, type: 'triangle' }); });
  }
  tick() { if (!this.ok) return; this.vibrate(15); if (this.playFile('tick', 0.7)) return; this.tone(880, 0.12, { vol: 0.12, type: 'triangle' }); }
  go() { if (!this.ok) return; this.vibrate(60); if (this.playFile('go', 0.8)) return; this.tone(1318.5, 0.35, { vol: 0.14, type: 'triangle' }); this.tone(659.25, 0.35, { vol: 0.08 }); }
  opponentBottle() { if (!this.ok) return; this.tone(740, 0.12, { vol: 0.04, type: 'triangle' }); }
  chat() { if (!this.ok) return; this.tone(1200, 0.08, { vol: 0.05 }); this.tone(1600, 0.08, { vol: 0.04, at: 0.07 }); }
  victory() {
    if (!this.ok) return; this.vibrate([50, 50, 120]); if (this.playFile('victory', 0.8)) return;
    [523.25, 659.25, 783.99, 1046.5, 1318.5].forEach((f, i) => this.tone(f, 0.45, { vol: 0.1, at: i * 0.11, type: i % 2 ? 'triangle' : 'sine' }));
    this.tone(1567.98, 0.9, { vol: 0.08, at: 0.6 });
  }
  defeat() {
    if (!this.ok) return; this.vibrate(120); if (this.playFile('defeat', 0.7)) return;
    [392, 349.23, 311.13, 261.63].forEach((f, i) => this.tone(f, 0.45, { vol: 0.07, at: i * 0.16, type: 'triangle' }));
  }

  /** Continuous pour. Pitch rises as the receiving bottle fills (just like real glass). Ref-counted: never doubles up. */
  pourStart(fill = 0, amount = 1) {
    if (!this.ok) return;
    this.pourRefs++;
    if (this.pour) return;
    const t = this.ctx.currentTime;
    const g = this.ctx.createGain(); g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(0.22 * Math.min(1, 0.6 + amount * 0.15), t + 0.06);
    let src, f, f2;
    if (this.buffers.pour) {
      src = this.ctx.createBufferSource(); src.buffer = this.buffers.pour; src.loop = true; src.connect(g);
    } else {
      src = this.ctx.createBufferSource(); src.buffer = this.noise; src.loop = true;
      f = this.ctx.createBiquadFilter(); f.type = 'bandpass'; f.Q.value = 1.6; f.frequency.value = 500 + fill * 900;
      f2 = this.ctx.createBiquadFilter(); f2.type = 'lowpass'; f2.frequency.value = 3200;
      // a slow wobble on the resonance gives the "glug" texture
      const lfo = this.ctx.createOscillator(); lfo.frequency.value = 7 + Math.random() * 3;
      const lg = this.ctx.createGain(); lg.gain.value = 120; lfo.connect(lg).connect(f.frequency); lfo.start(); this.lfo = lfo;
      src.connect(f).connect(f2).connect(g);
    }
    g.connect(this.sfxBus);
    src.start(t, Math.random());
    this.pour = { src, g, f };
    this.bubbleTimer = setInterval(() => { if (Math.random() < 0.6) this.tone(500 + Math.random() * 900 + fill * 400, 0.05, { vol: 0.018, glide: 1.8 }); }, 70);
  }
  pourFill(fill) { if (this.pour?.f) this.pour.f.frequency.setTargetAtTime(500 + fill * 900, this.ctx.currentTime, 0.05); }
  pourStop(force = false) {
    if (!this.pour) { this.pourRefs = 0; return; }
    this.pourRefs = force ? 0 : Math.max(0, this.pourRefs - 1);
    if (this.pourRefs > 0) return;
    const { src, g } = this.pour; const t = this.ctx.currentTime;
    g.gain.cancelScheduledValues(t); g.gain.setValueAtTime(g.gain.value, t); g.gain.linearRampToValueAtTime(0, t + 0.08);
    src.stop(t + 0.1); this.lfo?.stop(t + 0.1); this.lfo = null;
    clearInterval(this.bubbleTimer);
    this.pour = null;
  }
  stopAll() {
    this.pourStop(true);
    for (const n of this.active) { try { n.stop(); } catch {} }
    this.active.clear();
  }

  // ---- ambient music: slow evolving pad, generated ----
  startMusic() {
    if (!this.ctx || this.music) return;
    const chords = [[220, 277.18, 329.63], [196, 246.94, 329.63], [174.61, 220, 261.63], [196, 246.94, 293.66]];
    this.musicGain = this.ctx.createGain(); this.musicGain.gain.value = this.musicVol * 0.18;
    const lp = this.ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 900;
    this.musicGain.connect(lp).connect(this.ctx.destination);
    let i = 0;
    const play = () => {
      const t = this.ctx.currentTime;
      for (const f of chords[i++ % chords.length]) for (const det of [-4, 4]) {
        const o = this.ctx.createOscillator(); o.type = 'sine'; o.frequency.value = f; o.detune.value = det;
        const g = this.ctx.createGain(); g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(0.12, t + 1.5); g.gain.linearRampToValueAtTime(0, t + 6.2);
        o.connect(g).connect(this.musicGain); o.start(t); o.stop(t + 6.4);
      }
    };
    play(); this.music = setInterval(play, 5000);
  }
  stopMusic() { clearInterval(this.music); this.music = null; if (this.musicGain) { this.musicGain.disconnect(); this.musicGain = null; } }
}
export const sound = new SoundManager();
