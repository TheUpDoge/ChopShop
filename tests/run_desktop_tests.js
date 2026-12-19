// Desktop app (Tauri) tests that need no Rust: the copy of the web app that goes into the .exe is
// complete and clean, the Tauri config agrees with package.json, and that exact copy runs in
// Chromium (the engine behind WebView2 on Windows), online and with no network at all.
//   node tests/run_desktop_tests.js      (or: npm test)
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { createServer } = require('../tools/serve');
const { appFiles, stage } = require('../tools/stage-web');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'out', 'desktop-web');
let failures = 0;
const check = (name, ok, detail) => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : '')); if (!ok) failures++; };
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function listFiles(dir, rel = '') {
  let out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? rel + '/' + e.name : e.name;
    if (e.isDirectory()) out = out.concat(listFiles(path.join(dir, e.name), r)); else out.push(r);
  }
  return out.sort();
}

(async () => {
  // ------------------------------------------------------------------ the staged copy
  const files = stage(OUT);
  const staged = listFiles(OUT);
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1]).filter((s) => !/^[a-z]+:/i.test(s));
  const needed = ['index.html', ...scripts, 'vendor/lame.min.js', 'vendor/WasmMediaEncoder.min.js', 'vendor/mp3-wasm.js',
    'vendor/licenses/lamejs-LGPL.txt', 'vendor/licenses/signalsmith-stretch-MIT.txt', 'vendor/licenses/wasm-media-encoders-MIT.txt'];
  const missing = needed.filter((f) => !staged.includes(f));
  check('Desktop copy has every file the app loads, and the licences', missing.length === 0 && JSON.stringify(staged) === JSON.stringify(files),
    `${staged.length} files` + (missing.length ? ', missing ' + missing.join(', ') : ''));
  const extra = staged.filter((f) => /^(tests|tools|src-tauri|node_modules|\.git)\//.test(f) || /\.(py|rs|toml)$/.test(f) || /^(README|CHANGELOG|CLAUDE)\.md$/.test(f));
  check('Desktop copy has nothing else (no tests, tools, Rust or build output)', extra.length === 0, extra.join(', '));
  const same = files.every((f) => fs.readFileSync(path.join(ROOT, f)).equals(fs.readFileSync(path.join(OUT, f))));
  check('Desktop copy is byte-for-byte the web app (frontend untouched)', same);

  // ------------------------------------------------------------------ config agrees
  const conf = JSON.parse(fs.readFileSync(path.join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8'));
  const cargo = fs.readFileSync(path.join(ROOT, 'src-tauri', 'Cargo.toml'), 'utf8');
  const cargoVer = (cargo.match(/^version\s*=\s*"([^"]+)"/m) || [])[1];
  const icons = (conf.bundle.icon || []).filter((f) => !fs.existsSync(path.join(ROOT, 'src-tauri', f)));
  const cap = JSON.parse(fs.readFileSync(path.join(ROOT, 'src-tauri', 'capabilities', 'default.json'), 'utf8'));
  const label = conf.app.windows[0].label || 'main';
  check('Tauri config: version from package.json, Cargo.toml matches, staged copy is what gets packed',
    conf.version === '../package.json' && cargoVer === pkg.version && conf.build.frontendDist === 'web' &&
    /tools\/stage-web\.js/.test(conf.build.beforeBuildCommand) && conf.productName === 'Chop Shop' && cap.windows.includes(label) && icons.length === 0,
    `package ${pkg.version}, Cargo ${cargoVer}, frontendDist ${conf.build.frontendDist}` + (icons.length ? ', missing icons ' + icons.join(', ') : ''));

  // ------------------------------------------------------------------ the staged copy runs
  const srv = createServer(OUT);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + srv.address().port + '/index.html';
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const run = async (offline) => {
    const ctx = await browser.newContext();
    if (offline) await ctx.route('**/*', (r) => (r.request().url().startsWith('http://127.0.0.1') ? r.continue() : r.abort()));
    const page = await ctx.newPage();
    const errs = [], pageErrs = [];
    page.on('pageerror', (e) => pageErrs.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
    await page.goto(url);
    await page.waitForFunction(() => window.ChopShop && window.ChopShop.S.an && window.ChopShop.S.stretchReady, null, { timeout: 30000 });
    const r = await page.evaluate(async () => {
      const cs = window.ChopShop, sr = 44100, n = sr;
      const chs = [0, 1].map(() => { const d = new Float32Array(n); for (let i = 0; i < n; i++) d[i] = 0.3 * Math.sin(2 * Math.PI * 220 * i / sr); return d; });
      const mp3 = await cs.encodeMp3(chs, sr), wav = await cs.encodeWav(chs, sr);
      return { ver: document.getElementById('appVersion').textContent, bpm: cs.S.bpm, mp3: mp3.size, wav: wav.size };
    });
    await ctx.close();
    return { ...r, errs, pageErrs };
  };
  const on = await run(false);
  check('Desktop copy runs: demo analysed, pitch engine up, MP3 and WAV encode, version shown, no console errors',
    on.ver === 'v' + pkg.version && on.bpm > 0 && on.mp3 > 1000 && on.wav > 100000 && on.errs.length === 0 && on.pageErrs.length === 0,
    `${on.ver}, ${on.bpm.toFixed(1)} BPM, MP3 ${on.mp3} B, WAV ${on.wav} B` + (on.errs.length + on.pageErrs.length ? ', errors: ' + on.errs.concat(on.pageErrs).slice(0, 4).join(' | ') : ''));
  const off = await run(true);
  check('Desktop copy runs with no network at all (only the web fonts are skipped)',
    off.bpm > 0 && off.mp3 > 1000 && off.wav > 100000 && off.pageErrs.length === 0,
    `${off.bpm.toFixed(1)} BPM, MP3 ${off.mp3} B` + (off.pageErrs.length ? ', errors: ' + off.pageErrs.slice(0, 4).join(' | ') : ''));
  // ------------------------------------------------------------------ desktop Save goes to Rust
  // In the desktop app, window.__TAURI__ exists and Save must hand the file to the Rust
  // save_export command (which shows the Save dialog), not use a download link. Stand-in bridge:
  {
    const ctx = await browser.newContext();
    await ctx.addInitScript(() => {
      window.__calls = []; window.__answer = 'C:\\Users\\me\\Music\\demo.wav';
      window.__TAURI__ = { core: { invoke: async (cmd, body, opts) => {
        window.__calls.push({ cmd, raw: body instanceof Uint8Array, bytes: body.byteLength, head: body instanceof Uint8Array ? String.fromCharCode(...body.slice(0, 4)) : '', name: opts && opts.headers && opts.headers['x-file-name'] });
        return window.__answer;
      } } };
    });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
    await page.goto(url);
    await page.waitForFunction(() => window.ChopShop && window.ChopShop.S.an && window.ChopShop.S.stretchReady, null, { timeout: 30000 });
    const r = await page.evaluate(async () => {
      const S = window.ChopShop.S, sleep = (ms) => new Promise((res) => setTimeout(res, ms)), status = () => document.getElementById('status').textContent;
      let anchors = 0; const orig = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () { if (this.download) anchors++; else orig.call(this); };
      S.fmt = 'wav'; S.result = null; document.getElementById('renderBtn').click();
      for (let i = 0; i < 600 && !(S.result && S.result.name.endsWith('.wav')); i++) await sleep(100);
      const size = S.result.blob.size, name = S.result.name;
      document.getElementById('saveBtn').click();
      for (let i = 0; i < 50 && window.__calls.length < 1; i++) await sleep(100);
      await sleep(50); const saved = status();
      window.__answer = null; document.getElementById('saveBtn').click();
      for (let i = 0; i < 50 && window.__calls.length < 2; i++) await sleep(100);
      await sleep(50); const cancelled = status();
      HTMLAnchorElement.prototype.click = orig;
      return { calls: window.__calls, size, name, saved, cancelled, anchors };
    });
    await ctx.close();
    const c = r.calls[0] || {};
    check('Desktop Save hands the whole file to Rust (save_export) and reports where it went',
      c.cmd === 'save_export' && c.raw && c.bytes === r.size && c.head === 'RIFF' && decodeURIComponent(c.name || '') === r.name &&
      r.saved === 'Saved to C:\\Users\\me\\Music\\demo.wav' && r.anchors === 0 && errs.length === 0,
      `${c.cmd}, ${c.bytes} of ${r.size} bytes, name "${decodeURIComponent(c.name || '')}", status "${r.saved}", download links ${r.anchors}` + (errs.length ? ', errors: ' + errs.slice(0, 3).join(' | ') : ''));
    check('Desktop Save: cancelling the dialog says so (not "Saved")', r.calls.length === 2 && r.cancelled === 'Save cancelled.', `status "${r.cancelled}"`);
  }

  await browser.close();
  srv.close();

  console.log(failures ? `\n${failures} check(s) failed` : '\nall desktop checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
