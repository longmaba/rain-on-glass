/* Rain on Glass — water shaders (optics agent).
 *
 *   RG.shaders.water.field      pass 4: instanced metaball accumulation of drops + droplets
 *   RG.shaders.water.fogUpdate  pass 5: mist re-forming over cleared trails (ping-pong)
 *   RG.shaders.water.stamp      pass 6: capsule stamps that clear the mist (MAX blend)
 *
 * FOG STATE (passes 5-7): R = clear (outer mist), G = wet film, B = pushed-aside ridge (drop trails),
 *   A = clear (inner condensation, finger wipes)
 * Drop trails write R/G/B only; finger wipes write A only (the finger can't reach the outer face).
 * R and A both fog back over with a creeping noisy front; A re-fogs ~2.5x slower than a drop trail.
 *
 * FIELD ENCODING (owned by this module + glass.composite, which decodes it):
 *   R = F      = sum_i k_i                      smooth-union metaball field (1 at an isolated drop's centre)
 *   G = dF/dx  (per sim unit = per screen height, EXACT closed-form central differences, never texture FD)
 *   B = dF/dy
 *   A = sum_i k_i * rA_i * FIELD_R_SCALE        rA = local half-width of the drop (sim units) times the height
 *                                               scale hs (< 1 on receding tails), so A/F is a smooth,
 *                                               overlap-weighted "local drop radius" that sets height/slope
 * Kernel  k(q) = (1 - q^2)^3 for q < 1, with q = rho / (S * (1 + amp * lobes(theta))) and rho the
 * anisotropic (teardrop) normalised radius. For an isolated round drop the iso-contour
 * F = T = (1 - 1/S^2)^3 lies exactly at the drop radius (S = u_support = 1.35 -> T = 0.0927; glass.composite
 * derives T from the same u_support). This union bridges two equal drops only when d < 1.08 (r1 + r2), so
 * the sim merges at 1.1 (r1 + r2).
 * k is C2 at q = 1, so overlapping drops merge into a smooth union with continuous gradients.
 */
window.RG = window.RG || {};
RG.shaders = RG.shaders || {};

(function () {
  const C = RG.shaders.common;
  // Scale of the A channel (radius in hundredths of the screen height) — keeps fp16 values O(0.1..10).
  // glass.js uses the same constant.
  const FIELD_R_SCALE = '100.0';

  // ---------------------------------------------------------------------------------------------
  // Pass 4 — water.field
  // ---------------------------------------------------------------------------------------------
  const fieldVert = C.header + C.lib + `
layout(location = 0) in vec2 a_corner;   // unit quad corner in [-1,1]^2 (triangle strip)
layout(location = 1) in vec4 i_a;        // x, y, r (base radius), stretch (>= 1)
layout(location = 2) in vec4 i_b;        // dirX, dirY (unit motion dir), seed (0..1), grow (0..1)

uniform float u_aspect;
uniform float u_pxPerUnit;     // field px per sim unit
uniform float u_support;       // kernel support S (radius multiple), default 1.35 (glass.composite: same)
uniform float u_irregularity;  // contour irregularity multiplier, default 1
uniform float u_sag;           // gravity sag of big static drops, default 1

out vec2 v_local;              // fragment position in the drop frame: x along dir (front > 0), y across
flat out vec4 v_shape;         // aF (front half-length), aB (back half-length), bH (head half-width), taper
flat out vec4 v_lobeA;         // harmonic weights * (cos, sin) of phase for 2- and 3-lobe terms
flat out vec4 v_lobeB;         // 4-lobe (cos, sin), amp, eps (central-difference step, sim units)
flat out vec2 v_dir;

void main() {
  float grow = clamp(i_b.w, 0.0, 1.0);
  // impact splat: a fresh drop lands spread out (1.3x, ragged contour) and pulls back to its base radius
  // as grow ramps 0 -> 1 (instead of inflating from nothing). Mist droplets are born with grow = 1.
  float r = max(i_a.z, 0.0) * mix(1.3, 1.0, smoothstep(0.0, 1.0, grow));
  float px = 1.0 / max(u_pxPerUnit, 1.0);
  v_local = vec2(0.0);
  v_shape = vec4(1.0, 1.0, 1.0, 0.0);
  v_lobeA = vec4(0.0);
  v_lobeB = vec4(0.0, 0.0, 0.0, 1.0);
  v_dir = vec2(0.0, -1.0);
  if (r < 0.05 * px) {                     // nothing to draw: collapse the quad outside the clip volume
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }

  float st = max(i_a.w, 1.0);
  vec2 dir = i_b.xy;
  float dl = length(dir);
  dir = dl > 1e-6 ? dir / dl : vec2(0.0, -1.0);
  vec2 perp = vec2(-dir.y, dir.x);
  float seed = i_b.z;

  // ---- teardrop shape -------------------------------------------------------------------------
  // a = r*stretch along dir, b = r/sqrt(stretch) across (contract). Sliding drops get a round, fat
  // head (front half-length ~ head half-width) and a long tapering tail (back half-length = 2a - aF).
  // Big static drops sag: the lower (front, dir = down) half is longer and wider than the top. Sag follows
  // the Bond number, i.e. the absolute size (0.085 at r = 0.015, 0.22 at r = 0.03); the sim adds none.
  float a = r * st;
  float b = r * inversesqrt(st);
  float sag = u_sag * 0.22 * smoothstep(0.004, 0.03, r);
  float slide = clamp((st - 1.0) * 2.5, 0.0, 1.0);
  float taper = clamp(0.55 * (st - 1.0) / st + 0.5 * sag, 0.0, 0.5);
  float bH = b * (1.0 + 0.5 * taper);
  float aF = mix(a * (1.0 + 0.5 * sag), min(1.03 * bH, a), slide);
  float aB = max(2.0 * a - aF, 0.6 * aF);

  // ---- pinned, irregular contact line: 2/3/4-lobe periodic noise from the seed ------------------
  vec4 h = vec4(hash11(seed * 91.7 + 1.3), hash11(seed * 53.1 + 7.9),
                hash11(seed * 17.3 + 3.1), hash11(seed * 71.9 + 5.7));
  float sizeT = smoothstep(0.002, 0.03, r);                          // tiny .. large
  float amp = u_irregularity * mix(0.03, 0.085, sizeT) * (0.8 + 0.4 * h.w) * (1.0 - 0.45 * slide);
  amp = clamp(amp, 0.0, 0.25);
  amp = min(amp * (1.0 + 3.0 * (1.0 - grow)), 0.25);                // splat: ragged at impact, relaxes
  vec3 wgt = vec3(0.4 + 0.3 * h.x, 0.3 + 0.25 * h.y, 0.12 + 0.18 * h.z);   // oval + 3-lobe + a little 4-lobe
  wgt /= (wgt.x + wgt.y + wgt.z);                                    // sum = 1  ->  |lobes| <= 1
  vec3 ph = TAU * vec3(h.y + h.z, h.x * 1.7 + h.w, h.z * 2.3 + h.x);
  v_lobeA = vec4(wgt.x * cos(ph.x), wgt.x * sin(ph.x), wgt.y * cos(ph.y), wgt.y * sin(ph.y));
  float eps = 0.015 * min(aF, bH * (1.0 - taper));
  v_lobeB = vec4(wgt.z * cos(ph.z), wgt.z * sin(ph.z), amp, max(eps, 1e-7));
  v_shape = vec4(aF, aB, bH, taper);
  v_dir = dir;

  // ---- quad covering the full support of the perturbed teardrop + >= 1.5 px margin --------------
  float S = max(u_support, 1.05);
  float g1 = S * (1.0 + amp);
  float margin = 2.0 * px;
  float extF = aF * g1 + margin;
  float extB = aB * g1 + margin;
  float extW = bH * g1 + margin;
  float lu = mix(-extB, extF, a_corner.x * 0.5 + 0.5);
  float lw = a_corner.y * extW;
  v_local = vec2(lu, lw);
  vec2 p = i_a.xy + dir * lu + perp * lw;
  gl_Position = vec4(p.x / max(u_aspect, 1e-3) * 2.0 - 1.0, p.y * 2.0 - 1.0, 0.0, 1.0);
}
`;

  const fieldFrag = C.header + C.lib + `
in vec2 v_local;
flat in vec4 v_shape;
flat in vec4 v_lobeA;
flat in vec4 v_lobeB;
flat in vec2 v_dir;
uniform float u_support;
layout(location = 0) out vec4 o_color;

// Contour perturbation sum_k W_k sin(k*theta + phi_k), k = 2,3,4, faded toward the drop centre.
// A purely angular perturbation makes the cap's curvature 3-/4-fold star-shaped at the centre, which
// the refraction magnifies into visible X/Y creases (cut-gem look). Instead each harmonic is written as
// the polynomial Re/Im(z^k) (rho^k cos/sin k*theta: smooth everywhere) inside the unit contour, times
// (1 + k/2 (1 - rho^2)) so it reaches exactly cos/sin(k theta) at rho = 1 with zero radial slope, and is
// held constant outside. Real drops behave the same way: the pinned contact line is irregular, but
// surface tension relaxes the interior into a smooth dome.
float lobes(vec2 P, float rho) {
  vec2 z = rho > 1.0 ? P / rho : P;                   // |z| <= 1
  float g = 1.0 - min(rho * rho, 1.0);
  float x = z.x, y = z.y;
  float c2 = x * x - y * y, s2 = 2.0 * x * y;         // z^2
  float c3 = x * c2 - y * s2, s3 = x * s2 + y * c2;   // z^3 = z * z^2
  float c4 = c2 * c2 - s2 * s2, s4 = 2.0 * s2 * c2;   // z^4 = (z^2)^2
  float w2 = 1.0 + g, w3 = 1.0 + 1.5 * g, w4 = 1.0 + 2.0 * g;
  return dot(v_lobeA, vec4(s2 * w2, c2 * w2, s3 * w3, c3 * w3)) + dot(v_lobeB.xy, vec2(s4, c4) * w4);
}

// Closed-form kernel at local position l. Also returns the local half-width bw and the height scale hs.
float kernelAt(vec2 l, float S, out float bw, out float hs) {
  float aF = v_shape.x, aB = v_shape.y, bH = v_shape.z, taper = v_shape.w;
  // front/back half-lengths blended smoothly (a hard switch at x = 0 keeps the slope continuous but
  // makes the curvature jump, which shows as a seam across the refracted image)
  float bl = smoothstep(-0.45, 0.45, l.x / max(0.5 * (aF + aB), 1e-7));
  float au = inversesqrt(mix(1.0 / (aB * aB), 1.0 / (aF * aF), bl));
  float tx = clamp(-l.x / aB, 0.0, 1.0);
  bw = bH * (1.0 - taper * tx * tx * (3.0 - 2.0 * tx)); // full width at the head, tapering tail (C1)
  // contact-angle hysteresis: the receding (rear) contact angle is much lower than the advancing one, so
  // a runner's tail is a thin film, not a steep cylindrical lens. Only height/slope (A channel) is scaled;
  // the contour F is untouched. Static drops get a slightly thinner top rim through their sag taper.
  hs = 1.0 - clamp(3.0 * taper, 0.0, 0.6) * smoothstep(0.1, 0.9, tx);
  vec2 P = vec2(l.x / au, l.y / bw);
  float rho = length(P);
  float pert = 1.0 + v_lobeB.z * lobes(P, rho);       // >= 0.75, never 0
  float q = rho / (S * pert);
  float t = max(1.0 - q * q, 0.0);
  return t * t * t;
}

void main() {
  float S = max(u_support, 1.05);
  float e = v_lobeB.w;
  float bw, hs, dw, dh;
  float k0  = kernelAt(v_local, S, bw, hs);
  float kxp = kernelAt(v_local + vec2(e, 0.0), S, dw, dh);
  float kxm = kernelAt(v_local - vec2(e, 0.0), S, dw, dh);
  float kyp = kernelAt(v_local + vec2(0.0, e), S, dw, dh);
  float kym = kernelAt(v_local - vec2(0.0, e), S, dw, dh);
  if (k0 + kxp + kxm + kyp + kym <= 0.0) discard;      // outside the support: nothing to add
  float inv2e = 0.5 / e;
  float dku = (kxp - kxm) * inv2e;                     // d/d(along)
  float dkw = (kyp - kym) * inv2e;                     // d/d(across)
  vec2 perp = vec2(-v_dir.y, v_dir.x);
  vec2 g = v_dir * dku + perp * dkw;                   // back to sim-space x/y
  // |grad k| ~ 1/r: a sub-pixel drop popping in (grow -> 0) reaches ~5.5e4 per sim unit in a 2560-px-tall
  // field, close to the fp16 max (65504). Cap each instance so the additive sum can't overflow to Inf
  // (Inf * 0 -> NaN in the decode and in bilinear filtering). Drops >= 1.2 px stay below ~2.5e3, untouched.
  g = clamp(g, vec2(-16000.0), vec2(16000.0));
  o_color = vec4(k0, g, k0 * bw * hs * ${FIELD_R_SCALE});
}
`;

  // ---------------------------------------------------------------------------------------------
  // Pass 5 — water.fogUpdate   (outer face: R = clear, G = wet film, B = pushed-aside ridge at trail edges;
  //                             inner face: A = clear condensation, written by kind-1 (finger) stamps)
  // ---------------------------------------------------------------------------------------------
  const fogUpdateFrag = C.header + C.lib + `
in vec2 v_uv;
uniform sampler2D u_prev;
uniform vec2 u_texel;          // 1 / fog target size
uniform float u_dt;
uniform float u_time;
uniform float u_aspect;
uniform int u_frame;
uniform float u_refogSpeed;
uniform float u_frontSpeed;    // multiplier on the edge-creep speed, default 1
layout(location = 0) out vec4 o_color;

// Unbiased stochastic rounding to the fp16 grid. Per-frame decrements (~1e-4) are far below the fp16
// spacing near 1.0 (2^-11), so plain rounding would freeze the decay. We pick one of the two
// neighbouring EXACTLY representable fp16 values with the right probability, which is independent of
// how the GPU rounds float32 -> float16.
float quantize16(float v, float rnd) {
  v = clamp(v, 0.0, 1.0);
  if (v < 1.0 / 2048.0) return rnd < v * 2048.0 ? 1.0 / 2048.0 : 0.0;
  float ulp = exp2(floor(log2(v)) - 10.0);
  float lo = floor(v / ulp) * ulp;
  return lo + (rnd < (v - lo) / ulp ? ulp : 0.0);
}

void main() {
  vec4 s = texture(u_prev, v_uv);
  vec4 sl = texture(u_prev, v_uv - vec2(u_texel.x, 0.0));
  vec4 sr = texture(u_prev, v_uv + vec2(u_texel.x, 0.0));
  vec4 sd = texture(u_prev, v_uv - vec2(0.0, u_texel.y));
  vec4 su = texture(u_prev, v_uv + vec2(0.0, u_texel.y));

  float dt = clamp(u_dt, 0.0, 0.25);
  float spd = max(u_refogSpeed, 0.0);
  vec2 p = vec2(v_uv.x * u_aspect, v_uv.y);                 // sim space

  // Slowly evolving low-frequency unevenness: some patches re-mist 4x faster than others.
  float nSlow = fbm(p * 2.2 + vec2(0.0, u_time * 0.004), 3);
  // Static fine-scale roughness of the creeping front (nucleation is uneven).
  float nFront = vnoise(p * 55.0 + 3.1) * 0.65 + vnoise(p * 150.0 + 9.7) * 0.35;

  // R (clear): uniform decay + upwind erosion from less-clear neighbours, i.e. the mist creeps in
  // from the trail edges as a level-set front moving at speed v (sim units / s):
  //   dR/dt = -rate - v * |grad R|_upwind,   |grad R| = (R - min(neighbours)) / texel
  float r = s.r;
  float rate = spd * 0.05 * (0.4 + 1.2 * nSlow);
  float rmin = min(min(sl.r, sr.r), min(sd.r, su.r));
  float drop = max(r - rmin, 0.0);
  float v = spd * 0.0013 * u_frontSpeed * (0.12 + 1.8 * nFront * nFront);
  float erode = min(v * drop / max(u_texel.y, 1e-6) * dt, drop);   // CFL-safe: never below the min neighbour
  r = r - rate * dt - erode;

  // A (inner condensation cleared by a finger): the same creeping front, but slower. The wipe removed the
  // nucleation sites and warmed the glass, so a wiped patch fogs over again in a minute or two.
  float a = s.a;
  float amin = min(min(sl.a, sr.a), min(sd.a, su.a));
  float dropA = max(a - amin, 0.0);
  float vA = 0.5 * v;
  float erodeA = min(vA * dropA / max(u_texel.y, 1e-6) * dt, dropA);
  a = a - 0.4 * rate * dt - erodeA;

  // G (wet film) dries ~6x faster; B (ridge of pushed-aside beads) fades a bit faster than R.
  float wetRate = (spd * 0.05 * 6.0 + 0.015) * (0.5 + nSlow);
  float g = s.g - wetRate * dt;
  // The ridge only means something OUTSIDE the cleared area. Stamps are MAX-blended, so a capsule's ridge
  // band that lands inside the next (overlapping) capsule of the same trail can't be erased by the
  // stamp itself; dissolve it quickly wherever the glass is clear (~0.3 s), keep it where it is misted.
  float ridgeRate = (spd * 0.05 * 1.6 + 0.004) * (0.5 + nSlow) + 3.5 * s.r * s.r;
  float b = s.b - ridgeRate * dt;

  vec3 seedv = vec3(gl_FragCoord.xy, float(u_frame & 1023) + fract(u_time * 1.618) * 97.0);
  o_color = vec4(quantize16(r, hash13(seedv)),
                 quantize16(g, hash13(seedv + vec3(17.0, 41.0, 5.0))),
                 quantize16(b, hash13(seedv + vec3(73.0, 11.0, 29.0))),
                 quantize16(a, hash13(seedv + vec3(29.0, 67.0, 13.0))));
}
`;

  // ---------------------------------------------------------------------------------------------
  // Pass 6 — water.stamp   (capsule; output is MAX-blended onto the fog state)
  // ---------------------------------------------------------------------------------------------
  const stampVert = C.header + `
layout(location = 0) in vec2 a_corner;
layout(location = 1) in vec4 i_seg;      // x0 y0 x1 y1 (sim space)
layout(location = 2) in vec4 i_par;      // r, strength, kind (0 trail / 1 finger), seed
uniform float u_aspect;
uniform vec2 u_fogRes;
out vec2 v_p;                            // sim-space position of the fragment
flat out vec4 v_seg;
flat out vec4 v_par;

void main() {
  vec2 a = i_seg.xy, b = i_seg.zw;
  vec2 d = b - a;
  float L = length(d);
  vec2 ax = L > 1e-7 ? d / L : vec2(1.0, 0.0);
  vec2 pe = vec2(-ax.y, ax.x);
  float r = i_par.x;
  v_seg = i_seg;
  v_par = i_par;
  v_p = a;
  if (!(r > 0.0) || !(i_par.y > 0.0)) {  // also rejects NaN
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  float px = 1.0 / max(u_fogRes.y, 1.0);
  float ext = r * 1.75 + 3.0 * px;       // capsule + edge wobble + pushed-aside ridge band + AA margin
  vec2 c = 0.5 * (a + b);
  vec2 p = c + ax * (a_corner.x * (0.5 * L + ext)) + pe * (a_corner.y * ext);
  v_p = p;
  gl_Position = vec4(p.x / max(u_aspect, 1e-3) * 2.0 - 1.0, p.y * 2.0 - 1.0, 0.0, 1.0);
}
`;

  const stampFrag = C.header + C.lib + `
in vec2 v_p;
flat in vec4 v_seg;
flat in vec4 v_par;
uniform vec2 u_fogRes;
layout(location = 0) out vec4 o_color;

void main() {
  vec2 a = v_seg.xy, ba = v_seg.zw - v_seg.xy;
  float L2 = dot(ba, ba);
  float t = L2 > 1e-14 ? clamp(dot(v_p - a, ba) / L2, 0.0, 1.0) : 0.0;
  float d = length(v_p - a - ba * t);                 // capsule distance to the segment
  vec2 ax = L2 > 1e-14 ? ba * inversesqrt(L2) : vec2(1.0, 0.0);
  vec2 pe = vec2(-ax.y, ax.x);

  float r = max(v_par.x, 1e-6);
  float strength = clamp(v_par.y, 0.0, 1.0);
  float px = 1.0 / max(u_fogRes.y, 1.0);
  // NOTE: the per-stamp seed (v_par.w) is deliberately not used for the edge noise: if the sim gives each
  // per-frame segment its own seed, seed-offset noise would differ between overlapping capsules and the
  // MAX union would show steps at every joint. World-anchored noise already differs from trail to trail.

  vec3 res;
  float wipe;
  if (v_par.z < 0.5) {
    // ---- kind 0: drop trail. Crisp but antialiased edge with a slight wobble along the trail; the noise
    // is anchored in world space so consecutive segments of one trail line up seamlessly.
    float n = vnoise(v_p / r * 0.55 + 61.7) * 0.7 + vnoise(v_p / r * 1.7 + 5.3) * 0.3;
    float rw = r * (0.93 + 0.14 * n);
    float aa = 0.85 * px;
    float prof = 1.0 - smoothstep(rw - aa, rw + aa, d);
    float clear = strength * prof;
    // pushed-aside micro-droplets pile up into a faint denser ridge just outside the trail
    float ridge = smoothstep(rw - aa, rw + 1.5 * px, d) * (1.0 - smoothstep(rw + 0.12 * r, rw + 0.45 * r + 2.0 * px, d));
    res = vec3(clear, clear, strength * 0.75 * ridge);
    wipe = 0.0;
  } else {
    // ---- kind 1: finger wipe. The finger is in the room: it only wipes the condensation on the INNER
    // face (A). Fully clear with a slightly soft edge; the left-over film is smeared into striations
    // parallel to the stroke (slightly less clear streaks). The across-coordinate is measured from the segment's own
    // centre line, so consecutive (slightly rotated) segments of one stroke agree where they overlap;
    // variation along the stroke comes from an isotropic world-space noise (seam-free).
    float n = vnoise(v_p / r * 0.9 + 17.3);
    float rw = r * (0.96 + 0.08 * n);
    float soft = max(0.1 * r, 1.5 * px);
    float prof = 1.0 - smoothstep(rw - soft, rw + 0.5 * soft, d);
    float across = dot(v_p - a, pe) / r;
    // striation periods stay >= ~2.5 fog texels for a default finger (no aliasing into coarse brush marks)
    float stri = vnoise(vec2(across * 4.0, 0.5)) * 0.6 + vnoise(vec2(across * 9.0 + 3.7, 4.5)) * 0.4;
    float vr = vnoise(v_p / r * 0.7 + 41.0);
    float film = smoothstep(0.3, 0.8, stri * (0.6 + 0.8 * vr));
    res = vec3(0.0);                      // the outer face (mist, film, ridge) is out of reach
    wipe = strength * prof * (0.8 + 0.2 * (1.0 - film));
  }
  if (max(max(res.r, res.g), max(res.b, wipe)) <= 0.0) discard;
  o_color = vec4(res, wipe);              // MAX blend: trails (A = 0) never touch the inner face
}
`;

  RG.shaders.water = {
    field: {
      vert: fieldVert,
      frag: fieldFrag,
      defaults: { u_support: 1.35, u_irregularity: 1.0, u_sag: 1.0 },
    },
    fogUpdate: {
      frag: fogUpdateFrag,
      defaults: { u_frontSpeed: 1.0 },
    },
    stamp: {
      vert: stampVert,
      frag: stampFrag,
      defaults: {},
    },
  };
})();
