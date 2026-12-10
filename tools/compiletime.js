#!/usr/bin/env node
// Measure cold compile+link time of every RG.shaders program (ANGLE/D3D11 compile cost is what users feel at start-up).
// node tools/compiletime.js
const path = require('path');
const fs = require('fs');
const { launch } = require('./chrome');
const ROOT = path.resolve(__dirname, '..');
const FILES = ['js/params.js', 'js/shaders/common.js', 'js/shaders/scene.js', 'js/shaders/blur.js',
  'js/shaders/water.js', 'js/shaders/glass.js', 'js/shaders/post.js'];
(async () => {
  const browser = await launch();
  const page = await browser.newPage();
  await page.goto('about:blank');
  for (const f of FILES) await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, f), 'utf8') });
  const res = await page.evaluate(() => {
    const gl = document.createElement('canvas').getContext('webgl2');
    const out = [];
    const specs = [];
    (function walk(o, n) {
      if (!o || typeof o !== 'object') return;
      if (typeof o.frag === 'string') { specs.push([n, o]); return; }
      for (const k of Object.keys(o)) if (k !== 'common') walk(o[k], n ? n + '.' + k : k);
    })(RG.shaders, '');
    for (const [name, s] of specs) {
      // Salt the source so the browser's program cache can't hide the real cost.
      const salt = '\n// ' + Math.random() + '\n';
      const t0 = performance.now();
      const mk = (t, src) => { const sh = gl.createShader(t); gl.shaderSource(sh, src + salt); gl.compileShader(sh); return sh; };
      const p = gl.createProgram();
      gl.attachShader(p, mk(gl.VERTEX_SHADER, s.vert || RG.shaders.common.fullscreenVert));
      gl.attachShader(p, mk(gl.FRAGMENT_SHADER, s.frag));
      gl.linkProgram(p);
      const ok = gl.getProgramParameter(p, gl.LINK_STATUS);
      out.push({ name, ms: Math.round(performance.now() - t0), ok });
    }
    return out;
  });
  for (const r of res) console.log((r.ok ? 'ok  ' : 'FAIL') + ' ' + String(r.ms).padStart(6) + ' ms  ' + r.name);
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
