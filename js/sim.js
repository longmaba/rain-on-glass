/* Rain on Glass — physical simulation of water on a vertical window pane (RG.Sim).
 *
 * Pure JS: no DOM, no GL. Runs in the browser and under Node with a `window` shim
 * (`global.window = global`). Deterministic: the same seed + the same sequence of
 * resize/setParams/step/wipe calls produces bit-identical outputs (seeded mulberry32,
 * fixed 1/120 s substeps, no Math.random, no wall-clock).
 *
 * Sim space: x in [0, aspect], y in [0, 1], y up, gravity -y. Lengths in screen heights.
 *
 * Two populations, both rendered as metaballs with the same 8-float instance format:
 *   DROPS    dynamic (pinned or sliding), up to MAX_DROPS, struct-of-arrays in a Float64Array
 *            (stride DS) so compaction is a single block copy.
 *   DROPLETS static micro-beads (condensation mist, spray satellites, trail beads, wipe beads),
 *            up to params.maxDroplets. Stored *directly in instance format* (Float32Array stride 8)
 *            so getDropletInstances() never rebuilds anything, plus a doubly-linked spatial hash
 *            (cell 0.01) for O(1) insert/remove and cheap footprint queries.
 *
 * Physics summary (see the numbered list in the module brief):
 *  - Rain impacts: Poisson process, power-law radii, the splash (1.5 r) merges with a touched drop
 *    and swallows droplets underneath; impacts smaller than the largest mist droplet join the
 *    droplet population (static, visually identical). 30 % spray 2..6 satellite droplets on a
 *    wind-biased arc. An impact can shake a nearby near-critical drop loose (not one held by a
 *    sticky site). Impacts above/beside the visible glass keep only the drop path (runners still
 *    enter from the top); no droplet budget is spent off the glass. A pinned drop fed by an impact
 *    grows toward it (its far contact line stays put) instead of snapping to the centroid.
 *  - Mist: condensation adds droplets (power-law radii) until ~94 % of maxDroplets; after that it
 *    only re-nucleates cleared areas (old trails, wipes) at a reduced rate so they slowly re-mist,
 *    and mostly not while a trail is still wet. Condensation appears at full size (no pop-in).
 *    Overlapping droplets coalesce (volume conserved); one that grows past PROMOTE_R becomes a drop.
 *  - Volume V ~ r^3 is conserved by every merge; position and velocity are volume-weighted.
 *    Capacity: at the drop cap the smallest pinned drop is demoted to a droplet (same place, same
 *    size, so it is seamless); at the droplet cap roughly the smallest droplet is evicted.
 *  - Contact-angle hysteresis: a drop is pinned until r >= r_crit (per-drop pinning factor, skewed
 *    so a few drops sit on sticky sites and grow 2-3x bigger; wet glass lowers it a little), then
 *    slides; it re-pins below 0.85 r_crit, or when it stays stuck longer than its patience while
 *    below r_crit. The sticky site stays behind when a drop depins, so released big drops race; a
 *    smaller runner hitting a big sticky drop is caught. Merges happen at 1.1 (r1 + r2), wherever the
 *    rendered metaball union would bridge, and a grown pinned drop swallows droplets it now touches.
 *  - Stick-slip: speed relaxes toward slideSpeed * f(driving), driving = (r/r_crit)^2 -
 *    friction(x, y) * (1 - 0.3 * moving) + OU jitter + stall pressure; f rises linearly from a creep
 *    speed, so near-threshold drops creep and pause often (contact-line friction is the strongest of
 *    3 samples across the front). Static > dynamic friction gives proper lurches; stall pressure
 *    (contact-line creep) frees stuck drops after a pause. Friction is seeded smooth value noise on
 *    a coarse grid plus sparse pinning defects; wet trail cells (decaying over ~20-40 s) lower it
 *    strongly, and the lateral friction gradient steers drops into old trails.
 *  - Shape: per-drop ELONG (motion elongation, 1..1.35) builds up while running and relaxes slowly
 *    after a stop; static drops output exactly 1 (the renderer owns their sag).
 *  - Lateral wander: weak OU noise (tau 0.8 s) + per-drop bias + gradient steering (sparse pinning
 *    defects kink the path) + wind, clamped to 50 degrees off vertical.
 *  - Pearling: fast drops shed small beads near the centreline behind their tail (volume
 *    subtracted from the drop).
 *  - Sweeping: a moving drop absorbs droplets under its elliptic footprint and merges with any
 *    drop it touches -> bigger -> faster: cascades.
 *  - Stamps: one capsule per moving drop per step() (fog clearing), kind 1 for finger wipes.
 *
 * Debug/test helpers (not part of the contract): sim.counters, sim.totalVolume(), and the
 * internal _addDrop(x, y, r, birth) / _addDroplet(x, y, r, birth) used by tools/test-sim.js.
 */
window.RG = window.RG || {};

(function () {
  'use strict';

  // ==========================================================================================
  // Tunables
  // ==========================================================================================
  const H = 1 / 120;                 // fixed internal substep (s)
  const MAX_DT = 0.1;                // step(dt) clamp
  const MAX_SUBSTEPS = 16;

  const MAX_DROPS = 768;             // logical drop cap (live drops)
  const DROP_PHYS = MAX_DROPS + 256; // physical capacity (appends during a substep before compaction)
  const DROPLET_CAP = 40960;         // >= schema max (40000)
  const DROPLET_PHYS = DROPLET_CAP + 4096;
  const MAX_STAMPS = 8192;           // per buffer (two buffers, swapped on consume)
  const EVENTS_PER_STEP = 64;
  const EVENTS_PENDING = 256;
  const GROW_TIME = 0.07;            // pop-in ramp (s); the renderer turns it into an impact splat
  const GROWN = 2 * GROW_TIME;       // birth offset for water that appears at full size (grow = 1 exactly)

  // Domain. Impacts also land a little outside the visible glass so density near the edges
  // matches the interior and sliding drops can enter from above the top edge.
  const MARGIN = 0.06;
  const IMPACT_PAD_X = 0.012;
  const IMPACT_Y0 = -0.01;
  const IMPACT_Y1 = 1.08;
  const MIST_PAD = 0.004;

  // Rain impacts
  const IMPACT_RATE = 70;            // impacts / s / unit area at rainIntensity = 1
  const IMPACT_R0 = 0.0024, IMPACT_R1 = 0.026, IMPACT_ALPHA = 2.4;
  const SPLASH_REACH = 1.5;          // impact merges with drops within (SPLASH_REACH*r + rj)*TOUCH
  const SPRAY_PROB = 0.3;
  const SPRAY_R0 = 0.0007, SPRAY_R1 = 0.002;
  const KICK_REACH = 4;              // impacts within KICK_REACH*r + rj of a pinned drop shake it...
  const KICK_RATIO = 0.9;            // ...loose if it is already this close to critical
  const KICK_PROB = 0.35;

  // Mist / droplets
  const MIST_RATE = 600;             // droplets / s / unit area at mistRate = 1
  const MIST_R0 = 0.0007, MIST_R1 = 0.0028, MIST_ALPHA = 2.6;
  const MIST_SOFT_CAP = 0.94;        // free mist stops here; leaves headroom for beads/spray
  const MIST_REFILL = 0.3;           // at the cap, condensation keeps re-nucleating cleared areas at
                                     // this fraction of the base rate (evicting tiny droplets elsewhere)
  const MIST_VOID = 2;               // a spot is "cleared" if its 3x3 hash neighbourhood holds <= this
  const MIN_PX = 1.2;                // droplets stay >= 1.2 field pixels...
  const MIN_R_CAP = 0.0025;          // ...but never inflate beyond this (tiny render targets)
  const PROMOTE_R = 0.0075;          // droplet -> drop (x dropSize)
  // Merge distances match what the renderer draws: the metaball union (u_support 1.35 in water.field
  // and glass.composite) bridges two equal blobs at d < 1.08*(r1+r2), so anything the field would
  // join with a liquid neck is merged here (real liquid bridges coalesce within milliseconds).
  const COALESCE = 1.1;              // droplets merge when d < COALESCE*(r1+r2)
  const TOUCH = 1.1;                 // water blob joins a drop when d < TOUCH*(r+rd); also drop-drop contact

  // Pinning / sliding
  const RCRIT = 0.0165;              // x dropSize x slideThreshold x per-drop pinning factor RCF
  // Per-drop pinning factor RCF = RCF_MIN + (RCF_MAX - RCF_MIN) * u^3: most drops sit near normal
  // stickiness, a few sit on a dirty/defect site and grow 2-3x bigger before they let go (contact-angle
  // hysteresis varies a lot across real glass). Pinning belongs to the site, not to the water: once a
  // drop depins (or merges into a runner) its factor drops to RCF_MIN + [0, RCF_RELEASE).
  // A runner merging into a pinned sticky drop knocks it loose only if it brings at least
  // CATCH_SHARE of that drop's volume; a smaller one is caught (big drops collect runners, then go).
  // RCF_CAP keeps the stickiest sites realistic: they let go by 0.045 x dropSize (~40 px at 900p) at
  // the latest (real sticky drops reach 2-4 % of the frame, not 6-7 %).
  const RCF_MIN = 0.85, RCF_MAX = 3.5, RCF_CAP = 2.73, RCF_RELEASE = 0.4, RCF_RELEASE_MAX = RCF_MIN + RCF_RELEASE;
  const CATCH_SHARE = 1.0;
  const REPIN_RATIO = 0.85;
  const WET_UNPIN = 0.12;            // wet glass lowers the unpin threshold by up to 12 %
  // Target speed V_MIN + (V_MAX - V_MIN) * min(drive / DRIVE_FULL, 1): drops just over threshold creep
  // and keep getting caught by defects and sub-grid heterogeneity (short pauses, then a lurch); only
  // big released/merged drops race.
  const V_MIN = 0.02, V_MAX = 0.4;   // screen heights / s at slideSpeed 1
  const DRIVE_FULL = 2.0;            // driving at which speed saturates
  const ACC_TAU = 0.15, DEC_TAU = 0.035;
  const STALL_GAIN = 2.5;            // driving added per second of being stuck (contact line creep):
                                     // a stopped creeper lurches on after ~0.1-0.5 s
  const STALL_SPEED = 0.02;          // below this a sliding drop counts as stuck
  const STALL_DECAY_TAU = 0.25;      // stall pressure bleeds off over this time once moving
  const DYN_FRICTION = 0.3;          // a moving contact line feels (1 - this) of the static friction:
                                     // break-free -> lurch until a stickier patch stops it
  // Per-drop driving jitter (OU). Models glass heterogeneity finer than the friction grid as the drop
  // samples it along its path (~0.25 s per feature at creeping speed): frequent brief stops for drops
  // near threshold, negligible for big runners.
  const JIT_TAU = 0.25, JIT_SIGMA = 0.28;

  // Friction field (coarse seeded value noise) and wet trails
  const FRIC_NODES = 128;            // nodes along the longer domain axis
  const FRIC_MEAN = 0.82, FRIC_CONTRAST = 2.6, FRIC_MIN = 0.15, FRIC_MAX = 1.7;
  // Sparse pinning defects (dirt, scratches) on ~20 % of the friction nodes (~13 px apart at 900p):
  // they stop creeping drops for a moment (stick) until stall pressure or a merge frees them (slip),
  // and their friction gradient kinks the path sideways. A drop feels the strongest friction along
  // its advancing contact line (3 samples across its front), so it can't slip past a defect.
  const DEFECT_FRAC = 0.20, DEFECT_ADD0 = 0.5, DEFECT_ADD1 = 0.9, DEFECT_MAX = 2.6;
  const WET_CELL = 0.005;
  const WET_TAU = 14;                // s; trail influence ~exp(-age/14): strong for ~20-40 s
  const WET_MUL = 0.55, WET_SUB = 0.38;

  // Direction
  // Slow, weak wander: heading changes come mostly from defects and merges (straight runs with kinks)
  const WAND_TAU = 0.8, WAND_SIGMA = 0.10;  // persistent lateral jitter (OU, tan-angle units)
  const BIAS_MAX = 0.06;
  const STEER = 0.018;               // lateral per unit friction gradient
  const WIND_LAT = 0.4;
  const MAX_ANG = 50 * Math.PI / 180;
  const ANG_TAU = 0.07;

  // Pearling (trail beads)
  // Real runners leave a lane ~1.5-2 r wide holding a few much smaller beads near its centreline.
  const BEAD_R0 = 0.10, BEAD_R1 = 0.24;    // x drop r x sqrt(trailAmount), skewed small (u^3)
  // Spacing between beads, in bead *diameters* (1.5..4). In radii (as the brief literally says)
  // consecutive beads would overlap and immediately coalesce into an even string of pearls.
  const BEAD_SP0 = 3, BEAD_SP1 = 8;        // x bead radius
  const BEAD_LAT = 0.25;                   // lateral jitter (x drop r, full width) around the centreline
  const WET_REFOG_BLOCK = 0.85;            // at the droplet cap, a fresh (wet) lane mostly refuses to
                                           // re-nucleate: lanes stay clean ~15-30 s, then re-mist
  const PEARL_V0 = 0.06, PEARL_V1 = 0.4;   // normalized speed window where pearling ramps in

  // Shape. The sim's stretch carries only motion elongation (optics owns the static sag). ELONG
  // follows 1 + min(spd * STRETCH_SPEED, STRETCH_SPEED_MAX): it builds up over ELONG_UP_TAU once a
  // drop runs, and relaxes back slowly (ELONG_DOWN_TAU) when it slows, pauses or re-pins, because the
  // receding contact line stays pinned where it was: a stopped runner keeps its oval for seconds.
  const STRETCH_SPEED = 1.5, STRETCH_SPEED_MAX = 0.35;
  const ELONG_UP_TAU = 0.25, ELONG_DOWN_TAU = 3.0;

  // Grids
  const PCELL = 0.01;                // droplet hash cell
  const DCELL = 0.04;                // drop grid cell

  // Drop record layout (Float64Array, stride DS)
  const X = 0, Y = 1, R = 2, SPD = 3, ANG = 4, SEED = 5, RCF = 6, BIRTH = 7, SLIDE = 8,
    WAND = 9, BIAS = 10, JIT = 11, DIST = 12, NEXTB = 13, SX = 14, SY = 15, STALL = 16,
    DEAD = 17, GREW = 18, PATIENCE = 19, ELONG = 20, DS = 21;

  // Droplet instance layout (Float32Array, stride 8) == contract instance format
  const PS = 8;

  // Precomputed per-substep relaxation factors
  const A_ACC = 1 - Math.exp(-H / ACC_TAU);
  const A_DEC = 1 - Math.exp(-H / DEC_TAU);
  const A_ANG = 1 - Math.exp(-H / ANG_TAU);
  const A_ANG_PIN = 1 - Math.exp(-H / 0.15);
  const A_EL_UP = 1 - Math.exp(-H / ELONG_UP_TAU);
  const A_EL_DOWN = 1 - Math.exp(-H / ELONG_DOWN_TAU);
  const WAND_DECAY = Math.exp(-H / WAND_TAU);
  const WAND_NOISE = WAND_SIGMA * Math.sqrt(1 - WAND_DECAY * WAND_DECAY);
  const JIT_DECAY = Math.exp(-H / JIT_TAU);
  const JIT_NOISE = JIT_SIGMA * Math.sqrt(1 - JIT_DECAY * JIT_DECAY);
  const STALL_RELAX = Math.exp(-H / STALL_DECAY_TAU);
  const WET_INV_TAU = 1 / WET_TAU;

  const DEFAULTS = {
    rainIntensity: 0.55, dropSize: 1.0, slideThreshold: 1.0, slideSpeed: 1.0,
    trailAmount: 1.0, mistRate: 1.0, maxDroplets: 16000, wind: 0.0,
  };

  // ==========================================================================================
  // Helpers (pure)
  // ==========================================================================================
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function num(v, d) { return (typeof v === 'number' && isFinite(v)) ? v : d; }

  /** Inverse-CDF sample of p(r) ~ r^-alpha on [r0, r1] (alpha != 1). u in [0,1). */
  function powerLaw(u, r0, r1, alpha) {
    const k = 1 - alpha;
    const a = Math.pow(r0, k), b = Math.pow(r1, k);
    return Math.pow(a + u * (b - a), 1 / k);
  }

  /** 32-bit integer lattice hash -> [0,1). Deterministic, platform independent. */
  function hashU(ix, iy, s) {
    let h = (Math.imul(ix | 0, 0x27d4eb2d) ^ Math.imul((iy | 0) + 0x3c6ef372, 0x165667b1) ^ Math.imul(s | 0, 0x9e3779b1)) | 0;
    h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  }

  /** C2-smooth value noise in [0,1]. */
  function vnoise(x, y, s) {
    const fx = Math.floor(x), fy = Math.floor(y);
    let tx = x - fx, ty = y - fy;
    tx = tx * tx * tx * (tx * (tx * 6 - 15) + 10);
    ty = ty * ty * ty * (ty * (ty * 6 - 15) + 10);
    const ix = fx | 0, iy = fy | 0;
    const a = hashU(ix, iy, s), b = hashU(ix + 1, iy, s);
    const c = hashU(ix, iy + 1, s), d = hashU(ix + 1, iy + 1, s);
    return a + (b - a) * tx + (c - a) * ty + (a - b - c + d) * tx * ty;
  }

  // ==========================================================================================
  // Sim
  // ==========================================================================================
  function Sim(opts) {
    const s = opts && typeof opts.seed === 'number' && isFinite(opts.seed) ? Math.floor(opts.seed) : 1;
    this._seed = s | 0;
    this.aspect = 16 / 9;
    this.heightPx = 1080;

    // Params (sanitized copies)
    this.p = {};
    for (const k in DEFAULTS) this.p[k] = DEFAULTS[k];
    if (typeof RG.defaultParams === 'function') this.setParams(RG.defaultParams());

    // Drops
    this._D = new Float64Array(DROP_PHYS * DS);
    this.nd = 0;
    this._ndDead = 0;
    this._dropInst = new Float32Array(MAX_DROPS * 8);
    this._dropOut = { data: this._dropInst, count: 0 };
    this._dgNext = new Int32Array(DROP_PHYS);
    this._dgHead = null;
    this._dgMaxR = 0;
    this._dgDirty = true;

    // Droplets (instance format storage + spatial hash)
    this._P = new Float32Array(DROPLET_PHYS * PS);
    this._pBirth = new Float64Array(DROPLET_PHYS);
    this._pNext = new Int32Array(DROPLET_PHYS);
    this._pPrev = new Int32Array(DROPLET_PHYS);
    this._pCell = new Int32Array(DROPLET_PHYS);
    this._pDead = new Uint8Array(DROPLET_PHYS);
    this._pDeadList = new Int32Array(DROPLET_PHYS);
    this.np = 0;
    this._npDead = 0;
    this._pHead = null;
    this._pVersion = 0;
    this._pDirty = true;
    this._growing = false;
    this._lastBirth = -1;
    this._dropletOut = { data: this._P, count: 0, version: 0 };

    // Stamps (double-buffered so a consumed batch stays valid until the next consume)
    this._stampBufs = [new Float32Array(MAX_STAMPS * 8), new Float32Array(MAX_STAMPS * 8)];
    this._stampCur = 0;
    this._stampCount = 0;
    this._stampOut = { data: this._stampBufs[0], count: 0 };

    // Events (double-buffered arrays)
    this._evBufs = [[], []];
    this._evCur = 0;
    this._evStep = 0;

    // Debug counters (cheap; useful for tests/tuning)
    this.counters = { impacts: 0, merges: 0, beads: 0, absorbed: 0, promotions: 0, slides: 0, evictedDroplets: 0, demotedDrops: 0 };

    this._grid = null;
    this._allocGrids(null);
    this.reset();
  }

  // ------------------------------------------------------------------------------------------
  // Public API
  // ------------------------------------------------------------------------------------------

  /** Set the glass size. Existing water is kept (x scaled to the new aspect). */
  Sim.prototype.resize = function (aspect, heightPx) {
    // Wide enough for any real window (iframe banners, ultra-narrow portrait): a clamped aspect would
    // no longer match the renderer's u_aspect, leaving part of the glass without water.
    aspect = clamp(num(aspect, this.aspect), 0.05, 16);
    // a non-positive/garbage height keeps the previous one; tiny fields are clamped so the
    // min-radius rule (MIN_PX / heightPx) can't inflate every droplet
    heightPx = num(heightPx, 0) > 0 ? clamp(heightPx, 120, 16384) : this.heightPx;
    this.heightPx = heightPx;
    if (aspect === this.aspect && this._grid) return;
    const k = aspect / this.aspect;
    const old = this._grid;
    this.aspect = aspect;
    // Scale positions
    const D = this._D;
    for (let i = 0; i < this.nd; i++) {
      const o = i * DS;
      D[o + X] *= k; D[o + SX] *= k;
    }
    const P = this._P;
    for (let j = 0; j < this.np; j++) P[j * PS] *= k;
    this._allocGrids(old, k);
    // Re-hash droplets into the new grid
    this._pHead.fill(-1);
    for (let j = 0; j < this.np; j++) if (!this._pDead[j]) this._hashInsert(j);
    this._buildFriction();
    this._dgDirty = true;
    this._pDirty = true;
  };

  Sim.prototype.setParams = function (params) {
    if (!params) return;
    const p = this.p;
    p.rainIntensity = clamp(num(params.rainIntensity, p.rainIntensity), 0, 4);
    p.dropSize = clamp(num(params.dropSize, p.dropSize), 0.1, 4);
    p.slideThreshold = clamp(num(params.slideThreshold, p.slideThreshold), 0.1, 4);
    p.slideSpeed = clamp(num(params.slideSpeed, p.slideSpeed), 0, 6);
    p.trailAmount = clamp(num(params.trailAmount, p.trailAmount), 0, 4);
    p.mistRate = clamp(num(params.mistRate, p.mistRate), 0, 6);
    p.maxDroplets = Math.floor(clamp(num(params.maxDroplets, p.maxDroplets), 0, DROPLET_CAP));
    p.wind = clamp(num(params.wind, p.wind), -2, 2);
  };

  Sim.prototype.reset = function () {
    this.t = 0;
    this._acc = 0;
    this._mistAcc = 0;
    // mulberry32 state; mix the seed so seeds 0/1/2 give unrelated streams
    this._rs = (Math.imul(this._seed ^ 0x5bd1e995, 0x2c1b3c6d) + 0x6d2b79f5) | 0;
    this.nd = 0; this._ndDead = 0;
    this.np = 0; this._npDead = 0;
    this._pHead.fill(-1);
    this._wetT.fill(-1e9);
    this._stampCount = 0;
    this._stampOut.count = 0;
    this._evBufs[0].length = 0; this._evBufs[1].length = 0;
    this._growing = false;
    this._lastBirth = -1;
    this._pDirty = true;
    this._dgDirty = true;
    for (const k in this.counters) this.counters[k] = 0;
    this._buildFriction();
  };

  Sim.prototype.step = function (dt) {
    dt = num(dt, 0);
    if (dt <= 0) return;
    if (dt > MAX_DT) dt = MAX_DT;
    this._evStep = 0;
    this._acc += dt;
    let n = 0;
    // small epsilon so dt = 1/60 gives exactly two substeps despite rounding
    while (this._acc >= H - 1e-9 && n < MAX_SUBSTEPS) {
      this._substep();
      this._acc -= H;
      n++;
    }
    if (this._acc < 0) this._acc = 0;
    if (n > 0) this._emitDropStamps();
  };

  /** Finger stroke: clears droplets/drops under the capsule, beads ~40 % of the water along its edges. */
  Sim.prototype.wipe = function (x0, y0, x1, y1, radius) {
    if (!(isFinite(x0) && isFinite(y0) && isFinite(x1) && isFinite(y1))) return;
    radius = clamp(num(radius, 0.03), 0.002, 0.5);
    this._evStep = 0;
    this._pushStamp(x0, y0, x1, y1, radius, 1, 1, this._rand());

    const sdx = x1 - x0, sdy = y1 - y0;
    const len2 = sdx * sdx + sdy * sdy;
    const inv = len2 > 1e-14 ? 1 / len2 : 0;
    const rad2 = radius * radius;
    let removed = 0;

    // Droplets under the stroke
    const P = this._P, g = this._grid, head = this._pHead, nxt = this._pNext;
    const cx0 = this._pcx(Math.min(x0, x1) - radius), cx1 = this._pcx(Math.max(x0, x1) + radius);
    const cy0 = this._pcy(Math.min(y0, y1) - radius), cy1 = this._pcy(Math.max(y0, y1) + radius);
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        let j = head[cy * g.pw + cx];
        while (j >= 0) {
          const nj = nxt[j];
          const o = j * PS;
          const px = P[o] - x0, py = P[o + 1] - y0;
          const tt = clamp((px * sdx + py * sdy) * inv, 0, 1);
          const ex = px - sdx * tt, ey = py - sdy * tt;
          if (ex * ex + ey * ey < rad2) {
            const r = P[o + 2];
            removed += r * r * r;
            this._killDroplet(j);
          }
          j = nj;
        }
      }
    }
    // Drops under the stroke
    const D = this._D;
    for (let i = 0; i < this.nd; i++) {
      const o = i * DS;
      if (D[o + DEAD]) continue;
      const px = D[o + X] - x0, py = D[o + Y] - y0;
      const tt = clamp((px * sdx + py * sdy) * inv, 0, 1);
      const ex = px - sdx * tt, ey = py - sdy * tt;
      const rr = radius + 0.3 * D[o + R];
      if (ex * ex + ey * ey < rr * rr) {
        const r = D[o + R];
        removed += r * r * r;
        this._killDrop(i);
      }
    }
    // A wiped streak stays wet: later drops prefer it.
    const len = Math.sqrt(len2);
    const nW = Math.min(400, 1 + Math.ceil(len / WET_CELL));
    for (let k = 0; k <= nW; k++) {
      const tt = k / nW;
      this._writeWet(x0 + sdx * tt, y0 + sdy * tt, radius * 0.9);
    }
    // Compact first so the bead deposition sees a consistent drop grid.
    this._compactDroplets();
    this._compactDrops();
    this._wipeBeads(x0, y0, x1, y1, radius, 0.4 * removed);
    this._compactDroplets();
    this._compactDrops();
  };

  Sim.prototype.getDropInstances = function () {
    const D = this._D, out = this._dropInst;
    const t = this.t;
    let n = 0;
    for (let i = 0; i < this.nd && n < MAX_DROPS; i++) {
      const o = i * DS;
      if (D[o + DEAD]) continue;
      const a = D[o + ANG];
      const k = n * 8;
      out[k] = D[o + X];
      out[k + 1] = D[o + Y];
      out[k + 2] = D[o + R];
      out[k + 3] = D[o + ELONG];   // motion elongation only: exactly 1 for a drop that never moved
      out[k + 4] = Math.sin(a);
      out[k + 5] = -Math.cos(a);
      out[k + 6] = D[o + SEED];
      const g = (t - D[o + BIRTH]) / GROW_TIME;
      out[k + 7] = g >= 1 ? 1 : (g > 0 ? g : 0);
      n++;
    }
    this._dropOut.count = n;
    return this._dropOut;
  };

  Sim.prototype.getDropletInstances = function () {
    // Lazy pop-in update: only while some droplet is younger than GROW_TIME.
    if (this._growing) {
      const P = this._P, B = this._pBirth, t = this.t;
      let still = false;
      for (let j = 0; j < this.np; j++) {
        const o = j * PS + 7;
        if (P[o] < 1) {
          const g = (t - B[j]) / GROW_TIME;
          // compare in float32, the storage precision (else every call would look like a change)
          const gc = Math.fround(g >= 1 ? 1 : (g > 0 ? g : 0));
          if (gc !== P[o]) { P[o] = gc; this._pDirty = true; }
          if (gc < 1) still = true;
        }
      }
      this._growing = still;
    }
    if (this._pDirty) { this._pVersion++; this._pDirty = false; }
    const out = this._dropletOut;
    out.count = this.np;
    out.version = this._pVersion;
    return out;
  };

  Sim.prototype.consumeStamps = function () {
    const out = this._stampOut;
    out.data = this._stampBufs[this._stampCur];
    out.count = this._stampCount;
    this._stampCur ^= 1;
    this._stampCount = 0;
    return out;
  };

  Sim.prototype.consumeEvents = function () {
    const ev = this._evBufs[this._evCur];
    this._evCur ^= 1;
    this._evBufs[this._evCur].length = 0;
    return ev;
  };

  Sim.prototype.stats = function () {
    const D = this._D;
    let drops = 0, sliding = 0;
    for (let i = 0; i < this.nd; i++) {
      const o = i * DS;
      if (D[o + DEAD]) continue;
      drops++;
      if (D[o + SLIDE] && D[o + SPD] > 1e-3) sliding++;
    }
    return { drops: drops, droplets: this.np - this._npDead, sliding: sliding };
  };

  /** Total water volume (sum r^3) — diagnostics/tests. */
  Sim.prototype.totalVolume = function () {
    let v = 0;
    const D = this._D, P = this._P;
    for (let i = 0; i < this.nd; i++) { const o = i * DS; if (!D[o + DEAD]) { const r = D[o + R]; v += r * r * r; } }
    for (let j = 0; j < this.np; j++) { if (!this._pDead[j]) { const r = P[j * PS + 2]; v += r * r * r; } }
    return v;
  };

  // ------------------------------------------------------------------------------------------
  // RNG
  // ------------------------------------------------------------------------------------------
  /** mulberry32 -> [0,1) */
  Sim.prototype._rand = function () {
    let a = (this._rs = (this._rs + 0x6d2b79f5) | 0);
    a = Math.imul(a ^ (a >>> 15), a | 1);
    a ^= a + Math.imul(a ^ (a >>> 7), a | 61);
    return ((a ^ (a >>> 14)) >>> 0) / 4294967296;
  };
  /** Approximate unit gaussian (Irwin-Hall n=4, rescaled; variance 1, bounded |x| < 3.5). */
  Sim.prototype._gauss = function () {
    return (this._rand() + this._rand() + this._rand() + this._rand() - 2) * 1.7320508075688772;
  };
  Sim.prototype._poisson = function (lam) {
    if (lam > 30) return Math.max(0, Math.round(lam + Math.sqrt(lam) * this._gauss()));
    const L = Math.exp(-lam);
    let k = 0, p = this._rand();
    while (p > L && k < 200) { k++; p *= this._rand(); }
    return k;
  };

  // ------------------------------------------------------------------------------------------
  // Grids
  // ------------------------------------------------------------------------------------------
  Sim.prototype._allocGrids = function (old, kx) {
    const gx0 = -MARGIN, gx1 = this.aspect + MARGIN;
    const gy0 = -MARGIN, gy1 = IMPACT_Y1 + MARGIN;
    const W = gx1 - gx0, Hh = gy1 - gy0;
    const g = {
      gx0: gx0, gy0: gy0, gx1: gx1, gy1: gy1,
      pw: Math.ceil(W / PCELL), ph: Math.ceil(Hh / PCELL),
      dw: Math.ceil(W / DCELL), dh: Math.ceil(Hh / DCELL),
      fw: 0, fh: 0, fdx: 0, fdy: 0,
      ww: Math.ceil(W / WET_CELL) + 1, wh: Math.ceil(Hh / WET_CELL) + 1,
    };
    // Friction nodes: FRIC_NODES along the longer axis, square-ish cells.
    const spacing = Math.max(W, Hh) / (FRIC_NODES - 1);
    g.fw = Math.max(4, Math.round(W / spacing) + 1);
    g.fh = Math.max(4, Math.round(Hh / spacing) + 1);
    g.fdx = W / (g.fw - 1); g.fdy = Hh / (g.fh - 1);
    this._grid = g;
    this._pHead = new Int32Array(g.pw * g.ph).fill(-1);
    this._dgHead = new Int32Array(g.dw * g.dh).fill(-1);
    this._fric = new Float32Array(g.fw * g.fh);
    const wetT = new Float64Array(g.ww * g.wh).fill(-1e9);
    if (old && this._wetT) {
      // Remap old trail timestamps (nearest node, x scaled with the aspect change).
      for (let j = 0; j < g.wh; j++) {
        const oy = j;
        if (oy >= old.wh) continue;
        for (let i = 0; i < g.ww; i++) {
          const wx = g.gx0 + i * WET_CELL;
          const ox = Math.round((wx / kx - old.gx0) / WET_CELL);
          if (ox < 0 || ox >= old.ww) continue;
          wetT[j * g.ww + i] = this._wetT[oy * old.ww + ox];
        }
      }
    }
    this._wetT = wetT;
  };

  Sim.prototype._buildFriction = function () {
    const g = this._grid, F = this._fric;
    const s = this._seed;
    for (let j = 0; j < g.fh; j++) {
      const wy = g.gy0 + j * g.fdy;
      for (let i = 0; i < g.fw; i++) {
        const wx = g.gx0 + i * g.fdx;
        // three octaves in world units (features ~0.03-0.15 screen heights)
        const n = 0.36 * vnoise(wx * 6.3, wy * 6.3, s + 11) +
                  0.34 * vnoise(wx * 13.1, wy * 13.1, s + 23) +
                  0.30 * vnoise(wx * 24.7, wy * 24.7, s + 37);
        let f = clamp(FRIC_MEAN + (n - 0.5) * FRIC_CONTRAST, FRIC_MIN, FRIC_MAX);
        if (hashU(i, j, s + 53) > 1 - DEFECT_FRAC) f = Math.min(f + DEFECT_ADD0 + DEFECT_ADD1 * hashU(i, j, s + 59), DEFECT_MAX);
        F[j * g.fw + i] = f;
      }
    }
  };

  /** Bilinear friction of dry glass. */
  Sim.prototype._fricDry = function (x, y) {
    const g = this._grid, F = this._fric;
    let fx = (x - g.gx0) / g.fdx, fy = (y - g.gy0) / g.fdy;
    fx = clamp(fx, 0, g.fw - 1.000001); fy = clamp(fy, 0, g.fh - 1.000001);
    const ix = fx | 0, iy = fy | 0;
    const tx = fx - ix, ty = fy - iy;
    const k = iy * g.fw + ix;
    const a = F[k], b = F[k + 1], c = F[k + g.fw], d = F[k + g.fw + 1];
    const ab = a + (b - a) * tx, cd = c + (d - c) * tx;
    return ab + (cd - ab) * ty;
  };

  /** Bilinear wetness (0..1) of the trail field. */
  Sim.prototype._wetAt = function (x, y) {
    const g = this._grid, W = this._wetT, t = this.t;
    let fx = (x - g.gx0) / WET_CELL, fy = (y - g.gy0) / WET_CELL;
    fx = clamp(fx, 0, g.ww - 1.000001); fy = clamp(fy, 0, g.wh - 1.000001);
    const ix = fx | 0, iy = fy | 0;
    const tx = fx - ix, ty = fy - iy;
    const k = iy * g.ww + ix;
    // exp of a large negative argument underflows cleanly to 0 (never NaN)
    const a = Math.exp((W[k] - t) * WET_INV_TAU), b = Math.exp((W[k + 1] - t) * WET_INV_TAU);
    const c = Math.exp((W[k + g.ww] - t) * WET_INV_TAU), d = Math.exp((W[k + g.ww + 1] - t) * WET_INV_TAU);
    const ab = a + (b - a) * tx, cd = c + (d - c) * tx;
    return ab + (cd - ab) * ty;
  };

  /** Effective friction: dry noise lowered strongly on wet trails. */
  Sim.prototype._fricAt = function (x, y) {
    const w = this._wetAt(x, y);
    return this._fricDry(x, y) * (1 - WET_MUL * w) - WET_SUB * w;
  };

  /** Mark trail cells within `rad` of (x,y) as freshly wet. */
  Sim.prototype._writeWet = function (x, y, rad) {
    const g = this._grid, W = this._wetT, t = this.t;
    const i0 = Math.max(0, Math.ceil((x - rad - g.gx0) / WET_CELL));
    const i1 = Math.min(g.ww - 1, Math.floor((x + rad - g.gx0) / WET_CELL));
    const j0 = Math.max(0, Math.ceil((y - rad - g.gy0) / WET_CELL));
    const j1 = Math.min(g.wh - 1, Math.floor((y + rad - g.gy0) / WET_CELL));
    const r2 = rad * rad;
    for (let j = j0; j <= j1; j++) {
      const dy = g.gy0 + j * WET_CELL - y;
      const row = j * g.ww;
      for (let i = i0; i <= i1; i++) {
        const dx = g.gx0 + i * WET_CELL - x;
        if (dx * dx + dy * dy <= r2) W[row + i] = t;
      }
    }
  };

  // Droplet hash cell coords (clamped)
  Sim.prototype._pcx = function (x) {
    const g = this._grid;
    const c = Math.floor((x - g.gx0) / PCELL);
    return c < 0 ? 0 : (c >= g.pw ? g.pw - 1 : c);
  };
  Sim.prototype._pcy = function (y) {
    const g = this._grid;
    const c = Math.floor((y - g.gy0) / PCELL);
    return c < 0 ? 0 : (c >= g.ph ? g.ph - 1 : c);
  };
  Sim.prototype._dcx = function (x) {
    const g = this._grid;
    const c = Math.floor((x - g.gx0) / DCELL);
    return c < 0 ? 0 : (c >= g.dw ? g.dw - 1 : c);
  };
  Sim.prototype._dcy = function (y) {
    const g = this._grid;
    const c = Math.floor((y - g.gy0) / DCELL);
    return c < 0 ? 0 : (c >= g.dh ? g.dh - 1 : c);
  };

  // ------------------------------------------------------------------------------------------
  // Droplet storage
  // ------------------------------------------------------------------------------------------
  Sim.prototype._hashInsert = function (j) {
    const P = this._P, o = j * PS;
    const c = this._pcy(P[o + 1]) * this._grid.pw + this._pcx(P[o]);
    const head = this._pHead;
    this._pCell[j] = c;
    this._pPrev[j] = -1;
    const h = head[c];
    this._pNext[j] = h;
    if (h >= 0) this._pPrev[h] = j;
    head[c] = j;
  };
  Sim.prototype._hashUnlink = function (j) {
    const pv = this._pPrev[j], nx = this._pNext[j];
    if (pv >= 0) this._pNext[pv] = nx; else this._pHead[this._pCell[j]] = nx;
    if (nx >= 0) this._pPrev[nx] = pv;
    this._pPrev[j] = -1; this._pNext[j] = -1;
  };
  Sim.prototype._killDroplet = function (j) {
    if (this._pDead[j]) return;
    this._hashUnlink(j);
    this._pDead[j] = 1;
    this._pDeadList[this._npDead++] = j;
    this._pDirty = true;
  };
  /** Raw append (no coalescing). Returns index or -1 when physically full. */
  Sim.prototype._appendDroplet = function (x, y, r, seed, birth) {
    if (this.np >= DROPLET_PHYS) return -1;
    const j = this.np++;
    const P = this._P, o = j * PS;
    P[o] = x; P[o + 1] = y; P[o + 2] = r; P[o + 3] = 1;
    P[o + 4] = 0; P[o + 5] = -1; P[o + 6] = seed;
    const g = (this.t - birth) / GROW_TIME;
    P[o + 7] = g >= 1 ? 1 : (g > 0 ? g : 0);
    if (P[o + 7] < 1) this._growing = true;
    this._pBirth[j] = birth;
    this._pDead[j] = 0;
    this._hashInsert(j);
    this._pDirty = true;
    return j;
  };
  /** Move live droplet s into slot d (d is dead/unlinked), fixing the hash links. */
  Sim.prototype._moveDroplet = function (s, d) {
    const P = this._P, so = s * PS, dO = d * PS;
    for (let k = 0; k < PS; k++) P[dO + k] = P[so + k];
    this._pBirth[d] = this._pBirth[s];
    const c = this._pCell[s], pv = this._pPrev[s], nx = this._pNext[s];
    this._pCell[d] = c; this._pPrev[d] = pv; this._pNext[d] = nx;
    if (pv >= 0) this._pNext[pv] = d; else this._pHead[c] = d;
    if (nx >= 0) this._pPrev[nx] = d;
    this._pDead[d] = 0;
  };
  /** Remove dead droplets (swap-remove). Indices are stable until this runs. */
  Sim.prototype._compactDroplets = function () {
    const nDead = this._npDead;
    if (nDead === 0) return;
    const dead = this._pDead;
    if (nDead <= 48) {
      // Sort the dead list descending (insertion sort; tiny), then swap-remove. Processing the
      // highest index first guarantees the element moved into a hole is always live.
      const L = this._pDeadList;
      for (let a = 1; a < nDead; a++) {
        const v = L[a];
        let b = a - 1;
        while (b >= 0 && L[b] < v) { L[b + 1] = L[b]; b--; }
        L[b + 1] = v;
      }
      for (let a = 0; a < nDead; a++) {
        const d = L[a];
        const last = this.np - 1;
        if (d !== last) this._moveDroplet(last, d);
        dead[last] = 0;
        this.np = last;
      }
    } else {
      let i = 0;
      while (i < this.np) {
        if (dead[i]) {
          const last = this.np - 1;
          if (i !== last && !dead[last]) { this._moveDroplet(last, i); dead[last] = 0; i++; }
          else if (i === last) { dead[i] = 0; }
          else { dead[last] = 0; } // last is dead too: drop it and retry slot i
          this.np = last;
        } else i++;
      }
    }
    this._npDead = 0;
  };

  /** Evict roughly the smallest droplet (best of 8 seeded samples). */
  Sim.prototype._evictDroplet = function () {
    const n = this.np;
    if (n - this._npDead <= 0) return false;
    const P = this._P;
    let best = -1, bestR = Infinity;
    for (let k = 0; k < 8; k++) {
      const j = Math.floor(this._rand() * n);
      if (this._pDead[j]) continue;
      const r = P[j * PS + 2];
      if (r < bestR) { bestR = r; best = j; }
    }
    if (best < 0) {
      for (let j = n - 1; j >= 0; j--) if (!this._pDead[j]) { best = j; break; }
      if (best < 0) return false;
    }
    this._killDroplet(best);
    this.counters.evictedDroplets++;
    return true;
  };

  /**
   * Put a small blob of water on the glass. It joins a drop it touches, otherwise coalesces with
   * overlapping droplets (conserving volume; the largest keeps its identity), and becomes a drop
   * if it grows past the promotion radius. `birth` controls the pop-in ramp.
   */
  Sim.prototype._addDroplet = function (x, y, r, birth) {
    let V = r * r * r;
    // 1) Touching a drop? Feed it.
    const di = this._touchingDrop(x, y, r);
    if (di >= 0) { this._feedDrop(di, V, x, y); return; }
    // 2) Coalesce with overlapping droplets.
    const P = this._P, g = this._grid, head = this._pHead, nxt = this._pNext;
    const promoteR = PROMOTE_R * this.p.dropSize;
    let cx = x, cy = y, rr = r;
    let s = -1, sR = 0;
    for (let iter = 0; iter < 3; iter++) {
      let found = false;
      const reach = COALESCE * (rr + promoteR);
      const x0 = this._pcx(cx - reach), x1 = this._pcx(cx + reach);
      const y0 = this._pcy(cy - reach), y1 = this._pcy(cy + reach);
      for (let gy = y0; gy <= y1; gy++) {
        for (let gx = x0; gx <= x1; gx++) {
          let j = head[gy * g.pw + gx];
          while (j >= 0) {
            let nj = nxt[j];
            if (j !== s) {
              const o = j * PS;
              const rj = P[o + 2];
              const dx = P[o] - cx, dy = P[o + 1] - cy;
              const lim = COALESCE * (rr + rj);
              if (dx * dx + dy * dy < lim * lim) {
                const vj = rj * rj * rj;
                const Vn = V + vj;
                cx = (cx * V + P[o] * vj) / Vn;
                cy = (cy * V + P[o + 1] * vj) / Vn;
                V = Vn;
                if (rj > sR) {
                  if (s >= 0) {
                    // On pass 2+ the old survivor can be the very next node of this list. Step past
                    // it before unlinking, or the scan would visit its dead slot (merging its water a
                    // second time) and then stop early at its cleared link.
                    if (s === nj) nj = nxt[s];
                    this._killDroplet(s);
                  }
                  s = j; sR = rj;
                } else {
                  this._killDroplet(j);
                }
                found = true;
              }
            }
            j = nj;
          }
        }
      }
      rr = Math.cbrt(V);
      if (!found) break;
    }
    // 3) Promote to a drop?
    if (rr >= promoteR) {
      const b = s >= 0 ? this._pBirth[s] : birth;
      if (s >= 0) this._killDroplet(s);
      if (this._addDrop(cx, cy, rr, b) >= 0) { this.counters.promotions++; return; }
      s = -1; // no room for a drop: keep it as a (large) droplet
    }
    // 4) Write back into the survivor, or append a new droplet.
    if (s >= 0) {
      const o = s * PS;
      P[o] = cx; P[o + 1] = cy; P[o + 2] = rr;
      const c = this._pcy(cy) * g.pw + this._pcx(cx);
      if (c !== this._pCell[s]) { this._hashUnlink(s); this._hashInsert(s); }
      this._pDirty = true;
      return;
    }
    if (this.np - this._npDead >= this.p.maxDroplets) {
      if (!this._evictDroplet()) return;
    }
    this._appendDroplet(cx, cy, rr, this._rand(), birth);
  };

  /** Number of droplets in the 3x3 hash cells around (x,y), counting stops at `limit`. */
  Sim.prototype._dropletsNear = function (x, y, limit) {
    const g = this._grid, head = this._pHead, nxt = this._pNext;
    const cx = this._pcx(x), cy = this._pcy(y);
    const x0 = cx > 0 ? cx - 1 : 0, x1 = cx < g.pw - 1 ? cx + 1 : cx;
    const y0 = cy > 0 ? cy - 1 : 0, y1 = cy < g.ph - 1 ? cy + 1 : cy;
    let n = 0;
    for (let gy = y0; gy <= y1; gy++) {
      for (let gx = x0; gx <= x1; gx++) {
        let j = head[gy * g.pw + gx];
        while (j >= 0) { if (++n >= limit) return n; j = nxt[j]; }
      }
    }
    return n;
  };

  /** Absorb every droplet whose centre lies inside drop i's elliptic footprint. */
  Sim.prototype._absorbFootprint = function (i, sa, ca, A, B) {
    const D = this._D, o = i * DS;
    const x = D[o + X], y = D[o + Y];
    const P = this._P, g = this._grid, head = this._pHead, nxt = this._pNext;
    const iA2 = 1 / (A * A), iB2 = 1 / (B * B);
    const x0 = this._pcx(x - A), x1 = this._pcx(x + A);
    const y0 = this._pcy(y - A), y1 = this._pcy(y + A);
    let V = 0, wx = 0, wy = 0;
    for (let gy = y0; gy <= y1; gy++) {
      for (let gx = x0; gx <= x1; gx++) {
        let j = head[gy * g.pw + gx];
        while (j >= 0) {
          const nj = nxt[j];
          const q = j * PS;
          const dx = P[q] - x, dy = P[q + 1] - y;
          const u = dx * sa - dy * ca;    // along dir = (sa, -ca)
          const v = dx * ca + dy * sa;    // across
          if (u * u * iA2 + v * v * iB2 < 1) {
            const rj = P[q + 2];
            const vj = rj * rj * rj;
            V += vj; wx += P[q] * vj; wy += P[q + 1] * vj;
            this._killDroplet(j);
            this.counters.absorbed++;
          }
          j = nj;
        }
      }
    }
    if (V > 0) this._absorbWater(i, V, wx, wy);
  };

  /** Absorb every droplet that touches drop i (d < TOUCH * (r + rj)): the same contact rule as
   *  _touchingDrop, so a grown pinned drop keeps a bead-free halo and never shows a metaball neck. */
  Sim.prototype._absorbTouching = function (i) {
    const D = this._D, o = i * DS;
    const x = D[o + X], y = D[o + Y], r = D[o + R];
    const P = this._P, g = this._grid, head = this._pHead, nxt = this._pNext;
    const reach = TOUCH * (r + PROMOTE_R * this.p.dropSize);
    const x0 = this._pcx(x - reach), x1 = this._pcx(x + reach);
    const y0 = this._pcy(y - reach), y1 = this._pcy(y + reach);
    let V = 0, wx = 0, wy = 0;
    for (let gy = y0; gy <= y1; gy++) {
      for (let gx = x0; gx <= x1; gx++) {
        let j = head[gy * g.pw + gx];
        while (j >= 0) {
          const nj = nxt[j];
          const q = j * PS;
          const rj = P[q + 2];
          const dx = P[q] - x, dy = P[q + 1] - y, lim = TOUCH * (r + rj);
          if (dx * dx + dy * dy < lim * lim) {
            const vj = rj * rj * rj;
            V += vj; wx += P[q] * vj; wy += P[q + 1] * vj;
            this._killDroplet(j);
            this.counters.absorbed++;
          }
          j = nj;
        }
      }
    }
    if (V > 0) this._absorbWater(i, V, wx, wy);
  };

  /** Add absorbed droplet water (volume V, volume-weighted position sums wx, wy) to drop i. */
  Sim.prototype._absorbWater = function (i, V, wx, wy) {
    const D = this._D, o = i * DS;
    // Drop keeps (almost) its position: absorbed water joins the contact area.
    const r = D[o + R], vi = r * r * r, Vn = vi + V;
    D[o + X] = (D[o + X] * vi + wx) / Vn;
    D[o + Y] = (D[o + Y] * vi + wy) / Vn;
    D[o + R] = Math.cbrt(Vn);
    // momentum: absorbed droplets are at rest
    D[o + SPD] *= vi / Vn;
    if (D[o + R] > this._dgMaxR) this._dgMaxR = D[o + R];
  };

  // ------------------------------------------------------------------------------------------
  // Drop storage
  // ------------------------------------------------------------------------------------------
  Sim.prototype._addDrop = function (x, y, r, birth) {
    if (this.nd - this._ndDead >= MAX_DROPS) {
      if (!this._makeDropRoom()) return -1;
    }
    if (this.nd >= DROP_PHYS) return -1;
    const i = this.nd++;
    const D = this._D, o = i * DS;
    D[o + X] = x; D[o + Y] = y; D[o + R] = r;
    D[o + SPD] = 0; D[o + ANG] = 0;
    D[o + SEED] = this._rand();
    { const u = this._rand(); D[o + RCF] = Math.min(RCF_MIN + (RCF_MAX - RCF_MIN) * u * u * u, RCF_CAP); }
    D[o + BIRTH] = birth;
    D[o + SLIDE] = 0;
    D[o + WAND] = 0;
    D[o + BIAS] = (this._rand() * 2 - 1) * BIAS_MAX;
    D[o + JIT] = 0;
    D[o + DIST] = 0;
    D[o + NEXTB] = 0;
    D[o + SX] = x; D[o + SY] = y;
    D[o + STALL] = 0;
    D[o + DEAD] = 0;
    D[o + GREW] = 1;
    D[o + PATIENCE] = 0.4 + 2.2 * this._rand();
    D[o + ELONG] = 1;
    // Insert into the drop grid so later queries in this substep see it.
    if (!this._dgDirty) {
      const c = this._dcy(y) * this._grid.dw + this._dcx(x);
      this._dgNext[i] = this._dgHead[c];
      this._dgHead[c] = i;
    }
    if (r > this._dgMaxR) this._dgMaxR = r;
    return i;
  };

  Sim.prototype._killDrop = function (i) {
    const o = i * DS;
    if (this._D[o + DEAD]) return;
    this._D[o + DEAD] = 1;
    this._ndDead++;
  };

  /** At the drop cap: demote roughly the smallest pinned drop to a droplet (seamless visually). */
  Sim.prototype._makeDropRoom = function () {
    const D = this._D, n = this.nd;
    let best = -1, bestR = Infinity;
    for (let k = 0; k < 8; k++) {
      const i = Math.floor(this._rand() * n);
      const o = i * DS;
      if (D[o + DEAD] || D[o + SLIDE]) continue;
      if (D[o + R] < bestR) { bestR = D[o + R]; best = i; }
    }
    if (best < 0) return false;
    const o = best * DS;
    this._killDrop(best);
    this.counters.demotedDrops++;
    // Keep its water as a droplet if there's room (no coalescing: it stays exactly where it was),
    // unless it sits outside the visible glass, where a droplet would never be seen.
    if (this.np - this._npDead < this.p.maxDroplets && this.np < DROPLET_PHYS && !this._offGlass(D[o + X], D[o + Y])) {
      this._appendDroplet(D[o + X], D[o + Y], D[o + R], D[o + SEED], D[o + BIRTH]);
    }
    return true;
  };

  Sim.prototype._compactDrops = function () {
    if (this._ndDead === 0) return;
    const D = this._D;
    let i = 0;
    while (i < this.nd) {
      if (D[i * DS + DEAD]) {
        const last = this.nd - 1;
        if (i !== last) D.copyWithin(i * DS, last * DS, last * DS + DS);
        this.nd = last;
        // slot i now holds the former last element (maybe dead too): re-check it
      } else i++;
    }
    this._ndDead = 0;
    this._dgDirty = true;
  };

  Sim.prototype._buildDropGrid = function () {
    const head = this._dgHead, next = this._dgNext, D = this._D, g = this._grid;
    head.fill(-1);
    let maxR = 0;
    for (let i = 0; i < this.nd; i++) {
      const o = i * DS;
      if (D[o + DEAD]) continue;
      const c = this._dcy(D[o + Y]) * g.dw + this._dcx(D[o + X]);
      next[i] = head[c];
      head[c] = i;
      if (D[o + R] > maxR) maxR = D[o + R];
    }
    this._dgMaxR = maxR;
    this._dgDirty = false;
  };

  /** Largest live drop that a blob (x,y,r) touches, or -1. */
  Sim.prototype._touchingDrop = function (x, y, r) {
    if (this._dgDirty) this._buildDropGrid();
    const D = this._D, g = this._grid, head = this._dgHead, next = this._dgNext;
    const reach = TOUCH * (r + this._dgMaxR) + 0.002;
    const x0 = this._dcx(x - reach), x1 = this._dcx(x + reach);
    const y0 = this._dcy(y - reach), y1 = this._dcy(y + reach);
    let best = -1, bestR = 0;
    for (let gy = y0; gy <= y1; gy++) {
      for (let gx = x0; gx <= x1; gx++) {
        let i = head[gy * g.dw + gx];
        while (i >= 0) {
          const o = i * DS;
          if (!D[o + DEAD]) {
            const ri = D[o + R];
            const dx = D[o + X] - x, dy = D[o + Y] - y;
            const lim = TOUCH * (r + ri);
            if (dx * dx + dy * dy < lim * lim && ri > bestR) { best = i; bestR = ri; }
          }
          i = next[i];
        }
      }
    }
    return best;
  };

  /** Add a resting blob of volume v at (x,y) to drop i (volume-weighted velocity). A sliding drop
   *  moves to the volume-weighted centroid. A pinned drop's far contact line stays where it is: its
   *  footprint only grows toward the absorbed water, so the centre moves by at most the radius gain
   *  (no visible snap when an impact lands on its edge). */
  Sim.prototype._feedDrop = function (i, v, x, y) {
    const D = this._D, o = i * DS;
    const r = D[o + R], vi = r * r * r, Vn = vi + v;
    const rn = Math.cbrt(Vn);
    let dx = (D[o + X] * vi + x * v) / Vn - D[o + X];
    let dy = (D[o + Y] * vi + y * v) / Vn - D[o + Y];
    if (!D[o + SLIDE]) {
      const d2 = dx * dx + dy * dy, lim = rn - r;
      if (d2 > lim * lim) { const f = lim / Math.sqrt(d2); dx *= f; dy *= f; }
    }
    D[o + X] += dx;
    D[o + Y] += dy;
    D[o + R] = rn;
    D[o + SPD] *= vi / Vn;
    D[o + GREW] = 1;
    if (D[o + R] > this._dgMaxR) this._dgMaxR = D[o + R];
  };

  /** Merge drop j into drop i (i keeps the slot). Volume, position and velocity conserved. */
  Sim.prototype._mergeDrops = function (i, j) {
    const D = this._D, a = i * DS, b = j * DS;
    const ri = D[a + R], rj = D[b + R];
    const vi = ri * ri * ri, vj = rj * rj * rj, V = vi + vj;
    const wi = vi / V, wj = vj / V;
    const si = D[a + SPD], sj = D[b + SPD];
    const slA = D[a + SLIDE], slB = D[b + SLIDE];
    const vxi = si * Math.sin(D[a + ANG]), vyi = -si * Math.cos(D[a + ANG]);
    const vxj = sj * Math.sin(D[b + ANG]), vyj = -sj * Math.cos(D[b + ANG]);
    const vx = vxi * wi + vxj * wj, vy = vyi * wi + vyj * wj;
    D[a + X] = D[a + X] * wi + D[b + X] * wj;
    D[a + Y] = D[a + Y] * wi + D[b + Y] * wj;
    D[a + R] = Math.cbrt(V);
    const spd = Math.sqrt(vx * vx + vy * vy);
    D[a + SPD] = spd;
    if (spd > 1e-6) D[a + ANG] = clamp(Math.atan2(vx, -vy), -MAX_ANG, MAX_ANG);
    else if (vj > vi) D[a + ANG] = D[b + ANG];
    if (vj > vi) {
      // the bigger drop's identity (shape seed, pinning strength, age) survives
      D[a + SEED] = D[b + SEED];
      D[a + RCF] = D[b + RCF];
      D[a + BIAS] = D[b + BIAS];
      D[a + WAND] = D[b + WAND];
    }
    // shape memory: volume-weighted (written as a lerp so two round drops stay exactly 1)
    D[a + ELONG] += (D[b + ELONG] - D[a + ELONG]) * wj;
    if (D[b + BIRTH] < D[a + BIRTH]) D[a + BIRTH] = D[b + BIRTH];
    if (slA || slB) {
      const vp = slA ? (slB ? 0 : vj) : vi;   // volume of the pinned partner (0: both running)
      if (vp > 0 && V - vp < CATCH_SHARE * vp && D[a + RCF] > RCF_RELEASE_MAX) {
        // a small runner is caught by a big drop on a sticky site (the bigger one, so its pinning
        // factor is the identity's): the drop stays put and grows until it lets go
        D[a + SLIDE] = 0;
      } else {
        // a runner that swallows (or knocks loose) a sticky drop carries its water off the site
        D[a + SLIDE] = 1;
        if (D[a + RCF] > RCF_RELEASE_MAX) D[a + RCF] = RCF_MIN + RCF_RELEASE * this._rand();
      }
    }
    D[a + GREW] = 1;
    D[a + STALL] = 0;
    this._killDrop(j);
    if (D[a + R] > this._dgMaxR) this._dgMaxR = D[a + R];
    this.counters.merges++;
    this._event('merge', D[a + X], D[a + Y], D[a + R]);
  };

  /**
   * Merge every drop touching drop i. For a moving drop the footprint is a capsule along its
   * direction (core half-length r*(stretch-1)); contact when distance < TOUCH*(ri+rj) = 1.1*(ri+rj),
   * i.e. wherever the rendered metaball union would already bridge the two (no dry-gap dumbbells).
   */
  Sim.prototype._dropContacts = function (i, sa, ca, half) {
    if (this._dgDirty) this._buildDropGrid();
    const D = this._D, g = this._grid, head = this._dgHead, next = this._dgNext;
    const a = i * DS;
    const x = D[a + X], y = D[a + Y], r = D[a + R];
    const reach = TOUCH * (r + this._dgMaxR) + half + 0.002;
    const x0 = this._dcx(x - reach), x1 = this._dcx(x + reach);
    const y0 = this._dcy(y - reach), y1 = this._dcy(y + reach);
    let merged = 0;
    for (let gy = y0; gy <= y1; gy++) {
      for (let gx = x0; gx <= x1; gx++) {
        let j = head[gy * g.dw + gx];
        while (j >= 0) {
          const nj = next[j];
          if (j !== i) {
            const b = j * DS;
            if (!D[b + DEAD]) {
              const dx = D[b + X] - x, dy = D[b + Y] - y;
              let u = dx * sa - dy * ca;
              const v = dx * ca + dy * sa;
              u = u > half ? u - half : (u < -half ? u + half : 0);
              const lim = TOUCH * (r + D[b + R]);
              if (u * u + v * v < lim * lim) {
                this._mergeDrops(i, j);
                merged++;
                if (merged >= 6) return merged;
              }
            }
          }
          j = nj;
        }
      }
    }
    return merged;
  };

  // ------------------------------------------------------------------------------------------
  // Events & stamps
  // ------------------------------------------------------------------------------------------
  Sim.prototype._event = function (type, x, y, r) {
    if (this._evStep >= EVENTS_PER_STEP) return;
    const ev = this._evBufs[this._evCur];
    if (ev.length >= EVENTS_PENDING) return;
    this._evStep++;
    ev.push({ type: type, x: x, y: y, r: r });
  };

  Sim.prototype._pushStamp = function (x0, y0, x1, y1, r, strength, kind, seed) {
    if (this._stampCount >= MAX_STAMPS) return;
    const S = this._stampBufs[this._stampCur], k = this._stampCount * 8;
    S[k] = x0; S[k + 1] = y0; S[k + 2] = x1; S[k + 3] = y1;
    S[k + 4] = r; S[k + 5] = strength; S[k + 6] = kind; S[k + 7] = seed;
    this._stampCount++;
  };

  /** One capsule per moving drop per step(): from its position at the start of the step to now. */
  Sim.prototype._emitDropStamps = function () {
    const D = this._D;
    for (let i = 0; i < this.nd; i++) {
      const o = i * DS;
      if (D[o + DEAD]) continue;
      const x = D[o + X], y = D[o + Y], sx = D[o + SX], sy = D[o + SY];
      const dx = x - sx, dy = y - sy;
      if (dx * dx + dy * dy > 1e-12 && (D[o + SLIDE] || D[o + SPD] > 0)) {
        const r = D[o + R];
        // skip capsules entirely above the visible glass
        if (Math.min(y, sy) - r < 1.0) this._pushStamp(sx, sy, x, y, r * 0.95, 1, 0, D[o + SEED]);
      }
      D[o + SX] = x; D[o + SY] = y;
    }
  };

  // ------------------------------------------------------------------------------------------
  // Simulation
  // ------------------------------------------------------------------------------------------
  /** Target elongation of a drop moving at `spd` (motion only; static sag is the renderer's). */
  Sim.prototype._stretch = function (spd) {
    return 1 + Math.min(spd * STRETCH_SPEED, STRETCH_SPEED_MAX);
  };

  /** True outside the visible glass plus the mist pad (the impact band above it, the side pads). */
  Sim.prototype._offGlass = function (x, y) {
    return y > 1 + MIST_PAD || y < -MIST_PAD || x < -MIST_PAD || x > this.aspect + MIST_PAD;
  };

  /** Smallest radius that still covers ~1.2 field pixels (capped for absurdly small fields). */
  Sim.prototype._minR = function () { const m = MIN_PX / this.heightPx; return m < MIN_R_CAP ? m : MIN_R_CAP; };

  Sim.prototype._substep = function () {
    this.t += H;
    this._buildDropGrid();
    const p = this.p;

    // --- rain impacts (Poisson) ---
    const impactArea = (this.aspect + 2 * IMPACT_PAD_X) * (IMPACT_Y1 - IMPACT_Y0);
    const lam = p.rainIntensity * IMPACT_RATE * impactArea * H;
    if (lam > 0) {
      const n = this._poisson(lam);
      for (let k = 0; k < n; k++) this._impact();
    }

    // --- condensation mist ---
    const softCap = Math.floor(p.maxDroplets * MIST_SOFT_CAP);
    const mistRate = p.mistRate * MIST_RATE * (this.aspect + 2 * MIST_PAD) * (1 + 2 * MIST_PAD);
    if (mistRate > 0 && p.maxDroplets > 0) {
      const full = this.np - this._npDead >= softCap;
      this._mistAcc += mistRate * (full ? MIST_REFILL : 1) * H;
      let guard = 0;
      while (this._mistAcc >= 1 && guard++ < 256) {
        this._mistAcc -= 1;
        // Below the cap: condense anywhere. At the cap: only re-nucleate cleared areas (old
        // trails, wipes), so they slowly re-mist instead of staying empty forever.
        this._spawnMist(this.np - this._npDead >= softCap);
      }
    } else {
      this._mistAcc = 0;
    }

    // --- drops ---
    this._updateDrops();

    // --- keep within the droplet cap (e.g. after maxDroplets was lowered) ---
    let over = (this.np - this._npDead) - p.maxDroplets;
    if (over > 0) {
      if (over > 512) over = 512;
      while (over-- > 0 && this._evictDroplet()) { /* evict */ }
    }

    this._compactDroplets();
    this._compactDrops();
  };

  Sim.prototype._spawnMist = function (voidOnly) {
    const ds = this.p.dropSize;
    const x = -MIST_PAD + this._rand() * (this.aspect + 2 * MIST_PAD);
    const y = -MIST_PAD + this._rand() * (1 + 2 * MIST_PAD);
    if (voidOnly && this._dropletsNear(x, y, MIST_VOID + 1) > MIST_VOID) return;
    // the water film of a recent trail keeps it clear for a while (refill path only)
    if (voidOnly && this._rand() < WET_REFOG_BLOCK * this._wetAt(x, y)) return;
    let r = powerLaw(this._rand(), MIST_R0, MIST_R1, MIST_ALPHA) * ds;
    const mr = this._minR();
    if (r < mr) r = mr;
    // condensation appears at full size (grow = 1): the renderer turns the grow ramp into an impact
    // splat, which only real impacts should get
    this._addDroplet(x, y, r, this.t - GROWN);
  };

  Sim.prototype._impact = function () {
    const p = this.p, ds = p.dropSize;
    let r = powerLaw(this._rand(), IMPACT_R0, IMPACT_R1, IMPACT_ALPHA) * ds;
    const mr = this._minR();
    if (r < mr) r = mr;
    const x = -IMPACT_PAD_X + this._rand() * (this.aspect + 2 * IMPACT_PAD_X);
    const y = IMPACT_Y0 + this._rand() * (IMPACT_Y1 - IMPACT_Y0);
    this.counters.impacts++;
    if (y >= 0 && y <= 1 && x >= 0 && x <= this.aspect) this._event('impact', x, y, r);
    // Impacts outside the visible glass (the band above it, where runners form before they enter)
    // only keep the drop path: droplet-sized water out there is never seen, and would just spend the
    // droplet budget.
    const off = this._offGlass(x, y);

    // The splash reaches a bit further than the bead it leaves: join a touched drop.
    const di = this._touchingDrop(x, y, r * SPLASH_REACH);
    let i = -1;
    if (di >= 0) {
      this._feedDrop(di, r * r * r, x, y);
      i = di;
    } else if (r < MIST_R1 * ds) {
      // tiny impact: indistinguishable from a droplet and could never slide on its own
      if (off) { this._impactKick(x, y, r); return; }
      this._addDroplet(x, y, r, this.t);
    } else {
      i = this._addDrop(x, y, r, this.t);
      if (i < 0 && !off) { this._addDroplet(x, y, r, this.t); }
    }
    if (i >= 0) {
      // swallow droplets under the (possibly grown) drop
      const o = i * DS;
      const rr = this._D[o + R];
      this._absorbFootprint(i, 0, 1, rr, rr);
    }
    // The impact shakes nearby near-critical drops loose (they lurch, then often re-pin).
    this._impactKick(x, y, r);
    if (off) return;

    // Spray: a ring/arc of tiny satellites (biased downwind).
    if (this._rand() < SPRAY_PROB) {
      const n = 2 + Math.floor(this._rand() * 5);
      let base = this._rand() * 2 * Math.PI;
      const w = clamp(p.wind, -1, 1);
      if (w !== 0) {
        const target = w > 0 ? 0 : Math.PI;
        // shortest-arc blend toward the downwind direction
        let d = target - base;
        d -= 2 * Math.PI * Math.round(d / (2 * Math.PI));
        base += d * Math.abs(w) * 0.7;
      }
      const span = 0.9 + this._rand() * (2 * Math.PI - 0.9);
      for (let k = 0; k < n; k++) {
        const f = n > 1 ? k / (n - 1) - 0.5 : 0;
        const a = base + f * span + (this._rand() - 0.5) * 0.6;
        const ud = this._rand();
        const dist = r * (1.5 + 3.5 * ud * ud) + 0.0015 + Math.abs(w) * 0.004 * this._rand();
        const u = this._rand();
        let rs = (SPRAY_R0 + (SPRAY_R1 - SPRAY_R0) * u * u) * ds;
        if (rs < mr) rs = mr;
        const sx = x + Math.cos(a) * dist, sy = y + Math.sin(a) * dist;
        if (!this._offGlass(sx, sy)) this._addDroplet(sx, sy, rs, this.t);
      }
    }
  };

  /** Vibration from an impact can unpin a nearby drop that is already close to critical. */
  Sim.prototype._impactKick = function (x, y, r) {
    if (this._dgDirty) this._buildDropGrid();
    const D = this._D, g = this._grid, head = this._dgHead, next = this._dgNext;
    const rcBase = RCRIT * this.p.dropSize * this.p.slideThreshold;
    const reach = KICK_REACH * r + this._dgMaxR;
    const x0 = this._dcx(x - reach), x1 = this._dcx(x + reach);
    const y0 = this._dcy(y - reach), y1 = this._dcy(y + reach);
    for (let gy = y0; gy <= y1; gy++) {
      for (let gx = x0; gx <= x1; gx++) {
        let i = head[gy * g.dw + gx];
        while (i >= 0) {
          const o = i * DS;
          // vibration only overcomes marginal hysteresis, not a drop held by a sticky defect site
          if (!D[o + DEAD] && !D[o + SLIDE] && D[o + RCF] <= RCF_RELEASE_MAX) {
            const ri = D[o + R];
            const dx = D[o + X] - x, dy = D[o + Y] - y;
            const lim = KICK_REACH * r + ri;
            if (dx * dx + dy * dy < lim * lim) {
              const ratio = ri / (rcBase * D[o + RCF]);
              if (ratio >= KICK_RATIO && this._rand() < KICK_PROB) this._unpin(i, ratio);
            }
          }
          i = next[i];
        }
      }
    }
  };

  Sim.prototype._unpin = function (i, ratio) {
    const D = this._D, o = i * DS;
    D[o + SLIDE] = 1;
    // the sticky site stays behind: the moving water only feels ordinary pinning from now on
    if (D[o + RCF] > RCF_RELEASE_MAX) D[o + RCF] = RCF_MIN + RCF_RELEASE * this._rand();
    D[o + STALL] = 0;
    D[o + DIST] = 0;
    D[o + NEXTB] = 0;
    // near-critical drops give up sooner when they stall
    D[o + PATIENCE] = (0.25 + 2.2 * this._rand()) * (ratio >= 1 ? 1 : 0.5);
    this.counters.slides++;
    const y = D[o + Y];
    if (y > 0 && y < 1) this._event('slide', D[o + X], y, D[o + R]);
  };

  Sim.prototype._updateDrops = function () {
    const D = this._D, p = this.p, t = this.t;
    const rcBase = RCRIT * p.dropSize * p.slideThreshold;
    const vScale = p.slideSpeed;
    const wind = p.wind;
    const windDrive = Math.abs(wind) * 0.15;
    const windLat = wind * WIND_LAT;
    const trail = p.trailAmount;
    const trailK = Math.sqrt(trail);
    const mr = this._minR();
    const aspect = this.aspect;
    const vNorm = 1 / Math.max(1e-3, V_MAX * vScale);

    for (let i = 0; i < this.nd; i++) {
      const o = i * DS;
      if (D[o + DEAD]) continue;
      let r = D[o + R];
      let rc = rcBase * D[o + RCF];
      let ratio = r / rc;

      if (!D[o + SLIDE]) {
        // ---------------- pinned ----------------
        if (D[o + ANG] !== 0) D[o + ANG] -= D[o + ANG] * A_ANG_PIN;
        if (D[o + SPD] !== 0) { D[o + SPD] -= D[o + SPD] * A_DEC; if (D[o + SPD] < 1e-4) D[o + SPD] = 0; }
        if (D[o + ELONG] !== 1) {
          // a re-pinned runner keeps its oval footprint for a few seconds, then rounds off
          const el = D[o + ELONG] + (1 - D[o + ELONG]) * A_EL_DOWN;
          D[o + ELONG] = el - 1 < 1e-5 ? 1 : el;
        }
        if (ratio >= 1 - WET_UNPIN) {
          const w = ratio >= 1 ? 0 : this._wetAt(D[o + X], D[o + Y]);
          if (ratio >= 1 - WET_UNPIN * w) {
            this._unpin(i, ratio);
            rc = rcBase * D[o + RCF];   // _unpin releases the site's extra stickiness
            ratio = r / rc;
          }
        }
        if (!D[o + SLIDE]) {
          if (D[o + GREW]) {
            D[o + GREW] = 0;
            // grown in place: the bigger contact area swallows the droplets it now covers (a bead-free
            // halo, as around real growing drops), then coalesce with neighbours it now touches
            this._absorbTouching(i);
            this._dropContacts(i, 0, 1, 0);
          }
          continue;
        }
      }

      // ---------------- sliding ----------------
      let ang = D[o + ANG];
      let sa = Math.sin(ang), ca = Math.cos(ang);
      let spd = D[o + SPD];
      let x = D[o + X], y = D[o + Y];
      const lead = r * D[o + ELONG] * 0.9;
      const lx = x + sa * lead, ly = y - ca * lead;
      const e = r * 0.8 > 0.004 ? r * 0.8 : 0.004;
      // friction along the advancing contact line: pinned by its strongest point; the left/right
      // difference steers (toward wet trails, around defects)
      const fM = this._fricAt(lx, ly), fRt = this._fricAt(lx + e, ly), fLt = this._fricAt(lx - e, ly);
      const fC = fM > fRt ? (fM > fLt ? fM : fLt) : (fRt > fLt ? fRt : fLt);
      const gxF = (fRt - fLt) / (2 * e);

      // driving force (stick-slip)
      let jit = D[o + JIT] * JIT_DECAY + JIT_NOISE * this._gauss();
      D[o + JIT] = jit;
      let stall = D[o + STALL];
      // static vs dynamic friction (hysteresis): the moving fraction ramps in with speed
      let mv = (spd - 0.5 * STALL_SPEED) / (3 * STALL_SPEED);
      mv = mv <= 0 ? 0 : (mv >= 1 ? 1 : mv * mv * (3 - 2 * mv));
      const drive = ratio * ratio - fC * (1 - DYN_FRICTION * mv) + jit + windDrive + stall * STALL_GAIN;
      let target = 0;
      if (ratio < REPIN_RATIO) target = 0;
      else if (drive > 0) target = vScale * (V_MIN + (V_MAX - V_MIN) * (drive < DRIVE_FULL ? drive / DRIVE_FULL : 1));
      spd += (target - spd) * (target > spd ? A_ACC : A_DEC);
      if (spd < 0) spd = 0;
      // contact-line creep builds while stuck, releases once moving
      if (spd < STALL_SPEED) { stall += H; if (stall > 5) stall = 5; } else stall *= STALL_RELAX;

      // re-pin: too small, or stuck too long while below the static threshold
      if ((ratio < REPIN_RATIO && spd < 0.01) || (ratio < 1 && stall > D[o + PATIENCE])) {
        D[o + SLIDE] = 0;
        D[o + SPD] = spd < 0.01 ? 0 : spd;
        D[o + STALL] = 0;
        D[o + GREW] = 0;
        continue;
      }
      D[o + STALL] = stall;

      // direction: persistent wander + bias + friction-gradient steering + wind
      const wand = D[o + WAND] * WAND_DECAY + WAND_NOISE * this._gauss();
      D[o + WAND] = wand;
      const lat = wand + D[o + BIAS] - gxF * STEER + windLat;
      let tgt = Math.atan(lat);
      if (tgt > MAX_ANG) tgt = MAX_ANG; else if (tgt < -MAX_ANG) tgt = -MAX_ANG;
      ang += (tgt - ang) * A_ANG;
      sa = Math.sin(ang); ca = Math.cos(ang);

      // move
      const ds = spd * H;
      x += sa * ds;
      y -= ca * ds;
      D[o + X] = x; D[o + Y] = y; D[o + SPD] = spd; D[o + ANG] = ang;
      {
        // elongation builds up as the drop runs, and relaxes slowly when it slows down or pauses
        const el = D[o + ELONG], tgtE = this._stretch(spd);
        D[o + ELONG] = el + (tgtE - el) * (tgtE > el ? A_EL_UP : A_EL_DOWN);
      }

      if (!(x === x && y === y) || y < -2 * r || x < -MARGIN * 0.5 || x > aspect + MARGIN * 0.5) {
        this._killDrop(i);
        continue;
      }
      if (ds > 0) {
        // wet trail behind the centre (not under the leading edge, so a drop doesn't lubricate itself)
        this._writeWet(x - sa * 0.4 * r, y + ca * 0.4 * r, 0.8 * r);
        D[o + DIST] += ds;
      }

      // pearling: fast drops shed beads off their tail
      if (trail > 0 && D[o + DIST] >= D[o + NEXTB]) {
        const sn = spd * vNorm;
        let guard = 0;
        while (D[o + DIST] >= D[o + NEXTB] && guard++ < 4) {
          D[o + DIST] -= D[o + NEXTB];
          let u = this._rand();
          let rb = r * (BEAD_R0 + (BEAD_R1 - BEAD_R0) * u * u * u) * trailK;
          if (rb < mr) rb = mr;
          const pearl = clamp((sn - PEARL_V0) / (PEARL_V1 - PEARL_V0), 0, 1);
          const vb = rb * rb * rb, vr = r * r * r;
          if (this._rand() < pearl * pearl * (3 - 2 * pearl) && vr - vb > 0.25 * vr) {
            const rn = Math.cbrt(vr - vb);
            const back = rn * D[o + ELONG] + rb * 1.25;
            const lj = (this._rand() - 0.5) * BEAD_LAT * rn;   // beads sit near the centre line
            const bx = x - sa * back + ca * lj, by = y + ca * back + sa * lj;
            // a runner still above the visible glass keeps its water (an unseen bead would only
            // spend droplet budget)
            if (!this._offGlass(bx, by)) {
              r = rn;
              D[o + R] = r;
              this._addDroplet(bx, by, rb, t - GROWN);   // deposited, not impacted: no splat
              this.counters.beads++;
            }
          }
          u = this._rand();
          D[o + NEXTB] = rb * (BEAD_SP0 + (BEAD_SP1 - BEAD_SP0) * u);
        }
        if (D[o + DIST] > D[o + NEXTB]) D[o + DIST] = D[o + NEXTB];
        ratio = r / rc;
      } else if (trail <= 0) {
        D[o + DIST] = 0;
      }

      // sweep: absorb droplets under the footprint, merge with touched drops
      const st = D[o + ELONG];
      const A = r * st, B = r;
      this._absorbFootprint(i, sa, ca, A, B);
      r = D[o + R];
      this._dropContacts(i, sa, ca, r * (st - 1));
      D[o + GREW] = 0;
    }
  };

  /** Bead ~`budget` of water along both edges of a wipe stroke (and around a dab). */
  Sim.prototype._wipeBeads = function (x0, y0, x1, y1, radius, budget) {
    const mr = this._minR();
    if (!(budget > mr * mr * mr)) return;
    const sdx = x1 - x0, sdy = y1 - y0;
    const len = Math.sqrt(sdx * sdx + sdy * sdy);
    const t = this.t;
    const maxR = 0.0045 * this.p.dropSize;
    let placed = 0;
    if (len < radius * 0.01) {
      // dab (pointer down, zero-length segment): ring of beads around the circle. Only for a true
      // dab: a slow drag arrives as many short segments (main.js sends >= 0.25 R pieces), and a ring
      // around each of them drops its rear half into the streak the previous segment just cleared.
      const circ = 2 * Math.PI * radius;
      let rbm = Math.sqrt(budget * 2.4 / circ);
      rbm = clamp(rbm, mr, maxR);
      const n = Math.min(160, Math.max(3, Math.floor(circ / (2.4 * rbm))));
      const a0 = this._rand() * 2 * Math.PI;
      const cx = (x0 + x1) * 0.5, cy = (y0 + y1) * 0.5;
      for (let k = 0; k < n && budget > 0; k++) {
        let rb = rbm * (0.6 + 0.8 * this._rand());
        let v = rb * rb * rb;
        if (v > budget) { rb = Math.cbrt(budget); v = budget; }
        if (rb < mr * 0.5) break;
        const a = a0 + (k + 0.3 * (this._rand() - 0.5)) * 2 * Math.PI / n;
        const off = radius + rb * (0.2 + 0.9 * this._rand());
        this._wipeBead(cx + Math.cos(a) * off, cy + Math.sin(a) * off, rb, t - GROWN);
        budget -= v;
      }
      return;
    }
    const tx = sdx / len, ty = sdy / len, nx = -ty, ny = tx;
    let rbm = Math.sqrt(budget * 2.4 / (2 * len));
    rbm = clamp(rbm, mr, maxR);
    for (let side = -1; side <= 1; side += 2) {
      // each edge gets half the water (otherwise a clamped bead size could spend it all on one side)
      let sideBudget = budget * 0.5;
      // first bead within the segment even when it is shorter than the bead spacing (short drag pieces)
      let s = this._rand() * Math.min(rbm * 2, len);
      while (s <= len && sideBudget > 0 && placed < 400) {
        // irregular ridge: mostly small beads, now and then a fat one
        const u = this._rand();
        let rb = rbm * (0.55 + 1.0 * u * u) * (this._rand() < 0.1 ? 1.7 : 1);
        if (rb < mr) rb = mr;
        let v = rb * rb * rb;
        if (v > sideBudget) { rb = Math.cbrt(sideBudget); v = sideBudget; }
        if (rb < mr * 0.5) break;
        const off = radius + rb * (0.15 + 1.4 * this._rand() * this._rand());
        this._wipeBead(x0 + tx * s + nx * side * off, y0 + ty * s + ny * side * off, rb, t - GROWN);
        sideBudget -= v;
        placed++;
        s += rb * (1.9 + 2.8 * this._rand());
      }
    }
  };

  /** Place a wipe bead only on/near the glass. A stroke dragged off-screen (pointer capture) would
   *  otherwise leave droplets far outside the domain that are never seen, never removed, and count
   *  against maxDroplets. The caller still spends the budget, so its loops stay bounded. */
  Sim.prototype._wipeBead = function (x, y, rb, birth) {
    const g = this._grid;
    if (x > g.gx0 && x < g.gx1 && y > g.gy0 && y < g.gy1) this._addDroplet(x, y, rb, birth);
  };

  RG.Sim = Sim;
})();
