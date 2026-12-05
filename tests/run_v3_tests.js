// Chop Shop v3 tests: two turntables and a microphone.
//   node tests/run_v3_tests.js http://localhost:8765/
// The mic tests feed a test tone into the mic chain (no microphone or permission needed); the
// browser's own microphone prompt and a real mic still need a check on a device.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const BASE = process.argv[2] || 'http://localhost:8765/';
const OUT = path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });
let failures = 0;
const check = (name, ok, detail) => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : '')); if (!ok) failures++; };

const HELP = `
window.H = {
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  // Click track on one stereo channel only (chan 0 = left, 1 = right, null = both).
  clicks(D, bpm, first, freq, chan) {
    const S = window.ChopShop.S, sr = S.ctx.sampleRate, b = S.ctx.createBuffer(2, Math.round(D * sr), sr), beats = [];
    for (let t = first; t < D - 0.05; t += 60 / bpm) beats.push(t);
    for (let c = 0; c < 2; c++) {
      if (chan != null && c !== chan) continue;
      const d = b.getChannelData(c);
      for (const t of beats) { const i0 = Math.round(t * sr); for (let j = 0; j < Math.round(0.012 * sr); j++) d[i0 + j] += 0.6 * Math.sin(2 * Math.PI * freq * j / sr) * Math.exp(-j / (0.003 * sr)); }
    }
    return { buf: b, beats: Float64Array.from(beats) };
  },
  sine(D, f, amp) {
    const S = window.ChopShop.S, sr = S.ctx.sampleRate, b = S.ctx.createBuffer(2, Math.round(D * sr), sr);
    for (let c = 0; c < 2; c++) { const d = b.getChannelData(c); for (let i = 0; i < d.length; i++) d[i] = amp * Math.sin(2 * Math.PI * f * i / sr); }
    return b;
  },
  async record(during, tailMs) {
    const S = window.ChopShop.S;
    S.fmt = 'wav'; S.result = null;
    document.getElementById('recBtn').click();
    await H.sleep(150);
    await during();
    await H.sleep(tailMs || 200);
    document.getElementById('recBtn').click();
    for (let i = 0; i < 150 && !S.result; i++) await H.sleep(100);
    if (!S.result) return null;
    const pcm = new Int16Array(await S.result.blob.arrayBuffer(), 44), n = pcm.length / 2, x = new Float32Array(n), y = new Float32Array(n);
    for (let i = 0; i < n; i++) { x[i] = pcm[2 * i] / 32768; y[i] = pcm[2 * i + 1] / 32768; }
    x.right = y;
    return x;
  },
  // broadband click onsets (s): first sample of each burst above 10% of the loudest peak
  clickOnsets(x, sr) {
    let mx = 0; for (let i = 0; i < x.length; i++) mx = Math.max(mx, Math.abs(x[i]));
    const thr = mx * 0.1, on = [];
    for (let i = 0; i < x.length; i++) if (Math.abs(x[i]) > thr && (!on.length || i / sr - on[on.length - 1] > 0.1)) on.push(i / sr);
    return on;
  },
  // onset times (s) of short tone bursts at a given frequency, 1 ms resolution
  onsets(x, sr, f) {
    const hop = Math.round(sr / 1000), win = Math.round(sr * 0.003), env = [];
    const w = 2 * Math.cos(2 * Math.PI * f / sr);
    for (let a = 0; a + win < x.length; a += hop) {
      let s1 = 0, s2 = 0;
      for (let i = 0; i < win; i++) { const s0 = x[a + i] + w * s1 - s2; s2 = s1; s1 = s0; }
      env.push(s1 * s1 + s2 * s2 - w * s1 * s2);
    }
    let mx = 0; for (const v of env) mx = Math.max(mx, v);
    const thr = mx * 0.08, on = [];
    for (let i = 1; i < env.length; i++) if (env[i] > thr && env[i - 1] <= thr && (!on.length || i / 1000 - on[on.length - 1] > 0.08)) on.push(i / 1000);
    return on;
  },
  peakHz(x, sr, lo, hi) {
    const N = Math.min(x.length, sr), off = Math.floor((x.length - N) / 2); let best = 0, bf = 0;
    const mag = (f) => { let re = 0, im = 0; for (let i = 0; i < N; i += 2) { const v = x[off + i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / N)), ph = 2 * Math.PI * f * i / sr; re += v * Math.cos(ph); im += v * Math.sin(ph); } return re * re + im * im; };
    for (let f = lo; f <= hi; f += 1) { const m = mag(f); if (m > best) { best = m; bf = f; } }
    for (let f = bf - 1; f <= bf + 1; f += 0.05) { const m = mag(f); if (m > best) { best = m; bf = f; } }
    return bf;
  },
  rms(x) { let s = 0; for (let i = 0; i < x.length; i++) s += x[i] * x[i]; return Math.sqrt(s / x.length); },
};`;

(async () => {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const errs = [];
  const page = await browser.newPage();
  page.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
  await page.goto(BASE + 'index.html');
  await page.waitForFunction(() => window.ChopShop && window.ChopShop.S.an && window.ChopShop.S.stretchReady, null, { timeout: 30000 });
  await page.evaluate(HELP);
  await page.evaluate(() => window.ChopShopLive.setMode('live'));

  // ---------------------------------------------------------------- crossfader curve
  const xf = await page.evaluate(() => { const g = window.ChopShopLive.xfGains; return { a0: g(0, 'smooth'), mid: g(0.5, 'smooth'), b1: g(1, 'smooth'), q: g(0.25, 'smooth'), cutMid: g(0.5, 'cut') }; });
  check('Crossfader: A only, both full in the middle, B only', xf.a0[0] === 1 && xf.a0[1] === 0 && xf.mid[0] === 1 && xf.mid[1] === 1 && xf.b1[0] === 0 && xf.b1[1] === 1 && xf.q[0] === 1 && xf.q[1] > 0.6 && xf.q[1] < 0.8,
    `A side at ¼: A ${xf.q[0].toFixed(2)}, B ${xf.q[1].toFixed(2)}`);

  // ---------------------------------------------------------------- two decks, audibly in sync
  const sync = await page.evaluate(async () => {
    const cs = window.ChopShop, S = cs.S, D = window.ChopShopDeckB;
    await S.ctx.resume();
    const A = H.clicks(40, 92, 0.25, 1800, 0), Bk = H.clicks(40, 100, 0.40, 3000, 1);   // A on the left, B on the right
    await cs.useBuffer(A.buf, 'clicks A', false);
    S.beats = A.beats; S.barPhase = 0; cs.buildGrid();
    cs.applyPreset('orig'); cs.setRate(0.7);
    await D.loadB(null, 'clicks B', { buffer: Bk.buf });
    D.B.beats = Bk.beats; D.B.bpm = 100; D.B.barPhase = 0; D.setMode('track'); D.B.sync = true;
    const errs = [], ev = [];
    const x = await H.record(async () => {
      await cs.play(2);
      await H.sleep(600);
      await D.playB();
      const t0 = S.ctx.currentTime;
      await H.sleep(5000);
      cs.setRate(0.76); ev.push('speed');
      await H.sleep(4000);
      S.chopSteps = 2; cs.chop(); ev.push('1-beat chop');
      await H.sleep(3500);
      S.chopSteps = 1; cs.chop(); ev.push('½-beat chop');
      await H.sleep(4500);
    });
    const rate = D.B.rate, k = D.B.k;
    cs.pause(); D.pauseB();
    const sr = S.ctx.sampleRate, oa = H.clickOnsets(x, sr), ob = H.clickOnsets(x.right, sr);
    const d = ob.map((t) => { let best = 1e9; for (const a of oa) if (Math.abs(a - t) < Math.abs(best)) best = t - a; return best * 1000; });
    return { d, nA: oa.length, nB: ob.length, rate, k, ev };
  });
  const abs = sync.d.map(Math.abs).sort((a, b) => a - b);
  const pct = (p) => abs[Math.min(abs.length - 1, Math.floor(abs.length * p))];
  const misses = abs.filter((v) => v > 15).length;
  if (process.env.SYNC_DEBUG) console.log('offsets (ms, in order):', sync.d.map((v) => v.toFixed(1)).join(' '));
  check('Deck B synced to Deck A: every B beat lands on an A beat (recorded output)', sync.nB > 15 && pct(0.5) < 2 && pct(0.9) < 4 && misses <= 2,
    `${sync.nB} B beats, |offset| median ${pct(0.5).toFixed(1)} ms, 90% ${pct(0.9).toFixed(1)} ms, ${misses} off by >15 ms (through a speed change, a 1-beat chop and a ½-beat chop)`);

  // ---------------------------------------------------------------- regression: Deck B position before its aligned start
  const pend = await page.evaluate(async () => {
    const cs = window.ChopShop, S = cs.S, D = window.ChopShopDeckB;
    cs.setRate(0.7); await cs.play(4); await H.sleep(400);
    D.pauseB(); D.B.pausePos = 3; D.B.sync = true; D.setMode('track');
    await D.playB();                                    // starts on A's next beat: not playing yet
    const v0 = D.B.voice, now = S.ctx.currentTime, pending = v0.tStart > now + 0.01;
    cs.setRate(0.72);                                   // a tempo change while it waits: entry is worked out again
    const v = D.B.voice, h = v.h, t1 = S.ctx.currentTime, stillPending = v.tStart > t1 + 0.01;
    const atStart = D.posB(v.tStart), expect = h.p0 + (v.tStart - h.t0) * h.r;
    const before = D.posB(t1), stale = D.B.hist.includes(v0.h) && v0 !== v;
    await H.sleep(2500);
    const err = Math.abs(D.B.lastErr);
    cs.pause(); D.pauseB(); cs.setRate(0.7);
    return { pending, stillPending, startOk: Math.abs(atStart - expect) < 1e-6, beforeOk: before < atStart, stale, err };
  });
  check('Deck B: position is right before its synced start, even through a tempo change (phase lock stays locked)',
    pend.pending && pend.stillPending && pend.startOk && pend.beforeOk && !pend.stale && pend.err < 0.01,
    `phase error after start ${(pend.err * 100).toFixed(2)}% of a beat` + (pend.stale ? ', cancelled entry left in history' : '') + (pend.startOk && pend.beforeOk ? '' : ', position before start is off'));

  // ---------------------------------------------------------------- samples: slices land on A's beat
  const smp = await page.evaluate(async () => {
    const cs = window.ChopShop, S = cs.S, D = window.ChopShopDeckB;
    cs.setRate(0.7);
    await cs.play(3);
    await H.sleep(500);
    D.setMode('samples'); D.B.slice = 1; D.B.quant = true;
    const offs = [];
    for (let k = 0; k < 4; k++) {
      const r = D.fireSlice(k);
      const rb = D.targetRate();
      const tBeat = r.t + 0.006 / rb;                 // the slice's beat (it starts 6 ms early)
      const pA = cs.posAt(tBeat), i = cs.beatIndexAtOrBefore(pA + 0.05);
      const near = Math.abs(S.beats[i] - pA) < Math.abs(S.beats[i + 1] - pA) ? S.beats[i] : S.beats[i + 1];
      offs.push((pA - near) / S.speed * 1000);
      await H.sleep(700);
    }
    const choked = D.B.slices.filter((v) => !v.dead).length;
    cs.pause(); D.setMode('track');
    return { offs, choked };
  });
  check('Sample pads: slices land on Deck A\'s beat', smp.offs.every((o) => Math.abs(o) < 2), smp.offs.map((o) => o.toFixed(2) + ' ms').join(', '));
  check('Sample pads choke each other (one slice at a time)', smp.choked <= 1, `${smp.choked} slice playing`);

  // ---------------------------------------------------------------- free speed, loop, copy mode
  const misc = await page.evaluate(async () => {
    const cs = window.ChopShop, S = cs.S, D = window.ChopShopDeckB, L = window.ChopShopLive;
    D.B.sync = false; D.B.speed = 1.2;
    await D.playB(); await H.sleep(300);
    const freeRate = D.B.rate;
    D.pauseB();
    D.B.loop = true; D.B.sync = false; D.B.speed = 1;
    const [a, b] = (function () { const bt = D.B.beats; return [Math.max(0, bt[0] - 0.006), Math.min(D.B.buffer.duration, bt[Math.floor((bt.length - 1) / 4) * 4] - 0.006)]; })();
    D.seekB(b - 0.8); await D.playB(); await H.sleep(1500);
    const looped = D.audibleB(); D.pauseB(); D.B.loop = false;
    D.setMode('copy');
    const copySrc = L.P.bSource, bGain = L.fx().bCopy.gain.value;
    D.setMode('track');
    await H.sleep(100);
    return { freeRate, looped, a, b, copySrc, bGain, deckGain: L.fx().bDeck.gain.value };
  });
  check('Deck B free speed (sync off)', Math.abs(misc.freeRate - 1.2) < 1e-6, `rate ${misc.freeRate}`);
  check('Deck B loop wraps back to the loop start', misc.looped >= misc.a && misc.looped < misc.a + 1.5, `at ${misc.looped.toFixed(2)} s, loop ${misc.a.toFixed(2)}–${misc.b.toFixed(2)} s`);
  check('Copy-of-A mode routes copy B to the crossfader, Track mode routes Deck B', misc.copySrc === 'copy' && misc.deckGain > 0.99, '');

  // ---------------------------------------------------------------- mic chain (test tone in place of a microphone)
  const mic = await page.evaluate(async () => {
    const cs = window.ChopShop, S = cs.S, Mi = window.ChopShopMic, L = window.ChopShopLive, out = {};
    const osc = S.ctx.createOscillator(); osc.frequency.value = 440;
    const og = S.ctx.createGain(); og.gain.value = 0.3; osc.connect(og); osc.start();
    Mi.M.level = 70; Mi.M.screw = 0; Mi.useSource(og);
    await H.sleep(300);
    let x = await H.record(async () => { await H.sleep(1500); });
    out.hz = H.peakHz(x, S.ctx.sampleRate, 200, 900);
    out.levelDb = 20 * Math.log10(H.rms(x.subarray(Math.floor(x.length * 0.3), Math.floor(x.length * 0.8))) / (0.3 / Math.SQRT2));
    Mi.M.screw = -4; Mi.applyScrew(); Mi.render();
    await H.sleep(700);
    x = await H.record(async () => { await H.sleep(1500); });
    out.screwHz = H.peakHz(x, S.ctx.sampleRate, 200, 900);
    Mi.M.screw = 0; Mi.applyScrew();
    // talk-over ducking: music on Deck A, mic hot, the music dips; mic quiet, it comes back
    await cs.useBuffer(H.sine(20, 220, 0.45), 'music', false);
    cs.applyPreset('orig');
    await cs.play(1);
    Mi.M.duck = true;
    og.gain.value = 0; await H.sleep(1500);
    out.duckIdle = L.fx().duck.gain.value;
    og.gain.value = 0.3; await H.sleep(500);
    out.duckTalk = L.fx().duck.gain.value;
    og.gain.value = 0; await H.sleep(1600);
    out.duckBack = L.fx().duck.gain.value;
    Mi.M.echo = true; Mi.applyFx(); await H.sleep(150);
    out.echoSend = L.fx().micEcho.gain.value;
    Mi.M.echo = false; Mi.applyFx();
    cs.pause();
    // leaving Live turns the mic off and stops Deck B
    await window.ChopShopDeckB.playB(); await H.sleep(200);
    L.setMode('easy'); await H.sleep(100);
    out.micOffInEasy = !Mi.M.on; out.deckBStopped = !window.ChopShopDeckB.B.playing;
    L.setMode('live');
    return out;
  });
  check('Mic: test tone reaches the output at the set level', Math.abs(mic.hz - 440) < 1 && Math.abs(mic.levelDb + 0.2 + 0.28) < 1.5, `${mic.hz.toFixed(1)} Hz, ${mic.levelDb.toFixed(1)} dB`);
  check('Mic: screwed voice pitches it down 4 semitones', Math.abs(1200 * Math.log2(mic.screwHz / (440 * Math.pow(2, -4 / 12)))) < 8, `${mic.screwHz.toFixed(1)} Hz (want ${(440 * Math.pow(2, -4 / 12)).toFixed(1)})`);
  check('Mic: talk-over ducking dips the music and brings it back', mic.duckIdle > 0.95 && mic.duckTalk < 0.45 && mic.duckBack > 0.9, `music gain ${mic.duckIdle.toFixed(2)} → ${mic.duckTalk.toFixed(2)} while talking → ${mic.duckBack.toFixed(2)}`);
  check('Mic: echo send', mic.echoSend > 0.5, `send ${mic.echoSend.toFixed(2)}`);
  check('Switching to Easy turns the mic off and stops Deck B', mic.micOffInEasy && mic.deckBStopped, '');

  check('No page errors', errs.length === 0, errs.slice(0, 5).join(' | '));
  await browser.close();
  console.log(failures ? `\n${failures} check(s) failed` : '\nall v3 checks passed');
  process.exit(failures ? 1 : 0);
})();
