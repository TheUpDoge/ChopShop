// Opens index.html straight from disk (file://) and checks analysis, pitch engine, render and MP3 encoding.
// Usage: node tests/file_protocol.js file:///path/to/chop-shop/index.html
const { chromium } = require('playwright');
(async () => {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const page = await browser.newPage();
  const logs = [];
  page.on('console', m => logs.push(m.type() + ': ' + m.text()));
  page.on('pageerror', e => logs.push('pageerror: ' + e.message));
  await page.goto(process.argv[2]);
  await page.waitForFunction(() => window.__chopshop && window.__chopshop.S.an, null, { timeout: 30000 });
  await page.waitForFunction(() => window.__chopshop.S.stretchReady || window.__chopshop.S.stretchFailed, null, { timeout: 15000 });
  const r = await page.evaluate(async () => {
    const cs = window.__chopshop, S = cs.S;
    cs.applyPreset('screw'); S.pitch = -2; cs.applyShift();
    const t0 = performance.now(); const out = await cs.renderOffline(() => {}); const ms = performance.now() - t0;
    const mp3 = await cs.encodeMp3(out.chs, out.sr);
    return { protocol: location.protocol, bpm: S.bpm.toFixed(2), stretchReady: S.stretchReady, renderSec: (out.chs[0].length / out.sr).toFixed(1), renderMs: Math.round(ms), mp3Bytes: mp3.size, wasmEncoder: !!window.WasmMediaEncoder, lamejs: !!window.lamejs };
  });
  console.log(JSON.stringify(r));
  console.log(logs.filter(l => !l.startsWith('log')).join('\n') || 'no warnings/errors');
  await browser.close();
})();
