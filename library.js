/* Chop Shop Songs library and queue.
 *
 * Saved songs live in this browser's IndexedDB: the original file bytes, the beat analysis
 * (so a saved song opens instantly), per-song settings (speed, pitch, chop settings, grid fixes,
 * hot cues) and the queue. Nothing leaves the device.
 *
 * When a song ends on the main deck: the next queued song plays; when the queue is empty, Play
 * next carries on through the Songs list (wrapping round at the end). Deck B is never touched.
 */
(() => {
'use strict';
const CS = window.ChopShop;
if (!CS) return;
const { S } = CS;
const $ = (id) => document.getElementById(id);
const ANALYSIS_VERSION = 1;
const DB_VERSION = 2;        // v2 adds the 'state' store (the queue)
const BUILTINS = [{ id: 'builtin:demo', name: 'Demo beat', builtin: true, duration: null }];
const ls = {
  get(k, d) { try { const v = localStorage.getItem('chopshop.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('chopshop.' + k, JSON.stringify(v)); } catch (e) { /* storage blocked */ } },
};

// ------------------------------------------------------------------ IndexedDB
let dbp = null, blockedNote = false;
function db() {
  if (dbp) return dbp;
  dbp = new Promise((resolve) => {
    let req;
    try { req = indexedDB.open('chopshop', DB_VERSION); } catch (e) { resolve(null); return; }
    req.onupgradeneeded = () => {
      const d = req.result;
      for (const name of ['songs', 'audio', 'analysis', 'settings', 'state']) if (!d.objectStoreNames.contains(name)) d.createObjectStore(name, { keyPath: 'id' });
    };
    req.onsuccess = () => {
      const d = req.result;
      // Let a newer copy of Chop Shop in another tab upgrade the database.
      d.onversionchange = () => { d.close(); dbp = null; };
      resolve(d);
    };
    req.onerror = () => resolve(null);
    // Another tab still has the old database open: wait for it instead of giving up.
    req.onblocked = () => { blockedNote = true; CS.setStatus('Close other Chop Shop tabs to finish updating your Songs.', 'err'); };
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
async function putSong(records) {
  const d = await db();
  if (!d) throw new Error('no-db');
  return new Promise((resolve, reject) => {
    const t = d.transaction(records.map(([store]) => store), 'readwrite');
    t.oncomplete = () => resolve();
    let requestError;
    // A failed request aborts the entire transaction. Preserve its error for the quota message.
    t.onabort = () => reject(requestError || t.error || new Error('Song save aborted'));
    for (const [store, value] of records) {
      try {
        const req = t.objectStore(store).put(value);
        req.onerror = () => { requestError = req.error; };
      } catch (e) {
        t.abort();
        reject(e);
        return;
      }
    }
  });
}

// ------------------------------------------------------------------ state
let songs = [];          // user songs (metadata only), in library order
let available = true;    // false when this browser mode has no IndexedDB
let menuFor = null;      // { id, view: 'menu' | 'rename' | 'delete', draft, focused }
let queue = [];          // [{ q, id }] in play order
let qSeq = 0;
let playNext = !!ls.get('playNext', ls.get('queue', true));   // on unless turned off
let suppressSave = false, saveTimer = 0, savingSong = false;
let loadingId = null, advancing = false;
let pendingApply = Promise.resolve();   // per-song settings being applied to the song that just loaded
let dragFrom = -1;

const list = () => BUILTINS.concat(songs);
const byId = (id) => list().find((x) => x.id === id) || null;
const nameOf = (id) => { const s = byId(id); return s ? s.name : 'Unknown song'; };

async function refresh() {
  try { songs = (await all('songs')) || []; available = true; }
  catch (e) { songs = []; available = false; }
  if (blockedNote && available) { blockedNote = false; CS.setStatus('Songs updated.', 'ok'); }
  songs.sort((a, b) => (a.added || 0) - (b.added || 0));
  try {
    const st = await get('state', 'queue');
    const ids = st && Array.isArray(st.items) ? st.items : [];
    queue = ids.filter((id) => byId(id)).map((id) => ({ q: ++qSeq, id }));
  } catch (e) { /* no stored queue */ }
  render();
}

// ------------------------------------------------------------------ loading
async function loadSong(id) {
  const meta = byId(id);
  if (!meta || loadingId) return false;
  loadingId = id;
  try {
    // Resolve only once the song's own settings are on, so auto-advance never starts it at the
    // previous song's speed and then jumps.
    if (meta.builtin) { const ok = !!(await CS.loadDemo()); await pendingApply; return ok; }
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
    const ok = !!(await CS.useBuffer(buf, meta.name, false, { songId: id, analysis, source }));
    await pendingApply;
    return ok;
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
  if (!src || !src.blob || S.songId || savingSong) return;
  const dup = songs.find((x) => x.name === S.title && x.size === src.blob.size);
  if (dup) { CS.setStatus('"' + S.title + '" is already in Songs.'); S.songId = dup.id; render(); return; }
  const id = 'song:' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const meta = { id, name: S.title, duration: CS.dur(), kind: src.kind, url: src.url || null, mime: src.mime || '', size: src.blob.size, added: Date.now() };
  const analysis = S.an;
  const settings = { id, settings: CS.getSettings(), gridEdit: S.gridEdit, cues: S.cues.slice(), saved: Date.now() };
  savingSong = true;
  try {
    const bytes = await src.blob.arrayBuffer();
    // Audio, its library entry and all settings either save together or leave no trace.
    const records = [['audio', { id, bytes }], ['songs', meta], ['settings', settings]];
    if (analysis) records.push(['analysis', { id, v: ANALYSIS_VERSION, data: analysis }]);
    await putSong(records);
    if (S.source === src && !S.songId) {
      S.songId = id;
      ls.set('last', id);
    }
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); } catch (e) { /* optional */ }
    CS.setStatus('Saved "' + meta.name + '" to Songs. It will be here next time.', 'ok');
  } catch (e) {
    const full = e && (e.name === 'QuotaExceededError' || /quota/i.test(String(e.message)));
    CS.setStatus(full ? 'Not enough storage on this device to save this song.' : "Couldn't save the song: " + ((e && e.message) || e), 'err');
  } finally {
    try { await refresh(); } finally { savingSong = false; }
  }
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
  if (queue.some((x) => x.id === id)) { queue = queue.filter((x) => x.id !== id); saveQueue(); }
  CS.setStatus('Deleted "' + meta.name + '" from Songs.');
}

// ------------------------------------------------------------------ queue
function saveQueue() { if (available) put('state', { id: 'queue', items: queue.map((x) => x.id) }).catch(() => {}); }
function addToQueue(id) {
  if (!byId(id)) return;
  queue.push({ q: ++qSeq, id });
  saveQueue(); renderQueue();
  CS.setStatus('Queued "' + nameOf(id) + '" (number ' + queue.length + ').', 'ok');
}
function moveQueued(i, delta) {
  const j = i + delta;
  if (i < 0 || i >= queue.length || j < 0 || j >= queue.length) return;
  const [it] = queue.splice(i, 1);
  queue.splice(j, 0, it);
  saveQueue(); renderQueue();
}
function moveQueuedTo(from, to) {
  if (from < 0 || from >= queue.length || to < 0 || to >= queue.length || from === to) return;
  const [it] = queue.splice(from, 1);
  queue.splice(to, 0, it);
  saveQueue(); renderQueue();
}
function removeQueued(i) { if (i >= 0 && i < queue.length) { queue.splice(i, 1); saveQueue(); renderQueue(); } }
function clearQueue() { queue = []; saveQueue(); renderQueue(); CS.setStatus('Queue cleared.'); }

// The Songs-list song after the current one, wrapping round, so Play next never dead-ends.
function libraryNext(fromId) {
  const L = list();
  if (!L.length) return null;
  const i = L.findIndex((x) => x.id === fromId);
  return L[(i + 1) % L.length];
}
function upNext() {
  if (queue.length) return { id: queue[0].id, from: 'queue' };
  if (playNext) { const n = libraryNext(S.songId); if (n) return { id: n.id, from: 'songs' }; }
  return null;
}
// A song ended on the main deck: play what's next. Songs that fail to open are skipped.
async function advance() {
  if (advancing) return;
  advancing = true;
  try {
    let from = S.songId;
    // Freeze the retry budget: shifting failed entries must not shorten it.
    const maxTries = queue.length + list().length;
    for (let tries = 0; tries < maxTries; tries++) {
      let id;
      if (queue.length) { id = queue.shift().id; saveQueue(); }
      else if (playNext) { const n = libraryNext(from); id = n && n.id; }
      if (!id) { CS.setStatus('Queue finished. Turn on Play next to keep going through your Songs.'); break; }
      CS.setStatus('Up next: "' + nameOf(id) + '"');
      if (await loadSong(id)) { CS.play(0); break; }
      from = id;
    }
  } finally {
    advancing = false;
    renderQueue();
  }
}

// ------------------------------------------------------------------ rendering
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
function btn(cls, text, onClick, label) { const b = el('button', 'btn small ' + (cls || ''), text); b.type = 'button'; if (label) b.setAttribute('aria-label', label); b.addEventListener('click', onClick); return b; }

function renderList() {
  const ul = $('songList');
  if (!ul) return;
  ul.innerHTML = '';
  for (const s of list()) {
    const li = el('li', 'song');
    li.dataset.id = s.id;
    const m = menuFor && menuFor.id === s.id ? menuFor.view : null;
    if (m === 'rename') {
      const inp = el('input', 'song-input'); inp.type = 'text'; inp.maxLength = 120; inp.id = 'rename-' + s.id.replace(/[^a-z0-9]/gi, '');
      inp.value = menuFor.draft != null ? menuFor.draft : s.name;
      inp.setAttribute('aria-label', 'New name for ' + s.name);
      const done = async (ok) => { const v = inp.value; menuFor = null; if (ok) await renameSong(s.id, v); await refresh(); };
      inp.addEventListener('input', () => { if (menuFor) menuFor.draft = inp.value; });
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); done(true); } else if (e.key === 'Escape') done(false); });
      li.append(inp, btn('', 'Save', () => done(true)), btn('', 'Cancel', () => done(false)));
      ul.appendChild(li);
      if (!menuFor.focused) { menuFor.focused = true; setTimeout(() => { inp.focus(); inp.select(); }, 0); }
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
    } else {
      li.append(btn('song-add', '+', () => addToQueue(s.id), 'Add ' + s.name + ' to the queue'));
      if (!s.builtin) li.append(btn('song-more', '⋯', () => { menuFor = { id: s.id, view: 'menu' }; render(); }, 'Rename or delete ' + s.name));
    }
    ul.appendChild(li);
  }
  markPlaying();
  const bytes = songs.reduce((a, x) => a + (x.size || 0), 0);
  $('songsMeta').textContent = available
    ? list().length + (list().length === 1 ? ' song' : ' songs') + (bytes ? ' · ' + (bytes / 1048576).toFixed(1) + ' MB on this device' : '')
    : 'Saving is off in this browser mode';
  const canSave = !!(S.source && S.source.blob && !S.songId && S.buffer);
  $('saveSongBtn').hidden = !canSave;
  if (canSave) $('saveSongBtn').textContent = 'Save "' + (S.title.length > 28 ? S.title.slice(0, 27) + '…' : S.title) + '" to Songs';
}
// Update the loaded / playing marks without rebuilding the list (keeps a rename in progress intact).
function markPlaying() {
  document.querySelectorAll('#songList li.song').forEach((li) => {
    li.classList.toggle('current', li.dataset.id === S.songId);
    li.classList.toggle('playing', li.dataset.id === S.songId && S.playing);
  });
}
function renderQueue() {
  const ol = $('queueList');
  if (!ol) return;
  const np = $('npName');
  np.textContent = S.buffer ? (S.songId ? nameOf(S.songId) : S.title + ' (not in Songs)') + (S.playing ? ' · playing' : ' · paused') : 'Nothing loaded';
  const nx = upNext();
  $('nextName').textContent = nx ? nameOf(nx.id) + (nx.from === 'queue' ? ' · queued' : ' · Play next') : 'Nothing. Playback stops after this song.';
  ol.innerHTML = '';
  queue.forEach((it, i) => {
    const li = el('li', 'qitem');
    li.draggable = true;
    li.dataset.i = String(i);
    li.append(el('span', 'qnum', String(i + 1)), el('span', 'qname', nameOf(it.id)),
      btn('', '▲', () => moveQueued(i, -1), 'Move ' + nameOf(it.id) + ' up'),
      btn('', '▼', () => moveQueued(i, 1), 'Move ' + nameOf(it.id) + ' down'),
      btn('', '✕', () => removeQueued(i), 'Remove ' + nameOf(it.id) + ' from the queue'));
    li.querySelectorAll('button')[0].disabled = i === 0;
    li.querySelectorAll('button')[1].disabled = i === queue.length - 1;
    li.addEventListener('dragstart', (e) => { dragFrom = i; li.classList.add('dragging'); try { e.dataTransfer.setData('text/plain', String(i)); e.dataTransfer.effectAllowed = 'move'; } catch (err) { /* old browsers */ } });
    li.addEventListener('dragend', () => { dragFrom = -1; li.classList.remove('dragging'); });
    li.addEventListener('dragover', (e) => { if (dragFrom >= 0) { e.preventDefault(); e.stopPropagation(); } });
    li.addEventListener('drop', (e) => { if (dragFrom >= 0) { e.preventDefault(); e.stopPropagation(); const f = dragFrom; dragFrom = -1; moveQueuedTo(f, i); } });
    ol.appendChild(li);
  });
  $('queueCount').textContent = queue.length ? '(' + queue.length + ')' : '';
  $('queueEmpty').hidden = queue.length > 0;
  $('queueClear').disabled = !queue.length;
  $('queueBtn').setAttribute('aria-pressed', String(playNext));
  $('queueBtn').textContent = playNext ? 'On' : 'Off';
}
function render() { renderList(); renderQueue(); }

// ------------------------------------------------------------------ engine hooks
CS.register({
  track(info) {
    menuFor = null;
    if (info.songId) ls.set('last', info.songId);
    clearTimeout(saveTimer);
    render();
    if (!info.songId) return;
    if (!info.isDemo && !info.fromCache && available) put('analysis', { id: info.songId, v: ANALYSIS_VERSION, data: info.analysis }).catch(() => {});
    pendingApply = applyStored(info.songId).then(renderQueue);
  },
  settings: scheduleSave,
  cues: scheduleSave,
  state() { markPlaying(); renderQueue(); },
  ended() { advance(); },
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
  $('queueBtn').addEventListener('click', () => { playNext = !playNext; ls.set('playNext', playNext); renderQueue(); });
  $('queueClear').addEventListener('click', clearQueue);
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
window.ChopShopLibrary = {
  getSongData, refresh, loadSong, saveCurrent, renameSong, deleteSong, list,
  addToQueue, moveQueued, moveQueuedTo, removeQueued, clearQueue, advance, upNext,
  queue: () => queue.map((x) => x.id),
  setPlayNext: (v) => { playNext = !!v; ls.set('playNext', playNext); renderQueue(); },
  playNextOn: () => playNext,
  // kept for older callers
  setQueue: (v) => { playNext = !!v; ls.set('playNext', playNext); renderQueue(); },
  playNext: advance,
};
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind); else bind();
})();
