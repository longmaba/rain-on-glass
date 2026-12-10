// ============================================================================
//  Rain on a Window at Night -- single pass, fully procedural (Shadertoy)
// ============================================================================
//  You sit in a dark room with the camera focused on the window glass. Outside,
//  a rainy city at night is out of focus: every light is a soft bokeh disc,
//  cat's-eye shaped toward the corners. The glass carries a fine mist of
//  micro-droplets and static beads of every size (big ones sag). Big drops
//  grow, then stick, lurch and slide as teardrops, swallowing the beads they
//  touch. Each leaves a track as wide as itself: cleared through the mist with
//  the city crisp behind it, a string of tiny beads along it, a denser rim of
//  pushed-aside mist, and a noisy front that slowly mists it over again. Each
//  drop is a tiny lens: it shows a sharp, inverted, minified image of the city
//  (its lights as small soft blobs), with a thin dark total-internal-reflection
//  rim, a bright line just inside it, and a glint from the room lamp.
//
//  Controls
//    Mouse drag        : wipes a finger stroke from where the button went down
//                        to the cursor. The finger is in the room, so it only
//                        wipes the mist off the glass (faint water streaks
//                        stay); the drops are outside and stay put. (One pass
//                        can't remember the path, so the stroke is straight.) Plain
//                        Shadertoy can't tell when the button went up, so the
//                        glass comes back when you release. A host that defines
//                        WIPE_FADE_UNIFORM and sets iMouseUpTime gets a gradual
//                        re-mist instead (see the preview page).
//    iChannel0 (opt.)  : any image or video becomes the world outside. Set the
//                        channel filter to "mipmap". Leave it empty to get the
//                        procedural city.
//
//  Porting notes (Unity / Unreal / Godot)
//    * Inputs: iTime, iResolution, iMouse, and optionally iChannel0 with
//      iChannelResolution[0]. There are no buffers and no CPU simulation;
//      everything is a pure function of (pixel, time), so it works as a
//      full-screen material or post-process. Rename mainImage to your entry
//      point and feed it fragCoord = uv * resolution (y up; flip y on y-down
//      engines).
//    * HLSL: vecN->floatN, mix->lerp, fract->frac, mod(x,y)->x-y*floor(x/y),
//      atan(y,x)->atan2(y,x), textureLod->SampleLevel, dFdx/dFdy->ddx/ddy.
//      GLSL matrices are column-major: with the same constructor arguments,
//      M * v -> mul(v, M) and v * M -> mul(M, v). The per-pixel globals
//      (gT, gTrX[8], ...) become static, the const tables static const.
//    * Output is display-referred sRGB (ACES + sRGB here). If your engine
//      tonemaps itself, #define OUTPUT_LINEAR_HDR and use the result as HDR
//      scene colour.
//    * Cost per pixel: 4 sliding-drop columns (2 cycles each) + 3 bead layers
//      (a bead also looks up the coarser layers it may have merged into) + the
//      analytic city twice (the defocused view, and the image in a drop big
//      enough to show one). About 1.2 ms at 1920x1080 on an RTX 5080. Every
//      loop has a constant bound of at most 8 (24 taps for iChannel0 bokeh).
// ============================================================================

// ----------------------------------------------------------- tuning knobs
// Each knob can also be overridden from outside (#define it before this file).
#ifndef RAIN_AMOUNT
#define RAIN_AMOUNT   1.0    // 0..2    sliding drops and static beads
#endif
#ifndef DROP_SIZE
#define DROP_SIZE     1.0    // 0.6..1.6 overall scale of all water on the glass
#endif
#ifndef FOG
#define FOG           0.85   // 0..1    density of the mist on the glass
#endif
#ifndef REFOG_TIME
#define REFOG_TIME    7.0    // s       time for a cleared trail to mist over again
#endif
#ifndef SLIDE_SPEED
#define SLIDE_SPEED   1.0    // 0.3..3  how fast drops slide (and how often)
#endif
#ifndef TRAIL_BEADS
#define TRAIL_BEADS   1.0    // 0..1.3  beads left behind sliding drops
#endif
#ifndef BOKEH_SIZE
#define BOKEH_SIZE    1.0    // 0.3..2  defocus of the city (disc radius)
#endif
#ifndef CATS_EYE
#define CATS_EYE      0.6    // 0..1    optical vignetting of bokeh toward corners
#endif
#ifndef TRAFFIC
#define TRAFFIC       1.0    // 0..1    cars in the street
#endif
#ifndef LIGHTNING
#define LIGHTNING     1.0    // 0..2    how often lightning strikes (0 = never)
#endif
#ifndef EXPOSURE
#define EXPOSURE      1.0
#endif
#ifndef SPECULAR
#define SPECULAR      1.0    // room-lamp glint on the drops
#endif
#ifndef ROOM_REFLECT
#define ROOM_REFLECT  0.25   // faint reflection of the room on the glass
#endif
#ifndef GRAIN
#define GRAIN         0.35
#endif
#ifndef VIGNETTE
#define VIGNETTE      0.5
#endif
#ifndef WIPE_RADIUS
#define WIPE_RADIUS   0.085  // mouse wipe radius in screen heights
#endif
#ifndef IOR
#define IOR           1.333  // water
#endif
#ifndef REFRACT_DIST
#define REFRACT_DIST  2.0    // scene shift (screen heights) per radian of ray bend
#endif
//#define OUTPUT_LINEAR_HDR

#ifdef WIPE_FADE_UNIFORM
uniform float iMouseUpTime;  // iTime at which the mouse button was released
#endif

// ============================================================== utilities
#define PI  3.14159265
#define TAU 6.28318531

float sat(float x) { return clamp(x, 0.0, 1.0); }
int gZero;   // = min(iFrame, 0) = 0 at run time; loops start here so they stay loops (see mainImage)

// Hash without Sine (Dave Hoskins, MIT licence). Plain float maths, no sin(),
// so it behaves the same on every GPU and ports 1:1 to HLSL.
float hash11(float p) { p = fract(p * 0.1031); p *= p + 33.33; p *= p + p; return fract(p); }
float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
vec3 hash31(float p) { vec3 p3 = fract(vec3(p) * vec3(0.1031, 0.1030, 0.0973)); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.xxy + p3.yzz) * p3.zyx); }
vec4 hash42(vec2 p) { vec4 p4 = fract(vec4(p.xyxy) * vec4(0.1031, 0.1030, 0.0973, 0.1099)); p4 += dot(p4, p4.wzxy + 33.33); return fract((p4.xxyz + p4.yzzw) * p4.zywx); }

float noise11(float x) { float i = floor(x), f = fract(x); f = f * f * (3.0 - 2.0 * f); return mix(hash11(i), hash11(i + 1.0), f); }
float noise12(vec2 p)
{
    vec2 i = floor(p), f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float a = hash12(i), b = hash12(i + vec2(1, 0)), c = hash12(i + vec2(0, 1)), d = hash12(i + vec2(1, 1));
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float fbm(vec2 p)
{
    float s = 0.0, a = 0.5;
    for (int i = gZero; i < 4; i++) { s += a * noise12(p); p = mat2(1.6, 1.2, -1.2, 1.6) * p + 7.3; a *= 0.5; }
    return s / 0.9375;
}

// Power-law size distribution n(r) ~ r^-alpha on [r0, r1], by inverse CDF:
// lots of tiny droplets, fewer medium ones, a few large ones.
float powerLaw(float u, float r0, float r1, float alpha)
{
    float k = 1.0 - alpha;
    float a = pow(r0, k), b = pow(r1, k);
    return pow(mix(a, b, u), 1.0 / k);
}

// ACES filmic fit (Stephen Hill): linear Rec.709 in, display-linear 0..1 out.
vec3 acesFitted(vec3 c)
{
    const mat3 IN  = mat3(0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777);
    const mat3 OUT = mat3(1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602);
    c = IN * c;
    vec3 a = c * (c + 0.0245786) - 0.000090537;
    vec3 b = c * (0.983729 * c + 0.4329510) + 0.238081;
    return clamp(OUT * (a / b), 0.0, 1.0);
}
vec3 linearToSrgb(vec3 c)
{
    c = max(c, 0.0);
    return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}
vec3 srgbToLinear(vec3 c) { return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }

// ================================================================ globals
// Set once per pixel in mainImage, read by the scene functions.
float gT;        // time (s)
float gAspect;   // width / height
vec2  gCenter;   // optical centre of the frame (scene units)
float gR;        // bokeh disc radius (screen heights)
float gNorm;     // disc area normalisation: total energy independent of gR
float gFlash;    // lightning intensity (0..~2)
float gFlashX;   // lightning position across the view (0..1)
float gSharp;    // 1 while evaluating the in-focus city (the image inside drops)
float gW;        // in-focus mode: pixel footprint in scene units (AA / LOD)
float gE;        // bokeh mode: half-width of the disc edges (grows under mist)

// Lightning: time is cut into 7 s slots; a slot fires with probability
// ~0.3*LIGHTNING at a hashed moment as a flash of 2-3 return strokes.
// The previous slot is checked too so a late flash isn't cut off.
vec2 lightning(float t)
{
    float slot = floor(t / 7.0), f = 0.0, x = 0.5;
    for (int i = gZero; i < 2; i++) {
        float s = slot - float(i);
        vec3 h = hash31(s * 12.9898 + 78.233);   // (mapping chosen for evenly spread flashes)
        if (h.x >= 0.3 * LIGHTNING) continue;
        float dt = t - (s * 7.0 + h.y * 5.5);
        if (dt < 0.0 || dt > 2.5) continue;
        float d1 = 0.07 + 0.09 * h.z, d2 = 0.22 + 0.3 * fract(h.z * 7.7);
        float g = exp(-dt * 20.0)
                + 0.8 * step(d1, dt) * exp(-(dt - d1) * 15.0)
                + 0.6 * step(d2, dt) * exp(-(dt - d2) * 4.5);
        f += g * mix(0.6, 1.5, fract(h.y * 13.1));
        x = fract(h.z * 31.7);
    }
    return vec2(f, x);
}

// ===================================================== the city outside
// Scene space = screen space (x in [0, aspect], y in [0, 1], y up), extended
// procedurally in every direction because drops look far outside the frame.
// We look slightly down onto a wet street; across it stand buildings with lit
// windows, behind them a distant skyline under a low, city-lit cloud deck.
// Everything is written once with two "renderers": bokeh mode (the defocused
// view; every point light is a disc of radius gR) and sharp mode (what the
// drops focus; point lights are tiny sparkles, AA'd by the footprint gW).
#define HORIZON 0.325   // foot of the buildings across the street
#define LAMP_Y  0.435   // street-lamp heads

// One point light. Bokeh: a soft-edged disc of near-uniform brightness, a
// faint brighter rim (spherical aberration), intersected with a radially
// shifted disc (the lens barrel), which gives cat's eyes toward the corners.
// Sharp: a tiny Gaussian sparkle with the same total energy.
// sz = relative disc size: the defocus disc of a light depends on its depth
// (nearer lights beyond the focus plane give slightly larger discs).
// Axial colour: the green defocus disc is a touch larger than red and blue,
// so bright discs get a faint green outer edge with magenta just inside.
vec3 pointLight(vec2 d, vec2 lp, float sz)
{
    if (gSharp > 0.5) {
        float s2 = max(gW * gW, 6.0e-6);
        float q = dot(d, d) / s2;
        return vec3(q > 9.0 ? 0.0 : 0.0016 / s2 * exp(-q));
    }
    float R = gR * sz, e = gE * sz, rr = dot(d, d);
    if (rr > (R * 1.03 + e) * (R * 1.03 + e)) return vec3(0.0);
    float r = sqrt(rr);
    vec2 cat = (lp - gCenter) * (CATS_EYE * 0.75 * R);
    vec3 Rc = R * vec3(0.992, 1.01, 0.994);
    vec3 m = smoothstep(Rc + e, Rc - e, vec3(r)) * smoothstep(R * 1.12 + e, R * 1.12 - e, length(d + cat));
    float q = r / R;
    q *= q;
    return m * (0.82 + 0.32 * q * q) * gNorm / (sz * sz);
}

// A light smeared along a vertical segment (a rain-broken reflection on the
// wet road, brightest just under its source at y1). Bokeh: the disc swept
// along the line, a capsule whose cross profile is the disc's chord length.
// Sharp: a thin line.
float vStreak(vec2 p, float x, float y0, float y1, float sz)
{
    float dx = p.x - x, yc = clamp(p.y, y0, y1), dy = p.y - yc;
    float fall = exp(-3.0 * (y1 - yc) / max(y1 - y0, 1e-3));
    if (gSharp > 0.5) {
        float s = max(gW, 0.0012);
        float q = (dx * dx * 4.0 + dy * dy) / (s * s);
        return q > 9.0 ? 0.0 : 0.03 / s * exp(-q) * fall;
    }
    float R = gR * sz, e = gE * sz, d = length(vec2(dx, dy));
    if (d > R + e) return 0.0;
    float chord = sqrt(max(1.0 - dx * dx / (R * R), 0.0));
    return smoothstep(R + e, R - e, d) * (0.3 + 0.7 * chord) * fall * gNorm * 0.06 / (R * sz);
}

// Same for a horizontal segment (a neon sign seen as a line).
float hStreak(vec2 p, float x0, float x1, float y)
{
    float xc = clamp(p.x, x0, x1), dx = p.x - xc, dy = p.y - y;
    if (gSharp > 0.5) {
        float s = max(gW, 0.0012);
        float q = (dx * dx + dy * dy * 4.0) / (s * s);
        return q > 9.0 ? 0.0 : 0.03 / s * exp(-q);
    }
    float R = gR * 1.05, e = gE, d = length(vec2(dx, dy));
    if (d > R + e) return 0.0;
    float chord = sqrt(max(1.0 - dy * dy / (R * R), 0.0));
    return smoothstep(R + e, R - e, d) * (0.3 + 0.7 * chord) * gNorm * 0.06 / R;
}

// Glow of a bright light through the mist (forward scattering): wide and
// soft, scaled by gHalo (rain haze + local mist density + lens bloom).
float gHalo;
float halo(vec2 d, float w) { return gHalo * exp(-dot(d, d) / (w * w)); }

// Sky: low rain clouds lit from below by sodium/LED city glow. Warm near the
// skyline, cold and dark higher up. Lightning lights the whole deck, brightest
// near the bolt; the cloud texture shows mostly during flashes.
vec3 skyColor(vec2 p)
{
    float cl = fbm(vec2(p.x * 1.1 + gT * 0.015, p.y * 2.4 - gT * 0.004));
    float k = smoothstep(0.38, 1.1, p.y);
    vec3 c = mix(vec3(0.11, 0.05, 0.022), vec3(0.006, 0.008, 0.016), sqrt(k));
    c *= 0.55 + 0.9 * cl * cl;
    // Only drops look above the frame (their lower part looks up, up to ~40 deg): there the low deck
    // overhead, lit from below by the whole city, is a warm glow, not black. A black drop bottom under
    // a lit top reads as an opaque bead lit from above, i.e. on the room side of the glass.
    c = mix(c, vec3(0.06, 0.028, 0.013) * (0.75 + 0.5 * cl), smoothstep(1.0, 1.2, p.y));
    float nearBolt = exp(-abs(p.x / gAspect - gFlashX) * 2.2);
    c += gFlash * vec3(0.42, 0.47, 0.7) * (0.2 + 0.8 * nearBolt) * (0.2 + 1.8 * cl * cl)
       * smoothstep(0.25, 0.85, p.y);
    return c;
}

// --- distant skyline: towers in 0.23-wide lots
float farTop(float i) { float h = hash11(i * 3.17 + 5.0); return 0.43 + 0.32 * h * h * h + 0.05 * hash11(i * 9.13 + 1.0); }

// Occupancy of the skyline with edges softened over e (bokeh: e = gR).
float farMask(vec2 p, float e)
{
    const float W = 0.23;
    float i = floor(p.x / W), f = p.x / W - i;
    float side = f < 0.5 ? -1.0 : 1.0;
    float edge = (f < 0.5 ? i : i + 1.0) * W;
    float tA = farTop(i), tB = farTop(i + side);
    float t = smoothstep(-e, e, (edge - p.x) * side);   // 1 deep inside own lot
    float mA = smoothstep(tA + e, tA - e, p.y), mB = smoothstep(tB + e, tB - e, p.y);
    return mix(mB, mA, t);
}

// Skyline facades: hundreds of tiny windows. Defocused they merge into a
// mottled glow; in focus (inside drops) they're a fine lit grid.
// Lot i's share of lit windows and their colour.
float farDens(float i, float y) { float top = farTop(i); return (0.3 + 0.7 * hash11(i * 5.3)) * smoothstep(top + 0.01, top - 0.06, y); }
vec3 farWinCol(float i) { return mix(vec3(1.0, 0.62, 0.3), vec3(0.75, 0.88, 1.0), hash11(i * 2.9)); }
vec3 farFacade(vec2 p)
{
    const float W = 0.23;
    float i = floor(p.x / W);
    vec3 col = vec3(0.008, 0.008, 0.011) + gFlash * vec3(0.03, 0.035, 0.05);
    float dens = farDens(i, p.y);
    if (gSharp > 0.5) {
        vec2 S = vec2(0.011, 0.015);
        vec2 g = p / S, id = floor(g), f = fract(g) - 0.5;
        float lit = step(hash12(id + i * 31.0), 0.32 * dens);
        float win = smoothstep(0.5, 0.2, max(abs(f.x) * 1.4, abs(f.y) * 1.6));
        float lod = smoothstep(0.004, 0.01, gW);   // window grid below one pixel: average it
        col += farWinCol(i) * 0.45 * mix(lit * win, 0.32 * dens * 0.35, lod);
    } else {
        // defocused, neighbouring lots' glows blend over the disc radius (no seam)
        float side = fract(p.x / W) < 0.5 ? -1.0 : 1.0;
        float t = smoothstep(-gR, gR, ((side < 0.0 ? i : i + 1.0) * W - p.x) * side);   // 1 deep inside lot i
        vec3 glow = mix(farWinCol(i + side) * farDens(i + side, p.y), farWinCol(i) * dens, t);
        col += glow * 0.05 * (0.3 + 0.7 * noise12(p / max(gR, 0.01) * 0.8 + 13.0));
    }
    return col;
}

// Sparse brighter lights of the skyline (big offices, beacons, a crane) as
// slightly smaller discs, plus red aircraft-warning lights on the tallest
// towers blinking at ~1 Hz. 2x2 gather on a 0.06 lattice.
vec3 farLights(vec2 p)
{
    vec3 acc = vec3(0.0);
    const float W = 0.23;
    float i = floor(p.x / W), top = farTop(i);
    if (top > 0.6) {
        vec2 lp = vec2((i + 0.5 + 0.2 * (hash11(i * 4.1) - 0.5)) * W, top + 0.004);
        float blink = step(0.45, fract(gT * 0.8 + hash11(i)));
        acc += vec3(1.0, 0.06, 0.02) * 1.1 * blink * pointLight(p - lp, lp, 0.8);
    }
    vec2 S = vec2(0.06) * max(1.0, gR * 0.82 / 0.05);
    vec2 g = p / S - 0.5, i0 = floor(g);
    for (int k = gZero; k < 4; k++) {
        vec2 id = i0 + vec2(float(k & 1), float(k >> 1));
        vec4 h = hash42(id + 71.0);
        if (h.w > 0.33) continue;
        vec2 lp = (id + 0.5 + (h.xy - 0.5) * 0.25) * S;
        float tt = farTop(floor(lp.x / W));
        if (lp.y > tt - 0.01 || lp.y < HORIZON + 0.06) continue;
        vec3 c = h.z < 0.6 ? vec3(1.0, 0.7, 0.4) : vec3(0.7, 0.85, 1.0);
        acc += c * (0.25 + 0.6 * h.z) * pointLight(p - lp, lp, 0.8);
    }
    return acc;
}

// --- buildings across the street: 0.5-wide lots -> (x0, x1, roof, seed).
// A roof of 0 is an empty lot, which leaves the skyline visible.
vec4 nearBld(float i)
{
    vec4 h = hash42(vec2(i, 7.0));
    float top = h.z < 0.18 ? 0.0 : 0.48 + 0.7 * h.z * h.z;
    return vec4(i * 0.5 + 0.012 + 0.04 * h.x, (i + 1.0) * 0.5 - 0.012 - 0.04 * h.y, top, h.w);
}
float rectMask(vec2 p, vec4 b, float e)
{
    return smoothstep(b.x - e, b.x + e, p.x) * smoothstep(b.y + e, b.y - e, p.x)
         * smoothstep(b.z + e, b.z - e, p.y) * smoothstep(HORIZON - 0.02 - e, HORIZON - 0.02 + e, p.y);
}
float nearMask(vec2 p, float e)
{
    float i = floor(p.x / 0.5), side = fract(p.x / 0.5) < 0.5 ? -1.0 : 1.0;
    return max(rectMask(p, nearBld(i), e), rectMask(p, nearBld(i + side), e));
}
vec3 nearFacade(vec2 p)
{
    // dark masonry, lit from below by the street and briefly by lightning
    float up = sat((p.y - HORIZON) * 3.0);
    return vec3(0.016, 0.012, 0.011) * (0.4 + 1.8 * exp(-up * 3.5)) + gFlash * vec3(0.05, 0.055, 0.075);
}

vec3 windowColor(float h, float seed)
{
    if (h < 0.42) return vec3(1.0, 0.5, 0.18);    // incandescent / warm LED
    if (h < 0.74) return vec3(1.0, 0.74, 0.46);   // warm white
    if (h < 0.92) return vec3(0.68, 0.86, 1.0);   // fluorescent office light
    return vec3(0.3, 0.45, 1.0) * (0.35 + 0.65 * noise11(gT * 7.0 + seed * 91.0)); // television
}

// Window lattice of the near buildings. Lattice spacing exceeds the disc
// radius, so only the 2x2 lattice points around the pixel can reach it.
// A window is lit with a per-building probability and switches every minute
// or so. Row 0 is shop fronts: wider, brighter, mostly lit.
float windowOn(vec2 id, vec4 h, vec4 b)
{
    float on = hash12(id + floor(gT / (40.0 + 60.0 * h.y) + h.z) * 3.1);
    return step(on, id.y < 0.5 ? 0.75 : 0.25 + 0.4 * b.w);
}
vec3 nearWindows(vec2 p)
{
    vec2 S = vec2(0.066, 0.078) * max(1.0, gR / 0.054);
    vec2 o = vec2(0.0, HORIZON + 0.012);
    vec3 acc = vec3(0.0);
    if (gSharp > 0.5) {
        // in focus: lit rectangles, LOD to their average when below a pixel
        vec2 id = floor((p - o) / S);
        vec2 lp = o + (id + 0.5) * S, f = (p - lp) / S;
        vec4 b = nearBld(floor(lp.x / 0.5));
        if (id.y >= 0.0 && lp.x > b.x + 0.03 && lp.x < b.y - 0.03 && lp.y < b.z - 0.035) {
            vec4 h = hash42(id * vec2(1.0, 7.3) + 3.0);
            vec3 c = windowColor(h.x, h.z) * (0.35 + 0.9 * h.w * h.w) * windowOn(id, h, b);
            vec2 hs = id.y < 0.5 ? vec2(1.1, 1.6) : vec2(1.45, 1.35);    // shop windows are wider
            float win = smoothstep(0.5, 0.36, max(abs(f.x) * hs.x, abs(f.y) * hs.y));
            float lod = smoothstep(0.15, 0.6, gW / S.x);
            acc = c * 1.7 * mix(win, 0.32, lod);
        }
    } else {
        vec2 g = (p - o) / S - 0.5, i0 = floor(g);
        for (int k = gZero; k < 4; k++) {
            vec2 id = i0 + vec2(float(k & 1), float(k >> 1));
            if (id.y < 0.0) continue;
            vec2 lp = o + (id + 0.5) * S;
            vec4 b = nearBld(floor(lp.x / 0.5));
            if (lp.x < b.x + 0.03 || lp.x > b.y - 0.03 || lp.y > b.z - 0.035) continue;
            vec4 h = hash42(id * vec2(1.0, 7.3) + 3.0);
            if (windowOn(id, h, b) < 0.5) continue;
            lp += (h.zy - 0.5) * 0.007;  // windows are not perfectly regular
            vec3 c = windowColor(h.x, h.z) * (0.35 + 0.9 * h.w * h.w) * (id.y < 0.5 ? 1.5 : 1.0);
            acc += c * pointLight(p - lp, lp, 0.92 + 0.12 * h.y);
        }
    }
    return acc;
}

// Street lamps along the far kerb, ~0.7 apart, sodium or LED, plus their
// broken reflections on the wet road and the pool of light on the pavement.
vec3 streetLamps(vec2 p)
{
    const float SP = 0.7;
    vec3 acc = vec3(0.0);
    float i0 = floor(p.x / SP), side = fract(p.x / SP) < 0.5 ? -1.0 : 1.0;
    for (int k = gZero; k < 2; k++) {
        float i = i0 + (k == 0 ? 0.0 : side);
        vec3 h = hash31(i * 3.7 + 1.3);
        vec2 lp = vec2((i + 0.5 + 0.35 * (h.x - 0.5)) * SP, LAMP_Y + 0.025 * h.y);
        vec3 c = h.z < 0.6 ? vec3(1.0, 0.46, 0.13) : vec3(0.85, 0.92, 1.0);
        float shimmer = 1.0 + 0.06 * sin(gT * (9.0 + 5.0 * h.y) + h.x * 40.0);
        acc += c * 3.2 * shimmer * (pointLight(p - lp, lp, 1.05) + 0.1 * halo(p - lp, 0.12));
        // the reflection on the wet asphalt, broken up by ripples and rain
        float rip = 0.25 + 1.1 * noise12(vec2(lp.x * 50.0, p.y * 22.0 - gT * 1.3));
        acc += c * 0.5 * rip * vStreak(p, lp.x, 0.0, HORIZON - 0.035, 1.1);
        // pavement pool (wide, soft)
        vec2 dq = (p - vec2(lp.x, HORIZON - 0.012)) / vec2(0.09, 0.016);
        acc += c * 0.04 * exp(-dot(dq, dq));
    }
    return acc;
}

// Traffic: two lanes of cars in 0.9-long slots moving at constant speed.
// Near lane drives right (white headlights in front, red tail lights
// behind); far lane drives left. Each light also streaks on the road.
vec3 traffic(vec2 p)
{
    vec3 acc = vec3(0.0);
    for (int lane = gZero; lane < 2; lane++) {
        float dir = lane == 0 ? 1.0 : -1.0;
        float y = lane == 0 ? 0.175 : 0.24;
        float reach = max(gR * 1.3 + gW * 3.0, gHalo > 0.0 ? 0.26 : 0.0);   // halos reach further than discs
        if (p.y > y + 0.03 + reach || p.y < y - 0.2 - reach) continue;
        float v = lane == 0 ? 0.33 : 0.26, slot = 0.9;
        float shift = mod(v * gT, slot * 1024.0);   // wrapped: keeps float precision for hours
        float u = p.x - dir * shift;
        float c0 = floor(u / slot), side = fract(u / slot) < 0.5 ? -1.0 : 1.0;
        for (int k = gZero; k < 2; k++) {
            float ci = c0 + (k == 0 ? 0.0 : side);
            vec4 h = hash42(vec2(ci, float(lane) * 13.0 + 1.0));
            if (h.x > 0.6 * TRAFFIC) continue;
            float xf = (ci + 0.2 + 0.5 * h.y) * slot + dir * shift;   // front of the car
            vec3 head = h.z < 0.5 ? vec3(1.0, 0.86, 0.66) : vec3(0.85, 0.92, 1.0);
            vec3 tail = vec3(1.0, 0.04, 0.015) * (0.8 + 0.6 * step(0.8, h.w)); // some brake
            float sz = lane == 0 ? 1.18 : 1.1;                                 // nearer: bigger discs
            for (int j = gZero; j < 2; j++) {
                float o = float(j) * 0.02;
                vec2 a = vec2(xf - dir * o, y + 0.003 * float(j));
                vec2 b = vec2(xf - dir * (0.15 + o), y + 0.012);
                acc += head * 2.4 * (pointLight(p - a, a, sz) + 0.08 * halo(p - a, 0.1))
                     + tail * 1.0 * pointLight(p - b, b, sz);
            }
            float rip = 0.3 + 1.0 * noise12(vec2(xf * 9.0, p.y * 30.0));
            acc += rip * (head * 0.3 * vStreak(p, xf - dir * 0.01, y - 0.2, y - 0.02, sz)
                        + tail * 0.2 * vStreak(p, xf - dir * 0.16, y - 0.17, y - 0.02, sz));
        }
    }
    return acc;
}

// Traffic signals and neon shop signs at street level.
vec3 signs(vec2 p)
{
    vec3 acc = vec3(0.0);
    for (int k = gZero; k < 2; k++) {
        float fk = float(k);
        vec2 lp = vec2(0.52 + fk * 0.93, 0.392 + 0.012 * fk);
        float ph = mod(gT + fk * 9.0, 26.0);
        vec3 c = ph < 11.0 ? vec3(0.05, 1.0, 0.45) : (ph < 14.0 ? vec3(1.0, 0.5, 0.03) : vec3(1.0, 0.03, 0.02));
        acc += c * 1.4 * (pointLight(p - lp, lp, 1.0) + 0.08 * halo(p - lp, 0.09));
        acc += c * 0.25 * vStreak(p, lp.x, 0.0, HORIZON - 0.05, 1.05) * (0.3 + 1.2 * noise12(vec2(fk * 7.0, p.y * 30.0 - gT)));
    }
    // neon: magenta bar steady, teal bar buzzing
    float buzz = step(0.12, hash11(floor(gT * 14.0))) * (0.85 + 0.15 * sin(gT * 120.0));
    acc += vec3(1.0, 0.08, 0.45) * 1.1 * hStreak(p, 0.98, 1.08, 0.352);
    acc += vec3(0.05, 0.85, 0.9) * 0.9 * buzz * hStreak(p, 0.13, 0.25, 0.366);
    acc += vec3(1.0, 0.08, 0.45) * 0.15 * vStreak(p, 1.03, 0.0, HORIZON - 0.06, 1.1);
    return acc;
}

// Wet street in front of the buildings: dark asphalt mirroring the warm sky.
vec3 ground(vec2 p)
{
    vec3 c = vec3(0.005, 0.005, 0.006) + vec3(0.05, 0.025, 0.012) * smoothstep(0.02, 0.32, p.y);
    c += vec3(0.015, 0.012, 0.011) * smoothstep(HORIZON - 0.05, HORIZON - 0.02, p.y);   // pavement
    return c + gFlash * vec3(0.03, 0.035, 0.05);
}

// The full city. e = edge softness: gR in bokeh mode, the footprint when sharp.
vec3 city(vec2 p)
{
    float e = gSharp > 0.5 ? max(gW, 0.0008) : gR;
    vec3 col = skyColor(p);
    col = mix(col, farFacade(p), farMask(p, e));
    col = mix(col, nearFacade(p), nearMask(p, e));
    col = mix(col, ground(p), smoothstep(HORIZON - 0.02 + e, HORIZON - 0.02 - e, p.y));
    col += farLights(p) + nearWindows(p) + streetLamps(p) + traffic(p) + signs(p);
    return col;
}

// Mist scatters light over wide angles: the veil is the city convolved with a
// very wide kernel, written analytically (sky glow + the warm band of street
// light + the window glow of the buildings across the street). It is kept at
// the scene's real local average so the mist only redistributes light.
vec3 veil(vec2 p)
{
    vec3 sky = mix(vec3(0.07, 0.035, 0.018), vec3(0.008, 0.01, 0.018), smoothstep(0.3, 1.1, p.y));
    sky = mix(sky, vec3(0.04, 0.02, 0.01), smoothstep(1.0, 1.2, p.y));   // the deck overhead (see skyColor)
    float band = exp(-(p.y - 0.3) * (p.y - 0.3) * 18.0);
    float lampsX = 0.55 + 0.45 * sin(p.x / 0.7 * TAU - 1.0);   // rough lamp spacing
    vec3 street = vec3(1.0, 0.55, 0.28) * 0.07 * band * (0.6 + 0.6 * lampsX);
    float bld = smoothstep(HORIZON, HORIZON + 0.08, p.y) * smoothstep(1.0, 0.5, p.y);
    return sky + street + vec3(0.9, 0.7, 0.5) * 0.03 * bld + gFlash * vec3(0.1, 0.11, 0.15);
}

// ---------------------------------------------------- optional iChannel0
// Cover-fit the channel to the screen; mirror outside so drops looking past
// the frame see plausible content. Highlights are inverse-tonemapped so they
// bloom into bright bokeh the way real lights would.
vec3 channelSample(vec2 p, float lod)
{
    vec2 res = iChannelResolution[0].xy;
    float ia = res.x / max(res.y, 1.0);
    vec2 uv = (p - gCenter) / vec2(max(gAspect, ia), max(gAspect / ia, 1.0)) + 0.5;
    uv = 1.0 - abs(1.0 - mod(uv, 2.0));   // mirrored repeat
    vec3 c = srgbToLinear(textureLod(iChannel0, uv, lod).rgb);
    float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
    float k = smoothstep(0.5, 1.0, l);
    return c * (1.0 + 7.0 * k * k);
}
float channelLod(float sizeScreenHeights)
{
    float texH = iChannelResolution[0].y;   // approx texels per screen height
    return log2(max(sizeScreenHeights * texH, 1.0));
}
// Defocus from a mipmapped channel: 24 taps on a golden-angle spiral (a
// uniform disc kernel) read from a fine mip, so each tap's highlights are
// boosted (see channelSample) before averaging and bright points still
// bloom into discs.
vec3 channelBokeh(vec2 p, float soft)
{
    float R = gR * (1.0 + soft * 0.5);
    float lod = channelLod(R * 0.34);
    vec3 acc = vec3(0.0);
    for (int i = gZero; i < 24; i++) {
        float fi = float(i) + 0.5;
        float a = fi * 2.39996, r = R * sqrt(fi / 24.0);
        acc += channelSample(p + r * vec2(cos(a), sin(a)), lod);
    }
    return acc / 24.0;
}

// ============================================================== the glass
// Units: screen heights, y up. The water is a height field h(x, y) above the
// glass together with its gradient. It is accumulated over drop layers with a
// smooth max, so drops that touch merge into one meniscus instead of cutting
// through each other. Every layer works on hashed grid cells, so the cost per
// pixel is constant.

// --- sliding drops ---------------------------------------------------------
// Stick-slip. Time is cut into steps of T s. In step k the drop lurches
// (instant start, ease-out stop) during the first m_k*T s, then sticks.
// Each step covers a hashed distance, and the running total
// S(k) = k*D + A*(hash(k) - hash(0)) is a telescoping sum, so it costs O(1)
// and stays monotonic because A < D.
float stepS(float k, float D, float sd) { return k * D + 0.85 * D * (hash11(k * 1.37 + sd) - hash11(sd)); }
float stepM(float k, float sd) { return mix(0.2, 0.65, hash11(k * 2.71 + sd + 5.0)); }

vec2 slideDist(float u, float T, float D, float sd)   // (distance, speed) after u s of sliding
{
    float k = floor(u / T), m = stepM(k, sd);
    float x = sat(fract(u / T) / m);
    float a = stepS(k, D, sd), b = stepS(k + 1.0, D, sd);
    float v = x < 1.0 ? (b - a) * 2.0 * (1.0 - x) / (m * T) : 0.0;
    return vec2(mix(a, b, 1.0 - (1.0 - x) * (1.0 - x)), v);
}
float slideTime(float s, float T, float D, float sd)  // exact inverse: when was distance s reached
{
    float k = floor(s / D);
    // S(k) stays within 0.85*D of k*D, so the step containing s is k-1, k or k+1
    if (stepS(k, D, sd) > s) k -= 1.0;
    else if (stepS(k + 1.0, D, sd) <= s) k += 1.0;
    float a = stepS(k, D, sd), b = stepS(k + 1.0, D, sd);
    float x = 1.0 - sqrt(max(1.0 - sat((s - a) / max(b - a, 1e-6)), 0.0));
    return (k + x * stepM(k, sd)) * T;
}

// Lateral wander as a function of distance slid. Track and beads follow the
// same path, so they line up with the drop that made them.
// A slow meander plus small kinks where the drop was deflected by beads.
float pathX(float s, vec4 A, float sd)
{
    return A.z + A.w * ((noise11(s * 7.0 + sd) - 0.5) * 2.0 + (noise11(s * 30.0 + sd * 1.7) - 0.5) * 0.45);
}

// Sweep records: where sliding drops (8 = 2 layers x 2 columns x current and
// previous cycle) and the mouse cleared the glass. A static bead whose centre
// lies in a track and which is older than the sweep was picked up by the
// drop. It then re-forms slowly as the track mists over (gRegrow0..1 s after
// the sweep), so tracks never "pop" full again.
// The track is evaluated at the bead's own centre (path, width, extent and
// when the drop passed there), so every pixel of a bead makes the same
// decision and no bead is ever cut in two.
float gTrX[8], gTrW[8];  // path x and half-width at the pixel's row (a quick reject test)
vec3  gTrE[8];       // track extent: (top y, distance slid s, drop radius); bottom = top - s - radius
vec4  gTrS[8];       // stick-slip state: (time since it broke loose, step time T, mean step D, seed)
vec2  gTrP[8];       // path: (x, wander)
vec3  gHead[4];      // the sliding drops themselves (x, y, radius): what they touch merges into them
vec2  gWipeA, gWipeB;// the wipe stroke: press point -> cursor
float gWipeR, gWipeAge, gRegrow0, gRegrow1;

// Distance from c to the wipe stroke (a capsule from gWipeA to gWipeB).
float wipeDist(vec2 c)
{
    vec2 ab = gWipeB - gWipeA;
    float t = sat(dot(c - gWipeA, ab) / max(dot(ab, ab), 1e-8));
    return distance(c, gWipeA + ab * t);
}

// Size factor for a bead of radius r and age 'age' at c. 0 = picked up by a
// drop, regrowing as the track mists over; also 0 while a sliding drop
// touches it (it has merged into the drop). Beads just outside a track edge
// swell (up to x1.7) with the water pushed aside, then shrink back on the
// same timescale. (The finger wipe never touches beads: they are outside.)
float sweep(vec2 c, float r, float age)
{
    float f = 1.0, g = 1.0;
    for (int i = gZero; i < 8; i++) {
        vec3 E = gTrE[i];
        float sc = E.x - c.y;                            // how far the drop had slid at the bead's row
        if (abs(c.x - gTrX[i]) > 2.5 * gTrW[i] + 0.03 || sc < 0.0 || sc > E.y + E.z) continue;   // far from this track
        vec4 S = gTrS[i];
        float hw = E.z * (0.88 + 0.2 * noise11(sc * 45.0 + S.w));
        float ed = abs(c.x - pathX(sc, vec4(0.0, 0.0, gTrP[i]), S.w)) - hw;
        if (ed > 0.45 * hw) continue;                    // not on or beside this track
        float tAge = sc < E.y ? S.x - slideTime(sc, S.y, S.z, S.w) : 0.0;
        if (age <= tAge) continue;                       // landed after the drop passed
        float k = smoothstep(gRegrow0, gRegrow1, tAge);
        if (ed < 0.3 * r) f = min(f, k);
        else g = max(g, 1.0 + 0.7 * (1.0 - ed / (0.45 * hw)) * (1.0 - k));
    }
    for (int i = gZero; i < 4; i++)
        if (distance(c, gHead[i].xy) < gHead[i].z + r) f = 0.0;
    return f * g;
}

// Smooth max of two (h, dh/dx, dh/dy, r) samples. For the polynomial smooth
// max, mix(grad_b, grad_a, w) is the exact gradient (the k-term cancels).
vec4 smaxF(vec4 a, vec4 b, float k)
{
    float w = sat(0.5 + 0.5 * (a.x - b.x) / k);
    vec4 r = mix(b, a, w);
    r.x += k * w * (1.0 - w);
    return r;
}

// Normalised spherical cap with contact angle A: contact line at q = 1,
// h(q) = sqrt(Rc^2 - q^2) - Rc*cosA with Rc = 1/sinA, edge slope tan(A).
// Outside it continues linearly into negative values, which keeps the
// smooth union continuous and gives a signed distance for antialiasing.
vec2 capProfile(float q, float sinA, float cosA)
{
    float Rc = 1.0 / sinA;
    if (q < 1.0) {
        float s = sqrt(max(Rc * Rc - q * q, 1e-6));
        return vec2(s - Rc * cosA, -q / s);
    }
    float slope = sinA / max(cosA, 0.05);
    return vec2(-(q - 1.0) * slope, -slope);
}

// One drop. dw = pixel offset warped into the drop's round unit frame,
// J = d(dw)/d(pixel), r = radius. Returns (h, grad h, r). Slopes depend only
// on shape, not size, as for real drops.
vec4 dropEval(vec2 dw, mat2 J, float r, float sinA, float cosA)
{
    float len = length(dw);
    vec2 hp = capProfile(len / r, sinA, cosA);
    vec2 gq = len > 1e-7 ? (dw / len) * J : vec2(0.0);   // row-vector * J = J^T n
    return vec4(r * hp.x, hp.y * gq, r);
}

// --- static beads ----------------------------------------------------------
// Static bead layers: (cell, r min, r max, power-law exponent) and
// (life s, grid rotation, seed, contact angle rad). Sizes scale with DROP_SIZE.
const vec4 BEAD_A[3] = vec4[3](vec4(0.0075, 0.0005, 0.0027, 2.5),   // condensation micro-beads
                               vec4(0.021,  0.0011, 0.0075, 2.3),   // small rain beads
                               vec4(0.06,   0.003,  0.024,  1.9));  // medium / large drops
const vec4 BEAD_B[3] = vec4[3](vec4(14.0, 0.35, 11.0, 0.68),   // flat: below the TIR angle
                               vec4(30.0, -0.6, 23.0, 0.98),
                               vec4(45.0, 0.2, 37.0, 0.95));

// Where beads land: micro-beads follow the mist patches (the first two
// octaves of the mist fbm), rain beads land in gusty clusters. Sampled at
// the bead's centre, so a bead is either there or not, never cut in half.
float beadDensity(int L, vec2 c)
{
    float d = (L == 1 ? 0.7 : 0.5) * RAIN_AMOUNT * (0.35 + 1.1 * noise12(c * 2.2 + 17.0));
    if (L == 0) {
        vec2 q = c * 2.3 + 3.0;
        float m = (noise12(q) * 0.5 + noise12(mat2(1.6, 1.2, -1.2, 1.6) * q + 7.3) * 0.25) / 0.75;
        d = (0.1 + 0.9 * FOG) * smoothstep(0.1, 0.8, m) * 0.9;
    }
    return d;
}

// One bead per cell of a rotated grid (so no axis-aligned lattice shows),
// power-law radius. Every `life` s (hashed per cell) the cell's bead is
// reborn elsewhere in the cell: a new impact pops in within 60 ms, and the
// old one shrinks away as if it merged into a neighbour.
// Returns the radius (before sweeping) and the centre c, age, the room it may
// swell into (rJit), sag, which life n of the cell this is, and the
// existence hash hw (the bead exists if hw <= beadDensity(L, c)).
float beadCell(int L, vec2 p, out vec2 id, out vec2 c, out float age, out float rJit,
               out float sag, out float n, out float hw)
{
    vec4 a = BEAD_A[L], b = BEAD_B[L];
    float cell = a.x * DROP_SIZE;
    float ca = cos(b.y), sa = sin(b.y);
    mat2 Rm = mat2(ca, sa, -sa, ca);                  // world -> grid (orthonormal)
    id = floor((Rm * p) / cell);
    vec4 h0 = hash42(id + b.z);
    float P = b.x * (0.6 + 0.8 * h0.x);
    float tt = gT / P + h0.y;
    n = floor(tt);
    age = fract(tt) * P;
    vec4 h = hash42(id * 1.37 + n * 11.13 + b.z * 3.1);
    hw = h.w;
    float r = powerLaw(h.z, a.y * DROP_SIZE, a.z * DROP_SIZE, a.w);
    sag = smoothstep(0.006, 0.02, r) * 0.3;
    float rCap = 0.42 * cell / ((1.0 + sag) * 1.12);    // must stay inside its cell
    r = min(r, rCap);
    rJit = min(r * 1.7, rCap);                           // leaves room to swell at a track edge
    float ext = rJit * (1.0 + sag) * 1.12 / cell;
    c = ((id + 0.5 + (h.xy - 0.5) * (1.0 - 2.0 * ext)) * cell) * Rm;   // grid -> world
    return r * smoothstep(0.0, 0.06, age) * smoothstep(P, P - 0.4, age);
}

// Pinned contact lines aren't circles: a small 2nd and 3rd angular harmonic
// (no atan needed), more on big beads than on tiny ones, which surface
// tension keeps round. Big beads sag: the lower half bulges down.
// Touching drops coalesce at once, so a bead never sits half inside a bigger
// one (that reads as a heart or a double blob): once this layer's bead is
// found (k = L), the loop looks up the coarser layers' beads at its centre,
// and if one of them touches it, it has merged into that one. (One loop, one
// call site: keeps the compiled shader small.)
void beadLayer(inout vec4 F, vec2 p, int L)
{
    vec2 id0 = vec2(0.0), c0 = p;
    float r0 = 0.0, sag0 = 0.0, n0 = 0.0;
    for (int k = L; k < 3; k++) {
        bool own = k == L;
        vec2 id, cc; float age, rJit, sag, n, hw;
        float R = beadCell(k, c0, id, cc, age, rJit, sag, n, hw);
        float dd = distance(c0, cc);
        bool far = dd > (own ? 1.42 * rJit * (1.0 + sag) : rJit * (1.0 + sag) * 1.1 + r0);   // can't reach
        if (R < 2e-5 || far || hw > beadDensity(k, cc)) { if (own) return; continue; }
        R = min(R * sweep(cc, R, age), rJit);
        if (own) {
            if (R < 2e-5) return;
            id0 = id; c0 = cc; r0 = R; sag0 = sag; n0 = n;
        } else if (dd < R * (1.0 + sag) * 1.1 + r0) return;   // (1.1: room for the wobbly contact line)
    }
    vec2 d = p - c0;
    float ld = length(d);
    vec2 u = ld > 1e-7 ? d / ld : vec2(1.0, 0.0);
    float c2 = u.x * u.x - u.y * u.y, s2 = 2.0 * u.x * u.y;
    float c3 = u.x * c2 - u.y * s2, s3 = u.y * c2 + u.x * s2;
    vec4 hs = hash42(id0 * 3.3 + n0 + BEAD_B[L].z);
    float amp = mix(0.3, 1.0, smoothstep(0.002, 0.012, r0));
    float irr = 1.0 + dot(vec4(c2, s2, c3, s3), (hs - 0.5) * vec4(0.13, 0.13, 0.05, 0.05)) * amp;
    // sag: the lower half hangs heavier, a little longer and fuller low down
    // (width factor w = 1 + 0.9 sag t^2, t = 0 at the equator .. 1 at the bottom)
    float sy = d.y < 0.0 ? 1.0 / (1.0 + 0.6 * sag0) : 1.0;
    float t = d.y < 0.0 ? min(-d.y * sy / r0, 1.0) : 0.0;
    float w = 1.0 + 0.9 * sag0 * t * t;
    float dwdy = t < 1.0 ? -1.8 * sag0 * t * sy / r0 : 0.0;
    mat2 J = mat2(1.0 / w, 0.0, -d.x * dwdy / (w * w), sy);
    float th = BEAD_B[L].w + 0.25 * (fract(hs.x * 7.3) - 0.5) - sag0;   // big beads spread flatter
    F = smaxF(F, dropEval(vec2(d.x / w, d.y * sy), J, r0 * irr, sin(th), cos(th)), r0 * 0.25);
}


// Drop of column ci in cycle n: A = (radius, start y, path x, wander),
// B = (step time T, mean step D, break-loose time, seed). False = dry cycle.
// rr = (r min, r max, chance that a cycle has a drop).
// D is raised if needed so the drop is off-screen 1.5 s before the cycle ends.
bool sliderSetup(float ci, float n, float P, float colW, vec3 rr, float seed, out vec4 A, out vec4 B)
{
    vec4 h1 = hash42(vec2(ci * 7.13 + n * 1.71, seed + 3.1));
    vec4 h2 = hash42(vec2(ci * 3.37 + n * 5.93, seed + 9.4));
    float r = mix(rr.x, rr.y, h1.z * h1.z) * DROP_SIZE;
    float y0 = mix(0.3, 1.3, h1.y);
    float T = mix(0.3, 0.8, h2.x) / SLIDE_SPEED;
    float tStart = 1.5 / SLIDE_SPEED + h2.y * 0.2 * P;
    float travel = y0 + r * 4.0 + 0.05;
    float D = max(mix(0.035, 0.1, h2.z) * DROP_SIZE, T * travel / max(P - tStart - 1.5 / SLIDE_SPEED, 0.5));
    A = vec4(r, y0, (ci + 0.5 + (h1.x - 0.5) * 0.4) * colW, r * mix(0.4, 1.4, h2.w));
    B = vec4(T, D, tStart, ci * 1.17 + n * 3.71 + seed);
    return h1.w <= rr.z * RAIN_AMOUNT;
}

// One column: back-to-back cycles of P s. The drop swells at its start point
// (fed by the rain), breaks loose, slides off-screen and leaves beads and a
// cleared track as wide as itself. The previous cycle's track is evaluated
// too, so its mist and sweep record carry on smoothly across the cycle
// boundary.
// fog: x = cleared, y = denser rim along track edges, z = wet film.
void slideColumn(inout vec4 F, inout vec3 fog, vec2 p, float ci, float colW, vec3 rr, float seed, int slot)
{
    vec4 hc = hash42(vec2(ci, seed));
    float P = (7.0 + 7.0 * hc.x) / SLIDE_SPEED;
    float tt = gT / P + hc.y;
    float n = floor(tt), tc = fract(tt) * P;
    for (int k = gZero; k < 2; k++) {
        vec4 A, B;
        if (!sliderSetup(ci, n - float(k), P, colW, rr, seed, A, B)) continue;
        float u = tc + float(k) * P - B.z;                 // time since it broke loose
        vec2 sv = u > 0.0 ? slideDist(u, B.x, B.y, B.w) : vec2(0.0);
        float s = sv.x;
        float grow = smoothstep(0.0, B.z, tc + float(k) * P);
        float rd = A.x * mix(0.4, 1.0, grow);
        float sy = A.y - p.y;                              // distance slid when at this row

        // ---- cleared track (and the sweep record for the bead layers).
        // The record is kept for every row (clamped to the track's ends) with
        // its vertical extent, and sweep() tests the bead's centre against
        // that, so a bead straddling the track's end is never cut in two.
        if (u > 0.0) {
            float syc = clamp(sy, 0.0, s + rd);
            float xp = pathX(syc, A, B.w);
            float hwS = rd * (0.84 + 0.2 * noise11(syc * 45.0 + B.w));   // smooth width for the record
            gTrX[slot * 2 + k] = xp; gTrW[slot * 2 + k] = hwS + 0.04 * rd;
            gTrE[slot * 2 + k] = vec3(A.y, s, rd);
            gTrS[slot * 2 + k] = vec4(u, B.x, B.y, B.w);
            gTrP[slot * 2 + k] = A.zw;
        }
        if (u > 0.0 && sy > 0.0 && sy < s + rd) {
            float xp = gTrX[slot * 2 + k];
            float age = sy < s ? u - slideTime(sy, B.x, B.y, B.w) : 0.0;
            float hw = rd * (0.84 + 0.2 * noise11(sy * 45.0 + B.w) + 0.08 * noise11(sy * 300.0 + B.w))   // ragged edges,
                     * sqrt(min(sy / rd, 1.0) * (2.0 - min(sy / rd, 1.0)));   // round where the drop started
            float dx = abs(p.x - xp);
            // re-mists with a noisy front: condensation nucleates in patches
            // across the whole width, so old tracks break up into islands
            // instead of shrinking to a hairline
            float front = age / REFOG_TIME + 0.06 * (dx / hw)
                        + 0.8 * (noise12(p * vec2(150.0, 70.0)) * 0.4 + noise12(p * vec2(38.0, 16.0)) * 0.6 - 0.5);
            // only two cycles are tracked: whatever is left of the older track
            // mists over during the second half of this cycle, so it never pops
            float keep = k == 1 ? 1.0 - smoothstep(0.5 * P, P, tc) : 1.0;
            fog.x = max(fog.x, smoothstep(hw, hw * 0.86, dx) * (1.0 - smoothstep(0.55, 1.0, front)) * keep);
            // the mist the drop pushed aside piles up in a slightly denser rim
            fog.y = max(fog.y, exp(-pow((dx - 1.08 * hw) / (0.2 * hw), 2.0)) * (1.0 - smoothstep(0.3, 1.0, age / REFOG_TIME)) * keep);
            fog.z = max(fog.z, smoothstep(hw, hw * 0.6, dx) * exp(-age * 0.8) * keep);
        }
        if (k == 1) continue;                              // old drop is gone, beads faded

        // ---- the drop: fat leading edge, tapered tail that stretches with speed.
        // The two halves join smoothly (C1), so no crease runs across the drop.
        vec2 c = vec2(pathX(s, A, B.w), A.y - s);
        gHead[slot] = vec3(c, rd * 1.1);              // (the front bulges to 1.09 rd)
        float stretch = 1.0 + 0.3 * grow + 1.3 * sat(sv.y / 0.3);
        // a resting drop only sags; the pointed tail comes with motion (and stays a little once it has slid)
        float taper = 0.12 + 0.13 * step(0.0, u) + 0.25 * sat(sv.y / 0.3);
        vec2 d = p - c;
        if (dot(d, d) < rd * rd * (2.0 + stretch) * (2.0 + stretch)) {
            float dxds = (pathX(s + 0.01, A, B.w) - pathX(s - 0.01, A, B.w)) * 50.0;
            vec2 up = normalize(vec2(-dxds, 1.0));          // head -> tail
            vec2 sd = vec2(up.y, -up.x);
            mat2 M = mat2(sd.x, up.x, sd.y, up.y);          // world -> (across, along)
            vec2 l = M * d;
            vec2 dw; mat2 JL;
            if (l.y > 0.0) {
                // narrows toward the tail: w = 1 + taper t^2/(t + 0.5), t = l.y/rd
                float t = l.y / rd, ti = 1.0 / (t + 0.5);
                float w = 1.0 + taper * t * t * ti, dwdt = taper * (t * t + t) * ti * ti;
                // stretched along: slope 0.92 at the equator (like the front), 1/stretch far up
                float is = 1.0 / stretch, e = exp(-2.0 * t);
                dw = vec2(l.x * w, l.y * (is + (0.92 - is) * e));
                JL = mat2(w, 0.0, l.x * dwdt / rd, is + (0.92 - is) * e * (1.0 - 2.0 * t));
            } else {
                dw = vec2(l.x, l.y * 0.92);                  // blunt, slightly bulging front
                JL = mat2(1.0, 0.0, 0.0, 0.92);
            }
            F = smaxF(F, dropEval(dw, JL * M, rd, 0.83, 0.56), rd * 0.2);   // ~56 deg
        }

        // ---- beads: water left in the track. Larger ones pinch off the tail
        // every drop length or so; between them a dotted residue of tiny ones.
        float fade = smoothstep(P, P - 1.5 / SLIDE_SPEED, tc);
        for (int q = gZero; q < 4; q++) {
            bool tiny = q > 1;
            float sp = A.x * (tiny ? 0.3 : mix(0.8, 1.2, hash11(B.w)));
            float j = floor(sy / sp);
            if ((q & 1) == 1) j += fract(sy / sp) < 0.5 ? -1.0 : 1.0;
            vec4 hb = hash42(vec2(j, B.w + (tiny ? 17.0 : 0.0)));
            if (hb.w > (tiny ? 0.7 : 0.85) * TRAIL_BEADS) continue;
            float sj = (j + 0.5 + 0.3 * (hb.x - 0.5)) * sp;
            if (sj < 0.005) continue;
            float rb = A.x * (tiny ? mix(0.06, 0.16, hb.z) : mix(0.1, 0.34, hb.z * hb.z)) * fade
                     * smoothstep(sj + 1.6 * A.x, sj + 2.6 * A.x, s);   // left as the tail passes
            vec2 cb = vec2(pathX(sj, A, B.w) + (hb.y - 0.5) * (tiny ? 1.1 : 0.7) * A.x, A.y - sj);
            vec2 db = p - cb;
            if (rb < 2e-5 || dot(db, db) > 2.0 * rb * rb) continue;
            float sy2 = db.y < 0.0 ? 0.87 : 1.0;
            // left behind by a receding contact line: flat (~40 deg, no TIR rim for the tiny ones)
            vec2 cs = tiny ? vec2(0.64, 0.77) : vec2(0.8, 0.6);
            F = smaxF(F, dropEval(vec2(db.x, db.y * sy2), mat2(1.0, 0.0, 0.0, sy2), rb, cs.x, cs.y), rb * 0.3);
        }
    }
}

// Fresnel reflectance leaving water into air (unpolarised); 1 under TIR.
float fresnelExit(float ci, float eta)
{
    float st2 = eta * eta * (1.0 - ci * ci);
    if (st2 >= 1.0) return 1.0;
    float ct = sqrt(1.0 - st2);
    float rs = (eta * ci - ct) / (eta * ci + ct);
    float rp = (eta * ct - ci) / (eta * ct + ci);
    return 0.5 * (rs * rs + rp * rp);
}

// =============================================================== mainImage
void mainImage(out vec4 fragColor, in vec2 fragCoord)
{
    // Loops run from gZero = min(iFrame, 0) = 0, a bound the compiler can't
    // fold, so the big functions below are compiled once and not unrolled or
    // inlined per call site. On ANGLE/D3D (FXC) that cuts compile time several
    // times over; the result is identical.
    gZero = min(iFrame, 0);
    float px = 1.0 / iResolution.y;
    vec2 p = fragCoord * px;                    // glass space, screen heights
    gT = iTime;
    gAspect = iResolution.x / iResolution.y;
    gCenter = vec2(0.5 * gAspect, 0.5);
    gR = max(0.042 * BOKEH_SIZE, 0.004);
    gNorm = 0.0016 / (gR * gR);
    vec2 lf = lightning(gT);
    gFlash = lf.x; gFlashX = lf.y;
    gSharp = 0.0; gW = 0.0; gE = gR * 0.04; gHalo = 0.0;
    bool useChannel = iChannelResolution[0].x > 0.0;

    // ---- mouse wipe: a finger stroke from where the button went down to the
    // cursor (held: clear now; released: re-mists if the host says when)
    gWipeB = iMouse.xy * px;
    gWipeA = abs(iMouse.zw) * px;
    gWipeR = WIPE_RADIUS;
    gWipeAge = 1e9;
    if (iMouse.z > 0.0) gWipeAge = 0.0;
#ifdef WIPE_FADE_UNIFORM
    else if (iMouseUpTime > 0.0) gWipeAge = max(iTime - iMouseUpTime, 0.0);
#endif
    gRegrow0 = 0.35 * REFOG_TIME;
    gRegrow1 = min(1.3 * REFOG_TIME, 6.0 / SLIDE_SPEED);
    for (int i = gZero; i < 8; i++) { gTrX[i] = -9.0; gTrW[i] = 0.0; gTrE[i] = vec3(0.0); gTrS[i] = vec4(0.0, 1.0, 1.0, 0.0); gTrP[i] = vec2(0.0); }
    for (int i = gZero; i < 4; i++) gHead[i] = vec3(-9.0, -9.0, 0.0);

    // ---- water on the glass: sliding drops first (they record their tracks
    // and where they are), then the static bead layers, which are swept from
    // those tracks and merge into the drops they touch.
    vec4 F = vec4(-1.0, 0.0, 0.0, 0.0);         // height, gradient, dominant radius
    vec3 fogS = vec3(0.0);                      // cleared, track rim, wet film
    for (int i = gZero; i < 4; i++) {           // 2 layers x (own column, nearer neighbour)
        bool big = i < 2;
        float colW = (big ? 0.14 : 0.085) * DROP_SIZE;
        float ci = floor(p.x / colW);
        if ((i & 1) == 1) ci += fract(p.x / colW) < 0.5 ? -1.0 : 1.0;
        // (r min, r max, chance per cycle): only drops past a critical size slide
        slideColumn(F, fogS, p, ci, colW, big ? vec3(0.014, 0.027, 0.3) : vec3(0.009, 0.014, 0.22), big ? 1.7 : 4.3, i);
    }
    float mistN = fbm(p * 2.3 + 3.0);           // patchiness of the mist
    for (int i = gZero; i < 3; i++) beadLayer(F, p, i);
    vec2 grad = F.yz;
    float cov = sat(F.x / (max(length(grad), 0.05) * px) + 0.5);   // AA'd water coverage

    // ---- mist: condensation micro-droplets scatter light. Patchy, denser at
    // the bottom of the pane, cleared in tracks and by the wipe, with a fine
    // grain fixed to the glass.
    float wd = wipeDist(p) + 0.012 * (noise12(p * 60.0) - 0.5);
    float wipe = smoothstep(gWipeR, gWipeR * 0.8, wd)
               * (1.0 - smoothstep(0.55, 1.0, gWipeAge / REFOG_TIME + 0.4 * (wd / gWipeR) * (wd / gWipeR)
                                              + 0.3 * (noise12(p * 90.0) - 0.5)));
    // the finger leaves faint streaks of water along the stroke
    vec2 wdir = gWipeB - gWipeA;
    wdir = dot(wdir, wdir) > 1e-6 ? normalize(wdir) : vec2(1.0, 0.0);
    float wv = dot(p - gWipeA, vec2(-wdir.y, wdir.x));
    wipe *= 1.0 - 0.35 * smoothstep(0.55, 0.9, noise11(wv * 420.0 + 5.0)) * smoothstep(0.2, 0.6, noise11(dot(p, wdir) * 30.0 + wv * 50.0));
    float clear = max(fogS.x * 0.93, wipe);
    float mist = FOG * (0.62 + 0.5 * mistN) * (1.0 + 0.3 * smoothstep(0.4, 0.0, p.y));
    mist *= 0.88 + 0.24 * noise12(p * 700.0);
    mist = sat(mist * (1.0 - clear) + FOG * 0.4 * fogS.y);

    // ---- each drop is a lens. The ray leaves the water through the curved
    // surface (refract, eta = IOR). Its bend maps to a scene offset, which
    // gives the inverted, minified "fisheye" image. Past the critical angle
    // there's total internal reflection: the dark rim.
    vec3 n = normalize(vec3(-grad, 1.0));       // outward water normal (+z = outdoors)
    vec3 Tr = refract(vec3(0.0, 0.0, 1.0), -n, IOR);
    float kq = 1.0 - IOR * IOR * (1.0 - n.z * n.z);   // < 0: TIR
    // equidistant fisheye: the offset grows with the bend angle, not its
    // tangent, so the grazing rays just inside the rim still land on the city
    float st = length(Tr.xy);
    vec2 dev = st > 1e-6 ? Tr.xy * (atan(st, max(Tr.z, 1e-4)) / st) : vec2(0.0);
    vec2 look = p + dev * REFRACT_DIST;
    float fw = max(length(dFdx(look)), length(dFdy(look)));   // footprint (uniform flow)

    // ---- the city, twice through one call site: pass 0 = defocused view
    // through the mist, pass 1 = the sharp image a drop focuses (only where
    // a drop is big enough to resolve it).
    // Mist softens disc edges (small-angle scattering), adds halos round
    // bright lights and a veil (wide-angle scattering); what goes into the
    // veil comes out of the direct image.
    // the fresh water film in a track runs in vertical rivulets that lens the
    // background a little (the bokeh edges seen through it wobble)
    vec2 film = fogS.z * 0.005 * (vec2(noise12(p * vec2(55.0, 6.0)), noise12(p * vec2(55.0, 6.0) + 7.7)) - 0.5);
    bool needSharp = cov > 0.0 && kq > 0.0 && F.w > 2.5 * px;
    vec3 bg = vec3(0.0), img = vec3(0.0);
    for (int pass = gZero; pass < 2; pass++) {
        if (useChannel || (pass == 1 && !needSharp)) break;
        gSharp = float(pass);
        // halos: rainy air glows round lamps (in both images) + mist scatter + lens bloom
        gHalo = pass == 0 ? 0.3 + 0.7 * mist : 0.3;
        gE = mix(max(gR * 0.03, 0.8 * px), gR * 0.55, mist);
        // A drop's image isn't perfectly sharp (spherical aberration, and it
        // forms a few mm off the focal plane): lights in it are small soft
        // blobs ~1.5 px or a few % of the drop across, not 1-px sparkles.
        gW = clamp(fw * max(1.6, 0.06 * F.w / px), 0.0009, 0.08);
        vec3 c = city(pass == 0 ? p + film : look);
        // rain-filled air between the window and the street glows with the
        // city light, so even a clear view never goes fully black
        c += 0.2 * veil(pass == 0 ? p : look);
        if (pass == 0) bg = c; else img = c;
    }
    gSharp = 0.0; gHalo = 0.0;
    if (useChannel) bg = channelBokeh(p, mist) + gFlash * vec3(0.05, 0.055, 0.075);
    vec3 Vp = useChannel ? channelSample(p, channelLod(0.3)) * 0.7 : veil(p);
    vec3 outside = mix(bg, Vp, mist * 0.5) + mist * vec3(0.004, 0.0036, 0.0034);
    // the mist a sliding drop pushed aside piles up along the track edges
    outside += Vp * (0.35 * FOG * fogS.y);

    vec3 col = outside;
    if (cov > 0.0) {
        if (kq <= 0.0) img = vec3(0.0);
        else if (useChannel) img = channelSample(look, channelLod(fw * 1.5));
        else if (!needSharp) img = mix(outside, veil(look), 0.5) * 1.15;   // bead too small to resolve an image
        img = min(img, vec3(60.0));
        float fr = fresnelExit(n.z, IOR);
        // reflected part: bounces inside the drop and mostly ends in the dark
        // room, with a little of the city leaking round from the far side
        vec3 refl = Vp * 0.22 + 0.0015;
        // thin bright line just inside the dark rim: rays near the critical
        // angle graze out at the widest angles and pick up the wide-angle glow
        // there: the lit deck along the bottom of the drop, little at the top
        float line = smoothstep(0.0, 0.05, kq) * (1.0 - smoothstep(0.05, 0.25, kq));
        vec3 wide = useChannel ? channelSample(p + dev * 0.3, channelLod(0.3)) * 0.7 : veil(p + dev * REFRACT_DIST);
        vec3 dropCol = (1.0 - fr) * img * vec3(0.9, 0.95, 0.97) + fr * refl + line * wide * 2.2;
        // room lamp glint. The drop is on the OUTSIDE face, so the camera only
        // sees its curved surface from inside the water, as a concave mirror:
        // the lamp shows where the internally reflected ray leaves through the
        // flat glass toward the lamp, on the side of the drop AWAY from the lamp
        // (a glint on the lamp's side would put the drop on the room side).
        vec3 Rw = reflect(vec3(0.0, 0.0, 1.0), n);
        vec2 rxy = Rw.xy * IOR;                                 // back out through the flat glass
        float esc = step(Rw.z, 0.0) * (1.0 - smoothstep(0.9, 1.0, length(rxy)));   // else trapped
        vec3 Rroom = vec3(rxy, -sqrt(max(1.0 - dot(rxy, rxy), 0.0)));
        float rl = max(dot(Rroom, normalize(vec3(-0.32, 0.55, -1.0))), 0.0);
        dropCol += SPECULAR * vec3(1.0, 0.86, 0.68) * (pow(rl, 225.0) * 45.0 + pow(rl, 15.0) * 0.6) * (fr + 0.03) * esc;
        col = mix(outside, dropCol, cov);
    }

    // ---- everything below is on the INSIDE of the pane, over the drops.
    // A thin condensation haze the drops and their tracks are seen through
    // (only the finger clears it): it softens them a little toward the
    // scattered city light and lifts them with the dim room light.
    float mistIn = FOG * 0.12 * (0.62 + 0.5 * mistN) * (1.0 + 0.3 * smoothstep(0.4, 0.0, p.y)) * (1.0 - wipe);
    float tauIn = exp(-0.8 * mistIn);
    col = col * tauIn + Vp * (1.0 - tauIn) + mistIn * vec3(0.004, 0.0036, 0.0034) * 2.0;

    // ---- faint reflection of the dark room on the pane (a lamp up-left).
    // The inner face reflects everywhere; the outer face only where it is
    // dry (glass-water reflects ~10x less than glass-air), so the reflection
    // dims to ~2/3 over the drops, unbent: the drops are behind it.
    vec2 lq = (p - vec2(0.22 * gAspect, 0.86)) / vec2(0.35, 0.28);
    col += ROOM_REFLECT * (vec3(1.0, 0.72, 0.45) * 0.05 * exp(-dot(lq, lq)) + vec3(0.0025, 0.0023, 0.0022)) * mix(1.0, 0.66, cov);

    // ---- camera: exposure, vignette, ACES, grain, sRGB
    col *= EXPOSURE;
    vec2 q = fragCoord / iResolution.xy - 0.5;
    col *= 1.0 - VIGNETTE * 0.75 * pow(dot(q, q) * 2.0, 1.25);
#ifdef OUTPUT_LINEAR_HDR
    fragColor = vec4(col, 1.0);
#else
    col = acesFitted(col);
    float gn = hash12(fragCoord + fract(iTime * 7.13) * vec2(113.0, 71.0)) - 0.5;
    gn += hash12(fragCoord * 1.7 + fract(iTime * 3.1) * vec2(37.0, 91.0)) - 0.5;   // ~triangular
    col += GRAIN * 0.045 * gn * (0.2 + sqrt(col));
    fragColor = vec4(linearToSrgb(col), 1.0);
#endif
}
