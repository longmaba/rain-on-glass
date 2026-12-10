/* Rain on Glass film: deterministic motion toolkit.
 * Everything here is a pure function of its arguments (no wall clock). Times are seconds.
 */
(function (root) {
  'use strict';
  const L = {};

  // ---------------------------------------------------------------------------------------------
  // scalar helpers
  // ---------------------------------------------------------------------------------------------
  const clamp = (x, a = 0, b = 1) => (x < a ? a : x > b ? b : x);
  const mix = (a, b, t) => a + (b - a) * t;
  const seg = (t, a, b) => clamp((t - a) / (b - a));           // 0..1 progress of t across [a,b]
  const smooth = (x) => { x = clamp(x); return x * x * (3 - 2 * x); };
  const smoother = (x) => { x = clamp(x); return x * x * x * (x * (x * 6 - 15) + 10); };
  const fract = (x) => x - Math.floor(x);
  Object.assign(L, { clamp, mix, seg, smooth, smoother, fract });

  // ---------------------------------------------------------------------------------------------
  // easing (x in 0..1)
  // ---------------------------------------------------------------------------------------------
  const E = {
    linear: (x) => x,
    inQuad: (x) => x * x,
    outQuad: (x) => 1 - (1 - x) * (1 - x),
    inCubic: (x) => x * x * x,
    outCubic: (x) => 1 - Math.pow(1 - x, 3),
    inOutCubic: (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2),
    inQuart: (x) => x * x * x * x,
    outQuart: (x) => 1 - Math.pow(1 - x, 4),
    inQuint: (x) => x * x * x * x * x,
    outQuint: (x) => 1 - Math.pow(1 - x, 5),
    inOutQuint: (x) => (x < 0.5 ? 16 * x * x * x * x * x : 1 - Math.pow(-2 * x + 2, 5) / 2),
    inExpo: (x) => (x <= 0 ? 0 : Math.pow(2, 10 * x - 10)),
    outExpo: (x) => (x >= 1 ? 1 : 1 - Math.pow(2, -10 * x)),
    inOutExpo: (x) => (x <= 0 ? 0 : x >= 1 ? 1 : x < 0.5 ? Math.pow(2, 20 * x - 10) / 2 : (2 - Math.pow(2, -20 * x + 10)) / 2),
    inCirc: (x) => 1 - Math.sqrt(1 - x * x),
    outCirc: (x) => Math.sqrt(1 - Math.pow(x - 1, 2)),
    outBack: (x, s = 1.70158) => 1 + (s + 1) * Math.pow(x - 1, 3) + s * Math.pow(x - 1, 2),
    inBack: (x, s = 1.70158) => (s + 1) * x * x * x - s * x * x,
    inOutBack: (x, s = 1.70158 * 1.525) => (x < 0.5
      ? (Math.pow(2 * x, 2) * ((s + 1) * 2 * x - s)) / 2
      : (Math.pow(2 * x - 2, 2) * ((s + 1) * (x * 2 - 2) + s) + 2) / 2),
    outElastic: (x) => (x <= 0 ? 0 : x >= 1 ? 1 : Math.pow(2, -10 * x) * Math.sin((x * 10 - 0.75) * (2 * Math.PI / 3)) + 1),
  };
  L.E = E;
  // eased progress across [a,b]
  L.ease = (t, a, b, fn = E.outExpo) => fn(seg(t, a, b));

  // ---------------------------------------------------------------------------------------------
  // springs: closed form, from 0 at tau=0 to 1 (pure function of time since trigger)
  // ---------------------------------------------------------------------------------------------
  // damped spring, omega = natural freq (rad/s), zeta = damping ratio (1 = critical)
  L.spring = function (tau, omega = 14, zeta = 0.55) {
    if (tau <= 0) return 0;
    if (zeta >= 1) return 1 - Math.exp(-omega * tau) * (1 + omega * tau);
    const wd = omega * Math.sqrt(1 - zeta * zeta);
    return 1 - Math.exp(-zeta * omega * tau) * (Math.cos(wd * tau) + (zeta * omega / wd) * Math.sin(wd * tau));
  };
  L.crit = (tau, omega = 12) => L.spring(tau, omega, 1);
  // a decaying "kick" impulse response: 0 at tau=0, quick rise, decays (good for pulses/bumps)
  L.kick = function (tau, rise = 0.04, decay = 0.25) {
    if (tau <= 0) return 0;
    return (1 - Math.exp(-tau / rise)) * Math.exp(-tau / decay);
  };
  // damped oscillation (for wobble after a hit): sin * exp
  L.wobble = (tau, freq = 9, decay = 0.25) => (tau <= 0 ? 0 : Math.sin(tau * freq * 2 * Math.PI) * Math.exp(-tau / decay));

  // ---------------------------------------------------------------------------------------------
  // hashing / noise (deterministic)
  // ---------------------------------------------------------------------------------------------
  L.hash = function (n) {
    const s = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
    return s - Math.floor(s);
  };
  L.hash2 = (a, b) => L.hash(a * 157.31 + b * 71.97);
  L.noise = function (x) {               // smooth value noise, -1..1
    const i = Math.floor(x), f = x - i;
    const u = f * f * (3 - 2 * f);
    return mix(L.hash(i), L.hash(i + 1), u) * 2 - 1;
  };
  L.fbm = (x) => L.noise(x) * 0.6 + L.noise(x * 2.13 + 7.1) * 0.3 + L.noise(x * 4.37 + 3.3) * 0.1;

  // ---------------------------------------------------------------------------------------------
  // DOM helpers (style writes are cached so unchanged values cost nothing)
  // ---------------------------------------------------------------------------------------------
  L.el = function (tag, cls, parent, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    if (parent) parent.appendChild(e);
    return e;
  };
  L.svg = function (tag, attrs, parent) {
    const e = document.createElementNS('http://www.w3.org/2000/svg', tag);
    if (attrs) for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  };
  L.S = function (e, prop, v) {           // set one style property (cached)
    const c = e._sc || (e._sc = {});
    if (c[prop] === v) return;
    c[prop] = v;
    e.style.setProperty(prop, v);
  };
  L.A = function (e, name, v) {           // set one attribute (cached)
    const c = e._ac || (e._ac = {});
    v = String(v);
    if (c[name] === v) return;
    c[name] = v;
    e.setAttribute(name, v);
  };
  L.T = function (e, txt) {               // set text (cached)
    if (e._tc === txt) return;
    e._tc = txt;
    e.textContent = txt;
  };
  const r2 = (x) => Math.round(x * 100) / 100;
  const r4 = (x) => Math.round(x * 10000) / 10000;
  L.r2 = r2; L.r4 = r4;

  /** Standard "kinetic" pose: opacity, translate (px), scale, blur(px), rotate(deg). */
  L.pose = function (e, o) {
    const op = o.o === undefined ? 1 : clamp(o.o);
    L.S(e, 'opacity', String(r4(op)));
    if (op <= 0.001) { L.S(e, 'visibility', 'hidden'); return; }
    L.S(e, 'visibility', 'visible');
    let tr = '';
    if (o.x || o.y) tr += 'translate(' + r2(o.x || 0) + 'px,' + r2(o.y || 0) + 'px) ';
    if (o.z) tr += 'translateZ(' + r2(o.z) + 'px) ';
    if (o.rx) tr += 'rotateX(' + r2(o.rx) + 'deg) ';
    if (o.ry) tr += 'rotateY(' + r2(o.ry) + 'deg) ';
    if (o.r) tr += 'rotate(' + r2(o.r) + 'deg) ';
    if (o.s !== undefined && Math.abs(o.s - 1) > 1e-4) tr += 'scale(' + r4(o.s) + ') ';
    if (o.sx !== undefined || o.sy !== undefined) tr += 'scale(' + r4(o.sx === undefined ? 1 : o.sx) + ',' + r4(o.sy === undefined ? 1 : o.sy) + ') ';
    L.S(e, 'transform', tr || 'none');
    const b = o.b || 0;
    let f = b > 0.05 ? 'blur(' + r2(b) + 'px)' : '';
    if (o.f) f += ' ' + o.f;
    L.S(e, 'filter', f || 'none');
  };
  L.show = (e, on) => L.S(e, 'display', on ? 'block' : 'none');

  /** Split text into per-character spans (spaces kept as non-collapsing spans). */
  L.splitChars = function (e, text) {
    e.textContent = '';
    const out = [];
    for (const ch of text) {
      const s = L.el('span', 'ch', e);
      s.textContent = ch === ' ' ? ' ' : ch;
      out.push(s);
    }
    return out;
  };
  L.splitWords = function (e, text, cls) {
    e.textContent = '';
    const out = [];
    text.split(' ').forEach((w, i, arr) => {
      const m = L.el('span', 'wmask', e);
      const s = L.el('span', 'w' + (cls ? ' ' + cls : ''), m, w);
      out.push(s);
      if (i < arr.length - 1) e.appendChild(document.createTextNode(' '));
    });
    return out;
  };

  /** Number formatting with thousands separators. */
  L.fmt = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

  /**
   * Odometer: rolling digit columns. Build once with the final value; update(x) with the continuous
   * value (0..final). Lower digits spin continuously; higher digits roll over as the lower ones wrap.
   */
  L.Odometer = function (parent, finalValue, cls) {
    const box = L.el('span', 'odo ' + (cls || ''), parent);
    // tabular figures: every digit has the same advance, so a rolling column never slices a wider glyph
    box.style.fontFeatureSettings = "'tnum' 1";
    const str = L.fmt(finalValue);
    const digits = [];
    let place = str.replace(/,/g, '').length - 1;
    for (const ch of str) {
      if (ch === ',') { L.el('span', 'odo-sep', box, ','); continue; }
      const col = L.el('span', 'odo-col', box);
      const strip = L.el('span', 'odo-strip', col);
      for (let d = 0; d <= 10; d++) L.el('span', 'odo-d', strip, String(d % 10));
      // sizer keeps the column as wide as the widest (tabular) digit, whatever digit it lands on
      L.el('span', 'odo-sizer', col, '0');
      digits.push({ col, strip, place: place-- });
    }
    this.box = box;
    this.digits = digits;
    this.final = finalValue;
  };
  L.Odometer.prototype.update = function (x) {
    const n = this.digits.length;
    for (const d of this.digits) {
      const p = Math.pow(10, d.place);
      let pos;
      if (d.place === 0) pos = x % 10;
      else {
        const lower = (x % p) / (p / 10);            // 0..10 position of the next-lower digit
        pos = Math.floor(x / p) % 10 + clamp(lower - 9);
      }
      // leading zeros of a still-small number are dimmed
      const lead = d.place > 0 && x < p && d.place < n;
      L.S(d.strip, 'transform', 'translateY(' + r4(-pos * 100 / 11) + '%)');
      L.S(d.col, 'opacity', lead ? '0.22' : '1');
    }
  };

  // ---------------------------------------------------------------------------------------------
  // camera shake: sum of decaying noise impulses
  // ---------------------------------------------------------------------------------------------
  L.shake = function (t, hits) {
    let x = 0, y = 0, r = 0;
    for (let i = 0; i < hits.length; i++) {
      const h = hits[i];
      const tau = t - h.t;
      if (tau < 0 || tau > h.d * 6) continue;
      const env = Math.exp(-tau / h.d) * Math.min(1, tau / 0.012 + 0.0001);
      const f = h.f || 22;
      x += h.a * env * L.noise(tau * f + i * 13.1);
      y += h.a * env * L.noise(tau * f + i * 7.7 + 50);
      r += h.a * env * 0.03 * L.noise(tau * f * 0.7 + i * 3.3 + 90);
    }
    return { x, y, r };
  };

  root.L = L;
})(window);
