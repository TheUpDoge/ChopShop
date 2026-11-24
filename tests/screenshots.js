// Phone + desktop screenshots. Usage: node tests/screenshots.js http://localhost:8765/chop-shop/index.html <out-dir>
const { chromium } = require('playwright');
const OUT = process.argv[3];
(async () => {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, hasTouch: true });
  await phone.goto(process.argv[2]);
  await phone.waitForFunction(() => window.__chopshop && window.__chopshop.S.an && window.__chopshop.S.stretchReady, null, { timeout: 30000 });
  await phone.click('#screwBtn');
  await phone.waitForTimeout(4200);
  await phone.screenshot({ path: OUT + '/phone-top.png' });
  await phone.evaluate(() => window.scrollTo(0, 620));
  await phone.waitForTimeout(300);
  await phone.screenshot({ path: OUT + '/phone-mid.png' });
  await phone.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await phone.waitForTimeout(300);
  await phone.screenshot({ path: OUT + '/phone-bottom.png' });
  const desk = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 });
  await desk.goto(process.argv[2]);
  await desk.waitForFunction(() => window.__chopshop && window.__chopshop.S.an, null, { timeout: 30000 });
  await desk.screenshot({ path: OUT + '/desktop.png' });
  const overflow = await phone.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  console.log('phone horizontal overflow:', overflow);
  await browser.close();
})();
