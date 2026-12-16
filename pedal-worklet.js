// The Inaccurate Drive: DSP for the pedal, run in an AudioWorklet.
// Mono in, stereo out. A note onset triggers a "roll": new values for every stage.

const TAU = Math.PI * 2;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

class Biquad {
  constructor() { this.b0 = 1; this.b1 = this.b2 = this.a1 = this.a2 = 0; this.z1 = this.z2 = 0; }
  set(type, f, q, db, sr) {
    const w = TAU * clamp(f, 10, sr * 0.45) / sr, cs = Math.cos(w), sn = Math.sin(w), al = sn / (2 * q);
    let b0, b1, b2, a0, a1, a2;
    if (type === 'lp') { b0 = (1 - cs) / 2; b1 = 1 - cs; b2 = b0; a0 = 1 + al; a1 = -2 * cs; a2 = 1 - al; }
    else if (type === 'hp') { b0 = (1 + cs) / 2; b1 = -(1 + cs); b2 = b0; a0 = 1 + al; a1 = -2 * cs; a2 = 1 - al; }
    else { const A = Math.pow(10, db / 40); b0 = 1 + al * A; b1 = -2 * cs; b2 = 1 - al * A; a0 = 1 + al / A; a1 = -2 * cs; a2 = 1 - al / A; }
    this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0; this.a1 = a1 / a0; this.a2 = a2 / a0;
  }
  run(x) {
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
}

class Delay {
  constructor(n) { this.n = n; this.b = new Float32Array(n); this.w = 0; }
  write(x) { this.b[this.w] = x; this.w = (this.w + 1) % this.n; }
  read(d) { // d in samples, >= 1
    let r = this.w - d; while (r < 0) r += this.n;
    const i = r | 0, f = r - i;
    return this.b[i] * (1 - f) + this.b[(i + 1) % this.n] * f;
  }
}

// Two-tap delay-line pitch shifter with sin^2 crossfade.
class Shifter {
  constructor(sr) { this.d = new Delay(16384); this.W = Math.floor(sr * 0.024); this.p = 0; this.ratio = 1; } // 24 ms window: ~12 ms average delay
  run(x) {
    this.d.write(x);
    this.p += (1 - this.ratio) / this.W; this.p -= Math.floor(this.p);
    const p2 = (this.p + 0.5) % 1;
    const g1 = Math.sin(Math.PI * this.p) ** 2, g2 = Math.sin(Math.PI * p2) ** 2;
    return this.d.read(this.p * this.W + 2) * g1 + this.d.read(p2 * this.W + 2) * g2;
  }
}

const blep = (t, dt) => {
  if (t < dt) { t /= dt; return t + t - t * t - 1; }
  if (t > 1 - dt) { t = (t - 1) / dt; return t * t + t + t + 1; }
  return 0;
};

// Parameters the roll engine moves. Each lives as a position in the knob window.
const PARAMS = ['pan', 'width', 'drive', 'f1', 'f2', 'eqF', 'eqG', 'eqQ', 'modRate', 'modDepth', 'modFb', 'modMix',
  'synthMix', 'pitch', 'octMix'];

class InaccurateDrive extends AudioWorkletProcessor {
  constructor() {
    super();
    const sr = this.sr = sampleRate;
    this.knobs = { random: 0.55, lower: 0.2, upper: 0.8 };
    this.on = true; this.hold = false;
    this.clipAllow = { boost: true, od: true, dist: true, fuzz: true };
    this.sens = { clip: 0.5, stereo: 1, mono: 1, drive: 0.9, filter: 0.66, eq: 0.86, cut: 0.6, synth: 0.6, pitch: 0.6, octave: 0.7, mod: 0.8 };
    this.enable = { clip: true, stereo: true, mono: true, drive: true, filter: true, eq: true, cut: true, synth: true, pitch: true, octave: true, mod: true };
    this.w = {}; PARAMS.forEach(k => (this.w[k] = 0.5));
    this.ev = { mono: false, cut: false, synth: false, pitch: false, octave: false, octUp: true, wave: 0, synthOct: 0, mod: 'chorus', semis: 5, stages: 4, clip: 'od' };
    this.rolls = 0;

    // smoothed targets
    this.t = {}; this.s = {};
    const init = { g: 4, pan: 0, haas: 0, hp: 80, lp: 8000, eqF: 800, eqG: 0, eqQ: 1, cut: 1, pitchMix: 0, octMix: 0, synthMix: 0,
      modMix: 0.3, modRate: 0.8, modDepth: 0.5, modFb: 0, mono: 0, wet: 1, wClean: 0, wBoost: 0, wOd: 1, wDist: 0, wFuzz: 0, gb: 1 };
    for (const k in init) { this.t[k] = init[k]; this.s[k] = init[k]; }
    this.kFast = 1 - Math.exp(-1 / (0.004 * sr)); // ~4 ms glide
    this.kSlow = 1 - Math.exp(-1 / (0.03 * sr));  // ~30 ms glide for filters

    this.hp = [new Biquad(), new Biquad()]; this.lp = [new Biquad(), new Biquad()]; this.eq = new Biquad();
    this.sh1 = new Shifter(sr); this.sh2 = new Shifter(sr);
    this.modL = new Delay(4096); this.modR = new Delay(4096); this.lfo = 0;
    this.apL = new Float32Array(12); this.apR = new Float32Array(12); this.phFbL = 0; this.phFbR = 0;
    this.flFbL = 0; this.flFbR = 0;
    this.haas = new Delay(2048);
    this.odHp = 0; this.odX1 = 0; this.distLp = 0; this.fzDcX = 0; this.fzDcY = 0;

    // analysis
    this.ring = new Float32Array(4096); this.rw = 0;
    this.fast = 0; this.slow = 0; this.armed = true; this.since = 1e9; this.pitchAt = -1;
    this.f0 = 110; this.synthF = 110; this.phase = 0; this.env = 0;
    this.ctr = 0;
    this.roll(true);

    this.port.onmessage = e => {
      const m = e.data;
      if (m.knobs) Object.assign(this.knobs, m.knobs);
      if (m.enable) Object.assign(this.enable, m.enable);
      if (m.sens) Object.assign(this.sens, m.sens);
      if (m.clipAllow) Object.assign(this.clipAllow, m.clipAllow);
      if ('on' in m) this.on = m.on;
      if ('hold' in m) this.hold = m.hold;
      if (m.rollNow) this.roll(false, true);
      this.apply();
    };
  }

  rnd() { return Math.random(); }
  // map a window position (0..1) to a value (0..1) using Lower/Upper; inverted window picks the outside.
  map(w) {
    const lo = this.knobs.lower, hi = this.knobs.upper;
    if (lo <= hi) return lo + w * (hi - lo);
    const a = hi, b = lo, len = a + (1 - b);
    const x = w * len;
    return x < a ? x : b + (x - a);
  }
  v(k) { return this.map(this.w[k]); }

  roll(first, forced) {
    const R = this.knobs.random;
    if (!first && !forced && (this.hold || R < 0.005)) return;
    const amt = forced ? Math.max(R, 0.5) : R;
    if (!first) {
      for (const k of PARAMS) {
        let x = this.w[k] + (this.rnd() * 2 - 1) * amt;
        while (x < 0 || x > 1) x = x < 0 ? -x : 2 - x;
        this.w[k] = x;
      }
      const ev = this.ev, r = () => this.rnd(), sn = this.sens;
      ev.mono = r() < 0.45 * amt * sn.mono;
      ev.cut = !ev.cut && r() < 0.18 * amt * sn.cut;
      ev.synth = r() < 0.45 * amt * sn.synth;
      ev.pitch = r() < 0.35 * amt * sn.pitch;
      ev.octave = r() < 0.4 * amt * sn.octave;
      ev.octUp = r() < 0.5;
      ev.wave = (r() * 3) | 0;
      ev.synthOct = r() < 0.5 ? 0 : -1;
      const semis = 1 + ((r() * Math.max(1, Math.round(7 * sn.pitch))) | 0);
      ev.semis = r() < 0.5 ? semis : -semis;
      if (r() < Math.max(0.35, amt)) ev.mod = ['chorus', 'phaser', 'flanger'][(r() * 3) | 0];
      ev.stages = r() < 0.5 ? 4 : 6;
      const allowed = Object.keys(this.clipAllow).filter(k => this.clipAllow[k]);
      if (allowed.length && r() < amt * sn.clip * 1.2) ev.clip = allowed[(r() * allowed.length) | 0];
      this.rolls++;
    }
    this.apply(true);
  }

  // turn window positions + events into smoothed targets
  apply(report) {
    const e = this.enable, ev = this.ev, t = this.t, v = k => this.v(k), sn = this.sens;
    const driveDb = 4 + v('drive') * 38 * sn.drive;
    t.g = e.drive ? Math.pow(10, driveDb / 20) : 1;
    const allowed = Object.keys(this.clipAllow).filter(k => this.clipAllow[k]);
    if (!this.clipAllow[ev.clip]) ev.clip = allowed.length ? allowed[0] : 'od';
    const ct = !e.drive ? 'clean' : e.clip ? ev.clip : 'od';
    t.wClean = ct === 'clean' ? 1 : 0; t.wBoost = ct === 'boost' ? 1 : 0; t.wOd = ct === 'od' ? 1 : 0; t.wDist = ct === 'dist' ? 1 : 0; t.wFuzz = ct === 'fuzz' ? 1 : 0;
    t.gb = Math.pow(10, Math.min(12, driveDb * 0.32) / 20);
    // HP rises from 30 Hz, LP falls from 18 kHz; "how far" sets the span. HP always below LP, 1.5 octaves apart.
    let hp = 30 * Math.pow(2, v('f1') * 6.1 * sn.filter), lp = 18000 / Math.pow(2, v('f2') * 4.5 * sn.filter);
    if (lp / hp < 2.83) { const c = Math.sqrt(hp * lp); hp = Math.max(30, c / 1.68); lp = Math.min(18000, c * 1.68); }
    t.hp = e.filter ? hp : 25; t.lp = e.filter ? lp : 18000;
    t.eqF = 150 * Math.pow(2, v('eqF') * 5.3);
    t.eqG = e.eq ? (v('eqG') * 2 - 1) * 15 * sn.eq : 0;
    t.eqQ = 0.7 + v('eqQ') * 2.8;
    t.pan = e.stereo ? (v('pan') * 2 - 1) * sn.stereo : 0;
    t.haas = e.stereo ? v('width') * 0.016 * sn.stereo * this.sr : 0;
    t.mono = e.mono && ev.mono ? 1 : 0;
    t.cut = e.cut && ev.cut ? 0 : 1;
    t.pitchMix = e.pitch && ev.pitch ? 1 : 0;
    t.octMix = e.octave && ev.octave ? (0.35 + v('octMix') * 0.65) * (0.4 + 0.6 * sn.octave) : 0;
    t.synthMix = e.synth && ev.synth ? (0.15 + v('synthMix') * 0.6) * (0.4 + 0.6 * sn.synth) : 0;
    t.modMix = e.mod ? (0.25 + v('modMix') * 0.75) * sn.mod : 0;
    const m = ev.mod;
    t.modRate = m === 'chorus' ? 0.1 + v('modRate') * 2.9 : m === 'flanger' ? 0.05 + v('modRate') * 1.5 : 0.05 + v('modRate') * 3.5;
    t.modDepth = v('modDepth') * (0.3 + 0.7 * sn.mod);
    t.modFb = m === 'flanger' ? (v('modFb') * 2 - 1) * 0.85 : m === 'phaser' ? v('modFb') * 0.7 : 0;
    this.sh1.ratio = Math.pow(2, ev.semis / 12);
    this.sh2.ratio = ev.octUp ? 2 : 0.5;
    if (report) {
      this.port.postMessage({
        roll: this.rolls,
        hue: (this.rolls * 0.61803) % 1,
        values: {
          drive: e.drive ? driveDb : null, clip: ct, boostDb: 20 * Math.log10(t.gb), hp: t.hp, lp: t.lp,
          eqF: t.eqF, eqG: t.eqG, pan: t.pan, width: t.haas / this.sr * 1000,
          mono: !!t.mono, cut: t.cut === 0, synth: t.synthMix > 0 ? ['saw', 'square', 'triangle'][ev.wave] : null,
          pitch: t.pitchMix ? ev.semis : null, octave: t.octMix ? (ev.octUp ? 'up' : 'down') : null,
          mod: e.mod ? { type: m, rate: t.modRate, depth: t.modDepth, fb: t.modFb, mix: t.modMix, stages: ev.stages } : null,
          note: this.f0
        }
      });
    }
  }

  detectPitch() {
    // YIN on the last 1024 samples, decimated by 2
    const N = 512, maxT = Math.min(500, Math.floor(this.sr / 2 / 55)), minT = Math.floor(this.sr / 2 / 1200);
    const x = new Float32Array(N + maxT);
    let r = this.rw - (N + maxT) * 2; while (r < 0) r += 4096;
    for (let i = 0; i < N + maxT; i++) { x[i] = this.ring[(r + i * 2) % 4096]; }
    const d = new Float32Array(maxT + 1);
    for (let tau = 1; tau <= maxT; tau++) {
      let s = 0;
      for (let i = 0; i < N; i++) { const q = x[i] - x[i + tau]; s += q * q; }
      d[tau] = s;
    }
    let run = 0, best = -1;
    for (let tau = 1; tau <= maxT; tau++) {
      run += d[tau];
      const c = d[tau] * tau / (run || 1);
      if (tau >= minT && c < 0.18) {
        while (tau + 1 <= maxT && d[tau + 1] < d[tau]) tau++;
        best = tau; break;
      }
    }
    if (best > 0) this.f0 = this.sr / 2 / best;
  }

  process(inputs, outputs) {
    const inp = inputs[0] && inputs[0][0];
    const outL = outputs[0][0], outR = outputs[0][1] || outputs[0][0];
    const n = outL.length;
    if (!inp) { outL.fill(0); if (outR !== outL) outR.fill(0); return true; }
    const s = this.s, t = this.t, kF = this.kFast, kS = this.kSlow, sr = this.sr, ev = this.ev;
    const aF = 1 - Math.exp(-1 / (0.0005 * sr)), rF = Math.exp(-1 / (0.02 * sr)), aS = 1 - Math.exp(-1 / (0.06 * sr));
    // Random also sets how easily a note triggers a roll: low = only strong picks, high = soft notes and fast runs too.
    const R = this.knobs.random;
    const trigRatio = 2.6 - 1.2 * R, trigFloor = 0.012 - 0.009 * R, trigGap = (0.18 - 0.14 * R) * sr;

    for (let i = 0; i < n; i++) {
      const dry = inp[i];
      // --- note detection ---
      this.ring[this.rw] = dry; this.rw = (this.rw + 1) & 4095;
      const a = Math.abs(dry);
      this.fast = a > this.fast ? this.fast + (a - this.fast) * aF : this.fast * rF;
      this.slow += (this.fast - this.slow) * aS;
      this.since++;
      if (this.armed && this.since > trigGap && this.fast > trigFloor && this.fast > this.slow * trigRatio) {
        this.armed = false; this.since = 0; this.pitchAt = Math.floor(0.05 * sr);
        if (this.on) this.roll(false);
      }
      if (!this.armed && this.fast < this.slow * 1.15) this.armed = true;
      if (this.pitchAt >= 0 && --this.pitchAt < 0) { this.detectPitch(); }
      this.env += (this.fast - this.env) * 0.002;

      // --- smoothing ---
      for (const k of ['g', 'gb', 'wClean', 'wBoost', 'wOd', 'wDist', 'wFuzz', 'pan', 'haas', 'eqG', 'cut', 'pitchMix', 'octMix', 'synthMix', 'modMix', 'modDepth', 'modFb', 'mono', 'modRate']) s[k] += (t[k] - s[k]) * kF;
      s.hp *= Math.pow(t.hp / s.hp, kS); s.lp *= Math.pow(t.lp / s.lp, kS); s.eqF *= Math.pow(t.eqF / s.eqF, kS); s.eqQ += (t.eqQ - s.eqQ) * kS;
      s.wet += ((this.on ? 1 : 0) - s.wet) * kF;
      if ((this.ctr++ & 15) === 0) {
        this.hp[0].set('hp', s.hp, 0.707, 0, sr); this.hp[1].set('hp', s.hp, 0.707, 0, sr);
        this.lp[0].set('lp', s.lp, 0.707, 0, sr); this.lp[1].set('lp', s.lp, 0.707, 0, sr);
        this.eq.set('peak', s.eqF, s.eqQ, s.eqG, sr);
      }

      // --- mono chain ---
      let x = dry * s.cut;
      const ps = this.sh1.run(x);
      x = x * (1 - s.pitchMix) + ps * s.pitchMix;
      x += this.sh2.run(x) * s.octMix;
      // synth voice follows the detected note
      const ft = this.f0 * (ev.synthOct ? 0.5 : 1);
      this.synthF += (ft - this.synthF) * 0.002;
      const dt = this.synthF / sr; this.phase += dt; if (this.phase >= 1) this.phase -= 1;
      const p = this.phase;
      let osc = ev.wave === 0 ? 2 * p - 1 - blep(p, dt) : ev.wave === 1 ? (p < 0.5 ? 1 : -1) + blep(p, dt) - blep((p + 0.5) % 1, dt) : 1 - 4 * Math.abs(p - 0.5);
      x += osc * Math.min(1, this.env * 4) * 0.35 * s.synthMix * s.cut;
      // gain stage: crossfade of clipping types
      const g = s.g; let y = 0;
      if (s.wClean > 1e-4) y += x * s.wClean;
      if (s.wBoost > 1e-4) y += Math.tanh(x * s.gb * 0.9) / 0.9 * s.wBoost;
      { // overdrive (TS style): clip the mids above ~720 Hz, keep clean lows
        const a = 0.91; const hpo = a * (this.odHp + x - this.odX1); this.odHp = hpo; this.odX1 = x;
        if (s.wOd > 1e-4) y += (0.55 * x + Math.tanh(g * hpo + 0.08 * g * hpo * hpo) * 0.3 / Math.tanh(g * 0.3)) * s.wOd;
      }
      if (s.wDist > 1e-4) { // hard-knee clip, then smooth the fizz
        const q = g * x, d = q / Math.pow(1 + Math.pow(Math.abs(q), 5), 0.2);
        const k = g * 0.3, nd = 0.3 * Math.pow(1 + Math.pow(k, 5), 0.2) / k;
        this.distLp += (d * nd - this.distLp) * 0.55;
        y += this.distLp * s.wDist;
      }
      if (s.wFuzz > 1e-4) { // uneven hard clip with bias, DC blocked, gated as notes fade
        const q = g * 1.8 * x + 0.3;
        let f = q > 0 ? Math.tanh(q * 1.5) : 0.45 * Math.tanh(q * 2.2 / 0.45);
        const dc = f - this.fzDcX + 0.995 * this.fzDcY; this.fzDcX = f; this.fzDcY = dc;
        const gate = Math.min(1, Math.max(0, (this.env - 0.0015) / 0.008));
        y += dc * 0.24 * gate * s.wFuzz;
      }
      x = y;
      // filters + EQ
      x = this.hp[1].run(this.hp[0].run(x));
      x = this.lp[1].run(this.lp[0].run(x));
      x = this.eq.run(x);

      // --- modulation (stereo) ---
      this.lfo += s.modRate / sr; if (this.lfo >= 1) this.lfo -= 1;
      const lA = Math.sin(TAU * this.lfo), lB = Math.sin(TAU * (this.lfo + 0.25));
      let L = x, R = x;
      const mix = s.modMix;
      if (ev.mod === 'chorus') {
        const base = 0.012 * sr, dep = (0.001 + s.modDepth * 0.006) * sr;
        this.modL.write(x); this.modR.write(x);
        const wl = this.modL.read(base + dep * (0.5 + 0.5 * lA)), wr = this.modR.read(base + dep * (0.5 + 0.5 * lB));
        L = x * (1 - mix * 0.5) + wl * mix * 0.7; R = x * (1 - mix * 0.5) + wr * mix * 0.7;
      } else if (ev.mod === 'flanger') {
        const base = 0.0006 * sr, dep = (0.0004 + s.modDepth * 0.0045) * sr;
        const dl = base + dep * (0.5 + 0.5 * lA), dr = base + dep * (0.5 + 0.5 * lB);
        const wl = this.modL.read(dl), wr = this.modR.read(dr);
        this.modL.write(clamp(x + wl * s.modFb, -2, 2)); this.modR.write(clamp(x + wr * s.modFb, -2, 2));
        L = (x + wl * mix) / (1 + mix * 0.5); R = (x + wr * mix) / (1 + mix * 0.5);
      } else {
        const st = ev.stages, lo = 250, hi = 250 + 3200 * (0.3 + s.modDepth * 0.7);
        const cL = Math.tan(Math.PI * (lo + (hi - lo) * (0.5 + 0.5 * lA)) / sr), cR = Math.tan(Math.PI * (lo + (hi - lo) * (0.5 + 0.5 * lB)) / sr);
        const kL = (cL - 1) / (cL + 1), kR = (cR - 1) / (cR + 1);
        let yl = x + this.phFbL * s.modFb, yr = x + this.phFbR * s.modFb;
        for (let j = 0; j < st; j++) {
          const ol = kL * yl + this.apL[j]; this.apL[j] = yl - kL * ol; yl = ol;
          const or = kR * yr + this.apR[j]; this.apR[j] = yr - kR * or; yr = or;
        }
        this.phFbL = yl; this.phFbR = yr;
        L = x + yl * mix; R = x + yr * mix; L *= 0.7; R *= 0.7;
      }

      // --- stereo stage ---
      const mid = (L + R) * 0.5;
      L += (mid - L) * s.mono; R += (mid - R) * s.mono;
      const side = s.pan >= 0 ? 0 : 1;
      this.haas.write(side ? R : L);
      const hz = s.haas * (1 - s.mono);
      if (hz > 1) { const hd = this.haas.read(hz); if (side) R = R * 0.4 + hd * 0.6; else L = L * 0.4 + hd * 0.6; }
      const pan = s.pan * (1 - s.mono), ang = (pan + 1) * Math.PI / 4;
      const comp = Math.pow(10, -Math.max(0, s.eqG) * 0.5 / 20) * 0.85;
      L *= Math.cos(ang) * 1.414 * comp; R *= Math.sin(ang) * 1.414 * comp;

      // bypass crossfade + safety
      const w = s.wet;
      let oL = dry * (1 - w) + L * w, oR = dry * (1 - w) + R * w;
      oL = Math.tanh(oL); oR = Math.tanh(oR);
      outL[i] = oL; if (outR !== outL) outR[i] = oR;
    }
    return true;
  }
}

registerProcessor('inaccurate-drive', InaccurateDrive);

// Recorder tap: sends the final stereo mix to the page in blocks while recording.
class RecTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = false; this.L = new Float32Array(4096); this.R = new Float32Array(4096); this.n = 0;
    this.port.onmessage = e => { this.on = !!e.data.rec; if (!this.on) this.flush(); };
  }
  flush() {
    if (!this.n) return;
    this.port.postMessage({ l: this.L.slice(0, this.n), r: this.R.slice(0, this.n) });
    this.n = 0;
  }
  process(inputs) {
    const i = inputs[0];
    if (this.on && i && i.length) {
      const l = i[0], r = i[1] || i[0];
      for (let k = 0; k < l.length; k++) { this.L[this.n] = l[k]; this.R[this.n] = r[k]; if (++this.n === 4096) this.flush(); }
    }
    return true;
  }
}
registerProcessor('rec-tap', RecTap);
