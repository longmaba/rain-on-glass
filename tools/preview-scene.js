#!/usr/bin/env node
/* Standalone preview of the scene module (scene.city / scene.image / blur.bokeh / blur.down+up).
 * Has its own minimal WebGL2 runner (does not use js/renderer.js).
 *
 *   node tools/preview-scene.js [--t 3,20] [--size 800x450] [--out out/scene] [--exposure 1]
 *                               [--no-lightning] [--no-image] [--no-test] [--no-fog] [--bench]
 *                               [--samples 96] [--cats 0.6] [--radius 0.032] [--traffic 1]
 *                               [--only city,test,image] [--u "u_name=v,..."] [--suffix _x]
 *                               [--zoom x,y,w,h[,scale]]
 *                               [--zoom x,y,w,h[,scale]]
 *
 * For every t: out/scene/sharp_<t>.png (scene.city), bokeh_<t>.png (blur.bokeh of it), and the
 * same with _lightning (u_lightning = 1). Also image_sharp/image_bokeh.png (scene.image with a
 * generated test photo), bokeh_test.png (+ _zoom: synthetic point lights -> disc shapes / CA /
 * cat's-eye / noise check), fog_<t>.png (dual-Kawase W/4..W/16 chain). Prints HDR luminance stats
 * (NaN/Inf counts, percentiles, disc peaks) and GPU timings (--bench).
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
const times = String(opt('t', '3,20')).split(',').map(Number);
const [W, H] = String(opt('size', '800x450')).split('x').map(Number);
const OUT = path.resolve(process.cwd(), opt('out', path.join(ROOT, 'out/scene')));
const cfg = {
  W, H, times,
  exposure: parseFloat(opt('exposure', '1')),
  lightning: !opt('no-lightning', false),
  image: !opt('no-image', false),
  test: !opt('no-test', false),
  fog: !opt('no-fog', false),
  bench: !!opt('bench', false),
  samples: parseInt(opt('samples', '96'), 10),
  cats: parseFloat(opt('cats', '0.6')),
  radius: parseFloat(opt('radius', '0.032')),
  traffic: parseFloat(opt('traffic', '1')),
  aspect: parseFloat(opt('aspect', String(W / H))),
  // --u "u_bokehLodFit=0,u_bokehRim=0.5": extra / overriding uniforms for every pass
  extra: Object.fromEntries(String(opt('u', '')).split(',').filter(Boolean).map((kv) => [kv.split('=')[0], parseFloat(kv.split('=')[1])])),
  only: String(opt('only', 'city,test,image')).split(','),
  suffix: String(opt('suffix', '')),
  // --zoom x,y,w,h[,scale]: also save a nearest-neighbour crop (canvas px, y down) of every output
  zoom: opt('zoom', '') ? String(opt('zoom', '')).split(',').map(Number) : null,
};

/* ------------------------------------------------------------------ in-page runner */
function pageMain(cfg) {
  const out = { files: {}, stats: {}, log: [] };
  const canvas = document.createElement('canvas');
  canvas.width = cfg.W; canvas.height = cfg.H;
  document.body.appendChild(canvas);
  const gl = canvas.getContext('webgl2', { preserveDrawingBuffer: true, antialias: false, alpha: false });
  if (!gl) throw new Error('no webgl2');
  if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('no EXT_color_buffer_float');
  const C = RG.shaders.common;

  // ---- programs
  function sh(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  }
  function program(spec) {
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, spec.vert || C.fullscreenVert));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, spec.frag));
    gl.bindAttribLocation(p, 0, 'a_pos');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const uniforms = [];
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(p, i);
      uniforms.push({ name: info.name, type: info.type, loc: gl.getUniformLocation(p, info.name) });
    }
    return { p, uniforms, defaults: spec.defaults || {} };
  }
  // Generic by-name uniform binding, same rules as the contract (dictionary, then spec defaults).
  function use(prog, dict, samplers) {
    gl.useProgram(prog.p);
    let unit = 0;
    for (const u of prog.uniforms) {
      if (u.type === gl.SAMPLER_2D) {
        const tex = samplers[u.name];
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, tex || null);
        gl.uniform1i(u.loc, unit++);
        continue;
      }
      let v = dict[u.name];
      if (v === undefined) v = prog.defaults[u.name];
      if (v === undefined) { out.log.push('missing uniform ' + u.name); continue; }
      switch (u.type) {
        case gl.FLOAT: gl.uniform1f(u.loc, v); break;
        case gl.FLOAT_VEC2: gl.uniform2fv(u.loc, v); break;
        case gl.FLOAT_VEC3: gl.uniform3fv(u.loc, v); break;
        case gl.FLOAT_VEC4: gl.uniform4fv(u.loc, v); break;
        case gl.INT: case gl.BOOL: gl.uniform1i(u.loc, v | 0); break;
        default: out.log.push('unhandled uniform type ' + u.name);
      }
    }
  }

  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const vb = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vb);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  function draw(target) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fb : null);
    gl.viewport(0, 0, target ? target.w : cfg.W, target ? target.h : cfg.H);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function makeTarget(w, h, mips, wrap) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    const levels = mips ? Math.floor(Math.log2(Math.max(w, h))) + 1 : 1;
    gl.texStorage2D(gl.TEXTURE_2D, levels, gl.RGBA16F, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mips ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('fbo incomplete');
    return { tex, fb, w, h, mips };
  }

  const P = {
    city: program(RG.shaders.scene.city),
    image: program(RG.shaders.scene.image),
    bokeh: program(RG.shaders.blur.bokeh),
    down: program(RG.shaders.blur.down),
    up: program(RG.shaders.blur.up),
    display: program({
      frag: C.header + C.lib + `
uniform sampler2D u_tex; uniform float u_exp;
in vec2 v_uv; layout(location=0) out vec4 o_color;
void main(){ vec3 c = texture(u_tex, v_uv).rgb * u_exp; o_color = vec4(linearToSrgb(acesFitted(c)), 1.0); }`,
    }),
    // synthetic point lights for the bokeh check: unit-B normalised gaussians, sigma 1 px, in a grid
    test: program({
      frag: C.header + C.lib + `
uniform vec2 u_res; uniform float u_aspect;
in vec2 v_uv; layout(location=0) out vec4 o_color;
void main(){
  vec2 s = vec2(v_uv.x * u_aspect, v_uv.y);
  vec2 cell = vec2(u_aspect / 8.0, 1.0 / 4.0);
  vec2 ci = floor(s / cell);
  vec2 c = (ci + 0.5) * cell;
  float sg = 1.0 / u_res.y;
  vec2 d = s - c;
  float RB = 0.032;
  float k = 0.5 * RB * RB / (sg * sg);
  float g = exp(-0.5 * dot(d, d) / (sg * sg)) * k;
  float h = hash12(ci);
  vec3 col = h < 0.25 ? vec3(1.0, 0.5, 0.12) : (h < 0.5 ? vec3(0.9, 0.95, 1.0) : (h < 0.75 ? vec3(1.0, 0.04, 0.02) : vec3(0.05, 1.0, 0.6)));
  col *= (ci.y < 0.5) ? 3.0 : 1.0;
  o_color = vec4(col * g + 0.002, 1.0);
}`,
    }),
  };

  const MIR = gl.MIRRORED_REPEAT, CLAMP = gl.CLAMP_TO_EDGE;
  const scene = makeTarget(cfg.W, cfg.H, true, MIR);
  const bokeh = makeTarget(cfg.W, cfg.H, false, MIR);
  const fd = [makeTarget(cfg.W >> 1, cfg.H >> 1, false, CLAMP), makeTarget(cfg.W >> 2, cfg.H >> 2, false, CLAMP), makeTarget(cfg.W >> 3, cfg.H >> 3, false, CLAMP)];
  const fu8 = makeTarget(cfg.W >> 2, cfg.H >> 2, false, CLAMP);
  const fogBlur = makeTarget(cfg.W >> 1, cfg.H >> 1, false, CLAMP);

  const frame = (t, L) => Object.assign(RG.paramUniforms(RG.defaultParams()), {
    u_time: t, u_frame: 0, u_dt: 1 / 60, u_aspect: cfg.aspect, u_lightning: L, u_traffic: cfg.traffic,
    u_bokehSamples: cfg.samples, u_catsEye: cfg.cats,
  }, cfg.extra);

  function renderScene(prog, dict, samplers) {
    use(prog, Object.assign({}, dict, { u_res: [scene.w, scene.h] }), samplers || {});
    draw(scene);
    gl.bindTexture(gl.TEXTURE_2D, scene.tex);
    gl.generateMipmap(gl.TEXTURE_2D);
  }
  function renderBokeh(dict, src) {
    use(P.bokeh, Object.assign({}, dict, { u_res: [bokeh.w, bokeh.h], u_srcLod: 1.0, u_radius: cfg.radius, u_srcSize: [src.w, src.h] }), { u_src: src.tex });
    draw(bokeh);
  }
  function renderFog(dict) {
    let src = bokeh;
    for (const dst of fd) {
      use(P.down, Object.assign({}, dict, { u_res: [dst.w, dst.h], u_srcTexel: [1 / src.w, 1 / src.h] }), { u_src: src.tex });
      draw(dst); src = dst;
    }
    use(P.up, Object.assign({}, dict, { u_res: [fu8.w, fu8.h], u_srcTexel: [1 / fd[2].w, 1 / fd[2].h] }), { u_src: fd[2].tex });
    draw(fu8);
    use(P.up, Object.assign({}, dict, { u_res: [fogBlur.w, fogBlur.h], u_srcTexel: [1 / fu8.w, 1 / fu8.h] }), { u_src: fu8.tex });
    draw(fogBlur);
  }
  function display(tgt, name) {
    use(P.display, { u_exp: cfg.exposure }, { u_tex: tgt.tex });
    draw(null);
    out.files[name.replace(/\.png$/, cfg.suffix + '.png')] = canvas.toDataURL('image/png');
    if (cfg.zoom) {
      const [zx, zy, zw, zh, zs = 3] = cfg.zoom;
      const zc = document.createElement('canvas');
      zc.width = zw * zs; zc.height = zh * zs;
      const c2 = zc.getContext('2d');
      c2.imageSmoothingEnabled = false;
      c2.drawImage(canvas, zx, zy, zw, zh, 0, 0, zw * zs, zh * zs);
      out.files[name.replace(/\.png$/, cfg.suffix + '_zoom.png')] = zc.toDataURL('image/png');
    }
  }
  const buf = new Float32Array(cfg.W * cfg.H * 4);
  function stats(tgt, name) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, tgt.fb);
    const n = tgt.w * tgt.h;
    const b = buf.subarray(0, n * 4);
    gl.readPixels(0, 0, tgt.w, tgt.h, gl.RGBA, gl.FLOAT, b);
    const lum = new Float32Array(n);
    let bad = 0, neg = 0, sum = 0;
    for (let i = 0; i < n; i++) {
      const r = b[i * 4], g = b[i * 4 + 1], bl = b[i * 4 + 2];
      if (!isFinite(r) || !isFinite(g) || !isFinite(bl)) { bad++; lum[i] = 0; continue; }
      if (r < 0 || g < 0 || bl < 0) neg++;
      const l = 0.2126 * r + 0.7152 * g + 0.0722 * bl;
      lum[i] = l; sum += l;
    }
    const sorted = Float32Array.from(lum).sort();
    const pct = (p) => sorted[Math.min(n - 1, Math.floor(p * n))];
    // local maxima (disc centres / sparkles) above 0.25, 5x5 neighbourhood
    const peaks = [];
    for (let y = 2; y < tgt.h - 2; y++) for (let x = 2; x < tgt.w - 2; x++) {
      const v = lum[y * tgt.w + x];
      if (v < 0.25) continue;
      let isMax = true;
      for (let dy = -2; dy <= 2 && isMax; dy++) for (let dx = -2; dx <= 2; dx++) {
        if ((dx || dy) && lum[(y + dy) * tgt.w + x + dx] > v) { isMax = false; break; }
      }
      if (isMax) peaks.push(v);
    }
    peaks.sort((a, b) => b - a);
    out.stats[name] = {
      nanInf: bad, negative: neg, mean: +(sum / n).toFixed(4),
      p50: +pct(0.5).toFixed(4), p90: +pct(0.9).toFixed(4), p99: +pct(0.99).toFixed(3), p999: +pct(0.999).toFixed(2),
      max: +sorted[n - 1].toFixed(1), peaks: peaks.length,
      peaksTop: peaks.slice(0, 8).map((v) => +v.toFixed(2)),
      peaksOver: { '0.4': peaks.filter((v) => v > 0.4).length, '1': peaks.filter((v) => v > 1).length, '3': peaks.filter((v) => v > 3).length },
    };
  }

  // ---- city at each t, with and without lightning
  for (const t of cfg.only.includes('city') ? cfg.times : []) {
    for (const L of cfg.lightning ? [0, 1] : [0]) {
      const tag = t + (L ? '_lightning' : '');
      const d = frame(t, L);
      renderScene(P.city, d);
      display(scene, 'sharp_' + tag + '.png');
      stats(scene, 'sharp_' + tag);
      renderBokeh(d, scene);
      display(bokeh, 'bokeh_' + tag + '.png');
      stats(bokeh, 'bokeh_' + tag);
      if (cfg.fog && !L) {
        renderFog(d);
        display(fogBlur, 'fog_' + tag + '.png');
        stats(fogBlur, 'fog_' + tag);
        // energy check of the dual-Kawase chain: mean(fog) / mean(bokeh)
        out.stats['fog_' + tag].energyRatio = +(out.stats['fog_' + tag].mean / out.stats['bokeh_' + tag].mean).toFixed(4);
      }
    }
  }

  // ---- synthetic point lights: disc shape, CA, cat's-eye, noise
  if (cfg.test && cfg.only.includes('test')) {
    const d = frame(0, 0);
    use(P.test, Object.assign({}, d, { u_res: [scene.w, scene.h] }), {});
    draw(scene);
    gl.bindTexture(gl.TEXTURE_2D, scene.tex);
    gl.generateMipmap(gl.TEXTURE_2D);
    renderBokeh(d, scene);
    display(bokeh, 'bokeh_test.png');
    stats(bokeh, 'bokeh_test');
    // 4x nearest-neighbour zoom of the top-left corner light and the centre-ish light
    const z = document.createElement('canvas');
    const cw = Math.round(cfg.W / 8), ch = Math.round(cfg.H / 4);
    z.width = cw * 2 * 4; z.height = ch * 4;
    const c2 = z.getContext('2d');
    c2.imageSmoothingEnabled = false;
    c2.drawImage(canvas, 0, 0, cw, ch, 0, 0, cw * 4, ch * 4);                       // top-left cell (canvas y down)
    c2.drawImage(canvas, cw * 3, ch * 1, cw, ch, cw * 4, 0, cw * 4, ch * 4);        // near centre
    out.files['bokeh_test_cells' + cfg.suffix + '.png'] = z.toDataURL('image/png');
  }

  // ---- image mode with a generated "night photo"
  if (cfg.image && cfg.only.includes('image')) {
    const ic = document.createElement('canvas');
    ic.width = 1200; ic.height = 900;                          // 4:3 -> exercises the cover crop
    const x = ic.getContext('2d');
    const gr = x.createLinearGradient(0, 0, 0, 900);
    gr.addColorStop(0, '#05070d'); gr.addColorStop(0.55, '#2a2018'); gr.addColorStop(1, '#0b0a0a');
    x.fillStyle = gr; x.fillRect(0, 0, 1200, 900);
    let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < 14; i++) {                              // buildings with windows
      const bx = i * 90 + rnd() * 30, bw = 60 + rnd() * 60, bh = 200 + rnd() * 380;
      x.fillStyle = '#0d0d10'; x.fillRect(bx, 560 - bh, bw, bh);
      for (let wy = 560 - bh + 10; wy < 550; wy += 16) for (let wx = bx + 6; wx < bx + bw - 8; wx += 12) {
        if (rnd() < 0.3) { x.fillStyle = rnd() < 0.7 ? '#ffc070' : '#d8e4ff'; x.fillRect(wx, wy, 6, 8); }
      }
    }
    x.fillStyle = '#121012'; x.fillRect(0, 560, 1200, 340);
    for (let i = 0; i < 26; i++) {                              // clipped light sources
      const cx = rnd() * 1200, cy = 470 + rnd() * 330, r = 2 + rnd() * 6;
      const cols = ['#ffffff', '#ffd27a', '#ff3020', '#40ffa0', '#ff40a0'];
      x.fillStyle = cols[i % cols.length]; x.beginPath(); x.arc(cx, cy, r, 0, 6.283); x.fill();
    }
    x.fillStyle = '#ff2a8a'; x.font = 'bold 60px sans-serif'; x.fillText('HOTEL', 80, 420);
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, ic);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.generateMipmap(gl.TEXTURE_2D);
    const d = Object.assign(frame(0, 0), { u_imageAspect: 1200 / 900 });
    renderScene(P.image, d, { u_image: tex });
    display(scene, 'image_sharp.png');
    stats(scene, 'image_sharp');
    renderBokeh(d, scene);
    display(bokeh, 'image_bokeh.png');
    stats(bokeh, 'image_bokeh');
  }

  // ---- GPU timing: timer queries if exposed, else CPU wall time around gl.finish()
  if (cfg.bench) {
    const tq = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    const d = frame(5, 0);
    const time = (fn, iters) => {
      fn(); gl.finish();
      if (tq) {
        const q = gl.createQuery();
        gl.beginQuery(tq.TIME_ELAPSED_EXT, q);
        for (let i = 0; i < iters; i++) fn();
        gl.endQuery(tq.TIME_ELAPSED_EXT);
        gl.finish();
        return { q, iters };
      }
      const t0 = performance.now();
      for (let i = 0; i < iters; i++) fn();
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, buf.subarray(0, 4));
      return { ms: (performance.now() - t0) / iters };
    };
    out.bench = {
      timerQuery: !!tq,
      city: time(() => { use(P.city, Object.assign({}, d, { u_res: [scene.w, scene.h] }), {}); draw(scene); }, 60),
      bokeh: time(() => renderBokeh(d, scene), 60),
      fog: time(() => renderFog(d), 60),
    };
    out.benchPending = !!tq;
    window.__bench = { tq, b: out.bench };
  }
  return out;
}

async function readBench(page) {
  // timer query results become available asynchronously
  for (let i = 0; i < 100; i++) {
    const r = await page.evaluate(() => {
      const { tq, b } = window.__bench;
      const gl = document.querySelector('canvas').getContext('webgl2');
      const res = {};
      for (const k of ['city', 'bokeh', 'fog']) {
        const e = b[k];
        if (!e.q) { res[k] = e.ms; continue; }
        if (!gl.getQueryParameter(e.q, gl.QUERY_RESULT_AVAILABLE)) return null;
        if (gl.getParameter(tq.GPU_DISJOINT_EXT)) return { disjoint: true };
        res[k] = gl.getQueryParameter(e.q, gl.QUERY_RESULT) / 1e6 / e.iters;
      }
      return res;
    });
    if (r) return r;
    await new Promise((res) => setTimeout(res, 50));
  }
  return { timeout: true };
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await launch();
  const page = await browser.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.setContent('<!doctype html><html><body style="margin:0;background:#000"></body></html>');
  for (const f of ['js/params.js', 'js/shaders/common.js', 'js/shaders/scene.js', 'js/shaders/blur.js']) {
    await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, f), 'utf8') + '\n//# sourceURL=' + f });
  }
  const t0 = Date.now();
  let res;
  try {
    res = await page.evaluate(pageMain, cfg);
  } catch (e) {
    console.error('render failed:', e.message);
    await browser.close();
    process.exit(1);
  }
  for (const [name, url] of Object.entries(res.files)) {
    fs.writeFileSync(path.join(OUT, name), Buffer.from(url.split(',')[1], 'base64'));
  }
  console.log('wrote ' + Object.keys(res.files).length + ' PNGs to ' + path.relative(process.cwd(), OUT) + ' in ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s');
  for (const l of res.log) console.log('note: ' + l);
  for (const [k, s] of Object.entries(res.stats)) console.log(k.padEnd(22), JSON.stringify(s));
  if (cfg.bench) {
    const b = res.benchPending ? await readBench(page) : { city: res.bench.city.ms, bokeh: res.bench.bokeh.ms, fog: res.bench.fog.ms };
    console.log('GPU ms/frame (' + (res.bench.timerQuery ? 'timer query' : 'CPU+finish, upper bound') + ') at ' + W + 'x' + H + ':', JSON.stringify(b));
  }
  for (const e of errors) console.error('console error:', e);
  await browser.close();
  const bad = Object.values(res.stats).some((s) => s.nanInf > 0 || s.negative > 0);
  process.exit(errors.length || bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
