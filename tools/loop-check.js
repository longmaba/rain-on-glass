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

  const bi1 = await page.evaluate(() => RAIN.stats().bloomInterval);
  check(bi1 === 1, 'stats().bloomInterval === 1 (default)', bi1);
  const fb1 = await page.evaluate(() => ({ f: RAIN.stats().frame, b: RAIN.renderer.stats().bloomRenders }));
  await sleep(500);
  const fb2 = await page.evaluate(() => ({ f: RAIN.stats().frame, b: RAIN.renderer.stats().bloomRenders }));
  check(fb2.b - fb1.b === fb2.f - fb1.f && fb2.f - fb1.f > 0, 'default: bloom drawn on every frame', { frames: fb2.f - fb1.f, bloom: fb2.b - fb1.b });

  // ui.update is not pushed while the panel is hidden (H toggles it).
  await page.evaluate(() => {
    const orig = RAIN.ui.update.bind(RAIN.ui);
    window.__uiUpdateCalls = 0;
    window.__uiUpdateOrig = orig;
    RAIN.ui.update = (...args) => { window.__uiUpdateCalls++; return orig(...args); };
  });
  await sleep(1000);
  const visCalls = await page.evaluate(() => window.__uiUpdateCalls);
  check(visCalls >= 2, 'panel visible: ui.update called >= 2 times in 1 s', visCalls);
  await page.keyboard.press('h');
  await sleep(300);
  const hiddenState = await page.evaluate(() => {
    window.__uiUpdateCalls = 0;
    const root = document.querySelector('#ui-root .rg-panel, #ui-root > *');
    return { cls: root ? root.className : null, display: root ? getComputedStyle(root).display : null };
  });
  await sleep(1000);
  const hidCalls = await page.evaluate(() => window.__uiUpdateCalls);
  console.log('   panel root after H: ' + JSON.stringify(hiddenState));
  check(hidCalls === 0, 'panel hidden with H: ui.update not called for 1 s', hidCalls);
  await page.keyboard.press('h');
  await sleep(300);
  await page.evaluate(() => { window.__uiUpdateCalls = 0; });
  await sleep(1000);
  const resCalls = await page.evaluate(() => window.__uiUpdateCalls);
  check(resCalls >= 2, 'panel shown again: ui.update resumes', resCalls);
  await page.evaluate(() => { RAIN.ui.update = window.__uiUpdateOrig; });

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
  await cb.goto(BASE + '?capture=1&seed=3&bgfps=5&bloomevery=2', { waitUntil: 'load' });
  await cb.waitForFunction(() => window.RAIN && (window.RAIN.ready || window.RAIN.error), { timeout: 120000 });
  const ca = await cb.evaluate(async () => {
    const r = [];
    for (let k = 0; k < 4; k++) {
      const before = RAIN.renderer.stats();
      await RAIN.advance(0.1);
      const after = RAIN.renderer.stats();
      r.push([after.backgroundRenders - before.backgroundRenders, after.bloomRenders - before.bloomRenders]);
    }
    return r;
  });
  check(ca.every((x) => x[0] === 1), 'capture bgfps=5: each advance(0.1) raises backgroundRenders by 1', ca);
  check(ca.every((x) => x[1] === 1), 'capture bloomevery=2: each advance(0.1) raises bloomRenders by 1', ca);
  check(await cb.evaluate(() => RAIN.error) === null, 'RAIN.error === null on capture bgfps page');
  await cb.close();

  // Bloom interval: pass 8 is redrawn with the background and otherwise on every 2nd render.
  const lp = await browser.newPage();
  await lp.setViewport({ width: 1280, height: 720 });
  lp.on('console', (m) => { if (m.type() === 'error') { errors.push(m.text()); console.log('   [error] ' + m.text()); } });
  lp.on('pageerror', (e) => { errors.push(e.message); console.log('   PAGEERROR ' + e.message); });
  await lp.goto(BASE + '?seed=3&warm=2&fps=60&bgfps=30&bloomevery=2&lightning=0', { waitUntil: 'load' });
  await lp.waitForFunction(() => window.RAIN && (window.RAIN.ready || window.RAIN.error), { timeout: 120000 });

  const INSTALL_LOG = `(() => {
    const R = RAIN.renderer, orig = R.render; window.__log = [];
    R.render = function (fi) { const b = this.backgroundRenders, m = this.bloomRenders; const r = orig.call(this, fi); window.__log.push([this.backgroundRenders - b, this.bloomRenders - m]); return r; };
  })()`;
  const PRIME = `(() => { const R = RAIN.renderer; for (let i = 0; i < 3; i++) { const b = R.bloomRenders; RAIN.advance(0); if (R.bloomRenders > b) return true; } return false; })()`;
  const GRADIENT = `(() => {
    const c = document.createElement('canvas');
    c.width = 640; c.height = 360;
    const g = c.getContext('2d');
    const gr = g.createLinearGradient(0, 0, 640, 360);
    gr.addColorStop(0, '#1b2a6b'); gr.addColorStop(0.5, '#c2477a'); gr.addColorStop(1, '#f2b950');
    g.fillStyle = gr; g.fillRect(0, 0, 640, 360);
    return c;
  })()`;

  const bi2 = await lp.evaluate(() => ({ rain: RAIN.stats().bloomInterval, renderer: RAIN.renderer.stats().bloomInterval }));
  check(bi2.rain === 2 && bi2.renderer === 2, 'stats().bloomInterval === 2 on both RAIN and renderer', bi2);

  // Running at 60 fps, bgfps 30: the bloom is on every background render and skipped in between, never missing one.
  await lp.evaluate(INSTALL_LOG);
  await sleep(2000);
  const runLog = await lp.evaluate(() => { const l = window.__log.slice(); delete RAIN.renderer.render; return l; });
  const nbShare = runLog.filter((e) => e[1] === 0).length / runLog.length;
  const bgNoBloom = runLog.filter((e) => e[0] === 1 && e[1] === 0).length;
  let twoSkip = 0;
  for (let i = 1; i < runLog.length; i++) if (runLog[i][1] === 0 && runLog[i - 1][1] === 0) twoSkip++;
  console.log('   running log: ' + runLog.length + ' renders, no-bloom share ' + nbShare.toFixed(2));
  check(runLog.length >= 90, 'bloom log: >= 90 renders in 2 s', runLog.length);
  check(bgNoBloom === 0, 'bloom log: no render redraws the background without the bloom', bgNoBloom);
  check(twoSkip === 0, 'bloom log: no two consecutive renders without bloom', twoSkip);
  check(nbShare >= 0.35, 'bloom log: renders without bloom >= 35%', nbShare);

  // Lightning forces the background, and the bloom with it, on (nearly) every render.
  await lp.evaluate(INSTALL_LOG);
  await lp.evaluate(() => RAIN.flash());
  await sleep(500);
  const flashLog = await lp.evaluate(() => { const l = window.__log.slice(); delete RAIN.renderer.render; return l; });
  const flashShare = flashLog.length ? flashLog.filter((e) => e[1] === 1).length / flashLog.length : 0;
  check(flashShare >= 0.8, 'flash: bloom drawn on >= 80% of the renders', { share: flashShare, renders: flashLog.length });
  await sleep(3000);   // let the flash end

  // Still image: no background redraws at all, so the bloom strictly alternates every 2nd render.
  await lp.evaluate(`RAIN.renderer.setImage(${GRADIENT})`);
  await sleep(300);
  await lp.evaluate(INSTALL_LOG);
  await sleep(1000);
  const stillLog = await lp.evaluate(() => { const l = window.__log.slice(); delete RAIN.renderer.render; return l; });
  const sBg = stillLog.filter((e) => e[0] === 1).length;
  const sNo = stillLog.filter((e) => e[1] === 0).length / stillLog.length;
  const sYes = 1 - sNo;
  let sTwo = 0;
  for (let i = 1; i < stillLog.length; i++) if (stillLog[i][1] === 0 && stillLog[i - 1][1] === 0) sTwo++;
  check(sBg <= 1, 'still image: background redraws <= 1 over 1 s', sBg);
  check(sTwo === 0, 'still image: no two consecutive renders without bloom', sTwo);
  check(sNo >= 0.45 && sYes >= 0.45, 'still image: bloom alternates (both shares >= 45%)', { without: sNo, with: sYes });

  // Suspended: exact synchronous counts.
  await lp.evaluate(() => RAIN.setSuspended(true));
  const plain = await lp.evaluate(() => {
    const R = RAIN.renderer, b = R.bloomRenders;
    for (let i = 0; i < 6; i++) RAIN.advance(0);
    return R.bloomRenders - b;
  });
  check(plain === 3, 'suspended: 6 x advance(0) draws the bloom exactly 3 times', plain);
  const forced = await lp.evaluate(() => {
    const R = RAIN.renderer, b = R.bloomRenders;
    for (const v of [0.31, 0.32, 0.33, 0.34]) RAIN.setParams({ fogAmount: v });
    return R.bloomRenders - b;
  });
  check(forced === 4, 'suspended: 4 parameter changes draw the bloom exactly 4 times', forced);

  const imgDelta = await lp.evaluate(`(() => {
    ${PRIME};
    const c = document.createElement('canvas');
    c.width = 640; c.height = 360;
    const g = c.getContext('2d');
    g.fillStyle = '#123456'; g.fillRect(0, 0, 640, 360);
    g.fillStyle = '#fedcba'; g.fillRect(100, 100, 200, 160);
    const b = RAIN.renderer.bloomRenders;
    RAIN.renderer.setImage(c);
    RAIN.advance(0);
    return RAIN.renderer.bloomRenders - b;
  })()`);
  check(imgDelta === 1, 'suspended: setImage + advance draws the bloom exactly once', imgDelta);

  const clrDelta = await lp.evaluate(`(() => {
    ${PRIME};
    const b = RAIN.renderer.bloomRenders;
    RAIN.renderer.clearImage();
    RAIN.advance(0);
    return RAIN.renderer.bloomRenders - b;
  })()`);
  check(clrDelta === 1, 'suspended: clearImage + advance draws the bloom exactly once', clrDelta);

  const ctrlDelta = await lp.evaluate(`(() => {
    ${PRIME};
    const b = RAIN.renderer.bloomRenders;
    RAIN.advance(0);
    return RAIN.renderer.bloomRenders - b;
  })()`);
  check(ctrlDelta === 0, 'suspended: an unchanged redraw right after a bloom redraw skips it', ctrlDelta);

  const wBefore = await lp.evaluate(() => RAIN.renderer.stats().width);
  await lp.evaluate(`(() => { ${PRIME}; })()`);
  await lp.evaluate(INSTALL_LOG);
  await lp.setViewport({ width: 1000, height: 600 });
  await sleep(500);
  const rsz = await lp.evaluate(() => { const l = window.__log.slice(); delete RAIN.renderer.render; return { log: l, width: RAIN.renderer.stats().width }; });
  check(rsz.log.length >= 1 && rsz.log[0][1] === 1, 'resize: the first render at the new size draws the bloom', rsz.log.slice(0, 3));
  check(rsz.width !== wBefore, 'resize: renderer width changed', { before: wBefore, after: rsz.width });

  // Back to running: setter clamps and the every-frame default.
  await lp.evaluate(() => RAIN.setSuspended(false));
  const rets = await lp.evaluate(() => [0, NaN, 2.4, 3, 100, 1].map((n) => RAIN.setBloomInterval(n)));
  check(JSON.stringify(rets) === JSON.stringify([1, 1, 2, 3, 8, 1]), 'setBloomInterval returns clamped interval', rets);
  check(await lp.evaluate(() => RAIN.stats().bloomInterval) === 1, 'stats().bloomInterval back to 1');
  const e1 = await lp.evaluate(() => ({ f: RAIN.stats().frame, b: RAIN.renderer.stats().bloomRenders }));
  await sleep(1000);
  const e2 = await lp.evaluate(() => ({ f: RAIN.stats().frame, b: RAIN.renderer.stats().bloomRenders }));
  check(e2.b - e1.b === e2.f - e1.f && e2.f - e1.f >= 45, 'interval 1: bloom delta === frame delta over 1 s', { frames: e2.f - e1.f, bloom: e2.b - e1.b });

  // Background on every frame: the bloom follows it whatever the interval.
  await lp.evaluate(() => { RAIN.setBloomInterval(2); RAIN.setBackgroundFps(0); });
  await sleep(300);
  const g1 = await lp.evaluate(() => ({ f: RAIN.stats().frame, b: RAIN.renderer.stats().bloomRenders }));
  await sleep(500);
  const g2 = await lp.evaluate(() => ({ f: RAIN.stats().frame, b: RAIN.renderer.stats().bloomRenders }));
  check(g2.b - g1.b === g2.f - g1.f, 'background on every frame: the bloom follows it', { frames: g2.f - g1.f, bloom: g2.b - g1.b });
  check(await lp.evaluate(() => RAIN.error) === null, 'RAIN.error === null on bloom page');
  await lp.close();

  check(errors.length === 0, 'no console errors', errors);
  await browser.close();
  console.log(failures ? failures + ' failure(s)' : 'all checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
