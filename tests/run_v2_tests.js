// Chop Shop v2 tests: Live mode effects and pads, the Songs library, and the visualizer under
// phone emulation with a throttled CPU. Serve the folder that contains chop-shop/, then:
//   node chop-shop/tests/run_v2_tests.js http://localhost:8765/chop-shop/
const { chromium, devices } = require('playwright');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const BASE = process.argv[2] || 'http://localhost:8765/chop-shop/';
const OUT = path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });
let failures = 0;
const check = (name, ok, detail) => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : '')); if (!ok) failures++; };
const ready = (page) => page.waitForFunction(() => window.ChopShop && window.ChopShop.S.an && window.ChopShop.S.stretchReady, null, { timeout: 30000 });

const HELP = `
window.H = {
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  // Render a test signal through a Live effect chain offline. fill(i, sr) gives the input sample.
  async fx(params, seconds, fill) {
    const sr = 44100, n = Math.round(seconds * sr);
    const oc = new OfflineAudioContext(2, n, sr);
    const b = oc.createBuffer(2, n, sr);
    for (let c = 0; c < 2; c++) { const d = b.getChannelData(c); for (let i = 0; i < n; i++) d[i] = fill(i, sr, c); }
    const src = oc.createBufferSource(); src.buffer = b;
    const chain = window.ChopShopLive.buildFx(oc, false);
    chain.apply(Object.assign({}, window.ChopShopLive.DEFAULTS, params), true, true);
    src.connect(chain.input); chain.output.connect(oc.destination); src.start(0);
    const out = await oc.startRendering();
    return { x: b.getChannelData(0), y: out.getChannelData(0), sr };
  },
  noise(seed) { let s = seed || 1; return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x3fffffff - 1; }; },
  // band energy (dB) via FFT over the middle of the signal
  bandDb(y, sr, lo, hi) {
    const N = 32768, a = Math.floor((y.length - N) / 2);
    const re = new Float64Array(N), im = new Float64Array(N);
    for (let i = 0; i < N; i++) re[i] = y[a + i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));
    for (let i = 1, j = 0; i < N; i++) { let bit = N >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { const t = re[i]; re[i] = re[j]; re[j] = t; } }
    for (let len = 2; len <= N; len <<= 1) { const ang = -2 * Math.PI / len; for (let i = 0; i < N; i += len) for (let k = 0; k < len / 2; k++) { const c = Math.cos(ang * k), s = Math.sin(ang * k), p = i + k, q = p + len / 2; const tr = re[q] * c - im[q] * s, ti = re[q] * s + im[q] * c; re[q] = re[p] - tr; im[q] = im[p] - ti; re[p] += tr; im[p] += ti; } }
    let e = 0; for (let k = Math.max(1, Math.round(lo * N / sr)); k <= Math.min(N / 2 - 1, Math.round(hi * N / sr)); k++) e += re[k] * re[k] + im[k] * im[k];
    return 10 * Math.log10(e + 1e-20);
  },
  // Exact (sample-by-sample) cross-correlation peak between lagLo and lagHi samples.
  xcorrLag(x, y, lagLo, lagHi) {
    let best = -1e30, bl = lagLo; const n = Math.min(x.length, y.length) - lagHi - 1;
    for (let l = lagLo; l <= lagHi; l++) { let s = 0; for (let i = 0; i < n; i++) s += x[i] * y[i + l]; if (s > best) { best = s; bl = l; } }
    return bl;
  },
  b64(u8) { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); },
  async useTone(kind, D, bpm) {
    const cs = window.ChopShop, S = cs.S, sr = S.ctx.sampleRate;
    const buf = S.ctx.createBuffer(2, Math.round(sr * D), sr);
    for (let c = 0; c < 2; c++) {
      const d = buf.getChannelData(c);
      let ph = 0;
      for (let i = 0; i < d.length; i++) {
        const t = i / sr, f = kind === 'sweep' ? 200 + 600 * t / D : 440;
        ph += 2 * Math.PI * f / sr; d[i] = 0.45 * Math.sin(ph);
      }
    }
    await cs.useBuffer(buf, kind, false);
    const beat = 60 / bpm;
    S.beats = Float64Array.from({ length: Math.floor(D / beat) }, (_, i) => i * beat); S.barPhase = 0; cs.buildGrid();
    cs.applyPreset('orig');
  },
  async record(ms, during) {
    const cs = window.ChopShop, S = cs.S;
    S.fmt = 'wav'; S.result = null;
    document.getElementById('recBtn').click();
    await H.sleep(150);
    await during();
    await H.sleep(ms);
    document.getElementById('recBtn').click();
    for (let i = 0; i < 100 && !S.result; i++) await H.sleep(100);
    if (!S.result) return null;
    const pcm = new Int16Array(await S.result.blob.arrayBuffer(), 44), n = pcm.length / 2, x = new Float32Array(n);
    for (let i = 0; i < n; i++) x[i] = pcm[2 * i] / 32768;
    return x;
  },
  // Peak 2nd difference per 50 ms window over the ideal for a clean sine at that window's frequency.
  roughness(x, sr) {
    const win = Math.round(0.05 * sr), rs = [];
    for (let a = 0; a + win < x.length; a += win) {
      let zc = 0, ss = 0, m = 0;
      for (let i = a + 1; i < a + win; i++) { if ((x[i] < 0) !== (x[i - 1] < 0)) zc++; ss += x[i] * x[i]; if (i < x.length - 1) { const v = Math.abs(x[i + 1] - 2 * x[i] + x[i - 1]); if (v > m) m = v; } }
      const f = zc / 2 / 0.05, A = Math.SQRT2 * Math.sqrt(ss / win);
      if (A > 0.02) rs.push(m / (A * Math.pow(2 * Math.PI * Math.max(f, 1) / sr, 2)));
    }
    const sorted = rs.slice().sort((p, q) => p - q);
    return { median: sorted[sorted.length >> 1], worst: sorted[sorted.length - 1] };
  },
};`;

(async () => {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const errs = [];
  const watch = (p, tag) => { p.on('pageerror', (e) => errs.push(tag + ' pageerror: ' + e.message)); p.on('console', (m) => { if (m.type() === 'error') errs.push(tag + ' ' + m.text()); }); };

  // ================================================================ Live effects (offline, measured)
  const ctxA = await browser.newContext();
  const page = await ctxA.newPage();
  watch(page, 'fx');
  await page.goto(BASE + 'index.html');
  await ready(page);
  await page.evaluate(HELP);

  const fxr = await page.evaluate(async () => {
    const r = {};
    const nz = H.noise(3);
    const wn = (seed) => { const g = H.noise(seed); return () => 0.3 * g(); };
    // transparency at rest
    { const { x, y } = await H.fx({}, 2, (i, sr) => 0.4 * Math.sin(2 * Math.PI * 330 * i / sr) + 0.1 * nz()); let m = 0; for (let i = 0; i < x.length; i++) m = Math.max(m, Math.abs(x[i] - y[i])); r.restDiff = m; }
    const flat = await H.fx({}, 2, wn(5));
    const lows = await H.fx({ low: -100 }, 2, wn(5));
    r.lowKill = H.bandDb(flat.y, 44100, 30, 120) - H.bandDb(lows.y, 44100, 30, 120);
    r.lowKillHighs = Math.abs(H.bandDb(flat.y, 44100, 3000, 8000) - H.bandDb(lows.y, 44100, 3000, 8000));
    const lp = await H.fx({ filter: -80 }, 2, wn(5));
    r.lpCut = H.bandDb(flat.y, 44100, 6000, 12000) - H.bandDb(lp.y, 44100, 6000, 12000);
    const hp = await H.fx({ filter: 80 }, 2, wn(5));
    r.hpCut = H.bandDb(flat.y, 44100, 30, 150) - H.bandDb(hp.y, 44100, 30, 150);
    // echo: impulse at 0.1 s, half-beat echo at the demo tempo (90 BPM, 100% speed)
    const S = window.ChopShop.S;
    const beat = 60 / (S.bpm * S.speed);
    const ech = await H.fx({ echoOn: true, echoTime: 0.5, echoFb: 50, echoMix: 80 }, 2.5, (i, sr) => (i === Math.round(0.1 * sr) ? 1 : 0));
    let pk = 0, pkAt = 0; for (let i = Math.round(0.1 * 44100) + 200; i < ech.y.length; i++) if (Math.abs(ech.y[i]) > pk) { pk = Math.abs(ech.y[i]); pkAt = i; }
    r.echoLagMs = (pkAt / 44100 - 0.1) * 1000; r.echoWantMs = beat * 0.5 * 1000;
    // reverb tail
    const rv = await H.fx({ revOn: true, revSize: 2.5, revMix: 60 }, 3, (i, sr) => (i === Math.round(0.1 * 44100) ? 1 : 0));
    let e1 = 0; for (let i = Math.round(0.6 * 44100); i < Math.round(1.6 * 44100); i++) e1 += rv.y[i] * rv.y[i];
    r.revTailDb = 10 * Math.log10(e1 + 1e-20);
    // tape wobble: 440 Hz in, instantaneous frequency should wander
    const tp = await H.fx({ tapeOn: true, wow: 100, warmth: 40, hiss: 0 }, 5, (i, sr) => 0.4 * Math.sin(2 * Math.PI * 440 * i / sr));
    const zc = []; for (let i = 44100; i < tp.y.length - 1; i++) if (tp.y[i] <= 0 && tp.y[i + 1] > 0) zc.push(i + tp.y[i] / (tp.y[i] - tp.y[i + 1]));
    const fs = []; for (let i = 20; i < zc.length; i += 20) fs.push(20 * 44100 / (zc[i] - zc[i - 20]));
    const mean = fs.reduce((a, b) => a + b, 0) / fs.length;
    r.tapeDevPct = 100 * Math.max(...fs.map((f) => Math.abs(f - mean))) / mean;
    const hissOnly = await H.fx({ tapeOn: true, wow: 0, warmth: 0, hiss: 100 }, 2, () => 0);
    r.hissDb = H.bandDb(hissOnly.y, 44100, 1500, 6000);
    // crossfader full B = the input one beat later
    const xb = await H.fx({ xfade: 1, lag: 1, bSource: 'copy' }, 3, wn(9));
    r.xbLagMs = H.xcorrLag(xb.x, xb.y, Math.round((beat - 0.05) * 44100), Math.round((beat + 0.05) * 44100)) / 44100 * 1000; r.xbWantMs = beat * 1000;
    return r;
  });
  check('Live FX at rest are transparent (sample-exact chain)', fxr.restDiff < 1e-4, `max diff ${fxr.restDiff.toExponential(1)}`);
  check('EQ low kill removes the lows, leaves the highs', fxr.lowKill > 30 && fxr.lowKillHighs < 1, `lows −${fxr.lowKill.toFixed(1)} dB, highs moved ${fxr.lowKillHighs.toFixed(2)} dB`);
  check('DJ filter sweeps cut the top (low-pass) and the bottom (high-pass)', fxr.lpCut > 30 && fxr.hpCut > 20, `low-pass −${fxr.lpCut.toFixed(1)} dB above 6 kHz, high-pass −${fxr.hpCut.toFixed(1)} dB below 150 Hz`);
  check('Echo lands on the beat division', Math.abs(fxr.echoLagMs - fxr.echoWantMs) < 3, `${fxr.echoLagMs.toFixed(1)} ms vs ½ beat ${fxr.echoWantMs.toFixed(1)} ms`);
  check('Reverb adds a tail', fxr.revTailDb > -40, `tail energy ${fxr.revTailDb.toFixed(1)} dB (0.6–1.6 s after the hit)`);
  check('Gray tape wobbles pitch gently and adds hiss', fxr.tapeDevPct > 0.3 && fxr.tapeDevPct < 2 && fxr.hissDb > -40, `pitch wobble ±${fxr.tapeDevPct.toFixed(2)}%, hiss ${fxr.hissDb.toFixed(1)} dB`);
  check('Two-copy crossfader: B is the record one beat behind', Math.abs(fxr.xbLagMs - fxr.xbWantMs) < 2, `${fxr.xbLagMs.toFixed(1)} ms vs 1 beat ${fxr.xbWantMs.toFixed(1)} ms`);

  // export picks up Live effects, including the echo tail
  const exp = await page.evaluate(async () => {
    const cs = window.ChopShop, L = window.ChopShopLive;
    await H.useTone('sine', 12, 120);          // ends at full level, so the echo tail has something to repeat
    L.setMode('live'); Object.assign(L.P, { echoOn: true, echoFb: 40, echoMix: 50 }); L.apply();
    cs.applyPreset('screw');
    const r = await cs.renderOffline(() => {});
    const T = r.segs.reduce((a, s) => a + (s[1] - s[0]) / cs.S.speed, 0);
    const n = r.chs[0].length;
    let tail = 0; for (let i = Math.round(T * r.sr) + 100; i < n; i++) tail = Math.max(tail, Math.abs(r.chs[0][i]));
    Object.assign(L.P, { echoOn: false }); L.apply(); L.setMode('easy'); cs.applyPreset('orig');
    return { T, len: n / r.sr, tail };
  });
  check('Render includes Live effects and lets the echo ring out', exp.len > exp.T + 0.5 && exp.tail > 0.005, `track ${exp.T.toFixed(1)} s + tail ${(exp.len - exp.T).toFixed(1)} s, tail peak ${exp.tail.toFixed(3)}`);

  // ================================================================ pads (real time)
  const pads = await page.evaluate(async () => {
    const cs = window.ChopShop, S = cs.S, E = cs.E, out = {};
    await S.ctx.resume();
    window.ChopShopLive.setMode('live');
    await H.useTone('sine', 40, 120);
    // roll + slip: after letting go the deck must be exactly where it would have been
    await cs.play(2);
    await H.sleep(900);
    const t0 = S.ctx.currentTime, p0 = cs.audiblePos();
    out.rollStarted = cs.rollStart(0.25);
    E.slip.owner = 'test';
    await H.sleep(1300);
    cs.endSlip(false);
    await H.sleep(500);
    out.slipErrMs = (cs.audiblePos() - (p0 + (S.ctx.currentTime - t0) * S.speed)) * 1000;
    // reverse + slip
    const t1 = S.ctx.currentTime, p1 = cs.audiblePos();
    out.revStarted = cs.reverseStart();
    await H.sleep(900);
    cs.endSlip(false);
    await H.sleep(400);
    out.revSlipErrMs = (cs.audiblePos() - (p1 + (S.ctx.currentTime - t1) * S.speed)) * 1000;
    // hot cue: set on a beat, jump on the next beat
    cs.pause(); cs.seek(6.0); out.cueIdx = cs.setCue(0); await cs.play();
    await H.sleep(1200);
    const before = E.jumps;
    cs.triggerCue(0);
    await H.sleep(900);
    const ev = E.events.filter((e) => e.kind === 'cue').pop();
    out.cueJumped = E.jumps > before && !!ev && ev.to === out.cueIdx;
    // brake: stops, ends where a linear slow-down says
    const pb = cs.posAt(S.ctx.currentTime + 0.02);
    cs.brake(0.8);
    await H.sleep(1250);
    out.brakeStopped = !S.playing;
    out.brakeErrMs = (S.pausePos - (pb + S.speed * 0.8 / 2)) * 1000;
    // tape start: ramps up, then plays at speed with the grid intact
    await cs.spinUp(0.6);
    await H.sleep(1500);
    const q0 = cs.audiblePos(), tq = S.ctx.currentTime;
    await H.sleep(800);
    out.spinUpRate = (cs.audiblePos() - q0) / (S.ctx.currentTime - tq);
    // spinback: stops, rewinds onto a beat
    const ps = cs.audiblePos();
    cs.spinback();
    await H.sleep(1600);
    out.spinbackStopped = !S.playing;
    out.spinbackBack = ps - S.pausePos;
    const bi = cs.beatIndexAtOrBefore(S.pausePos + 0.01);
    out.spinbackOnBeat = Math.abs(S.beats[bi] - 0.006 - S.pausePos) < 0.002 || S.pausePos === 0;
    // cut B pad
    const pad = document.querySelector('.pad[data-act="cutb"]');
    pad.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 7 }));
    await H.sleep(120);
    out.cutBGain = S.G.fx.xB.gain.value; out.cutBA = S.G.fx.xA.gain.value;
    pad.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 7 }));
    await H.sleep(120);
    out.cutBAfter = S.G.fx.xB.gain.value; out.cutBAAfter = S.G.fx.xA.gain.value;
    out.late = E.late;
    return out;
  });
  check('Roll + slip: drops back exactly where the song would be', pads.rollStarted && Math.abs(pads.slipErrMs) < 15, `${pads.slipErrMs.toFixed(1)} ms off`);
  check('Reverse + slip: drops back exactly where the song would be', pads.revStarted && Math.abs(pads.revSlipErrMs) < 15, `${pads.revSlipErrMs.toFixed(1)} ms off`);
  check('Hot cue: set on a beat, jumps there on the next beat', pads.cueIdx % 2 === 0 && pads.cueJumped, `cue at grid step ${pads.cueIdx}`);
  check('Brake: tape stop ends where the slow-down puts it', pads.brakeStopped && Math.abs(pads.brakeErrMs) < 30, `${pads.brakeErrMs.toFixed(1)} ms off`);
  check('Tape start: ramps up then runs at speed', Math.abs(pads.spinUpRate - 1) < 0.03, `rate ${pads.spinUpRate.toFixed(3)}x`);
  check('Spinback: stops and rewinds onto a beat', pads.spinbackStopped && pads.spinbackBack > 0.2 && pads.spinbackOnBeat, `rewound ${pads.spinbackBack.toFixed(2)} s`);
  check('Cut B pad: B only while held, back to the crossfader position on release', pads.cutBGain > 0.95 && pads.cutBA < 0.05 && pads.cutBAAfter > 0.95,
    `held: A ${pads.cutBA.toFixed(2)} B ${pads.cutBGain.toFixed(2)}; released: A ${pads.cutBAAfter.toFixed(2)} B ${pads.cutBAfter.toFixed(2)}`);
  check('Pads never made the scheduler miss a beat', pads.late === 0, `late=${pads.late}`);

  // glitch hunt with pads and effects on a pure sine
  const gh = await page.evaluate(async () => {
    const cs = window.ChopShop, S = cs.S, L = window.ChopShopLive;
    await H.useTone('sine', 40, 120);
    cs.seek(3);
    const x = await H.record(600, async () => {
      await cs.play();
      await H.sleep(1200); cs.rollStart(0.5); cs.E.slip.owner = 't'; await H.sleep(1100); cs.endSlip(false);
      await H.sleep(900); cs.setCue(1); await H.sleep(700); cs.triggerCue(1);
      await H.sleep(1200); Object.assign(L.P, { filter: -40 }); L.apply();
      await H.sleep(700); Object.assign(L.P, { filter: 0, echoOn: true }); L.apply();
      await H.sleep(900); Object.assign(L.P, { echoOn: false, low: -50 }); L.apply();
      await H.sleep(700); Object.assign(L.P, { low: 0 }); L.apply();
      await H.sleep(700); cs.chop();
      await H.sleep(1200);
    });
    cs.pause();
    return x ? Object.assign(H.roughness(x, S.ctx.sampleRate), { seconds: x.length / S.ctx.sampleRate, late: cs.E.late }) : null;
  });
  check('Glitch hunt: roll, cue jump, filter, echo, EQ and a chop on a sine', gh && gh.worst < 8 && gh.median < 1.6 && gh.late === 0,
    gh ? `${gh.seconds.toFixed(1)} s, roughness median ${gh.median.toFixed(2)}x, worst ${gh.worst.toFixed(2)}x (a click reads >20x)` : 'no recording');
  await ctxA.close();

  // ================================================================ Songs library (IndexedDB, survives reloads)
  const ctxB = await browser.newContext();
  const lib = await ctxB.newPage();
  watch(lib, 'lib');
  await lib.goto(BASE + 'index.html');
  await ready(lib);
  await lib.evaluate(HELP);
  const saved = await lib.evaluate(async () => {
    const cs = window.ChopShop, S = cs.S;
    const bytes = await (await fetch('tests/assets/test_song.mp3')).arrayBuffer();
    await cs.loadFile(new File([bytes], 'Test Song.mp3', { type: 'audio/mpeg' }));
    const showSave = !document.getElementById('saveSongBtn').hidden;
    document.getElementById('saveSongBtn').click();
    for (let i = 0; i < 50 && !S.songId; i++) await H.sleep(100);
    await H.sleep(300);
    // tweak the song so we can check it comes back the same way
    cs.applyPreset('watts'); cs.regrid('shift', true); cs.pause(); cs.seek(10); cs.setCue(2);
    await H.sleep(900);
    return { showSave, songId: S.songId, rows: document.querySelectorAll('#songList li').length, barPhase: S.barPhase, cue: S.cues[2] };
  });
  check('Save to Songs: button appears for a loaded file and saves it', saved.showSave && /^song:/.test(saved.songId) && saved.rows === 2, `${saved.rows} songs listed`);
  await lib.reload();
  await ready(lib);
  await lib.evaluate(HELP);
  const back = await lib.evaluate(async () => {
    const S = window.ChopShop.S;
    for (let i = 0; i < 30 && !(S.speed < 1); i++) await new Promise((r) => setTimeout(r, 100));
    return { songId: S.songId, title: S.title, speed: S.speed, style: S.style, autochop: S.autochop, barPhase: S.barPhase, cue: S.cues[2], rows: document.querySelectorAll('#songList li').length };
  });
  check('Reopening the app brings back the last song with its settings', back.songId === saved.songId && back.title === 'Test Song' && Math.abs(back.speed - 0.77) < 0.001 && back.style === 'watts' && back.autochop,
    `speed ${back.speed}, style ${back.style}`);
  check('Per-song grid fix and hot cues come back too', back.barPhase === saved.barPhase && back.cue === saved.cue, `bar phase ${back.barPhase}, cue 3 at step ${back.cue}`);
  const timing = await lib.evaluate(async () => {
    const cs = window.ChopShop, S = cs.S, Lb = window.ChopShopLibrary;
    await Lb.loadSong('builtin:demo');
    const t0 = performance.now();
    await Lb.loadSong(S.songId === 'builtin:demo' ? Lb.list()[1].id : S.songId);
    return { ms: performance.now() - t0, id: S.songId };
  });
  check('Saved songs open fast (beat analysis is cached)', timing.ms < 1500, `${timing.ms.toFixed(0)} ms to open a 79 s song`);
  // rename through the UI
  const renamed = await lib.evaluate(async () => {
    const S = window.ChopShop.S, id = S.songId;
    document.querySelector('#songList li[data-id="' + id + '"] .song-more').click();
    await H.sleep(50);
    [...document.querySelectorAll('#songList li[data-id="' + id + '"] button')].find((b) => b.textContent === 'Rename').click();
    await H.sleep(50);
    const inp = document.querySelector('#songList li[data-id="' + id + '"] input');
    inp.value = 'End of the Day (test)';
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await H.sleep(400);
    return { title: S.title, label: document.getElementById('trackTitle').textContent };
  });
  // queue: a second short song, then let the first one end
  const queued = await lib.evaluate(async () => {
    const cs = window.ChopShop, S = cs.S, Lb = window.ChopShopLibrary;
    const sr = 44100, n = sr * 4, pcm = new Int16Array(n * 2);
    for (let i = 0; i < n; i++) { const v = Math.round(9000 * Math.sin(2 * Math.PI * 220 * i / sr) * (Math.floor(i / (sr / 2)) % 2 ? 1 : 0.3)); pcm[2 * i] = v; pcm[2 * i + 1] = v; }
    const hdr = new DataView(new ArrayBuffer(44)); const w = (o, s) => { for (let i = 0; i < 4; i++) hdr.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); hdr.setUint32(4, 36 + pcm.byteLength, true); w(8, 'WAVE'); w(12, 'fmt '); hdr.setUint32(16, 16, true); hdr.setUint16(20, 1, true); hdr.setUint16(22, 2, true); hdr.setUint32(24, sr, true); hdr.setUint32(28, sr * 4, true); hdr.setUint16(32, 4, true); hdr.setUint16(34, 16, true); w(36, 'data'); hdr.setUint32(40, pcm.byteLength, true);
    await cs.loadFile(new File([hdr.buffer, pcm.buffer], 'Short Two.wav', { type: 'audio/wav' }));
    document.getElementById('saveSongBtn').click();
    for (let i = 0; i < 50 && !S.songId; i++) await H.sleep(100);
    const second = S.songId;
    const first = Lb.list()[1].id;
    Lb.setQueue(true);
    await Lb.loadSong(first);
    cs.applyPreset('orig');
    await S.ctx.resume();
    await cs.play(cs.dur() - 1.2);
    for (let i = 0; i < 60 && S.songId !== second; i++) await H.sleep(100);
    await H.sleep(600);
    return { nowId: S.songId, second, playing: S.playing };
  });
  check('Rename from the Songs list', renamed.title === 'End of the Day (test)' && renamed.label === renamed.title, renamed.title);
  check('Queue: when a song ends, the next one loads and plays', queued.nowId === queued.second && queued.playing, '');
  const del = await lib.evaluate(async () => {
    const Lb = window.ChopShopLibrary, S = window.ChopShop.S, id = S.songId;
    window.ChopShop.pause();
    document.querySelector('#songList li[data-id="' + id + '"] .song-more').click(); await H.sleep(50);
    [...document.querySelectorAll('#songList li[data-id="' + id + '"] button')].find((b) => b.textContent === 'Delete').click(); await H.sleep(50);
    [...document.querySelectorAll('#songList li[data-id="' + id + '"] button')].find((b) => b.textContent === 'Delete').click(); await H.sleep(400);
    return { rows: document.querySelectorAll('#songList li').length, gone: !Lb.list().some((x) => x.id === id) };
  });
  await lib.reload(); await ready(lib);
  const afterDel = await lib.evaluate(() => document.querySelectorAll('#songList li').length);
  check('Delete from the Songs list (inline confirm), stays deleted after reload', del.gone && del.rows === 2 && afterDel === 2, `${afterDel} songs left`);
  await ctxB.close();

  // ================================================================ phone: library → visualizer → chop → export, CPU throttled
  const ctxC = await browser.newContext({ ...devices['Pixel 7'] });
  const ph = await ctxC.newPage();
  watch(ph, 'phone');
  const cdp = await ctxC.newCDPSession(ph);
  await ph.goto(BASE + 'index.html');
  await ready(ph);
  await ph.evaluate(HELP);
  await ph.evaluate(async () => {
    const cs = window.ChopShop, S = cs.S;
    const bytes = await (await fetch('tests/assets/test_song.mp3')).arrayBuffer();
    await cs.loadFile(new File([bytes], 'Test Song.mp3', { type: 'audio/mpeg' }));
    document.getElementById('saveSongBtn').click();
    for (let i = 0; i < 50 && !S.songId; i++) await H.sleep(100);
  });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  const phone = await ph.evaluate(async () => {
    const cs = window.ChopShop, S = cs.S, E = cs.E, V = window.ChopShopViz, Lb = window.ChopShopLibrary;
    await Lb.loadSong('builtin:demo');
    await Lb.loadSong(Lb.list()[1].id);            // a real track, from the library
    V.setOn(true); V.setStyle('waterfall');
    let longTasks = 0;
    try { new PerformanceObserver((l) => { longTasks += l.getEntries().filter((e) => e.duration > 100).length; }).observe({ entryTypes: ['longtask'] }); } catch (e) { /* unsupported */ }
    await S.ctx.resume();
    cs.applyPreset('screw');
    E.late = 0;
    const f0 = V.stats.frames, t0 = performance.now();
    const x = await H.record(800, async () => {
      cs.play(15);
      await H.sleep(5000); cs.chop();
      await H.sleep(2000); V.setStyle('bars');
      await H.sleep(3000); V.setStyle('ring'); cs.chop();
      await H.sleep(3000);
    });
    const secs = (performance.now() - t0) / 1000, frames = V.stats.frames - f0;
    cs.pause();
    // dropouts: digital silence gaps longer than 20 ms inside the recording
    let gap = 0, worstGap = 0;
    for (let i = 0; i < x.length; i++) { if (Math.abs(x[i]) < 1e-5) { gap++; if (gap > worstGap) worstGap = gap; } else gap = 0; }
    const before = V.stats.frames; V.setOn(false); await H.sleep(700); const offFrames = V.stats.frames - before;
    const bgHidden = document.getElementById('bgCanvas').hidden && document.getElementById('vizCanvas').hidden;
    V.setOn(true);
    return { fps: frames / secs, quality: V.stats.quality, workAvg: V.stats.workAvg, late: E.late, worstGapMs: worstGap / S.ctx.sampleRate * 1000, recSeconds: x.length / S.ctx.sampleRate, longTasks, offFrames, bgHidden,
      name: S.result && S.result.name, wav: H.b64(new Uint8Array(await S.result.blob.arrayBuffer())), chops: E.events.filter((e) => e.kind === 'chop').length };
  });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  fs.writeFileSync(path.join(OUT, 'phone_export.wav'), Buffer.from(phone.wav, 'base64'));
  const dur = parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path.join(OUT, 'phone_export.wav')]).toString());
  check('Phone (Pixel 7, CPU 4x slower): visualizer runs while audio keeps every beat', phone.late === 0 && phone.fps > 10,
    `${phone.fps.toFixed(1)} visualizer fps, quality ${phone.quality}, ${phone.workAvg.toFixed(1)} ms per frame, late beats ${phone.late}, long tasks ${phone.longTasks}`);
  check('Phone: no audio dropouts in the recording', phone.worstGapMs < 20, `longest silent gap ${phone.worstGapMs.toFixed(1)} ms over ${phone.recSeconds.toFixed(1)} s`);
  check('Phone: library track, chopped with visuals on, exports a valid file', dur > 10 && phone.chops >= 1, `"${phone.name}", ${dur.toFixed(1)} s`);
  check('Motion off stops all animation drawing', phone.offFrames <= 1 && phone.bgHidden, `${phone.offFrames} frames after switching off`);
  await ctxC.close();

  check('No page errors', errs.length === 0, errs.slice(0, 6).join(' | '));
  await browser.close();
  console.log(failures ? `\n${failures} check(s) failed` : '\nall v2 checks passed');
  process.exit(failures ? 1 : 0);
})();
