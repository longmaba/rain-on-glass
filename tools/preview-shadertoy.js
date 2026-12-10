#!/usr/bin/env node
// Shadertoy deliverable: embed shadertoy/rain_on_glass.glsl into shadertoy/preview.html,
// then render frames in headless Chrome (real GPU) and save PNGs.
//
//   node tools/preview-shadertoy.js                 inject + frames t=2,7,15,31 at 1600x900
//                                                   + a 4x zoom crop + frame-time benchmark
//   node tools/preview-shadertoy.js --inject-only   only refresh the embedded source
//   options: --times 2,7,15,31  --size 1600x900  --crop x,y,w,h (px, top-left origin)
//            --crop-t 15  --no-bench  --extra (also: iChannel0 test image, mouse wipe + re-mist)
//            --out out/shadertoy  --query "FOG=0.3&BOKEH_SIZE=1.2" (knob overrides)  --prefix name_
//            --seq N --dt 0.12 --seq-t 10 [--seq-crop x,y,w,h] [--seq-scale 2] [--seq-full]
//                 motion check: N frames dt s apart from seq-t, the crop of each tiled left to right
//                 into seq_strip.png (--seq-full also writes every full frame as seq_00.png ...)
//            --flash  also render a lightning flash (flash_t.png at the first strong flash after t=2)
const path = require('path');
const fs = require('fs');
const { launch } = require('./chrome');

const ROOT = path.resolve(__dirname, '..');
const GLSL = path.join(ROOT, 'shadertoy/rain_on_glass.glsl');
const HTML = path.join(ROOT, 'shadertoy/preview.html');
const argv = process.argv.slice(2);
function opt(k, d) {
  const i = argv.indexOf('--' + k);
  if (i < 0) return d;
  const v = argv[i + 1];
  return v !== undefined && !v.startsWith('--') ? v : true;
}

function inject() {
  const src = fs.readFileSync(GLSL, 'utf8');
  if (/<\/script/i.test(src)) throw new Error('shader source must not contain "</script"');
  const html = fs.readFileSync(HTML, 'utf8');
  const re = /(<!--BEGIN_SHADER-->\s*<script type="x-shader\/x-fragment" id="shader-src">)[\s\S]*?(<\/script>\s*<!--END_SHADER-->)/;
  if (!re.test(html)) throw new Error('shader markers not found in preview.html');
  const out = html.replace(re, (m, a, b) => a + '\n' + src.replace(/\s+$/, '') + '\n' + b);
  if (out !== html) fs.writeFileSync(HTML, out);
  console.log('embedded ' + path.relative(ROOT, GLSL) + ' (' + src.split('\n').length + ' lines) into ' + path.relative(ROOT, HTML));
}

// A synthetic photo-like test image for the iChannel0 path (night street, bright lamps).
function makeTestImageInPage() {
  const c = document.createElement('canvas');
  c.width = 1280; c.height = 720;
  const g = c.getContext('2d');
  const sky = g.createLinearGradient(0, 0, 0, 720);
  sky.addColorStop(0, '#34406a'); sky.addColorStop(0.55, '#6a4a3a'); sky.addColorStop(1, '#201a18');
  g.fillStyle = sky; g.fillRect(0, 0, 1280, 720);
  for (let i = 0; i < 9; i++) {
    g.fillStyle = '#3a3440';
    const x = i * 150 - 20, h = 180 + ((i * 97) % 220);
    g.fillRect(x, 430 - h, 130, h + 300);
    for (let y = 430 - h + 12; y < 420; y += 26)
      for (let xx = x + 10; xx < x + 120; xx += 22)
        if (((xx * 7 + y * 13 + i) % 5) < 2) { g.fillStyle = (xx + y) % 3 ? '#ffe0a0' : '#d0ecff'; g.fillRect(xx, y, 12, 15); }
  }
  const lamp = (x, y, r, col) => {
    const rg = g.createRadialGradient(x, y, 0, x, y, r);
    rg.addColorStop(0, '#ffffff'); rg.addColorStop(0.45, col); rg.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = rg; g.fillRect(x - r, y - r, 2 * r, 2 * r);
  };
  for (let i = 0; i < 6; i++) lamp(100 + i * 210, 400, 26, '#ffb050');
  for (let i = 0; i < 5; i++) { lamp(160 + i * 260, 540, 18, '#ff2010'); lamp(185 + i * 260, 540, 18, '#ff2010'); }
  return c;
}

(async () => {
  inject();
  if (opt('inject-only', false)) return;

  const outDir = path.resolve(ROOT, opt('out', 'out/shadertoy'));
  fs.mkdirSync(outDir, { recursive: true });
  const [W, H] = String(opt('size', '1600x900')).split('x').map(Number);
  const times = String(opt('times', '2,7,15,31')).split(',').map(Number);
  const cropT = parseFloat(opt('crop-t', '15'));
  const crop = String(opt('crop', '1000,80,400,225')).split(',').map(Number);

  const browser = await launch();
  const page = await browser.newPage();
  await page.setViewport({ width: W, height: H, deviceScaleFactor: 1 });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') { errors.push(m.text()); console.log('[console.error] ' + m.text()); } });
  page.on('pageerror', (e) => { errors.push(e.message); console.log('PAGEERROR ' + e.message); });
  const extraQ = opt('query', '');
  const url = 'file:///' + HTML.replace(/\\/g, '/') + '?capture=1&dpr=1' + (extraQ ? '&' + extraQ : '');
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(() => window.PREVIEW && (window.PREVIEW.ready || window.PREVIEW.error), { timeout: 120000 });
  const st = await page.evaluate(() => ({ error: window.PREVIEW.error, compileMs: window.PREVIEW.compileMs,
                                         log: window.PREVIEW.compileLog || '' }));
  if (st.error) { console.error(st.error); await browser.close(); process.exit(1); }
  console.log(st.log ? 'compiler messages:\n' + st.log : 'compiler messages: none (no warnings)');
  const gpu = await page.evaluate(() => {
    const gl = document.createElement('canvas').getContext('webgl2');
    const d = gl && gl.getExtension('WEBGL_debug_renderer_info');
    return d ? gl.getParameter(d.UNMASKED_RENDERER_WEBGL) : '?';
  });
  console.log('GPU: ' + gpu + '   compile+link ' + st.compileMs.toFixed(0) + ' ms');

  const shoot = async (file) => {
    const el = await page.$('#c');
    await el.screenshot({ path: file });
    console.log('wrote ' + path.relative(ROOT, file));
  };

  for (const t of times) {
    await page.evaluate((tt) => window.PREVIEW.renderAt(tt), t);
    await shoot(path.join(outDir, String(opt('prefix', 't_')) + t + '.png'));
  }

  // 4x nearest-neighbour zoom of a crop (canvas px, top-left origin)
  await page.evaluate((tt) => window.PREVIEW.renderAt(tt), cropT);
  const dataUrl = await page.evaluate((c) => {
    const src = document.getElementById('c');
    const z = document.createElement('canvas');
    z.width = c[2] * 4; z.height = c[3] * 4;
    const g = z.getContext('2d');
    g.imageSmoothingEnabled = false;
    g.drawImage(src, c[0], c[1], c[2], c[3], 0, 0, z.width, z.height);
    return z.toDataURL('image/png');
  }, crop);
  const zfile = path.join(outDir, 'zoom4x_t' + cropT + '.png');
  fs.writeFileSync(zfile, Buffer.from(dataUrl.split(',')[1], 'base64'));
  console.log('wrote ' + path.relative(ROOT, zfile) + '  (crop ' + crop.join(',') + ' at t=' + cropT + ')');

  const seqN = parseInt(opt('seq', '0'), 10) || 0;
  if (seqN > 0) {
    const dt = parseFloat(opt('dt', '0.12'));
    const t0 = parseFloat(opt('seq-t', '10'));
    const sc = String(opt('seq-crop', '0,0,' + W + ',' + H)).split(',').map(Number);
    const scale = parseFloat(opt('seq-scale', '1'));
    const full = !!opt('seq-full', false);
    const frames = [];
    for (let i = 0; i < seqN; i++) {
      const t = +(t0 + i * dt).toFixed(4);
      await page.evaluate((tt) => window.PREVIEW.renderAt(tt), t);
      if (full) await shoot(path.join(outDir, 'seq_' + String(i).padStart(2, '0') + '.png'));
      frames.push(await page.evaluate((c) => {
        const src = document.getElementById('c');
        const z = document.createElement('canvas');
        z.width = c[2]; z.height = c[3];
        z.getContext('2d').drawImage(src, c[0], c[1], c[2], c[3], 0, 0, c[2], c[3]);
        return z.toDataURL('image/png');
      }, sc));
    }
    const strip = await page.evaluate(async (urls, c, s) => {
      const gap = 4, w = Math.round(c[2] * s), h = Math.round(c[3] * s);
      const z = document.createElement('canvas');
      z.width = urls.length * (w + gap) - gap; z.height = h;
      const g = z.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, z.width, z.height);
      g.imageSmoothingEnabled = false;
      for (let i = 0; i < urls.length; i++) {
        const im = new Image();
        await new Promise((r) => { im.onload = r; im.src = urls[i]; });
        g.drawImage(im, i * (w + gap), 0, w, h);
      }
      return z.toDataURL('image/png');
    }, frames, sc, scale);
    const sfile = path.join(outDir, 'seq_strip.png');
    fs.writeFileSync(sfile, Buffer.from(strip.split(',')[1], 'base64'));
    console.log('wrote ' + path.relative(ROOT, sfile) + '  (' + seqN + ' frames, dt ' + dt + ' s from t=' + t0 + ', crop ' + sc.join(',') + ')');
  }

  if (opt('flash', false)) {
    // find the first strong lightning flash after t = 2 by sampling the mean sky brightness
    const tf = await page.evaluate(async () => {
      const gl = document.getElementById('c').getContext('webgl2');
      const px = new Uint8Array(4 * 64);
      let best = 0, bestT = 0, base = -1;
      for (let t = 2; t < 60; t += 0.04) {
        await window.PREVIEW.renderAt(t);
        gl.readPixels(0, gl.drawingBufferHeight - 40, 64, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
        let s = 0; for (let i = 0; i < 64; i++) s += px[i * 4] + px[i * 4 + 1] + px[i * 4 + 2];
        if (base < 0) base = s;
        if (s > best) { best = s; bestT = t; }
        if (best > base * 2.2 && s < best * 0.8) break;   // passed the first strong peak
      }
      return +bestT.toFixed(2);
    });
    await page.evaluate((tt) => window.PREVIEW.renderAt(tt), tf);
    await shoot(path.join(outDir, 'flash_' + tf + '.png'));
  }

  if (opt('extra', false)) {
    // mouse wipe: a stroke from the press point to the cursor while held,
    // then 2.5 s after release (re-misting via iMouseUpTime)
    const mx = W * 0.3, my = H * 0.55, px0 = W * 0.22, py0 = H * 0.62;
    await page.evaluate((x, y, x0, y0) => { window.PREVIEW.setMouse(x, y, true, 0, x0, y0); return window.PREVIEW.renderAt(9); }, mx, my, px0, py0);
    await shoot(path.join(outDir, 'wipe_held_t9.png'));
    await page.evaluate((x, y, x0, y0) => { window.PREVIEW.setMouse(x, y, false, 9, x0, y0); return window.PREVIEW.renderAt(11.5); }, mx, my, px0, py0);
    await shoot(path.join(outDir, 'wipe_released_t11.5.png'));
    await page.evaluate(() => { window.PREVIEW.setMouse(0, 0, false, 0); });
    // iChannel0 path
    await page.evaluate((fn) => {
      const make = eval('(' + fn + ')');
      window.PREVIEW.setChannel(make());
      return window.PREVIEW.renderAt(7);
    }, makeTestImageInPage.toString());
    await shoot(path.join(outDir, 'channel_t7.png'));
    await page.evaluate(() => window.PREVIEW.clearChannel());
  }

  if (!opt('no-bench', false)) {
    await page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 1 });
    await page.evaluate(() => window.PREVIEW.renderAt(7));
    const b = await page.evaluate(() => window.PREVIEW.bench(120));
    console.log('bench ' + b.width + 'x' + b.height + ': rAF avg ' + b.rafAvgMs.toFixed(2) + ' ms (median ' +
      b.rafMedianMs.toFixed(2) + ', max ' + b.rafMaxMs.toFixed(2) + ')   GPU-drained ' + b.drainedMsPerFrame.toFixed(2) + ' ms/frame' +
      (b.timerMsPerFrame != null ? '   GPU timer ' + b.timerMsPerFrame.toFixed(2) + ' ms/frame' : '   (no GPU timer query)'));
  }
  await browser.close();
  if (errors.length) { console.error(errors.length + ' console error(s)'); process.exit(1); }
})().catch((e) => { console.error(e); process.exit(1); });
