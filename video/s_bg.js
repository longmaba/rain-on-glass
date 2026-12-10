/* Background director: which footage the compositor shows in each scene, and its grade / camera.
 * Runs before the scenes, which may override fields (e.g. the open's reveal lens, the layers' shockwave).
 */
(function () {
  'use strict';
  const { clamp, mix, seg, E, ease } = L;
  const { scene, ev, evs } = CUE;

  FILM.addScene({
    from: 0, to: 1e9,
    update(t, F) {
      const f = F.fx;
      const s = (id) => scene(id);
      const drift = (k) => { f.panX += 14 * L.noise(t * 0.11 + k); f.panY += 9 * L.noise(t * 0.09 + k + 20); };

      if (t < s('open').end) {
        f.A = 'hero';
        f.black = t < ev('dropHit').t;
        f.zoom = mix(1.16, 1.03, E.outCubic(seg(t, 1.0, 5.0)));
        f.dark = 1 - 0.22 * seg(t, 1.8, 2.3);
        f.vig = 0.45;
        const w = seg(t, 4.45, 5.0);
        f.blur = 3.4 * E.inCubic(w);
        f.dark *= 1 - 0.5 * E.inCubic(w);
      } else if (t < s('prompt').end) {
        f.A = 'hero';
        const p = seg(t, s('prompt').start, s('prompt').end);
        f.zoom = 1.1 + 0.05 * p;
        // less blur and a wider drift: drops visibly slide behind the glass card while the prompt is typed
        f.blur = 2.2 + 0.3 * Math.sin(p * 3);
        f.dark = 0.42; f.sat = 0.8; f.vig = 0.6;
        f.panX += 40 * L.noise(t * 0.5 + 1); f.panY += 26 * L.noise(t * 0.43 + 21);
      } else if (t < s('real').end) {
        f.A = 'heroBokeh';
        const p = seg(t, s('real').start, s('real').end);
        f.zoom = 1.18 + 0.08 * p;
        f.panX = -60 + 120 * E.inOutCubic(p);
        f.blur = 0.6; f.dark = 0.5; f.sat = 1.1; f.vig = 0.6;
        drift(2);
      } else if (t < s('contract').end) {
        f.A = 'hero';
        const p = seg(t, s('contract').start, s('contract').end);
        f.zoom = 1.25 - 0.08 * p;
        f.blur = 5.2; f.dark = 0.26; f.sat = 0.6; f.vig = 0.7;
        drift(3);
      } else if (t < s('agents').end) {
        f.A = 'hero';
        const p = seg(t, s('agents').start, s('agents').end);
        f.zoom = 1.08 + 0.06 * p;
        f.blur = 3.6; f.dark = 0.36; f.sat = 0.85; f.vig = 0.6;
        drift(4);
      } else if (t < s('layers').end) {
        f.A = 'hero';
        f.blur = 5.5; f.dark = 0.14; f.sat = 0.6; f.vig = 0.8;
        drift(5);
      } else if (t < s('judge').end) {
        f.A = 'after';
        const p = seg(t, s('judge').start, s('judge').end);
        f.zoom = 1.2 + 0.05 * p;
        f.blur = 6.0; f.dark = 0.3; f.sat = 0.9; f.vig = 0.75;
        drift(6);
      } else if (t < s('end').start) {
        f.A = 'def';
        const p = seg(t, s('results').start, s('end').start);
        f.zoom = 1.12 - 0.07 * E.outCubic(p);
        f.vig = 0.45;
        drift(7);
      } else {
        f.black = true;
      }

      // whoosh at every scene boundary: zoom blur + a little blur, peaks on the boundary
      const w = F.whoosh(t);
      f.zoomBlur += 0.11 * w;
      f.blur += 1.5 * w;
      f.ca += 0.012 * w;
    },
  });
})();
