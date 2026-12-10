/* 03  Six agents, in parallel. Match cut in: the pipeline nodes have regrouped into the previews of the
 * agents that built them; on each cardIn cue that agent's glass card unfolds around its preview. Progress
 * bars race (the card pulses every 500 lines), then REVIEWED stamps slam on the cues.
 * Match cut out (22.5-23.0): the Optics preview (a live drop) grows into the full-frame GLASS sheet that the
 * exploded stack starts from on the 23.0 downbeat.
 */
(function () {
  'use strict';
  const { clamp, mix, seg, E, ease, el, S, A, T, pose, spring, kick } = L;
  const { C, scene, evs } = CUE;
  const SC = scene('agents');
  const IN = evs('cardIn'), STAMP = evs('stamp').filter((s) => !s.text);
  const G = P.GEO;
  const CW = G.ACW, CHT = G.ACH, PW = G.APW, PH = G.APH;
  const EXP0 = SC.end - 0.5;                       // 22.5: the Optics preview starts growing into the GLASS sheet
  const OPTICS = 2;
  // which agents inherit a pipeline node at 18.0 (the others pop their preview with their card)
  const HAS_NODE = [0, 1, 2, 3, 4, 5].map((j) => G.nodeAgent.includes(j));
  const STAMP_ROT = [-11, -6, -9, -4, -12, -7];

  // lines per module: non-blank lines of each agent's files, scaled to the ~13,400 total
  const AG = [
    { files: 'sim.js · test-sim.js', loc: 2270, kind: 'sim', crop: { cx: 760, cy: 470, w: 760 } },
    { files: 'scene.js · blur.js', loc: 1588, kind: 'crop', lv: 2, crop: { cx: 960, cy: 600, w: 1500 } },
    { files: 'water.js · glass.js', loc: 1451, kind: 'drop', lv: 0, crop: { cx: 960, cy: 540, w: 230 } },
    { files: 'renderer.js · gl.js · main.js', loc: 2920, kind: 'mosaic' },
    { files: 'ui.js · audio.js · style.css', loc: 2659, kind: 'ui' },
    { files: 'rain_on_glass.glsl', loc: 2512, kind: 'code' },
  ];
  const GLSL = [
    '// each drop is a lens: refract, eta = IOR',
    'vec3 n = normalize(vec3(-grad, 1.0));',
    'vec3 Tr = refract(vec3(0.0, 0.0, 1.0), -n, IOR);',
    'float kq = 1.0 - IOR * IOR * (1.0 - n.z * n.z);',
    '// equidistant fisheye: offset grows',
    '// with the bend angle, not its tangent',
    'float st = length(Tr.xy);',
    'vec2 dev = st > 1e-6',
    '    ? Tr.xy * (atan(st, max(Tr.z, 1e-4)) / st)',
    '    : vec2(0.0);',
    'vec2 look = p + dev * REFRACT_DIST;',
    'float fw = max(length(dFdx(look)),',
    '               length(dFdy(look)));',
    'bool needSharp = cov > 0.0 && kq > 0.0;',
    'for (int pass = gZero; pass < 2; pass++) {',
    '    gSharp = float(pass);',
    '    vec3 c = city(look + film);',
    '    img += c * bokehWeight(pass);',
    '}',
    'float mist = FOG * (0.62 + 0.5 * mistN);',
    'mist *= 0.88 + 0.24 * noise12(p * 700.0);',
    'vec3 col = mix(bg, img, cov) * (1.0 - tir);',
  ];

  let root, hdr, cards = [], expander, exCtx;

  function codeHTML(line) {
    const esc = line.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    if (esc.trim().startsWith('//')) return '<span style="color:rgba(160,175,190,0.6)">' + esc + '</span>';
    return esc
      .replace(/\b(vec2|vec3|float|bool|int|for)\b/g, '<span style="color:#ffb24a">$1</span>')
      .replace(/\b(normalize|refract|length|atan|max|dFdx|dFdy|mix|noise12|city)\b/g, '<span style="color:#7fe3ff">$1</span>')
      .replace(/\b(\d+\.\d+|\d+e-\d+)\b/g, '<span style="color:#c6a7ff">$1</span>');
  }

  // monotonic "racing" progress: a few bursts with pauses between them
  function racing(u, i) {
    if (u <= 0) return 0;
    if (u >= 1) return 1;
    let s = 0, tot = 0;
    for (let k = 0; k < 4; k++) {
      const c = (k + 0.25 + 0.5 * L.hash(i * 17 + k)) / 4, w = 0.05 + 0.05 * L.hash(i * 5 + k * 3), a = 0.6 + L.hash(i * 9 + k);
      const f = (x) => 1 / (1 + Math.exp(-(x - c) / w));
      s += a * (f(u) - f(0)); tot += a * (f(1) - f(0));
    }
    return clamp(s / tot);
  }

  // time (s) since the line counter last crossed a multiple of 500 (a pure function of t: sampled backwards)
  function sinceCross(t, c, i) {
    const lines = (tt) => c.a.loc * racing(seg(tt, c.t + 0.25, c.st - 0.12), i);
    const n0 = Math.floor(lines(t) / 500);
    if (n0 < 1) return 1e9;
    for (let k = 1; k <= 24; k++) if (Math.floor(lines(t - k / 60) / 500) < n0) return (k - 1) / 60;
    return 1e9;
  }

  FILM.addScene({
    from: SC.start - 0.5, to: SC.end,                  // gone on the 23.0 frame: the stack owns the GLASS sheet
    build(F) {
      root = el('div', 'scene', F.world);
      hdr = new P.Header(root, 3, 'Six agents, in parallel');
      C.copy.agents.forEach((name, i) => {
        const a = AG[i];
        const { x, y } = G.cardPos(i);
        const pp = G.prevPos(i);
        const card = el('div', 'abs glass', root);
        // the card unfolds out of its preview: scale about the preview centre (card-local px)
        Object.assign(card.style, { left: x + 'px', top: y + 'px', width: CW + 'px', height: CHT + 'px', borderRadius: '18px', zIndex: '1',
          transformOrigin: (pp.x - x + PW / 2) + 'px ' + (pp.y - y + PH / 2) + 'px' });
        const body = el('div', 'abs', card);
        Object.assign(body.style, { inset: '0' });
        const idx = el('div', 'abs mono', body, 'AGENT ' + String(i + 1).padStart(2, '0'));
        Object.assign(idx.style, { left: '26px', top: '24px', fontSize: '13px', letterSpacing: '0.18em', color: 'var(--amber)' });
        const nm = el('div', 'abs disp', body, name);
        Object.assign(nm.style, { left: '24px', top: '50px', fontSize: '50px', fontVariationSettings: "'wdth' 78, 'wght' 650", letterSpacing: '0' });
        const fl = el('div', 'abs mono', body, a.files);
        Object.assign(fl.style, { left: '26px', top: '112px', fontSize: '13px', color: 'var(--faint)', width: '250px', whiteSpace: 'normal', lineHeight: '19px' });
        // preview: its own element on top of the card (it exists before the card does)
        const pv = el('div', 'abs', root);
        Object.assign(pv.style, { left: pp.x + 'px', top: pp.y + 'px', width: PW + 'px', height: PH + 'px', borderRadius: '9px', overflow: 'hidden', background: '#05070a',
          border: '1px solid rgba(255,255,255,0.14)', zIndex: '2', transformOrigin: '50% 50%' });
        const c = { card, body, a, pv, pp, x, y, t: IN[i].t, st: STAMP[i].t };
        if (a.kind === 'crop' || a.kind === 'drop') {
          c.crop = new P.LiveCrop(pv, PW, PH, Object.assign({ lv: a.lv }, a.crop));
          if (a.kind === 'drop') {
            F.RAINS.hero.at(HAS_NODE[i] ? SC.start - 0.6 : IN[i].t - 0.1, (R) => {
              const d = P.pickDrop(R, [300, 160, 1620, 900]);
              c.crop.crop.cx = d.x; c.crop.crop.cy = d.y; c.crop.crop.w = Math.max(200, d.r * 5.5);
            });
          }
        } else if (a.kind === 'sim') {
          // the simulation itself: every drop as a particle (sliding ones cyan, with a short trail)
          const cv = el('canvas', '', pv); cv.width = PW * 2; cv.height = PH * 2;
          Object.assign(cv.style, { width: PW + 'px', height: PH + 'px', display: 'block' });
          c.sim = cv.getContext('2d');
          const lab = el('div', 'abs mono', pv, 'drops · live');
          Object.assign(lab.style, { left: '8px', bottom: '6px', fontSize: '11px', color: '#fff', background: 'rgba(0,0,0,0.55)', padding: '1px 6px', borderRadius: '3px' });
        } else if (a.kind === 'mosaic') {
          const cv = el('canvas', '', pv); cv.width = PW; cv.height = PH; c.mos = cv.getContext('2d');
          const lab = el('div', 'abs mono', pv, '9 passes');
          Object.assign(lab.style, { left: '8px', bottom: '6px', fontSize: '11px', color: '#fff', background: 'rgba(0,0,0,0.55)', padding: '1px 6px', borderRadius: '3px' });
        } else if (a.kind === 'ui') {
          c.sliders = [];
          ['Rain', 'Drop size', 'Fog', 'Bloom'].forEach((lb, k) => {
            const row = el('div', 'abs', pv);
            Object.assign(row.style, { left: '12px', top: (12 + k * 19) + 'px', width: '124px', height: '14px' });
            const l = el('div', 'abs mono', row, lb); Object.assign(l.style, { left: '0', top: '0', fontSize: '10px', color: 'rgba(243,245,247,0.6)' });
            const tr = el('div', 'abs', row); Object.assign(tr.style, { left: '58px', top: '7px', width: '64px', height: '2px', background: 'rgba(255,255,255,0.18)' });
            const fill = el('div', 'abs', tr); Object.assign(fill.style, { left: '0', top: '0', height: '2px', width: '64px', background: 'var(--amber)', transformOrigin: '0 50%' });
            const knob = el('div', 'abs', tr); Object.assign(knob.style, { left: '-4px', top: '-3px', width: '8px', height: '8px', borderRadius: '50%', background: '#fff' });
            c.sliders.push({ fill, knob, k });
          });
          c.bars = [];
          for (let k = 0; k < 24; k++) {
            const b = el('div', 'abs', pv);
            Object.assign(b.style, { left: (12 + k * 8) + 'px', bottom: '10px', width: '4px', height: '30px', background: 'var(--cyan)', transformOrigin: '50% 100%', borderRadius: '2px' });
            c.bars.push(b);
          }
        } else if (a.kind === 'code') {
          const code = el('div', 'abs mono', pv);
          Object.assign(code.style, { left: '10px', top: '0', fontSize: '9.5px', lineHeight: '14px', color: 'rgba(243,245,247,0.85)' });
          code.innerHTML = GLSL.concat(GLSL).map(codeHTML).join('\n');
          c.code = code;
        }
        // progress
        const bar = el('div', 'abs', body);
        Object.assign(bar.style, { left: '26px', right: '26px', top: '196px', height: '4px', borderRadius: '2px', background: 'rgba(255,255,255,0.10)', overflow: 'hidden' });
        const fill = el('div', 'abs', bar);
        Object.assign(fill.style, { left: '0', top: '0', width: '100%', height: '4px', background: 'linear-gradient(90deg, #ff8f3a, #ffb24a 60%, #fff3d6)', transformOrigin: '0 50%' });
        const loc = el('div', 'abs', body);
        Object.assign(loc.style, { left: '26px', top: '218px', display: 'flex', alignItems: 'baseline', gap: '10px' });
        const num = el('span', 'disp', loc, '0');
        Object.assign(num.style, { fontSize: '40px', fontVariationSettings: "'wdth' 80, 'wght' 600", fontFeatureSettings: "'tnum'", letterSpacing: '0' });
        const ll = el('span', 'label', loc, 'lines');
        Object.assign(ll.style, { fontSize: '13px', textTransform: 'none', letterSpacing: '0.12em' });
        const pct = el('div', 'abs mono', body, '0%');
        Object.assign(pct.style, { right: '26px', top: '232px', fontSize: '15px', color: 'var(--dim)' });
        // stamp: smaller than the line count, each one set at its own angle, with a drawn (SVG) check
        const stamp = el('div', 'abs disp', card);
        const dx = Math.round((L.hash(i * 3.7) - 0.5) * 12), dy = Math.round((L.hash(i * 5.3 + 1) - 0.5) * 12);
        Object.assign(stamp.style, { right: (26 + dx) + 'px', top: (222 + dy) + 'px', fontSize: '26px', letterSpacing: '0.10em', fontVariationSettings: "'wdth' 75, 'wght' 700",
          color: 'var(--cyan)', border: '2.5px solid var(--cyan)', borderRadius: '6px', padding: '5px 10px 2px 13px', transformOrigin: '50% 50%',
          background: 'rgba(8,30,40,0.55)', boxShadow: '0 0 22px rgba(127,227,255,0.3), inset 0 0 14px rgba(127,227,255,0.15)', display: 'flex', alignItems: 'center', gap: '8px', zIndex: '3' });
        el('span', '', stamp, 'REVIEWED');
        const ck = L.svg('svg', { width: 22, height: 22, viewBox: '0 0 22 22' }, stamp);
        ck.style.marginTop = '-3px';
        const ckp = L.svg('path', { d: 'M3 11.5 L9 17 L19.5 4.5', fill: 'none', stroke: '#7fe3ff', 'stroke-width': 3.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, ck);
        const ckLen = 25;
        A(ckp, 'stroke-dasharray', ckLen + ' ' + ckLen);
        const ring = el('div', 'abs', card);
        Object.assign(ring.style, { left: '-1px', top: '-1px', right: '-1px', bottom: '-1px', borderRadius: '18px', border: '2px solid var(--cyan)', opacity: '0' });
        Object.assign(c, { fill, num, pct, stamp, ckp, ckLen, ring });
        cards.push(c);
      });
      // the Optics preview, grown to the full-frame GLASS sheet (full resolution, CSS-scaled down while small)
      expander = el('canvas', 'abs', root);
      expander.width = 1920; expander.height = 1080;
      Object.assign(expander.style, { left: '0', top: '0', width: '1920px', height: '1080px', transformOrigin: '0 0', zIndex: '6', overflow: 'hidden' });
      exCtx = expander.getContext('2d');
      this.root = root;
    },
    update(t, F) {
      hdr.update(t, SC.start - 0.1, EXP0 + 0.35);
      const exP = E.inOutExpo(seg(t, EXP0, SC.end - 1 / 60));        // 22.5 -> 22.983: preview -> full frame
      cards.forEach((c, i) => {
        const k = t - c.t;
        // exit (everything but the Optics preview): falls back and dissolves under the growing GLASS sheet
        const o = E.inCubic(seg(t, EXP0 + 0.02 * i, SC.end - 0.08));
        // card unfold out of the preview on its cue
        const sp = spring(k, 15, 0.78);
        const ks = t - c.st;
        const jolt = ks >= 0 ? Math.exp(-ks / 0.09) : 0;
        // racing counter pulse: +3 % each time the counter passes another 500 lines
        const pc = sinceCross(t, c, i);
        const pulse = pc < 1 ? 0.03 * Math.exp(-pc / 0.07) : 0;
        if (k < 0) pose(c.card, { o: 0 });
        else {
          const fx = mix(PW / CW, 1, sp), fy = mix(PH / CHT, 1, sp), q = (1 + pulse + 0.03 * jolt) * (1 - 0.08 * o);
          pose(c.card, { o: seg(k, 0, 0.06) * (1 - o), sx: fx * q, sy: fy * q,
            x: 4 * jolt * L.noise(ks * 60), y: 3 * jolt * L.noise(ks * 60 + 9) + 30 * o, b: 10 * o });
          pose(c.body, { o: seg(k, 0.08, 0.22), y: 10 * (1 - E.outExpo(seg(k, 0.08, 0.5))) });
        }
        // preview: inherited from the pipeline at 18.0, or pops in with its card
        const pvOn = HAS_NODE[i] ? t >= SC.start : k >= -0.02;
        const pvS = HAS_NODE[i] ? 1 : 0.6 + 0.4 * spring(k + 0.02, 18, 0.7);
        const isOpt = i === OPTICS;
        pose(c.pv, { o: pvOn ? (isOpt ? (t < EXP0 ? 1 : 0) : 1 - o) : 0, s: pvS * (1 + pulse) * (1 - 0.08 * o), y: 30 * o, b: 10 * o });
        // progress: from the unfold to just before the stamp
        const p = racing(seg(t, c.t + 0.25, c.st - 0.12), i);
        S(c.fill, 'transform', 'scaleX(' + L.r4(p) + ')');
        T(c.num, L.fmt(c.a.loc * p));
        T(c.pct, p >= 1 ? 'done' : Math.floor(p * 100) + '%');
        S(c.pct, 'color', p >= 1 ? 'var(--cyan)' : 'var(--dim)');
        pose(c.pct, { o: 1 - seg(t, c.st - 0.08, c.st - 0.02) });      // the stamp takes its place
        // stamp: lands on its cue at its own angle; the check draws itself just after; older stamps step back
        if (ks < -0.04 || k < 0) pose(c.stamp, { o: 0 });
        else {
          const kk = ks + 0.04;
          const ss = spring(kk, 30, 0.55);
          const next = cards.find((d) => d.st > c.st && t >= d.st);
          const dim = next ? mix(1, 0.55, E.outCubic(seg(t, next.st, next.st + 0.15))) : 1;
          pose(c.stamp, { o: seg(kk, 0, 0.04) * dim * (1 - o), s: 2.2 - 1.2 * ss, r: STAMP_ROT[i] - 5 * (1 - ss), b: 8 * (1 - E.outExpo(seg(kk, 0, 0.1))) });
          A(c.ckp, 'stroke-dashoffset', L.r2(c.ckLen * (1 - E.outCubic(seg(ks, 0.03, 0.13)))));
        }
        pose(c.ring, { o: ks >= 0 ? 0.9 * Math.exp(-ks / 0.3) * (1 - o) : 0, s: 1 + 0.06 * E.outExpo(seg(ks, 0, 0.5)) });
        // previews
        if (pvOn) {
          if (c.crop && !(isOpt && t >= EXP0)) c.crop.request(F);
          if (c.mos) {
            const q = [[1, 0, 0], [2, 1, 0], [4, 0, 1], [0, 1, 1]];
            for (const [lv, qx, qy] of q) F.view('hero', lv, (cv) => c.mos.drawImage(cv, qx * PW / 2, qy * PH / 2, PW / 2, PH / 2));
          }
          if (c.sim) drawSim(c, F);
          if (c.sliders) {
            c.sliders.forEach((s) => {
              const v = 0.35 + 0.4 * (0.5 + 0.5 * Math.sin(t * (1.3 + s.k * 0.37) + s.k * 2.1));
              S(s.fill, 'transform', 'scaleX(' + L.r4(v) + ')');
              S(s.knob, 'transform', 'translateX(' + L.r2(v * 64) + 'px)');
            });
            c.bars.forEach((b, k2) => S(b, 'transform', 'scaleY(' + L.r4(0.15 + 0.85 * Math.abs(L.noise(t * 9 + k2 * 0.7)) * (0.6 + 0.4 * Math.sin(k2 * 0.5 + t * 3) ** 2)) + ')'));
          }
          if (c.code) S(c.code, 'transform', 'translateY(' + L.r2(-((t - c.t + 1) * 38) % (GLSL.length * 14)) + 'px)');
        }
      });
      // ---- match cut out: the Optics preview grows into the full-frame GLASS sheet (its live crop opens up from
      // the magnified drop to the whole window at the same time)
      const oc = cards[OPTICS];
      if (t >= EXP0) {
        const cr = oc.crop.crop;
        // the centre glides to the frame centre while the size grows exponentially (reads as one push-in)
        const w = Math.exp(mix(Math.log(PW), Math.log(1920), exP)), h = w * 1080 / 1920;
        const x = mix(oc.pp.x + PW / 2, 960, exP) - w / 2, y = mix(oc.pp.y + PH / 2, 540, exP) - h / 2;
        pose(expander, { o: 1, x, y, s: w / 1920 });
        S(expander, 'border-radius', L.r2(mix(9, 0, exP) * 1920 / w) + 'px');
        const sw = Math.exp(mix(Math.log(cr.w), Math.log(1920), exP)), sh = sw * 1080 / 1920;
        const cx = mix(cr.cx, 960, exP), cy = mix(cr.cy, 540, exP);
        F.view('hero', 0, (cv) => {
          const k = cv.width / 1920;
          const sx = clamp(cx - sw / 2, 0, 1920 - sw), sy = clamp(cy - sh / 2, 0, 1080 - sh);
          exCtx.drawImage(cv, sx * k, sy * k, sw * k, sh * k, 0, 0, 1920, 1080);
        });
      } else pose(expander, { o: 0 });
    },
  });

  function drawSim(c, F) {
    const R = F.RAINS.hero.R;
    if (!R) return;
    const ctx = c.sim, W = PW * 2, H = PH * 2, cr = c.a.crop;
    const k = 1;                                   // P.drops is already in film px
    const sw = cr.w, sh = sw * PH / PW, x0 = cr.cx - sw / 2, y0 = cr.cy - sh / 2, sc = W / sw;
    ctx.fillStyle = '#05070a';
    ctx.fillRect(0, 0, W, H);
    for (const d of P.drops(R)) {
      const x = (d.x / k - x0) * sc, y = (d.y / k - y0) * sc, r = Math.max(1.2, d.r / k * sc * 0.9);
      if (x < -r || y < -r || x > W + r || y > H + r) continue;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      if (d.moving) {
        ctx.fillStyle = 'rgba(127,227,255,0.9)'; ctx.fill();
        ctx.strokeStyle = 'rgba(127,227,255,0.35)'; ctx.lineWidth = r * 0.9;
        ctx.beginPath(); ctx.moveTo(x, y - r); ctx.lineTo(x, y - r * 4.5); ctx.stroke();
      } else {
        ctx.fillStyle = 'rgba(243,245,247,0.16)'; ctx.fill();
        ctx.strokeStyle = 'rgba(243,245,247,0.75)'; ctx.lineWidth = 1.2; ctx.stroke();
      }
    }
  }
})();
