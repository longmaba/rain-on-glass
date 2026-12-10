/* Rain on Glass: procedural rain soundscape (RG.Audio). WebAudio only, no files, no network.
 *
 *   const a = new RG.Audio();
 *   await a.start();          // from a user gesture: create/resume the AudioContext, fade in (~1.5 s)
 *   a.stop();                 // fade out, then suspend the context
 *   a.setVolume(v01);  a.setIntensity(rain01);
 *   a.impact(x01, size01);    // a drop hitting the glass (token-bucket limited to ~30/s, voice stealing)
 *   a.thunder(delaySec, strength01);
 *
 * Graph
 *   [glass hiss]  pink loop -> bandpass 3-7 kHz (slow LFO sweep) -> amp wobble -> gain(int)  \
 *   [patter]      pre-rendered drop crackle loop x2 (different rates) -> highpass -> gain(int) |
 *   [city wash]   pink loop -> highpass -> lowpass 400-900 Hz(int) -> slow AM -> gain(int)     |-> bus -> limiter
 *   [rumble]      brown loop -> 50-110 Hz band -> very slow AM -> gain (very quiet)           |   -> volume -> soft clip
 *   [ticks]       self-scheduled micro-ticks, Poisson rate ~ intensity  (tick voice pool)    |   -> fade -> destination
 *   [impacts]     impact() voices (pooled bandpass/env/panner; one-shot noise source each)   |
 *   [thunder]     brown noise -> lowpass 80-200 Hz (+ quiet "presence" band) -> irregular env  /
 *
 * Noise beds are generated once (seeded) into looped AudioBuffers with an equal-power seam crossfade,
 * so they never click at the loop point. Layers read the same buffer at different offsets and playback
 * rates so the 4 s loop never repeats audibly in phase.
 *
 * Safety: every public method is a silent no-op when WebAudio is unavailable or failed to initialise.
 * Optional `new RG.Audio({ context })` accepts an existing (e.g. Offline) AudioContext for testing.
 */
window.RG = window.RG || {};

(function () {
  'use strict';

  const AC = typeof window !== 'undefined' ? (window.AudioContext || window.webkitAudioContext || null) : null;

  // ---- tuning -------------------------------------------------------------------------------
  const FADE_IN = 1.5;           // s
  const FADE_OUT = 0.9;          // s
  const IMPACT_RATE = 30;        // impacts / s sustained
  const IMPACT_BURST = 6;        // token bucket depth (short bursts allowed)
  const IMPACT_VOICES = 16;
  const TICK_VOICES = 10;
  const TICK_MAX_RATE = 26;      // self-generated micro-ticks / s at intensity 1
  const TICK_PERIOD_MS = 90;     // scheduler wake-up period
  const TICK_LOOKAHEAD = 0.22;   // s scheduled ahead of currentTime
  const MAX_THUNDERS = 3;        // overlapping rumbles
  const CLIP_RANGE = 3;          // safety clipper input range (+9.5 dBFS) mapped onto the curve

  // ---- small math helpers (NaN-safe) --------------------------------------------------------
  function clamp01(x) { x = +x; return x > 0 ? (x < 1 ? x : 1) : 0; }       // NaN -> 0
  function clamp(x, a, b) { x = +x; return x > a ? (x < b ? x : b) : a; }   // NaN -> a
  function lerp(a, b, t) { return a + (b - a) * t; }
  function smooth01(t) { t = clamp01(t); return t * t * (3 - 2 * t); }

  /** xorshift32: fast seeded PRNG so the generated beds are identical on every load. */
  function makeRng(seed) {
    let s = (seed >>> 0) || 0x9e3779b9;
    return function () {
      s ^= s << 13; s >>>= 0;
      s ^= s >>> 17;
      s ^= s << 5; s >>>= 0;
      return s / 4294967296;
    };
  }
  // Runtime randomness (event variation). Not deterministic by design.
  const rnd = Math.random;

  /**
   * Equal-power seam crossfade. `src` holds n + x samples of an uncorrelated noise; the first x
   * samples are blended with the x samples that follow position n, so sample n-1 flows into sample 0
   * without a discontinuity when the result (length n) is looped.
   */
  function seamLoop(src, n, x, out) {
    for (let i = 0; i < n; i++) out[i] = src[i];
    for (let i = 0; i < x; i++) {
      const t = (i + 0.5) / x * Math.PI * 0.5;
      out[i] = src[i] * Math.sin(t) + src[n + i] * Math.cos(t);
    }
    return out;
  }

  function rmsOf(a) {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * a[i];
    return Math.sqrt(s / Math.max(1, a.length));
  }

  /** Pink-ish noise (Paul Kellet's refined filter) into `out`. Uncorrelated per call/seed. */
  function fillPink(out, rng) {
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    for (let i = 0; i < out.length; i++) {
      const w = rng() * 2 - 1;
      b0 = 0.99886 * b0 + w * 0.0555179;
      b1 = 0.99332 * b1 + w * 0.0750759;
      b2 = 0.96900 * b2 + w * 0.1538520;
      b3 = 0.86650 * b3 + w * 0.3104856;
      b4 = 0.55000 * b4 + w * 0.5329522;
      b5 = -0.7616 * b5 - w * 0.0168980;
      out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
      b6 = w * 0.115926;
    }
  }

  /** Brown noise (leaky integrator, corner ~150 Hz at 48 kHz) into `out`, DC-free. */
  function fillBrown(out, rng) {
    let last = 0, dc = 0;
    for (let i = 0; i < out.length; i++) {
      const w = rng() * 2 - 1;
      last = (last + 0.02 * w) / 1.02;
      // gentle DC blocker so long loops don't wander
      dc += (last - dc) * 0.0005;
      out[i] = (last - dc) * 3.5;
    }
  }

  /** Normalise a set of channel arrays to a common RMS. */
  function normalise(chs, targetRms) {
    let s = 0, n = 0;
    for (const c of chs) { const r = rmsOf(c); s += r * r * c.length; n += c.length; }
    const rms = Math.sqrt(s / Math.max(1, n));
    const g = rms > 1e-9 ? targetRms / rms : 0;
    for (const c of chs) for (let i = 0; i < c.length; i++) c[i] *= g;
  }

  /** Stereo looped noise buffer: decorrelated L/R, seam-crossfaded. kind = 'pink' | 'brown'. */
  function makeNoiseBuffer(ctx, seconds, kind, seed) {
    const sr = ctx.sampleRate;
    const n = Math.max(1, Math.floor(seconds * sr));
    const x = Math.floor((kind === 'brown' ? 0.3 : 0.08) * sr);
    const buf = ctx.createBuffer(2, n, sr);
    const tmp = new Float32Array(n + x);
    const chs = [];
    for (let ch = 0; ch < 2; ch++) {
      const rng = makeRng(seed * 7919 + ch * 104729 + 1);
      if (kind === 'brown') fillBrown(tmp, rng); else fillPink(tmp, rng);
      chs.push(seamLoop(tmp, n, x, new Float32Array(n)));
    }
    normalise(chs, 0.2);
    for (let ch = 0; ch < 2; ch++) buf.getChannelData(ch).set(chs[ch]);
    return buf;
  }

  /**
   * Pre-rendered "rain patter on glass": a dense field of tiny impacts. Each is a sub-millisecond
   * noise click through a LOW-Q resonator (Q 1.2-3.5 at 1-6 kHz), so it reads as a broadband tick
   * rather than a pitched "bloop" (damped sinusoids sound like bubbles, not rain). Amplitudes follow a
   * power law (mostly faint, a few loud), larger drops are duller, pans are random. A few soft, duller
   * knocks (drips from the frame) add depth. Rendered once into a seam-crossfaded stereo loop.
   */
  function makePatterBuffer(ctx, seconds, eventsPerSec, seed) {
    const sr = ctx.sampleRate;
    const n = Math.max(1, Math.floor(seconds * sr));
    const x = Math.floor(0.05 * sr);
    const m = n + x;
    const L = new Float32Array(m), R = new Float32Array(m);
    const rng = makeRng(seed);
    const count = Math.floor(eventsPerSec * (m / sr));
    for (let k = 0; k < count; k++) {
      const t0 = Math.floor(rng() * (m - 1));
      const u = rng();
      const amp = 0.02 + 0.98 * u * u * u * u * u;                   // power law
      // bigger (louder) drops ring lower; plenty of randomness on top
      const f = 1000 * Math.pow(6, clamp01(rng() * 0.75 + (1 - amp) * 0.25));     // 1-6 kHz
      const q = 1.2 + 2.3 * rng();
      const tauC = (0.00008 + 0.0004 * rng() + 0.0004 * amp) * sr;  // click decay, samples
      writeTick(L, R, t0, amp, f, q, tauC, rng(), rng, sr);
    }
    // occasional heavier, duller knocks (drips off the frame), still low-Q
    const drips = Math.floor(0.9 * (m / sr));
    for (let k = 0; k < drips; k++) {
      const t0 = Math.floor(rng() * (m - 1));
      writeTick(L, R, t0, 0.25 + 0.35 * rng(), 600 + 900 * rng(), 1.5 + rng(), (0.0012 + 0.0015 * rng()) * sr, rng(), rng, sr);
    }
    // one-pole high-pass (~250 Hz) to remove any rumble/DC from the clicks
    const hp = Math.exp(-2 * Math.PI * 250 / sr);
    for (const c of [L, R]) {
      let px = 0, py = 0;
      for (let i = 0; i < m; i++) { const y = hp * (py + c[i] - px); px = c[i]; py = y; c[i] = y; }
    }
    const buf = ctx.createBuffer(2, n, sr);
    const outL = seamLoop(L, n, x, new Float32Array(n));
    const outR = seamLoop(R, n, x, new Float32Array(n));
    normalise([outL, outR], 0.12);
    buf.getChannelData(0).set(outL);
    buf.getChannelData(1).set(outR);
    return buf;
  }

  /** One drop tick: decaying noise click -> RBJ bandpass (0 dB peak) + a little raw click, panned. */
  function writeTick(L, R, t0, amp, f, q, tauC, pan01, rng, sr) {
    f = Math.min(f, sr * 0.45);
    const ringSamples = (q / (Math.PI * f)) * sr;                 // resonator decay time constant
    const len = Math.min(Math.floor(6 * tauC + 5 * ringSamples) + 4, L.length - t0);
    if (len <= 0) return;
    const gl = Math.cos(pan01 * Math.PI * 0.5), gr = Math.sin(pan01 * Math.PI * 0.5);
    const w0 = 2 * Math.PI * f / sr;
    const alpha = Math.sin(w0) / (2 * q);
    const a0 = 1 + alpha;
    const b0 = alpha / a0, b2 = -alpha / a0, a1 = -2 * Math.cos(w0) / a0, a2 = (1 - alpha) / a0;
    const dec = Math.exp(-1 / Math.max(1, tauC));
    let e = amp, x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < len; i++) {
      const xin = (rng() * 2 - 1) * e;
      e *= dec;
      const y = b0 * xin + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = xin; y2 = y1; y1 = y;
      const v = y * 1.6 + xin * 0.35;
      L[t0 + i] += v * gl;
      R[t0 + i] += v * gr;
    }
  }

  /**
   * WaveShaper curve for a gain-1/range pre-scaled input: y = u for |u| <= knee, then a tanh shoulder
   * (slope-continuous) that approaches 0.99. Odd length so 0 maps exactly to 0; linear interpolation is
   * exact below the knee.
   */
  function makeSoftClipCurve(range, knee) {
    const n = 4097, ceil = 0.99;
    const c = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const u = ((i / (n - 1)) * 2 - 1) * range;
      const a = Math.abs(u);
      const y = a <= knee ? a : knee + (ceil - knee) * Math.tanh((a - knee) / (ceil - knee));
      c[i] = u < 0 ? -y : y;
    }
    return c;
  }

  /** Short mono white-noise buffer read at random offsets by the tick/impact voices. */
  function makeWhiteBuffer(ctx, seconds, seed) {
    const sr = ctx.sampleRate;
    const n = Math.max(1, Math.floor(seconds * sr));
    const buf = ctx.createBuffer(1, n, sr);
    const d = buf.getChannelData(0);
    const rng = makeRng(seed);
    for (let i = 0; i < n; i++) d[i] = rng() * 2 - 1;
    return buf;
  }

  /** Shared 'ended' handler (no per-event closure): frees a finished one-shot source. */
  function disconnectSelf() { try { this.disconnect(); } catch (e) { /* already gone */ } }

  // ============================================================================================
  class Audio {
    constructor(opts) {
      opts = opts || {};
      this.ctx = null;
      this._extCtx = opts.context || null;
      this._offline = false;
      this._built = false;
      this._failed = false;
      this._running = false;           // between start() and stop()
      this._gen = 0;                   // bumps on every start/stop (cancels stale suspends)
      this._volume = 0.6;
      this._intensity = 0.5;
      this._tickRate = 0;
      this._nextTick = 0;
      this._tickTimer = 0;
      this._tokens = IMPACT_BURST;
      this._tokenT = 0;
      this._thunders = 0;
      this._thunderSrcs = [];          // live rumble sources (stopped by stop())
      this._gestureArmed = false;
      this._counters = { impactsAccepted: 0, impactsDropped: 0, ticks: 0, steals: 0, thunders: 0, thundersDropped: 0 };
      this._onTick = this._scheduleTick.bind(this);
      this._onGesture = this._gestureResume.bind(this);
    }

    /** True when WebAudio exists (it may still need a user gesture to start). */
    get available() { return !!(this._extCtx || AC) && !this._failed; }
    /** True while started and the context is actually producing sound. */
    get running() { return this._running && !!this.ctx && (this._offline || this.ctx.state === 'running'); }

    // ------------------------------------------------------------------ lifecycle
    async start() {
      if (!this._ensure()) return false;
      const ctx = this.ctx;
      const gen = ++this._gen;
      this._running = true;
      try {
        if (!this._offline && ctx.state !== 'running') {
          // resume() can stay pending without a gesture; never hang the caller on it.
          await Promise.race([
            Promise.resolve(ctx.resume()).catch(() => {}),
            new Promise((r) => setTimeout(r, 1200)),
          ]);
        }
      } catch (e) { /* keep going; may resume on the next gesture */ }
      if (gen !== this._gen) return this.running;   // stop() was called meanwhile
      this._rampFade(1, FADE_IN);
      if (this._offline) {
        this._tickRate = this._rateFor(this._intensity);
        this._scheduleTicks(0, ctx.length / ctx.sampleRate);
      } else {
        this._nextTick = 0;
        if (!this._tickTimer) this._tickTimer = setInterval(this._onTick, TICK_PERIOD_MS);
        if (ctx.state !== 'running') this._armGesture();
      }
      return this.running;
    }

    stop() {
      if (!this.ctx || !this._built) return Promise.resolve();
      const gen = ++this._gen;
      this._running = false;
      if (this._tickTimer) { clearInterval(this._tickTimer); this._tickTimer = 0; }
      this._rampFade(0, FADE_OUT);
      const tEnd = this.ctx.currentTime + FADE_OUT;
      for (let i = 0; i < this._thunderSrcs.length; i++) {
        try { this._thunderSrcs[i].stop(tEnd); } catch (e) { /* already stopped */ }
      }
      if (this._offline) return Promise.resolve();
      const ctx = this.ctx;
      return new Promise((resolve) => {
        setTimeout(() => {
          if (gen === this._gen && ctx.state === 'running') {
            Promise.resolve(ctx.suspend()).catch(() => {}).then(resolve);
          } else resolve();
        }, FADE_OUT * 1000 + 80);
      });
    }

    setVolume(v) {
      if (!isFinite(v)) return;                    // ignore garbage instead of muting
      v = clamp01(v);
      if (Math.abs(v - this._volume) < 1e-4 && this._built) return;
      this._volume = v;
      if (!this._built) return;
      try { this._vol.gain.setTargetAtTime(this._volGain(v), this.ctx.currentTime, 0.06); } catch (e) { /* no-op */ }
    }

    setIntensity(x) {
      if (!isFinite(x)) return;
      x = clamp01(x);
      if (Math.abs(x - this._intensity) < 0.004 && this._built) return;  // cheap if called every frame
      this._intensity = x;
      if (this._built) this._applyIntensity(x, 0.6);
    }

    // ------------------------------------------------------------------ events
    /** A drop hitting the glass at horizontal position x01, size01 in [0,1]. Returns true if voiced. */
    impact(x01, size01) {
      if (!this.running) return false;
      // Token bucket on wall-clock time: ~IMPACT_RATE per second, bursts up to IMPACT_BURST.
      const now = performance.now();
      this._tokens = Math.min(IMPACT_BURST, this._tokens + (now - this._tokenT) * (IMPACT_RATE / 1000));
      this._tokenT = now;
      if (this._tokens < 1) { this._counters.impactsDropped++; return false; }
      this._tokens -= 1;
      this._counters.impactsAccepted++;
      this._impactAt(this.ctx.currentTime + 0.004, x01, size01);
      return true;
    }

    /** Thunder `delaySec` from now (sound travels ~3 s/km); strength01 ~ loudness / proximity. */
    thunder(delaySec, strength01) {
      if (!this.running) return false;
      if (this._thunders >= MAX_THUNDERS) { this._counters.thundersDropped++; return false; }
      try {
        this._thunderAt(this.ctx.currentTime + 0.02 + clamp(delaySec, 0, 30), clamp01(strength01));
        return true;
      } catch (e) {
        console.warn('[RG] audio: thunder failed', e);
        return false;
      }
    }

    /** Debug counters (tests / HUD). */
    stats() {
      return Object.assign({
        state: this.ctx ? this.ctx.state : 'none', running: this.running, intensity: this._intensity,
        volume: this._volume, tickRate: this._tickRate, activeThunders: this._thunders,
      }, this._counters);
    }

    // ================================================================ internals: setup
    _ensure() {
      if (this._failed) return false;
      if (this._built) return true;
      try {
        if (!this.ctx) {
          if (this._extCtx) this.ctx = this._extCtx;
          else if (AC) {
            try { this.ctx = new AC({ latencyHint: 'interactive' }); } catch (e) { this.ctx = new AC(); }
          }
          else { this._failed = true; return false; }
          this._offline = typeof this.ctx.startRendering === 'function';
        }
        this._build();
        this._built = true;
        return true;
      } catch (e) {
        console.warn('[RG] audio unavailable:', e && e.message ? e.message : e);
        this._failed = true;
        if (this.ctx && this.ctx !== this._extCtx && typeof this.ctx.close === 'function') {
          try { Promise.resolve(this.ctx.close()).catch(() => {}); } catch (e2) { /* ignore */ }
        }
        this.ctx = null;
        return false;
      }
    }

    _build() {
      const ctx = this.ctx;
      const t = ctx.currentTime;

      // ---- master: bus -> soft limiter -> volume -> safety clip -> fade -> out
      const bus = (this._bus = ctx.createGain());
      const lim = (this._limiter = ctx.createDynamicsCompressor());
      lim.threshold.value = -10;
      lim.knee.value = 8;
      lim.ratio.value = 12;
      lim.attack.value = 0.003;
      lim.release.value = 0.25;
      this._vol = ctx.createGain();
      this._vol.gain.value = this._volGain(this._volume);
      this._fade = ctx.createGain();
      this._fade.gain.value = 0;
      // Safety stage. The compressor adds automatic makeup gain and the volume adds up to +8.9 dB after
      // it, so without this, volumes above ~0.65 hard-clipped (peaks ~2.0 at volume 1). Exactly linear
      // below 0.9 (no change at normal volumes), then saturates smoothly to 1.0.
      const clipIn = ctx.createGain();
      clipIn.gain.value = 1 / CLIP_RANGE;
      const clip = ctx.createWaveShaper();
      clip.curve = makeSoftClipCurve(CLIP_RANGE, 0.9);
      clip.oversample = 'none';
      bus.connect(lim);
      lim.connect(this._vol);
      this._vol.connect(clipIn);
      clipIn.connect(clip);
      clip.connect(this._fade);
      this._fade.connect(ctx.destination);

      // ---- buffers (generated once; seeded so every load sounds the same)
      this._pink = makeNoiseBuffer(ctx, 4, 'pink', 11);
      this._brown = makeNoiseBuffer(ctx, 4, 'brown', 23);
      this._patter = makePatterBuffer(ctx, 5.3, 1100, 37);
      this._white = makeWhiteBuffer(ctx, 0.5, 53);

      // ---- (a) rain on glass: bandpassed hiss 3-7 kHz with gentle movement
      const hissBP = (this._hissBP = ctx.createBiquadFilter());
      hissBP.type = 'bandpass';
      hissBP.Q.value = 1.0;
      const hissWob = ctx.createGain();
      hissWob.gain.value = 1;
      const hissGain = (this._hissGain = ctx.createGain());
      hissGain.gain.value = 0;
      this._loop(this._pink, 1.0, 0.0).connect(hissBP);
      hissBP.connect(hissWob);
      hissWob.connect(hissGain);
      hissGain.connect(bus);
      this._lfo(0.061, 650, hissBP.frequency);
      this._lfo(0.0237, 420, hissBP.frequency);
      this._lfo(0.093, 0.12, hissWob.gain);

      // ---- patter: dense drop crackle; second, re-pitched copy thickens heavy rain
      const patHP = ctx.createBiquadFilter();
      patHP.type = 'highpass';
      patHP.frequency.value = 600;
      patHP.Q.value = 0.6;
      const pat1 = (this._pat1 = ctx.createGain());
      const pat2 = (this._pat2 = ctx.createGain());
      pat1.gain.value = 0;
      pat2.gain.value = 0;
      this._loop(this._patter, 1.0, 0.0).connect(pat1);
      this._loop(this._patter, 0.871, 2.9).connect(pat2);
      // Glass and room soften the very top: tame the "static" above ~11 kHz.
      const patLP = ctx.createBiquadFilter();
      patLP.type = 'lowpass';
      patLP.frequency.value = 11000;
      patLP.Q.value = 0.5;
      pat1.connect(patHP);
      pat2.connect(patHP);
      patHP.connect(patLP);
      patLP.connect(bus);

      // ---- (b) distant rain on the city: lowpassed wash with slow amplitude modulation
      const washHP = ctx.createBiquadFilter();
      washHP.type = 'highpass';
      washHP.frequency.value = 90;
      washHP.Q.value = 0.5;
      const washLP = (this._washLP = ctx.createBiquadFilter());
      washLP.type = 'lowpass';
      washLP.Q.value = 0.5;
      const washAM = ctx.createGain();
      washAM.gain.value = 1;
      const washGain = (this._washGain = ctx.createGain());
      washGain.gain.value = 0;
      this._loop(this._pink, 0.917, 1.7).connect(washHP);
      washHP.connect(washLP);
      washLP.connect(washAM);
      washAM.connect(washGain);
      washGain.connect(bus);
      this._lfo(0.041, 0.22, washAM.gain);
      this._lfo(0.127, 0.08, washAM.gain);

      // ---- (c) low city rumble ~60-120 Hz, very quiet
      const rumHP = ctx.createBiquadFilter();
      rumHP.type = 'highpass';
      rumHP.frequency.value = 50;
      rumHP.Q.value = 0.6;
      const rumLP = ctx.createBiquadFilter();
      rumLP.type = 'lowpass';
      rumLP.frequency.value = 115;
      rumLP.Q.value = 0.7;
      const rumAM = ctx.createGain();
      rumAM.gain.value = 1;
      const rumGain = (this._rumGain = ctx.createGain());
      rumGain.gain.value = 0;
      this._loop(this._brown, 1.0, 0.6).connect(rumHP);
      rumHP.connect(rumLP);
      rumLP.connect(rumAM);
      rumAM.connect(rumGain);
      rumGain.connect(bus);
      this._lfo(0.027, 0.3, rumAM.gain);

      // ---- voice pools: micro-ticks (scheduled ahead) and impacts (immediate) never share voices,
      // so each pool's automation timeline only ever moves forward.
      const tickBus = (this._tickBus = ctx.createGain());
      tickBus.gain.value = 1;
      tickBus.connect(bus);
      const impBus = (this._impBus = ctx.createGain());
      impBus.gain.value = 1;
      impBus.connect(bus);
      this._tickPool = this._makePool(TICK_VOICES, tickBus);
      this._impPool = this._makePool(IMPACT_VOICES, impBus);

      // ---- thunder bus
      this._thunderBus = ctx.createGain();
      this._thunderBus.gain.value = 1;
      this._thunderBus.connect(bus);

      this._applyIntensity(this._intensity, 0, t);
    }

    _volGain(v) { return v * v * 1.4; }   // perceptual taper; 0.6 -> 0.5

    /** Looping buffer source started at a buffer offset (s) with a playback rate. */
    _loop(buffer, rate, offset) {
      const s = this.ctx.createBufferSource();
      s.buffer = buffer;
      s.loop = true;
      s.playbackRate.value = rate;
      s.start(this.ctx.currentTime, offset % buffer.duration);
      return s;
    }

    /** Sine LFO added onto an AudioParam (param value = automation value + depth * sin). */
    _lfo(freq, depth, param) {
      const o = this.ctx.createOscillator();
      o.type = 'sine';
      o.frequency.value = freq;
      const g = this.ctx.createGain();
      g.gain.value = depth;
      o.connect(g);
      g.connect(param);
      o.start(this.ctx.currentTime + rnd() * 0.01);
      return o;
    }

    _rateFor(x) { return TICK_MAX_RATE * x; }

    _applyIntensity(x, tc, when) {
      const ctx = this.ctx;
      const t = when !== undefined ? when : ctx.currentTime;
      const set = (param, v) => {
        if (tc > 0) param.setTargetAtTime(v, t, tc);
        else { param.cancelScheduledValues(t); param.setValueAtTime(v, t); }
      };
      set(this._hissGain.gain, 0.03 + 0.22 * Math.pow(x, 0.9));
      set(this._hissBP.frequency, 3800 + 1700 * x);                 // brighter as it pours
      set(this._pat1.gain, 1.6 * Math.pow(x, 0.75));
      set(this._pat2.gain, 1.3 * smooth01((x - 0.35) / 0.65));    // doubles density in heavy rain
      set(this._washGain.gain, 0.07 + 0.42 * Math.pow(x, 1.15));
      set(this._washLP.frequency, 400 + 500 * x);
      set(this._rumGain.gain, 0.22 + 0.16 * x);
      this._tickRate = this._rateFor(x);
    }

    _rampFade(target, dur) {
      const g = this._fade.gain;
      const t = this.ctx.currentTime;
      try {
        if (typeof g.cancelAndHoldAtTime === 'function') g.cancelAndHoldAtTime(t);
        else { const v = g.value; g.cancelScheduledValues(t); g.setValueAtTime(v, t); }
        g.linearRampToValueAtTime(target, t + dur);
      } catch (e) {
        g.value = target;
      }
    }

    _armGesture() {
      if (this._gestureArmed || typeof window === 'undefined') return;
      this._gestureArmed = true;
      window.addEventListener('pointerdown', this._onGesture, true);
      window.addEventListener('keydown', this._onGesture, true);
      window.addEventListener('touchend', this._onGesture, true);
    }

    _gestureResume() {
      if (!this._gestureArmed) return;
      this._gestureArmed = false;
      window.removeEventListener('pointerdown', this._onGesture, true);
      window.removeEventListener('keydown', this._onGesture, true);
      window.removeEventListener('touchend', this._onGesture, true);
      if (this._running && this.ctx && this.ctx.state !== 'running') {
        Promise.resolve(this.ctx.resume()).catch(() => {});
      }
    }

    // ================================================================ internals: voices
    _makePool(n, dest) {
      const ctx = this.ctx;
      const pool = [];
      for (let i = 0; i < n; i++) {
        const f = ctx.createBiquadFilter();
        f.type = 'bandpass';
        f.frequency.value = 4000;
        f.Q.value = 8;
        const env = ctx.createGain();
        env.gain.value = 0;
        let pan = null, out = env;
        if (typeof ctx.createStereoPanner === 'function') {
          pan = ctx.createStereoPanner();
          env.connect(pan);
          out = pan;
        }
        f.connect(env);
        out.connect(dest);
        pool.push({ f, env, pan, busy: 0 });
      }
      return pool;
    }

    /**
     * One glass tick on a pooled voice: a `dur` long white-noise burst into a resonant bandpass,
     * shaped by a ~0.6 ms attack and an exponential decay (time constant `tau`). Picks the least
     * busy voice; if all are sounding, the oldest is stolen (its envelope is simply re-triggered).
     */
    _voice(pool, t, pan, peak, freq, q, dur, tau) {
      let v = pool[0];
      for (let i = 1; i < pool.length; i++) if (pool[i].busy < v.busy) v = pool[i];
      if (v.busy > t) this._counters.steals++;
      const src = this.ctx.createBufferSource();   // one-shot sources are the only per-event node
      src.buffer = this._white;
      src.onended = disconnectSelf;
      src.connect(v.f);
      const fp = v.f.frequency, qp = v.f.Q, g = v.env.gain;
      fp.cancelScheduledValues(t); fp.setValueAtTime(freq, t);
      qp.cancelScheduledValues(t); qp.setValueAtTime(q, t);
      if (v.pan) { v.pan.pan.cancelScheduledValues(t); v.pan.pan.setValueAtTime(clamp(pan, -1, 1), t); }
      g.cancelScheduledValues(t);
      g.setValueAtTime(0, t);
      g.linearRampToValueAtTime(peak, t + 0.0006);
      g.setTargetAtTime(0, t + 0.0006 + dur * 0.3, tau);
      src.start(t, rnd() * (this._white.duration - 0.03), dur);
      v.busy = t + dur * 0.3 + tau * 7;
    }

    _impactAt(t, x01, size01) {
      const s = clamp01(size01);
      const x = clamp01(x01 === undefined ? 0.5 : x01);
      // bigger drops: lower, longer, louder; plus randomness so no two ticks match
      const r = clamp01(rnd() * 0.7 + (1 - s) * 0.3);
      const freq = 2500 * Math.pow(7000 / 2500, r);                 // 2.5-7 kHz
      const q = 5 + 13 * rnd();
      const dur = 0.004 + 0.016 * s * (0.55 + 0.45 * rnd());        // 4-20 ms burst
      const tau = 0.003 + 0.012 * s * (0.5 + 0.5 * rnd());          // decay time constant
      // Narrow bandpass passes less noise energy; compensate so loudness tracks size, not Q.
      const peak = (0.12 + 0.55 * Math.pow(s, 0.8)) * Math.sqrt(q / 8);
      const pan = (x * 2 - 1) * 0.9;
      this._voice(this._impPool, t, pan, peak, freq, q, dur, tau);
      if (s > 0.6) {
        // a big drop also knocks the pane: soft low "tok" a hair later
        this._voice(this._impPool, t + 0.0015, pan * 0.7, peak * 0.55 * (s - 0.4), 650 + 500 * rnd(), 3.5,
          0.006 + 0.006 * s, 0.008 + 0.01 * s);
      }
    }

    // ---- self-generated micro-ticks (Poisson process, rate proportional to intensity)
    _scheduleTick() {
      const ctx = this.ctx;
      if (!ctx || !this._running || ctx.state !== 'running') return;
      const now = ctx.currentTime;
      this._scheduleTicks(now + 0.01, now + TICK_LOOKAHEAD);
    }

    _scheduleTicks(from, to) {
      const rate = this._tickRate;
      if (!(rate > 0.05)) { this._nextTick = to; return; }
      let t = Math.max(this._nextTick, from);
      let guard = 0;
      while (t < to && guard++ < 4096) {
        const size = rnd() * rnd() * rnd();                          // mostly tiny
        const pan = (rnd() * 2 - 1) * 0.95;
        const r = clamp01(rnd() * 0.8 + (1 - size) * 0.2);
        const freq = 2600 * Math.pow(7200 / 2600, r);
        const q = 2.5 + 5.5 * rnd();
        const dur = 0.003 + 0.008 * size;
        const tau = 0.002 + 0.006 * size + 0.002 * rnd();
        const peak = (0.05 + 0.3 * size) * Math.sqrt(q / 8);
        this._voice(this._tickPool, t, pan, peak, freq, q, dur, tau);
        this._counters.ticks++;
        t += -Math.log(1 - rnd() * 0.999999) / rate;                 // exponential inter-arrival
      }
      this._nextTick = t;
    }

    // ================================================================ internals: thunder
    _thunderAt(t0, s) {
      const ctx = this.ctx;
      const attack = clamp(lerp(1.0, 0.2, s) * (0.8 + 0.4 * rnd()), 0.2, 1.0);
      const decay = clamp(3 + 5 * (0.55 * s + 0.45 * rnd()), 3, 8);
      const T = attack + decay;
      const peak = 0.55 + 0.75 * s;

      // Irregular envelope: attack swell, exponential decay, 1-3 delayed "rolls", value-noise wobble.
      const N = 512;
      const curve = new Float32Array(N);
      const knots = new Float32Array(Math.ceil(T * 6) + 3);         // wobble knots at ~6 Hz
      for (let i = 0; i < knots.length; i++) knots[i] = rnd();
      const rolls = 1 + Math.floor(rnd() * 3);
      const rc = [], rw = [], ra = [];
      for (let k = 0; k < rolls; k++) {
        rc.push(attack + rnd() * decay * 0.55);
        rw.push(0.25 + 0.6 * rnd());
        ra.push(0.35 + 0.6 * rnd());
      }
      let max = 1e-6;
      for (let i = 0; i < N; i++) {
        const t = (i / (N - 1)) * T;
        const a = t < attack ? Math.pow(smooth01(t / attack), 1.4) : 1;
        let d = t < attack ? 1 : Math.exp(-(t - attack) * 3.4 / decay);
        for (let k = 0; k < rolls; k++) {
          const z = (t - rc[k]) / rw[k];
          d += ra[k] * Math.exp(-z * z) * Math.exp(-(rc[k] - attack) * 2.0 / decay);
        }
        const kp = t * 6, ki = Math.floor(kp), kf = smooth01(kp - ki);
        const wob = lerp(knots[ki], knots[ki + 1], kf) * 2 - 1;
        const tail = smooth01((T - t) / (0.12 * T));                // always lands on 0
        const v = a * d * Math.max(0.2, 1 + 0.38 * wob) * tail;
        curve[i] = v;
        if (v > max) max = v;
      }
      const k = peak / max;
      for (let i = 0; i < N; i++) curve[i] *= k;
      curve[0] = 0;
      curve[N - 1] = 0;

      // Source: looped brown noise, slightly re-pitched per strike for variety.
      const src = ctx.createBufferSource();
      src.buffer = this._brown;
      src.loop = true;
      src.playbackRate.value = 0.8 + 0.35 * rnd();
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.Q.value = 0.9;
      const f0 = 120 + 80 * s;                                       // 120-200 Hz, darker as it rolls away
      lp.frequency.setValueAtTime(f0, t0);
      lp.frequency.exponentialRampToValueAtTime(80, t0 + T);
      // Quiet "presence" band so small speakers (which can't reproduce < 150 Hz) still hear the roll.
      const lp2 = ctx.createBiquadFilter();
      lp2.type = 'lowpass';
      lp2.Q.value = 0.6;
      lp2.frequency.setValueAtTime(380 + 200 * s, t0);
      lp2.frequency.exponentialRampToValueAtTime(200, t0 + T);
      const pres = ctx.createGain();
      pres.gain.value = 0.22;
      const env = ctx.createGain();
      env.gain.value = 0;
      env.gain.setValueCurveAtTime(curve, t0, T);
      src.connect(lp);
      src.connect(lp2);
      lp2.connect(pres);
      lp.connect(env);
      pres.connect(env);
      env.connect(this._thunderBus);
      src.start(t0, rnd() * this._brown.duration);
      src.stop(t0 + T + 0.05);
      this._thunders++;
      this._counters.thunders++;
      this._thunderSrcs.push(src);
      const nodes = [src, lp, lp2, pres, env];
      src.onended = () => {
        this._thunders = Math.max(0, this._thunders - 1);
        const i = this._thunderSrcs.indexOf(src);
        if (i >= 0) this._thunderSrcs.splice(i, 1);
        for (const n of nodes) { try { n.disconnect(); } catch (e) { /* ignore */ } }
      };

      // Near strike: broadband crackle first (the rumble only builds up behind it).
      if (s > 0.55) this._crackleAt(t0, (s - 0.55) / 0.45);
    }

    _crackleAt(t0, k) {
      const ctx = this.ctx;
      const sr = ctx.sampleRate;
      const len = Math.floor((0.35 + 0.3 * rnd()) * sr);
      const buf = ctx.createBuffer(2, len, sr);
      const L = buf.getChannelData(0), R = buf.getChannelData(1);
      // a wash of noise decaying over ~70 ms ...
      const washTau = 0.07 * sr;
      for (let i = 0; i < len; i++) {
        const e = Math.exp(-i / washTau) * 0.35;
        L[i] = (rnd() * 2 - 1) * e;
        R[i] = (rnd() * 2 - 1) * e;
      }
      // ... plus a cluster of sharp cracks, dense at first, thinning out
      const cracks = 8 + Math.floor(rnd() * 16);
      for (let c = 0; c < cracks; c++) {
        const at = Math.floor(Math.pow(rnd(), 1.8) * len * 0.8);
        const tau = (0.0006 + 0.004 * rnd()) * sr;
        const amp = (0.5 + 0.5 * rnd()) * (1 - at / len);
        const pan = rnd();
        const gl = Math.cos(pan * Math.PI * 0.5), gr = Math.sin(pan * Math.PI * 0.5);
        const n = Math.min(len - at, Math.floor(tau * 6));
        let e = amp;
        const dec = Math.exp(-1 / tau);
        for (let i = 0; i < n; i++) {
          const v = (rnd() * 2 - 1) * e;
          L[at + i] += v * gl;
          R[at + i] += v * gr;
          e *= dec;
        }
      }
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 180;
      hp.Q.value = 0.5;
      const g = ctx.createGain();
      g.gain.value = 0.35 + 0.55 * k;
      src.connect(hp);
      hp.connect(g);
      g.connect(this._thunderBus);
      // Tracked with the rumbles so stop() cancels a crackle that is still pending (it would otherwise
      // fire on its own, without its rumble, right after the next start()).
      this._thunderSrcs.push(src);
      src.onended = () => {
        const i = this._thunderSrcs.indexOf(src);
        if (i >= 0) this._thunderSrcs.splice(i, 1);
        try { src.disconnect(); hp.disconnect(); g.disconnect(); } catch (e) { /* ignore */ }
      };
      src.start(t0);
    }
  }

  /** Whether WebAudio exists at all in this browser. */
  Audio.supported = !!AC;

  RG.Audio = Audio;
})();
