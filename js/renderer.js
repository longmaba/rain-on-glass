/* Rain on Glass — RG.Renderer (app module). Owns every GL resource and runs render passes 1-9 exactly as
 * specified in docs/CONTRACT.md ("Render passes").
 *
 *   const r = new RG.Renderer(canvas, { preserveDrawingBuffer, params })   // throws Error(msg) on failure
 *   r.resize(w, h [, waterResolution])  -> { width, height, aspect, fieldHeightPx }     (device px)
 *   r.setImage(source) / r.clearImage()
 *   r.updateFog(dt, stamps, time [, frame])    passes 5-6 only (pre-warm)
 *   r.render(frameInfo)                        passes 1-9
 *   r.setBackgroundFps(n)                    refresh passes 1-3 (scene/bokeh/fog blur) at n fps instead of
 *                                            every render; 0 = every render (default). frameInfo.fullBackground
 *                                            forces a refresh for that frame (capture mode uses it). The
 *                                            time-based refresh only applies while the scene program in use
 *                                            reads u_time (a still image never does).
 *   r.setBloomInterval(n)                    draw pass 8 (bloom) with the background and otherwise on every
 *                                            nth render, reusing it in between; 1 = every render (default)
 *   r.resetFog()   r.stats()   r.finish()   r.setParams(params)   r.dispose()
 *   r.whenCompiled() -> Promise     (optional) resolves when all shader programs are linked
 *   r.onContextLost = fn()   r.onContextRestored = fn(errorOrNull)
 *
 * Shader compile/link errors surface from whenCompiled() or, if it was not awaited, from the first
 * render()/updateFog() call (as a thrown Error whose message names the program and the first error).
 *
 * Extensions beyond the contract (all optional for callers):
 *   - resize() takes an optional third argument, the water-field resolution scale (params.waterResolution);
 *     otherwise the last known value (from the constructor params or the last render()) is used.
 *   - updateFog() takes an optional 4th argument, the frame number for u_frame.
 *   - opts.params seeds the parameters used by updateFog() before the first render().
 *
 * Source of the fog blur (pass 3): the contract leaves the first input implicit; we feed bokehTex (the
 * already defocused scene), i.e. scene -> bokeh -> fog blur chain, so the misted view is the widest blur.
 * blur.up also gets `u_base` (the matching down level) bound as a second sampler; it is ignored unless the
 * shader declares it.
 */
window.RG = window.RG || {};

(function () {
  'use strict';

  const TAG = '[RG]';

  // Pass-specific uniforms. They are reset to undefined before every pass so a value never leaks into a
  // later pass (programs then fall back to their spec defaults instead).
  const PASS_KEYS = ['u_srcLod', 'u_radius', 'u_srcSize', 'u_srcTexel', 'u_fieldRes', 'u_pxPerUnit',
    'u_texel', 'u_fogRes', 'u_fieldTexel', 'u_sceneSize', 'u_imageAspect', 'u_imageMode', 'u_staticSet'];

  const BLOOM_LEVELS = 6;           // W/2 ... W/64
  const IMAGE_MAX_SIDE = 4096;      // larger drops/images are downscaled once on upload

  const PROGRAMS = [
    ['sceneCity', 'scene.city'],
    ['sceneImage', 'scene.image'],
    ['bokeh', 'blur.bokeh'],
    ['blurDown', 'blur.down'],
    ['blurUp', 'blur.up'],
    ['field', 'water.field'],
    ['fogUpdate', 'water.fogUpdate'],
    ['stamp', 'water.stamp'],
    ['statics', 'glass.statics'],
    ['composite', 'glass.composite'],
    ['inner', 'glass.inner'],
    ['bloomPrefilter', 'post.bloomPrefilter'],
    ['bloomDown', 'post.bloomDown'],
    ['bloomUp', 'post.bloomUp'],
    ['final', 'post.final'],
    ['view', 'post.view'],
  ];

  function specFor(path) {
    const parts = path.split('.');
    let o = RG.shaders;
    for (let i = 0; i < parts.length && o; i++) o = o[parts[i]];
    if (!o || typeof o.frag !== 'string') {
      throw new Error('Missing shader program RG.shaders.' + path + ' (did js/shaders/' + parts[0] + '.js load without errors?)');
    }
    return o;
  }

  function finiteOr(v, d) {
    return typeof v === 'number' && v === v && v !== Infinity && v !== -Infinity ? v : d;
  }

  function srcDims(s) {
    if (!s) return [0, 0];
    const w = s.videoWidth || s.naturalWidth || s.displayWidth || s.width || 0;
    const h = s.videoHeight || s.naturalHeight || s.displayHeight || s.height || 0;
    return [w | 0, h | 0];
  }

  function isVideo(s) {
    return typeof HTMLVideoElement !== 'undefined' && s instanceof HTMLVideoElement;
  }

  function isBitmap(s) {
    return (typeof ImageBitmap !== 'undefined' && s instanceof ImageBitmap) ||
      (typeof VideoFrame !== 'undefined' && s instanceof VideoFrame);
  }

  class Renderer {
    constructor(canvas, opts) {
      opts = opts || {};
      this.canvas = canvas;
      this.params = opts.params || (RG.defaultParams ? RG.defaultParams() : {});
      const ctx = RG.GL.createContext(canvas, { preserveDrawingBuffer: !!opts.preserveDrawingBuffer });
      this.gl = ctx.gl;
      this.caps = ctx.caps;
      this.lost = false;
      this.onContextLost = null;
      this.onContextRestored = null;

      this.width = 0;
      this.height = 0;
      this.aspect = 1;
      this.fieldHeightPx = 1;
      this.waterResolution = finiteOr(this.params.waterResolution, 1);
      this.frame = 0;

      // One persistent uniform dictionary (frame + param + pass uniforms); mutated, never re-created.
      const u = {
        u_time: 0, u_frame: 0, u_dt: 0, u_aspect: 1, u_lightning: 0,
        u_res: new Float32Array(2),
      };
      for (let i = 0; i < PASS_KEYS.length; i++) u[PASS_KEYS[i]] = undefined;
      const schema = RG.PARAM_SCHEMA || [];
      for (let i = 0; i < schema.length; i++) if (schema[i].uniform) u[schema[i].uniform] = undefined;
      this.u = u;

      // Persistent sampler binding lists ([name, texture] pairs; textures patched per frame).
      this.b = {
        image: [['u_image', null]],
        src: [['u_src', null]],
        srcBase: [['u_src', null], ['u_base', null]],
        prev: [['u_prev', null]],
        composite: [['u_field', null], ['u_fogState', null], ['u_sceneSharp', null], ['u_sceneBokeh', null], ['u_sceneFog', null], ['u_staticA', null], ['u_staticB', null]],
        inner: [['u_outer', null], ['u_outerBlur', null], ['u_fogState', null], ['u_sceneSharp', null], ['u_sceneFog', null], ['u_staticC', null], ['u_staticD', null]],
        final: [['u_hdr', null], ['u_bloomTex', null]],
        view: [['u_scene', null], ['u_bokeh', null], ['u_fog', null], ['u_field', null], ['u_hdr', null]],
        none: [],
      };

      // Image mode state
      this._imageSource = null;
      this._imageValid = false;
      this._imageAspect = 1;
      this._imageW = 0;
      this._imageH = 0;
      this._video = null;
      this._videoDirty = false;
      this._rvfc = false;
      this._rvfcHandle = 0;
      this._videoGen = 0;
      this._scratch = null;

      this._dropletVersion = NaN;

      // Background chain (passes 1-3) refresh state: redrawn at backgroundFps, on parameter/lightning
      // changes, on image/video input changes and whenever invalidated (resize, setImage).
      this.backgroundFps = 0;          // 0 = refresh on every render
      this.backgroundRenders = 0;
      this._bgValid = false;
      this._bgTime = 0;
      this._bgLightning = 0;
      let sigLen = 1;                  // +1 for the bokehSize slot (it feeds u_radius, not a uniform)
      const sigSchema = RG.PARAM_SCHEMA || [];
      for (let i = 0; i < sigSchema.length; i++) if (sigSchema[i].uniform) sigLen++;
      this._bgSig = new Float64Array(sigLen);

      // Bloom (pass 8) is redrawn with the background and otherwise on every bloomInterval-th render; the
      // renders in between reuse it (bloomUp[0] keeps its content).
      this.bloomInterval = 1;          // 1 = on every render
      this.bloomRenders = 0;
      this._bloomAge = 0;              // renders since pass 8 last ran

      this._staticsValid = false;      // the baked glass patterns match the current target size
      // Whether the scene program of each mode reads u_time (reflected after linking; true until then,
      // the conservative answer). A scene that does not read u_time never needs a time-based refresh.
      this._sceneCityTime = true;
      this._sceneImageTime = true;

      this._initGL();

      this._handleLost = (e) => {
        e.preventDefault(); // tells the browser we want the context back
        this.lost = true;
        console.warn(TAG + ' WebGL context lost');
        if (this.onContextLost) this.onContextLost();
      };
      this._handleRestored = () => {
        let err = null;
        try {
          this.caps = RG.GL.enableExtensions(this.gl);
          this.t = null;
          this._initGL();
          this._ensureCompiled();
          this.lost = false;
          if (this.width > 0) this._resizeTargets();
          this._dropletVersion = NaN;
          if (this._imageSource && !this._video) this._uploadImage(this._imageSource);
          if (this._video) { this._imageValid = false; this._videoDirty = true; }
          console.info(TAG + ' WebGL context restored');
        } catch (e) {
          err = e;
          console.error(TAG + ' failed to restore the WebGL context: ' + (e && e.message));
        }
        if (this.onContextRestored) this.onContextRestored(err);
      };
      canvas.addEventListener('webglcontextlost', this._handleLost, false);
      canvas.addEventListener('webglcontextrestored', this._handleRestored, false);
    }

    // -------------------------------------------------------------------------------------------
    // Setup
    // -------------------------------------------------------------------------------------------

    _initGL() {
      const gl = this.gl;
      // Issue every compile/link now; status is checked later (whenCompiled() or the first use), so ANGLE
      // compiles in the background and, with KHR_parallel_shader_compile, the page stays responsive.
      const progs = {};
      for (const [key, path] of PROGRAMS) progs[key] = new RG.GL.Program(gl, specFor(path), path);
      this.p = progs;
      this._compiled = false;
      this._parallelExt = gl.getExtension('KHR_parallel_shader_compile');

      this.tri = RG.GL.createFullscreenTriangle(gl);
      this.dropletQuad = new RG.GL.InstancedQuad(gl, 4096);
      this.dropQuad = new RG.GL.InstancedQuad(gl, 256);
      this.stampQuad = new RG.GL.InstancedQuad(gl, 64);
      this.timer = new RG.GL.GpuTimer(gl);

      // Image texture (sRGB-encoded RGBA8, mipmapped). Placeholder 1x1 until setImage().
      this.imageTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.imageTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
      this._setImageTexParams();
      gl.bindTexture(gl.TEXTURE_2D, null);

      // Baseline GL state. Every pass that changes blend state restores this.
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.STENCIL_TEST);
      gl.disable(gl.DITHER);
      gl.disable(gl.BLEND);
      gl.blendEquation(gl.FUNC_ADD);
      gl.blendFunc(gl.ONE, gl.ZERO);
      gl.colorMask(true, true, true, true);
    }

    /** Blocks until every program is linked; throws Error with a readable message on failure. */
    _ensureCompiled() {
      if (this._compiled) return;
      for (const [key] of PROGRAMS) this.p[key].finalize();
      this._compiled = true;
      const reads = (prog, name) => {
        const us = prog.uniforms;
        for (let i = 0; i < us.length; i++) if (us[i].name === name) return true;
        return false;
      };
      this._sceneCityTime = reads(this.p.sceneCity, 'u_time');
      this._sceneImageTime = reads(this.p.sceneImage, 'u_time');
    }

    /**
     * Resolves once all programs are compiled and linked (rejects with the compile error). Polls
     * KHR_parallel_shader_compile so the main thread is not blocked while the driver works (a large
     * shader can take seconds on D3D11). Optional: render()/updateFog() finalize synchronously anyway.
     */
    whenCompiled() {
      if (this._compiled) return Promise.resolve();
      const gl = this.gl;
      return new Promise((resolve, reject) => {
        const t0 = performance.now();
        const poll = () => {
          try {
            if (this._compiled || this.lost || gl.isContextLost()) { resolve(); return; } // restore re-compiles
            const ext = this._parallelExt;
            let done = true;
            if (ext) {
              for (const [key] of PROGRAMS) {
                if (!gl.getProgramParameter(this.p[key].program, ext.COMPLETION_STATUS_KHR)) { done = false; break; }
              }
            }
            if (done || performance.now() - t0 > 120000) {
              this._ensureCompiled();
              resolve();
              return;
            }
            setTimeout(poll, 16);
          } catch (e) {
            reject(e);
          }
        };
        poll();
      });
    }

    _setImageTexParams() {
      const gl = this.gl;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }

    /** Creates (first call) or resizes every render target for the current W x H. */
    _resizeTargets() {
      const gl = this.gl;
      const W = this.width, H = this.height;
      const div = (d) => [Math.max(1, Math.round(W / d)), Math.max(1, Math.round(H / d))];
      const wr = Math.min(1, Math.max(0.25, this.waterResolution));
      const fw = Math.max(1, Math.round(W * wr)), fh = Math.max(1, Math.round(H * wr));
      const half = div(2);
      const MIRROR = gl.MIRRORED_REPEAT;

      if (!this.t) {
        const T = (name, s, o) => new RG.GL.Target(gl, s[0], s[1], Object.assign({ name }, o || {}));
        const t = {};
        t.scene = T('sceneTex', half, { mipmaps: true, wrap: MIRROR });
        t.bokeh = T('bokehTex', half, { wrap: MIRROR });
        t.fogDown = [T('fogDown4', div(4)), T('fogDown8', div(8)), T('fogDown16', div(16))];
        t.fogUp8 = T('fogUp8', div(8));
        t.fogBlur = T('fogBlurTex', div(4));
        t.field = T('fieldTex', [fw, fh]);
        t.fogA = T('fogA', half, { preserve: true });
        t.fogB = T('fogB', half, { preserve: true });
        t.outer = T('outerTex', [W, H]);
        t.outerDown = [T('outerDown2', half), T('outerDown4', div(4))];
        t.outerBlur = T('outerBlurTex', half);
        t.hdr = T('hdrTex', [W, H]);
        t.statics = [0, 1, 2, 3].map((i) => T('statics' + i, [W, H], { internalFormat: gl.RGBA8, minFilter: gl.NEAREST, magFilter: gl.NEAREST }));
        t.bloomDown = [];
        t.bloomUp = [];
        for (let i = 0; i < BLOOM_LEVELS; i++) {
          t.bloomDown.push(T('bloomDown' + i, div(2 << i)));
          if (i < BLOOM_LEVELS - 1) t.bloomUp.push(T('bloomUp' + i, div(2 << i)));
        }
        this.t = t;
        this.fogCur = t.fogA;
      } else {
        const t = this.t;
        const R = (tg, s) => tg.resize(s[0], s[1]);
        R(t.scene, half);
        R(t.bokeh, half);
        R(t.fogDown[0], div(4)); R(t.fogDown[1], div(8)); R(t.fogDown[2], div(16));
        R(t.fogUp8, div(8));
        R(t.fogBlur, div(4));
        t.field.resize(fw, fh);
        R(t.fogA, half);
        R(t.fogB, half);
        R(t.outer, [W, H]);
        R(t.outerDown[0], half); R(t.outerDown[1], div(4));
        R(t.outerBlur, half);
        R(t.hdr, [W, H]);
        for (let i = 0; i < 4; i++) R(t.statics[i], [W, H]);
        for (let i = 0; i < BLOOM_LEVELS; i++) {
          R(t.bloomDown[i], div(2 << i));
          if (i < BLOOM_LEVELS - 1) R(t.bloomUp[i], div(2 << i));
        }
      }
      this.fieldHeightPx = this.t.field.height;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this._staticsValid = false;   // new or resized storage is undefined: bake again before use
      this._bgValid = false;
    }

    // -------------------------------------------------------------------------------------------
    // Public API
    // -------------------------------------------------------------------------------------------

    /** Refresh rate of the background chain (passes 1-3). 0/NaN/negative = every render. Returns the rate. */
    setBackgroundFps(n) {
      n = +n;
      this.backgroundFps = n > 0 ? Math.min(240, Math.max(1, n)) : 0;
      return this.backgroundFps;
    }

    /**
     * Pass 8 (bloom) runs on every render that redraws the background and otherwise on every nth render;
     * in between the last bloom is reused. 1/0/NaN/negative = every render. Returns the interval (1..8).
     */
    setBloomInterval(n) {
      n = Math.round(+n);
      this.bloomInterval = n > 1 ? Math.min(8, n) : 1;
      return this.bloomInterval;
    }

    setParams(params) {
      if (params) this.params = params;
    }

    /** Resizes the canvas drawing buffer and all targets. w, h in device px (clamped to >= 1). */
    resize(w, h, waterResolution) {
      w = Math.max(1, Math.floor(finiteOr(w, 1)));
      h = Math.max(1, Math.floor(finiteOr(h, 1)));
      if (waterResolution !== undefined) this.waterResolution = finiteOr(waterResolution, this.waterResolution);
      const c = this.canvas;
      if (c.width !== w) c.width = w;      // only assign on change: assigning clears the canvas
      if (c.height !== h) c.height = h;
      const gl = this.gl;
      // The browser may give us a smaller drawing buffer than requested (memory limits): honour it.
      const W = (!this.lost && gl.drawingBufferWidth) || w;
      const H = (!this.lost && gl.drawingBufferHeight) || h;
      this.width = W;
      this.height = H;
      this.aspect = W / H;
      if (!this.lost) this._resizeTargets();
      else this.fieldHeightPx = Math.max(1, Math.round(H * Math.min(1, Math.max(0.25, this.waterResolution))));
      return { width: W, height: H, aspect: this.aspect, fieldHeightPx: this.fieldHeightPx };
    }

    /** HTMLImageElement | HTMLVideoElement | ImageBitmap | HTMLCanvasElement -> image mode. */
    setImage(source) {
      if (!source) { this.clearImage(); return; }
      this._detachVideo();
      this._imageSource = source;
      this._imageValid = false;
      this._bgValid = false;
      if (isVideo(source)) {
        this._video = source;
        this._videoDirty = true;
        this._rvfc = typeof source.requestVideoFrameCallback === 'function';
        if (this._rvfc) {
          // Upload only when the decoder actually produced a new frame. The generation check stops the
          // callback chain of a video that has since been replaced or cleared.
          const gen = this._videoGen;
          const onFrame = () => {
            if (gen !== this._videoGen) return;
            this._videoDirty = true;
            this._rvfcHandle = source.requestVideoFrameCallback(onFrame);
          };
          this._rvfcHandle = source.requestVideoFrameCallback(onFrame);
        }
        if (!this.lost) this._updateVideo();
      } else if (!this.lost) {
        this._uploadImage(source);
      }
    }

    clearImage() {
      this._detachVideo();
      this._imageSource = null;
      this._imageValid = false;
      this._imageAspect = 1;
      this._bgValid = false;
    }

    get imageMode() { return this._imageValid; }

    /** Passes 5-6 only (fog decay + stamps), e.g. while pre-warming. */
    updateFog(dt, stamps, time, frame) {
      if (this.lost || !this.t) return;
      if (!this._compiled) this._ensureCompiled();
      this.frame = frame !== undefined ? (frame | 0) : ((this.frame + 1) | 0);
      this._frameUniforms(time, dt, this.frame, 0, this.params);
      this._passFog(stamps);
      this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
    }

    /** Zeroes both fog state targets (fully misted). */
    resetFog() {
      if (this.lost || !this.t) return;
      this.t.fogA.clear(0, 0, 0, 0);
      this.t.fogB.clear(0, 0, 0, 0);
      this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
      this.fogCur = this.t.fogA;
    }

    /**
     * frameInfo = { time, dt, frame, lightning, params, drops:{data,count}, droplets:{data,count,version},
     *               stamps:{data,count} }. Returns false if nothing was rendered (lost context / not sized).
     */
    render(fi) {
      if (this.lost || !this.t || !fi) return false;
      if (!this._compiled) this._ensureCompiled();
      const params = fi.params || this.params;
      this.params = params;

      // Keep the field target in sync with the quality parameter (the owner should also re-run sim.resize).
      const wr = params.waterResolution;
      if (typeof wr === 'number' && wr > 0 && wr !== this.waterResolution) {
        this.waterResolution = wr;
        this._resizeTargets();
      }

      this.timer.poll();
      this.timer.begin();
      this.frame = fi.frame !== undefined ? (fi.frame | 0) : ((this.frame + 1) | 0);
      this._frameUniforms(fi.time, fi.dt, this.frame, fi.lightning, params);
      this._updateVideo();
      if (!this._staticsValid) this._bakeStatics();

      const background = this._backgroundDue(fi, params);
      if (background) {
        this._passScene();                       // 1
        this._passBokeh(params);                 // 2
        this._passFogBlur();                     // 3
        this._backgroundDone(params);
      }
      this._passField(fi.droplets, fi.drops);    // 4
      this._passFog(fi.stamps);                  // 5 + 6
      this._passComposite();                     // 7
      this._passInner();                         // 7b + 7c
      // Everything that changes the picture abruptly (capture mode, lightning, a parameter, a resize, a new
      // image) redraws the background, so the bloom follows it; between two background redraws only the
      // rain layer moves, and a reused bloom trails its highlights by at most bloomInterval - 1 frames.
      if (background || ++this._bloomAge >= this.bloomInterval) {
        this._passBloom();                       // 8
        this._bloomAge = 0;
        this.bloomRenders++;
      }
      this._passFinal();                         // 9

      this.timer.end();
      return true;
    }

    /** Blocks until the GPU is done (capture mode). */
    finish() {
      if (!this.lost) this.gl.finish();
    }

    stats() {
      const t = this.t;
      const sz = (x) => (x ? [x.width, x.height] : null);
      return {
        gpuMs: this.timer && this.timer.ms !== undefined ? Math.round(this.timer.ms * 100) / 100 : undefined,
        width: this.width,
        height: this.height,
        aspect: this.aspect,
        fieldHeightPx: this.fieldHeightPx,
        imageMode: this._imageValid,
        contextLost: this.lost,
        backgroundFps: this.backgroundFps,
        backgroundRenders: this.backgroundRenders,
        bloomInterval: this.bloomInterval,
        bloomRenders: this.bloomRenders,
        targets: t ? {
          scene: sz(t.scene), sceneLevels: t.scene.levels, bokeh: sz(t.bokeh), statics: sz(t.statics[0]),
          fogDown: t.fogDown.map(sz), fogUp8: sz(t.fogUp8), fogBlur: sz(t.fogBlur),
          field: sz(t.field), fog: sz(t.fogA), outer: sz(t.outer), outerBlur: sz(t.outerBlur), hdr: sz(t.hdr),
          bloomDown: t.bloomDown.map(sz), bloomUp: t.bloomUp.map(sz),
        } : null,
        instances: { droplets: this.dropletQuad ? this.dropletQuad.count : 0, drops: this.dropQuad ? this.dropQuad.count : 0 },
      };
    }

    dispose() {
      this.canvas.removeEventListener('webglcontextlost', this._handleLost);
      this.canvas.removeEventListener('webglcontextrestored', this._handleRestored);
      this._detachVideo();
      if (this.lost) return;
      const gl = this.gl;
      if (this.t) {
        const t = this.t;
        const all = [t.scene, t.bokeh, ...t.fogDown, t.fogUp8, t.fogBlur, t.field, t.fogA, t.fogB, t.outer, ...t.outerDown, t.outerBlur, t.hdr, ...t.statics, ...t.bloomDown, ...t.bloomUp];
        for (const x of all) x.dispose();
        this.t = null;
      }
      for (const k in this.p) this.p[k].dispose();
      this.tri.dispose();
      this.dropletQuad.dispose();
      this.dropQuad.dispose();
      this.stampQuad.dispose();
      gl.deleteTexture(this.imageTex);
    }

    // -------------------------------------------------------------------------------------------
    // Per-frame helpers (allocation-free)
    // -------------------------------------------------------------------------------------------

    _frameUniforms(time, dt, frame, lightning, params) {
      const u = this.u;
      u.u_time = finiteOr(time, 0);
      u.u_dt = Math.max(0, finiteOr(dt, 0));
      u.u_frame = frame | 0;
      u.u_aspect = this.aspect;
      u.u_lightning = Math.max(0, finiteOr(lightning, 0));
      // Same mapping as RG.paramUniforms(params), written in place to avoid a per-frame object.
      const schema = RG.PARAM_SCHEMA;
      for (let i = 0; i < schema.length; i++) {
        const s = schema[i];
        if (!s.uniform) continue;
        let v = params[s.key];
        if (v === undefined) v = s.def;
        u[s.uniform] = s.map ? s.map(v) : v;
      }
    }

    /**
     * True when passes 1-3 (scene, bokeh, fog blur — a pure function of sim time, lightning, the params
     * and the image) must be redrawn for this frame. Cheap checks first; allocation-free.
     */
    _backgroundDue(fi, params) {
      if (!this._bgValid) return true;
      if (fi.fullBackground) return true;
      if (!(this.backgroundFps > 0)) return true;
      const u = this.u;
      if (u.u_lightning !== this._bgLightning) return true;   // a flash is tracked frame by frame
      // the clock only matters when the scene program in use actually samples it (scene.image does not)
      const timeAware = this._imageValid ? this._sceneImageTime : this._sceneCityTime;
      // The quarter-frame slack keeps the cadence regular when the interval is a whole number of
      // frames, where frame-time jitter would otherwise alternate between n and n+1 frames.
      if (timeAware && (u.u_time < this._bgTime || u.u_time - this._bgTime >= 1 / this.backgroundFps - 0.25 * u.u_dt - 1e-6)) return true;
      const schema = RG.PARAM_SCHEMA;
      const sig = this._bgSig;
      let i = 0;
      for (let k = 0; k < schema.length; k++) {
        const sk = schema[k];
        if (!sk.uniform) continue;
        if (+u[sk.uniform] !== sig[i]) return true;
        i++;
      }
      if (finiteOr(params.bokehSize, 1) !== sig[i]) return true;
      return false;
    }

    /** Snapshots the inputs passes 1-3 just rendered with, so _backgroundDue can diff against them. */
    _backgroundDone(params) {
      const u = this.u;
      this._bgValid = true;
      this._bgTime = u.u_time;
      this._bgLightning = u.u_lightning;
      const schema = RG.PARAM_SCHEMA;
      const sig = this._bgSig;
      let i = 0;
      for (let k = 0; k < schema.length; k++) {
        const sk = schema[k];
        if (!sk.uniform) continue;
        sig[i] = +u[sk.uniform];   // unary plus: bools compare as 0/1, arrays as NaN (the safe side)
        i++;
      }
      sig[i] = finiteOr(params.bokehSize, 1);
      this.backgroundRenders++;
    }

    /** Bakes the time-invariant glass noise patterns (glass.statics) into the four full-res RGBA8 targets. */
    _bakeStatics() {
      const t = this.t;
      for (let i = 0; i < 4; i++) {
        this._target(t.statics[i]);
        this.u.u_staticSet = i;
        this._fullscreen(this.p.statics, this.b.none);
      }
      this._staticsValid = true;
    }

    /** Binds a target (null = default framebuffer), sets viewport + u_res and clears pass uniforms. */
    _target(t) {
      const gl = this.gl;
      const u = this.u;
      for (let i = 0; i < PASS_KEYS.length; i++) u[PASS_KEYS[i]] = undefined;
      if (t) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
        gl.viewport(0, 0, t.width, t.height);
        u.u_res[0] = t.width;
        u.u_res[1] = t.height;
      } else {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, this.width, this.height);
        u.u_res[0] = this.width;
        u.u_res[1] = this.height;
      }
    }

    _fullscreen(prog, binds) {
      prog.use();
      prog.setUniforms(this.u);
      prog.bindTextures(binds);
      this.tri.draw();
    }

    // Pass 1: scene -> sceneTex (W/2, MIRRORED_REPEAT, mipmaps regenerated every frame)
    _passScene() {
      const t = this.t;
      this._target(t.scene);
      this.u.u_imageAspect = this._imageAspect;
      if (this._imageValid) {
        this.b.image[0][1] = this.imageTex;
        this._fullscreen(this.p.sceneImage, this.b.image);
      } else {
        this._fullscreen(this.p.sceneCity, this.b.none);
      }
      this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
      t.scene.generateMipmap();
    }

    // Pass 2: bokeh gather -> bokehTex (W/2, MIRRORED_REPEAT)
    _passBokeh(params) {
      const t = this.t, u = this.u;
      this._target(t.bokeh);
      u.u_srcLod = 1.0;
      u.u_radius = 0.032 * Math.max(0, finiteOr(params.bokehSize, 1));
      u.u_srcSize = t.scene.size;
      this.b.src[0][1] = t.scene;
      this._fullscreen(this.p.bokeh, this.b.src);
    }

    // Pass 3: fog blur. down x3 (W/4, W/8, W/16) from bokehTex, then up x2 (W/8, fogBlurTex W/4).
    _passFogBlur() {
      const t = this.t, u = this.u, b = this.b;
      let src = t.bokeh;
      for (let i = 0; i < 3; i++) {
        const dst = t.fogDown[i];
        this._target(dst);
        u.u_srcTexel = src.texel;
        b.src[0][1] = src;
        this._fullscreen(this.p.blurDown, b.src);
        src = dst;
      }
      this._target(t.fogUp8);
      u.u_srcTexel = t.fogDown[2].texel;
      b.srcBase[0][1] = t.fogDown[2];
      b.srcBase[1][1] = t.fogDown[1];
      this._fullscreen(this.p.blurUp, b.srcBase);

      this._target(t.fogBlur);
      u.u_srcTexel = t.fogUp8.texel;
      b.srcBase[0][1] = t.fogUp8;
      b.srcBase[1][1] = t.fogDown[0];
      this._fullscreen(this.p.blurUp, b.srcBase);
    }

    // Pass 4: water field. Cleared to 0, additive (ONE, ONE, FUNC_ADD): droplets first, then drops.
    _passField(droplets, drops) {
      const gl = this.gl, t = this.t, u = this.u;
      if (droplets && droplets.data) {
        // Re-upload the (large, mostly static) droplet set only when the sim says it changed.
        const ver = droplets.version;
        if (ver === undefined || ver !== this._dropletVersion) {
          this.dropletQuad.upload(droplets.data, droplets.count | 0);
          this._dropletVersion = ver === undefined ? NaN : ver;
        }
      } else {
        this.dropletQuad.count = 0;
      }
      if (drops && drops.data) this.dropQuad.upload(drops.data, drops.count | 0);
      else this.dropQuad.count = 0;

      this._target(t.field);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      if (this.dropletQuad.count + this.dropQuad.count === 0) return;
      u.u_fieldRes = t.field.size;
      u.u_pxPerUnit = t.field.height;
      const prog = this.p.field;
      prog.use();
      prog.setUniforms(u);
      prog.bindTextures(this.b.none);
      gl.enable(gl.BLEND);
      gl.blendEquation(gl.FUNC_ADD);
      gl.blendFunc(gl.ONE, gl.ONE);
      this.dropletQuad.draw();
      this.dropQuad.draw();
      gl.disable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ZERO);
    }

    // Passes 5-6: fog update (ping-pong) then stamps into the same target with blendEquation(MAX).
    _passFog(stamps) {
      const gl = this.gl, t = this.t, u = this.u;
      const prev = this.fogCur;
      const next = prev === t.fogA ? t.fogB : t.fogA;

      this._target(next);
      u.u_texel = next.texel;
      this.b.prev[0][1] = prev;
      this._fullscreen(this.p.fogUpdate, this.b.prev);

      const n = stamps && stamps.data ? this.stampQuad.upload(stamps.data, stamps.count | 0) : 0;
      if (n > 0) {
        this._target(next);
        u.u_fogRes = next.size;
        const prog = this.p.stamp;
        prog.use();
        prog.setUniforms(u);
        prog.bindTextures(this.b.none);
        gl.enable(gl.BLEND);
        gl.blendEquation(gl.MAX);       // result = max(dst, src); blend func is ignored for MAX
        gl.blendFunc(gl.ONE, gl.ONE);
        this.stampQuad.draw(n);
        gl.blendEquation(gl.FUNC_ADD);
        gl.blendFunc(gl.ONE, gl.ZERO);
        gl.disable(gl.BLEND);
      }
      this.fogCur = next;
    }

    // Pass 7: glass composite (everything outside the inner face of the pane) -> outerTex (W x H)
    _passComposite() {
      const t = this.t, u = this.u, c = this.b.composite;
      this._target(t.outer);
      u.u_fieldTexel = t.field.texel;
      u.u_sceneSize = t.scene.size;
      u.u_imageMode = this._imageValid ? 1 : 0;   // what the drops see beyond the frame
      c[0][1] = t.field;
      c[1][1] = this.fogCur;
      c[2][1] = t.scene;
      c[3][1] = t.bokeh;
      c[4][1] = t.fogBlur;
      c[5][1] = t.statics[0];
      c[6][1] = t.statics[1];
      this._fullscreen(this.p.composite, c);
    }

    // Pass 7b: blur outerTex (W -> W/2 -> W/4 -> W/2, dual Kawase): what the condensation on the inner face
    // scatters at small angles. Pass 7c: glass.inner (condensation, dirt, room reflection) -> hdrTex.
    _passInner() {
      const t = this.t, u = this.u, b = this.b;
      let src = t.outer;
      for (let i = 0; i < 2; i++) {
        const dst = t.outerDown[i];
        this._target(dst);
        u.u_srcTexel = src.texel;
        b.src[0][1] = src;
        this._fullscreen(this.p.blurDown, b.src);
        src = dst;
      }
      this._target(t.outerBlur);
      u.u_srcTexel = t.outerDown[1].texel;
      b.srcBase[0][1] = t.outerDown[1];
      b.srcBase[1][1] = t.outerDown[0];
      this._fullscreen(this.p.blurUp, b.srcBase);

      const c = b.inner;
      this._target(t.hdr);
      c[0][1] = t.outer;
      c[1][1] = t.outerBlur;
      c[2][1] = this.fogCur;
      c[3][1] = t.scene;
      c[4][1] = t.fogBlur;
      c[5][1] = t.statics[2];
      c[6][1] = t.statics[3];
      this._fullscreen(this.p.inner, c);
    }

    // Pass 8: bloom. prefilter (hdr -> W/2), down x5 (-> W/64), up x5 (tent + add, back to W/2).
    _passBloom() {
      const t = this.t, u = this.u, b = this.b;
      const bd = t.bloomDown, bu = t.bloomUp;
      this._target(bd[0]);
      u.u_srcTexel = t.hdr.texel;
      b.src[0][1] = t.hdr;
      this._fullscreen(this.p.bloomPrefilter, b.src);
      for (let i = 1; i < BLOOM_LEVELS; i++) {
        this._target(bd[i]);
        u.u_srcTexel = bd[i - 1].texel;
        b.src[0][1] = bd[i - 1];
        this._fullscreen(this.p.bloomDown, b.src);
      }
      for (let i = BLOOM_LEVELS - 2; i >= 0; i--) {
        const src = i === BLOOM_LEVELS - 2 ? bd[BLOOM_LEVELS - 1] : bu[i + 1];
        this._target(bu[i]);
        u.u_srcTexel = src.texel;
        b.srcBase[0][1] = src;
        b.srcBase[1][1] = bd[i];
        this._fullscreen(this.p.bloomUp, b.srcBase);
      }
    }

    // Pass 9: final -> default framebuffer (W x H)
    _passFinal() {
      const t = this.t, f = this.b.final;
      this._target(null);
      // Layer view (params.layerView 1..5): show one intermediate layer instead of the final image.
      const lv = Math.round(finiteOr(this.params && this.params.layerView, 0));
      if (lv > 0 && this.p.view) {
        const v = this.b.view;
        v[0][1] = t.scene; v[1][1] = t.bokeh; v[2][1] = this.fogCur; v[3][1] = t.field; v[4][1] = t.hdr;
        this.u.u_viewMode = Math.min(lv, 5);
        this._fullscreen(this.p.view, v);
        return;
      }
      f[0][1] = t.hdr;
      f[1][1] = t.bloomUp[0];
      this._fullscreen(this.p.final, f);
    }

    // -------------------------------------------------------------------------------------------
    // Image / video upload
    // -------------------------------------------------------------------------------------------

    _detachVideo() {
      const v = this._video;
      this._videoGen++;
      if (v && this._rvfc && this._rvfcHandle && typeof v.cancelVideoFrameCallback === 'function') {
        try { v.cancelVideoFrameCallback(this._rvfcHandle); } catch (e) { /* already fired */ }
      }
      this._rvfcHandle = 0;
      this._video = null;
      this._rvfc = false;
      this._videoDirty = false;
    }

    /** Uploads a still image (sRGB-encoded RGBA8 + mipmaps, flipped so v=0 is the bottom row). */
    _uploadImage(source) {
      const gl = this.gl;
      const [w, h] = srcDims(source);
      if (!(w > 0 && h > 0)) {
        console.warn(TAG + ' setImage: source has no size yet; ignoring');
        return false;
      }
      const cap = Math.min(IMAGE_MAX_SIDE, this.caps.maxTextureSize || IMAGE_MAX_SIDE);
      const s = Math.min(1, cap / Math.max(w, h));
      let src = source;
      let tw = w, th = h;
      // ImageBitmaps ignore UNPACK_FLIP_Y_WEBGL per the WebGL spec, and huge images waste memory: route
      // both through a 2D canvas (one-off cost per image, never per frame).
      if (isBitmap(source) || s < 1) {
        tw = Math.max(1, Math.round(w * s));
        th = Math.max(1, Math.round(h * s));
        if (!this._scratch) this._scratch = document.createElement('canvas');
        const c = this._scratch;
        c.width = tw;
        c.height = th;
        const g = c.getContext('2d');
        g.imageSmoothingEnabled = true;
        g.imageSmoothingQuality = 'high';
        g.clearRect(0, 0, tw, th);
        g.drawImage(source, 0, 0, tw, th);
        src = c;
      }
      gl.bindTexture(gl.TEXTURE_2D, this.imageTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      try {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, src);
      } catch (e) {
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        console.error(TAG + ' setImage: upload failed: ' + (e && e.message));
        return false;
      }
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      this._setImageTexParams();
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.bindTexture(gl.TEXTURE_2D, null);
      if (src === this._scratch) { this._scratch.width = 1; this._scratch.height = 1; } // release memory
      this._imageW = tw;
      this._imageH = th;
      this._imageAspect = w / h;
      this._imageValid = true;
      this._bgValid = false;
      return true;
    }

    /** Re-uploads the current video frame when a new one is available. */
    _updateVideo() {
      const v = this._video;
      if (!v || this.lost) return;
      if (v.readyState < 2 || !v.videoWidth || !v.videoHeight) return; // HAVE_CURRENT_DATA
      const need = !this._imageValid || (this._rvfc ? this._videoDirty : (!v.paused && !v.ended));
      if (!need) return;
      this._videoDirty = false;
      const gl = this.gl;
      const w = v.videoWidth, h = v.videoHeight;
      gl.bindTexture(gl.TEXTURE_2D, this.imageTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      try {
        if (this._imageValid && w === this._imageW && h === this._imageH) {
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, v);
        } else {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, v);
          this._setImageTexParams();
          this._imageW = w;
          this._imageH = h;
        }
        gl.generateMipmap(gl.TEXTURE_2D);
        this._imageAspect = w / h;
        this._imageValid = true;
        this._bgValid = false;
      } catch (e) {
        console.warn(TAG + ' video frame upload failed: ' + (e && e.message));
      }
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
  }

  RG.Renderer = Renderer;
})();
