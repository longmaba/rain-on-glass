#!/usr/bin/env node
// Compile + link every program spec under RG.shaders in headless Chrome (real GPU).
// Usage: node tools/shadercheck.js [js/shaders/foo.js ...]   (default: all shader modules)
const path = require('path');
const fs = require('fs');
const { launch } = require('./chrome');
const ROOT = path.resolve(__dirname, '..');
const ORDER = ['scene.js', 'blur.js', 'water.js', 'glass.js', 'post.js'];

(async () => {
  let files = process.argv.slice(2).map((f) => path.resolve(process.cwd(), f));
  if (!files.length) files = ORDER.map((f) => path.join(ROOT, 'js/shaders', f)).filter((f) => fs.existsSync(f));
  const pre = [path.join(ROOT, 'js/params.js'), path.join(ROOT, 'js/shaders/common.js')];
  const browser = await launch();
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  await page.goto('about:blank');
  for (const f of [...pre, ...files.filter((x) => !pre.includes(x))]) {
    try {
      await page.addScriptTag({ content: fs.readFileSync(f, 'utf8') + '\n//# sourceURL=' + path.basename(f) });
    } catch (e) {
      pageErrors.push(path.basename(f) + ': ' + e.message);
    }
  }
  const result = await page.evaluate(() => {
    const out = { programs: [], renderer: '' };
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2');
    if (!gl) return { fatal: 'no webgl2' };
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    out.renderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : '';
    const specs = [];
    (function walk(obj, name) {
      if (!obj || typeof obj !== 'object') return;
      if (typeof obj.frag === 'string') { specs.push([name, obj]); return; }
      for (const k of Object.keys(obj)) if (k !== 'common') walk(obj[k], name ? name + '.' + k : k);
    })(RG.shaders, '');
    const ctx = (src, log) => {
      const lines = src.split('\n');
      const res = [];
      const re = /ERROR:\s*\d+:(\d+):/g;
      const seen = new Set();
      let m;
      while ((m = re.exec(log))) {
        const ln = +m[1];
        if (seen.has(ln)) continue;
        seen.add(ln);
        for (let i = Math.max(1, ln - 2); i <= Math.min(lines.length, ln + 1); i++) {
          res.push((i === ln ? '>> ' : '   ') + String(i).padStart(4) + '| ' + lines[i - 1]);
        }
        res.push('');
      }
      return res.join('\n');
    };
    const compile = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      const ok = gl.getShaderParameter(s, gl.COMPILE_STATUS);
      const log = ok ? '' : gl.getShaderInfoLog(s);
      return { s, ok, log: ok ? '' : log + '\n' + ctx(src, log) };
    };
    for (const [name, spec] of specs) {
      const rec = { name, ok: true, errors: [], uniforms: [] };
      const vsrc = spec.vert || RG.shaders.common.fullscreenVert;
      const v = compile(gl.VERTEX_SHADER, vsrc);
      const f = compile(gl.FRAGMENT_SHADER, spec.frag);
      if (!v.ok) { rec.ok = false; rec.errors.push('VERTEX:\n' + v.log); }
      if (!f.ok) { rec.ok = false; rec.errors.push('FRAGMENT:\n' + f.log); }
      if (v.ok && f.ok) {
        const p = gl.createProgram();
        gl.attachShader(p, v.s);
        gl.attachShader(p, f.s);
        gl.linkProgram(p);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
          rec.ok = false;
          rec.errors.push('LINK: ' + gl.getProgramInfoLog(p));
        } else {
          const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
          for (let i = 0; i < n; i++) rec.uniforms.push(gl.getActiveUniform(p, i).name);
        }
      }
      out.programs.push(rec);
    }
    return out;
  });
  await browser.close();
  if (result.fatal) { console.error(result.fatal); process.exit(1); }
  console.log('GPU: ' + result.renderer);
  let fail = pageErrors.length > 0;
  for (const e of pageErrors) console.error('SCRIPT ERROR:', e);
  for (const p of result.programs) {
    console.log((p.ok ? 'OK   ' : 'FAIL ') + p.name + (p.ok ? '   uniforms: ' + p.uniforms.join(', ') : ''));
    if (!p.ok) { fail = true; for (const e of p.errors) console.log(e); }
  }
  if (!result.programs.length) { console.error('No program specs found.'); fail = true; }
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
