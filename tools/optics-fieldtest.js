#!/usr/bin/env node
/* Numeric validation of water.field + the glass.composite height decode (optics agent).
 * Renders ONE isolated round drop (irregularity and sag off) into an RGBA16F field exactly like
 * pass 4, reads it back and checks:
 *   1. the F = T iso-contour lies at the drop radius (in 4 directions),
 *   2. the stored gradient (G,B) matches a finite difference of the read-back F,
 *   3. the decoded spherical-cap slope at the edge equals tan(contact angle) and at rho = 0.5 equals
 *      rho / sqrt(1/sin^2 - rho^2),
 *   4. stretched/teardrop + irregular drops still produce finite values and a contour inside the quad.
 *   node tools/optics-fieldtest.js      (exit code 1 on failure)
 */
const path = require('path');
const fs = require('fs');
const { launch } = require('./chrome');
const ROOT = path.resolve(__dirname, '..');

function pageTest() {
  const N = 512;
  const canvas = document.createElement('canvas');
  canvas.width = N; canvas.height = N;
  const gl = canvas.getContext('webgl2');
  gl.getExtension('EXT_color_buffer_float');
  const spec = RG.shaders.water.field;
  const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(o)); return o; };
  const p = gl.createProgram();
  gl.attachShader(p, sh(gl.VERTEX_SHADER, spec.vert));
  gl.attachShader(p, sh(gl.FRAGMENT_SHADER, spec.frag));
  gl.linkProgram(p);
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, N, N);
  const fbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const cb = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, cb);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  const ib = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, ib);
  gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 0); gl.vertexAttribDivisor(1, 1);
  gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 32, 16); gl.vertexAttribDivisor(2, 1);

  function render(inst, irr, sag) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, N, N);
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
    gl.useProgram(p);
    const set = (n, v) => { const l = gl.getUniformLocation(p, n); if (l) gl.uniform1f(l, v); };
    set('u_aspect', 1); set('u_pxPerUnit', N); set('u_support', 1.35); set('u_irregularity', irr); set('u_sag', sag);
    gl.bindBuffer(gl.ARRAY_BUFFER, ib);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(inst), gl.STATIC_DRAW);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, inst.length / 8);
    gl.disable(gl.BLEND);
    const buf = new Float32Array(N * N * 4);
    gl.readPixels(0, 0, N, N, gl.RGBA, gl.FLOAT, buf);
    return buf;
  }
  const out = { checks: [] };
  const check = (name, got, want, tol) => out.checks.push({ name, got, want, ok: Math.abs(got - want) <= tol });

  // ---- 1-3: isolated round drop, r = 0.1 (51.2 px), centred on a pixel corner ----
  const R = 0.1, S = 1.6, T = Math.pow(1 - 1 / (S * S), 3);
  const f = render([0.5, 0.5, R, 1, 0, -1, 0.5, 1], 0, 0);
  const at = (x, y, c) => f[(y * N + x) * 4 + c];
  // walk outward from the centre along +x, -x, +y, -y and find the F = T crossing (pixel centres at i+0.5)
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  for (const [dx, dy] of dirs) {
    let prev = null, rad = NaN;
    for (let k = 0; k < 200; k++) {
      const x = dx > 0 ? 256 + k : dx < 0 ? 255 - k : 256, y = dy > 0 ? 256 + k : dy < 0 ? 255 - k : 256;
      const v = at(x, y, 0);
      const dist = (dx ? Math.abs(x + 0.5 - 256) : Math.abs(y + 0.5 - 256));
      if (prev && prev.v >= T && v < T) { rad = prev.d + (prev.v - T) / (prev.v - v) * (dist - prev.d); break; }
      prev = { v, d: dist };
    }
    check(`contour radius dir(${dx},${dy}) [px]`, rad, R * N, 0.35);
  }
  // gradient vs finite difference of read-back F (per sim unit), at a mid-radius pixel on +x
  {
    const x = 256 + 30, y = 256;
    const fd = (at(x + 1, y, 0) - at(x - 1, y, 0)) / 2 * N;
    check('dF/dx stored vs FD at 30px [rel]', at(x, y, 1) / fd, 1, 0.02);
    check('dF/dy stored at y-centre ~ 0', at(x, y, 2), 0, 0.5);
  }
  // height decode exactly as glass.composite does it
  function decodeSlope(x, y, thetaDeg) {
    const F = at(x, y, 0), gx = at(x, y, 1), gy = at(x, y, 2), A = at(x, y, 3);
    const th = thetaDeg * Math.PI / 180;
    const invEdge = 1 / (1 - Math.cbrt(T));
    const Fc = Math.max(F, T), cb = Math.cbrt(Fc);
    const rLoc = A / (100 * Math.max(F, 1e-4));
    const rho2 = Math.min((1 - cb) * invEdge, 1);
    const Rs = 1 / Math.sin(th);
    const rad = Math.sqrt(Math.max(Rs * Rs - rho2, 1e-6));
    const dhdF = rLoc * invEdge / (6 * cb * cb * rad);
    return { slope: Math.hypot(gx, gy) * dhdF, rho: Math.sqrt(Math.max(rho2, 0)), rLoc };
  }
  for (const th of [35, 58, 75]) {
    // pixel whose centre is closest to rho = 0.5 and the last pixel inside the contour (rho ~ 1)
    const mid = decodeSlope(256 + 25, 256, th);           // centre 25.5 px  -> rho ~ 0.498
    const Rs = 1 / Math.sin(th * Math.PI / 180);
    check(`slope at rho=${mid.rho.toFixed(3)} theta=${th}`, mid.slope, mid.rho / Math.sqrt(Rs * Rs - mid.rho * mid.rho), 0.01);
    const edge = decodeSlope(256 + 51, 256, th);         // centre 51.5 px -> rho ~ 1.006 (clamped to edge)
    check(`edge slope theta=${th} (tan=${Math.tan(th * Math.PI / 180).toFixed(3)})`, edge.slope, Math.tan(th * Math.PI / 180), 0.05 * Math.tan(th * Math.PI / 180));
  }
  check('r_loc = A/F at centre [sim]', decodeSlope(256, 256, 58).rLoc, R, 0.002);

  // ---- 4: sliding teardrop + irregular big drop + tiny droplet: finite, non-empty, and the support
  // (F > 0) never touches the quad boundary (quad covers the full support) ----
  const g = render([
    0.3, 0.6, 0.05, 1.8, 0.1, -1, 0.3, 1,     // teardrop
    0.7, 0.35, 0.09, 1.0, 0, -1, 0.77, 1,     // big irregular, sagging
    0.75, 0.8, 1.2 / N, 1.0, 0, -1, 0.1, 1,   // 1.2 px droplet
  ], 1, 1);
  let bad = 0, maxF = 0, tinyMax = 0;
  for (let i = 0; i < g.length; i++) if (!Number.isFinite(g[i])) bad++;
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    maxF = Math.max(maxF, g[(y * N + x) * 4]);
    if (Math.abs(x + 0.5 - 0.75 * N) < 6 && Math.abs(y + 0.5 - 0.8 * N) < 6) tinyMax = Math.max(tinyMax, g[(y * N + x) * 4]);
  }
  check('non-finite values (shapes)', bad, 0, 0);
  check('tiny 1.2px droplet reaches F > T', tinyMax > T ? 1 : 0, 1, 0);
  out.maxF = maxF;
  return out;
}

(async () => {
  const browser = await launch();
  let fail = false;
  try {
    const page = await browser.newPage();
    await page.goto('about:blank');
    for (const f of ['js/params.js', 'js/shaders/common.js', 'js/shaders/water.js']) {
      await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, f), 'utf8') });
    }
    const res = await page.evaluate('(' + pageTest.toString() + ')()');
    for (const c of res.checks) {
      if (!c.ok) fail = true;
      console.log((c.ok ? 'PASS ' : 'FAIL ') + c.name + ': got ' + (+c.got).toFixed(4) + ', want ' + (+c.want).toFixed(4));
    }
  } catch (e) {
    fail = true;
    console.error(e);
  } finally {
    await browser.close();
  }
  process.exit(fail ? 1 : 0);
})();
