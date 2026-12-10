/* Cold open: black -> one drop falls -> hits (ripple) -> a refractive drop-lens reveals the live window
 * -> RAIN / ON / GLASS slam in -> lightning -> subtitle -> whoosh out.
 */
(function () {
  'use strict';
  const { clamp, mix, seg, E, ease, el, S, pose, spring, kick } = L;
  const { C, scene, ev, evs } = CUE;
  const SC = scene('open');
  const fall = ev('dropFall').t, hit = ev('dropHit').t;
  const hits = evs('titleHit');
  const flashT = evs('lightning')[0].t;
  const subT = ev('subtitle').t;
  const outT = SC.end;

  let root, streak, head, trail, splash = [], title, line, words = [], wW = null, sub, subChars = [], rule;

  FILM.addScene({
    from: SC.start, to: SC.end + 0.05,
    build(F) {
      root = el('div', 'scene', F.world);
      // the falling drop
      trail = el('div', 'abs', root);
      Object.assign(trail.style, { left: '959px', width: '2px', background: 'linear-gradient(180deg, rgba(127,227,255,0), rgba(190,240,255,0.55))', transformOrigin: '50% 100%' });
      streak = el('div', 'abs', root);
      Object.assign(streak.style, { left: '958px', width: '4px', borderRadius: '2px', background: 'linear-gradient(180deg, rgba(200,245,255,0), #e8fbff)', boxShadow: '0 0 12px 2px rgba(127,227,255,0.6)' });
      head = el('div', 'abs', root);
      Object.assign(head.style, { left: '953px', width: '14px', height: '20px', marginTop: '-10px', borderRadius: '50% 50% 50% 50% / 60% 60% 40% 40%',
        background: 'radial-gradient(circle at 45% 35%, #ffffff, #bdefff 40%, rgba(127,227,255,0.2) 75%, rgba(127,227,255,0))', boxShadow: '0 0 24px 6px rgba(127,227,255,0.45)' });
      // splash droplets
      for (let i = 0; i < 16; i++) {
        const d = el('div', 'abs', root);
        const sz = 2 + L.hash(i * 3.1) * 4;
        Object.assign(d.style, { left: '0', top: '0', width: sz + 'px', height: sz + 'px', borderRadius: '50%', background: '#dff7ff', boxShadow: '0 0 8px rgba(127,227,255,0.8)' });
        const a = -Math.PI * (0.08 + 0.84 * L.hash(i * 7.7)), v = 260 + 420 * L.hash(i * 1.3);
        splash.push({ d, vx: Math.cos(a) * v, vy: Math.sin(a) * v, sz });
      }
      // title
      title = el('div', 'abs', root);
      Object.assign(title.style, { left: '0', top: '0', width: '1920px', height: '1080px' });
      line = el('div', 'abs', title);
      Object.assign(line.style, { left: '0', width: '1920px', top: '360px', textAlign: 'center', fontSize: '272px', textShadow: '0 6px 40px rgba(0,0,0,0.45)' });
      C.copy.title.forEach((w, i) => {
        const s = el('span', i === 1 ? 'disp-light' : 'disp', line, w);
        s.style.display = 'inline-block';
        s.style.margin = '0 0.10em';
        if (i === 1) { s.style.color = 'var(--amber)'; }
        // each word grows from the edge that faces the word before it, so no word ever crosses a neighbour
        s.style.transformOrigin = i === 0 ? '50% 55%' : '0% 55%';
        words.push(s);
      });
      rule = el('div', 'abs', title);
      Object.assign(rule.style, { left: '720px', width: '480px', top: '676px', height: '1px', background: 'linear-gradient(90deg, rgba(255,255,255,0), rgba(255,255,255,0.6), rgba(255,255,255,0))' });
      sub = el('div', 'abs label', title);
      Object.assign(sub.style, { left: '0', width: '1920px', top: '702px', textAlign: 'center', fontSize: '26px', letterSpacing: '0.34em', color: 'rgba(243,245,247,0.86)' });
      subChars = L.splitChars(sub, C.copy.subtitle);
      this.root = root;
    },
    update(t, F) {
      const f = F.fx;

      // ---- the drop falls (gravity), streak length follows speed
      const u = seg(t, fall, hit);
      const on = t >= fall && t < hit;
      const y0 = 30, y1 = 540;                                // in frame from the first swish frame (0.35)
      const y = y0 + (y1 - y0) * u * u;
      const v = 2 * (y1 - y0) * u / (hit - fall);            // px/s
      const len = 20 + v * 0.05;
      pose(head, { o: on ? 1 : 0, y: y, sy: 1 + v / 2400, s: 1 });
      S(streak, 'top', L.r2(y - len) + 'px'); S(streak, 'height', L.r2(len) + 'px');
      pose(streak, { o: on ? 0.9 : 0 });
      const tl = Math.min(y + 60, 600);
      S(trail, 'top', '0px'); S(trail, 'height', L.r2(Math.max(0, y)) + 'px');
      pose(trail, { o: on ? 0.35 * u : 0 });

      // ---- impact: splash droplets (ballistic), ripple + reveal in the compositor
      const tau = t - hit;
      for (const p of splash) {
        if (tau < 0 || tau > 0.6) { pose(p.d, { o: 0 }); continue; }
        const x = 960 + p.vx * tau, yy = 540 + p.vy * tau + 0.5 * 2600 * tau * tau;
        pose(p.d, { o: clamp(1 - tau / 0.6) * 0.9, x: x, y: yy });
      }
      if (tau >= 0) {
        f.ripple = { x: 960, y: 540, r: 24 + 820 * E.outCubic(seg(tau, 0, 1.2)), a: 1.25 * Math.exp(-tau / 0.26) };
        const r = 1320 * E.outQuart(seg(tau, 0, 1.15));
        f.reveal = { x: 960, y: 540, r: r, band: 46 + 0.16 * r };
        f.wobble = 1 - 0.6 * seg(tau, 0.8, 1.2);
        f.ca += 0.02 * Math.exp(-tau / 0.5);
        const fl = Math.exp(-tau / 0.035);
        f.flash = [0.10 * fl, 0.16 * fl, 0.22 * fl];
      }

      // ---- title slams (land exactly on the cues)
      let glow = 0;
      glow += 1.2 * kick(t - flashT, 0.015, 0.16);
      // progressive centring: the visible words are always centred (RAIN alone, then RAIN ON, then all three),
      // gliding 0.2 s (outExpo) on each hit. Widths are measured once the scene is laid out.
      if (!wW && words[0].offsetWidth) wW = words.map((w) => w.offsetWidth + 2 * parseFloat(getComputedStyle(w).marginLeft));
      if (wW) {
        const T = wW[0] + wW[1] + wW[2];
        const dx = (k) => (T - wW.slice(0, k).reduce((a, b) => a + b, 0)) / 2;
        let x = dx(1);
        for (let i = 1; i < 3; i++) x += (dx(i + 1) - dx(i)) * E.outExpo(seg(t, hits[i].t - 0.05, hits[i].t + 0.15));
        S(line, 'transform', 'translateX(' + L.r2(x) + 'px)');
      }
      words.forEach((w, i) => {
        const ht = hits[i].t;
        const k = t - (ht - 0.05);
        if (k < 0) { pose(w, { o: 0 }); return; }
        // heavy, barely-underdamped landing (< 3 % undershoot) from 1.35x; blur only for the first 3 frames
        const sp = spring(k, 30, 0.72);
        const s = 1.35 - 0.35 * sp;
        const blur = 18 * (1 - seg(k, 0, 0.05));
        pose(w, { o: seg(k, 0, 0.05), s: s, b: blur });
        S(w, 'text-shadow', glow > 0.01 ? '0 0 ' + L.r2(30 + 60 * glow) + 'px rgba(190,235,255,' + L.r4(Math.min(0.9, glow)) + ')' : '0 6px 40px rgba(0,0,0,0.45)');
      });
      // whoosh out: the whole title rushes at the camera
      const out = E.inExpo(seg(t, outT - 0.4, outT));
      S(title, 'transform-origin', '960px 520px');
      pose(title, { o: 1 - out, s: 1 + 0.6 * out, b: 18 * out });
      // rule + subtitle
      const sOut = E.inExpo(seg(t, outT - 0.3, outT - 0.02));
      const rp = E.outExpo(seg(t, subT - 0.1, subT + 0.6));
      pose(rule, { o: rp * (1 - sOut), sx: rp });
      subChars.forEach((c, i) => {
        const k = t - subT - i * 0.011;
        const p = E.outExpo(seg(k, 0, 0.4));
        pose(c, { o: seg(k, 0, 0.14), y: 14 * (1 - p), b: 8 * (1 - p) });
      });
    },
  });
})();
