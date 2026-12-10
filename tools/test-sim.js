#!/usr/bin/env node
/* Tests for RG.Sim (js/sim.js).  Run from anywhere:  node tools/test-sim.js
 *
 * Loads js/params.js + js/sim.js into a vm context with a `window` shim (exactly how a browser
 * would see them: classic scripts, `window.RG`). Exits non-zero on any failure.
 *
 * Covers: API shape, finiteness/ranges of every instance/stamp/event over 60 s for 3 seeds x
 * all presets, capacity limits, determinism (bit-identical runs, reset() == fresh), volume
 * conservation of merges/coalescence/absorption/pearling, sliding + bead trails + stamps,
 * wipe() behaviour, resize(), robustness against garbage input, and step-time performance.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const QUICK = process.argv.includes('--quick');

function loadRG() {
  const ctx = { console, Math };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of ['js/params.js', 'js/sim.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), ctx, { filename: f });
  }
  return ctx.RG;
}
const RG = loadRG();

// ------------------------------------------------------------------------------------------
let failures = 0, passes = 0;
function ok(cond, msg) {
  if (cond) { passes++; return true; }
  failures++;
  console.log('  FAIL: ' + msg);
  return false;
}
function section(name) { console.log('\n== ' + name); }
const ASPECT = 16 / 9;

function makeSim(seed, params, heightPx) {
  const sim = new RG.Sim({ seed });
  sim.resize(ASPECT, heightPx || 1080);
  const p = RG.defaultParams();
  Object.assign(p, params || {});
  sim.setParams(p);
  return { sim, p };
}

/** Validate one instance array; returns an error string or ''. */
function checkInstances(inst, label, maxCount) {
  if (!(inst && ArrayBuffer.isView(inst.data) && inst.data.BYTES_PER_ELEMENT === 4 && typeof inst.count === 'number')) return label + ': bad shape';
  if (inst.count < 0 || inst.count > maxCount) return `${label}: count ${inst.count} > ${maxCount}`;
  if (inst.data.length < inst.count * 8) return `${label}: data too short`;
  const d = inst.data;
  for (let i = 0; i < inst.count; i++) {
    const o = i * 8;
    for (let k = 0; k < 8; k++) if (!Number.isFinite(d[o + k])) return `${label}[${i}][${k}] = ${d[o + k]}`;
    if (!(d[o + 2] > 0 && d[o + 2] < 0.1)) return `${label}[${i}] radius ${d[o + 2]}`;
    if (!(d[o + 3] >= 1 && d[o + 3] < 3)) return `${label}[${i}] stretch ${d[o + 3]}`;
    const len = Math.hypot(d[o + 4], d[o + 5]);
    if (Math.abs(len - 1) > 1e-3) return `${label}[${i}] dir not unit (${len})`;
    if (d[o + 5] > 0.01) return `${label}[${i}] dir points up (${d[o + 5]})`;
    if (!(d[o + 6] >= 0 && d[o + 6] <= 1)) return `${label}[${i}] seed ${d[o + 6]}`;
    if (!(d[o + 7] >= 0 && d[o + 7] <= 1)) return `${label}[${i}] grow ${d[o + 7]}`;
    if (d[o] < -0.2 || d[o] > ASPECT + 0.2 || d[o + 1] < -0.2 || d[o + 1] > 1.2) return `${label}[${i}] position out of domain (${d[o]}, ${d[o + 1]})`;
  }
  return '';
}
function checkStamps(st) {
  for (let i = 0; i < st.count; i++) {
    const o = i * 8;
    for (let k = 0; k < 8; k++) if (!Number.isFinite(st.data[o + k])) return `stamp[${i}][${k}] = ${st.data[o + k]}`;
    if (!(st.data[o + 4] > 0)) return `stamp[${i}] radius ${st.data[o + 4]}`;
    if (!(st.data[o + 5] >= 0 && st.data[o + 5] <= 1)) return `stamp[${i}] strength`;
    if (st.data[o + 6] !== 0 && st.data[o + 6] !== 1) return `stamp[${i}] kind ${st.data[o + 6]}`;
  }
  return '';
}

// ------------------------------------------------------------------------------------------
section('API shape');
{
  const { sim } = makeSim(1);
  for (const m of ['resize', 'setParams', 'step', 'wipe', 'reset', 'getDropInstances', 'getDropletInstances', 'consumeStamps', 'consumeEvents', 'stats']) {
    ok(typeof sim[m] === 'function', 'missing method ' + m);
  }
  sim.step(1 / 60);
  const d = sim.getDropInstances(), dl = sim.getDropletInstances(), st = sim.consumeStamps();
  ok(ArrayBuffer.isView(d.data) && d.data.BYTES_PER_ELEMENT === 4 && typeof d.count === 'number', 'getDropInstances shape');
  ok(typeof dl.version === 'number' && typeof dl.count === 'number' && dl.data.BYTES_PER_ELEMENT === 4, 'getDropletInstances shape');
  ok(st.data.BYTES_PER_ELEMENT === 4 && typeof st.count === 'number', 'consumeStamps shape');
  ok(Array.isArray(sim.consumeEvents()), 'consumeEvents returns an array');
  const s = sim.stats();
  ok(['drops', 'droplets', 'sliding'].every((k) => typeof s[k] === 'number'), 'stats shape');
  // version only changes when the data changes
  const v1 = sim.getDropletInstances().version, v2 = sim.getDropletInstances().version;
  ok(v1 === v2, 'droplet version stable without a step');
  sim.step(0.05);
  ok(sim.getDropletInstances().version !== v2, 'droplet version changes after mist spawns');
  // consume clears
  sim.step(1 / 60);
  sim.consumeStamps();
  ok(sim.consumeStamps().count === 0, 'consumeStamps clears');
  sim.consumeEvents();
  ok(sim.consumeEvents().length === 0, 'consumeEvents clears');
  console.log('  ok');
}

// ------------------------------------------------------------------------------------------
section('Finite + bounded over 60 s (3 seeds x presets)');
{
  const presets = [['default', {}]].concat(Object.entries(RG.PRESETS));
  const seeds = QUICK ? [7] : [1, 2, 3];
  const seconds = QUICK ? 20 : 60;
  for (const [name, preset] of presets) {
    for (const seed of seeds) {
      const { sim, p } = makeSim(seed, preset);
      let err = '';
      let maxDrops = 0, maxDroplets = 0, maxSliding = 0, stamps = 0, events = 0, maxEvStep = 0;
      for (let f = 0; f < seconds * 60 && !err; f++) {
        sim.step(1 / 60);
        const st = sim.consumeStamps();
        stamps += st.count;
        err = checkStamps(st);
        const ev = sim.consumeEvents();
        events += ev.length;
        if (ev.length > maxEvStep) maxEvStep = ev.length;
        for (const e of ev) {
          if (!['impact', 'merge', 'slide'].includes(e.type) || ![e.x, e.y, e.r].every(Number.isFinite)) { err = 'bad event ' + JSON.stringify(e); break; }
        }
        const s = sim.stats();
        maxDrops = Math.max(maxDrops, s.drops);
        maxDroplets = Math.max(maxDroplets, s.droplets);
        maxSliding = Math.max(maxSliding, s.sliding);
        if (s.droplets > p.maxDroplets) err = `droplets ${s.droplets} > maxDroplets ${p.maxDroplets}`;
        if (s.drops > 768) err = `drops ${s.drops} > 768`;
        if (!err && (f % 6 === 0 || f === seconds * 60 - 1)) {
          const di = sim.getDropInstances();
          err = checkInstances(di, 'drops', 768) ||
                checkInstances(sim.getDropletInstances(), 'droplets', p.maxDroplets);
          // shared number with optics: motion elongation of runners stays <= 1.35
          for (let i = 0; !err && i < di.count; i++) if (di.data[i * 8 + 3] > 1.35 + 1e-6) err = `drops[${i}] stretch ${di.data[i * 8 + 3]} > 1.35`;
        }
      }
      ok(!err, `${name} seed ${seed}: ${err}`);
      ok(maxEvStep <= 64, `${name} seed ${seed}: ${maxEvStep} events in one step (cap 64)`);
      if (!err) console.log(`  ${name.padEnd(16)} seed ${seed}: maxDrops ${maxDrops} maxDroplets ${maxDroplets} maxSliding ${maxSliding} stamps ${stamps} events ${events}`);
    }
  }
}

// ------------------------------------------------------------------------------------------
section('Determinism');
{
  function run(seed, frames, withReset) {
    const { sim } = makeSim(seed, RG.PRESETS['Downpour']);
    if (withReset) { for (let f = 0; f < 200; f++) sim.step(1 / 60); sim.wipe(0.3, 0.3, 0.6, 0.5, 0.04); sim.reset(); }
    const snaps = [];
    for (let f = 0; f < frames; f++) {
      // irregular dt sequence exercises the accumulator
      sim.step(f % 7 === 3 ? 0.023 : 1 / 60);
      if (f === 300) sim.wipe(0.5, 0.8, 0.9, 0.4, 0.035);
      if (f === 420) sim.setParams({ wind: 0.4 });
      const st = sim.consumeStamps();
      const ev = sim.consumeEvents();
      if (f % 50 === 49) {
        const d = sim.getDropInstances(), dl = sim.getDropletInstances();
        snaps.push({
          drops: Buffer.from(d.data.buffer, d.data.byteOffset, d.count * 32).toString('base64'),
          droplets: Buffer.from(dl.data.buffer, dl.data.byteOffset, dl.count * 32).toString('base64'),
          stamps: Buffer.from(st.data.buffer, st.data.byteOffset, st.count * 32).toString('base64'),
          events: JSON.stringify(ev),
        });
      }
    }
    return snaps;
  }
  const frames = QUICK ? 600 : 1200;
  const a = run(5, frames), b = run(5, frames), c = run(6, frames), r = run(5, frames, true);
  let same = a.length === b.length, sameReset = a.length === r.length;
  for (let k = 0; k < a.length; k++) {
    for (const key of ['drops', 'droplets', 'stamps', 'events']) {
      if (a[k][key] !== b[k][key]) same = false;
      if (a[k][key] !== r[k][key]) sameReset = false;
    }
  }
  ok(same, 'two runs with the same seed are bit-identical');
  ok(sameReset, 'reset() reproduces a fresh run bit-identically');
  ok(a[a.length - 1].drops !== c[c.length - 1].drops, 'different seeds differ');
  console.log('  ok');
}

// ------------------------------------------------------------------------------------------
section('Volume conservation');
{
  const quiet = { rainIntensity: 0, mistRate: 0 };
  // (a) two overlapping pinned drops coalesce on contact
  {
    const { sim } = makeSim(1, quiet);
    sim._addDrop(0.8, 0.5, 0.004, -1);
    sim._addDrop(0.806, 0.5, 0.0035, -1);
    const v0 = sim.totalVolume();
    sim.step(1 / 60);
    const v1 = sim.totalVolume();
    ok(sim.stats().drops === 1, `two overlapping drops merge (got ${sim.stats().drops})`);
    ok(Math.abs(v1 - v0) / v0 < 1e-12, `merge conserves volume (${v0} -> ${v1})`);
    const d = sim.getDropInstances().data;
    const expectR = Math.cbrt(0.004 ** 3 + 0.0035 ** 3);
    const expectX = (0.8 * 0.004 ** 3 + 0.806 * 0.0035 ** 3) / (0.004 ** 3 + 0.0035 ** 3);
    ok(Math.abs(d[2] - expectR) < 1e-6, `merged radius = cbrt(r1^3 + r2^3) (${d[2]} vs ${expectR})`);
    ok(Math.abs(d[0] - expectX) < 1e-6, `merged position is volume-weighted (${d[0]} vs ${expectX})`);
  }
  // (b) droplet coalescence + promotion
  {
    const { sim } = makeSim(1, quiet);
    sim._addDroplet(0.5, 0.5, 0.002, -1);
    sim._addDroplet(0.5022, 0.5, 0.0018, -1);
    const v = sim.totalVolume();
    ok(sim.stats().droplets === 1, 'overlapping droplets coalesce');
    const vExp = 0.002 ** 3 + 0.0018 ** 3;
    ok(Math.abs(v - vExp) / vExp < 1e-6, 'droplet coalescence conserves volume (float32 storage)');
    // grow it past the promotion radius -> becomes a drop
    sim._addDroplet(0.5, 0.501, 0.0078, -1);
    sim.step(1 / 120);
    ok(sim.stats().drops === 1 && sim.stats().droplets === 0, 'a droplet grown past ~PROMOTE_R (0.0075) is promoted to a drop');
  }
  // (b2) multi-pass coalescence where pass 2 finds a bigger droplet listed right before the pass-1
  //      survivor in the same hash cell (the survivor must not be revisited and merged twice).
  //      Spacing follows COALESCE = 1.1: s-j 4.1 mm > 1.1*3.5, blob-j 4.6 > 1.1*4.0, grown blob-j 4.45 < 1.1*4.25
  {
    const { sim } = makeSim(1, quiet);
    sim._addDroplet(0.505, 0.505, 0.0015, -1);    // s: pass-1 survivor
    sim._addDroplet(0.5091, 0.505, 0.002, -1);    // j: too far for s and for the new blob, close after pass 1
    ok(sim.stats().droplets === 2, 'setup: two separate droplets');
    sim._addDroplet(0.5045, 0.505, 0.002, -1);    // new blob: overlaps s, then (grown) j
    const v = sim.totalVolume(), vExp = 0.0015 ** 3 + 0.002 ** 3 + 0.002 ** 3;
    ok(sim.stats().droplets === 1 && Math.abs(v - vExp) / vExp < 1e-6,
      `multi-pass droplet coalescence conserves volume (${sim.stats().droplets} droplets, ${v.toExponential(5)} vs ${vExp.toExponential(5)})`);
  }
  // (a2) merge distance matches the rendered metaball union (u_support 1.35 bridges equal drops at
  //      d < 1.08 (r1 + r2)): drops with a 5 % dry gap merge; a 20 % gap stays two drops
  {
    const { sim } = makeSim(1, quiet);
    sim._addDrop(0.5, 0.5, 0.006, -1);
    sim._addDrop(0.5 + 1.05 * 0.011, 0.5, 0.005, -1);
    sim._addDrop(1.2, 0.5, 0.006, -1);
    sim._addDrop(1.2 + 1.2 * 0.011, 0.5, 0.005, -1);
    const v0 = sim.totalVolume();
    sim.step(1 / 60);
    ok(sim.stats().drops === 3, `drops within 1.1 (r1+r2) merge, beyond stay apart (got ${sim.stats().drops} drops, want 3)`);
    ok(Math.abs(sim.totalVolume() - v0) / v0 < 1e-12, 'gap merge conserves volume');
  }
  // (a3) a pinned drop that grows swallows the droplets its contact rule now reaches (bead-free halo)
  {
    const { sim } = makeSim(1, quiet);
    // ring at d = 0.015: outside contact for r = 0.0118 (1.1 * 0.0133 = 0.01463), inside once a blob
    // fed at the centre grows it to 0.01257 (1.1 * 0.01407 = 0.01548)
    const rd = 0.0015;
    for (let k = 0; k < 12; k++) {
      const a = k * Math.PI / 6, d = 0.015;
      sim._addDroplet(0.9 + Math.cos(a) * d, 0.5 + Math.sin(a) * d, rd, -1);
    }
    sim._addDrop(0.9, 0.5, 0.0118, -1);   // the ring does not touch it yet...
    sim.step(1 / 60);
    const n0 = sim.stats().droplets;
    sim._addDroplet(0.9, 0.5, 0.007, -1);   // ...until a blob feeds it (GREW)
    const v0 = sim.totalVolume();
    sim.step(1 / 60);
    ok(n0 >= 10 && sim.stats().droplets === 0, `grown pinned drop absorbs the droplets it now touches (${n0} -> ${sim.stats().droplets})`);
    ok(Math.abs(sim.totalVolume() - v0) / v0 < 1e-6, 'halo absorption conserves volume');
  }
  // (a4) a pinned drop fed at its edge grows toward the water: its centre moves by at most the radius
  //      gain (the far contact line stays pinned), never to the full volume-weighted centroid
  {
    const { sim } = makeSim(1, quiet);
    sim._addDrop(0.8, 0.5, 0.012, -1);
    sim.step(1 / 60);
    const before = sim.getDropInstances().data.slice(0, 3);
    sim._addDroplet(0.8 + 0.0145, 0.5, 0.0045, -1);       // touches its right edge
    const d = sim.getDropInstances().data;
    const shift = Math.hypot(d[0] - before[0], d[1] - before[1]), gain = d[2] - before[2];
    ok(sim.stats().drops === 1 && gain > 0 && shift <= gain + 1e-9 && d[0] > before[0],
      `pinned feed: shift ${(shift * 1e3).toFixed(3)} <= radius gain ${(gain * 1e3).toFixed(3)} (x1e-3), toward the water`);
  }
  // (c) a big sliding drop: pearls, sweeps droplets, merges a pinned drop. Water is conserved
  //     until it leaves the glass.
  {
    const { sim } = makeSim(3, quiet);
    sim._addDrop(0.9, 0.95, 0.026, -1);       // well above critical -> slides
    for (const px of [0.875, 0.9, 0.925]) sim._addDrop(px, 0.6, 0.0095, -1);   // pinned, in its way
    for (let k = 0; k < 400; k++) sim._addDroplet(0.85 + 0.1 * ((k * 0.618) % 1), 0.3 + 0.6 * ((k * 0.381) % 1), 0.0012, -1);
    const v0 = sim.totalVolume();
    const n0 = sim.stats().droplets;
    let minDrops = 9;
    for (let f = 0; f < 100; f++) { sim.step(1 / 60); minDrops = Math.min(minDrops, sim.stats().drops); }
    const v1 = sim.totalVolume();
    ok(sim.counters.merges >= 1, 'sliding drop merged the pinned drop in its path');
    ok(sim.counters.absorbed > 0, 'sliding drop absorbed droplets in its footprint');
    ok(sim.counters.beads > 0, 'sliding drop deposited trail beads');
    ok(Math.abs(v1 - v0) / v0 < 1e-6, `sweep/merge/pearl conserve volume (${v0.toExponential(6)} -> ${v1.toExponential(6)})`);
    console.log(`  droplets ${n0} -> ${sim.stats().droplets}, absorbed ${sim.counters.absorbed}, beads ${sim.counters.beads}, merges ${sim.counters.merges}`);
  }
}

// ------------------------------------------------------------------------------------------
section('Sliding, beads, stamps');
{
  // Controlled: one large drop on clean glass
  {
    const { sim } = makeSim(11, { rainIntensity: 0, mistRate: 0 });
    sim._addDrop(0.9, 0.9, 0.024, -1);
    const stamps = [];
    let slideEv = 0;
    for (let f = 0; f < 120; f++) {
      sim.step(1 / 60);
      const st = sim.consumeStamps();
      for (let i = 0; i < st.count; i++) stamps.push(Array.from(st.data.subarray(i * 8, i * 8 + 8)));
      slideEv += sim.consumeEvents().filter((e) => e.type === 'slide').length;
    }
    const d = sim.getDropInstances();
    const y = d.count ? d.data[1] : -1;
    ok(y < 0.75, `big drop slid down (y ${y.toFixed(3)})`);
    ok(slideEv === 1, `one 'slide' event (got ${slideEv})`);
    ok(stamps.length > 0 && stamps.every((s) => s[6] === 0 && s[5] === 1), 'drop stamps are kind 0, strength 1');
    ok(stamps.length <= 120, 'at most one stamp per moving drop per step');
    // stamps chain: each capsule starts where the previous ended
    let chained = true;
    for (let k = 1; k < stamps.length; k++) if (Math.hypot(stamps[k][0] - stamps[k - 1][2], stamps[k][1] - stamps[k - 1][3]) > 1e-6) chained = false;
    ok(chained, 'consecutive stamps form a continuous path');
    // beads lie along the path (inside the union of capsules widened by 1.5 drop radii)
    const dl = sim.getDropletInstances();
    ok(dl.count > 3, `beads deposited (${dl.count})`);
    let onPath = 0;
    for (let i = 0; i < dl.count; i++) {
      const px = dl.data[i * 8], py = dl.data[i * 8 + 1];
      let best = 1;
      for (const s of stamps) {
        const dx = s[2] - s[0], dy = s[3] - s[1], l2 = dx * dx + dy * dy;
        const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - s[0]) * dx + (py - s[1]) * dy) / l2)) : 0;
        best = Math.min(best, Math.hypot(px - s[0] - dx * t, py - s[1] - dy * t));
      }
      if (best < 0.03) onPath++;
    }
    ok(onPath >= dl.count * 0.9, `beads lie along the drop path (${onPath}/${dl.count})`);
  }
  // Shape state: stretch carries only motion elongation (the renderer owns the static sag)
  {
    // a drop that never slid outputs exactly 1, also after merging/feeding with other round water
    const { sim } = makeSim(12, { rainIntensity: 0, mistRate: 0 });
    sim._addDrop(0.6, 0.5, 0.012, -1);
    sim._addDrop(0.6 + 0.02, 0.5, 0.009, -1);          // merges with it
    for (let f = 0; f < 5 * 60; f++) {
      if (f === 60) sim._addDroplet(0.6, 0.515, 0.003, -1);   // feeds it
      sim.step(1 / 60);
    }
    const d = sim.getDropInstances();
    ok(d.count === 1 && d.data[3] === 1, `a drop that never slid has stretch === 1 after 5 s (${d.count} drops, stretch ${d.data[3]})`);
  }
  {
    // a runner that stops keeps its oval for a moment, then rounds off (< 1.05 within 10 s)
    const { sim } = makeSim(13, { rainIntensity: 0, mistRate: 0, trailAmount: 0 });
    sim._addDrop(0.9, 0.95, 0.026, -1);
    for (let f = 0; f < 45; f++) sim.step(1 / 60);     // running
    const st0 = sim.getDropInstances().data[3];
    sim.setParams({ slideThreshold: 3 });               // now far below critical: it stops and re-pins
    let stopF = -1, stAfter = 0, stEnd = 0, slid = true;
    for (let f = 0; f < 10 * 60; f++) {
      sim.step(1 / 60);
      const s = sim.stats();
      if (stopF < 0 && s.sliding === 0) stopF = f;
      if (stopF >= 0 && f === stopF + 7) stAfter = sim.getDropInstances().data[3];   // ~0.12 s later
    }
    stEnd = sim.getDropInstances().data[3];
    slid = st0 > 1.15;
    ok(slid, `the runner elongated while sliding (stretch ${st0.toFixed(3)})`);
    ok(stopF >= 0 && stAfter - 1 > 0.8 * (st0 - 1), `a stopped runner stays oval in the next frame (${st0.toFixed(3)} -> ${stAfter.toFixed(3)} 0.12 s after stopping)`);
    ok(stEnd < 1.05, `and rounds off within 10 s (stretch ${stEnd.toFixed(4)})`);
  }
  // Full scene: things actually slide, stamps flow, beads accumulate
  {
    const { sim } = makeSim(2, {});
    let maxSliding = 0, stamps = 0;
    for (let f = 0; f < 30 * 60; f++) {
      sim.step(1 / 60);
      stamps += sim.consumeStamps().count;
      sim.consumeEvents();
      maxSliding = Math.max(maxSliding, sim.stats().sliding);
    }
    ok(maxSliding > 0, 'drops slide in the default scene');
    ok(stamps > 100, `stamps emitted (${stamps})`);
    ok(sim.counters.beads > 100, `trail beads deposited (${sim.counters.beads})`);
    ok(sim.counters.slides > 5, `several slide episodes (${sim.counters.slides})`);
    // size distribution: many tiny, fewer medium, few large
    const all = [];
    for (const inst of [sim.getDropletInstances(), sim.getDropInstances()]) for (let i = 0; i < inst.count; i++) all.push(inst.data[i * 8 + 2]);
    const small = all.filter((r) => r < 0.002).length, med = all.filter((r) => r >= 0.002 && r < 0.006).length, big = all.filter((r) => r >= 0.006).length;
    ok(small > med && med > big && big > 5, `power-law-ish sizes (small ${small}, medium ${med}, large ${big})`);
    // size hierarchy: a few drops on sticky sites grow 2-3x past the normal critical radius
    const dropsR = []; { const di = sim.getDropInstances(); for (let i = 0; i < di.count; i++) { const y = di.data[i * 8 + 1]; if (y >= 0 && y <= 1) dropsR.push(di.data[i * 8 + 2]); } }
    const nBig = dropsR.filter((r) => r >= 0.02).length, rMax = Math.max(...dropsR);
    ok(nBig >= 5 && rMax >= 0.025, `size hierarchy: ${nBig} visible drops >= 2 % radius (want >= 5), max ${(rMax * 100).toFixed(2)} % (want >= 2.5 %)`);
    // no droplet budget spent outside the visible glass (+ mist pad)
    let off = 0; { const dl = sim.getDropletInstances(); for (let i = 0; i < dl.count; i++) { const x = dl.data[i * 8], y = dl.data[i * 8 + 1]; if (y > 1.0041 || y < -0.0041 || x < -0.0041 || x > ASPECT + 0.0041) off++; } }
    ok(off === 0, `no droplets outside the visible glass (${off})`);
    console.log(`  maxSliding ${maxSliding}, stamps ${stamps}, ${JSON.stringify(sim.counters)}`);
    console.log(`  sizes: <0.002 ${small}, 0.002-0.006 ${med}, >=0.006 ${big}`);
  }
}

// ------------------------------------------------------------------------------------------
section('wipe()');
{
  const { sim } = makeSim(4, { rainIntensity: 0.6 });
  for (let f = 0; f < 15 * 60; f++) { sim.step(1 / 60); sim.consumeStamps(); sim.consumeEvents(); }
  const x0 = 0.6, y0 = 0.35, x1 = 1.1, y1 = 0.6, rad = 0.045;
  const segDist = (px, py) => {
    const dx = x1 - x0, dy = y1 - y0, l2 = dx * dx + dy * dy;
    const t = Math.max(0, Math.min(1, ((px - x0) * dx + (py - y0) * dy) / l2));
    return Math.hypot(px - x0 - dx * t, py - y0 - dy * t);
  };
  const count = (inst, lo, hi) => { let n = 0; for (let i = 0; i < inst.count; i++) { const d = segDist(inst.data[i * 8], inst.data[i * 8 + 1]); if (d >= lo && d < hi) n++; } return n; };
  const inBefore = count(sim.getDropletInstances(), 0, rad) + count(sim.getDropInstances(), 0, rad);
  const edgeBefore = count(sim.getDropletInstances(), rad, rad + 0.006);
  const v0 = sim.getDropletInstances().version;
  sim.wipe(x0, y0, x1, y1, rad);
  const st = sim.consumeStamps();
  const inAfter = count(sim.getDropletInstances(), 0, rad) + count(sim.getDropInstances(), 0, rad);
  const edgeAfter = count(sim.getDropletInstances(), rad, rad + 0.006);
  ok(inBefore > 50, `region had water before the wipe (${inBefore})`);
  ok(inAfter === 0, `wipe cleared every droplet/drop centre under the stroke (${inAfter} left)`);
  ok(edgeAfter > edgeBefore, `water beaded along the stroke edges (${edgeBefore} -> ${edgeAfter})`);
  const k1 = [];
  for (let i = 0; i < st.count; i++) if (st.data[i * 8 + 6] === 1) k1.push(Array.from(st.data.subarray(i * 8, i * 8 + 8)));
  ok(k1.length === 1 && Math.abs(k1[0][0] - x0) < 1e-6 && Math.abs(k1[0][3] - y1) < 1e-6 && Math.abs(k1[0][4] - rad) < 1e-6 && k1[0][5] === 1,
    'wipe emits exactly one kind=1 stamp with the stroke geometry');
  ok(sim.getDropletInstances().version !== v0, 'wipe bumps the droplet version');
  // dab (zero-length stroke) and garbage
  sim.wipe(0.3, 0.3, 0.3, 0.3, 0.03);
  sim.wipe(NaN, 0, 1, 1, 0.1);
  sim.wipe(0, 0, 1, 1, Infinity);
  let err = checkInstances(sim.getDropletInstances(), 'droplets', 16000) || checkInstances(sim.getDropInstances(), 'drops', 768);
  ok(!err, 'dab/garbage wipes keep state valid: ' + err);
  console.log(`  in-stroke ${inBefore} -> ${inAfter}, edge band ${edgeBefore} -> ${edgeAfter}`);
}
{
  // A slow drag arrives from main.js as many short segments (>= 0.25 R each). The streak must stay
  // clear: beads go to the edges, never back into the area the previous segments just wiped.
  for (const seg of [0.0055, 0.0105]) {
    const { sim } = makeSim(4, {});
    for (let f = 0; f < 15 * 60; f++) { sim.step(1 / 60); sim.consumeStamps(); sim.consumeEvents(); }
    const R = 0.022, y = 0.5, xa = 0.4, xb = 1.3;
    let x = xa;
    sim.wipe(x, y, x, y, R);
    while (x < xb) { const nx = Math.min(xb, x + seg); sim.wipe(x, y, nx, y, R); x = nx; }
    let inside = 0, edge = 0;
    for (const inst of [sim.getDropletInstances(), sim.getDropInstances()]) {
      for (let i = 0; i < inst.count; i++) {
        const px = inst.data[i * 8], dy = Math.abs(inst.data[i * 8 + 1] - y);
        if (px < xa + 0.1 || px > xb - 0.1) continue;
        if (dy < 0.85 * R) inside++;
        else if (dy < R + 0.006) edge++;
      }
    }
    ok(inside === 0 && edge > 40, `slow drag (segments ${(seg / R).toFixed(2)} R) leaves the streak clear (${inside} inside, ${edge} edge beads)`);
  }
  // A stroke dragged off the glass (pointer capture) must not leave droplets far outside the domain.
  const { sim } = makeSim(3, {});
  for (let f = 0; f < 600; f++) sim.step(1 / 60);
  sim.wipe(0.5, 0.5, 40, -30, 0.06);
  let x = 1.0, y = 0.5;
  for (let k = 0; k < 60; k++) { sim.wipe(x, y, x + 0.05, y - 0.02, 0.066); x += 0.05; y -= 0.02; }
  const dl = sim.getDropletInstances();
  let out = 0;
  for (let i = 0; i < dl.count; i++) { const px = dl.data[i * 8], py = dl.data[i * 8 + 1]; if (px < -0.1 || px > ASPECT + 0.1 || py < -0.1 || py > 1.2) out++; }
  ok(out === 0, `off-glass strokes leave no droplets outside the domain (${out})`);
}

// ------------------------------------------------------------------------------------------
section('resize() / robustness');
{
  const { sim } = makeSim(8, {});
  for (let f = 0; f < 600; f++) sim.step(1 / 60);
  const before = sim.getDropInstances();
  const n = before.count, x0 = before.data[0];
  sim.resize(ASPECT * 0.5, 900);
  const after = sim.getDropInstances();
  ok(after.count === n, 'resize keeps drops');
  ok(Math.abs(after.data[0] - x0 * 0.5) < 1e-6, 'resize scales x by the aspect change');
  for (let f = 0; f < 300; f++) sim.step(1 / 60);
  let err = checkInstances(sim.getDropInstances(), 'drops', 768) || checkInstances(sim.getDropletInstances(), 'droplets', 16000);
  ok(!err, 'valid after resize: ' + err);
  // the sim must follow any real window shape, otherwise x no longer matches the renderer's u_aspect
  sim.resize(12.8, 300);
  ok(Math.abs(sim.aspect - 12.8) < 1e-12, `resize follows an ultra-wide aspect (${sim.aspect})`);
  sim.resize(0.08, 300);
  ok(Math.abs(sim.aspect - 0.08) < 1e-12, `resize follows an ultra-narrow aspect (${sim.aspect})`);
  sim.resize(ASPECT, 1080);
  // garbage inputs
  sim.step(NaN); sim.step(-1); sim.step(Infinity); sim.step(5);   // 5 is clamped to 0.1
  sim.setParams({ rainIntensity: NaN, dropSize: -3, maxDroplets: 1e9, wind: 'x' });
  sim.setParams(null);
  sim.resize(NaN, 0);
  for (let f = 0; f < 120; f++) sim.step(1 / 60);
  err = checkInstances(sim.getDropInstances(), 'drops', 768) || checkInstances(sim.getDropletInstances(), 'droplets', 40000);
  ok(!err, 'valid after garbage inputs: ' + err);
  // lowering maxDroplets evicts down to the cap within a few steps
  sim.setParams({ maxDroplets: 2000 });
  for (let f = 0; f < 30; f++) sim.step(1 / 60);
  ok(sim.stats().droplets <= 2000, `lowering maxDroplets enforces the cap (${sim.stats().droplets})`);
  // no rain, no mist: nothing spawns
  const q = makeSim(9, { rainIntensity: 0, mistRate: 0 }).sim;
  for (let f = 0; f < 120; f++) q.step(1 / 60);
  ok(q.stats().drops === 0 && q.stats().droplets === 0, 'rainIntensity 0 + mistRate 0 -> empty glass');
  console.log('  ok');
}

// ------------------------------------------------------------------------------------------
section('Performance (steady state ~600 drops + 20000 droplets, step(1/60))');
{
  const { sim } = makeSim(1, { rainIntensity: 0.9, mistRate: 2.0, maxDroplets: 20000, dropSize: 1.0 });
  for (let f = 0; f < 45 * 60; f++) { sim.step(1 / 60); sim.consumeStamps(); sim.consumeEvents(); }
  const s0 = sim.stats();
  const N = 1200;
  const times = new Float64Array(N);
  for (let f = 0; f < N; f++) {
    const t0 = process.hrtime.bigint();
    sim.step(1 / 60);
    sim.getDropInstances();
    sim.getDropletInstances();
    sim.consumeStamps();
    sim.consumeEvents();
    times[f] = Number(process.hrtime.bigint() - t0) / 1e6;
  }
  const sorted = Array.from(times).sort((a, b) => a - b);
  const avg = sorted.reduce((a, b) => a + b, 0) / N;
  const p99 = sorted[Math.floor(N * 0.99)], max = sorted[N - 1];
  const s1 = sim.stats();
  console.log(`  state: drops ${s0.drops}->${s1.drops}, droplets ${s0.droplets}->${s1.droplets}, sliding ${s1.sliding}`);
  console.log(`  step+get+consume: avg ${avg.toFixed(3)} ms, p99 ${p99.toFixed(3)} ms, max ${max.toFixed(3)} ms`);
  ok(s0.drops >= 550 && s0.droplets >= 18000, `steady state reached the target load (drops ${s0.drops}, droplets ${s0.droplets})`);
  ok(avg < 2, `average step < 2 ms (${avg.toFixed(3)})`);
  ok(p99 < 4, `p99 step < 4 ms (${p99.toFixed(3)})`);
}

console.log(`\n${failures ? 'FAILED' : 'PASSED'}: ${passes} checks passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
