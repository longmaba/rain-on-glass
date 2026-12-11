// Shared headless-Chrome launcher (real GPU via ANGLE — d3d11 on Windows, metal on macOS; optional SwiftShader).
const puppeteer = require('puppeteer-core');
const fs = require('fs');
const CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];
const ANGLE = process.platform === 'win32' ? 'd3d11' : process.platform === 'darwin' ? 'metal' : null;
async function launch({ swiftshader = false } = {}) {
  const exe = CANDIDATES.find((p) => fs.existsSync(p));
  const args = swiftshader
    ? ['--headless=new', '--enable-unsafe-swiftshader', '--use-angle=swiftshader']
    : ['--headless=new', '--enable-gpu', '--ignore-gpu-blocklist'];
  if (!swiftshader && ANGLE) args.push('--use-angle=' + ANGLE);
  args.push('--allow-file-access-from-files', '--autoplay-policy=no-user-gesture-required', '--hide-scrollbars', '--mute-audio');
  return puppeteer.launch({ executablePath: exe, headless: false, args, protocolTimeout: 600000 });
}
module.exports = { launch };
