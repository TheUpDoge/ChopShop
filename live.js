/* Chop Shop Live mode: performance pads, the two-copy crossfader, a DJ mixer and effects.
 *
 * Signal path (inserted between the deck's master and the limiter):
 *   Deck A ---------------------------\
 *   Deck B (or a copy of A, N beats behind) -> crossfader -> duck -> 3-band EQ -> DJ filter
 *          -> tape (saturation, wow and flutter, hiss) -> dry + echo send + reverb send -> limiter
 *   Mic ------------------------------------------------------------> dry + echo / reverb sends
 *
 * With every control at rest the chain is transparent (unity EQ, filters at their bypass
 * frequencies, sends at zero), so Easy mode sounds exactly like v1.
 */
(() => {
'use strict';
const CS = window.ChopShop;
if (!CS) return;
const { S } = CS;
const $ = (id) => document.getElementById(id);
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const store = {
  get(k, d) { try { const v = localStorage.getItem('chopshop.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('chopshop.' + k, JSON.stringify(v)); } catch (e) { /* storage blocked */ } },
};

// ------------------------------------------------------------------ parameters
const DEFAULTS = {
  xfade: 0.5, curve: 'smooth', lag: 1, cutB: false, bSource: 'deck', volA: 100, volB: 100,
  low: 0, mid: 0, high: 0, filter: 0, res: 30,
  echoOn: false, echoTime: 0.5, echoFb: 45, echoMix: 45,
  revOn: false, revSize: 2.5, revMix: 35,
  tapeOn: false, wow: 50, warmth: 40, hiss: 20,
};
const P = Object.assign({}, DEFAULTS);
let mode = store.get('mode', 'easy') === 'live' ? 'live' : 'easy';
let fx = null; // realtime chain

const beatOut = () => 60 / ((S.bpm || 90) * S.speed);
function eqDb(v) {
  if (v >= 0) return 6 * v / 100;
  if (v <= -97) return -60;                 // kill
  return -26 * Math.pow(-v / 100, 1.3);
}
function filterFreqs(v, sr) {
  const ny = sr / 2;
  if (Math.abs(v) < 3) return { lp: ny, hp: 0, on: false };
  if (v < 0) return { lp: 20000 * Math.pow(0.006, (-v - 3) / 97), hp: 0, on: true };
  return { lp: ny, hp: 20 * Math.pow(350, (v - 3) / 97), on: true };
}
function echoTail() { const fb = 0.9 * P.echoFb / 100; return fb < 0.05 ? P.echoTime * beatOut() * 2 : Math.min(8, P.echoTime * beatOut() * Math.log(0.001) / Math.log(fb)); }
const isNeutral = (p) => (p.bSource !== 'copy' || p.xfade <= 0.001) && p.xfade < 0.999 && !p.cutB && p.volA >= 100 && !p.low && !p.mid && !p.high && Math.abs(p.filter) < 3 && !p.echoOn && !p.revOn && !p.tapeOn;
// Crossfader gains. Smooth: the "no dip" DJ curve, where both decks are at full level in the
// middle and each one fades out only on the far side. Cut: hard switch at the very edges.
function xfGains(x, curve) {
  if (x <= 0.001) return [1, 0];
  if (x >= 0.999) return [0, 1];
  if (curve === 'cut') return [x > 0.95 ? (1 - x) / 0.05 : 1, x < 0.05 ? x / 0.05 : 1];
  return [x <= 0.5 ? 1 : Math.cos((x - 0.5) * Math.PI), x >= 0.5 ? 1 : Math.sin(x * Math.PI)];
}

const noiseCache = new Map();
function noiseBuffer(ctx) {
  const key = ctx.sampleRate;
  if (noiseCache.has(key)) return noiseCache.get(key);
  const n = ctx.sampleRate * 2, b = ctx.createBuffer(2, n, ctx.sampleRate);
  let s = 22222;
  for (let c = 0; c < 2; c++) { const d = b.getChannelData(c); for (let i = 0; i < n; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; d[i] = s / 0x3fffffff - 1; } }
  noiseCache.set(key, b);
  return b;
}
const irCache = new Map();
function makeIR(ctx, size) {
  const key = ctx.sampleRate + ':' + size.toFixed(1);
  if (irCache.has(key)) return irCache.get(key);
  const sr = ctx.sampleRate, pre = Math.round(0.012 * sr), n = pre + Math.round(size * sr);
  const b = ctx.createBuffer(2, n, sr);
  let seed = 9876;
  for (let c = 0; c < 2; c++) {
    const d = b.getChannelData(c);
    let y = 0;
    for (let i = pre; i < n; i++) {
      const t = (i - pre) / sr;
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const x = (seed / 0x3fffffff - 1) * Math.exp(-6.91 * t / size);
      const a = 0.85 * Math.exp(-t / (size * 0.5)) + 0.06;   // highs die first, like a real room
      y += a * (x - y);
      d[i] = y;
    }
    // a few early reflections
    for (const [ms, g] of [[11, 0.5], [19, 0.35], [29, 0.25], [41, 0.18]]) { const i = pre + Math.round((ms + c * 3) / 1000 * sr); if (i < n) d[i] += g; }
  }
  irCache.set(key, b);
  return b;
}
function satCurve(warmth) {
  const m = 0.8 * warmth / 100, k = 2.5, n = 2048, c = new Float32Array(n);
  const g0 = (1 - m) + m * k / Math.tanh(k);   // small-signal gain, divided out so quiet parts keep their level
  for (let i = 0; i < n; i++) { const x = (i / (n - 1)) * 2 - 1; c[i] = ((1 - m) * x + m * Math.tanh(k * x) / Math.tanh(k)) / g0; }
  return c;
}

// ------------------------------------------------------------------ the effect chain
function buildFx(ctx, realtime) {
  const N = { ctx, realtime, linked: { tape: false, rev: false }, timers: {} };
  const gain = (v) => { const g = ctx.createGain(); g.gain.value = v; return g; };
  const bq = (type, f, q, g) => { const b = ctx.createBiquadFilter(); b.type = type; b.frequency.value = f; if (q != null) b.Q.value = q; if (g != null) b.gain.value = g; return b; };
  N.input = gain(1);
  // Side B of the crossfader: Deck B, or a copy of Deck A running N beats behind
  // (DJ Screw's second turntable with the same record).
  N.xA = gain(1); N.xB = gain(0); N.xSum = gain(1);
  N.bDelay = ctx.createDelay(12); N.bCopy = gain(0); N.bDeck = gain(1); N.bSrc = gain(1);
  N.input.connect(N.xA); N.input.connect(N.bDelay); N.bDelay.connect(N.bCopy); N.bCopy.connect(N.bSrc);
  N.bDeck.connect(N.bSrc); N.bSrc.connect(N.xB);
  N.xA.connect(N.xSum); N.xB.connect(N.xSum);
  N.duck = gain(1);          // pulled down by the mic's talk-over ducking
  // 3-band EQ and the DJ filter
  N.low = bq('lowshelf', 250, null, 0); N.mid = bq('peaking', 1000, 0.7, 0); N.high = bq('highshelf', 3200, null, 0);
  N.lp = bq('lowpass', ctx.sampleRate / 2, 0); N.hp = bq('highpass', 0, 0);
  N.xSum.connect(N.duck); N.duck.connect(N.low); N.low.connect(N.mid); N.mid.connect(N.high); N.high.connect(N.lp); N.lp.connect(N.hp);
  // Tape: saturation, wow and flutter, a darker top end, hiss
  N.tapeOut = gain(1);
  N.tapeDry = gain(1); N.hp.connect(N.tapeDry); N.tapeDry.connect(N.tapeOut);
  N.shaper = ctx.createWaveShaper(); N.shaper.oversample = '2x'; N.shaper.curve = satCurve(P.warmth); N.curveWarmth = P.warmth;
  N.wow = ctx.createDelay(0.1); N.wow.delayTime.value = 0.012;
  N.tone = bq('lowpass', 14000, -3);
  N.tapeWet = gain(0);
  N.shaper.connect(N.wow); N.wow.connect(N.tone); N.tone.connect(N.tapeWet); N.tapeWet.connect(N.tapeOut);
  N.lfoW = ctx.createOscillator(); N.lfoW.frequency.value = 0.55; N.gW = gain(0); N.lfoW.connect(N.gW); N.gW.connect(N.wow.delayTime);
  N.lfoF = ctx.createOscillator(); N.lfoF.frequency.value = 6.3; N.gF = gain(0); N.lfoF.connect(N.gF); N.gF.connect(N.wow.delayTime);
  N.lfoW.start(); N.lfoF.start();
  N.noise = ctx.createBufferSource(); N.noise.buffer = noiseBuffer(ctx); N.noise.loop = true;
  N.hissHP = bq('highpass', 900, -3); N.hissLP = bq('lowpass', 7000, -3); N.hissG = gain(0);
  N.noise.connect(N.hissHP); N.hissHP.connect(N.hissLP); N.hissLP.connect(N.hissG); N.hissG.connect(N.tapeOut);
  N.noise.start();
  // Echo (beat-synced, each repeat a little darker) and reverb as sends
  N.out = gain(1);
  N.tapeOut.connect(N.out);
  N.echoSend = gain(0); N.echo = ctx.createDelay(8); N.echoLP = bq('lowpass', 3200, -3); N.echoHP = bq('highpass', 160, -3); N.echoFb = gain(0);
  N.tapeOut.connect(N.echoSend); N.echoSend.connect(N.echo); N.echo.connect(N.echoLP); N.echoLP.connect(N.echoHP);
  N.echoHP.connect(N.echoFb); N.echoFb.connect(N.echo); N.echoHP.connect(N.out);
  N.revSend = gain(0); N.conv = ctx.createConvolver(); N.conv.normalize = true; N.revRet = gain(1);
  N.revSend.connect(N.conv); N.conv.connect(N.revRet); N.revRet.connect(N.out);
  // Mic input joins after the music's EQ, filter and tape, with its own echo and reverb sends.
  N.micIn = gain(1); N.micEcho = gain(0); N.micRev = gain(0);
  N.micIn.connect(N.out); N.micIn.connect(N.micEcho); N.micEcho.connect(N.echo); N.micIn.connect(N.micRev); N.micRev.connect(N.conv);
  N.output = N.out;

  N.apply = function (p, active, immediate) {
    const now = ctx.currentTime;
    const set = (param, v, tc) => {
      if (immediate) { param.cancelScheduledValues(0); param.value = v; return; }
      tc = tc || 0.012;
      param.cancelScheduledValues(now);
      param.setTargetAtTime(v, now, tc);
      param.setValueAtTime(v, now + tc * 8); // land exactly on the target (bypass values must be exact)
    };
    const q = active ? p : Object.assign({}, p, { xfade: 0, cutB: false, volA: 100, low: 0, mid: 0, high: 0, filter: 0, echoOn: false, revOn: false, tapeOn: false });
    // crossfader + channel volumes (audio taper)
    const [a, b] = xfGains(q.cutB ? 1 : q.xfade, q.curve);
    set(N.xA.gain, a * Math.pow(q.volA / 100, 2), 0.003); set(N.xB.gain, b * Math.pow(q.volB / 100, 2), 0.003);
    set(N.bCopy.gain, q.bSource === 'copy' ? 1 : 0, 0.005); set(N.bDeck.gain, q.bSource === 'copy' ? 0 : 1, 0.005);
    set(N.bDelay.delayTime, clamp(q.lag * beatOut(), 0.01, 11.9), 0.05);
    // EQ + filter
    set(N.low.gain, eqDb(q.low)); set(N.mid.gain, eqDb(q.mid)); set(N.high.gain, eqDb(q.high));
    const ff = filterFreqs(q.filter, ctx.sampleRate), qdb = ff.on ? -3 + 12 * q.res / 100 : 0;
    set(N.lp.frequency, ff.lp); set(N.hp.frequency, ff.hp); set(N.lp.Q, qdb); set(N.hp.Q, qdb);
    // tape
    if (q.tapeOn && !N.linked.tape) { N.hp.connect(N.shaper); N.linked.tape = true; }
    clearTimeout(N.timers.tape);
    if (!q.tapeOn && N.linked.tape && realtime) N.timers.tape = setTimeout(() => { try { N.hp.disconnect(N.shaper); } catch (e) { /* gone */ } N.linked.tape = false; }, 400);
    if (N.curveWarmth !== q.warmth) { N.shaper.curve = satCurve(q.warmth); N.curveWarmth = q.warmth; }
    set(N.tapeWet.gain, q.tapeOn ? 1 : 0, 0.02); set(N.tapeDry.gain, q.tapeOn ? 0 : 1, 0.02);
    set(N.gW.gain, q.tapeOn ? 0.0022 * q.wow / 100 : 0, 0.05);
    set(N.gF.gain, q.tapeOn ? 0.00012 * q.wow / 100 : 0, 0.05);
    set(N.tone.frequency, 15000 - 7000 * q.warmth / 100);
    set(N.hissG.gain, q.tapeOn && q.hiss > 0 ? Math.pow(10, (-78 + 36 * q.hiss / 100) / 20) : 0);
    // echo: switching it off stops new sound going in and lets the repeats ring out
    set(N.echo.delayTime, clamp(q.echoTime * beatOut(), 0.02, 7.9), 0.06);
    set(N.echoSend.gain, q.echoOn ? q.echoMix / 100 : 0, 0.01);
    set(N.echoFb.gain, 0.9 * q.echoFb / 100, 0.02);
    // reverb
    if (q.revOn) {
      const ir = makeIR(ctx, q.revSize);
      if (N.conv.buffer !== ir) N.conv.buffer = ir;
      if (!N.linked.rev) { N.tapeOut.connect(N.revSend); N.linked.rev = true; }
    }
    if (q.micRevOn && !N.conv.buffer) N.conv.buffer = makeIR(ctx, q.revSize);
    clearTimeout(N.timers.rev);
    if (!q.revOn && N.linked.rev && realtime) N.timers.rev = setTimeout(() => { try { N.tapeOut.disconnect(N.revSend); } catch (e) { /* gone */ } N.linked.rev = false; }, (q.revSize + 0.5) * 1000);
    set(N.revSend.gain, q.revOn ? 0.9 * q.revMix / 100 : 0, 0.02);
  };
  return N;
}

function applyLive(immediate) { if (fx) fx.apply(P, mode === 'live', immediate); }

// ------------------------------------------------------------------ engine hooks
CS.register({
  graph(ctx, G) {
    fx = buildFx(ctx, true);
    G.master.disconnect(G.limiter);
    G.master.connect(fx.input);
    fx.output.connect(G.limiter);
    G.fx = fx;
    applyLive(true);
  },
  tempo() { applyLive(false); },
  cues() { renderCues(); },
  track() { renderCues(); },
  state() { renderPads(); },
  offlineTail() {
    if (mode !== 'live') return 0;
    return Math.max(P.echoOn ? echoTail() : 0, P.revOn ? P.revSize : 0);
  },
  offlineChain(oc, node) {
    if (mode !== 'live') return null;
    const p = Object.assign({}, P, { cutB: false });
    if (isNeutral(p)) return null;
    const c = buildFx(oc, false);
    c.apply(p, true, true);
    node.connect(c.input);
    return c.output;
  },
});

// ------------------------------------------------------------------ UI: controls
const SLIDERS = [
  { id: 'xfade', min: 0, max: 100, step: 1, get: () => P.xfade * 100, set: (v) => { P.xfade = v / 100; }, fmt: (v) => { const [a, b] = xfGains(v / 100, P.curve); return a >= 0.999 && b >= 0.999 ? 'A + B' : b <= 0.001 ? 'A' : a <= 0.001 ? 'B' : 'A ' + Math.round(a * 100) + ' · B ' + Math.round(b * 100); } },
  { id: 'volA', min: 0, max: 100, step: 1, key: 'volA', fmt: fmtVol },
  { id: 'volB', min: 0, max: 100, step: 1, key: 'volB', fmt: fmtVol },
  { id: 'eqLow', min: -100, max: 100, step: 1, key: 'low', fmt: fmtEq },
  { id: 'eqMid', min: -100, max: 100, step: 1, key: 'mid', fmt: fmtEq },
  { id: 'eqHigh', min: -100, max: 100, step: 1, key: 'high', fmt: fmtEq },
  { id: 'filter', min: -100, max: 100, step: 1, key: 'filter', fmt: (v) => { const f = filterFreqs(v, 48000); return !f.on ? 'Off' : v < 0 ? 'Low-pass ' + fmtHz(f.lp) : 'High-pass ' + fmtHz(f.hp); } },
  { id: 'res', min: 0, max: 100, step: 1, key: 'res', fmt: (v) => String(v) },
  { id: 'echoFb', min: 0, max: 100, step: 1, key: 'echoFb', fmt: (v) => v + '%' },
  { id: 'echoMix', min: 0, max: 100, step: 1, key: 'echoMix', fmt: (v) => v + '%' },
  { id: 'revSize', min: 5, max: 60, step: 1, get: () => Math.round(P.revSize * 10), set: (v) => { P.revSize = v / 10; }, fmt: (v) => (v / 10).toFixed(1) + ' s', onChange: true },
  { id: 'revMix', min: 0, max: 100, step: 1, key: 'revMix', fmt: (v) => v + '%' },
  { id: 'wow', min: 0, max: 100, step: 1, key: 'wow', fmt: (v) => String(v) },
  { id: 'warmth', min: 0, max: 100, step: 1, key: 'warmth', fmt: (v) => String(v) },
  { id: 'hiss', min: 0, max: 100, step: 1, key: 'hiss', fmt: (v) => String(v) },
];
function fmtVol(v) { return v <= 0 ? 'Off' : v >= 100 ? '0 dB' : (40 * Math.log10(v / 100)).toFixed(1) + ' dB'; }
function fmtEq(v) { const db = eqDb(v); return db <= -59 ? 'KILL' : (db > 0.05 ? '+' : db < -0.05 ? '−' : '') + Math.abs(db).toFixed(1) + ' dB'; }
function fmtHz(f) { return f >= 1000 ? (f / 1000).toFixed(f >= 10000 ? 0 : 1) + ' kHz' : Math.round(f) + ' Hz'; }
const sliderGet = (s) => (s.get ? s.get() : P[s.key]);
const sliderSet = (s, v) => { if (s.set) s.set(v); else P[s.key] = v; };

function syncControls() {
  for (const s of SLIDERS) {
    const el = $('lv-' + s.id);
    if (!el) continue;
    const v = Math.round(sliderGet(s));
    el.value = String(v);
    $('lv-' + s.id + '-r').textContent = s.fmt(v);
    el.setAttribute('aria-valuetext', s.fmt(v));
  }
  const pressOnly = (id, attr, val) => document.querySelectorAll('#' + id + ' .btn').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset[attr] === String(val))));
  pressOnly('lv-lag', 'lag', P.lag);
  pressOnly('lv-curve', 'curve', P.curve);
  pressOnly('lv-echoTime', 'time', P.echoTime);
  for (const k of ['echoOn', 'revOn', 'tapeOn']) { const b = $('lv-' + k); b.setAttribute('aria-pressed', String(P[k])); b.textContent = P[k] ? 'On' : 'Off'; }
}

function setMode(m) {
  mode = m === 'live' ? 'live' : 'easy';
  store.set('mode', mode);
  document.body.classList.toggle('mode-live', mode === 'live');
  $('livePanel').hidden = mode !== 'live';
  document.querySelectorAll('#modeSeg .btn').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === mode)));
  if (mode !== 'live') { CS.endSlip(true); P.cutB = false; }
  applyLive(false);
  CS.emit('mode', mode);
  layout();
  CS.requestDraw();
}

// ------------------------------------------------------------------ UI: pads
function renderCues() {
  document.querySelectorAll('.pad[data-act="cue"]').forEach((b) => {
    const n = +b.dataset.n, idx = S.cues[n];
    b.classList.toggle('set', idx != null);
    const sm = b.querySelector('small');
    sm.textContent = idx != null && S.grid && idx < S.grid.length ? CS.fmtTime(S.grid[idx]) : 'tap to set';
  });
}
function renderPads() {
  const brake = document.querySelector('.pad[data-act="brake"]');
  if (brake) { brake.querySelector('b').textContent = S.playing ? 'BRAKE' : 'START'; brake.querySelector('small').textContent = S.playing ? 'tape stop' : 'tape start'; }
}
function padDown(btn) {
  const act = btn.dataset.act;
  if (!S.buffer) return;
  btn.classList.add('on');
  if (act === 'cue') {
    const n = +btn.dataset.n;
    btn._held = false;
    clearTimeout(btn._timer);
    btn._timer = setTimeout(() => { btn._held = true; if (S.cues[n] != null) { CS.clearCue(n); flash(btn); } }, 650);
  } else if (act === 'roll' || act === 'reverse') {
    const ok = act === 'roll' ? CS.rollStart(+btn.dataset.frac) : CS.reverseStart();
    if (ok) CS.E.slip.owner = btn; else btn.classList.remove('on');
  } else if (act === 'cutb') {
    P.cutB = true; applyLive(false);
  } else if (act === 'brake') {
    if (S.playing) CS.brake(); else CS.spinUp();
  } else if (act === 'spinback') {
    CS.spinback();
  }
}
function padUp(btn) {
  const act = btn.dataset.act;
  if (!btn.classList.contains('on')) return;
  btn.classList.remove('on');
  if (act === 'cue') {
    clearTimeout(btn._timer);
    if (btn._held) return;
    const n = +btn.dataset.n;
    if (S.cues[n] == null) CS.setCue(n); else CS.triggerCue(n);
  } else if (act === 'roll' || act === 'reverse') {
    // Only the pad that started the current roll or reverse may end it (multi-touch).
    if (CS.E.slip && CS.E.slip.owner === btn) CS.endSlip(false);
  } else if (act === 'cutb') {
    P.cutB = false; applyLive(false);
  }
}
function flash(btn) { btn.classList.add('flash'); setTimeout(() => btn.classList.remove('flash'), 220); }

// ------------------------------------------------------------------ layout: second column on wide screens
const wideMQ = window.matchMedia('(min-width: 1100px)');
function layout() {
  const side = $('sideCol');
  if (!side) return;
  const wide = wideMQ.matches;
  document.body.classList.toggle('wide', wide);
  for (const id of ['songsPanel', 'livePanel']) {
    const el = $(id), slot = $(id + 'Slot');
    if (!el || !slot) continue;
    if (wide && el.parentNode !== side) side.appendChild(el);
    else if (!wide && el.parentNode === side) slot.parentNode.insertBefore(el, slot);
  }
  side.hidden = !wide;
  CS.requestDraw();
}

// ------------------------------------------------------------------ wiring
function bind() {
  for (const s of SLIDERS) {
    const el = $('lv-' + s.id);
    if (!el) continue;
    el.min = String(s.min); el.max = String(s.max); el.step = String(s.step);
    const onInput = () => { sliderSet(s, +el.value); $('lv-' + s.id + '-r').textContent = s.fmt(+el.value); el.setAttribute('aria-valuetext', s.fmt(+el.value)); if (!s.onChange) applyLive(false); };
    el.addEventListener('input', onInput);
    if (s.onChange) el.addEventListener('change', () => applyLive(false));
    const resetValue = s.key ? DEFAULTS[s.key] : s.id === 'xfade' ? DEFAULTS.xfade * 100 : DEFAULTS.revSize * 10;
    el.addEventListener('dblclick', () => { sliderSet(s, resetValue); syncControls(); applyLive(false); });
  }
  document.querySelectorAll('#lv-lag .btn').forEach((b) => b.addEventListener('click', () => { P.lag = +b.dataset.lag; syncControls(); applyLive(false); }));
  document.querySelectorAll('#lv-curve .btn').forEach((b) => b.addEventListener('click', () => { P.curve = b.dataset.curve; syncControls(); applyLive(false); }));
  $('lv-xfCenter').addEventListener('click', () => { P.xfade = 0.5; syncControls(); applyLive(false); });
  document.querySelectorAll('#lv-echoTime .btn').forEach((b) => b.addEventListener('click', () => { P.echoTime = +b.dataset.time; syncControls(); applyLive(false); }));
  for (const k of ['echoOn', 'revOn', 'tapeOn']) $('lv-' + k).addEventListener('click', () => { P[k] = !P[k]; syncControls(); applyLive(false); });
  $('lv-mixReset').addEventListener('click', () => { Object.assign(P, { low: 0, mid: 0, high: 0, filter: 0, res: DEFAULTS.res }); syncControls(); applyLive(false); });
  $('lv-fxReset').addEventListener('click', () => { Object.assign(P, { echoOn: false, revOn: false, tapeOn: false }); syncControls(); applyLive(false); });
  document.querySelectorAll('#modeSeg .btn').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));

  // tabs (phone and tablet; on wide screens all three panels show)
  const tabs = Array.from(document.querySelectorAll('#liveTabs [role="tab"]'));
  const showTab = (t) => {
    for (const x of tabs) {
      const on = x === t;
      x.setAttribute('aria-selected', String(on)); x.tabIndex = on ? 0 : -1;
      $(x.getAttribute('aria-controls')).classList.toggle('is-active', on);
    }
    store.set('tab', t.id);
  };
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => showTab(t));
    t.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      const n = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
      showTab(n); n.focus();
    });
  });
  showTab($(store.get('tab', 'tabPads')) || tabs[0]);

  // pads: multi-touch friendly, each pad tracks its own pointer
  document.querySelectorAll('.pad').forEach((btn) => {
    btn.addEventListener('pointerdown', (e) => { e.preventDefault(); try { btn.setPointerCapture(e.pointerId); } catch (err) { /* pointer already gone */ } padDown(btn); });
    btn.addEventListener('pointerup', () => padUp(btn));
    btn.addEventListener('pointercancel', () => padUp(btn));
    btn.addEventListener('lostpointercapture', () => padUp(btn));
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
    btn.addEventListener('keydown', (e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); e.stopPropagation(); padDown(btn); } });
    btn.addEventListener('keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); padUp(btn); } });
  });

  // keyboard: 1-4 cues (Shift clears), Q W E R rolls, V reverse, X cut to B, B brake, N spinback
  const KEYPAD = { 1: '[data-act="cue"][data-n="0"]', 2: '[data-act="cue"][data-n="1"]', 3: '[data-act="cue"][data-n="2"]', 4: '[data-act="cue"][data-n="3"]',
    q: '[data-act="roll"][data-frac="1"]', w: '[data-act="roll"][data-frac="0.5"]', e: '[data-act="roll"][data-frac="0.25"]', r: '[data-act="roll"][data-frac="0.125"]',
    v: '[data-act="reverse"]', x: '[data-act="cutb"]', b: '[data-act="brake"]', n: '[data-act="spinback"]' };
  const keyTarget = (e) => {
    if (mode !== 'live' || e.metaKey || e.ctrlKey || e.altKey) return null;
    const tag = (e.target && e.target.tagName) || '';
    if ((tag === 'INPUT' && e.target.type !== 'range') || tag === 'SELECT' || tag === 'TEXTAREA') return null;
    const k = e.code && e.code.startsWith('Digit') ? e.code.slice(5) : e.key.toLowerCase();
    return KEYPAD[k] ? document.querySelector('.pad' + KEYPAD[k]) : null;
  };
  window.addEventListener('keydown', (e) => {
    const btn = keyTarget(e);
    if (!btn || e.repeat) return;
    e.preventDefault();
    if (e.shiftKey && btn.dataset.act === 'cue') { CS.clearCue(+btn.dataset.n); return; }
    padDown(btn);
  });
  window.addEventListener('keyup', (e) => { const btn = keyTarget(e); if (btn) padUp(btn); });
  // Switching windows mid-hold never delivers the key-up: let go of every held pad.
  window.addEventListener('blur', () => { document.querySelectorAll('.pad.on').forEach((b) => padUp(b)); });

  if (wideMQ.addEventListener) wideMQ.addEventListener('change', layout); else wideMQ.addListener(layout);
  syncControls(); renderCues(); renderPads();
  setMode(mode);
}

window.ChopShopLive = { P, DEFAULTS, setMode, getMode: () => mode, apply: applyLive, sync: syncControls, buildFx, eqDb, filterFreqs, xfGains, fx: () => fx };
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind); else bind();
})();
