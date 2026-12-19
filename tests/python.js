// Finds a Python 3 to run. Linux and macOS call it python3; on Windows it's usually python or the
// py launcher, and python3 may be missing or a Microsoft Store stub that only opens the Store.
const { spawnSync } = require('child_process');

let found;
function python() {
  if (found !== undefined) return found;
  found = null;
  for (const cmd of [['python3'], ['python'], ['py', '-3']]) {
    const r = spawnSync(cmd[0], [...cmd.slice(1), '-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8', timeout: 15000 });
    if (r.status === 0 && String(r.stdout).trim() === '3') { found = cmd; break; }
  }
  return found;
}

module.exports = { python };
