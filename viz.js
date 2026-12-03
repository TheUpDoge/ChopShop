/* Chop Shop visuals: an audio-reactive visualizer in the deck screen (waterfall, bars or
 * pulse ring) and a slow purple background that breathes with the beat.
 *
 * Visual only: it reads an AnalyserNode tapped after the output stage and never touches the
 * sound or the export. Frame rate and canvas size are capped, it backs off further if frames
 * take too long, and it stops drawing when the tab is hidden or animations are off. Audio runs
 * on its own thread, so a slow frame can only drop a frame, never a beat.
 */
(() => {
'use strict';
const CS = window.ChopShop;
if (!CS) return;
const { S } = CS;
const $ = (id) => document.getElementById(id);
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const ls = {
  get(k, d) { try { const v = localStorage.getItem('chopshop.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('chopshop.' + k, JSON.stringify(v)); } catch (e) { /* storage blocked */ } },
};
const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
let on = ls.get('anim', !reduced);
let style = ['waterfall', 'bars', 'ring'].includes(ls.get('vizStyle')) ? ls.get('vizStyle') : 'waterfall';

let analyser = null, freq = null, sr = 44100;
let vc, vx, bc, bx;          // visualizer and background canvases + contexts
let quality = 1;             // 1, 0.75 or 0.5 of the capped resolution
let minGap = 1000 / 30;      // ms between visualizer frames (30 fps cap)
let lastViz = 0, lastBg = 0, idleFrames = 0;
let lut = null, cols = null, grad = null, layoutKey = '';
const stats = { frames: 0, bgFrames: 0, workAvg: 0, workMax: 0, quality: 1, fpsCap: 30, since: performance.now() };
const bars = { level: null, peak: null };
let COL = {};

function readColors() {
  const cs = getComputedStyle(document.documentElement);
  for (const k of ['well', 'lean', 'lean-hi', 'lean-deep', 'vfd', 'fg', 'dim']) COL[k] = cs.getPropertyValue('--' + k).trim() || '#9d4dff';
  // Waterfall palette: black, deep purple, lean purple, lilac, styrofoam white.
  const stops = [[0, '#07030d'], [0.35, COL['lean-deep']], [0.65, COL.lean], [0.85, COL['lean-hi']], [1, '#fff4ff']].map(([p, c]) => [p, hex(c)]);
  lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const x = i / 255;
    let j = 0; while (j < stops.length - 2 && x > stops[j + 1][0]) j++;
    const [p0, c0] = stops[j], [p1, c1] = stops[j + 1], t = clamp((x - p0) / (p1 - p0), 0, 1);
    for (let k = 0; k < 3; k++) lut[i * 3 + k] = c0[k] + (c1[k] - c0[k]) * t;
  }
}
function hex(h) { h = h.replace('#', ''); if (h.length === 3) h = h.split('').map((c) => c + c).join(''); const n = parseInt(h, 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }

// ------------------------------------------------------------------ beat clock
function beatPulse() {
  if (!S.beats || !S.playing) return { pulse: 0, down: false, bar: 0, beat: 0 };
  const pos = CS.audiblePos(), b = S.beats, i = CS.beatIndexAtOrBefore(pos);
  const len = i + 1 < b.length ? b[i + 1] - b[i] : 60 / (S.bpm || 90);
  const ph = clamp((pos - b[i]) / len, 0, 1);
  const bp = CS.barPosOfBeat(i);
  return { pulse: Math.exp(-ph * 5), down: bp === 0, bar: Math.floor((i - S.barPhase) / 4) + 1, beat: bp + 1 };
}
function band(lo, hi) {
  if (!freq) return 0;
  const bin = (f) => clamp(Math.round(f / (sr / 2) * freq.length), 0, freq.length - 1);
  let s = 0, n = 0;
  for (let i = bin(lo); i <= bin(hi); i++) { s += freq[i]; n++; }
  return n ? s / n / 255 : 0;
}

// ------------------------------------------------------------------ sizing
function sizeViz() {
  const dpr = Math.min(1.5, window.devicePixelRatio || 1);
  const w = Math.max(1, Math.min(720, Math.round(vc.clientWidth * dpr * quality)));
  const h = Math.max(1, Math.min(240, Math.round(vc.clientHeight * dpr * quality)));
  const key = w + 'x' + h + ':' + style + ':' + quality;
  if (vc.width !== w || vc.height !== h) { vc.width = w; vc.height = h; }
  if (key !== layoutKey) {
    layoutKey = key;
    vx.fillStyle = '#07030d'; vx.fillRect(0, 0, w, h);
    // log-frequency columns, 35 Hz to 15 kHz
    const n = freq ? freq.length : 2048, fLo = 35, fHi = Math.min(15000, sr / 2 * 0.95);
    const toBin = (f) => clamp(f / (sr / 2) * n, 0, n - 1);   // fractional bin
    const count = style === 'waterfall' ? w : style === 'bars' ? clamp(Math.floor(w / (9 * dpr * quality)), 24, 64) : 48;
    cols = new Array(count);
    for (let x = 0; x < count; x++) {
      const a = fLo * Math.pow(fHi / fLo, x / count), b = fLo * Math.pow(fHi / fLo, (x + 1) / count);
      cols[x] = [toBin(a), Math.max(toBin(a), toBin(b))];
    }
    bars.level = new Float32Array(count); bars.peak = new Float32Array(count);
    grad = vx.createLinearGradient(0, h, 0, 0);
    grad.addColorStop(0, COL['lean-deep']); grad.addColorStop(0.6, COL.lean); grad.addColorStop(1, COL['lean-hi']);
  }
}
function colVal(c) {
  // Low frequencies: several columns share one FFT bin, so interpolate instead of repeating it.
  if (c[1] - c[0] < 1.5) { const x = (c[0] + c[1]) / 2, i = Math.floor(x), f = x - i; return freq[i] * (1 - f) + freq[Math.min(freq.length - 1, i + 1)] * f; }
  let m = 0; for (let i = Math.round(c[0]); i <= Math.round(c[1]); i++) if (freq[i] > m) m = freq[i];
  return m;
}

// ------------------------------------------------------------------ styles
function drawWaterfall(bp) {
  const w = vc.width, h = vc.height, dy = Math.max(1, Math.round(h / 100));
  vx.drawImage(vc, 0, 0, w, h - dy, 0, dy, w, h - dy);
  const row = vx.createImageData(w, dy), d = row.data, boost = 1 + 0.25 * bp.pulse * (bp.down ? 1.4 : 1);
  for (let x = 0; x < w; x++) {
    const v = clamp(Math.round(Math.pow(colVal(cols[x]) / 255, 1.4) * 255 * boost), 0, 255) * 3;
    for (let y = 0; y < dy; y++) { const o = (y * w + x) * 4; d[o] = lut[v]; d[o + 1] = lut[v + 1]; d[o + 2] = lut[v + 2]; d[o + 3] = 255; }
  }
  vx.putImageData(row, 0, 0);
}
function drawBars(bp) {
  const w = vc.width, h = vc.height, n = cols.length, bw = w / n, gap = Math.max(1, Math.round(bw * 0.22));
  vx.fillStyle = '#07030d'; vx.fillRect(0, 0, w, h);
  if (bp.pulse > 0.05) { vx.globalAlpha = 0.18 * bp.pulse * (bp.down ? 1.5 : 1); vx.fillStyle = COL['lean-deep']; vx.fillRect(0, 0, w, h); vx.globalAlpha = 1; }
  vx.fillStyle = grad;
  for (let i = 0; i < n; i++) {
    const v = Math.pow(colVal(cols[i]) / 255, 1.3);
    bars.level[i] = Math.max(v, bars.level[i] * 0.84);
    bars.peak[i] = Math.max(bars.level[i], bars.peak[i] - 0.012);
    const bh = Math.round(bars.level[i] * (h - 6));
    vx.fillRect(Math.round(i * bw), h - bh, Math.max(1, Math.round(bw) - gap), bh);
  }
  vx.fillStyle = COL.vfd;
  for (let i = 0; i < n; i++) vx.fillRect(Math.round(i * bw), h - 4 - Math.round(bars.peak[i] * (h - 6)), Math.max(1, Math.round(bw) - gap), 2);
}
function drawRing(bp) {
  const w = vc.width, h = vc.height, cx = w / 2, cy = h / 2, m = Math.min(w, h);
  vx.globalAlpha = 0.35; vx.fillStyle = '#07030d'; vx.fillRect(0, 0, w, h); vx.globalAlpha = 1;
  const bass = band(30, 140);
  const R = m * 0.24 * (1 + 0.12 * bp.pulse * (bp.down ? 1.4 : 1) + 0.18 * bass);
  const n = cols.length;
  vx.lineWidth = Math.max(1.5, m / 90);
  vx.strokeStyle = COL['lean-hi'];
  vx.beginPath();
  for (let i = 0; i < n; i++) {
    const v = Math.pow(colVal(cols[i]) / 255, 1.2), len = v * m * 0.24;
    for (const side of [-1, 1]) {
      const a = -Math.PI / 2 + side * (i + 0.5) / n * Math.PI;
      vx.moveTo(cx + Math.cos(a) * R, cy + Math.sin(a) * R);
      vx.lineTo(cx + Math.cos(a) * (R + len), cy + Math.sin(a) * (R + len));
    }
  }
  vx.stroke();
  vx.strokeStyle = COL.lean; vx.lineWidth = Math.max(2, m / 50);
  vx.beginPath(); vx.arc(cx, cy, R * 0.92, 0, Math.PI * 2); vx.stroke();
  if (S.playing && S.beats) {
    vx.fillStyle = COL.vfd; vx.textAlign = 'center'; vx.textBaseline = 'middle';
    vx.font = Math.round(R * 0.72) + 'px VT323, monospace';
    vx.fillText(bp.bar + '.' + bp.beat, cx, cy + R * 0.04);
  }
}

// ------------------------------------------------------------------ background drift
function drawBg(ts, bp) {
  const W = bc.width, H = bc.height, t = ts / 1000;
  bx.clearRect(0, 0, W, H);
  const glow = S.playing ? 0.22 * bp.pulse * (bp.down ? 1.4 : 1) : 0;
  const blobs = [
    [0.5 + 0.32 * Math.sin(t * 0.043), 0.30 + 0.22 * Math.sin(t * 0.031 + 1), 0.75, COL.lean, 0.20 + glow],
    [0.5 + 0.38 * Math.sin(t * 0.029 + 2.1), 0.70 + 0.20 * Math.sin(t * 0.037 + 0.4), 0.85, COL['lean-deep'], 0.30 + glow * 0.6],
    [0.5 + 0.30 * Math.sin(t * 0.051 + 4.2), 0.50 + 0.30 * Math.sin(t * 0.023 + 2.7), 0.55, COL['lean-hi'], 0.08 + glow * 0.5],
  ];
  for (const [x, y, r, c, a] of blobs) {
    const g = bx.createRadialGradient(x * W, y * H, 0, x * W, y * H, r * Math.max(W, H));
    g.addColorStop(0, c); g.addColorStop(1, 'rgba(0,0,0,0)');
    bx.globalAlpha = clamp(a, 0, 0.6);
    bx.fillStyle = g; bx.fillRect(0, 0, W, H);
  }
  bx.globalAlpha = 1;
}
function sizeBg() {
  const aspect = window.innerHeight / Math.max(1, window.innerWidth);
  const w = 96, h = Math.max(48, Math.round(96 * aspect));
  if (bc.width !== w || bc.height !== h) { bc.width = w; bc.height = h; }
}

// ------------------------------------------------------------------ frame loop
function loop(ts) {
  requestAnimationFrame(loop);
  if (!on || document.hidden || !vc) return;
  const bgGap = S.playing ? 50 : 125;   // 20 fps playing, 8 fps idle
  const doViz = ts - lastViz >= minGap - 1;
  const doBg = ts - lastBg >= bgGap - 1;
  if (!doViz && !doBg) return;
  const t0 = performance.now();
  if (analyser) analyser.getByteFrequencyData(freq);
  const bp = beatPulse();
  if (doViz) {
    lastViz = ts;
    idleFrames = S.playing ? 0 : idleFrames + 1;
    if (idleFrames < 45) {      // let the picture settle after pause, then stop drawing
      sizeViz();
      if (style === 'waterfall') drawWaterfall(bp); else if (style === 'bars') drawBars(bp); else drawRing(bp);
      stats.frames++;
    }
  }
  if (doBg) { lastBg = ts; sizeBg(); drawBg(ts, bp); stats.bgFrames++; }
  const work = performance.now() - t0;
  stats.workAvg = stats.workAvg * 0.95 + work * 0.05;
  stats.workMax = Math.max(stats.workMax, work);
  // Back off if frames get expensive; recover slowly when there is headroom.
  if (stats.workAvg > 8 && quality > 0.5) { quality = quality > 0.75 ? 0.75 : 0.5; minGap = 1000 / 20; stats.workAvg = 4; layoutKey = ''; }
  else if (stats.workAvg < 2 && quality < 1 && stats.frames % 300 === 0) { quality = quality < 0.75 ? 0.75 : 1; minGap = 1000 / (quality === 1 ? 30 : 20); layoutKey = ''; }
  stats.quality = quality; stats.fpsCap = Math.round(1000 / minGap);
}

function setOn(v) {
  on = !!v;
  ls.set('anim', on);
  $('animBtn').setAttribute('aria-pressed', String(on));
  $('animBtn').textContent = on ? 'Motion on' : 'Motion off';
  vc.hidden = !on; bc.hidden = !on;
  layoutKey = '';
  CS.requestDraw();
}
function setStyle(v) {
  style = v;
  ls.set('vizStyle', v);
  document.querySelectorAll('#vizStyle .btn').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.viz === v)));
  layoutKey = ''; idleFrames = 0;
}

CS.register({
  graph(ctx, G) {
    analyser = ctx.createAnalyser();
    analyser.fftSize = 4096; analyser.smoothingTimeConstant = 0.5;
    analyser.minDecibels = -92; analyser.maxDecibels = -18;
    freq = new Uint8Array(analyser.frequencyBinCount);
    sr = ctx.sampleRate;
    G.post.connect(analyser);
    layoutKey = '';
  },
  state() { idleFrames = 0; },
  track() { layoutKey = ''; idleFrames = 0; },
});

function bind() {
  vc = $('vizCanvas'); bc = $('bgCanvas');
  if (!vc || !bc) return;
  vx = vc.getContext('2d'); bx = bc.getContext('2d');
  readColors();
  $('animBtn').addEventListener('click', () => setOn(!on));
  document.querySelectorAll('#vizStyle .btn').forEach((b) => b.addEventListener('click', () => setStyle(b.dataset.viz)));
  window.addEventListener('resize', () => { layoutKey = ''; });
  setStyle(style); setOn(on);
  requestAnimationFrame(loop);
}
window.ChopShopViz = { stats, setOn, setStyle, isOn: () => on, getStyle: () => style };
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind); else bind();
})();
