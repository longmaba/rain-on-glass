/* Rain on Glass — RG.GL: a small WebGL2 helper layer (app module).
 *
 *   RG.GL.createContext(canvas, { preserveDrawingBuffer }) -> { gl, caps }   (throws Error on failure)
 *   RG.GL.enableExtensions(gl)                            -> caps            (also used after context restore)
 *   new RG.GL.Program(gl, spec, name)   compile + link are *issued* here; call .finalize() to check status
 *     .use()  .setUniforms(dict, defaults = spec.defaults)  .bindTextures([[name, tex|Target], ...])
 *   new RG.GL.Target(gl, w, h, { name, mipmaps, wrap, preserve, internalFormat })  RGBA16F texture + FBO
 *     .resize(w, h)  .clear(r, g, b, a)  .generateMipmap()  .dispose()   (.size / .texel are Float32Array(2))
 *   RG.GL.createFullscreenTriangle(gl)  -> { vao, draw() }          a_pos at location 0
 *   new RG.GL.InstancedQuad(gl)  unit-quad strip (a_corner loc 0) + dynamic instance buffer (locs 1, 2)
 *     .upload(float32Data, count)  .draw(count = uploaded count)
 *   new RG.GL.GpuTimer(gl)  .begin() .end() .poll()  .ms (smoothed GPU frame time, undefined if unavailable)
 *   RG.GL.dummyTexture(gl)  1x1 black RGBA8 texture used for unbound samplers
 *
 * Design notes
 *  - Shaders are compiled and linked for every program first and their status is queried afterwards
 *    (Program.finalize). ANGLE/Chrome compile on a worker thread, so this ordering roughly parallelises
 *    start-up instead of stalling once per program.
 *  - Uniforms are set generically by name from one dictionary (see CONTRACT.md). Values are cached per
 *    program so unchanged uniforms cost no GL call. Missing names warn exactly once per program.
 *  - Nothing in the per-frame paths (setUniforms, bindTextures, upload, draw) allocates.
 */
window.RG = window.RG || {};

(function () {
  'use strict';

  const TAG = '[RG]';

  // ---------------------------------------------------------------------------------------------
  // Context
  // ---------------------------------------------------------------------------------------------

  function createContext(canvas, opts) {
    opts = opts || {};
    if (!canvas || typeof canvas.getContext !== 'function') throw new Error('No <canvas> element to render into.');
    const attrs = {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: !!opts.preserveDrawingBuffer,
      powerPreference: 'high-performance',
    };
    let gl = null;
    try {
      gl = canvas.getContext('webgl2', attrs);
    } catch (e) {
      gl = null;
    }
    if (!gl) {
      throw new Error('WebGL2 is not available. Use a current Chrome, Edge, Firefox or Safari with hardware acceleration enabled.');
    }
    const caps = enableExtensions(gl);
    return { gl, caps };
  }

  /** Enables the extensions we rely on. Throws if float render targets are impossible. */
  function enableExtensions(gl) {
    const cbf = gl.getExtension('EXT_color_buffer_float');
    const cbhf = cbf ? null : gl.getExtension('EXT_color_buffer_half_float');
    if (!cbf && !cbhf) {
      throw new Error('This GPU/browser cannot render to floating-point textures ' +
        '(EXT_color_buffer_float and EXT_color_buffer_half_float are both unavailable), which this effect requires.');
    }
    const floatLinear = !!gl.getExtension('OES_texture_float_linear');
    const timer = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    gl.getExtension('KHR_parallel_shader_compile'); // harmless; lets the driver compile in the background

    // Functional probe: some drivers advertise the extension but fail RGBA16F completeness.
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, 4, 4);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.deleteFramebuffer(fbo);
    gl.deleteTexture(tex);
    if (status !== gl.FRAMEBUFFER_COMPLETE && !gl.isContextLost()) {
      throw new Error('RGBA16F render targets are not supported by this GPU/driver (framebuffer status 0x' +
        status.toString(16) + ').');
    }

    return {
      colorBufferFloat: !!cbf,
      colorBufferHalfFloat: !!cbhf,
      floatLinear,
      timer: !!timer,
      maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096,
      maxTextureUnits: gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS) || 16,
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Shader diagnostics
  // ---------------------------------------------------------------------------------------------

  /** Numbered source excerpt around every line referenced by an ANGLE/driver log ("ERROR: 0:LINE: ..."). */
  function numberedSource(src, log, radius) {
    radius = radius === undefined ? 3 : radius;
    const lines = String(src).split('\n');
    const want = new Set();
    const re = /(?:ERROR|WARNING):\s*\d+:(\d+):/g;
    let m;
    while ((m = re.exec(log || ''))) want.add(+m[1]);
    const pad = String(lines.length).length;
    const out = [];
    if (!want.size) {
      // No line info: print the whole (numbered) source, capped.
      const n = Math.min(lines.length, 400);
      for (let i = 0; i < n; i++) out.push('   ' + String(i + 1).padStart(pad) + '| ' + lines[i]);
      if (n < lines.length) out.push('   ... (' + (lines.length - n) + ' more lines)');
      return out.join('\n');
    }
    const sorted = Array.from(want).sort((a, b) => a - b);
    let lastPrinted = 0;
    for (const ln of sorted) {
      const a = Math.max(1, ln - radius, lastPrinted + 1);
      const b = Math.min(lines.length, ln + radius);
      if (a > lastPrinted + 1 && lastPrinted) out.push('   ' + ' '.repeat(pad) + '  ...');
      for (let i = a; i <= b; i++) {
        out.push((want.has(i) ? '>> ' : '   ') + String(i).padStart(pad) + '| ' + lines[i - 1]);
      }
      lastPrinted = Math.max(lastPrinted, b);
    }
    return out.join('\n');
  }

  function firstErrorLine(log) {
    const l = String(log || '').split('\n').find((s) => /ERROR/.test(s));
    return (l || String(log || '').split('\n')[0] || 'unknown error').trim();
  }

  // ---------------------------------------------------------------------------------------------
  // Dummy texture (bound to any active sampler the caller did not provide)
  // ---------------------------------------------------------------------------------------------

  const dummyCache = new WeakMap();
  function dummyTexture(gl) {
    let t = dummyCache.get(gl);
    if (t && gl.isTexture(t)) return t;
    t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 0]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    dummyCache.set(gl, t);
    return t;
  }

  // ---------------------------------------------------------------------------------------------
  // Program
  // ---------------------------------------------------------------------------------------------

  function uniformInfo(gl, type) {
    // -> [kind, components]   kind: f (float), i (int/bool), u (uint), m (matrix), s (sampler), null
    switch (type) {
      case gl.FLOAT: return ['f', 1];
      case gl.FLOAT_VEC2: return ['f', 2];
      case gl.FLOAT_VEC3: return ['f', 3];
      case gl.FLOAT_VEC4: return ['f', 4];
      case gl.INT: case gl.BOOL: return ['i', 1];
      case gl.INT_VEC2: case gl.BOOL_VEC2: return ['i', 2];
      case gl.INT_VEC3: case gl.BOOL_VEC3: return ['i', 3];
      case gl.INT_VEC4: case gl.BOOL_VEC4: return ['i', 4];
      case gl.UNSIGNED_INT: return ['u', 1];
      case gl.UNSIGNED_INT_VEC2: return ['u', 2];
      case gl.UNSIGNED_INT_VEC3: return ['u', 3];
      case gl.UNSIGNED_INT_VEC4: return ['u', 4];
      case gl.FLOAT_MAT2: return ['m', 4];
      case gl.FLOAT_MAT3: return ['m', 9];
      case gl.FLOAT_MAT4: return ['m', 16];
      case gl.SAMPLER_2D: case gl.SAMPLER_3D: case gl.SAMPLER_CUBE: case gl.SAMPLER_2D_SHADOW:
      case gl.SAMPLER_2D_ARRAY: case gl.SAMPLER_2D_ARRAY_SHADOW: case gl.SAMPLER_CUBE_SHADOW:
      case gl.INT_SAMPLER_2D: case gl.INT_SAMPLER_3D: case gl.INT_SAMPLER_CUBE: case gl.INT_SAMPLER_2D_ARRAY:
      case gl.UNSIGNED_INT_SAMPLER_2D: case gl.UNSIGNED_INT_SAMPLER_3D: case gl.UNSIGNED_INT_SAMPLER_CUBE:
      case gl.UNSIGNED_INT_SAMPLER_2D_ARRAY:
        return ['s', 1];
      default: return [null, 0];
    }
  }

  class Program {
    /**
     * Issues compile + link without querying status (see finalize()).
     * @param {WebGL2RenderingContext} gl
     * @param {{vert?: string, frag: string, defaults?: object}} spec
     * @param {string} name  used in diagnostics, e.g. "glass.composite"
     */
    constructor(gl, spec, name) {
      if (!spec || typeof spec.frag !== 'string') throw new Error('Program "' + name + '": spec has no fragment source.');
      this.gl = gl;
      this.name = name || 'program';
      this.spec = spec;
      this.defaults = spec.defaults || {};
      this.vertSrc = spec.vert || (RG.shaders && RG.shaders.common && RG.shaders.common.fullscreenVert);
      if (typeof this.vertSrc !== 'string') throw new Error('Program "' + this.name + '": no vertex shader (RG.shaders.common missing?).');
      this.fragSrc = spec.frag;
      this.ready = false;
      this.uniforms = [];        // non-sampler uniforms
      this.samplers = [];        // sampler uniforms
      this.samplerByName = Object.create(null);
      this._warned = Object.create(null);
      this._bindStamp = 0;

      this.vs = gl.createShader(gl.VERTEX_SHADER);
      gl.shaderSource(this.vs, this.vertSrc);
      gl.compileShader(this.vs);
      this.fs = gl.createShader(gl.FRAGMENT_SHADER);
      gl.shaderSource(this.fs, this.fragSrc);
      gl.compileShader(this.fs);
      this.program = gl.createProgram();
      gl.attachShader(this.program, this.vs);
      gl.attachShader(this.program, this.fs);
      // Vertex shaders declare explicit layout(location=...) so no bindAttribLocation is needed.
      gl.linkProgram(this.program);
    }

    /** Checks compile/link status (throws Error with a readable message) and reflects uniforms. */
    finalize() {
      if (this.ready) return this;
      const gl = this.gl;
      if (gl.isContextLost()) throw new Error('WebGL context lost while building "' + this.name + '".');
      if (!gl.getProgramParameter(this.program, gl.LINK_STATUS)) {
        let msg = null;
        const pairs = [[this.vs, this.vertSrc, 'vertex'], [this.fs, this.fragSrc, 'fragment']];
        for (const [sh, src, kind] of pairs) {
          if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
            const log = gl.getShaderInfoLog(sh) || '';
            console.error(TAG + ' ' + kind + ' shader of "' + this.name + '" failed to compile:\n' + log + '\n' +
              numberedSource(src, log));
            if (!msg) msg = 'Shader compile error in "' + this.name + '" (' + kind + '): ' + firstErrorLine(log);
          }
        }
        if (!msg) {
          const log = gl.getProgramInfoLog(this.program) || '';
          console.error(TAG + ' program "' + this.name + '" failed to link:\n' + log);
          msg = 'Shader link error in "' + this.name + '": ' + (log.trim().split('\n')[0] || 'unknown');
        }
        throw new Error(msg);
      }
      gl.detachShader(this.program, this.vs);
      gl.detachShader(this.program, this.fs);
      gl.deleteShader(this.vs);
      gl.deleteShader(this.fs);
      this.vs = this.fs = null;
      this._reflect();
      this.ready = true;
      return this;
    }

    _reflect() {
      const gl = this.gl;
      const n = gl.getProgramParameter(this.program, gl.ACTIVE_UNIFORMS) || 0;
      for (let i = 0; i < n; i++) {
        const info = gl.getActiveUniform(this.program, i);
        if (!info) continue;
        let name = info.name;
        if (name.startsWith('gl_')) continue;
        if (name.endsWith('[0]')) name = name.slice(0, -3);
        if (name.indexOf('.') >= 0 || name.indexOf('[') >= 0) continue; // struct / nested arrays: unsupported
        const loc = gl.getUniformLocation(this.program, info.name);
        if (!loc) continue;
        const [kind, comps] = uniformInfo(gl, info.type);
        if (!kind) {
          console.warn(TAG + ' program "' + this.name + '": uniform ' + name + ' has an unsupported type 0x' + info.type.toString(16));
          continue;
        }
        if (kind === 's') {
          const s = { name, loc, type: info.type, unit: -1, stamp: 0 };
          this.samplers.push(s);
          this.samplerByName[name] = s;
          continue;
        }
        const total = comps * info.size;
        const scalar = total === 1;
        let cache = null;
        if (!scalar) cache = kind === 'i' ? new Int32Array(total) : kind === 'u' ? new Uint32Array(total) : new Float32Array(total);
        this.uniforms.push({ name, loc, kind, comps, size: info.size, total, scalar, cache, last: undefined, set: false });
      }
    }

    use() {
      this.gl.useProgram(this.program);
      return this;
    }

    _warnOnce(key, msg) {
      if (this._warned[key]) return;
      this._warned[key] = true;
      console.warn(TAG + ' program "' + this.name + '": ' + msg);
    }

    /**
     * Sets every active (non-sampler) uniform from `dict`, falling back to `defaults` (the spec's defaults
     * by default). Unknown names warn once. Call after use().
     */
    setUniforms(dict, defaults) {
      if (defaults === undefined) defaults = this.defaults;
      const us = this.uniforms;
      for (let i = 0; i < us.length; i++) {
        const u = us[i];
        let v = dict ? dict[u.name] : undefined;
        if ((v === undefined || v === null) && defaults) v = defaults[u.name];
        if (v === undefined || v === null) {
          this._warnOnce(u.name, 'no value for uniform ' + u.name + ' (not in the uniform dictionary and no default in the spec)');
          continue;
        }
        this._set(u, v);
      }
      return this;
    }

    _set(u, v) {
      const gl = this.gl;
      if (u.scalar) {
        let x;
        if (typeof v === 'number') x = v;
        else if (typeof v === 'boolean') x = v ? 1 : 0;
        else if (v && typeof v.length === 'number' && v.length > 0) x = +v[0];
        else x = NaN;
        if (!(x === x) || x === Infinity || x === -Infinity) {
          this._warnOnce(u.name + ':nan', 'non-finite value for ' + u.name + ' (' + v + '); keeping the previous value');
          return;
        }
        if (u.kind === 'i') x = Math.round(x) | 0;
        else if (u.kind === 'u') x = Math.max(0, Math.round(x)) >>> 0;
        if (u.set && u.last === x) return;
        u.last = x;
        u.set = true;
        if (u.kind === 'f') gl.uniform1f(u.loc, x);
        else if (u.kind === 'u') gl.uniform1ui(u.loc, x);
        else gl.uniform1i(u.loc, x);
        return;
      }
      // Vectors, matrices, arrays: copy into the per-uniform typed cache; skip the GL call if unchanged.
      const n = u.total;
      if (!v || typeof v.length !== 'number' || v.length < n) {
        this._warnOnce(u.name + ':len', 'value for ' + u.name + ' must be array-like with >= ' + n + ' numbers');
        return;
      }
      const c = u.cache;
      let changed = !u.set;
      for (let k = 0; k < n; k++) {
        const x = +v[k];
        if (!(x === x) || x === Infinity || x === -Infinity) {
          this._warnOnce(u.name + ':nan', 'non-finite component in ' + u.name + '; keeping the previous value');
          return;
        }
        // Compare in the cache's own precision, otherwise e.g. 0.1 never equals float32(0.1).
        const q = u.kind === 'i' ? (Math.round(x) | 0) : u.kind === 'u' ? (Math.max(0, Math.round(x)) >>> 0) : Math.fround(x);
        if (c[k] !== q) changed = true;
      }
      if (!changed) return;
      for (let k = 0; k < n; k++) {
        const x = +v[k];
        c[k] = u.kind === 'i' ? Math.round(x) : u.kind === 'u' ? Math.max(0, Math.round(x)) : x;
      }
      u.set = true;
      switch (u.kind) {
        case 'f':
          if (u.comps === 1) gl.uniform1fv(u.loc, c);
          else if (u.comps === 2) gl.uniform2fv(u.loc, c);
          else if (u.comps === 3) gl.uniform3fv(u.loc, c);
          else gl.uniform4fv(u.loc, c);
          break;
        case 'i':
          if (u.comps === 1) gl.uniform1iv(u.loc, c);
          else if (u.comps === 2) gl.uniform2iv(u.loc, c);
          else if (u.comps === 3) gl.uniform3iv(u.loc, c);
          else gl.uniform4iv(u.loc, c);
          break;
        case 'u':
          if (u.comps === 1) gl.uniform1uiv(u.loc, c);
          else if (u.comps === 2) gl.uniform2uiv(u.loc, c);
          else if (u.comps === 3) gl.uniform3uiv(u.loc, c);
          else gl.uniform4uiv(u.loc, c);
          break;
        case 'm':
          if (u.comps === 4) gl.uniformMatrix2fv(u.loc, false, c);
          else if (u.comps === 9) gl.uniformMatrix3fv(u.loc, false, c);
          else gl.uniformMatrix4fv(u.loc, false, c);
          break;
      }
    }

    /**
     * Binds textures to consecutive units 0..n-1 in list order and points the named samplers at them.
     * `pairs` = [[samplerName, WebGLTexture | Target | null], ...]. Names the program does not use are
     * still bound (cheap, keeps unit numbering stable). Active samplers that are not listed get a 1x1
     * black dummy on the next free unit (and a one-time warning) so they can never alias a render target.
     */
    bindTextures(pairs) {
      const gl = this.gl;
      const stamp = ++this._bindStamp;
      let unit = 0;
      if (pairs) {
        for (let i = 0; i < pairs.length; i++) {
          const p = pairs[i];
          let tex = p[1];
          if (tex && tex.tex !== undefined) tex = tex.tex; // Target
          // Select the unit first: creating the dummy binds it to the active unit, which must not be the
          // previous pair's unit.
          gl.activeTexture(gl.TEXTURE0 + unit);
          if (!tex) {
            this._warnOnce('tex:' + p[0], 'texture for sampler ' + p[0] + ' is null; using a black dummy');
            tex = dummyTexture(gl);
          }
          gl.bindTexture(gl.TEXTURE_2D, tex);
          const s = this.samplerByName[p[0]];
          if (s) {
            if (s.unit !== unit) { gl.uniform1i(s.loc, unit); s.unit = unit; }
            s.stamp = stamp;
          }
          unit++;
        }
      }
      const ss = this.samplers;
      for (let i = 0; i < ss.length; i++) {
        const s = ss[i];
        if (s.stamp === stamp) continue;
        this._warnOnce('sampler:' + s.name, 'sampler ' + s.name + ' is not provided by this pass; bound to a black dummy');
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, s.type === gl.SAMPLER_2D ? dummyTexture(gl) : null);
        if (s.unit !== unit) { gl.uniform1i(s.loc, unit); s.unit = unit; }
        unit++;
      }
      gl.activeTexture(gl.TEXTURE0);
      return this;
    }

    /** Is a uniform (or sampler) with this name active in the linked program? */
    has(name) {
      if (this.samplerByName[name]) return true;
      for (let i = 0; i < this.uniforms.length; i++) if (this.uniforms[i].name === name) return true;
      return false;
    }

    dispose() {
      const gl = this.gl;
      if (this.program) gl.deleteProgram(this.program);
      if (this.vs) gl.deleteShader(this.vs);
      if (this.fs) gl.deleteShader(this.fs);
      this.program = this.vs = this.fs = null;
    }
  }

  /** Convenience: build + finalize in one go. */
  function createProgram(gl, spec, name) {
    return new Program(gl, spec, name).finalize();
  }

  // ---------------------------------------------------------------------------------------------
  // Render targets
  // ---------------------------------------------------------------------------------------------

  function mipLevels(w, h) {
    return 1 + Math.floor(Math.log2(Math.max(1, w, h)));
  }

  /**
   * Texture (immutable storage, RGBA16F by default) + framebuffer. Re-created on resize.
   * opts: { name, mipmaps=false, wrap=CLAMP_TO_EDGE, wrapS, wrapT, minFilter, magFilter=LINEAR,
   *         internalFormat=RGBA16F, preserve=false (copy old contents into the resized target) }
   */
  class Target {
    constructor(gl, w, h, opts) {
      this.gl = gl;
      this.opts = opts || {};
      this.name = this.opts.name || 'target';
      this.tex = null;
      this.fbo = null;
      this.width = 0;
      this.height = 0;
      this.levels = 1;
      this.size = new Float32Array(2);   // [w, h]      (persistent: safe to hand to setUniforms)
      this.texel = new Float32Array(2);  // [1/w, 1/h]
      this.resize(w, h);
    }

    _alloc(w, h) {
      const gl = this.gl;
      const o = this.opts;
      const mip = !!o.mipmaps;
      const levels = mip ? mipLevels(w, h) : 1;
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texStorage2D(gl.TEXTURE_2D, levels, o.internalFormat || gl.RGBA16F, w, h);
      const wrap = o.wrap || gl.CLAMP_TO_EDGE;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, o.wrapS || wrap);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, o.wrapT || wrap);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, o.minFilter || (mip ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, o.magFilter || gl.LINEAR);
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (status !== gl.FRAMEBUFFER_COMPLETE && !gl.isContextLost()) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.deleteFramebuffer(fbo);
        gl.deleteTexture(tex);
        throw new Error('Render target "' + this.name + '" (' + w + 'x' + h + ' RGBA16F) is incomplete (status 0x' +
          status.toString(16) + '). Float render targets are not supported here.');
      }
      return { tex, fbo, levels };
    }

    /** Returns true if the size changed (storage re-created). Sizes are clamped to >= 1. */
    resize(w, h) {
      const gl = this.gl;
      w = Math.max(1, Math.floor(w) || 1);
      h = Math.max(1, Math.floor(h) || 1);
      if (this.tex && w === this.width && h === this.height) return false;
      const next = this._alloc(w, h);
      if (this.opts.preserve && this.tex) {
        // Carry the old contents over (bilinear) so stateful targets survive a window resize.
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.fbo);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, next.fbo);
        gl.blitFramebuffer(0, 0, this.width, this.height, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.LINEAR);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
      } else {
        gl.bindFramebuffer(gl.FRAMEBUFFER, next.fbo);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (this.tex) gl.deleteTexture(this.tex);
      if (this.fbo) gl.deleteFramebuffer(this.fbo);
      this.tex = next.tex;
      this.fbo = next.fbo;
      this.levels = next.levels;
      this.width = w;
      this.height = h;
      this.size[0] = w;
      this.size[1] = h;
      this.texel[0] = 1 / w;
      this.texel[1] = 1 / h;
      return true;
    }

    /** Binds this target's framebuffer and clears it. Leaves the framebuffer bound. */
    clear(r, g, b, a) {
      const gl = this.gl;
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
      gl.clearColor(r || 0, g || 0, b || 0, a || 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }

    generateMipmap() {
      if (this.levels <= 1) return;
      const gl = this.gl;
      gl.bindTexture(gl.TEXTURE_2D, this.tex);
      gl.generateMipmap(gl.TEXTURE_2D);
    }

    dispose() {
      const gl = this.gl;
      if (this.tex) gl.deleteTexture(this.tex);
      if (this.fbo) gl.deleteFramebuffer(this.fbo);
      this.tex = this.fbo = null;
      this.width = this.height = 0;
    }
  }

  function createTarget(gl, w, h, opts) {
    return new Target(gl, w, h, opts);
  }

  // ---------------------------------------------------------------------------------------------
  // Geometry
  // ---------------------------------------------------------------------------------------------

  /** Fullscreen triangle (-1,-1) (3,-1) (-1,3) with a_pos at location 0. */
  function createFullscreenTriangle(gl) {
    const vao = gl.createVertexArray();
    const buf = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    return {
      vao,
      buffer: buf,
      draw() {
        gl.bindVertexArray(vao);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      },
      dispose() {
        gl.deleteVertexArray(vao);
        gl.deleteBuffer(buf);
      },
    };
  }

  const FLOATS_PER_INSTANCE = 8;           // contract: 8 float32 per instance
  const BYTES_PER_INSTANCE = FLOATS_PER_INSTANCE * 4; // stride 32

  /**
   * Instanced unit quad: a_corner (loc 0) = 4 corners in [-1,1]^2 as a triangle strip; per-instance
   * vec4s at locations 1 (floats 0..3) and 2 (floats 4..7), divisor 1, stride 32 bytes.
   * The instance buffer grows on demand (bufferData) and is otherwise updated with bufferSubData.
   */
  class InstancedQuad {
    constructor(gl, initialInstances) {
      this.gl = gl;
      this.count = 0;
      this.capacity = 0; // bytes
      this.vao = gl.createVertexArray();
      this.cornerBuffer = gl.createBuffer();
      this.buffer = gl.createBuffer();
      gl.bindVertexArray(this.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.cornerBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
      this.capacity = Math.max(1, initialInstances || 256) * BYTES_PER_INSTANCE;
      gl.bufferData(gl.ARRAY_BUFFER, this.capacity, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, BYTES_PER_INSTANCE, 0);
      gl.vertexAttribDivisor(1, 1);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 4, gl.FLOAT, false, BYTES_PER_INSTANCE, 16);
      gl.vertexAttribDivisor(2, 1);
      gl.bindVertexArray(null);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
    }

    /** Uploads `count` instances (8 floats each) from a Float32Array. Returns the uploaded count. */
    upload(data, count) {
      const gl = this.gl;
      if (!data || !(count > 0)) { this.count = 0; return 0; }
      count = Math.min(count | 0, Math.floor(data.length / FLOATS_PER_INSTANCE));
      if (count <= 0) { this.count = 0; return 0; }
      const bytes = count * BYTES_PER_INSTANCE;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
      if (bytes > this.capacity) {
        // Grow geometrically so a steadily rising count does not reallocate every frame.
        this.capacity = Math.max(bytes, Math.ceil(this.capacity * 1.5 / BYTES_PER_INSTANCE) * BYTES_PER_INSTANCE);
        gl.bufferData(gl.ARRAY_BUFFER, this.capacity, gl.DYNAMIC_DRAW);
      }
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, data, 0, count * FLOATS_PER_INSTANCE);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      this.count = count;
      return count;
    }

    /** Draws `count` (default: last uploaded count) instances as 4-vertex triangle strips. */
    draw(count) {
      if (count === undefined) count = this.count;
      count = Math.min(count | 0, this.count);
      if (count <= 0) return;
      const gl = this.gl;
      gl.bindVertexArray(this.vao);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
    }

    dispose() {
      const gl = this.gl;
      gl.deleteVertexArray(this.vao);
      gl.deleteBuffer(this.cornerBuffer);
      gl.deleteBuffer(this.buffer);
      this.count = 0;
    }
  }

  function createInstancedQuad(gl, initialInstances) {
    return new InstancedQuad(gl, initialInstances);
  }

  // ---------------------------------------------------------------------------------------------
  // GPU timing (EXT_disjoint_timer_query_webgl2, optional)
  // ---------------------------------------------------------------------------------------------

  class GpuTimer {
    constructor(gl) {
      this.gl = gl;
      this.ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
      this.free = [];
      this.pending = [];
      this.active = null;
      this.ms = undefined;
      this.maxQueries = 6;
      this.created = 0;
    }

    get available() { return !!this.ext; }

    begin() {
      if (!this.ext || this.active) return;
      const gl = this.gl;
      let q = this.free.pop();
      if (!q) {
        if (this.created >= this.maxQueries) return; // results not back yet: skip this frame
        q = gl.createQuery();
        this.created++;
      }
      gl.beginQuery(this.ext.TIME_ELAPSED_EXT, q);
      this.active = q;
    }

    end() {
      if (!this.active) return;
      this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
      this.pending.push(this.active);
      this.active = null;
    }

    /** Collects finished queries (results become available in later frames). */
    poll() {
      if (!this.ext) return;
      const gl = this.gl;
      while (this.pending.length) {
        const q = this.pending[0];
        if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
        const disjoint = gl.getParameter(this.ext.GPU_DISJOINT_EXT);
        const ns = gl.getQueryParameter(q, gl.QUERY_RESULT);
        this.pending.shift();
        this.free.push(q);
        if (!disjoint && ns > 0) {
          const ms = ns / 1e6;
          this.ms = this.ms === undefined ? ms : this.ms * 0.9 + ms * 0.1;
        }
      }
    }

    /** Forget all queries (after context loss the old objects are dead). */
    reset() {
      this.free.length = 0;
      this.pending.length = 0;
      this.active = null;
      this.created = 0;
      this.ext = this.gl.getExtension('EXT_disjoint_timer_query_webgl2');
    }
  }

  RG.GL = {
    createContext,
    enableExtensions,
    numberedSource,
    dummyTexture,
    Program,
    createProgram,
    Target,
    createTarget,
    mipLevels,
    createFullscreenTriangle,
    InstancedQuad,
    createInstancedQuad,
    GpuTimer,
    FLOATS_PER_INSTANCE,
    BYTES_PER_INSTANCE,
  };
})();
