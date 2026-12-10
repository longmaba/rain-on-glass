/* Rain on Glass — post-processing shaders (app module).
 *
 * RG.shaders.post = { bloomPrefilter, bloomDown, bloomUp, final }
 *
 * Bloom (pass 8) follows Jimenez, "Next Generation Post Processing in Call of Duty: Advanced Warfare"
 * (SIGGRAPH 2014): a 13-tap downsample chain from W/2 to W/64 (6 levels), then a 9-tap tent upsample that
 * adds each upsampled level onto the matching downsample level. The first downsample (prefilter) applies
 * a Karis average on its five 2x2 boxes to suppress single-pixel fireflies (sparkles in drops!) and then
 * a soft-knee threshold. Everything stays in linear HDR.
 *
 * Final (pass 9): lateral chromatic aberration (quadratic in field height), bloom add, exposure, vignette
 * (cos^4 law plus optical fall-off), saturation, ACES (fitted) with a hue-preserving luminance toe, sRGB
 * encode, veiling-glare pedestal, shadow-weighted sensor noise in display space and TPDF dither.
 */
window.RG = window.RG || {};
RG.shaders = RG.shaders || {};

(function () {
  'use strict';
  const C = RG.shaders.common;
  const H = C.header + C.lib;

  // NaN/Inf guard via the exponent bits: robust even if the driver compiles isnan() away under
  // fast-math. Half-float targets turn anything > 65504 into +Inf, so clamp below that too.
  const sanitize = `
bool rgNonFinite(float x) { return (floatBitsToUint(x) & 0x7f800000u) == 0x7f800000u; }
vec3 rgSanitize(vec3 c) {
  if (rgNonFinite(c.r) || rgNonFinite(c.g) || rgNonFinite(c.b)) return vec3(0.0);
  return clamp(c, 0.0, 60000.0);
}
`;

  // ---------------------------------------------------------------------------------------------
  // Pass 8a: prefilter = 13-tap downsample of the full-res HDR (W x H -> W/2) with a Karis average on
  // the five 4-tap boxes, followed by a soft-knee threshold (quadratic knee around the threshold).
  //
  // Karis weight = 1 / (1 + luma / u_karisLuma). The classic form (u_karisLuma = 1) compresses every
  // bright feature, and because a feature's share of each box depends on its sub-pixel position, the
  // bloom of a drifting 1-px light (e.g. a sparkle inside a sliding drop) pulsed by +-10 % frame to frame
  // (measured: out/app/bloomstab.js). With u_karisLuma = 32 ordinary lights (box luma up to ~30) stay
  // nearly linear and stable (<0.5 % pulsing) while extreme spikes (1e3..1e4) are still compressed
  // relative to ordinary lights (out/app/bloomgain.js), which is what keeps fireflies from flashing.
  // ---------------------------------------------------------------------------------------------
  const bloomPrefilter = {
    frag: H + sanitize + `
uniform sampler2D u_src;       // hdrTex (full resolution)
uniform vec2 u_srcTexel;       // 1 / hdrTex size
uniform float u_bloomThreshold;
uniform float u_bloomKnee;     // absolute knee width (threshold +- knee is blended quadratically)
uniform float u_karisLuma;     // luminance at which a box's Karis weight halves
in vec2 v_uv;
layout(location = 0) out vec4 o_color;

vec3 tap(vec2 o) { return rgSanitize(texture(u_src, v_uv + o * u_srcTexel).rgb); }
float karis(vec3 c) { return 1.0 / (1.0 + luma(c) / max(u_karisLuma, 1e-3)); }

void main() {
  // 13 taps; each bilinear tap already averages 2x2 source texels.
  vec3 a = tap(vec2(-2.0,  2.0)), b = tap(vec2(0.0,  2.0)), c = tap(vec2(2.0,  2.0));
  vec3 d = tap(vec2(-2.0,  0.0)), e = tap(vec2(0.0,  0.0)), f = tap(vec2(2.0,  0.0));
  vec3 g = tap(vec2(-2.0, -2.0)), h = tap(vec2(0.0, -2.0)), i = tap(vec2(2.0, -2.0));
  vec3 j = tap(vec2(-1.0,  1.0)), k = tap(vec2(1.0,  1.0));
  vec3 l = tap(vec2(-1.0, -1.0)), m = tap(vec2(1.0, -1.0));

  // Five overlapping 2x2 boxes (weights 0.5 centre, 0.125 each corner), Karis-weighted.
  vec3 b0 = (j + k + l + m) * 0.25;
  vec3 b1 = (a + b + d + e) * 0.25;
  vec3 b2 = (b + c + e + f) * 0.25;
  vec3 b3 = (d + e + g + h) * 0.25;
  vec3 b4 = (e + f + h + i) * 0.25;
  float w0 = 0.500 * karis(b0);
  float w1 = 0.125 * karis(b1);
  float w2 = 0.125 * karis(b2);
  float w3 = 0.125 * karis(b3);
  float w4 = 0.125 * karis(b4);
  vec3 col = (b0 * w0 + b1 * w1 + b2 * w2 + b3 * w3 + b4 * w4) / max(w0 + w1 + w2 + w3 + w4, 1e-6);

  // Soft-knee threshold on the brightest channel (keeps hue of saturated lights).
  float br = max(col.r, max(col.g, col.b));
  float knee = max(u_bloomKnee, 1e-4);
  float soft = clamp(br - u_bloomThreshold + knee, 0.0, 2.0 * knee);
  soft = soft * soft / (4.0 * knee);
  float contrib = max(soft, br - u_bloomThreshold) / max(br, 1e-4);
  o_color = vec4(col * contrib, 1.0);
}
`,
    defaults: { u_bloomThreshold: 1.0, u_bloomKnee: 0.5, u_karisLuma: 32.0 },
  };

  // ---------------------------------------------------------------------------------------------
  // Pass 8b: 13-tap downsample (no Karis: fireflies were already handled by the prefilter).
  // ---------------------------------------------------------------------------------------------
  const bloomDown = {
    frag: H + `
uniform sampler2D u_src;
uniform vec2 u_srcTexel;
in vec2 v_uv;
layout(location = 0) out vec4 o_color;

vec3 tap(vec2 o) { return texture(u_src, v_uv + o * u_srcTexel).rgb; }

void main() {
  vec3 a = tap(vec2(-2.0,  2.0)), b = tap(vec2(0.0,  2.0)), c = tap(vec2(2.0,  2.0));
  vec3 d = tap(vec2(-2.0,  0.0)), e = tap(vec2(0.0,  0.0)), f = tap(vec2(2.0,  0.0));
  vec3 g = tap(vec2(-2.0, -2.0)), h = tap(vec2(0.0, -2.0)), i = tap(vec2(2.0, -2.0));
  vec3 j = tap(vec2(-1.0,  1.0)), k = tap(vec2(1.0,  1.0));
  vec3 l = tap(vec2(-1.0, -1.0)), m = tap(vec2(1.0, -1.0));
  // Weights sum to 1: 0.125 centre + 4*0.03125 corners + 4*0.0625 edges + 4*0.125 inner.
  vec3 col = e * 0.125
           + (a + c + g + i) * 0.03125
           + (b + d + f + h) * 0.0625
           + (j + k + l + m) * 0.125;
  o_color = vec4(col, 1.0);
}
`,
  };

  // ---------------------------------------------------------------------------------------------
  // Pass 8c: 9-tap tent upsample of u_src (the smaller level), added onto u_base (the matching
  // downsample level, same size as the target). Tent radius = u_bloomRadius source texels: 1.0 gives
  // a 3x3-texel tent in source space (~6x6 target texels), the CoD default.
  // ---------------------------------------------------------------------------------------------
  const bloomUp = {
    frag: H + `
uniform sampler2D u_src;
uniform sampler2D u_base;
uniform vec2 u_srcTexel;
uniform float u_bloomRadius;
in vec2 v_uv;
layout(location = 0) out vec4 o_color;

void main() {
  vec2 o = u_srcTexel * u_bloomRadius;
  vec3 s = texture(u_src, v_uv).rgb * 4.0;
  s += (texture(u_src, v_uv + vec2( o.x, 0.0)).rgb +
        texture(u_src, v_uv + vec2(-o.x, 0.0)).rgb +
        texture(u_src, v_uv + vec2(0.0,  o.y)).rgb +
        texture(u_src, v_uv + vec2(0.0, -o.y)).rgb) * 2.0;
  s += texture(u_src, v_uv + vec2( o.x,  o.y)).rgb +
       texture(u_src, v_uv + vec2(-o.x,  o.y)).rgb +
       texture(u_src, v_uv + vec2( o.x, -o.y)).rgb +
       texture(u_src, v_uv + vec2(-o.x, -o.y)).rgb;
  o_color = vec4(texture(u_base, v_uv).rgb + s * (1.0 / 16.0), 1.0);
}
`,
    defaults: { u_bloomRadius: 1.0 },
  };

  // ---------------------------------------------------------------------------------------------
  // Pass 9: final composite to the default framebuffer.
  // ---------------------------------------------------------------------------------------------
  const final = {
    frag: H + sanitize + `
uniform sampler2D u_hdr;
uniform sampler2D u_bloomTex;
uniform vec2 u_res;
uniform float u_aspect;
uniform int u_frame;
uniform float u_exposure;
uniform float u_bloom;
uniform float u_grain;
uniform float u_vignette;
uniform float u_chromatic;
uniform float u_saturation;
// Tuning (defaults below)
// u_bloomGain: bloom chain -> scene. The 6 summed levels carry ~6x the prefiltered (above-threshold)
// energy. 0.12 gives the brightest bokeh a soft halo without veiling the dark areas. (A threshold of 2.0
// with gain 0.25 was tried with the scene's 16x source cap: defocused discs still peak at ~3.4 in hdrTex,
// so only in-drop sparkles passed and the halo around the headlight mass dropped from +2.7 % to +0.6 %.
// out/impl_app/a4/.)
uniform float u_bloomGain;
uniform float u_caCorner;      // red-blue separation (uv length) at the frame corner for u_chromatic = 1
// u_vignetteTan: tan(half vertical FOV) for the cos^4 law. 0.38 (wider than the optics camera's 0.3)
// stands in for the extra optical vignetting of a wide-open lens. See the vignette block for the EV numbers.
uniform float u_vignetteTan;
uniform float u_grainGain;     // grain std-dev (display units) for u_grain = 1 in the shadows
uniform float u_blackLift;     // veiling-glare pedestal (display units): 0.015 lifts the black floor ~4 codes
in vec2 v_uv;
layout(location = 0) out vec4 o_color;

void main() {
  vec2 uv = v_uv;
  vec2 d = uv - 0.5;

  // --- Lateral chromatic aberration: scale each channel's lookup about the centre. Red and blue move in
  // opposite directions; green stays put (it carries most of the luminance, so the picture itself does not
  // shift). The magnification difference grows with image height (rn = 0 at the centre, 1 at the corner),
  // so the displacement is quadratic in the radius: a real lens shows almost no lateral colour mid-field
  // (where a linear model put magenta centres into 1-2 px dark beads) and fringes mostly near the corners.
  // u_caCorner is the total red-to-blue separation (uv length) at the corner for u_chromatic = 1. Scaling
  // about the centre is isotropic in pixels, whatever the aspect.
  float rn = length(d * vec2(u_aspect, 1.0)) / length(vec2(u_aspect, 1.0) * 0.5);
  float k = u_chromatic * u_caCorner * 0.70710678 * rn;
  vec3 hdr;
  hdr.r = texture(u_hdr, 0.5 + d * (1.0 - k)).r;
  hdr.g = texture(u_hdr, uv).g;
  hdr.b = texture(u_hdr, 0.5 + d * (1.0 + k)).b;
  hdr = rgSanitize(hdr);

  vec3 bloom = rgSanitize(texture(u_bloomTex, uv).rgb);
  vec3 col = hdr + bloom * (u_bloom * u_bloomGain);
  col *= u_exposure;

  // --- Vignetting. Natural fall-off is cos^4(theta); p is the position in units of the half frame
  // height, theta = atan(|p| * tan(halfFovY)). A fast lens wide open adds optical vignetting of the same
  // order, so the factor is cos^4 raised to 2 * u_vignette: 0 = none, 0.5 = cos^4 (corner 0.39 = -1.36 EV
  // at u_vignetteTan 0.38), 1 = -2.7 EV. Scene's cat's-eye darkening of corner discs adds to this.
  vec2 p = d * vec2(u_aspect, 1.0) * 2.0;
  float t2 = dot(p, p) * u_vignetteTan * u_vignetteTan;   // tan^2(theta)
  float cos4 = 1.0 / ((1.0 + t2) * (1.0 + t2));
  col *= pow(cos4, 2.0 * max(u_vignette, 0.0));

  // --- Saturation in linear light, then tonemap + encode.
  float L = luma(col);
  col = max(mix(vec3(L), col, u_saturation), 0.0);
  // Hill's ACES fit applied per channel has a toe that crosses zero near 0.0033 and multiplies channel
  // ratios in the shadows (R/B 2.5 in -> ~10 out: rust-brown blacks). Below ~0.3 display we instead tone
  // map the luminance and scale the colour by it (hue kept), and blend to the per-channel curve (its
  // shoulder desaturates highlights as film does) between 0.03 and 0.3. Grey maps identically.
  vec3 tc = acesFitted(col);
  float Y = luma(col);
  float tY = luma(acesFitted(vec3(Y)));
  vec3 tl = saturate(col * (tY / max(Y, 1e-6)));
  col = linearToSrgb(mix(tl, tc, smoothstep(0.03, 0.3, tY)));
  // Veiling glare (lens flare floor): a small pedestal in display space.
  col = col * (1.0 - u_blackLift) + u_blackLift;

  // --- Sensor noise in display space (after the pedestal, so dark excursions are not clipped). Roughly
  // Gaussian (sum of 6 uniforms per channel), mostly luminance with some chroma noise. A high-ISO night
  // frame is noisiest in the shadows and clean in the highlights: full amplitude below ~0.15 display,
  // falling to a quarter above ~0.8. At the very bottom a camera's tone-curve toe compresses the noise
  // again (0.45x at the pedestal, full by 0.09), so the black floor does not turn into clipped
  // salt-and-pepper (measured: 3.7 % of R01 pixels clipped to 0 without it, 0.5 % with it).
  vec2 fc = gl_FragCoord.xy;
  float fr = float(u_frame & 1023);
  vec3 h1 = hash32(fc + fr * vec2(37.17, 17.73));
  vec3 h2 = hash32(fc.yx * 1.31 + fr * vec2(13.71, 61.93) + 9.1);
  vec3 gch = (h1 + h2 - 1.0) * 2.449;            // per-channel, zero mean, unit variance (triangular)
  float gm = (gch.r + gch.g + gch.b) * 0.57735;  // monochrome, unit variance
  vec3 grain = vec3(gm) * 0.9 + gch * 0.6;
  float Ld = luma(col);
  float bell = mix(1.0, 0.25, smoothstep(0.15, 0.8, Ld)) * mix(0.45, 1.0, smoothstep(u_blackLift, 0.09, Ld));
  col += grain * (u_grain * u_grainGain * bell);

  // --- TPDF dither, +-1 LSB of an 8-bit display (decorrelated from the grain).
  float n1 = ignFrame(fc, u_frame);
  float n2 = hash12(fc * 0.913 + fr * 3.7 + 71.3);
  col += (n1 + n2 - 1.0) * (1.0 / 255.0);

  o_color = vec4(saturate(col), 1.0);
}
`,
    defaults: { u_bloomGain: 0.12, u_caCorner: 0.004, u_vignetteTan: 0.38, u_grainGain: 0.04, u_blackLift: 0.015 },
  };

  /* ------------------------------------------------------------------------------------------------
   * Layer view (debug / explainer): shows ONE intermediate layer instead of the final image.
   *   u_viewMode 1 = scene (sharp HDR city), 2 = bokeh (defocused city), 3 = mist (fog state),
   *              4 = water (drop field as a normal map), 5 = composite without post (hdrTex).
   * ------------------------------------------------------------------------------------------------ */
  const view = {
    frag: C.header + C.lib + `
in vec2 v_uv;
uniform sampler2D u_scene;
uniform sampler2D u_bokeh;
uniform sampler2D u_fog;
uniform sampler2D u_field;
uniform sampler2D u_hdr;
uniform int u_viewMode;
uniform float u_exposure;
uniform float u_fogAmount;
uniform float u_support;
layout(location = 0) out vec4 o_color;

vec3 display(vec3 hdr) { return linearToSrgb(acesFitted(max(hdr, 0.0) * u_exposure)); }

void main() {
  vec3 col;
  if (u_viewMode == 1) {
    col = display(texture(u_scene, v_uv).rgb);
  } else if (u_viewMode == 2) {
    col = display(texture(u_bokeh, v_uv).rgb);
  } else if (u_viewMode == 3) {
    vec4 fs = texture(u_fog, v_uv);
    float dens = max(u_fogAmount, 0.35) * (1.0 - clamp(fs.r, 0.0, 1.0));
    float wet = clamp(fs.g, 0.0, 1.0);
    col = vec3(0.02, 0.025, 0.035) + vec3(0.78, 0.84, 0.92) * dens * (0.85 + 0.15 * vnoise(gl_FragCoord.xy * 0.4))
        + vec3(0.05, 0.42, 0.55) * wet * 0.6;
  } else if (u_viewMode == 4) {
    vec4 fld = texture(u_field, v_uv);
    float S = max(u_support, 1.05);
    float T = pow(1.0 - 1.0 / (S * S), 3.0);
    float F = fld.r;
    float w = max(fwidth(F), 1e-4);
    float cov = smoothstep(T - w, T + w, F);
    vec2 g = fld.gb * 0.018;
    g *= 1.0 / max(1.0, length(g) * 0.7);
    vec3 n = normalize(vec3(-g, 1.0));
    vec3 nm = n * 0.5 + 0.5;                                     // classic normal-map colours
    float lit = 0.55 + 0.45 * max(dot(n, normalize(vec3(-0.5, 0.6, 0.65))), 0.0);
    col = mix(vec3(0.012, 0.016, 0.03), nm * lit, cov);
  } else {
    col = display(texture(u_hdr, v_uv).rgb);
  }
  o_color = vec4(saturate(col), 1.0);
}
`,
    defaults: { u_viewMode: 5, u_support: 1.35 },
  };

  RG.shaders.post = { bloomPrefilter, bloomDown, bloomUp, final, view };
})();
