#!/usr/bin/env node
// Deterministic screenshot(s) of the full app.
// node tools/capture.js --url "index.html?seed=3&preset=Downpour" --t 4 --out out/a.png
//        [--size 1600x900] [--seq 4 --dt 0.25] [--swiftshader] [--verbose] [--timeout 120]
const path = require('path');
const fs = require('fs');
const { launch } = require('./chrome');
const ROOT = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
function opt(k, d) {
  const i = argv.indexOf('--' + k);
  if (i < 0) return d;
  const v = argv[i + 1];
  return v !== undefined && !v.startsWith('--') ? v : true;
}

(async () => {
  let url = opt('url', 'index.html');
  const t = parseFloat(opt('t', '3'));
  const out = path.resolve(process.cwd(), opt('out', path.join(ROOT, 'out/shot.png')));
  const [w, h] = String(opt('size', '1600x900')).split('x').map(Number);
  const seq = parseInt(opt('seq', '1'), 10);
  const dt = parseFloat(opt('dt', '0.25'));
  const timeout = parseFloat(opt('timeout', '120')) * 1000;
  const verbose = !!opt('verbose', false);
  if (!/^[a-z]+:/i.test(url)) {
    const parts = url.split('?');
    url = 'file:///' + path.join(ROOT, parts[0]).replace(/\\/g, '/') + '?capture=1' + (parts[1] ? '&' + parts[1] : '');
  }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const browser = await launch({ swiftshader: !!opt('swiftshader', false) });
  const page = await browser.newPage();
  await page.setViewport({ width: w, height: h, deviceScaleFactor: 1 });
  const errors = [];
  page.on('console', (m) => {
    const type = m.type();
    const s = '[' + type + '] ' + m.text();
    if (type === 'error') errors.push(s);
    if (verbose || type === 'error' || type === 'warn' || type === 'warning') console.log(s);
  });
  page.on('pageerror', (e) => { errors.push('PAGEERROR ' + e.message); console.log('PAGEERROR', e.message); });
  const t0 = Date.now();
  await page.goto(url, { waitUntil: 'load' });
  let timedOut = false;
  try {
    await page.waitForFunction(() => window.RAIN && (window.RAIN.ready || window.RAIN.error), { timeout });
  } catch (e) {
    timedOut = true;
    console.error('Timed out waiting for RAIN.ready');
    errors.push('timeout');
  }
  const err = await page.evaluate(() => window.RAIN && window.RAIN.error);
  if (err) { console.error('RAIN.error:', err); errors.push(String(err)); }
  console.log('ready in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
  if (!err && !timedOut) {
    // --before "<js>" runs in the page before the first advance (e.g. "RAIN.flash()");
    // --flashAt <s> advances to s, triggers lightning, then advances the rest of --t.
    const before = opt('before', null);
    const flashAt = opt('flashAt', null);
    if (before) await page.evaluate(before);
    for (let i = 0; i < seq; i++) {
      let adv = i === 0 ? t : dt;
      if (i === 0 && flashAt !== null) {
        const fa = Math.min(parseFloat(flashAt), t);
        await page.evaluate((s) => window.RAIN.advance(s), fa);
        await page.evaluate(() => window.RAIN.flash());
        adv = t - fa;
      }
      const ts = Date.now();
      await page.evaluate((s) => window.RAIN.advance(s), adv);
      const file = seq > 1 ? out.replace(/\.png$/i, '_' + String(i).padStart(2, '0') + '.png') : out;
      await page.screenshot({ path: file });
      console.log('shot ' + file + '  (advance ' + adv + 's took ' + ((Date.now() - ts) / 1000).toFixed(2) + 's)');
    }
    const stats = await page.evaluate(() => (window.RAIN.stats ? window.RAIN.stats() : null));
    if (stats) console.log('stats ' + JSON.stringify(stats));
  }
  await browser.close();
  if (errors.length) { console.error(errors.length + ' error(s)'); process.exit(1); }
})().catch((e) => { console.error(e); process.exit(1); });
