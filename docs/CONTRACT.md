# Rain on Glass: interface contract

This is the binding interface between modules. If you own a module, implement exactly what it says here.
If you need something the contract doesn't cover, add it inside your own module (for example extra
uniforms with `defaults`) and don't change other modules' interfaces.

## Goal

An **ultra-realistic rain-on-a-window** real-time effect in WebGL2 that runs in a browser by
double-clicking `index.html` (file://, **no ES modules, no build step, no network, no dependencies**).
The camera is inside a dark room at night, focused on the window glass. Outside is a rainy night city
that renders out of focus.

### What makes it look real (the target; every module serves this list)
1. **Background out of focus.** The camera is focused on the glass, so city lights become large round
   **bokeh discs**, cat's-eye shaped toward the frame corners (optical vignetting).
2. **Each drop is a tiny lens.** It shows a **sharp, inverted, minified (fisheye)** image of the scene.
   Distant point lights appear as tiny sharp sparkles inside drops. (A drop's focal length is a few mm,
   so its image forms near the glass plane and is in focus for a camera focused on the glass.)
3. **Drop edges go dark.** Steep slopes cause total internal reflection and strong refraction, which
   gives a dark rim. There's a thin bright line just inside it. The drops are on the OUTSIDE face, so
   the camera sees their curved surface only from inside the water, as a concave mirror: the room
   light's small glint sits on the side of each drop AWAY from the lamp (a glint on the lamp's side
   would put the drop on the room side of the glass). Lightning (outside) shows only through the drop,
   as the lit clouds in its lower part. Anything on the inner face (reflection, smudges) lies unbent
   over the drops.
4. **Drop shapes are irregular** because pinned contact lines don't form perfect circles. Big drops
   sag. **Sliding drops are teardrops** (fat leading edge at the bottom, tapered tail) and leave a
   **trail of tiny beads**.
5. **Motion is stick-slip.** Drops hesitate, then lurch. They prefer already-wet paths, merge on
   contact (volume is conserved, so they accelerate), and wander laterally. Small drops never move.
6. **Mist and fog.** Two layers. Outside, a light mist of micro-droplets sits on the same face as
   the drops; trails cleared by sliding drops are crisp at first and slowly re-mist with a noisy
   front, with a slightly denser rim at the edge of each trail. Inside, room-side condensation sits
   IN FRONT of the drops: it blurs and veils everything behind it, drops included. Only a finger
   clears it, and the wiped patch fogs back over from its edges.
7. **Size distribution:** many tiny droplets, fewer medium ones, a few large ones (power law).
8. **Camera:** highlights bloom, plus subtle chromatic aberration, film grain, vignette, and ACES
   tonemapping. HDR everywhere until the final pass.
9. **Night city:** wet-street reflections streak vertically, lights shimmer, traffic moves, windows
   flicker. Lightning lights up the clouds now and then.

## Files and ownership

```
index.html            UI agent      loads scripts in the order below (classic <script src>, no modules)
css/style.css         UI agent
js/params.js          integrator    PARAM_SCHEMA, PRESETS, defaultParams(), paramUniforms(), parseParam()  [DONE]
js/shaders/common.js  integrator    RG.shaders.common = { header, lib, fullscreenVert }                    [DONE]
js/shaders/scene.js   scene agent   RG.shaders.scene  = { city, image }
js/shaders/blur.js    scene agent   RG.shaders.blur   = { bokeh, down, up }
js/shaders/water.js   optics agent  RG.shaders.water  = { field, fogUpdate, stamp }
js/shaders/glass.js   optics agent  RG.shaders.glass  = { composite, inner }
js/shaders/post.js    app agent     RG.shaders.post   = { bloomPrefilter, bloomDown, bloomUp, final }
js/gl.js              app agent     RG.GL helpers
js/sim.js             sim agent     RG.Sim
js/renderer.js        app agent     RG.Renderer
js/audio.js           UI agent      RG.Audio
js/ui.js              UI agent      RG.UI
js/main.js            app agent     bootstrap, loop, input, lightning, capture hooks (window.RAIN)
```

Script load order in `index.html`: `params.js, shaders/common.js, shaders/scene.js, shaders/blur.js,
shaders/water.js, shaders/glass.js, shaders/post.js, gl.js, sim.js, renderer.js, audio.js, ui.js, main.js`.

Every file starts with `window.RG = window.RG || {};` (shader files also do `RG.shaders = RG.shaders || {};`)
and wraps private code in an IIFE. No globals other than `RG` (and `window.RAIN` from main.js).

## Shader module conventions

- A **program spec** is `{ vert?: string, frag: string, defaults?: { u_name: number | number[] } }`.
  If `vert` is missing, the renderer uses `RG.shaders.common.fullscreenVert`.
- Sources are full GLSL ES 3.00: `C.header + C.lib + body`, where `const C = RG.shaders.common;`.
  `lib` provides: `PI TAU GOLDEN_ANGLE hash11 hash12 hash13 hash21 hash22 hash32 hash42 vnoise fbm(p,oct)
  ign ignFrame rot2 luma saturate srgbToLinear linearToSrgb acesFitted`. Don't redefine these.
- Fragment output: `layout(location=0) out vec4 o_color;`. Fullscreen frags read `in vec2 v_uv;`.
- **Uniform binding is by name, generically.** Each frame the renderer builds one dictionary:
  `RG.paramUniforms(params)` + frame uniforms (below) + pass-specific uniforms. It sets every
  *active* uniform of the program whose name appears in the dictionary. For any active uniform not in
  the dictionary, it falls back to the program spec's `defaults`, and otherwise warns once. So a shader
  can add a tuning uniform as long as it lists a default in `defaults`. Types are found with
  `gl.getActiveUniform` (float, vec2/3/4, int, bool, sampler2D).
- **Frame uniforms (available to every pass):** `u_time` (s, float, sim time), `u_frame` (int),
  `u_dt` (s), `u_aspect` (= canvas width / height), `u_lightning` (0..~1.5, current flash intensity),
  `u_res` (vec2, **the current render target size in px**). Plus everything from `paramUniforms`:
  `u_contactAngle` (radians) `u_refraction u_ior u_dropLod u_specular u_rimDarkness u_fogAmount
  u_refogSpeed u_fogBrightness u_dirt u_roomReflection u_catsEye u_sceneExposure u_traffic u_exposure
  u_bloom u_grain u_vignette u_chromatic u_saturation u_bokehSamples (int)`.
- Samplers are bound to consecutive texture units in the order the renderer lists them. Shaders only
  name them.
- Use `highp` everywhere (already in `header`). Loops need constant upper bounds plus `break`. No
  `#extension`.

### Coordinate conventions (important)
- **Sim space:** `x ∈ [0, aspect]`, `y ∈ [0, 1]`, **y up** (gravity is −y). Lengths are in units of
  screen height (a radius of 0.01 is 1% of the screen height).
- **UV / glass space:** `uv = (x / aspect, y)`, origin bottom-left. All render targets cover the full
  screen, so `v_uv` lines up across every target.
- Clip from sim: `clip = vec2(x / u_aspect * 2.0 - 1.0, y * 2.0 - 1.0)`.

## Instance and stamp formats (sim → renderer → water shaders)

**Drop/droplet instance:** 8 float32 (stride 32 bytes), all in sim space:
```
[0] x  [1] y  [2] r (base radius)  [3] stretch (>=1, elongation along dir)
[4] dirX [5] dirY (unit motion direction; (0,-1) when static)  [6] seed (0..1)  [7] grow (0..1 pop-in)
```
VAO: `layout(location=0) in vec2 a_corner;` per-vertex unit quad corners in [-1,1]² (triangle strip
of 4 verts); `layout(location=1) in vec4 i_a;` = [0..3]; `layout(location=2) in vec4 i_b;` = [4..7];
divisor 1. Droplets and drops use the same program and format, drawn as two instanced draws.

**Stamp (fog clearing capsule):** 8 float32:
```
[0] x0 [1] y0 [2] x1 [3] y1  (segment endpoints, sim space)  [4] r (capsule radius)
[5] strength (0..1)  [6] kind (0 = drop trail, 1 = finger wipe)  [7] seed
```
VAO: `a_corner` loc 0 (same unit quad), `layout(location=1) in vec4 i_seg;` = [0..3],
`layout(location=2) in vec4 i_par;` = [4..7], divisor 1.

## Render passes (renderer.js owns the order, targets and GL state)

Let `W×H` = canvas size in device px (DPR capped by `params.pixelRatio`, longest side capped at 2560).
All targets are **RGBA16F** (`EXT_color_buffer_float` or `EXT_color_buffer_half_float` required;
otherwise show an error), LINEAR filtering, CLAMP_TO_EDGE unless noted.

| # | Pass | Program | Target (size) | Inputs (sampler names) | Pass uniforms | GL state |
|---|------|---------|---------------|------------------------|---------------|----------|
| 1 | Scene | `scene.city` or `scene.image` | `sceneTex` (W/2×H/2), **MIRRORED_REPEAT, LINEAR_MIPMAP_LINEAR, mipmaps regenerated on every refresh** | image mode: `u_image` (sRGB-encoded RGBA8 texture, LINEAR, mipmapped) | `u_imageAspect` (img w/h) | no blend |
| 2 | Bokeh | `blur.bokeh` | `bokehTex` (W/2×H/2), MIRRORED_REPEAT | `u_src` = sceneTex | `u_srcLod` (float, mip level to gather from, = 1.0), `u_radius` (float, disc radius in **uv-y units** = `0.032 * params.bokehSize`), `u_srcSize` (vec2 px of sceneTex level 0) | no blend |
| 3 | Fog blur | `blur.down` ×3 then `blur.up` ×2 | down: W/4, W/8, W/16; up: W/8, then `fogBlurTex` (W/4×H/4) | `u_src` | `u_srcTexel` (vec2, 1/src size px) | no blend |
| — | Glass statics bake | `glass.statics` ×4 (`u_staticSet` 0..3) | 4 × RGBA8 NEAREST at W×H | none | `u_staticSet` (int) | no blend; once per resize, before the first frame that needs them |
| 4 | Water field | `water.field` | `fieldTex` (W·waterResolution × H·…), cleared to (0,0,0,0) each frame | none | `u_fieldRes` (vec2 px), `u_pxPerUnit` (float, field px per sim unit = fieldHeightPx) | **blend ONE, ONE, FUNC_ADD**; droplets drawn, then drops |
| 5 | Fog update | `water.fogUpdate` | ping-pong `fogA/fogB` (W/2×H/2) | `u_prev` | `u_texel` (1/size) | no blend |
| 6 | Fog stamps | `water.stamp` | same fog target as pass 5 just wrote | none | `u_fogRes` (vec2 px) | **blend equation MAX** (`gl.blendEquation(gl.MAX)`, func irrelevant) |
| 7 | Composite (outer face) | `glass.composite` | `outerTex` (W×H); alpha = wet cover | `u_field`, `u_fogState`, `u_sceneSharp` (=sceneTex, mipmapped), `u_sceneBokeh`, `u_sceneFog` (=fogBlurTex), `u_staticA`/`u_staticB` (baked patterns) | `u_fieldTexel` (1/field size), `u_sceneSize` (vec2 px of sceneTex lvl0) | no blend |
| 7b | Outer blur | `blur.down` ×2 then `blur.up` | down: W/2, W/4; up: `outerBlurTex` (W/2×H/2) | `u_src` (+ `u_base` for up) | `u_srcTexel` | no blend |
| 7c | Inner face | `glass.inner` | `hdrTex` (W×H) | `u_outer` (=outerTex), `u_outerBlur`, `u_fogState`, `u_sceneSharp`, `u_sceneFog`, `u_staticC`/`u_staticD` (baked patterns) | none | no blend |
| 8 | Bloom | `post.bloomPrefilter` → `post.bloomDown`×N → `post.bloomUp`×N | W/2 … W/64 chain | `u_src` (+ `u_base` for up: the next-larger level to add onto) | `u_srcTexel` | no blend |
| 9 | Final | `post.final` | default framebuffer (W×H) | `u_hdr`, `u_bloomTex` | none | no blend |

Passes 1–3 are a pure function of sim time, lightning, the params and the image, so they only re-run at
the background refresh rate (`renderer.setBackgroundFps(n)`, 0 = every frame), and always on the frame
lightning changes, on any parameter or image input change, and after a resize. `frameInfo.fullBackground`
forces a refresh (capture mode sets it, so deterministic screenshots are unaffected). The time-based rule
only applies when the scene program in use reads `u_time` (a still image never needs a timed redraw),
and it carries a quarter-frame slack so the cadence stays regular when the interval is a whole number
of frames.

Pass 8 (bloom) is redrawn on every render that redraws passes 1–3 and otherwise on every nth render
(`renderer.setBloomInterval(n)`, 1 = every render, the default); the renders in between reuse `bloomUp[0]`,
so the bloom trails highlights that move with the rain by up to n − 1 frames and never lags the background,
lightning or a parameter change. With the background on every render the interval has no effect.

**Fog state texture** (passes 5–7c): `R = clear` of the outer mist (0 = fully misted, 1 = fully
clear), `G = wet` (water film from a recent trail, 0..1, decays), `B = edge` (optional, owner's
choice), `A = clear` of the inner condensation. Drop trails write R/G/B only; finger wipes write A
only. Initial state: all zero (fully misted). `fogUpdate` decays R, G and A over time (re-misting
with a noisy front; rate ∝ `u_refogSpeed`; G dries faster, A re-fogs ~2.5× slower than R). Stamps
write `max(current, stamp)`, so writing a higher value clears.

**Field texture** (pass 4 → 7): the optics agent picks the channel encoding (it owns both ends). The
renderer guarantees only additive blending into a zero-cleared RGBA16F target and LINEAR sampling.
The recommended encoding is in the optics brief.

**Image mode:** when the user drops an image/video, `scene.image` replaces `scene.city` in pass 1
(cover-fit to the screen, sRGB to linear, inverse-tonemap highlights so they bloom into bokeh).

## JS APIs

### RG.Sim (js/sim.js)
```js
const sim = new RG.Sim({ seed: 1 });
sim.resize(aspect, heightPx)   // sim x∈[0,aspect], y∈[0,1]; heightPx = field target height (for min-radius clamps ≥ ~1.2px)
sim.setParams(params)          // reads: rainIntensity dropSize slideThreshold slideSpeed trailAmount mistRate maxDroplets wind
sim.step(dt)                   // seconds (caller pre-multiplies timeScale, clamps ≤0.1); fixed internal substeps; deterministic per seed
sim.wipe(x0, y0, x1, y1, radius) // finger stroke segment (inner face): emits a kind=1 stamp only; drops and droplets are outside and stay
sim.reset()
sim.getDropInstances()     // → { data: Float32Array, count }               (stride 8)
sim.getDropletInstances()  // → { data: Float32Array, count, version }      (stride 8; version++ whenever changed)
sim.consumeStamps()        // → { data: Float32Array, count }  then cleared (stride 8)
sim.consumeEvents()        // → [{ type: 'impact'|'merge'|'slide', x, y, r }] then cleared
sim.stats()                // → { drops, droplets, sliding }
```
No DOM or GL access in sim.js. It must also run under plain Node (`node -e` with a `window` shim) for tests.

### RG.Renderer (js/renderer.js)
```js
const r = new RG.Renderer(canvas, { preserveDrawingBuffer })  // throws Error(msg) if WebGL2/float RT unsupported
r.resize(w, h)                      // device px; returns { width, height, aspect, fieldHeightPx }
r.setImage(source)                  // HTMLImageElement | HTMLVideoElement | ImageBitmap | HTMLCanvasElement → image mode
r.clearImage()
r.updateFog(dt, stamps, time)       // passes 5–6 only (used while pre-warming)
r.render(frameInfo)                 // frameInfo = { time, dt, frame, lightning, params,
                                    //   drops: {data,count}, droplets: {data,count,version}, stamps: {data,count} }
r.resetFog()
r.stats()                           // → { gpuMs?: number, targets: {...} }
```

### RG.UI (js/ui.js)
```js
const ui = new RG.UI({ params, schema: RG.PARAM_SCHEMA, presets: RG.PRESETS,
                       onChange(key, value) {}, onAction(name, payload) {} });
// actions: 'preset'(name) 'reset' 'flash' 'pause' 'loadImage'(File) 'clearImage' 'screenshot' 'fullscreen'
ui.update(stats)   // ~4 Hz: fps, drop counts
ui.setVisible(bool) ui.toggle()   // 'H' key toggles; UI must never cover the whole view
ui.refresh()       // re-read params into controls (after preset / URL)
```

### RG.Audio (js/audio.js)
```js
const a = new RG.Audio();
await a.start(); a.stop(); a.setVolume(v); a.setIntensity(rainIntensity01);
a.impact(x01, size01);            // tiny glass tick (rate-limited internally)
a.thunder(delaySec, strength01);  // rumble after lightning
```
Procedural WebAudio only (no files). Starts only after a user gesture.

### main.js: window.RAIN (capture/test hooks)
URL params: `seed` (int), `warm` (pre-warm seconds, default 25), `capture=1` (deterministic: fixed
dt 1/60, no autoplay, `preserveDrawingBuffer`), `preset=<name>`, `ui=0`, `fps=<n>` (frame-rate cap),
`bgfps=<n>` (background refresh rate; default: every frame), `bloomevery=<n>` (bloom interval;
default: every frame), and any schema key, e.g. `?fogAmount=0.4`.
```js
window.RAIN = { ready: false, error: null, params, sim, renderer,
  setParams(obj), advance(seconds) /* → Promise, renders frames at 1/60 */, stats(),
  setMaxFps(n) /* 0/NaN/negative removes the cap */, setSuspended(bool) /* parks the loop, last frame stays */,
  setBackgroundFps(n) /* passes 1-3 redraw at n fps; 0 = every frame */,
  setBloomInterval(n) /* pass 8 redrawn with the background, otherwise every nth render; 1 = every frame */ };
```
`main.js` also: rAF loop, resize handling, pointer drag (wipe the glass), drag-and-drop image/video,
lightning scheduler (random double-flash flicker → `u_lightning`, thunder via audio), the `H` key
for UI, and the space bar for pause. It shows a readable error overlay if init or shader compile
fails (shader errors are also logged as `console.error('[RG] ...')`).

## Tools (for self-checking)
- `node tools/shadercheck.js [file ...]`: compiles and links every program spec found under
  `RG.shaders` in headless Chrome (real GPU) and prints errors with source context. Exit code 1 on
  failure.
- `node tools/capture.js --url "index.html?seed=3" --t 4 --out out/a.png [--size 1600x900] [--seq 4 --dt 0.25]`:
  renders the full app deterministically and screenshots it. It prints console errors, and exits 1
  if any errors appear or `RAIN.error` is set.
