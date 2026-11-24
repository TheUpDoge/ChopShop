// Measures Signalsmith Stretch purity on a sustained sine (FFT SNR and roughness), default vs cheaper preset.
// Usage: node tests/bench_shifter.js http://localhost:8765/chop-shop/
const { chromium } = require('playwright');
(async () => { const b = await chromium.launch(); const p = await b.newPage(); p.on('pageerror', e => console.log('err', e.message));
  await p.goto((process.argv[2] || 'http://localhost:8765/chop-shop/') + 'tests/bench_shifter.html');
  for (const preset of ['default', 'cheaper']) for (const mode of ['live', 'buffer']) for (const semis of [-2, 8.84, -6])
    console.log(JSON.stringify(await p.evaluate((a) => window.purity(a), [preset, semis, 264, mode])));
  await b.close(); })();
