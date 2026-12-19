// Copies the web app, and only the web app, into src-tauri/web/ for the desktop build.
// Tauri packs every file in the folder it is given, so pointing it at the repo root would pack the
// tests, node_modules and the Rust build output too. `tauri build` runs this first (see
// src-tauri/tauri.conf.json); to run it by hand: node tools/stage-web.js
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'src-tauri', 'web');

function walk(dir, rel) {
  let out = [];
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const r = rel + '/' + e.name;
    if (e.isDirectory()) out = out.concat(walk(path.join(dir, e.name), r));
    else out.push(r);
  }
  return out;
}

// Everything the page loads: index.html, the scripts it names, and vendor/ (the pitch engine,
// the MP3 encoders the app loads when you first export, and their licences).
function appFiles() {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const files = new Set(['index.html']);
  for (const m of html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)) {
    if (!/^[a-z][a-z0-9+.-]*:/i.test(m[1])) files.add(m[1].replace(/^\.\//, ''));
  }
  for (const f of walk('vendor', 'vendor')) files.add(f);
  // Files the scripts load later must be in the list too.
  for (const f of [...files]) {
    if (!f.endsWith('.js') || f.startsWith('vendor/')) continue;
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    for (const m of src.matchAll(/['"`](vendor\/[\w./-]+)['"`]/g)) {
      if (!files.has(m[1])) throw new Error(f + ' loads ' + m[1] + ', which is missing');
    }
  }
  for (const f of files) if (!fs.existsSync(path.join(ROOT, f))) throw new Error('index.html loads ' + f + ', which is missing');
  return [...files].sort();
}

function stage(outDir = OUT) {
  const files = appFiles();
  // outDir only ever holds a copy made by this script; start it fresh so no stale file ships.
  if (path.basename(outDir) !== 'web' && !outDir.includes(path.join('tests', 'out'))) throw new Error('refusing to clear ' + outDir);
  fs.rmSync(outDir, { recursive: true, force: true });
  for (const f of files) {
    const to = path.join(outDir, f);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(ROOT, f), to);
  }
  return files;
}

module.exports = { appFiles, stage, OUT };

if (require.main === module) {
  const files = stage();
  console.log('Staged ' + files.length + ' files for the desktop app in ' + path.relative(ROOT, OUT));
}
