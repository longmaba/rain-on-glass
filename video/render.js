#!/usr/bin/env node
/* Frame-exact renderer for video/index.html (the motion-design film).
 *
 * The page must expose window.VIDEO = { ready: bool, error: string|null, seek(t): Promise }.
 * seek(t) poses EVERYTHING for time t (a pure function of t; embedded live rain apps are stepped forward
 * to t) and resolves once the frame is fully composed. Calls arrive with increasing t.
 *
 * Usage (from the project root):
 *   node video/render.js                                   # full film -> out/video/film.mp4 (+ mux audio if present)
 *   node video/render.js --from 23 --to 31                 # a section
 *   node video/render.js --stills 2.5,9.8,29.2             # PNG stills -> out/video/stills/t_<t>.png
 *   node video/render.js --sheet 1                         # contact sheet, one frame per second -> out/video/sheet.png
 *   node video/render.js --fps 30 --scale 0.5              # fast draft (960x540 @ 30)
 *   options: --out FILE  --audio FILE (default video/audio/mix.wav if it exists)  --crf 16  --verbose
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { launch } = require('../tools/chrome');

const ROOT = path.resolve(__dirname, '..');
const CUES = require('./cues.js');
const argv = process.argv.slice(2);
function opt(k, d) {
  const i = argv.indexOf('--' + k);
  if (i < 0) return d;
  const v = argv[i + 1];
  return v !== undefined && !v.startsWith('--') ? v : true;
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.json': 'application/json',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.wav': 'audio/wav', '.woff2': 'font/woff2', '.ttf': 'font/ttf' };

function serve() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = decodeURIComponent(req.url.split('?')[0]);
      if (u === '/favicon.ico') { res.writeHead(204); res.end(); return; }
      const f = path.join(ROOT, u);
      if (!f.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }
      fs.stat(f, (err, st) => {
        if (err || !st.isFile()) { res.writeHead(404); res.end('not found'); return; }
        res.writeHead(200, { 'Content-Type': MIME[path.extname(f).toLowerCase()] || 'application/octet-stream',
          'Content-Length': st.size, 'Cache-Control': 'no-cache' });
        fs.createReadStream(f).pipe(res);
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

(async () => {
  const fps = parseFloat(opt('fps', String(CUES.fps)));
  const scale = parseFloat(opt('scale', '1'));
  const W = Math.round(CUES.width * scale), H = Math.round(CUES.height * scale);
  const from = parseFloat(opt('from', '0'));
  const to = parseFloat(opt('to', String(CUES.duration)));
  const stills = opt('stills', null);
  const sheet = opt('sheet', null);
  const verbose = !!opt('verbose', false);
  const outDir = path.join(ROOT, 'out/video');
  fs.mkdirSync(outDir, { recursive: true });

  const srv = await serve();
  const port = srv.address().port;
  const browser = await launch();
  const page = await browser.newPage();
  await page.setViewport({ width: W, height: H, deviceScaleFactor: 1 });
  const errors = [];
  page.on('console', (m) => {
    const s = '[' + m.type() + '] ' + m.text();
    if (m.type() === 'error') errors.push(s);
    if (verbose || m.type() === 'error' || m.type() === 'warn' || m.type() === 'warning') console.log(s);
  });
  page.on('pageerror', (e) => { errors.push(e.message); console.log('PAGEERROR', e.message); });
  const url = 'http://127.0.0.1:' + port + '/video/index.html?render=1&scale=' + scale;
  const t0 = Date.now();
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(() => window.VIDEO && (window.VIDEO.ready || window.VIDEO.error), { timeout: 300000 });
  const err = await page.evaluate(() => window.VIDEO.error);
  if (err) { console.error('VIDEO.error:', err); process.exit(1); }
  console.log('ready in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's  (' + W + 'x' + H + ')');

  const seek = (t) => page.evaluate((tt) => window.VIDEO.seek(tt), t);
  const shot = (opts) => page.screenshot(Object.assign({ type: 'png', optimizeForSpeed: true }, opts || {}));

  if (stills) {
    const ts = String(stills).split(',').map(Number).filter((x) => isFinite(x)).sort((a, b) => a - b);
    fs.mkdirSync(path.join(outDir, 'stills'), { recursive: true });
    for (const t of ts) {
      await seek(t);
      const f = path.join(outDir, 'stills', 't_' + t.toFixed(2) + '.png');
      await shot({ path: f });
      console.log('still ' + f);
    }
  } else if (sheet) {
    // contact sheet: one frame every `sheet` seconds, 6 columns, each 320 px wide, labelled with its time
    const every = parseFloat(sheet) || 1;
    const imgs = [];
    for (let t = from; t < to - 1e-6; t += every) {
      await seek(+t.toFixed(4));
      imgs.push({ t, b64: (await shot({ type: 'jpeg', quality: 80 })).toString('base64') });
    }
    const cols = 6, cw = 320, ch = Math.round(cw * H / W);
    const sp = await browser.newPage();
    await sp.setViewport({ width: cols * cw, height: Math.ceil(imgs.length / cols) * (ch + 18), deviceScaleFactor: 1 });
    await sp.setContent('<body style="margin:0;background:#111;font:12px Consolas;color:#ddd;display:grid;grid-template-columns:repeat(' + cols + ',' + cw + 'px)">' +
      imgs.map((i) => '<div><img style="width:' + cw + 'px;height:' + ch + 'px;display:block" src="data:image/jpeg;base64,' + i.b64 + '"><div style="height:18px;padding-left:4px">' + i.t.toFixed(2) + 's</div></div>').join('') + '</body>');
    await new Promise((r) => setTimeout(r, 300));
    const f = typeof opt('out', null) === 'string' ? path.resolve(opt('out')) : path.join(outDir, 'sheet.png');
    await sp.screenshot({ path: f, fullPage: true });
    console.log('sheet ' + f + '  (' + imgs.length + ' frames)');
  } else {
    const silent = path.join(outDir, 'film_silent.mp4');
    const out = typeof opt('out', null) === 'string' ? path.resolve(opt('out')) : path.join(outDir, 'film.mp4');
    const crf = String(opt('crf', '16'));
    const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'png', '-i', '-',
      // RGB -> BT.709 limited-range YUV, tagged, so HD players decode the colours as rendered (ffmpeg's default is untagged BT.601)
      '-vf', 'scale=out_color_matrix=bt709:out_range=tv:flags=accurate_rnd+full_chroma_int,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv',
      '-c:v', 'libx264', '-preset', 'slow', '-crf', crf, '-pix_fmt', 'yuv420p', '-tune', 'film', '-movflags', '+faststart', silent],
      { stdio: ['pipe', 'inherit', 'inherit'] });
    const done = new Promise((r) => ff.on('close', r));
    const f0 = Math.round(from * fps), f1 = Math.round(to * fps);
    const tStart = Date.now();
    for (let i = f0; i < f1; i++) {
      await seek(i / fps);
      const buf = await shot();
      if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once('drain', r));
      if ((i - f0) % Math.round(fps) === 0) {
        const el = (Date.now() - tStart) / 1000, n = i - f0 + 1;
        process.stdout.write('frame ' + i + '/' + f1 + '  t=' + (i / fps).toFixed(2) + 's  ' + (el / n * 1000).toFixed(0) + ' ms/frame  eta ' + ((f1 - i) * el / n).toFixed(0) + 's\n');
      }
    }
    ff.stdin.end();
    const code = await done;
    if (code !== 0) { console.error('ffmpeg failed'); process.exit(1); }
    let audio = opt('audio', null);
    if (audio === null && fs.existsSync(path.join(ROOT, 'video/audio/mix.wav'))) audio = path.join(ROOT, 'video/audio/mix.wav');
    if (audio && audio !== true && from === 0) {
      await new Promise((r) => spawn('ffmpeg', ['-y', '-loglevel', 'error', '-i', silent, '-i', path.resolve(audio),
        '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '320k', '-shortest', '-movflags', '+faststart', out],
        { stdio: 'inherit' }).on('close', r));
      console.log('film ' + out + ' (with audio)');
    } else {
      fs.copyFileSync(silent, out);
      console.log('film ' + out + ' (silent)');
    }
  }
  await browser.close();
  srv.close();
  if (errors.length) { console.error(errors.length + ' console error(s)'); process.exit(1); }
})().catch((e) => { console.error(e); process.exit(1); });
