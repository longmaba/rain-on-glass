/* Rain on Glass film: orchestrator.
 *
 * window.VIDEO = { ready, error, seek(t) -> Promise }. seek(t) poses everything for film time t as a pure
 * function of t: live rain iframes are stepped to their local clocks, scenes write their DOM, the
 * footage compositor draws, and the promise resolves after the next animation frame.
 * All timing comes from window.CUES (video/cues.js).
 */
(function () {
  'use strict';
  const C = window.CUES;
  const { clamp, mix, seg, E, ease, el, S, pose, kick } = L;
  const QS = new URLSearchParams(location.search);
  const SCALE = parseFloat(QS.get('scale')) || Math.min(window.innerWidth / 1920, window.innerHeight / 1080) || 1;

  const VIDEO = { ready: false, error: null, t: -1 };
  window.VIDEO = VIDEO;

  // ---------------------------------------------------------------------------------------------
  // cue lookups
  // ---------------------------------------------------------------------------------------------
  const scene = (id) => C.scenes.find((s) => s.id === id);
  const evs = (type) => C.events.filter((e) => e.type === type);
  const ev = (type, i = 0) => evs(type)[i];
  const boundaries = C.scenes.slice(1).map((s) => s.start);       // whoosh peaks
  window.CUE = { C, scene, evs, ev, boundaries };

  // ---------------------------------------------------------------------------------------------
  // stage
  // ---------------------------------------------------------------------------------------------
  const stage = document.getElementById('stage');
  S(stage, 'transform', 'scale(' + SCALE + ')');
  const fxCanvas = document.getElementById('fx');
  const world = document.getElementById('world');
  const bank = document.getElementById('bank');

  // ---------------------------------------------------------------------------------------------
  // live rain sources (one simulation each; seeds chosen for their lightning: first pulse strongest)
  // ---------------------------------------------------------------------------------------------
  const sc = (id) => scene(id);
  const grid = el('div', 'layer', world);
  grid.id = 'grid';
  const cells = {};
  const mkCell = (key) => { const c = el('div', 'cell', grid); c.style.position = 'absolute'; c.style.left = '0'; c.style.top = '0'; c.style.transformOrigin = '0 0'; cells[key] = c; return c; };
  // grid order: TL drizzle, TR downpour (hero), BL fogged (the end card), BR squall
  const gridIn = ev('gridIn').t, zoomT = ev('zoom').t;
  const RAINS = {
    hero: new LiveRain({ id: 'hero', seed: 9, preset: 'Downpour', w: 2560, h: 1440, parent: mkCell('hero'),       // max app res: the hold's macro push stays sharp
      active: [[0, sc('layers').end + 0.6], [gridIn - 0.6, zoomT + 1.2]] }),
    def: new LiveRain({ id: 'def', seed: 47, w: 1920, h: 1080, parent: bank,
      active: [[sc('results').start - 0.6, zoomT + 0.9]] }),
    // each preset exaggerated for the grid: a properly milky fogged window (it also carries the end card, where
    // the title is written into its fog), a sparse drizzle, a squall with slanted trails
    fog: new LiveRain({ id: 'fog', seed: 5, preset: 'Fogged window', w: 1920, h: 1080, parent: mkCell('fog'),
      params: { warm: 40, rainIntensity: 0.3 }, active: [[gridIn - 0.6, C.duration + 0.1]] }),
    drizzle: new LiveRain({ id: 'drizzle', seed: 12, preset: 'Night drizzle', w: 960, h: 540, parent: mkCell('drizzle'),
      params: { rainIntensity: 0.25 }, active: [[gridIn - 0.6, zoomT + 1.2]] }),
    squall: new LiveRain({ id: 'squall', seed: 21, preset: 'Windy squall', w: 960, h: 540, parent: mkCell('squall'),
      params: { wind: 1.0 }, active: [[gridIn - 0.6, zoomT + 1.2]] }),
  };
  // lightning exactly on the cues (flash() before the step that produces that frame -> peak on the cue)
  const lightning = evs('lightning');
  RAINS.hero.at(lightning[0].t, (R) => R.flash());
  RAINS.def.at(lightning[1].t, (R) => R.flash());
  RAINS.squall.at(gridIn + 0.75, (R) => R.flash());
  // the result is shown LIVE: a rack focus from the sharp traced city to bokeh (36.0 -> 37.0, set every step),
  // then a finger draws an S through the mist (37.6 -> 38.4)
  {
    const r0 = sc('results').start;
    for (let tt = r0 - 0.6; tt <= r0 + 1.0 + 1e-6; tt += 1 / 60) {
      const b = mix(0.15, 1.0, E.inOutCubic(seg(tt, r0, r0 + 1.0)));
      RAINS.def.at(tt, (R) => R.setParams({ bokehSize: b }));
    }
    RAINS.def.stroke(r0 + 1.6, r0 + 2.4, (u) => {
      const e = E.inOutSine ? E.inOutSine(u) : 0.5 - 0.5 * Math.cos(Math.PI * u);
      return { x: mix(0.42, 1.38, e), y: 0.64 + 0.1 * Math.sin(e * Math.PI * 2) };
    }, 0.05);
  }

  // ---------------------------------------------------------------------------------------------
  // shared frame state
  // ---------------------------------------------------------------------------------------------
  const FILM = {
    C, L, RAINS, world, cells, grid, stage, scenes: [], SCALE,
    // per-frame: requested layer views per rain: Map(rainKey -> Map(lv -> [fn(canvas)]))
    req: null,
    view(rainKey, lv, fn) {
      let m = this.req.get(rainKey);
      if (!m) this.req.set(rainKey, (m = new Map()));
      let a = m.get(lv);
      if (!a) m.set(lv, (a = []));
      a.push(fn);
    },
    fx: null,          // per-frame FX state (see FX.defaults)
    hits: [],          // camera shake impulses {t, a, d, f}
  };
  window.FILM = FILM;
  // footage sources the compositor can show (fx.A / fx.B keys)
  FILM.sources = {
    hero: { rain: 'hero', lv: 0 }, heroBokeh: { rain: 'hero', lv: 2 }, heroWater: { rain: 'hero', lv: 4 },
    def: { rain: 'def', lv: 0 }, fog: { rain: 'fog', lv: 0 },
  };
  grid.style.visibility = 'hidden';
  FILM.addScene = (s) => FILM.scenes.push(s);

  // global camera hits (shake) + flashes, all on cues
  const titleHits = evs('titleHit');
  FILM.hits.push({ t: ev('dropHit').t, a: 5, d: 0.12 });
  titleHits.forEach((h, i) => FILM.hits.push({ t: h.t, a: [9, 7, 12][i], d: 0.11, f: 26 }));
  FILM.hits.push({ t: lightning[0].t, a: 4, d: 0.25, f: 14 });
  FILM.hits.push({ t: C.prompt.enter, a: 3, d: 0.1 });
  evs('stamp').forEach((s) => FILM.hits.push({ t: s.t, a: s.text ? 10 : 3.5, d: s.text ? 0.16 : 0.08, f: 26 }));
  FILM.hits.push({ t: ev('collapse').t, a: 30, d: 0.22, f: 18 });
  FILM.hits.push({ t: lightning[1].t, a: 4, d: 0.25, f: 14 });
  FILM.hits.push({ t: ev('endHit').t, a: 6, d: 0.14 });

  // ---------------------------------------------------------------------------------------------
  // global overlays
  // ---------------------------------------------------------------------------------------------
  const ovl = document.getElementById('ovl');
  const O = {
    leakA: el('div', '', ovl), leakB: el('div', '', ovl), streak: el('div', '', ovl), flash: el('div', '', ovl),
    vig: el('div', '', ovl), grain: el('canvas', '', ovl), black: el('div', '', ovl),
  };
  O.leakA.id = 'leakA'; O.leakB.id = 'leakB'; O.streak.id = 'streak'; O.flash.id = 'flash'; O.vig.id = 'vig';
  O.grain.id = 'grain'; O.black.id = 'black';
  // the vignette darkens the FOOTAGE only: it sits between the compositor canvas and the DOM world, so type
  // and cards keep their true white / amber anywhere in frame (grain + black stay on top of everything)
  stage.insertBefore(O.vig, world);
  // grain: a fixed seeded noise tile, offset per frame
  (function makeGrain() {
    const g = O.grain;
    g.width = 1920 + 256; g.height = 1080 + 256;
    g.style.width = g.width + 'px'; g.style.height = g.height + 'px';
    const tile = document.createElement('canvas');
    tile.width = tile.height = 256;
    const tc = tile.getContext('2d');
    const img = tc.createImageData(256, 256);
    let s = 1234567;
    for (let i = 0; i < 256 * 256; i++) {
      s = (s * 1103515245 + 12345) >>> 0;
      const v = 128 + ((s >>> 16) % 256 - 128) * 0.9;
      img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = v;
      img.data[i * 4 + 3] = 255;
    }
    tc.putImageData(img, 0, 0);
    const ctx = g.getContext('2d');
    ctx.fillStyle = ctx.createPattern(tile, 'repeat');
    ctx.fillRect(0, 0, g.width, g.height);
  })();

  // HUD: brand + step bar
  const hud = el('div', 'layer', ovl);
  const brand = el('div', '', hud); brand.id = 'brand';
  const brandA = el('div', 'label', brand, 'Rain on Glass');
  brandA.style.color = 'var(--white)'; brandA.style.fontSize = '13px';
  const brandB = el('div', 'label', brand, 'How it was made');
  brandB.style.fontSize = '11px'; brandB.style.marginTop = '6px'; brandB.style.color = 'var(--faint)';
  const STREAKS = ['prompt', 'judge', 'results'].map((id) => scene(id).start);
  function overlays(t) {
    // whoosh: a horizontal light streak only where nothing carries across the cut (into the prompt, out of
    // the drop, into the result); the other boundaries are match cuts made by the objects themselves
    let w = 0;
    for (const b of STREAKS) w = Math.max(w, Math.exp(-Math.pow((t - b) / 0.07, 2)));
    S(O.streak, 'opacity', L.r4(w * 0.9));
    S(O.streak, 'transform', 'scaleY(' + L.r2(1 + w * 2) + ')');

    // flashes: title hits, collapse, judge stamp, end hit
    let fl = 0;
    const collapse = ev('collapse').t;
    // [time, amplitude, decay]; the collapse flash peaks on its frame and is fully gone ~0.3 s later
    const fh = [[titleHits[0].t, 0.10, 0.08], [titleHits[1].t, 0.07, 0.08], [titleHits[2].t, 0.13, 0.08], [collapse, 0.12, 0.03],
      [evs('stamp').find((s) => s.text).t, 0.10, 0.06], [ev('endHit').t, 0.12, 0.08], [ev('gridIn').t, 0.06, 0.08]];
    for (const [ht, a, d] of fh) { const tau = t - ht; if (tau >= 0 && tau < 0.6) fl += a * Math.exp(-tau / d) * (1 - L.smooth(seg(tau, 0.18, 0.32))); }
    S(O.flash, 'opacity', L.r4(clamp(fl)));
    S(O.flash, 'background', t > ev('collapse').t - 0.1 && t < ev('collapse').t + 1.5 ? '#fff3df' : '#ffffff');

    // light leaks: amber drifts on big hits, cyan on lightning
    let la = 0, lb = 0;
    const cw = 1 - L.smooth(seg(t - collapse, 0.16, 0.32));       // collapse glow window: clear by +0.32 s
    la += 0.20 * kick(t - collapse, 0.02, 0.12) * cw;
    la += 0.35 * kick(t - titleHits[2].t, 0.05, 0.6);
    la += 0.30 * kick(t - ev('endHit').t, 0.08, 1.2);
    la += 0.22 * kick(t - evs('stamp').find((s) => s.text).t, 0.04, 0.5);
    lb += 0.45 * kick(t - lightning[0].t, 0.02, 0.5) + 0.35 * kick(t - lightning[1].t, 0.02, 0.5);
    lb += 0.30 * kick(t - ev('dropHit').t, 0.03, 0.5);
    lb += 0.10 * kick(t - collapse, 0.02, 0.10) * cw;
    const ax = 1500 + 300 * L.noise(t * 0.3), ay = 120 + 160 * L.noise(t * 0.27 + 4);
    S(O.leakA, 'opacity', L.r4(clamp(la)));
    S(O.leakA, 'transform', 'translate(' + L.r2(ax) + 'px,' + L.r2(ay) + 'px) scale(' + L.r2(1 + la * 0.3) + ')');
    S(O.leakB, 'opacity', L.r4(clamp(lb)));
    S(O.leakB, 'transform', 'translate(' + L.r2(380 + 200 * L.noise(t * 0.4 + 9)) + 'px,' + L.r2(820) + 'px) scale(1.2)');

    // grain: jump the tile each frame
    const fi = Math.round(t * 60);
    S(O.grain, 'transform', 'translate(' + Math.round(-L.hash(fi) * 255) + 'px,' + Math.round(-L.hash(fi + 0.5) * 255) + 'px)');

    // the DOM vignette eases off while the preset grid is up (its corner labels would read grey)
    const gp = seg(t, ev('gridIn').t - 0.3, ev('gridIn').t) * (1 - seg(t, ev('zoom').t, ev('zoom').t + 0.6));
    S(O.vig, 'opacity', L.r4(1 - 0.7 * gp));

    // fade to black at the end
    const fb = ev('fadeBlack').t;
    S(O.black, 'opacity', L.r4(E.inOutCubic(seg(t, fb, C.duration))));

    // HUD: the brand only introduces the film (5.2 - 9.0); no step bar, no "of 05" (the headlines carry the step)
    const hudOn = seg(t, 5.2, 5.8) * (1 - seg(t, sc('prompt').end - 0.45, sc('prompt').end - 0.1));
    pose(brand, { o: hudOn * 0.9, x: (1 - E.outExpo(seg(t, 5.2, 6.0))) * 20 });
  }

  // ---------------------------------------------------------------------------------------------
  // the background director: which footage the compositor shows and how (see scenes for foreground)
  // ---------------------------------------------------------------------------------------------
  function whoosh(t) {
    let w = 0;
    for (const b of boundaries) {
      const d = t - b;
      if (d > -0.5 && d < 0.4) w = Math.max(w, d < 0 ? E.inCubic(seg(d, -0.45, 0)) : 1 - E.outCubic(seg(d, 0, 0.38)));
    }
    return w;
  }
  FILM.whoosh = whoosh;

  // ---------------------------------------------------------------------------------------------
  // seek
  // ---------------------------------------------------------------------------------------------
  let fx = null;
  let busy = Promise.resolve();

  async function render(t) {
    FILM.req = new Map();
    FILM.fx = FX.defaults();
    FILM.fx.time = t;
    FILM.t = t;
    // 1. step the simulations that are live now
    for (const k in RAINS) {
      const r = RAINS[k];
      if (r.isActive(t) || r.cur < r.stepsAt(t)) await r.sync(t);
    }
    // 2. scenes write DOM + request layer views + set FX state
    for (const s of FILM.scenes) {
      const on = t >= s.from && t < s.to;
      if (s.root) L.show(s.root, on);
      if (on) s.update(t, FILM);
    }
    // 3. footage sources for the compositor, then layer-view captures
    for (const key of [FILM.fx.A, FILM.fx.B]) {
      const src = key && FILM.sources[key];
      if (!src) continue;
      if (src.rain) FILM.view(src.rain, src.lv, (cv) => fx.upload(key, cv));
      else if (!fx.has(key)) fx.upload(key, src.img);
    }
    for (const [key, m] of FILM.req) {
      const r = RAINS[key];
      const lvs = [...m.keys()].sort((a, b) => (a === 0) - (b === 0) || a - b);
      for (const lv of lvs) {
        const cv = lv === 0 ? (r.restore(), r.canvas) : r.setView(lv);
        for (const fn of m.get(lv)) fn(cv);
      }
      r.restore();
    }
    // 4. camera shake on the DOM world + footage
    const sh = L.shake(t, FILM.hits);
    const f = FILM.fx;
    f.panX += sh.x / f.zoom; f.panY += sh.y / f.zoom; f.roll += sh.r * 0.02;
    const camZ = FILM.camZoom || 1;
    S(world, 'transform', 'translate(' + L.r2(sh.x) + 'px,' + L.r2(sh.y) + 'px) rotate(' + L.r2(sh.r) + 'deg)' + (camZ !== 1 ? ' scale(' + L.r4(camZ) + ')' : ''));
    FILM.camZoom = 1;
    fx.draw(f);
    // 5. overlays
    overlays(t);
    await new Promise((r) => requestAnimationFrame(() => r()));
  }

  VIDEO.seek = function (t) {
    busy = busy.then(() => render(t)).then(() => { VIDEO.t = t; });
    return busy;
  };

  // ---------------------------------------------------------------------------------------------
  // boot
  // ---------------------------------------------------------------------------------------------
  async function boot() {
    try {
      fx = new FX(fxCanvas, SCALE);
      FILM.fxr = fx;
      await Promise.all([
        document.fonts.load("700 100px BahnV"), document.fonts.load("300 100px BahnV"), document.fonts.load("500 20px BahnV"),
        document.fonts.load("400 20px 'Cascadia Code'"),
      ]);
      for (const s of FILM.scenes) if (s.build) await s.build(FILM);
      await Promise.all(Object.values(RAINS).map((r) => r.ready()));
      for (const s of FILM.scenes) if (s.afterReady) await s.afterReady(FILM);
      VIDEO.ready = true;
    } catch (e) {
      console.error(e && e.stack ? e.stack : e);
      VIDEO.error = String(e && e.message ? e.message : e);
    }
  }
  FILM.boot = boot;
  window.addEventListener('load', () => boot());
})();
