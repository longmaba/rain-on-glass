/* Rain on Glass — the HDR scene behind the glass (scene agent).
 *
 *   RG.shaders.scene.city   procedural, animated rainy night city (pass 1, rendered at W/2 x H/2)
 *   RG.shaders.scene.image  user image / video frame, cover-fit + inverse-tonemapped (pass 1)
 *
 * Output: linear HDR radiance * u_sceneExposure. No tonemapping (ACES runs in post.final).
 *
 * ---- City model ---------------------------------------------------------------------------------
 * A small 3D city traced analytically per pixel. There are no loops over objects; everything is
 * cell-hashed, so the cost is fixed. The camera sits behind a window HC = 26 m up (8th floor) in a
 * building at the end of a 42 m boulevard, looking down it (yawed ~6 deg to the right). It has no pitch,
 * so verticals stay vertical; the horizon sits at YH on screen (lens shift).
 *
 *   - Facades: on each side a front row of 22 m lots (random heights, some lower than the camera so
 *     their roofs show) and a taller second row behind the block. Window grids by building type
 *     (dark / homes / offices with lit floors / hotel), lit shop fronts on the ground floor, the end
 *     walls of taller lots, roofs with a few small lights. Two lots per side are cross streets.
 *   - Ground: wet asphalt with lane markings and zebra crossings, a median, wet sidewalks, puddles.
 *     It mirrors the facades and sky (glossy, smeared vertically) and shows every light source as a
 *     vertical streak that shimmers with rain ripples.
 *   - Lights: street lamps (sodium left, LED median, mixed right), 6 lanes of traffic (headlights
 *     approaching on the left, taillights receding on the right, trucks, braking), signals cycling
 *     green / amber / red, pedestrian signals, 3 neon blade signs and a rooftop sign.
 *   - Skyline: three frontal silhouette layers (0.5, 1.15, 2.5 km) with windows, setbacks, floodlit
 *     crowns, antennas with red aviation lights, increasingly hazy.
 *   - Sky: overcast deck lit from below by the city (sodium/LED glow), drifting fbm clouds, lightning.
 *   - Rain: halos around every source, light cones under lamps, falling streaks lit by them.
 *
 * ---- Energy rule (bokeh calibration) -------------------------------------------------------------
 * Point sources are normalised gaussians whose integral is B * PI * RB^2 (RB = 0.032, the contract
 * bokeh radius in uv-y). After the bokeh pass (a normalised disc of radius RB) each source becomes a
 * disc of luminance ~B whatever its pixel size or the render resolution, while its own peak stays
 * very bright (tens to hundreds), so it still reads as a sharp sparkle inside drops.
 */
window.RG = window.RG || {};
RG.shaders = RG.shaders || {};

(function () {
  'use strict';
  const C = RG.shaders.common;

  const city = C.header + C.lib + `
uniform float u_time;
uniform float u_aspect;
uniform float u_lightning;
uniform float u_sceneExposure;
uniform float u_traffic;
uniform vec2  u_res;
uniform int   u_frame;   // only used to stop FXC from unrolling loops (ZERO is always 0)
#define ZERO min(u_frame, 0)

in vec2 v_uv;
layout(location = 0) out vec4 o_color;

// ============================================================================ world layout (metres)
// World: x right, y up (0 = street), z along the boulevard; the camera is at (0, HC, 0).
const float HC     = 26.0;        // camera height above the street
const float FOC    = 1.7;         // focal length in screen-height units (~33 deg vertical FOV)
const float YH     = 0.47;        // horizon height on screen (uv-y)
const float VPF    = 0.40;        // vanishing point at 40% of the screen width (sets the camera yaw)
const float XWL    = -20.0;       // left front-row facade plane
const float XWR    = 22.0;        // right front-row facade plane
const float BLOCK  = 38.0;        // block depth behind a facade
const float ROW2   = 52.0;        // second-row facades: block + 14 m back street behind the front row
const float KERBL  = -11.0;       // road edges
const float KERBR  = 13.0;
const float MEDL   = -0.5;        // raised median
const float MEDR   = 2.5;
const float LOT    = 22.0;        // building frontage along the boulevard
const float CROSS1 = 6.0;         // lot indices that are cross streets (both sides, both rows)
const float CROSS2 = 13.0;
const float ZEND   = 466.0;       // the boulevard ends at a T-junction ...
const float ZF1    = 500.0;       // ... facing the first skyline layer
const float ZF2    = 1150.0;
const float ZF3    = 2500.0;
const float ZHAZE  = 1400.0;      // haze length for surfaces (they also gain in-scattered glow)
const float ZEXT   = 600.0;       // extinction length for street-level emitters in heavy rain
const float RB     = 0.032;       // reference bokeh radius (energy calibration, see header)
const float LAMP_Y = 10.0;        // street lamp head height
const float LAMP_SP = 36.0;       // lamp spacing

// ============================================================================ per-pixel state
float g_t;        // time (s)
float g_px;       // one render-target pixel in screen units
float g_lit;      // lightning flash intensity
vec3  g_glow;     // in-scattered light near sources (lights the falling rain)
float g_refl;     // ground: specular reflectance at this pixel (for streaks)
float g_shim;     // ground: ripple shimmer (mean ~1)
float g_wob;      // ground: ripple wobble of streaks (screen units)
float g_tail;     // ground: streak tail length toward the viewer (screen units)
float CYAW, SYAW; // camera yaw (turned slightly toward the right side; ~6 deg at 16:9)

// ============================================================================ camera
vec3 toCam(vec3 q) { return vec3(q.x * CYAW - q.z * SYAW, q.y, q.x * SYAW + q.z * CYAW); }
// Screen position (screen units from the principal point) and camera depth of world point W, for
// a camera at height hc (hc = -HC: the mirror camera that sees the reflection in the wet street).
// (CYAW / SYAW are set once per pixel in main() from the aspect ratio.)
vec3 proj(vec3 W, float hc) {
  vec3 c = toCam(vec3(W.x, W.y - hc, W.z));
  float zc = max(c.z, 0.05);
  return vec3(FOC * c.xy / zc, zc);
}
// Camera depth of the point at world depth z along a ray with world slopes rd = (dx/dz, dy/dz).
float camDepth(vec2 rd, float z) { return z * (rd.x * SYAW + CYAW); }

// ============================================================================ emitters
// Normalised elliptical gaussian: integral = B * PI * RB^2 -> bokeh disc of luminance ~B.
// d: pixel - centre (screen units), r: 1-sigma radii (clamped to 0.75 px). A wider halo (scattering
// in rain) carries the fraction hf of the energy, with radius hr.
vec3 emitter(vec2 d, vec2 r, vec3 col, float B, float hf, float hr) {
  if (B <= 0.0) return vec3(0.0);
  vec2 sg = max(r, vec2(0.75 * g_px));
  vec2 q = d / sg;
  float e2 = dot(q, q);
  float core = e2 < 40.0 ? exp(-0.5 * e2) / (sg.x * sg.y) : 0.0;
  float hs = max(hr, 2.5 * g_px);
  float he = dot(d, d) / (hs * hs);
  float halo = he < 40.0 ? exp(-0.5 * he) / (hs * hs) : 0.0;
  float E = 0.5 * RB * RB * B;
  vec3 h = col * (E * hf * halo);
  g_glow += h;
  return col * (E * (1.0 - hf) * core) + h;
}

// Soft knee: keeps the physical 1/z^2 ratio for distant sources and limits the nearest discs to ~K.
// Headlights and street lamps use K = 16: real highlight headroom (100-300x a lit window), so the
// nearest discs clip to white with a coloured edge and bloom (post threshold 2.0). Signals, neon and
// windows have fixed brightnesses (no knee).
float softB(float B, float K) { return K * (1.0 - exp(-B / K)); }

// Point light at world W (physical 1-sigma radius Rm, halo radius hRm), seen by the camera at hc.
vec3 pointLight(vec2 P, vec3 W, float hc, vec2 Rm, vec3 col, float B, float hf, float hRm) {
  vec3 pr = proj(W, hc);
  float k = FOC / pr.z;
  return emitter(P - pr.xy, Rm * k, col, B, hf, max(hRm * k, 3.0 * g_px));
}

// Glossy reflection of an emitter in the wet street: a vertical streak hanging below the mirror image.
// Screen units: P pixel, xL emitter x, yb its ground contact point, yr its mirror image.
// sx: half-width sigma. Integral = B * refl * PI * RB^2.
vec3 streak(vec2 P, float xL, float yb, float yr, float sx, vec3 col, float B) {
  float above = yb - P.y;
  if (above <= 0.0 || B <= 0.0) return vec3(0.0);
  float vx = (P.x - xL - g_wob) / sx;
  float hx = vx * vx;
  if (hx > 25.0) return vec3(0.0);
  float span = max(yb - yr, g_px);
  float upL = 0.45 * span + 0.5 * g_px;           // between the mirror image and the contact point
  float dnL = g_tail + 0.6 * span;                // long tail toward the viewer
  float dv = P.y - yr;
  float v = dv > 0.0 ? exp(-dv / upL) : exp(dv / dnL);
  float fade = smoothstep(0.0, 1.5 * g_px + 0.25 * span, above);
  float norm = 1.0 / (2.5066 * sx * (upL + dnL));
  return col * (B * g_refl * g_shim * PI * RB * RB * norm * exp(-0.5 * hx) * v * fade);
}
// Streak of the light at world W (physical half-width sxm).
vec3 reflLight(vec2 P, vec3 W, float sxm, vec3 col, float B) {
  vec3 c = toCam(vec3(W.x, 0.0, W.z));
  float k = FOC / max(c.z, 0.05);
  return streak(P, c.x * k, -HC * k, -(HC + W.y) * k, max(sxm * k, 0.9 * g_px), col, B);
}

// ============================================================================ sky
// City glow scattered by the low cloud deck and the rain: an LED-era mix (~3800-4000 K) gives a
// pinkish grey-brown at the horizon, near-black overhead. dy = ray slope above the horizon.
vec3 skyGlow(float dy) {
  float h = max(dy, 0.0);
  vec3 c = mix(vec3(1.0, 0.64, 0.50), vec3(0.55, 0.52, 0.56), saturate(h * 3.0));   // LED-era: pinkish grey-brown
  return c * (0.075 * exp(-h * 7.0) + 0.016 * exp(-h * 2.2) + 0.0020)
       + vec3(0.55, 0.62, 1.0) * (0.20 * g_lit);
}

vec3 sky(vec2 rd, vec2 P, int oct) {
  float h = max(rd.y, 0.0);
  // overcast deck ~700 m up: perspective-correct coordinates, slow wind drift
  float tc = 680.0 / max(h, 0.012);
  vec2 cq = vec2(rd.x * tc, tc) * 0.0012 + vec2(g_t * 0.011, g_t * 0.004);
  float d = fbm(cq, oct);
  float far = exp(-tc * 0.00011);                 // clouds dissolve into the haze toward the horizon
  float dens = smoothstep(0.30, 0.78, d);
  vec3 col = skyGlow(rd.y) * mix(1.0, 0.42 + 1.3 * dens, far);
  if (g_lit > 0.0005) {
    // flash behind the clouds, strongest up-left; the lit patch jumps between return strokes
    float st = floor(g_t * 13.0);
    vec2 c = vec2(-0.50, 0.38) + (hash22(vec2(st, 7.0)) - 0.5) * vec2(0.18, 0.08);
    vec2 q = P - c;
    float r2 = dot(q, q);
    float region = 0.45 + 0.9 * exp(-r2 / 0.10) + 0.3 * exp(-r2 / 0.9);   // the whole deck lights up
    float tex = 0.2 + 1.8 * dens * dens * far + 0.35 * (1.0 - far);
    col += vec3(0.62, 0.68, 1.0) * (g_lit * region * tex * 0.9);
  }
  return col;
}

// ============================================================================ windows
// Light colours, white-balanced around ~3800 K like a night photo.
vec3 tintWindow(float h) {
  vec3 c = vec3(1.0, 0.52, 0.21);                     // 2700 K tungsten
  c = mix(c, vec3(1.0, 0.63, 0.33), step(0.40, h));   // 3000 K warm white
  c = mix(c, vec3(1.0, 0.80, 0.60), step(0.66, h));   // 4000 K neutral
  c = mix(c, vec3(0.84, 0.90, 1.0), step(0.78, h));   // 5000-6500 K cool (LED / office)
  return c;
}

// Window grid on a facade. q: facade coords (m) (along, up); fw: pixel footprint (m) in q.
// sty: building style hashes; bid: building id; kind: 0 dark, 1 homes, 2 offices, 3 hotel;
// det: allow interior detail. Returns (premultiplied radiance, glass coverage).
vec4 windowGrid(vec2 q, vec2 fw, vec4 sty, float bid, float kind, float det) {
  bool office = kind > 1.5 && kind < 2.5;
  vec2 cs = vec2(2.2 + 1.8 * sty.x, 3.2 + 0.5 * sty.y);       // bay width, storey height
  vec2 ws = vec2(0.40 + 0.38 * sty.z, 0.46 + 0.26 * sty.w);   // window size (fraction of the bay)
  if (office) { cs.x = 1.5 + 0.5 * sty.x; ws = vec2(0.84, 0.6); }   // ribbon glazing
  vec2 g = q / cs;
  vec2 ci = floor(g);
  vec2 f = g - ci;
  vec2 fwc = max(fw / cs, vec2(1e-4));
  vec2 lo = vec2(0.5 - 0.5 * ws.x, 0.56 - 0.5 * ws.y);
  vec2 hi = lo + ws;
  vec2 ax = smoothstep(lo - fwc, lo + fwc, f) - smoothstep(hi - fwc, hi + fwc, f);
  float m = saturate(ax.x) * saturate(ax.y);

  float bh = hash12(vec2(bid, 3.3));
  float lit = kind < 0.5 ? 0.035 : (kind < 1.5 ? 0.10 + 0.26 * bh : (kind < 2.5 ? 0.15 + 0.35 * bh : 0.45));
  float cool = kind < 1.5 ? 0.12 : (kind < 2.5 ? 0.88 : 0.45);
  vec4 h = hash42(ci * vec2(1.0, 1.37) + bid * 7.31);
  vec4 h2 = hash42(ci.yx * vec2(1.13, 0.97) + bid * 3.77 + 11.0);
  // occupancy: offices light whole floors (cleaners, late shifts); homes window by window
  float on;
  float avgOn;
  if (office) {
    float fl = hash12(vec2(ci.y * 1.7, bid * 0.31 + 5.0));
    on = step(h.x, fl < lit ? 0.92 : 0.02);
    avgOn = lit * 0.92 + (1.0 - lit) * 0.02;
  } else {
    on = step(h.x, lit);
    avgOn = lit;
  }
  // ~7% of the windows switch on/off over time (people coming home, going to bed)
  if (h.y > 0.93) {
    float per = 20.0 + 70.0 * h.z;
    float ep = floor(g_t / per + h.w * 13.0);
    on = step(0.5, hash12(ci + ep * 7.31 + bid));
  }
  vec3 tint = tintWindow(mix(h.z * 0.78, 0.55 + 0.45 * h.z, cool));
  float I = 0.35 + 1.1 * h.w + 5.5 * pow(h.w, 14.0);          // interior brightness, rare hot ones
  if (office) I = 0.55 + 0.6 * h.w;
  if (h2.x > 0.95 && !office) {                                 // TV flicker
    tint = vec3(0.36, 0.55, 1.0);
    I = 0.25 + 1.2 * vnoise(vec2(g_t * 5.0 + h.w * 40.0, h2.y * 9.0)) * vnoise(vec2(g_t * 13.0, h.z * 7.0));
  }

  // interior detail only when the window covers several pixels
  vec2 w = (f - lo) / ws;
  float dk = saturate(1.6 - max(fwc.x, fwc.y) * 9.0) * det;
  float inner = 1.0;
  if (dk > 0.0) {
    float v = 0.68 + 0.55 * w.y;                                // ceiling light falls off downward
    float ct = h2.z;
    if (office) {
      v = 0.8 + 0.4 * smoothstep(0.75, 0.95, w.y);              // luminaire row near the ceiling
      v *= 0.6 + 0.4 * step(0.35, h2.w) * smoothstep(0.1, 0.4, w.y);   // desks / partitions
    } else if (ct < 0.30) {                                     // side curtains, warm translucent
      float cl = 0.10 + 0.28 * h2.w, cr = 0.08 + 0.30 * fract(h2.w * 7.13);
      float cur = max(1.0 - step(cl, w.x), step(1.0 - cr, w.x));
      float folds = 0.7 + 0.3 * sin(w.x * 55.0 + h2.y * 6.0);
      v = mix(v, 0.32 * folds, cur);
    } else if (ct < 0.50) {                                     // venetian blinds
      v *= 0.42 + 0.5 * smoothstep(0.25, 0.75, fract(w.y * 13.0));
    } else if (ct < 0.64) {                                     // sheer curtain
      v *= 0.5;
    }
    if (!office) v *= mix(1.0, 0.45 + 0.55 * smoothstep(0.02, 0.32, w.y), step(0.45, h2.y));   // furniture
    v *= 1.0 - 0.85 * (1.0 - step(0.025, abs(w.x - 0.5))) * step(0.45, sty.x);                // mullion
    inner = mix(1.0, v, dk);
  }
  vec3 dark = vec3(0.0075, 0.0072, 0.0074) * (0.5 + h.w);      // unlit glass mirrors the city glow
  vec3 c = mix(dark, tint * (I * inner), on);
  // far LOD: average radiance of the grid
  vec3 avgLit = tintWindow(mix(0.32, 0.72, cool)) * (office ? 0.85 : 0.95);
  vec3 avg = mix(dark, avgLit, avgOn) * (ws.x * ws.y);
  float lod = smoothstep(0.20, 0.55, max(fwc.x, fwc.y));
  return vec4(mix(c * m, avg, lod), mix(m, ws.x * ws.y, lod));
}

// ============================================================================ skyline layers
// Roof height of building cell c of a skyline layer (shared by skyline() and the rooftop sign).
float skylineRoof(float c, float lid, float hmin, float hspan, float towerP) {
  vec4 h = hash42(vec2(c * 1.31 + lid * 17.0, lid));
  vec4 h2 = hash42(vec2(c * 0.73 + 5.0, lid * 3.1 + 1.0));
  float tower = step(h.w, towerP);
  float H = hmin + hspan * mix(h.x * h.x, 1.1 + 1.3 * h2.x, tower);
  return floor(H / 3.6) * 3.6 + 1.2;
}

// Frontal silhouette layer at depth zl. Returns (premultiplied, hazed radiance, coverage); aviation
// lights are added to 'lights'. P: pixel screen position for this camera, hc: camera height.
vec4 skyline(vec2 rd, vec2 P, float hc, float zl, float cw, float hmin, float hspan, float towerP,
             float lid, inout vec3 lights) {
  float X = rd.x * zl;
  float Y = hc + rd.y * zl;
  float fp = camDepth(rd, zl) * g_px / FOC;       // metres per pixel at this depth
  float c = floor(X / cw);
  float u = X - c * cw;
  vec4 h = hash42(vec2(c * 1.31 + lid * 17.0, lid));
  vec4 h2 = hash42(vec2(c * 0.73 + 5.0, lid * 3.1 + 1.0));
  float l = cw * (0.03 + 0.24 * h.y * step(0.45, h.y));
  float r = cw * (0.97 - 0.24 * h.z * step(0.55, h.z));
  float tower = step(h.w, towerP);
  float H = skylineRoof(c, lid, hmin, hspan, towerP);
  float mid = 0.5 * (l + r);
  float hw = 0.5 * (r - l);
  float crownW = hw * mix(0.42, 0.8, h2.y);
  float crownH = h2.z < 0.5 ? 0.0 : mix(4.0, 0.2 * H, h2.w);
  float antH = (tower > 0.5 || h2.z > 0.86) ? 0.1 * H + 9.0 : 0.0;
  float top = H + crownH;

  float aMain = saturate(min(min(u - l, r - u), H - Y) / fp + 0.5);
  float aCrown = crownH > 0.0 ? saturate(min(crownW - abs(u - mid), top - Y) / fp + 0.5) : 0.0;
  float aAnt = 0.0;
  if (antH > 0.0) {
    float aw = 0.4;
    aAnt = saturate((aw - abs(u - mid)) / fp + 0.5) * min(1.0, 2.0 * aw / fp)
         * saturate((top + antH - Y) / fp + 0.5);
  }
  float body = max(aMain, aCrown);
  float a = max(body, aAnt);
  float T = exp(-zl / ZHAZE);

  vec3 col = vec3(0.0);
  if (a > 0.0) {
    vec3 wall = vec3(0.0045, 0.0042, 0.0040) + vec3(0.12, 0.13, 0.18) * g_lit;
    col = wall * a;
    if (body > 0.0) {
      vec4 sty = hash42(vec2(c * 2.17 + lid * 5.0, 9.0 + lid));
      float kind = sty.w < 0.15 ? 0.0 : (sty.w < 0.6 - 0.25 * tower ? 1.0 : (sty.w < 0.92 ? 2.0 : 3.0));
      vec4 wg = windowGrid(vec2(u - l, Y), vec2(fp), sty, c + lid * 131.0, kind, 0.0);
      col = (wall * (1.0 - wg.a) + wg.rgb) * body + wall * max(a - body, 0.0);
      // floodlit crowns on some towers
      if (tower > 0.5 && h2.y > 0.5 && Y > H - 6.0) {
        vec3 fl = mix(vec3(0.85, 0.92, 1.0), vec3(1.0, 0.75, 0.45), step(0.75, h2.y));
        col += fl * (0.9 * aCrown * smoothstep(top, H - 6.0, Y));
      }
    }
    // in-scattered haze (rain veil): distant layers fade into the city glow
    col = col * T + skyGlow(rd.y) * ((1.0 - T) * a);
  }
  // red aviation obstruction light at the highest point (flashing or steady)
  if (antH > 0.0 || tower > 0.5) {
    float ph = fract(g_t * 0.6 + h.x * 7.0);
    float blink = h2.w < 0.35 ? 0.7 : smoothstep(0.0, 0.04, ph) * (1.0 - smoothstep(0.30, 0.42, ph));
    lights += T * pointLight(P, vec3(c * cw + mid, top + antH, zl), hc, vec2(0.6), vec3(1.0, 0.05, 0.025),
                             0.75 * blink, 0.3, 0.0);
  }
  return vec4(col, a);
}

// Everything that is not the boulevard and its blocks: skyline layers in front of the sky.
vec3 background(vec2 rd, vec2 P, float hc, int oct, float layers) {
  vec3 acc = vec3(0.0);
  float T = 1.0;
  vec3 lt = vec3(0.0);
  vec4 l1 = skyline(rd, P, hc, ZF1, 19.0, 9.0, 34.0, 0.06, 1.0, lt);
  acc += l1.rgb + lt;
  T *= 1.0 - l1.a;
  if (T > 0.003 && layers > 1.5) {
    lt = vec3(0.0);
    vec4 l2 = skyline(rd, P, hc, ZF2, 34.0, 22.0, 80.0, 0.20, 2.0, lt);
    acc += T * (l2.rgb + lt);
    T *= 1.0 - l2.a;
  }
  if (T > 0.003 && layers > 2.5) {
    lt = vec3(0.0);
    vec4 l3 = skyline(rd, P, hc, ZF3, 55.0, 35.0, 150.0, 0.26, 3.0, lt);
    acc += T * (l3.rgb + lt);
    T *= 1.0 - l3.a;
  }
  if (T > 0.003) acc += T * sky(rd, P, oct);
  return acc;
}

// ============================================================================ blocks along the boulevard
// side: 0 left / 1 right; row: 0 boulevard frontage, 1 second row. x = roof height (0 = cross street),
// y/z/w = style hashes.
vec4 lotInfo(float side, float row, float k) {
  if (k == CROSS1 || k == CROSS2) return vec4(0.0);
  vec4 h = hash42(vec2(k * 1.37 + 3.1 + row * 57.0, side * 7.7 + 11.0 + row * 3.3));
  float H = row < 0.5 ? 13.0 + 36.0 * h.x * h.x + step(0.86, h.y) * 48.0 * h.w
                      : HC + 9.0 + 50.0 * h.x * h.x + step(0.78, h.y) * 70.0 * h.w;
  H = floor((H - 4.4) / 3.4) * 3.4 + 4.4 + 1.1;   // shop floor + storeys + parapet
  return vec4(H, h.y, h.z, h.w);
}

// One row of facades on one side: plane |x| = xa, lots along z. Returns 0 miss, 1 front facade
// (fq = (z, height)), 2 end wall of a taller lot seen over a lower one or across a cross street
// (fq = (depth into the block, height)), 3 roof of a lot lower than the camera (fq = (z, depth)).
int traceRow(vec2 rd, float hc, float xa, float side, float row, out float zHit, out vec2 fq, out vec4 lot) {
  zHit = 0.0; fq = vec2(0.0); lot = vec4(0.0);
  float ax = abs(rd.x);
  if (ax < 1e-5) return 0;
  float zw = xa / ax;
  if (zw > ZEND) return 0;
  float Yw = hc + rd.y * zw;
  if (Yw < 0.0) return 0;                          // the street is hit first
  float k = floor(zw / LOT);
  lot = lotInfo(side, row, k);
  if (Yw < lot.x) { zHit = zw; fq = vec2(zw, Yw); return 1; }
  for (int j = 0; j < 6 + ZERO; j++) {
    // above lot k: a descending ray may land on its roof
    if (rd.y < 0.0 && lot.x > 0.0) {
      float zr = (hc - lot.x) / -rd.y;
      if (zr < (k + 1.0) * LOT) {
        float dep = ax * zr - xa;
        if (dep < BLOCK) { zHit = zr; fq = vec2(zr, dep); return 3; }
        return 0;                                  // passed over the back of the block
      }
    }
    k += 1.0;
    float zj = k * LOT;
    if (zj > ZEND) return 0;
    float Y = hc + rd.y * zj;
    if (Y < 0.0) return 0;                         // came down into a cross street
    float dep = ax * zj - xa;
    if (dep > BLOCK) return 0;
    lot = lotInfo(side, row, k);
    if (Y < lot.x) { zHit = zj; fq = vec2(dep, Y); return 2; }
  }
  return 0;
}

// Both rows on the side the ray is heading to.
int traceCity(vec2 rd, float hc, out float zHit, out vec2 fq, out vec4 lot, out float side, out float row, out float xa) {
  side = rd.x > 0.0 ? 1.0 : 0.0;
  float x1 = side > 0.5 ? XWR : -XWL;
  row = 0.0;
  xa = x1;
  int t = traceRow(rd, hc, x1, side, 0.0, zHit, fq, lot);
  if (t > 0) return t;
  row = 1.0;
  xa = x1 + ROW2;
  return traceRow(rd, hc, xa, side, 1.0, zHit, fq, lot);
}

// ============================================================================ street lamps
// Rows: 0 left kerb (mostly sodium), 1/2 the two heads of the median poles (LED), 3 right kerb (mixed).
float lampX(float row) { return row < 0.5 ? -10.0 : (row < 1.5 ? -0.3 : (row < 2.5 ? 2.3 : 12.0)); }
float lampOff(float row) { return row < 0.5 ? 6.0 : (row < 2.5 ? 24.0 : 15.0); }
// Colour and brightness (0 = dead) of lamp i on a row.
vec4 lampInfo(float row, float i) {
  float pole = row > 1.5 && row < 2.5 ? 1.0 : row;  // both median heads share a pole
  vec4 h = hash42(vec2(i * 3.17 + 1.0, pole * 11.3 + 5.0));
  float led = row < 0.5 ? step(0.9, h.x) : (row < 2.5 ? step(0.08, h.x) : step(0.5, h.x));
  vec3 c = mix(vec3(1.0, 0.47, 0.11), vec3(0.88, 0.93, 1.0), led);
  float b = 0.8 + 0.4 * h.y;
  if (h.z < 0.04) b = 0.0;                                                          // burnt out
  else if (h.z < 0.075) b *= smoothstep(0.38, 0.62, vnoise(vec2(g_t * 2.3, i * 3.0 + pole)));  // failing
  return vec4(c, b);
}
float lampB(float z) { return softB(2.0 * (90.0 / z) * (90.0 / z), 16.0) * exp(-z / ZEXT); }

// Illuminance on a facade point: city glow, lightning, and the kerb lamps of that side.
vec3 wallIllum(float side, float row, float Xp, float zf, float Y) {
  vec3 E = vec3(0.12, 0.095, 0.08) + vec3(1.6, 1.8, 2.4) * g_lit;       // blue-violet flash fill
  if (row > 0.5) return E + vec3(1.0, 0.6, 0.3) * (0.5 * exp(-Y / 7.0));   // back-street lamps
  float lr = side > 0.5 ? 3.0 : 0.0;
  float Xl = lampX(lr), off = lampOff(lr);
  float i0 = floor((zf - off) / LAMP_SP + 0.5);
  for (int k = -1; k <= 1 + ZERO; k++) {
    float i = i0 + float(k);
    vec4 li = lampInfo(lr, i);
    vec3 d = vec3(Xp - Xl, Y - LAMP_Y, zf - (off + i * LAMP_SP));
    float d2 = dot(d, d) + 1.0;
    float up = Y > LAMP_Y ? exp(-(Y - LAMP_Y) * 0.22) : 1.0;   // cobra heads throw light downward
    E += li.rgb * (li.w * 70.0 * up * abs(d.x) / (d2 * sqrt(d2)));
  }
  return E;
}

// ============================================================================ facades
// Shop radiance of a lot (0 when closed); used for the shop front and its spill onto the sidewalk.
vec3 shopTint(vec4 lot, float side, out float lum) {
  vec4 sh = hash42(vec2(lot.z * 53.1 + side, lot.y * 17.9));
  lum = lot.x > 0.0 ? step(0.25, sh.x) * (0.9 + 2.2 * sh.z) : 0.0;
  vec3 t = vec3(1.0, 0.68, 0.40);
  t = mix(t, vec3(1.0, 0.86, 0.70), step(0.45, sh.y));
  t = mix(t, vec3(0.82, 0.92, 1.0), step(0.78, sh.y));
  t = mix(t, vec3(1.0, 0.42, 0.62), step(0.93, sh.y));
  return t;
}

vec3 shopfront(vec2 q, vec2 fw, vec4 lot, float side, vec3 wall) {
  float u = q.x, Y = q.y;
  float lum;
  vec3 tint = shopTint(lot, side, lum);
  vec4 sh = hash42(vec2(lot.w * 71.3 + side, lot.z * 9.1));
  // display glass 0.45 .. 3.3 m with mullions
  float per = 2.2 + 1.3 * sh.x;
  float mu = abs(fract(u / per) - 0.5) * per;                    // distance to the mullion (m)
  float mull = saturate((0.5 * per - mu - 0.07) / max(fw.x, 1e-3) + 0.5);
  mull = mix(mull, 1.0 - 0.14 / per, saturate(fw.x / per * 2.0 - 0.5));
  float gy = smoothstep(0.45 - fw.y, 0.45 + fw.y, Y) * (1.0 - smoothstep(3.3 - fw.y, 3.3 + fw.y, Y));
  float glass = gy * mull;
  float shelves = 0.65 + 0.5 * vnoise(vec2(u * 1.7 + sh.y * 20.0, Y * 2.3));
  vec3 inside = tint * lum * (0.75 + 0.3 * (Y - 0.45) / 2.85) * shelves;
  vec3 closed = vec3(0.006, 0.006, 0.007) + vec3(0.25, 1.0, 0.4) * 0.15 * step(0.92, sh.w); // exit sign
  vec3 col = mix(wall, lum > 0.0 ? inside : closed, glass);
  // fascia sign band 3.45 .. 4.25 m: some backlit
  float band = smoothstep(3.45 - fw.y, 3.45 + fw.y, Y) * (1.0 - smoothstep(4.25 - fw.y, 4.25 + fw.y, Y));
  if (sh.z > 0.45 && lum > 0.0) {
    vec3 sc = sh.w < 0.3 ? vec3(1.0, 0.95, 0.9) : (sh.w < 0.55 ? vec3(1.0, 0.15, 0.08) : (sh.w < 0.8 ? vec3(1.0, 0.7, 0.15) : vec3(0.2, 0.55, 1.0)));
    float letters = 0.35 + 0.65 * step(0.45, vnoise(vec2(u * 2.6 + sh.x * 30.0, Y * 7.0)));
    letters = mix(letters, 0.6, saturate(fw.x * 1.5));
    col = mix(col, sc * (1.3 * letters), band);
  }
  // awning (dark canopy) on some shops
  if (sh.y > 0.7) col *= 1.0 - 0.8 * smoothstep(3.25 - fw.y, 3.25 + fw.y, Y) * (1.0 - smoothstep(3.75 - fw.y, 3.75 + fw.y, Y));
  return col;
}

// Facade / end wall shading. q, fw: facade coords and pixel footprint (m); zf: world depth;
// P, hc: pixel position / camera height (for the small exterior lamps).
vec3 facade(vec2 q, vec2 fw, vec4 lot, float side, float row, float endWall, float zf, float xa, vec2 P, float hc) {
  vec4 sty = hash42(vec2(lot.y * 91.7 + side * 3.0 + row * 5.0, lot.z * 37.3));
  float bid = floor(lot.y * 997.0) + side * 1000.0 + row * 2000.0;
  float kind = sty.w < 0.16 ? 0.0 : (sty.w < 0.66 ? 1.0 : (sty.w < 0.9 ? 2.0 : 3.0));
  vec3 alb = mix(vec3(0.16, 0.14, 0.12), vec3(0.11, 0.115, 0.125), sty.x) * (0.5 + 0.9 * sty.y);
  float sg = side > 0.5 ? 1.0 : -1.0;
  float Xp = sg * (endWall > 0.5 ? xa + q.x : xa);
  vec3 wall = alb * wallIllum(side, row, Xp, zf, q.y) / PI;
  // floor slabs / cornices give the wall a faint horizontal rhythm
  float slab = smoothstep(0.82, 0.96, fract((q.y - 4.4) / (3.2 + 0.5 * sty.y)));
  wall *= 1.0 + 0.35 * slab * saturate(1.0 - fw.y);
  if (endWall < 0.5 && q.y < 4.4) return shopfront(q, fw, lot, side + row * 2.0, wall);
  if (endWall > 0.5) kind = step(0.4, sty.z) * min(kind, 1.0);   // firewalls: blank or a few windows
  vec2 qq = vec2(q.x, q.y - 4.4 * (1.0 - endWall));
  vec4 wg = windowGrid(qq, fw, sty, bid, kind, 1.0);
  float roofMask = 1.0 - smoothstep(lot.x - 2.0, lot.x - 1.2, q.y); // no windows in the parapet
  vec3 col = wall * (1.0 - wg.a * roofMask) + wg.rgb * roofMask;
  // LED video billboard on some firewalls exposed above a lower neighbour (front row, facing us):
  // a big soft colour source in the bokeh that changes every few seconds (ad slides, crossfades).
  // Only the first xa * LOT / (z - LOT) metres of such a firewall are visible past the lower
  // neighbour's facade, so the panel is a portrait screen at the street corner.
  if (endWall > 0.5 && row < 0.5) {
    float k = floor(zf / LOT + 0.5);
    float Hp = max(lotInfo(side, row, k - 1.0).x, 6.0);
    if (k > 2.5 && lot.x - Hp > 10.0 && hash11(k * 3.7 + side * 11.0) < 0.55) {
      float vis = xa * LOT / max(zf - LOT, 1.0);
      vec2 b0 = vec2(0.6, Hp + 2.0);
      vec2 b1 = vec2(0.6 + min(0.8 * vis, 9.0), min(lot.x - 2.5, Hp + 13.0));
      vec2 inB = smoothstep(b0 - fw, b0 + fw, q) * (1.0 - smoothstep(b1 - fw, b1 + fw, q));
      float cov = inB.x * inB.y;
      if (cov > 0.0) {
        vec2 bq = (q - b0) / max(b1 - b0, vec2(1.0));          // 0..1 across the screen
        float ts = g_t / 7.0 + hash11(k + 0.5) * 9.0;
        float sl = floor(ts);
        float xf = smoothstep(0.88, 1.0, fract(ts));          // crossfade into the next slide
        float asp = (b1.y - b0.y) / max(b1.x - b0.x, 1.0);    // panel height / width
        float txtOK = 1.0 - saturate(fw.y * 2.0);             // text lines vanish when sub-pixel
        // an ad slide: dark tinted ground, a saturated hero shape up top, bright text lines below
        vec3 slide[2];
        for (int n = 0; n < 2 + ZERO; n++) {
          vec4 hs = hash42(vec2(sl + float(n), k * 1.3));
          vec3 hue = 0.5 + 0.5 * cos(TAU * (hs.x + vec3(0.0, 0.33, 0.67)));
          hue = hue * hue * hue / max(max(hue.r, max(hue.g, hue.b)), 1e-3);   // saturate, keep peak 1
          vec2 hp = vec2(0.5 + 0.15 * (hs.y - 0.5), mix(0.62, 0.72, hs.z));
          float hero = 1.0 - smoothstep(0.30, 0.38, length((bq - hp) * vec2(1.0, asp)));
          float line = floor(bq.y * 9.0);
          float txt = step(0.1, bq.x) * step(bq.x, 0.9 - 0.3 * hash11(line + hs.w * 10.0)) * step(0.1, bq.y)
                    * step(bq.y, 0.4) * step(0.5, fract(bq.y * 9.0));
          slide[n] = hue * (0.05 + 2.4 * hero) + vec3(1.5) * (txt * txtOK) + hue * (0.35 * txt * (1.0 - txtOK));
        }
        vec3 scr = mix(slide[0], slide[1], xf);
        col = mix(col, scr, cov);
      }
    }
  }
  // small exterior lamps (balconies, galleries, stair landings): a few per facade
  if (endWall < 0.5) {
    vec2 fc = vec2(2.7, 3.4);
    vec2 cid = floor(vec2(q.x, q.y - 4.4) / fc);
    vec4 hf = hash42(cid + bid * 1.93 + 4.0);
    if (hf.x < 0.03 && cid.y * fc.y + 4.4 < lot.x - 3.0) {
      vec2 lp = (cid + vec2(0.2 + 0.6 * hf.y, 0.8)) * fc + vec2(0.0, 4.4);
      vec3 lc = hf.z < 0.6 ? vec3(1.0, 0.55, 0.22) : (hf.z < 0.85 ? vec3(1.0, 0.80, 0.60) : vec3(0.80, 0.88, 1.0));
      float B = min((0.25 + 0.5 * hf.w) * (90.0 / zf) * (90.0 / zf), 1.3);
      col += pointLight(P, vec3(sg * (xa - 0.4), lp.y, lp.x), hc, vec2(0.1), lc, B, 0.0, 0.0);
    }
  }
  return col;
}

// Roof of a lot lower than the camera: dark wet membrane, a few small lights (stair doors, beacons).
vec3 roof(vec2 fq, vec4 lot, float side, float xa, vec2 P, float hc) {
  vec3 col = vec3(0.07) * (0.12 + 4.0 * g_lit) / PI + skyGlow(0.15) * 0.12;
  vec2 rc = floor(fq / 9.0);
  vec4 h = hash42(rc + lot.y * 50.0 + side * 13.0);
  if (h.x < 0.10) {
    vec2 lp = (rc + 0.25 + 0.5 * h.yz) * 9.0;
    vec3 W = vec3((side > 0.5 ? 1.0 : -1.0) * (xa + lp.y), lot.x + 0.8, lp.x);
    vec3 lc = h.w < 0.65 ? vec3(1.0, 0.62, 0.30) : (h.w < 0.9 ? vec3(0.85, 0.90, 1.0) : vec3(1.0, 0.05, 0.03));
    col += pointLight(P, W, hc, vec2(0.12), lc, 0.10 + 0.25 * h.w, 0.0, 0.0);
  }
  return col;
}

// Shade a hit from traceCity. gloss > 1 smears vertically (glossy reflection in the wet street).
vec3 shadeCity(int type, vec2 rd, vec2 P, float hc, float zH, vec2 fq, vec4 lot, float side, float row, float xa, float gloss) {
  vec3 col;
  if (type == 3) {
    col = roof(fq, lot, side, xa, P, hc);
  } else {
    float base = camDepth(rd, zH) / FOC * g_px;
    vec3 v = normalize(vec3(rd, 1.0));
    vec2 fw = type == 1 ? vec2(base / max(abs(v.x), 0.02), base) : vec2(base / max(v.z, 0.02), base);
    fw.y *= gloss;
    col = facade(fq, fw, lot, side, row, type == 2 ? 1.0 : 0.0, zH, xa, P, hc);
  }
  float T = exp(-zH / ZHAZE);
  return col * T + skyGlow(0.0) * (1.0 - T);
}

// ============================================================================ ground
vec3 shadeGround(vec2 rd, vec2 P, float zg, out float reflW, out float gloss) {
  float Xg = rd.x * zg;
  float fz = zg * zg / (HC * FOC) * g_px;          // footprint along the street (m / px)
  float fx = zg / FOC * g_px;                      // footprint across (m / px)
  float lk = floor(zg / LOT);
  float crossSt = (lk == CROSS1 || lk == CROSS2 || zg > ZEND || Xg < XWL - BLOCK || Xg > XWR + BLOCK) ? 1.0 : 0.0;
  float median = step(MEDL, Xg) * step(Xg, MEDR) * (1.0 - crossSt);
  float onRoad = max(crossSt, step(KERBL, Xg) * step(Xg, KERBR) * (1.0 - median));

  // ---- albedo and markings
  float alb = mix(0.075, 0.035, onRoad);
  float mk = 0.0;
  if (onRoad < 0.5) {                              // paving joints + kerb stones
    float j = abs(fract(zg / 1.5) - 0.5) * 1.5;
    alb *= 1.0 - 0.3 * saturate((0.04 - j) / max(fz, 1e-3) + 0.5) * saturate(1.0 - fz);
    float kd = min(min(abs(Xg - KERBL), abs(Xg - KERBR)), min(abs(Xg - MEDL), abs(Xg - MEDR)));
    alb = mix(alb, 0.12, saturate((0.3 - kd) / fx + 0.5));
  } else if (crossSt < 0.5) {
    float m = mod(zg, 9.0);
    float dash = saturate(min(m, 3.0 - m) / fz + 0.5);
    dash = mix(dash, 0.333, saturate(fz / 3.0 - 0.3));
    float lw = 0.15;
    float lc = 0.0;
    lc += saturate((lw - abs(Xg + 7.5)) / fx + 0.5) * dash;
    lc += saturate((lw - abs(Xg + 4.0)) / fx + 0.5) * dash;
    lc += saturate((lw - abs(Xg - 6.0)) / fx + 0.5) * dash;
    lc += saturate((lw - abs(Xg - 9.5)) / fx + 0.5) * dash;
    lc += saturate((lw - abs(Xg - (KERBL + 0.4))) / fx + 0.5);
    lc += saturate((lw - abs(Xg - (KERBR - 0.4))) / fx + 0.5);
    lc += saturate((lw - abs(Xg - (MEDL - 0.4))) / fx + 0.5);
    lc += saturate((lw - abs(Xg - (MEDR + 0.4))) / fx + 0.5);
    mk = min(lc, 1.0) * min(1.0, 2.0 * lw / fx);
    // zebra crossings on both sides of each junction
    float zc = 0.0;
    for (int n = 0; n < 2 + ZERO; n++) {
      float k = n == 0 ? CROSS1 : CROSS2;
      float z0 = k * LOT - 5.5, z1 = (k + 1.0) * LOT + 1.5;
      float inZ = max(step(z0, zg) * step(zg, z0 + 4.0), step(z1, zg) * step(zg, z1 + 4.0));
      float st = abs(fract(Xg / 1.2) - 0.5) * 1.2;
      zc = max(zc, inZ * mix(saturate((0.3 - st) / fx + 0.5), 0.5, saturate(fx / 0.6 - 0.5)));
    }
    mk = max(mk, zc);
    alb = mix(alb, 0.30, mk * 0.85);
  }

  // ---- wetness / puddles
  float pn = fbm(vec2(Xg * 0.21, zg * 0.085), 3);
  float pud = smoothstep(0.50, 0.64, pn) * mix(0.6, 1.0, onRoad);
  alb *= 1.0 - 0.45 * pud;                         // standing water darkens the surface

  // ---- diffuse light: glow, lightning, lamp pools, shop spill
  vec3 E = vec3(0.10, 0.08, 0.068) + vec3(1.6, 1.8, 2.4) * g_lit;
  for (int row = 0; row < 4 + ZERO; row++) {
    float fr = float(row);
    float Xl = lampX(fr), off = lampOff(fr);
    float i0 = floor((zg - off) / LAMP_SP + 0.5);
    for (int k = -1; k <= 1 + ZERO; k++) {
      float i = i0 + float(k);
      vec4 li = lampInfo(fr, i);
      vec3 d = vec3(Xg - Xl, LAMP_Y, zg - (off + i * LAMP_SP));
      float d2 = dot(d, d);
      E += li.rgb * (li.w * 170.0 * LAMP_Y / (d2 * sqrt(d2)));
    }
  }
  if (crossSt < 0.5) {
    float sideS = Xg > 0.5 * (KERBL + KERBR) ? 1.0 : 0.0;
    float Xw = sideS > 0.5 ? XWR : XWL;
    float lum;
    vec3 st = shopTint(lotInfo(sideS, 0.0, lk), sideS, lum);
    E += st * (lum * 1.6 * exp(-abs(Xw - Xg) / 2.4));
  }
  vec3 col = alb * E / PI;

  // ---- view-dependent Fresnel (water, n = 1.33)
  float cosv = HC / sqrt(HC * HC + Xg * Xg + zg * zg);
  float F = 0.02 + 0.98 * pow(1.0 - cosv, 5.0);

  // ---- rain ripples: shimmer + wobble (faded where the pattern would alias)
  float aa = 1.0 / (1.0 + 0.6 * fz);
  float r1 = vnoise(vec2(Xg * 1.6, zg * 0.5) + vec2(0.0, g_t * 1.7));
  float r2 = vnoise(vec2(Xg * 2.4 + 3.0, zg * 0.75) - vec2(g_t * 1.1, 0.0));
  g_shim = mix(0.9, 0.25 + 2.6 * r1 * r2, aa);
  g_wob = (vnoise(vec2(zg * 0.9 + 7.0, g_t * 2.2)) - 0.5) * 2.5 * g_px;
  float wetSpec = mix(0.6, 1.15, pud) * (1.0 - 0.6 * mk) * (onRoad > 0.5 ? 1.0 : 0.75);
  g_refl = F * wetSpec;
  g_tail = mix(0.10, 0.03, pud);

  // ---- mirror image of the blocks / skyline / sky is shaded by the caller (main) through the SAME
  // traceCity/shadeCity/background call as the primary ray, so the city shading is inlined only once
  // (ANGLE/FXC compile time halves). We return the base colour and the reflection weight.
  reflW = F * wetSpec * mix(1.0, g_shim, 0.35);
  gloss = mix(7.0, 2.0, pud);
  return col;
}

// ============================================================================ light sources
void lamps(vec2 P, vec2 rd, float ground, inout vec3 col) {
  for (int row = 0; row < 4 + ZERO; row++) {
    float fr = float(row);
    float Xl = lampX(fr), off = lampOff(fr);
    if (rd.y < -1e-4) {
      // heads at LAMP_Y project onto this screen row at depth zp: test the nearest three
      float zp = (HC - LAMP_Y) / -rd.y;
      float i0 = floor((zp - off) / LAMP_SP + 0.5);
      for (int k = -1; k <= 1 + ZERO; k++) {
        float i = i0 + float(k);
        float z = off + i * LAMP_SP;
        if (z < 12.0 || z > ZEND) continue;
        vec4 li = lampInfo(fr, i);
        if (li.w <= 0.0) continue;
        float B = lampB(z) * li.w;
        vec3 W = vec3(Xl, LAMP_Y, z);
        // Full cut-off LED heads (blue-white, li.b > 0.5) emit nothing upward: from the 8th floor we see
        // the housing, not the LED face, so the head is dimmer than a sodium drop lens. The street
        // reflection (seen from below) and the lit rain cone keep the full output.
        col += pointLight(P, W, HC, vec2(0.16, 0.07), li.rgb, li.b > 0.5 ? 0.3 * B : B, 0.16, 1.7);
        // light cone in the falling rain below the head
        col += pointLight(P, W - vec3(0.0, 3.6, 0.0), HC, vec2(1.2, 2.8), li.rgb, 0.035 * B, 1.0, 2.2);
      }
    }
    if (ground > 0.5 && abs(rd.x) > 1e-5) {
      // reflections: the lamp of this row that lines up with the pixel column
      float zx = Xl / rd.x;
      if (zx > 12.0 && zx < ZEND + LAMP_SP) {
        float i0 = floor((zx - off) / LAMP_SP + 0.5);
        for (int k = -1; k <= 1 + ZERO; k++) {
          float i = i0 + float(k);
          float z = off + i * LAMP_SP;
          if (z < 12.0 || z > ZEND) continue;
          vec4 li = lampInfo(fr, i);
          col += reflLight(P, vec3(Xl, LAMP_Y, z), 0.35, li.rgb, lampB(z) * li.w);
        }
      }
    }
  }
}

// Lane j: x = centre X, y = direction (-1 approaching / +1 receding), z = speed (m/s), w = cell length.
vec4 laneInfo(float fj) {
  float X = fj < 2.5 ? -9.25 + 3.5 * fj : 4.25 + 3.5 * (fj - 3.0);
  vec2 h = hash21(fj * 7.3 + 2.0);
  return vec4(X, fj < 2.5 ? -1.0 : 1.0, 9.0 + 6.0 * h.x, 30.0 + 26.0 * h.y);
}

// Car in cell c of a lane: z (m) or -1 if the cell is empty; h = per-car hash.
float carZ(vec4 ln, float fj, float c, out vec4 h) {
  h = hash42(vec2(c * 1.71 + fj * 31.7, fj * 5.3 + 2.0));
  // approaching lanes (headlights, the brightest sources) are sparser, so the oncoming stream
  // resolves into separate discs instead of one white mass
  if (h.y > (ln.y < 0.0 ? 0.45 : 0.62)) return -1.0;
  float s = (c + 0.2 + 0.6 * h.x) * ln.w + 1.8 * sin(g_t * (0.2 + 0.25 * h.z) + h.w * 6.283);
  return s + ln.y * ln.z * g_t;
}

// Light of a car: xy = (lateral offset of the pair, height), colour, B (at depth z).
void carLight(vec4 ln, vec4 h, float z, out vec2 xy, out vec3 col, out float B) {
  float fade = smoothstep(ZEND + 10.0, ZEND - 40.0, z) * exp(-z / ZEXT) * u_traffic;
  float near = (90.0 / z) * (90.0 / z);
  if (ln.y < 0.0) {                                       // approaching: headlights
    xy = vec2(0.78, 0.68);
    // halogen 35%, LED 50%, xenon 15%: overlapping discs separate by colour
    col = h.z < 0.35 ? vec3(1.0, 0.74, 0.45) : (h.z < 0.85 ? vec3(0.78, 0.88, 1.0) : vec3(0.70, 0.80, 1.0));
    B = softB(1.9 * (0.75 + 0.5 * h.w) * near, 16.0) * fade;
  } else {                                                // receding: taillights (+ braking)
    float truck = step(0.9, h.w);
    xy = vec2(0.74 + 0.35 * truck, 0.85 + 0.25 * truck);
    col = vec3(1.0, 0.035, 0.018);
    float brake = step(0.68, hash11(floor(g_t * 0.22 + h.x * 9.0) + h.z * 31.0));
    B = softB(0.6 * (0.8 + 0.4 * h.z) * (1.0 + 1.8 * brake) * near, 16.0) * fade;
  }
}

void cars(vec2 P, vec2 rd, float ground, inout vec3 col) {
  if (u_traffic <= 0.0 || rd.y > 0.01) return;
  for (int j = 0; j < 6 + ZERO; j++) {
    float fj = float(j);
    vec4 ln = laneInfo(fj);
    float tz = ln.y * ln.z * g_t;                         // lane travel offset
    float Yl = ln.y < 0.0 ? 0.68 : 0.85;
    if (rd.y < -1e-4) {
      float zp = (HC - Yl) / -rd.y;
      float c0 = floor((zp - tz) / ln.w);
      for (int k = -1; k <= 1 + ZERO; k++) {
        vec4 h;
        float z = carZ(ln, fj, c0 + float(k), h);
        if (z < 15.0 || z > ZEND + 10.0) continue;
        vec2 xy; vec3 lc; float B;
        carLight(ln, h, z, xy, lc, B);
        col += pointLight(P, vec3(ln.x - xy.x, xy.y, z), HC, vec2(0.13), lc, B, 0.14, 1.4);
        col += pointLight(P, vec3(ln.x + xy.x, xy.y, z), HC, vec2(0.13), lc, B, 0.14, 1.4);
        if (ln.y > 0.0 && h.w > 0.9) {                    // truck: amber clearance lights on top
          vec3 am = vec3(1.0, 0.45, 0.05);
          col += pointLight(P, vec3(ln.x - 1.15, 3.3, z), HC, vec2(0.1), am, 0.12 * B, 0.1, 1.0);
          col += pointLight(P, vec3(ln.x + 1.15, 3.3, z), HC, vec2(0.1), am, 0.12 * B, 0.1, 1.0);
        }
      }
    }
    if (ground > 0.5 && abs(rd.x) > 1e-5) {
      for (int sdi = 0; sdi < 2 + ZERO; sdi++) {
        float sgn = sdi == 0 ? -1.0 : 1.0;
        float xo = ln.y < 0.0 ? 0.78 : 0.74;
        float zx = (ln.x + sgn * xo) / rd.x;              // depth where this light column meets the pixel
        if (zx < 15.0 || zx > ZEND + 40.0) continue;
        float c0 = floor((zx - tz) / ln.w);
        for (int k = -1; k <= 1 + ZERO; k++) {
          vec4 h;
          float z = carZ(ln, fj, c0 + float(k), h);
          if (z < 15.0 || z > ZEND + 10.0) continue;
          vec2 xy; vec3 lc; float B;
          carLight(ln, h, z, xy, lc, B);
          col += reflLight(P, vec3(ln.x + sgn * xy.x, xy.y, z), 0.2, lc, B);
        }
      }
    }
  }
}

// Traffic signals on the far side of both junctions, facing the receding traffic (and us).
void signals(vec2 P, float ground, inout vec3 col) {
  for (int n = 0; n < 2 + ZERO; n++) {
    float k = n == 0 ? CROSS1 : CROSS2;
    float z = (k + 1.0) * LOT + 1.5;
    float ph = mod(g_t + float(n) * 11.0 + 6.0, 34.0);
    float state = ph < 15.0 ? 0.0 : (ph < 18.5 ? 1.0 : 2.0);      // green, amber, red
    vec3 sc = state < 0.5 ? vec3(0.05, 1.0, 0.62) : (state < 1.5 ? vec3(1.0, 0.42, 0.02) : vec3(1.0, 0.035, 0.015));
    float dyl = state < 0.5 ? -0.38 : (state < 1.5 ? 0.0 : 0.38);
    float B = 1.7 * (150.0 / z) * (150.0 / z) * exp(-z / ZEXT);
    for (int i = 0; i < 4 + ZERO; i++) {
      float X = i < 3 ? 4.25 + 3.5 * float(i) : 13.9;
      vec3 W = vec3(X, (i < 3 ? 6.6 : 3.8) + dyl, z);
      col += pointLight(P, W, HC, vec2(0.13), sc, B, 0.18, 1.5);
      if (ground > 0.5) col += reflLight(P, W, 0.25, sc, B);
    }
    // pedestrian signal on the far right corner: white walker with green, orange hand otherwise
    float walk = state < 0.5 ? 1.0 : 0.0;
    float blinkHand = state > 0.5 && state < 1.5 ? step(0.5, fract(g_t * 1.5)) : 1.0;
    vec3 pc = walk > 0.5 ? vec3(0.85, 0.92, 1.0) : vec3(1.0, 0.42, 0.08);
    col += pointLight(P, vec3(14.6, 2.7, z), HC, vec2(0.12), pc, 0.25 * B * (walk > 0.5 ? 1.0 : blinkHand), 0.15, 0.0);
  }
}

// Red obstruction beacons on the front corners of tall roofs (both rows); hidden by nearer blocks.
void beacons(vec2 P, vec2 rd, float depth, inout vec3 col) {
  float ax = abs(rd.x);
  if (ax < 1e-5) return;
  float side = rd.x > 0.0 ? 1.0 : 0.0;
  float sg = side > 0.5 ? 1.0 : -1.0;
  for (int r = 0; r < 2 + ZERO; r++) {
    float row = float(r);
    float xa = (side > 0.5 ? XWR : -XWL) + row * ROW2;
    float zw = xa / ax;
    if (zw > ZEND + LOT) continue;
    float k0 = floor(zw / LOT);
    for (int c = 0; c < 2 + ZERO; c++) {                  // the two lot corners bracketing the crossing
      float k = k0 + float(c);
      vec4 lot = lotInfo(side, row, k);
      if (lot.x < 42.0 || fract(lot.w * 13.7) > 0.4) continue;
      float zl = k * LOT + 0.6;
      if (depth < zl - 2.0) continue;
      float ph = fract(g_t * 0.5 + lot.z * 5.0);
      float blink = smoothstep(0.0, 0.05, ph) * (1.0 - smoothstep(0.45, 0.55, ph));
      float B = min(1.0 * (180.0 / zl) * (180.0 / zl), 1.8) * exp(-zl / ZHAZE);
      col += pointLight(P, vec3(sg * (xa + 0.6), lot.x + 0.8, zl), HC, vec2(0.25), vec3(1.0, 0.05, 0.025), B * blink, 0.15, 0.8);
    }
  }
}

// ============================================================================ neon signs
// A: (z plane, X0, X1, Y0)   B: (Y1, hue, glyph seed, flicker mode). Blade signs hang off the
// facades; sign 3 stands on the roof of the T-junction building (B.x = letter height). All face the
// camera (plane z = const).
const vec4 SGA[4] = vec4[4](vec4(104.0, -20.0, -18.2, 5.0), vec4(118.0, 20.0, 22.0, 5.2),
                            vec4(226.0, -20.0, -17.6, 4.0), vec4(ZF1 - 1.0, -11.0, 13.0, 0.0));
const vec4 SGB[4] = vec4[4](vec4(15.0, 0.0, 3.0, 0.0), vec4(12.0, 1.0, 7.0, 0.0),
                            vec4(8.4, 2.0, 11.0, 1.0), vec4(7.0, 3.0, 19.0, 0.0));
const vec4 SEG[8] = vec4[8](
  vec4(0.15, 0.88, 0.85, 0.88), vec4(0.15, 0.50, 0.85, 0.50), vec4(0.15, 0.12, 0.85, 0.12),
  vec4(0.15, 0.50, 0.15, 0.88), vec4(0.15, 0.12, 0.15, 0.50), vec4(0.85, 0.50, 0.85, 0.88),
  vec4(0.85, 0.12, 0.85, 0.50), vec4(0.15, 0.12, 0.85, 0.88));

vec3 neonHue(float i) {
  if (i < 0.5) return vec3(1.0, 0.09, 0.42);    // pink
  if (i < 1.5) return vec3(0.08, 0.78, 1.0);    // cyan
  if (i < 2.5) return vec3(1.0, 0.46, 0.07);    // amber
  return vec3(1.0, 0.10, 0.06);                 // red
}
float segDist(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a, ba = b - a;
  float t = saturate(dot(pa, ba) / max(dot(ba, ba), 1e-6));
  return length(pa - ba * t);
}

void neon(vec2 P, vec2 rd, float ground, float depth, inout vec3 col) {
  for (int i = 0; i < 4 + ZERO; i++) {
    vec4 A = SGA[i], Bv = SGB[i];
    float z = A.x;
    if (depth < z) continue;                       // something nearer hides the sign and its glow
    float Y0 = A.w, Y1 = Bv.x;
    if (i == 3) {
      float Hr = max(skylineRoof(-1.0, 1.0, 9.0, 34.0, 0.06), skylineRoof(0.0, 1.0, 9.0, 34.0, 0.06));
      Y0 = Hr + 1.5; Y1 = Hr + Bv.x + 1.5;
    }
    vec3 hue = neonHue(Bv.y);
    float W = A.z - A.y, Hs = Y1 - Y0;
    // flicker: mains hum, rare dropouts, a mode-1 sign with a failing letter
    float fl = 0.93 + 0.07 * vnoise(vec2(g_t * 31.0, Bv.z));
    fl *= 1.0 - 0.75 * step(0.985, hash11(floor(g_t * 9.0) + Bv.z * 17.0));
    float T = exp(-z / ZEXT);
    vec3 cw = vec3(0.5 * (A.y + A.z), 0.5 * (Y0 + Y1), z);
    vec3 pc = proj(cw, HC);
    float k = FOC / pc.z;
    // glow of the sign in the rain + its reflection in the street
    col += emitter(P - pc.xy, vec2(0.75 * W, 0.6 * Hs) * k, hue, 0.22 * fl * T, 1.0, 0.5 * max(W, Hs) * k);
    if (ground > 0.5 && i < 3) col += streak(P, pc.x, -HC * k, -(HC + cw.y) * k, 0.3 * W * k + g_px, hue, 1.0 * fl * T);
    // the panel itself (opaque, in front of whatever is behind it)
    float X = rd.x * z, Y = HC + rd.y * z;
    float fp = pc.z / FOC * g_px;
    float a = X - A.y, b = Y - Y0;
    float cov = saturate(min(min(a, W - a), min(b, Hs - b)) / fp + 0.5);
    if (cov <= 0.0) continue;
    // glyphs in a row (wide signs) or a column (blade signs) inside a tube border
    bool horiz = W > Hs;
    float pad = 0.22;
    vec2 cs = horiz ? vec2((Hs - 2.0 * pad) * 0.8, Hs - 2.0 * pad) : vec2(W - 2.0 * pad, (W - 2.0 * pad) * 1.25);
    float N = max(floor(((horiz ? W : Hs) - 2.0 * pad) / (horiz ? cs.x : cs.y)), 1.0);
    float gi = clamp(floor(((horiz ? a : b) - pad) / (horiz ? cs.x : cs.y)), 0.0, N - 1.0);
    vec2 gp = horiz ? vec2(a - pad - gi * cs.x, b - pad) : vec2(a - pad, b - pad - gi * cs.y);
    float gseed = Bv.z * 13.0 + gi * 7.7;
    float d = 1e3;
    for (int s = 0; s < 8 + ZERO; s++) {
      if (hash11(gseed + float(s) * 3.3) < 0.48) continue;
      vec4 sg = SEG[s];
      d = min(d, segDist(gp, sg.xy * cs, sg.zw * cs));
    }
    // border tube
    vec2 bq = abs(vec2(a, b) - 0.5 * vec2(W, Hs)) - (0.5 * vec2(W, Hs) - 0.09);
    float bd = abs(length(max(bq, 0.0)) + min(max(bq.x, bq.y), 0.0));
    float on = 1.0;
    if (Bv.w > 0.5 && gi == 1.0) on = step(0.42, vnoise(vec2(g_t * 6.5, 3.0))) * step(0.3, vnoise(vec2(g_t * 1.3, 9.0)));
    float tw = horiz ? 0.12 : 0.05;                // tube radius (m); sub-pixel tubes widen, keep energy
    float we = max(tw, fp);
    float tube = (exp(-2.0 * (d * d) / (we * we)) * on + exp(-2.0 * (bd * bd) / (we * we))) * (tw / we);
    float spill = exp(-d / (4.0 * tw)) * on + exp(-bd / (4.0 * tw));
    vec3 sc = hue * (24.0 * tube + 0.12 * spill) * fl + vec3(0.008);
    col = mix(col, sc * T + skyGlow(0.0) * (1.0 - T), cov);
  }
}

// ============================================================================ falling rain
// Motion-blurred streaks, visible where light scatters in them (g_glow) plus a faint overall veil.
vec3 rainStreaks(vec2 s) {
  float acc = 0.0;
  for (int l = 0; l < 2 + ZERO; l++) {
    float fl = float(l);
    vec2 cell = vec2(0.011 - 0.004 * fl, 0.19 - 0.06 * fl);
    vec2 p = s;
    p.x += p.y * 0.08;                             // slight slant (wind)
    p.y += g_t * (2.4 - 0.7 * fl);                 // fall speed in screen heights / s
    vec2 cid = floor(p / cell);
    vec2 f = p / cell - cid;
    vec3 h = hash32(cid + fl * 37.0);
    float x0 = 0.15 + 0.7 * h.y;
    float dxp = (f.x - x0) * cell.x / g_px;        // in pixels
    float y0 = 0.15 * h.x;
    float len = 0.3 + 0.5 * h.z;
    float a = exp(-dxp * dxp * 1.6) * smoothstep(y0, y0 + 0.1, f.y) * (1.0 - smoothstep(y0 + len - 0.12, y0 + len, f.y));
    acc += step(h.x, 0.45) * a * (0.5 + h.z) * (1.0 - 0.4 * fl);
  }
  return acc * (g_glow * 0.7 + vec3(0.0035, 0.003, 0.0026));
}

// ============================================================================ main
void main() {
  g_t = u_time;
  g_px = 1.0 / max(u_res.y, 1.0);
  g_lit = max(u_lightning, 0.0);
  g_glow = vec3(0.0);
  g_refl = 0.0; g_shim = 1.0; g_wob = 0.0; g_tail = 0.08;

  float aspect = max(u_aspect, 1e-3);
  // yaw so the boulevard's vanishing point lands at VPF of the width for any aspect ratio
  float ty = (0.5 - VPF) * aspect / FOC;
  CYAW = inversesqrt(1.0 + ty * ty);
  SYAW = ty * CYAW;
  vec2 s = vec2(v_uv.x * aspect, v_uv.y);
  vec2 P = vec2(s.x - 0.5 * aspect, s.y - YH);          // screen units from the principal point
  vec2 cr = P / FOC;                                     // camera-space ray (cr, 1)
  vec3 d = vec3(cr.x * CYAW + SYAW, cr.y, -cr.x * SYAW + CYAW);
  vec2 rd = d.xy / max(d.z, 1e-3);                       // world slopes (dz > 0 for any on-screen ray)

  vec3 col;
  float ground = 0.0;
  float depth = 1e6;
  float zH, sd, rw, xa;
  vec2 fq;
  vec4 lot;
  int type = traceCity(rd, HC, zH, fq, lot, sd, rw, xa);
  // One shared shading evaluation: either the primary ray, or (on the wet ground) its mirror ray.
  vec2 rdS = rd, PS = P;
  float hcS = HC, glossS = 1.0, wS = 1.0, layS = 3.0;
  int octS = 5;
  col = vec3(0.0);
  if (type > 0) {
    depth = zH;
  } else if (rd.y < 0.0 && HC / -rd.y < ZF1) {
    depth = HC / -rd.y;
    ground = 1.0;
    col = shadeGround(rd, P, depth, wS, glossS);
    rdS = vec2(rd.x, -rd.y);
    PS = vec2(P.x, -P.y);
    hcS = -HC; octS = 3; layS = 2.0;
    type = traceCity(rdS, hcS, zH, fq, lot, sd, rw, xa);
    if (type > 0) fq.x += g_wob * zH / FOC * 3.0;   // ripple wobble of the reflection
  }
  vec3 cS;
  if (type > 0) cS = shadeCity(type, rdS, PS, hcS, zH, fq, lot, sd, rw, xa, glossS);
  else cS = background(rdS, PS, hcS, octS, layS);
  col += cS * wS;
  if (ground > 0.5) {                                    // distance haze over the street
    float T = exp(-depth / ZHAZE);
    col = col * T + skyGlow(0.0) * (1.0 - T);
  }

  // lightning lights the rain volume itself: in-scattered blue-white veil along the path through the
  // downpour (extinction length ZEXT), so the street and the facades lift with the sky
  col += vec3(0.55, 0.62, 1.0) * (0.4 * g_lit * (1.0 - exp(-min(depth, ZF1) / ZEXT)));

  // street-level sources sit inside the boulevard, i.e. in front of everything traced above
  lamps(P, rd, ground, col);
  cars(P, rd, ground, col);
  signals(P, ground, col);
  beacons(P, rd, depth, col);
  neon(P, rd, ground, depth, col);
  col += rainStreaks(s);

  col *= max(u_sceneExposure, 0.0);
  o_color = vec4(clamp(col, 0.0, 60000.0), 1.0);
}
`;

  /* ------------------------------------------------------------------------------------------------
   * Image mode: cover-fit u_image to the screen, sRGB -> linear, then expand highlights (a smooth
   * inverse tonemap: values above ~0.7 grow up to x30) so the photo's light sources carry enough
   * energy to bloom into bright bokeh discs. Lightning adds a cool global lift.
   * ------------------------------------------------------------------------------------------------ */
  const image = C.header + C.lib + `
uniform sampler2D u_image;
uniform float u_imageAspect;
uniform float u_aspect;
uniform float u_sceneExposure;
uniform float u_lightning;

in vec2 v_uv;
layout(location = 0) out vec4 o_color;

void main() {
  float A = max(u_aspect, 1e-3);
  float I = max(u_imageAspect, 1e-3);
  vec2 uv = v_uv - 0.5;
  if (A > I) uv.y *= I / A; else uv.x *= A / I;      // cover: crop the longer image axis
  uv += 0.5;
  vec3 c = srgbToLinear(saturate(texture(u_image, uv).rgb));

  // inverse tonemap: luminance (or a saturated channel, e.g. clipped neon) above 0.7 -> up to x30
  float mx = max(c.r, max(c.g, c.b));
  float l = max(luma(c), 0.92 * mx);   // a clipped single channel (saturated neon, tail lights) is a light too
  float t = saturate((l - 0.7) / 0.3);
  float gain = exp(3.4012 * t * t * (3.0 - 2.0 * t));  // ln(30) = 3.4012; C1-smooth at both ends
  c *= gain;

  // lightning: cool lift, stronger on already-bright (reflective) areas
  float L = max(u_lightning, 0.0);
  c += vec3(0.55, 0.62, 0.80) * L * (0.035 + 0.3 * min(c, vec3(1.0)));

  o_color = vec4(clamp(c * max(u_sceneExposure, 0.0), 0.0, 60000.0), 1.0);
}
`;

  RG.shaders.scene = {
    city: {
      frag: city,
      defaults: { u_time: 0, u_aspect: 16 / 9, u_lightning: 0, u_sceneExposure: 1, u_traffic: 1, u_res: [800, 450], u_frame: 0 },
    },
    image: {
      frag: image,
      defaults: { u_imageAspect: 1.5, u_aspect: 16 / 9, u_sceneExposure: 1, u_lightning: 0 },
    },
  };
})();
