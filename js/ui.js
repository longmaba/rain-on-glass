/* Rain on Glass: control panel (RG.UI).
 *
 *   const ui = new RG.UI({ params, schema: RG.PARAM_SCHEMA, presets: RG.PRESETS,
 *                          onChange(key, value) {}, onAction(name, payload) {},
 *                          store: { url, price } });  // the Mac app: a buy card on top of the panel, only
 *                                                     // when url starts with https://; no url, no card
 *   ui.update(stats)     // fps / drops / droplets / sliding / gpuMs (caller throttles, ~4 Hz)
 *   ui.refresh()         // re-read params into every control (never echoes onChange)
 *   ui.setVisible(bool)  ui.toggle()          // whole UI on/off ('H' is handled by main.js)
 *   ui.setCollapsed(bool) ui.setPaused(bool)  // extras: panel <-> round button, pause button state
 *
 * Actions sent through onAction(name, payload):
 *   'preset'(name) 'flash' 'pause'(newPausedState) 'reset' 'loadImage'(File) 'clearImage'
 *   'screenshot' 'fullscreen'
 *
 * Controls are generated from the schema: numeric entries become sliders (min/max/step), entries with
 * type:'bool' become switches. Groups follow schema order; only Rain and Glass start expanded.
 *
 * Event isolation: pointerdown/pointermove/wheel (and touch/mouse equivalents) never leave the panel,
 * so dragging a slider never wipes the glass. Keyboard: the app's global keys (H, Space, F, L, R, Esc)
 * always pass through to main.js unless a text field has focus; all other keys stay in the panel.
 * Space is reserved for pause, so it never activates a focused panel button (Enter does).
 */
window.RG = window.RG || {};

(function () {
  'use strict';

  // ------------------------------------------------------------------ icons (24x24 stroke glyphs)
  const ICON = {
    drop: '<path d="M12 3.4c3.1 3.9 5.5 7.2 5.5 10.2a5.5 5.5 0 0 1-11 0c0-3 2.4-6.3 5.5-10.2z"/><path d="M9.3 14.4a2.8 2.8 0 0 0 2.3 2.5" opacity=".6"/>',
    sliders: '<path d="M4 7.5h9M17.5 7.5H20M4 16.5h2.5M11 16.5h9"/><circle cx="15.2" cy="7.5" r="2.1"/><circle cx="8.8" cy="16.5" r="2.1"/>',
    close: '<path d="M7 7l10 10M17 7 7 17"/>',
    chevron: '<path d="M6.5 9.5 12 15l5.5-5.5"/>',
    bolt: '<path d="M13.2 3 5.8 13.1h5.4L10.4 21l7.4-10.1h-5.4z"/>',
    pause: '<path d="M9 6v12M15 6v12"/>',
    play: '<path d="M8.5 5.8v12.4l9.8-6.2z"/>',
    reset: '<path d="M4.8 12a7.2 7.2 0 1 0 2.1-5.1"/><path d="M4.6 4.4v3.9h3.9"/>',
    image: '<rect x="3.5" y="5" width="17" height="14" rx="2.2"/><circle cx="9" cy="10" r="1.6"/><path d="M4 17.2l4.6-4.4 3.4 3.2 2.6-2.4 5 4.6"/>',
    clear: '<rect x="3.5" y="5" width="17" height="14" rx="2.2" opacity=".55"/><path d="M9.5 9.5l5 5M14.5 9.5l-5 5"/>',
    camera: '<path d="M4 8.6h3.1l1.7-2.4h6.4l1.7 2.4H20v9.8H4z"/><circle cx="12" cy="13.3" r="3.2"/>',
    expand: '<path d="M4.5 9V4.5H9M15 4.5h4.5V9M19.5 15v4.5H15M9 19.5H4.5V15"/>',
    shrink: '<path d="M9 4.5V9H4.5M15 4.5V9h4.5M19.5 15H15v4.5M9 19.5V15H4.5"/>',
    soundOn: '<path d="M4.5 9.6H8l4.5-3.8v12.4L8 14.4H4.5z"/><path d="M15.6 9.3a4 4 0 0 1 0 5.4M18.1 6.8a7.6 7.6 0 0 1 0 10.4"/>',
    desktop: '<rect x="3.5" y="4.5" width="17" height="11.5" rx="1.8"/><path d="M8.5 19.5h7M12 16v3.5"/>',
    download: '<path d="M12 4.5v10M7.8 10.8 12 15l4.2-4.2"/><path d="M4.8 16.8v1.9a1.8 1.8 0 0 0 1.8 1.8h10.8a1.8 1.8 0 0 0 1.8-1.8v-1.9"/>',
    soundOff: '<path d="M4.5 9.6H8l4.5-3.8v12.4L8 14.4H4.5z"/><path d="M16.2 9.8l4.4 4.4M20.6 9.8l-4.4 4.4"/>',
  };
  function icon(name) {
    return '<svg class="rg-ic" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' + ICON[name] + '</svg>';
  }

  // ------------------------------------------------------------------ small helpers
  function el(tag, cls, attrs, html) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (attrs) for (const k in attrs) if (attrs[k] !== undefined && attrs[k] !== null) e.setAttribute(k, attrs[k]);
    if (html !== undefined) e.innerHTML = html;
    return e;
  }
  function slug(s) { return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); }
  function finite(x) { return typeof x === 'number' && isFinite(x); }
  function pickNum() {
    for (let i = 0; i < arguments.length; i++) if (finite(arguments[i])) return arguments[i];
    return null;
  }
  /** Number of decimals implied by a slider step (0.01 -> 2, 0.25 -> 2, 1 -> 0). */
  function decimalsOf(step) {
    if (!finite(step) || step <= 0) return 2;
    const s = String(step);
    const e = s.indexOf('e-');
    if (e >= 0) return Math.min(4, parseInt(s.slice(e + 2), 10) || 0);
    const i = s.indexOf('.');
    return i < 0 ? 0 : Math.min(4, s.length - i - 1);
  }
  function groupThousands(str) { return str.replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
  function isTextInput(t) {
    if (!t || !t.tagName) return false;
    if (t.isContentEditable) return true;
    if (t.tagName === 'TEXTAREA' || t.tagName === 'SELECT') return true;
    if (t.tagName !== 'INPUT') return false;
    const ty = (t.type || 'text').toLowerCase();
    return ty !== 'range' && ty !== 'checkbox' && ty !== 'radio' && ty !== 'button' && ty !== 'submit' &&
      ty !== 'reset' && ty !== 'file' && ty !== 'color' && ty !== 'image';
  }
  // Keys main.js owns globally; they always propagate out of the panel (lower-cased e.key).
  const APP_KEYS = { h: 1, f: 1, l: 1, r: 1, ' ': 1, spacebar: 1, escape: 1 };
  // Presentation-only unit suffixes.
  const UNIT = { timeScale: '\u00d7', pixelRatio: '\u00d7', waterResolution: '\u00d7' };
  const DEFAULT_OPEN = { Rain: true, Glass: true };
  const MINUS = '\u2212';

  let instanceCount = 0;

  function stopEvent(e) { e.stopPropagation(); }

  // ------------------------------------------------------------------ UI
  class UI {
    constructor(opts) {
      opts = opts || {};
      this.params = opts.params || (RG.defaultParams ? RG.defaultParams() : {});
      this.schema = opts.schema || RG.PARAM_SCHEMA || [];
      this.presets = opts.presets || RG.PRESETS || {};
      this.onChange = typeof opts.onChange === 'function' ? opts.onChange : null;
      this.onAction = typeof opts.onAction === 'function' ? opts.onAction : null;
      this.visible = true;
      this.collapsed = false;
      this.paused = false;
      this.store = opts.store && /^https:\/\//.test(String(opts.store.url || '')) ? { url: String(opts.store.url), price: String(opts.store.price || '') } : null;
      this.order = opts.order && opts.order.token ? { token: String(opts.order.token), env: opts.order.env === 'sandbox' ? 'sandbox' : 'production' } : null;

      this._uid = 'rg' + (instanceCount++ ? instanceCount : '');
      this._controls = [];             // { s, kind, input, val, row, dec, unit, origin, group }
      this._byKey = Object.create(null);
      this._groups = [];               // { name, wrap, btn, body, mod, controls: [] }
      this._chips = [];                // { name, btn }
      this._last = Object.create(null); // last strings written to stats spans (avoid DOM churn)
      this._flashTimer = 0;

      let mount = opts.root || document.getElementById('ui-root');
      if (!mount) {
        mount = el('div', null, { id: 'ui-root' });
        document.body.appendChild(mount);
      }
      this.mount = mount;

      this._build();
      this._bind();

      const narrow = typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 599.98px)').matches;
      this.setCollapsed(opts.collapsed !== undefined ? !!opts.collapsed : narrow);
      this.refresh();
    }

    // ================================================================ public API
    /** Live stats line. Accepts {fps, drops, droplets, sliding, gpuMs, paused} (nested sim/gpu shapes tolerated). */
    // buyer download card: fetch the downloadable files for the customer session
    async _loadOrder() {
      const card = this._orderCard;
      if (!card) return;
      const sub = () => card.querySelector('.rg-buy-sub');
      const title = () => card.querySelector('.rg-buy-title');
      const api = this.order.env === 'sandbox' ? 'https://sandbox-api.polar.sh' : 'https://api.polar.sh';
      try {
        const r = await fetch(api + '/v1/customer-portal/downloadables/', { headers: { Authorization: 'Bearer ' + this.order.token } });
        if (!r.ok) throw new Error('http ' + r.status);
        const data = await r.json();
        const items = (data && data.items) || [];
        const file = items.map((it) => it && it.file).find((f) => f && f.download && f.download.url);
        if (!file) throw new Error('no files yet');
        const a = el('a', 'rg-buy rg-dl', { href: file.download.url,
          'aria-label': 'Download Rain on Glass for Mac (' + (file.name || 'disk image') + ')' },
          '<span class="rg-buy-ic">' + icon('download') + '</span>' +
          '<span class="rg-buy-text"><span class="rg-buy-title">Download Rain on Glass for Mac</span>' +
          '<span class="rg-buy-sub"></span></span>');
        a.querySelector('.rg-buy-sub').textContent = (file.name || 'Download') + (file.size_readable ? ' \u00b7 ' + file.size_readable : '');
        card.replaceWith(a);
        this._orderCard = a;
      } catch (e) {
        card.classList.add('rg-dl-static');
        if (sub()) sub().textContent = 'Your download link is in your email receipt.';
      }
    }

    update(stats) {
      if (!stats || typeof stats !== 'object') return;
      const sim = stats.sim && typeof stats.sim === 'object' ? stats.sim : null;
      const rs = stats.renderer && typeof stats.renderer === 'object' ? stats.renderer : null;
      const fps = pickNum(stats.fps);
      const drops = pickNum(stats.drops, sim && sim.drops);
      const droplets = pickNum(stats.droplets, sim && sim.droplets);
      const sliding = pickNum(stats.sliding, sim && sim.sliding);
      const gpu = pickNum(stats.gpuMs, stats.gpu, rs && rs.gpuMs);

      this._setText('fps', fps === null ? '\u2013' : String(Math.round(fps)));
      const q = fps === null ? '' : fps >= 50 ? 'good' : fps >= 28 ? 'ok' : 'bad';
      if (this._last.q !== q) { this._last.q = q; this._dot.setAttribute('data-q', q); }
      this._setText('drops', drops === null ? '\u2013' : fmtCount(drops));
      this._setText('droplets', droplets === null ? '\u2013' : fmtCount(droplets));
      this._setText('sliding', sliding === null ? '\u2013' : fmtCount(sliding));
      const hasGpu = gpu !== null && gpu >= 0;
      if (this._last.gpuShown !== hasGpu) { this._last.gpuShown = hasGpu; this._statGpu.hidden = !hasGpu; }
      if (hasGpu) this._setText('gpu', gpu < 10 ? gpu.toFixed(1) : String(Math.round(gpu)));
      if (typeof stats.paused === 'boolean' && stats.paused !== this.paused) this.setPaused(stats.paused);
    }

    /** Re-read params into all controls without firing onChange. */
    refresh() {
      for (let i = 0; i < this._controls.length; i++) this._syncControl(this._controls[i]);
      this._syncGroupsModified();
      this._syncPresets();
      this._syncSoundButton();
    }

    setVisible(v) {
      v = !!v;
      this.visible = v;
      this.root.classList.toggle('rg-hidden', !v);
      if (v) this.root.removeAttribute('inert'); else this.root.setAttribute('inert', '');
      this.root.setAttribute('aria-hidden', v ? 'false' : 'true');
      // Never leave keyboard focus stranded inside a hidden panel.
      if (!v && this.root.contains(document.activeElement)) document.activeElement.blur();
      return v;
    }

    toggle() { return this.setVisible(!this.visible); }

    /** Collapse the panel into the small round button (true) or expand it (false). */
    setCollapsed(c) {
      c = !!c;
      const hadFocus = this.root.contains(document.activeElement) && document.activeElement !== document.body;
      this.collapsed = c;
      this.root.classList.toggle('rg-collapsed', c);
      this._fab.setAttribute('aria-expanded', c ? 'false' : 'true');
      if (c) {
        this.panel.setAttribute('inert', '');
        this._fab.removeAttribute('inert');
        this._fab.tabIndex = 0;
      } else {
        this.panel.removeAttribute('inert');
        this._fab.setAttribute('inert', '');
        this._fab.tabIndex = -1;
      }
      // Keyboard users keep their place: focus follows the element that replaced the one they were on.
      if (hadFocus && this._keyboardMode) (c ? this._fab : this._collapseBtn).focus();
      return c;
    }

    /** Reflect the app's pause state on the Pause/Resume button (no onAction). */
    setPaused(p) {
      p = !!p;
      this.paused = p;
      const b = this._btnPause;
      b.setAttribute('aria-pressed', p ? 'true' : 'false');
      b.title = p ? 'Resume (Space)' : 'Pause (Space)';
      b.innerHTML = icon(p ? 'play' : 'pause') + '<span>' + (p ? 'Resume' : 'Pause') + '</span>';
      this._pausedTag.hidden = !p;
    }

    destroy() {
      this._unbind();
      if (this.root && this.root.parentNode) this.root.parentNode.removeChild(this.root);
      this._controls.length = 0;
    }

    // ================================================================ build
    _build() {
      const uid = this._uid;
      const root = (this.root = el('div', 'rg-ui'));

      // Round button the panel collapses into.
      this._fab = el('button', 'rg-fab', {
        type: 'button', 'aria-label': 'Show controls', title: 'Show controls',
        'aria-controls': uid + '-panel', 'aria-expanded': 'true',
      }, icon('sliders'));
      root.appendChild(this._fab);

      const panel = (this.panel = el('section', 'rg-panel', {
        id: uid + '-panel', 'aria-label': 'Rain on Glass controls',
      }));

      // ---- header
      const head = el('header', 'rg-head');
      head.appendChild(el('div', 'rg-brand', null,
        '<span class="rg-logo">' + icon('drop') + '</span><h2 class="rg-title">Rain on Glass</h2>'));
      const tools = el('div', 'rg-tools');
      this._hasAudioParam = this.schema.some((s) => s.key === 'audio' && s.type === 'bool');
      this._btnSound = el('button', 'rg-icon-btn', {
        type: 'button', 'data-act': 'sound', 'aria-pressed': 'false', 'aria-label': 'Rain sound', title: 'Rain sound',
      }, icon('soundOff'));
      if (!this._hasAudioParam) this._btnSound.hidden = true;
      this._btnShot = el('button', 'rg-icon-btn', {
        type: 'button', 'data-act': 'screenshot', 'aria-label': 'Save screenshot', title: 'Save screenshot',
      }, icon('camera'));
      this._btnFull = el('button', 'rg-icon-btn', {
        type: 'button', 'data-act': 'fullscreen', 'aria-label': 'Fullscreen', 'aria-pressed': 'false', title: 'Fullscreen (F)',
      }, icon('expand'));
      // Shown only where the API exists and is allowed (undefined on iPhone Safari = no API).
      const fsOk = document.fullscreenEnabled === true || document.webkitFullscreenEnabled === true;
      if (!fsOk) this._btnFull.hidden = true;
      this._collapseBtn = el('button', 'rg-icon-btn', {
        type: 'button', 'data-act': 'collapse', 'aria-label': 'Hide controls', title: 'Hide controls',
        'aria-controls': uid + '-panel', 'aria-expanded': 'true',
      }, icon('close'));
      tools.appendChild(this._btnSound);
      tools.appendChild(this._btnShot);
      tools.appendChild(this._btnFull);
      tools.appendChild(el('span', 'rg-sep', { 'aria-hidden': 'true' }));
      tools.appendChild(this._collapseBtn);
      head.appendChild(tools);
      panel.appendChild(head);

      // ---- scrolling body
      const body = (this._body = el('div', 'rg-body'));

      // a buyer returning from checkout gets a download card instead of the buy card
      if (this.order) {
        const sec = el('div', 'rg-sec rg-store');
        const card = el('div', 'rg-buy rg-dl', { role: 'status' },
          '<span class="rg-buy-ic">' + icon('download') + '</span>' +
          '<span class="rg-buy-text"><span class="rg-buy-title">Rain on Glass for Mac</span>' +
          '<span class="rg-buy-sub" aria-live="polite">Preparing your download\u2026</span></span>');
        sec.appendChild(card);
        body.appendChild(sec);
        this._orderCard = card;
        this._loadOrder();
      } else if (this.store) {
        const sec = el('div', 'rg-sec rg-store');
        const buy = el('a', 'rg-buy', { href: this.store.url, target: '_blank', rel: 'noopener',
          'aria-label': 'Buy Rain on Glass for Mac, a live wallpaper' + (this.store.price ? ', ' + this.store.price : '') + ' (opens the checkout in a new tab)' },
          '<span class="rg-buy-ic">' + icon('desktop') + '</span>' +
          '<span class="rg-buy-text"><span class="rg-buy-title">Rain on Glass for Mac</span>' +
          '<span class="rg-buy-sub">Live desktop wallpaper</span></span>');
        if (this.store.price) { const p = el('span', 'rg-buy-price'); p.textContent = this.store.price; buy.appendChild(p); }
        sec.appendChild(buy);
        body.appendChild(sec);
      }

      // presets
      const names = Object.keys(this.presets);
      if (names.length) {
        const sec = el('div', 'rg-sec rg-presets', { role: 'group', 'aria-labelledby': uid + '-presets' });
        sec.appendChild(el('div', 'rg-sec-label', { id: uid + '-presets' }, 'Presets'));
        const chips = el('div', 'rg-chips');
        for (const name of names) {
          const b = el('button', 'rg-chip', { type: 'button', 'data-preset': name, 'aria-pressed': 'false' });
          b.textContent = name;
          chips.appendChild(b);
          this._chips.push({ name, btn: b });
        }
        sec.appendChild(chips);
        body.appendChild(sec);
      }

      // actions
      const acts = el('div', 'rg-sec rg-actions', { role: 'group', 'aria-label': 'Actions' });
      acts.appendChild(el('button', 'rg-btn', { type: 'button', 'data-act': 'flash', title: 'Flash lightning (L)' },
        icon('bolt') + '<span>Lightning</span>'));
      this._btnPause = el('button', 'rg-btn', { type: 'button', 'data-act': 'pause', 'aria-pressed': 'false' });
      acts.appendChild(this._btnPause);
      acts.appendChild(el('button', 'rg-btn', { type: 'button', 'data-act': 'reset', title: 'Wipe the glass clean and start over (R)' },
        icon('reset') + '<span>Reset</span>'));
      acts.appendChild(el('button', 'rg-btn rg-wide', { type: 'button', 'data-act': 'loadImage', title: 'Use your own image or video behind the glass' },
        icon('image') + '<span>Image or video\u2026</span>'));
      acts.appendChild(el('button', 'rg-btn', { type: 'button', 'data-act': 'clearImage', title: 'Back to the night city' },
        icon('clear') + '<span>Clear</span>'));
      body.appendChild(acts);

      // parameter groups, in schema order
      const groupMap = Object.create(null);
      for (const s of this.schema) {
        if (!s || !s.key) continue;
        const isBool = s.type === 'bool';
        if (!isBool && !(finite(s.min) && finite(s.max))) continue;  // nothing sensible to render
        const gname = s.group || 'Other';
        let g = groupMap[gname];
        if (!g) {
          g = groupMap[gname] = this._makeGroup(gname, !!DEFAULT_OPEN[gname]);
          body.appendChild(g.wrap);
        }
        const c = isBool ? this._makeToggle(s) : this._makeRange(s);
        c.group = g;
        g.controls.push(c);
        g.pad.appendChild(c.row);
        this._controls.push(c);
        this._byKey[s.key] = c;
      }
      panel.appendChild(body);

      // ---- stats footer
      // line A: fps (+ quality dot), GPU ms, paused tag. line B: drops / droplets / sliding.
      const foot = el('footer', 'rg-foot', { 'aria-label': 'Performance' });
      const lineA = el('div', 'rg-foot-a');
      const lineB = el('div', 'rg-foot-b');
      const fps = el('span', 'rg-fps');
      this._dot = el('i', 'rg-dot', { 'aria-hidden': 'true' });
      fps.appendChild(this._dot);
      this._sFps = el('b', null, null, '\u2013');
      fps.appendChild(this._sFps);
      fps.appendChild(document.createTextNode(' fps'));
      lineA.appendChild(fps);
      this._statGpu = el('span', 'rg-gpu', { hidden: '' });
      this._sGpu = el('b', null, null, '\u2013');
      this._statGpu.appendChild(this._sGpu);
      this._statGpu.appendChild(document.createTextNode(' ms GPU'));
      lineA.appendChild(this._statGpu);
      this._pausedTag = el('span', 'rg-paused-tag', { hidden: '' }, 'Paused');
      lineA.appendChild(this._pausedTag);
      this._sDrops = this._stat(lineB, 'drops');
      this._sDroplets = this._stat(lineB, 'droplets');
      this._sSliding = this._stat(lineB, 'sliding');
      foot.appendChild(lineA);
      foot.appendChild(lineB);
      panel.appendChild(foot);

      // polite live region for action feedback (screen readers only)
      this._live = el('div', 'rg-sr', { role: 'status', 'aria-live': 'polite' });
      panel.appendChild(this._live);

      root.appendChild(panel);

      // hidden file input for 'loadImage'
      this._file = el('input', null, { type: 'file', accept: 'image/*,video/*', hidden: '', tabindex: '-1', 'aria-hidden': 'true' });
      root.appendChild(this._file);

      this._statEls = { fps: this._sFps, drops: this._sDrops, droplets: this._sDroplets, sliding: this._sSliding, gpu: this._sGpu };
      this.setPaused(false);
      this.mount.appendChild(root);
    }

    _stat(foot, label) {
      const span = el('span');
      const b = el('b', null, null, '\u2013');
      span.appendChild(b);
      span.appendChild(document.createTextNode(' ' + label));
      foot.appendChild(span);
      return b;
    }

    _makeGroup(name, open) {
      const id = this._uid + '-g-' + slug(name);
      const wrap = el('div', 'rg-group' + (open ? ' rg-open' : ''), { 'data-group': name });
      const h = el('h3', 'rg-gh');
      const btn = el('button', 'rg-group-btn', {
        type: 'button', id: id + '-btn', 'aria-expanded': open ? 'true' : 'false', 'aria-controls': id,
      }, '<span class="rg-gname"></span><span class="rg-gmod" aria-hidden="true"></span>' + icon('chevron'));
      btn.firstChild.textContent = name;
      h.appendChild(btn);
      const bodyEl = el('div', 'rg-group-body', { id, role: 'group', 'aria-labelledby': id + '-btn' });
      if (!open) bodyEl.setAttribute('inert', '');
      const inner = el('div', 'rg-gi');
      const pad = el('div', 'rg-gi-pad');
      inner.appendChild(pad);
      bodyEl.appendChild(inner);
      wrap.appendChild(h);
      wrap.appendChild(bodyEl);
      const g = { name, wrap, btn, body: bodyEl, pad, mod: btn.querySelector('.rg-gmod'), controls: [] };
      this._groups.push(g);
      btn._rgGroup = g;
      return g;
    }

    _setGroupOpen(g, open) {
      g.wrap.classList.toggle('rg-open', open);
      g.btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (open) g.body.removeAttribute('inert'); else g.body.setAttribute('inert', '');
    }

    _makeRange(s) {
      const id = this._uid + '-p-' + s.key;
      const intLike = !!s.int || (Number.isInteger(s.step) && Number.isInteger(s.min) && Number.isInteger(s.max));
      let label = s.label || s.key;
      let unit = UNIT[s.key] || '';
      // "Drop roundness (deg sign)" -> label "Drop roundness", readout "58" + deg sign
      const m = /\s*\(([^)]{1,3})\)\s*$/.exec(label);
      if (m) { unit = m[1]; label = label.slice(0, m.index); }

      const row = el('div', 'rg-row rg-range', { 'data-key': s.key });
      const top = el('div', 'rg-row-top');
      const lab = el('label', null, { for: id, title: 'Double-click to reset' });
      lab.textContent = label;
      const val = el('span', 'rg-val', { 'aria-hidden': 'true' });
      top.appendChild(lab);
      top.appendChild(val);
      const input = el('input', null, {
        type: 'range', id, min: String(s.min), max: String(s.max),
        step: String(finite(s.step) && s.step > 0 ? s.step : 'any'), 'data-key': s.key,
      });
      // Fill origin: 0 for ranges that straddle zero (e.g. wind), otherwise the minimum.
      const span = s.max - s.min;
      const origin = s.min < 0 && s.max > 0 && span > 0 ? (0 - s.min) / span : 0;
      input.style.setProperty('--z', origin > 0 ? '1' : '0');
      input.style.setProperty('--a', String(origin));
      row.appendChild(top);
      row.appendChild(input);
      return {
        s, kind: 'range', input, val, row, label: lab, unit, origin, span,
        dec: intLike ? 0 : decimalsOf(s.step), int: intLike, lastText: '', lastV: NaN,
      };
    }

    _makeToggle(s) {
      const id = this._uid + '-p-' + s.key;
      const row = el('div', 'rg-row rg-toggle', { 'data-key': s.key });
      const lab = el('label', null, { for: id });
      lab.textContent = s.label || s.key;
      const input = el('input', 'rg-switch', { type: 'checkbox', role: 'switch', id, 'data-key': s.key });
      row.appendChild(lab);
      row.appendChild(input);
      return { s, kind: 'bool', input, row, label: lab, lastV: undefined };
    }

    // ================================================================ formatting / sync
    _format(c, v) {
      let str;
      if (c.int) {
        str = groupThousands(String(Math.round(Math.abs(v))));
        if (Math.round(v) < 0) str = MINUS + str;
      } else {
        str = Math.abs(v).toFixed(c.dec);
        // avoid "-0.00"
        if (v < 0 && Number(str) !== 0) str = MINUS + str;
      }
      return str + c.unit;
    }

    _value(c) {
      const s = c.s;
      let v = this.params[s.key];
      if (c.kind === 'bool') return v === undefined ? !!s.def : !!v;
      v = +v;
      if (!isFinite(v)) v = +s.def;
      if (!isFinite(v)) v = s.min;
      return v;
    }

    _syncControl(c) {
      const v = this._value(c);
      if (c.kind === 'bool') {
        if (c.input.checked !== v) c.input.checked = v;
        c.input.setAttribute('aria-checked', v ? 'true' : 'false');
        c.row.classList.toggle('rg-changed', v !== !!c.s.def);
        c.lastV = v;
        return;
      }
      if (v === c.lastV) return;
      c.lastV = v;
      const s = c.s;
      // Only touch input.value if it differs (keeps the thumb steady mid-drag).
      if (parseFloat(c.input.value) !== v) c.input.value = String(v);
      const t = c.span > 0 ? Math.min(1, Math.max(0, (v - s.min) / c.span)) : 0;
      if (c.origin > 0) {
        c.input.style.setProperty('--a', String(Math.min(c.origin, t)));
        c.input.style.setProperty('--b', String(Math.max(c.origin, t)));
      } else {
        c.input.style.setProperty('--b', String(t));
      }
      const text = this._format(c, v);
      if (text !== c.lastText) {
        c.lastText = text;
        c.val.textContent = text;
        c.input.setAttribute('aria-valuetext', text);
      }
      c.row.classList.toggle('rg-changed', Math.abs(v - s.def) > 1e-9);
    }

    _syncGroupsModified() {
      for (const g of this._groups) {
        let n = 0;
        for (const c of g.controls) if (c.row.classList.contains('rg-changed')) n++;
        g.mod.classList.toggle('rg-on', n > 0);
        g.mod.title = n ? n + ' changed' : '';
      }
    }

    _syncPresets() {
      const p = this.params;
      let active = null;
      for (const { name } of this._chips) {
        const pr = this.presets[name];
        let match = true;
        for (const k in pr) {
          const a = p[k], b = pr[k];
          if (typeof b === 'number') { if (!(Math.abs(+a - b) <= 1e-6)) { match = false; break; } }
          else if (a !== b) { match = false; break; }
        }
        if (match) { active = name; break; }
      }
      for (const ch of this._chips) ch.btn.setAttribute('aria-pressed', ch.name === active ? 'true' : 'false');
    }

    _syncSoundButton() {
      if (!this._hasAudioParam) return;
      const on = !!this.params.audio;
      const b = this._btnSound;
      if (b.getAttribute('aria-pressed') === String(on)) return;
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      b.title = on ? 'Mute rain sound' : 'Rain sound';
      b.innerHTML = icon(on ? 'soundOn' : 'soundOff');
    }

    _syncFullscreen() {
      const on = !!(document.fullscreenElement || document.webkitFullscreenElement);
      const b = this._btnFull;
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      b.title = on ? 'Exit fullscreen (F)' : 'Fullscreen (F)';
      b.setAttribute('aria-label', on ? 'Exit fullscreen' : 'Fullscreen');
      b.innerHTML = icon(on ? 'shrink' : 'expand');
    }

    _setText(k, str) {
      if (this._last[k] === str) return;
      this._last[k] = str;
      this._statEls[k].textContent = str;
    }

    _announce(msg) {
      // Re-set to make repeated identical messages announce again.
      this._live.textContent = '';
      this._live.textContent = msg;
    }

    // ================================================================ changes / actions
    /** Set a param from the UI: fire onChange, keep params authoritative, resync dependent UI. */
    _emit(key, value) {
      const p = this.params;
      const before = p[key];
      if (this.onChange) {
        try { this.onChange(key, value); } catch (err) { console.error('[RG] UI onChange(' + key + ') failed:', err); }
      }
      // If the host didn't store the value itself, store it so refresh() can never revert the user.
      if (p[key] === before && before !== value) p[key] = value;
      const c = this._byKey[key];
      if (c) this._syncControl(c);
      this._syncGroupsModified();
      this._syncPresets();
      if (key === 'audio') this._syncSoundButton();
    }

    _action(name, payload) {
      if (this.onAction) {
        try { this.onAction(name, payload); } catch (err) { console.error('[RG] UI onAction(' + name + ') failed:', err); }
      }
    }

    _resetToDefault(c) {
      const def = c.s.def;
      this._emit(c.s.key, c.kind === 'bool' ? !!def : def);
      // brief highlight of the readout so the reset is noticeable
      c.row.classList.add('rg-flash');
      clearTimeout(c._flashT);
      c._flashT = setTimeout(() => c.row.classList.remove('rg-flash'), 350);
      this._announce((c.s.label || c.s.key) + ' reset to default');
    }

    // ================================================================ events
    _bind() {
      const root = this.root;
      // Bound handlers created once (no per-event closures).
      this._h = {
        input: (e) => this._onInput(e),
        change: (e) => this._onInputChange(e),
        click: (e) => this._onClick(e),
        dblclick: (e) => this._onDblClick(e),
        keydown: (e) => this._onKeyDown(e),
        keyup: (e) => this._onKeyUp(e),
        pointerup: (e) => this._onPointerUp(e),
        file: () => this._onFile(),
        fs: () => this._syncFullscreen(),
        docKey: (e) => this._onDocKey(e),
        docPointer: () => { this._keyboardMode = false; },
        blur: () => this._blurPointerFocus(),
      };
      const h = this._h;
      root.addEventListener('input', h.input);
      root.addEventListener('change', h.change);
      root.addEventListener('click', h.click);
      root.addEventListener('dblclick', h.dblclick);
      root.addEventListener('keydown', h.keydown);
      root.addEventListener('keyup', h.keyup);
      root.addEventListener('pointerup', h.pointerup);
      // Isolation: these never reach canvas/window handlers (pointerup and click are deliberately
      // left alone so a wipe that ends over the panel still terminates, and first-gesture hooks work).
      const passive = { passive: true };
      root.addEventListener('pointerdown', stopEvent);
      root.addEventListener('pointermove', stopEvent);
      root.addEventListener('mousedown', stopEvent);
      root.addEventListener('mousemove', stopEvent);
      root.addEventListener('touchstart', stopEvent, passive);
      root.addEventListener('touchmove', stopEvent, passive);
      root.addEventListener('wheel', stopEvent, passive);
      root.addEventListener('dblclick', stopEvent);
      this._file.addEventListener('change', h.file);
      document.addEventListener('fullscreenchange', h.fs);
      document.addEventListener('webkitfullscreenchange', h.fs);
      // Track input modality so focus only moves programmatically for keyboard users.
      document.addEventListener('keydown', h.docKey, true);
      document.addEventListener('pointerdown', h.docPointer, true);
    }

    _unbind() {
      const root = this.root, h = this._h;
      if (!h) return;
      root.removeEventListener('input', h.input);
      root.removeEventListener('change', h.change);
      root.removeEventListener('click', h.click);
      root.removeEventListener('dblclick', h.dblclick);
      root.removeEventListener('keydown', h.keydown);
      root.removeEventListener('keyup', h.keyup);
      root.removeEventListener('pointerup', h.pointerup);
      root.removeEventListener('pointerdown', stopEvent);
      root.removeEventListener('pointermove', stopEvent);
      root.removeEventListener('mousedown', stopEvent);
      root.removeEventListener('mousemove', stopEvent);
      root.removeEventListener('touchstart', stopEvent);
      root.removeEventListener('touchmove', stopEvent);
      root.removeEventListener('wheel', stopEvent);
      root.removeEventListener('dblclick', stopEvent);
      this._file.removeEventListener('change', h.file);
      document.removeEventListener('fullscreenchange', h.fs);
      document.removeEventListener('webkitfullscreenchange', h.fs);
      document.removeEventListener('keydown', h.docKey, true);
      document.removeEventListener('pointerdown', h.docPointer, true);
      this._h = null;
    }

    _onDocKey(e) {
      if (e.key === 'Tab') this._keyboardMode = true;
      // Space toggles pause in main.js; mirror it optimistically (update(stats).paused stays authoritative).
      if ((e.key === ' ' || e.key === 'Spacebar') && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey &&
          !isTextInput(e.target)) {
        this.setPaused(!this.paused);
      }
    }

    _onInput(e) {
      const t = e.target;
      const key = t && t.getAttribute && t.getAttribute('data-key');
      const c = key && this._byKey[key];
      if (!c || c.kind !== 'range') return;
      let v = parseFloat(t.value);
      if (!isFinite(v)) return;
      if (c.int) v = Math.round(v);
      this._emit(key, v);
    }

    _onInputChange(e) {
      const t = e.target;
      if (t === this._file) return;
      const key = t && t.getAttribute && t.getAttribute('data-key');
      const c = key && this._byKey[key];
      if (!c || c.kind !== 'bool') return;
      this._emit(key, !!t.checked);
    }

    _onClick(e) {
      const t = e.target && e.target.closest ? e.target.closest('button') : null;
      if (!t || !this.root.contains(t)) return;
      if (t === this._fab) { this.setCollapsed(false); return; }
      if (t._rgGroup) {
        const g = t._rgGroup;
        this._setGroupOpen(g, !g.wrap.classList.contains('rg-open'));
        return;
      }
      const preset = t.getAttribute('data-preset');
      if (preset !== null) {
        this._action('preset', preset);
        this.refresh();
        this._announce('Preset: ' + preset);
        return;
      }
      switch (t.getAttribute('data-act')) {
        case 'collapse': this.setCollapsed(true); break;
        case 'sound': this._emit('audio', !this.params.audio); break;
        case 'screenshot': this._action('screenshot'); this._announce('Screenshot saved'); break;
        case 'fullscreen': this._action('fullscreen'); break;
        case 'flash': this._action('flash'); break;
        case 'pause': {
          const p = !this.paused;
          this.setPaused(p);
          this._action('pause', p);
          this._announce(p ? 'Paused' : 'Resumed');
          break;
        }
        case 'reset': this._action('reset'); this.refresh(); this._announce('Reset'); break;
        case 'loadImage': this._file.click(); break;
        case 'clearImage': this._action('clearImage'); break;
        default: break;
      }
    }

    _onDblClick(e) {
      const lab = e.target && e.target.closest ? e.target.closest('label') : null;
      if (!lab) return;
      const row = lab.closest('.rg-range');
      const c = row && this._byKey[row.getAttribute('data-key')];
      if (!c) return;
      e.preventDefault();
      const sel = window.getSelection && window.getSelection();
      if (sel && sel.removeAllRanges) sel.removeAllRanges();
      this._resetToDefault(c);
    }

    _onKeyDown(e) {
      const t = e.target;
      this._keyboardMode = true;
      if (isTextInput(t)) { e.stopPropagation(); return; }   // typing: nothing escapes
      const k = (e.key || '').toLowerCase();
      if (k === ' ' || k === 'spacebar') {
        // Space is the app's pause key: let it through, but don't also "click" the focused control.
        if (isActivatable(t)) e.preventDefault();
        return;
      }
      if (k === 'enter' && t && t.type === 'checkbox') {
        // Space is reserved, so Enter toggles switches.
        e.preventDefault();
        t.click();
        e.stopPropagation();
        return;
      }
      if (k === 'escape' && !this.collapsed && this.root.contains(t) && t !== document.body) {
        // Esc inside the panel collapses it (and still propagates for e.g. fullscreen exit).
        this.setCollapsed(true);
        return;
      }
      if (APP_KEYS[k] && !e.ctrlKey && !e.metaKey && !e.altKey) return;  // H F L R pass through
      e.stopPropagation();   // arrows, Home/End, PageUp/Down, Enter... stay in the panel
    }

    _onKeyUp(e) {
      const k = (e.key || '').toLowerCase();
      if ((k === ' ' || k === 'spacebar') && isActivatable(e.target)) e.preventDefault();
    }

    /** After a mouse/touch interaction, drop focus so global shortcuts (H, Space...) keep working. */
    _onPointerUp(e) {
      if (e.pointerType === 'mouse' || e.pointerType === 'touch' || e.pointerType === 'pen') {
        this._keyboardMode = false;
        setTimeout(this._h.blur, 0);
      }
    }

    _blurPointerFocus() {
      const a = document.activeElement;
      if (a && a !== document.body && this.root.contains(a) && !isTextInput(a) && !this._keyboardMode) a.blur();
    }

    _onFile() {
      const f = this._file.files && this._file.files[0];
      if (f) {
        this._action('loadImage', f);
        this._announce('Loading ' + f.name);
      }
      this._file.value = '';   // allow picking the same file again
    }
  }

  function isActivatable(t) {
    if (!t || !t.tagName) return false;
    return t.tagName === 'BUTTON' || (t.tagName === 'INPUT' && (t.type === 'checkbox' || t.type === 'radio'));
  }

  function fmtCount(n) {
    n = Math.max(0, Math.round(n));
    if (n < 10000) return groupThousands(String(n));
    if (n < 1e6) return (n / 1000).toFixed(n < 1e5 ? 1 : 0) + 'k';
    return (n / 1e6).toFixed(1) + 'M';
  }

  RG.UI = UI;
})();
