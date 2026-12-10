/* "Rain on Glass — how it was made": the single source of truth for timing.
 *
 * Both the picture (video/index.html) and the soundtrack (video/audio/) read THIS file. Never hard-code a
 * time anywhere else. Times are seconds from the start; the film is 46 s at 60 fps, 1920x1080.
 * Everything sits on a 120 BPM grid (beat = 0.5 s, bar = 2 s) so cuts land on the music.
 *
 * Works in the browser (window.CUES) and in Node (module.exports).
 */
(function (root) {
  const PROMPT = 'create an ultra realistic rain on windows shader';
  // typing: one key per character, slightly human (deterministic jitter), 5.60 s .. 7.20 s
  const typeStart = 5.6, typeEnd = 7.2;
  const keys = [];
  for (let i = 0; i < PROMPT.length; i++) {
    const u = i / (PROMPT.length - 1);
    const jitter = (Math.sin(i * 12.9898) * 43758.5453 % 1) * 0.012;
    keys.push(+(typeStart + (typeEnd - typeStart) * u + jitter).toFixed(3));
  }

  const CUES = {
    fps: 60,
    width: 1920,
    height: 1080,
    duration: 46,
    bpm: 120,

    // scenes (start inclusive, end exclusive). Transitions overlap: the next scene may start animating in
    // up to 0.5 s before its start; a whoosh peaks exactly on each start.
    scenes: [
      { id: 'open',     start: 0.0,  end: 5.0,  title: 'Cold open: one drop hits, the window appears, title' },
      { id: 'prompt',   start: 5.0,  end: 9.0,  title: 'The prompt' },
      { id: 'real',     start: 9.0,  end: 13.5, title: '01  Define what "real" means' },
      { id: 'contract', start: 13.5, end: 18.0, title: '02  One contract, nine passes' },
      { id: 'agents',   start: 18.0, end: 23.0, title: '03  Six agents build in parallel' },
      { id: 'layers',   start: 23.0, end: 31.0, title: '04  Simulate the water, trace the light (exploded layers)' },
      { id: 'judge',    start: 31.0, end: 36.0, title: '05  Critique, fix, judge' },
      { id: 'results',  start: 36.0, end: 42.0, title: 'Results' },
      { id: 'end',      start: 42.0, end: 46.0, title: 'End card' },
    ],

    prompt: { text: PROMPT, keys, enter: 7.5 },

    // Every sound-worthy moment. type = what happens; the soundtrack places a sound on each.
    events: [
      { t: 0.0,  type: 'rainIn',     note: 'rain-on-glass ambience fades in over 1.5 s (bed runs to the end)' },
      { t: 0.35, type: 'dropFall',   note: 'a single drop streak falls down the centre (0.35-1.0)' },
      { t: 1.0,  type: 'dropHit',    note: 'it hits the glass: ripple ring, circular reveal of the live window 1.0-2.0' },
      { t: 2.0,  type: 'titleHit',   text: 'RAIN' },
      { t: 2.25, type: 'titleHit',   text: 'ON' },
      { t: 2.5,  type: 'titleHit',   text: 'GLASS' },
      { t: 3.0,  type: 'lightning',  note: 'flash in the footage + thunder crack, rumble tails to ~6 s' },
      { t: 3.5,  type: 'subtitle',   text: 'a real-time shader — how it was made' },
      { t: 4.5,  type: 'whoosh',     note: 'transition into the prompt, peaks at 5.0' },
      ...keys.map((t) => ({ t, type: 'key' })),
      { t: 7.5,  type: 'enter' },
      { t: 7.75, type: 'counter',    text: '1 prompt · 21 agents · 0 dependencies' },
      { t: 8.5,  type: 'whoosh',     note: 'peaks at 9.0' },
      ...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => ({ t: 9.75 + i * 0.25, type: 'chip', i })),
      { t: 13.0, type: 'whoosh',     note: 'peaks at 13.5' },
      ...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => ({ t: 14.25 + i * 0.25, type: 'node', i })),
      { t: 16.5, type: 'pulse',      note: 'a light pulse travels along the whole pipeline 16.5-17.5' },
      { t: 17.5, type: 'whoosh',     note: 'peaks at 18.0' },
      ...[0, 1, 2, 3, 4, 5].map((i) => ({ t: 18.25 + i * 0.125, type: 'cardIn', i })),
      ...[20.5, 20.75, 21.0, 21.5, 21.75, 22.0].map((t, i) => ({ t, type: 'stamp', i })),
      { t: 22.5, type: 'whoosh',     note: 'peaks at 23.0' },
      { t: 23.0, type: 'stackIn',    note: 'five live layers fan out in 3D (23.0-24.0)' },
      ...[0, 1, 2, 3, 4].map((i) => ({ t: 24.0 + i * 0.5, type: 'label', i })),
      { t: 27.0, type: 'riser',      note: 'tension rises 27.0 -> 29.0' },
      { t: 29.0, type: 'collapse',   note: 'BIG MOMENT: layers slam together into the final image (boom, music drop)' },
      { t: 30.5, type: 'whoosh',     note: 'peaks at 31.0' },
      { t: 31.5, type: 'wipe',       note: 'before/after wipe sweeps 31.5-33.5' },
      ...[0, 1, 2, 3].map((i) => ({ t: 32.0 + i * 0.5, type: 'lens', i })),
      { t: 34.5, type: 'stamp',      text: 'JUDGE: 6 / 6 scenes better' },
      { t: 35.5, type: 'whoosh',     note: 'peaks at 36.0' },
      ...[0, 1, 2, 3, 4].map((i) => ({ t: 36.5 + i * 0.5, type: 'stat', i })),
      { t: 37.0, type: 'lightning' },
      { t: 39.5, type: 'gridIn',     note: '2x2 grid of presets' },
      { t: 41.0, type: 'zoom',       note: 'grid zooms into one cell, which becomes the end-card background' },
      { t: 42.0, type: 'endHit',     note: 'end title lands' },
      { t: 44.0, type: 'rainOut',    note: 'everything fades; rain and music tail out by 46.0' },
      { t: 45.0, type: 'fadeBlack' },
    ],

    // on-screen copy (kept here so the soundtrack agent can see what is being said)
    copy: {
      title: ['RAIN', 'ON', 'GLASS'],
      subtitle: 'a real-time shader — how it was made',
      realism: ['Bokeh discs', 'Inverted lens images', 'Dark TIR rims', 'Stick-slip motion',
                'Beaded trails', 'Mist that re-fogs', "Cat's-eye corners", 'Bloom, grain, ACES'],
      passes: ['City', 'Bokeh', 'Fog blur', 'Water field', 'Mist', 'Composite', 'Bloom', 'Final'],
      agents: ['Simulation', 'City + Bokeh', 'Optics', 'Renderer', 'UI + Audio', 'Shadertoy'],
      layers: ['CITY', 'BOKEH', 'MIST', 'WATER', 'GLASS'],
      lenses: ['Drop optics', 'Mist & trails', 'Camera', 'Motion'],
      stats: [
        { value: 13400, label: 'lines of code' },
        { value: 21, label: 'AI agents' },
        { value: 114, label: 'tests passing' },
        { value: 1, label: 'ms per frame @ 1080p', prefix: '~' },
        { value: 0, label: 'dependencies' },
      ],
      end: { title: 'Rain on Glass', line: 'double-click index.html', credit: 'Made with Claude Code' },
    },
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CUES;
  else root.CUES = CUES;
})(typeof window !== 'undefined' ? window : globalThis);
