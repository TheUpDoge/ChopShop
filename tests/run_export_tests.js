// Chop Shop export options: MP3 bitrate (128/192/256/320 kbps), WAV bit depth (16/24-bit),
// the size estimate shown before you render, and the choice being remembered between visits.
// Every file is checked with ffprobe/ffmpeg, through both MP3 encoders (WASM LAME and the
// lamejs fallback).
//   node tests/run_export_tests.js http://localhost:8765/      (or: npm test)
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const BASE = process.argv[2] || 'http://localhost:8765/';
const OUT = path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });
let failures = 0;
const check = (name, ok, detail) => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : '')); if (!ok) failures++; };
const ready = (page) => page.waitForFunction(() => window.ChopShop && window.ChopShop.S.an && window.ChopShop.S.stretchReady, null, { timeout: 30000 });
const consoleErrors = [];
const watch = (p, tag) => {
  p.on('pageerror', (e) => consoleErrors.push(tag + ' pageerror: ' + e.message));
  p.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(tag + ' ' + m.text()); });
};

const HELP = `
window.H = {
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  b64: async (blob) => { const u8 = new Uint8Array(await blob.arrayBuffer()); let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); },
  ui() {
    const pressed = (id) => { const b = document.querySelector('#' + id + ' .btn[aria-pressed="true"]'); return b ? b.textContent.trim() : null; };
    return { fmt: pressed('fmt'), kbps: pressed('mp3Rate'), bits: pressed('wavBits'), mp3Shown: !document.getElementById('mp3Rate').hidden,
      wavShown: !document.getElementById('wavBits').hidden, unitShown: !document.getElementById('kbpsUnit').hidden,
      est: document.getElementById('expEst').textContent, stored: localStorage.getItem('chopshop.export') };
  },
  click: (sel) => document.querySelector(sel).click(),
  async render(fmt) {
    const S = window.ChopShop.S;
    S.result = null;
    document.getElementById('renderBtn').click();
    for (let i = 0; i < 900 && !(S.result && S.result.name.endsWith('.' + fmt)); i++) await H.sleep(100);
    return S.result;
  },
};`;

const probe = (file) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,bit_rate,sample_rate,channels,bits_per_sample:format=duration',
  '-of', 'json', file]).toString());
function decodeF32(file) {
  const buf = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'f32le', '-ac', '2', '-'], { maxBuffer: 1 << 30 });
  return new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4);
}
const mb = (b) => (b / 1048576).toFixed(2) + ' MB';
const pct = (a, b) => Math.abs(a - b) / b * 100;

(async () => {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });

  // ================================================================ the controls and remembering them
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  let page = await ctx.newPage();
  watch(page, 'ui');
  await page.goto(BASE + 'index.html');
  await ready(page);
  await page.evaluate(HELP);
  const fresh = await page.evaluate(() => H.ui());
  check('Defaults: MP3 at 192 kbps, WAV options hidden', fresh.fmt === 'MP3' && fresh.kbps === '192' && fresh.mp3Shown && fresh.unitShown && !fresh.wavShown && fresh.stored === null,
    JSON.stringify(fresh));
  check('Size estimate shows before rendering', /^Render: about \d+(\.\d)? MB for \d+:\d\d \(MP3 192 kbps\)\.$/.test(fresh.est), '"' + fresh.est + '"');

  const flips = await page.evaluate(async () => {
    const cs = window.ChopShop, r = {}, bytes = () => cs.estimateBytes(cs.renderSeconds());
    H.click('#mp3Rate .btn[data-kbps="128"]'); r.k128 = H.ui();
    H.click('#fmt .btn[data-fmt="wav"]'); r.wav = H.ui(); r.b16 = bytes();
    H.click('#wavBits .btn[data-bits="24"]'); r.w24 = H.ui(); r.b24 = bytes();
    return r;
  });
  check('Picking 128 kbps updates the estimate and is saved', flips.k128.kbps === '128' && /MP3 128 kbps/.test(flips.k128.est) && JSON.parse(flips.k128.stored).kbps === 128, flips.k128.est);
  check('WAV shows 16/24-bit and hides the kbps choice', flips.wav.fmt === 'WAV' && flips.wav.wavShown && !flips.wav.mp3Shown && !flips.wav.unitShown && flips.wav.bits === '16-bit' && /16-bit WAV/.test(flips.wav.est), flips.wav.est);
  check('24-bit WAV estimate is 1.5x the 16-bit one', /24-bit WAV/.test(flips.w24.est) && Math.abs(flips.b24 / flips.b16 - 1.5) < 0.001, `${flips.wav.est} → ${flips.w24.est}`);

  await page.reload();
  await ready(page);
  await page.evaluate(HELP);
  const back = await page.evaluate(() => H.ui());
  check('Choices are remembered after a reload', back.fmt === 'WAV' && back.bits === '24-bit' && back.wavShown && !back.mp3Shown && /24-bit WAV/.test(back.est), JSON.stringify({ fmt: back.fmt, bits: back.bits, stored: back.stored }));
  const swap = await page.evaluate(() => { H.click('#fmt .btn[data-fmt="mp3"]'); return H.ui(); });
  check('Back to MP3 keeps the 128 kbps you picked earlier', swap.fmt === 'MP3' && swap.kbps === '128' && swap.mp3Shown, swap.est);

  // bad or foreign values in storage fall back to the defaults without an error
  await page.evaluate(() => localStorage.setItem('chopshop.export', '{"fmt":"flac","kbps":999,"bits":"x"'));
  await page.reload(); await ready(page); await page.evaluate(HELP);
  const junk1 = await page.evaluate(() => H.ui());
  await page.evaluate(() => localStorage.setItem('chopshop.export', JSON.stringify({ fmt: 'ogg', kbps: 64, bits: 32 })));
  await page.reload(); await ready(page); await page.evaluate(HELP);
  const junk2 = await page.evaluate(() => H.ui());
  check('Broken or unknown saved settings fall back to MP3 192', [junk1, junk2].every((u) => u.fmt === 'MP3' && u.kbps === '192'), `${junk1.fmt} ${junk1.kbps}, ${junk2.fmt} ${junk2.kbps}`);

  // the estimate follows speed changes on its own
  const follow = await page.evaluate(async () => {
    const cs = window.ChopShop, before = document.getElementById('expEst').textContent;
    cs.setRate(0.5); await H.sleep(1600);
    const slow = document.getElementById('expEst').textContent;
    cs.setRate(1); await H.sleep(1600);
    return { before, slow, fast: document.getElementById('expEst').textContent };
  });
  const secs = (t) => { const m = /for (\d+):(\d\d)/.exec(t); return m ? +m[1] * 60 + +m[2] : NaN; };
  check('Estimate follows the speed slider', secs(follow.slow) > secs(follow.fast) * 1.8, `${follow.before} → at 50%: ${follow.slow} → at 100%: ${follow.fast}`);

  // phone width: the Quality row wraps inside its panel and adds no width to the page
  const fits = [];
  for (const w of [380, 390]) {
    await page.setViewportSize({ width: w, height: 800 });
    await page.evaluate(() => document.getElementById('expEst').scrollIntoView());
    await page.waitForTimeout(300);
    fits.push(await page.evaluate(() => {
      const o = document.querySelector('.exp-opts'), panel = o.parentElement.getBoundingClientRect(), r = { width: window.innerWidth, page: document.documentElement.scrollWidth };
      r.over = Math.max(...[...o.children].filter((c) => !c.hidden).map((c) => c.getBoundingClientRect().right)) - panel.right;
      o.style.display = 'none'; r.pageWithout = document.documentElement.scrollWidth; o.style.display = '';
      return r;
    }));
  }
  await page.screenshot({ path: path.join(OUT, 'export_options_phone.png') });
  check('Quality row fits a phone screen (380 and 390 px)', fits.every((f) => f.over <= 0.5 && f.page === f.pageWithout), JSON.stringify(fits));
  // 380 px is also the desktop window's minimum width. The link box used to push the page 1.4 px wider.
  check('No sideways scroll at 380 or 390 px', fits.every((f) => f.page === f.width), fits.map((f) => f.width + ' px: page ' + f.page).join(', '));
  await ctx.close();

  // ================================================================ the files themselves
  const ctxE = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  page = await ctxE.newPage();
  watch(page, 'export');
  await page.goto(BASE + 'index.html');
  await ready(page);
  await page.evaluate(HELP);
  await page.waitForFunction(() => !!window.WasmMediaEncoder && !!window.CHOPSHOP_MP3_WASM, null, { timeout: 15000 }).catch(() => {});

  // Change the controls while the actual Render job is in flight. Probe the saved bytes,
  // not just the extension or the on-screen label, to catch mismatches between them.
  const during = await page.evaluate(async () => {
    const cs = window.ChopShop, S = cs.S, status = document.getElementById('status');
    cs.setExport({ fmt: 'mp3', mp3Kbps: 192, wavBits: 24 });
    let changedRate = false, changedFormat = false;
    const watchStatus = new MutationObserver(() => {
      if (!changedRate && status.textContent.startsWith('Rendering')) {
        changedRate = true;
        H.click('#mp3Rate .btn[data-kbps="128"]');
      }
      if (!changedFormat && status.textContent.startsWith('Encoding')) {
        changedFormat = true;
        H.click('#fmt .btn[data-fmt="wav"]');
      }
    });
    watchStatus.observe(status, { childList: true, characterData: true, subtree: true });
    try {
      S.result = null;
      document.getElementById('renderBtn').click();
      for (let i = 0; i < 300 && !S.result && S.busy; i++) await H.sleep(100);
      const r = S.result;
      if (!r) throw new Error(status.textContent);
      return { changedRate, changedFormat, name: r.name, quality: r.quality, next: H.ui().fmt, b64: await H.b64(r.blob) };
    } finally { watchStatus.disconnect(); }
  });
  const inflightMp3 = path.join(OUT, 'export_option_snapshot.mp3');
  fs.writeFileSync(inflightMp3, Buffer.from(during.b64, 'base64'));
  const inflight = probe(inflightMp3).streams[0];
  check('In-flight export keeps the selected format and bitrate',
    during.changedRate && during.changedFormat && during.name.endsWith('.mp3') && during.quality === 'MP3 192 kbps' &&
    inflight.codec_name === 'mp3' && +inflight.bit_rate === 192000 && during.next === 'WAV',
    `${during.name}, ${during.quality}, ${inflight.codec_name} ${inflight.bit_rate} b/s; next ${during.next}`);

  // Through the Render button at 128 kbps and 24-bit WAV: does the estimate match the real file?
  const real = await page.evaluate(async () => {
    const cs = window.ChopShop, S = cs.S;
    await cs.loadArrayBuffer(await (await fetch('tests/assets/test_song.mp3')).arrayBuffer(), 'test_song.mp3');
    cs.applyPreset('screw'); S.intensity = 1; S.seed = 11;
    const out = {};
    for (const [fmt, change] of [['mp3', { fmt: 'mp3', mp3Kbps: 128 }], ['wav', { fmt: 'wav', wavBits: 24 }]]) {
      cs.setExport(change);
      const estSecs = cs.renderSeconds(), estBytes = cs.estimateBytes(estSecs), shown = document.getElementById('expEst').textContent;
      const r = await H.render(fmt);
      out[fmt] = { estSecs, estBytes, shown, size: r.blob.size, seconds: r.seconds, text: document.getElementById('resultText').textContent,
        b64: fmt === 'mp3' ? await H.b64(r.blob) : await H.b64(r.blob.slice(0, 44 + 20 * S.ctx.sampleRate * 6)) };
    }
    return out;
  });
  const realMp3 = path.join(OUT, 'export_options_128.mp3'), realWav = path.join(OUT, 'export_options_24bit_head.wav');
  fs.writeFileSync(realMp3, Buffer.from(real.mp3.b64, 'base64'));
  fs.writeFileSync(realWav, Buffer.from(real.wav.b64, 'base64'));
  const pm = probe(realMp3).streams[0], pw = probe(realWav).streams[0];
  check('Render button at 128 kbps makes a 128 kbps MP3', pm.codec_name === 'mp3' && +pm.bit_rate === 128000 && /MP3 128 kbps/.test(real.mp3.text),
    `${pm.codec_name} ${pm.bit_rate} b/s; "${real.mp3.text}"`);
  check('MP3 size estimate within 3% of the real file', pct(real.mp3.estBytes, real.mp3.size) < 3 && Math.abs(real.mp3.estSecs - real.mp3.seconds) < 0.5,
    `estimated ${mb(real.mp3.estBytes)} for ${real.mp3.estSecs.toFixed(2)} s, got ${mb(real.mp3.size)} for ${real.mp3.seconds.toFixed(2)} s`);
  check('Render button at 24-bit makes a 24-bit WAV', pw.codec_name === 'pcm_s24le' && +pw.bits_per_sample === 24 && +pw.channels === 2 && /24-bit WAV/.test(real.wav.text),
    `${pw.codec_name}, ${pw.bits_per_sample}-bit, ${pw.channels} ch, ${pw.sample_rate} Hz; "${real.wav.text}"`);
  check('WAV size estimate within 1% of the real file', pct(real.wav.estBytes, real.wav.size) < 1,
    `estimated ${mb(real.wav.estBytes)}, got ${mb(real.wav.size)}`);

  // Every bitrate through both encoders, and 16 vs 24-bit WAV, from one 20 s render.
  const enc = await page.evaluate(async () => {
    const cs = window.ChopShop, S = cs.S;
    const { chs, sr } = await cs.renderOffline(() => {});
    const n = Math.min(chs[0].length, 20 * sr), cut = [chs[0].slice(0, n), chs[1].slice(0, n)];
    await cs.limitPeaks(cut, sr, 0.97);
    const out = { sr, wasm: {}, lame: {}, wav: {} };
    for (const k of [128, 192, 256, 320]) out.wasm[k] = await H.b64(await cs.encodeMp3(cut, sr, null, k));
    for (const k of [128, 320]) out.lame[k] = await H.b64(await cs.encodeMp3Lame(cut, sr, null, k));
    for (const b of [16, 24]) out.wav[b] = await H.b64(await cs.encodeWav(cut, sr, b));
    // the float source, for checking the WAV samples
    const f = new Float32Array(n * 2); for (let i = 0; i < n; i++) { f[2 * i] = cut[0][i]; f[2 * i + 1] = cut[1][i]; }
    out.src = await H.b64(new Blob([f.buffer]));
    return out;
  });
  const sizes = {};
  for (const [who, set] of [['WASM', enc.wasm], ['lamejs', enc.lame]]) {
    for (const [k, b] of Object.entries(set)) {
      const f = path.join(OUT, `export_options_${who}_${k}.mp3`);
      fs.writeFileSync(f, Buffer.from(b, 'base64'));
      const p = probe(f), s = p.streams[0], bytes = fs.statSync(f).size;
      sizes[who + k] = bytes;
      const want = 20 * k * 125;
      check(`${who} encoder at ${k} kbps`, s.codec_name === 'mp3' && +s.bit_rate === k * 1000 && Math.abs(+p.format.duration - 20) < 0.1 && pct(bytes, want) < 2,
        `${s.bit_rate} b/s, ${(+p.format.duration).toFixed(2)} s, ${mb(bytes)} (estimate ${mb(want)})`);
    }
  }
  check('Lower bitrate, smaller file: 128 kbps is 40% of 320', sizes.WASM128 < sizes.WASM192 && sizes.WASM192 < sizes.WASM256 && sizes.WASM256 < sizes.WASM320 && Math.abs(sizes.WASM128 / sizes.WASM320 - 0.4) < 0.01,
    `128: ${mb(sizes.WASM128)}, 192: ${mb(sizes.WASM192)}, 256: ${mb(sizes.WASM256)}, 320: ${mb(sizes.WASM320)}`);

  const src = new Float32Array(Uint8Array.from(Buffer.from(enc.src, 'base64')).buffer);
  for (const b of [16, 24]) {
    const f = path.join(OUT, `export_options_${b}bit.wav`);
    fs.writeFileSync(f, Buffer.from(enc.wav[b], 'base64'));
    const s = probe(f).streams[0], dec = decodeF32(f);
    // the encoder scales by 2^(b-1) - 1 and ffmpeg reads back dividing by 2^(b-1); undo that first
    const full = 2 ** (b - 1), scale = full / (full - 1);
    let err = 0, mx = 0;
    for (let i = 0; i < src.length; i++) { const d = dec[i] * scale - src[i]; err += d * d; if (Math.abs(d) > mx) mx = Math.abs(d); }
    const rmsDb = 20 * Math.log10(Math.sqrt(err / src.length));
    const lsb = 1 / (b === 24 ? 8388607 : 32767);
    // TPDF dither adds noise of about 1/sqrt(6) LSB rms, and no sample is more than 1.5 LSB away
    check(`${b}-bit WAV holds the render to within its dither`, s.codec_name === (b === 24 ? 'pcm_s24le' : 'pcm_s16le') && dec.length === src.length && mx <= 1.5 * lsb + 1e-9 && rmsDb < 20 * Math.log10(lsb) + 0.5,
      `${s.codec_name}, ${dec.length / 2} frames, error ${rmsDb.toFixed(1)} dBFS rms, worst ${(mx / lsb).toFixed(2)} LSB`);
  }
  await ctxE.close();

  check('No console errors', consoleErrors.length === 0, consoleErrors.slice(0, 6).join(' | '));
  await browser.close();
  console.log(failures ? `\n${failures} check(s) failed` : '\nall export-option checks passed');
  process.exit(failures ? 1 : 0);
})();
