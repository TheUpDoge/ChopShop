// Runs the app's analyzeCore() directly in Node against WAV files with known beat grids.
const fs = require('fs'), path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const a = src.indexOf('function analyzeCore('), b = src.indexOf('function workerMain(');
const analyzeCore = new Function(src.slice(a, b) + '; return analyzeCore;')();
function readWav(file) {
  const buf = fs.readFileSync(file); let o = 12, fmt, data;
  while (o < buf.length) { const id = buf.toString('ascii', o, o + 4), sz = buf.readUInt32LE(o + 4); if (id === 'fmt ') fmt = { ch: buf.readUInt16LE(o + 10), sr: buf.readUInt32LE(o + 12), bits: buf.readUInt16LE(o + 22) }; if (id === 'data') data = buf.subarray(o + 8, o + 8 + sz); o += 8 + sz + (sz & 1); }
  const n = data.length / (fmt.ch * 2), L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) { L[i] = data.readInt16LE(i * fmt.ch * 2) / 32768; R[i] = fmt.ch > 1 ? data.readInt16LE(i * fmt.ch * 2 + 2) / 32768 : L[i]; }
  return { L, R, sr: fmt.sr };
}
function score(beats, truth) {
  // mean abs error of each true beat to nearest detected beat, and hit rate within 35 ms
  let err = 0, hits = 0, signed = 0;
  for (const t of truth) { let best = 1e9, bs = 0; for (const x of beats) { const d = Math.abs(x - t); if (d < best) { best = d; bs = x - t; } } err += best; signed += bs; if (best < 0.035) hits++; }
  return { meanErrMs: +(1000 * err / truth.length).toFixed(1), meanSignedMs: +(1000 * signed / truth.length).toFixed(1), hitRate: +(hits / truth.length).toFixed(3) };
}
const file = process.argv[2], truthFile = process.argv[3];
const { L, R, sr } = readWav(file);
const t0 = Date.now();
const res = analyzeCore(L, R, sr);
const ms = Date.now() - t0;
const out = { file: path.basename(file), ms, bpm: +res.bpm.toFixed(3), constant: res.constant, barPhase: res.barPhase, nBeats: res.beats.length, first: Array.from(res.beats.slice(0, 4)).map(x => +x.toFixed(4)) };
if (truthFile) {
  const tr = JSON.parse(fs.readFileSync(truthFile, 'utf8'));
  Object.assign(out, score(Array.from(res.beats), tr.beats), { truthBpm: tr.bpm });
  // downbeat check: is the first detected downbeat a true downbeat?
  const dbIdx = []; for (let i = 0; i < res.beats.length; i++) if (((i - res.barPhase) % 4 + 4) % 4 === 0) dbIdx.push(res.beats[i]);
  out.downbeatOk = score(dbIdx.slice(4, -2), tr.downbeats.slice(3, -2)).hitRate;
}
console.log(JSON.stringify(out));
