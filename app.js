/* Chop Shop: chopped and screwed in the browser.
 *
 * Signal path (live):
 *   segment voices (AudioBufferSourceNode, playbackRate = speed)
 *     -> bus -> anti-imaging low-pass (2 biquads)
 *        -> dry: DelayNode(stretch latency) -> dryGain ---------\
 *        -> wet: Signalsmith Stretch (pitch only) -> wetGain ----+-> master -> limiter -> speakers
 *
 * Speed is varispeed, like a turntable: tempo and pitch drop together, with no time-stretch
 * processing at all. The pitch slider, octave buttons and key lock run through Signalsmith
 * Stretch. The dry path is delayed by the stretcher's latency so switching between the two
 * is seamless.
 *
 * Chops are scheduled on a beat grid (half-beat resolution) with sample-accurate start times
 * and 10 ms equal-power crossfades that finish just before the beat's attack, so the
 * downbeat transient is never cut and there are no clicks.
 */
(() => {
'use strict';

// ------------------------------------------------------------------ helpers
const $ = (id) => document.getElementById(id);
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const mod = (a, n) => ((a % n) + n) % n;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const yieldUI = () => new Promise((r) => setTimeout(r, 0));
function fmtTime(s) {
  s = Math.max(0, s || 0);
  const m = Math.floor(s / 60), ss = Math.floor(s % 60);
  return m + ':' + String(ss).padStart(2, '0');
}
function hash01(seed, k, salt) {
  let h = Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul((k + 0x632be5ab) | 0, 0xc2b2ae35) ^ Math.imul(salt + 1, 0x27d4eb2f);
  h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12; h = Math.imul(h, 0x297a2d39); h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}
function waitFor(fn, ms) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    (function poll() {
      const v = fn();
      if (v) return resolve(v);
      if (performance.now() - t0 > ms) return resolve(null);
      setTimeout(poll, 50);
    })();
  });
}
function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src; s.onload = res; s.onerror = rej;
    document.head.appendChild(s);
  });
}

// ------------------------------------------------------------------ constants
let lookahead = 0.12;      // s of scheduling look-ahead; widens by itself if the page ever runs late
const XFADE = 0.010;       // s output-time crossfade at a chop
const PREROLL = 0.006;     // s cut point sits this far before the detected beat
const FADE_N = 64;
const FADE_IN = new Float32Array(FADE_N), FADE_OUT = new Float32Array(FADE_N);
for (let i = 0; i < FADE_N; i++) {
  const x = i / (FADE_N - 1);
  FADE_IN[i] = Math.sin(x * Math.PI / 2);
  FADE_OUT[i] = Math.cos(x * Math.PI / 2);
}
FADE_OUT[FADE_N - 1] = 0;
const WET_ADJ = 0;         // s correction to the stretcher's reported latency (calibrated in tests)
const inArtifact = () => !!(window.claude && typeof window.claude.use === 'function');

const PRESETS = {
  screw: { speed: 0.70, pitch: 0, octave: 0, keyLock: false, autochop: true, intensity: 0.55, style: 'screw', chopSteps: 8 },
  watts: { speed: 0.77, pitch: 0, octave: 0, keyLock: false, autochop: true, intensity: 0.70, style: 'watts', chopSteps: 2 },
  orig:  { speed: 1.00, pitch: 0, octave: 0, keyLock: false, autochop: false, intensity: 0.50, style: 'screw', chopSteps: 8 },
};

// Autochop styles. pats: [steps back, extra repeats, weight]. A step is half a beat.
const STYLES = {
  screw: {
    pats: [[8, 1, 4], [4, 1, 3], [4, 2, 1.4], [2, 2, 1], [16, 1, 0.8]],
    w: { phrase: 1.0, two: 0.35, bar: 0.15, half: 0.05, beat: 0.02, off: 0 },
    cool: 8, vocal: 0.25,
  },
  watts: {
    pats: [[2, 1, 3], [1, 2, 3], [1, 3, 2], [4, 1, 2], [2, 2, 2], [8, 1, 1]],
    w: { phrase: 0.9, two: 0.5, bar: 0.35, half: 0.2, beat: 0.1, off: 0.04 },
    cool: 4, vocal: 1.0,
  },
};

// ------------------------------------------------------------------ state
const S = {
  ctx: null, G: null,
  buffer: null, title: 'Demo beat', isDemo: true,
  an: null, beats: null, gridRaw: null, grid: null, barPhase: 0, bpm: 0,
  stepRms: null, stepVocal: null,
  speed: 1, pitch: 0, octave: 0, keyLock: false,
  chopSteps: 8, autochop: false, intensity: 0.5, style: 'screw',
  loopBars: 4, loop: null,
  playing: false, pausePos: 0, chopHeld: false,
  seed: (Math.random() * 1e9) | 0,
  stretch: null, stretchLat: 0, stretchReady: false, stretchFailed: false, stretchInit: null,
  fmt: 'mp3', mp3Kbps: 192, wavBits: 16, busy: false, rec: null, result: null,
  dl: undefined, loadToken: 0,
  songId: null, source: null, cues: [null, null, null, null], gridEdit: { scale: 1, barPhase: null },
};
const E = { cur: null, voices: new Set(), hist: [], events: [], st: null, wetOn: false, wetOffTimer: 0, ticker: null, late: 0, jumps: 0,
  braking: false, brakeTimer: 0, slip: null };

// ------------------------------------------------------------------ extensions
// Live mode, the Songs library and the visualizer plug in here (live.js, library.js, viz.js).
const EXT = [];
function emit(name, ...args) {
  for (const x of EXT) {
    if (typeof x[name] !== 'function') continue;
    try { x[name](...args); } catch (err) { console.error('Chop Shop extension "' + name + '" failed:', err); }
  }
}

// ------------------------------------------------------------------ audio graph
function ensureCtx() {
  if (S.ctx) return S.ctx;
  const AC = window.AudioContext || window.webkitAudioContext;
  S.ctx = new AC({ latencyHint: 'interactive' });
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) { /* optional */ }
  buildGraph();
  S.stretchInit = initStretch();
  return S.ctx;
}

function makeLowpassPair(ctx) {
  // 4th-order Butterworth as two biquads. Web Audio lowpass Q is in dB.
  const a = ctx.createBiquadFilter(), b = ctx.createBiquadFilter();
  a.type = b.type = 'lowpass';
  a.Q.value = 20 * Math.log10(0.5412);
  b.Q.value = 20 * Math.log10(1.3066);
  a.connect(b);
  return [a, b];
}
function lowpassFreq(sr, speed) {
  const ny = sr / 2;
  return speed >= 0.995 ? ny : Math.min(ny, ny * speed * 0.93);
}

function buildGraph() {
  const ctx = S.ctx, G = (S.G = {});
  G.deck = ctx.createGain();   // the main deck; muted while a roll or reverse plays over it (slip)
  G.bus = ctx.createGain();
  G.deck.connect(G.bus);
  [G.lp1, G.lp2] = makeLowpassPair(ctx);
  G.lp1.frequency.value = G.lp2.frequency.value = ctx.sampleRate / 2;
  G.dryDelay = ctx.createDelay(1.0);
  G.dry = ctx.createGain();
  G.wet = ctx.createGain(); G.wet.gain.value = 0;
  G.master = ctx.createGain();
  G.limiter = ctx.createDynamicsCompressor();
  G.limiter.threshold.value = -0.5; G.limiter.knee.value = 0; G.limiter.ratio.value = 20;
  G.limiter.attack.value = 0.001; G.limiter.release.value = 0.1;
  G.post = ctx.createGain(); G.post.gain.value = 0.968; // cancels the compressor's +0.28 dB makeup gain
  G.sink = ctx.createGain(); G.sink.gain.value = 0; // keeps recorder nodes pulled
  G.bus.connect(G.lp1);
  G.lp2.connect(G.dryDelay); G.dryDelay.connect(G.dry); G.dry.connect(G.master);
  G.wet.connect(G.master);
  G.master.connect(G.limiter); G.limiter.connect(G.post); G.post.connect(ctx.destination);
  G.sink.connect(ctx.destination);
  emit('graph', ctx, G);
}

async function initStretch() {
  try {
    const SS = await waitFor(() => window.SignalsmithStretch, 8000);
    if (!SS || !S.ctx.audioWorklet) throw new Error('AudioWorklet unavailable');
    // Always the default preset: the "cheaper" one measured ~33 dB worse on a sustained tone.
    const node = await SS(S.ctx);
    const lat = (await node.latency()) + WET_ADJ;
    await node.schedule({ active: false, semitones: 0 });
    S.G.lp2.connect(node); node.connect(S.G.wet);
    S.G.dryDelay.delayTime.value = lat;
    S.stretch = node; S.stretchLat = lat; S.stretchReady = true;
    applyShift();
  } catch (err) {
    console.warn('Pitch engine unavailable:', err);
    S.stretchReady = false; S.stretchFailed = true;
    $('pitch').disabled = true;
    document.querySelectorAll('#octave .btn, #keyMode .btn').forEach((b) => (b.disabled = true));
    $('keyHint').textContent = 'Independent pitch needs AudioWorklet, which this browser lacks. Speed still drops the pitch like a turntable.';
  }
}

const dryLat = () => (S.G ? S.G.dryDelay.delayTime.value : 0);
const outLat = () => (S.ctx ? (S.ctx.outputLatency || S.ctx.baseLatency || 0) : 0);
const dur = () => (S.buffer ? S.buffer.duration : 0);

function fadeParam(param, curve, t, d) {
  try { param.setValueCurveAtTime(curve, t, d); }
  catch (e) {
    try {
      param.cancelScheduledValues(t);
      param.setValueAtTime(curve[0], t);
      param.linearRampToValueAtTime(curve[curve.length - 1], t + d);
    } catch (e2) { param.value = curve[curve.length - 1]; }
  }
}
function rampGain(param, target, t, d) {
  const now = S.ctx.currentTime;
  param.cancelScheduledValues(now);
  param.setValueAtTime(param.value, now);
  if (t > now) param.setValueAtTime(param.value, t);
  param.linearRampToValueAtTime(target, Math.max(t, now) + d);
}

// ------------------------------------------------------------------ grid helpers
function firstBoundaryAfter(pos) {
  const g = S.grid; if (!g) return 0;
  let lo = 0, hi = g.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (g[m] > pos + 1e-4) hi = m; else lo = m + 1; }
  return lo;
}
function beatIndexAtOrBefore(pos) {
  const b = S.beats; let lo = 0, hi = b.length - 1, ans = 0;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (b[m] <= pos + 1e-4) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ans;
}
function barPosOfBeat(i) { return mod(i - S.barPhase, 4); }

function buildGrid() {
  const b = S.beats, n = b.length, D = dur();
  const g = [];
  for (let i = 0; i < n; i++) {
    g.push(b[i]);
    const next = i + 1 < n ? b[i + 1] : b[i] + (b[i] - (b[i - 1] ?? b[i] - 0.5));
    const mid = (b[i] + next) / 2;
    if (mid < D) g.push(mid);
  }
  S.gridRaw = Float64Array.from(g);
  S.grid = Float64Array.from(g, (x) => Math.max(0, x - PREROLL));
  // Per-step features (a step runs from grid[j] to grid[j+1]).
  const an = S.an, fps = an.fps, rf = an.rmsF, vf = an.vocalF, m = g.length;
  S.stepRms = new Float32Array(m); S.stepVocal = new Float32Array(m);
  let rmax = 1e-9;
  for (let j = 0; j < m; j++) {
    const f0 = Math.max(0, Math.floor(g[j] * fps)), f1 = Math.min(rf.length, Math.max(f0 + 1, Math.floor((j + 1 < m ? g[j + 1] : D) * fps)));
    let rs = 0, vs = 0;
    for (let f = f0; f < f1; f++) { rs += rf[f]; vs += vf[f]; }
    const c = Math.max(1, f1 - f0);
    S.stepRms[j] = rs / c; S.stepVocal[j] = vs / c;
    if (S.stepRms[j] > rmax) rmax = S.stepRms[j];
  }
  const voiced = [];
  for (let j = 0; j < m; j++) { S.stepRms[j] /= rmax; if (S.stepRms[j] > 0.05) voiced.push(S.stepVocal[j]); }
  voiced.sort((a, c) => a - c);
  const p90 = voiced.length ? voiced[Math.floor(voiced.length * 0.9)] : 1;
  const p10 = voiced.length ? voiced[Math.floor(voiced.length * 0.1)] : 0;
  for (let j = 0; j < m; j++) S.stepVocal[j] = clamp((S.stepVocal[j] - p10) / Math.max(1e-6, p90 - p10), 0, 1.5);
  const intervals = [];
  for (let i = 1; i < n; i++) intervals.push(b[i] - b[i - 1]);
  intervals.sort((a, c) => a - c);
  S.bpm = intervals.length ? 60 / intervals[intervals.length >> 1] : 90;
}

// ------------------------------------------------------------------ chop decisions
function newChopState(fromIdx) {
  return { decidedUpTo: fromIdx, lastChopK: -1e9, repeat: null, manual: 0 };
}
function lastBoundaryAtOrBefore(pos) { return firstBoundaryAfter(pos) - 1; }

function autoDecide(k, st) {
  const s = STYLES[S.style];
  if (k < 8 || !S.stepRms) return null;
  if (k - st.lastChopK < Math.max(2, Math.round(s.cool * (1.3 - S.intensity)))) return null;
  let w;
  if (k % 2) w = s.w.off;
  else {
    const beat = k / 2, pos = barPosOfBeat(beat), bar = Math.floor((beat - S.barPhase) / 4);
    if (pos === 0) w = mod(bar, 4) === 0 ? s.w.phrase : mod(bar, 2) === 0 ? s.w.two : s.w.bar;
    else w = pos === 2 ? s.w.half : s.w.beat;
  }
  if (!w) return null;
  const j = k - 1;
  if ((S.stepRms[j] || 0) < 0.04) return null; // nothing to chop in silence
  const v = clamp(S.stepVocal[j] || 0, 0, 1.5);
  const f = 0.05 + 0.9 * Math.pow(S.intensity, 1.3);
  const p = Math.min(0.95, w * f * (1 - s.vocal + s.vocal * v * 1.4));
  if (hash01(S.seed, k, 1) >= p) return null;
  const onHalfBar = k % 2 === 0 && mod(k / 2 - S.barPhase, 2) === 0;
  const onBar = k % 2 === 0 && barPosOfBeat(k / 2) === 0;
  const ok = s.pats.filter(([back]) => back <= k && (back < 4 || k % 2 === 0) && (back < 8 || onHalfBar) && (back < 16 || onBar));
  if (!ok.length) return null;
  let tot = 0; for (const p2 of ok) tot += p2[2];
  let x = hash01(S.seed, k, 2) * tot, pick = ok[0];
  for (const p2 of ok) { x -= p2[2]; if (x <= 0) { pick = p2; break; } }
  let count = pick[1];
  if (S.intensity > 0.75 && hash01(S.seed, k, 3) < (S.intensity - 0.75) * 2) count += 1;
  return { back: pick[0], count };
}

// Decide what happens when playback reaches boundary k. Returns a target boundary index to
// jump to, or null to keep playing straight through.
function decide(k, st, live) {
  if (live && st.cue != null && k % 2 === 0) {
    const target = st.cue;
    st.cue = null; st.repeat = null; st.manual = 0; st.decidedUpTo = target; st.lastChopK = target;
    if (S.loop && (target < S.loop.startIdx || target >= S.loop.endIdx)) clearLoop();
    return { target, kind: 'cue' };
  }
  if (live && S.loop && k === S.loop.endIdx) return { target: S.loop.startIdx, kind: 'loop' };
  if (live && st.manual > 0) {
    const L = S.chopSteps;
    if ((L === 1 || k % 2 === 0) && k - L >= 0) {
      st.repeat = { k, target: k - L, remaining: st.manual - 1, hold: true };
      st.manual = 0; st.lastChopK = k; st.decidedUpTo = Math.max(st.decidedUpTo, k);
      return { target: k - L, kind: 'chop' };
    }
  }
  if (st.repeat && st.repeat.k === k) {
    if (st.repeat.remaining > 0) { st.repeat.remaining--; return { target: st.repeat.target, kind: 'chop' }; }
    if (live && st.repeat.hold && S.chopHeld) return { target: st.repeat.target, kind: 'chop' };
    st.repeat = null;
  }
  if (k > st.decidedUpTo) {
    st.decidedUpTo = k;
    if (S.autochop) {
      const pat = autoDecide(k, st);
      if (pat) {
        st.repeat = { k, target: k - pat.back, remaining: pat.count - 1, hold: false };
        st.lastChopK = k;
        return { target: k - pat.back, kind: 'auto' };
      }
    }
  }
  return null;
}

// ------------------------------------------------------------------ splices
// Before each chop, nudge the target by up to 2 ms so the two waveforms line up, then pick a
// crossfade law from how alike they are: a plain mix for matching material, equal power for
// unrelated material. This keeps the level steady through the splice in both cases.
const MATCH_MS = 2;
function spliceMatch(endPos, tgtPos, rate) {
  const x = S.mono, sr = S.buffer.sampleRate;
  if (!x) return { shift: 0, r: 0 };
  const W = Math.max(32, Math.round(XFADE * rate * sr)), M = Math.round(MATCH_MS / 1000 * sr);
  const e = Math.round(endPos * sr), t = Math.round(tgtPos * sr);
  if (e - W < 0 || e > x.length || t - W - M < 0 || t + M > x.length) return { shift: 0, r: 0 };
  let ea = 0;
  for (let i = e - W; i < e; i++) ea += x[i] * x[i];
  if (ea < 1e-7) return { shift: 0, r: 0 };
  let best = -2, bestD = 0;
  const corr = (d) => {
    let xy = 0, yy = 0;
    for (let i = 0; i < W; i++) { const a = x[e - W + i], b = x[t + d - W + i]; xy += a * b; yy += b * b; }
    return yy < 1e-7 ? 0 : xy / Math.sqrt(ea * yy);
  };
  for (let d = -M; d <= M; d += 2) { const c = corr(d); if (c > best) { best = c; bestD = d; } }
  for (const d of [bestD - 1, bestD + 1]) { const c = corr(d); if (c > best) { best = c; bestD = d; } }
  return { shift: bestD / sr, r: best };
}
const curveCache = new Map();
function xfadeCurves(r) {
  const rq = Math.round(clamp(r, -0.6, 1) * 20) / 20;
  if (curveCache.has(rq)) return curveCache.get(rq);
  const out = new Float32Array(FADE_N), inn = new Float32Array(FADE_N);
  for (let i = 0; i < FADE_N; i++) {
    const p = 0.5 - 0.5 * Math.cos(Math.PI * i / (FADE_N - 1));
    const n = Math.sqrt((1 - p) * (1 - p) + p * p + 2 * rq * p * (1 - p));
    out[i] = (1 - p) / n; inn[i] = p / n;
  }
  out[FADE_N - 1] = 0; inn[FADE_N - 1] = 1;
  const pair = [out, inn];
  curveCache.set(rq, pair);
  return pair;
}

// ------------------------------------------------------------------ live engine
function makeVoice(pos, t, rate) {
  const ctx = S.ctx;
  const src = ctx.createBufferSource();
  src.buffer = S.buffer;
  src.playbackRate.value = rate;
  const g = ctx.createGain();
  g.gain.value = 0;
  src.connect(g); g.connect(S.G.deck);
  src.start(t, clamp(pos, 0, Math.max(0, dur() - 1e-3)));
  const v = { src, g, tStart: t, t0: t, p0: pos, r: rate, nextIdx: firstBoundaryAfter(pos), dead: false, lastT: t, h: null };
  src.onended = () => { try { g.disconnect(); src.disconnect(); } catch (e) { /* already gone */ } E.voices.delete(v); };
  E.voices.add(v);
  return v;
}
function killVoice(v, t, d, curve) {
  if (v.dead) return;
  v.dead = true;
  fadeParam(v.g.gain, curve || FADE_OUT, t, d || XFADE);
  try { v.src.stop(t + (d || XFADE) + 0.005); } catch (e) { /* not started or already stopped */ }
}
function pushHist(entry) {
  E.hist.push(entry);
  const now = S.ctx.currentTime;
  while (E.hist.length > 2 && E.hist[1].ts < now - 4) E.hist.shift();
  return entry;
}
function posAt(t) {
  const h = E.hist;
  for (let i = h.length - 1; i >= 0; i--) if (h[i].ts <= t) return h[i].f ? h[i].f(t) : h[i].p0 + (t - h[i].t0) * h[i].r;
  return h.length ? h[0].p0 : S.pausePos;
}
function audiblePos() {
  if (!S.playing || !S.ctx) return S.pausePos;
  return clamp(posAt(S.ctx.currentTime - dryLat() - outLat()), 0, dur());
}

function startVoiceAt(pos, t, fade) {
  const v = makeVoice(pos, t, S.speed);
  fadeParam(v.g.gain, FADE_IN, t, fade);
  E.cur = v;
  v.h = pushHist({ ts: t, t0: t, p0: pos, r: S.speed });
  E.st = newChopState(lastBoundaryAtOrBefore(pos));
  return v;
}

async function play(fromPos) {
  if (!S.buffer || S.playing) return;
  const ctx = ensureCtx();
  if (ctx.state !== 'running') { try { await ctx.resume(); } catch (e) { /* gesture required */ } }
  await Promise.race([S.stretchInit, sleep(3000)]);
  if (S.playing) return;
  let pos = fromPos ?? S.pausePos;
  if (pos >= dur() - 0.05) pos = 0;
  const now = ctx.currentTime, t = now + 0.04;
  E.hist = [];
  startVoiceAt(pos, t, 0.008);
  const mg = S.G.master.gain;
  mg.cancelScheduledValues(now); mg.setValueAtTime(0, now); mg.setValueAtTime(1, t + dryLat());
  S.playing = true;
  startTicker();
  tick();
  updatePlayUI();
  emit('state');
}

function pause() {
  if (!S.playing) return;
  endSlip(true);
  clearTimeout(E.brakeTimer); E.braking = false;
  const ctx = S.ctx, now = ctx.currentTime;
  S.pausePos = clamp(posAt(now - dryLat()), 0, dur());
  const mg = S.G.master.gain;
  mg.cancelScheduledValues(now); mg.setValueAtTime(mg.value, now); mg.linearRampToValueAtTime(0, now + 0.015);
  for (const v of E.voices) killVoice(v, now + 0.015, 0.01);
  S.playing = false; E.cur = null;
  stopTicker();
  updatePlayUI();
  requestDraw();
  emit('state');
}

function finish() {
  endSlip(true);
  for (const v of E.voices) killVoice(v, S.ctx.currentTime, 0.01);
  S.playing = false; E.cur = null; S.pausePos = 0;
  stopTicker();
  updatePlayUI();
  if (S.rec) stopRecord();
  requestDraw();
  emit('state');
  emit('ended');
}

function seek(pos) {
  if (!S.buffer) return;
  pos = clamp(pos, 0, Math.max(0, dur() - 0.02));
  if (S.loop && S.gridRaw && (pos < S.gridRaw[S.loop.startIdx] - 0.05 || pos >= S.gridRaw[S.loop.endIdx])) clearLoop();
  if (!S.playing) { S.pausePos = pos; requestDraw(); return; }
  if (E.braking) return;
  endSlip(true);
  const t = S.ctx.currentTime + 0.02;
  for (const v of E.voices) killVoice(v, t);
  startVoiceAt(pos, t, XFADE);
  tick();
}

function jumpAt(tB, target, kind) {
  const old = E.cur, r = old.r;
  const m = spliceMatch(S.grid[old.nextIdx], S.grid[target], r);
  const tgt = Math.max(0, S.grid[target] + m.shift);
  const [cOut, cIn] = xfadeCurves(m.r);
  const startPos = Math.max(0, tgt - XFADE * r);
  const tStart = tB - (tgt - startPos) / r;
  const v = makeVoice(startPos, tStart, r);
  fadeParam(v.g.gain, cIn, tStart, tB - tStart || 0.001);
  v.nextIdx = target + 1;
  v.pB = tgt; v.tB = tB;
  killVoice(old, tStart, tB - tStart || 0.001, cOut);
  v.h = pushHist({ ts: tB, t0: tStart, p0: startPos, r });
  E.cur = v; E.jumps++;
  E.events.push({ t: tB, kind, from: old.nextIdx, to: target });
  if (E.events.length > 32) E.events.shift();
}

function tick() {
  if (!S.playing || !E.cur || E.braking) return;
  const now = S.ctx.currentTime, horizon = now + lookahead, g = S.grid, D = dur();
  for (let guard = 0; guard < 64; guard++) {
    const v = E.cur, k = v.nextIdx;
    if (k >= g.length) {
      const tEnd = v.t0 + (D - v.p0) / v.r;
      if (now > tEnd + dryLat() + 0.08) finish();
      break;
    }
    const tB = v.t0 + (g[k] - v.p0) / v.r;
    if (tB > horizon) break;
    if (tB < now + 0.004) { E.late++; lookahead = Math.min(0.3, lookahead + 0.05); v.nextIdx = k + 1; E.st.decidedUpTo = Math.max(E.st.decidedUpTo, k); continue; }
    const d = decide(k, E.st, true);
    if (!d) { v.nextIdx = k + 1; continue; }
    jumpAt(tB, d.target, d.kind);
  }
}

function setRate(r) {
  S.speed = r;
  if (S.ctx) {
    const fc = lowpassFreq(S.ctx.sampleRate, r), now = S.ctx.currentTime;
    S.G.lp1.frequency.setTargetAtTime(fc, now, 0.02);
    S.G.lp2.frequency.setTargetAtTime(fc, now, 0.02);
  }
  applyShift();
  updateSpeedUI();
  retimeVoice(r);
  // After Deck A's own timing is updated, so listeners (Deck B's sync) read where A really is.
  emit('tempo');
}
function retimeVoice(r) {
  if (!S.playing || !E.cur || E.braking) return;
  const now = S.ctx.currentTime, v = E.cur;
  if (v.tStart > now + 0.002) {
    // A jump is queued but has not started yet: start it at the new rate.
    try { v.src.playbackRate.setValueAtTime(r, v.tStart); } catch (e) { v.src.playbackRate.value = r; }
    const tB = v.tB ?? v.t0, pB = v.pB ?? v.p0;
    v.t0 = tB; v.p0 = pB; v.r = r;
    if (v.h) { v.h.t0 = tB; v.h.p0 = pB; v.h.r = r; }
  } else {
    const t = Math.max(now + 0.005, v.lastT + 0.001);
    const p = v.p0 + (t - v.t0) * v.r;
    v.src.playbackRate.setValueAtTime(r, t);
    v.t0 = t; v.p0 = p; v.r = r; v.lastT = t;
    v.h = pushHist({ ts: t, t0: t, p0: p, r });
  }
}

function currentShift() {
  return S.pitch + 12 * S.octave - (S.keyLock ? 12 * Math.log2(S.speed) : 0);
}
function applyShift() {
  updatePitchUI();
  if (!S.stretchReady) return;
  const semis = currentShift(), need = Math.abs(semis) > 0.01;
  const st = S.stretch, G = S.G, now = S.ctx.currentTime;
  st.schedule({ semitones: semis });
  if (need && !E.wetOn) {
    E.wetOn = true;
    clearTimeout(E.wetOffTimer);
    st.schedule({ active: true, semitones: semis });
    const t = now + 2 * S.stretchLat + 0.03; // let the shifter fill up before switching over
    rampGain(G.dry.gain, 0, t, 0.04);
    rampGain(G.wet.gain, 1, t, 0.04);
  } else if (!need && E.wetOn) {
    E.wetOn = false;
    rampGain(G.wet.gain, 0, now + 0.01, 0.04);
    rampGain(G.dry.gain, 1, now + 0.01, 0.04);
    clearTimeout(E.wetOffTimer);
    E.wetOffTimer = setTimeout(() => { if (!E.wetOn) st.schedule({ active: false }); }, 800);
  }
}

// Background-safe clock: a worker timer keeps ticking when the tab is hidden.
function startTicker() {
  if (E.ticker) return;
  try {
    const url = URL.createObjectURL(new Blob(['setInterval(function(){postMessage(0)},20)'], { type: 'text/javascript' }));
    const w = new Worker(url);
    w.onmessage = tick;
    w.onerror = () => { w.terminate(); E.ticker = { stop: clearInterval.bind(null, setInterval(tick, 20)) }; };
    E.ticker = { stop: () => w.terminate() };
  } catch (e) {
    const id = setInterval(tick, 20);
    E.ticker = { stop: () => clearInterval(id) };
  }
}
function stopTicker() { if (E.ticker) { E.ticker.stop(); E.ticker = null; } }

// ------------------------------------------------------------------ performance moves (Live mode)
// Rolls and reverse are "slip" moves: the deck keeps running muted underneath, so letting go
// drops you back exactly where the song would have been.
function gainEnv(param, from, to, t, d) {
  const now = S.ctx.currentTime;
  try { param.cancelScheduledValues(Math.max(now, Math.min(t, now))); } catch (e) { /* nothing queued */ }
  param.setValueAtTime(from, Math.max(now, t));
  param.linearRampToValueAtTime(to, Math.max(now, t) + d);
}
function beatLenAt(i) {
  const b = S.beats;
  return i + 1 < b.length ? b[i + 1] - b[i] : 60 / (S.bpm || 90);
}
function makeLoopSlice(q, L) {
  const b = S.buffer, sr = b.sampleRate, n = Math.max(32, Math.round(L * sr)), s0 = Math.round(q * sr);
  const F = Math.min(Math.round(0.003 * sr), n >> 2);
  if (s0 - F < 0 || s0 + n > b.length) return null;
  const out = S.ctx.createBuffer(b.numberOfChannels, n, sr);
  for (let c = 0; c < b.numberOfChannels; c++) {
    const x = b.getChannelData(c), y = out.getChannelData(c);
    y.set(x.subarray(s0, s0 + n));
    // Blend the slice's tail into the audio just before its start, so the loop seam is seamless.
    for (let j = 0; j < F; j++) { const a = (j + 1) / (F + 1), idx = n - F + j; y[idx] = x[s0 + idx] * (1 - a) + x[s0 - F + j] * a; }
  }
  return out;
}
function reversedSlice(endPos, W) {
  const b = S.buffer, sr = b.sampleRate, n = Math.round(W * sr), s1 = Math.round(endPos * sr);
  const out = S.ctx.createBuffer(b.numberOfChannels, n, sr);
  for (let c = 0; c < b.numberOfChannels; c++) {
    const x = b.getChannelData(c), y = out.getChannelData(c);
    for (let j = 0; j < n; j++) y[j] = x[s1 - 1 - j];
  }
  return out;
}
function rollStart(frac) {
  if (!S.playing || !S.beats || E.braking) return false;
  endSlip(true);
  const ctx = S.ctx, now = ctx.currentTime, r = S.speed, tProbe = now + 0.03;
  const p = posAt(tProbe), i = beatIndexAtOrBefore(p), L = frac * beatLenAt(i);
  const base = S.beats[i] - PREROLL;
  const q0 = base + Math.max(0, Math.ceil((p - base) / L - 1e-6)) * L;
  const Tq = tProbe + (q0 - p) / r;
  const q = posAt(Tq);             // where the deck really is then (respects queued chops)
  const buf = makeLoopSlice(q, L);
  if (!buf) return false;
  const src = ctx.createBufferSource();
  src.buffer = buf; src.loop = true; src.loopStart = 0; src.loopEnd = buf.duration; src.playbackRate.value = r;
  const g = ctx.createGain(); g.gain.value = 0;
  src.connect(g); g.connect(S.G.bus);
  src.start(Tq);
  gainEnv(g.gain, 0, 1, Tq, 0.004);
  gainEnv(S.G.deck.gain, 1, 0, Tq, 0.004);
  E.slip = { kind: 'roll', src, g, Tq, period: L / r, frac };
  E.events.push({ t: Tq, kind: 'roll' });
  return true;
}
function reverseStart() {
  if (!S.playing || E.braking) return false;
  endSlip(true);
  const ctx = S.ctx, t = ctx.currentTime + 0.015, p = posAt(t), W = Math.min(p, 16);
  if (W < 0.25) return false;
  const src = ctx.createBufferSource();
  src.buffer = reversedSlice(p, W); src.playbackRate.value = S.speed;
  const g = ctx.createGain(); g.gain.value = 0;
  src.connect(g); g.connect(S.G.bus);
  src.start(t);
  gainEnv(g.gain, 0, 1, t, 0.006);
  gainEnv(S.G.deck.gain, 1, 0, t, 0.006);
  E.slip = { kind: 'reverse', src, g, Tq: t };
  return true;
}
function endSlip(immediate) {
  const s = E.slip;
  if (!s || !S.ctx) return;
  E.slip = null;
  const now = S.ctx.currentTime;
  let t = now + 0.01;
  // A roll lets go on its next slice boundary, so the drop back in stays on the grid.
  if (s.kind === 'roll' && !immediate) t = s.Tq + Math.max(1, Math.ceil((now + 0.015 - s.Tq) / s.period)) * s.period;
  gainEnv(s.g.gain, 1, 0, t, 0.005);
  gainEnv(S.G.deck.gain, 0, 1, t, 0.005);
  try { s.src.stop(t + 0.02); } catch (e) { /* already stopped */ }
}
function brake(durSec) {
  if (!S.playing || E.braking) return;
  endSlip(true);
  const ctx = S.ctx, now = ctx.currentTime, t = now + 0.02, r = S.speed;
  const pos = posAt(t), d = durSec || clamp(60 / ((S.bpm || 90) * r), 0.5, 1.6);
  for (const v of E.voices) killVoice(v, t, 0.006);
  const v = makeVoice(pos, t, r);
  fadeParam(v.g.gain, FADE_IN, t, 0.006);
  v.src.playbackRate.setValueAtTime(r, t);
  v.src.playbackRate.linearRampToValueAtTime(0.0001, t + d);
  v.g.gain.setValueAtTime(1, t + d - 0.08);
  v.g.gain.linearRampToValueAtTime(0, t + d);
  try { v.src.stop(t + d + 0.02); } catch (e) { /* ok */ }
  E.cur = v; E.braking = true;
  const endPos = Math.min(dur(), pos + r * d / 2);
  pushHist({ ts: t, t0: t, p0: pos, r, f: (tt) => { const dt = clamp(tt - t, 0, d); return pos + r * dt - r * dt * dt / (2 * d); } });
  E.events.push({ t, kind: 'brake' });
  clearTimeout(E.brakeTimer);
  E.brakeTimer = setTimeout(() => {
    if (!E.braking) return;
    E.braking = false; S.playing = false; E.cur = null; S.pausePos = endPos;
    stopTicker(); updatePlayUI(); requestDraw(); emit('state');
  }, (t + d + dryLat() - now) * 1000 + 40);
}
async function spinUp(durSec) {
  if (!S.buffer || S.playing) return;
  const ctx = ensureCtx();
  if (ctx.state !== 'running') { try { await ctx.resume(); } catch (e) { /* gesture */ } }
  await Promise.race([S.stretchInit, sleep(3000)]);
  if (S.playing) return;
  let pos = S.pausePos;
  if (pos >= dur() - 0.5) pos = 0;
  const r = S.speed, d = durSec || 0.7, now = ctx.currentTime, t = now + 0.04;
  E.hist = [];
  const v = makeVoice(pos, t, 0.0001);
  fadeParam(v.g.gain, FADE_IN, t, 0.01);
  v.src.playbackRate.setValueAtTime(0.0001, t);
  v.src.playbackRate.linearRampToValueAtTime(r, t + d);
  const p1 = pos + r * d / 2;
  v.t0 = t + d; v.p0 = p1; v.r = r; v.lastT = t + d; v.nextIdx = firstBoundaryAfter(p1);
  pushHist({ ts: t, t0: t, p0: pos, r, f: (tt) => { const dt = clamp(tt - t, 0, d); return pos + r * dt * dt / (2 * d); } });
  v.h = pushHist({ ts: t + d, t0: t + d, p0: p1, r });
  E.cur = v; E.st = newChopState(lastBoundaryAtOrBefore(p1));
  const mg = S.G.master.gain;
  mg.cancelScheduledValues(now); mg.setValueAtTime(0, now); mg.setValueAtTime(1, t + dryLat());
  S.playing = true;
  startTicker(); tick(); updatePlayUI(); emit('state');
}
function spinback() {
  if (!S.playing || E.braking) return;
  endSlip(true);
  const ctx = S.ctx, now = ctx.currentTime, t = now + 0.02, p = posAt(t), W = Math.min(p, 4);
  for (const v of E.voices) killVoice(v, t, 0.008);
  const D0 = 1.2, r0 = 2.8, r1 = 0.04, K = D0 * (r0 - r1) / Math.log(r0 / r1);
  let travel = 0;
  if (W > 0.1) {
    const src = ctx.createBufferSource();
    src.buffer = reversedSlice(p, W);
    src.playbackRate.setValueAtTime(r0, t);
    src.playbackRate.exponentialRampToValueAtTime(r1, t + D0);
    const g = ctx.createGain(); g.gain.value = 0;
    fadeParam(g.gain, FADE_IN, t, 0.004);
    g.gain.setValueAtTime(1, t + D0 - 0.3);
    g.gain.linearRampToValueAtTime(0, t + D0);
    src.connect(g); g.connect(S.G.bus);
    src.start(t); src.stop(t + D0 + 0.02);
    travel = Math.min(W, K);
  }
  let back = Math.max(0, p - travel);
  if (S.beats) back = Math.max(0, S.beats[beatIndexAtOrBefore(back)] - PREROLL);
  E.braking = true; E.cur = null;
  pushHist({ ts: t, t0: t, p0: p, r: 0, f: (tt) => { const dt = clamp(tt - t, 0, D0); return Math.max(0, p - Math.min(travel, D0 * r0 * (1 - Math.pow(r1 / r0, dt / D0)) / Math.log(r0 / r1))); } });
  E.events.push({ t, kind: 'spinback' });
  clearTimeout(E.brakeTimer);
  E.brakeTimer = setTimeout(() => {
    if (!E.braking) return;
    E.braking = false; S.playing = false; S.pausePos = back;
    stopTicker(); updatePlayUI(); requestDraw(); emit('state');
  }, (t + D0 + dryLat() - now) * 1000 + 40);
}
function setCue(n) {
  if (!S.beats) return null;
  const pos = S.playing ? audiblePos() : S.pausePos;
  let i = beatIndexAtOrBefore(pos);
  if (i + 1 < S.beats.length && S.beats[i + 1] - pos < pos - S.beats[i]) i++;
  S.cues[n] = 2 * i;
  emit('cues');
  return S.cues[n];
}
function clearCue(n) { S.cues[n] = null; emit('cues'); }
function triggerCue(n) {
  const idx = S.cues[n];
  if (idx == null || !S.grid || idx >= S.grid.length) return;
  if (!S.playing) { seek(S.grid[idx]); play(); return; }
  if (E.braking) return;
  endSlip(true);
  E.st.cue = idx;
  tick();
}

// ------------------------------------------------------------------ loop
function setLoopAt(pos) {
  if (!S.beats) return;
  let bi = beatIndexAtOrBefore(pos);
  bi -= barPosOfBeat(bi);
  if (bi < 0) bi += 4;
  let startIdx = 2 * bi;
  const len = 8 * S.loopBars;
  // If the scheduler already ran past the first loop end, start the loop one bar later.
  if (S.playing && E.cur && E.cur.nextIdx > startIdx + len) startIdx += 8;
  const endIdx = Math.min(startIdx + len, S.grid.length - 1);
  if (endIdx <= startIdx) return;
  S.loop = { startIdx, endIdx };
  $('loopBtn').setAttribute('aria-pressed', 'true');
  requestDraw();
}
function clearLoop() {
  S.loop = null;
  $('loopBtn').setAttribute('aria-pressed', 'false');
  requestDraw();
}
function toggleLoop() {
  if (S.loop) clearLoop();
  else setLoopAt(S.playing ? audiblePos() : S.pausePos);
}

// ------------------------------------------------------------------ analysis (runs in a worker)
function analyzeCore(L, R, sr, onProgress) {
  const prog = onProgress || function () {};
  const n0 = L.length;

  // Deck peaks at 5 ms resolution, from the original channels.
  const bucket = Math.max(1, Math.round(sr / 200));
  const nb = Math.ceil(n0 / bucket);
  const deckPeak = new Float32Array(nb);
  for (let b = 0; b < nb; b++) {
    let m = 0;
    const e = Math.min(n0, (b + 1) * bucket);
    for (let i = b * bucket; i < e; i++) {
      const a = L[i] < 0 ? -L[i] : L[i];
      if (a > m) m = a;
      if (R) { const c = R[i] < 0 ? -R[i] : R[i]; if (c > m) m = c; }
    }
    deckPeak[b] = m;
  }
  prog(0.05);

  // Mono, then decimate by two for analysis.
  let x = new Float32Array(n0), peak = 1e-9;
  for (let i = 0; i < n0; i++) { const v = R ? 0.5 * (L[i] + R[i]) : L[i]; x[i] = v; const a = v < 0 ? -v : v; if (a > peak) peak = a; }
  let fs = sr;
  if (sr >= 32000) {
    const T = 15, H = 7, fc = 0.23, taps = new Float32Array(T);
    let s = 0;
    for (let t = 0; t < T; t++) {
      const m = t - H, sinc = m === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * m) / (Math.PI * m);
      taps[t] = sinc * (0.54 - 0.46 * Math.cos(2 * Math.PI * t / (T - 1)));
      s += taps[t];
    }
    for (let t = 0; t < T; t++) taps[t] /= s;
    const out = new Float32Array(n0 >> 1);
    for (let j = 0; j < out.length; j++) {
      const c = 2 * j; let acc = 0;
      for (let t = 0; t < T; t++) { const idx = c + t - H; if (idx >= 0 && idx < n0) acc += taps[t] * x[idx]; }
      out[j] = acc;
    }
    x = out; fs = sr / 2;
  }
  const inv = 1 / peak;
  for (let i = 0; i < x.length; i++) x[i] *= inv;
  prog(0.12);

  // STFT, 40 log-spaced bands.
  const N = 1024, half = N / 2;
  const hop = Math.max(64, Math.round(fs / 86.13));
  const fps = fs / hop;
  const nFrames = Math.floor(x.length / hop) + 1;
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
  const rev = new Uint32Array(N);
  for (let i = 0, bits = Math.log2(N); i < N; i++) { let r = 0, v = i; for (let b = 0; b < bits; b++) { r = (r << 1) | (v & 1); v >>= 1; } rev[i] = r; }
  const cosT = new Float64Array(half), sinT = new Float64Array(half);
  for (let i = 0; i < half; i++) { cosT[i] = Math.cos(-2 * Math.PI * i / N); sinT[i] = Math.sin(-2 * Math.PI * i / N); }
  const re = new Float64Array(N), im = new Float64Array(N);
  function fft() {
    for (let i = 0; i < N; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let size = 2; size <= N; size <<= 1) {
      const hs = size >> 1, step = N / size;
      for (let i = 0; i < N; i += size) {
        for (let j = 0, k = 0; j < hs; j++, k += step) {
          const a = i + j, b = a + hs;
          const tr = re[b] * cosT[k] - im[b] * sinT[k], ti = re[b] * sinT[k] + im[b] * cosT[k];
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        }
      }
    }
  }
  const NB = 40, fLo = 40, fHi = Math.min(11000, fs * 0.48);
  const edges = new Float64Array(NB + 1);
  for (let b = 0; b <= NB; b++) edges[b] = fLo * Math.pow(fHi / fLo, b / NB);
  const binBand = new Int16Array(half + 1).fill(-1);
  const centers = new Float64Array(NB);
  for (let b = 0; b < NB; b++) centers[b] = Math.sqrt(edges[b] * edges[b + 1]);
  for (let k = 1; k <= half; k++) {
    const f = k * fs / N;
    for (let b = 0; b < NB; b++) if (f >= edges[b] && f < edges[b + 1]) { binBand[k] = b; break; }
  }
  // Very low bands may contain no bins at this resolution; map them to the nearest bin.
  for (let b = 0; b < NB; b++) {
    let has = false;
    for (let k = 1; k <= half; k++) if (binBand[k] === b) { has = true; break; }
    if (!has) { const k = Math.max(1, Math.round(centers[b] * N / fs)); if (binBand[k] === -1) binBand[k] = b; }
  }
  const C = 1000 / (N * N / 16);
  const flux = new Float32Array(nFrames), kick = new Float32Array(nFrames), snare = new Float32Array(nFrames);
  const vocalF = new Float32Array(nFrames), rmsF = new Float32Array(nFrames), bright = new Float32Array(nFrames);
  const harmBands = [];
  for (let b = 0; b < NB; b++) if (centers[b] >= 100 && centers[b] <= 2000) harmBands.push(b);
  const harm = new Float32Array(nFrames * harmBands.length);
  const E = new Float64Array(NB), Lb = new Float32Array(NB), prevL = new Float32Array(NB);
  for (let t = 0; t < nFrames; t++) {
    const c = t * hop - half;
    let ss = 0;
    for (let i = 0; i < N; i++) { const idx = c + i; const v = idx >= 0 && idx < x.length ? x[idx] : 0; re[i] = v * win[i]; im[i] = 0; }
    for (let i = 0; i < hop; i++) { const idx = t * hop + i; if (idx < x.length) ss += x[idx] * x[idx]; }
    rmsF[t] = Math.sqrt(ss / hop);
    fft();
    E.fill(0);
    let tot = 0, hi = 0;
    for (let k = 1; k <= half; k++) {
      const p = re[k] * re[k] + im[k] * im[k];
      tot += p;
      if (k * fs / N >= 2000) hi += p;
      const b = binBand[k];
      if (b >= 0) E[b] += p;
    }
    bright[t] = tot > 0 ? hi / tot : 0;
    let fl = 0, kk = 0, sn = 0, voc = 0;
    for (let b = 0; b < NB; b++) {
      Lb[b] = Math.log1p(C * E[b]);
      const d = t > 0 ? Lb[b] - prevL[b] : 0;
      if (d > 0) {
        fl += d;
        if (centers[b] < 150) kk += d;
        else if ((centers[b] >= 150 && centers[b] < 400) || (centers[b] >= 1500 && centers[b] < 5000)) sn += d;
      }
      if (centers[b] >= 300 && centers[b] <= 3400) voc += E[b];
    }
    flux[t] = fl; kick[t] = kk; snare[t] = sn; vocalF[t] = Math.log1p(C * voc);
    for (let h = 0; h < harmBands.length; h++) harm[t * harmBands.length + h] = Lb[harmBands[h]];
    prevL.set(Lb);
    if ((t & 511) === 0) prog(0.12 + 0.6 * t / nFrames);
  }

  // Onset envelope: remove slow trend, half-wave rectify, unit variance.
  const o = new Float32Array(nFrames);
  {
    const w = Math.max(1, Math.round(fps * 0.25));
    let acc = 0;
    const pre = new Float64Array(nFrames + 1);
    for (let t = 0; t < nFrames; t++) { acc += flux[t]; pre[t + 1] = acc; }
    let s2 = 0;
    for (let t = 0; t < nFrames; t++) {
      const a = Math.max(0, t - w), b = Math.min(nFrames, t + w + 1);
      const m = (pre[b] - pre[a]) / (b - a);
      o[t] = Math.max(0, flux[t] - m);
      s2 += o[t] * o[t];
    }
    const sd = Math.sqrt(s2 / nFrames) || 1;
    for (let t = 0; t < nFrames; t++) o[t] /= sd;
  }
  prog(0.78);

  // Tempo. Autocorrelation alone confuses the beat with syncopated pulses (a 3/4-beat kick
  // pattern scores as high as the beat itself), so each candidate is scored on metrical
  // consistency: the true beat also repeats at 2 beats and at the bar (4 beats) and
  // subdivides into 8ths. Candidates are restricted to 70-150 BPM, the useful chop range.
  const lagLo = fps * 60 / 150, lagHi = fps * 60 / 70, acMax = Math.ceil(4 * lagHi) + 3;
  const ac = new Float64Array(acMax + 1);
  for (let l = 1; l <= acMax; l++) {
    let s = 0;
    for (let t = 0; t + l < nFrames; t++) s += o[t] * o[t + l];
    ac[l] = s / Math.max(1, nFrames - l);
  }
  const acAt = (v) => {
    const i = Math.floor(v), f = v - i;
    if (i + 1 > acMax) return 0;
    return Math.max(ac[i] * (1 - f) + ac[i + 1] * f, ac[Math.min(acMax, Math.round(v))]);
  };
  const cand = [];
  for (let l = lagLo; l <= lagHi; l += 0.25) {
    const bpmC = 60 * fps / l;
    const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpmC / 100) / 1.2, 2));
    cand.push([l, (acAt(l) + 0.5 * acAt(2 * l) + 0.5 * acAt(4 * l) + 0.25 * acAt(l / 2)) * prior]);
  }
  let bi = 0;
  for (let i = 1; i < cand.length; i++) if (cand[i][1] > cand[bi][1]) bi = i;
  let period = cand[bi][0];
  if (bi > 0 && bi < cand.length - 1) {
    const a = cand[bi - 1][1], b = cand[bi][1], c = cand[bi + 1][1], den = a - 2 * b + c;
    if (den < 0) period += 0.25 * 0.5 * (a - c) / den;
  }
  const bpm = 60 * fps / period;

  // Beat tracking by dynamic programming (Ellis 2007).
  const P = period;
  const gw = Math.round(P), sig = P / 32;
  const local = new Float32Array(nFrames);
  for (let t = 0; t < nFrames; t++) {
    let s = 0;
    for (let d = -gw; d <= gw; d++) { const i = t + d; if (i >= 0 && i < nFrames) s += o[i] * Math.exp(-0.5 * (d / sig) * (d / sig)); }
    local[t] = s;
  }
  const cum = new Float32Array(nFrames), back = new Int32Array(nFrames).fill(-1);
  const tight = 300, lo2 = Math.round(2 * P), hi2 = Math.round(P / 2);
  for (let t = 0; t < nFrames; t++) {
    let best = -Infinity, arg = -1;
    for (let p = Math.max(0, t - lo2); p <= t - hi2; p++) {
      const lr = Math.log((t - p) / P);
      const s = cum[p] - tight * lr * lr;
      if (s > best) { best = s; arg = p; }
    }
    cum[t] = local[t] + (arg >= 0 ? best : 0);
    back[t] = arg;
  }
  const peaks = [];
  for (let t = 1; t < nFrames - 1; t++) if (cum[t] > cum[t - 1] && cum[t] >= cum[t + 1]) peaks.push(t);
  let beatsF = [];
  if (peaks.length) {
    const vals = peaks.map((t) => cum[t]).sort((a, b) => a - b);
    const med = vals[vals.length >> 1];
    let end = peaks[peaks.length - 1];
    for (let i = peaks.length - 1; i >= 0; i--) if (cum[peaks[i]] > 0.5 * med) { end = peaks[i]; break; }
    for (let t = end; t >= 0; t = back[t]) beatsF.push(t);
    beatsF.reverse();
  }
  // Trim weak beats at the edges.
  if (beatsF.length > 4) {
    let s2 = 0; for (const b of beatsF) s2 += local[b] * local[b];
    const thr = 0.5 * Math.sqrt(s2 / beatsF.length);
    while (beatsF.length > 4 && local[beatsF[0]] < thr) beatsF.shift();
    while (beatsF.length > 4 && local[beatsF[beatsF.length - 1]] < thr) beatsF.pop();
  }
  prog(0.9);

  const OFFSET = 0; // frame centre to beat time (calibrated in tests)
  const D = n0 / sr;
  let beats = beatsF.map((f) => f / fps + OFFSET);
  let constant = false;
  if (beats.length >= 8) {
    // Robust straight-line fit: is this a steady (quantized) tempo?
    const iv = []; for (let i = 1; i < beats.length; i++) iv.push(beats[i] - beats[i - 1]);
    const sIv = iv.slice().sort((a, b) => a - b), medIv = sIv[sIv.length >> 1];
    const idx = beats.map((t) => Math.round((t - beats[0]) / medIv));
    let use = beats.map(() => true), a = beats[0], b = medIv;
    for (let pass = 0; pass < 3; pass++) {
      let n = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
      for (let i = 0; i < beats.length; i++) if (use[i]) { n++; sx += idx[i]; sy += beats[i]; sxx += idx[i] * idx[i]; sxy += idx[i] * beats[i]; }
      const den = n * sxx - sx * sx;
      if (n < 4 || den === 0) break;
      b = (n * sxy - sx * sy) / den; a = (sy - b * sx) / n;
      for (let i = 0; i < beats.length; i++) use[i] = Math.abs(beats[i] - (a + b * idx[i])) < 0.08 * b;
    }
    let r2 = 0, n = 0;
    for (let i = 0; i < beats.length; i++) if (use[i]) { const e = beats[i] - (a + b * idx[i]); r2 += e * e; n++; }
    const rms = Math.sqrt(r2 / Math.max(1, n));
    if (n >= 0.8 * beats.length && rms < 0.03 * b) {
      constant = true;
      const out = [];
      for (let k = Math.ceil((-0.03 - a) / b); a + b * k < D; k++) out.push(a + b * k);
      beats = out;
    }
  }
  if (!constant) {
    if (beats.length < 2) { const pd = 60 / bpm; beats = [0, pd]; }
    const pd0 = beats[1] - beats[0], pd1 = beats[beats.length - 1] - beats[beats.length - 2];
    const headIv = beats.length > 8 ? (beats[8] - beats[0]) / 8 : pd0;
    const tailIv = beats.length > 8 ? (beats[beats.length - 1] - beats[beats.length - 9]) / 8 : pd1;
    while (beats[0] - headIv >= 0) beats.unshift(beats[0] - headIv);
    while (beats[beats.length - 1] + tailIv < D) beats.push(beats[beats.length - 1] + tailIv);
  }
  while (beats.length && beats[0] < -0.03) beats.shift();
  if (beats.length && beats[0] < 0) beats[0] = 0;

  // Downbeat: kick on 1 (and 3), snare on 2 and 4, chord changes on 1.
  const nBeats = beats.length, HB = harmBands.length;
  const kb = new Float32Array(nBeats), sb = new Float32Array(nBeats), hb = new Float32Array(nBeats);
  const meanVec = (f0, f1) => {
    const v = new Float32Array(HB); let c = 0;
    for (let f = Math.max(0, f0); f < Math.min(nFrames, f1); f++) { c++; for (let h = 0; h < HB; h++) v[h] += harm[f * HB + h]; }
    if (c) for (let h = 0; h < HB; h++) v[h] /= c;
    return v;
  };
  let prevV = null;
  for (let i = 0; i < nBeats; i++) {
    const f = Math.round((beats[i] - OFFSET) * fps);
    let km = 0, sm = 0;
    for (let d = -2; d <= 2; d++) { const j = f + d; if (j >= 0 && j < nFrames) { if (kick[j] > km) km = kick[j]; if (snare[j] > sm) sm = snare[j]; } }
    kb[i] = km; sb[i] = sm;
    const fEnd = i + 1 < nBeats ? Math.round((beats[i + 1] - OFFSET) * fps) : f + Math.round(P);
    const v = meanVec(f, fEnd);
    if (prevV) { let d = 0; for (let h = 0; h < HB; h++) d += Math.abs(v[h] - prevV[h]); hb[i] = d; }
    prevV = v;
  }
  const norm = (arr) => { let s = 0; for (const v of arr) s += v; const m = s / Math.max(1, arr.length) || 1; for (let i = 0; i < arr.length; i++) arr[i] /= m; };
  norm(kb); norm(sb); norm(hb);
  let barPhase = 0, bestP = -Infinity;
  for (let p = 0; p < 4; p++) {
    let s = 0;
    for (let i = 0; i < nBeats; i++) {
      const pos = (((i - p) % 4) + 4) % 4;
      if (pos === 0) s += 1.0 * kb[i] - 0.6 * sb[i] + 0.8 * hb[i];
      else if (pos === 2) s += 0.5 * kb[i] - 0.6 * sb[i] + 0.2 * hb[i];
      else s += -0.4 * kb[i] + 0.8 * sb[i];
    }
    if (s > bestP) { bestP = s; barPhase = p; }
  }

  // Waveform colour: share of energy above 2 kHz, per deck bucket.
  const deckBright = new Uint8Array(nb);
  for (let b = 0; b < nb; b++) {
    const f = Math.min(nFrames - 1, Math.round((b * bucket / sr) * fps));
    deckBright[b] = Math.min(255, Math.round(Math.sqrt(bright[f]) * 255));
  }
  prog(1);
  return {
    bpm: nBeats > 1 ? 60 * (nBeats - 1) / (beats[nBeats - 1] - beats[0]) : bpm,
    beats: Float64Array.from(beats), barPhase, constant,
    deckPeak, deckBright, deckRes: bucket / sr,
    rmsF, vocalF, fps,
  };
}

function workerMain() {
  self.onmessage = (e) => {
    const { L, R, sr } = e.data;
    const res = analyzeCore(L, R, sr, (p) => self.postMessage({ progress: p }));
    self.postMessage({ result: res }, [res.beats.buffer, res.deckPeak.buffer, res.deckBright.buffer, res.rmsF.buffer, res.vocalF.buffer]);
  };
}

function analyze(buffer, onProgress) {
  const L = buffer.getChannelData(0).slice();
  const R = buffer.numberOfChannels > 1 ? buffer.getChannelData(1).slice() : null;
  const sr = buffer.sampleRate;
  return new Promise((resolve) => {
    let worker = null, done = false, watchdog = 0;
    const pet = () => { clearTimeout(watchdog); watchdog = setTimeout(fallback, 10000); };
    const fallback = () => {
      clearTimeout(watchdog);
      if (done) return;
      done = true;
      if (worker) worker.terminate();
      setTimeout(() => resolve(analyzeCore(L, R, sr, onProgress)), 10);
    };
    try {
      const src = analyzeCore.toString() + ';(' + workerMain.toString() + ')();';
      worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
      worker.onmessage = (e) => {
        if (done) return;
        if (e.data.progress != null) { pet(); onProgress && onProgress(e.data.progress); return; }
        done = true; clearTimeout(watchdog); worker.terminate(); resolve(e.data.result);
      };
      worker.onerror = (e) => { e.preventDefault && e.preventDefault(); fallback(); };
      // Send copies so the fallback path still has the samples if the worker dies.
      const Lc = L.slice(), Rc = R ? R.slice() : null;
      worker.postMessage({ L: Lc, R: Rc, sr }, [Lc.buffer].concat(Rc ? [Rc.buffer] : []));
      pet();
    } catch (err) {
      fallback();
    }
  });
}

// ------------------------------------------------------------------ loading
function setStatus(msg, kind) {
  const el = $('status');
  el.textContent = msg || '';
  el.className = 'status' + (kind ? ' ' + kind : '');
}
function decode(ab) {
  return new Promise((res, rej) => {
    const p = S.ctx.decodeAudioData(ab, res, rej);
    if (p && typeof p.then === 'function') p.then(res, rej);
  });
}
function cleanTitle(name) {
  return (name || 'Untitled').replace(/\.[a-z0-9]{2,4}$/i, '').replace(/[_]+/g, ' ').trim() || 'Untitled';
}

async function useBuffer(buf, title, isDemo, opts) {
  opts = opts || {};
  const token = ++S.loadToken;
  if (S.playing) pause();
  if (S.rec) await stopRecord();
  S.buffer = buf; S.title = title; S.isDemo = !!isDemo;
  S.songId = opts.songId || null; S.source = opts.source || null;
  S.cues = [null, null, null, null]; S.gridEdit = { scale: 1, barPhase: null };
  {
    const a = buf.getChannelData(0), b = buf.numberOfChannels > 1 ? buf.getChannelData(1) : a, m = new Float32Array(a.length);
    for (let i = 0; i < a.length; i++) m[i] = 0.5 * (a[i] + b[i]);
    S.mono = m;
  }
  S.pausePos = 0; S.loop = null; S.an = null; S.result = null;
  $('result').hidden = true;
  $('loopBtn').setAttribute('aria-pressed', 'false');
  $('trackTitle').textContent = title;
  setStatus('Finding the beat…');
  requestDraw();
  const an = opts.analysis || await analyze(buf, (p) => { if (token === S.loadToken) setStatus('Finding the beat… ' + Math.round(p * 100) + '%'); });
  if (token !== S.loadToken) return false;
  S.an = an; S.beats = an.beats; S.barPhase = an.barPhase;
  S.seed = (Math.random() * 1e9) | 0;
  buildGrid();
  overviewCache = null;
  updateSpeedUI();
  setStatus(isDemo
    ? 'Built-in demo beat loaded. Hit Screw it, or open your own track.'
    : 'Loaded "' + title + '" · ' + S.bpm.toFixed(1) + ' BPM' + (an.constant ? '' : ' (live tempo)'), isDemo ? '' : 'ok');
  requestDraw();
  emit('track', { songId: S.songId, title, isDemo: !!isDemo, analysis: an, fromCache: !!opts.analysis, source: S.source });
  emit('tempo');
  return true;
}

async function loadArrayBuffer(ab, title, source) {
  ensureCtx();
  setStatus('Decoding…');
  let buf;
  try { buf = await decode(ab); }
  catch (e) {
    setStatus("This browser can't decode that file. Try mp3, m4a, wav or flac.", 'err');
    return;
  }
  if (!buf || buf.duration < 1) { setStatus('That file has no usable audio.', 'err'); return; }
  await useBuffer(buf, title, false, { source });
}

async function loadFile(file) {
  if (!file) return;
  $('iaPick').hidden = true;
  setStatus('Reading ' + file.name + '…');
  try { await loadArrayBuffer(await file.arrayBuffer(), cleanTitle(file.name), { blob: file, name: file.name, kind: 'file', mime: file.type || '' }); }
  catch (e) { setStatus("Couldn't read that file.", 'err'); }
}

function blockedMsg() {
  return inArtifact()
    ? "This hosted copy of Chop Shop can't reach other websites. Download the file, then drop it here."
    : 'That site blocked the download. Save the file to your device, then drop it here.';
}

// Download a media file. Throws an Error whose message is written for the person using the app.
async function fetchBytes(href, onProgress) {
  let res;
  try { res = await fetch(href, { mode: 'cors' }); }
  catch (e) { throw new Error(blockedMsg()); }
  if (!res.ok) throw new Error('The site answered ' + res.status + '. Check the link.');
  const ct = res.headers.get('content-type') || '';
  if (/text\/html/i.test(ct)) throw new Error('That link is a web page, not a media file. Use a direct link to the mp3, mp4 or other file.');
  const total = +res.headers.get('content-length') || 0;
  if (!(res.body && res.body.getReader)) return { ab: await res.arrayBuffer(), ct };
  const reader = res.body.getReader(), parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
    if (onProgress) onProgress(total ? Math.round(100 * got / total) + '%' : (got / 1048576).toFixed(1) + ' MB');
  }
  const u8 = new Uint8Array(got); let o = 0;
  for (const p of parts) { u8.set(p, o); o += p.length; }
  return { ab: u8.buffer, ct };
}
async function fetchMedia(href, title) {
  setStatus('Downloading…');
  let got;
  try { got = await fetchBytes(href, (p) => setStatus('Downloading… ' + p)); }
  catch (e) { setStatus(e.message, 'err'); return; }
  // Keep a copy of the bytes (decoding detaches the buffer) so the track can be saved to Songs.
  const blob = new Blob([got.ab], { type: got.ct });
  await loadArrayBuffer(got.ab, title, { blob, name: title, kind: 'link', url: href, mime: got.ct });
}

const AUDIO_RE = /\.(mp3|ogg|oga|opus|flac|wav|m4a|mp4|aac|m4v|webm)$/i;
async function loadArchiveItem(id, wantFile) {
  setStatus('Looking up the archive.org item…');
  let meta;
  try { meta = await (await fetch('https://archive.org/metadata/' + encodeURIComponent(id))).json(); }
  catch (e) { setStatus(blockedMsg(), 'err'); return; }
  const files = (meta && meta.files) || [];
  const rank = (f) => (/mp3/i.test(f.format || f.name) ? 0 : /flac/i.test(f.name) ? 1 : /ogg/i.test(f.name) ? 2 : 3);
  const byBase = new Map();
  for (const f of files) {
    if (!AUDIO_RE.test(f.name) || /_sample|spectrogram/i.test(f.name)) continue;
    const base = f.name.replace(AUDIO_RE, '').replace(/_vbr$|_64kb$|_128kb$/i, '');
    const prev = byBase.get(base);
    if (!prev || rank(f) < rank(prev)) byBase.set(base, f);
  }
  let tracks = Array.from(byBase.values()).sort((a, b) => (parseInt(a.track, 10) || 0) - (parseInt(b.track, 10) || 0) || a.name.localeCompare(b.name));
  if (!tracks.length) { setStatus('No playable audio in that archive.org item.', 'err'); return; }
  const urlFor = (f) => 'https://archive.org/download/' + encodeURIComponent(id) + '/' + f.name.split('/').map(encodeURIComponent).join('/');
  const titleFor = (f) => f.title || cleanTitle(f.name.split('/').pop());
  let pick = tracks[0];
  if (wantFile) pick = files.find((f) => f.name === wantFile) || pick;
  const sel = $('iaPick');
  if (tracks.length > 1) {
    sel.innerHTML = '';
    tracks.forEach((f, i) => {
      const o = document.createElement('option');
      o.value = String(i);
      o.textContent = (i + 1) + '. ' + titleFor(f);
      if (f === pick) o.selected = true;
      sel.appendChild(o);
    });
    sel.onchange = () => { const f = tracks[+sel.value]; fetchMedia(urlFor(f), titleFor(f)); };
    sel.hidden = false;
  } else sel.hidden = true;
  await fetchMedia(urlFor(pick), titleFor(pick));
}

async function loadUrl(raw) {
  const text = (raw || '').trim();
  if (!text) { setStatus('Paste a link first.', 'err'); return; }
  if (/^(https?:\/\/)?([a-z0-9-]+\.)?(youtube\.com|youtu\.be)\//i.test(text)) {
    setStatus("YouTube links aren't supported. Save the audio as a file first, then drop it here.", 'err');
    return;
  }
  let u;
  try { u = new URL(/^https?:\/\//i.test(text) ? text : 'https://' + text); }
  catch (e) { setStatus("That doesn't look like a link.", 'err'); return; }
  $('iaPick').hidden = true;
  const m = /(^|\.)archive\.org$/i.test(u.hostname) && u.pathname.match(/^\/(details|download)\/([^/]+)\/?(.*)$/);
  if (m && (m[1] === 'details' || !m[3] || !AUDIO_RE.test(m[3]))) {
    await loadArchiveItem(decodeURIComponent(m[2]), m[1] === 'details' && m[3] ? decodeURIComponent(m[3]) : '');
    return;
  }
  const name = decodeURIComponent(u.pathname.split('/').pop() || u.hostname);
  await fetchMedia(u.href, cleanTitle(name));
}

// ------------------------------------------------------------------ demo beat
// The demo is rendered one bar at a time: one big render keeps every note's nodes alive for the
// whole minute and took about 10 s; twenty small renders take a fraction of that.
async function makeDemo(sr) {
  const bpm = 90, beat = 60 / bpm, bar = 4 * beat, bars = 20, D = bars * bar + 1.5, TAIL = 1.2;
  const mkBuf = (ch, n) => (typeof AudioBuffer === 'function' ? new AudioBuffer({ numberOfChannels: ch, length: n, sampleRate: sr }) : new OfflineAudioContext(ch, n, sr).createBuffer(ch, n, sr));
  let oc = null, out = null;   // the current bar's render
  const noise = mkBuf(1, sr);
  { const d = noise.getChannelData(0); let s = 12345; for (let i = 0; i < d.length; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; d[i] = s / 0x3fffffff - 1; } }
  const env = (g, t, a, peak, dec) => { g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(peak, t + a); g.gain.exponentialRampToValueAtTime(0.0008, t + a + dec); };
  const kickAt = (t) => {
    const o = oc.createOscillator(), g = oc.createGain();
    o.frequency.setValueAtTime(130, t); o.frequency.exponentialRampToValueAtTime(42, t + 0.14);
    env(g, t, 0.002, 1.0, 0.42); o.connect(g); g.connect(out); o.start(t); o.stop(t + 0.5);
  };
  const snareAt = (t) => {
    const n = oc.createBufferSource(); n.buffer = noise;
    const bp = oc.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 2200; bp.Q.value = 0.7;
    const g = oc.createGain(); env(g, t, 0.001, 0.55, 0.2);
    n.connect(bp); bp.connect(g); g.connect(out); n.start(t, Math.random() * 0.5); n.stop(t + 0.3);
    const o = oc.createOscillator(), g2 = oc.createGain(); o.type = 'triangle'; o.frequency.value = 185;
    env(g2, t, 0.001, 0.45, 0.12); o.connect(g2); g2.connect(out); o.start(t); o.stop(t + 0.2);
  };
  const hatAt = (t, v) => {
    const n = oc.createBufferSource(); n.buffer = noise;
    const hp = oc.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 7500;
    const g = oc.createGain(); env(g, t, 0.001, 0.16 * v, 0.045);
    n.connect(hp); hp.connect(g); g.connect(out); n.start(t, Math.random() * 0.5); n.stop(t + 0.08);
  };
  const hz = (midi) => 440 * Math.pow(2, (midi - 69) / 12);
  const chords = [[53, 56, 60, 63, 67], [49, 53, 56, 60], [46, 49, 53, 56, 60], [48, 52, 55, 58]]; // Fm9 Dbmaj7 Bbm9 C7
  const roots = [41, 37, 34, 36];
  const keyAt = (t, midi, len, v) => {
    for (const [mult, amp] of [[1, 1], [2, 0.25], [3, 0.08]]) {
      const o = oc.createOscillator(), g = oc.createGain();
      o.frequency.value = hz(midi) * mult; o.detune.value = (Math.random() - 0.5) * 6;
      env(g, t, 0.006, 0.06 * v * amp, len);
      const p = oc.createStereoPanner(); p.pan.value = (midi % 7 - 3) / 8;
      o.connect(g); g.connect(p); p.connect(out); o.start(t); o.stop(t + len + 0.1);
    }
  };
  const bassAt = (t, midi, len) => {
    const o = oc.createOscillator(), g = oc.createGain(), lp = oc.createBiquadFilter();
    o.type = 'sawtooth'; o.frequency.value = hz(midi);
    lp.type = 'lowpass'; lp.frequency.value = 260;
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(0.42, t + 0.01); g.gain.setValueAtTime(0.42, t + len - 0.05); g.gain.linearRampToValueAtTime(0, t + len);
    o.connect(lp); lp.connect(g); g.connect(out); o.start(t); o.stop(t + len + 0.02);
  };
  // A sung-sounding lead: sawtooth through two vowel formants, with vibrato.
  const voiceAt = (t, midi, len) => {
    const o = oc.createOscillator(); o.type = 'sawtooth'; o.frequency.value = hz(midi);
    const lfo = oc.createOscillator(), lg = oc.createGain(); lfo.frequency.value = 5.3; lg.gain.value = 14;
    lfo.connect(lg); lg.connect(o.detune);
    const f1 = oc.createBiquadFilter(), f2 = oc.createBiquadFilter(); f1.type = f2.type = 'bandpass';
    f1.frequency.value = 720; f1.Q.value = 6; f2.frequency.value = 1150; f2.Q.value = 7;
    const g = oc.createGain();
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(0.5, t + 0.04); g.gain.setValueAtTime(0.5, t + len * 0.8); g.gain.linearRampToValueAtTime(0, t + len);
    o.connect(f1); o.connect(f2); f1.connect(g); f2.connect(g); g.connect(out);
    o.start(t); o.stop(t + len + 0.05); lfo.start(t); lfo.stop(t + len + 0.05);
  };
  const melody = [[0, 72, 0.9], [1, 70, 0.4], [1.5, 68, 0.4], [2, 67, 1.6], [4, 68, 0.9], [5, 67, 0.4], [5.5, 65, 0.4], [6, 63, 1.8], [8, 65, 0.9], [9, 67, 0.9], [10, 68, 0.9], [11, 70, 0.9], [12, 72, 1.4], [14, 67, 1.8]];
  const renders = [];
  for (let b = 0; b < bars; b++) {
    oc = new OfflineAudioContext(2, Math.ceil((bar + TAIL) * sr), sr);
    out = oc.createGain(); out.gain.value = 0.8; out.connect(oc.destination);
    const t0 = 0, ch = b % 4, full = b >= 2 && b < 18;
    for (const n of chords[ch]) keyAt(t0, n + 12, bar * 0.95, b >= 18 ? 0.6 : 1);
    for (let e = 0; e < 8; e++) { const sw = e % 2 ? beat * 0.08 : 0; if (b >= 1 && b < 19) hatAt(t0 + e * beat / 2 + sw, e % 2 ? 0.6 : 1); }
    if (full) {
      for (const s of [0, 7, 10]) kickAt(t0 + s * beat / 4);
      snareAt(t0 + beat); snareAt(t0 + 3 * beat);
      bassAt(t0, roots[ch], beat * 1.5); bassAt(t0 + beat * 1.75, roots[ch], beat * 0.5); bassAt(t0 + beat * 2.5, roots[ch] + 12, beat * 1.2);
    }
    if (b >= 6 && b < 18) {
      const phraseBar = (b - 6) % 4;
      for (const [beatPos, midi, len] of melody) if (Math.floor(beatPos / 4) === phraseBar) voiceAt(t0 + (beatPos % 4) * beat, midi, len * beat);
    }
    renders.push(oc.startRendering());
  }
  const parts = await Promise.all(renders);
  const total = Math.ceil(D * sr), mix = mkBuf(2, total);
  parts.forEach((part, b) => {
    const off = Math.round(b * bar * sr);
    for (let c = 0; c < 2; c++) {
      const src = part.getChannelData(c), dst = mix.getChannelData(c), n = Math.min(src.length, total - off);
      for (let i = 0; i < n; i++) dst[off + i] += src[i];
    }
  });
  return mix;
}
// The demo buffer and its analysis are kept once made, so reopening the demo (on either deck,
// or when the queue or Play next reaches it) is instant.
let demoCache = null;
function demoBuffer() {
  ensureCtx();
  if (!demoCache) demoCache = { buffer: makeDemo(S.ctx.sampleRate), analysis: null };
  return demoCache.buffer;
}

// ------------------------------------------------------------------ drawing
let deckCanvas, overCanvas, dctx, octx, overviewCache = null, drawPending = false;
let COL = {};
function readColors() {
  const cs = getComputedStyle(document.documentElement);
  for (const k of ['well', 'line', 'lean', 'lean-hi', 'lean-deep', 'fg', 'muted', 'dim', 'vfd', 'rec', 'panel-2']) COL[k] = cs.getPropertyValue('--' + k).trim();
  // Waveform ramp: deep purple (bass-heavy) to lilac (bright).
  COL.ramp = [];
  const a = hexRgb(COL['lean-deep'] || '#5b1fa8'), b = hexRgb(COL['lean-hi'] || '#c9a0ff');
  for (let i = 0; i < 16; i++) {
    const t = i / 15;
    COL.ramp.push('rgb(' + Math.round(a[0] + (b[0] - a[0]) * t) + ',' + Math.round(a[1] + (b[1] - a[1]) * t) + ',' + Math.round(a[2] + (b[2] - a[2]) * t) + ')');
  }
}
function hexRgb(h) { h = h.replace('#', ''); if (h.length === 3) h = h.split('').map((c) => c + c).join(''); const n = parseInt(h, 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
function sizeCanvas(c) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.max(1, Math.round(c.clientWidth * dpr)), h = Math.max(1, Math.round(c.clientHeight * dpr));
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; return true; }
  return false;
}
function requestDraw() { drawPending = true; }

function drawDeck(pos) {
  const c = deckCanvas, g = dctx, W = c.width, H = c.height;
  g.fillStyle = COL.well; g.fillRect(0, 0, W, H);
  if (!S.an) {
    g.fillStyle = COL.dim; g.font = Math.round(H * 0.18) + 'px VT323, monospace'; g.textAlign = 'center';
    g.fillText(S.buffer ? 'FINDING THE BEAT…' : 'LOAD A TRACK', W / 2, H / 2 + H * 0.06);
    return;
  }
  const dpr = W / Math.max(1, c.clientWidth);
  const beatLen = 60 / (S.bpm || 90), win = clamp(beatLen * 8, 3, 12), pps = W / win, left = pos - win * 0.4;
  const pk = S.an.deckPeak, br = S.an.deckBright, res = S.an.deckRes, D = dur();
  const mid = H / 2, amp = H / 2 - 6 * dpr, bw = Math.max(2, Math.round(2 * dpr)), step = bw + Math.max(1, Math.round(dpr));
  // loop region
  if (S.loop) {
    const a = (S.gridRaw[S.loop.startIdx] - left) * pps, b = (S.gridRaw[S.loop.endIdx] - left) * pps;
    g.fillStyle = COL['lean-deep']; g.globalAlpha = 0.35; g.fillRect(a, 0, b - a, H); g.globalAlpha = 1;
  }
  // the region being repeated right now
  if (S.playing && E.st && E.st.repeat) {
    const a = (S.gridRaw[E.st.repeat.target] - left) * pps, b = (S.gridRaw[E.st.repeat.k] - left) * pps;
    g.fillStyle = COL.lean; g.globalAlpha = 0.18; g.fillRect(a, 0, b - a, H); g.globalAlpha = 1;
  }
  for (let x = 0; x < W; x += step) {
    const t0 = left + x / pps, t1 = left + (x + step) / pps;
    if (t1 < 0 || t0 > D) continue;
    const b0 = Math.max(0, Math.floor(t0 / res)), b1 = Math.min(pk.length - 1, Math.ceil(t1 / res));
    let m = 0, bs = 0, n = 0;
    for (let b = b0; b <= b1; b++) { if (pk[b] > m) m = pk[b]; bs += br[b]; n++; }
    const h = Math.max(1, Math.pow(m, 0.75) * amp);
    const ci = clamp(Math.round((bs / Math.max(1, n)) / 255 * 15 * 1.6), 0, 15);
    g.fillStyle = COL.ramp[ci];
    g.globalAlpha = t0 < pos ? 0.55 : 1;
    g.fillRect(x, mid - h, bw, 2 * h);
  }
  g.globalAlpha = 1;
  // beat grid
  const bts = S.beats;
  let i = Math.max(0, beatIndexAtOrBefore(Math.max(0, left)) - 1);
  g.font = Math.round(15 * dpr) + 'px VT323, monospace'; g.textAlign = 'left';
  for (; i < bts.length && bts[i] <= left + win; i++) {
    const x = Math.round((bts[i] - left) * pps);
    if (x < -2) continue;
    const isBar = barPosOfBeat(i) === 0;
    g.fillStyle = isBar ? COL['lean-hi'] : COL.dim;
    if (isBar) {
      g.globalAlpha = 0.85; g.fillRect(x, 0, Math.max(1, Math.round(dpr)), H); g.globalAlpha = 1;
      g.fillText(String(Math.floor((i - S.barPhase) / 4) + 1), x + 4 * dpr, 14 * dpr);
    } else {
      g.fillRect(x, 0, Math.max(1, Math.round(dpr)), 7 * dpr);
      g.fillRect(x, H - 7 * dpr, Math.max(1, Math.round(dpr)), 7 * dpr);
    }
  }
  // playhead
  g.fillStyle = COL.fg; g.fillRect(Math.round(W * 0.4) - Math.round(dpr), 0, Math.max(2, Math.round(2 * dpr)), H);
}

function overviewData(W) {
  if (overviewCache && overviewCache.W === W) return overviewCache;
  const pk = S.an.deckPeak, n = pk.length, cols = new Float32Array(W);
  for (let x = 0; x < W; x++) {
    const a = Math.floor(x * n / W), b = Math.max(a + 1, Math.floor((x + 1) * n / W));
    let m = 0; for (let i = a; i < b; i++) if (pk[i] > m) m = pk[i];
    cols[x] = m;
  }
  overviewCache = { W, cols };
  return overviewCache;
}
function drawOverview(pos) {
  const c = overCanvas, g = octx, W = c.width, H = c.height;
  g.fillStyle = COL.well; g.fillRect(0, 0, W, H);
  if (!S.an) return;
  const D = dur(), { cols } = overviewData(W), px = (pos / D) * W, mid = H / 2;
  if (S.loop) {
    const a = S.gridRaw[S.loop.startIdx] / D * W, b = S.gridRaw[S.loop.endIdx] / D * W;
    g.fillStyle = COL['lean-deep']; g.globalAlpha = 0.6; g.fillRect(a, 0, b - a, H); g.globalAlpha = 1;
  }
  for (let x = 0; x < W; x++) {
    const h = Math.max(1, Math.pow(cols[x], 0.8) * (mid - 3));
    g.fillStyle = x < px ? COL['lean-hi'] : COL['lean-deep'];
    g.fillRect(x, mid - h, 1, 2 * h);
  }
  // phrase ticks every 4 bars
  const bts = S.beats, dpr = W / Math.max(1, c.clientWidth);
  g.fillStyle = COL.dim;
  for (let i = 0; i < bts.length; i++) if (mod(i - S.barPhase, 16) === 0) g.fillRect(Math.round(bts[i] / D * W), H - 4 * dpr, Math.max(1, Math.round(dpr)), 4 * dpr);
  g.fillStyle = COL.fg; g.fillRect(Math.round(px) - Math.round(dpr), 0, Math.max(2, Math.round(2 * dpr)), H);
}

let lastFlashIdx = 0, lastDeckDraw = 0;
// Phones (coarse pointer) redraw the deck at 30 fps to save battery; desktops at full rate.
const deckGap = window.matchMedia && window.matchMedia('(pointer: coarse)').matches ? 1000 / 30 : 0;
function frame(ts) {
  requestAnimationFrame(frame);
  if (document.hidden) return;
  const resized = sizeCanvas(deckCanvas) | sizeCanvas(overCanvas);
  if (resized) overviewCache = null;
  if (!resized && !drawPending && ts - lastDeckDraw < deckGap - 1) return;
  if (S.playing || drawPending || resized) {
    lastDeckDraw = ts;
    drawPending = false;
    const pos = audiblePos();
    drawDeck(pos);
    drawOverview(pos);
    $('timeRead').textContent = fmtTime(pos) + ' / ' + fmtTime(dur());
    if (S.rec) $('recBtn').lastChild.textContent = ' Stop ' + fmtTime((performance.now() - S.rec.t0) / 1000);
    // flash on audible chops
    if (S.playing && S.ctx) {
      const tA = S.ctx.currentTime - dryLat() - outLat();
      for (const ev of E.events) {
        if (!ev.shown && ev.t <= tA) {
          ev.shown = true;
          if (ev.kind !== 'loop') { const f = $('flash'); f.classList.add('on'); clearTimeout(lastFlashIdx); lastFlashIdx = setTimeout(() => f.classList.remove('on'), 70); }
        }
      }
    }
  }
}

// ------------------------------------------------------------------ UI state
function pressOnly(groupId, attr, value) {
  document.querySelectorAll('#' + groupId + ' .btn').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset[attr] === String(value))));
}
const CHOP_SUB = { 1: 'repeats last ½ beat', 2: 'repeats last beat', 4: 'repeats last 2 beats', 8: 'repeats last bar', 16: 'repeats last 2 bars' };
function updateSpeedUI() {
  const pct = S.speed * 100;
  $('speed').value = String(pct);
  const eff = S.bpm ? (S.bpm * S.speed).toFixed(1) : '--';
  const zone = S.speed >= 0.6 && S.speed <= 0.75 ? 'screw zone' : S.speed >= 0.995 ? 'original' : 'slowed';
  $('speedRead').innerHTML = '';
  $('speedRead').append(document.createTextNode((Math.round(pct * 2) / 2) + '% '));
  const sm = document.createElement('small'); sm.textContent = '· ' + zone; $('speedRead').append(sm);
  $('speed').setAttribute('aria-valuetext', Math.round(pct) + ' percent, ' + zone);
  $('bpmVal').textContent = eff;
  updatePitchUI();
  matchPreset();
}
function updatePitchUI() {
  $('pitch').value = String(S.pitch);
  const p = S.pitch;
  $('pitchRead').textContent = (p > 0 ? '+' : p < 0 ? '−' : '') + Math.abs(p) + ' st';
  pressOnly('octave', 'oct', S.octave);
  pressOnly('keyMode', 'key', S.keyLock ? 'lock' : 'vinyl');
  const net = (S.keyLock ? 0 : 12 * Math.log2(S.speed)) + S.pitch + 12 * S.octave;
  if (!S.stretchFailed) {
    const nk = (net > 0.05 ? '+' : net < -0.05 ? '−' : '') + Math.abs(net).toFixed(1);
    $('keyHint').innerHTML = '';
    $('keyHint').append(document.createTextNode(S.keyLock ? 'Speed changes tempo only. Pitch stays put. Net key: ' : 'Pitch drops with speed, like a slowed turntable. Net key: '));
    const b = document.createElement('b'); b.textContent = nk; $('keyHint').append(b, document.createTextNode(' st'));
  }
  emit('settings');
}
function updateChopUI() {
  pressOnly('chopLen', 'steps', S.chopSteps);
  $('chopSub').textContent = CHOP_SUB[S.chopSteps];
  $('autoBtn').setAttribute('aria-pressed', String(S.autochop));
  $('autoBtn').textContent = S.autochop ? 'On' : 'Off';
  $('intensity').value = String(Math.round(S.intensity * 100));
  $('intRead').textContent = String(Math.round(S.intensity * 100));
  pressOnly('chopStyle', 'style', S.style);
  matchPreset();
  emit('settings');
}
function updatePlayUI() {
  $('playIco').className = S.playing ? 'pause-ico' : 'play-ico';
  $('playTxt').textContent = S.playing ? 'Pause' : 'Play';
  $('playBtn').setAttribute('aria-label', S.playing ? 'Pause' : 'Play');
}
function matchPreset() {
  let hit = null;
  for (const [name, p] of Object.entries(PRESETS)) {
    if (Math.abs(p.speed - S.speed) < 0.003 && p.pitch === S.pitch && p.octave === S.octave && p.keyLock === S.keyLock && p.autochop === S.autochop
      && (!p.autochop || (p.style === S.style && Math.abs(p.intensity - S.intensity) < 0.006))) { hit = name; break; }
  }
  document.querySelectorAll('.presets .btn').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.preset === hit)));
}
function getSettings() {
  return { speed: S.speed, pitch: S.pitch, octave: S.octave, keyLock: S.keyLock, chopSteps: S.chopSteps, autochop: S.autochop, intensity: S.intensity, style: S.style };
}
function applySettings(o) {
  if (!o) return;
  if (typeof o.pitch === 'number') S.pitch = clamp(o.pitch, -12, 12);
  if (typeof o.octave === 'number') S.octave = clamp(Math.round(o.octave), -1, 1);
  if (typeof o.keyLock === 'boolean') S.keyLock = o.keyLock;
  if ([1, 2, 4, 8, 16].includes(o.chopSteps)) S.chopSteps = o.chopSteps;
  if (typeof o.autochop === 'boolean') S.autochop = o.autochop;
  if (typeof o.intensity === 'number') S.intensity = clamp(o.intensity, 0, 1);
  if (o.style === 'screw' || o.style === 'watts') S.style = o.style;
  setRate(typeof o.speed === 'number' ? clamp(o.speed, 0.5, 1) : S.speed);
  updateChopUI();
}
function applyPreset(name) {
  const p = PRESETS[name];
  S.pitch = p.pitch; S.octave = p.octave; S.keyLock = p.keyLock;
  S.autochop = p.autochop; S.intensity = p.intensity; S.style = p.style; S.chopSteps = p.chopSteps;
  setRate(p.speed);
  updateChopUI();
}

// ------------------------------------------------------------------ export: encoders
// Export work runs in short slices that hand the main thread back every ~12 ms, so playback
// (and the chop scheduler) keeps going smoothly while a file is being written, even on phones.
async function sliced(n, step, fn) {
  let last = performance.now();
  for (let i = 0; i < n; i += step) {
    fn(i, Math.min(n, i + step));
    if (performance.now() - last > 12) { await yieldUI(); last = performance.now(); }
  }
}
async function interleave16(chs, n) {
  const L = chs[0], R = chs[1] || chs[0], out = new Int16Array(n * 2);
  let s1 = 1, s2 = 7;
  await sliced(n, 32768, (a, b) => { for (let i = a; i < b; i++) {
    // TPDF dither
    s1 = (s1 * 16807) % 2147483647; s2 = (s2 * 48271) % 2147483647;
    const d = (s1 / 2147483647 - s2 / 2147483647);
    out[2 * i] = clamp(Math.round(L[i] * 32767 + d), -32768, 32767);
    s1 = (s1 * 16807) % 2147483647; s2 = (s2 * 48271) % 2147483647;
    const d2 = (s1 / 2147483647 - s2 / 2147483647);
    out[2 * i + 1] = clamp(Math.round(R[i] * 32767 + d2), -32768, 32767);
  } });
  return out;
}
// 24-bit PCM, little-endian, three bytes per sample, with the same TPDF dither at the 24-bit step.
async function interleave24(chs, n) {
  const L = chs[0], R = chs[1] || chs[0], out = new Uint8Array(n * 6);
  let s1 = 1, s2 = 7;
  const put = (o, x) => { out[o] = x & 255; out[o + 1] = (x >> 8) & 255; out[o + 2] = (x >> 16) & 255; };
  await sliced(n, 32768, (a, b) => { for (let i = a; i < b; i++) {
    s1 = (s1 * 16807) % 2147483647; s2 = (s2 * 48271) % 2147483647;
    put(6 * i, clamp(Math.round(L[i] * 8388607 + (s1 - s2) / 2147483647), -8388608, 8388607));
    s1 = (s1 * 16807) % 2147483647; s2 = (s2 * 48271) % 2147483647;
    put(6 * i + 3, clamp(Math.round(R[i] * 8388607 + (s1 - s2) / 2147483647), -8388608, 8388607));
  } });
  return out;
}
async function encodeWav(chs, sr, bits = S.wavBits) {
  const B = bits === 24 ? 3 : 2, n = chs[0].length;
  const pcm = B === 3 ? await interleave24(chs, n) : await interleave16(chs, n);
  const hdr = new DataView(new ArrayBuffer(44));
  const w = (o, s) => { for (let i = 0; i < s.length; i++) hdr.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); hdr.setUint32(4, 36 + pcm.byteLength, true); w(8, 'WAVE'); w(12, 'fmt ');
  hdr.setUint32(16, 16, true); hdr.setUint16(20, 1, true); hdr.setUint16(22, 2, true);
  hdr.setUint32(24, sr, true); hdr.setUint32(28, sr * 2 * B, true); hdr.setUint16(32, 2 * B, true); hdr.setUint16(34, 8 * B, true);
  w(36, 'data'); hdr.setUint32(40, pcm.byteLength, true);
  return new Blob([hdr.buffer, pcm.buffer], { type: 'audio/wav' });
}
async function ensureLame() {
  if (window.lamejs) return window.lamejs;
  try { await loadScript('vendor/lame.min.js'); } catch (e) { /* try the CDN */ }
  if (!window.lamejs) { try { await loadScript('https://cdn.jsdelivr.net/npm/lamejs@1.2.1/lame.min.js'); } catch (e) { /* offline */ } }
  return window.lamejs || null;
}
async function wasmMp3() {
  try {
    if (!window.WasmMediaEncoder) await loadScript('vendor/WasmMediaEncoder.min.js');
    if (!window.CHOPSHOP_MP3_WASM) await loadScript('vendor/mp3-wasm.js');
    return await window.WasmMediaEncoder.createEncoder('audio/mpeg', window.CHOPSHOP_MP3_WASM);
  } catch (e) { console.warn('WASM MP3 encoder unavailable, falling back to lamejs', e); return null; }
}
async function encodeMp3(chs, sr, onProg, kbps = S.mp3Kbps) {
  const n = chs[0].length, BLOCK = 1152 * 8;
  const w = await wasmMp3();
  if (w) {
    w.configure({ channels: 2, sampleRate: sr, bitrate: kbps });
    const parts = [];
    let lastYield = performance.now();
    for (let i = 0; i < n; i += BLOCK) {
      const e = Math.min(n, i + BLOCK);
      const out = w.encode([chs[0].subarray(i, e), (chs[1] || chs[0]).subarray(i, e)]);
      if (out.length) parts.push(out.slice());
      if (performance.now() - lastYield > 12) { onProg && onProg(e / n); await yieldUI(); lastYield = performance.now(); }
    }
    const fin = w.finalize(); if (fin.length) parts.push(fin.slice());
    return new Blob(parts, { type: 'audio/mpeg' });
  }
  return encodeMp3Lame(chs, sr, onProg, kbps);
}
async function encodeMp3Lame(chs, sr, onProg, kbps = S.mp3Kbps) {
  const lame = await ensureLame();
  if (!lame) throw new Error('MP3 encoder could not load. Choose WAV instead.');
  const enc = new lame.Mp3Encoder(2, sr, kbps);
  const n = chs[0].length, BLOCK = 1152 * 4;
  const toI16 = (src, a, b) => { const o = new Int16Array(b - a); for (let i = a; i < b; i++) o[i - a] = clamp(Math.round(src[i] * 32767), -32768, 32767); return o; };
  const parts = [];
  let lastYield = performance.now();
  for (let i = 0; i < n; i += BLOCK) {
    const e = Math.min(n, i + BLOCK);
    const buf = enc.encodeBuffer(toI16(chs[0], i, e), toI16(chs[1] || chs[0], i, e));
    if (buf.length) parts.push(new Uint8Array(buf));
    if (performance.now() - lastYield > 12) { onProg && onProg(e / n); await yieldUI(); lastYield = performance.now(); }
  }
  const fin = enc.flush(); if (fin.length) parts.push(new Uint8Array(fin));
  return new Blob(parts, { type: 'audio/mpeg' });
}

// Minimal store-only ZIP (the hosted viewer only saves a fixed list of file types).
const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
async function makeZip(name, blob) {
  const data = new Uint8Array(await blob.arrayBuffer());
  let crc = 0xffffffff;
  await sliced(data.length, 1 << 20, (a, b) => { for (let i = a; i < b; i++) crc = CRC_T[(crc ^ data[i]) & 0xff] ^ (crc >>> 8); });
  crc = (crc ^ 0xffffffff) >>> 0;
  const nameB = new TextEncoder().encode(name);
  const lh = new DataView(new ArrayBuffer(30));
  lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
  lh.setUint32(14, crc, true); lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true); lh.setUint16(26, nameB.length, true);
  const ch = new DataView(new ArrayBuffer(46));
  ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true);
  ch.setUint32(16, crc, true); ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true); ch.setUint16(28, nameB.length, true);
  ch.setUint32(42, 0, true);
  const end = new DataView(new ArrayBuffer(22));
  const cdOff = 30 + nameB.length + data.length, cdLen = 46 + nameB.length;
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, 1, true); end.setUint16(10, 1, true);
  end.setUint32(12, cdLen, true); end.setUint32(16, cdOff, true);
  return new Blob([lh.buffer, nameB, data, ch.buffer, nameB, end.buffer], { type: 'application/zip' });
}

function setProgress(p) {
  $('prog').hidden = p == null;
  if (p != null) $('progBar').style.width = Math.round(clamp(p, 0, 1) * 100) + '%';
}
function exportOptionsSnapshot() {
  return { fmt: S.fmt, mp3Kbps: S.mp3Kbps, wavBits: S.wavBits, title: S.title };
}
function exportName(kind, opts) {
  const base = (opts.title || 'Chop Shop').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 80);
  const tag = kind === 'rec' ? 'Chopped and Screwed (live)' : 'Chopped and Screwed';
  return base + ' - ' + tag + '.' + opts.fmt;
}
// Look-ahead peak limiter for exports: keeps every sample under the ceiling without turning the
// whole track down (loud masters overshoot after slowing, filtering and crossfading), the same job
// the live limiter does while you listen. Only touches the moments that would clip.
async function limitPeaks(chs, sr, ceiling) {
  const n = chs[0].length, look = Math.max(1, Math.round(0.005 * sr)), rel = Math.exp(-1 / (0.08 * sr));
  const need = new Float32Array(n);
  let over = false;
  await sliced(n, 1 << 18, (a, b) => {
    for (let i = a; i < b; i++) {
      let m = 0;
      for (const ch of chs) { const v = ch[i] < 0 ? -ch[i] : ch[i]; if (v > m) m = v; }
      need[i] = m > ceiling ? ceiling / m : 1;
      if (m > ceiling) over = true;
    }
  });
  if (!over) return false;
  // gain = minimum of what the next `look` samples need (sliding-window minimum), released slowly
  const dq = new Int32Array(n), gain = new Float32Array(n);
  let head = 0, tail = 0;
  for (let j = 0; j < Math.min(n, look); j++) { while (tail > head && need[dq[tail - 1]] >= need[j]) tail--; dq[tail++] = j; }
  let g = 1;
  await sliced(n, 1 << 18, (a, b) => {
    for (let i = a; i < b; i++) {
      const j = i + look;
      if (j < n) { while (tail > head && need[dq[tail - 1]] >= need[j]) tail--; dq[tail++] = j; }
      while (dq[head] < i) head++;
      const target = need[dq[head]];
      g = target < g ? target : target - (target - g) * rel;
      gain[i] = g;
    }
  });
  // attack: ramp down over the look-ahead so the gain change itself never clicks
  for (let i = n - 2; i >= 0; i--) { const lim = gain[i + 1] + (1 - gain[i + 1]) / look; if (gain[i] > lim) gain[i] = lim; }
  for (const ch of chs) await sliced(n, 1 << 18, (a, b) => { for (let i = a; i < b; i++) ch[i] *= gain[i]; });
  return true;
}
async function finishExport(chs, sr, kind, opts) {
  await limitPeaks(chs, sr, 0.97);   // about −0.3 dBFS
  const quality = qualityLabel(opts), { fmt, mp3Kbps, wavBits } = opts;
  setStatus(fmt === 'mp3' ? 'Encoding ' + quality + '…' : 'Writing ' + quality + '…');
  const blob = fmt === 'mp3' ? await encodeMp3(chs, sr, (p) => setProgress(0.75 + 0.25 * p), mp3Kbps) : await encodeWav(chs, sr, wavBits);
  const name = exportName(kind, opts);
  const r = { blob, name, fmt, seconds: chs[0].length / sr, zip: null, quality };
  if (inArtifact()) r.zip = await makeZip(name, blob);
  S.result = r;
  $('resultText').textContent = name + ' · ' + fmtTime(r.seconds) + ' · ' + quality + ' · ' + fmtMB(blob.size) + (inArtifact() ? ' (saves as .zip)' : '');
  $('result').hidden = false;
  setProgress(null);
  setStatus('Your mix is ready. Hit Save.', 'ok');
}

// ------------------------------------------------------------------ export: quality options
// MP3 bitrate and WAV bit depth, remembered between visits along with the format.
const MP3_KBPS = [128, 192, 256, 320], WAV_BITS = [16, 24], EXPORT_KEY = 'chopshop.export';
function qualityLabel(opts = S) {
  return opts.fmt === 'mp3' ? 'MP3 ' + opts.mp3Kbps + ' kbps' : opts.wavBits + '-bit WAV';
}
function fmtMB(bytes) {
  const mb = bytes / 1048576;
  return (mb < 10 ? mb.toFixed(1) : String(Math.round(mb))) + ' MB';
}
function loadExportPrefs() {
  let p = null;
  try { p = JSON.parse(localStorage.getItem(EXPORT_KEY) || 'null'); } catch (e) { /* storage off or bad JSON */ }
  if (!p || typeof p !== 'object') return;
  if (p.fmt === 'mp3' || p.fmt === 'wav') S.fmt = p.fmt;
  if (MP3_KBPS.includes(p.kbps)) S.mp3Kbps = p.kbps;
  if (WAV_BITS.includes(p.bits)) S.wavBits = p.bits;
}
function saveExportPrefs() {
  try { localStorage.setItem(EXPORT_KEY, JSON.stringify({ fmt: S.fmt, kbps: S.mp3Kbps, bits: S.wavBits })); } catch (e) { /* storage off */ }
}
function fxTail() {
  let tail = 0;
  for (const x of EXT) if (typeof x.offlineTail === 'function') { try { tail = Math.max(tail, x.offlineTail() || 0); } catch (e) { /* ignore */ } }
  return tail;
}
// Length of a full render with the current settings: the chop plan played at the current speed,
// plus any echo or reverb tail. Live recordings are as long as you record, so they have no estimate.
function renderSeconds() {
  if (!S.buffer || !S.grid) return null;
  let T = 0;
  for (const [a, b] of simulatePlan()) T += (b - a) / S.speed;
  return T + fxTail();
}
function estimateBytes(seconds, fmt = S.fmt, sr = S.ctx ? S.ctx.sampleRate : 44100) {
  if (fmt === 'mp3') return Math.round(seconds * S.mp3Kbps * 125);
  return 44 + Math.round(seconds * sr) * 2 * (S.wavBits === 24 ? 3 : 2);
}
let estKey = null;
function updateExportUI(force) {
  const key = [S.buffer, S.grid, S.speed, S.autochop, S.intensity, S.style, S.seed, S.chopSteps, S.fmt, S.mp3Kbps, S.wavBits, fxTail()];
  if (!force && estKey && key.every((v, i) => v === estKey[i])) return;
  estKey = key;
  pressOnly('fmt', 'fmt', S.fmt);
  pressOnly('mp3Rate', 'kbps', S.mp3Kbps);
  pressOnly('wavBits', 'bits', S.wavBits);
  $('mp3Rate').hidden = S.fmt !== 'mp3';
  $('kbpsUnit').hidden = S.fmt !== 'mp3';
  $('wavBits').hidden = S.fmt !== 'wav';
  const secs = renderSeconds();
  $('expEst').textContent = secs == null ? '' : 'Render: about ' + fmtMB(estimateBytes(secs)) + ' for ' + fmtTime(secs) + ' (' + qualityLabel() + ').';
}
function setExport(change) {
  Object.assign(S, change);
  saveExportPrefs();
  updateExportUI(true);
}

// ------------------------------------------------------------------ export: offline render
function simulatePlan() {
  const g = S.grid, D = dur(), st = newChopState(-1), segs = [];
  let segStart = 0, k = firstBoundaryAfter(0);
  for (let guard = 0; k < g.length && guard < 500000; guard++) {
    const d = decide(k, st, false);
    if (!d) { k++; continue; }
    segs.push([segStart, g[k]]);
    segStart = g[d.target];
    k = d.target + 1;
  }
  segs.push([segStart, D]);
  return segs;
}

async function renderOffline(onProg) {
  const sr = S.ctx.sampleRate, r = S.speed;
  const segs = simulatePlan();
  const curves = [null];
  for (let i = 1; i < segs.length; i++) {
    const m = spliceMatch(segs[i - 1][1], segs[i][0], r);
    segs[i][0] = Math.max(0, segs[i][0] + m.shift);
    curves.push(xfadeCurves(m.r));
  }
  const times = []; let T = 0;
  for (const [a, b] of segs) { times.push(T); T += (b - a) / r; }
  const shift = currentShift(), wet = S.stretchReady && Math.abs(shift) > 0.01;
  let st = null, lat = 0;
  let tail = 0;
  for (const x of EXT) if (typeof x.offlineTail === 'function') tail = Math.max(tail, x.offlineTail() || 0);
  const lenFor = (l) => Math.ceil((T + l + tail + 0.1) * sr);
  let oc;
  if (wet) {
    // Build the stretcher first so we know its latency before sizing the render.
    const probe = new OfflineAudioContext(2, sr, sr);
    const tmp = await window.SignalsmithStretch(probe);
    lat = (await tmp.latency()) + WET_ADJ;
    oc = new OfflineAudioContext(2, lenFor(lat), sr);
    st = await window.SignalsmithStretch(oc);
    await st.schedule({ active: true, semitones: shift });
    lat = (await st.latency()) + WET_ADJ;
  } else oc = new OfflineAudioContext(2, lenFor(0), sr);
  const bus = oc.createGain();
  const [lp1, lp2] = makeLowpassPair(oc);
  lp1.frequency.value = lp2.frequency.value = lowpassFreq(sr, r);
  bus.connect(lp1);
  let node = lp2;
  if (st) { lp2.connect(st); node = st; }
  for (const x of EXT) if (typeof x.offlineChain === 'function') { const c = x.offlineChain(oc, node); if (c) node = c; }
  node.connect(oc.destination);
  for (let i = 0; i < segs.length; i++) {
    const [a, b] = segs[i], t = times[i], tEnd = i + 1 < segs.length ? times[i + 1] : T;
    const src = oc.createBufferSource(); src.buffer = S.buffer; src.playbackRate.value = r;
    const g = oc.createGain();
    const pre = i > 0 ? Math.min(XFADE, a / r) : 0;
    const tStart = t - pre;
    g.gain.value = i > 0 ? 0 : 1;
    if (i > 0) g.gain.setValueCurveAtTime(curves[i][1], tStart, Math.max(0.001, pre));
    if (i + 1 < segs.length) g.gain.setValueCurveAtTime(curves[i + 1][0], tEnd - XFADE, XFADE);
    src.connect(g); g.connect(bus);
    src.start(tStart, Math.max(0, a - pre * r));
    src.stop(tEnd + 0.005);
  }
  const total = oc.length / sr;
  for (let ts = 1; ts < total; ts += 1) {
    oc.suspend(ts).then(() => { onProg(ts / total); oc.resume(); }).catch(() => {});
  }
  const out = await oc.startRendering();
  const s0 = Math.round(lat * sr), n = Math.min(out.length - s0, Math.round((T + tail) * sr));
  const chs = [out.getChannelData(0).slice(s0, s0 + n), out.getChannelData(1).slice(s0, s0 + n)];
  if (tail > 0) {
    // Let echo and reverb tails ring out, then close with a short fade.
    const f = Math.min(n, Math.round(0.5 * sr));
    for (const ch of chs) for (let i = 0; i < f; i++) ch[n - f + i] *= 1 - i / f;
  }
  S.lastPlan = segs;
  return { chs, sr, segs };
}

async function renderTrack() {
  if (!S.buffer || !S.grid || S.busy) return;
  const opts = exportOptionsSnapshot();  // later clicks set up the next export
  S.busy = true; $('renderBtn').disabled = true; $('recBtn').disabled = true;
  $('result').hidden = true; setProgress(0);
  setStatus('Rendering…');
  try {
    if (S.stretchReady || !S.stretchInit) await S.stretchInit;
    const { chs, sr } = await renderOffline((p) => setProgress(0.75 * p));
    await finishExport(chs, sr, 'render', opts);
  } catch (e) {
    console.error(e);
    setProgress(null);
    setStatus('Render failed: ' + (e && e.message ? e.message : e), 'err');
  } finally {
    S.busy = false; $('renderBtn').disabled = false; $('recBtn').disabled = false;
  }
}

// ------------------------------------------------------------------ export: live recording
const REC_SRC = 'class CSRec extends AudioWorkletProcessor{constructor(){super();this.n=0;this.on=true;this.L=new Float32Array(8192);this.R=new Float32Array(8192);'
  + 'this.port.onmessage=(e)=>{if(e.data==="flush"){if(this.n){this.port.postMessage([this.L.slice(0,this.n),this.R.slice(0,this.n)]);this.n=0;}this.port.postMessage("done");this.on=false;}};}'
  + 'process(inputs){const i=inputs[0];if(this.on&&i&&i.length){const a=i[0],b=i[1]||i[0];for(let k=0;k<a.length;k++){this.L[this.n]=a[k];this.R[this.n]=b[k];'
  + 'if(++this.n===8192){this.port.postMessage([this.L.slice(),this.R.slice()]);this.n=0;}}}return this.on;}}registerProcessor("cs-rec",CSRec);';
let recModule = null;
async function makeRecorder(onChunk) {
  const ctx = S.ctx;
  if (ctx.audioWorklet && window.AudioWorkletNode) {
    try {
      if (!recModule) {
        const blobUrl = URL.createObjectURL(new Blob([REC_SRC], { type: 'text/javascript' }));
        recModule = ctx.audioWorklet.addModule(blobUrl).catch(() => ctx.audioWorklet.addModule('data:text/javascript;base64,' + btoa(REC_SRC)));
      }
      await recModule;
      const node = new AudioWorkletNode(ctx, 'cs-rec', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
      let flushed = null;
      node.port.onmessage = (e) => { if (e.data === 'done') { flushed && flushed(); } else onChunk(e.data[0], e.data[1]); };
      return { node, stop: () => new Promise((res) => { flushed = res; node.port.postMessage('flush'); setTimeout(res, 500); }) };
    } catch (e) { console.warn('Worklet recorder unavailable, using ScriptProcessor', e); }
  }
  const sp = ctx.createScriptProcessor(4096, 2, 2);
  sp.onaudioprocess = (e) => { const ib = e.inputBuffer; onChunk(ib.getChannelData(0).slice(), (ib.numberOfChannels > 1 ? ib.getChannelData(1) : ib.getChannelData(0)).slice()); };
  return { node: sp, stop: async () => { sp.onaudioprocess = null; } };
}

async function startRecord() {
  if (!S.buffer || S.busy) return;
  const ctx = ensureCtx();
  if (ctx.state !== 'running') { try { await ctx.resume(); } catch (e) { /* needs gesture */ } }
  const rec = { L: [], R: [], frames: 0, t0: performance.now(), rec: null };
  rec.rec = await makeRecorder((a, b) => { rec.L.push(a); rec.R.push(b); rec.frames += a.length; });
  S.G.post.connect(rec.rec.node);
  rec.rec.node.connect(S.G.sink);
  S.rec = rec;
  $('recBtn').classList.add('recording');
  $('renderBtn').disabled = true;
  $('result').hidden = true;
  setStatus('Recording. Play, chop, then hit Stop.');
  if (!S.playing) play();
}

async function stopRecord() {
  const rec = S.rec;
  if (!rec) return;
  const opts = exportOptionsSnapshot();
  S.rec = null;
  await rec.rec.stop();
  try { S.G.post.disconnect(rec.rec.node); rec.rec.node.disconnect(); } catch (e) { /* gone */ }
  $('recBtn').classList.remove('recording');
  $('recBtn').lastChild.textContent = ' Record';
  $('renderBtn').disabled = false;
  if (!rec.frames) { setStatus('Nothing was recorded.', 'err'); return; }
  const n = rec.frames, L = new Float32Array(n), R = new Float32Array(n);
  let o = 0;
  for (let i = 0; i < rec.L.length; i++) { L.set(rec.L[i], o); R.set(rec.R[i], o); o += rec.L[i].length; }
  // Trim digital silence at the start (the dry delay line) and the end.
  let a = 0, b = n;
  while (a < n && Math.abs(L[a]) < 1e-5 && Math.abs(R[a]) < 1e-5) a++;
  while (b > a && Math.abs(L[b - 1]) < 1e-5 && Math.abs(R[b - 1]) < 1e-5) b--;
  if (b - a < S.ctx.sampleRate * 0.25) { setStatus('Nothing was recorded.', 'err'); return; }
  S.busy = true; $('renderBtn').disabled = true; $('recBtn').disabled = true; setProgress(0.75);
  try { await finishExport([L.slice(a, b), R.slice(a, b)], S.ctx.sampleRate, 'rec', opts); }
  catch (e) { setProgress(null); setStatus('Export failed: ' + (e && e.message ? e.message : e), 'err'); }
  finally { S.busy = false; $('renderBtn').disabled = false; $('recBtn').disabled = false; }
}

// ------------------------------------------------------------------ saving
function getDownloads() {
  if (S.dl !== undefined) return Promise.resolve(S.dl);
  if (!inArtifact()) return Promise.resolve(null);
  return window.claude.use('downloads').then((d) => (S.dl = d), () => (S.dl = null));
}
async function saveResult() {
  const r = S.result;
  if (!r) return;
  if (inArtifact()) {
    const dl = S.dl !== undefined ? S.dl : await getDownloads();
    if (!dl) { setStatus("Saving isn't available in this view. Open Chop Shop in a browser to save.", 'err'); return; }
    try {
      await dl.save({ filename: r.name.replace(/\.\w+$/, '') + '.zip', data: r.zip });
      setStatus('Saved. Your ' + r.fmt.toUpperCase() + ' is inside the .zip.', 'ok');
    } catch (e) {
      const code = e && e.code;
      setStatus(code === 'declined' ? 'Save cancelled.' : code === 'rate_limited' ? 'A save prompt is already open. Try again in a moment.' : code === 'host_unavailable' ? 'This app cannot save files. Open Chop Shop in a browser to save.' : "Couldn't save: " + ((e && e.message) || code || 'unknown error'), code === 'declined' ? '' : 'err');
    }
    return;
  }
  const tauri = window.__TAURI__ && window.__TAURI__.core;
  if (tauri) {
    // Desktop app: WebView2 saves downloads with no prompt, so the Rust side shows a Save dialog
    // and writes the file (src-tauri/src/main.rs).
    try {
      const bytes = new Uint8Array(await r.blob.arrayBuffer());
      const where = await tauri.invoke('save_export', bytes, { headers: { 'x-file-name': encodeURIComponent(r.name) } });
      if (where) setStatus('Saved to ' + where, 'ok'); else setStatus('Save cancelled.', '');
    } catch (e) {
      setStatus("Couldn't save: " + ((e && e.message) || e), 'err');
    }
    return;
  }
  const url = URL.createObjectURL(r.blob);
  const a = document.createElement('a');
  a.href = url; a.download = r.name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  setStatus('Saved ' + r.name, 'ok');
}

// ------------------------------------------------------------------ grid tools
function regrid(kind, quiet) {
  if (!S.beats || S.beats.length < 4) return;
  const b = S.beats;
  if (kind === 'half') {
    // Keep every other beat, always keeping the downbeats.
    const keep = [], start = mod(S.barPhase, 2), oldPhase = S.barPhase;
    for (let i = start; i < b.length; i += 2) keep.push(b[i]);
    S.beats = Float64Array.from(keep);
    S.barPhase = mod((oldPhase - start) / 2, 4);
  } else if (kind === 'double') {
    const out = [];
    for (let i = 0; i < b.length; i++) { out.push(b[i]); if (i + 1 < b.length) out.push((b[i] + b[i + 1]) / 2); }
    S.beats = Float64Array.from(out);
    S.barPhase = mod(S.barPhase * 2, 4);
  } else if (kind === 'shift') {
    S.barPhase = mod(S.barPhase + 1, 4);
  }
  if (kind !== 'shift') buildGrid();
  if (S.loop) clearLoop();
  if (S.playing && E.cur) {
    // Re-seat the scheduler on the new grid.
    E.cur.nextIdx = firstBoundaryAfter(posAt(S.ctx.currentTime + lookahead));
    E.st = newChopState(E.cur.nextIdx - 1);
  }
  if (kind === 'half') S.gridEdit.scale *= 0.5;
  else if (kind === 'double') S.gridEdit.scale *= 2;
  S.gridEdit.barPhase = S.barPhase;
  updateSpeedUI();
  if (!quiet) setStatus('Grid: ' + S.bpm.toFixed(1) + ' BPM, bar line on beat ' + (S.barPhase + 1) + ' of the first bar.');
  requestDraw();
  emit('tempo');
  emit('settings');
}
function applyGridEdit(ge) {
  if (!ge || !S.beats) return;
  let sc = ge.scale || 1;
  while (sc < 0.99) { regrid('half', true); sc *= 2; }
  while (sc > 1.01) { regrid('double', true); sc /= 2; }
  if (typeof ge.barPhase === 'number') S.barPhase = mod(ge.barPhase, 4);
  S.gridEdit = { scale: ge.scale || 1, barPhase: typeof ge.barPhase === 'number' ? S.barPhase : null };
  requestDraw();
}

// ------------------------------------------------------------------ wiring
function bind() {
  deckCanvas = $('deckCanvas'); overCanvas = $('overCanvas');
  dctx = deckCanvas.getContext('2d'); octx = overCanvas.getContext('2d');
  readColors();

  $('openBtn').addEventListener('click', () => $('fileInput').click());
  $('fileInput').addEventListener('change', (e) => { const f = e.target.files && e.target.files[0]; e.target.value = ''; loadFile(f); });
  $('urlBtn').addEventListener('click', () => loadUrl($('urlInput').value));
  $('urlInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); loadUrl($('urlInput').value); } });

  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) { dragDepth++; $('drop').hidden = false; e.preventDefault(); } });
  window.addEventListener('dragover', (e) => { if (!$('drop').hidden) e.preventDefault(); });
  window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('drop').hidden = true; });
  window.addEventListener('drop', (e) => {
    e.preventDefault(); dragDepth = 0; $('drop').hidden = true;
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) loadFile(f);
  });

  $('playBtn').addEventListener('click', () => (S.playing ? pause() : play()));
  $('loopBtn').addEventListener('click', toggleLoop);
  document.querySelectorAll('#loopLen .btn').forEach((b) => b.addEventListener('click', () => {
    S.loopBars = +b.dataset.bars;
    pressOnly('loopLen', 'bars', S.loopBars);
    if (S.loop) {
      const len = 8 * S.loopBars;
      let { startIdx } = S.loop;
      if (S.playing && E.cur && E.cur.nextIdx > startIdx + len) startIdx = Math.max(0, E.cur.nextIdx - 1 - mod(E.cur.nextIdx - 1 - startIdx, 8));
      S.loop = { startIdx, endIdx: Math.min(startIdx + len, S.grid.length - 1) };
      requestDraw();
    }
  }));

  // Chop pad: press = one repeat on the next beat, hold = keep repeating.
  const pad = $('chopBtn');
  const chopDown = (e) => {
    if (e) e.preventDefault();
    if (!S.buffer) return;
    pad.classList.add('is-down');
    S.chopHeld = true;
    if (!S.playing) { play(); return; }
    if (E.st) E.st.manual++;
    tick();
  };
  const chopUp = () => { pad.classList.remove('is-down'); S.chopHeld = false; };
  pad.addEventListener('pointerdown', (e) => { try { pad.setPointerCapture(e.pointerId); } catch (err) { /* pointer already gone */ } chopDown(e); });
  pad.addEventListener('pointerup', chopUp);
  pad.addEventListener('pointercancel', chopUp);
  pad.addEventListener('lostpointercapture', chopUp);
  pad.addEventListener('keydown', (e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.stopPropagation(); chopDown(e); } });
  pad.addEventListener('keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') { e.stopPropagation(); chopUp(); } });
  pad.addEventListener('contextmenu', (e) => e.preventDefault());

  $('screwBtn').addEventListener('click', () => { applyPreset('screw'); if (!S.playing) play(); });
  document.querySelectorAll('.presets .btn').forEach((b) => b.addEventListener('click', () => applyPreset(b.dataset.preset)));

  const speed = $('speed');
  speed.addEventListener('input', () => setRate(+speed.value / 100));
  speed.addEventListener('dblclick', () => setRate(1));
  const pitch = $('pitch');
  pitch.addEventListener('input', () => { S.pitch = +pitch.value; applyShift(); matchPreset(); });
  pitch.addEventListener('dblclick', () => { S.pitch = 0; applyShift(); matchPreset(); });
  document.querySelectorAll('#octave .btn').forEach((b) => b.addEventListener('click', () => { S.octave = +b.dataset.oct; applyShift(); matchPreset(); }));
  document.querySelectorAll('#keyMode .btn').forEach((b) => b.addEventListener('click', () => { S.keyLock = b.dataset.key === 'lock'; applyShift(); matchPreset(); }));

  document.querySelectorAll('#chopLen .btn').forEach((b) => b.addEventListener('click', () => { S.chopSteps = +b.dataset.steps; updateChopUI(); }));
  $('autoBtn').addEventListener('click', () => {
    S.autochop = !S.autochop;
    if (S.autochop && S.playing && E.cur && E.st) E.st.decidedUpTo = Math.max(E.st.decidedUpTo, E.cur.nextIdx - 1);
    updateChopUI();
  });
  const inten = $('intensity');
  inten.addEventListener('input', () => { S.intensity = +inten.value / 100; updateChopUI(); });
  document.querySelectorAll('#chopStyle .btn').forEach((b) => b.addEventListener('click', () => { S.style = b.dataset.style; updateChopUI(); }));

  document.querySelectorAll('#fmt .btn').forEach((b) => b.addEventListener('click', () => setExport({ fmt: b.dataset.fmt })));
  document.querySelectorAll('#mp3Rate .btn').forEach((b) => b.addEventListener('click', () => setExport({ mp3Kbps: +b.dataset.kbps })));
  document.querySelectorAll('#wavBits .btn').forEach((b) => b.addEventListener('click', () => setExport({ wavBits: +b.dataset.bits })));
  $('renderBtn').addEventListener('click', renderTrack);
  $('recBtn').addEventListener('click', () => (S.rec ? stopRecord() : startRecord()));
  $('saveBtn').addEventListener('click', saveResult);

  $('halfBtn').addEventListener('click', () => regrid('half'));
  $('dblBtn').addEventListener('click', () => regrid('double'));
  $('shiftBtn').addEventListener('click', () => regrid('shift'));

  // Seek on the overview strip.
  const seekFromEvent = (e) => {
    if (!S.buffer) return;
    const r = overCanvas.getBoundingClientRect();
    seek(clamp((e.clientX - r.left) / r.width, 0, 1) * dur());
  };
  let seeking = false;
  overCanvas.addEventListener('pointerdown', (e) => { seeking = true; try { overCanvas.setPointerCapture(e.pointerId); } catch (err) { /* pointer already gone */ } seekFromEvent(e); });
  overCanvas.addEventListener('pointermove', (e) => { if (seeking && !S.playing) seekFromEvent(e); });
  overCanvas.addEventListener('pointerup', (e) => { if (seeking && S.playing) seekFromEvent(e); seeking = false; });
  overCanvas.addEventListener('pointercancel', () => { seeking = false; });

  // Keyboard
  window.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    if ((tag === 'INPUT' && e.target.type !== 'range') || tag === 'SELECT' || tag === 'TEXTAREA' || (e.target && e.target.isContentEditable)) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === ' ' && tag !== 'BUTTON') { e.preventDefault(); S.playing ? pause() : play(); }
    else if (k === 'c' && !e.repeat) { chopDown(); }
    else if (k === 'l') toggleLoop();
    else if (k === 's') { applyPreset('screw'); if (!S.playing) play(); }
    else if ((k === 'arrowleft' || k === 'arrowright') && tag !== 'INPUT' && S.beats) {
      e.preventDefault();
      const pos = S.playing ? audiblePos() : S.pausePos;
      let bi = beatIndexAtOrBefore(pos); bi -= barPosOfBeat(bi);
      const target = k === 'arrowright' ? bi + 4 : (pos - S.beats[Math.max(0, bi)] > 0.5 ? bi : bi - 4);
      seek(S.beats[clamp(target, 0, S.beats.length - 1)] - PREROLL);
    }
  });
  window.addEventListener('keyup', (e) => { if (e.key.toLowerCase() === 'c') chopUp(); });
  window.addEventListener('blur', chopUp);

  document.addEventListener('visibilitychange', () => { if (!document.hidden) requestDraw(); });
  window.addEventListener('resize', requestDraw);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(requestDraw);
}

async function boot() {
  loadExportPrefs();
  bind();
  updateSpeedUI(); updateChopUI(); updatePlayUI(); updateExportUI(true);
  // The size estimate follows the track, speed, chop and FX settings: straight away on the engine's
  // own events, and on a slow poll for the rest. It only recomputes when one of them moved.
  const soon = () => setTimeout(() => updateExportUI(false), 0);
  EXT.push({ track: soon, tempo: soon, settings: soon });
  setInterval(() => { if (!document.hidden) updateExportUI(false); }, 700);
  requestAnimationFrame(frame);
  if (inArtifact()) getDownloads();
  ensureCtx();
  let restored = false;
  for (const x of EXT) {
    if (typeof x.initialLoad !== 'function' || restored) continue;
    try { restored = !!(await x.initialLoad()); } catch (e) { console.warn('Restore failed', e); }
  }
  const preload = () => { wasmMp3().catch(() => {}); };
  if (window.requestIdleCallback) requestIdleCallback(preload, { timeout: 4000 }); else setTimeout(preload, 2000);
  if (restored || S.buffer) return;
  try { await loadDemo(); } catch (e) {
    console.warn('Demo failed', e);
    setStatus('Open a track to get started.');
  }
}
async function loadDemo() {
  const demo = await demoBuffer();
  const ok = await useBuffer(demo, 'Demo beat · built in', true, { songId: 'builtin:demo', analysis: demoCache.analysis || undefined });
  if (ok && S.buffer === demo && !demoCache.analysis) demoCache.analysis = S.an;
  return ok;
}

// Core API for the extension files and the headless test suite.
const VERSION = '4.0.0';
const API = {
  VERSION, S, E, register(ext) {
    EXT.push(ext);
    if (S.G && typeof ext.graph === 'function') ext.graph(S.ctx, S.G);
  },
  emit, ensureCtx, decode, useBuffer, loadArrayBuffer, loadFile, loadDemo, cleanTitle, setStatus, requestDraw, fmtTime, clamp, mod, inArtifact,
  analyze, makeDemo, demoBuffer, fetchBytes, makeLowpassPair, lowpassFreq, fadeParam, rampGain, sleep, yieldUI,
  consts: { PREROLL, XFADE, FADE_IN, FADE_OUT },
  play, pause, seek, setRate, applyPreset, applyShift, toggleLoop, clearLoop, currentShift, audiblePos, posAt, dur, dryLat, outLat,
  beatIndexAtOrBefore, barPosOfBeat, getSettings, applySettings, applyGridEdit, regrid,
  rollStart, reverseStart, endSlip, brake, spinUp, spinback, setCue, clearCue, triggerCue,
  buildGrid, spliceMatch, renderOffline, simulatePlan, encodeWav, encodeMp3, encodeMp3Lame, makeZip, limitPeaks,
  renderSeconds, estimateBytes, qualityLabel, updateExportUI, setExport, exportOptions: { MP3_KBPS, WAV_BITS, EXPORT_KEY },
  chop: () => { if (E.st) E.st.manual++; tick(); }, setPitch: (p) => { S.pitch = p; applyShift(); }, setKeyLock: (v) => { S.keyLock = v; applyShift(); },
};
window.ChopShop = API;
window.__chopshop = API;

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();
})();
