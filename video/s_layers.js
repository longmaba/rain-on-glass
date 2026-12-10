/* 04  Simulate the water. Trace the light.  THE money shot.
 * Five aligned live layers of the same instant (one simulation, final pass re-run per view: CITY, BOKEH,
 * MIST, WATER, GLASS). Match cut in: the full-frame GLASS sheet the Optics preview grew into explodes into a
 * see-through 3D stack (BOKEH and WATER screen over the sharp CITY, MIST is a white frost keyed from the mist
 * map), which orbits and dollies while each label cue racks focus to its layer. Tension pulls the stack
 * apart; on the music's silent beat it HANGS (frozen, pulled back), then slams flat bottom-up, one frame per
 * layer, so the frame before the hit is already the aligned full-frame image. The hit is a shockwave and a
 * springy zoom, not a whiteout; the hold slows the rain down and pushes into one big lens drop with the
 * inverted city inside it, and the whoosh carries that push into the judge.
 * 3D: our own matrices (DOMMatrix, perspective included) drive each layer's matrix3d, and the same
 * matrices project the label anchors, so leader lines stick to the layers exactly.
 */
(function () {
  'use strict';
  const { clamp, mix, seg, E, ease, el, S, A, pose, spring, kick } = L;
  const { C, scene, evs, ev } = CUE;
  const SC = scene('layers');
  const IN = ev('stackIn').t, LAB = evs('label'), RISER = ev('riser').t, HIT = ev('collapse').t;
  const HANG = HIT - 0.5, SLAM = HIT - 0.25;              // 28.5 silent beat: hang; 28.75: slam
  const FR = 1 / 60;
  const LV = [1, 2, 3, 4, 0];                              // CITY, BOKEH, MIST, WATER, GLASS
  const DESC = [
    'traced 3D boulevard · HDR',
    'lens defocus · cat’s-eye discs',
    'micro-droplets · re-misting trails',
    'drop physics → metaball surface',
    'Snell + TIR ray trace · bloom · ACES',
  ];
  // how each sheet is composited inside the stack: CITY and GLASS opaque, the middle three see-through
  const LOOK = [
    { blend: 'normal', f: '' },
    { blend: 'screen', f: '' },
    { blend: 'screen', f: 'grayscale(1) contrast(1.6) brightness(0.85)', o: 0.62 },
    { blend: 'screen', f: 'saturate(0.7)' },
    { blend: 'normal', f: '' },
  ];
  const PD = 2300;                                         // perspective distance (px)
  const PERSP = new DOMMatrix([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, -1 / PD, 0, 0, 0, 1]);
  const sineIO = (x) => 0.5 - 0.5 * Math.cos(Math.PI * clamp(x));
  const land = (i) => HIT - (5 - i) * FR;                 // CITY lands first (HIT - 5 frames), GLASS last (HIT - 1)
  const focusOf = (t) => { if (t < LAB[0].t || t >= RISER) return -1; let f = 0; for (let i = 0; i < 5; i++) if (t >= LAB[i].t) f = i; return f; };

  let root, stackBox, hdr, layers = [], labels = [], svg, cap, drop = { x: 960, y: 540, r: 40, ok: false };

  // the stack pose for layer i as a pure function of t
  function stackPose(t, i) {
    const pIn = E.inOutExpo(seg(t, IN, IN + 1.0));                   // explode out of the full-frame GLASS sheet
    const orbitT = Math.min(t, HANG);                               // the hang freezes the orbit at its 28.5 pose
    const orb = sineIO(seg(orbitT, LAB[0].t, HANG));                // rz -34 -> +14, dolly +160, 24.0 -> 28.5
    const tens = E.inCubic(seg(t, RISER, HANG));                    // the riser pulls the stack apart
    const hang = E.outCubic(seg(t, HANG, SLAM));                    // silent beat: hold breath, pull back
    const sl = E.inCubic(seg(t, SLAM, land(i)));                    // slam, landing bottom-up
    // framed to stay inside the picture (y ~110-1040 at rest) left of the label column
    let s = mix(1, 0.34, pIn);
    let gap = mix(0, 185, pIn) * (1 + 0.2 * tens) * (1 + 0.08 * hang);
    let rx = mix(0, 58, pIn) - 4 * orb;
    let rz = mix(0, -34, pIn) + 48 * orb;
    let cx = mix(0, -230, pIn) + 20 * orb, cy = mix(0, 20, pIn), cz = mix(0, -150, pIn) + 60 * orb - 120 * hang;
    const trem = 5 * tens * (1 - hang);
    cx += trem * L.noise(t * 31); cy += trem * L.noise(t * 29 + 7);
    s = mix(s, 1, sl); gap = mix(gap, 0, sl); rx = mix(rx, 0, sl); rz = mix(rz, 0, sl);
    cx = mix(cx, 0, sl); cy = mix(cy, 0, sl); cz = mix(cz, 0, sl);
    return { s, gap, rx, rz, cx, cy, cz, tens, hang, sl, pIn };
  }
  // rack focus: the layer whose label just landed lifts 40 px and brightens; the others dim and soften
  function focus(t, i) {
    let lift = 0, b = 1, blur = 0;
    for (let j = 0; j < 5; j++) {
      const a = LAB[j].t, e = j < 4 ? LAB[j + 1].t : RISER;
      const on = E.outBack(seg(t, a, a + 0.25), 1.4) * (1 - E.inOutCubic(seg(t, e, e + 0.25)));
      if (j === i) { lift += 40 * on; b += 0.15 * clamp(on); }
      else { b -= 0.25 * clamp(on); blur += 2.5 * clamp(on); }
    }
    return { lift, b, blur };
  }
  function worldMatrix(p, i, lift) {
    const z = (i - 2) * p.gap + lift * (1 - p.sl);
    return new DOMMatrix().translate(p.cx, p.cy, p.cz)
      .rotateAxisAngle(1, 0, 0, p.rx).rotateAxisAngle(0, 0, 1, p.rz)
      .translate(0, 0, z).scale(p.s, p.s, 1).translate(-960, -540);
  }
  function layerMatrix(p, i, lift) {
    return new DOMMatrix().translate(960, 540).multiply(PERSP).multiply(worldMatrix(p, i, lift));
  }
  function project(m, x, y) {
    const q = m.transformPoint(new DOMPoint(x, y, 0, 1));
    return { x: q.x / q.w, y: q.y / q.w };
  }

  FILM.addScene({
    from: IN, to: SC.end,                              // nothing of the layers survives the 31.0 cut
    build(F) {
      root = el('div', 'scene', F.world);
      stackBox = el('div', 'abs', root);
      Object.assign(stackBox.style, { left: '0', top: '0', width: '1920px', height: '1080px' });
      C.copy.layers.forEach((name, i) => {
        const c = el('canvas', 'abs', stackBox);
        c.width = 1920; c.height = 1080;
        Object.assign(c.style, { left: '0', top: '0', width: '1920px', height: '1080px', transformOrigin: '0 0', zIndex: String(i + 1),
          outline: '2px solid rgba(255,255,255,0.28)', outlineOffset: '-1px', mixBlendMode: LOOK[i].blend });
        layers.push({ c, ctx: c.getContext('2d'), lv: LV[i] });
      });
      svg = L.svg('svg', { width: 1920, height: 1080, viewBox: '0 0 1920 1080' }, root);
      Object.assign(svg.style, { position: 'absolute', left: '0', top: '0', zIndex: '10', overflow: 'visible' });
      C.copy.layers.forEach((name, i) => {
        const line = L.svg('line', { stroke: 'rgba(255,255,255,0.75)', 'stroke-width': 1.25 }, svg);
        const dot = L.svg('circle', { r: 4.5, fill: '#fff' }, svg);
        const ring = L.svg('circle', { r: 11, fill: 'none', stroke: 'rgba(127,227,255,0.8)', 'stroke-width': 1.25 }, svg);
        const box = el('div', 'abs', root);
        Object.assign(box.style, { left: '0', top: '0', zIndex: '11', whiteSpace: 'nowrap' });
        const top = el('div', '', box);
        Object.assign(top.style, { display: 'flex', alignItems: 'baseline', gap: '14px' });
        const n = el('span', 'mono', top, String(i + 1).padStart(2, '0'));
        Object.assign(n.style, { fontSize: '15px', color: 'var(--amber)' });
        const nm = el('span', 'disp', top, name);
        Object.assign(nm.style, { fontSize: '52px', letterSpacing: '0.02em' });
        const d = el('div', 'label', box, DESC[i]);
        Object.assign(d.style, { fontSize: '14px', letterSpacing: '0.13em', marginTop: '6px', color: 'rgba(243,245,247,0.7)', textTransform: 'none' });
        labels.push({ line, dot, ring, box, t: LAB[i].t });
      });
      hdr = new P.Header(root, 4, 'Simulate the water. Trace the light.', { size: 64 });
      hdr.el.style.zIndex = '12';
      hdr.el.style.top = '52px';
      // the hold caption (one line, gone before the push gets close)
      cap = el('div', 'abs disp', root, 'All five layers. One frame.');
      Object.assign(cap.style, { left: '120px', bottom: '110px', fontSize: '64px', zIndex: '13', textShadow: '0 4px 30px rgba(0,0,0,0.6)' });
      // the hold: pick the biggest still drop in the central 40 % of the frame at the hit, then follow it
      F.RAINS.hero.at(HIT, (R) => {
        const ds = P.drops(R).filter((d) => d.x > 576 && d.x < 1344 && d.y > 324 && d.y < 756).sort((a, b) => b.r - a.r);
        const d = ds[0] || { x: 960, y: 540, r: 40 };
        drop = { x: d.x, y: d.y, r: d.r, ok: true };
      });
      for (let tt = HIT + FR; tt < SC.end + 0.01; tt += FR) {
        F.RAINS.hero.at(tt, (R) => {
          let best = null, bd = 30;
          for (const d of P.drops(R)) { const dd = Math.hypot(d.x - drop.x, d.y - drop.y); if (dd < bd && d.r > 6) { bd = dd; best = d; } }
          if (best) { drop.x += (best.x - drop.x) * 0.5; drop.y += (best.y - drop.y) * 0.5; drop.r = best.r; }
        });
      }
      // the first second after the slam runs in slow motion (time scale 0.3), easing back to real time by +1.6 s
      for (let tt = HIT; tt < HIT + 1.6 + FR; tt += FR) {
        const ts = mix(0.3, 1, E.inOutCubic(seg(tt, HIT + 0.9, HIT + 1.6)));
        F.RAINS.hero.at(tt, (R) => R.setParams({ timeScale: ts }));
      }
      this.root = root;
    },
    update(t, F) {
      const f = F.fx;
      const pre = t < HIT;
      const fi = focusOf(t);
      // ---------------- the stack (until the slam)
      L.show(stackBox, pre);
      if (pre) {
        const p4 = stackPose(t, 4);
        layers.forEach((ly, i) => {
          const p = stackPose(t, i);
          const fc = focus(t, i);
          const m = layerMatrix(p, i, fc.lift);
          S(ly.c, 'transform', m.toString());
          ly.depth = worldMatrix(p, i, fc.lift).transformPoint(new DOMPoint(960, 540, 0, 1)).z;
          // GLASS is the full-frame sheet the agents scene handed over; the rest appear behind it as it opens.
          // The see-through sheets (BOKEH, MIST, WATER) keep their look all the way down and dissolve into the CITY
          // base as they land, so the slam never shows a raw debug map full-frame.
          const o = (i === 4 ? 1 : seg(t, IN, IN + 0.12)) * (i >= 1 && i <= 3 ? 1 - E.inCubic(p.sl) : 1);
          const see = p.pIn * (i >= 1 && i <= 3 ? 1 : 1 - p.sl);
          S(ly.c, 'opacity', L.r4(o * mix(1, LOOK[i].o || 1, see)));
          S(ly.c, 'mix-blend-mode', see > 0.02 ? LOOK[i].blend : 'normal');
          const glow = p.tens * (1 - p.sl);
          const fl = (LOOK[i].f && see > 0.02 ? LOOK[i].f + ' ' : '') + 'brightness(' + L.r4(fc.b + 0.1 * glow) + ')' + (fc.blur > 0.05 ? ' blur(' + L.r2(fc.blur) + 'px)' : '');
          S(ly.c, 'filter', fl);
          S(ly.c, 'box-shadow', LOOK[i].blend === 'normal' ? '0 40px 120px rgba(0,0,0,' + L.r4(0.6 * see) + '), 0 0 ' + L.r2(20 + 80 * glow) + 'px rgba(127,227,255,' + L.r4(0.15 * see + 0.55 * glow) + ')' : 'none');
          // a one-frame glint as each sheet lands
          // the CITY base flashes once for every sheet that lands on it (bottom-up, one frame each); GLASS its own
          const glint = i === 0 ? [0, 1, 2, 3].some((j) => t >= land(j) && t < land(j) + FR) : i === 4 && t >= land(4) && t < land(4) + FR;
          S(ly.c, 'outline-color', glint ? 'rgba(235,250,255,0.9)' : 'rgba(' + (glow > 0.01 ? '170,238,255' : '255,255,255') + ',' + L.r4((0.28 + 0.5 * glow) * see) + ')');
          S(ly.c, 'outline-width', glint ? '4px' : '2px');
          F.view('hero', ly.lv, (cv) => ly.ctx.drawImage(cv, 0, 0, 1920, 1080));
        });
        const order = layers.slice().sort((a, b) => a.depth - b.depth);
        order.forEach((ly, k) => S(ly.c, 'z-index', String(k + 1)));
        // FX behind the stack: a deep, dim plate that darkens as tension builds
        f.dark *= 1 - 0.6 * p4.tens;
      }
      // ---------------- labels with leader lines (the focused one reads brightest)
      const lOut = E.inCubic(seg(t, HANG - 0.2, HANG));
      labels.forEach((lb, i) => {
        const k = t - lb.t;
        if (!pre || k < 0) { A(lb.line, 'opacity', 0); A(lb.dot, 'opacity', 0); A(lb.ring, 'opacity', 0); pose(lb.box, { o: 0 }); return; }
        const p = stackPose(t, i);
        const m = layerMatrix(p, i, focus(t, i).lift);
        let an = null;
        for (const [qx, qy] of [[0, 0], [1920, 0], [0, 1080], [1920, 1080]]) { const q = project(m, qx, qy); if (!an || q.x > an.x) an = q; }
        const lx = 1490, ly = 820 - i * 140;                           // label column (CITY at the bottom)
        const dp = E.outExpo(seg(k, 0, 0.45));
        const ex = mix(an.x, lx - 18, dp), ey = mix(an.y, ly + 22, dp);
        A(lb.line, 'x1', L.r2(an.x)); A(lb.line, 'y1', L.r2(an.y)); A(lb.line, 'x2', L.r2(ex)); A(lb.line, 'y2', L.r2(ey));
        const dim = fi < 0 || fi === i ? 1 : 0.55;
        const o = 1 - lOut;
        A(lb.line, 'opacity', L.r4(o * 0.8 * dim)); A(lb.dot, 'opacity', L.r4(o * dim));
        A(lb.dot, 'cx', L.r2(an.x)); A(lb.dot, 'cy', L.r2(an.y));
        A(lb.ring, 'cx', L.r2(an.x)); A(lb.ring, 'cy', L.r2(an.y));
        A(lb.ring, 'r', L.r2(6 + 22 * E.outExpo(seg(k, 0, 0.6))));
        A(lb.ring, 'opacity', L.r4(o * (1 - seg(k, 0.1, 0.6))));
        const tp = E.outExpo(seg(k, 0.12, 0.7));
        pose(lb.box, { o: seg(k, 0.12, 0.25) * o * mix(0.55, 1, dim === 1 ? 1 : 0), x: lx + 24 * (1 - tp), y: ly, b: 6 * (1 - tp) });
      });
      // ---------------- header (small, top-left; exits as the tension peaks)
      hdr.update(t, IN + 0.25, RISER);

      // ---------------- the hit + hold: the compositor takes over with the live final image
      if (!pre) {
        const k = t - HIT;
        f.A = 'hero';
        f.blur = 0; f.dark = 1; f.sat = 1; f.vig = 0.4;
        // springy landing (1.045 -> 0.99 -> 1.0), then a continuous push into one big lens drop
        const z0 = 1 + 0.045 * (1 - spring(k, 26, 0.45));
        const q = E.inOutCubic(seg(t, HIT + 0.35, SC.end));
        const Zp = drop.ok ? clamp(330 / (2 * drop.r), 1.6, 2.4) : 2;
        f.zoom = z0 * mix(1, Zp, q);
        f.panX = (960 - drop.x) * q; f.panY = (540 - drop.y) * q;
        // shockwave rips across the frame in ~0.6 s; the flash is a short lift, gone by +0.08 s
        f.shock = { x: 960, y: 540, r: 1500 * E.outCubic(seg(k, 0, 0.6)), a: 1.3 * Math.exp(-k / 0.16) * (1 - seg(k, 0.35, 0.6)) };
        f.ca += 0.03 * Math.exp(-k / 0.09);
        const fl = Math.exp(-k / 0.03);
        f.flash = [0.08 * fl, 0.072 * fl, 0.056 * fl];
      }
      const ck = t - (HIT + 0.8);
      const cOut = E.inCubic(seg(t, HIT + 1.25, HIT + 1.5));
      pose(cap, { o: ck < 0 ? 0 : seg(ck, 0, 0.15) * (1 - cOut), y: 16 * (1 - E.outExpo(seg(ck, 0, 0.6))), b: 6 * (1 - E.outExpo(seg(ck, 0, 0.3))) + 6 * cOut });
    },
  });
})();
