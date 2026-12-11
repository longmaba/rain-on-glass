/* Rain on Glass — glass composite (optics agent).
 *
 *   RG.shaders.glass.composite   pass 7: water drops + mist + clear glass  ->  HDR linear
 *
 * Optical model, per pixel (camera space: x right, y up, +z from the room OUT through the window):
 *   - The camera ray V (slight perspective) crosses the flat glass; drops sit on the OUTSIDE face.
 *     Through the flat faces the net direction inside the water is refract(V, -z, 1/ior).
 *   - It leaves the drop through the CURVED surface (normal from the decoded height slope) into the
 *     outside air. Beyond the critical angle (~48.6 deg for ior 1.333) that is total internal
 *     reflection: the outer ring of every drop whose contact angle exceeds it is TIR and shows the dim
 *     room / trapped light = the dark rim. Just inside it the exit ray grazes and the whole scene is
 *     squeezed into a thin band (the bright inner line).
 *   - The exit direction's deviation from the undeviated ray (equidistant-fisheye angles) offsets the
 *     lookup into the SHARP scene: a convex drop flips and minifies the city (a tiny fisheye lens).
 *     The mip level follows the screen-space footprint of that lookup, so big drops show a crisp
 *     image and tiny beads an averaged colour (no sparkle aliasing).
 *     sceneTex only covers the camera's FOV, but a drop sees ~+-40 deg. Lookups past its top edge show
 *     the city-lit cloud deck (the lower part of each drop), past its bottom edge the dim street right
 *     under the window (the upper part), never a mirrored copy of the frame.
 *   - The camera only ever sees the curved surface from INSIDE the water, as a concave mirror. So the
 *     room lamp shows up as the internally reflected ray Rroom heading back to the lamp: a glint on the
 *     side of the drop AWAY from the lamp. A front-surface glint on the lamp's side would put the drop
 *     on the room side of the glass. Lightning is outside: it only reaches the camera by transmission,
 *     through the flash-lit deck seen in the lower part of each drop.
 *   - Outside drops: micro-droplet mist (blur + forward-scatter glow + desaturation + static
 *     micro-texture), cleared trails with a re-misting front and denser rim, a thin wet film with
 *     streaky refraction.
 *   - The composite stops at the outer face: its alpha is how much of the outer face is wet (drops, film).
 *
 *   RG.shaders.glass.inner    pass 7c: the INNER (room-side) face, over everything outside  ->  HDR linear
 *   - Condensation (a warm room behind a cold pane): it scatters what is just behind the glass (the drops,
 *     their trails, the outer mist) into a soft blur (u_outerBlur, a few px: the pane is only ~5 mm thick)
 *     and the far city into a wide glow, and back-scatters the room light (the lit veil). Patchy, heavier
 *     near the frame and low on the pane, cleared only by a finger (fog-state A), fogging over again from
 *     the edges. Where it is thick the drops are soft shapes behind fogged glass; a wipe shows them crisp.
 *   - Glass dirt, and the unbent reflection of the room. The outer face adds its own reflection only where
 *     it is dry (glass-water reflects ~10x less than glass-air).
 *
 * Field decode (see water.js): F = sum k, grad F exact, A = sum k * r * hs (hs < 1 thins receding tails).
 * The edge level T = (1 - 1/S^2)^3 is derived here from u_support (shared name and default with
 * water.field, S = 1.35 -> T = 0.0927), so the two can't drift apart.  F < T is dry. Otherwise the
 * per-drop normalised radius^2 is rho2 = (1 - F^(1/3)) / (1 - T^(1/3))  (= S^2 (1 - F^(1/3)) for the
 * matched threshold), mapped onto a spherical cap with contact angle theta:
 *   h = r_loc * (sqrt(R'^2 - rho2) - cot(theta)),   R' = 1/sin(theta),  r_loc = A / F
 *   grad h = dh/dF * grad F,   dh/dF = r_loc / (6 F^(2/3) (1 - T^(1/3)) sqrt(R'^2 - rho2))
 * An isolated drop is an exact spherical cap with edge slope tan(theta). Where drops overlap F > 1,
 * rho2 goes negative and the cap continues smoothly (no plateau): the slope keeps following grad F.
 */
window.RG = window.RG || {};
RG.shaders = RG.shaders || {};

(function () {
  const C = RG.shaders.common;

  // Shared by glass.composite and glass.inner (each declares u_lightning, u_sceneSharp, u_sceneFog,
  // u_fogWide, u_mistBackscatter and u_fogBrightness before this).
  const SHARED = `
const vec3 LAMP_DIR = vec3(-0.5722, 0.5168, -0.6368);      // toward the room lamp: upper-left, behind the camera
const vec3 LAMP_COL = vec3(1.0, 0.68, 0.40);
const vec3 COOL_DIR = vec3(0.7400, -0.2000, -0.6422);      // faint cool source (a screen / other window)

// Dim interior seen in reflections. d = unit direction INTO the room (z < 0). Linear HDR.
// bulb: weight of the bare-bulb lobe. Drops pass 0: the bulb's image in a drop is the analytic glint
// (a sharp lobe on the same reflected direction), which antialiases with the drop's size.
vec3 roomRadiance(vec3 d, float bulb) {
  float up = clamp(d.y * 0.5 + 0.5, 0.0, 1.0);
  vec3 c = vec3(0.014, 0.0125, 0.011) * (0.45 + 0.9 * up);                 // near-black walls, ceiling a bit lighter
  float l = max(dot(d, LAMP_DIR), 0.0);
  float l2 = l * l, l4 = l2 * l2, l8 = l4 * l4, l16 = l8 * l8, l32 = l16 * l16;
  c += LAMP_COL * (0.045 * l2 + 0.2 * l8 * mix(0.35, 1.0, bulb) + 1.4 * bulb * l32 * l32);              // spill, lampshade glow, bulb
  float cl = max(dot(d, COOL_DIR), 0.0);
  c += vec3(0.30, 0.45, 0.80) * 0.012 * cl * cl;
  return c * (1.0 + u_lightning * vec3(0.7, 0.85, 1.15));                  // the flash lights the room too
}

// Light from the far city that micro-droplets scatter forward: a narrow core (the soft blur fogS) plus a
// very wide lobe (10-30 deg: the glow around every light), here from the tiny mips of the sharp scene.
vec3 mistScatter(vec2 uv, float aspect, vec3 fogS) {
  vec2 wt = vec2(0.06 / aspect, 0.06);
  vec3 wide = 0.2 * textureLod(u_sceneSharp, uv, 6.0).rgb
            + 0.15 * (textureLod(u_sceneSharp, uv + wt, 6.0).rgb + textureLod(u_sceneSharp, uv - wt, 6.0).rgb
                    + textureLod(u_sceneSharp, uv + vec2(wt.x, -wt.y), 6.0).rgb
                    + textureLod(u_sceneSharp, uv + vec2(-wt.x, wt.y), 6.0).rgb)
            + 0.2 * textureLod(u_sceneSharp, uv, 7.5).rgb;
  return mix(fogS, wide, u_fogWide);
}

// Room light back-scattered by droplets on the glass (a matte veil lit from the lamp, upper left behind the
// camera), so misted glass reads lighter than clear glass even over the dark city.
float lampGradient(vec2 uv, float aspect) {
  return 1.0 - smoothstep(0.0, 1.8, length(vec2((uv.x + 0.1) * aspect, uv.y - 1.15)));
}
vec3 roomVeil(vec2 uv, float aspect, vec3 roomAmb, float roomGain) {
  return (roomAmb + LAMP_COL * u_mistBackscatter * (0.35 + 0.65 * lampGradient(uv, aspect))) * (roomGain * u_fogBrightness);
}
`;

  // Time-invariant procedural patterns of the two glass shaders. The renderer bakes them into four
  // RGBA8 textures once per resize (glass.statics below) and the shaders texelFetch them at their own
  // gl_FragCoord instead of recomputing every term per pixel per frame. Every expression is exactly
  // the one the shaders used before the bake. Channels stored in RGBA8: ds (glassStatic0.g) is the raw
  // noise difference encoded into 0..1 (decode: x * 2 - 1); everything else is already in 0..1.
  const STATICS = `
// composite: (s1, ds, low, ring) - film streak noise + its x-derivative (encoded), large-scale mist
// patchiness, dried water-spot rings.
vec4 glassStatic0(vec2 pSim, float pxSim) {
  vec2 sp1 = vec2(pSim.x * 90.0, pSim.y * 3.0 + 3.0);
  float s1 = vnoise(sp1);
  float ds = (vnoise(sp1 + vec2(0.25, 0.0)) - vnoise(sp1 - vec2(0.25, 0.0))) * 0.5 + 0.5;   // raw difference, encoded to 0..1
  float low = fbm(pSim * 2.7 + 7.3, 3);
  // dried water-spot rings (rain residue on the outer face, under the drops), ~3-9 px: only read where a
  // bright disc lights them from behind (centres in [0.2, 0.8] of a cell, reach <= 0.45 + 1.5 px < 0.55
  // cell: only the 2x2 nearest cells matter)
  vec2 sc = pSim * 45.0;
  vec2 sc0 = floor(sc - 0.5);
  float ringW = 1.5 * pxSim * 45.0;                                      // 1.5 px line width in cell units
  float ring = 0.0;
  for (int j = 0; j <= 1; j++) {
    for (int i = 0; i <= 1; i++) {
      vec2 c = sc0 + vec2(float(i), float(j));
      vec3 hr = hash32(c + 19.1);                                        // 30% of cells hold a spot
      float e = abs(length(sc - (c + 0.2 + 0.6 * hr.xy)) - (0.15 + 0.3 * fract(hr.z * 7.13)));
      ring = max(ring, step(0.7, hr.z) * (1.0 - smoothstep(0.0, ringW, e)));   // branch-free
    }
  }
  return vec4(s1, ds, low, ring);
}

// composite: (m1, m2, nuc, sp) - micro-droplet cluster noise, per-pixel hash, re-misting specks,
// static glinting micro-droplets.
vec4 glassStatic1(vec2 fragPx) {
  float m1 = vnoise(fragPx * 0.55 + 11.0);                     // ~2 px clusters
  float m2 = hash12(floor(fragPx) + 0.37);                     // per pixel
  float nuc = vnoise(fragPx * 0.31 + 5.0) * 0.6 + m2 * 0.4;    // re-misting nucleates in specks
  float sp = smoothstep(0.95, 1.0, hash12(floor(fragPx) + 3.1)) * m1;
  return vec4(m1, m2, nuc, sp);
}

// inner: (m1, m2, nuc, low) - condensation droplet clusters, per-pixel hash, fog-over specks,
// large-scale patchiness.
vec4 glassStatic2(vec2 pSim, vec2 fragPx) {
  float m1 = vnoise(fragPx * 0.55 + 23.0);                     // ~2 px clusters of condensation droplets
  float m2 = hash12(floor(fragPx) + 5.21);                     // per pixel
  float nuc = vnoise(fragPx * 0.27 + 2.0) * 0.6 + m2 * 0.4;    // it fogs over in specks
  float low = fbm(pSim * 1.9 + 31.7, 3);
  return vec4(m1, m2, nuc, low);
}

// inner: (smudge, streak, speck, sp) - glass dirt and static light-catching condensation droplets.
vec4 glassStatic3(vec2 pSim, vec2 fragPx) {
  float smudge = smoothstep(0.52, 0.82, fbm(pSim * 2.1 + 3.7, 4));
  float streak = vnoise(vec2(pSim.x * 70.0, pSim.y * 2.5 + 11.0));
  streak *= streak;
  streak *= streak;
  streak *= smoothstep(0.35, 0.75, vnoise(pSim * vec2(3.0, 1.2) + 1.7));
  vec3 hs = hash32(floor(fragPx * 0.25) + 7.7);
  float sd = length(fract(fragPx * 0.25) - (0.3 + 0.4 * hs.yz)) * 4.0;   // px from the speck centre
  float speck = step(0.993, hs.x) * (1.0 - smoothstep(0.35, 1.3, sd));
  float m1 = vnoise(fragPx * 0.55 + 23.0);                               // inner m1 (same as glassStatic2)
  float sp = smoothstep(0.96, 1.0, hash12(floor(fragPx) + 9.3)) * m1;
  return vec4(smudge, streak, speck, sp);
}
`;

  const compositeFrag = C.header + C.lib + `
in vec2 v_uv;
uniform sampler2D u_field;       // R = F, GB = grad F (per sim unit), A = sum k*r*FIELD_R_SCALE
uniform sampler2D u_fogState;    // outer face: R = clear, G = wet film, B = pushed-aside ridge (A: glass.inner)
uniform sampler2D u_sceneSharp;  // in-focus scene (mipmapped, MIRRORED_REPEAT)
uniform sampler2D u_sceneBokeh;  // defocused background
uniform sampler2D u_sceneFog;    // very soft blur
uniform sampler2D u_staticA;     // baked time-invariant patterns (glass.statics set 0): s1, ds, low, ring
uniform sampler2D u_staticB;     // baked (set 1): m1, m2, nuc, sp
uniform vec2 u_fieldTexel;       // provided by the renderer; unused (field is sampled at v_uv, LINEAR)
uniform vec2 u_sceneSize;        // px of sceneTex level 0
uniform vec2 u_res;              // this target's size in px
uniform float u_aspect;
uniform float u_lightning;
uniform float u_contactAngle;    // radians
uniform float u_refraction;
uniform float u_ior;
uniform float u_dropLod;
uniform float u_specular;
uniform float u_rimDarkness;
uniform float u_fogAmount;
uniform float u_fogBrightness;
uniform float u_dirt;
uniform float u_roomReflection;
// module tuning (defaults in the program spec)
uniform float u_support;         // kernel support S, same name/default as water.field; edge T = (1 - 1/S^2)^3
uniform float u_lensK;          // uv-y offset per radian of exit-ray deviation
uniform float u_camTan;          // tan(half vertical FOV) of the room camera
uniform float u_dispersion;      // dispersion fringe strength
uniform float u_edgeGlow;        // brightening of the compressed band inside the TIR rim
uniform float u_fogWide;         // share of the mist's forward scatter in the very wide (10-30 deg) lobe
uniform float u_mistBackscatter; // lamp light back-scattered by the mist (lit veil), linear HDR
uniform float u_sceneExposure;   // the scene's own exposure (sceneTex is pre-multiplied by it)
uniform float u_imageMode;       // 1 when a dropped image/video replaces the city (renderer)
uniform float u_skyDeck;         // city-lit cloud deck above the frame, linear HDR (seen in drop bottoms)
uniform float u_nearGround;      // street right under the window, linear HDR (seen in drop tops)
uniform float u_outerMist;       // outer (rain spray) mist density, as a fraction of u_fogAmount
layout(location = 0) out vec4 o_color;

const float FIELD_R_SCALE = 100.0;                         // must match water.js
` + SHARED + `
// Lookups into sceneTex through a drop: never fold vertically back into the frame (past its top and
// bottom edges the deck / near-street terms take over), only sideways.
vec2 sceneUV(vec2 p) { return vec2(p.x, clamp(p.y, 0.0, 1.0)); }

// Equidistant fisheye coordinates of a direction: angle from +z along the azimuth (bounded at grazing).
vec2 fisheye(vec3 d) {
  float s = length(d.xy);
  return d.xy * (s > 1e-6 ? atan(s, d.z) / s : 1.0 / max(d.z, 1e-3));
}

void main() {
  vec2 uv = v_uv;
  float aspect = max(u_aspect, 1e-3);
  vec2 res = max(u_res, vec2(1.0));
  vec2 pSim = vec2(uv.x * aspect, uv.y);
  float pxSim = 1.0 / res.y;                                   // sim units per output pixel
  float roomGain = 4.0 * max(u_roomReflection, 0.0);           // default 0.25 -> 1
  // a nearby flash lights the room, and with it the mist veil, drop rims and dirt (pairs with scene SC4)
  vec3 roomAmb = vec3(0.012, 0.011, 0.010) * (1.0 + 5.0 * u_lightning);

  // ---- camera ray -----------------------------------------------------------------------------
  vec3 V = normalize(vec3((uv - 0.5) * vec2(aspect, 1.0) * (2.0 * u_camTan), 1.0));

  // ---- field -> spherical-cap drop surface ----------------------------------------------------------
  vec4 fld = texture(u_field, uv);
  float F = max(fld.r, 0.0);
  vec2 gF = fld.gb;
  float S = max(u_support, 1.05);                              // same clamp as water.field
  float T13 = 1.0 - 1.0 / (S * S);                             // T^(1/3)
  float T = T13 * T13 * T13;                                   // iso level at the drop radius (S 1.35 -> 0.0927)
  float invEdge = S * S;                                       // 1 / (1 - T^(1/3))
  float cbRaw = pow(F, 1.0 / 3.0);
  float cbF = max(cbRaw, T13);                                 // = (max(F, T))^(1/3): AA band just outside holds edge values
  float rLoc = max(fld.a, 0.0) / (FIELD_R_SCALE * max(F, 1e-4));
  float rho2 = min((1.0 - cbF) * invEdge, 1.0);
  float th = clamp(u_contactAngle, 0.05, 1.53);
  float sTh = sin(th);
  float Rs = 1.0 / sTh;
  float rad = sqrt(max(Rs * Rs - rho2, 1e-6));
  float dhdF = rLoc * invEdge / (6.0 * cbF * cbF * rad);
  vec2 slope = gF * dhdF * smoothstep(0.3 * T, 0.8 * T, F);   // no phantom slopes in kernel tails
  float sl = length(slope);
  slope *= sl > 30.0 ? 30.0 / sl : 1.0;

  // edge coverage: analytic |dF| per pixel (what fwidth(F) estimates, without 2x2-quad blockiness);
  // fwidth keeps it honest when the field is magnified (waterResolution < 1)
  // (capped so the ramp never reaches F = 0: dry glass next to a 1-px droplet must stay exactly dry)
  float w = clamp(max(length(gF) * pxSim, 0.5 * fwidth(F)), 1e-4, 1.2 * T);
  float cov = smoothstep(T - 0.75 * w, T + 0.75 * w, F);

  // ---- refraction through the drop (uniform control flow: derivatives below) -----------------------
  vec3 N = normalize(vec3(-slope, 1.0));                       // outward normal of the water surface
  float eta = clamp(u_ior, 1.01, 2.0);
  vec3 Vw = refract(V, vec3(0.0, 0.0, -1.0), 1.0 / eta);       // inside the water (flat faces)
  float cosI = clamp(dot(Vw, N), 0.0, 1.0);
  float kk = 1.0 - eta * eta * (1.0 - cosI * cosI);            // cos^2 of the exit angle; < 0 = TIR
  float cosO = sqrt(max(kk, 0.0));
  vec3 Tdir = eta * Vw - (eta * cosI - cosO) * N;              // = refract(Vw, -N, eta); grazing when TIR
  Tdir *= 1.0 / max(length(Tdir), 1e-6);
  float tirW = max(fwidth(kk), 2e-3);
  float tir = 1.0 - smoothstep(-tirW, tirW, kk);               // antialiased TIR mask

  vec2 dev = (fisheye(Tdir) - fisheye(V)) * (u_lensK * u_refraction);
  // Where the drop looks, in screen-height units, before the roll-off: > 1 is above the frame (the lower
  // part of the drop looks up), < 0 below it. Beyond the frame the drop sees the deck / the near street.
  float lookY = uv.y + dev.y;
  // sceneTex only covers the camera's FOV (beyond it are MIRRORED_REPEAT copies): roll the deviation off
  // softly so rim lookups never wrap twice sideways, and never fold vertically (see sceneUV)
  float dm = length(dev);
  dev *= dm > 1e-6 ? 0.9 * tanh(dm / 0.9) / dm : 1.0;
  vec2 bgOff = dev * vec2(1.0 / aspect, 1.0);
  vec2 bgUV = uv + bgOff;
  vec2 bgPx = bgUV * u_sceneSize;                              // unclamped: continuous derivatives for the LOD
  vec2 ddx = dFdx(bgPx), ddy = dFdy(bgPx);
  float foot2 = max(dot(ddx, ddx), dot(ddy, ddy));
  float lod = clamp(0.5 * log2(max(foot2, 1e-8)) + u_dropLod, 0.0, 10.0);

  vec3 dN = fwidth(N);
  float nVar = dot(dN, dN);                                    // per-pixel normal spread -> specular AA

  // ---- fog state, wet film -------------------------------------------------------------------------
  vec4 fs = texture(u_fogState, uv);
  // The fog state is half resolution: edge-aware upsample of the clear mask. Where the 2x2 texel
  // neighbourhood holds an edge, remap the bilinear value between its min and max with a steep ramp, so a
  // fresh trail edge stays ~1-2 output px wide instead of the ~5 px bilinear ramp.
  float clear = clamp(fs.r, 0.0, 1.0);
  {
    ivec2 fsz = textureSize(u_fogState, 0);
    ivec2 i0 = ivec2(floor(uv * vec2(fsz) - 0.5));
    ivec2 mxI = fsz - 1;
    float a00 = texelFetch(u_fogState, clamp(i0, ivec2(0), mxI), 0).r;
    float a10 = texelFetch(u_fogState, clamp(i0 + ivec2(1, 0), ivec2(0), mxI), 0).r;
    float a01 = texelFetch(u_fogState, clamp(i0 + ivec2(0, 1), ivec2(0), mxI), 0).r;
    float a11 = texelFetch(u_fogState, clamp(i0 + ivec2(1, 1), ivec2(0), mxI), 0).r;
    float mn = min(min(a00, a10), min(a01, a11)), mx = max(max(a00, a10), max(a01, a11));
    float tt = (clear - mn) / max(mx - mn, 1e-4);
    clear = mx - mn > 0.05 ? clamp(mn + (mx - mn) * smoothstep(0.3, 0.7, tt), 0.0, 1.0) : clear;
  }
  float wet = clamp(fs.g, 0.0, 1.0);
  float ridge = clamp(fs.b, 0.0, 1.0);
  // Thin uneven water film left in fresh trails. Film thickness t = wet * (0.6 + 0.8 * s), with s a
  // tall, narrow run-down streak noise; a film of varying thickness is a weak prism, so the background
  // shifts by ~ -grad(t). grad(wet) comes from the stamped G channel, grad(s) from the closed-form noise.
  vec2 fTex = 1.0 / vec2(textureSize(u_fogState, 0));
  float wgx = texture(u_fogState, uv + vec2(fTex.x, 0.0)).g;
  float wgy = texture(u_fogState, uv + vec2(0.0, fTex.y)).g;
  vec2 gradWet = (vec2(wgx, wgy) - fs.g) / (fTex * vec2(aspect, 1.0));   // per sim unit
  // Time-invariant noise patterns, baked into textures once per resize (glass.statics); this pass
  // renders at the same resolution, so the texel at this pixel's own coordinate is the value the
  // procedural expressions would have produced here.
  vec4 stA = texelFetch(u_staticA, ivec2(gl_FragCoord.xy), 0);
  vec4 stB = texelFetch(u_staticB, ivec2(gl_FragCoord.xy), 0);
  float s1 = stA.r;
  float ds1 = (stA.g * 2.0 - 1.0) * 180.0;   // ds/dx per sim unit
  float low = stA.b;
  float ring = stA.a;
  float m1 = stB.r;
  float m2 = stB.g;
  float nuc = stB.b;
  float sp = stB.a;
  vec2 gradT = gradWet * (0.6 + 0.8 * s1) + vec2(wet * 0.5 * ds1, 0.0);
  vec2 wetOff = -gradT * (3.5e-5 * u_refraction);
  float wl = length(wetOff);
  wetOff *= wl > 0.006 ? 0.006 / wl : 1.0;
  wetOff.x /= aspect;
  // film residue: run-down streaks in drop trails
  vec3 bok = texture(u_sceneBokeh, uv + wetOff).rgb * (1.0 + (s1 - 0.5) * 0.15 * wet);
  vec3 fogS = texture(u_sceneFog, uv + 0.5 * wetOff).rgb;

  // ---- outer mist: rain-spray micro-droplets that sliding drops sweep (the trails) ----------------------
  float fogOut = u_fogAmount * max(u_outerMist, 0.0);
  float micro = (m1 - 0.5) * 0.45 + (m2 - 0.5) * 0.2;
  float cpart = clear * (1.0 - clear) * 4.0;                   // 1 where the trail is half re-misted
  float clearEff = clamp(clear + (nuc - 0.5) * 0.7 * cpart, 0.0, 1.0);
  float dens = fogOut * (1.0 - clearEff) * (0.7 + 0.6 * low) * (1.0 + micro);
  dens += fogOut * 0.12 * cpart;                               // denser where half re-misted
  dens *= 1.0 - 0.6 * wet;                                      // a film doesn't scatter like droplets
  // the room-lit veil ignores the depletion halo below: a dark collar of missing back-scatter round every
  // drop reads as a contact shadow, i.e. as a bead sitting on the room side of a lit surface
  float dV = clamp(dens, 0.0, 1.0);
  // depletion halo: a resolved drop has swallowed the micro-droplets around it out to ~1.3 r (rhoN is the
  // normalised radius of an isolated drop recovered from F); 1-px mist droplets get none (no speckle holes)
  float rhoN = S * sqrt(max(1.0 - cbRaw, 0.0));
  float rPx0 = rLoc / pxSim;
  dens *= 1.0 - 0.75 * (1.0 - smoothstep(1.0, 1.3, rhoN)) * smoothstep(2.0, 4.0, rPx0);
  dens = clamp(dens, 0.0, 1.25);
  float d1 = min(dens, 1.0);

  // Light crossing the mist: a fraction tau passes unscattered (attenuated but still crisp bokeh discs),
  // the rest is forward-scattered. Micro-droplets scatter into a narrow core (the soft blur) plus a very
  // wide lobe (10-30 deg: the glow around every light), here from the tiny mips of the sharp scene.
  // Energy-conserving at u_fogBrightness = 1; the scattered part is what makes the mist glow.
  float tau = exp(-1.4 * dens);
  vec3 fogScat = mistScatter(uv, aspect, fogS);
  // Back-scatter: the mist is a matte veil lit from the room (lamp upper-left, behind the camera), so
  // misted glass reads lighter than cleared trails even over the dark city.
  vec3 veil = roomVeil(uv, aspect, roomAmb, roomGain);
  vec3 col = bok * tau + fogScat * ((1.0 - tau) * u_fogBrightness) + veil * dV;
  // pushed-aside micro-droplets pile up into a denser ridge just outside each trail: added on top (inside
  // the density it would just be clipped by the clamp), so the rim reads as a slightly lighter edge
  float rim = ridge * (1.0 - clear) * fogOut;
  col += (veil * 0.6 + fogScat * (0.15 * u_fogBrightness)) * rim;
  col = mix(col, vec3(luma(col)), 0.12 * d1);                  // multiple scattering mixes colours
  col += fogS * (sp * 0.35 * u_fogBrightness * d1);             // micro-droplets catching light (static)
  // dried water-spot rings (rain residue on the outer face, under the drops), baked into stA.a
  col += u_dirt * 0.6 * ring * (bok * 0.35 + fogS * 0.1);

  // ---- drops ---------------------------------------------------------------------------------------
  if (cov > 0.0) {
    float rPx = rLoc / pxSim;                                     // local drop radius in output pixels
    float big = smoothstep(6.0, 24.0, rPx);                       // dispersion only reads in big drops
    // Across a drop the normal turns ~1 rad over rPx pixels, so the per-pixel normal spread is at least
    // ~1/rPx even where fwidth underestimates it (magnified field at waterResolution < 1).
    nVar = max(nVar, 0.6 / max(rPx * rPx, 0.25));
    // squeezed band near the critical angle (used below; no dispersion there, the offsets are huge)
    float band = (1.0 - tir) * (1.0 - smoothstep(0.05, 0.45, cosO));
    float disp = 0.006 * u_dispersion * big * (1.0 - band);       // (n_blue - n_red) / (n - 1) ~ 2%, kept subtle
    // Lower bound of the lookup footprint from the drop size: near the centre the exit ray turns by
    // ~(ior - 1) sin(theta) rad per unit normalised radius, i.e. per rPx pixels. The 2x2-quad derivative
    // misses this in 1-3 px beads (their quad neighbours are dry), which would let them sparkle.
    float footMin = (eta - 1.0) * sTh * abs(u_lensK * u_refraction) * u_sceneSize.y / max(rPx, 0.5);
    float lodD = clamp(max(lod, log2(max(footMin, 1e-4)) + u_dropLod), 0.0, 10.0);
    vec3 img;
    img.r = textureLod(u_sceneSharp, sceneUV(uv + bgOff * (1.0 - disp)), lodD).r;
    img.g = textureLod(u_sceneSharp, sceneUV(bgUV), lodD).g;
    img.b = textureLod(u_sceneSharp, sceneUV(uv + bgOff * (1.0 + disp)), lodD).b;
    // Beyond the frame. The lower part of the drop looks UP past the frame's top edge, into the low cloud
    // deck lit from below by the whole city: a smooth warm glow, never black, which flashes with lightning
    // (the only way outdoor lightning reaches the camera through an outside drop). The upper part looks
    // DOWN at the street right under the window: dim diffuse wet asphalt (the grazing mirror streaks that
    // fill the frame's bottom rows only exist at grazing angles). Image mode has no such world beyond the
    // picture: continue its own top / bottom rows instead.
    float upW = smoothstep(1.0, 1.15, lookY);
    float dnW = smoothstep(0.0, -0.15, lookY);
    vec3 deck, street;
    if (u_imageMode > 0.5) {
      deck = textureLod(u_sceneSharp, vec2(bgUV.x, 0.99), 5.0).rgb;
      street = textureLod(u_sceneSharp, vec2(bgUV.x, 0.01), 5.0).rgb;
    } else {
      float ex = max(u_sceneExposure, 0.0);
      deck = (vec3(1.0, 0.64, 0.50) * u_skyDeck + vec3(0.55, 0.62, 1.0) * (0.2 * u_lightning)) * ex;   // tint + flash as scene.js skyGlow
      street = (vec3(1.0, 0.85, 0.75) * u_nearGround + vec3(0.55, 0.62, 1.0) * (0.02 * u_lightning)) * ex;
      street *= 0.7 + 0.6 * vnoise(vec2(bgUV.x * 9.0, lookY * 2.0));   // lamp pools along the pavement
    }
    // compact lights keep their punch in the minified image: a finer tap restores only the HDR highlights
    // that the footprint mip averaged away (resolved drops only; beads keep their averaged colour)
    float lodF = max(lodD - 2.5, 0.0);
    vec3 fine = textureLod(u_sceneSharp, sceneUV(bgUV), lodF).rgb;
    img += max(fine - max(img, vec3(0.35)), vec3(0.0)) * (0.7 * smoothstep(3.0, 9.0, rPx) * (1.0 - max(upW, dnW)));
    img = mix(mix(img, deck, upW), street, dnW);
    vec3 absorb = vec3(0.955, 0.972, 0.982);                    // ~0.96 water transmission

    // Fresnel at the curved exit (Schlick on the air-side cosine: -> 1 at the critical angle)
    float f0 = (eta - 1.0) / (eta + 1.0);
    f0 *= f0;
    float om = 1.0 - cosO;
    float om2 = om * om;
    float Fx = mix(f0 + (1.0 - f0) * om2 * om2 * om, 1.0, tir);
    // the squeezed band shows the whole scene compressed into a thin bright line
    // (sub-pixel for beads: there it would only brighten whichever pixel happens to sample it)
    vec3 trans = img * absorb * (1.0 - Fx) * (1.0 + 1.2 * u_edgeGlow * band * smoothstep(1.5, 4.0, rPx));
    // Thin bright line inside the dark rim: the squeezed band images a wide solid angle of the scene at the
    // most grazing exit angles, so it carries the very soft scene in the fully deviated direction: the deck
    // along the bottom inner rim, the dim street along the top one.
    // (img * (1 - Fx) above is ~0 there, so the band boost alone can't produce it.)
    vec3 bandSrc = textureLod(u_sceneFog, sceneUV(bgUV), 0.0).rgb;
    bandSrc = mix(mix(bandSrc, deck, upW), street, dnW);
    trans += band * (1.0 - 0.5 * Fx) * (u_edgeGlow * 0.6) * bandSrc * absorb * smoothstep(3.0, 8.0, rPx);

    // internal reflection: either back out through the flat faces into the room, or trapped (rim)
    vec3 Rw = reflect(Vw, N);
    vec2 rxy = Rw.xy * eta;
    float rs = length(rxy);
    float trapped = max(smoothstep(0.9, 1.05, rs), smoothstep(-0.05, 0.12, Rw.z));
    vec3 Rroom = vec3(rxy / max(rs, 1.0), -sqrt(max(1.0 - rs * rs, 0.0)));
    vec3 roomC = roomRadiance(Rroom, 0.0) * roomGain;
    vec3 rimC = roomAmb * (0.7 * roomGain) + fogS * 0.03;       // dim room + multi-bounce leakage
    vec3 refl = mix(roomC, rimC, trapped);
    float rdk = clamp(u_rimDarkness, 0.0, 1.0);
    refl = mix(img * absorb, refl, rdk) * (1.0 - 0.6 * max(u_rimDarkness - 1.0, 0.0));
    vec3 dc = trans + Fx * refl;

    // Room-lamp glint: the bulb's image in the concave mirror that the curved surface forms when seen from
    // inside the water, i.e. where the internally reflected ray Rroom leaves through the flat faces toward
    // the lamp. That is on the side of the drop AWAY from the lamp (lower right, ~0.36 r at 58 deg), never
    // beyond ~0.49 r (further out the reflection is trapped). Rroom turns ~3.4x as fast as the normal (a
    // front-surface reflection: 2x), so the lobe is tighter in N and its AA widening larger. Energy-
    // normalised and widened by the per-pixel normal spread, so tiny beads get a dim soft glint instead
    // of a flickering sub-pixel spark.
    const float SHR = 250.0;                                       // Phong on R (~ Blinn 1000 on H)
    // resolved drops (>= ~10 px) get a crisp, clipped 1-3 px image of the bulb; beads keep the soft dim lobe
    float gRes = smoothstep(4.0, 10.0, rPx);
    float shR = SHR / (1.0 + SHR * 11.7 * nVar * mix(0.35, 0.12, gRes));
    float rl = max(dot(Rroom, LAMP_DIR), 0.0) * (1.0 - trapped);
    float glint = pow(rl, shR) * (shR + 2.0) / (SHR + 2.0);
    dc += LAMP_COL * (u_specular * 0.9 * mix(6.0, 18.0, gRes) * glint);   // 0.9: through the inner face twice

    // Beads at the 1.2 px clamp are really ~1 px or smaller: weight them by their approximate true area
    // fraction (the clamp stays for stable antialiasing) so they don't read as dark '+' pepper.
    col = mix(col, dc, cov * mix(0.5, 1.0, smoothstep(1.0, 2.2, rPx)));
  }

  // alpha: how much of the outer face is wet (glass-water reflects ~10x less than glass-air; glass.inner)
  o_color = vec4(max(col, vec3(0.0)), clamp(max(cov, 0.8 * wet), 0.0, 1.0));
}
`;

  const innerFrag = C.header + C.lib + `
in vec2 v_uv;
uniform sampler2D u_outer;       // glass.composite: everything outside the inner face; A = wet cover of the outer face
uniform sampler2D u_outerBlur;   // the same, blurred (half res): what the condensation scatters at small angles
uniform sampler2D u_fogState;    // A = inner condensation cleared by the finger (water.fogUpdate / stamp)
uniform sampler2D u_sceneSharp;  // in-focus scene (mipmapped): the wide scattering lobe
uniform sampler2D u_sceneFog;    // very soft blur of the scene
uniform sampler2D u_staticC;     // baked time-invariant patterns (glass.statics set 2): m1, m2, nuc, low
uniform sampler2D u_staticD;     // baked (set 3): smudge, streak, speck, sp
uniform vec2 u_res;
uniform float u_aspect;
uniform float u_lightning;
uniform float u_fogAmount;
uniform float u_fogBrightness;
uniform float u_dirt;
uniform float u_roomReflection;
// module tuning (defaults in the program spec)
uniform float u_camTan;          // tan(half vertical FOV) of the room camera (same as glass.composite)
uniform float u_fogWide;         // share of the far scene's forward scatter in the very wide lobe
uniform float u_mistBackscatter; // lamp light back-scattered by droplets on the glass, linear HDR
uniform float u_innerFog;        // condensation density, as a fraction of u_fogAmount
uniform float u_innerVeil;       // how strongly the condensation glows with room light (back-scatter)
uniform float u_innerWide;       // share of the condensation's scatter in the wide far-city lobe (rest: the blur)
uniform float u_wallGlow;        // lamp-lit wall behind the camera, as reflected by the pane (linear HDR)
layout(location = 0) out vec4 o_color;
` + SHARED + `
// Inner clear (fog-state A, half resolution) with the same edge-aware upsample as the outer mist, so a
// fresh wipe keeps a crisp edge.
float innerClearAt(vec2 uv) {
  float c = clamp(texture(u_fogState, uv).a, 0.0, 1.0);
  ivec2 fsz = textureSize(u_fogState, 0);
  ivec2 i0 = ivec2(floor(uv * vec2(fsz) - 0.5));
  ivec2 mxI = fsz - 1;
  float a00 = texelFetch(u_fogState, clamp(i0, ivec2(0), mxI), 0).a;
  float a10 = texelFetch(u_fogState, clamp(i0 + ivec2(1, 0), ivec2(0), mxI), 0).a;
  float a01 = texelFetch(u_fogState, clamp(i0 + ivec2(0, 1), ivec2(0), mxI), 0).a;
  float a11 = texelFetch(u_fogState, clamp(i0 + ivec2(1, 1), ivec2(0), mxI), 0).a;
  float mn = min(min(a00, a10), min(a01, a11)), mx = max(max(a00, a10), max(a01, a11));
  float tt = (c - mn) / max(mx - mn, 1e-4);
  return mx - mn > 0.05 ? clamp(mn + (mx - mn) * smoothstep(0.3, 0.7, tt), 0.0, 1.0) : c;
}

void main() {
  vec2 uv = v_uv;
  float aspect = max(u_aspect, 1e-3);
  vec2 pSim = vec2(uv.x * aspect, uv.y);
  float roomGain = 4.0 * max(u_roomReflection, 0.0);
  vec3 roomAmb = vec3(0.012, 0.011, 0.010) * (1.0 + 5.0 * u_lightning);
  vec3 V = normalize(vec3((uv - 0.5) * vec2(aspect, 1.0) * (2.0 * u_camTan), 1.0));

  vec4 outer = texture(u_outer, uv);
  vec3 col = outer.rgb;
  float wetCover = clamp(outer.a, 0.0, 1.0);
  vec3 fogS = texture(u_sceneFog, uv).rgb;
  vec3 veil = roomVeil(uv, aspect, roomAmb, roomGain);

  // ---- condensation -------------------------------------------------------------------------------
  float clearIn = innerClearAt(uv);
  // Time-invariant noise patterns, baked into textures once per resize (glass.statics); same resolution,
  // so the texel at this pixel's own coordinate is the value the procedural expressions produced here.
  vec4 stC = texelFetch(u_staticC, ivec2(gl_FragCoord.xy), 0);
  vec4 stD = texelFetch(u_staticD, ivec2(gl_FragCoord.xy), 0);
  float m1 = stC.r;                                            // ~2 px clusters of condensation droplets
  float m2 = stC.g;                                            // per pixel
  float nuc = stC.b;                                           // it fogs over in specks
  float low = stC.a;                                           // large-scale patchiness
  float smudge = stD.r;
  float streak = stD.g;
  float speck = stD.b;
  float sp = stD.a;
  float cpart = clearIn * (1.0 - clearIn) * 4.0;               // 1 where a wipe is half fogged over again
  float clearEff = clamp(clearIn + (nuc - 0.5) * 0.7 * cpart, 0.0, 1.0);
  // patchy (breath, cold spots), heavier near the cold frame and low on the pane
  float edgeD = min(min(uv.x, 1.0 - uv.x) * aspect, min(uv.y, 1.0 - uv.y));
  float pane = mix(1.3, 1.0, smoothstep(0.0, 0.2, edgeD)) * mix(1.15, 0.85, uv.y);
  float micro = (m1 - 0.5) * 0.3 + (m2 - 0.5) * 0.15;
  float fogIn = u_fogAmount * max(u_innerFog, 0.0);
  float dIn = fogIn * (1.0 - clearEff) * (0.55 + 0.9 * low) * pane * (1.0 + micro);
  dIn += fogIn * 0.15 * cpart;                                 // denser where half fogged over
  // pushed-aside condensation piles up just outside a fresh wipe: denser rim along its edge
  vec2 fTex = 1.0 / vec2(textureSize(u_fogState, 0));
  float gA = abs(texture(u_fogState, uv + vec2(fTex.x, 0.0)).a - texture(u_fogState, uv - vec2(fTex.x, 0.0)).a)
           + abs(texture(u_fogState, uv + vec2(0.0, fTex.y)).a - texture(u_fogState, uv - vec2(0.0, fTex.y)).a);
  dIn += fogIn * 0.5 * smoothstep(0.05, 0.4, gA) * (1.0 - clearIn);
  dIn = clamp(dIn, 0.0, 1.4);
  float dIn1 = min(dIn, 1.0);

  // Light from outside crossing the condensation: a fraction tau passes unscattered (crisp drops), the rest
  // is scattered forward. Things just behind the glass (drops, trails: the pane is ~5 mm thick) only spread
  // by a few px (u_outerBlur); the far city spreads into the wide glow round every light.
  float tauIn = exp(-1.6 * dIn);
  vec3 blurC = texture(u_outerBlur, uv).rgb;
  vec3 scat = mix(blurC, mistScatter(uv, aspect, fogS), u_innerWide);
  col = col * tauIn + scat * ((1.0 - tauIn) * u_fogBrightness);
  col += veil * (u_innerVeil * dIn1);                          // lit by the room: fogged glass reads lighter
  col = mix(col, vec3(luma(col)), 0.1 * dIn1);                 // multiple scattering mixes colours
  col += (fogS * 0.3 + veil) * (sp * dIn1);                    // condensation droplets catching light

  // ---- glass dirt (patterns baked into stD) ---------------------------------------------------------
  float dirtAmt = u_dirt * (0.55 * smudge + 0.6 * streak);
  col *= 1.0 - 0.08 * dirtAmt;
  // dirt film: haze lit by what's behind it, and from the room side by the lamp (that part crosses the drops
  // unchanged, so the smudges read as sitting in front of them)
  vec3 roomLit = (roomAmb * 0.4 + LAMP_COL * (u_mistBackscatter * (0.35 + 0.65 * lampGradient(uv, aspect)))) * roomGain;
  col += dirtAmt * (blurC * 0.2 + fogS * 0.15 + roomLit);
  col += (speck * u_dirt) * (fogS * 1.2 + roomAmb * (2.0 * roomGain));   // dust specks catch light

  // ---- faint room reflection on the glass (~4-8%) --------------------------------------------------
  // Inner face (glass-air, ~4%): always, unbent by the drops, over everything. The outer face adds another
  // ~4% (after the inner one: 0.6 of the 1.6 below) where it is dry, but glass-water reflects only ~0.4%,
  // so under drops and the wet film the reflection drops to ~2/3. Seen through the drops' outlines, both
  // say the water is behind the pane.
  float om5 = 1.0 - clamp(V.z, 0.0, 1.0);
  float Fg = 0.04 + 0.96 * om5 * om5 * om5 * om5 * om5;
  float faceK = 1.0 + 0.6 * mix(1.0, 0.1, wetCover);
  col *= max(1.0 - faceK * Fg, 0.0);                                     // transmitted through both faces
  // the room behind the camera, as the pane mirrors it (out of focus): dark walls, and the wall the lamp
  // lights, upper left (the flash lights it too)
  vec2 lq = (pSim - vec2(0.15 * aspect, 0.95)) / vec2(0.55, 0.45);
  vec3 wall = LAMP_COL * (u_wallGlow * exp(-dot(lq, lq))) * (1.0 + u_lightning * vec3(0.7, 0.85, 1.15));
  col += (roomRadiance(vec3(V.xy, -V.z), 1.0) + wall) * (roomGain * Fg * faceK);

  o_color = vec4(max(col, vec3(0.0)), 1.0);
}
`;


  // Bake pass: writes one of the four time-invariant pattern vec4s (selected by u_staticSet) into a
  // full-resolution RGBA8 target. Inputs derived exactly like the two glass shaders derive them.
  const staticsFrag = C.header + C.lib + `
in vec2 v_uv;
uniform vec2 u_res;
uniform float u_aspect;
uniform int u_staticSet;     // 0: composite s1/ds/low/ring, 1: composite m1/m2/nuc/sp, 2/3: inner sets
layout(location = 0) out vec4 o_color;
` + STATICS + `
void main() {
  vec2 uv = v_uv;
  float aspect = max(u_aspect, 1e-3);
  vec2 pSim = vec2(uv.x * aspect, uv.y);
  vec2 fragPx = gl_FragCoord.xy;
  float pxSim = 1.0 / max(u_res, vec2(1.0)).y;
  vec4 o;
  if (u_staticSet == 0) o = glassStatic0(pSim, pxSim);
  else if (u_staticSet == 1) o = glassStatic1(fragPx);
  else if (u_staticSet == 2) o = glassStatic2(pSim, fragPx);
  else o = glassStatic3(pSim, fragPx);
  o_color = o;
}
`;

  RG.shaders.glass = {
    composite: {
      frag: compositeFrag,
      defaults: {
        u_support: 1.35,
        u_lensK: 1.5,                 // physical 1/(2 camTan) = 2.78 would look past sceneTex's FOV
        u_camTan: 0.18,
        u_dispersion: 0.35,
        u_edgeGlow: 1.0,
        u_fogWide: 0.6,
        u_mistBackscatter: 0.006,
        u_imageMode: 0,               // set by the renderer
        u_sceneExposure: 1,           // from the 'sceneBrightness' param
        u_skyDeck: 0.05,              // vs scene.js skyGlow: 0.093 at the horizon, ~0.02 at the frame top
        u_nearGround: 0.012,
        u_outerMist: 0.45,
      },
    },
    statics: {
      frag: staticsFrag,
      defaults: {
        u_staticSet: 0,
      },
    },
    inner: {
      frag: innerFrag,
      defaults: {
        u_camTan: 0.18,
        u_fogWide: 0.6,
        u_mistBackscatter: 0.006,
        u_innerFog: 0.6,
        u_innerVeil: 1.0,
        u_innerWide: 0.3,
        u_wallGlow: 0.22,
      },
    },
  };
})();
