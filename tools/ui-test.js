#!/usr/bin/env node
// UI module self-test: screenshots + interaction checks + audio checks against out/ui/test.html.
//   node tools/ui-test.js [shots] [interact] [audio] [render]     (no args = all)
const path = require('path');
const fs = require('fs');
const { launch } = require('./chrome');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'out/ui');
const URL = 'file:///' + path.join(OUT, 'test.html').replace(/\\/g, '/');
const want = new Set(process.argv.slice(2));
const all = want.size === 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
function check(cond, msg, extra) {
  console.log((cond ? '  ok   ' : '  FAIL ') + msg + (extra !== undefined ? '  ' + JSON.stringify(extra) : ''));
  if (!cond) failures++;
}

async function open(browser, w, h, opts = {}) {
  const page = await browser.newPage();
  await page.setViewport({ width: w, height: h, deviceScaleFactor: opts.dpr || 1, isMobile: !!opts.mobile, hasTouch: !!opts.mobile });
  if (opts.reducedMotion) await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning' || process.env.VERBOSE) console.log('   [' + m.type() + '] ' + m.text()); });
  page.on('pageerror', (e) => { console.log('   PAGEERROR ' + e.message); failures++; });
  await page.goto(URL, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__ready === true);
  return page;
}

async function shots(browser) {
  console.log('shots');
  // Desktop (hint visible at ~2 s)
  let p = await open(browser, 1600, 900);
  await sleep(1800);
  await p.screenshot({ path: path.join(OUT, 'desktop.png') });
  // Hover + focus states
  await p.hover('.rg-chip[data-preset="Downpour"]');
  await p.keyboard.press('Tab');
  await sleep(300);
  // Expand every group to see all controls
  await p.evaluate(() => { for (const b of document.querySelectorAll('.rg-group-btn')) if (b.getAttribute('aria-expanded') === 'false') b.click(); });
  await p.evaluate(() => { document.querySelector('.rg-body').scrollTop = 99999; });
  await sleep(400);
  await p.screenshot({ path: path.join(OUT, 'desktop-all.png') });
  await p.mouse.click(200, 400);   // back to pointer modality (no focus ring on the round button)
  await p.evaluate(() => ui.setCollapsed(true));
  await sleep(500);
  await p.screenshot({ path: path.join(OUT, 'desktop-collapsed.png') });
  // close-up crop for detail review
  await p.evaluate(() => ui.setCollapsed(false));
  await p.evaluate(() => { for (const b of document.querySelectorAll('.rg-group-btn')) if (!/Rain|Glass/.test(b.textContent) && b.getAttribute('aria-expanded') === 'true') b.click(); document.querySelector('.rg-body').scrollTop = 0; });
  await sleep(500);
  await p.screenshot({ path: path.join(OUT, 'desktop-zoom.png'), clip: { x: 1600 - 340, y: 0, width: 340, height: 900 } });
  await p.close();

  // Desktop zoomed at DPR 2 for crisp detail
  p = await open(browser, 900, 700, { dpr: 2 });
  await sleep(600);
  await p.screenshot({ path: path.join(OUT, 'desktop-dpr2.png'), clip: { x: 900 - 330, y: 0, width: 330, height: 700 } });
  await p.close();

  // Overlays: loading indicator and error panel (as main.js fills them)
  p = await open(browser, 1200, 700);
  await p.evaluate(() => { ui.setVisible(false); document.getElementById('loading').hidden = false; });
  await sleep(900);
  await p.screenshot({ path: path.join(OUT, 'loading.png') });
  await p.evaluate(() => {
    document.getElementById('loading').hidden = true;
    const e = document.getElementById('error');
    e.textContent = 'Shader compile failed: glass.composite\n\nERROR: 0:212: \'refractDir\' : undeclared identifier\nERROR: 0:212: \'=\' : cannot convert from \'const float\' to \'highp 3-component vector of float\'\n\nThis browser/GPU could not build the effect. Try updating your graphics driver, or open the page in a recent Chrome, Edge or Firefox.';
    e.hidden = false;
  });
  await sleep(200);
  await p.screenshot({ path: path.join(OUT, 'error.png') });
  await p.close();

  // Mobile
  p = await open(browser, 390, 844, { dpr: 2, mobile: true });
  await sleep(1500);
  await p.screenshot({ path: path.join(OUT, 'mobile-collapsed.png') });
  await p.evaluate(() => ui.setCollapsed(false));
  await sleep(500);
  await p.screenshot({ path: path.join(OUT, 'mobile.png') });
  await p.close();
}

async function motion(browser) {
  console.log('motion');
  const p = await open(browser, 1200, 700, { reducedMotion: true });
  const r = await p.evaluate(() => {
    const cs = (sel, pseudo) => getComputedStyle(document.querySelector(sel), pseudo || null);
    return {
      hintAnim: cs('#hint').animationName, hintDelay: cs('#hint').animationDelay, hintOpacity: cs('#hint').opacity,
      panelTransition: cs('.rg-panel').transitionDuration, groupTransition: cs('.rg-group-body').transitionDuration,
    };
  });
  check(r.hintAnim === 'rg-hint-cut' && r.hintDelay === '8s' && r.hintOpacity === '1', 'reduced motion: hint shown, cut at 8 s (no fade)', r);
  check(/^0s(, 0s)*$/.test(r.panelTransition) && /^0s(, 0s)*$/.test(r.groupTransition), 'reduced motion: no UI transitions', r);
  await p.close();
  const q = await open(browser, 1200, 700);
  await sleep(10500);
  const gone = await q.evaluate(() => { const c = getComputedStyle(document.getElementById('hint')); return [c.opacity, c.visibility]; });
  check(gone[0] === '0' && gone[1] === 'hidden', 'hint fades out by itself (~9 s)', gone);
  await q.close();
}

async function interact(browser) {
  console.log('interact');
  const p = await open(browser, 1600, 900);
  const log = () => p.evaluate(() => window.__log.slice());
  const clear = () => p.evaluate(() => { window.__log.length = 0; window.__reached = { pointerdown: 0, pointermove: 0, wheel: 0, keys: [] }; });

  // structure
  const st = await p.evaluate(() => ({
    groups: [...document.querySelectorAll('.rg-group-btn')].map((b) => [b.textContent.trim(), b.getAttribute('aria-expanded')]),
    sliders: document.querySelectorAll('.rg-range input').length,
    toggles: document.querySelectorAll('.rg-switch').length,
    labelsBound: [...document.querySelectorAll('.rg-row label')].every((l) => document.getElementById(l.htmlFor)),
    schema: RG.PARAM_SCHEMA.length,
    chips: [...document.querySelectorAll('.rg-chip')].map((c) => c.textContent),
    contactVal: document.querySelector('[data-key="contactAngle"] .rg-val').textContent,
    maxDropletsVal: document.querySelector('[data-key="maxDroplets"] .rg-val').textContent,
    bokehSamplesVal: document.querySelector('[data-key="bokehSamples"] .rg-val').textContent,
    iorVal: document.querySelector('[data-key="ior"] .rg-val').textContent,
    windVal: document.querySelector('[data-key="wind"] .rg-val').textContent,
    stats: document.querySelector('.rg-foot').textContent.replace(/\s+/g, ' ').trim(),
    collapsedOpenIds: [...document.querySelectorAll('.rg-group-body')].map((b) => b.hasAttribute('inert')),
  }));
  console.log('   ' + JSON.stringify(st));
  check(st.sliders + st.toggles === st.schema, 'one control per schema entry');
  check(st.labelsBound, 'every label bound to an input');
  check(st.groups.every(([n, e]) => (e === 'true') === (n === 'Rain' || n === 'Glass')), 'only Rain and Glass expanded');
  check(st.contactVal === '58°' && st.maxDropletsVal === '16,000' && st.bokehSamplesVal === '96' && st.iorVal === '1.333' && st.windVal === '0.00', 'value formatting');
  check(/60 fps/.test(st.stats) && /132 drops/.test(st.stats) && /15\.9k droplets/.test(st.stats) && /9 sliding/.test(st.stats) && /3\.1 ms GPU/.test(st.stats), 'stats line', st.stats);

  // preset chip
  await clear();
  await p.click('.rg-chip[data-preset="Downpour"]');
  let L = await log();
  check(JSON.stringify(L) === JSON.stringify([['action', 'preset', 'Downpour']]), 'preset -> onAction', L);
  const after = await p.evaluate(() => ({
    pressed: document.querySelector('.rg-chip[data-preset="Downpour"]').getAttribute('aria-pressed'),
    ri: document.querySelector('[data-key="rainIntensity"] .rg-val').textContent,
    riInput: document.querySelector('#rg-p-rainIntensity').value,
  }));
  check(after.pressed === 'true' && after.ri === '0.95' && after.riInput === '0.95', 'preset reflected in controls + active chip', after);

  // pointer isolation
  await clear();
  const box = await (await p.$('.rg-panel')).boundingBox();
  await p.mouse.move(box.x + 60, box.y + 200);
  await p.mouse.down();
  await p.mouse.move(box.x + 80, box.y + 210);
  await p.mouse.up();
  await p.mouse.wheel({ deltaY: 40 });
  let R = await p.evaluate(() => window.__reached);
  check(R.pointerdown === 0 && R.wheel === 0, 'pointerdown/wheel inside panel do not reach window', R);
  await p.mouse.move(200, 400);
  await p.mouse.down();
  await p.mouse.up();
  R = await p.evaluate(() => window.__reached);
  check(R.pointerdown === 1, 'pointerdown on canvas reaches window', R);

  // slider mouse drag
  await clear();
  const sl = await (await p.$('#rg-p-fogAmount')).boundingBox();
  await p.mouse.move(sl.x + sl.width * 0.5, sl.y + sl.height / 2);
  await p.mouse.down();
  await p.mouse.move(sl.x + sl.width * 0.25, sl.y + sl.height / 2, { steps: 5 });
  await p.mouse.up();
  L = await log();
  const lastFog = L.filter((e) => e[1] === 'fogAmount').pop();
  check(L.length >= 2 && lastFog && Math.abs(lastFog[2] - 0.25) < 0.04, 'slider drag fires onChange', lastFog);
  await sleep(50);
  const focusAfterDrag = await p.evaluate(() => document.activeElement === document.body);
  check(focusAfterDrag, 'focus released after a pointer interaction');

  // keyboard: arrows stay in panel, app keys pass through
  await clear();
  await p.focus('#rg-p-rainIntensity');
  await p.keyboard.press('ArrowRight');
  await p.keyboard.press('h');           // test page toggles UI on H, like main.js
  await sleep(50);
  const hidden = await p.evaluate(() => document.querySelector('.rg-ui').classList.contains('rg-hidden'));
  await p.keyboard.press('h');
  R = await p.evaluate(() => window.__reached);
  L = await log();
  check(!R.keys.includes('ArrowRight') && R.keys.filter((k) => k === 'h').length >= 1, 'ArrowRight kept in panel, H passes through', R.keys);
  check(L.length === 1 && L[0][1] === 'rainIntensity' && Math.abs(L[0][2] - 0.96) < 1e-9, 'ArrowRight adjusts slider', L);
  check(hidden, 'H hides UI via window handler');

  // Space on a focused button: no click, propagates to app
  await clear();
  await p.evaluate(() => ui.setVisible(true));
  await p.focus('.rg-btn[data-act="flash"]');
  await p.keyboard.press('Space');
  await sleep(50);
  L = await log();
  R = await p.evaluate(() => window.__reached);
  check(!L.some((e) => e[1] === 'flash') && R.keys.includes(' '), 'Space on focused button does not click it, reaches app', { L, keys: R.keys });
  await p.keyboard.press('Enter');
  L = await log();
  check(L.some((e) => e[1] === 'flash'), 'Enter activates button');
  await p.evaluate(() => ui.setPaused(false));

  // Enter toggles a switch
  await clear();
  await p.evaluate(() => { const b = [...document.querySelectorAll('.rg-group-btn')].find((x) => /Scene/.test(x.textContent)); b.click(); });
  await sleep(300);
  await p.focus('#rg-p-lightning');
  await p.keyboard.press('Enter');
  L = await log();
  check(L.length === 1 && L[0][1] === 'lightning' && L[0][2] === false, 'Enter toggles switch', L);

  // group toggle aria-expanded
  const exp = await p.evaluate(() => { const b = [...document.querySelectorAll('.rg-group-btn')].find((x) => /Optics/.test(x.textContent)); b.click(); return [b.getAttribute('aria-expanded'), document.getElementById(b.getAttribute('aria-controls')).hasAttribute('inert')]; });
  check(exp[0] === 'true' && exp[1] === false, 'group toggle sets aria-expanded and removes inert', exp);

  // double-click label resets to default and fires onChange
  await clear();
  await p.click('label[for="rg-p-rainIntensity"]', { count: 2 });
  L = await log();
  const ri = L.filter((e) => e[1] === 'rainIntensity').pop();
  check(ri && ri[2] === 0.55, 'double-click label resets to default + onChange', L);

  // refresh(): no echo
  await clear();
  const rf = await p.evaluate(() => { params.fogAmount = 0.2; params.lightning = true; params.maxDroplets = 30000; ui.refresh(); return [document.querySelector('[data-key="fogAmount"] .rg-val').textContent, document.querySelector('#rg-p-lightning').checked, document.querySelector('[data-key="maxDroplets"] .rg-val').textContent, window.__log.length]; });
  check(rf[0] === '0.20' && rf[1] === true && rf[2] === '30,000' && rf[3] === 0, 'refresh() syncs controls without onChange', rf);

  // buttons
  await clear();
  for (const act of ['pause', 'reset', 'clearImage', 'screenshot', 'fullscreen']) await p.click(`[data-act="${act}"]`);
  L = await log();
  check(JSON.stringify(L.map((e) => e[1])) === JSON.stringify(['pause', 'reset', 'clearImage', 'screenshot', 'fullscreen']), 'action buttons', L);
  check(L[0][2] === true, 'pause payload = new state');
  const pauseLbl = await p.evaluate(() => document.querySelector('[data-act="pause"]').textContent);
  check(pauseLbl === 'Resume', 'pause button reflects state', pauseLbl);
  await p.evaluate(() => ui.update({ fps: 59, paused: false }));
  check((await p.evaluate(() => document.querySelector('[data-act="pause"]').textContent)) === 'Pause', 'update({paused}) syncs pause button');

  // sound header button fires onChange('audio')
  await clear();
  await p.click('[data-act="sound"]');
  L = await log();
  check(L.length === 1 && L[0][1] === 'audio' && L[0][2] === true && (await p.evaluate(() => document.querySelector('#rg-p-audio').checked)), 'header sound button toggles audio param', L);

  // file input
  await clear();
  const [chooser] = await Promise.all([p.waitForFileChooser(), p.click('[data-act="loadImage"]')]);
  await chooser.accept([path.join(OUT, 'desktop.png')].filter(fs.existsSync).concat(fs.existsSync(path.join(OUT, 'desktop.png')) ? [] : [__filename]));
  await sleep(100);
  L = await log();
  check(L.length === 1 && L[0][1] === 'loadImage' && /^File:/.test(L[0][2]), 'loadImage passes File', L);

  // collapse / expand / visibility
  const cv = await p.evaluate(() => {
    const r = [];
    document.querySelector('[data-act="collapse"]').click();
    r.push(ui.collapsed, document.querySelector('.rg-panel').hasAttribute('inert'), document.querySelector('.rg-fab').getAttribute('aria-expanded'));
    document.querySelector('.rg-fab').click();
    r.push(ui.collapsed, document.querySelector('.rg-panel').hasAttribute('inert'));
    r.push(ui.toggle(), ui.toggle());
    return r;
  });
  check(JSON.stringify(cv) === JSON.stringify([true, true, 'false', false, false, false, true]), 'collapse/expand/toggle', cv);

  // update() is cheap & robust to odd input
  const odd = await p.evaluate(() => { ui.update(null); ui.update({}); ui.update({ fps: NaN, drops: Infinity, sim: { droplets: 12 }, renderer: { gpuMs: 0.42 } }); return document.querySelector('.rg-foot').textContent.replace(/\s+/g, ' ').trim(); });
  check(/12 droplets/.test(odd) && /0\.4 ms GPU/.test(odd), 'update() tolerates odd/nested stats', odd);
  await p.close();
}

async function audio(browser) {
  console.log('audio');
  const p = await open(browser, 800, 600);
  const r = await p.evaluate(async () => {
    const out = {};
    const a = new RG.Audio();
    out.available = a.available;
    a.setVolume(0.5);
    a.setIntensity(0.6);
    // tap the output to prove it is not silent
    out.started = await a.start();
    out.state1 = a.ctx.state;
    const an = a.ctx.createAnalyser();
    an.fftSize = 4096;
    a._fade.connect(an);
    await new Promise((r) => setTimeout(r, 1700));      // past the 1.5 s fade-in
    const buf = new Float32Array(an.fftSize);
    an.getFloatTimeDomainData(buf);
    let s = 0, pk = 0;
    for (const v of buf) { s += v * v; pk = Math.max(pk, Math.abs(v)); }
    out.rmsDb = 20 * Math.log10(Math.sqrt(s / buf.length) + 1e-12);
    out.peak = pk;
    // rate limiting: 500 calls in a tight loop
    const before = a.stats().impactsAccepted;
    let ok = 0;
    const t0 = performance.now();
    for (let i = 0; i < 500; i++) if (a.impact(Math.random(), Math.random())) ok++;
    out.loopMs = performance.now() - t0;
    out.loopAccepted = ok;
    out.loopCounter = a.stats().impactsAccepted - before;
    // sustained: 1 call/ms for 1 s -> ~30 accepted
    let ok2 = 0;
    const t1 = performance.now();
    await new Promise((res) => {
      const id = setInterval(() => {
        for (let i = 0; i < 4; i++) if (a.impact(Math.random(), Math.random())) ok2++;
        if (performance.now() - t1 > 1000) { clearInterval(id); res(); }
      }, 1);
    });
    out.sustainedPerSec = ok2 / ((performance.now() - t1) / 1000);
    out.thunder = a.thunder(0.2, 1.0);
    out.thunder2 = a.thunder(0.5, 0.3);
    a.setIntensity(0.95); a.setIntensity(NaN); a.setVolume(-3); a.setVolume(0.6);
    a.impact(NaN, undefined);
    await new Promise((r) => setTimeout(r, 1500));
    out.statsMid = a.stats();
    await a.stop();
    out.stateAfterStop = a.ctx.state;
    out.restart = await a.start();
    out.stateRestart = a.ctx.state;
    await a.stop();
    out.stateFinal = a.ctx.state;
    out.statsEnd = a.stats();
    // A context that throws on every call: start() must fail soft and everything else no-op.
    const b = new RG.Audio({ context: { get sampleRate() { throw new Error('boom'); }, createGain() { throw new Error('boom'); } } });
    let threw = false;
    try {
      out.badStart = await b.start();
      b.impact(0.5, 0.5); b.thunder(1, 1); b.setVolume(0.2); b.setIntensity(0.3); await b.stop();
      out.badStats = b.stats();
    } catch (e) { threw = e.message; }
    out.badThrew = threw;
    return out;
  });
  console.log('   ' + JSON.stringify(r));
  check(r.available && r.started === true && r.state1 === 'running', 'start() -> running');
  check(r.rmsDb > -45 && r.rmsDb < -8 && r.peak < 1, 'output audible and not clipping', { rmsDb: r.rmsDb, peak: r.peak });
  check(r.loopAccepted <= 7 && r.loopAccepted >= 1 && r.loopCounter === r.loopAccepted, '500-call loop rate-limited', r.loopAccepted);
  check(r.sustainedPerSec > 24 && r.sustainedPerSec < 40, 'sustained impact rate ~30/s', r.sustainedPerSec);
  check(r.thunder === true && r.thunder2 === true, 'thunder accepted');
  check(r.stateAfterStop === 'suspended' && r.stateRestart === 'running' && r.stateFinal === 'suspended', 'stop/start/stop states', [r.stateAfterStop, r.stateRestart, r.stateFinal]);
  check(r.badThrew === false && r.badStart === false, 'broken context: no throw, no-ops', r.badStats);

  // Truly absent WebAudio: fresh page with AudioContext removed before audio.js loads.
  const q = await browser.newPage();
  q.on('pageerror', (e) => { console.log('   PAGEERROR ' + e.message); failures++; });
  await q.evaluateOnNewDocument(() => { window.AudioContext = undefined; window.webkitAudioContext = undefined; });
  await q.goto(URL, { waitUntil: 'load' });
  const n = await q.evaluate(async () => {
    const a = new RG.Audio();
    const s = await a.start();
    a.impact(0.5, 0.5); a.thunder(0, 1); a.setVolume(1); a.setIntensity(1); await a.stop();
    return { supported: RG.Audio.supported, available: a.available, started: s, running: a.running };
  });
  check(n.supported === false && n.available === false && n.started === false && n.running === false, 'no WebAudio: silent no-ops', n);
  await q.close();
  await p.close();
}

// Offline render of the soundscape to WAV for listening / metering.
async function render(browser) {
  console.log('render');
  const p = await open(browser, 400, 300);
  const jobs = [
    { name: 'rain_light', secs: 12, intensity: 0.2, impacts: 0, thunder: null },
    { name: 'rain_default', secs: 12, intensity: 0.55, impacts: 0, thunder: null },
    { name: 'rain_heavy', secs: 12, intensity: 0.95, impacts: 0, thunder: null },
    { name: 'impacts_only', secs: 6, intensity: 0.0, impacts: 40, thunder: null, solo: ['impacts'] },
    { name: 'thunder_near', secs: 12, intensity: 0.0, impacts: 0, thunder: [0.5, 1.0], solo: ['thunder'] },
    { name: 'thunder_far', secs: 12, intensity: 0.0, impacts: 0, thunder: [0.5, 0.25], solo: ['thunder'] },
    { name: 'mix_storm', secs: 16, intensity: 0.8, impacts: 160, thunder: [5, 0.85] },
    { name: 'solo_patter', secs: 8, intensity: 0.55, impacts: 0, thunder: null, solo: ['pat'] },
    { name: 'solo_ticks', secs: 8, intensity: 0.55, impacts: 0, thunder: null, solo: ['ticks'] },
    { name: 'solo_hiss', secs: 8, intensity: 0.55, impacts: 0, thunder: null, solo: ['hiss'] },
    { name: 'solo_wash', secs: 8, intensity: 0.55, impacts: 0, thunder: null, solo: ['wash', 'rum'] },
  ];
  const only = process.env.RENDER_ONLY ? process.env.RENDER_ONLY.split(',') : null;
  for (const job of jobs) {
    if (only && !only.includes(job.name)) continue;
    const b64 = await p.evaluate(async (job) => {
      const sr = 48000;
      const oc = new OfflineAudioContext(2, Math.floor(job.secs * sr), sr);
      const a = new RG.Audio({ context: oc });
      a.setVolume(0.6);
      a.setIntensity(job.intensity);
      await a.start();
      if (job.solo) {   // mute every layer not listed in job.solo
        const layers = { hiss: [a._hissGain], pat: [a._pat1, a._pat2], wash: [a._washGain], rum: [a._rumGain],
          ticks: [a._tickBus], impacts: [a._impBus], thunder: [a._thunderBus] };
        for (const k in layers) if (!job.solo.includes(k)) for (const g of layers[k]) { g.gain.cancelScheduledValues(0); g.gain.value = 0; }
      }
      for (let i = 0; i < job.impacts; i++) a._impactAt(0.3 + Math.random() * (job.secs - 0.6), Math.random(), Math.pow(Math.random(), 1.5));
      if (job.thunder) a.thunder(job.thunder[0], job.thunder[1]);
      const buf = await oc.startRendering();
      // 16-bit PCM WAV
      const n = buf.length, ch = 2;
      const dv = new DataView(new ArrayBuffer(44 + n * ch * 2));
      const W = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
      W(0, 'RIFF'); dv.setUint32(4, 36 + n * ch * 2, true); W(8, 'WAVE'); W(12, 'fmt ');
      dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, ch, true); dv.setUint32(24, sr, true);
      dv.setUint32(28, sr * ch * 2, true); dv.setUint16(32, ch * 2, true); dv.setUint16(34, 16, true); W(36, 'data'); dv.setUint32(40, n * ch * 2, true);
      const L = buf.getChannelData(0), R = buf.getChannelData(1);
      let o = 44, peak = 0;
      for (let i = 0; i < n; i++) {
        const l = Math.max(-1, Math.min(1, L[i])), r = Math.max(-1, Math.min(1, R[i]));
        peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
        dv.setInt16(o, l * 32767, true); dv.setInt16(o + 2, r * 32767, true); o += 4;
      }
      const bytes = new Uint8Array(dv.buffer);
      let s = '';
      for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return { b64: btoa(s), peak, stats: a.stats() };
    }, job);
    const file = path.join(OUT, job.name + '.wav');
    fs.writeFileSync(file, Buffer.from(b64.b64, 'base64'));
    console.log('   wrote ' + file + '  peak=' + b64.peak.toFixed(3) + '  ticks=' + b64.stats.ticks);
    check(b64.peak < 1.0, job.name + ' does not clip', b64.peak);
  }
  await p.close();
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await launch();
  try {
    if (all || want.has('shots')) await shots(browser);
    if (all || want.has('interact')) await interact(browser);
    if (all || want.has('motion')) await motion(browser);
    if (all || want.has('audio')) await audio(browser);
    if (all || want.has('render')) await render(browser);
  } finally {
    await browser.close();
  }
  console.log(failures ? failures + ' failure(s)' : 'all checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
