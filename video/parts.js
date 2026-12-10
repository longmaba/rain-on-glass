/* Shared film parts: step header, live crops of the app's layer views, drop picking. */
(function (root) {
  'use strict';
  const { clamp, mix, seg, E, ease, el, S, pose } = L;
  const P = {};

  /**
   * Step header: the step number is part of the headline (amber, light condensed, same size as the title,
   * 24 px to its left) and rises out of its mask with the words. No ghost numeral, no "of 05" chrome.
   */
  P.Header = function (parent, n, title, opts = {}) {
    const h = el('div', 'hdr', parent);
    if (opts.left !== undefined) h.style.left = opts.left + 'px';
    if (opts.top !== undefined) h.style.top = opts.top + 'px';
    const tt = el('div', 'hdr-title disp', h);
    tt.style.marginTop = '40px';                 // same baseline as the old two-row header
    if (opts.size) tt.style.fontSize = opts.size + 'px';
    const nm = el('span', 'wmask', tt);
    this.num = el('span', 'w disp-light', nm, String(n).padStart(2, '0'));
    Object.assign(this.num.style, { color: 'var(--amber)', marginRight: '24px' });
    const body = el('span', '', tt);
    if (opts.width) { tt.style.whiteSpace = 'normal'; body.style.display = 'inline-block'; body.style.width = opts.width + 'px'; body.style.verticalAlign = 'top'; }
    this.words = L.splitWords(body, title);
    this.title = tt;
    this.el = h;
  };
  P.Header.prototype.update = function (t, tIn, tOut) {
    const kin = t - tIn;
    const out = (k) => E.inExpo(seg(t, tOut - 0.42 + k, tOut - 0.08 + k));
    const all = [this.num].concat(this.words);
    all.forEach((w, i) => {
      const k = kin - 0.02 - i * 0.06;
      const p = E.outExpo(seg(k, 0, 0.8));
      const o = out(i * 0.025);
      pose(w, { o: seg(k, 0, 0.1) * (1 - o * 0.6), y: 110 * (1 - p) - 110 * o, b: 7 * (1 - E.outExpo(seg(k, 0, 0.35))) + 4 * o });
    });
  };

  /**
   * LiveCrop: a canvas showing a rectangle of one of the hero's layer views, refreshed every frame.
   * crop = { lv, cx, cy, w } in app pixels (1920x1080); the height follows the canvas aspect.
   */
  P.LiveCrop = function (parent, w, h, crop, cls) {
    const c = el('canvas', cls || '', parent);
    c.width = Math.round(w * (crop.res || 1)); c.height = Math.round(h * (crop.res || 1));
    c.style.width = w + 'px'; c.style.height = h + 'px';
    c.style.display = 'block';
    this.c = c; this.ctx = c.getContext('2d'); this.crop = crop; this.w = w; this.h = h;
    this.zoom = 1;
  };
  P.LiveCrop.prototype.request = function (F, rainKey) {
    const cr = this.crop;
    F.view(rainKey || 'hero', cr.lv, (cv) => {
      const sw = cr.w / this.zoom, sh = sw * this.h / this.w;
      const ctx = this.ctx;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      // crops are in film px (1920 x 1080); the app canvas may run at a higher resolution
      const k = cv.width / 1920;
      const x = clamp(cr.cx - sw / 2, 0, 1920 - sw), y = clamp(cr.cy - sh / 2, 0, 1080 - sh);
      ctx.drawImage(cv, x * k, y * k, sw * k, sh * k, 0, 0, this.c.width, this.c.height);
      if (cr.post) cr.post(ctx, this.c.width, this.c.height);
    });
  };

  /** Drop list in film pixels (1920 x 1080, y down) from a RAIN instance: [{x, y, r, moving}]. */
  P.drops = function (R) {
    const d = R.sim.getDropInstances();
    const aspect = R.renderer.width / R.renderer.height;
    const W = 1920, H = 1080;
    const out = [];
    for (let i = 0; i < d.count; i++) {
      const k = i * 8;
      out.push({ x: d.data[k] / aspect * W, y: (1 - d.data[k + 1]) * H, r: d.data[k + 2] * H, moving: d.data[k + 3] > 1.0001 });
    }
    return out;
  };
  /** Pick the biggest still drop inside a box (app px), not too close to `avoid` points. */
  P.pickDrop = function (R, box, avoid = [], moving = false) {
    const ds = P.drops(R).filter((d) => d.moving === moving && d.x > box[0] && d.x < box[2] && d.y > box[1] && d.y < box[3]
      && avoid.every((a) => Math.hypot(a.x - d.x, a.y - d.y) > 160));
    ds.sort((a, b) => b.r - a.r);
    return ds[0] || { x: (box[0] + box[2]) / 2, y: (box[1] + box[3]) / 2, r: 20 };
  };

  /**
   * Shared geometry for the match cuts 13.5 (realism chips -> pipeline nodes) and 18.0 (pipeline nodes ->
   * agent previews), so the outgoing scene can land its objects exactly where the incoming one has them.
   */
  const NW = 372, NH = 209, NGX = 56, NX0 = (1920 - (NW * 4 + NGX * 3)) / 2, NROWY = [318, 664];
  const ACW = 520, ACH = 286, AGX = 36, AGY = 30, AX0 = (1920 - (ACW * 3 + AGX * 2)) / 2, AY0 = 330, APW = 214, APH = 120;
  P.GEO = {
    NW, NH, NGX, NX0, NROWY,
    nodePos: (i) => ({ x: NX0 + (i % 4) * (NW + NGX), y: NROWY[Math.floor(i / 4)] }),
    ACW, ACH, AGX, AGY, AX0, AY0, APW, APH,
    cardPos: (j) => ({ x: AX0 + (j % 3) * (ACW + AGX), y: AY0 + Math.floor(j / 3) * (ACH + AGY) }),
    // the agent preview sits at the card's top-right corner (22 px inset)
    prevPos: (j) => { const c = P.GEO.cardPos(j); return { x: c.x + ACW - 22 - APW, y: c.y + 22 }; },
    // pipeline node -> the agent that owns it (Bloom + Final -> Renderer, City / Bokeh / Fog blur -> City + Bokeh,
    // Water field + Mist -> Simulation, Composite -> Optics; UI + Audio and Shadertoy have no pass)
    nodeAgent: [1, 1, 1, 0, 0, 2, 3, 3],
  };
  P.shared = {};

  root.P = P;
})(window);
