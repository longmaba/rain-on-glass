// Replace non-ASCII characters inside JS sources with \uXXXX escapes (UI module helper).
// Only safe for characters inside string literals/comments, which is the case for js/ui.js, js/audio.js.
const fs = require('fs');
for (const f of process.argv.slice(2)) {
  const src = fs.readFileSync(f, 'utf8');
  let n = 0;
  const out = src.replace(/[^\x00-\x7f]/g, (c) => { n++; return '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'); });
  fs.writeFileSync(f, out);
  console.log(f + ': escaped ' + n);
}
