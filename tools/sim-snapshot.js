#!/usr/bin/env node
/* Sim snapshot: rasterize RG.Sim state to PNG (no dependencies; PNG via node:zlib).
 *
 *   node tools/sim-snapshot.js [--seed 1] [--preset "Downpour"] [--times 5,15,30]
 *                              [--size 1280x720] [--out out/sim] [--zoom 3] [--set key=value ...]
 *                              [--wipe t,x0,y0,x1,y1,r[,frames]] [--lens]   (--lens: extra rough photographic preview)
 *
 * Output: <out>/snap_<t>.png (full frame) and <out>/snap_<t>_zoom.png (centre crop, magnified).
 * White = water (drops as teardrop ellipses using stretch/dir, droplets as discs), dark gray =
 * fog cleared by stamps (fades with age so the most recent paths are brightest), blue tint = finger
 * wipes (--wipe t,x0,y0,x1,y1,r[,frames] drags a finger over `frames` per-frame segments, default
 * 24 = 0.4 s; use ~100+ frames to reproduce main.js's short pointer-move segments).
 * Anti-aliased coverage rasterization so sub-pixel droplets still show up.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const a = { seed: 1, preset: '', times: [5, 15, 30], size: [1280, 720], out: 'out/sim', zoom: 3, set: {}, heightPx: 1080, prefix: 'snap', wipes: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === '--seed') { a.seed = +v; i++; }
    else if (k === '--preset') { a.preset = v; i++; }
    else if (k === '--times') { a.times = v.split(',').map(Number); i++; }
    else if (k === '--size') { a.size = v.split('x').map(Number); i++; }
    else if (k === '--out') { a.out = v; i++; }
    else if (k === '--zoom') { a.zoom = +v; i++; }
    else if (k === '--heightPx') { a.heightPx = +v; i++; }
    else if (k === '--prefix') { a.prefix = v; i++; }
    else if (k === '--lens') { a.lens = true; }
    else if (k === '--set') { const [kk, vv] = v.split('='); a.set[kk] = +vv; i++; }
    // --wipe t,x0,y0,x1,y1,r[,frames] : finger drag from (x0,y0) to (x1,y1) starting at time t, in
    // `frames` per-frame segments (default 24 = 0.4 s)
    else if (k === '--wipe') { a.wipes.push(v.split(',').map(Number)); i++; }
  }
  return a;
}

function loadRG() {
  const ctx = { console, Math };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of ['js/params.js', 'js/sim.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), ctx, { filename: f });
  }
  return ctx.RG;
}

// ---------------- PNG ----------------
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function writePNG(file, w, h, rgb) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w * 3; x++) raw[y * (w * 3 + 1) + 1 + x] = rgb[y * w * 3 + x];
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0)),
  ]);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, png);
}

// ---------------- raster ----------------
class Canvas {
  constructor(w, h, view) {
    this.w = w; this.h = h;
    this.view = view; // { x0, y0, scale } maps sim -> px: px = (x - x0) * scale, py = (y0 - y) * scale
    this.water = new Float32Array(w * h);   // coverage 0..1
    this.height = new Float32Array(w * h);  // water height (px), max of spherical caps (lens preview)
    this.clearT = new Float32Array(w * h).fill(-1e9);
    this.wipeT = new Float32Array(w * h).fill(-1e9);
  }
  toPx(x, y) { const v = this.view; return [(x - v.x0) * v.scale, (v.y0 - y) * v.scale]; }
  capsule(x0, y0, x1, y1, r, t, kind) {
    const [ax, ay] = this.toPx(x0, y0), [bx, by] = this.toPx(x1, y1);
    const rp = r * this.view.scale;
    const minx = Math.max(0, Math.floor(Math.min(ax, bx) - rp - 1)), maxx = Math.min(this.w - 1, Math.ceil(Math.max(ax, bx) + rp + 1));
    const miny = Math.max(0, Math.floor(Math.min(ay, by) - rp - 1)), maxy = Math.min(this.h - 1, Math.ceil(Math.max(ay, by) + rp + 1));
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    const buf = kind === 1 ? this.wipeT : this.clearT;
    for (let py = miny; py <= maxy; py++) {
      for (let px = minx; px <= maxx; px++) {
        const qx = px + 0.5 - ax, qy = py + 0.5 - ay;
        const tt = l2 > 1e-9 ? Math.max(0, Math.min(1, (qx * dx + qy * dy) / l2)) : 0;
        const ex = qx - dx * tt, ey = qy - dy * tt;
        if (ex * ex + ey * ey <= rp * rp) { const k = py * this.w + px; if (buf[k] < t) buf[k] = t; }
      }
    }
  }
  // Teardrop: fat leading edge (front semi-axis short), tail longer; total length ~ 2*r*stretch.
  drop(x, y, r, stretch, dx, dy, grow) {
    const s = this.view.scale;
    const [cx, cy] = this.toPx(x, y);
    const rr = r * s * (0.35 + 0.65 * grow);
    if (rr <= 0) return;
    const ex = stretch - 1;
    const aF = rr * (1 + 0.45 * ex), aB = rr * (1 + 1.55 * ex), b = rr;
    // screen-space direction (y flipped)
    const ux = dx, uy = -dy;
    const R = Math.max(aF, aB) + 1.5;
    const minx = Math.max(0, Math.floor(cx - R)), maxx = Math.min(this.w - 1, Math.ceil(cx + R));
    const miny = Math.max(0, Math.floor(cy - R)), maxy = Math.min(this.h - 1, Math.ceil(cy + R));
    for (let py = miny; py <= maxy; py++) {
      for (let px = minx; px <= maxx; px++) {
        const qx = px + 0.5 - cx, qy = py + 0.5 - cy;
        const u = qx * ux + qy * uy, v = -qx * uy + qy * ux;
        const a = u > 0 ? aF : aB;
        const q = Math.sqrt((u / a) * (u / a) + (v / b) * (v / b));
        const d = (q - 1) * Math.min(a, b);
        let c = 0.5 - d;
        if (c <= 0) continue;
        if (c > 1) c = 1;
        // sub-pixel droplets: keep energy roughly proportional to area
        if (rr < 0.7) c *= (rr / 0.7);
        const k = py * this.w + px;
        this.water[k] = Math.min(1, this.water[k] + c);
        if (q < 1) { const hh = b * 0.75 * Math.sqrt(1 - q * q); if (hh > this.height[k]) this.height[k] = hh; }
      }
    }
  }
  /** Rough photographic preview: bokeh night background, fog (cleared by stamps, re-misting), drops as
   *  lenses (refracted/inverted background, dark rim, glint). Diagnostic only; the real optics live in
   *  the shaders. */
  renderLens(T, seed) {
    const w = this.w, h = this.h;
    if (!this.bg) {
      // bokeh background (screen space): dark blue gradient + soft coloured discs
      const bg = new Float32Array(w * h * 3);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const k = (y * w + x) * 3, v = y / h;
        bg[k] = 0.020 + 0.015 * v; bg[k + 1] = 0.028 + 0.02 * v; bg[k + 2] = 0.055 + 0.03 * (1 - v);
      }
      let rs = (seed * 9301 + 49297) >>> 0;
      const rnd = () => { rs = (Math.imul(rs, 1664525) + 1013904223) >>> 0; return rs / 4294967296; };
      const pal = [[1.0, 0.55, 0.2], [1.0, 0.8, 0.45], [0.5, 0.7, 1.0], [1.0, 0.25, 0.2], [0.7, 1.0, 0.8]];
      for (let n = 0; n < 70; n++) {
        const cx = rnd() * w, cy = h * (0.25 + 0.75 * rnd()), R = h * (0.03 + 0.06 * rnd()), c = pal[Math.floor(rnd() * pal.length)], I = 0.15 + 0.5 * rnd() * rnd();
        for (let y = Math.max(0, Math.floor(cy - R)); y < Math.min(h, cy + R); y++) for (let x = Math.max(0, Math.floor(cx - R)); x < Math.min(w, cx + R); x++) {
          const d = Math.hypot(x - cx, y - cy) / R; if (d >= 1) continue;
          const a = Math.min(1, (1 - d) * 6) * I, k = (y * w + x) * 3;
          bg[k] += c[0] * a; bg[k + 1] += c[1] * a; bg[k + 2] += c[2] * a;
        }
      }
      this.bg = bg;
    }
    const bg = this.bg, H = this.height, out = new Uint8Array(w * h * 3);
    const samp = (x, y, c) => { x = Math.max(0, Math.min(w - 1, x | 0)); y = Math.max(0, Math.min(h - 1, y | 0)); return bg[(y * w + x) * 3 + c]; };
    const tone = (v) => Math.round(255 * Math.pow(Math.max(0, Math.min(1, v / (1 + v) * 1.3)), 1 / 2.2));
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const k = y * w + x;
      const clear = Math.max(Math.exp(-(T - this.clearT[k]) / 10), Math.exp(-(T - this.wipeT[k]) / 14));
      const fog = 0.75 * (1 - clear);
      const hh = H[k];
      let col = [0, 0, 0];
      if (hh > 0.05) {
        const gx = (H[Math.min(k + 1, w * h - 1)] - H[Math.max(k - 1, 0)]) * 0.5;
        const gy = (H[Math.min(k + w, w * h - 1)] - H[Math.max(k - w, 0)]) * 0.5;
        const sl = Math.hypot(gx, gy);
        // strong lens: sample far away, opposite to the slope (inverted image)
        const K = 0.06 * h;
        for (let c = 0; c < 3; c++) col[c] = samp(x + gx * K * 0.25, y + gy * K * 0.25 + 0.15 * h * Math.min(1, sl), c) * 1.1;
        const rim = Math.min(1, Math.max(0, (sl - 0.45) / 0.8));
        for (let c = 0; c < 3; c++) col[c] *= 1 - 0.9 * rim;
        const nl = Math.hypot(gx, gy, 1), nx = -gx / nl, ny = -gy / nl, nz = 1 / nl;
        const spec = Math.pow(Math.max(0, nx * -0.35 + ny * -0.55 + nz * 0.76), 60) * 1.4;
        for (let c = 0; c < 3; c++) col[c] += spec;
      } else {
        for (let c = 0; c < 3; c++) col[c] = bg[k * 3 + c] * (1 - fog * 0.5) + fog * [0.06, 0.07, 0.085][c];
      }
      for (let c = 0; c < 3; c++) out[k * 3 + c] = tone(col[c]);
    }
    return out;
  }
  render(T) {
    const out = new Uint8Array(this.w * this.h * 3);
    for (let k = 0; k < this.w * this.h; k++) {
      const age = T - this.clearT[k], wage = T - this.wipeT[k];
      const g = age < 1e8 ? 70 * Math.exp(-age / 8) : 0;
      const wg = wage < 1e8 ? 90 * Math.exp(-wage / 12) : 0;
      const w = this.water[k];
      const base = [g + wg * 0.3, g + wg * 0.5, g + wg];
      for (let c = 0; c < 3; c++) out[k * 3 + c] = Math.max(0, Math.min(255, Math.round(base[c] * (1 - w) + 255 * w)));
    }
    return out;
  }
}

function main() {
  const a = parseArgs(process.argv.slice(2));
  const RG = loadRG();
  const [W, Hh] = a.size;
  const aspect = W / Hh;
  const params = RG.defaultParams();
  if (a.preset) {
    if (!RG.PRESETS[a.preset]) { console.error('unknown preset', a.preset, Object.keys(RG.PRESETS)); process.exit(1); }
    Object.assign(params, RG.PRESETS[a.preset]);
  }
  Object.assign(params, a.set);
  const sim = new RG.Sim({ seed: a.seed });
  sim.resize(aspect, a.heightPx);
  sim.setParams(params);

  const full = new Canvas(W, Hh, { x0: 0, y0: 1, scale: Hh });
  const z = a.zoom;
  const zw = aspect / z, zh = 1 / z;
  const zx0 = aspect * 0.5 - zw * 0.5, zy0 = 0.5 + zh * 0.5;
  const zoom = new Canvas(W, Hh, { x0: zx0, y0: zy0, scale: Hh * z });
  const canvases = [full, zoom];

  const times = a.times.slice().sort((p, q) => p - q);
  const dt = 1 / 60;
  let frame = 0;
  const t0 = Date.now();
  for (const T of times) {
    const target = Math.round(T * 60);
    while (frame < target) {
      sim.step(dt); frame++;
      for (const w of a.wipes) {
        // drag in per-frame segments, like pointer-move events
        const nf = w[6] > 0 ? Math.round(w[6]) : 24;
        const k = frame - Math.round(w[0] * 60);
        if (k >= 0 && k < nf) {
          const u0 = k / nf, u1 = (k + 1) / nf;
          sim.wipe(w[1] + (w[3] - w[1]) * u0, w[2] + (w[4] - w[2]) * u0, w[1] + (w[3] - w[1]) * u1, w[2] + (w[4] - w[2]) * u1, w[5]);
        }
      }
      const st = sim.consumeStamps();
      const tNow = frame * dt;
      for (let i = 0; i < st.count; i++) {
        const o = i * 8;
        for (const cv of canvases) cv.capsule(st.data[o], st.data[o + 1], st.data[o + 2], st.data[o + 3], st.data[o + 4], tNow, st.data[o + 6]);
      }
      sim.consumeEvents();
    }
    for (const cv of canvases) { cv.water.fill(0); cv.height.fill(0); }
    const dl = sim.getDropletInstances(), dr = sim.getDropInstances();
    for (const cv of canvases) {
      for (const inst of [dl, dr]) {
        for (let i = 0; i < inst.count; i++) {
          const o = i * 8, d = inst.data;
          cv.drop(d[o], d[o + 1], d[o + 2], d[o + 3], d[o + 4], d[o + 5], d[o + 7]);
        }
      }
    }
    const tag = String(T).replace('.', '_');
    const f1 = path.join(ROOT, a.out, `${a.prefix}_${tag}.png`), f2 = path.join(ROOT, a.out, `${a.prefix}_${tag}_zoom.png`);
    writePNG(f1, W, Hh, full.render(frame * dt));
    writePNG(f2, W, Hh, zoom.render(frame * dt));
    if (a.lens) {
      writePNG(path.join(ROOT, a.out, `${a.prefix}_${tag}_lens.png`), W, Hh, full.renderLens(frame * dt, a.seed));
      writePNG(path.join(ROOT, a.out, `${a.prefix}_${tag}_zoom_lens.png`), W, Hh, zoom.renderLens(frame * dt, a.seed));
    }
    const s = sim.stats();
    console.log(`t=${T}s drops=${s.drops} droplets=${s.droplets} sliding=${s.sliding} -> ${path.relative(ROOT, f1)}, ${path.relative(ROOT, f2)}`);
  }
  console.log(`done in ${((Date.now() - t0) / 1000).toFixed(1)} s`, JSON.stringify(sim.counters));
}

main();
