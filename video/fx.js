/* Footage compositor: one full-screen WebGL2 pass over a live source (an app canvas or an image).
 *
 * Effects (all driven per frame by plain numbers, so the picture stays a pure function of t):
 *  camera (zoom / pan / roll), mip blur, directional + zoom motion blur, radial chromatic aberration,
 *  a wobbly refractive "drop lens" reveal mask (TIR-dark band + bright inner rim, like the drops in
 *  the app), ripple rings, a shockwave, flashes, grade (dark / saturation / tint), vignette, fade.
 * All positions are in stage pixels (1920 x 1080, y down); the shader converts.
 */
(function (root) {
  'use strict';

  const VS = `#version 300 es
  in vec2 a; void main(){ gl_Position = vec4(a, 0.0, 1.0); }`;

  const FS = `#version 300 es
  precision highp float;
  uniform sampler2D uA, uB;
  uniform float uMix, uScale, uTime;
  uniform vec2 uRes;            // stage size (1920,1080)
  uniform vec4 uCam;            // zoom, panX, panY, roll
  uniform float uBlur, uDark, uSat, uContrast, uCA, uZoomBlur, uVig, uFade, uWobble, uLift;
  uniform vec2 uDir;
  uniform vec3 uTint, uFlash;
  uniform vec4 uReveal;         // cx, cy, radius, band   (radius < 0: off)
  uniform vec4 uRipple;         // cx, cy, radius, strength
  uniform vec4 uShock;          // cx, cy, radius, strength
  out vec4 o;

  vec3 tap(vec2 uv, float lod) {
    vec3 a = textureLod(uA, uv, lod).rgb;
    if (uMix > 0.001) a = mix(a, textureLod(uB, uv, lod).rgb, uMix);
    return a;
  }
  vec3 btap(vec2 uv, float lod) {
    if (lod < 0.05) return tap(uv, 0.0);
    vec2 px = exp2(lod) * 0.75 / uRes;
    vec3 s = tap(uv, lod) * 0.36;
    s += tap(uv + vec2( px.x,  px.y * 0.4), lod) * 0.16;
    s += tap(uv + vec2(-px.x * 0.4,  px.y), lod) * 0.16;
    s += tap(uv + vec2(-px.x, -px.y * 0.4), lod) * 0.16;
    s += tap(uv + vec2( px.x * 0.4, -px.y), lod) * 0.16;
    return s;
  }
  vec3 sampleCA(vec2 p) {
    vec2 uv = p / uRes;
    if (uCA < 0.0005) return btap(uv, uBlur);
    vec2 off = (uv - 0.5) * uCA;
    return vec3(btap(uv + off, uBlur).r, btap(uv, uBlur).g, btap(uv - off, uBlur).b);
  }

  void main() {
    vec2 frag = vec2(gl_FragCoord.x, uRes.y * uScale - gl_FragCoord.y) / uScale;   // stage px, y down
    vec2 C = uRes * 0.5;
    vec2 d0 = frag - C;
    float cr = cos(uCam.w), sr = sin(uCam.w);
    d0 = mat2(cr, -sr, sr, cr) * d0;
    vec2 p = C + d0 / uCam.x - uCam.yz;
    vec3 add = vec3(0.0);
    float mask = 1.0, tir = 0.0, rim = 0.0, halo = 0.0;

    if (uShock.w > 0.0) {
      vec2 dv = frag - uShock.xy; float r = length(dv);
      float wdt = 70.0 + uShock.z * 0.1;
      float x = (r - uShock.z) / wdt;
      float g = exp(-x * x);
      p -= normalize(dv + 1e-4) * x * g * uShock.w * 90.0;
      add += vec3(0.75, 0.88, 1.0) * exp(-x * x * 6.0) * uShock.w * 0.22;
    }
    if (uReveal.z > -0.5) {
      vec2 dv = frag - uReveal.xy; float r = length(dv); float ang = atan(dv.y, dv.x);
      float R = uReveal.z * (1.0 + uWobble * (0.030 * sin(3.0 * ang + uTime * 1.7) + 0.018 * sin(5.0 * ang - uTime * 2.3 + 1.0)
                                          + 0.010 * sin(8.0 * ang + uTime * 3.1 + 2.0)));
      float e = R - r;
      float bw = uReveal.w;
      float band = clamp(1.0 - e / bw, 0.0, 1.0);
      float bend = pow(band, 2.4);
      p -= normalize(dv + 1e-4) * bend * bw * 0.9 / uCam.x;
      mask = smoothstep(-1.0, 1.0, e);
      tir = smoothstep(0.62, 0.97, band) * mask;
      rim = exp(-pow((e - 0.11 * bw) / 1.8, 2.0)) * mask;
      halo = exp(-max(-e, 0.0) / 40.0) * (1.0 - mask);
    }

    vec3 col;
    bool mb = dot(uDir, uDir) > 0.25 || uZoomBlur > 0.0005;
    if (mb) {
      vec3 acc = vec3(0.0);
      for (int i = 0; i < 12; i++) {
        float f = float(i) / 11.0 - 0.5;
        vec2 q = p + uDir * f + (p - (C - uCam.yz)) * uZoomBlur * f;   // radiates from the screen centre, even when panned
        acc += sampleCA(q);
      }
      col = acc / 12.0;
    } else {
      col = sampleCA(p);
    }

    col *= uTint;
    float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(vec3(l), col, uSat);
    col = max(vec3(0.0), (col - 0.18) * uContrast + 0.18);
    col = col * uDark + uLift;
    col *= 1.0 - 0.82 * tir;
    col *= mask;
    col += rim * vec3(0.80, 0.93, 1.0) * 0.85;
    col += halo * vec3(0.45, 0.75, 1.0) * 0.10 * step(0.0, uReveal.z);

    if (uRipple.w > 0.0) {
      vec2 dv = frag - uRipple.xy; float r = length(dv);
      vec3 ring = vec3(0.0);
      for (int k = 0; k < 3; k++) {
        float rr = uRipple.z * (1.0 - float(k) * 0.22);
        float wk = 1.6 + float(k) * 0.9;
        float fk = 1.0 - float(k) * 0.3;
        ring.r += exp(-pow((r - rr - 2.5) / wk, 2.0)) * fk;
        ring.g += exp(-pow((r - rr) / wk, 2.0)) * fk;
        ring.b += exp(-pow((r - rr + 2.5) / wk, 2.0)) * fk;
      }
      col += ring * vec3(0.75, 0.92, 1.0) * uRipple.w;
      col += vec3(0.5, 0.8, 1.0) * exp(-r / 26.0) * uRipple.w * 0.6;
    }
    col += add + uFlash;
    vec2 vv = (frag / uRes - 0.5) * vec2(uRes.x / uRes.y, 1.0);
    col *= 1.0 - uVig * smoothstep(0.30, 1.05, length(vv));
    col *= 1.0 - uFade;
    o = vec4(col, 1.0);
  }`;

  function FX(canvas, scale) {
    this.canvas = canvas;
    this.scale = scale;
    canvas.width = Math.round(1920 * scale);
    canvas.height = Math.round(1080 * scale);
    const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, preserveDrawingBuffer: true, premultipliedAlpha: false });
    if (!gl) throw new Error('FX: WebGL2 unavailable');
    this.gl = gl;
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('FX shader: ' + gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, FS));
    gl.bindAttribLocation(p, 0, 'a');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('FX link: ' + gl.getProgramInfoLog(p));
    this.p = p;
    this.u = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) { const info = gl.getActiveUniform(p, i); this.u[info.name] = gl.getUniformLocation(p, info.name); }
    const vb = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vb);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.tex = {};
    // 1x1 black fallback
    this.black = this._newTex();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
  }

  FX.prototype._newTex = function () {
    const gl = this.gl, t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.MIRRORED_REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.MIRRORED_REPEAT);
    return t;
  };

  /** Upload a canvas / image into texture `key` (call while the source shows what you want). */
  FX.prototype.upload = function (key, src) {
    const gl = this.gl;
    let t = this.tex[key];
    if (!t) t = this.tex[key] = this._newTex();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
    gl.generateMipmap(gl.TEXTURE_2D);
    t._ok = true;
  };
  FX.prototype.has = function (key) { return !!(this.tex[key] && this.tex[key]._ok); };

  FX.defaults = function () {
    return {
      A: null, B: null, mix: 0, time: 0,
      zoom: 1, panX: 0, panY: 0, roll: 0,
      blur: 0, dark: 1, sat: 1, contrast: 1, lift: 0, tint: [1, 1, 1], flash: [0, 0, 0],
      ca: 0, dirX: 0, dirY: 0, zoomBlur: 0, vig: 0.35, fade: 0,
      reveal: null, wobble: 1, ripple: null, shock: null, black: false,
    };
  };

  FX.prototype.draw = function (s) {
    const gl = this.gl, u = this.u;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    if (s.black || !s.A || !this.has(s.A)) {
      if (!s.ripple) { gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT); return; }
    }
    gl.useProgram(this.p);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, (!s.black && s.A && this.has(s.A)) ? this.tex[s.A] : this.black);
    gl.uniform1i(u.uA, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, s.B && this.has(s.B) ? this.tex[s.B] : this.black);
    gl.uniform1i(u.uB, 1);
    gl.uniform1f(u.uMix, s.B && this.has(s.B) ? s.mix : 0);
    gl.uniform1f(u.uScale, this.scale);
    gl.uniform1f(u.uTime, s.time);
    gl.uniform2f(u.uRes, 1920, 1080);
    gl.uniform4f(u.uCam, s.zoom, s.panX, s.panY, s.roll);
    gl.uniform1f(u.uBlur, s.blur);
    gl.uniform1f(u.uDark, s.black ? 0 : s.dark);
    gl.uniform1f(u.uSat, s.sat);
    gl.uniform1f(u.uContrast, s.contrast);
    gl.uniform1f(u.uLift, s.lift);
    gl.uniform1f(u.uCA, s.ca);
    gl.uniform1f(u.uZoomBlur, s.zoomBlur);
    gl.uniform1f(u.uVig, s.vig);
    gl.uniform1f(u.uFade, s.fade);
    gl.uniform1f(u.uWobble, s.wobble);
    gl.uniform2f(u.uDir, s.dirX, s.dirY);
    gl.uniform3f(u.uTint, s.tint[0], s.tint[1], s.tint[2]);
    gl.uniform3f(u.uFlash, s.flash[0], s.flash[1], s.flash[2]);
    const rv = s.reveal;
    gl.uniform4f(u.uReveal, rv ? rv.x : 0, rv ? rv.y : 0, rv ? rv.r : -1, rv ? rv.band : 1);
    const rp = s.ripple;
    gl.uniform4f(u.uRipple, rp ? rp.x : 0, rp ? rp.y : 0, rp ? rp.r : 0, rp ? rp.a : 0);
    const sk = s.shock;
    gl.uniform4f(u.uShock, sk ? sk.x : 0, sk ? sk.y : 0, sk ? sk.r : 0, sk ? sk.a : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };

  root.FX = FX;
})(window);
