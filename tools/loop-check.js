#!/usr/bin/env node
// Frame cap + suspend hooks: live-loop integration check against the real app (index.html + main.js).
const path = require('path');
const { launch } = require('./chrome');
const ROOT = path.resolve(__dirname, '..');
const BASE = 'file:///' + path.join(ROOT, 'index.html').replace(/\\/g, '/');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(c, m, x) { console.log((c ? '  ok   ' : '  FAIL ') + m + (x !== undefined ? '  ' + JSON.stringify(x) : '')); if (!c) failures++; }

(async () => {
  const browser = await launch();
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 720 });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') { errors.push(m.text()); console.log('   [error] ' + m.text()); } });
  page.on('pageerror', (e) => { errors.push(e.message); console.log('   PAGEERROR ' + e.message); });
  await page.goto(BASE + '?seed=3&warm=2&fps=30', { waitUntil: 'load' });
  await page.waitForFunction(() => window.RAIN && (window.RAIN.ready || window.RAIN.error), { timeout: 120000 });
  const tReady = Date.now();

  const mf = await page.evaluate(() => RAIN.stats().maxFps);
  check(mf === 30, 'stats().maxFps === 30', mf);

  const f1 = await page.evaluate(() => RAIN.stats().frame);
  await sleep(2000);
  const f2 = await page.evaluate(() => RAIN.stats().frame);
  const cappedDelta = f2 - f1;
  check(cappedDelta >= 40 && cappedDelta <= 70, 'capped at ~30 fps: frames in 2 s within [40, 70]', cappedDelta);

  // The cap must not trip adaptive quality: stay capped until >= 9 s after ready.
  const wait = Math.max(0, 9000 - (Date.now() - tReady));
  await sleep(wait);
  const f3 = await page.evaluate(() => RAIN.stats().frame);
  await sleep(2000);
  const f4 = await page.evaluate(() => RAIN.stats().frame);
  const rate = (f4 - f3) / 2;
  console.log('   measured capped rate: ' + rate.toFixed(1) + ' fps');
  const pr = await page.evaluate(() => RAIN.params.pixelRatio);
  if (rate >= 25) check(pr === 1.5, 'pixelRatio still 1.5 (adaptive quality did not fire because of the cap)', pr);
  else console.log('   (rate < 25 fps on this machine; skipping adaptive-quality check)');

  const ret = await page.evaluate(() => RAIN.setMaxFps(0));
  check(ret === 0, 'setMaxFps(0) returns 0', ret);
  const u1 = await page.evaluate(() => RAIN.stats().frame);
  await sleep(2000);
  const u2 = await page.evaluate(() => RAIN.stats().frame);
  const uncappedDelta = u2 - u1;
  console.log('   uncapped frames in 2 s: ' + uncappedDelta + ' vs capped ' + cappedDelta);
  check(uncappedDelta >= 1.5 * cappedDelta, 'uncapped delta >= 1.5x capped delta', { uncappedDelta, cappedDelta });

  // Suspend: nothing draws, time freezes, setParams still applies.
  const sus = await page.evaluate(() => RAIN.setSuspended(true));
  check(sus === true, 'setSuspended(true) returns true', sus);
  check(await page.evaluate(() => RAIN.stats().suspended) === true, 'stats().suspended === true');
  const b1 = await page.evaluate(() => ({ f: RAIN.stats().frame, t: RAIN.stats().time }));
  await sleep(1000);
  const b2 = await page.evaluate(() => ({ f: RAIN.stats().frame, t: RAIN.stats().time }));
  check(b2.f === b1.f && b2.t === b1.t, 'suspended: frame delta 0 and time unchanged over 1 s', { b1, b2 });
  const sp = await page.evaluate(() => {
    const before = { fog: RAIN.params.fogAmount, err: RAIN.error };
    RAIN.setParams({ fogAmount: 0.2 });
    return { before, after: RAIN.params.fogAmount, suspended: RAIN.stats().suspended, err: RAIN.error };
  });
  check(sp.after === 0.2 && sp.suspended === true && !sp.err, 'setParams while suspended: applied, still suspended, no error', sp);

  await page.evaluate(() => RAIN.setSuspended(false));
  const r1 = await page.evaluate(() => ({ f: RAIN.stats().frame, t: RAIN.stats().time }));
  await sleep(1000);
  const r2 = await page.evaluate(() => ({ f: RAIN.stats().frame, t: RAIN.stats().time }));
  check(r2.f > r1.f && r2.t > r1.t, 'resumed: frames and time advance again within 1 s', { r1, r2 });
  check(await page.evaluate(() => RAIN.error) === null, 'RAIN.error === null on live page');
  await page.close();

  // Capture mode must be unaffected.
  const cp = await browser.newPage();
  await cp.setViewport({ width: 1280, height: 720 });
  cp.on('console', (m) => { if (m.type() === 'error') { errors.push(m.text()); console.log('   [error] ' + m.text()); } });
  cp.on('pageerror', (e) => { errors.push(e.message); console.log('   PAGEERROR ' + e.message); });
  await cp.goto(BASE + '?capture=1&seed=3&fps=30', { waitUntil: 'load' });
  await cp.waitForFunction(() => window.RAIN && (window.RAIN.ready || window.RAIN.error), { timeout: 120000 });
  const cs = await cp.evaluate(() => RAIN.setSuspended(true));
  check(cs === false, 'capture mode: setSuspended(true) returns false', cs);
  const cf = await cp.evaluate(async () => {
    const before = RAIN.stats().frame;
    await RAIN.advance(0.5);
    return { delta: RAIN.stats().frame - before };
  });
  check(cf.delta === 30, 'capture mode: advance(0.5) advances frame by 30', cf);
  check(await cp.evaluate(() => RAIN.error) === null, 'RAIN.error === null on capture page');
  await cp.close();

  check(errors.length === 0, 'no console errors', errors);
  await browser.close();
  console.log(failures ? failures + ' failure(s)' : 'all checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
