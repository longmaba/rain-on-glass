#!/usr/bin/env node
/* Standalone optics preview (optics agent). Runs water.field -> fog (stamps + fogUpdate) ->
 * glass.composite -> simple bloom + ACES/sRGB in headless Chrome on the real GPU, using ONLY
 * js/params.js, js/shaders/common.js, js/shaders/water.js and js/shaders/glass.js (plus its own
 * minimal WebGL2 code and a synthetic HDR night city).
 *
 *   node tools/preview-optics.js [--out out/optics] [--waterRes 1] [--lightning 0] [--quick]
 *                                [--set key=value,key=value]   (schema keys, e.g. contactAngle=75)
 *
 * Writes (to --out, default out/optics):
 *   full.png        1280x720, default params          lightning.png  same with u_lightning = 1
 *   zoom.png        4x nearest crop of the big drop   zoom-rim.png   10x crop of the same drop (AA check)
 *   zoom-tear.png   sliding teardrop + beaded trail   zoom-pair.png  merging pair (metaball union)
 *   zoom-street.png drop in front of the street       zoom-wipe.png  finger wipe (film striations, beads)
 *   zoom-oldtrail.png  half re-misted trail (noisy front)   zoom-droplets.png  8x tiny droplets
 *   grid.png        contact angle 35/58/75 (rows) x refraction 0.5/1/1.5 (columns), 4x crops
 *   field.png fog.png scene.png bokeh.png   debug views of the intermediate targets
 * Exit code 1 on shader/GL errors or any non-finite value in the HDR, field or fog targets.
 * See also tools/optics-fieldtest.js (numeric validation of the field + height decode).
 */
const path = require('path');
const fs = require('fs');
const { launch } = require('./chrome');

const ROOT = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
function opt(k, d) {
  const i = argv.indexOf('--' + k);
  if (i < 0) return d;
  const v = argv[i + 1];
  return v !== undefined && !v.startsWith('--') ? v : true;
}
const OUT = path.resolve(process.cwd(), opt('out', path.join(ROOT, 'out/optics')));
const overrides = {};
String(opt('set', '') || '').split(',').filter(Boolean).forEach((kv) => {
  const [k, v] = kv.split('=');
  overrides[k] = v === 'true' ? true : v === 'false' ? false : parseFloat(v);
});
const opts = {
  waterRes: parseFloat(opt('waterRes', '1')),
  quick: !!opt('quick', false),
  overrides,
};

// --------------------------------------------------------------------------------------------------
// Everything below inside pageMain() runs in the browser.
// --------------------------------------------------------------------------------------------------
function pageMain() {
  window.__runPreview = function (opts) {
    const W = 1280, H = 720, ASP = W / H;
    const t0 = performance.now();
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    document.body.appendChild(canvas);
    const gl = canvas.getContext('webgl2', { preserveDrawingBuffer: true, antialias: false, alpha: false });
    if (!gl) throw new Error('no WebGL2');
    if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('no EXT_color_buffer_float');
    gl.getExtension('OES_texture_float_linear');
    const C = RG.shaders.common;
    const log = [];
    const warned = new Set();

    // ---------------- GL helpers ----------------
    function compile(type, src, name) {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(name + ': ' + gl.getShaderInfoLog(s));
      return s;
    }
    function program(spec, name) {
      const p = gl.createProgram();
      gl.attachShader(p, compile(gl.VERTEX_SHADER, spec.vert || C.fullscreenVert, name + '.vert'));
      gl.attachShader(p, compile(gl.FRAGMENT_SHADER, spec.frag, name + '.frag'));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(name + ' link: ' + gl.getProgramInfoLog(p));
      const uniforms = [];
      const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
      for (let i = 0; i < n; i++) {
        const info = gl.getActiveUniform(p, i);
        const un = info.name.replace(/\[0\]$/, '');
        uniforms.push({ name: un, type: info.type, loc: gl.getUniformLocation(p, un) });
      }
      return { p, uniforms, defaults: spec.defaults || {}, name };
    }
    // Generic name-based binding, exactly like the contract's renderer: dictionary, then spec defaults.
    function use(prog, dict) {
      gl.useProgram(prog.p);
      let unit = 0;
      for (const u of prog.uniforms) {
        let v = dict[u.name];
        if (v === undefined) v = prog.defaults[u.name];
        if (v === undefined) {
          const key = prog.name + ':' + u.name;
          if (!warned.has(key)) { warned.add(key); log.push('WARN missing uniform ' + key); }
          continue;
        }
        switch (u.type) {
          case gl.SAMPLER_2D:
            gl.activeTexture(gl.TEXTURE0 + unit);
            gl.bindTexture(gl.TEXTURE_2D, v);
            gl.uniform1i(u.loc, unit++);
            break;
          case gl.FLOAT: gl.uniform1f(u.loc, v); break;
          case gl.FLOAT_VEC2: gl.uniform2fv(u.loc, v); break;
          case gl.FLOAT_VEC3: gl.uniform3fv(u.loc, v); break;
          case gl.FLOAT_VEC4: gl.uniform4fv(u.loc, v); break;
          case gl.INT: case gl.BOOL: gl.uniform1i(u.loc, v | 0); break;
          default: log.push('WARN unhandled uniform type ' + u.name);
        }
      }
    }
    function target(w, h, { wrap = gl.CLAMP_TO_EDGE, mip = false } = {}) {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      const levels = mip ? Math.floor(Math.log2(Math.max(w, h))) + 1 : 1;
      gl.texStorage2D(gl.TEXTURE_2D, levels, gl.RGBA16F, w, h);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mip ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('FBO incomplete');
      return { tex, fbo, w, h, mip };
    }

    const fsVao = gl.createVertexArray();
    gl.bindVertexArray(fsVao);
    const fsBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, fsBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const instVao = gl.createVertexArray();
    gl.bindVertexArray(instVao);
    const cornerBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, cornerBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const instBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, instBuf);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 32, 16);
    gl.vertexAttribDivisor(2, 1);
    gl.bindVertexArray(null);

    let frame = { u_time: 30.0, u_frame: 0, u_dt: 1 / 60, u_aspect: ASP, u_lightning: 0 };
    function bindTarget(t) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, t ? t.fbo : null);
      const w = t ? t.w : W, h = t ? t.h : H;
      gl.viewport(0, 0, w, h);
      return [w, h];
    }
    function drawFS(prog, t, dict) {
      const res = bindTarget(t);
      use(prog, Object.assign({}, params_u, frame, { u_res: res }, dict));
      gl.bindVertexArray(fsVao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    function drawInst(prog, t, dict, data, count) {
      const res = bindTarget(t);
      use(prog, Object.assign({}, params_u, frame, { u_res: res }, dict));
      gl.bindVertexArray(instVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, instBuf);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
    }

    // ---------------- params ----------------
    const params = RG.defaultParams();
    Object.assign(params, opts.overrides || {});
    let params_u = RG.paramUniforms(params);

    // ---------------- harness-only shaders: synthetic night city, bokeh, fog blur, display -------------
    const sceneSpec = { frag: C.header + C.lib + `
in vec2 v_uv;
uniform vec2 u_res;
uniform float u_aspect;
uniform float u_lightning;
layout(location = 0) out vec4 o_color;

vec3 palette(float k) {
  if (k < 0.30) return vec3(1.0, 0.55, 0.18);      // sodium street lamps
  if (k < 0.45) return vec3(1.0, 0.86, 0.70);      // warm white
  if (k < 0.57) return vec3(0.80, 0.90, 1.0);      // cool LED / headlights
  if (k < 0.72) return vec3(1.0, 0.08, 0.04);      // tail lights
  if (k < 0.78) return vec3(0.15, 1.0, 0.35);      // traffic green
  if (k < 0.86) return vec3(1.0, 0.15, 0.6);       // magenta neon
  if (k < 0.93) return vec3(0.1, 0.75, 1.0);       // cyan neon
  return vec3(1.0, 0.75, 0.1);                     // amber
}

vec3 buildings(vec2 p, vec3 col, float seed, float cellW, float baseY, float hMin, float hMax, float lit, float haze) {
  float ci = floor(p.x / cellW);
  vec3 hh = hash32(vec2(ci, seed));
  float w = cellW * (0.72 + 0.28 * hh.y);
  float lx = p.x - ci * cellW;
  float top = baseY + mix(hMin, hMax, hh.x * hh.x);
  if (lx < w && p.y < top) {
    vec3 bc = vec3(0.0035, 0.004, 0.0055) + col * haze;
    float cols = 3.0 + floor(hh.z * 6.0);
    vec2 wg = vec2(lx / w * cols, (top - p.y) / (0.018 + 0.01 * hh.y));
    vec2 wi = floor(wg), wf = fract(wg);
    float win = step(0.2, wf.x) * step(wf.x, 0.8) * step(0.25, wf.y) * step(wf.y, 0.75);
    vec3 wh = hash32(wi + vec2(ci * 13.0, seed * 7.0));
    float on = step(1.0 - lit, wh.x);
    vec3 wc = mix(vec3(1.0, 0.70, 0.36), vec3(0.72, 0.85, 1.0), step(0.78, wh.y)) * (0.15 + 0.9 * wh.z * wh.z);
    return bc + wc * win * on;
  }
  return col;
}

void main() {
  vec2 uv = v_uv;
  float asp = u_aspect;
  vec2 p = vec2(uv.x * asp, uv.y);
  float px = 1.0 / u_res.y;
  float hz = 0.30;
  float t = smoothstep(hz, 1.0, uv.y);
  vec3 col = mix(vec3(0.075, 0.045, 0.028), vec3(0.008, 0.010, 0.020), pow(t, 0.55));
  col *= 0.7 + 0.65 * fbm(p * vec2(1.4, 3.2) + vec2(3.0, 1.0), 5);
  col += vec3(0.55, 0.6, 0.8) * (u_lightning * 0.35) * smoothstep(0.35, 1.0, uv.y) * fbm(p * 2.0 + 9.0, 4);
  col = buildings(p, col, 1.0, 0.085, hz, 0.06, 0.30, 0.22, 0.55);
  col = buildings(p, col, 2.0, 0.13, hz - 0.02, 0.03, 0.45, 0.32, 0.25);
  col = buildings(p + vec2(0.37, 0.0), col, 3.0, 0.21, hz - 0.04, 0.0, 0.22, 0.4, 0.08);
  if (uv.y < hz - 0.04) {                                   // wet street
    float sy = (hz - 0.04 - uv.y);
    col = vec3(0.006, 0.0055, 0.006) + vec3(0.05, 0.03, 0.02) * exp(-sy * 9.0);
  }
  for (int i = 0; i < 150; i++) {
    vec4 h = hash42(vec2(float(i) * 1.37, 3.7));
    vec4 h2 = hash42(vec2(float(i) * 2.11, 9.1));
    vec2 lp = vec2(h.x * asp, mix(0.10, 0.62, h.y * h.y));
    vec3 lc = palette(h.z);
    float I = mix(6.0, 70.0, h.w * h.w * h.w);
    float sz = mix(0.55, 1.5, h2.x) * px;
    vec2 dv = p - lp;
    float d2 = dot(dv, dv);
    col += lc * I * exp(-d2 / (2.0 * sz * sz));
    col += lc * (I * 0.003) * exp(-sqrt(d2) / (5.0 * px));
    if (uv.y < hz - 0.04 && lp.y < hz + 0.12) {             // streaky reflections on the wet street
      float dx = p.x - lp.x;
      float sy = (hz - 0.04 - uv.y);
      float sh = 0.55 + 0.45 * vnoise(vec2(p.x * 300.0, uv.y * 90.0));
      col += lc * (I * 0.03) * exp(-dx * dx / (2.0 * 1.6 * 1.6 * px * px)) * exp(-sy * 7.0) * sh;
    }
  }
  o_color = vec4(col, 1.0);
}
` };
    const bokehSpec = { frag: C.header + C.lib + `
in vec2 v_uv;
uniform sampler2D u_src;
uniform float u_aspect;
uniform float u_radius;
layout(location = 0) out vec4 o_color;
void main() {
  vec3 s = vec3(0.0);
  for (int i = 0; i < 160; i++) {
    float r = sqrt((float(i) + 0.5) / 160.0) * u_radius;
    float a = float(i) * GOLDEN_ANGLE;
    s += textureLod(u_src, v_uv + vec2(cos(a) / u_aspect, sin(a)) * r, 1.0).rgb;
  }
  o_color = vec4(s / 160.0, 1.0);
}
` };
    const fogBlurSpec = { frag: C.header + C.lib + `
in vec2 v_uv;
uniform sampler2D u_src;
uniform float u_aspect;
layout(location = 0) out vec4 o_color;
void main() {
  vec3 s = vec3(0.0); float ws = 0.0;
  for (int i = 0; i < 96; i++) {
    float rr = sqrt((float(i) + 0.5) / 96.0);
    float a = float(i) * GOLDEN_ANGLE;
    float wgt = exp(-rr * rr * 3.0);
    s += textureLod(u_src, v_uv + vec2(cos(a) / u_aspect, sin(a)) * rr * 0.16, 3.0).rgb * wgt;
    ws += wgt;
  }
  o_color = vec4(s / ws, 1.0);
}
` };
    const displaySpec = { frag: C.header + C.lib + `
in vec2 v_uv;
uniform sampler2D u_hdr;
uniform vec4 u_rect;
uniform vec2 u_hdrSize;
uniform int u_nearest;
uniform float u_exposure;
uniform float u_bloomAmt;
uniform int u_mode;          // 0 = image, 1 = field debug, 2 = fog-state debug
layout(location = 0) out vec4 o_color;
void main() {
  vec2 uv = u_rect.xy + v_uv * u_rect.zw;
  vec4 raw = u_nearest == 1 ? texelFetch(u_hdr, ivec2(clamp(uv, 0.0, 0.9999) * u_hdrSize), 0) : textureLod(u_hdr, uv, 0.0);
  if (u_mode == 1) { o_color = vec4(raw.r * 0.8, length(raw.gb) * 0.004, raw.a * 0.05, 1.0); return; }
  if (u_mode == 2) { o_color = vec4(raw.rgb, 1.0); return; }
  vec3 c = raw.rgb;
  vec3 b = textureLod(u_hdr, uv, 1.5).rgb * 0.25 + textureLod(u_hdr, uv, 3.0).rgb * 0.3
         + textureLod(u_hdr, uv, 4.5).rgb * 0.25 + textureLod(u_hdr, uv, 6.0).rgb * 0.2;
  c = mix(c, b, 0.06 * u_bloomAmt);
  c = acesFitted(c * u_exposure * 1.4);
  o_color = vec4(linearToSrgb(c), 1.0);
}
` };

    const P = {
      scene: program(sceneSpec, 'harness.scene'),
      bokeh: program(bokehSpec, 'harness.bokeh'),
      fogBlur: program(fogBlurSpec, 'harness.fogBlur'),
      display: program(displaySpec, 'harness.display'),
      field: program(RG.shaders.water.field, 'water.field'),
      fogUpdate: program(RG.shaders.water.fogUpdate, 'water.fogUpdate'),
      stamp: program(RG.shaders.water.stamp, 'water.stamp'),
      composite: program(RG.shaders.glass.composite, 'glass.composite'),
    };

    // ---------------- targets ----------------
    const SW = W / 2, SH = H / 2;
    const sceneT = target(SW, SH, { wrap: gl.MIRRORED_REPEAT, mip: true });
    const bokehT = target(SW, SH, { wrap: gl.MIRRORED_REPEAT });
    const fogBlurT = target(W / 4, H / 4);
    const FW = Math.round(W * opts.waterRes), FH = Math.round(H * opts.waterRes);
    const fieldT = target(FW, FH);
    const fogA = target(SW, SH), fogB = target(SW, SH);
    const hdrT = target(W, H, { mip: true });

    // ---------------- 1-3: background ----------------
    drawFS(P.scene, sceneT, {});
    gl.bindTexture(gl.TEXTURE_2D, sceneT.tex);
    gl.generateMipmap(gl.TEXTURE_2D);
    drawFS(P.bokeh, bokehT, { u_src: sceneT.tex, u_radius: 0.032 * params.bokehSize });
    drawFS(P.fogBlur, fogBlurT, { u_src: sceneT.tex });

    // ---------------- drop list (deterministic) ----------------
    function mulberry32(a) {
      return function () {
        a |= 0; a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }
    const rnd = mulberry32(20261209);
    const PXU = 1 / H;                       // one screen pixel in sim units
    const drops = [];
    const dropList = [];
    function addDrop(x, y, r, st = 1, dx = 0, dy = -1, seed = rnd(), grow = 1) {
      const l = Math.hypot(dx, dy) || 1;
      drops.push(x, y, r, st, dx / l, dy / l, seed, grow);
      dropList.push({ x, y, r });
    }
    // trails: polylines from the top down to the sliding drop (sim space), half-width ~ drop half-width
    const trails = [
      { pts: [[0.905, 1.03], [0.915, 0.86], [0.93, 0.72], [0.925, 0.58], [0.945, 0.47]], r: 0.0185, t0: -9, t1: -0.2 },
      { pts: [[1.60, 1.03], [1.585, 0.88], [1.59, 0.76], [1.57, 0.66]], r: 0.0155, t0: -6, t1: -0.2 },
      { pts: [[0.185, 1.03], [0.18, 0.80], [0.182, 0.62], [0.18, 0.50]], r: 0.0105, t0: -3, t1: -0.3 },
      { pts: [[1.06, 0.78], [1.07, 0.60], [1.085, 0.42], [1.09, 0.16]], r: 0.016, t0: -22, t1: -14 },  // old trail
    ];
    // big sagging drops
    addDrop(0.62, 0.40, 0.050, 1.0, 0, -1, 0.37);
    addDrop(1.27, 0.30, 0.038, 1.06, 0.03, -1, 0.81);
    // sliding teardrops at the ends of the fresh trails
    addDrop(0.95, 0.425, 0.026, 1.7, 0.08, -1, 0.13);
    addDrop(1.565, 0.625, 0.020, 1.5, -0.12, -1, 0.55);
    addDrop(0.18, 0.475, 0.0135, 2.0, 0.0, -1, 0.92);
    // overlapping / merging pairs and a triple
    addDrop(0.30, 0.25, 0.022, 1, 0, -1, 0.21); addDrop(0.331, 0.236, 0.018, 1, 0, -1, 0.64);
    addDrop(1.40, 0.82, 0.016, 1, 0, -1, 0.44); addDrop(1.430, 0.816, 0.014, 1, 0, -1, 0.09);
    addDrop(0.80, 0.80, 0.012, 1, 0, -1, 0.71); addDrop(0.818, 0.792, 0.010, 1, 0, -1, 0.33); addDrop(0.802, 0.775, 0.009, 1, 0, -1, 0.58);
    const wipe = { pts: [], r: 0.034, t1: 0 };
    for (let i = 0; i <= 24; i++) { const u = i / 24; wipe.pts.push([0.42 + 0.55 * u, 0.13 + 0.06 * u + 0.05 * Math.sin(u * 3.3)]); }
    function nearTrail(x, y, pad) {
      for (const tr of trails.concat([wipe])) {
        if (tr.t1 < -10) continue;                          // the old trail has re-misted and re-beaded
        for (let i = 0; i + 1 < tr.pts.length; i++) {
          const [ax, ay] = tr.pts[i], [bx, by] = tr.pts[i + 1];
          const vx = bx - ax, vy = by - ay;
          const t = Math.max(0, Math.min(1, ((x - ax) * vx + (y - ay) * vy) / (vx * vx + vy * vy)));
          if (Math.hypot(x - ax - vx * t, y - ay - vy * t) < tr.r + pad) return true;
        }
      }
      return false;
    }
    function nearDrop(x, y, r, k) {
      for (const d of dropList) if (Math.hypot(x - d.x, y - d.y) < (d.r + r) * k) return true;
      return false;
    }
    // random medium drops (power-law radii), not overlapping
    for (let i = 0, tries = 0; i < 30 && tries < 4000; tries++) {
      const r = 0.005 + 0.016 * Math.pow(rnd(), 2.2);
      const x = 0.03 + rnd() * (ASP - 0.06), y = 0.03 + rnd() * 0.94;
      if (nearDrop(x, y, r, 1.35) || nearTrail(x, y, r)) continue;
      addDrop(x, y, r, 1 + 0.08 * rnd(), (rnd() - 0.5) * 0.1, -1);
      i++;
    }
    // beads left along the fresh trails
    for (const tr of trails) {
      if (tr.t1 < -10) continue;
      for (let i = 0; i + 1 < tr.pts.length; i++) {
        const [ax, ay] = tr.pts[i], [bx, by] = tr.pts[i + 1];
        const len = Math.hypot(bx - ax, by - ay);
        for (let s = rnd() * 0.03; s < len; s += 0.02 + rnd() * 0.035) {
          const t = s / len;
          const r = (1.6 + 3.0 * Math.pow(rnd(), 1.5)) * PXU;
          const x = ax + (bx - ax) * t + (rnd() - 0.5) * tr.r * 0.9, y = ay + (by - ay) * t;
          if (nearDrop(x, y, r, 1.2)) continue;
          addDrop(x, y, r, 1, 0, -1, rnd());
        }
      }
    }
    // water pushed to the edges of the finger wipe beads up along both sides
    for (let i = 0; i + 1 < wipe.pts.length; i++) {
      const [ax, ay] = wipe.pts[i], [bx, by] = wipe.pts[i + 1];
      const len = Math.hypot(bx - ax, by - ay), nx = -(by - ay) / len, ny = (bx - ax) / len;
      for (let s = rnd() * 0.01; s < len; s += 0.006 + rnd() * 0.012) {
        const t = s / len, side = rnd() < 0.5 ? -1 : 1;
        const r = (1.8 + 3.5 * Math.pow(rnd(), 2.0)) * PXU;
        const off = side * (wipe.r + r * 0.6 + rnd() * 0.004);
        const x = ax + (bx - ax) * t + nx * off, y = ay + (by - ay) * t + ny * off;
        if (nearDrop(x, y, r, 1.1)) continue;
        addDrop(x, y, r, 1, 0, -1, rnd());
      }
    }
    const dropData = new Float32Array(drops);
    const dropCount = drops.length / 8;
    // ~4000 tiny droplets
    const dl = [];
    for (let i = 0, tries = 0; i < 4200 && tries < 40000; tries++) {
      const rpx = 1.2 + 3.2 * Math.pow(rnd(), 4.0);
      const r = rpx * PXU;
      const x = rnd() * ASP, y = rnd();
      if (nearDrop(x, y, r, 1.25)) continue;
      if (nearTrail(x, y, 0.004) && rnd() > 0.03) continue;
      dl.push(x, y, r, 1, 0, -1, rnd(), 1);
      i++;
    }
    const dropletData = new Float32Array(dl);
    const dropletCount = dl.length / 8;

    // ---------------- 4: field ----------------
    function renderField() {
      bindTarget(fieldT);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);
      gl.blendEquation(gl.FUNC_ADD);
      gl.blendFunc(gl.ONE, gl.ONE);
      const fd = { u_fieldRes: [FW, FH], u_pxPerUnit: FH };
      drawInst(P.field, fieldT, fd, dropletData, dropletCount);
      drawInst(P.field, fieldT, fd, dropData, dropCount);
      gl.disable(gl.BLEND);
    }
    renderField();

    // ---------------- 5-6: fog state simulation ----------------
    // Stamp schedule: each trail's segments are stamped progressively between t0 and t1 (the drop
    // travelling down), the finger wipe at t = -1.5 s. Simulated at 30 Hz from t = -42 s to 0.
    const stampEvents = [];
    for (const tr of trails) {
      const segs = [];
      for (let i = 0; i + 1 < tr.pts.length; i++) {
        const [ax, ay] = tr.pts[i], [bx, by] = tr.pts[i + 1];
        const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 0.012));
        for (let k = 0; k < n; k++) {
          const u0 = k / n, u1 = (k + 1) / n;
          segs.push([ax + (bx - ax) * u0, ay + (by - ay) * u0, ax + (bx - ax) * u1, ay + (by - ay) * u1]);
        }
      }
      segs.forEach((s, i) => {
        stampEvents.push({ t: tr.t0 + (tr.t1 - tr.t0) * (i / Math.max(1, segs.length - 1)), d: [...s, tr.r, 1, 0, rnd()] });
      });
    }
    {
      const pts = [];
      for (let i = 0; i <= 24; i++) {
        const u = i / 24;
        pts.push([0.42 + 0.55 * u, 0.13 + 0.06 * u + 0.05 * Math.sin(u * 3.3)]);
      }
      for (let i = 0; i + 1 < pts.length; i++) stampEvents.push({ t: -1.5 + i * 0.01, d: [...pts[i], ...pts[i + 1], 0.034, 1, 1, 0.5] });
    }
    stampEvents.sort((a, b) => a.t - b.t);
    let fogCur = fogA, fogNext = fogB;
    for (const t of [fogA, fogB]) { bindTarget(t); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); }
    const SIM_DT = 1 / 30;
    let ei = 0, fstep = 0;
    const stampBuf = new Float32Array(8 * 64);
    for (let tt = -42; tt < 0; tt += SIM_DT) {
      frame = Object.assign({}, frame, { u_time: 100 + tt, u_dt: SIM_DT, u_frame: fstep++ });
      drawFS(P.fogUpdate, fogNext, { u_prev: fogCur.tex, u_texel: [1 / SW, 1 / SH] });
      let n = 0;
      while (ei < stampEvents.length && stampEvents[ei].t <= tt + SIM_DT && n < 64) {
        stampBuf.set(stampEvents[ei].d, n * 8); n++; ei++;
      }
      if (n) {
        gl.enable(gl.BLEND);
        gl.blendEquation(gl.MAX);
        drawInst(P.stamp, fogNext, { u_fogRes: [SW, SH] }, stampBuf.subarray(0, n * 8), n);
        gl.blendEquation(gl.FUNC_ADD);
        gl.disable(gl.BLEND);
      }
      const tmp = fogCur; fogCur = fogNext; fogNext = tmp;
    }
    frame = Object.assign({}, frame, { u_time: 100, u_dt: 1 / 60, u_frame: fstep });

    // ---------------- 7: composite + display ----------------
    function composite(extra) {
      params_u = RG.paramUniforms(Object.assign({}, params, extra || {}));
      drawFS(P.composite, hdrT, {
        u_field: fieldT.tex, u_fogState: fogCur.tex, u_sceneSharp: sceneT.tex, u_sceneBokeh: bokehT.tex,
        u_sceneFog: fogBlurT.tex, u_fieldTexel: [1 / FW, 1 / FH], u_sceneSize: [SW, SH],
      });
      gl.bindTexture(gl.TEXTURE_2D, hdrT.tex);
      gl.generateMipmap(gl.TEXTURE_2D);
    }
    function display(rect, nearest, vp, mode = 0, tex = hdrT.tex, size = [W, H]) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(vp[0], vp[1], vp[2], vp[3]);
      use(P.display, Object.assign({}, frame, {
        u_hdr: tex, u_rect: rect, u_hdrSize: size, u_nearest: nearest ? 1 : 0,
        u_exposure: params.exposure, u_bloomAmt: params.bloom, u_mode: mode, u_res: [vp[2], vp[3]],
      }));
      gl.bindVertexArray(fsVao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    const images = {};
    const snap = (name) => { images[name] = canvas.toDataURL('image/png'); };
    const cropRect = (sx, sy, zoom) => {
      const cu = sx / ASP, w = 1 / zoom, h = 1 / zoom;
      return [cu - w / 2, sy - h / 2, w, h];
    };

    composite();
    display([0, 0, 1, 1], false, [0, 0, W, H]); snap('full');
    display(cropRect(0.62, 0.40, 4), true, [0, 0, W, H]); snap('zoom');
    display(cropRect(0.94, 0.50, 4), true, [0, 0, W, H]); snap('zoom-tear');
    display(cropRect(0.33, 0.25, 4), true, [0, 0, W, H]); snap('zoom-pair');
    display(cropRect(1.12, 0.62, 8), true, [0, 0, W, H]); snap('zoom-droplets');
    display(cropRect(1.27, 0.30, 4), true, [0, 0, W, H]); snap('zoom-street');
    display(cropRect(0.70, 0.17, 3), true, [0, 0, W, H]); snap('zoom-wipe');
    display(cropRect(0.62, 0.40, 10), true, [0, 0, W, H]); snap('zoom-rim');
    display(cropRect(1.08, 0.45, 3), true, [0, 0, W, H]); snap('zoom-oldtrail');
    display([0, 0, 1, 1], false, [0, 0, W, H], 1, fieldT.tex, [FW, FH]); snap('field');
    display([0, 0, 1, 1], false, [0, 0, W, H], 2, fogCur.tex, [SW, SH]); snap('fog');
    display([0, 0, 1, 1], false, [0, 0, W, H], 0, sceneT.tex, [SW, SH]); snap('scene');
    display([0, 0, 1, 1], false, [0, 0, W, H], 0, bokehT.tex, [SW, SH]); snap('bokeh');

    // GPU timing of the composite (sync with a 1-px readback)
    const px1 = new Uint8Array(4);
    const timeIt = (fn, n) => {
      fn(); gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px1);
      const a = performance.now();
      for (let i = 0; i < n; i++) fn();
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px1);
      return (performance.now() - a) / n;
    };
    const msComposite = timeIt(() => drawFS(P.composite, hdrT, {
      u_field: fieldT.tex, u_fogState: fogCur.tex, u_sceneSharp: sceneT.tex, u_sceneBokeh: bokehT.tex,
      u_sceneFog: fogBlurT.tex, u_fieldTexel: [1 / FW, 1 / FH], u_sceneSize: [SW, SH],
    }), 40);
    const msField = timeIt(renderField, 40);

    if (!opts.quick) {
      // lightning flash
      frame.u_lightning = 1.0;
      composite();
      display([0, 0, 1, 1], false, [0, 0, W, H]); snap('lightning');
      frame.u_lightning = 0.0;

      // grid: contact angle (rows) x refraction (columns), 4x crops of the big drop, 3 tiles per row
      const grid = document.createElement('canvas');
      grid.width = 1920; grid.height = 1080;
      const g2 = grid.getContext('2d');
      const cas = [35, 58, 75], refrs = [0.5, 1.0, 1.5];
      for (let ri = 0; ri < 3; ri++) {
        for (let ci = 0; ci < 3; ci++) {
          composite({ contactAngle: cas[ri], refraction: refrs[ci] });
          display(cropRect(0.62, 0.40, 4), true, [0, 0, 640, 360]);
          g2.drawImage(canvas, 0, H - 360, 640, 360, ci * 640, ri * 360, 640, 360);
          g2.fillStyle = 'rgba(0,0,0,0.6)';
          g2.fillRect(ci * 640, ri * 360, 230, 26);
          g2.fillStyle = '#fff';
          g2.font = '16px sans-serif';
          g2.fillText('contact ' + cas[ri] + '°  refraction ' + refrs[ci], ci * 640 + 8, ri * 360 + 18);
        }
      }
      images.grid = grid.toDataURL('image/png');
    }

    // NaN / Inf scan of the HDR target and the field
    function scan(t) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
      const buf = new Float32Array(t.w * t.h * 4);
      gl.readPixels(0, 0, t.w, t.h, gl.RGBA, gl.FLOAT, buf);
      let bad = 0, mx = 0;
      for (let i = 0; i < buf.length; i++) { const v = buf[i]; if (!Number.isFinite(v)) bad++; else if (Math.abs(v) > mx) mx = Math.abs(v); }
      return { bad, max: mx };
    }
    composite();
    const scanHdr = scan(hdrT), scanField = scan(fieldT), scanFog = scan(fogCur);
    const errs = [];
    let e;
    while ((e = gl.getError()) !== gl.NO_ERROR) errs.push(e);
    return {
      images, log, glErrors: errs,
      stats: { drops: dropCount, droplets: dropletCount, stamps: stampEvents.length, msComposite, msField,
               scanHdr, scanField, scanFog, totalMs: performance.now() - t0 },
    };
  };
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await launch();
  let failed = false;
  try {
    const page = await browser.newPage();
    page.on('console', (m) => console.log('[page ' + m.type() + '] ' + m.text()));
    page.on('pageerror', (e) => { failed = true; console.error('[pageerror] ' + e); });
    await page.goto('about:blank');
    for (const f of ['js/params.js', 'js/shaders/common.js', 'js/shaders/water.js', 'js/shaders/glass.js']) {
      await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, f), 'utf8') + '\n//# sourceURL=' + f });
    }
    await page.addScriptTag({ content: '(' + pageMain.toString() + ')();' });
    const res = await page.evaluate((o) => window.__runPreview(o), opts);
    for (const [name, url] of Object.entries(res.images)) {
      const file = path.join(OUT, name + '.png');
      fs.writeFileSync(file, Buffer.from(url.split(',')[1], 'base64'));
      console.log('wrote ' + path.relative(ROOT, file));
    }
    for (const l of res.log) console.log(l);
    if (res.glErrors.length) { failed = true; console.error('GL errors: ' + res.glErrors.join(', ')); }
    const s = res.stats;
    console.log(`drops ${s.drops}, droplets ${s.droplets}, stamps ${s.stamps}`);
    console.log(`composite ${s.msComposite.toFixed(3)} ms, field ${s.msField.toFixed(3)} ms (1280x720, wall-clock incl. sync)`);
    console.log(`scan hdr: nonfinite ${s.scanHdr.bad}, max ${s.scanHdr.max.toFixed(2)} | field: nonfinite ${s.scanField.bad}, max ${s.scanField.max.toFixed(2)} | fog: nonfinite ${s.scanFog.bad}, max ${s.scanFog.max.toFixed(3)}`);
    if (s.scanHdr.bad || s.scanField.bad || s.scanFog.bad) failed = true;
    console.log(`total ${s.totalMs.toFixed(0)} ms`);
  } catch (e) {
    failed = true;
    console.error(e);
  } finally {
    await browser.close();
  }
  process.exit(failed ? 1 : 0);
})();
