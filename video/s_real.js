/* 01  Define what "real" means: eight realism targets pop in, each with a live crop of the FINAL image that
 * shows it (magnified drops picked from the simulation, a tracking shot on a sliding drop), over a drifting
 * bokeh plate. The layer debug views are kept for the exploded stack at 23 s.
 * Exit (13.0-13.5) is a match cut: each card's thumbnail flies and resizes into its slot of the pipeline
 * (P.GEO.nodePos), where the contract scene picks it up on the 13.5 downbeat.
 */
(function () {
  'use strict';
  const { clamp, mix, seg, E, ease, el, S, pose, spring, kick } = L;
  const { C, scene, evs } = CUE;
  const SC = scene('real');
  const CH = evs('chip');
  const G = P.GEO;

  // what each chip shows: a crop of the final image (app px). `drop` = picked from the sim just before it pops
  const SPEC = [
    { lv: 0, cx: 980, cy: 770, w: 900, tag: 'LIVE · BOKEH THROUGH THE GLASS' },
    { lv: 0, drop: 'big', w: 150, tag: 'LIVE × 6' },
    { lv: 0, drop: 'big2', w: 120, tag: 'LIVE × 8' },
    { lv: 0, cx: 700, cy: 430, w: 560, tag: 'LIVE × 2' },
    { lv: 0, drop: 'run', w: 360, dy: -34, tag: 'LIVE × 3 · TRACKING' },
    { lv: 0, cx: 1330, cy: 330, w: 760, tag: 'LIVE' },
    { lv: 0, cx: 1680, cy: 150, w: 520, tag: 'LIVE · CORNER' },
    { lv: 0, cx: 960, cy: 790, w: 640, tag: 'LIVE' },
  ];
  const CW = 390, CHH = 272, TH = 200, GAP = 24, X0 = (1920 - (CW * 4 + GAP * 3)) / 2, Y0 = 368;
  const MORPH0 = SC.end - 0.5;                          // 13.0: thumbnails start flying into the pipeline slots

  let root, hdr, chips = [];

  FILM.addScene({
    from: SC.start - 0.5, to: SC.end,                  // gone on the 13.5 frame: the contract owns the thumbnails
    build(F) {
      root = el('div', 'scene', F.world);
      root.style.perspective = '1800px';
      hdr = new P.Header(root, 1, 'Define what “real” means');
      P.shared.realCrops = [];
      C.copy.realism.forEach((name, i) => {
        const x = X0 + (i % 4) * (CW + GAP), y = Y0 + Math.floor(i / 4) * (CHH + GAP);
        const chip = el('div', 'abs', root);
        Object.assign(chip.style, { left: x + 'px', top: y + 'px', width: CW + 'px', height: CHH + 'px', transformOrigin: '0 0' });
        // the glass plate is its own layer so it can dissolve while the thumbnail flies on
        const plate = el('div', 'abs glass', chip);
        Object.assign(plate.style, { inset: '0', borderRadius: '14px' });
        const thumbBox = el('div', 'abs', chip);
        Object.assign(thumbBox.style, { left: '9px', top: '9px', width: (CW - 18) + 'px', height: TH + 'px', borderRadius: '8px', overflow: 'hidden', background: '#000' });
        const sp = SPEC[i];
        const crop = new P.LiveCrop(thumbBox, CW - 18, TH, { lv: sp.lv, cx: sp.cx || 960, cy: sp.cy || 540, w: sp.w });
        crop.c.style.height = '100%';
        P.shared.realCrops.push(crop.crop);
        const tag = el('div', 'abs mono', thumbBox, sp.tag);
        Object.assign(tag.style, { left: '10px', top: '9px', fontSize: '11px', letterSpacing: '0.12em', padding: '3px 7px', borderRadius: '4px',
          background: 'rgba(0,0,0,0.55)', color: 'rgba(243,245,247,0.8)' });
        const live = el('div', 'abs', thumbBox);
        Object.assign(live.style, { right: '10px', top: '12px', width: '7px', height: '7px', borderRadius: '50%', background: '#ff4d4d', boxShadow: '0 0 8px #ff4d4d' });
        const row = el('div', 'abs', chip);
        Object.assign(row.style, { left: '9px', top: (9 + TH) + 'px', display: 'flex', alignItems: 'baseline', gap: '14px', padding: '17px 8px 0' });
        const idx = el('span', 'mono', row, String(i + 1).padStart(2, '0'));
        Object.assign(idx.style, { fontSize: '15px', color: 'var(--amber)' });
        const lab = el('span', 'disp', row, name);
        Object.assign(lab.style, { fontSize: '33px', fontVariationSettings: "'wdth' 80, 'wght' 600", letterSpacing: '0' });
        const edge = el('div', 'abs', chip);
        Object.assign(edge.style, { left: '-1px', top: '-1px', right: '-1px', bottom: '-1px', borderRadius: '14px', border: '1.5px solid var(--amber)', opacity: '0' });
        chips.push({ chip, plate, thumbBox, row, tag, crop, edge, live, sp, x, y, t: CH[i].t });
        // pick the drop to magnify just before this chip pops (deterministic: fires in sim order)
        const track = { x: 0, y: 0 };
        if (sp.drop === 'run') {
          // a tracking shot: follow the sliding drop (nearest neighbour, one event per sim step) with a
          // smoothed crop so its beaded trail streams out above it. It keeps tracking while the same crop is
          // shown in the pipeline slot, until that node switches to its pass view.
          const until = evs('node')[i].t + 0.05;
          for (let tt = CH[i].t - 0.2 + 1 / 60; tt < until; tt += 1 / 60) {
            F.RAINS.hero.at(tt, (R) => {
              let best = null, bd = 46;
              for (const d of P.drops(R)) {
                const dd = Math.hypot(d.x - track.x, d.y - track.y);
                if (dd < bd && d.r > 4) { bd = dd; best = d; }
              }
              if (best) { track.x = best.x; track.y = best.y; }
              crop.crop.cx += (track.x - crop.crop.cx) * 0.3;
              crop.crop.cy += (track.y + (sp.dy || 0) - crop.crop.cy) * 0.3;
            });
          }
        }
        if (sp.drop) {
          F.RAINS.hero.at(CH[i].t - 0.2, (R) => {
            const box = [260, 140, 1660, 900];
            if (sp.drop === 'run') {
              const d = P.pickDrop(R, box, [], true);
              track.x = d.x; track.y = d.y;
              crop.crop.cx = d.x; crop.crop.cy = d.y + (sp.dy || 0);
            } else {
              const avoid = chips.filter((c) => c.sp.drop && c !== chips[i] && c.crop.crop._picked).map((c) => ({ x: c.crop.crop.cx, y: c.crop.crop.cy }));
              const d = P.pickDrop(R, box, avoid, false);
              crop.crop.cx = d.x; crop.crop.cy = d.y; crop.crop._picked = true;
              crop.crop.w = Math.max(sp.w, d.r * 5.2);
            }
          });
        }
      });
      this.root = root;
    },
    update(t, F) {
      hdr.update(t, SC.start - 0.1, SC.end);
      const drift = E.inOutCubic(seg(t, SC.start, MORPH0));
      chips.forEach((c, i) => {
        // the eight empty glass slots are already on screen on the 9.0 downbeat (the frame is never empty after
        // the cut); each fills with its live crop and name on its own chip cue
        const slot = E.outExpo(seg(t, SC.start - 0.02 + i * 0.03, SC.start + 0.45 + i * 0.03));
        const k = t - (c.t - 0.04);
        const sp = spring(k, 17, 0.62);
        const live = k >= 0;
        // match cut: thumbnail -> pipeline slot (inOutExpo, 0.03 s stagger, everyone lands by 13.5)
        const m = E.inOutExpo(seg(t, MORPH0 + i * 0.03, SC.end - 0.02));
        const np = G.nodePos(i);
        const ox = -26 * drift, oy = 24 * (1 - slot) - 14 * drift;
        const tx = np.x - (c.x + 9), ty = np.y - (c.y + 9);
        pose(c.chip, { o: slot, x: mix(ox, tx, m), y: mix(oy, ty, m), s: mix(0.94 + 0.06 * slot, 1, m) });
        // contents pop on the cue (spring about the thumbnail centre)
        S(c.thumbBox, 'transform-origin', '50% 60%');
        pose(c.thumbBox, { o: live ? seg(k, 0, 0.08) : 0, s: live ? mix(0.82 + 0.18 * sp, 1, m) : 1, y: live ? 18 * (1 - sp) * (1 - m) : 0,
          b: live ? 10 * (1 - E.outExpo(seg(k, 0, 0.25))) : 0 });
        S(c.thumbBox, 'height', L.r2(mix(TH, G.NH, m)) + 'px');
        S(c.thumbBox, 'border-radius', L.r2(mix(8, 12, m)) + 'px');
        S(c.plate, 'opacity', L.r4(mix(0.45, 1, live ? seg(k, 0, 0.1) : 0) * (1 - seg(m, 0, 0.6))));
        pose(c.row, { o: (live ? seg(k, 0.04, 0.16) : 0) * (1 - seg(m, 0, 0.35)), y: (live ? 10 * (1 - E.outExpo(seg(k, 0.04, 0.5))) : 0) + 14 * m });
        pose(c.tag, { o: 1 - seg(m, 0, 0.3) });
        S(c.edge, 'opacity', L.r4(live ? 0.9 * Math.exp(-k / 0.25) * (1 - m) : 0));
        S(c.live, 'opacity', m > 0.3 ? '0' : (Math.floor(t * 2) % 2) ? '0.35' : '1');
        c.crop.zoom = 1 + 0.35 * (1 - E.outExpo(seg(k, 0, 0.9)));
        if (live) c.crop.request(F);
      });
    },
  });
})();
