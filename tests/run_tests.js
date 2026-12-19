// Chop Shop browser test suite. Serve the repo root over http, then:
//   node tests/run_tests.js http://localhost:8765/
// Requires tests/assets (python3 tests/make_test_song.py, or npm test makes them) and Playwright.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const BASE = process.argv[2] || 'http://localhost:8765/';
const OUT = path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });
const truth = JSON.parse(fs.readFileSync(path.join(__dirname, 'assets', 'truth.json'), 'utf8'));
let failures = 0;
const check = (name, ok, detail) => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : '')); if (!ok) failures++; };

const HELPERS = `
window.T = {
  async load(name) {
    const ab = await (await fetch('tests/assets/' + name)).arrayBuffer();
    const cs = window.__chopshop; cs.S.an = null;
    await cs.loadArrayBuffer(ab, name);
    return cs.S.an ? { ok: true, bpm: cs.S.bpm, dur: cs.S.buffer.duration, barPhase: cs.S.barPhase } : { ok: false, status: document.getElementById('status').textContent };
  },
  peakHz(x, sr, t0, lo, hi) {
    const N = sr, off = Math.floor(t0 * sr); let best = 0, bf = 0;
    const mag = (f) => { let re = 0, im = 0; for (let i = 0; i < N; i += 2) { const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N), v = x[off + i] * w, ph = 2 * Math.PI * f * i / sr; re += v * Math.cos(ph); im += v * Math.sin(ph); } return re * re + im * im; };
    for (let f = lo; f <= hi; f += 1) { const m = mag(f); if (m > best) { best = m; bf = f; } }
    for (let f = bf - 1; f <= bf + 1; f += 0.05) { const m = mag(f); if (m > best) { best = m; bf = f; } }
    return bf;
  },
  config(o) {
    const cs = window.__chopshop, S = cs.S;
    S.pitch = o.pitch || 0; S.octave = o.octave || 0; S.keyLock = !!o.keyLock;
    S.autochop = !!o.autochop; S.intensity = o.intensity ?? 0.5; S.style = o.style || 'screw';
    if (o.seed != null) S.seed = o.seed;
    cs.setRate(o.speed ?? 1); cs.applyShift();
  },
  async render(o) {
    T.config(o);
    const t0 = performance.now();
    const r = await window.__chopshop.renderOffline(() => {});
    return { r, ms: performance.now() - t0 };
  },
  b64(u8) { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); },
};`;

(async () => {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const page = await browser.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
  await page.goto(BASE + 'index.html');
  await page.waitForFunction(() => window.__chopshop && window.__chopshop.S.an && window.__chopshop.S.stretchReady, null, { timeout: 30000 });
  await page.evaluate(HELPERS);

  // ---------------------------------------------------------------- demo grid
  const demo = await page.evaluate(() => { const S = window.__chopshop.S; return { bpm: S.bpm, barPhase: S.barPhase, b0: S.beats[0], b1: S.beats[1] }; });
  check('demo beat: tempo 90 BPM', Math.abs(demo.bpm - 90) < 0.2, demo.bpm.toFixed(2));
  check('demo beat: first beat at 0 s and bar line on beat 1', Math.abs(demo.b0) < 0.02 && demo.barPhase === 0, JSON.stringify(demo));

  // ---------------------------------------------------------------- formats
  for (const f of ['test_song.wav', 'test_song.mp3', 'test_song.flac', 'test_song.ogg', 'test_song.m4a', 'test_song.mp4']) {
    const r = await page.evaluate((n) => T.load(n), f);
    if (!r.ok) { console.log('INFO ' + f + ' did not decode in this Chromium build: ' + r.status); continue; }
    check('decode + tempo ' + f, Math.abs(r.bpm - truth.bpm) < 0.15, `bpm ${r.bpm.toFixed(3)} (truth ${truth.bpm}), ${r.dur.toFixed(1)} s`);
  }

  // ---------------------------------------------------------------- beat accuracy (wav)
  await page.evaluate(() => T.load('test_song.wav'));
  const grid = await page.evaluate(() => { const S = window.__chopshop.S; return { beats: Array.from(S.beats), barPhase: S.barPhase }; });
  {
    let err = 0, worst = 0;
    for (const t of truth.beats) { let b = 1e9; for (const x of grid.beats) b = Math.min(b, Math.abs(x - t)); err += b; worst = Math.max(worst, b); }
    check('beat grid within 10 ms of every true beat', worst < 0.010, `mean ${(1000 * err / truth.beats.length).toFixed(1)} ms, worst ${(1000 * worst).toFixed(1)} ms`);
    const db = grid.beats.filter((_, i) => (((i - grid.barPhase) % 4) + 4) % 4 === 0);
    const hits = truth.downbeats.filter((t) => db.some((x) => Math.abs(x - t) < 0.02)).length;
    check('bar lines on the true downbeats', hits === truth.downbeats.length, `${hits}/${truth.downbeats.length}`);
  }

  // ---------------------------------------------------------------- pitch accuracy
  await page.evaluate(() => T.load('tone440.wav'));
  const pcases = [
    { name: 'vinyl 70% (turntable drop)', o: { speed: 0.7 }, hz: 440 * 0.7, len: 1 / 0.7 },
    { name: 'key lock 70%', o: { speed: 0.7, keyLock: true }, hz: 440, len: 1 / 0.7 },
    { name: 'pitch -3 st at 100%', o: { speed: 1, pitch: -3 }, hz: 440 * Math.pow(2, -3 / 12), len: 1 },
    { name: 'vinyl 70% + 2 st, octave -1', o: { speed: 0.7, pitch: 2, octave: -1 }, hz: 440 * 0.7 * Math.pow(2, -10 / 12), len: 1 / 0.7 },
    { name: 'key lock 60% + octave +1', o: { speed: 0.6, keyLock: true, octave: 1 }, hz: 880, len: 1 / 0.6 },
  ];
  for (const c of pcases) {
    const res = await page.evaluate(async (c) => {
      const { r, ms } = await T.render(c.o);
      const x = r.chs[0], sr = r.sr, D = window.__chopshop.S.buffer.duration;
      return { hz: T.peakHz(x, sr, (x.length / sr) * 0.5, 100, 1200), lenRatio: x.length / sr / D, ms };
    }, c);
    const cents = 1200 * Math.log2(res.hz / c.hz);
    check('pitch: ' + c.name, Math.abs(cents) < 5 && Math.abs(res.lenRatio - c.len) < 0.01, `${res.hz.toFixed(2)} Hz vs ${c.hz.toFixed(2)} (${cents.toFixed(1)} cents), length x${res.lenRatio.toFixed(3)}, ${res.ms.toFixed(0)} ms`);
  }

  // ---------------------------------------------------------------- click + level test at chop splices
  // Clicks: two detuned sines (any discontinuity shows up as a 2nd-difference spike).
  // Level: a single sine, measured in windows exactly one period long, so only the splice
  // itself can move the RMS.
  for (const kind of ['two sines', 'one sine']) {
    const click = await page.evaluate(async (kind) => {
      const cs = window.__chopshop, S = cs.S, sr = S.ctx.sampleRate, D = 30;
      const buf = S.ctx.createBuffer(2, sr * D, sr);
      for (let c = 0; c < 2; c++) { const d = buf.getChannelData(c); for (let i = 0; i < d.length; i++) d[i] = kind === 'one sine' ? 0.5 * Math.sin(2 * Math.PI * 440 * i / sr) : 0.3 * Math.sin(2 * Math.PI * 440 * i / sr) + 0.3 * Math.sin(2 * Math.PI * 659.25 * i / sr + c); }
      await cs.useBuffer(buf, kind, false);
      S.beats = Float64Array.from({ length: D * 2 }, (_, i) => i * 0.5); S.barPhase = 0; cs.buildGrid();
      const ref = (await T.render({ speed: 0.7 })).r;
      const { r } = await T.render({ speed: 0.7, autochop: true, intensity: 1, style: 'screw', seed: 42 });
      const d2max = (x, a, b) => { let m = 0; for (let i = Math.max(1, a); i < Math.min(x.length - 1, b); i++) { const v = Math.abs(x[i + 1] - 2 * x[i] + x[i - 1]); if (v > m) m = v; } return m; };
      const base = d2max(ref.chs[0], sr, ref.chs[0].length - sr);
      const x = r.chs[0], P = Math.round(sr / (440 * 0.7));
      const rms = (a) => { let s = 0; for (let i = a; i < a + P; i++) s += x[i] * x[i]; return Math.sqrt(s / P); };
      const rmsRef = rms(sr);
      let t = 0, worst = 0, rmsMin = 9, rmsMax = 0;
      for (let i = 0; i < r.segs.length - 1; i++) {
        t += (r.segs[i][1] - r.segs[i][0]) / 0.7;
        const c = Math.round(t * sr);
        worst = Math.max(worst, d2max(x, c - Math.round(0.02 * sr), c + Math.round(0.005 * sr)));
        for (let a = c - Math.round(0.016 * sr); a < c + Math.round(0.004 * sr); a += 8) { const v = rms(a) / rmsRef; rmsMin = Math.min(rmsMin, v); rmsMax = Math.max(rmsMax, v); }
      }
      return { splices: r.segs.length - 1, ratio: worst / base, rmsMin, rmsMax };
    }, kind);
    if (kind === 'two sines') check('chop splices are click-free (2nd-difference peak vs clean resample)', click.splices >= 5 && click.ratio < 1.5, `${click.splices} splices, worst ratio ${click.ratio.toFixed(2)}x`);
    else check('steady level through splices (single sine, one-period RMS)', click.splices >= 5 && click.rmsMin > 0.85 && click.rmsMax < 1.15, `${click.splices} splices, rms ${click.rmsMin.toFixed(3)}..${click.rmsMax.toFixed(3)} of steady state`);
  }

  // ---------------------------------------------------------------- chop plans land on the beat
  await page.evaluate(() => T.load('test_song.wav'));
  for (const preset of ['screw', 'watts']) {
    const plan = await page.evaluate(async (preset) => {
      const cs = window.__chopshop, S = cs.S;
      cs.applyPreset(preset); S.seed = 7;
      const segs = cs.simulatePlan();
      const cuts = [], targets = [];
      for (let i = 0; i < segs.length - 1; i++) { cuts.push(segs[i][1]); targets.push(segs[i + 1][0]); }
      return { cuts, targets, bpm: S.bpm, n: segs.length - 1, backs: cuts.map((c, i) => (c - targets[i]) * S.bpm / 60) };
    }, preset);
    const half = 60 / truth.bpm / 2;
    const offGrid = (t) => { const k = Math.round((t + 0.006 - truth.offset) / half); return Math.abs(truth.offset + k * half - (t + 0.006)); };
    const worst = Math.max(...plan.cuts.map(offGrid), ...plan.targets.map(offGrid));
    const backs = plan.backs.map((b) => Math.round(b * 2) / 2);
    const hist = {}; for (const b of backs) hist[b] = (hist[b] || 0) + 1;
    check(`autochop "${preset}": every cut and target on the beat grid`, plan.n > 3 && worst < 0.010, `${plan.n} chops over ${truth.duration.toFixed(0)} s, worst ${(1000 * worst).toFixed(1)} ms off, repeat lengths (beats): ${JSON.stringify(hist)}`);
  }

  // ---------------------------------------------------------------- export encoders
  const exp = await page.evaluate(async () => {
    const cs = window.__chopshop;
    cs.applyPreset('screw'); cs.S.seed = 7;
    const { r, ms } = await T.render({ speed: 0.7, autochop: true, intensity: 0.55, style: 'screw', seed: 7 });
    const t1 = performance.now(); const mp3 = await cs.encodeMp3(r.chs, r.sr); const mp3ms = performance.now() - t1;
    const wav = await cs.encodeWav(r.chs, r.sr);
    const zip = await cs.makeZip('test - Chopped and Screwed.mp3', mp3);
    const u = async (b) => T.b64(new Uint8Array(await b.arrayBuffer()));
    return { renderMs: ms, mp3ms, seconds: r.chs[0].length / r.sr, mp3: await u(mp3), wav: await u(wav), zip: await u(zip) };
  });
  for (const k of ['mp3', 'wav', 'zip']) fs.writeFileSync(path.join(OUT, 'render.' + k), Buffer.from(exp[k], 'base64'));
  const probe = (f) => parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString());
  const mp3d = probe(path.join(OUT, 'render.mp3')), wavd = probe(path.join(OUT, 'render.wav'));
  check('render: Screw preset, mp3 + wav decode with the right length', Math.abs(wavd - exp.seconds) < 0.05 && Math.abs(mp3d - exp.seconds) < 0.1,
    `${exp.seconds.toFixed(1)} s (source ${truth.duration.toFixed(1)} s), render ${exp.renderMs.toFixed(0)} ms, mp3 encode ${exp.mp3ms.toFixed(0)} ms`);
  const py = require('./python').python() || ['python3'];
  const zipOk = execFileSync(py[0], [...py.slice(1), '-c', 'import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); print(z.testzip() is None, z.namelist()[0], z.getinfo(z.namelist()[0]).file_size)', path.join(OUT, 'render.zip')]).toString().trim();
  check('zip wrapper is a valid archive', zipOk.startsWith('True'), zipOk);
  // Loudness / clipping of the rendered wav
  const stats = execFileSync('ffmpeg', ['-v', 'info', '-i', path.join(OUT, 'render.wav'), '-af', 'astats=metadata=0:reset=0', '-f', 'null', '-'], { stdio: ['ignore', 'pipe', 'pipe'] });
  void stats;

  // ---------------------------------------------------------------- live engine, real time
  const live = await page.evaluate(async () => {
    const cs = window.__chopshop, S = cs.S, E = cs.E;
    await S.ctx.resume();
    cs.applyPreset('watts'); S.seed = 3; S.intensity = 1; S.loopBars = 1;
    E.late = 0; E.jumps = 0;
    const t0 = S.ctx.currentTime;
    await cs.play(22);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const p0 = cs.audiblePos();
    await sleep(1500); cs.chop();
    await sleep(1500); cs.setRate(0.65);
    await sleep(1000); cs.setPitch(-2);
    await sleep(1500); cs.setPitch(0);
    await sleep(1000); cs.toggleLoop();
    await sleep(6500);
    const res = { ctxAdvanced: S.ctx.currentTime - t0, late: E.late, jumps: E.jumps, events: E.events.map((e) => e.kind), playing: S.playing, posMoved: cs.audiblePos() - p0 };
    cs.pause();
    return res;
  });
  check('live: scheduler never missed a beat boundary', live.late === 0 && live.ctxAdvanced > 11, `ctx ran ${live.ctxAdvanced.toFixed(1)} s, late=${live.late}`);
  check('live: chops, autochops and loop fired', live.jumps >= 3 && live.events.includes('chop') && live.events.includes('auto') && live.events.includes('loop'), `${live.jumps} jumps: ${live.events.join(',')}`);

  // ---------------------------------------------------------------- live recording
  const rec = await page.evaluate(async () => {
    const cs = window.__chopshop, S = cs.S;
    cs.applyPreset('watts'); S.fmt = 'wav';
    document.getElementById('recBtn').click();
    await new Promise((r) => setTimeout(r, 300));
    await new Promise((r) => setTimeout(r, 4000));
    cs.chop();
    await new Promise((r) => setTimeout(r, 2000));
    document.getElementById('recBtn').click();
    for (let i = 0; i < 100 && !S.result; i++) await new Promise((r) => setTimeout(r, 100));
    cs.pause();
    if (!S.result) return { ok: false, status: document.getElementById('status').textContent };
    return { ok: true, seconds: S.result.seconds, name: S.result.name, wav: T.b64(new Uint8Array(await S.result.blob.arrayBuffer())) };
  });
  if (rec.ok) {
    fs.writeFileSync(path.join(OUT, 'live.wav'), Buffer.from(rec.wav, 'base64'));
    check('live recording exports', rec.seconds > 4 && probe(path.join(OUT, 'live.wav')) > 4, `${rec.seconds.toFixed(1)} s, "${rec.name}"`);
  } else check('live recording exports', false, rec.status);

  // ---------------------------------------------------------------- live glitch hunt on a pure sine
  const glitch = await page.evaluate(async () => {
    const cs = window.__chopshop, S = cs.S, E = cs.E, sr = S.ctx.sampleRate, D = 40;
    const buf = S.ctx.createBuffer(2, sr * D, sr);
    for (let c = 0; c < 2; c++) { const d = buf.getChannelData(c); for (let i = 0; i < d.length; i++) d[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / sr); }
    await cs.useBuffer(buf, 'sine', false);
    S.beats = Float64Array.from({ length: D * 2 }, (_, i) => i * 0.5); S.barPhase = 0; cs.buildGrid();
    cs.applyPreset('orig'); cs.setRate(0.7); S.fmt = 'wav'; S.loopBars = 1;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const marks = [];
    const mark = (what) => marks.push([what, S.ctx.currentTime]);
    document.getElementById('recBtn').click();
    await sleep(1500); mark('chop'); cs.chop();
    await sleep(1200); mark('chop'); cs.chop();
    await sleep(1000); mark('speed 0.6'); cs.setRate(0.6);
    await sleep(1000); mark('pitch -2'); cs.setPitch(-2);
    await sleep(1500); mark('chop (wet)'); cs.chop();
    await sleep(1200); mark('pitch 0'); cs.setPitch(0);
    await sleep(1000); mark('key lock'); cs.setKeyLock(true);
    await sleep(1200); mark('key lock off'); cs.setKeyLock(false);
    await sleep(800); mark('loop'); cs.toggleLoop();
    await sleep(2500); mark('seek'); cs.seek(5);
    await sleep(1200);
    document.getElementById('recBtn').click();
    for (let i = 0; i < 100 && !S.result; i++) await sleep(100);
    cs.pause();
    const blob = S.result && S.result.blob;
    if (!blob) return { ok: false };
    const ab = await blob.arrayBuffer();
    const pcm = new Int16Array(ab, 44);
    const n = pcm.length / 2, x = new Float32Array(n);
    for (let i = 0; i < n; i++) x[i] = pcm[2 * i] / 32768;
    // Roughness per 50 ms window: peak 2nd difference over the ideal value for a clean sine
    // at the window's own frequency and level (a true click reads > 20x).
    const win = Math.round(0.05 * sr), rs = [];
    let worst = 0, worstAt = 0;
    for (let a = 0; a + win < n; a += win) {
      let zc = 0, ss = 0, m = 0;
      for (let i = a + 1; i < a + win; i++) { if ((x[i] < 0) !== (x[i - 1] < 0)) zc++; ss += x[i] * x[i]; if (i < n - 1) { const v = Math.abs(x[i + 1] - 2 * x[i] + x[i - 1]); if (v > m) m = v; } }
      const f = zc / 2 / 0.05, A = Math.SQRT2 * Math.sqrt(ss / win);
      const r = m / (A * Math.pow(2 * Math.PI * Math.max(f, 1) / sr, 2));
      rs.push(r);
      if (r > worst) { worst = r; worstAt = a / sr; }
    }
    rs.sort((p, q) => p - q);
    const median = rs[rs.length >> 1];
    return { ok: true, seconds: n / sr, worst, worstAt, median, jumps: E.jumps, late: E.late, marks: marks.map((m) => m[0] + '@' + m[1].toFixed(3)), wav: T.b64(new Uint8Array(ab)), recT0: S.__recT0 };
  });
  if (glitch.ok) { fs.writeFileSync(path.join(OUT, 'glitch.wav'), Buffer.from(glitch.wav, 'base64')); console.log('INFO marks ' + glitch.marks.join(' ')); }
  check('live glitch hunt (chops, speed, pitch in/out, key lock, loop, seek on a sine)', glitch.ok && glitch.worst < 6 && glitch.median < 1.6 && glitch.late === 0,
    glitch.ok ? `${glitch.seconds.toFixed(1)} s recorded, roughness median ${glitch.median.toFixed(2)}x, worst ${glitch.worst.toFixed(2)}x at ${glitch.worstAt.toFixed(2)} s (a click reads >20x), ${glitch.jumps} jumps` : 'no recording');

  check('no page errors', errs.length === 0, errs.slice(0, 5).join(' | '));
  await browser.close();
  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
})();
