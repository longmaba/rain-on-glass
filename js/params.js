/* Rain on Glass — parameter schema (shared contract; owned by the integrator).
 *
 * Every tweakable lives here. Entries with `uniform` are pushed to EVERY shader
 * program each frame (programs that don't declare the uniform simply ignore it).
 * `map` converts the UI value to the uniform value (e.g. degrees -> radians).
 * Entries without `uniform` are consumed by JS (sim, renderer, audio, main).
 */
window.RG = window.RG || {};

RG.PARAM_SCHEMA = [
  // ---- Rain (simulation, JS only) -------------------------------------------
  { key: 'rainIntensity', group: 'Rain', label: 'Rain intensity', def: 0.55, min: 0, max: 1, step: 0.01 },
  { key: 'dropSize',      group: 'Rain', label: 'Drop size',      def: 1.0,  min: 0.4, max: 2.0, step: 0.01 },
  { key: 'slideThreshold',group: 'Rain', label: 'Stickiness',     def: 1.0,  min: 0.5, max: 2.0, step: 0.01 },
  { key: 'slideSpeed',    group: 'Rain', label: 'Slide speed',    def: 1.0,  min: 0.2, max: 3.0, step: 0.01 },
  { key: 'trailAmount',   group: 'Rain', label: 'Trail beads',    def: 1.0,  min: 0,   max: 2.0, step: 0.01 },
  { key: 'mistRate',      group: 'Rain', label: 'Mist droplets',  def: 1.0,  min: 0,   max: 3.0, step: 0.01 },
  { key: 'maxDroplets',   group: 'Rain', label: 'Max droplets',   def: 16000, min: 2000, max: 40000, step: 1000 },
  { key: 'wind',          group: 'Rain', label: 'Wind',           def: 0.0,  min: -1,  max: 1,   step: 0.01 },
  { key: 'timeScale',     group: 'Rain', label: 'Time scale',     def: 1.0,  min: 0,   max: 2,   step: 0.01 },

  // ---- Water optics ---------------------------------------------------------
  { key: 'contactAngle',  group: 'Optics', label: 'Drop roundness (°)', def: 28, min: 20, max: 85, step: 1,
    uniform: 'u_contactAngle', map: (v) => v * Math.PI / 180 },
  { key: 'refraction',    group: 'Optics', label: 'Refraction',     def: 0.22, min: 0, max: 2, step: 0.01, uniform: 'u_refraction' },
  { key: 'ior',           group: 'Optics', label: 'Index of refraction', def: 1.221, min: 1.2, max: 1.5, step: 0.001, uniform: 'u_ior' },
  { key: 'dropBlur',      group: 'Optics', label: 'Image blur in drops', def: 0.0, min: 0, max: 3, step: 0.01, uniform: 'u_dropLod' },
  { key: 'specular',      group: 'Optics', label: 'Specular',       def: 0.03, min: 0, max: 3, step: 0.01, uniform: 'u_specular' },
  { key: 'rimDarkness',   group: 'Optics', label: 'Edge darkness',  def: 0.0, min: 0, max: 1.5, step: 0.01, uniform: 'u_rimDarkness' },

  // ---- Glass / fog ----------------------------------------------------------
  { key: 'fogAmount',     group: 'Glass', label: 'Fog',             def: 0.64, min: 0, max: 1, step: 0.01, uniform: 'u_fogAmount' },
  { key: 'refogSpeed',    group: 'Glass', label: 'Re-fog speed',    def: 1.47, min: 0, max: 2, step: 0.01, uniform: 'u_refogSpeed' },
  { key: 'fogBrightness', group: 'Glass', label: 'Fog glow',        def: 1.4,  min: 0, max: 2, step: 0.01, uniform: 'u_fogBrightness' },
  { key: 'dirt',          group: 'Glass', label: 'Glass dirt',      def: 0.35, min: 0, max: 1, step: 0.01, uniform: 'u_dirt' },
  { key: 'roomReflection',group: 'Glass', label: 'Room reflection', def: 0.25, min: 0, max: 1, step: 0.01, uniform: 'u_roomReflection' },
  { key: 'wipeSize',      group: 'Glass', label: 'Finger size',     def: 1.0,  min: 0.3, max: 3, step: 0.01 },

  // ---- Scene behind the glass ----------------------------------------------
  { key: 'bokehSize',     group: 'Scene', label: 'Background blur', def: 1.0, min: 0, max: 2, step: 0.01 },
  { key: 'catsEye',       group: 'Scene', label: "Cat's-eye bokeh", def: 0.6, min: 0, max: 1, step: 0.01, uniform: 'u_catsEye' },
  { key: 'sceneBrightness',group:'Scene', label: 'Scene brightness',def: 1.0, min: 0.2, max: 3, step: 0.01, uniform: 'u_sceneExposure' },
  { key: 'traffic',       group: 'Scene', label: 'Traffic',         def: 1.0, min: 0, max: 1, step: 0.01, uniform: 'u_traffic' },
  { key: 'lightning',     group: 'Scene', label: 'Lightning',       def: true, type: 'bool' },
  { key: 'lightningRate', group: 'Scene', label: 'Lightning rate',  def: 0.35, min: 0, max: 1, step: 0.01 },

  // ---- Camera / post --------------------------------------------------------
  { key: 'exposure',      group: 'Camera', label: 'Exposure',       def: 1.0, min: 0.2, max: 3, step: 0.01, uniform: 'u_exposure' },
  { key: 'bloom',         group: 'Camera', label: 'Bloom',          def: 0.6, min: 0, max: 2, step: 0.01, uniform: 'u_bloom' },
  { key: 'grain',         group: 'Camera', label: 'Film grain',     def: 0.35, min: 0, max: 1, step: 0.01, uniform: 'u_grain' },
  { key: 'vignette',      group: 'Camera', label: 'Vignette',       def: 0.5, min: 0, max: 1, step: 0.01, uniform: 'u_vignette' },
  { key: 'chromatic',     group: 'Camera', label: 'Chromatic aberration', def: 0.4, min: 0, max: 1, step: 0.01, uniform: 'u_chromatic' },
  { key: 'saturation',    group: 'Camera', label: 'Saturation',     def: 1.0, min: 0, max: 2, step: 0.01, uniform: 'u_saturation' },

  // ---- Quality --------------------------------------------------------------
  { key: 'pixelRatio',    group: 'Quality', label: 'Max pixel ratio', def: 1.5, min: 0.5, max: 2, step: 0.25 },
  { key: 'waterResolution',group:'Quality', label: 'Water resolution', def: 1.0, min: 0.5, max: 1, step: 0.25 },
  { key: 'bokehSamples',  group: 'Quality', label: 'Bokeh samples', def: 96, min: 32, max: 192, step: 8,
    uniform: 'u_bokehSamples', map: (v) => Math.round(v), int: true },
  { key: 'layerView',     group: 'Quality', label: 'Layer view (0 final, 1 city, 2 bokeh, 3 mist, 4 water, 5 raw)', def: 0, min: 0, max: 5, step: 1 },

  // ---- Audio ----------------------------------------------------------------
  { key: 'audio',         group: 'Audio', label: 'Rain sound',      def: false, type: 'bool' },
  { key: 'volume',        group: 'Audio', label: 'Volume',          def: 0.6, min: 0, max: 1, step: 0.01 },
];

RG.PRESETS = {
  'Night drizzle':   { rainIntensity: 0.35, dropSize: 0.9, fogAmount: 0.8, refogSpeed: 0.35, mistRate: 1.0, lightning: false, wind: 0.0 },
  'Downpour':        { rainIntensity: 0.95, dropSize: 1.2, slideSpeed: 1.1, fogAmount: 0.7, refogSpeed: 0.6, mistRate: 1.8, trailAmount: 1.3, lightning: true, lightningRate: 0.6, wind: 0.15 },
  'After the storm': { rainIntensity: 0.06, dropSize: 1.1, fogAmount: 0.45, refogSpeed: 0.15, mistRate: 0.3, lightning: false, wind: 0.0, slideThreshold: 1.3 },
  'Fogged window':   { rainIntensity: 0.45, fogAmount: 1.0, refogSpeed: 0.35, fogBrightness: 1.3, mistRate: 2.2, lightning: false },
  'Windy squall':    { rainIntensity: 0.8, dropSize: 1.0, wind: 0.6, slideSpeed: 1.6, fogAmount: 0.6, lightning: true, lightningRate: 0.4 },
};

/** Fresh params object with defaults. */
RG.defaultParams = function () {
  const p = {};
  for (const s of RG.PARAM_SCHEMA) p[s.key] = s.def;
  return p;
};

/** Map params -> { u_name: value } for every schema entry that has a uniform. */
RG.paramUniforms = function (params) {
  const u = {};
  for (const s of RG.PARAM_SCHEMA) {
    if (!s.uniform) continue;
    const v = params[s.key];
    u[s.uniform] = s.map ? s.map(v) : v;
  }
  return u;
};

/** Coerce a string (from a URL) to the schema type of `key`. Returns undefined if unknown key. */
RG.parseParam = function (key, str) {
  const s = RG.PARAM_SCHEMA.find((e) => e.key === key);
  if (!s) return undefined;
  if (s.type === 'bool') return str === '1' || str === 'true' || str === '';
  const n = parseFloat(str);
  if (!isFinite(n)) return undefined;
  return Math.min(s.max, Math.max(s.min, n));
};
