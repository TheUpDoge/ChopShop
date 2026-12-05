/* Chop Shop Deck B: the second turntable.
 *
 * Load vocals, samples or another song and play it against Deck A:
 *   Track    play it beat-synced to Deck A (tempo, phase and bar line), or free at its own speed
 *   Samples  the same audio cut into eight slices on its beat grid, fired from pads on A's beat
 *   Copy     Deck B becomes a second copy of Deck A's record, a set number of beats behind
 *            (DJ Screw's two-turntable chop)
 *
 * Deck B runs through its own low-pass, latency-matched dry path and (when needed) its own
 * Signalsmith Stretch, then into side B of the Live crossfader. Both decks come out of the same
 * delay, so their beats line up sample for sample.
 */
(() => {
'use strict';
const CS = window.ChopShop;
if (!CS) return;
const { S } = CS;
const Live = () => window.ChopShopLive;
const $ = (id) => document.getElementById(id);
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const mod = (a, n) => ((a % n) + n) % n;
const { PREROLL, FADE_IN, FADE_OUT } = CS.consts;

const B = {
  buffer: null, title: '', an: null, beats: null, barPhase: 0, bpm: 0, k: 1,
  mode: 'track', playing: false, pausePos: 0,
  sync: true, speed: 1, keyLock: false, pitch: 0, loop: false,
  slice: 1, quant: true, page: 0,
  voice: null, slices: [], hist: [], loadToken: 0, resyncAt: 0, lastErr: 0,
  G: null, stretch: null, wetOn: false, wetTimer: 0, stretchBusy: false,
};

// ------------------------------------------------------------------ grid helpers
function idxB(pos) {
  const b = B.beats; let lo = 0, hi = b.length - 1, ans = 0;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (b[m] <= pos + 1e-4) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ans;
}
const lenAt = (arr, i, bpm) => (i + 1 < arr.length ? arr[i + 1] - arr[i] : 60 / (bpm || 90));
function beatTime(x) {
  const b = B.beats, i = Math.floor(x), f = x - i;
  if (i < 0) return 0;
  if (i >= b.length - 1) return b[b.length - 1] + (x - (b.length - 1)) * lenAt(b, b.length - 2, B.bpm);
  return b[i] + f * (b[i + 1] - b[i]);
}
function medianBpm(beats) {
  const iv = []; for (let i = 1; i < beats.length; i++) iv.push(beats[i] - beats[i - 1]);
  iv.sort((a, c) => a - c);
  return iv.length ? 60 / iv[iv.length >> 1] : 90;
}
// How many B beats fit one A beat. Normally 1; a track at double or half the tempo locks to
// A's half-beats or every other beat instead of being slowed or sped up by 2x.
function chooseK() {
  if (!S.bpm || !B.bpm) { B.k = 1; return; }
  const r1 = S.speed * S.bpm / B.bpm;
  if (r1 >= 0.6 && r1 <= 1.7) { B.k = 1; return; }
  let best = 1, err = Infinity;
  for (const k of [0.5, 1, 2]) { const e = Math.abs(Math.log(r1 * k)); if (e < err) { err = e; best = k; } }
  B.k = best;
}
const syncReady = () => !!(B.sync && S.buffer && S.bpm && B.bpm && B.beats);
function targetRate() { return syncReady() ? clamp(S.speed * S.bpm * B.k / B.bpm, 0.25, 4) : B.speed; }
function loopRange() {
  const d = B.buffer.duration;
  if (!B.beats || B.beats.length < 9) return [0, d];
  let a = 0; while (a < B.beats.length && mod(a - B.barPhase, 4) !== 0) a++;
  const bars = Math.floor((B.beats.length - 1 - a) / 4);
  if (bars < 1) return [0, d];
  return [Math.max(0, B.beats[a] - PREROLL), Math.min(d, B.beats[a + bars * 4] - PREROLL)];
}

// ------------------------------------------------------------------ position
function pushHist(e) {
  B.hist.push(e);
  const now = S.ctx.currentTime;
  while (B.hist.length > 2 && B.hist[1].ts < now - 4) B.hist.shift();
}
function posB(t) {
  // Use the entry that started most recently at or before t. Before the first one starts (Deck B
  // is scheduled to come in on Deck A's next beat), extrapolate back from it rather than falling
  // back to the paused position, which would throw off the phase lock.
  let h = null;
  for (const e of B.hist) if (e.ts <= t && (!h || e.ts >= h.ts)) h = e;
  if (!h) for (const e of B.hist) if (!h || e.ts < h.ts) h = e;
  let p = h ? h.p0 + (t - h.t0) * h.r : B.pausePos;
  if (B.loop && B.buffer) { const [a, b] = loopRange(); if (p >= b && b > a) p = a + mod(p - a, b - a); }
  return p;
}
function audibleB() {
  if (!B.playing || !S.ctx) return B.pausePos;
  return clamp(posB(S.ctx.currentTime - CS.dryLat() - CS.outLat()), 0, B.buffer ? B.buffer.duration : 0);
}

// ------------------------------------------------------------------ voices
function makeSrc(pos, t, rate, fade) {
  const ctx = S.ctx, src = ctx.createBufferSource(), g = ctx.createGain();
  src.buffer = B.buffer; src.playbackRate.value = rate;
  if (B.loop) { const [a, b] = loopRange(); src.loop = true; src.loopStart = a; src.loopEnd = b; }
  g.gain.value = 0;
  src.connect(g); g.connect(B.G.in);
  src.start(t, clamp(pos, 0, B.buffer.duration - 0.001));
  CS.fadeParam(g.gain, FADE_IN, t, fade || 0.01);
  return { src, g, dead: false };
}
function killSrc(v, t, d) {
  if (!v || v.dead) return;
  v.dead = true;
  CS.fadeParam(v.g.gain, FADE_OUT, Math.max(t, S.ctx.currentTime), d || 0.01);
  try { v.src.stop(Math.max(t, S.ctx.currentTime) + (d || 0.01) + 0.01); } catch (e) { /* stopped */ }
}
function startAt(pos, t) {
  const r = targetRate(), lead = 0.02;
  const start = Math.max(0, pos - lead * r);
  if (B.voice && !B.voice.dead && B.voice.tStart > S.ctx.currentTime + 0.005) {
    // still waiting to come in: cancel it outright (it hasn't made a sound yet)
    B.voice.dead = true;
    try { B.voice.src.stop(); } catch (e) { /* not started */ }
  } else if (B.voice) killSrc(B.voice, t - (pos - start) / r, 0.012);
  const tStart = t - (pos - start) / r;
  const v = makeSrc(start, tStart, r, (pos - start) / r || 0.01);
  B.voice = v;
  v.tStart = tStart;
  v.src.onended = () => {
    if (B.voice === v && !v.dead) { B.voice = null; B.playing = false; B.pausePos = 0; B.hist = []; render(); }
  };
  v.h = { ts: tStart, t0: t, p0: pos, r };
  // Anything scheduled to happen from tStart on belonged to a start that this one replaces (such as
  // a cancelled entry that was still waiting for Deck A's beat). Leaving it would throw posB off.
  B.hist = B.hist.filter((e) => e.ts < tStart);
  pushHist(v.h);
  B.rate = r;
  updateFilter(r);
}
function setRateB(r) {
  if (!B.voice || B.voice.dead) return;
  const now = S.ctx.currentTime, t = now + 0.01;
  if (B.voice.tStart > t) {
    // Not started yet: start it at the new rate, still landing on the same beat.
    try { B.voice.src.playbackRate.setValueAtTime(r, B.voice.tStart); } catch (e) { B.voice.src.playbackRate.value = r; }
    B.voice.h.r = r;
    B.rate = r;
    updateFilter(r);
    return;
  }
  const p = posB(t);
  B.voice.src.playbackRate.setValueAtTime(r, t);
  pushHist({ ts: t, t0: t, p0: p, r });
  B.rate = r;
  updateFilter(r);
}
function updateFilter(r) {
  if (!B.G) return;
  const fc = CS.lowpassFreq(S.ctx.sampleRate, Math.min(1, r)), now = S.ctx.currentTime;
  B.G.lp1.frequency.setTargetAtTime(fc, now, 0.02); B.G.lp2.frequency.setTargetAtTime(fc, now, 0.02);
}

// Where to start B so its beat (and bar line) lands on Deck A's next beat.
function alignedStart(fromPos) {
  if (!syncReady() || !S.playing || CS.E.braking) return null;
  const now = S.ctx.currentTime, t0 = now + 0.09;
  const pA = CS.posAt(t0), bA = S.beats;
  let iA = CS.beatIndexAtOrBefore(pA) + 1;
  if (B.k === 0.5 && mod(iA - S.barPhase, 2) !== 0) iA++;
  if (iA >= bA.length) return null;
  const tA = t0 + (bA[iA] - pA) / S.speed;
  let jB = idxB(fromPos);
  if (B.beats[jB] < fromPos - 0.02) jB++;
  if (B.k === 1) {
    const want = CS.barPosOfBeat(iA);
    for (let d = 0; d < 4; d++) if (mod(jB + d - B.barPhase, 4) === want) { jB += d; break; }
  }
  jB = clamp(jB, 0, B.beats.length - 1);
  return { t: tA, pos: B.beats[jB] };
}

async function playB() {
  if (!B.buffer || B.playing || B.mode === 'copy') return;
  const ctx = CS.ensureCtx();
  if (ctx.state !== 'running') { try { await ctx.resume(); } catch (e) { /* gesture */ } }
  chooseK();
  let pos = B.pausePos >= B.buffer.duration - 0.05 ? 0 : B.pausePos;
  const al = alignedStart(pos);
  B.hist = [];
  if (al) startAt(al.pos, al.t); else startAt(pos, ctx.currentTime + 0.04);
  B.playing = true;
  applyShiftB();
  render();
}
function pauseB() {
  if (!B.playing) return;
  const now = S.ctx.currentTime;
  B.pausePos = clamp(posB(now - CS.dryLat()), 0, B.buffer.duration);
  killSrc(B.voice, now + 0.005, 0.015);
  B.voice = null; B.playing = false;
  render();
}
function seekB(pos) {
  if (!B.buffer) return;
  pos = clamp(pos, 0, B.buffer.duration - 0.02);
  if (!B.playing) { B.pausePos = pos; render(); return; }
  const al = alignedStart(pos);
  if (al) startAt(al.pos, al.t); else startAt(pos, S.ctx.currentTime + 0.02);
}
function resync() {
  if (!B.playing || !syncReady()) return;
  const al = alignedStart(posB(S.ctx.currentTime + 0.1));
  if (al) { startAt(al.pos, al.t); B.resyncAt = al.t + 0.3; }
}

// Phase lock: nudge B's rate by at most 0.4% (about 7 cents) to keep it on A's beat. A chop on A
// that moves the beat phase by half a beat is too big to nudge, so B re-syncs on the next beat.
function pll() {
  if (!B.playing || !syncReady() || !S.playing || CS.E.braking || B.mode === 'copy' || !S.beats) return;
  const now = S.ctx.currentTime;
  if (now < B.resyncAt) return;
  if (B.voice && now < B.voice.tStart + 0.1) return;   // let it start before measuring
  const t = now + 0.05;
  const pA = CS.posAt(t), iA = CS.beatIndexAtOrBefore(pA), phA = (pA - S.beats[iA]) / lenAt(S.beats, iA, S.bpm);
  const pB = posB(t), iB = idxB(pB), phB = (pB - B.beats[iB]) / lenAt(B.beats, iB, B.bpm);
  const aPh = mod((iA + phA) * B.k, 1);
  let e = phB - aPh; e -= Math.round(e);
  B.lastErr = e;
  if (Math.abs(e) > 0.12) { resync(); return; }
  setRateB(targetRate() * clamp(1 - e / 2, 0.996, 1.004));
}

// ------------------------------------------------------------------ pitch / key lock
async function ensureStretch() {
  if (B.stretch || B.stretchBusy || !S.stretchReady || !window.SignalsmithStretch) return B.stretch;
  B.stretchBusy = true;
  try {
    const n = await window.SignalsmithStretch(S.ctx);
    await n.schedule({ active: false, semitones: 0 });
    B.G.lp2.connect(n); n.connect(B.G.wet);
    B.stretch = n;
  } catch (e) { console.warn('Deck B pitch unavailable', e); }
  B.stretchBusy = false;
  return B.stretch;
}
async function applyShiftB() {
  const semis = B.pitch - (B.keyLock ? 12 * Math.log2(targetRate()) : 0), need = Math.abs(semis) > 0.01;
  if (need && !B.stretch) await ensureStretch();
  const st = B.stretch;
  if (!st) return;
  const now = S.ctx.currentTime, L = CS.dryLat();
  st.schedule({ semitones: semis });
  if (need && !B.wetOn) {
    B.wetOn = true; clearTimeout(B.wetTimer);
    st.schedule({ active: true, semitones: semis });
    CS.rampGain(B.G.dry.gain, 0, now + 2 * L + 0.03, 0.04);
    CS.rampGain(B.G.wet.gain, 1, now + 2 * L + 0.03, 0.04);
  } else if (!need && B.wetOn) {
    B.wetOn = false;
    CS.rampGain(B.G.wet.gain, 0, now + 0.01, 0.04);
    CS.rampGain(B.G.dry.gain, 1, now + 0.01, 0.04);
    B.wetTimer = setTimeout(() => { if (!B.wetOn) st.schedule({ active: false }); }, 800);
  }
}

// ------------------------------------------------------------------ sample pads
function sliceBounds(k) {
  const d = B.buffer.duration;
  if (B.beats && B.beats.length >= 5 && d > 2 * lenAt(B.beats, 0, B.bpm)) {
    let first = 0; while (first < B.beats.length && mod(first - B.barPhase, 4) !== 0) first++;
    const startBeat = first + (B.page * 8 + k) * B.slice;
    const a = beatTime(startBeat) - PREROLL, b = beatTime(startBeat + B.slice) - PREROLL;
    if (a >= d - 0.05) return null;
    return [Math.max(0, a), Math.min(d, b)];
  }
  const w = d / 8;
  return [k * w, (k + 1) * w];
}
function fireSlice(k) {
  if (!B.buffer || B.mode !== 'samples') return false;
  const sb = sliceBounds(k);
  if (!sb) return false;
  const ctx = CS.ensureCtx(), r = targetRate();
  let t = ctx.currentTime + 0.02;
  if (B.quant && S.playing && S.beats && !CS.E.braking) {
    // land the slice's beat on Deck A's next beat (or half-beat for short slices)
    const t0 = ctx.currentTime + 0.03, pA = CS.posAt(t0), iA = CS.beatIndexAtOrBefore(pA), len = lenAt(S.beats, iA, S.bpm);
    const step = B.slice >= 1 ? 1 : 0.5, ph = (pA - S.beats[iA]) / len, next = Math.ceil(ph / step + 1e-6) * step;
    t = t0 + (S.beats[iA] + next * len - pA) / S.speed - PREROLL / r;
  }
  for (const v of B.slices) killSrc(v, t, 0.008);      // one slice at a time, like an MPC choke group
  const [a, b] = sb, dur = (b - a) / r;
  const v = makeSrc(a, t, r, 0.004);
  v.g.gain.setValueAtTime(1, Math.max(t + 0.005, t + dur - 0.01));
  v.g.gain.linearRampToValueAtTime(0, t + dur);
  try { v.src.stop(t + dur + 0.01); } catch (e) { /* ok */ }
  B.slices = B.slices.filter((x) => !x.dead).concat([v]);
  v.k = k; v.t = t;
  return { t, dur };
}

// ------------------------------------------------------------------ loading
function setStatus(msg, kind) { const el = $('bStatus'); el.textContent = msg || ''; el.className = 'status' + (kind ? ' ' + kind : ''); }
async function loadB(src, title, opts) {
  opts = opts || {};
  const token = ++B.loadToken;
  pauseB();
  CS.ensureCtx();
  let buf = opts.buffer;
  try {
    if (!buf) { setStatus('Decoding…'); buf = await CS.decode(src); }
  } catch (e) { setStatus("This browser can't decode that file.", 'err'); return false; }
  if (!buf || buf.duration < 0.2) { setStatus('That file has no usable audio.', 'err'); return false; }
  setStatus('Finding the beat…');
  const an = opts.analysis || await CS.analyze(buf, (p) => { if (token === B.loadToken) setStatus('Finding the beat… ' + Math.round(p * 100) + '%'); });
  if (token !== B.loadToken) return false;
  for (const v of B.slices) killSrc(v, S.ctx.currentTime, 0.01);
  B.buffer = buf; B.title = title; B.an = an; B.beats = an.beats; B.barPhase = an.barPhase;
  B.bpm = an.beats.length > 1 ? medianBpm(an.beats) : 90;
  B.pausePos = 0; B.page = 0; B.hist = []; B.slices = [];
  chooseK();
  setStatus('Deck B: "' + title + '" · ' + B.bpm.toFixed(1) + ' BPM', 'ok');
  render();
  return true;
}
async function loadFromSongs(id) {
  const Lib = window.ChopShopLibrary;
  if (!Lib) return;
  if (id === 'builtin:demo') return loadB(null, 'Demo beat', { buffer: await CS.demoBuffer() });
  const d = await Lib.getSongData(id);
  if (!d) { setStatus("That song couldn't be opened.", 'err'); return; }
  return loadB(d.bytes, d.meta.name, { analysis: d.analysis });
}

// ------------------------------------------------------------------ UI
let canvas, cx2;
function setMode(m) {
  B.mode = m;
  if (m === 'copy') { pauseB(); for (const v of B.slices) killSrc(v, S.ctx ? S.ctx.currentTime : 0, 0.01); }
  const L = Live();
  if (L) { L.P.bSource = m === 'copy' ? 'copy' : 'deck'; L.apply(); }
  render();
}
function render() {
  if (!$('bPlay')) return;
  document.querySelectorAll('#bMode .btn').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.bmode === B.mode)));
  for (const [cls, show] of [['b-deck', B.mode !== 'copy'], ['b-samples', B.mode === 'samples'], ['b-copy', B.mode === 'copy']]) document.querySelectorAll('.' + cls).forEach((el) => { el.hidden = !show; });
  $('bTitle').textContent = B.buffer ? B.title : 'Empty: load vocals, samples or a song';
  $('bPlay').querySelector('span:last-child').textContent = B.playing ? 'Pause B' : 'Play B';
  $('bPlay').querySelector('span:first-child').className = B.playing ? 'pause-ico' : 'play-ico';
  $('bPlay').disabled = !B.buffer;
  const press = (id, on, onTxt, offTxt) => { const el = $(id); el.setAttribute('aria-pressed', String(on)); if (onTxt) el.textContent = on ? onTxt : offTxt; };
  press('bSync', B.sync, 'Sync on', 'Sync off');
  press('bLoop', B.loop, 'Loop on', 'Loop off');
  press('bQuant', B.quant, 'On beat', 'Free');
  document.querySelectorAll('#bKey .btn').forEach((b) => b.setAttribute('aria-pressed', String((b.dataset.key === 'lock') === B.keyLock)));
  document.querySelectorAll('#bSlice .btn').forEach((b) => b.setAttribute('aria-pressed', String(+b.dataset.slice === B.slice)));
  const sp = $('bSpeed');
  const shown = syncReady() ? targetRate() : B.speed;
  sp.value = String(Math.round(clamp(shown, 0.5, 1.5) * 100));
  sp.disabled = syncReady();
  $('bSpeed-r').textContent = Math.round(shown * 1000) / 10 + '%' + (syncReady() ? ' · synced' : '');
  $('bPitch').value = String(B.pitch);
  $('bPitch-r').textContent = (B.pitch > 0 ? '+' : B.pitch < 0 ? '−' : '') + Math.abs(B.pitch) + ' st';
  $('bPage').textContent = 'Slices ' + (B.page * 8 + 1) + '–' + (B.page * 8 + 8);
  draw();
}
let COL = null;
function colors() {
  if (COL) return COL;
  const cs = getComputedStyle(document.documentElement), v = (k) => cs.getPropertyValue('--' + k).trim();
  COL = { well: v('well'), deep: v('lean-deep'), lean: v('lean'), hi: v('lean-hi'), fg: v('fg') };
  return COL;
}
function draw() {
  if (!canvas || !B.G) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1), W = Math.max(1, Math.round(canvas.clientWidth * dpr)), H = Math.max(1, Math.round(canvas.clientHeight * dpr));
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
  const g = cx2, C = colors();
  g.fillStyle = C.well; g.fillRect(0, 0, W, H);
  if (!B.buffer) return;
  const D = B.buffer.duration, pk = B.an.deckPeak, n = pk.length, pos = audibleB(), px = pos / D * W;
  if (B.loop) { const [a, b] = loopRange(); g.fillStyle = C.deep; g.globalAlpha = 0.5; g.fillRect(a / D * W, 0, (b - a) / D * W, H); g.globalAlpha = 1; }
  if (B.mode === 'samples') {
    g.fillStyle = C.lean; g.globalAlpha = 0.2;
    for (let k = 0; k < 8; k++) { const sb = sliceBounds(k); if (sb && k % 2 === 0) g.fillRect(sb[0] / D * W, 0, (sb[1] - sb[0]) / D * W, H); }
    g.globalAlpha = 1;
  }
  const hi = C.hi, lo = C.deep, mid = H / 2;
  for (let x = 0; x < W; x++) {
    const a = Math.floor(x * n / W), b = Math.max(a + 1, Math.floor((x + 1) * n / W));
    let m = 0; for (let i = a; i < b; i++) if (pk[i] > m) m = pk[i];
    const h = Math.max(1, Math.pow(m, 0.8) * (mid - 2));
    g.fillStyle = x < px ? hi : lo; g.fillRect(x, mid - h, 1, 2 * h);
  }
  g.fillStyle = C.fg; g.fillRect(Math.round(px) - 1, 0, 2, H);
  $('bTime').textContent = CS.fmtTime(pos) + ' / ' + CS.fmtTime(D);
}
let lastDraw = 0;
const gap = window.matchMedia && window.matchMedia('(pointer: coarse)').matches ? 1000 / 30 : 1000 / 60;
function frame(ts) {
  requestAnimationFrame(frame);
  if (ts - lastDraw < gap - 1) return;
  if (B.playing && !document.hidden && canvas && canvas.offsetParent !== null) { lastDraw = ts; draw(); }
}
function refreshSongs() {
  const sel = $('bSong'), Lib = window.ChopShopLibrary;
  if (!sel || !Lib) return;
  const keep = sel.value;
  sel.innerHTML = '';
  const o0 = document.createElement('option'); o0.value = ''; o0.textContent = 'Load from Songs…'; sel.appendChild(o0);
  for (const s of Lib.list()) { const o = document.createElement('option'); o.value = s.id; o.textContent = s.name + (s.builtin ? ' · built in' : ''); sel.appendChild(o); }
  sel.value = keep && [...sel.options].some((o) => o.value === keep) ? keep : '';
}

CS.register({
  graph(ctx, G) {
    const gain = (v) => { const n = ctx.createGain(); n.gain.value = v; return n; };
    const N = B.G = {};
    N.in = gain(1);
    [N.lp1, N.lp2] = CS.makeLowpassPair(ctx);
    N.lp1.frequency.value = N.lp2.frequency.value = ctx.sampleRate / 2;
    N.in.connect(N.lp1);
    N.dryDelay = ctx.createDelay(1); N.dry = gain(1); N.wet = gain(0); N.out = gain(1);
    N.lp2.connect(N.dryDelay); N.dryDelay.connect(N.dry); N.dry.connect(N.out); N.wet.connect(N.out);
    if (G.fx) N.out.connect(G.fx.bDeck);
    // Same output delay as Deck A, so the two decks' beats line up exactly.
    Promise.resolve().then(() => S.stretchInit).then(() => { N.dryDelay.delayTime.value = CS.dryLat(); });
  },
  tempo() {
    if (!B.buffer) return;
    chooseK();
    if (B.playing && syncReady()) {
      // Waiting to come in on Deck A's next beat? That beat just moved, so work the entry out again.
      if (B.voice && B.voice.tStart > S.ctx.currentTime + 0.01) resync();
      else setRateB(targetRate());
      applyShiftB();
    }
    render();
  },
  state() { if (S.playing && B.playing && syncReady()) setTimeout(resync, 60); },
  mode(m) { if (m !== 'live') { pauseB(); for (const v of B.slices) killSrc(v, S.ctx.currentTime, 0.01); } },
});

function bind() {
  canvas = $('bCanvas');
  if (!canvas) return;
  cx2 = canvas.getContext('2d');
  document.querySelectorAll('#bMode .btn').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.bmode)));
  $('bOpen').addEventListener('click', () => $('bFile').click());
  $('bFile').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0]; e.target.value = '';
    if (f) loadB(await f.arrayBuffer(), CS.cleanTitle(f.name));
  });
  $('bSong').addEventListener('focus', refreshSongs);
  $('bSong').addEventListener('pointerdown', refreshSongs);
  $('bSong').addEventListener('change', () => { const id = $('bSong').value; if (id) loadFromSongs(id); });
  const loadLink = async () => {
    const u = $('bUrl').value.trim();
    if (!u) { setStatus('Paste a direct link to an audio file first.', 'err'); return; }
    if (/youtube\.com|youtu\.be/i.test(u)) { setStatus("YouTube links aren't supported. Save the audio as a file first.", 'err'); return; }
    setStatus('Downloading…');
    try { const got = await CS.fetchBytes(/^https?:\/\//i.test(u) ? u : 'https://' + u, (p) => setStatus('Downloading… ' + p)); loadB(got.ab, CS.cleanTitle(decodeURIComponent(u.split('/').pop() || 'Link'))); }
    catch (e) { setStatus(e.message, 'err'); }
  };
  $('bUrlBtn').addEventListener('click', loadLink);
  $('bUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); loadLink(); } });
  $('bPlay').addEventListener('click', () => (B.playing ? pauseB() : playB()));
  $('bSync').addEventListener('click', () => {
    B.sync = !B.sync; chooseK();
    if (B.playing) { if (syncReady()) resync(); else setRateB(B.speed); applyShiftB(); }
    render();
  });
  $('bLoop').addEventListener('click', () => {
    B.loop = !B.loop;
    if (B.voice && !B.voice.dead) {
      const s = B.voice.src;
      if (B.loop) { const [a, b] = loopRange(); s.loopStart = a; s.loopEnd = b; s.loop = true; }
      else s.loop = false;
    }
    render();
  });
  $('bSpeed').addEventListener('input', () => { B.speed = +$('bSpeed').value / 100; if (B.playing && !syncReady()) { setRateB(B.speed); applyShiftB(); } render(); });
  $('bSpeed').addEventListener('dblclick', () => { B.speed = 1; if (B.playing && !syncReady()) setRateB(1); render(); });
  $('bPitch').addEventListener('input', () => { B.pitch = +$('bPitch').value; applyShiftB(); render(); });
  $('bPitch').addEventListener('dblclick', () => { B.pitch = 0; applyShiftB(); render(); });
  document.querySelectorAll('#bKey .btn').forEach((b) => b.addEventListener('click', () => { B.keyLock = b.dataset.key === 'lock'; applyShiftB(); render(); }));
  document.querySelectorAll('#bSlice .btn').forEach((b) => b.addEventListener('click', () => { B.slice = +b.dataset.slice; B.page = 0; render(); }));
  $('bQuant').addEventListener('click', () => { B.quant = !B.quant; render(); });
  $('bPrev').addEventListener('click', () => { B.page = Math.max(0, B.page - 1); render(); });
  $('bNext').addEventListener('click', () => {
    if (!B.buffer) return;
    B.page += 1;
    if (!sliceBounds(0)) B.page -= 1;   // no more audio past this page
    render();
  });
  // seek on the deck B strip
  let seeking = false;
  const seekEv = (e) => { if (!B.buffer) return; const r = canvas.getBoundingClientRect(); seekB(clamp((e.clientX - r.left) / r.width, 0, 1) * B.buffer.duration); };
  canvas.addEventListener('pointerdown', (e) => { seeking = true; try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* gone */ } seekEv(e); });
  canvas.addEventListener('pointerup', () => { seeking = false; });
  canvas.addEventListener('pointercancel', () => { seeking = false; });
  // sample pads
  document.querySelectorAll('.pad[data-act="slice"]').forEach((btn) => {
    const fire = (e) => {
      if (e) e.preventDefault();
      const r = fireSlice(+btn.dataset.k);
      if (!r) return;
      btn.classList.add('on');
      setTimeout(() => btn.classList.remove('on'), Math.max(120, (r.t - S.ctx.currentTime + r.dur) * 1000));
    };
    btn.addEventListener('pointerdown', fire);
    btn.addEventListener('keydown', (e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.stopPropagation(); fire(e); } });
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
  });
  // keys in Live mode: 5-8 and T Y U I fire slices, P plays/pauses Deck B
  const SLICE_KEYS = { 5: 0, 6: 1, 7: 2, 8: 3, t: 4, y: 5, u: 6, i: 7 };
  window.addEventListener('keydown', (e) => {
    const L = Live();
    if (!L || L.getMode() !== 'live' || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = (e.target && e.target.tagName) || '';
    if ((tag === 'INPUT' && e.target.type !== 'range') || tag === 'SELECT' || tag === 'TEXTAREA') return;
    const k = e.code && e.code.startsWith('Digit') ? e.code.slice(5) : e.key.toLowerCase();
    if (k === 'p') { e.preventDefault(); B.playing ? pauseB() : playB(); }
    else if (k in SLICE_KEYS && B.mode === 'samples') { e.preventDefault(); const pad = document.querySelector('.pad[data-act="slice"][data-k="' + SLICE_KEYS[k] + '"]'); if (pad) pad.dispatchEvent(new PointerEvent('pointerdown')); }
  });
  setInterval(pll, 150);
  window.addEventListener('resize', draw);
  refreshSongs();
  render();
  requestAnimationFrame(frame);
}

window.ChopShopDeckB = { B, loadB, loadFromSongs, playB, pauseB, seekB, resync, fireSlice, setMode, audibleB, posB, targetRate, sliceBounds, render };
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind); else bind();
})();
