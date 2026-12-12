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
  // ---- buy button (the Mac app): invisible without a checkout link, a plain anchor with one.
  async function buyPage(url, viewport) {
    const p = await browser.newPage();
    await p.setViewport(viewport);
    p.on('console', (m) => { if (m.type() === 'error') { errors.push(m.text()); console.log('   [error] ' + m.text()); } });
    p.on('pageerror', (e) => { errors.push(e.message); console.log('   PAGEERROR ' + e.message); });
    await p.evaluateOnNewDocument((url) => {
      new MutationObserver((m, obs) => {
        const el = document.querySelector('meta[name="rg-buy-url"]');
        if (el) { el.setAttribute('content', url); obs.disconnect(); }
      }).observe(document, { childList: true, subtree: true });
    }, url);
    await p.goto(URL, { waitUntil: 'load' });
    await p.waitForFunction(() => window.RAIN && (window.RAIN.ready || window.RAIN.error), { timeout: 120000 });
    return p;
  }

  // a) configured https link: one anchor card, first in the panel body, sized like a card.
  const bp = await buyPage('https://example.com/checkout', { width: 1600, height: 900 });
  await sleep(500);
  const buy = await bp.evaluate(() => {
    const links = document.querySelectorAll('a.rg-buy');
    if (links.length !== 1) return { count: links.length };
    const a = links[0];
    const r = a.getBoundingClientRect();
    const bodyFirst = document.querySelector('.rg-body').firstElementChild;
    return {
      count: 1, href: a.getAttribute('href'), target: a.target, rel: a.rel,
      text: a.textContent.replace(/\s+/g, ' '),
      firstInBody: bodyFirst ? bodyFirst.contains(a) : false,
      collapsed: document.querySelector('.rg-ui').classList.contains('rg-collapsed'),
      box: { x: r.x, y: r.y, w: r.width, h: r.height },
      vw: innerWidth, vh: innerHeight,
    };
  });
  check(buy.count === 1, 'buy: exactly one a.rg-buy', buy.count);
  check(buy.href === 'https://example.com/checkout' && buy.target === '_blank' && /noopener/.test(buy.rel || ''),
    'buy: href/target/rel', { href: buy.href, target: buy.target, rel: buy.rel });
  check(/Rain on Glass for Mac/.test(buy.text || '') && /\$4\.99/.test(buy.text || ''), 'buy: title and price in the card', buy.text);
  check(buy.firstInBody === true, 'buy: inside the first child of .rg-body');
  check(buy.collapsed === false, 'buy: panel not collapsed');
  const inView = buy.box && buy.box.x >= 0 && buy.box.y >= 0 && buy.box.x + buy.box.w <= buy.vw && buy.box.y + buy.box.h <= buy.vh;
  check(!!inView && buy.box.w > 200 && buy.box.h >= 36 && buy.box.h <= 64, 'buy: card inside the viewport, card-sized', buy.box);

  // b) the panel does not swallow the click (native anchor activation).
  const swallow = await bp.evaluate(() => {
    const a = document.querySelector('a.rg-buy');
    let preventedAtBubble = null;
    const rec = (e) => { if (preventedAtBubble === null) preventedAtBubble = e.defaultPrevented; e.preventDefault(); };
    document.addEventListener('click', rec);
    a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    document.removeEventListener('click', rec);
    return preventedAtBubble;
  });
  check(swallow === false, 'buy: click reaches the anchor unprevented', swallow);

  // c) app keys still pass through with the link focused.
  await bp.evaluate(() => document.querySelector('a.rg-buy').focus());
  await bp.keyboard.press('h');
  await sleep(300);
  check(await bp.evaluate(() => document.querySelector('.rg-ui').classList.contains('rg-hidden')), 'buy: H hides the UI with the link focused');
  await bp.keyboard.press('h');
  await sleep(300);
  check(await bp.evaluate(() => !document.querySelector('.rg-ui').classList.contains('rg-hidden')), 'buy: H shows the UI again');

  // d) screenshots for review.
  await bp.screenshot({ path: path.join(ROOT, 'out/ui/app-buy.png') });
  await bp.close();

  const zp = await buyPage('https://example.com/checkout', { width: 900, height: 700, deviceScaleFactor: 2 });
  await sleep(500);
  const clip = await zp.evaluate(() => {
    const r = document.querySelector('.rg-panel').getBoundingClientRect();
    return { x: Math.max(0, Math.floor(r.x) - 8), y: Math.max(0, Math.floor(r.y) - 8),
      width: Math.ceil(r.width) + 16, height: Math.ceil(r.height) + 16 };
  });
  await zp.screenshot({ path: path.join(ROOT, 'out/ui/app-buy-zoom.png'), clip });
  await zp.hover('a.rg-buy');
  await sleep(300);
  await zp.screenshot({ path: path.join(ROOT, 'out/ui/app-buy-hover.png'), clip });
  await zp.close();

  // e) empty or non-https links show nothing.
  {
    const errBefore = errors.length;
    const ep = await buyPage('', { width: 1600, height: 900 });
    await sleep(300);
    check(await ep.evaluate(() => document.querySelector('.rg-buy')) === null, 'buy: no card without a checkout link');
    check(errors.length === errBefore, 'buy: no console errors without a checkout link');
    await ep.close();
  }
  for (const bad of ['http://example.com/checkout', 'javascript:alert(1)']) {
    const errBefore = errors.length;
    const xp = await buyPage(bad, { width: 1600, height: 900 });
    await sleep(300);
    check(await xp.evaluate(() => document.querySelector('.rg-buy')) === null, 'buy: no card for ' + bad.split(':')[0] + ' url');
    check(errors.length === errBefore, 'buy: no console errors with ' + bad.split(':')[0] + ' url');
    await xp.close();
  }

  // f) the buyer download card: an invalid session token degrades to the receipt fallback.
  {
    const errBefore = errors.length;
    const dp = await browser.newPage();
    await dp.setViewport({ width: 1600, height: 900 });
    dp.on('pageerror', (e) => { errors.push(e.message); console.log('   PAGEERROR ' + e.message); });
    await dp.goto(URL + '&customer_session_token=bogus-token', { waitUntil: 'load' });
    await dp.waitForFunction(() => window.RAIN && (window.RAIN.ready || window.RAIN.error), { timeout: 120000 });
    await sleep(2500);
    const dl = await dp.evaluate(() => {
      const card = document.querySelector('.rg-dl');
      return {
        stripped: !location.search.includes('customer_session_token'),
        stored: localStorage.getItem('rg-order-token') === 'bogus-token',
        isAnchor: card ? card.tagName === 'A' : null,
        isStatic: card ? card.classList.contains('rg-dl-static') : null,
        sub: card ? card.querySelector('.rg-buy-sub').textContent : null,
        noBuy: !document.querySelector('a.rg-buy:not(.rg-dl)'),
      };
    });
    check(dl.stripped && dl.stored, 'download: token stripped from the URL, kept in localStorage', dl);
    check(dl.isStatic === true && /email receipt/.test(dl.sub || ''), 'download: invalid token falls back to the receipt message', dl.sub);
    check(dl.noBuy, 'download: the buy card is replaced for buyers');
    check(errors.length === errBefore, 'download: no console errors with an invalid token');
    await dp.close();
  }

  check(errors.length === 0, 'no console errors', errors);
  await browser.close();
  console.log(failures ? failures + ' failure(s)' : 'all checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
