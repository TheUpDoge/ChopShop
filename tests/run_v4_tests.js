// Chop Shop v4 (production) tests: the queue, the bug-sweep fixes, offline use, every input
// path, keyboard shortcuts, a monkey test for console errors, and verified MP3/WAV exports of
// chopped tracks (including a real recording when tests/assets/real_house.mp3 is present).
//   node tests/run_v4_tests.js http://localhost:8765/      (or: npm test)
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const BASE = process.argv[2] || 'http://localhost:8765/';
const ROOT = path.join(__dirname, '..');
const ASSETS = path.join(__dirname, 'assets');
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
  wav(name, f, secs) {
    const sr = 44100, n = Math.round(sr * secs), pcm = new Int16Array(n * 2);
    for (let i = 0; i < n; i++) { const t = i / sr, beat = (t * 2) % 1, v = Math.round(9000 * Math.sin(2 * Math.PI * f * t) * (beat < 0.15 ? 1 : 0.35)); pcm[2 * i] = v; pcm[2 * i + 1] = v; }
    const h = new DataView(new ArrayBuffer(44)), w = (o, s) => { for (let i = 0; i < 4; i++) h.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); h.setUint32(4, 36 + pcm.byteLength, true); w(8, 'WAVE'); w(12, 'fmt '); h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 2, true);
    h.setUint32(24, sr, true); h.setUint32(28, sr * 4, true); h.setUint16(32, 4, true); h.setUint16(34, 16, true); w(36, 'data'); h.setUint32(40, pcm.byteLength, true);
    return new File([h.buffer, pcm.buffer], name, { type: 'audio/wav' });
  },
  async saveFile(file) {
    const cs = window.ChopShop, S = cs.S;
    await cs.loadFile(file);
    document.getElementById('saveSongBtn').click();
    for (let i = 0; i < 60 && !S.songId; i++) await H.sleep(100);
    return S.songId;
  },
  sineBuf(D, f, amp) {
    const S = window.ChopShop.S, sr = S.ctx.sampleRate, b = S.ctx.createBuffer(2, Math.round(D * sr), sr);
    for (let c = 0; c < 2; c++) { const d = b.getChannelData(c); for (let i = 0; i < d.length; i++) d[i] = amp * Math.sin(2 * Math.PI * f * i / sr); }
    return b;
  },
  b64: async (blob) => { const u8 = new Uint8Array(await blob.arrayBuffer()); let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); },
  q: () => window.ChopShopLibrary.queue(),
};`;

// Decode an audio file with ffmpeg to left and right float channels. (Not ffmpeg's mono
// downmix: that adds the channels at -3 dB each, so identical channels read +3 dB hot.)
function decode(file) {
  const buf = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'f32le', '-ac', '2', '-ar', '44100', '-'], { maxBuffer: 1 << 30 });
  const all = new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4), n = all.length / 2;
  const L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) { L[i] = all[2 * i]; R[i] = all[2 * i + 1]; }
  return { L, R };
}
function analyseExport(wavFile, mp3File, spliceTimes, expectSeconds) {
  const wd = decode(wavFile), w = wd.L, m = decode(mp3File).L, sr = 44100;
  let peak = 0, clipped = 0;
  for (const ch of [wd.L, wd.R]) for (const v of ch) { const a = Math.abs(v); if (a > peak) peak = a; if (a >= 0.999) clipped++; }
  // curvature at the splices versus the music's own top 0.1%
  const d2 = new Float32Array(w.length);
  for (let i = 1; i < w.length - 1; i++) d2[i] = Math.abs(w[i + 1] - 2 * w[i] + w[i - 1]);
  const sorted = Float32Array.from(d2).sort();
  const p999 = sorted[Math.floor(sorted.length * 0.999)];
  let worst = 0;
  for (const t of spliceTimes) {
    const a = Math.max(1, Math.round((t - 0.014) * sr)), b = Math.min(w.length - 1, Math.round((t + 0.001) * sr));
    let mx = 0; for (let i = a; i < b; i++) if (d2[i] > mx) mx = d2[i];
    worst = Math.max(worst, mx / p999);
  }
  // MP3 matches the WAV once the encoder delay is lined up
  const N = Math.min(w.length, m.length) - 4000, start = Math.round(sr * 2);
  let best = -1, lag = 0;
  for (let l = 0; l < 3000; l++) {
    let xy = 0, xx = 0, yy = 0;
    for (let i = start; i < start + sr * 3 && i + l < m.length; i += 2) { const x = w[i], y = m[i + l]; xy += x * y; xx += x * x; yy += y * y; }
    const c = xy / Math.sqrt(xx * yy + 1e-12);
    if (c > best) { best = c; lag = l; }
  }
  void N;
  return { wavSec: w.length / sr, mp3Sec: m.length / sr, expectSeconds, peak, clipped, spliceRatio: worst, splices: spliceTimes.length, mp3Corr: best, mp3Lag: lag };
}

(async () => {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });

  // ================================================================ the queue
  const ctxQ = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  let page = await ctxQ.newPage();
  watch(page, 'queue');
  await page.goto(BASE + 'index.html');
  await ready(page);
  await page.evaluate(HELP);
  const q1 = await page.evaluate(async () => {
    const Lb = window.ChopShopLibrary, cs = window.ChopShop;
    const A = await H.saveFile(H.wav('Song A.wav', 220, 6));
    const B = await H.saveFile(H.wav('Song B.wav', 330, 6));
    const C = await H.saveFile(H.wav('Song C.wav', 440, 6));
    const demo = 'builtin:demo';
    // Song B gets its own preset (80% speed) so we can see presets carry over into queued play
    await Lb.loadSong(B); cs.setRate(0.8); await H.sleep(800);
    await Lb.loadSong(A);
    const plus = (id) => document.querySelector('#songList li[data-id="' + id + '"] .song-add').click();
    plus(B); plus(C); plus(demo);
    const r = { ids: { A, B, C, demo }, afterAdd: H.q(), next1: document.getElementById('nextName').textContent, now1: document.getElementById('npName').textContent };
    document.querySelectorAll('#queueList li')[0].querySelectorAll('button')[1].click();   // ▼ first
    r.afterDown = H.q();
    document.querySelectorAll('#queueList li')[2].querySelectorAll('button')[0].click();   // ▲ last
    r.afterUp = H.q();
    const dt = new DataTransfer();                                                           // drag 3rd to the top
    document.querySelectorAll('#queueList li')[2].dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
    document.querySelectorAll('#queueList li')[0].dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    document.querySelectorAll('#queueList li')[0].dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    r.afterDrag = H.q();
    document.querySelectorAll('#queueList li')[1].querySelectorAll('button')[2].click();   // ✕ the middle one
    r.afterRemove = H.q();
    await H.sleep(300);
    return r;
  });
  const { A, B, C, demo } = q1.ids;
  check('Queue: one tap on + adds songs in order', JSON.stringify(q1.afterAdd) === JSON.stringify([B, C, demo]), '');
  check('Queue: Now playing and Next up are shown', /Song A/.test(q1.now1) && /Song B · queued/.test(q1.next1), `now "${q1.now1}", next "${q1.next1}"`);
  check('Queue: ▼ / ▲ reorder', JSON.stringify(q1.afterDown) === JSON.stringify([C, B, demo]) && JSON.stringify(q1.afterUp) === JSON.stringify([C, demo, B]), '');
  check('Queue: drag to reorder', JSON.stringify(q1.afterDrag) === JSON.stringify([B, C, demo]), '');
  check('Queue: ✕ removes one song', JSON.stringify(q1.afterRemove) === JSON.stringify([B, demo]), '');

  await page.reload();
  await ready(page);
  await page.evaluate(HELP);
  const q2 = await page.evaluate(async () => ({ queue: H.q(), now: document.getElementById('npName').textContent, next: document.getElementById('nextName').textContent, songId: window.ChopShop.S.songId }));
  check('Queue survives a reload (IndexedDB)', JSON.stringify(q2.queue) === JSON.stringify([B, demo]) && q2.songId === A && /Song B/.test(q2.next), `now "${q2.now}"`);

  const chain = await page.evaluate(async (ids) => {
    const cs = window.ChopShop, S = cs.S, D = window.ChopShopDeckB, Lb = window.ChopShopLibrary;
    await S.ctx.resume();
    window.ChopShopLive.setMode('live');
    await D.loadB(null, 'Deck B tone', { buffer: H.sineBuf(60, 550, 0.2) });
    D.B.sync = false;
    await D.playB();
    const b0 = D.audibleB();
    const seen = [], speeds = {};
    await cs.play(cs.dur() - 0.8);
    let last = S.songId;
    for (let i = 0; i < 400 && seen.length < 4; i++) {
      await H.sleep(100);
      if (S.songId !== last && S.playing) {
        last = S.songId; seen.push(last); speeds[last] = S.speed;
        await H.sleep(300);
        cs.seek(cs.dur() - 0.8);
      }
    }
    const r = { seen, speeds, bPlaying: D.B.playing, bMoved: D.audibleB() - b0, queueAfter: H.q() };
    cs.pause();
    // wrap round: the last song in the list rolls over to the first
    await Lb.loadSong(ids.C); cs.applyPreset('orig');
    await cs.play(cs.dur() - 0.8);
    for (let i = 0; i < 100 && !(S.songId !== ids.C && S.playing); i++) await H.sleep(100);
    r.afterLast = S.songId; r.afterLastPlaying = S.playing;
    cs.pause();
    // Play next off with an empty queue: stops, and says so
    Lb.setPlayNext(false);
    r.nextOff = document.getElementById('nextName').textContent;
    const loadedA = await Lb.loadSong(ids.A);
    await cs.play(cs.dur() - 0.8);
    await H.sleep(2500);
    r.stoppedOn = S.songId; r.stoppedPlaying = S.playing; r.loadedA = loadedA;
    Lb.setPlayNext(true);
    // deleting a queued song takes it out of the queue
    Lb.addToQueue(ids.C); Lb.addToQueue(ids.B);
    await Lb.deleteSong(ids.C); await Lb.refresh();
    r.afterDelete = H.q();
    Lb.clearQueue();
    r.afterClear = H.q();
    D.pauseB();
    return r;
  }, q1.ids);
  check('Queue plays in order on the main deck, then Play next carries on', JSON.stringify(chain.seen.slice(0, 3)) === JSON.stringify([B, demo, A]), `played ${chain.seen.map((id) => (id === A ? 'A' : id === B ? 'B' : id === C ? 'C' : 'demo')).join(' → ')}`);
  check('Queued songs keep their own preset', Math.abs(chain.speeds[B] - 0.8) < 0.001, `Song B played at ${Math.round(chain.speeds[B] * 100)}%`);
  check('Queue never touches Deck B', chain.bPlaying && chain.bMoved > 3, `Deck B kept playing (${chain.bMoved.toFixed(1)} s on)`);
  check('Play next wraps round at the end of Songs (no dead end)', chain.afterLast === demo && chain.afterLastPlaying, `after the last song: ${chain.afterLast} (playing ${chain.afterLastPlaying})`);
  check('Play next off + empty queue: stops after the song, and says so up front', /stops after this song/.test(chain.nextOff) && chain.stoppedOn === A && !chain.stoppedPlaying, `"${chain.nextOff}", loaded A ${chain.loadedA}, ended on ${chain.stoppedOn}, playing ${chain.stoppedPlaying}`);
  check('Deleting a song removes it from the queue; Clear empties it', JSON.stringify(chain.afterDelete) === JSON.stringify([B]) && chain.afterClear.length === 0, '');

  // Exercise missing local audio using a throwaway metadata entry in this browser context.
  const skipped = await page.evaluate(async () => {
    const lb = window.ChopShopLibrary, cs = window.ChopShop;
    const id = 'song:missing-audio-fixture';
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open('chopshop');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      await new Promise((resolve, reject) => {
        const t = db.transaction('songs', 'readwrite');
        t.oncomplete = resolve; t.onabort = () => reject(t.error);
        t.objectStore('songs').put({ id, name: 'Missing audio fixture', added: 1 });
      });
    } finally { db.close(); }
    await lb.refresh();
    lb.setPlayNext(false);
    for (let i = 0; i < 12; i++) lb.addToQueue(id);
    lb.addToQueue('builtin:demo');
    await lb.advance();
    // Playback starts asynchronously after the queue has loaded the song.
    for (let i = 0; i < 50 && !cs.S.playing && lb.queue().length === 0; i++) await H.sleep(50);
    const r = { id: cs.S.songId, playing: cs.S.playing, left: lb.queue().length };
    cs.pause();
    lb.clearQueue();
    await lb.deleteSong(id);
    await lb.refresh();
    lb.setPlayNext(true);
    return r;
  });
  check('Queue reaches a playable song after many unreadable entries',
    skipped.id === demo && skipped.playing && skipped.left === 0, JSON.stringify(skipped));

  // Simulate the final settings write running out of space. The audio and metadata writes
  // have already been submitted when this fails and must not leave a half-saved song.
  const quota = await page.evaluate(async () => {
    const lb = window.ChopShopLibrary, cs = window.ChopShop, S = cs.S;
    const name = 'Quota retry fixture';
    await cs.loadFile(H.wav(name + '.wav', 277, 6));
    const original = IDBObjectStore.prototype.put;
    let injected = false;
    IDBObjectStore.prototype.put = function(...args) {
      if (this.name === 'settings' && !injected) {
        injected = true;
        throw new DOMException('Test storage quota', 'QuotaExceededError');
      }
      return original.apply(this, args);
    };
    try { await lb.saveCurrent(); } finally { IDBObjectStore.prototype.put = original; }
    const r = { injected, after: S.songId, dirty: lb.list().some((s) => s.name === name),
      retryVisible: !document.getElementById('saveSongBtn').hidden,
      status: document.getElementById('status').textContent };
    await lb.saveCurrent();
    const id = S.songId;
    r.retried = !!(id && (await lb.getSongData(id))?.bytes);
    if (id) await lb.deleteSong(id);
    await lb.refresh();
    return r;
  });
  check('A failed Songs save rolls back and can be retried',
    quota.injected && !quota.after && !quota.dirty && quota.retryVisible &&
    /not enough storage/i.test(quota.status) && quota.retried, JSON.stringify(quota));

  // ================================================================ sweep fixes
  const fx = await page.evaluate(async () => {
    const cs = window.ChopShop, S = cs.S, r = {};
    await cs.loadDemo(); cs.applyPreset('orig');
    // rename draft survives a redraw (play / pause redraws the list)
    const id = window.ChopShopLibrary.list()[1].id;
    document.querySelector('#songList li[data-id="' + id + '"] .song-more').click(); await H.sleep(30);
    [...document.querySelectorAll('#songList li[data-id="' + id + '"] button')].find((b) => b.textContent === 'Rename').click(); await H.sleep(50);
    return r;
  });
  void fx;
  await page.keyboard.type(' (draft)');
  const draft = await page.evaluate(async () => {
    const cs = window.ChopShop;
    await cs.play(); await H.sleep(300); cs.pause(); await H.sleep(100);
    const inp = document.querySelector('#songList input.song-input');
    const r = { value: inp && inp.value, focused: document.activeElement === inp };
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return r;
  });
  check('Fix: a rename in progress survives play/pause redraws', /\(draft\)$/.test(draft.value || '') && draft.focused, `"${draft.value}"`);

  await page.evaluate(() => { window.ChopShopLive.setMode('live'); document.getElementById('tabDeckB').click(); });
  await page.focus('#bSong');
  const speedBefore = await page.evaluate(() => window.ChopShop.S.speed);
  await page.keyboard.press('s');
  const speedAfter = await page.evaluate(() => window.ChopShop.S.speed);
  check('Fix: shortcuts do not fire inside a dropdown', speedBefore === speedAfter, `speed ${speedBefore} → ${speedAfter}`);
  await page.evaluate(() => document.activeElement.blur());
  await page.evaluate(async () => { await window.ChopShop.play(5); });
  await page.waitForTimeout(400);
  await page.keyboard.down('c');
  const held = await page.evaluate(() => window.ChopShop.S.chopHeld);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  const afterBlur = await page.evaluate(() => window.ChopShop.S.chopHeld);
  await page.keyboard.up('c');
  await page.keyboard.down('r');
  await page.waitForTimeout(300);
  const rolling = await page.evaluate(() => !!window.ChopShop.E.slip);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await page.waitForTimeout(400);
  const rollAfter = await page.evaluate(() => !!window.ChopShop.E.slip);
  await page.keyboard.up('r');
  check('Fix: a held chop or roll lets go when the window loses focus', held && !afterBlur && rolling && !rollAfter, '');

  // ================================================================ keyboard shortcuts
  const keys = {};
  await page.evaluate(() => { window.ChopShop.pause(); window.ChopShop.seek(4); document.body.focus(); });
  await page.keyboard.press('Space'); await page.waitForTimeout(300);
  keys.spacePlay = await page.evaluate(() => window.ChopShop.S.playing);
  await page.keyboard.press('Space'); await page.waitForTimeout(150);
  keys.spacePause = await page.evaluate(() => !window.ChopShop.S.playing);
  const p0 = await page.evaluate(() => window.ChopShop.S.pausePos);
  await page.keyboard.press('ArrowRight'); await page.waitForTimeout(100);
  keys.arrowRight = await page.evaluate((p) => window.ChopShop.S.pausePos > p + 0.2, p0);
  await page.keyboard.press('ArrowLeft'); await page.waitForTimeout(100);
  keys.arrowLeft = await page.evaluate((p) => window.ChopShop.S.pausePos < p + 1, p0);
  await page.keyboard.press('l'); keys.loop = await page.evaluate(() => !!window.ChopShop.S.loop);
  await page.keyboard.press('l');
  await page.keyboard.press('s'); await page.waitForTimeout(300);
  keys.screw = await page.evaluate(() => Math.abs(window.ChopShop.S.speed - 0.7) < 1e-6 && window.ChopShop.S.playing);
  await page.keyboard.press('p'); await page.waitForTimeout(300);
  keys.p = await page.evaluate(() => window.ChopShopDeckB.B.playing);
  await page.keyboard.press('p');
  await page.keyboard.press('1'); keys.cue = await page.evaluate(() => window.ChopShop.S.cues[0] != null);
  await page.evaluate(() => window.ChopShop.pause());
  check('Keyboard: Space, ←/→, L, S, P, C, R and the Live keys all work', Object.values(keys).every(Boolean), JSON.stringify(keys));

  // ================================================================ every way in
  await page.evaluate(() => window.ChopShopLive.setMode('easy'));
  const formats = {};
  for (const f of ['test_song.mp3', 'test_song.mp4', 'test_song.wav', 'test_song.m4a', 'test_song.ogg', 'test_song.flac']) {
    await page.setInputFiles('#fileInput', path.join(ASSETS, f));
    await page.waitForFunction(() => /^Loaded/.test(document.getElementById('status').textContent), null, { timeout: 30000 }).catch(() => {});
    formats[f] = await page.evaluate(() => ({ ok: /^Loaded/.test(document.getElementById('status').textContent), bpm: +window.ChopShop.S.bpm.toFixed(1) }));
    await page.evaluate(() => { document.getElementById('status').textContent = ''; });
  }
  check('Open file picker: mp3, mp4, wav, m4a, ogg and flac all load', Object.values(formats).every((x) => x.ok && Math.abs(x.bpm - 87.3) < 0.3), Object.entries(formats).map(([k, v]) => k.split('.')[1] + ' ' + v.bpm).join(', '));
  const dropped = await page.evaluate(async () => {
    const bytes = await (await fetch('tests/assets/test_song.mp3')).arrayBuffer();
    const dt = new DataTransfer(); dt.items.add(new File([bytes], 'Dropped Song.mp3', { type: 'audio/mpeg' }));
    window.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt }));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, cancelable: true }));
    for (let i = 0; i < 100 && window.ChopShop.S.title !== 'Dropped Song'; i++) await H.sleep(100);
    for (let i = 0; i < 100 && !window.ChopShop.S.an; i++) await H.sleep(100);
    return { title: window.ChopShop.S.title, overlayHidden: document.getElementById('drop').hidden };
  });
  check('Drag a file onto the page', dropped.title === 'Dropped Song' && dropped.overlayHidden, '');
  await page.fill('#urlInput', BASE + 'tests/assets/test_song.m4a');
  await page.click('#urlBtn');
  await page.waitForFunction(() => /^Loaded/.test(document.getElementById('status').textContent), null, { timeout: 30000 }).catch(() => {});
  check('Direct media link', await page.evaluate(() => /^Loaded/.test(document.getElementById('status').textContent)), await page.evaluate(() => document.getElementById('status').textContent));
  await page.fill('#urlInput', 'https://youtu.be/abc');
  await page.click('#urlBtn');
  check('YouTube links get a clear explanation', await page.evaluate(() => /YouTube links aren't supported/.test(document.getElementById('status').textContent)), '');
  check('Version in the footer matches package.json', await page.evaluate(() => document.getElementById('appVersion').textContent) === 'v' + require(path.join(ROOT, 'package.json')).version, '');

  // ================================================================ monkey test: hammer the UI while music plays
  const monkey = await page.evaluate(async () => {
    const cs = window.ChopShop, S = cs.S, D = window.ChopShopDeckB;
    window.ChopShopLive.setMode('live');
    await cs.loadDemo();
    await D.loadB(null, 'Demo on B', { buffer: await cs.makeDemo(S.ctx.sampleRate) });
    await cs.play(2); await D.playB();
    const skip = new Set(['openBtn', 'bOpen', 'micOn', 'micPhones', 'saveBtn', 'renderBtn', 'recBtn', 'urlBtn', 'bUrlBtn', 'saveSongBtn']);
    let seed = 12345; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    let actions = 0;
    const t0 = performance.now();
    while (performance.now() - t0 < 30000) {
      const btns = [...document.querySelectorAll('button')].filter((b) => !b.disabled && !skip.has(b.id) && b.offsetParent !== null && !b.closest('#songList li .song-more') && !b.closest('.confirm'));
      const ranges = [...document.querySelectorAll('input[type="range"]')].filter((x) => !x.disabled && x.offsetParent !== null);
      if (rnd() < 0.75 && btns.length) {
        const b = btns[Math.floor(rnd() * btns.length)];
        if (b.classList.contains('pad') || b.id === 'chopBtn') {
          b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));
          await H.sleep(50 + rnd() * 400);
          b.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
        } else b.click();
      } else if (ranges.length) {
        const x = ranges[Math.floor(rnd() * ranges.length)];
        x.value = String(+x.min + rnd() * (+x.max - +x.min));
        x.dispatchEvent(new Event('input', { bubbles: true })); x.dispatchEvent(new Event('change', { bubbles: true }));
      }
      actions++;
      if (!S.playing && rnd() < 0.3) await cs.play();
      await H.sleep(40 + rnd() * 120);
    }
    // still alive?
    cs.pause(); await H.sleep(100);
    await cs.play(3); await H.sleep(600);
    const alive = S.playing && cs.audiblePos() > 3;
    cs.pause(); D.pauseB();
    window.ChopShopLive.setMode('easy');
    return { actions, alive };
  });
  check('Monkey test: 30 s of random taps, pads and sliders while both decks play', monkey.alive && monkey.actions > 100, `${monkey.actions} actions, still plays`);
  await ctxQ.close();

  // ================================================================ offline
  const ctxO = await browser.newContext();
  page = await ctxO.newPage();
  watch(page, 'offline');
  await page.goto(BASE + 'index.html');
  await ready(page);
  await page.evaluate(HELP);
  await page.waitForFunction(() => !!window.WasmMediaEncoder && !!window.CHOPSHOP_MP3_WASM, null, { timeout: 15000 }).catch(() => {});
  await ctxO.setOffline(true);
  const off = await page.evaluate(async () => {
    const cs = window.ChopShop, S = cs.S, r = {};
    await S.ctx.resume();
    cs.applyPreset('screw');
    await cs.play(3); await H.sleep(1200); r.played = cs.audiblePos() > 3; cs.pause();
    S.fmt = 'mp3';
    document.getElementById('renderBtn').click();
    for (let i = 0; i < 200 && !(S.result && /mp3$/.test(S.result.name)); i++) await H.sleep(100);
    r.mp3 = S.result && S.result.blob.size > 100000;
    S.fmt = 'wav'; S.result = null;
    document.getElementById('renderBtn').click();
    for (let i = 0; i < 200 && !(S.result && /wav$/.test(S.result.name)); i++) await H.sleep(100);
    r.wav = S.result && S.result.blob.size > 100000;
    r.status = document.getElementById('status').textContent;
    return r;
  });
  await ctxO.setOffline(false);
  check('Offline after loading (network cut): play, render, MP3 and WAV export', off.played && off.mp3 && off.wav, off.status);
  await ctxO.close();

  const ctxF = await browser.newContext();
  await ctxF.route('**/*', (route) => (route.request().url().startsWith('file:') ? route.continue() : route.abort()));
  page = await ctxF.newPage();
  const fileErrs = [];
  page.on('pageerror', (e) => fileErrs.push(e.message));
  await page.goto('file://' + path.join(ROOT, 'index.html'));
  await ready(page);
  const fo = await page.evaluate(async () => {
    const cs = window.ChopShop, S = cs.S;
    cs.applyPreset('screw');
    const r = await cs.renderOffline(() => {});
    const mp3 = await cs.encodeMp3(r.chs, r.sr);
    return { seconds: r.chs[0].length / r.sr, mp3: mp3.size, songs: document.getElementById('songsMeta').textContent };
  });
  check('Straight from disk with no internet at all (file://)', fo.seconds > 60 && fo.mp3 > 100000 && fileErrs.length === 0, `render ${fo.seconds.toFixed(0)} s, mp3 ${(fo.mp3 / 1048576).toFixed(1)} MB, songs: ${fo.songs}${fileErrs.length ? ', errors: ' + fileErrs.join(' | ') : ''}`);
  await ctxF.close();

  // ================================================================ exports play clean
  const ctxE = await browser.newContext();
  page = await ctxE.newPage();
  watch(page, 'export');
  await page.goto(BASE + 'index.html');
  await ready(page);
  await page.evaluate(HELP);
  const tracks = [['test_song.mp3', 'test song (synthetic, mastered loud)'], ['test_song.mp3', 'test song with Live bass boost + resonant filter (peaks over full scale)', true]];
  if (fs.existsSync(path.join(ASSETS, 'real_house.mp3'))) tracks.push(['real_house.mp3', 'real recording (house loop)']);
  else console.log('INFO tests/assets/real_house.mp3 not present: skipping the real-recording export check');
  for (const [file, label, boost] of tracks) {
    // through the real Render button, like a person would (WAV, then MP3)
    const ex = await page.evaluate(async ([file, boost]) => {
      const cs = window.ChopShop, S = cs.S, L = window.ChopShopLive;
      await cs.loadArrayBuffer(await (await fetch('tests/assets/' + file)).arrayBuffer(), file);
      cs.applyPreset('screw'); S.intensity = 1; S.seed = 11;
      if (boost) { L.setMode('live'); Object.assign(L.P, { low: 60, filter: -50, res: 90 }); L.apply(); }
      else { Object.assign(L.P, { low: 0, filter: 0, res: 30 }); L.apply(); L.setMode('easy'); }
      const raw = await cs.renderOffline(() => {});          // unlimited, for the loudness comparison
      let rs = 0; for (const ch of raw.chs) for (let i = 0; i < ch.length; i++) rs += ch[i] * ch[i];
      const rawRms = Math.sqrt(rs / (2 * raw.chs[0].length));
      const out = {};
      for (const fmt of ['wav', 'mp3']) {
        S.fmt = fmt; S.result = null;
        document.getElementById('renderBtn').click();
        for (let i = 0; i < 600 && !(S.result && S.result.name.endsWith('.' + fmt)); i++) await H.sleep(100);
        out[fmt] = await H.b64(S.result.blob);
      }
      let t = 0; const splices = [];
      for (let i = 0; i < S.lastPlan.length - 1; i++) { t += (S.lastPlan[i][1] - S.lastPlan[i][0]) / S.speed; splices.push(t); }
      let rawPeak = 0; for (const ch of raw.chs) for (let i = 0; i < ch.length; i++) rawPeak = Math.max(rawPeak, Math.abs(ch[i]));
      if (boost) { Object.assign(L.P, { low: 0, filter: 0, res: 30 }); L.apply(); L.setMode('easy'); }
      return { wav: out.wav, mp3: out.mp3, splices, seconds: S.result.seconds, bpm: S.bpm, rawRms, rawPeak };
    }, [file, !!boost]);
    const base = path.join(OUT, 'export_' + file.replace(/\W+/g, '_') + (boost ? '_boost' : ''));
    fs.writeFileSync(base + '.wav', Buffer.from(ex.wav, 'base64'));
    fs.writeFileSync(base + '.mp3', Buffer.from(ex.mp3, 'base64'));
    const a = analyseExport(base + '.wav', base + '.mp3', ex.splices, ex.seconds);
    const w = decode(base + '.wav'); let rs = 0; for (const ch of [w.L, w.R]) for (const v of ch) rs += v * v;
    const loudDb = 20 * Math.log10(Math.sqrt(rs / (2 * w.L.length)) / ex.rawRms);
    check(`Export plays clean: ${label}`,
      Math.abs(a.wavSec - ex.seconds) < 0.01 && Math.abs(a.mp3Sec - ex.seconds) < 0.1 && a.peak <= 0.975 && a.clipped === 0 && a.spliceRatio < 1.0 && a.mp3Corr > 0.98 && a.splices > 3 &&
        (ex.rawPeak <= 0.97 ? loudDb > -0.1 : loudDb >= 20 * Math.log10(0.97 / ex.rawPeak) - 0.01 && loudDb > -1.5),
      `${a.splices} chops at ${ex.bpm.toFixed(1)} BPM, ${ex.seconds.toFixed(1)} s; WAV ${a.wavSec.toFixed(2)} s, MP3 ${a.mp3Sec.toFixed(2)} s; peak ${a.peak.toFixed(3)}, ${a.clipped} clipped; ` +
      `unlimited peak ${ex.rawPeak.toFixed(3)}, loudness ${loudDb.toFixed(2)} dB vs unlimited` + (ex.rawPeak > 0.97 ? ` (turning it all down would be ${(20 * Math.log10(0.97 / ex.rawPeak)).toFixed(2)} dB)` : '') + `; splice curvature ${a.spliceRatio.toFixed(2)}x the music's top 0.1%; MP3 matches WAV r=${a.mp3Corr.toFixed(4)}`);
  }
  await ctxE.close();

  check('No console errors in normal use', consoleErrors.length === 0, consoleErrors.slice(0, 6).join(' | '));
  await browser.close();
  console.log(failures ? `\n${failures} check(s) failed` : '\nall v4 checks passed');
  process.exit(failures ? 1 : 0);
})();
