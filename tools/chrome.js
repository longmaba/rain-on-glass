// Shared headless-Chrome launcher (real GPU via ANGLE/D3D11; optional SwiftShader).
const puppeteer = require('puppeteer-core');
const fs = require('fs');
const CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
];
async function launch({ swiftshader = false } = {}) {
  const exe = CANDIDATES.find((p) => fs.existsSync(p));
  const args = swiftshader
    ? ['--headless=new', '--enable-unsafe-swiftshader', '--use-angle=swiftshader']
    : ['--headless=new', '--use-angle=d3d11', '--enable-gpu', '--ignore-gpu-blocklist'];
  args.push('--allow-file-access-from-files', '--autoplay-policy=no-user-gesture-required', '--hide-scrollbars');
  return puppeteer.launch({ executablePath: exe, headless: false, args, protocolTimeout: 600000 });
}
module.exports = { launch };
