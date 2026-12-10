#!/usr/bin/env node
// UI module: live (non-capture) integration check against the real app (index.html + main.js).
const path = require('path');
const { launch } = require('./chrome');
const ROOT = path.resolve(__dirname, '..');
const URL = 'file:///' + path.join(ROOT, 'index.html').replace(/\\/g, '/') + '?seed=3&warm=4';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(c, m, x) { console.log((c ? '  ok   ' : '  FAIL ') + m + (x !== undefined ? '  ' + JSON.stringify(x) : '')); if (!c) failures++; }

(async () => {
  const browser = await launch();
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 900 });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') { errors.push(m.text()); console.log('   [error] ' + m.text()); } });
  page.on('pageerror', (e) => { errors.push(e.message); console.log('   PAGEERROR ' + e.message); });
  await page.goto(URL, { waitUntil: 'load' });
  await page.waitForFunction(() => window.RAIN && (window.RAIN.ready || window.RAIN.error), { timeout: 120000 });
  await sleep(1500);
  const s1 = await page.evaluate(() => ({
    err: RAIN.error, loadingHidden: document.getElementById('loading').hidden,
    foot: document.querySelector('.rg-foot').textContent.replace(/\s+/g, ' ').trim(),
  }));
  check(!s1.err && s1.loadingHidden, 'app ready, loading hidden', s1.err);
  check(/\d+ fps/.test(s1.foot) && /\d+ drops/.test(s1.foot), 'stats line updates from main.js', s1.foot);

  // Sound on via the header button (a real click = user gesture)
  await page.click('[data-act="sound"]');
  await sleep(1800);
  const a = await page.evaluate(() => (RAIN.audio ? RAIN.audio.stats() : null));
  check(a && a.state === 'running' && a.running, 'audio started from the panel', a && { state: a.state, ticks: a.ticks, impacts: a.impactsAccepted });
  await sleep(1500);
  const a2 = await page.evaluate(() => RAIN.audio.stats());
  check(a2.ticks > 0, 'micro-ticks scheduled while running', { ticks: a2.ticks, impactsAccepted: a2.impactsAccepted, dropped: a2.impactsDropped });

  // Slider focus must not swallow global keys
  await page.click('#rg-p-rainIntensity');
  await page.keyboard.press('Space');
  await sleep(300);
  const p1 = await page.evaluate(() => [document.querySelector('[data-act="pause"]').textContent, RAIN.stats ? RAIN.stats().paused : null]);
  check(p1[0] === 'Resume' && p1[1] === true, 'Space pauses with a slider focused; button says Resume', p1);
  await page.keyboard.press('Space');
  await page.keyboard.press('h');
  await sleep(300);
  const hidden = await page.evaluate(() => [document.querySelector('.rg-ui').classList.contains('rg-hidden'), document.getElementById('hint').hidden]);
  check(hidden[0] === true, 'H hides the UI', hidden);
  await page.keyboard.press('h');
  await sleep(300);
  await page.screenshot({ path: path.join(ROOT, 'out/ui/app-live.png') });

  // Sound off -> suspended after the fade
  await page.click('[data-act="sound"]');
  await sleep(1400);
  const a3 = await page.evaluate(() => RAIN.audio.stats());
  check(a3.state === 'suspended' && !a3.running, 'audio stopped from the panel', a3.state);
  check(errors.length === 0, 'no console errors', errors);
  await browser.close();
  console.log(failures ? failures + ' failure(s)' : 'all checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
