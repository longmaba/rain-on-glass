#!/usr/bin/env node
// Crop + magnify a PNG (nearest) for close inspection (optics agent helper).
// node tools/optics-crop.js in.png out.png x y w h [scale=4]
const fs = require('fs');
const path = require('path');
const { launch } = require('./chrome');
(async () => {
  const [inp, outp, x, y, w, h, sc] = process.argv.slice(2);
  const scale = parseFloat(sc || '4');
  const browser = await launch();
  try {
    const page = await browser.newPage();
    const b64 = fs.readFileSync(path.resolve(inp)).toString('base64');
    const url = await page.evaluate(async (src, x, y, w, h, s) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = w * s; c.height = h * s;
      const g = c.getContext('2d');
      g.imageSmoothingEnabled = false;
      g.drawImage(img, x, y, w, h, 0, 0, w * s, h * s);
      return c.toDataURL('image/png');
    }, 'data:image/png;base64,' + b64, +x, +y, +w, +h, scale);
    fs.writeFileSync(path.resolve(outp), Buffer.from(url.split(',')[1], 'base64'));
    console.log('wrote ' + outp);
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
