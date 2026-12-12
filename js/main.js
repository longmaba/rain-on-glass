/* Rain on Glass — bootstrap, main loop, input, lightning, audio wiring and capture hooks (app module).
 *
 * URL parameters:
 *   seed=<int>       sim + main RNG seed (default: 1 in capture mode, otherwise random per load)
 *   warm=<seconds>   pre-warm before the first frame (default 25; capped by a ~2 s wall-clock budget
 *                    outside capture mode so start-up stays snappy)
 *   capture=1        deterministic: fixed dt 1/60, no rAF loop, preserveDrawingBuffer, no audio,
 *                    no adaptive quality; drive it with window.RAIN.advance(seconds)
 *   preset=<name>    RG.PRESETS key (case/space-insensitive, e.g. preset=Downpour or preset=night-drizzle)
 *   ui=0             start with the UI and the hint hidden ('H' brings them back)
 *   fps=<n>          cap the frame rate at n fps (1..240; default: every display refresh)
 *   bgfps=<n>        refresh the scene behind the glass (city, bokeh, fog blur) at n fps instead of
 *                    every frame; default: every frame
 *   bloomevery=<n>   draw the bloom with the background and otherwise on every nth frame, reusing it in
 *                    between (1..8); default: every frame; no effect while the background is drawn every frame
 *   <schema key>=v   any RG.PARAM_SCHEMA key, e.g. ?fogAmount=0.4&lightning=0
 *
 * window.RAIN = { ready, error, params, sim, renderer, ui, audio, capture, seed,
 *                 setParams(obj), advance(seconds) -> Promise, stats(), flash(), reset(), setPaused(bool),
 *                 setMaxFps(n), setSuspended(bool), setBackgroundFps(n), setBloomInterval(n) }
 */
window.RG = window.RG || {};

(function () {
  'use strict';

  const TAG = '[RG]';
  const MAX_SIDE = 2560;            // longest canvas side in device px
  const WARM_DT = 1 / 30;
  const WARM_BUDGET_MS = 2000;      // interactive pre-warm wall-clock budget
  const CAPTURE_DT = 1 / 60;
  const WIPE_RADIUS = 0.022;        // sim units (fraction of screen height) at wipeSize = 1

  // ---------------------------------------------------------------------------------------------
  // URL options
  // ---------------------------------------------------------------------------------------------
  const qs = new URLSearchParams(window.location.search);
  const flag = (k) => { const v = qs.get(k); return v !== null && v !== '0' && v !== 'false'; };
  const CAPTURE = flag('capture');
  const SHOW_UI = qs.get('ui') !== '0';
  let SEED = parseInt(qs.get('seed'), 10);
  if (!Number.isFinite(SEED)) SEED = CAPTURE ? 1 : (1 + Math.floor(Math.random() * 99999));
  let WARM = parseFloat(qs.get('warm'));
  if (!Number.isFinite(WARM)) WARM = 25;
  WARM = Math.max(0, Math.min(300, WARM));

  // Buyers return from checkout with a customer session token in the URL. Keep it in localStorage
  // (so the download card survives reloads) and strip it from the visible URL.
  let orderInfo = null;
  try {
    let tok = qs.get('customer_session_token') || '';
    let env = qs.get('env') === 'sandbox' ? 'sandbox' : '';
    if (tok) {
      try {
        localStorage.setItem('rg-order-token', tok);
        if (env) localStorage.setItem('rg-order-env', env);
      } catch (_) { /* private mode */ }
      qs.delete('customer_session_token');
      qs.delete('env');
      if (window.history && history.replaceState) {
        const rest = qs.toString();
        history.replaceState(null, '', window.location.pathname + (rest ? '?' + rest : '') + window.location.hash);
      }
    } else {
      try {
        tok = localStorage.getItem('rg-order-token') || '';
        env = localStorage.getItem('rg-order-env') === 'sandbox' ? 'sandbox' : '';
      } catch (_) { tok = ''; }
    }
    if (tok) orderInfo = { token: tok, env: env === 'sandbox' ? 'sandbox' : 'production' };
  } catch (_) { /* the effect must never depend on this */ }

  // ---------------------------------------------------------------------------------------------
  // Seeded RNG (mulberry32). Every random decision in this file goes through rng().
  // ---------------------------------------------------------------------------------------------
  function mulberry32(a) {
    a = a >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  // Decorrelate from the sim, which is seeded with the same integer.
  const rng = mulberry32(Math.imul(SEED ^ 0x5bd1e995, 0x27d4eb2d) ^ 0x165667b1);

  const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
  const lerp = (a, b, t) => a + (b - a) * t;

  // ---------------------------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------------------------
  let params = null;
  let schemaByKey = Object.create(null);
  let canvas = null, loadingEl = null, errorEl = null, uiRoot = null, hintEl = null;
  let renderer = null, sim = null, ui = null, audio = null;
  let audioRunning = false;
  let aspect = 16 / 9;
  let canvasRect = { left: 0, top: 0, width: 1, height: 1 };
  let needResize = false;
  let simTime = 0;
  let frameNo = 0;
  let paused = false;
  let uiVisible = SHOW_UI;
  let hintArmed = false;            // the post-load hint run has started (see showHintAfterLoad)
  let hintDone = false;             // the hint has faded out once; never show it again
  let rafId = 0;
  let lastNow = 0;
  let running = false;
  let fatal = false;
  let frameInterval = 0;            // ms between drawn frames (frame cap); 0 = every display refresh
  let suspended = false;            // setSuspended(true): the frame loop is stopped, the last frame stays up

  // Persistent per-frame objects (no allocation in the loop)
  const frameInfo = { time: 0, dt: 0, frame: 0, lightning: 0, params: null, drops: null, droplets: null, stamps: null,
    fullBackground: CAPTURE };   // capture mode redraws the background, and with it the bloom, on every render
  // `paused` is an extra the UI understands (keeps its pause button in sync); contract fields first.
  const uiStats = { fps: 0, drops: 0, droplets: 0, sliding: 0, gpuMs: undefined, paused: false };
  const perf = { frames: 0, t0: 0, fps: 0, lowWindows: 0, startedAt: 0, adapted: false, lastUi: 0 };

  const RAIN = {
    ready: false,
    error: null,
    params: null,
    sim: null,
    renderer: null,
    ui: null,
    audio: null,
    capture: CAPTURE,
    seed: SEED,
    setParams,
    advance,
    stats,
    flash: () => triggerLightning(),
    reset: resetGlass,
    setPaused: (b) => setPaused(b),
    setMaxFps,
    setSuspended,
    setBackgroundFps: (n) => (renderer ? renderer.setBackgroundFps(n) : 0),
    setBloomInterval: (n) => (renderer ? renderer.setBloomInterval(n) : 1),
  };
  window.RAIN = RAIN;

  // ---------------------------------------------------------------------------------------------
  // Error / overlay helpers
  // ---------------------------------------------------------------------------------------------
  function setHidden(el, hidden) {
    if (!el) return;
    el.hidden = hidden;
    // Stylesheets sometimes give overlays an explicit display that would override [hidden].
    if (hidden) el.style.display = 'none';
    else if (el.style.display === 'none') el.style.display = '';
  }

  function showError(msg) {
    const text = String(msg || 'Unknown error');
    RAIN.error = text;
    console.error(TAG + ' ' + text);
    if (errorEl) {
      errorEl.textContent = text;
      setHidden(errorEl, false);
    }
    setHidden(loadingEl, true);
  }

  function showNotice(msg) {
    // Non-fatal message in the error overlay (e.g. context lost); does not set RAIN.error.
    if (!errorEl) return;
    errorEl.textContent = msg;
    setHidden(errorEl, false);
  }

  function hideNotice() {
    if (errorEl && !RAIN.error) setHidden(errorEl, true);
  }

  // ---------------------------------------------------------------------------------------------
  // Params
  // ---------------------------------------------------------------------------------------------
  function findPreset(name) {
    if (!name || !RG.PRESETS) return null;
    if (RG.PRESETS[name]) return name;
    const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
    const n = norm(name);
    for (const k of Object.keys(RG.PRESETS)) if (norm(k) === n) return k;
    return null;
  }

  function initialParams() {
    const p = RG.defaultParams();
    const pre = findPreset(qs.get('preset'));
    if (qs.get('preset') && !pre) console.warn(TAG + ' unknown preset "' + qs.get('preset') + '"');
    if (pre) Object.assign(p, RG.PRESETS[pre]);
    for (const [k, v] of qs) {
      if (!schemaByKey[k]) continue;
      const val = RG.parseParam(k, v);
      if (val !== undefined) p[k] = val;
    }
    return p;
  }

  /** Side effects of a parameter change (after params[key] was updated). */
  function paramChanged(key) {
    switch (key) {
      case 'pixelRatio':
      case 'waterResolution':
        needResize = true;
        if (CAPTURE || !running) applyResize();
        break;
      case 'audio':
        setAudioEnabled(!!params.audio);
        break;
      case 'volume':
        if (audio) safeCall(audio, 'setVolume', params.volume);
        break;
      case 'rainIntensity':
        if (audio) safeCall(audio, 'setIntensity', params.rainIntensity);
        break;
    }
  }

  function coerce(key, v) {
    const s = schemaByKey[key];
    if (!s) return undefined;
    if (typeof v === 'string') return RG.parseParam(key, v);
    if (s.type === 'bool') return !!v;
    if (typeof v === 'boolean') v = v ? 1 : 0;
    if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
    return clamp(v, s.min, s.max);
  }

  /** RAIN.setParams({ key: value, ... }) — values may be numbers, booleans or URL-style strings. */
  function setParams(obj) {
    if (!params) return null;
    if (obj && typeof obj === 'object') {
      const changed = [];
      for (const k of Object.keys(obj)) {
        const v = coerce(k, obj[k]);
        if (v === undefined) { console.warn(TAG + ' setParams: ignoring ' + k + '=' + obj[k]); continue; }
        if (params[k] !== v) { params[k] = v; changed.push(k); }
      }
      if (sim) sim.setParams(params);
      for (const k of changed) paramChanged(k);
      if (ui) safeCall(ui, 'refresh');
      redrawSuspended();
    }
    return params;
  }

  function applyPreset(name) {
    const key = findPreset(name);
    if (!key) { console.warn(TAG + ' unknown preset "' + name + '"'); return; }
    // Preset = defaults + preset values. Hardware/listening preferences (Quality and Audio groups) are
    // kept so picking a look never undoes a resolution choice or silences the rain.
    const before = Object.assign({}, params);
    const keep = {};
    for (const s of RG.PARAM_SCHEMA) if (s.group === 'Quality' || s.group === 'Audio') keep[s.key] = params[s.key];
    Object.assign(params, RG.defaultParams(), RG.PRESETS[key], keep);
    if (sim) sim.setParams(params);
    for (const k of Object.keys(params)) if (params[k] !== before[k]) paramChanged(k);
    if (ui) safeCall(ui, 'refresh');
  }

  function safeCall(obj, fn) {
    if (!obj || typeof obj[fn] !== 'function') return undefined;
    try {
      return obj[fn].apply(obj, Array.prototype.slice.call(arguments, 2));
    } catch (e) {
      console.error(TAG + ' ' + fn + ' failed: ' + (e && e.message));
      return undefined;
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Resize
  // ---------------------------------------------------------------------------------------------
  function applyResize() {
    needResize = false;
    if (!renderer || !sim) return;
    const r = canvas.getBoundingClientRect();
    let cssW = r.width, cssH = r.height;
    if (!(cssW > 0 && cssH > 0)) { cssW = window.innerWidth || 1; cssH = window.innerHeight || 1; }
    const dpr = Math.min(window.devicePixelRatio || 1, params.pixelRatio || 1);
    let w = Math.round(cssW * dpr), h = Math.round(cssH * dpr);
    const m = Math.max(w, h);
    if (m > MAX_SIDE) { const s = MAX_SIDE / m; w = Math.round(w * s); h = Math.round(h * s); }
    w = Math.max(1, w);
    h = Math.max(1, h);
    const res = renderer.resize(w, h, params.waterResolution);
    aspect = res.aspect;
    sim.resize(res.aspect, res.fieldHeightPx);
    canvasRect = { left: r.left, top: r.top, width: r.width > 0 ? r.width : cssW, height: r.height > 0 ? r.height : cssH };
  }

  // ---------------------------------------------------------------------------------------------
  // Lightning: Poisson-scheduled events (mean interval lerp(45 s, 5 s, lightningRate)). Each event is
  // 2-4 sharp return-stroke pulses within 0.2-0.9 s (exponential decays of 40-90 ms, peaks 0.3-1.4) plus
  // a faint 1-2 s afterglow of the lit clouds. Output: u_lightning in 0..1.5.
  // ---------------------------------------------------------------------------------------------
  const LN = {
    active: false, t: 0, n: 0, end: 0, value: 0,
    start: new Float64Array(4), amp: new Float64Array(4), decay: new Float64Array(4),
    agAmp: 0, agDur: 0,
  };

  function triggerLightning() {
    const n = 2 + Math.floor(rng() * 3);           // 2..4 pulses
    const span = 0.2 + rng() * 0.7;                // first to last pulse
    // Random gaps normalised to the span -> sorted pulse times, first at 0, last at `span`.
    let gsum = 0;
    for (let i = 1; i < n; i++) { LN.start[i] = 0.3 + rng(); gsum += LN.start[i]; }
    LN.start[0] = 0;
    let acc = 0;
    for (let i = 1; i < n; i++) { acc += LN.start[i] / gsum * span; LN.start[i] = acc; }
    let peak = 0;
    for (let i = 0; i < n; i++) {
      LN.amp[i] = 0.3 + 1.1 * Math.pow(rng(), 0.7);
      LN.decay[i] = 0.040 + rng() * 0.050;
      peak = Math.max(peak, LN.amp[i]);
    }
    LN.n = n;
    LN.agAmp = 0.05 + 0.08 * rng();
    LN.agDur = 1 + rng();
    LN.end = Math.max(LN.start[n - 1] + LN.decay[n - 1] * 8, LN.agDur);
    LN.t = 0;
    LN.active = true;
    // Thunder: always draw the random numbers (determinism must not depend on audio state).
    const delay = 0.8 + rng() * 6.2;
    const strength = clamp((peak / 1.4) * (1.2 - delay / 9), 0.1, 1);
    if (audio && audioRunning) safeCall(audio, 'thunder', delay, strength);
  }

  function updateLightning(dt) {
    if (params.lightning && !LN.active && dt > 0) {
      const mean = lerp(45, 5, clamp(params.lightningRate, 0, 1));
      if (rng() < 1 - Math.exp(-dt / mean)) triggerLightning();
    }
    if (!LN.active) { LN.value = 0; return; }
    LN.t += dt;
    const t = LN.t;
    if (t >= LN.end) { LN.active = false; LN.value = 0; return; }
    let v = 0;
    for (let i = 0; i < LN.n; i++) {
      const tau = t - LN.start[i];
      if (tau >= 0) v += LN.amp[i] * Math.exp(-tau / LN.decay[i]);
    }
    if (t < LN.agDur) {
      const x = t / LN.agDur;
      v += LN.agAmp * Math.min(1, t / 0.06) * (1 - x) * (1 - x);
    }
    LN.value = Math.min(1.5, v);
  }

  // ---------------------------------------------------------------------------------------------
  // Audio (created lazily; starting needs a user gesture, which the UI toggle provides)
  // ---------------------------------------------------------------------------------------------
  function ensureAudio() {
    if (audio || CAPTURE) return audio;
    if (typeof RG.Audio !== 'function') { console.warn(TAG + ' RG.Audio is not available'); return null; }
    try {
      audio = new RG.Audio();
      RAIN.audio = audio;
    } catch (e) {
      console.error(TAG + ' audio init failed: ' + (e && e.message));
      audio = null;
    }
    return audio;
  }

  function setAudioEnabled(on) {
    if (CAPTURE) return;
    if (!on) {
      audioRunning = false;
      if (audio) safeCall(audio, 'stop');
      return;
    }
    const a = ensureAudio();
    if (!a) return;
    safeCall(a, 'setVolume', params.volume);
    safeCall(a, 'setIntensity', params.rainIntensity);
    let p;
    try { p = a.start(); } catch (e) { p = Promise.reject(e); }
    Promise.resolve(p).then(() => {
      audioRunning = !!params.audio;
      if (!audioRunning) safeCall(a, 'stop');
    }, (e) => {
      audioRunning = false;
      console.warn(TAG + ' audio could not start: ' + (e && e.message ? e.message : e));
    });
  }

  /** Drains sim events every step (they accumulate otherwise) and turns impacts into glass ticks. */
  function drainEvents() {
    const ev = sim.consumeEvents();
    if (!ev || !audioRunning || !audio) return;
    try {
      for (let i = 0; i < ev.length; i++) {
        const e = ev[i];
        if (e && e.type === 'impact') audio.impact(clamp(e.x / aspect, 0, 1), clamp(e.r / 0.012, 0, 1));
      }
    } catch (err) {
      // An audio failure must never stop the render loop: switch the sound off instead.
      audioRunning = false;
      console.error(TAG + ' audio impact failed, sound disabled: ' + (err && err.message));
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Frame
  // ---------------------------------------------------------------------------------------------
  function stepSim(dt) {
    // The sim wants dt <= 0.1 per call.
    let rem = dt;
    while (rem > 1e-9) {
      const h = Math.min(0.1, rem);
      sim.step(h);
      rem -= h;
    }
    simTime += dt;
  }

  function renderFrame(simDt) {
    frameInfo.time = simTime;
    frameInfo.dt = simDt;
    frameInfo.frame = frameNo;
    frameInfo.lightning = LN.value;
    frameInfo.params = params;
    frameInfo.drops = sim.getDropInstances();
    frameInfo.droplets = sim.getDropletInstances();
    frameInfo.stamps = sim.consumeStamps();
    renderer.render(frameInfo);
  }

  function tick(now) {
    if (!running) return;
    rafId = requestAnimationFrame(tick);
    // Frame cap: skip display refreshes until a full interval has passed since the last drawn frame (1.5 ms
    // of slack for rAF jitter), so the rate snaps to the nearest refresh divisor at or below the cap.
    if (frameInterval > 0 && now - lastNow < frameInterval - 1.5) return;
    try {
      let dt = (now - lastNow) / 1000;
      lastNow = now;
      if (!(dt > 0)) dt = 0;
      const rawDt = dt;
      if (dt > 0.1) dt = 0.1;
      if (needResize) applyResize();
      let simDt = 0;
      if (!paused) {
        simDt = dt * clamp(params.timeScale, 0, 4);
        if (simDt > 0) stepSim(simDt);
        updateLightning(dt);
      }
      drainEvents();
      frameNo++;
      renderFrame(simDt);
      trackPerf(now, rawDt);
    } catch (e) {
      running = false;
      cancelAnimationFrame(rafId);
      showError('Runtime error: ' + (e && e.message ? e.message : e));
      if (e && e.stack) console.error(e.stack);
    }
  }

  function trackPerf(now, rawDt) {
    perf.frames++;
    const el = now - perf.t0;
    if (el >= 250) {
      const fps = perf.frames * 1000 / el;
      perf.fps = perf.fps ? perf.fps * 0.5 + fps * 0.5 : fps;
      perf.frames = 0;
      perf.t0 = now;
      pushUiStats(Math.round(perf.fps));
      adaptQuality(now, fps, rawDt);
    }
  }

  /** ui.update({ fps, drops, droplets, sliding, gpuMs, paused }) — reuses one object. Not called while the UI is hidden. */
  function pushUiStats(fps) {
    if (!ui || !uiVisible) return;
    const s = sim.stats() || {};
    uiStats.fps = fps;
    uiStats.drops = s.drops | 0;
    uiStats.droplets = s.droplets | 0;
    uiStats.sliding = s.sliding | 0;
    // GPU time depends on the wall clock / query latency: never show it in capture mode, where the panel
    // may be part of a screenshot that must be bit-identical across runs.
    const ms = !CAPTURE && renderer.timer ? renderer.timer.ms : undefined;
    uiStats.gpuMs = ms !== undefined ? Math.round(ms * 10) / 10 : undefined;
    uiStats.paused = paused;
    safeCall(ui, 'update', uiStats);
  }

  /** Sustained low fps (3 s, after a 4 s settle) lowers the pixel-ratio cap once. "Low" is < 40 fps, or
   *  clearly below the cap when a frame cap is set. */
  function adaptQuality(now, fps, rawDt) {
    if (CAPTURE || perf.adapted || paused || document.hidden) { perf.lowWindows = 0; return; }
    if (now - perf.startedAt < 4000 || rawDt > 0.25) return;
    // With a frame cap, "slow" means clearly below the cap (half of it: the cap snaps to a refresh divisor).
    const low = frameInterval > 0 ? Math.min(40, 500 / frameInterval) : 40;
    perf.lowWindows = fps < low ? perf.lowWindows + 1 : 0;
    if (perf.lowWindows < 12) return; // 12 x 250 ms
    perf.adapted = true;
    const eff = Math.min(window.devicePixelRatio || 1, params.pixelRatio);
    const s = schemaByKey.pixelRatio;
    const next = clamp(Math.floor(eff * 0.75 / s.step) * s.step, s.min, s.max);
    if (next < eff - 1e-6) {
      console.info(TAG + ' adaptive quality: ~' + Math.round(fps) + ' fps < ' + Math.round(low) + ', lowering pixelRatio ' +
        params.pixelRatio + ' -> ' + next);
      params.pixelRatio = next;
      paramChanged('pixelRatio');
      if (ui) safeCall(ui, 'refresh');
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Capture hooks
  // ---------------------------------------------------------------------------------------------
  /**
   * Simulates `seconds` at a fixed 1/60 step. The fog state is updated every step; only the last step is
   * fully rendered. Resolves after gl.finish().
   */
  function advance(seconds) {
    return new Promise((resolve, reject) => {
      try {
        if (!RAIN.ready) throw new Error('RAIN.advance called before RAIN.ready');
        if (needResize) applyResize();
        const steps = Math.max(0, Math.round((+seconds || 0) / CAPTURE_DT));
        for (let i = 0; i < steps; i++) {
          const simDt = paused ? 0 : CAPTURE_DT * clamp(params.timeScale, 0, 4);
          if (simDt > 0) stepSim(simDt);
          updateLightning(paused ? 0 : CAPTURE_DT);
          drainEvents();
          frameNo++;
          if (i < steps - 1) {
            renderer.updateFog(simDt, sim.consumeStamps(), simTime, frameNo);
            if ((i & 63) === 63) renderer.gl.flush();
          } else {
            renderFrame(simDt);
          }
        }
        if (steps === 0) renderFrame(0);
        pushUiStats(undefined); // capture screenshots may include the panel: show real counts (no fps)
        renderer.finish();
        resolve(true);
      } catch (e) {
        reject(e);
      }
    });
  }

  function stats() {
    return {
      fps: Math.round(perf.fps * 10) / 10,
      time: Math.round(simTime * 1000) / 1000,
      frame: frameNo,
      paused,
      suspended,
      maxFps: frameInterval > 0 ? Math.round(1000 / frameInterval) : 0,
      lightning: Math.round(LN.value * 1000) / 1000,
      backgroundFps: renderer ? renderer.backgroundFps : 0,
      bloomInterval: renderer ? renderer.bloomInterval : 1,
      seed: SEED,
      sim: sim ? sim.stats() : null,
      renderer: renderer ? renderer.stats() : null,
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------------------------------
  function resetGlass() {
    if (!sim || !renderer) return;
    sim.reset();
    sim.consumeStamps();
    sim.consumeEvents();
    renderer.resetFog();
  }

  function setPaused(p) {
    paused = !!p;
    uiStats.paused = paused;
    if (ui) safeCall(ui, 'setPaused', paused);   // optional UI extra (pause button state)
    return paused;
  }

  /** RAIN.setMaxFps(n): caps the frame rate. 0, NaN or a negative value removes the cap. Returns the cap. */
  function setMaxFps(n) {
    n = +n;
    frameInterval = n > 0 ? 1000 / clamp(n, 1, 240) : 0;
    perf.lowWindows = 0;
    return frameInterval > 0 ? Math.round(1000 / frameInterval) : 0;
  }

  function startLoop() {
    running = true;
    lastNow = performance.now();
    perf.t0 = lastNow;
    perf.frames = 0;
    perf.lowWindows = 0;
    perf.startedAt = lastNow;       // adaptive quality settles again after every (re)start
    rafId = requestAnimationFrame(tick);
  }

  /** While suspended nothing draws: apply a pending resize and render the current state once. */
  function redrawSuspended() {
    if (!suspended || !RAIN.ready || RAIN.error || !renderer || renderer.lost) return;
    if (needResize) applyResize();
    renderFrame(0);
  }

  /**
   * RAIN.setSuspended(bool): stops (or restarts) the frame loop. Nothing is simulated or drawn while
   * suspended and the last frame stays on the canvas, so an embedding host (e.g. a desktop wallpaper) can
   * park the page at no GPU cost. setParams() and resizes still redraw once. Ignored in capture mode.
   */
  function setSuspended(s) {
    s = !!s;
    if (CAPTURE || s === suspended) return suspended;
    suspended = s;
    if (!RAIN.ready || fatal || RAIN.error) return suspended;   // init() starts the loop unless suspended
    if (s) { running = false; cancelAnimationFrame(rafId); }
    else startLoop();
    return suspended;
  }

  function setUiVisible(v) {
    uiVisible = !!v;
    if (ui) safeCall(ui, 'setVisible', uiVisible);
    // Once the hint has played out it stays gone: un-hiding it would restart its CSS animation.
    setHidden(hintEl, !uiVisible || hintDone);
  }

  /**
   * The hint is a wall-clock CSS animation that starts at page load, i.e. behind the opaque loading
   * overlay (shader compilation alone can take longer than the hint is shown). Replay it once the glass is
   * visible. In capture mode it is hidden instead: its opacity would depend on wall-clock time and make
   * screenshots non-deterministic. From here on, the first time the animation ends (onHintEnd) the hint
   * is retired for good.
   */
  function showHintAfterLoad() {
    if (!hintEl) return;
    if (CAPTURE) { setHidden(hintEl, true); return; }
    hintArmed = true;
    if (hintEl.hidden) return;
    hintEl.style.animation = 'none';
    void hintEl.offsetWidth;          // reflow so the animation restarts from 0
    hintEl.style.animation = '';
  }

  /** 'animationend' of the hint fade. Ignored until the post-load replay is armed (the page-load run plays
   *  behind the loading overlay and does not count). */
  function onHintEnd(e) {
    if (e.target !== hintEl || !hintArmed) return;
    hintDone = true;
    setHidden(hintEl, true);
  }

  function toggleFullscreen() {
    const d = document;
    const el = d.documentElement;
    const fsEl = d.fullscreenElement || d.webkitFullscreenElement;
    try {
      if (fsEl) {
        const p = (d.exitFullscreen || d.webkitExitFullscreen).call(d);
        if (p && p.catch) p.catch(() => {});
      } else {
        const req = el.requestFullscreen || el.webkitRequestFullscreen;
        if (!req) return;
        const p = req.call(el);
        if (p && p.catch) p.catch((e) => console.warn(TAG + ' fullscreen refused: ' + (e && e.message)));
      }
    } catch (e) {
      console.warn(TAG + ' fullscreen failed: ' + (e && e.message));
    }
  }

  function screenshot() {
    if (!renderer || renderer.lost) return;
    // Render now and read back in the same task: works without preserveDrawingBuffer.
    renderFrame(0);
    canvas.toBlob((blob) => {
      if (!blob) { console.warn(TAG + ' screenshot failed'); return; }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const d = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      a.href = url;
      a.download = 'rain-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' +
        pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()) + '.png';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    }, 'image/png');
  }

  // Media (drag-and-drop / loadImage)
  let currentVideo = null, currentVideoUrl = null, currentBitmap = null;

  function releaseMedia() {
    if (currentVideo) {
      try { currentVideo.pause(); } catch (e) { /* ignore */ }
      currentVideo.removeAttribute('src');
      try { currentVideo.load(); } catch (e) { /* ignore */ }
      currentVideo = null;
    }
    if (currentVideoUrl) { URL.revokeObjectURL(currentVideoUrl); currentVideoUrl = null; }
    if (currentBitmap && currentBitmap.close) { try { currentBitmap.close(); } catch (e) { /* ignore */ } }
    currentBitmap = null;
  }

  // Bumped on every load request and on clear: a slow decode that finishes after a newer request (or a
  // clear) is dropped, so the most recent action always wins.
  let mediaGen = 0;

  function clearImage() {
    mediaGen++;
    if (renderer) renderer.clearImage();
    releaseMedia();
  }

  function mediaKind(file) {
    const t = (file && file.type) || '';
    if (t.startsWith('image/')) return 'image';
    if (t.startsWith('video/')) return 'video';
    const n = (file && file.name) || '';
    if (/\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i.test(n)) return 'image';
    if (/\.(mp4|webm|mov|m4v|ogv|mkv)$/i.test(n)) return 'video';
    return null;
  }

  function loadMediaFile(file) {
    if (!renderer || !file) return;
    const kind = mediaKind(file);
    const gen = kind ? ++mediaGen : mediaGen;   // unsupported files don't cancel a pending load
    if (kind === 'image') {
      const viaImg = () => new Promise((res, rej) => {
        const img = new Image();
        const url = URL.createObjectURL(file);
        img.onload = () => { URL.revokeObjectURL(url); res(img); };
        img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('could not decode image')); };
        img.src = url;
      });
      // createImageBitmap(Blob) rejects some formats an <img> decodes (e.g. SVG): fall back to <img>.
      const load = typeof createImageBitmap === 'function' ? createImageBitmap(file).catch(viaImg) : viaImg();
      load.then((bmp) => {
        if (gen !== mediaGen) { if (bmp.close) bmp.close(); return; } // superseded by a newer drop / clear
        renderer.setImage(bmp);   // renderer keeps a reference (context restore re-uploads from it)
        releaseMedia();
        currentBitmap = bmp;
      }).catch((e) => console.warn(TAG + ' could not load image "' + file.name + '": ' + (e && e.message)));
    } else if (kind === 'video') {
      const v = document.createElement('video');
      const url = URL.createObjectURL(file);
      v.muted = true;
      v.defaultMuted = true;
      v.loop = true;
      v.playsInline = true;
      v.autoplay = true;
      v.preload = 'auto';
      v.addEventListener('loadeddata', () => {
        if (gen !== mediaGen) {   // superseded by a newer drop / clear
          v.removeAttribute('src');
          try { v.load(); } catch (e) { /* ignore */ }
          URL.revokeObjectURL(url);
          return;
        }
        releaseMedia();
        currentVideo = v;
        currentVideoUrl = url;
        renderer.setImage(v);
        const p = v.play();
        if (p && p.catch) p.catch((e) => console.warn(TAG + ' video play failed: ' + (e && e.message)));
      }, { once: true });
      v.addEventListener('error', () => {
        URL.revokeObjectURL(url);
        console.warn(TAG + ' could not play video "' + file.name + '"');
      }, { once: true });
      v.src = url;
      v.load();
    } else {
      console.warn(TAG + ' unsupported file type: ' + (file.type || file.name));
    }
  }

  function onAction(name, payload) {
    switch (name) {
      case 'preset': applyPreset(payload); break;
      case 'reset': resetGlass(); break;
      case 'resetParams':
      case 'defaults': {
        const keep = {};
        for (const s of RG.PARAM_SCHEMA) if (s.group === 'Quality' || s.group === 'Audio') keep[s.key] = params[s.key];
        const before = Object.assign({}, params);
        Object.assign(params, RG.defaultParams(), keep);
        sim.setParams(params);
        for (const k of Object.keys(params)) if (params[k] !== before[k]) paramChanged(k);
        if (ui) safeCall(ui, 'refresh');
        break;
      }
      case 'flash': triggerLightning(); break;
      case 'pause': setPaused(typeof payload === 'boolean' ? payload : !paused); break;
      case 'loadImage': loadMediaFile(payload); break;
      case 'clearImage': clearImage(); break;
      case 'screenshot': screenshot(); break;
      case 'fullscreen': toggleFullscreen(); break;
      default: console.warn(TAG + ' unknown UI action "' + name + '"');
    }
  }

  function onChange(key, value) {
    if (!params || !schemaByKey[key]) return;
    if (value !== undefined) {
      const v = coerce(key, value);
      if (v !== undefined) params[key] = v;
    }
    sim.setParams(params);
    paramChanged(key);
  }

  // ---------------------------------------------------------------------------------------------
  // Input
  // ---------------------------------------------------------------------------------------------
  const pointers = new Map(); // pointerId -> { x, y } last emitted point (sim space)
  const tmpP = { x: 0, y: 0 };

  function toSim(clientX, clientY, out) {
    const r = canvasRect;
    out.x = (clientX - r.left) / r.width * aspect;
    out.y = 1 - (clientY - r.top) / r.height;
    return out;
  }

  function isInside(el, target) {
    return !!(el && target && target.nodeType === 1 && el.contains(target));
  }

  function wipeTo(st, clientX, clientY, force) {
    toSim(clientX, clientY, tmpP);
    const radius = WIPE_RADIUS * params.wipeSize;
    const dx = tmpP.x - st.x, dy = tmpP.y - st.y;
    // Skip sub-radius jitter (1 kHz mice) but always flush the final point.
    if (!force && dx * dx + dy * dy < (radius * 0.25) * (radius * 0.25)) return;
    sim.wipe(st.x, st.y, tmpP.x, tmpP.y, radius);
    st.x = tmpP.x;
    st.y = tmpP.y;
  }

  function onPointerDown(e) {
    if (!sim || fatal) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (isInside(uiRoot, e.target) || (errorEl && !errorEl.hidden && isInside(errorEl, e.target))) return;
    canvasRect = canvas.getBoundingClientRect();
    const st = toSim(e.clientX, e.clientY, { x: 0, y: 0 });
    pointers.set(e.pointerId, st);
    try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* not capturable */ }
    sim.wipe(st.x, st.y, st.x, st.y, WIPE_RADIUS * params.wipeSize);
    if (e.pointerType !== 'mouse') e.preventDefault();
  }

  function onPointerMove(e) {
    const st = pointers.get(e.pointerId);
    if (!st) return;
    if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
      // The release happened where we could not see it (e.g. over a context menu): end the stroke
      // instead of wiping on plain hover.
      pointers.delete(e.pointerId);
      try { canvas.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      return;
    }
    const list = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : null;
    if (list && list.length) {
      for (let i = 0; i < list.length; i++) wipeTo(st, list[i].clientX, list[i].clientY, false);
    } else {
      wipeTo(st, e.clientX, e.clientY, false);
    }
  }

  function onPointerUp(e) {
    const st = pointers.get(e.pointerId);
    if (!st) return;
    if (e.type === 'pointerup') wipeTo(st, e.clientX, e.clientY, true);
    pointers.delete(e.pointerId);
    try { canvas.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
  }

  function isTyping(t) {
    if (!t || t.nodeType !== 1) return false;
    if (t.isContentEditable) return true;
    const tag = t.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag === 'INPUT') return !/^(range|checkbox|radio|button|submit|reset|color|file|image)$/i.test(t.type || 'text');
    return false;
  }

  function onKeyDown(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (isTyping(e.target)) return;
    const k = e.key || '';
    if (k === ' ' || k === 'Spacebar') {
      // Space is the global pause key, also while a panel control has focus (the UI suppresses the
      // native "click" of its focused buttons and mirrors the pause state). preventDefault stops scrolling
      // and native activation of anything else.
      e.preventDefault();
      if (!e.repeat) setPaused(!paused);
      return;
    }
    if (e.repeat) return;
    switch (k.toLowerCase()) {
      case 'h': setUiVisible(!uiVisible); break;
      case 'f': toggleFullscreen(); break;
      case 'l': triggerLightning(); break;
      case 'r': resetGlass(); break;
      default: return;
    }
    e.preventDefault();
  }

  /** Moving the window to a monitor with another DPR does not always fire 'resize'; watch it directly. */
  function watchDevicePixelRatio() {
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(resolution: ' + (window.devicePixelRatio || 1) + 'dppx)');
    const onChange = () => {
      needResize = true;
      if (mq.removeEventListener) mq.removeEventListener('change', onChange);
      watchDevicePixelRatio(); // re-arm for the new ratio
    };
    if (mq.addEventListener) mq.addEventListener('change', onChange);
  }

  function maybeStartAudioOnGesture() {
    // ?audio=1 cannot start without a gesture; start on the first one.
    if (params && params.audio && !audioRunning && !CAPTURE) setAudioEnabled(true);
  }

  function installInput() {
    canvas.style.touchAction = 'none';
    window.addEventListener('pointerdown', onPointerDown, { passive: false });
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    window.addEventListener('keydown', onKeyDown);
    // Capture phase: the UI panel stops propagation of its pointer/key events, so a first gesture on a
    // slider would never reach a bubble-phase window listener and ?audio=1 would stay silent.
    window.addEventListener('pointerdown', maybeStartAudioOnGesture, { capture: true, once: true });
    window.addEventListener('keydown', maybeStartAudioOnGesture, { capture: true, once: true });

    window.addEventListener('dragover', (e) => {
      if (!e.dataTransfer || Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') < 0) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });
    window.addEventListener('drop', (e) => {
      if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
      e.preventDefault();
      const files = e.dataTransfer.files;
      for (let i = 0; i < files.length; i++) {
        if (mediaKind(files[i])) { loadMediaFile(files[i]); return; }
      }
      console.warn(TAG + ' drop: no image or video file');
    });

    window.addEventListener('resize', () => { needResize = true; redrawSuspended(); });
    if (typeof ResizeObserver === 'function') new ResizeObserver(() => { needResize = true; redrawSuspended(); }).observe(canvas);
    watchDevicePixelRatio();
    document.addEventListener('visibilitychange', () => {
      // Avoid a giant dt (and a bogus low-fps reading) after the tab comes back.
      if (!document.hidden) { lastNow = performance.now(); perf.t0 = lastNow; perf.frames = 0; }
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------------------------
  function waitForPaint() {
    // Let the loading overlay paint once before the (synchronous) pre-warm; timeout covers hidden tabs.
    return new Promise((res) => {
      let done = false;
      const fin = () => { if (!done) { done = true; res(); } };
      requestAnimationFrame(() => requestAnimationFrame(fin));
      setTimeout(fin, 120);
    });
  }

  function prewarm(seconds) {
    const steps = Math.round(seconds / WARM_DT);
    const t0 = performance.now();
    let i = 0;
    for (; i < steps; i++) {
      stepSim(WARM_DT);
      sim.consumeEvents();
      frameNo++;
      renderer.updateFog(WARM_DT, sim.consumeStamps(), simTime, frameNo);
      if (!CAPTURE && (i & 7) === 7 && performance.now() - t0 > WARM_BUDGET_MS) { i++; break; }
    }
    const ms = performance.now() - t0;
    if (i < steps) console.info(TAG + ' pre-warm stopped at ' + (i * WARM_DT).toFixed(1) + ' s of ' + seconds + ' s (budget)');
    return ms;
  }

  function requireModules() {
    const missing = [];
    if (!RG.PARAM_SCHEMA || !RG.defaultParams) missing.push('js/params.js (RG.PARAM_SCHEMA)');
    if (!RG.GL) missing.push('js/gl.js (RG.GL)');
    if (typeof RG.Renderer !== 'function') missing.push('js/renderer.js (RG.Renderer)');
    if (typeof RG.Sim !== 'function') missing.push('js/sim.js (RG.Sim)');
    if (missing.length) throw new Error('Missing module(s): ' + missing.join(', ') + '. A script failed to load; see the console.');
  }

  async function init() {
    canvas = document.getElementById('gl');
    loadingEl = document.getElementById('loading');
    errorEl = document.getElementById('error');
    uiRoot = document.getElementById('ui-root');
    hintEl = document.getElementById('hint');
    if (hintEl) hintEl.addEventListener('animationend', onHintEnd);
    try {
      if (!canvas) throw new Error('Missing <canvas id="gl"> in the page.');
      setHidden(loadingEl, false);
      requireModules();
      for (const s of RG.PARAM_SCHEMA) schemaByKey[s.key] = s;
      params = initialParams();
      RAIN.params = params;
      setMaxFps(parseFloat(qs.get('fps')));

      renderer = new RG.Renderer(canvas, { preserveDrawingBuffer: CAPTURE, params });
      RAIN.renderer = renderer;
      renderer.setBackgroundFps(parseFloat(qs.get('bgfps')));
      renderer.setBloomInterval(parseFloat(qs.get('bloomevery')));
      renderer.onContextLost = () => {
        showNotice('The graphics context was lost (GPU reset or driver update). Trying to restore it...');
      };
      renderer.onContextRestored = (err) => {
        if (err) showError('Could not restore the graphics context: ' + (err.message || err) + '. Please reload the page.');
        else { hideNotice(); needResize = true; }
      };

      sim = new RG.Sim({ seed: SEED });
      RAIN.sim = sim;
      sim.setParams(params);
      applyResize();

      // UI is optional: a failure there must not take the effect down.
      if (typeof RG.UI === 'function') {
        try {
          const buyMeta = (n) => { const m = document.querySelector('meta[name="' + n + '"]'); return m ? m.content.trim() : ''; };
          ui = new RG.UI({ params, schema: RG.PARAM_SCHEMA, presets: RG.PRESETS, onChange, onAction,
            store: { url: buyMeta('rg-buy-url'), price: buyMeta('rg-buy-price') }, order: orderInfo });
          RAIN.ui = ui;
        } catch (e) {
          ui = null;
          console.error(TAG + ' UI init failed: ' + (e && e.message));
        }
      } else {
        console.warn(TAG + ' RG.UI is not available');
      }
      setUiVisible(SHOW_UI);
      installInput();

      // Shader compilation can take seconds on some drivers (D3D11 unrolls loops); wait for it without
      // blocking the page so the loading indicator and the UI stay alive.
      const tc = performance.now();
      if (typeof renderer.whenCompiled === 'function') await renderer.whenCompiled();
      const compileMs = performance.now() - tc;
      await waitForPaint();
      if (needResize) applyResize();
      const warmMs = prewarm(WARM);

      frameNo++;
      renderFrame(0);
      if (CAPTURE) renderer.finish();
      RAIN.ready = true;
      setHidden(loadingEl, true);
      showHintAfterLoad();
      console.info(TAG + ' ready: ' + renderer.width + 'x' + renderer.height + ', seed ' + SEED + ', shaders ' +
        Math.round(compileMs) + ' ms, warm ' + WARM + ' s in ' + Math.round(warmMs) + ' ms' + (CAPTURE ? ' (capture mode)' : ''));

      if (!CAPTURE && !suspended) startLoop();
    } catch (e) {
      fatal = true;
      running = false;
      if (e && e.stack) console.error(e.stack);
      showError(e && e.message ? e.message : String(e));
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
