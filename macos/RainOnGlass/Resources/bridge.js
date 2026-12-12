/* Rain on Glass wallpaper bridge. The macOS app injects this at document end, after main.js has run.
 * Native -> page:  RainWallpaper.apply(state)   state = { params, maxFps, backgroundFps, bloomInterval, suspended, background? }
 *                  background = { kind: 'image' | 'video', url }   (absent = the procedural city)
 * Page -> native:  webkit.messageHandlers.rain.postMessage({ type, ... })
 *                  type: 'ready' {width,height,seed} | 'error' {message} | 'background' {ok,url,message?} | 'log' {level,message}
 */
(function () {
  'use strict';
  const post = (m) => { try { window.webkit.messageHandlers.rain.postMessage(m); } catch (e) { /* not embedded */ } };

  // The page's own overlays have no place on a desktop; errors are reported to the app instead.
  const style = document.createElement('style');
  style.textContent = '#loading, #error, #hint, #ui-root { display: none !important; }';
  document.head.appendChild(style);

  for (const level of ['warn', 'error']) {
    const orig = console[level];
    console[level] = function () {
      post({ type: 'log', level, message: Array.prototype.map.call(arguments, String).join(' ').slice(0, 2000) });
      return orig.apply(console, arguments);
    };
  }
  window.addEventListener('error', (e) => post({ type: 'log', level: 'error', message: e.message + ' @ ' + e.filename + ':' + e.lineno }));
  window.addEventListener('unhandledrejection', (e) => post({ type: 'log', level: 'error', message: 'unhandled rejection: ' + (e.reason && e.reason.message || e.reason) }));

  let applied = null;          // last state applied
  let ready = false, failed = false;
  let media = null;            // { url, el } current <img> / <video>
  let mediaGen = 0;
  const isVideo = (m) => !!m && m.el.tagName === 'VIDEO';
  const release = (m) => { if (isVideo(m)) { m.el.pause(); m.el.removeAttribute('src'); m.el.load(); } };
  const num = (v) => (typeof v === 'boolean' ? (v ? 1 : 0) : v);
  const redrawIfSuspended = () => { if (applied && applied.suspended) window.RAIN.advance(0).catch(() => {}); };

  function setBackground(bg) {
    const gen = ++mediaGen;
    const R = window.RAIN.renderer;
    if (!bg) {
      R.clearImage(); release(media); media = null; redrawIfSuspended();
      post({ type: 'background', ok: true, url: null });
      return;
    }
    const fail = (why) => { if (gen === mediaGen) post({ type: 'background', ok: false, url: bg.url, message: why }); };
    const use = (el) => {
      if (gen !== mediaGen) { release({ el }); return; }    // superseded by a newer request
      R.setImage(el);
      release(media);
      media = { url: bg.url, el };
      if (isVideo(media) && !(applied && applied.suspended)) el.play().catch(() => {});
      redrawIfSuspended();
      post({ type: 'background', ok: true, url: bg.url });
    };
    if (bg.kind === 'video') {
      const v = document.createElement('video');
      v.muted = true; v.defaultMuted = true; v.loop = true; v.playsInline = true; v.preload = 'auto';
      v.addEventListener('loadeddata', () => use(v), { once: true });
      v.addEventListener('error', () => fail('could not play the video'), { once: true });
      v.src = bg.url;
      v.load();
    } else {
      const img = new Image();
      img.onload = () => use(img);
      img.onerror = () => fail('could not decode the image');
      img.src = bg.url;
    }
  }

  function applyNow(state) {
    const RAIN = window.RAIN;
    const prev = applied ? applied.params : RAIN.params;   // first time: against what the URL already set
    const diff = {};
    let n = 0;
    for (const k in state.params) if (num(prev[k]) !== state.params[k]) { diff[k] = state.params[k]; n++; }
    const was = applied;
    applied = state;
    if (n) RAIN.setParams(diff);
    if (!was || was.maxFps !== state.maxFps) RAIN.setMaxFps(state.maxFps);
    if (!was || was.backgroundFps !== state.backgroundFps) RAIN.setBackgroundFps(state.backgroundFps);
    if (!was || was.bloomInterval !== state.bloomInterval) RAIN.setBloomInterval(state.bloomInterval);
    const url = state.background ? state.background.url : null;
    const hadUrl = was && was.background ? was.background.url : null;
    if (url !== hadUrl) setBackground(state.background || null);
    if (!was || was.suspended !== state.suspended) {
      RAIN.setSuspended(state.suspended);
      if (isVideo(media)) { if (state.suspended) media.el.pause(); else media.el.play().catch(() => {}); }
    }
  }

  let pending = null;
  window.RainWallpaper = {
    apply(state) { if (ready && !failed) applyNow(state); else pending = state; },
    /** Test/diagnostic hooks. */
    snapshot(quality) { window.RAIN.advance(0); return document.getElementById('gl').toDataURL('image/jpeg', quality || 0.9); },
    debug() {
      const el = media && media.el;
      return { ready, failed, mediaUrl: media ? media.url : null,
        video: isVideo(media) ? { readyState: el.readyState, paused: el.paused, currentTime: el.currentTime, width: el.videoWidth } : null };
    },
  };

  const timer = setInterval(() => {
    const RAIN = window.RAIN;
    if (!RAIN || failed) return;
    if (RAIN.error) { failed = true; post({ type: 'error', message: String(RAIN.error) }); return; }
    if (RAIN.ready && !ready) {
      ready = true;
      const s = RAIN.renderer.stats();
      post({ type: 'ready', width: s.width, height: s.height, seed: RAIN.seed });
      if (pending) { const p = pending; pending = null; applyNow(p); }
    }
  }, 250);
  void timer;   // keeps polling for runtime errors after ready
})();
