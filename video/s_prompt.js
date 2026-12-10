/* The prompt: a Claude Code style terminal card types the one prompt on the key cues (slow camera push on
 * the input), Enter pulses, Claude starts planning, and the three steps of its plan light up one per beat
 * (realism targets / contract / 21 agents) on the counter cue. "realism targets" then lifts out of the card
 * and flies to the step-01 headline: the match cut into "Define what real means".
 */
(function () {
  'use strict';
  const { clamp, mix, seg, E, ease, el, S, T, pose, spring, kick } = L;
  const { C, scene, ev } = CUE;
  const SC = scene('prompt');
  const KEYS = C.prompt.keys, TEXT = C.prompt.text, ENTER = C.prompt.enter;
  const COUNTER = ev('counter');

  let root, card, cardIn, bar, typed, cursor, inputBox, hint, user, work, spin, ring, hl = [], flyer;
  const CH = [];

  FILM.addScene({
    from: SC.start - 0.5, to: SC.end,               // nothing of the prompt survives the 9.0 cut
    build(F) {
      root = el('div', 'scene', F.world);
      root.style.perspective = '1600px';
      card = el('div', 'abs glass', root);
      Object.assign(card.style, { left: '370px', top: '262px', width: '1180px', height: '430px', borderRadius: '20px', overflow: 'hidden' });
      bar = el('div', 'abs mono', card);
      Object.assign(bar.style, { left: '0', top: '0', width: '100%', height: '52px', lineHeight: '52px', padding: '0 30px', fontSize: '17px',
        color: 'rgba(243,245,247,0.45)', borderBottom: '1px solid rgba(255,255,255,0.08)' });
      bar.innerHTML = '<span style="color:var(--claude)">✻</span>&nbsp; claude &nbsp;·&nbsp; ~/projects/rain-on-glass';
      // welcome
      const wel = el('div', 'abs', card);
      Object.assign(wel.style, { left: '46px', top: '82px', fontSize: '31px', fontFamily: "'Segoe UI Variable Display','Segoe UI',sans-serif", fontWeight: '600' });
      wel.innerHTML = '<span style="color:var(--claude);font-size:34px">✻</span>&nbsp; Welcome to <b>Claude Code</b>';
      const wel2 = el('div', 'abs mono', card, 'cwd: ~/projects/rain-on-glass   ·   empty folder');
      Object.assign(wel2.style, { left: '92px', top: '130px', fontSize: '18px', color: 'rgba(243,245,247,0.42)' });
      // transcript (after Enter)
      user = el('div', 'abs mono', card);
      Object.assign(user.style, { left: '46px', top: '186px', fontSize: '27px', color: 'rgba(243,245,247,0.66)' });
      user.innerHTML = '<span style="color:rgba(243,245,247,0.35)">&gt;</span> ' + TEXT;
      work = el('div', 'abs mono', card);
      Object.assign(work.style, { left: '46px', top: '234px', fontSize: '24px', color: 'var(--claude)' });
      spin = el('span', '', work, '✻');
      const wt = el('span', '', work);
      wt.style.color = '#e8a07f';
      ['  Planning: ', ['realism targets'], ' → ', ['contract'], ' → ', ['21 agents'], '…'].forEach((p) => {
        if (typeof p === 'string') { el('span', '', wt, p); return; }
        const w = el('span', '', wt, p[0]);
        Object.assign(w.style, { position: 'relative', display: 'inline-block' });
        const u = el('span', 'abs', w);
        Object.assign(u.style, { left: '0', right: '0', bottom: '-6px', height: '3px', borderRadius: '2px', background: 'var(--amber)',
          boxShadow: '0 0 12px rgba(255,178,74,0.8)', transformOrigin: '0 50%', transform: 'scaleX(0)' });
        hl.push({ w, u });
      });
      // input box
      inputBox = el('div', 'abs', card);
      Object.assign(inputBox.style, { left: '36px', right: '36px', top: '292px', height: '82px', borderRadius: '12px',
        border: '1px solid rgba(255,255,255,0.22)', background: 'rgba(0,0,0,0.18)' });
      const line = el('div', 'abs mono', inputBox);
      Object.assign(line.style, { left: '26px', top: '20px', fontSize: '35px', lineHeight: '40px', color: '#fff' });
      el('span', '', line, '> ').style.color = 'rgba(243,245,247,0.45)';
      typed = el('span', '', line);
      for (const ch of TEXT) { const s = el('span', 'ch', typed, ch === ' ' ? ' ' : ch); CH.push(s); }
      cursor = el('span', '', line, ' ');
      Object.assign(cursor.style, { display: 'inline-block', width: '19px', height: '38px', marginLeft: '2px', verticalAlign: '-6px', background: 'var(--white)' });
      hint = el('div', 'abs mono', card, '? for shortcuts');
      Object.assign(hint.style, { left: '64px', top: '388px', fontSize: '16px', color: 'rgba(243,245,247,0.34)' });
      // pulse ring
      ring = el('div', 'abs', root);
      Object.assign(ring.style, { left: '370px', top: '262px', width: '1180px', height: '430px', borderRadius: '20px', border: '2px solid var(--amber)',
        boxShadow: '0 0 40px rgba(255,178,74,0.6), inset 0 0 30px rgba(255,178,74,0.25)', transformOrigin: '590px 215px' });
      // the word that becomes the step-01 headline (positioned per frame from the live span)
      flyer = el('div', 'abs mono', root, 'realism targets');
      Object.assign(flyer.style, { left: '0', top: '0', fontSize: '24px', lineHeight: '30px', color: 'var(--amber)', transformOrigin: '0 0',
        textShadow: '0 0 24px rgba(255,178,74,0.55)' });
      this.root = root;
    },
    update(t, F) {
      // ---- card enter / exit + a slow camera push onto the input line while typing (about the input box centre),
      // released on Enter with a short snap
      const kin = t - (SC.start - 0.2);
      const pin = E.outExpo(seg(kin, 0, 0.9));
      const out = E.inExpo(seg(t, SC.end - 0.42, SC.end));
      const pulse = kick(t - ENTER, 0.03, 0.22);
      const camP = E.inOutCubic(seg(t, SC.start, ENTER - 0.05));
      const rel = spring(t - ENTER, 11, 0.85);
      const cam = mix(mix(0.96, 1.10, camP), 1.0, rel) + 0.03 * kick(t - ENTER, 0.02, 0.08);
      const bump = 0.012 * L.wobble(t - ENTER, 4.5, 0.16);
      S(card, 'transform-origin', '590px 333px');
      pose(card, {
        o: seg(kin, 0, 0.25) * (1 - out), y: 70 * (1 - pin) - 60 * out, rx: 22 * (1 - pin) + 6 * (1 - camP) * (1 - rel) - 8 * out,
        s: (0.84 + 0.16 * pin) * cam * (1 + 0.14 * out) * (1 + bump), b: 16 * (1 - E.outExpo(seg(kin, 0, 0.5))) + 14 * out,
      });
      S(card, 'border-color', 'rgba(255,' + Math.round(mix(255, 178, clamp(pulse * 2))) + ',' + Math.round(mix(255, 74, clamp(pulse * 2))) + ',' + L.r4(0.13 + 0.6 * pulse) + ')');
      const rp = seg(t, ENTER, ENTER + 0.6);
      S(ring, 'transform-origin', '590px 333px');
      pose(ring, { o: t >= ENTER ? (1 - E.outCubic(rp)) * 0.9 * (1 - out) : 0, s: (0.84 + 0.16 * pin) * cam * (1 + 0.08 * E.outExpo(rp)) });

      // ---- typing (exact key cue times). Untyped characters take no space, so the caret sits right after the
      // last typed glyph; a new key only flashes cyan -> white (no pop), and the caret brightens for one frame.
      let n = 0;
      while (n < KEYS.length && t >= KEYS[n]) n++;
      const sent = t >= ENTER;
      CH.forEach((c, i) => {
        if (i >= n || sent) { S(c, 'display', 'none'); return; }
        S(c, 'display', 'inline-block');
        const k = t - KEYS[i];
        pose(c, { o: 1 });
        S(c, 'color', k < 0.1 ? 'rgb(' + Math.round(mix(127, 255, k / 0.1)) + ',' + Math.round(mix(227, 255, k / 0.1)) + ',255)' : '#fff');
      });
      const typing = t >= KEYS[0] - 0.05 && t < KEYS[KEYS.length - 1] + 0.15;
      const blinkOn = typing || (Math.floor((t - 5.0) * 2) % 2 === 0);
      const fresh = n > 0 && t - KEYS[n - 1] < 1 / 60 - 1e-6;
      pose(cursor, { o: blinkOn ? (fresh ? 1 : 0.88) : 0 });
      S(cursor, 'box-shadow', fresh ? '0 0 14px 2px rgba(127,227,255,0.9)' : 'none');
      pose(hint, { o: sent ? 0 : 1 });

      // ---- after Enter: the line moves into the transcript, Claude starts working
      const k2 = t - ENTER;
      const pu = E.outExpo(seg(k2, 0, 0.45));
      pose(user, { o: sent ? seg(k2, 0, 0.12) : 0, y: 90 * (1 - pu) });
      const pw = E.outExpo(seg(k2, 0.12, 0.6));
      pose(work, { o: sent ? seg(k2, 0.12, 0.3) : 0, x: -16 * (1 - pw) });
      const glyphs = ['✢', '✳', '✻', '✽', '✻', '✳'];
      T(spin, glyphs[Math.floor(Math.max(0, k2) * 10) % glyphs.length]);

      // ---- the plan lights up one step per beat on the counter cue (7.75 / 8.0 / 8.25)
      hl.forEach((h, i) => {
        const k = t - (COUNTER.t + i * 0.25);
        const up = E.outExpo(seg(k, 0, 0.3));
        S(h.u, 'transform', 'scaleX(' + L.r4(up) + ')');
        S(h.w, 'color', k >= 0 ? '#ffd08a' : '#e8a07f');
        S(h.w, 'text-shadow', k >= 0 ? '0 0 ' + L.r2(4 + 18 * Math.exp(-k / 0.25)) + 'px rgba(255,178,74,' + L.r4(0.35 + 0.5 * Math.exp(-k / 0.25)) + ')' : 'none');
      });
      // ---- "realism targets" lifts out of the card (8.5) and flies into the step-01 headline slot (lands 9.0)
      const fk = seg(t, SC.end - 0.5, SC.end - 0.02);
      if (fk <= 0 || t >= SC.end) { pose(flyer, { o: 0 }); pose(hl[0].w, { o: 1 }); }
      else {
        const rr = root.getBoundingClientRect(), rw = hl[0].w.getBoundingClientRect(), SCL = F.SCALE;
        const x0 = (rw.left - rr.left) / SCL, y0 = (rw.top - rr.top) / SCL, s0 = rw.width / SCL / Math.max(1, hl[0].w.offsetWidth);
        const p = E.inOutExpo(fk);
        const x = mix(x0, 120, p), y = mix(y0, 132, p) - 70 * Math.sin(Math.PI * p);
        const sc = mix(s0, 3.1, p);
        pose(hl[0].w, { o: 0 });
        pose(flyer, { o: 1 - E.inCubic(seg(t, SC.end - 0.12, SC.end - 0.02)), x, y, s: sc, b: 1.5 * Math.sin(Math.PI * p) + 6 * seg(t, SC.end - 0.08, SC.end) });
      }
    },
  });
})();
