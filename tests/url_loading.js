// Loads links through the URL box. Usage: node tests/url_loading.js http://localhost:8765/chop-shop/index.html <url> [url...]
const { chromium } = require('playwright');
(async () => {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const page = await browser.newPage();
  page.on('pageerror', e => console.log('pageerror', e.message));
  await page.goto(process.argv[2]);
  await page.waitForFunction(() => window.__chopshop && window.__chopshop.S.an, null, { timeout: 30000 });
  for (const url of process.argv.slice(3)) {
    await page.fill('#urlInput', url);
    await page.click('#urlBtn');
    try { await page.waitForFunction(() => /^Loaded|isn't|aren't|blocked|answered|web page|No playable|doesn't|decode/.test(document.getElementById('status').textContent), null, { timeout: 120000 }); } catch (e) {}
    const st = await page.evaluate(() => ({ status: document.getElementById('status').textContent, title: document.getElementById('trackTitle').textContent, picker: !document.getElementById('iaPick').hidden }));
    console.log(url, '=>', JSON.stringify(st));
  }
  await browser.close();
})();
