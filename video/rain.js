/* Live rain iframes for the film.
 *
 * Each LiveRain embeds the real app (../index.html?capture=1...) and owns a LOCAL clock: it only
 * advances while film time is inside one of its `active` intervals, so the number of simulation steps
 * at film time t is a pure function of t (deterministic, monotonic, independent of how seek() is
 * chunked). Events (lightning, finger wipes, drop picks) are pinned to film times and fire exactly
 * before the simulation step that produces that frame.
 *
 * Layer views: after a step, the renderer's intermediate targets are still alive, so re-running only
 * the final pass with params.layerView = 1..5 gives perfectly aligned CITY/BOKEH/MIST/WATER/RAW images
 * of the same instant. capture(lv, fn) does that and hands the app canvas to fn; restore() puts the
 * final image back.
 */
(function (root) {
  'use strict';
  const STEP = 1 / 60;

  function LiveRain(opts) {
    this.id = opts.id;
    this.w = opts.w; this.h = opts.h;
    this.active = opts.active || [[0, 1e9]];
    this.events = [];
    this.cur = 0;           // local steps taken
    this.view = 0;          // layer view currently in the app canvas
    const q = new URLSearchParams({ capture: '1', ui: '0', seed: String(opts.seed), lightning: '0' });
    if (opts.preset) q.set('preset', opts.preset);
    if (opts.params) for (const k in opts.params) q.set(k, String(opts.params[k]));
    const f = document.createElement('iframe');
    f.className = 'rain-frame';
    f.id = 'rain-' + opts.id;
    f.setAttribute('scrolling', 'no');
    f.style.width = this.w + 'px';
    f.style.height = this.h + 'px';
    f.src = '../index.html?' + q.toString();
    (opts.parent || document.body).appendChild(f);
    this.el = f;
    this.loaded = new Promise((res) => f.addEventListener('load', res, { once: true }));
  }

  /** Local seconds elapsed at film time t. */
  LiveRain.prototype.localTime = function (t) {
    let s = 0;
    for (const [a, b] of this.active) s += Math.max(0, Math.min(t, b) - a);
    return s;
  };
  LiveRain.prototype.stepsAt = function (t) { return Math.round(this.localTime(t) / STEP + 1e-6); };
  LiveRain.prototype.isActive = function (t) {
    for (const [a, b] of this.active) if (t >= a && t <= b) return true;
    return false;
  };

  /** Run fn(RAIN) right before the step that produces the frame at film time t. */
  LiveRain.prototype.at = function (t, fn) {
    this.events.push({ step: Math.max(1, this.stepsAt(t)), fn });
    this.events.sort((a, b) => a.step - b.step);
    return this;
  };

  /** A finger stroke: wipes along pts (sim units, y up) from film time t0 to t1, one segment per step. */
  LiveRain.prototype.stroke = function (t0, t1, pathFn, radius) {
    const s0 = this.stepsAt(t0), s1 = this.stepsAt(t1);
    let prev = null;
    for (let s = s0; s <= s1; s++) {
      const u = (s - s0) / Math.max(1, s1 - s0);
      const p = pathFn(u);
      const a = prev || p;
      const seg = { step: Math.max(1, s), fn: (R) => R.sim.wipe(a.x, a.y, p.x, p.y, radius) };
      this.events.push(seg);
      prev = p;
    }
    this.events.sort((a, b) => a.step - b.step);
    return this;
  };

  LiveRain.prototype.ready = async function () {
    await this.loaded;
    const w = this.el.contentWindow;
    for (let i = 0; i < 1200; i++) {
      if (w.RAIN && (w.RAIN.ready || w.RAIN.error)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!w.RAIN || !w.RAIN.ready) throw new Error('rain iframe "' + this.id + '" failed: ' + (w.RAIN && w.RAIN.error));
    this.R = w.RAIN;
    this.canvas = this.el.contentDocument.getElementById('gl');
    return this;
  };

  /** Advance to film time t (no-op when nothing to do). */
  LiveRain.prototype.sync = async function (t) {
    const target = this.stepsAt(t);
    if (target <= this.cur) return false;
    if (this.view !== 0) this.restore();
    for (const ev of this.events) {
      if (ev.step <= this.cur || ev.step > target) continue;
      const n = ev.step - 1 - this.cur;
      if (n > 0) { await this.R.advance(n * STEP); this.cur += n; }
      ev.fn(this.R);
    }
    const n = target - this.cur;
    if (n > 0) { await this.R.advance(n * STEP); this.cur += n; }
    return true;
  };

  /** Re-render only the final pass in layer view lv (0 final, 1 city, 2 bokeh, 3 mist, 4 water, 5 raw). */
  LiveRain.prototype.setView = function (lv) {
    if (lv === this.view) return this.canvas;
    const R = this.R;
    R.params.layerView = lv;
    R.renderer._passFinal();
    this.view = lv;
    return this.canvas;
  };
  LiveRain.prototype.restore = function () {
    if (this.view === 0) return;
    this.R.params.layerView = 0;
    this.R.renderer._passFinal();
    this.view = 0;
  };

  root.LiveRain = LiveRain;
})(window);
