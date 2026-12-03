/* Chop Shop Songs library.
 *
 * Saved songs live in this browser's IndexedDB: the original file bytes, the beat analysis
 * (so a saved song opens instantly), and per-song settings (speed, pitch, chop settings,
 * grid fixes, hot cues). Nothing leaves the device.
 */
(() => {
'use strict';
const CS = window.ChopShop;
if (!CS) return;
const { S } = CS;
const $ = (id) => document.getElementById(id);
const ANALYSIS_VERSION = 1;
const BUILTINS = [{ id: 'builtin:demo', name: 'Demo beat', builtin: true, duration: null }];
const ls = {
  get(k, d) { try { const v = localStorage.getItem('chopshop.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('chopshop.' + k, JSON.stringify(v)); } catch (e) { /* storage blocked */ } },
};

// ------------------------------------------------------------------ IndexedDB
let dbp = null;
function db() {
  if (dbp) return dbp;
  dbp = new Promise((resolve) => {
    let req;
    try { req = indexedDB.open('chopshop', 1); } catch (e) { resolve(null); return; }
    req.onupgradeneeded = () => {
      const d = req.result;
      for (const name of ['songs', 'audio', 'analysis', 'settings']) if (!d.objectStoreNames.contains(name)) d.createObjectStore(name, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
  return dbp;
}
async function tx(store, mode, fn) {
  const d = await db();
  if (!d) throw new Error('no-db');
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode), os = t.objectStore(store);
    let out;
    const r = fn(os);
    if (r) r.onsuccess = () => { out = r.result; };
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}
const get = (store, id) => tx(store, 'readonly', (os) => os.get(id));
const put = (store, val) => tx(store, 'readwrite', (os) => os.put(val));
const del = (store, id) => tx(store, 'readwrite', (os) => os.delete(id));
const all = (store) => tx(store, 'readonly', (os) => os.getAll());

// ------------------------------------------------------------------ state
let songs = [];          // user songs (metadata only), in library order
let available = true;    // false when this browser mode has no IndexedDB
let menuFor = null;      // id with its actions row open: { id, view: 'menu' | 'rename' | 'delete' }
let queueOn = !!ls.get('queue', false);
let suppressSave = false, saveTimer = 0;
let loadingId = null;

const list = () => BUILTINS.concat(songs);
const byId = (id) => list().find((x) => x.id === id) || null;

async function refresh() {
  try { songs = (await all('songs')) || []; available = true; }
  catch (e) { songs = []; available = false; }
  songs.sort((a, b) => (a.added || 0) - (b.added || 0));
  render();
}

// ------------------------------------------------------------------ loading
async function loadSong(id, opts) {
  opts = opts || {};
  const meta = byId(id);
  if (!meta || loadingId) return false;
  loadingId = id;
  try {
    if (meta.builtin) { await CS.loadDemo(); return true; }
    CS.setStatus('Opening "' + meta.name + '"…');
    const rec = await get('audio', id);
    if (!rec || !rec.bytes) { CS.setStatus('That song\'s audio is missing from this device. Delete it and add it again.', 'err'); return false; }
    CS.ensureCtx();
    let buf;
    try { buf = await CS.decode(rec.bytes); }
    catch (e) { CS.setStatus("This browser can't decode that song.", 'err'); return false; }
    let analysis = null;
    try { const a = await get('analysis', id); if (a && a.v === ANALYSIS_VERSION) analysis = a.data; } catch (e) { /* re-analyse */ }
    const source = { kind: meta.kind, url: meta.url || null, name: meta.name, stored: true };
    return await CS.useBuffer(buf, meta.name, false, { songId: id, analysis, source });
  } finally {
    loadingId = null;
  }
}

async function applyStored(id) {
  suppressSave = true;
  try {
    const st = await get('settings', id);
    if (st && S.songId === id) {
      if (st.settings) CS.applySettings(st.settings);
      if (st.gridEdit) CS.applyGridEdit(st.gridEdit);
      if (Array.isArray(st.cues) && st.cues.length === 4) {
        S.cues = st.cues.map((c) => (Number.isInteger(c) && S.grid && c >= 0 && c < S.grid.length ? c : null));
        CS.emit('cues');
      }
    }
  } catch (e) { /* no stored settings */ }
  suppressSave = false;
}
function scheduleSave() {
  if (suppressSave || !S.songId || !available) return;
  clearTimeout(saveTimer);
  const id = S.songId;
  saveTimer = setTimeout(() => {
    if (S.songId !== id) return;
    put('settings', { id, settings: CS.getSettings(), gridEdit: S.gridEdit, cues: S.cues.slice(), saved: Date.now() }).catch(() => {});
  }, 500);
}

// ------------------------------------------------------------------ saving, renaming, deleting
async function saveCurrent() {
  const src = S.source;
  if (!available) { CS.setStatus("Songs can't be saved in this browser mode (private browsing blocks storage).", 'err'); return; }
  if (!src || !src.blob || S.songId) return;
  const dup = songs.find((x) => x.name === S.title && x.size === src.blob.size);
  if (dup) { CS.setStatus('"' + S.title + '" is already in Songs.'); S.songId = dup.id; render(); return; }
  const id = 'song:' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  try {
    const bytes = await src.blob.arrayBuffer();
    await put('audio', { id, bytes });
    const meta = { id, name: S.title, duration: CS.dur(), kind: src.kind, url: src.url || null, mime: src.mime || '', size: bytes.byteLength, added: Date.now() };
    await put('songs', meta);
    if (S.an) await put('analysis', { id, v: ANALYSIS_VERSION, data: S.an });
    S.songId = id;
    await put('settings', { id, settings: CS.getSettings(), gridEdit: S.gridEdit, cues: S.cues.slice(), saved: Date.now() });
    ls.set('last', id);
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) { /* optional */ }
    CS.setStatus('Saved "' + S.title + '" to Songs. It will be here next time.', 'ok');
  } catch (e) {
    const full = e && (e.name === 'QuotaExceededError' || /quota/i.test(String(e.message)));
    CS.setStatus(full ? 'Not enough storage on this device to save this song.' : "Couldn't save the song: " + ((e && e.message) || e), 'err');
    try { await del('audio', id); } catch (e2) { /* nothing to clean */ }
  }
  await refresh();
}
async function renameSong(id, name) {
  name = (name || '').trim().slice(0, 120);
  const meta = songs.find((x) => x.id === id);
  if (!meta || !name) return;
  meta.name = name;
  await put('songs', meta);
  if (S.songId === id) { S.title = name; $('trackTitle').textContent = name; }
  CS.setStatus('Renamed to "' + name + '".', 'ok');
}
async function deleteSong(id) {
  const meta = songs.find((x) => x.id === id);
  if (!meta) return;
  for (const store of ['songs', 'audio', 'analysis', 'settings']) { try { await del(store, id); } catch (e) { /* gone */ } }
  if (S.songId === id) S.songId = null;   // the track stays loaded and can be saved again
  if (ls.get('last') === id) ls.set('last', null);
  CS.setStatus('Deleted "' + meta.name + '" from Songs.');
}

// ------------------------------------------------------------------ queue
async function playNext() {
  const L = list(), i = L.findIndex((x) => x.id === S.songId);
  const next = L[i + 1];
  if (!next) { CS.setStatus('End of your Songs list.'); return; }
  CS.setStatus('Up next: "' + next.name + '"');
  if (await loadSong(next.id)) CS.play(0);
}

// ------------------------------------------------------------------ rendering
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
function btn(cls, text, onClick, label) { const b = el('button', 'btn small ' + (cls || ''), text); b.type = 'button'; if (label) b.setAttribute('aria-label', label); b.addEventListener('click', onClick); return b; }
function render() {
  const ul = $('songList');
  if (!ul) return;
  ul.innerHTML = '';
  for (const s of list()) {
    const li = el('li', 'song' + (s.id === S.songId ? ' current' : '') + (s.id === S.songId && S.playing ? ' playing' : ''));
    li.dataset.id = s.id;
    const m = menuFor && menuFor.id === s.id ? menuFor.view : null;
    if (m === 'rename') {
      const inp = el('input', 'song-input'); inp.type = 'text'; inp.value = s.name; inp.maxLength = 120; inp.id = 'rename-' + s.id.replace(/[^a-z0-9]/gi, '');
      inp.setAttribute('aria-label', 'New name for ' + s.name);
      const done = async (ok) => { if (ok) await renameSong(s.id, inp.value); menuFor = null; await refresh(); };
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); done(true); } else if (e.key === 'Escape') done(false); });
      li.append(inp, btn('', 'Save', () => done(true)), btn('', 'Cancel', () => done(false)));
      ul.appendChild(li);
      setTimeout(() => { inp.focus(); inp.select(); }, 0);
      continue;
    }
    if (m === 'delete') {
      li.classList.add('confirm');
      li.append(el('span', 'song-q', 'Delete "' + s.name + '"?'),
        btn('danger', 'Delete', async () => { await deleteSong(s.id); menuFor = null; await refresh(); }),
        btn('', 'Keep', () => { menuFor = null; render(); }));
      ul.appendChild(li);
      continue;
    }
    const main = el('button', 'song-main');
    main.type = 'button';
    main.append(el('span', 'song-ico'), el('span', 'song-name', s.name + (s.builtin ? ' · built in' : '')), el('span', 'song-len', s.duration ? CS.fmtTime(s.duration) : (s.builtin && S.songId === s.id ? CS.fmtTime(CS.dur()) : '')));
    main.setAttribute('aria-label', (s.id === S.songId ? 'Loaded: ' : 'Load ') + s.name);
    main.addEventListener('click', () => { if (s.id !== S.songId) loadSong(s.id); });
    li.appendChild(main);
    if (m === 'menu') {
      li.append(btn('', 'Rename', () => { menuFor = { id: s.id, view: 'rename' }; render(); }),
        btn('', 'Delete', () => { menuFor = { id: s.id, view: 'delete' }; render(); }),
        btn('', 'Done', () => { menuFor = null; render(); }));
    } else if (!s.builtin) {
      li.append(btn('song-more', '⋯', () => { menuFor = { id: s.id, view: 'menu' }; render(); }, 'Rename or delete ' + s.name));
    }
    ul.appendChild(li);
  }
  const bytes = songs.reduce((a, x) => a + (x.size || 0), 0);
  $('songsMeta').textContent = available
    ? list().length + (list().length === 1 ? ' song' : ' songs') + (bytes ? ' · ' + (bytes / 1048576).toFixed(1) + ' MB on this device' : '')
    : 'Saving is off in this browser mode';
  const canSave = !!(S.source && S.source.blob && !S.songId && S.buffer);
  $('saveSongBtn').hidden = !canSave;
  if (canSave) $('saveSongBtn').textContent = 'Save "' + (S.title.length > 28 ? S.title.slice(0, 27) + '…' : S.title) + '" to Songs';
  $('queueBtn').setAttribute('aria-pressed', String(queueOn));
  $('queueBtn').textContent = queueOn ? 'On' : 'Off';
}

// ------------------------------------------------------------------ engine hooks
CS.register({
  track(info) {
    menuFor = null;
    if (info.songId) ls.set('last', info.songId);
    clearTimeout(saveTimer);
    render();
    if (!info.songId) return;
    if (!info.isDemo && !info.fromCache && available) put('analysis', { id: info.songId, v: ANALYSIS_VERSION, data: info.analysis }).catch(() => {});
    applyStored(info.songId).then(render);
  },
  settings: scheduleSave,
  cues: scheduleSave,
  state: render,
  ended() { if (queueOn) playNext(); },
  async initialLoad() {
    const last = ls.get('last', null);
    if (!last || !String(last).startsWith('song:')) return false;
    await refresh();
    if (!byId(last)) return false;
    return loadSong(last);
  },
});

function bind() {
  $('saveSongBtn').addEventListener('click', saveCurrent);
  $('queueBtn').addEventListener('click', () => { queueOn = !queueOn; ls.set('queue', queueOn); render(); });
  refresh();
}
// Raw data for another deck (Deck B): the stored bytes and the cached analysis.
async function getSongData(id) {
  const meta = songs.find((x) => x.id === id);
  if (!meta) return null;
  const rec = await get('audio', id);
  if (!rec || !rec.bytes) return null;
  let analysis = null;
  try { const a = await get('analysis', id); if (a && a.v === ANALYSIS_VERSION) analysis = a.data; } catch (e) { /* re-analyse */ }
  return { meta, bytes: rec.bytes, analysis };
}
window.ChopShopLibrary = { getSongData, refresh, loadSong, saveCurrent, renameSong, deleteSong, playNext, list, setQueue: (v) => { queueOn = !!v; ls.set('queue', queueOn); render(); } };
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind); else bind();
})();
