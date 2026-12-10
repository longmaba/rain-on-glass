/* Results: the live result full-frame and full-brightness: a rack focus from the sharp traced city to bokeh,
 * lightning, a finger drawing through the mist, while five stats land along the bottom on their cues. Then a
 * 2x2 grid of live presets (each exaggerated to show its character) lands on 16ths, and while the grid is up
 * a fingertip writes RAIN ON GLASS into the fogged window, letter by letter; the camera dives into that cell.
 * End card: the opening lockup slams onto the written glass on the end hit, then melts away and leaves the
 * title written in the fog, slowly re-misting, while the rain keeps falling. Fade to black.
 */
(function () {
  'use strict';
  const { clamp, mix, seg, E, ease, el, S, A, T, pose, spring, kick } = L;
  const { C, scene, evs, ev } = CUE;
  const SC = scene('results'), END = scene('end');
  const STAT = evs('stat'), GRID = ev('gridIn').t, ZOOM = ev('zoom').t, ENDHIT = ev('endHit').t, RAINOUT = ev('rainOut').t, FADE = ev('fadeBlack').t;
  const ZOOM_END = ZOOM + 0.8;
  const sineIO = (x) => 0.5 - 0.5 * Math.cos(Math.PI * clamp(x));

  // ---- grid geometry (stage px); cells land one 16th apart in reading order
  const CWD = 880, CHG = 495, GG = 28, GX0 = (1920 - 2 * CWD - GG) / 2, GY0 = (1080 - 2 * CHG - GG) / 2;
  const CELLS = [
    { key: 'drizzle', name: 'Night drizzle', col: 0, row: 0, w: 960 },
    { key: 'hero', name: 'Downpour', col: 1, row: 0, w: 2560 },
    { key: 'fog', name: 'Fogged window', col: 0, row: 1, w: 1920 },
    { key: 'squall', name: 'Windy squall', col: 1, row: 1, w: 960 },
  ];
  const cellRect = (c) => ({ x: GX0 + c.col * (CWD + GG), y: GY0 + c.row * (CHG + GG), w: CWD, h: CHG });
  const FOGR = cellRect(CELLS[2]);

  // ---- the end lockup (same three spans as the opening: RAIN / ON in amber light / GLASS), as one canvas so the
  // fog mask and the visible title share exact metrics
  const FS = 230, TY = 470;                              // font size, cap centre (film px)
  const WRITE0 = ZOOM - 0.5, LETTER = 0.125;            // one letter per 16th note: 40.5 -> 41.875
  const WR = 0.011;                                     // fingertip radius (sim units = screen heights)

  let statsRoot, shade, tag, cols = [], chrome, chromes = [], endRoot, title, line, credit;

  function lockupFonts(ctx, i) { ctx.font = (i === 1 ? '300 ' : '700 ') + FS + 'px BahnV'; ctx.fontStretch = 'condensed'; }
  function lockupLayout(ctx) {
    const words = C.copy.title;                          // ['RAIN', 'ON', 'GLASS']
    const gap = 0.2 * FS;
    const ws = words.map((w, i) => { lockupFonts(ctx, i); return ctx.measureText(w).width; });
    const W = ws.reduce((a, b) => a + b, 0) + gap * (words.length - 1);
    let x = 960 - W / 2;
    const base = TY + 0.35 * FS;                         // baseline (cap height ~0.7 em)
    return words.map((w, i) => { const r = { w, i, x, base, width: ws[i] }; x += ws[i] + gap; return r; });
  }

  FILM.addScene({
    from: SC.start, to: C.duration + 1,
    build(F) {
      // ---------------- stats: one band along the bottom, over the full-brightness live footage
      statsRoot = el('div', 'scene', F.world);
      shade = el('div', 'abs', statsRoot);
      Object.assign(shade.style, { left: '0', top: '0', width: '1920px', height: '1080px',
        background: 'linear-gradient(180deg, rgba(0,0,0,0) 0%, rgba(0,0,0,0) 58%, rgba(0,0,0,0.5) 86%, rgba(0,0,0,0.62) 100%)' });
      tag = el('div', 'abs', statsRoot);
      Object.assign(tag.style, { left: '120px', top: '96px', display: 'flex', alignItems: 'center', gap: '12px' });
      const dot = el('span', '', tag);
      Object.assign(dot.style, { width: '9px', height: '9px', borderRadius: '50%', background: '#ff4d4d', boxShadow: '0 0 10px #ff4d4d' });
      const tl = el('span', 'label', tag, 'Live · real-time capture');
      Object.assign(tl.style, { fontSize: '14px', color: 'rgba(243,245,247,0.9)', textShadow: '0 1px 8px rgba(0,0,0,0.8)' });
      tag.dot = dot;
      const widths = [430, 290, 320, 360, 300];
      let x = 120;
      C.copy.stats.forEach((st, i) => {
        const c = el('div', 'abs', statsRoot);
        Object.assign(c.style, { left: x + 'px', top: '782px', width: (widths[i] - 30) + 'px' });
        x += widths[i];
        const rule = el('div', '', c);
        Object.assign(rule.style, { height: '1px', background: 'rgba(255,255,255,0.4)', transformOrigin: '0 50%' });
        const accent = el('div', 'abs', c);
        Object.assign(accent.style, { left: '0', top: '-1px', width: '44px', height: '3px', background: i === 3 ? 'var(--cyan)' : 'var(--amber)' });
        const num = el('div', 'disp', c);
        Object.assign(num.style, { fontSize: '120px', lineHeight: '1', marginTop: '22px', display: 'flex', alignItems: 'baseline', textShadow: '0 4px 30px rgba(0,0,0,0.5)' });
        if (st.prefix) { const pf = el('span', 'disp-light', num, st.prefix); pf.style.marginRight = '0.04em'; pf.style.color = 'var(--cyan)'; }
        const od = new L.Odometer(num, st.value);
        const lab = el('div', 'label', c, st.label);
        Object.assign(lab.style, { fontSize: '19px', marginTop: '12px', color: 'rgba(243,245,247,0.86)', whiteSpace: 'normal', lineHeight: '1.4',
          textTransform: 'none', letterSpacing: '0.06em', textShadow: '0 1px 10px rgba(0,0,0,0.7)' });
        cols.push({ c, rule, accent, num, od, lab, t: STAT[i].t, v: st.value });
      });
      for (const c of CELLS) Object.assign(F.cells[c.key].style, { width: c.w + 'px', height: (c.w * 9 / 16) + 'px', overflow: 'hidden' });
      // grid chrome (borders + names over a 1 px amber rule), lives inside the camera-moved grid container
      chrome = el('div', 'abs', F.grid);
      Object.assign(chrome.style, { left: '0', top: '0', width: '1920px', height: '1080px', zIndex: '5' });
      CELLS.forEach((c, i) => {
        const r = cellRect(c);
        const b = el('div', 'abs', chrome);
        Object.assign(b.style, { left: r.x + 'px', top: r.y + 'px', width: r.w + 'px', height: r.h + 'px', borderRadius: '12px', border: '1px solid rgba(255,255,255,0.28)',
          boxShadow: 'inset 0 0 0 1px rgba(0,0,0,0.3)' });
        const lab = el('div', 'abs', b);
        Object.assign(lab.style, { left: '28px', bottom: '24px' });
        const nm = el('div', 'disp', lab, c.name);
        Object.assign(nm.style, { fontSize: '34px', fontVariationSettings: "'wdth' 80, 'wght' 600", letterSpacing: '0', textShadow: '0 2px 16px rgba(0,0,0,0.8)' });
        const rl = el('div', '', lab);
        Object.assign(rl.style, { height: '1px', marginTop: '8px', background: 'var(--amber)', transformOrigin: '0 50%' });
        chromes.push({ b, c, r, rl });
      });
      // ---------------- the end card
      endRoot = el('div', 'scene', F.world);
      title = el('canvas', 'abs', endRoot);
      title.width = 1920; title.height = 1080;
      Object.assign(title.style, { left: '0', top: '0', width: '1920px', height: '1080px', transformOrigin: '960px ' + TY + 'px' });
      const tc = title.getContext('2d');
      const lay = lockupLayout(tc);
      tc.textBaseline = 'alphabetic';
      for (const w of lay) {
        lockupFonts(tc, w.i);
        tc.shadowColor = 'rgba(0,0,0,0.45)'; tc.shadowBlur = 40; tc.shadowOffsetY = 6;
        tc.fillStyle = w.i === 1 ? '#ffb24a' : '#f3f5f7';
        tc.fillText(w.w, w.x, w.base);
      }
      // ---------------- a fingertip writes the same lockup into the fogged window, letter by letter
      // (mask rows -> horizontal runs -> sim.wipe capsules; rows 0.42 r apart, alternating direction)
      {
        const mk = document.createElement('canvas');
        mk.width = 1920; mk.height = 1080;
        const mc = mk.getContext('2d', { willReadFrequently: true });
        mc.fillStyle = '#000'; mc.fillRect(0, 0, 1920, 1080);
        const boxes = [];
        for (const w of lay) {
          lockupFonts(mc, w.i);
          mc.fillStyle = '#fff';
          mc.fillText(w.w, w.x, w.base);
          let x = w.x;
          for (const ch of w.w) { const cw = mc.measureText(ch).width; boxes.push([x, x + cw]); x += cw; }
        }
        const img = mc.getImageData(0, 0, 1920, 1080).data;
        const rp = WR * 1080, dy = 0.42 * rp, y0 = Math.floor(TY - 0.42 * FS), y1 = Math.ceil(TY + 0.42 * FS);
        boxes.forEach(([xa, xb], li) => {
          const runs = [];
          let dir = 1;
          for (let y = y0; y <= y1; y += dy) {
            const yy = Math.round(y), row = [];
            let st = -1;
            for (let x = Math.floor(xa) - 2; x <= Math.ceil(xb) + 2; x++) {
              const on = x >= 0 && x < 1920 && img[(yy * 1920 + x) * 4] > 127;
              if (on && st < 0) st = x;
              if (!on && st >= 0) { row.push([st, x - 1]); st = -1; }
            }
            if (!row.length) continue;
            if (dir < 0) row.reverse();
            for (const [a, b] of row) {
              const s = 0.7 * rp, m = (a + b) / 2;
              const xa2 = b - a > 2 * s ? a + s : m, xb2 = b - a > 2 * s ? b - s : m;
              runs.push(dir > 0 ? [xa2, xb2, yy] : [xb2, xa2, yy]);
            }
            dir = -dir;
          }
          const t0 = WRITE0 + li * LETTER;
          runs.forEach((r, k) => {
            const tt = t0 + LETTER * k / runs.length;
            F.RAINS.fog.at(tt, (R) => R.sim.wipe(r[0] / 1080, 1 - r[2] / 1080, r[1] / 1080, 1 - r[2] / 1080, WR));
          });
        });
      }
      line = el('div', 'abs', endRoot);
      Object.assign(line.style, { left: '0', width: '1920px', top: '690px', display: 'flex', justifyContent: 'center' });
      const pill = el('div', 'glass', line);
      Object.assign(pill.style, { display: 'flex', alignItems: 'center', gap: '18px', padding: '18px 38px', borderRadius: '44px' });
      const ic = el('span', 'mono', pill, '▶'); Object.assign(ic.style, { fontSize: '22px', color: 'var(--amber)' });
      const tx = el('span', 'mono', pill); tx.innerHTML = '<span style="color:rgba(243,245,247,0.6)">double-click</span>&nbsp; <span style="color:#fff">index.html</span>';
      tx.style.fontSize = '36px';
      credit = el('div', 'abs', endRoot);
      Object.assign(credit.style, { left: '620px', width: '680px', top: '864px', height: '82px', display: 'flex', alignItems: 'center', justifyContent: 'center',
        background: 'radial-gradient(closest-side, rgba(0,0,0,0.55), rgba(0,0,0,0.4) 60%, rgba(0,0,0,0))' });
      credit.innerHTML = '<span style="color:var(--claude);font-size:32px;vertical-align:-3px;text-shadow:0 2px 12px rgba(0,0,0,0.7)">✻</span>&nbsp;&nbsp;' +
        '<span class="label" style="font-size:24px;color:#fff;letter-spacing:0.3em;text-shadow:0 2px 12px rgba(0,0,0,0.7)">Made with Claude Code</span>';
      this.root = null;
    },
    update(t, F) {
      const f = F.fx;
      // ---------------- stats over the live footage (all gone before the grid lands)
      const statsOn = t >= SC.start && t < GRID;
      L.show(statsRoot, statsOn);
      if (statsOn) {
        const sOut = E.inExpo(seg(t, GRID - 0.35, GRID - 0.05));
        S(shade, 'opacity', L.r4(seg(t, STAT[0].t - 0.3, STAT[0].t + 0.2) * (1 - seg(t, GRID - 0.35, GRID - 0.05))));
        const tk = t - (SC.start + 0.1);
        pose(tag, { o: seg(tk, 0, 0.2) * (1 - sOut), x: -10 * (1 - E.outExpo(seg(tk, 0, 0.6))) });
        S(tag.dot, 'opacity', (Math.floor(t * 2) % 2) ? '0.35' : '1');
        cols.forEach((c, i) => {
          const k = t - (c.t - 0.06);
          const p = E.outExpo(seg(k, 0, 0.7));
          S(c.rule, 'transform', 'scaleX(' + L.r4(E.outExpo(seg(k, -0.1, 0.5))) + ')');
          const o = k < -0.1 ? 0 : 1;
          pose(c.c, { o: o * (1 - sOut), y: 30 * sOut });
          pose(c.num, { o: seg(k, 0, 0.1), y: 40 * (1 - p), b: 8 * (1 - E.outExpo(seg(k, 0, 0.25))) });
          pose(c.lab, { o: seg(k, 0.12, 0.3), y: 10 * (1 - E.outExpo(seg(k, 0.12, 0.6))) });
          // roll (outExpo) and snap: every number settles within 0.45 s of its cue
          const rp = E.outExpo(seg(k, 0.06, 0.45));
          const x = rp > 0.96 ? c.v : c.v === 0 ? 10 * (1 - rp) : c.v < 10 ? (c.v + 10) * rp : c.v * rp;
          c.od.update(k < 0.06 ? 0 : x);
        });
      }
      // ---------------- grid of live presets + the dive into "Fogged window"
      const gridOn = t >= GRID - 0.2;
      S(F.grid, 'visibility', gridOn ? 'visible' : 'hidden');
      if (gridOn) {
        // camera: view rect from the full grid to the fogged cell, then (end card) a slow push-in
        const zp = E.inOutExpo(seg(t, ZOOM, ZOOM_END));
        const vw = Math.exp(mix(Math.log(1920), Math.log(FOGR.w), zp));
        const k = (1920 - vw) / (1920 - FOGR.w);
        const vx = mix(0, FOGR.x, k), vy = mix(0, FOGR.y, k);
        const Z = 1920 / vw;
        const done = zp >= 1;
        const push = 1 + 0.045 * sineIO(seg(t, END.start, C.duration));
        S(F.grid, 'transform-origin', '0 0');
        S(F.grid, 'transform', done ? 'matrix(' + L.r4(push) + ',0,0,' + L.r4(push) + ',' + L.r2(960 * (1 - push)) + ',' + L.r2(540 * (1 - push)) + ')'
          : 'matrix(' + L.r4(Z) + ',0,0,' + L.r4(Z) + ',' + L.r2(-vx * Z) + ',' + L.r2(-vy * Z) + ')');
        CELLS.forEach((c, i) => {
          const r = cellRect(c);
          const cell = F.cells[c.key];
          const kk = t - (GRID - 0.06 + 0.125 * i);
          const p = E.outExpo(seg(kk, 0, 0.6));
          const sc = r.w / c.w;
          const fly = 1 - p;
          const s = sc * (1 - 0.2 * fly);
          const cx = r.x + r.w / 2 + (c.col - 0.5) * 200 * fly, cy = r.y + r.h / 2 + (c.row - 0.5) * 140 * fly;
          const isFog = c.key === 'fog';
          const ch = chromes[i];
          const chOut = seg(t, ZOOM, ZOOM + 0.3);
          pose(ch.b, { o: done || kk < 0 ? 0 : seg(kk, 0.06, 0.2) * (1 - chOut), s: 1 - 0.2 * fly, x: (c.col - 0.5) * 200 * fly, y: (c.row - 0.5) * 140 * fly });
          S(ch.rl, 'transform', 'scaleX(' + L.r4(E.outExpo(seg(kk, 0.1, 0.6))) + ')');
          if ((done && !isFog) || kk < 0) { S(cell, 'visibility', 'hidden'); return; }
          S(cell, 'visibility', 'visible');
          S(cell, 'opacity', L.r4(seg(kk, 0, 0.1)));
          S(cell, 'transform', done && isFog ? 'none' : 'matrix(' + L.r4(s) + ',0,0,' + L.r4(s) + ',' + L.r2(cx - c.w * s / 2 * 1) + ',' + L.r2(cy - c.w * 9 / 16 * s / 2) + ')');
          S(cell, 'clip-path', done && isFog ? 'none' : 'inset(0 round ' + L.r2(12 / sc) + 'px)');
        });
        // the result footage behind dims as the grid arrives
        const gd = E.outCubic(seg(t, GRID - 0.2, GRID + 0.4));
        f.dark *= 1 - 0.8 * gd; f.blur += 3 * gd;
        if (t >= ZOOM_END) f.black = true;
      }
      // ---------------- end card: the lockup slams on the end hit, then melts into the written glass
      const endOn = t >= ENDHIT - 0.05;
      L.show(endRoot, endOn);
      if (endOn) {
        const out = E.inOutCubic(seg(t, RAINOUT + 0.5, FADE + 0.3));
        const push = 1 + 0.045 * sineIO(seg(t, END.start, C.duration));
        const k = t - (ENDHIT - 0.05);
        const sp = spring(k, 30, 0.72);
        const melt = E.inOutCubic(seg(t, ENDHIT + 1.3, ENDHIT + 2.1));
        pose(title, { o: seg(k, 0, 0.05) * (1 - melt), s: (1.12 - 0.12 * sp) * push * (1 + 0.03 * melt), b: 16 * (1 - seg(k, 0, 0.05)) + 10 * melt,
          y: (TY - 540) * (push - 1) });
        const kl = t - (ENDHIT + 0.5);
        const lp = E.outExpo(seg(kl, 0, 0.7));
        pose(line, { o: seg(kl, 0, 0.15) * (1 - out), y: 26 * (1 - lp), b: 8 * (1 - lp) });
        const kc = t - (ENDHIT + 1.0);
        const cp = E.outExpo(seg(kc, 0, 0.8));
        pose(credit, { o: seg(kc, 0, 0.2) * (1 - out), y: 16 * (1 - cp) });
      }
    },
  });
})();
