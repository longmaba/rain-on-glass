#!/usr/bin/env node
/* Soundtrack for "Rain on Glass: how it was made" (46 s, 48 kHz stereo).
 *
 *   node video/audio/build.js            -> video/audio/mix.wav + video/audio/stems/{music,sfx,ambience}.wav
 *   node video/audio/build.js --report   -> also prints every placement (cue time, anchor, file)
 *
 * Every time comes from video/cues.js (scenes, events, bpm); nothing here hard-codes a moment of the film.
 * The one-shots and instrument notes in src/ were made with earshot (see src/SOURCES.json for the exact
 * requests); this script only sequences, mixes and masters them, deterministically (seeded PRNG).
 *
 * Score: 120 BPM, A minor. Minor colours come from major pad triads over the bass (C pad over A = Am7,
 * F pad over D = Dm7). Arc: atmosphere -> pulse (the Enter opens it) -> the steps over an A pedal
 * (Am7 - Fmaj9/A - Am7 - Em7/A, darker pads) with a groove made of rain on glass (water-drop ticks, glass-tap
 * backbeat) and one voice per agent lane -> calm tension and a silent beat in which the rain plays alone ->
 * the drop (the slam; runs on through the before/after wipe) -> breakdown -> major lift -> end chord (A major)
 * -> everything follows the picture's fade to black.
 * SFX: one sound per cue event, hits aligned by their measured onset, swells by their measured peak; every
 * cut has its own gesture (opening whoosh, reverse-reverb sucks, a hard cut on the kick, auto-panned whooshes);
 * UI series tuned to the chord and panned left to right; typing thinned to a human 10-12 keys/s.
 * Master: BS.1770 loudness to -14 LUFS; the three payoff hits (collapse, verdict, Enter) are driven into a
 * band-split soft clipper (above 120 Hz) so they land louder at the same peak; 4x-oversampled true-peak
 * limiter at -2.0 dBTP (the AAC encode then stays under -1 dBTP).
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const CUES = require('../cues.js');

const HERE = __dirname;
const SRC = path.join(HERE, 'src');
const SR = 48000;
const DUR = CUES.duration;
const N = Math.round(DUR * SR);          // exact output length (46.0 s)
const LEN = N + 6 * SR;                  // working length (tails are trimmed by the final fades)
const BEAT = 60 / CUES.bpm, BAR = 4 * BEAT;
const REPORT = process.argv.includes('--report');
const DEBUG = process.argv.includes('--debug'); // also writes the music sub-buses to out/audio/debug
const TARGET_LUFS = -14, TP_CEIL = -2.0; // -2.0 dBTP master so the AAC encode in film.mp4 stays at or below -1 dBTP

// ------------------------------------------------------------------------------------------------ utils
const db = (x) => Math.pow(10, x / 20);
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
let seed = 0x5eed1234;
function rnd() { // mulberry32, deterministic
  seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const scene = (id) => { const s = CUES.scenes.find((x) => x.id === id); if (!s) throw new Error('no scene ' + id); return s; };
const evs = (type) => CUES.events.filter((e) => e.type === type);
const ev1 = (type) => { const e = evs(type)[0]; if (!e) throw new Error('no event ' + type); return e; };

// ------------------------------------------------------------------------------------------------ WAV I/O
function readWavRaw(file) {
  const b = fs.readFileSync(file);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not a WAV: ' + file);
  let o = 12, fmt = null, data = null;
  while (o + 8 <= b.length) {
    const id = b.toString('ascii', o, o + 4), sz = b.readUInt32LE(o + 4);
    if (id === 'fmt ') {
      fmt = { tag: b.readUInt16LE(o + 8), ch: b.readUInt16LE(o + 10), sr: b.readUInt32LE(o + 12), bits: b.readUInt16LE(o + 22) };
      if (fmt.tag === 0xFFFE) fmt.tag = b.readUInt16LE(o + 8 + 24); // WAVE_FORMAT_EXTENSIBLE: sub-format
    } else if (id === 'data') data = b.subarray(o + 8, Math.min(b.length, o + 8 + sz));
    o += 8 + sz + (sz & 1);
  }
  if (!fmt || !data) throw new Error('bad WAV: ' + file);
  const bps = fmt.bits / 8, n = Math.floor(data.length / (bps * fmt.ch));
  const chans = [];
  for (let c = 0; c < fmt.ch; c++) chans.push(new Float32Array(n));
  for (let i = 0; i < n; i++) for (let c = 0; c < fmt.ch; c++) {
    const q = (i * fmt.ch + c) * bps;
    let v;
    if (fmt.tag === 3) v = bps === 4 ? data.readFloatLE(q) : data.readDoubleLE(q);
    else if (bps === 2) v = data.readInt16LE(q) / 32768;
    else if (bps === 3) v = data.readIntLE(q, 3) / 8388608;
    else if (bps === 4) v = data.readInt32LE(q) / 2147483648;
    else v = (data[q] - 128) / 128;
    chans[c][i] = v;
  }
  return { sr: fmt.sr, chans };
}
function writeWav(file, L, R, n) {
  const bytes = 3, buf = Buffer.alloc(44 + n * 2 * bytes);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2 * bytes, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 2 * bytes, 28); buf.writeUInt16LE(2 * bytes, 32); buf.writeUInt16LE(24, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2 * bytes, 40);
  let o = 44;
  for (let i = 0; i < n; i++) for (const ch of [L, R]) {
    const v = Math.round(clamp(ch[i], -1, 1 - 1 / 8388608) * 8388608);
    buf.writeIntLE(clamp(v, -8388608, 8388607), o, 3); o += 3;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
}

// ------------------------------------------------------------------------------------------------ samples
const cache = new Map();
function S(rel) { // load + analyse a source file (stereo, 48 kHz)
  if (cache.has(rel)) return cache.get(rel);
  let file = path.join(SRC, rel);
  if (!fs.existsSync(file)) throw new Error('missing source ' + file + ' (see src/SOURCES.json)');
  let raw = readWavRaw(file);
  if (raw.sr !== SR) { // never expected (earshot writes 48 kHz), but stay robust
    const tmp = path.join(os.tmpdir(), 'rog_' + rel.replace(/[\\/]/g, '_'));
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', file, '-ar', String(SR), '-c:a', 'pcm_f32le', tmp]);
    raw = readWavRaw(tmp);
  }
  return register(rel, raw.chans[0], raw.chans[1] || raw.chans[0]);
}
function register(rel, L, R) { // analyse a (loaded or derived) sample and cache it under rel
  const len = L.length;
  let pk = 0;
  for (let i = 0; i < len; i++) pk = Math.max(pk, Math.abs(L[i]), Math.abs(R[i]));
  let onset = 0; // first sample reaching -14 dB re peak (where a transient detector hears the hit)
  for (let i = 0; i < len; i++) if (Math.max(Math.abs(L[i]), Math.abs(R[i])) >= pk * 0.2) { onset = i; break; }
  let attack = onset; // first sample reaching -6 dB re peak: the perceived hit of a soft-attack pop or a swelling hit
  for (let i = onset; i < len; i++) if (Math.max(Math.abs(L[i]), Math.abs(R[i])) >= pk * 0.5) { attack = i; break; }
  const w = Math.round(0.01 * SR); // energy peak: max 10 ms RMS (whooshes / risers)
  let acc = 0, best = -1, bestI = 0;
  for (let i = 0; i < len; i++) {
    acc += L[i] * L[i] + R[i] * R[i];
    if (i >= w) acc -= L[i - w] * L[i - w] + R[i - w] * R[i - w];
    if (i >= w - 1 && acc > best) { best = acc; bestI = i - (w >> 1); }
  }
  const s = { rel, L, R, len, pk, onset: onset / SR, attack: attack / SR, epeak: bestI / SR, dur: len / SR };
  cache.set(rel, s);
  return s;
}
/* a derived take of a source (reversed, resampled ...): fn(L, R) -> [L2, R2]; cached under rel#tag */
function derive(rel, tag, fn) {
  const id = rel + '#' + tag;
  if (!cache.has(id)) { const s = S(rel); const [L, R] = fn(s.L, s.R); register(id, L, R); }
  return id;
}
const reversed = (rel) => derive(rel, 'rev', (L, R) => [Float32Array.from(L).reverse(), Float32Array.from(R).reverse()]);

// ------------------------------------------------------------------------------------------------ buses
function bus(name) { return { name, L: new Float32Array(LEN), R: new Float32Array(LEN) }; }
const B = {
  pads: bus('pads'), keys: bus('keys'), bass: bus('bass'), drums: bus('drums'), fx: bus('music fx'),
  sfx: bus('sfx'), amb: bus('amb'),
  hallIn: bus('hall send'), roomIn: bus('room send'), delayIn: bus('delay send'),
};
const placements = [];

/* place a sample.
 *  at: time in the film of the sample's anchor; align: 'start' | 'onset' (-14 dB re peak) | 'attack' (-6 dB re peak)
 *  | 'peak' (max 10 ms energy) | seconds-into-file
 *  gain (dB), pan (-1..1) or panFn(t), rate (playback speed for take variation), from/len (seconds in file),
 *  fadeIn/fadeOut (s, raised cosine), cutAt (film time: hard stop with a 6 ms fade), sends: [[bus, dB], ...]
 *  rateFn(sec since the placement starts) -> playback rate (a pitch glide; give len),
 *  fx(L, R, t0): processes the rendered placement (filters, Haas ...) before it reaches the bus and the sends,
 *  jitter (s): random timing offset +-jitter (humanize) */
function place(b, rel, o) {
  const s = S(rel);
  const rate = o.rate || 1;
  if (o.jitter) o = Object.assign({}, o, { at: o.at + (rnd() * 2 - 1) * o.jitter });
  const from = o.from || 0;
  const anchor = o.align === 'onset' ? s.onset : o.align === 'attack' ? s.attack : o.align === 'peak' ? s.epeak : typeof o.align === 'number' ? o.align : from;
  const t0 = o.at - (anchor - from) / rate;
  let len = Math.min(o.len != null ? o.len : Infinity, (s.dur - from) / rate);
  if (o.cutAt != null) len = Math.min(len, o.cutAt - t0);
  if (len <= 0) return;
  const n0 = Math.round(t0 * SR), nLen = Math.floor(len * SR);
  const g = db(o.gain || 0);
  const fi = Math.max(1, Math.round((o.fadeIn != null ? o.fadeIn : 0.001) * SR));
  const fo = Math.max(1, Math.round((o.fadeOut != null ? o.fadeOut : (o.cutAt != null ? 0.006 : 0.004)) * SR));
  const sends = (o.sends || []).map(([sb, d]) => [sb, db(d)]);
  const panAt = typeof o.pan === 'function' ? o.pan : null;
  let pl = 1, pr = 1;
  const setPan = (p) => { const a = (clamp(p, -1, 1) + 1) * Math.PI / 4; pl = Math.cos(a) * Math.SQRT2; pr = Math.sin(a) * Math.SQRT2; };
  setPan(panAt ? panAt(t0) : (o.pan || 0));
  const p0 = from * SR;
  const tl = new Float32Array(nLen), tr = new Float32Array(nLen); // the rendered placement
  let pos = p0;
  for (let k = 0; k < nLen; k++, pos += o.rateFn ? o.rateFn(k / SR) : rate) {
    const n = n0 + k;
    const i = Math.floor(pos), f = pos - i;
    if (i + 1 >= s.len || i < 0) break;
    let l, r;
    if (f === 0) { l = s.L[i]; r = s.R[i]; } else {
      const i0 = Math.max(0, i - 1), i2 = i + 1, i3 = Math.min(s.len - 1, i + 2); // Catmull-Rom
      const cr = (a, b0, c, d) => b0 + 0.5 * f * (c - a + f * (2 * a - 5 * b0 + 4 * c - d + f * (3 * (b0 - c) + d - a)));
      l = cr(s.L[i0], s.L[i], s.L[i2], s.L[i3]); r = cr(s.R[i0], s.R[i], s.R[i2], s.R[i3]);
    }
    let e = g;
    if (k < fi) e *= 0.5 - 0.5 * Math.cos(Math.PI * k / fi);
    if (k > nLen - fo) e *= 0.5 - 0.5 * Math.cos(Math.PI * (nLen - k) / fo);
    if (panAt && (k & 63) === 0) setPan(panAt(n / SR));
    tl[k] = l * e * pl; tr[k] = r * e * pr;
  }
  if (o.fx) o.fx(tl, tr, t0);
  for (let k = 0; k < nLen; k++) {
    const n = n0 + k;
    if (n < 0) continue;
    if (n >= LEN) break;
    const ol = tl[k], or = tr[k];
    b.L[n] += ol; b.R[n] += or;
    for (const [sb, sg] of sends) { sb.L[n] += ol * sg; sb.R[n] += or * sg; }
  }
  placements.push({ bus: b.name, file: rel, at: +o.at.toFixed(4), align: o.align || 'start', start: +t0.toFixed(4), cue: o.cue || null });
}

/* hold a pad/drone from t0 to t1 (+release), looping its sustain section with equal-power crossfades */
const sustainCache = new Map();
function sustained(rel, need, loop) {
  const key = rel + '|' + need.toFixed(3);
  if (sustainCache.has(key)) return sustainCache.get(key);
  const s = S(rel);
  const nNeed = Math.ceil(need * SR);
  if (nNeed <= s.len) { sustainCache.set(key, rel); return rel; }
  const [ls, le] = loop, a = Math.round(ls * SR), z = Math.round(le * SR), xf = Math.round(0.3 * SR);
  const L = new Float32Array(nNeed + xf), R = new Float32Array(nNeed + xf);
  L.set(s.L.subarray(0, z)); R.set(s.R.subarray(0, z));
  let w = z; // write head (end of valid data)
  while (w < nNeed) {
    const st = w - xf; // overlap start
    for (let k = 0; k < z - a && st + k < L.length; k++) {
      const x = k < xf ? Math.sin(0.5 * Math.PI * k / xf) : 1, y = k < xf ? Math.cos(0.5 * Math.PI * k / xf) : 0;
      L[st + k] = L[st + k] * y + s.L[a + k] * x; R[st + k] = R[st + k] * y + s.R[a + k] * x;
    }
    w = st + (z - a);
  }
  const id = rel + '#sustain' + need.toFixed(2);
  cache.set(id, { rel: id, L, R, len: L.length, pk: s.pk, onset: s.onset, epeak: s.epeak, dur: L.length / SR });
  sustainCache.set(key, id);
  return id;
}
function hold(b, rel, t0, t1, o = {}) {
  const rel2 = o.loop ? sustained(rel, (t1 - t0) + (o.release || 0.5) + 0.05, o.loop) : rel;
  place(b, rel2, { at: t0, gain: o.gain, pan: o.pan, fadeIn: o.fadeIn || 0.02, len: (t1 - t0) + (o.release || 0.5),
    fadeOut: o.release || 0.5, sends: o.sends, cutAt: o.cutAt, cue: o.cue });
}

// ------------------------------------------------------------------------------------------------ DSP
function biquad(type, f, q, gainDb = 0) { // RBJ cookbook
  const w = 2 * Math.PI * clamp(f, 10, SR * 0.49) / SR, cw = Math.cos(w), sw = Math.sin(w), al = sw / (2 * q), A = Math.pow(10, gainDb / 40);
  let b0, b1, b2, a0, a1, a2;
  if (type === 'lp') { b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = b0; a0 = 1 + al; a1 = -2 * cw; a2 = 1 - al; }
  else if (type === 'hp') { b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = b0; a0 = 1 + al; a1 = -2 * cw; a2 = 1 - al; }
  else if (type === 'hs') { const s2 = 2 * Math.sqrt(A) * al; b0 = A * ((A + 1) + (A - 1) * cw + s2); b1 = -2 * A * ((A - 1) + (A + 1) * cw); b2 = A * ((A + 1) + (A - 1) * cw - s2); a0 = (A + 1) - (A - 1) * cw + s2; a1 = 2 * ((A - 1) - (A + 1) * cw); a2 = (A + 1) - (A - 1) * cw - s2; }
  else if (type === 'ls') { const s2 = 2 * Math.sqrt(A) * al; b0 = A * ((A + 1) - (A - 1) * cw + s2); b1 = 2 * A * ((A - 1) - (A + 1) * cw); b2 = A * ((A + 1) - (A - 1) * cw - s2); a0 = (A + 1) + (A - 1) * cw + s2; a1 = -2 * ((A - 1) + (A + 1) * cw); a2 = (A + 1) + (A - 1) * cw - s2; }
  else if (type === 'pk') { b0 = 1 + al * A; b1 = -2 * cw; b2 = 1 - al * A; a0 = 1 + al / A; a1 = -2 * cw; a2 = 1 - al / A; }
  return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
}
function filt(x, c) { // in place, Direct Form II transposed
  const [b0, b1, b2, a1, a2] = c; let z1 = 0, z2 = 0;
  for (let i = 0; i < x.length; i++) { const v = x[i], y = b0 * v + z1; z1 = b1 * v - a1 * y + z2; z2 = b2 * v - a2 * y; x[i] = y; }
}
function eq(b, ...specs) { for (const s of specs) { const c = biquad(...s); filt(b.L, c); filt(b.R, c); } }
function lowpassAuto(b, hzAt, q = 0.707) { // time-varying 2-pole lowpass (coefficients every 32 samples)
  for (const x of [b.L, b.R]) {
    let z1 = 0, z2 = 0, c = biquad('lp', hzAt(0), q);
    for (let i = 0; i < x.length; i++) {
      if ((i & 31) === 0) { const hz = hzAt(i / SR); c = hz >= 19000 ? [1, 0, 0, 0, 0] : biquad('lp', hz, q); }
      const v = x[i], y = c[0] * v + z1; z1 = c[1] * v - c[3] * y + z2; z2 = c[2] * v - c[4] * y; x[i] = y;
    }
  }
}
function gainCurve(b, dbAt) { for (let i = 0; i < LEN; i++) { const g = db(dbAt(i / SR)); b.L[i] *= g; b.R[i] *= g; } }
function gainArr(b, arrDb) { for (let i = 0; i < LEN; i++) { const g = db(arrDb[i]); b.L[i] *= g; b.R[i] *= g; } }
function addInto(dst, src, g = 1) { for (let i = 0; i < LEN; i++) { dst.L[i] += src.L[i] * g; dst.R[i] += src.R[i] * g; } }
function lin(points) { // [[t, dB], ...] -> f(t), linear between points, held outside
  return (t) => {
    if (t <= points[0][0]) return points[0][1];
    for (let k = 1; k < points.length; k++) if (t <= points[k][0]) {
      const [ta, a] = points[k - 1], [tb, bb] = points[k];
      return tb === ta ? bb : a + (bb - a) * (t - ta) / (tb - ta);
    }
    return points[points.length - 1][1];
  };
}
/* sidechain-style envelope (dB array): each hit pulls the gain down by depth with a fast attack, hold, exp release */
function duckArray(hits) {
  const a = new Float32Array(LEN);
  for (const h of hits) {
    const att = h.attack || 0.01, hold = h.hold || 0.1, rel = h.release || 0.5;
    const n0 = Math.round((h.t - att) * SR), n1 = Math.round((h.t + hold + rel * 5) * SR);
    for (let n = Math.max(0, n0); n < Math.min(LEN, n1); n++) {
      const t = n / SR - h.t;
      const k = t < 0 ? 1 + t / att : t < hold ? 1 : Math.exp(-(t - hold) / rel);
      const v = -h.depth * clamp(k, 0, 1);
      if (v < a[n]) a[n] = v;
    }
  }
  return a;
}
function freeverb(inp, { room = 0.84, damp = 0.4, wet = 1, width = 1, predelay = 0.02, hp = 180, lp = 9000 }) {
  const x = { L: Float32Array.from(inp.L), R: Float32Array.from(inp.R) };
  eq(x, ['hp', hp, 0.7], ['lp', lp, 0.7]);
  const sc = SR / 44100, fb = room * 0.28 + 0.7, d1 = damp * 0.4, d2 = 1 - d1, pd = Math.round(predelay * SR);
  const comb = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617], ap = [556, 441, 341, 225];
  const NN = inp.L.length; // any length (the buses are LEN long; the reverse-reverb sucks are short)
  const mono = new Float32Array(NN);
  for (let i = 0; i < NN; i++) mono[i] = i >= pd ? (x.L[i - pd] + x.R[i - pd]) * 0.015 : 0;
  const run = (off) => {
    const out = new Float32Array(NN);
    const cb = comb.map((t) => ({ b: new Float32Array(Math.round(t * sc) + off), i: 0, s: 0 }));
    const ab = ap.map((t) => ({ b: new Float32Array(Math.round(t * sc) + off), i: 0 }));
    for (let n = 0; n < NN; n++) {
      const v = mono[n]; let s = 0;
      for (let k = 0; k < 8; k++) { const c = cb[k], y = c.b[c.i]; c.s = y * d2 + c.s * d1; c.b[c.i] = v + c.s * fb; if (++c.i >= c.b.length) c.i = 0; s += y; }
      for (let k = 0; k < 4; k++) { const c = ab[k], bo = c.b[c.i], y = -s + bo; c.b[c.i] = s + bo * 0.5; if (++c.i >= c.b.length) c.i = 0; s = y; }
      out[n] = s;
    }
    return out;
  };
  const oL = run(0), oR = run(Math.round(23 * sc));
  const w1 = wet * (width / 2 + 0.5), w2 = wet * ((1 - width) / 2);
  const y = { name: 'verb', L: new Float32Array(NN), R: new Float32Array(NN) };
  for (let n = 0; n < NN; n++) { y.L[n] = oL[n] * w1 + oR[n] * w2; y.R[n] = oR[n] * w1 + oL[n] * w2; }
  return y;
}
/* per-placement processors (place(..., { fx })) */
const fxEq = (...specs) => (L, R) => eq({ L, R }, ...specs);
const fxHaas = (ms, side = 'R') => (L, R) => { // delay one side: a mono source becomes wide
  const d = Math.round(ms / 1000 * SR), x = side === 'R' ? R : L;
  for (let k = x.length - 1; k >= 0; k--) x[k] = k >= d ? x[k - d] : 0;
};
const fxLpSweep = (hzAt) => (L, R) => lowpassAuto({ L, R }, hzAt);   // hzAt(sec since the placement starts)
const fxChain = (...fs) => (L, R, t0) => { for (const f of fs) if (f) f(L, R, t0); };
const fxSat = (drive) => (L, R) => { const k = 1 / Math.tanh(drive); for (const x of [L, R]) for (let i = 0; i < x.length; i++) x[i] = Math.tanh(drive * x[i]) * k; }; // harmonics, lower crest
/* a reversed hall tail of a note's attack: it swells into the note (a "reverse reverb suck"), peak-normalised to -6 dBFS */
function reverseVerb(rel, pre = 1.4) {
  return derive(rel, 'revverb' + pre, (sL, sR) => {
    const s = S(rel), o0 = Math.round(s.onset * SR), n = Math.round((pre + 0.3) * SR);
    const x = { L: new Float32Array(n), R: new Float32Array(n) };
    for (let k = 0; k < n && o0 + k < s.len; k++) { x.L[k] = sL[o0 + k]; x.R[k] = sR[o0 + k]; }
    const w = freeverb(x, { room: 0.92, damp: 0.3, predelay: 0, hp: 250, lp: 7500 });
    const m = Math.round(pre * SR), L = new Float32Array(m), R = new Float32Array(m);
    let pk = 0;
    for (let k = 0; k < m; k++) { L[k] = w.L[m - 1 - k]; R[k] = w.R[m - 1 - k]; pk = Math.max(pk, Math.abs(L[k]), Math.abs(R[k])); }
    const g = 0.5 / (pk || 1);
    for (let k = 0; k < m; k++) { L[k] *= g; R[k] *= g; }
    return [L, R];
  });
}
function pingpong(inp, time, fbk, lp) { // stereo ping-pong delay with a darkening feedback path
  const d = Math.round(time * SR), y = bus('delay');
  const c = biquad('lp', lp, 0.7);
  const bl = new Float32Array(d), br = new Float32Array(d);
  let zl1 = 0, zl2 = 0, zr1 = 0, zr2 = 0, i = 0;
  for (let n = 0; n < LEN; n++) {
    const dl = bl[i], dr = br[i];
    y.L[n] = dl; y.R[n] = dr;
    let vl = (inp.L[n] + inp.R[n]) * 0.5 + dr * fbk, vr = dl * fbk; // mono in -> left, then bounce
    let t = c[0] * vl + zl1; zl1 = c[1] * vl - c[3] * t + zl2; zl2 = c[2] * vl - c[4] * t; vl = t;
    t = c[0] * vr + zr1; zr1 = c[1] * vr - c[3] * t + zr2; zr2 = c[2] * vr - c[4] * t; vr = t;
    bl[i] = vl; br[i] = vr;
    if (++i >= d) i = 0;
  }
  return y;
}
function compress(b, { thr = -18, ratio = 2.5, att = 0.01, rel = 0.15, makeup = 0, knee = 6 }) { // stereo-linked RMS-ish
  const ca = Math.exp(-1 / (att * SR)), cr = Math.exp(-1 / (rel * SR));
  let env = 0;
  for (let i = 0; i < LEN; i++) {
    const p = Math.max(Math.abs(b.L[i]), Math.abs(b.R[i]));
    env = p > env ? ca * env + (1 - ca) * p : cr * env + (1 - cr) * p;
    const lv = 20 * Math.log10(env + 1e-9);
    let over = lv - thr, gr = 0;
    if (over > knee / 2) gr = over * (1 - 1 / ratio);
    else if (over > -knee / 2) gr = ((over + knee / 2) ** 2 / (2 * knee)) * (1 - 1 / ratio);
    const g = db(makeup - gr);
    b.L[i] *= g; b.R[i] *= g;
  }
}

// ------------------------------------------------------------------------------------------------ meters
function lufs(L, R, n = N) { // ITU-R BS.1770-4 integrated loudness (48 kHz K-weighting coefficients)
  const k1 = [1.53512485958697, -2.69169618940638, 1.19839281085285, -1.69065929318241, 0.73248077421585];
  const k2 = [1.0, -2.0, 1.0, -1.99004745483398, 0.99007225036621];
  const kl = Float32Array.from(L.subarray(0, n)), kr = Float32Array.from(R.subarray(0, n));
  for (const x of [kl, kr]) { filt(x, k1); filt(x, k2); }
  const blk = Math.round(0.4 * SR), hop = Math.round(0.1 * SR), z = [];
  for (let s = 0; s + blk <= n; s += hop) {
    let a = 0; for (let i = s; i < s + blk; i++) a += kl[i] * kl[i] + kr[i] * kr[i];
    z.push(a / blk);
  }
  const L_ = (m) => -0.691 + 10 * Math.log10(m);
  let g = z.filter((m) => L_(m) > -70);
  const rel = L_(g.reduce((a, b) => a + b, 0) / g.length) - 10;
  g = g.filter((m) => L_(m) > rel);
  return L_(g.reduce((a, b) => a + b, 0) / g.length);
}
const OS = 4, TAPS = 32; // 4x polyphase interpolator (Kaiser-windowed sinc) for true peak
const PHASES = (() => {
  const I0 = (x) => { let s = 1, t = 1; for (let k = 1; k < 30; k++) { t *= (x / (2 * k)) ** 2; s += t; } return s; };
  const beta = 8, M = TAPS * OS, h = [];
  for (let p = 0; p < OS; p++) {
    const ph = [];
    for (let k = 0; k < TAPS; k++) {
      const m = k * OS + p - M / 2, x = m / OS;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      const w = I0(beta * Math.sqrt(Math.max(0, 1 - (2 * (k * OS + p) / M - 1) ** 2))) / I0(beta);
      ph.push(sinc * w);
    }
    const s = ph.reduce((a, b) => a + b, 0); h.push(ph.map((v) => v / s));
  }
  return h;
})();
function truePeakEnv(x, n) { // per-sample max |x| over the 4x-oversampled interval, |x| itself included
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let m = Math.abs(x[i]);
    for (let p = 1; p < OS; p++) {
      const h = PHASES[p]; let s = 0;
      for (let k = 0; k < TAPS; k++) { const j = i - TAPS / 2 + k + 1; if (j >= 0 && j < n) s += x[j] * h[k]; }
      const a = Math.abs(s); if (a > m) m = a;
    }
    out[i] = m;
  }
  return out;
}
function truePeakDb(L, R, n = N) { let m = 0; for (const x of [L, R]) { const e = truePeakEnv(x, n); for (let i = 0; i < n; i++) if (e[i] > m) m = e[i]; } return 20 * Math.log10(m); }
function limit(L, R, n, ceilDb, look = 0.004, rel = 0.08) { // lookahead true-peak limiter, offline
  const c = db(ceilDb), eL = truePeakEnv(L, n), eR = truePeakEnv(R, n);
  const r = new Float32Array(n);
  for (let i = 0; i < n; i++) { const p = Math.max(eL[i], eR[i]); r[i] = p > c ? c / p : 1; }
  const W = Math.round(look * SR);
  const m = new Float32Array(n); // min over [i, i+W]
  { const dq = []; let h = 0;
    for (let i = n - 1; i >= 0; i--) { // sliding window min, backwards
      while (dq.length > h && r[dq[dq.length - 1]] >= r[i]) dq.pop();
      dq.push(i); while (dq[h] > i + W) h++;
      m[i] = r[dq[h]];
    } }
  const a = new Float32Array(n); let acc = 0; // moving average over [i-W, i]
  for (let i = 0; i < n; i++) { acc += m[i]; if (i > W) acc -= m[i - W - 1]; a[i] = acc / Math.min(i + 1, W + 1); }
  const cr = 1 - Math.exp(-1 / (rel * SR));
  let g = 1, maxGr = 0;
  limit.bins = new Map(); // max gain reduction per 0.25 s, for the report
  limit.gain = new Float32Array(n); // the gain envelope (re-applied to the stems so they sum to the mix)
  for (let i = 0; i < n; i++) {
    const t = Math.min(a[i], m[i] < a[i] ? m[i] : a[i]);
    g = t < g ? t : g + (t - g) * cr;
    L[i] *= g; R[i] *= g; limit.gain[i] = g;
    if (1 - g > maxGr) maxGr = 1 - g;
    if (g < 0.89) { const k = Math.floor(i / SR * 4) / 4, v = -20 * Math.log10(g); if (!(limit.bins.get(k) >= v)) limit.bins.set(k, v); }
  }
  return -20 * Math.log10(1 - maxGr + 1e-12);
}

// ================================================================================================ the cue map
const T = {
  prompt: scene('prompt').start, real: scene('real').start, contract: scene('contract').start,
  agents: scene('agents').start, layers: scene('layers').start, judge: scene('judge').start,
  results: scene('results').start, endScene: scene('end').start,
  riser: ev1('riser').t, drop: ev1('collapse').t, end: ev1('endHit').t, rainIn: ev1('rainIn').t, rainOut: ev1('rainOut').t,
};
const SILENT_BEAT = T.drop - BEAT; // the beat of silence before the drop
const BREAK = T.judge + BAR;        // the drop arrangement runs on through the before/after wipe; the breakdown starts here
const PICKUP = T.contract - 3 * BEAT; // the pickup into the contract cut (16th rain ticks, snare roll, reverse cymbal)
const VERDICT = evs('stamp').find((e) => e.i == null).t; // "JUDGE: 6 / 6 scenes better"
const FADE = ev1('fadeBlack').t;
const BLACK = FADE + 0.75;           // the picture is effectively black here (inOutCubic fadeBlack -> duration: 6% left)
const COUNTER_LOCK = ev1('counter').t + 0.75; // mirrors video/s_prompt.js: 3 odometers, 0.1 s stagger, 0.55 s roll
// the app's own lightning pulses after each flash (seeded, measured on the rendered frames: 3.80, 37.15, 37.30);
// a lightning cue may carry its own { pulses: [offsets] }
const LIGHTNING_PULSES = [[0, 0.8], [0, 0.15, 0.3]];
// the finger wipe across the fogged end-card glass: mirrors video/s_results.js (stroke from zoom + 0.32 to endHit - 0.06,
// x 0.26 -> aspect - 0.26, inOutCubic); a 'fingerWipe' cue in cues.js (t, t1) takes over when present
const WIPE_DERIVED = { t: ev1('zoom').t + 0.32, t1: T.end - 0.06 };

// harmony: chords are major pad triads over the bass (layer roots may differ: { air: 'C' } stacks a second triad)
const CH = {
  // 'build' (01-03): an A pedal in the sub under moving pads, not the stock i-VI-III-VII loop
  Am7: { pad: 'C', sub: 'A1', bass: 'A2' },                      // C pad over A = Am7
  Fmaj7: { pad: 'F', layers: { air: 'C' }, sub: 'A1', bass: 'A2' }, // F + C triads over the A pedal = Fmaj9/A
  Em7: { pad: 'G', sub: 'A1', bass: 'A2' },                      // G pad over A = Em7/A (A9sus4 colour)
  Am: { pad: 'C', sub: 'A1', bass: 'A2', arp: ['A3', 'E4', 'A4', 'C5', 'E5', 'C5', 'A4', 'E4'] },
  F: { pad: 'F', sub: 'F1', bass: 'F2', arp: ['A3', 'C4', 'F4', 'A4', 'C5', 'A4', 'F4', 'C4'], lift: ['A4', 'C5', 'F5', 'A5', 'C6', 'A5', 'F5', 'C5'] },
  C: { pad: 'C', sub: 'C2', bass: 'C3', arp: ['C4', 'G4', 'C5', 'E5', 'G5', 'E5', 'C5', 'G4'], lift: ['C5', 'G5', 'C6', 'E6', 'G5', 'E6', 'C6', 'G5'] },
  G: { pad: 'G', sub: 'G1', bass: 'G2', arp: ['B3', 'D4', 'G4', 'B4', 'D5', 'B4', 'G4', 'D4'], lift: ['B4', 'D5', 'G5', 'B5', 'D6', 'B5', 'G5', 'D5'] },
  E: { pad: 'E', sub: 'E1', bass: 'E2', arp: ['B3', 'E4', 'Gs4', 'B4', 'E5', 'B4', 'Gs4', 'E4'] },
  Dm: { pad: 'F', sub: 'D2', bass: 'D3', arp: ['A3', 'D4', 'F4', 'A4', 'D5', 'A4', 'F4', 'D4'] },
  A: { pad: 'A', sub: 'A1', bass: 'A2' },
};
const PADF = {
  warm: { C: 'music/padwarm_C4.wav', F: 'music/padwarm_F3.wav', G: 'music/padwarm_G3.wav', E: 'music/padwarm_E3.wav', A: 'music/padwarm_A3.wav' },
  air: { C: 'music/padair_C5.wav', F: 'music/padair_F4.wav', G: 'music/padair_G4.wav', E: 'music/padair_E4.wav', A: 'music/padair_A4.wav' },
  strings: { C: 'music/strings_C4.wav', F: 'music/strings_F3.wav', G: 'music/strings_G3.wav', E: 'music/strings_E3.wav', A: 'music/strings_A3.wav' },
  glass: { C: 'music/padglass_C5.wav', F: 'music/padglass_F4.wav', G: 'music/padglass_G4.wav', A: 'music/padglass_A4.wav' },
};
const chords = [];
const addChord = (t0, t1, c, sec) => chords.push({ t0, t1, c, sec });
function fillBars(t0, t1, prog, sec) { for (let t = t0, i = 0; t < t1 - 1e-6; t += BAR, i++) addChord(t, Math.min(t + BAR, t1), prog[i % prog.length], sec); }
addChord(0, T.prompt, 'Am', 'atmos');
fillBars(T.prompt, T.real, ['Am', 'F'], 'pulse');
fillBars(T.real, T.layers, ['Am7', 'Fmaj7', 'Am7', 'Em7'], 'build');
fillBars(T.layers, SILENT_BEAT, ['F', 'G', 'E'], 'tension');
fillBars(T.drop, T.results, ['Am', 'F', 'Dm', 'G'], 'drop');      // the last G is the 2-beat turnaround
fillBars(T.results, T.end, ['C', 'F', 'G'], 'lift');
addChord(T.end, DUR, 'A', 'end');
const chordAt = (t) => chords.find((c) => t >= c.t0 - 1e-6 && t < c.t1 - 1e-6) || null;
const grid = (t0, t1, step, phase = 0) => { const out = []; for (let t = t0 + phase; t < t1 - 1e-6; t += step) out.push(+t.toFixed(6)); return out; };
const inRange = (t, a, b) => t >= a - 1e-6 && t < b - 1e-6;

// ================================================================================================ MUSIC
const hall = (d) => [B.hallIn, d];
const room = (d) => [B.roomIn, d];

// --- pads (bus gets kick pump + filter automation) ---
const PADMIX = {
  atmos: { air: -13, warm: -15 }, pulse: { warm: -14, air: -16 }, build: { warm: -13, air: -16 },
  tension: { warm: -12, air: -14, strings: -15 }, drop: { warm: -14, strings: -11, air: -17 },
  lift: { strings: -12, glass: -15, warm: -14, air: -17 }, end: { strings: -12, warm: -13, glass: -15, air: -16 },
};
for (const c of chords) {
  const mix = PADMIX[c.sec];
  for (const [layer, gain] of Object.entries(mix)) {
    const root = (CH[c.c].layers && CH[c.c].layers[layer]) || CH[c.c].pad;
    const f = PADF[layer][root]; if (!f) continue;
    let g = gain;
    if (c.sec === 'build' && layer === 'air' && c.t0 < T.contract - 1e-6 && c.c !== 'Fmaj7') continue; // air joins with the contract scene (the maj7 colour from the start)
    if (c.sec === 'drop' && c.t0 >= BREAK - 1e-6 && layer === 'strings') g -= 3;        // lighter under the breakdown
    const pre = layer === 'strings' ? 0.02 : 0.14;
    const t0 = c.sec === 'atmos' ? (layer === 'air' ? 0 : 0.8) : c.t0 - pre;
    const t1 = c.t1;
    const release = c.sec === 'end' ? 1.6 : c.sec === 'tension' && Math.abs(c.t1 - SILENT_BEAT) < 1e-6 ? 0.012 : 0.45;
    const fadeIn = c.sec === 'atmos' ? 1.2 : 0.06;
    hold(B.pads, f, t0, t1, { gain: g, release, fadeIn, loop: [0.9, 2.4], sends: [hall(c.sec === 'atmos' || c.sec === 'end' ? -8 : -12)], cutAt: c.sec === 'tension' && c.t1 === SILENT_BEAT ? SILENT_BEAT : undefined });
  }
}
// drone under the opening and the typing
hold(B.pads, 'music/drone_A1.wav', 0, T.real - 0.6, { gain: -9, fadeIn: 0.3, release: 1.6, loop: [2.0, 6.0] });

// --- kick (and its times for the pump) ---
const kicks = [
  ...grid(T.real, T.contract, 2 * BEAT),                 // heartbeat: beats 1 and 3
  ...grid(T.contract, T.riser, BEAT),                    // four on the floor (thins out at the riser)
  ...grid(T.drop + BEAT, BREAK, BEAT),                   // the drop (the collapse impact is its first downbeat), through the wipe
  ...grid(BREAK, T.results - 2 * BEAT, 2 * BEAT),        // breakdown under the critic lenses and the verdict
  T.results - 2 * BEAT,                                  // turnaround downbeat
  ...grid(T.results, T.end - BEAT, BEAT),                // lift
];
for (const t of kicks) {
  // accents: the drop and the lift downbeats, and the first kick of the film (the groove starts on the cut to 01)
  const accent = (inRange(t, T.drop, T.drop + 0.01) || inRange(t, T.results, T.results + 0.01)) ? 1.5 : inRange(t, T.real, T.real + 0.01) ? 3 : 0;
  place(B.drums, 'music/kick_electro_A1.wav', { at: t, align: 'onset', gain: -5 + accent, len: 0.36, fadeOut: 0.09 });
  place(B.drums, 'music/kick_punch.wav', { at: t, align: 'onset', gain: -9 + accent, len: 0.2, fadeOut: 0.05 });
}

// --- hats: the groove is literally rain on glass. Real water-drop transients (earshot water/drop) played 1-1.6
// octaves up through a 3 kHz high-pass, humanised +-15 ms, instead of electronic hats ---
const DROP_TICK = ['sfx/drop_water_1.wav', 'sfx/drop_water_2.wav'];
const tickHp = fxEq(['hp', 3000, 0.7], ['hp', 3000, 0.7]);
// the lightning pulses after each flash get clear air: no rain tick within 60 ms of one
const TICK_CLEAR = evs('lightning').flatMap((e, i) => (e.pulses || LIGHTNING_PULSES[i] || []).filter((p) => p > 0).map((p) => e.t + p));
function rainTick(t, g, pan, len = 0.12) {
  if (TICK_CLEAR.some((c) => Math.abs(t - c) < 0.06)) return;
  const k = Math.floor(rnd() * 2);
  place(B.drums, DROP_TICK[k], { at: t, align: 'onset', jitter: 0.015, gain: g + (rnd() - 0.5) * 2, rate: 2 + rnd(), pan: pan + (rnd() - 0.5) * 0.2,
    len, fadeOut: 0.04, fx: tickHp, sends: [room(-16)] });
}
const hat = (t, g, pan) => rainTick(t, g, pan, 0.16);
const hat16 = (t, g, pan) => rainTick(t, g, pan, 0.1);
for (const t of grid(T.real, T.contract, BEAT / 2)) hat(t, (Math.round((t - T.real) / (BEAT / 2)) % 2) ? -26 : -28, 0.15);      // 01: 8ths from the cut
for (const t of grid(PICKUP, T.contract, BEAT / 4)) hat16(t, -30 + 10 * (t - PICKUP) / (T.contract - PICKUP), -0.2);           // pickup: 16ths rising
for (const t of grid(T.contract, T.riser, BEAT, BEAT / 2)) hat(t, inRange(t, T.contract, T.contract + BAR) ? -26 : -24, 0.15);       // off-beat 8ths
for (const t of grid(T.layers, T.riser, BEAT / 2, BEAT / 4)) hat16(t, -27, -0.2);                                                  // 16th ghosts (agents: see the lanes)
for (const t of grid(T.drop, BREAK, BEAT / 2, 0)) hat16(t, (Math.round((t - T.drop) / (BEAT / 2)) % 2) ? -24 : -27, -0.15);         // drop: 8ths
for (const t of grid(T.drop, BREAK, BEAT / 2, BEAT / 4)) hat16(t, -28, 0.2);
for (const t of grid(BREAK, T.results - 2 * BEAT, BEAT, BEAT / 2)) hat(t, -25, 0.15);
for (const t of grid(T.results, T.end - 2 * BEAT, BEAT / 4)) hat16(t, (Math.round((t - T.results) / (BEAT / 4)) % 2) ? -28 : -24, (Math.round((t - T.results) / (BEAT / 4)) % 2) ? 0.25 : -0.15);
for (const t of [...grid(T.results, T.end - 2 * BEAT, BEAT, BEAT / 2)]) // open hats on the off-beats of the lift (not the drop)
  place(B.drums, 'music/hat_open.wav', { at: t, align: 'onset', gain: -25, len: 0.4, fadeOut: 0.25, pan: 0.3 });

// --- backbeat: a glass tap an octave down + a short room snap, instead of electronic claps ---
const clapAt = [
  ...grid(T.layers, T.riser, 2 * BEAT, BEAT),
  ...grid(T.drop, BREAK, 2 * BEAT, BEAT),
  ...grid(T.results, T.end - 2 * BEAT, 2 * BEAT, BEAT),
];
function glassSnap(t, i, g = -16) {
  place(B.drums, 'sfx/label_glass_0.wav', { at: t, align: 'onset', gain: g, rate: 0.5, len: 0.5, fadeOut: 0.25, pan: i % 2 ? 0.1 : -0.1, sends: [room(-12), hall(-18)] });
  place(B.drums, `music/room_snap_${1 + (i % 2)}.wav`, { at: t, align: 'onset', gain: g - 1, sends: [room(-10)] });
}
clapAt.forEach((t, i) => glassSnap(t, i));
function snareRoll(t0, t1, g0, g1) { const ts = grid(t0, t1, BEAT / 4); ts.forEach((t, i) => place(B.drums, 'music/snare_electro.wav', { at: t, align: 'onset', gain: g0 + (g1 - g0) * i / Math.max(1, ts.length - 1), len: 0.2, fadeOut: 0.08, sends: [room(-12)] })); }
snareRoll(T.contract - 3 * BEAT / 2, T.contract - 0.03, -26, -16); // the pickup into 02 (the cut itself is a hard cut on the kick)
snareRoll(T.results - BEAT, T.results, -24, -16);          // into the lift (under the tom fill)
snareRoll(T.end - 2 * BEAT, T.end - BEAT / 2, -26, -14);   // into the end chord, stopping a 16th early: the zoom breathes into the hit

// --- cymbals ---
place(B.drums, 'music/crash_dark.wav', { at: T.drop, align: 'onset', gain: -8, sends: [hall(-14)] });
place(B.drums, 'music/cymbal_orch.wav', { at: T.drop, align: 'onset', gain: -14, len: 4.5, fadeOut: 2.5 });
place(B.drums, 'music/crash_dark.wav', { at: T.results, align: 'onset', gain: -12 });
place(B.drums, 'music/cymbal_orch.wav', { at: T.end, align: 'onset', gain: -14, len: 3.9, fadeOut: 2.5, sends: [hall(-12)] });
for (const [t, g] of [[ev1('titleHit').t, -16], [T.real, -19], [T.contract, -15], [T.results, -16]]) // reverse cymbal sucking into a downbeat
  place(B.fx, 'music/cymbal_reverse.wav', { at: t, align: 'peak', gain: g, cutAt: t + 0.012 });

// --- orchestral layer: the hybrid-trailer weight on the big downbeats ---
for (const [t, g] of [[T.drop, -10], [T.results, -12], [T.end, -14]])
  place(B.fx, 'music/bassdrum_orch.wav', { at: t, align: 'onset', gain: g, len: 3.2, fadeOut: 1.8, sends: [hall(-10)] });
place(B.fx, 'music/brass_A1.wav', { at: T.drop, align: 'onset', gain: -7, len: 2.4, fadeOut: 1.2, sends: [hall(-9)] });        // the braam
// under the braam: the film's own rain, reversed and two octaves down -> a dark roar that is made of the window
place(B.fx, reversed('amb/rain_window_a.wav'), { at: T.drop, align: 'start', from: 3.0, rate: 0.25, gain: -4, len: 2.6, fadeIn: 0.006, fadeOut: 1.6,
  fx: fxEq(['hp', 35, 0.7], ['lp', 2400, 0.7]), sends: [hall(-12)] });
place(B.fx, 'music/brass_A1.wav', { at: T.end, align: 'onset', gain: -15, len: 3.6, fadeOut: 2.2, sends: [hall(-8)] });
// tension into the silent beat: a timpani roll in crescendo + a suspended-cymbal swell, both cut dead on the beat
place(B.fx, 'music/timpani_roll_E2.wav', { at: T.riser, align: 'start', gain: -13, fadeIn: SILENT_BEAT - T.riser - 0.1, len: SILENT_BEAT - T.riser + 0.2, cutAt: SILENT_BEAT });
place(B.fx, 'music/cymbal_swell.wav', { at: SILENT_BEAT, align: 'peak', gain: -13, cutAt: SILENT_BEAT });
// tom fills on the two turnarounds
function tomFill(t0, g) {
  ['music/tom_mid_1.wav', 'music/tom_mid_2.wav', 'music/tom_floor_1.wav', 'music/tom_floor_2.wav'].forEach((f, i) =>
    place(B.fx, f, { at: t0 + i * BEAT / 4, align: 'onset', gain: g + i * 1.2, len: 0.6, fadeOut: 0.3, pan: [-0.3, -0.1, 0.1, 0.3][i], sends: [room(-8)] }));
}
tomFill(T.results - BEAT, -13);
tomFill(T.end - 3 * BEAT / 2, -17); // (under the finger wipe on the fogged glass)

// --- bass: sub (held, pumped by the kick) + off-beat pluck bass ---
for (const c of chords) {
  if (c.sec === 'atmos' || c.sec === 'end') continue;
  const sub = 'music/sub_' + CH[c.c].sub + '.wav';
  if (c.sec === 'pulse') { // a soft pulse: sub on every beat, growing
    for (const t of grid(c.t0, c.t1, BEAT)) { const ent = Math.abs(t - CUES.prompt.enter) < 1e-6; // the Enter gets a full one-beat sub
      place(B.bass, sub, { at: t, align: 'start', gain: -12 + 5 * (t - T.prompt) / (T.real - T.prompt) + (ent ? 2 : 0), len: ent ? BEAT : 0.42, fadeIn: 0.012, fadeOut: ent ? 0.08 : 0.12 }); }
    continue;
  }
  let t0 = c.t0;
  if (c.sec === 'drop' && Math.abs(c.t0 - T.drop) < 1e-6) t0 = T.drop + BEAT; // the boom owns the first beat
  const t1 = c.t1;
  place(B.bass, sub, { at: t0, align: 'start', gain: -8, len: t1 - t0 + 0.06, fadeIn: 0.01, fadeOut: c.t1 === SILENT_BEAT ? 0.01 : 0.08 });
  if (c.sec === 'tension' && c.c === 'E') continue; // pedal only
  if (c.sec === 'build') continue; // 01-03: the A pedal alone (no bouncy off-beat bass: less corporate, more cinematic)
  for (const t of grid(Math.max(c.t0, T.contract), t1, BEAT, BEAT / 2)) {
    if (c.sec === 'drop' && t < T.drop + BEAT) continue;
    place(B.bass, 'music/bass_' + CH[c.c].bass + '.wav', { at: t, align: 'onset', gain: -15 + (rnd() - 0.5), len: 0.22, fadeOut: 0.06, pan: 0 });
  }
}

// --- felt piano + glass pluck: the three-note motif (title -> groove -> drop -> rising major lift -> end) ---
const felt = (n, t, g, len = 2.6) => place(B.keys, 'music/felt_' + n.replace('#', 's') + '.wav', { at: t, align: 'onset', gain: g, len, fadeOut: 0.7, pan: (rnd() - 0.5) * 0.3, sends: [hall(-6)] });
const glassN = (n, t, g) => place(B.keys, 'music/glass_' + n.replace('#', 's') + '.wav', { at: t, align: 'onset', gain: g, len: 1.0, fadeOut: 0.4, sends: [hall(-10), [B.delayIn, -8]] });
const titleHits = evs('titleHit');
['A4', 'C5', 'E5'].forEach((n, i) => felt(n, titleHits[i].t, -11, 3.8));
felt('A3', titleHits[0].t, -13, 3.8);
const motif = (t0, notes, g, withGlass) => notes.forEach((n, i) => { felt(n, t0 + i * BEAT / 2, g); if (withGlass) glassN(n, t0 + i * BEAT / 2, g - 8); });
motif(T.real, ['A4', 'C5', 'E5'], -11, false);
[[T.real + 3 * BEAT, 'D5'], [T.real + BAR, 'C5'], [T.real + BAR + 2 * BEAT, 'A4'], [T.real + 2 * BAR, 'E5'], [T.real + 2 * BAR + 2 * BEAT, 'D5'],
 [T.real + 3 * BAR, 'B4'], [T.real + 3 * BAR + 2 * BEAT, 'D5']].forEach(([t, n]) => felt(n, t, -15));
motif(T.real + 4 * BAR, ['A4', 'C5', 'E5'], -12, false);
felt('E5', T.agents, -14);                                  // the agents' first note (the reverse-reverb suck into the cut is built from it)
[[T.real + 5 * BAR, 'C5'], [T.real + 6 * BAR, 'E5']].forEach(([t, n]) => felt(n, t, -17));
motif(T.drop, ['A4', 'C5', 'E5'], -8, true);
[[T.drop + 2 * BEAT, 'D5'], [T.drop + 3 * BEAT, 'C5'], [T.judge, 'A4'], [T.judge + 2 * BEAT, 'C5'], [T.judge + BAR, 'D5'], [T.judge + BAR + 2 * BEAT, 'F5'],
 [T.results - 2 * BEAT, 'D5']].forEach(([t, n]) => felt(n, t, -12));
motif(T.results, ['C5', 'E5', 'G5'], -9, false);              // the lift: felt alone (the glass doubling is kept for the drop and the end)
motif(T.results + BAR, ['F5', 'A5', 'C6'], -9, false);
motif(T.results + 2 * BAR, ['G5', 'B5', 'D6'], -8, false);
motif(T.end, ['A5', 'C#6', 'E6'], -9, true);
place(B.keys, 'music/bloom_A3.wav', { at: T.end, align: 'onset', gain: -8, sends: [hall(-5)] });

// --- pluck arpeggio (from the agents scene), with a dotted-8th ping-pong ---
function arp(t0, t1, step, g, set = 'arp', file = 'pluck', spread = 0.35) {
  for (const t of grid(t0, t1, step)) {
    const c = chordAt(t); if (!c) continue;
    const pat = CH[c.c][set]; if (!pat) continue;
    const idx = Math.round((t - c.t0) / step) % pat.length;
    const acc = [0, -4, -2, -5, -1, -4, -2, -5][idx % 8];
    place(B.keys, `music/${file}_${pat[idx]}.wav`, { at: t, align: 'onset', gain: g + acc + (rnd() - 0.5) * 1.2, len: 0.7, fadeOut: 0.3,
      pan: (idx % 2 ? spread : -spread), sends: [[B.delayIn, -9], hall(-16)] });
  }
}
// (no arpeggio under 03-04 or the breakdown: the agents get their own six voices, see below)

// --- 03: one rhythmic voice per agent lane. Each enters on the 8th note after its card lands and drops out on its
// REVIEWED stamp (the stamp is its last hit); all six resolve together on the last stamp ---
{
  const IN = evs('cardIn'), ST = evs('stamp').filter((e) => e.i != null);
  const s16 = BEAT / 4;
  const step = (t) => ((Math.round((t - T.real) / s16) % 16) + 16) % 16;
  const next8 = (t) => T.real + Math.ceil((t - T.real) / (BEAT / 2) - 1e-6) * (BEAT / 2);
  const tones = (t, low) => { const c = chordAt(t), f = c && c.c === 'Fmaj7';
    return low ? (f ? ['A3', 'C4', 'F4', 'C4'] : ['A3', 'E4', 'A4', 'E4']) : (f ? ['C6', 'A5', 'F5', 'A5'] : ['E5', 'A5', 'C6', 'A5']); };
  const VOICES = [
    (t, s) => rainTick(t, s % 4 === 0 ? -23 : -27, -0.4),                                                     // Simulation: 16th rain
    (t, s) => { if (s % 2) return; const n = tones(t, true)[(s / 2) % 4];                                       // City + Bokeh: 8th plucks
      place(B.keys, `music/pluck_${n}.wav`, { at: t, align: 'onset', gain: (s % 8 === 0 ? -16 : -19) + (rnd() - 0.5), len: 0.5, fadeOut: 0.2, pan: -0.25, sends: [[B.delayIn, -12], hall(-16)] }); },
    (t, s) => { if (s % 6 !== 0 || s > 12) return; const n = tones(t, false)[(s / 6) % 4];                      // Optics: glass, dotted quarters
      place(B.keys, `music/glass_${n}.wav`, { at: t, align: 'onset', gain: -18, len: 0.9, fadeOut: 0.4, pan: 0.3, sends: [hall(-10), [B.delayIn, -10]] }); },
    (t, s) => { if (![3, 6, 11, 14].includes(s)) return;                                                         // Renderer: syncopated toms
      place(B.drums, s % 2 ? 'music/tom_mid_1.wav' : 'music/tom_mid_2.wav', { at: t, align: 'onset', gain: -17 + (rnd() - 0.5), len: 0.4, fadeOut: 0.2, pan: -0.15, sends: [room(-10)] }); },
    (t, s) => { if (s === 4 || s === 12) glassSnap(t, s / 4, -16); },                                            // UI + Audio: the backbeat
    (t, s) => { if (![1, 7, 9, 15].includes(s)) return;                                                          // Shadertoy: wood ticks
      place(B.drums, `music/tick_wood_${1 + Math.floor(rnd() * 3)}.wav`, { at: t, align: 'onset', gain: -19 + (rnd() - 0.5), pan: 0.45, sends: [room(-14)] }); },
  ];
  VOICES.forEach((v, i) => { if (!IN[i] || !ST[i]) return; for (const t of grid(next8(IN[i].t), ST[i].t, s16)) v(t, step(t)); });
  const res = ST[ST.length - 1].t; // resolve: everything lands on A
  felt('A4', res, -12); felt('A3', res, -15);
  glassN('A5', res, -15);
  place(B.keys, 'music/pluck_A3.wav', { at: res, align: 'onset', gain: -15, len: 0.8, fadeOut: 0.3, sends: [hall(-12)] });
  place(B.fx, 'music/tom_floor_1.wav', { at: res, align: 'onset', gain: -15, len: 0.6, fadeOut: 0.3, sends: [room(-8)] });
}
// tension: a rising 16th spiral over the dominant into the silent beat
{ const ts = grid(T.riser, SILENT_BEAT, BEAT / 4), cyc = ['B3', 'E4', 'Gs4', 'B4', 'E5'];
  ts.forEach((t, i) => place(B.keys, `music/pluck_${cyc[i % cyc.length]}.wav`, { at: t, align: 'onset', gain: -19 + 9 * i / ts.length, len: 0.3, fadeOut: 0.1, pan: i % 2 ? 0.4 : -0.4, sends: [[B.delayIn, -14]], cutAt: SILENT_BEAT })); }
arp(T.drop, BREAK, BEAT / 2, -17);
arp(T.results, T.end, BEAT / 2, -16, 'lift', 'glass', 0.45);
arp(T.results, T.end, BEAT / 2, -19, 'arp', 'pluck', 0.2);

// ================================================================================================ SFX
const sfx = (rel, o) => place(B.sfx, 'sfx/' + rel, o);
const spreadPan = (i, n, w) => (n <= 1 ? 0 : -w + 2 * w * i / (n - 1));
const nextScene = (t) => CUES.scenes.find((s) => s.start > t + 1e-6 && s.start - t <= 1.0 + 1e-6);
const handled = new Set();
const keyTakes = [1, 2, 3, 4, 5, 6, 7, 8].map((k) => `key_${k}.wav`);
/* a wet fingertip stroke across the glass (t0 -> t1, left -> right, inOutCubic like the picture's stroke): a smear as the
 * finger lands, a stick-slip squeak where it moves fastest, a smear as it lifts; each +-2 st, panned to the finger's x */
function fingerStroke(t0, t1, cue) {
  const ease = (u) => (u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2);
  const panAt = (x) => -0.7 + 1.4 * ease(clamp((x - t0) / (t1 - t0), 0, 1));
  const st = () => Math.pow(2, (rnd() * 4 - 2) / 12);
  const hp = fxEq(['hp', 400, 0.7]);
  sfx('finger_smear_1.wav', { at: t0, align: 'attack', gain: -4, rate: st(), pan: panAt, fx: hp, sends: [room(-14)], cue: cue || { t: t0, type: 'fingerWipe' } });
  sfx('finger_squeak_2.wav', { at: (t0 + t1) / 2, align: 'attack', gain: -7, rate: st(), pan: panAt, fx: hp, sends: [room(-14)] });
  sfx('finger_smear_3.wav', { at: t1 - 0.1, align: 'attack', gain: -6, rate: st(), pan: panAt, fx: hp, sends: [room(-14)] });
}
let lastTake = -1, keyIndex = 0, lightningIndex = 0, lastKeyHeard = -1;
const musicDucks = []; // extra music-bus dips requested by cues (applied in MIX)

for (const e of CUES.events) {
  const t = e.t;
  switch (e.type) {
    case 'rainIn': case 'rainOut': handled.add(e.type); break; // ambience automation below
    case 'dropFall': {
      const hit = evs('dropHit').find((h) => h.t > t);
      sfx('dropfall_swish.wav', { at: t, align: 'onset', gain: -13, cutAt: hit ? hit.t + 0.05 : undefined, cue: e });
      break;
    }
    case 'dropHit': // a real water drop (earshot water/drop, learned from recordings) + a low thump for weight
      sfx('drop_water_1.wav', { at: t, align: 'onset', gain: -7, sends: [room(-4), hall(-10)], cue: e });
      sfx('drop_thump_A1.wav', { at: t, align: 'onset', gain: -8, cue: e });
      break;
    case 'titleHit': {
      const i = titleHits.indexOf(e);
      // the third hit (GLASS) blooms over ~40 ms: its energy peak is put on the cue, the thock marks the attack
      // (2 dB under the first pass: the 29.0 collapse has to be the loudest moment of the film)
      sfx(['title_hit_1.wav', 'title_hit_2.wav', 'title_hit_3k.wav'][i], { at: t, align: 'onset', gain: [-9, -8.5, -8][i], sends: [room(-12), hall(-16)], cue: e });
      if (i === 2) sfx('title_hit_3.wav', { at: t, align: 'start', gain: -11, sends: [hall(-12)] }); // GLASS: the air hit blooms under it
      sfx('title_thock.wav', { at: t, align: 'onset', gain: -11 + i, rate: [1, 1.12, 1.26][i], sends: [room(-10)], cue: e }); // crisp attack, rising
      break;
    }
    case 'lightning': {
      const idx = lightningIndex++, first = idx === 0;
      const pulses = (e.pulses || LIGHTNING_PULSES[idx] || [0]).filter((p) => p > 0);
      // the app's later pulses: a smaller crack each (first storm), short crackles (the second); the running thunder swells +3 dB
      const swell = (L, R, t0) => { for (let k = 0; k < L.length; k++) { const x = t0 + k / SR; let b = 0;
        for (const p of pulses) { const u = (x - (t + p)) / 0.4; if (u > -0.25 && u < 1) b = Math.max(b, u < 0 ? 1 + u / 0.25 : 1 - u); }
        const g = 1 + (db(3) - 1) * b; L[k] *= g; R[k] *= g; } };
      // the clap starts on the flash; the crack take underneath is the long rolling rumble (tails to ~6 s on the first)
      sfx('lightning_crack.wav', { at: t, align: 'onset', gain: first ? -8 : -9, sends: [hall(-8)], cue: e });
      sfx(first ? 'thunder_clap_a.wav' : 'thunder_clap_b.wav', { at: t - 0.004, align: 'start', gain: first ? -6 : -9, len: first ? 3.2 : 2.6, fadeOut: 1.4, cue: e, fx: swell });
      sfx(first ? 'thunder_a.wav' : 'thunder_b.wav', { at: t + 0.12, align: 'start', gain: first ? -8 : -15, len: first ? 3.3 : 2.6, fadeOut: 1.6, fx: swell });
      pulses.forEach((p, k) => first
        ? sfx('lightning_crack.wav', { at: t + p, align: 'attack', gain: -10, rate: 0.85, len: 1.6, fadeOut: 0.8, pan: 0.2, sends: [hall(-10)], cue: { t: t + p, type: 'lightningPulse' } })
        : sfx('lightning_crack.wav', { at: t + p, align: 'attack', gain: -14 + 2 * k, rate: 1.15 + 0.1 * k, len: 0.14, fadeOut: 0.06, pan: k ? 0.3 : -0.3, sends: [room(-10)], cue: { t: t + p, type: 'lightningPulse' } }));
      break;
    }
    case 'subtitle': sfx('subtitle_shimmer.wav', { at: t + 0.05, align: 'peak', gain: -20, sends: [hall(-8)], cue: e }); break;
    case 'whoosh': {
      const s = nextScene(t); if (!s) throw new Error('whoosh without a scene start: ' + t);
      const f = { prompt: 'whoosh_to_prompt.wav', real: 'whoosh_to_real.wav', contract: 'whoosh_to_contract.wav', agents: 'whoosh_to_agents.wav',
        layers: 'whoosh_to_layers.wav', judge: 'whoosh_to_judge.wav', results: 'whoosh_to_results.wav' }[s.id];
      // every cut gets its own gesture, moving with the picture:
      //  prompt  : the title rushes at the camera -> the whoosh opens up (low-pass 2 -> 12 kHz) and is widened (12 ms Haas)
      //  real    : a reverse-reverb suck of the next scene's first note (felt A4), ending on the cut (+ a thock on the frame)
      //  contract: no whoosh: a 2-beat pickup (16th rain ticks, snare roll, reverse cymbal), then a hard cut on the kick + a glass tick
      //  agents  : a reverse-reverb suck of the agents' first note (felt E5)
      //  layers / results: big whooshes auto-panned L -> R over their last 300 ms, Haas-widened
      //  judge   : the whoosh out of the drop cuts through the full groove (the music ducks 3 dB for 120 ms under it, see MIX)
      const at = s.start;
      if (s.id === 'real' || s.id === 'agents') {
        const note = s.id === 'real' ? 'music/felt_A4.wav' : 'music/felt_E5.wav';
        const id = reverseVerb(note, 1.4);
        place(B.sfx, id, { at: at - 0.004, align: S(id).dur, gain: s.id === 'real' ? -9 : -10, fadeIn: 0.4, fadeOut: 0.004, cue: e });
        if (s.id === 'real') sfx('title_thock.wav', { at, align: 'onset', gain: -14, rate: 0.9, sends: [room(-12)] });
      } else if (s.id === 'contract') {
        sfx('tick_glass.wav', { at, align: 'onset', gain: -13, sends: [room(-10)], cue: e });
        sfx('title_thock.wav', { at, align: 'onset', gain: -15, rate: 0.95, sends: [room(-12)] });
      } else if (s.id === 'prompt') {
        const pk = S('sfx/' + f).epeak;
        sfx(f, { at, align: 'peak', gain: -9, cue: e, fx: fxChain(fxLpSweep((x) => x >= pk ? 20000 : Math.exp(Math.log(2000) + (Math.log(12000) - Math.log(2000)) * clamp(x / pk, 0, 1))), fxHaas(12)) });
      } else if (s.id === 'layers' || s.id === 'results') {
        const panFn = (x) => -0.7 + 1.4 * clamp((x - (at - 0.3)) / 0.3, 0, 1);
        sfx(f, { at, align: 'peak', gain: s.id === 'layers' ? -8 : -10, cue: e, pan: panFn, fx: fxHaas(9, 'L') });
      } else {
        sfx(f, { at, align: 'peak', gain: -6, cue: e, pan: 0 });
      }
      break;
    }
    case 'key': {
      // the picture types ~29 characters/s; a human hand is heard at 10-12 keys/s. Sound a key only when enough time has
      // passed since the last one heard (75 ms), always the space bar, and each word's first letter unless it is a flam
      // with its space (< 40 ms: the picture's key times are fixed) -> ~19 sounds at ~11/s, irregular, human
      const i = keyIndex++, text = CUES.prompt.text, ch = text[i] || 'x';
      const wordFirst = ch !== ' ' && (i === 0 || text[i - 1] === ' ');
      if (!(ch === ' ' || (wordFirst && t - lastKeyHeard >= 0.04) || t - lastKeyHeard >= 0.075)) { handled.add(e.type); break; }
      lastKeyHeard = t;
      const pan = spreadPan(i, CUES.prompt.keys.length, 0.35);
      const keyFx = fxEq(['hp', 250, 0.7], ['lp', 8000, 0.7]);
      if (ch === ' ') {
        sfx(`space_${1 + (i % 3)}.wav`, { at: t, align: 'onset', gain: -14 + (rnd() - 0.5) * 2, rate: 0.97 + rnd() * 0.04, len: 0.16, fadeOut: 0.06, pan, fx: keyFx, sends: [room(-14)], cue: e });
      } else {
        let k; do { k = Math.floor(rnd() * keyTakes.length); } while (k === lastTake);
        lastTake = k;
        const full = rnd() < 0.25; // now and then let the key's release be heard
        sfx(keyTakes[k], { at: t, align: 'onset', gain: -16 + (rnd() - 0.5) * 5, rate: 0.96 + rnd() * 0.08, from: Math.max(0, S('sfx/' + keyTakes[k]).onset - 0.004),
          len: full ? 0.2 : 0.075, fadeOut: full ? 0.06 : 0.03, pan, fx: keyFx, sends: [room(-14)], cue: e });
      }
      break;
    }
    case 'enter': // the payoff of the typing: heavier than any key, a short reverse swell into it and a one-beat sub (see the pulse)
    { const rv = reversed('sfx/enter_2.wav'), a = S(rv).dur - S('sfx/enter_2.wav').onset; // the key's body, backwards, into its attack
      place(B.sfx, rv, { at: t - 0.006, align: a, from: Math.max(0, a - 0.15), len: 0.15, gain: -14, fadeIn: 0.12, fadeOut: 0.004, sends: [hall(-8)] }); }
      sfx('space_1.wav', { at: t, align: 'onset', gain: -9, len: 0.3, fadeOut: 0.12, sends: [room(-8)], cue: e });
      sfx('enter_2.wav', { at: t, align: 'onset', gain: -6, len: 0.25, fadeOut: 0.08, sends: [room(-8), hall(-10)], cue: e });
      sfx('title_thock.wav', { at: t, align: 'onset', gain: -13, rate: 0.9, sends: [hall(-10)] });
      sfx('drop_thump_A1.wav', { at: t, align: 'onset', gain: -9, cue: e });
      break;
    case 'counter': { // a rolling counter that decelerates with the odometers: 12 ticks, the last one exactly on the lock
      const n = 12, g0 = 0.022, span = COUNTER_LOCK - t;
      let r = 1.1; for (let it = 0; it < 60; it++) r = Math.pow(1 + span * (r - 1) / g0, 1 / (n - 1)); // solve g0 (r^(n-1) - 1) / (r - 1) = span
      let tt = t, gap = g0;
      for (let k = 0; k < n; k++) {
        const last = k === n - 1;
        sfx(last ? 'counter_tick_1.wav' : `counter_tick_${1 + (k % 2)}.wav`, { at: last ? COUNTER_LOCK : tt, align: 'onset', gain: last ? -9 : -10 - k * 0.35 + (rnd() - 0.5),
          rate: last ? 0.8 : 0.97 + rnd() * 0.06, pan: (rnd() - 0.5) * 0.2, cue: k === 0 ? e : last ? { t: COUNTER_LOCK, type: 'counterLock' } : null });
        tt += gap; gap *= r;
      }
      sfx('stamp_punch.wav', { at: COUNTER_LOCK, align: 'onset', gain: -20 });
      break;
    }
    case 'chip': // the chips have a soft 15-20 ms lead-in: anchor their -6 dB point on the frame
      sfx(`chip_${e.i}.wav`, { at: t, align: 'attack', gain: -10, pan: spreadPan(e.i, 8, 0.6), sends: [room(-12)], cue: e }); break;
    case 'node': sfx(`node_${e.i}.wav`, { at: t, align: 'onset', gain: -12, pan: spreadPan(e.i, 8, 0.7), sends: [room(-12), [B.delayIn, -16]], cue: e }); break;
    case 'pulse': { // the light pulse travels the pipeline left -> right
      const span = 1.0;
      sfx('pulse_shimmer.wav', { at: t, align: 'onset', gain: -12, pan: (x) => -0.8 + 1.6 * clamp((x - t) / span, 0, 1), sends: [hall(-10)], cue: e });
      break;
    }
    case 'cardIn':
      sfx(`card_${e.i}.wav`, { at: t, align: 'onset', gain: -10, pan: spreadPan(e.i, 6, 0.6), sends: [room(-14)], cue: e });
      sfx('counter_tick_1.wav', { at: t, align: 'onset', gain: -12, rate: 1 + e.i * 0.05, pan: spreadPan(e.i, 6, 0.6), cue: e }); // crisp edge for the landing
      break;
    case 'stamp':
      if (e.i != null) {
        sfx(`stamp_${1 + e.i}.wav`, { at: t, align: 'onset', gain: -9 + (rnd() - 0.5), pan: spreadPan(e.i, 6, 0.6), sends: [room(-10)], cue: e });
        sfx('stamp_punch.wav', { at: t, align: 'onset', gain: -17, pan: spreadPan(e.i, 6, 0.3), cue: e });
      } else { // the judge's verdict: the music stops for half a beat before it (see MIX), then a heavy stamp + a two-note confirm
        sfx('stamp_7.wav', { at: t, align: 'onset', gain: -6, sends: [room(-8), hall(-10)], cue: e });
        sfx('stamp_punch.wav', { at: t, align: 'onset', gain: -10, cue: e });
        sfx('title_hit_1.wav', { at: t, align: 'onset', gain: -8, sends: [hall(-10)], cue: e });
        place(B.sfx, 'music/bassdrum_orch.wav', { at: t, align: 'onset', gain: -14, len: 2.0, fadeOut: 1.2, sends: [hall(-12)] });
        sfx('title_thock.wav', { at: t, align: 'onset', gain: -10, rate: 0.8, sends: [room(-10)] });
        sfx('label_glass_0.wav', { at: t + BEAT / 4, align: 'onset', gain: -14, pan: -0.15, sends: [hall(-8)] }); // A5 then D6: the
        sfx('label_glass_2.wav', { at: t + BEAT / 2, align: 'onset', gain: -14, pan: 0.15, sends: [hall(-8)] });  // glass taps of the layers
        musicDucks.push({ t0: t - BEAT / 2, t1: t, depth: 10 });
      }
      break;
    case 'stackIn': // the swelling sub/air hit (body peaks ~50 ms in) gets a crisp, lower title thock on the frame
      sfx('stackin_hit.wav', { at: t, align: 'attack', gain: -9, cue: e });
      sfx('title_thock.wav', { at: t, align: 'onset', gain: -10, rate: 0.84, sends: [room(-10)], cue: e });
      sfx('stackin_shimmer.wav', { at: t, align: 'start', gain: -20, len: 2.2, fadeOut: 1.0, sends: [hall(-8)] });
      break;
    case 'label': // CITY .. GLASS: a real tuned glass tap (A5 C6 D6 G6 B6, rising) over the pure-tone ping for pitch clarity
      sfx(`label_glass_${e.i}.wav`, { at: t, align: 'onset', gain: -15, pan: spreadPan(e.i, 5, 0.45), sends: [hall(-10), [B.delayIn, -14]], cue: e });
      sfx(`label_${e.i}.wav`, { at: t, align: 'onset', gain: -19, pan: spreadPan(e.i, 5, 0.45), sends: [hall(-12)], cue: e });
      break;
    case 'riser': { // builds to the silent beat, then hard-stops
      sfx('riser_shepard.wav', { at: SILENT_BEAT, align: 'peak', gain: -19, cutAt: SILENT_BEAT, cue: e });
      sfx('riser_tension.wav', { at: SILENT_BEAT, align: 'peak', gain: -19, cutAt: SILENT_BEAT, cue: e });
      place(B.fx, 'music/cymbal_reverse.wav', { at: SILENT_BEAT, align: 'peak', gain: -14, cutAt: SILENT_BEAT });
      break;
    }
    case 'collapse': // the biggest impact of the film: a slam of thick glass and sub, not a chime
      // the sub falls A1 -> E1 over 0.6 s; a punch kick for the 80-120 Hz chest hit; glass darker and lower; the shimmer a trace
      // (saturated: its 2nd/3rd harmonics carry the weight on any speaker at a lower peak, so the limiter leaves the slam alone)
      sfx('collapse_sub.wav', { at: t, align: 'onset', gain: -2, len: 2.2, fadeOut: 0.8, rateFn: (x) => Math.pow(2, -5 / 12 * clamp(x / 0.6, 0, 1)), fx: fxChain(fxSat(3), (L, R) => { for (const x of [L, R]) for (let i = 0; i < x.length; i++) x[i] *= db(-8); }), cue: e });
      sfx('collapse_impact.wav', { at: t, align: 'onset', gain: -7, len: 3.6, fadeOut: 1.5, sends: [hall(-14)], cue: e });
      place(B.sfx, 'music/kick_punch.wav', { at: t, align: 'onset', gain: -7, len: 0.3, fadeOut: 0.08 });
      sfx('collapse_glass.wav', { at: t, align: 'onset', gain: -13, fx: fxEq(['lp', 7000, 0.7]), sends: [room(-8), hall(-12)], cue: e });
      sfx('collapse_shimmer.wav', { at: t, align: 'start', gain: -27, len: 3.5, fadeOut: 1.5, sends: [hall(-8)] });
      break;
    case 'wipe': { // smooth air swipe sweeping left -> right with the wipe
      const span = 2.0;
      sfx('wipe_air.wav', { at: t, align: 'start', from: 0.7, len: span + 0.4, fadeIn: 0.05, fadeOut: 0.6, gain: -14,
        pan: (x) => -0.7 + 1.4 * clamp((x - t) / span, 0, 1), cue: e });
      break;
    }
    case 'lens': // the four critic lenses: tuned glass taps (A5 C6 D6 F6, rising) over the original wooden ping
      sfx(`lens_glass_${e.i}.wav`, { at: t, align: 'onset', gain: -15, pan: spreadPan(e.i, 4, 0.55), sends: [hall(-10)], cue: e });
      sfx(`lens_${e.i}.wav`, { at: t, align: 'onset', gain: -18, pan: spreadPan(e.i, 4, 0.55), sends: [hall(-12)], cue: e });
      break;
    case 'stat':
      sfx(`stat_${e.i}.wav`, { at: t, align: 'onset', gain: -9, pan: spreadPan(e.i, 5, 0.55), sends: [room(-10)], cue: e });
      sfx('counter_tick_2.wav', { at: t, align: 'onset', gain: -11, rate: 1 + e.i * 0.06, pan: spreadPan(e.i, 5, 0.55), cue: e });
      break;
    case 'gridIn': sfx('gridin_whoosh.wav', { at: t, align: 'onset', gain: -12, cue: e }); break;
    case 'zoom': { // swells into the end hit
      const end = evs('endHit').find((h) => h.t > t);
      sfx('zoom_whoosh.wav', { at: end ? end.t : t + 1, align: 'peak', gain: -12, cutAt: end ? end.t + 0.03 : undefined, cue: e });
      break;
    }
    case 'endHit':
      sfx('end_impact.wav', { at: t, align: 'onset', gain: -11, len: 3.7, fadeOut: 1.6, sends: [hall(-12)], cue: e });
      sfx('end_sub.wav', { at: t, align: 'start', gain: -15, len: 2.4, fadeOut: 1.0, cue: e });
      sfx('collapse_shimmer.wav', { at: t, align: 'start', gain: -20, len: 3.5, fadeOut: 1.8, sends: [hall(-8)] });
      break;
    case 'fadeBlack': // bookend: the film ends as it began, with one drop (the rain ducks 4 dB under it, see AMBIENCE)
      sfx('drop_water_2.wav', { at: t, align: 'onset', gain: -10, sends: [hall(-4), room(-6)], cue: e });
      break;
    // ---- cue types the picture may add (the critics asked for them): the soundtrack follows them when they appear
    case 'fingerWipe': fingerStroke(t, e.t1 != null ? e.t1 : t + 0.6, e); break;
    case 'letter': // the fog writes a letter: one short wet squeak, pitch +-2 st, panned to the letter's x (0..1 across the frame)
      sfx(`finger_squeak_${1 + (e.i || 0) % 2}.wav`, { at: t, align: 'onset', gain: -15 + (rnd() - 0.5) * 2, rate: Math.pow(2, ((rnd() * 4) - 2) / 12),
        pan: e.x != null ? -0.8 + 1.6 * e.x : 0, fx: fxEq(['hp', 600, 0.7]), sends: [room(-14)], cue: e });
      break;
    case 'sweep': // a light sweep across the cards: a soft shimmer panned with it
      sfx('pulse_shimmer.wav', { at: t, align: 'onset', gain: -19, pan: (x) => -0.7 + 1.4 * clamp((x - t) / 1.0, 0, 1), sends: [hall(-10)], cue: e });
      break;
    case 'macroLightning': // the window itself: rain, a close glass tick and thunder, with the music ducked 8 dB
      sfx('thunder_clap_b.wav', { at: t - 0.004, align: 'start', gain: -8, len: 2.4, fadeOut: 1.2, cue: e });
      sfx('lightning_crack.wav', { at: t, align: 'onset', gain: -11, sends: [hall(-8)], cue: e });
      sfx('tick_glass.wav', { at: t + 0.35, align: 'onset', gain: -16 });
      musicDucks.push({ t0: t - 0.2, t1: t + 1.3, depth: 8, attack: 0.15, release: 0.6 });
      break;
    default: throw new Error('no sound for cue type ' + e.type);
  }
  handled.add(e.type);
}
// the end-card finger wipe is drawn by the picture (s_results.js) without a cue of its own: sound it from the same anchors
if (!evs('fingerWipe').length) fingerStroke(WIPE_DERIVED.t, WIPE_DERIVED.t1);

// ================================================================================================ AMBIENCE
function loopBed(rel, gain, offset = 0) { // seamless loop across the whole film
  const s = S('amb/' + rel);
  for (let t = -offset; t < DUR + 1; t += s.dur) place(B.amb, 'amb/' + rel, { at: t, align: 'start', gain, fadeIn: 0.0005, fadeOut: 0.0005 });
}
loopBed('rain_window_a.wav', -2, 0);
loopBed('rain_street.wav', -12, 7.3);
loopBed('city_distant.wav', -17, 3.1);
loopBed('room_tone.wav', -16, 0);
eq(B.amb, ['hp', 70, 0.7], ['lp', 11000, 0.7], ['pk', 3500, 0.8, -2]);
const rainIn = T.rainIn, rainInLen = 1.5;
gainCurve(B.amb, lin([
  // fast-attack fade-in over 1.5 s; the rain is the hero of the cold open, then stays present (9-12 LU under the music):
  // the window is the film's subject, so it is heard in every scene
  [rainIn, -34], [rainIn + 0.06, -8], [rainIn + 0.5, 1], [rainIn + rainInLen, 5],
  [T.prompt - 0.5, 5], [T.prompt + 0.5, -7], [T.real - 0.5, -7], [T.real, -3], // (the typing stays on top)
  [T.layers - 0.5, -3], [T.layers, -1],             // 04: live rain fills the frame
  // the silent beat keeps the rain: for half a beat it plays alone, then the slam
  [T.drop + 0.05, -1], [T.drop + 0.4, -3],
  [T.results - 0.3, -3], [T.results + 0.2, -1],     // results: live rain full screen again
  [T.end - 0.05, -1], [T.end + 0.3, -5], [T.end + 1.5, -3],
  // hold, then follow the picture's fade to black (inOutCubic fadeBlack -> end)
  [FADE, -3], [FADE + 0.3, -6], [FADE + 0.5, -13], [FADE + 0.8, -60],
]));
gainArr(B.amb, duckArray([{ t: FADE, depth: 4, attack: 0.02, hold: 0.15, release: 0.05 }])); // room for the last drop

// ================================================================================================ MIX
// pads: kick pump + filter (opens over the opening and through the tension)
gainArr(B.pads, duckArray(kicks.map((t) => ({ t, depth: 3.5, attack: 0.005, hold: 0.02, release: 0.16 }))));
{ // cutoff interpolated on a log-frequency scale
  const logHz = lin([[0, 900], [T.prompt - 1, 5000], [T.prompt, 7000], [T.real, 3200], [T.layers, 4200], [T.layers + 0.01, 700], // darker under the steps (cinematic, not bright)
    [SILENT_BEAT, 14000], [T.drop, 20000]].map(([t, hz]) => [t, Math.log(hz)]));
  lowpassAuto(B.pads, (t) => Math.exp(logHz(t)));
}
eq(B.pads, ['hp', 90, 0.7]);
eq(B.keys, ['hp', 120, 0.7]);
eq(B.bass, ['lp', 1800, 0.7], ['hp', 28, 0.7]);
eq(B.drums, ['hp', 30, 0.7]);
eq(B.sfx, ['hp', 25, 0.7]);
// tension swell on pads (+ dB through the layers scene)
gainCurve(B.pads, lin([[T.layers, 0], [SILENT_BEAT, 1.5]])); // (gentle: the collapse has to tower over the build)

// returns
const hallRet = freeverb(B.hallIn, { room: 0.88, damp: 0.45, predelay: 0.03, hp: 220, lp: 8000 });
const roomRet = freeverb(B.roomIn, { room: 0.6, damp: 0.5, predelay: 0.008, hp: 250, lp: 9000 });
const dlyRet = pingpong(B.delayIn, 0.375, 0.38, 4500);

if (DEBUG) for (const b of [B.pads, B.keys, B.bass, B.drums, B.fx]) writeWav(path.join(HERE, '..', '..', 'out', 'audio', 'debug', b.name.replace(/ /g, '_') + '.wav'), b.L, b.R, N);
const music = bus('music');
const TRIM = { pads: 6, keys: 3, bass: -4, drums: -4, fx: 0 }; // dB, the balance inside the score
for (const [k, b] of [['pads', B.pads], ['keys', B.keys], ['bass', B.bass], ['drums', B.drums], ['fx', B.fx]]) addInto(music, b, db(TRIM[k]));
addInto(music, dlyRet, db(2));
addInto(music, hallRet, db(1));      // hall return is shared; most of it is music
const sfxBus = B.sfx;
addInto(sfxBus, roomRet, 1);
addInto(sfxBus, hallRet, 0.25);
compress(music, { thr: -12, ratio: 2, att: 0.02, rel: 0.25, knee: 8 });
// the arc: the score breathes with the story (dB on the whole music bus)
gainCurve(music, lin([
  // the prompt: typing over a hush; the Enter opens the pulse up
  [0, 0], [T.prompt, -1], [CUES.prompt.enter - 0.01, -1], [CUES.prompt.enter, 0.5], [T.real - 0.01, 0],
  // 01-03 carry the story: no sag on the cut to 01 (the groove builds instead)
  [T.real, -2], [T.contract - 0.01, -2.5], [T.contract, -2.5], [T.agents, -2], [T.layers - 0.01, -2],
  // 04: the build stays calm so the collapse towers over it
  [T.layers, -3], [SILENT_BEAT, -3.5],
  // the drop runs on through the before/after wipe, then the breakdown under the critic lenses
  [T.drop, 0.5], [BREAK - 0.05, 0], [BREAK, -2], [T.results - 1.0, -2], [T.results, -3], [T.end - 0.01, -2.5],
  [T.end, -3.5],
]));
// energy through the contract and the agents (the slowest pictures): +1.5 dB from the pickup to the last REVIEWED stamp
{ const lastStamp = evs('stamp').filter((e) => e.i != null).pop().t;
  gainCurve(music, lin([[PICKUP - 0.5, 0], [PICKUP, 1.5], [T.agents + BAR / 2, 1.5], [lastStamp, 0.5], [T.layers - 0.25, 0]])); }
// the judge whoosh still stands out: a 3 dB, 120 ms dip of the groove under it (instead of pulling the drop down early)
gainCurve(music, lin([[T.judge - 0.07, 0], [T.judge - 0.05, -3], [T.judge + 0.07, -3], [T.judge + 0.12, 0]]));
// cue-requested dips (the verdict's half-beat of silence, a macro lightning ...)
for (const d of musicDucks) {
  const a = d.attack || 0.02, r = d.release || 0.02;
  gainCurve(music, lin([[d.t0 - a, 0], [d.t0, -d.depth], [d.t1 - 0.005, -d.depth], [d.t1 - 0.005 + r, 0]]));
}

// silent beat before the drop (music and sfx; the rain plays on alone)
const silence = (b) => { const a = Math.round((SILENT_BEAT) * SR), z = Math.round(T.drop * SR) - 24, f = 96;
  for (let n = a; n < z; n++) { const k = n < a + f ? 1 - (n - a) / f : 0; b.L[n] *= k; b.R[n] *= k; } };
silence(music); silence(sfxBus);

// sidechain-style ducking of the music under the big hits
const duckHits = [
  ...titleHits.map((e) => ({ t: e.t, depth: 1.5, hold: 0.05, release: 0.25 })),
  ...evs('lightning').map((e) => ({ t: e.t, depth: 3.5, hold: 0.3, release: 0.8 })),
  { t: T.drop, depth: 1.5, hold: 0.1, release: 0.4 },
  // (no duck under the verdict: the music returns on it after its half-beat of silence)
  { t: T.end, depth: 4, hold: 0.3, release: 1.2 },
];
gainArr(music, duckArray(duckHits));
// tails follow the picture: the music holds while the end card is lit (it fades out from rainOut + 0.5), then an
// equal-power fade reaching silence on the black frame; the sfx (the last drop's reverb) is out by then too
{ const a = T.rainOut + 0.5, z = BLACK;
  for (let n = Math.round(a * SR); n < LEN; n++) { const u = clamp((n / SR - a) / (z - a), 0, 1), g = Math.cos(0.5 * Math.PI * u); music.L[n] *= g; music.R[n] *= g; } }
gainCurve(sfxBus, lin([[FADE + 0.3, 0], [FADE + 0.5, -6], [BLACK, -60]]));
{ const z = Math.round(BLACK * SR); for (const b of [music, sfxBus, B.amb]) { b.L.fill(0, z); b.R.fill(0, z); } }

// ================================================================================================ MASTER
const stems = { music, sfx: sfxBus, ambience: B.amb };
const mixL = new Float32Array(N), mixR = new Float32Array(N);
function sumMix(g) { for (let i = 0; i < N; i++) { let l = 0, r = 0; for (const b of Object.values(stems)) { l += b.L[i]; r += b.R[i]; } mixL[i] = l * g; mixR[i] = r * g; } }
// final 20 ms is digital silence-safe: the beds already fade; enforce a short master fade to be sure
const endFade = (L, R) => { const f = Math.round(0.08 * SR); for (let k = 0; k < f; k++) { const g = 0.5 - 0.5 * Math.cos(Math.PI * k / f); L[N - 1 - k] *= g; R[N - 1 - k] *= g; } };

/* the slam: the collapse is ceiling-bound (music and sfx each 2-7 dB over the ceiling for its first 0.45 s), so more
 * gain only buys more limiting. As in a trailer master, it is driven into a soft clipper instead (+SLAM_DRIVE dB into
 * tanh, knee at the ceiling), only from the hit to +0.6 s and crossfaded out by +1.0 s: a denser, harder impact at the
 * same peak. (The stems do not carry this short clip; they still sum to the mix everywhere else.) */
// the payoff hits that get this treatment: the collapse (the biggest), the judge's verdict and the Enter (small drives)
const SLAMS = [
  { t: T.drop, drive: 4, hold: 0.6, rel: 0.4 },
  { t: VERDICT, drive: 2.5, hold: 0.3, rel: 0.3 },
  { t: CUES.prompt.enter, drive: 2.5, hold: 0.25, rel: 0.25 },
];
function slamClip(L, R) { // only above 120 Hz (complementary split): the sub stays clean, the body and the glass get dense
  const c = db(TP_CEIL), lp = biquad('lp', 120, 0.707);
  for (const sl of SLAMS) {
    const k = db(sl.drive), a = Math.round((sl.t - 0.05) * SR), z = Math.round((sl.t + sl.hold + sl.rel) * SR);
    for (const x of [L, R]) {
      let z1 = 0, z2 = 0;
      for (let n = a; n < z; n++) {
        const v = x[n], lo = lp[0] * v + z1; z1 = lp[1] * v - lp[3] * lo + z2; z2 = lp[2] * v - lp[4] * lo;
        const t = n / SR - sl.t, w = t < 0 ? 0 : t < sl.hold ? 1 : 0.5 + 0.5 * Math.cos(Math.PI * (t - sl.hold) / sl.rel); // wet amount
        const hi = v - lo, y = c * Math.tanh(hi * k / c);
        x[n] = lo + hi + (y - hi) * w;
      }
    }
  }
}
let gain = 1, outL = null, outR = null, L_ = 0, tp = 0, gr = 0;
sumMix(1);
const raw = lufs(mixL, mixR);
gain = db(TARGET_LUFS - raw);
for (let it = 0; it < 6; it++) {
  sumMix(gain);
  outL = Float32Array.from(mixL); outR = Float32Array.from(mixR);
  slamClip(outL, outR);
  endFade(outL, outR);
  gr = limit(outL, outR, N, TP_CEIL);
  L_ = lufs(outL, outR);
  if (Math.abs(L_ - TARGET_LUFS) < 0.05) break;
  gain *= db(TARGET_LUFS - L_);
}
tp = truePeakDb(outL, outR);
let clipped = 0; for (let i = 0; i < N; i++) if (Math.abs(outL[i]) >= 0.9999 || Math.abs(outR[i]) >= 0.9999) clipped++;

writeWav(path.join(HERE, 'mix.wav'), outL, outR, N);
if (DEBUG) { const g = limit.gain; writeWav(path.join(HERE, '..', '..', 'out', 'audio', 'debug', 'limiter_gain.wav'), g, g, N); }
for (const [name, b] of Object.entries(stems)) {
  const L = new Float32Array(N), R = new Float32Array(N);
  let pk = 0;
  for (let i = 0; i < N; i++) { L[i] = b.L[i] * gain; R[i] = b.R[i] * gain; }
  slamClip(L, R); // the same short clip per stem (approximate there; exact sums everywhere else)
  for (let i = 0; i < N; i++) { L[i] *= limit.gain[i]; R[i] *= limit.gain[i]; pk = Math.max(pk, Math.abs(L[i]), Math.abs(R[i])); }
  endFade(L, R);
  writeWav(path.join(HERE, 'stems', name + '.wav'), L, R, N);
  console.log(`stem ${name.padEnd(9)} ${lufs(L, R).toFixed(1)} LUFS, peak ${(20 * Math.log10(pk)).toFixed(1)} dBFS`);
}

const types = new Set(CUES.events.map((e) => e.type));
const missing = [...types].filter((x) => !handled.has(x));
console.log(`mix.wav: ${(N / SR).toFixed(3)} s, ${L_.toFixed(2)} LUFS integrated, true peak ${tp.toFixed(2)} dBTP, limiter max GR ${gr.toFixed(1)} dB, clipped samples ${clipped}`);
console.log('limiter > 1 dB at: ' + [...limit.bins].map(([k, v]) => k.toFixed(2) + 's ' + v.toFixed(1)).join(', '));
console.log(`cue types without a sound: ${missing.length ? missing.join(', ') : 'none'}; ${placements.length} placements, ${placements.filter((p) => p.cue).length} on cues`);
if (REPORT) for (const p of placements.filter((x) => x.cue)) console.log(`${p.cue.t.toFixed(3).padStart(7)} ${p.cue.type.padEnd(10)} anchor@${p.at.toFixed(3)} (${p.align}) ${p.file}`);
// a cue list for listening tools (earshot timeline): every event time
const outDir = path.join(HERE, '..', '..', 'out', 'audio');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'placements.json'), JSON.stringify(placements, null, 1));
