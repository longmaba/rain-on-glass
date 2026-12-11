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

  // Background refresh rate: passes 1-3 redraw at bgfps, on lightning, and on every frame at bgfps=0.
  const bp = await browser.newPage();
  await bp.setViewport({ width: 1280, height: 720 });
  bp.on('console', (m) => { if (m.type() === 'error') { errors.push(m.text()); console.log('   [error] ' + m.text()); } });
  bp.on('pageerror', (e) => { errors.push(e.message); console.log('   PAGEERROR ' + e.message); });
  await bp.goto(BASE + '?seed=3&warm=2&fps=60&bgfps=20&lightning=0', { waitUntil: 'load' });
  await bp.waitForFunction(() => window.RAIN && (window.RAIN.ready || window.RAIN.error), { timeout: 120000 });

  const bfps = await bp.evaluate(() => RAIN.stats().backgroundFps);
  check(bfps === 20, 'stats().backgroundFps === 20', bfps);

  const w1 = await bp.evaluate(() => ({ f: RAIN.stats().frame, b: RAIN.renderer.stats().backgroundRenders }));
  await sleep(2000);
  const w2 = await bp.evaluate(() => ({ f: RAIN.stats().frame, b: RAIN.renderer.stats().backgroundRenders }));
  const fd = w2.f - w1.f, bd = w2.b - w1.b;
  check(fd >= 90, 'bgfps=20: frame delta over 2 s >= 90', fd);
  check(bd >= 37 && bd <= 42, 'bgfps=20: backgroundRenders delta over 2 s within [37, 42]', bd);

  // Cadence: at 60 fps, bgfps 20 must refresh every 3rd frame and bgfps 30 every 2nd, steadily.
  async function cadence(rate) {
    return bp.evaluate(async (rate) => {
      RAIN.setBackgroundFps(rate);
      await new Promise((r) => setTimeout(r, 300));   // settle into the new cadence
      const frames = [];
      const orig = RAIN.renderer._backgroundDone;
      RAIN.renderer._backgroundDone = function (params) {
        frames.push(RAIN.stats().frame);
        return orig.call(this, params);
      };
      await new Promise((r) => setTimeout(r, 2000));
      RAIN.renderer._backgroundDone = orig;
      const gaps = [];
      for (let i = 1; i < frames.length; i++) gaps.push(frames[i] - frames[i - 1]);
      const hist = {};
      for (const g of gaps) hist[g] = (hist[g] || 0) + 1;
      let mode = 0, modeCount = 0;
      for (const g in hist) if (hist[g] > modeCount) { mode = +g; modeCount = hist[g]; }
      return { gaps: gaps.length, mode, share: gaps.length ? modeCount / gaps.length : 0, hist };
    }, rate);
  }
  const c20 = await cadence(20);
  console.log('   gap histogram at bgfps 20: ' + JSON.stringify(c20.hist));
  check(c20.gaps >= 20 && c20.mode === 3 && c20.share >= 0.9, 'bgfps=20 cadence: mode gap 3, >= 90% of gaps equal it', { gaps: c20.gaps, mode: c20.mode, share: c20.share });
  const c30 = await cadence(30);
  console.log('   gap histogram at bgfps 30: ' + JSON.stringify(c30.hist));
  check(c30.gaps >= 20 && c30.mode === 2 && c30.share >= 0.9, 'bgfps=30 cadence: mode gap 2, >= 90% of gaps equal it', { gaps: c30.gaps, mode: c30.mode, share: c30.share });
  await bp.evaluate(() => RAIN.setBackgroundFps(20));

  await bp.evaluate(() => RAIN.flash());
  const l1 = await bp.evaluate(() => ({ f: RAIN.stats().frame, b: RAIN.renderer.stats().backgroundRenders }));
  await sleep(500);
  const l2 = await bp.evaluate(() => ({ f: RAIN.stats().frame, b: RAIN.renderer.stats().backgroundRenders }));
  const lfd = l2.f - l1.f, lbd = l2.b - l1.b;
  check(lbd >= 0.8 * lfd, 'flash: backgroundRenders delta >= 0.8 x frame delta over 0.5 s', { frames: lfd, bg: lbd });

  const ret0 = await bp.evaluate(() => RAIN.setBackgroundFps(0));
  check(ret0 === 0, 'setBackgroundFps(0) returns 0', ret0);
  const z1 = await bp.evaluate(() => ({ f: RAIN.stats().frame, b: RAIN.renderer.stats().backgroundRenders }));
  await sleep(1000);
  const z2 = await bp.evaluate(() => ({ f: RAIN.stats().frame, b: RAIN.renderer.stats().backgroundRenders }));
  const zfd = z2.f - z1.f, zbd = z2.b - z1.b;
  check(Math.abs(zbd - zfd) <= 2, 'bgfps=0: backgroundRenders delta within 2 of frame delta over 1 s', { frames: zfd, bg: zbd });
  check(await bp.evaluate(() => RAIN.error) === null, 'RAIN.error === null on bgfps page');
  await bp.close();

  // Still image: no u_time in scene.image, so the time-based refresh never fires for it.
  const ip = await browser.newPage();
  await ip.setViewport({ width: 1280, height: 720 });
  ip.on('console', (m) => { if (m.type() === 'error') { errors.push(m.text()); console.log('   [error] ' + m.text()); } });
  ip.on('pageerror', (e) => { errors.push(e.message); console.log('   PAGEERROR ' + e.message); });
  await ip.goto(BASE + '?seed=3&warm=2&fps=60&bgfps=20&lightning=0', { waitUntil: 'load' });
  await ip.waitForFunction(() => window.RAIN && (window.RAIN.ready || window.RAIN.error), { timeout: 120000 });
  await ip.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 640; c.height = 360;
    const g = c.getContext('2d');
    const gr = g.createLinearGradient(0, 0, 640, 360);
    gr.addColorStop(0, '#1b2a6b'); gr.addColorStop(0.5, '#c2477a'); gr.addColorStop(1, '#f2b950');
    g.fillStyle = gr; g.fillRect(0, 0, 640, 360);
    RAIN.renderer.setImage(c);
  });
  await sleep(300);
  const i1 = await ip.evaluate(() => ({ f: RAIN.stats().frame, b: RAIN.renderer.stats().backgroundRenders }));
  await sleep(1000);
  const i2 = await ip.evaluate(() => ({ f: RAIN.stats().frame, b: RAIN.renderer.stats().backgroundRenders }));
  const ifd = i2.f - i1.f, ibd = i2.b - i1.b;
  check(ifd >= 45, 'still image bgfps=20: frame delta over 1 s >= 45', ifd);
  check(ibd <= 1, 'still image bgfps=20: backgroundRenders delta over 1 s <= 1', ibd);

  await ip.evaluate(() => RAIN.flash());
  const lf1 = await ip.evaluate(() => ({ f: RAIN.stats().frame, b: RAIN.renderer.stats().backgroundRenders }));
  await sleep(500);
  const lf2 = await ip.evaluate(() => ({ f: RAIN.stats().frame, b: RAIN.renderer.stats().backgroundRenders }));
  const ffd = lf2.f - lf1.f, fbd = lf2.b - lf1.b;
  check(fbd >= 0.8 * ffd, 'still image flash: backgroundRenders delta >= 0.8 x frame delta over 0.5 s', { frames: ffd, bg: fbd });

  await sleep(3000);   // let the flash end
  const pbd = await ip.evaluate(async () => {
    const before = RAIN.renderer.stats().backgroundRenders;
    RAIN.setParams({ bokehSize: 1.2 });
    await new Promise((r) => setTimeout(r, 300));
    return RAIN.renderer.stats().backgroundRenders - before;
  });
  check(pbd === 1, 'still image: setParams({bokehSize}) raises backgroundRenders by exactly 1 within 300 ms', pbd);
  check(await ip.evaluate(() => RAIN.error) === null, 'RAIN.error === null on still-image page');
  await ip.close();

  // Capture mode refreshes the background every render regardless of bgfps (deterministic screenshots).
  const cb = await browser.newPage();
  await cb.setViewport({ width: 1280, height: 720 });
  cb.on('console', (m) => { if (m.type() === 'error') { errors.push(m.text()); console.log('   [error] ' + m.text()); } });
  cb.on('pageerror', (e) => { errors.push(e.message); console.log('   PAGEERROR ' + e.message); });
  await cb.goto(BASE + '?capture=1&seed=3&bgfps=5', { waitUntil: 'load' });
  await cb.waitForFunction(() => window.RAIN && (window.RAIN.ready || window.RAIN.error), { timeout: 120000 });
  const ca = await cb.evaluate(async () => {
    const r = [];
    for (let k = 0; k < 2; k++) {
      const before = RAIN.renderer.stats().backgroundRenders;
      await RAIN.advance(0.1);
      r.push(RAIN.renderer.stats().backgroundRenders - before);
    }
    return r;
  });
  check(ca[0] === 1 && ca[1] === 1, 'capture bgfps=5: each advance(0.1) raises backgroundRenders by 1', ca);
  check(await cb.evaluate(() => RAIN.error) === null, 'RAIN.error === null on capture bgfps page');
  await cb.close();

  check(errors.length === 0, 'no console errors', errors);
  await browser.close();
  console.log(failures ? failures + ' failure(s)' : 'all checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
