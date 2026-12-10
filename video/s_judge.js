/* 05  Critique. Fix. Judge. Match cut in: we come out of the drop macro into a macro of the same kind of
 * drops in the BEFORE render (the image is zoomed 2.6x into the drop-optics region inside its frame). The
 * before/after wipe runs inside that loupe (blobby beads -> real lens drops with dark rims), then the frame
 * pulls back to the whole render as the four critic lenses lock on, and the judge's verdict slams: 6/6.
 * A slow push keeps the frame alive to the end.
 */
(function () {
  'use strict';
  const { clamp, mix, seg, E, ease, el, S, A, T, pose, spring, kick } = L;
  const { C, scene, evs, ev } = CUE;
  const SC = scene('judge');
  const WIPE = ev('wipe').t, LENS = evs('lens'), JUDGE = evs('stamp').find((s) => s.text);
  const FX0 = 548, FY0 = 196, FW = 1252, FH = Math.round(1252 * 9 / 16);   // image frame (stage px)
  const K = FW / 1600;                                                     // image px -> frame px
  // critic regions in image px (1600 x 900) of the after render
  const REG = [
    { x: 900, y: 175, w: 200, h: 190 },      // drop optics: the big lens drops
    { x: 1150, y: 40, w: 210, h: 300 },      // mist & trails
    { x: 230, y: 560, w: 380, h: 300 },      // camera: bokeh, bloom, grain
    { x: 1200, y: 560, w: 200, h: 200 },     // motion: a sliding teardrop
  ];

  const ZIN = 2.6, ZOUT0 = WIPE + 1.0, ZOUT1 = WIPE + 1.4;               // loupe: 2.6x until 32.5, back to 1x by 32.9
  const FOC = { x: (REG[0].x + REG[0].w / 2) * K, y: (REG[0].y + REG[0].h / 2) * K };
  let root, hdr, frame, zoomer, imgB, imgA, slider, handle, labA, labB, lenses = [], list, listItems = [], stamp, dots = [], stampWrap;

  FILM.addScene({
    from: SC.start, to: SC.end,                        // starts on the 31.0 cut, gone on the 36.0 cut
    async build(F) {
      root = el('div', 'scene', F.world);
      root.style.perspective = '2000px';
      hdr = new P.Header(root, 5, 'Critique. Fix. Judge.', { size: 108, width: 300 });
      hdr.title.style.lineHeight = '0.98';
      // list of critic lenses (left column)
      list = el('div', 'abs', root);
      Object.assign(list.style, { left: '120px', top: '612px', width: '380px' });
      const lh = el('div', 'label', list, '4 critic agents · real renders');
      Object.assign(lh.style, { fontSize: '13px', color: 'var(--amber)', marginBottom: '14px' });
      C.copy.lenses.forEach((name, i) => {
        const it = el('div', '', list);
        Object.assign(it.style, { display: 'flex', alignItems: 'center', gap: '14px', height: '50px', borderTop: '1px solid rgba(255,255,255,0.12)' });
        const n = el('span', 'mono', it, 'L' + (i + 1)); Object.assign(n.style, { fontSize: '13px', color: 'var(--cyan)', width: '26px' });
        const nm = el('span', 'disp', it, name); Object.assign(nm.style, { fontSize: '32px', fontVariationSettings: "'wdth' 80, 'wght' 600", letterSpacing: '0' });
        const ck = el('span', 'mono', it, 'fixed'); Object.assign(ck.style, { marginLeft: 'auto', fontSize: '12px', color: 'var(--faint)', letterSpacing: '0.1em' });
        listItems.push({ it, ck });
      });
      // image frame
      frame = el('div', 'abs', root);
      Object.assign(frame.style, { left: FX0 + 'px', top: FY0 + 'px', width: FW + 'px', height: FH + 'px', borderRadius: '14px', overflow: 'hidden',
        border: '1px solid rgba(255,255,255,0.22)', boxShadow: '0 50px 120px rgba(0,0,0,0.7)', background: '#000', transformOrigin: '30% 50%' });
      // everything in image space (both renders + the lens brackets) lives in the zoomer, so the loupe zooms it all
      zoomer = el('div', 'abs', frame);
      Object.assign(zoomer.style, { left: '0', top: '0', width: FW + 'px', height: FH + 'px', transformOrigin: '0 0' });
      imgB = el('img', 'abs', zoomer); imgA = el('img', 'abs', zoomer);
      for (const im of [imgB, imgA]) Object.assign(im.style, { left: '0', top: '0', width: FW + 'px', height: FH + 'px' });
      imgB.src = 'assets/before_downpour.png'; imgA.src = 'assets/after_downpour.png';
      await Promise.all([imgA.decode(), imgB.decode()]);
      F.sources.after = { img: imgA };
      // slider
      slider = el('div', 'abs', frame);
      Object.assign(slider.style, { left: '-1px', top: '0', width: '2px', height: FH + 'px', background: '#fff', boxShadow: '0 0 18px rgba(255,255,255,0.8)' });
      handle = el('div', 'abs glass', slider);
      Object.assign(handle.style, { left: '-27px', top: (FH / 2 - 28) + 'px', width: '56px', height: '56px', borderRadius: '50%', display: 'flex', alignItems: 'center',
        justifyContent: 'center', fontSize: '20px', color: '#fff', border: '1.5px solid rgba(255,255,255,0.8)' });
      handle.textContent = '‹ ›';
      const pill = (txt, side) => {
        const d = el('div', 'abs label', slider, txt);
        Object.assign(d.style, { top: '22px', fontSize: '13px', color: '#fff', padding: '6px 12px', borderRadius: '5px', background: 'rgba(0,0,0,0.6)', letterSpacing: '0.24em' });
        d.style[side] = '18px';
        return d;
      };
      labA = pill('after', 'right'); labB = pill('before', 'left');
      // lens brackets
      REG.forEach((r, i) => {
        const g = el('div', 'abs', zoomer);
        Object.assign(g.style, { left: (r.x * K) + 'px', top: (r.y * K) + 'px', width: (r.w * K) + 'px', height: (r.h * K) + 'px' });
        const corners = [];
        for (const [h, v] of [['left', 'top'], ['right', 'top'], ['left', 'bottom'], ['right', 'bottom']]) {
          const c = el('div', 'abs', g);
          const st = { width: '22px', height: '22px' };
          st[h] = '0'; st[v] = '0';
          st['border' + h[0].toUpperCase() + h.slice(1)] = '2.5px solid var(--cyan)';
          st['border' + v[0].toUpperCase() + v.slice(1)] = '2.5px solid var(--cyan)';
          Object.assign(c.style, st);
          corners.push({ c, h, v });
        }
        const scan = el('div', 'abs', g);
        Object.assign(scan.style, { left: '4px', right: '4px', top: '0', height: '2px', background: 'var(--cyan)', boxShadow: '0 0 14px 2px rgba(127,227,255,0.8)' });
        const tint = el('div', 'abs', g);
        Object.assign(tint.style, { inset: '0', background: 'rgba(127,227,255,0.07)' });
        const tag = el('div', 'abs mono', g, 'L' + (i + 1) + ' · ' + C.copy.lenses[i]);
        Object.assign(tag.style, { left: '0', bottom: '100%', marginBottom: '8px', fontSize: '13px', color: '#06222b', background: 'var(--cyan)', padding: '3px 8px', borderRadius: '3px', whiteSpace: 'nowrap' });
        lenses.push({ g, corners, scan, tint, tag, t: LENS[i].t });
      });
      // judge stamp
      stampWrap = el('div', 'abs', root);
      Object.assign(stampWrap.style, { left: (FX0 + FW / 2 - 300) + 'px', top: (FY0 + FH / 2 - 190) + 'px', width: '600px', height: '380px', zIndex: '5' });
      stamp = el('div', 'abs glass', stampWrap);
      Object.assign(stamp.style, { inset: '0', borderRadius: '18px', border: '4px solid var(--amber)', background: 'rgba(24,14,4,0.62)', textAlign: 'center',
        boxShadow: '0 0 60px rgba(255,178,74,0.45), inset 0 0 40px rgba(255,178,74,0.15)' });
      const j1 = el('div', 'label', stamp, 'The judge');
      Object.assign(j1.style, { marginTop: '28px', fontSize: '15px', color: 'var(--amber)', letterSpacing: '0.34em' });
      // "6/6": heavy numerals, a light amber slash in the normal width (the condensed one reads as "|")
      const j2 = el('div', '', stamp);
      Object.assign(j2.style, { display: 'flex', justifyContent: 'center', alignItems: 'baseline', marginTop: '8px', lineHeight: '1' });
      const n1 = el('span', 'disp', j2, '6'), sl = el('span', '', j2, '/'), n2 = el('span', 'disp', j2, '6');
      for (const n of [n1, n2]) Object.assign(n.style, { fontSize: '170px', color: '#fff' });
      Object.assign(sl.style, { fontFamily: "'BahnV', 'Bahnschrift', sans-serif", fontVariationSettings: "'wdth' 100, 'wght' 300", fontSize: '130px',
        color: 'var(--amber)', margin: '0 -0.06em', position: 'relative', top: '-0.06em' });
      const j3 = el('div', 'label', stamp, 'scenes better');
      Object.assign(j3.style, { fontSize: '24px', color: '#fff', letterSpacing: '0.34em', marginTop: '4px' });
      const drow = el('div', '', stamp);
      Object.assign(drow.style, { display: 'flex', justifyContent: 'center', gap: '12px', marginTop: '16px' });
      for (let i = 0; i < 6; i++) { const d = el('div', '', drow); Object.assign(d.style, { width: '12px', height: '12px', borderRadius: '50%', border: '1.5px solid var(--amber)' }); dots.push(d); }
      const j4 = el('div', 'mono', stamp, 'judge agent · 6 test scenes · before vs after');
      Object.assign(j4.style, { fontSize: '16px', color: 'rgba(243,245,247,0.72)', marginTop: '16px' });
      this.root = root;
    },
    update(t, F) {
      hdr.update(t, SC.start - 0.1, SC.end);
      const out = E.inExpo(seg(t, SC.end - 0.42, SC.end - 0.02));
      // frame: lands on the cut slightly large and settles, then a slow push so the hold never freezes
      const kin = t - SC.start;
      const fp = E.outExpo(seg(kin, 0, 0.45));
      const push = 0.05 * E.inOutCubic(seg(t, ZOUT1, SC.end));
      pose(frame, { o: 1 - out, x: -60 * out, ry: -4 + 3 * seg(t, SC.start, SC.end), s: (1.12 - 0.12 * fp + push) * (1 + 0.12 * out),
        b: 6 * (1 - fp) + 12 * out });
      // loupe: 2.6x into the drop-optics region until the wipe is done, then back to the whole render
      const zq = E.inOutExpo(seg(t, ZOUT0, ZOUT1));
      const Z = Math.exp(mix(Math.log(ZIN), 0, zq)), u = (Z - 1) / (ZIN - 1);
      const tx = clamp(u * (FW / 2 - Z * FOC.x), FW - Z * FW, 0), ty = clamp(u * (FH / 2 - Z * FOC.y), FH - Z * FH, 0);
      S(zoomer, 'transform', 'translate(' + L.r2(tx) + 'px,' + L.r2(ty) + 'px) scale(' + L.r4(Z) + ')');
      // wipe (1 s, left -> right like its sound): AFTER is revealed behind the slider; the clip is in zoomer space
      const w = E.inOutCubic(seg(t, WIPE, WIPE + 1.0));
      const xl = (w * FW - tx) / Z;
      S(imgA, 'clip-path', 'inset(0 ' + L.r2(clamp((FW - xl) / FW) * 100) + '% 0 0)');
      S(slider, 'transform', 'translateX(' + L.r2(w * FW) + 'px)');
      const sOn = seg(t, WIPE - 0.2, WIPE) * (1 - seg(t, WIPE + 1.0, WIPE + 1.3));
      S(slider, 'opacity', L.r4(sOn));
      S(labA, 'opacity', L.r4(seg(w, 0.04, 0.12)));
      S(labB, 'opacity', L.r4(1 - seg(w, 0.86, 0.95)));
      // lenses
      const lensOut = E.inCubic(seg(t, JUDGE.t - 0.35, JUDGE.t - 0.05));
      lenses.forEach((ln, i) => {
        const k = t - ln.t;
        if (k < 0) { pose(ln.g, { o: 0 }); pose(listItems[i].it, { o: 0.25 }); S(listItems[i].ck, 'color', 'var(--faint)'); T(listItems[i].ck, ''); return; }
        const p = E.outExpo(seg(k, 0, 0.45));
        pose(ln.g, { o: seg(k, 0, 0.08) * (1 - lensOut) });
        const off = 26 * (1 - p);
        ln.corners.forEach((c) => S(c.c, 'transform', 'translate(' + L.r2((c.h === 'left' ? -1 : 1) * off) + 'px,' + L.r2((c.v === 'top' ? -1 : 1) * off) + 'px)'));
        const sp = seg(k, 0.1, 0.75);
        S(ln.scan, 'transform', 'translateY(' + L.r2(sp * (REG[i].h * K - 2)) + 'px)');
        S(ln.scan, 'opacity', L.r4(sp > 0 && sp < 1 ? 1 : 0));
        S(ln.tint, 'opacity', L.r4(0.5 + 0.5 * Math.exp(-k / 0.3)));
        pose(ln.tag, { o: seg(k, 0.1, 0.25), y: 8 * (1 - E.outExpo(seg(k, 0.1, 0.5))) });
        const lp = E.outExpo(seg(k, 0, 0.5));
        pose(listItems[i].it, { o: (0.25 + 0.75 * seg(k, 0, 0.15)) * (1 - out), x: 12 * (1 - lp) });
        T(listItems[i].ck, k > 0.6 ? 'fixed ✓' : 'critiquing…');
        S(listItems[i].ck, 'color', k > 0.6 ? 'var(--cyan)' : 'var(--faint)');
      });
      pose(list, { o: seg(t, LENS[0].t - 0.3, LENS[0].t) * (1 - out) });
      // judge stamp
      const kj = t - (JUDGE.t - 0.05);
      if (kj < 0) pose(stampWrap, { o: 0 });
      else {
        const ss = spring(kj, 26, 0.5);
        pose(stampWrap, { o: seg(kj, 0, 0.05) * (1 - out), s: (2.3 - 1.3 * ss) * (1 + 0.1 * out), r: -5 - 7 * (1 - ss), b: 12 * (1 - E.outExpo(seg(kj, 0, 0.14))) + 10 * out });
      }
      dots.forEach((d, i) => {
        const on = t >= JUDGE.t + 0.18 + i * 0.07;
        S(d, 'background', on ? 'var(--amber)' : 'transparent');
        S(d, 'box-shadow', on ? '0 0 10px var(--amber)' : 'none');
      });
    },
  });
})();
