/* Rain on Glass — out-of-focus versions of the scene (scene agent).
 *
 *   RG.shaders.blur.bokeh  pass 2: lens-defocus gather (disc, cat's-eye, rim, longitudinal CA)
 *   RG.shaders.blur.down   pass 3: dual-Kawase downsample (5 taps)  (Bjorge 2015)
 *   RG.shaders.blur.up     pass 3: dual-Kawase upsample   (8 taps)
 *
 * All outputs are linear HDR radiance (no tonemapping).
 */
window.RG = window.RG || {};
RG.shaders = RG.shaders || {};

(function () {
  'use strict';
  const C = RG.shaders.common;

  /* ------------------------------------------------------------------------------------------------
   * Bokeh gather.
   *
   * Every output pixel averages u_src (at mip u_srcLod) over the lens aperture projected onto the
   * screen: a disc of radius u_radius (uv-y units; x is divided by the aspect so it stays round).
   *
   *  - Sampling: Vogel / golden-angle spiral, sample i at radius sqrt((i+0.5)/N). It is the most even
   *    point set for a disc, so a point light becomes a flat, crisp-edged disc instead of a blob. The
   *    whole spiral is rotated per pixel by interleaved gradient noise: neighbouring pixels see
   *    differently rotated patterns, which turns the fixed "dot pattern" of the taps into fine noise.
   *    Each tap's bilinear footprint is matched to the disc area it stands for (mip level >= u_srcLod,
   *    see "footprint matching"), which keeps that noise invisible at 96 taps.
   *  - Edge taps (beyond RIM_R0 from the nearer edge: the aperture rim or the cat's-eye cut) take two
   *    fetches, rotated +-half the local tap spacing, at a finer mip (rounded to a whole level so the
   *    trilinear fetch reads one level). The disc edge is where sparse sampling shows (ragged, hairy
   *    edges); this doubles the angular density there and gives a 1-3 px edge like a real defocused
   *    point light.
   *  - Weights: uniform, plus a slight boost toward the rim (real wide-open lenses show a faint brighter
   *    edge, the "soap bubble" / onion-ring look).
   *  - Cat's-eye (optical vignetting): a second disc of the same radius is intersected with the
   *    aperture. It is shifted toward the frame centre by u_catsEye * u_catsEyeK * radius * fr (fr =
   *    field position, 1 at the corner), faded in over 10-60% of the field so the centre stays round,
   *    as on a real fast lens wide open. Samples outside the intersection are rejected, so discs turn
   *    lemon-shaped toward the corners (width/height ~0.6 at the corner for the default u_catsEye 0.6).
   *    The clipped aperture also passes less light: the result is darkened by half the clipped
   *    fraction of the weight (corner ~0.7x; the post vignette models the rest of the fall-off).
   *  - Longitudinal chromatic aberration (secondary spectrum of an achromat, background side of
   *    focus): the rim taps weight the channels differently, green up at the very edge and red + blue
   *    up just inside it, with per-channel normalisation. Bright discs get a thin green outer fringe
   *    and a magenta inner rim, while flat areas keep their exact colour. No extra fetches.
   * ------------------------------------------------------------------------------------------------ */
  const bokeh = C.header + C.lib + `
uniform sampler2D u_src;
uniform float u_srcLod;        // mip level to gather from (contract: 1.0)
uniform float u_radius;        // disc radius, uv-y units
uniform vec2  u_srcSize;       // px of u_src level 0
uniform float u_aspect;
uniform float u_catsEye;       // 0..1
uniform float u_catsEyeK;      // clip offset (aperture radii) at the frame corner for u_catsEye = 1
uniform int   u_bokehSamples;  // 32..192
uniform float u_bokehRim;      // rim emphasis (extra weight at the edge)
uniform float u_bokehCA;       // longitudinal CA: rim channel-weight split (0 = off, ~0.3 subtle)
uniform float u_bokehLodFit;   // 1: raise the gather mip to match the tap density (see below), 0: off
uniform float u_bokehRimLod;   // rim taps fetch ~this many mip levels finer than the interior taps

in vec2 v_uv;
layout(location = 0) out vec4 o_color;

const float RIM_R0 = 0.85;     // taps this close to an edge (aperture or cat's-eye cut) are "rim" taps (2 fetches)

void main() {
  float lod = max(u_srcLod, 0.0);
  float R = max(u_radius, 0.0);
  vec2 srcSize = max(u_srcSize, vec2(1.0));
  float aspect = max(u_aspect, 1e-3);

  // Radius under ~half a source texel: nothing to blur.
  if (R * srcSize.y < 0.5) {
    o_color = vec4(textureLod(u_src, v_uv, 0.0).rgb, 1.0);
    return;
  }

  int n = clamp(u_bokehSamples, 8, 192);
  float fn = float(n);
  vec2 rs = vec2(R / aspect, R);             // disc radius in uv units

  // Footprint matching: each tap must cover the disc area it represents (A / N), otherwise a
  // point light becomes a ring of separate dots / ragged noise. A bilinear tap at mip L covers
  // ~4^L texels, so the level needed is 0.5 * log2(A / N). u_srcLod is the base level; it is only
  // raised when the tap density is too low (96 taps over a 14 px radius at half res -> ~1.4).
  float rpx = R * srcSize.y;
  float lodFit = 0.5 * log2(PI * rpx * rpx / fn);
  lod = mix(lod, max(lod, lodFit), saturate(u_bokehLodFit));
  // Rim taps are twice as dense along the edge, so they can use a footprint ~1.5x smaller: the disc
  // edge is set by the rim taps' footprint, and a real defocused point has a 1-3 px edge. The level is
  // rounded to a whole mip: with no fractional part the trilinear fetch reads one level, not two,
  // which makes the sharper rim cheaper than the old one (96 taps, R = 14 px: lod 1.38 -> rim lod 1).
  float lodR = max(floor(lod - u_bokehRimLod + 0.5), 0.0);

  // Cat's-eye: centre of the clipping disc in unit-aperture space. The offset is the pixel's offset
  // from the frame centre, normalised so the frame corner is 1, pointing toward the centre.
  vec2 dc = (v_uv - 0.5) * vec2(aspect, 1.0);
  float cornerLen = 0.5 * sqrt(aspect * aspect + 1.0);
  float fr = length(dc) / cornerLen;
  vec2 ce = -dc / max(length(dc), 1e-5) * (clamp(u_catsEye, 0.0, 1.0) * u_catsEyeK * fr * smoothstep(0.1, 0.6, fr));

  // Per-pixel rotation of the spiral (static IGN: no temporal flicker without TAA).
  float rot = ign(gl_FragCoord.xy) * TAU;
  vec2 dir = vec2(cos(rot), sin(rot));
  const float cg = -0.73736887807;           // cos(GOLDEN_ANGLE)
  const float sg = 0.67549029426;            // sin(GOLDEN_ANGLE)
  mat2 rotGA = mat2(cg, sg, -sg, cg);

  float rim = max(u_bokehRim, 0.0);
  float ca = clamp(u_bokehCA, 0.0, 0.9);
  // rim sub-taps: half the local tap spacing (~sqrt(PI / N) in the unit disc) either side
  float dl = 0.5 * sqrt(PI / fn);
  mat2 rP = rot2(dl), rM = rot2(-dl);

  vec3 sum = vec3(0.0);
  vec3 wsum = vec3(0.0);
  float wall = 0.0;                           // unclipped (green) weight: optical vignetting
  for (int i = 0; i < 192; i++) {
    if (i >= n) break;
    float r = sqrt((float(i) + 0.5) / fn);
    vec2 s = dir * r;
    dir = rotGA * dir;                        // incremental golden-angle rotation (no sin/cos per tap)

    // Flat disc + faint bright rim (the smoothstep keeps the rim soft-edged).
    float w = 1.0 + rim * smoothstep(0.72, 1.0, r);

    // Normalised distance to the nearer edge: the aperture (r = 1) or the vignetting stop (|e| = 1,
    // the cat's-eye cut). Both edges get the dense, sharp rim treatment.
    vec2 e = s - ce;
    float re = max(r, length(e));
    if (re > RIM_R0) {
      // rim tap: two half-weight fetches at +-dl; channel weights carry the CA colour signature
      float t = (re - RIM_R0) / (1.0 - RIM_R0);
      float m = ca * (2.0 * smoothstep(0.3, 0.95, t) - 1.0);   // -ca (magenta) inside .. +ca (green) at the edge
      vec3 wc = (0.5 * w) * vec3(1.0 - m, 1.0 + m, 1.0 - m);
      vec2 sa = rP * s, sb = rM * s;
      vec2 ea = sa - ce, eb = sb - ce;
      if (dot(ea, ea) <= 1.0) { sum += textureLod(u_src, v_uv + sa * rs, lodR).rgb * wc; wsum += wc; }
      if (dot(eb, eb) <= 1.0) { sum += textureLod(u_src, v_uv + sb * rs, lodR).rgb * wc; wsum += wc; }
      wall += 2.0 * wc.g;
    } else {
      sum += textureLod(u_src, v_uv + s * rs, lod).rgb * w;
      wsum += vec3(w);
      wall += w;
    }
  }

  // per-channel normalisation by the accepted weight
  vec3 col = min(wsum.r, min(wsum.g, wsum.b)) > 1e-4 ? sum / wsum : textureLod(u_src, v_uv, lod).rgb;
  // optical vignetting: the clipped aperture passes less light (half of it here, see header)
  col *= mix(1.0, wsum.g / max(wall, 1e-4), 0.5);
  o_color = vec4(max(col, vec3(0.0)), 1.0);
}
`;

  /* ------------------------------------------------------------------------------------------------
   * Dual-Kawase ("dual filtering", M. Bjorge, SIGGRAPH 2015).
   * down: render target is half the size of u_src. The centre tap (bilinear = 2x2 box) is weighted 4,
   *       four diagonal taps at +-1 source texel (each a bilinear 2x2 box) weight 1 -> 4x4 footprint.
   * up:   render target is twice the size of u_src. Eight bilinear taps on a diamond (edges weight 1 at
   *       +-1 source texel, diagonals weight 2 at +-0.5) -> smooth tent-like reconstruction.
   * Weights sum to 1 in both, so the mean (energy) is preserved at every level.
   * u_kawaseOffset scales the tap spread (1 = the reference filter).
   * ------------------------------------------------------------------------------------------------ */
  const down = C.header + C.lib + `
uniform sampler2D u_src;
uniform vec2 u_srcTexel;       // 1 / size of u_src in px
uniform float u_kawaseOffset;
in vec2 v_uv;
layout(location = 0) out vec4 o_color;
void main() {
  vec2 o = u_srcTexel * max(u_kawaseOffset, 0.0);
  vec3 s = texture(u_src, v_uv).rgb * 4.0;
  s += texture(u_src, v_uv + vec2(-o.x, -o.y)).rgb;
  s += texture(u_src, v_uv + vec2( o.x, -o.y)).rgb;
  s += texture(u_src, v_uv + vec2(-o.x,  o.y)).rgb;
  s += texture(u_src, v_uv + vec2( o.x,  o.y)).rgb;
  o_color = vec4(max(s * 0.125, vec3(0.0)), 1.0);
}
`;

  const up = C.header + C.lib + `
uniform sampler2D u_src;
uniform vec2 u_srcTexel;       // 1 / size of u_src in px
uniform float u_kawaseOffset;
in vec2 v_uv;
layout(location = 0) out vec4 o_color;
void main() {
  vec2 h = u_srcTexel * 0.5 * max(u_kawaseOffset, 0.0);     // "half pixel" of the source
  vec3 s = texture(u_src, v_uv + vec2(-2.0 * h.x, 0.0)).rgb;
  s += texture(u_src, v_uv + vec2( 2.0 * h.x, 0.0)).rgb;
  s += texture(u_src, v_uv + vec2(0.0, -2.0 * h.y)).rgb;
  s += texture(u_src, v_uv + vec2(0.0,  2.0 * h.y)).rgb;
  s += texture(u_src, v_uv + vec2(-h.x,  h.y)).rgb * 2.0;
  s += texture(u_src, v_uv + vec2( h.x,  h.y)).rgb * 2.0;
  s += texture(u_src, v_uv + vec2( h.x, -h.y)).rgb * 2.0;
  s += texture(u_src, v_uv + vec2(-h.x, -h.y)).rgb * 2.0;
  o_color = vec4(max(s / 12.0, vec3(0.0)), 1.0);
}
`;

  RG.shaders.blur = {
    bokeh: {
      frag: bokeh,
      defaults: {
        u_srcLod: 1.0, u_radius: 0.032, u_srcSize: [800, 450], u_aspect: 16 / 9, u_catsEye: 0.6,
        u_bokehSamples: 96, u_bokehRim: 0.3, u_bokehCA: 0.3, u_bokehLodFit: 1.0, u_bokehRimLod: 0.6, u_catsEyeK: 1.55,
      },
    },
    down: { frag: down, defaults: { u_srcTexel: [1 / 800, 1 / 450], u_kawaseOffset: 1.0 } },
    up: { frag: up, defaults: { u_srcTexel: [1 / 200, 1 / 112], u_kawaseOffset: 1.0 } },
  };
})();
