/* 02  One contract. Nine passes. Match cut in: the eight realism thumbnails land in the eight pipeline
 * slots on the 13.5 downbeat. On each node cue that slot switches to a live view of its pass from the running
 * app and the circuit segment draws in; the CPU sim plugs into the water field, then a light pulse runs the
 * whole chain. Behind it, the actual CONTRACT.md scrolls by.
 * Match cut out (17.5-18.0): the nodes regroup into the previews of the agents that built them
 * (P.GEO.nodeAgent), where the agents scene picks them up on the 18.0 downbeat.
 */
(function () {
  'use strict';
  const { clamp, mix, seg, E, ease, el, S, A, pose, spring, kick } = L;
  const { C, scene, evs, ev } = CUE;
  const SC = scene('contract');
  const NODES = evs('node');
  const PULSE = ev('pulse');

  const INFO = [
    { p: 'P1', prog: 'scene.city', lv: 1 },
    { p: 'P2', prog: 'blur.bokeh', lv: 2 },
    { p: 'P3', prog: 'blur.down/up', lv: 2, filter: 'blur(9px) brightness(1.2) saturate(0.85)' },
    { p: 'P4', prog: 'water.field', lv: 4 },
    { p: 'P5·6', prog: 'fogUpdate + stamp', lv: 3 },
    { p: 'P7', prog: 'glass.composite', lv: 5 },
    { p: 'P8', prog: 'post.bloom', lv: 0, filter: 'contrast(2.2) brightness(0.9) blur(10px) brightness(1.9) saturate(1.3)' },
    { p: 'P9', prog: 'post.final', lv: 0 },
  ];
  const G = P.GEO;
  const NW = G.NW, NH = G.NH, GAPX = G.NGX, X0 = G.NX0;
  const ROWY = G.NROWY;             // thumb tops of the two rows
  const nodePos = G.nodePos;
  const REGROUP = SC.end - 0.5;     // 17.5: nodes fly into the agent previews
  const CONTRACT = [
    '## Render passes (renderer.js owns the order, targets and GL state)',
    '| 1 | Scene      | scene.city       | sceneTex  W/2 x H/2, mipmapped',
    '| 2 | Bokeh      | blur.bokeh       | bokehTex  disc radius 0.032 * bokehSize',
    '| 3 | Fog blur   | blur.down x3, up x2 | fogBlurTex  W/4 x H/4',
    '| 4 | Water field| water.field      | fieldTex  blend ONE, ONE',
    '| 5 | Fog update | water.fogUpdate  | ping-pong fogA/fogB',
    '| 6 | Fog stamps | water.stamp      | blend equation MAX',
    '| 7 | Composite  | glass.composite  | hdrTex  W x H',
    '| 8 | Bloom      | post.bloom*      | W/2 ... W/64 chain',
    '| 9 | Final      | post.final       | default framebuffer',
    '',
    '### What makes it look real (every module serves this list)',
    '1. Background out of focus: bokeh discs, cat\'s-eye toward the corners.',
    '2. Each drop is a tiny lens: sharp, inverted, minified image.',
    '3. Drop edges go dark: total internal reflection, thin bright line.',
    '4. Irregular pinned shapes; sliding drops are teardrops with bead trails.',
    '5. Stick-slip motion: hesitate, lurch, merge, prefer wet paths.',
    '6. Mist: micro-droplets scatter light; trails re-mist with a noisy front.',
    '7. Power-law sizes: many tiny, fewer medium, a few large.',
    '8. Camera: bloom, chromatic aberration, grain, vignette, ACES.',
    '9. Night city: wet reflections, traffic, flicker, lightning.',
    '',
    '## Instance format (sim -> renderer -> water shaders)',
    '[0] x  [1] y  [2] r  [3] stretch  [4] dirX  [5] dirY  [6] seed  [7] grow',
    'Sim space: x in [0, aspect], y in [0, 1], y up. Lengths in screen heights.',
    'Stamp: [0] x0 [1] y0 [2] x1 [3] y1 [4] r [5] strength [6] kind [7] seed',
    '',
    'Uniform binding is by name, generically. u_time u_frame u_dt u_aspect',
    'u_lightning u_res u_contactAngle u_refraction u_ior u_fogAmount u_bloom',
    'No ES modules, no build step, no network, no dependencies.',
    'Every file starts with window.RG = window.RG || {};',
  ];

  let root, hdr, paper, grp, svg, path, pathBase, pathLen = 1, nodes = [], comet, cometTrail, cpu, cpuLine, caption;

  FILM.addScene({
    from: SC.start - 0.5, to: SC.end,                  // gone on the 18.0 frame: the agents own the previews
    build(F) {
      root = el('div', 'scene', F.world);
      // contract text plate
      const persp = el('div', 'abs', root);
      Object.assign(persp.style, { left: '0', top: '0', width: '1920px', height: '1080px', perspective: '1400px', perspectiveOrigin: '70% 40%' });
      paper = el('div', 'abs mono', persp);
      Object.assign(paper.style, { left: '1020px', top: '-40px', width: '1100px', fontSize: '17px', lineHeight: '30px', color: 'rgba(200,225,255,0.075)',
        transformOrigin: '0 50%' });
      paper.textContent = CONTRACT.concat(CONTRACT).join('\n');
      hdr = new P.Header(root, 2, 'One contract. Nine passes.');
      // one continuous circuit through all eight nodes (wraps from row 1 to row 2)
      grp = el('div', 'abs', root);
      Object.assign(grp.style, { left: '0', top: '0', width: '1920px', height: '1080px', transformOrigin: '960px 560px' });
      svg = L.svg('svg', { width: 1920, height: 1080, viewBox: '0 0 1920 1080' }, grp);
      Object.assign(svg.style, { position: 'absolute', left: '0', top: '0', overflow: 'visible' });
      const y1 = ROWY[0] + NH / 2, y2 = ROWY[1] + NH / 2, xr = X0 + 4 * NW + 3 * GAPX, ym = (ROWY[0] + NH + ROWY[1]) / 2 + 18;
      const r = 34;
      const d = ['M', X0 - 90, y1, 'L', xr + 30, y1, 'Q', xr + 30 + r, y1, xr + 30 + r, y1 + r, 'L', xr + 30 + r, ym - r, 'Q', xr + 30 + r, ym, xr + 30, ym,
        'L', X0 - 30, ym, 'Q', X0 - 30 - r, ym, X0 - 30 - r, ym + r, 'L', X0 - 30 - r, y2 - r, 'Q', X0 - 30 - r, y2, X0 - 30, y2, 'L', xr + 90, y2].join(' ');
      pathBase = L.svg('path', { d, fill: 'none', stroke: 'rgba(255,255,255,0.11)', 'stroke-width': 1, 'stroke-dasharray': '2 7' }, svg);
      path = L.svg('path', { d, fill: 'none', stroke: 'rgba(255,255,255,0.62)', 'stroke-width': 1.5 }, svg);
      pathLen = path.getTotalLength();
      A(path, 'stroke-dasharray', pathLen + ' ' + pathLen);
      // path length at each node's left edge and centre (sampled once at build)
      const lenAt = (x, y) => { let best = 0, bd = 1e9; for (let l = 0; l <= pathLen; l += 2) { const q = path.getPointAtLength(l); const dd = Math.hypot(q.x - x, q.y - y); if (dd < bd) { bd = dd; best = l; } } return best; };
      // nodes
      INFO.forEach((inf, i) => {
        const { x, y } = nodePos(i);
        const n = el('div', 'abs', grp);
        Object.assign(n.style, { left: x + 'px', top: y + 'px', width: NW + 'px', height: NH + 'px', transformOrigin: '0 0' });
        const box = el('div', '', n);
        Object.assign(box.style, { position: 'relative', width: NW + 'px', height: NH + 'px', borderRadius: '12px', overflow: 'hidden', background: '#000',
          border: '1px solid rgba(255,255,255,0.24)', boxShadow: '0 24px 60px rgba(0,0,0,0.55)' });
        // the realism thumbnail it inherits at 13.5 (same live crop object as the card it came from)
        const pre = new P.LiveCrop(box, NW - 2, NH - 2, P.shared.realCrops[i]);
        pre.c.style.position = 'absolute'; pre.c.style.left = '0'; pre.c.style.top = '0';
        const crop = new P.LiveCrop(box, NW - 2, NH - 2, { lv: inf.lv, cx: 960, cy: 540, w: 1920 });
        crop.c.style.position = 'absolute'; crop.c.style.left = '0'; crop.c.style.top = '0';
        if (inf.filter) crop.c.style.filter = inf.filter;
        const info = el('div', 'abs', box);
        Object.assign(info.style, { inset: '0' });
        const shade = el('div', 'abs', info);
        Object.assign(shade.style, { left: '0', right: '0', bottom: '0', height: '96px', background: 'linear-gradient(180deg, rgba(0,0,0,0), rgba(0,0,0,0.78))' });
        const tagp = el('div', 'abs mono', info, inf.p);
        Object.assign(tagp.style, { left: '14px', top: '12px', fontSize: '14px', color: '#111', background: 'var(--amber)', padding: '2px 7px', borderRadius: '4px', fontWeight: '600' });
        const lab = el('div', 'abs disp', info, C.copy.passes[i]);
        Object.assign(lab.style, { left: '16px', bottom: '34px', fontSize: '38px', fontVariationSettings: "'wdth' 80, 'wght' 650", letterSpacing: '0' });
        const sub = el('div', 'abs mono', info, inf.prog);
        Object.assign(sub.style, { left: '17px', bottom: '13px', fontSize: '14px', color: 'rgba(243,245,247,0.6)' });
        const glow = el('div', 'abs', box);
        Object.assign(glow.style, { inset: '0', borderRadius: '12px', boxShadow: 'inset 0 0 0 2px var(--amber), inset 0 0 50px rgba(255,178,74,0.55)', opacity: '0' });
        nodes.push({ n, box, pre, crop, info, glow, t: NODES[i].t, tgt: G.prevPos(G.nodeAgent[i]), lIn: lenAt(x - 2, y + NH / 2), lMid: lenAt(x + NW / 2, y + NH / 2), lOut: lenAt(x + NW + 2, y + NH / 2) });
      });
      // CPU sim feeding the water field (row 1, last node)
      const wp = nodePos(3);
      cpu = el('div', 'abs glass', grp);
      Object.assign(cpu.style, { left: (wp.x + NW / 2 - 150) + 'px', top: '214px', width: '300px', height: '52px', borderRadius: '26px',
        display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '12px' });
      cpu.innerHTML = '<span class="label" style="color:var(--cyan);font-size:13px">CPU</span><span class="mono" style="font-size:18px">sim.js</span>' +
        '<span class="mono" style="font-size:14px;color:var(--faint)">drops \u2192 GPU</span>';
      cpuLine = L.svg('line', { x1: wp.x + NW / 2, y1: 266, x2: wp.x + NW / 2, y2: ROWY[0] - 2, stroke: '#7fe3ff', 'stroke-width': 1.5, 'stroke-dasharray': '4 5' }, svg);
      // pulse comet
      cometTrail = el('div', 'abs', grp);
      Object.assign(cometTrail.style, { left: '0', top: '0', width: '360px', height: '4px', marginLeft: '-360px', marginTop: '-2px', borderRadius: '2px',
        background: 'linear-gradient(90deg, rgba(255,178,74,0), rgba(255,210,140,0.95))', boxShadow: '0 0 16px rgba(255,178,74,0.8)', transformOrigin: '100% 50%' });
      comet = el('div', 'abs', grp);
      Object.assign(comet.style, { left: '-20px', top: '-20px', width: '40px', height: '40px', borderRadius: '50%',
        background: 'radial-gradient(circle, #fff 0%, #ffe2b0 22%, rgba(255,178,74,0.6) 48%, rgba(255,178,74,0) 72%)' });
      caption = el('div', 'abs label', root, 'docs/CONTRACT.md \u00b7 module interfaces \u00b7 9 render passes \u00b7 the realism list');
      Object.assign(caption.style, { left: '0', width: '1920px', top: '934px', textAlign: 'center', fontSize: '14px', color: 'rgba(243,245,247,0.5)' });
      this.root = root;
    },
    update(t, F) {
      hdr.update(t, SC.start - 0.1, SC.end);
      const reg = (i) => E.inOutExpo(seg(t, REGROUP + i * 0.03, SC.end - 0.02));
      const out = E.inCubic(seg(t, REGROUP, REGROUP + 0.3));         // circuit chrome clears for the regroup
      const p = seg(t, SC.start - 0.5, SC.end);
      // paper: tilted plate scrolling up
      pose(paper, { o: E.outCubic(seg(t, SC.start - 0.3, SC.start + 0.6)) * (1 - out), ry: -32, rx: 6, y: -240 * p });
      // the circuit turns slowly in depth, but is flat (identity) on both match cuts so the slots line up
      const gp = seg(t, SC.start, SC.end);
      const amt = E.inOutCubic(seg(t, SC.start, SC.start + 0.9)) * (1 - E.inOutExpo(seg(t, REGROUP - 0.15, REGROUP + 0.35)));
      S(grp, 'transform', 'perspective(2600px) rotateY(' + L.r2(amt * (5 - 9 * E.inOutCubic(gp))) + 'deg) rotateX(' + L.r2(amt * (4 - 2 * gp)) + 'deg) scale(' + L.r4(1 - 0.03 * amt) + ')');
      // circuit draws node by node; then the pulse runs the whole chain
      // each segment (previous node's exit -> this node's entry) only exists once its own draw has started
      let drawn = 0;
      nodes.forEach((nd, i) => {
        const a = nd.t - 0.24;
        if (t < a) return;
        const prevOut = i === 0 ? 0 : nodes[i - 1].lOut;
        drawn = Math.max(drawn, mix(prevOut, nd.lIn, E.inOutCubic(seg(t, a, nd.t - 0.02))));
      });
      if (t >= nodes[7].t + 0.05) drawn = Math.max(drawn, mix(nodes[7].lOut, pathLen, E.outCubic(seg(t, nodes[7].t + 0.05, nodes[7].t + 0.4))));
      A(path, 'stroke-dashoffset', L.r2(pathLen - drawn));
      A(path, 'opacity', L.r4(1 - out));
      A(pathBase, 'opacity', L.r4((1 - out) * seg(t, SC.start - 0.2, SC.start + 0.3)));
      const pulseP = E.inOutCubic(seg(t, PULSE.t, PULSE.t + 1.0));
      const cl = pulseP * pathLen;
      const sAg = G.APW / NW;
      nodes.forEach((nd, i) => {
        const on = t >= SC.start;                                    // the slot is filled from the 13.5 downbeat
        const k = t - nd.t;                                          // this pass goes live on its cue
        const live = k >= 0;
        const inPulse = t >= PULSE.t && t < PULSE.t + 1.1;
        const lit = inPulse ? clamp(Math.exp(-Math.pow((cl - nd.lMid) / 180, 2)) * 1.2) : 0;
        const done = t >= PULSE.t + 1.0 ? kick(t - (PULSE.t + 1.0), 0.02, 0.35) * (i === 7 ? 1.6 : 0.5) : 0;
        const r = reg(i);
        // a small punch when the pass goes live, then the pulse glow; scale is about the node centre
        const s = (1 + 0.07 * kick(k, 0.02, 0.12) + 0.04 * lit + 0.04 * done) * mix(1, sAg, r);
        const p0 = nodePos(i);
        const cxo = (1 - s) * NW / 2 * (1 - r), cyo = (1 - s) * NH / 2 * (1 - r);
        pose(nd.n, { o: on ? 1 : 0, x: cxo + (nd.tgt.x - p0.x) * r, y: cyo + (nd.tgt.y - p0.y) * r, s });
        // pass view develops over the realism thumbnail (left -> right wipe, 0.18 s)
        const wv = live ? E.outCubic(seg(k, 0, 0.18)) : 0;
        S(nd.crop.c, 'clip-path', 'inset(0 ' + L.r2((1 - wv) * 100) + '% 0 0)');
        S(nd.crop.c, 'visibility', wv > 0 ? 'visible' : 'hidden');
        S(nd.pre.c, 'visibility', wv < 1 ? 'visible' : 'hidden');
        pose(nd.info, { o: (live ? seg(k, 0.04, 0.16) : 0) * (1 - seg(r, 0, 0.4)), x: live ? -10 * (1 - E.outExpo(seg(k, 0.04, 0.4))) : 0 });
        S(nd.glow, 'opacity', L.r4(clamp(lit + done + 0.9 * (live ? Math.exp(-k / 0.2) : 0)) * (1 - r)));
        S(nd.box, 'border-radius', L.r2(mix(12, 9 / sAg, r)) + 'px');
        if (on && wv < 1) nd.pre.request(F);
        if (live) nd.crop.request(F);
      });
      // cpu pill with the water field node
      const kc = t - (NODES[3].t + 0.08);
      const cp = spring(kc, 16, 0.65);
      pose(cpu, { o: kc < 0 ? 0 : seg(kc, 0, 0.12) * (1 - out), y: -30 * (1 - cp), s: 0.8 + 0.2 * cp });
      A(cpuLine, 'opacity', L.r4(seg(kc, 0.1, 0.3) * (1 - out)));
      A(cpuLine, 'stroke-dashoffset', L.r2(-t * 30));
      // comet
      const con = t >= PULSE.t && t < PULSE.t + 1.05;
      const pt = path.getPointAtLength(cl);
      const pt2 = path.getPointAtLength(Math.max(0, cl - 6));
      const ang = Math.atan2(pt.y - pt2.y, pt.x - pt2.x) * 180 / Math.PI;
      const speed = (E.inOutCubic(seg(t + 0.016, PULSE.t, PULSE.t + 1.0)) - pulseP) * pathLen;  // px per 1/60 s
      pose(comet, { o: con ? 1 : 0, x: pt.x, y: pt.y, s: 0.8 + Math.min(speed, 60) * 0.006 });
      S(cometTrail, 'transform', 'translate(' + L.r2(pt.x) + 'px,' + L.r2(pt.y) + 'px) rotate(' + L.r2(ang) + 'deg) scaleX(' + L.r4(clamp(0.05 + speed / 60, 0.05, 1.3)) + ')');
      S(cometTrail, 'opacity', con ? '0.95' : '0');
      pose(caption, { o: E.outCubic(seg(t, SC.start + 0.3, SC.start + 0.9)) * (1 - out), x: 20 * (1 - E.outExpo(seg(t, SC.start + 0.3, SC.start + 1.1))) });
      S(paper, 'visibility', out >= 1 ? 'hidden' : 'visible');
    },
  });
})();
