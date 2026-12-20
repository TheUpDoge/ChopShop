// `npm test`: serves the app on a free local port, makes the test assets if they are missing,
// then runs every test suite in order. `npm test -- run_v4_tests.js` runs just one suite.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { createServer } = require('../tools/serve');
const { python } = require('./python');

const ROOT = path.join(__dirname, '..');
const SUITES = ['run_tests.js', 'run_v2_tests.js', 'run_v3_tests.js', 'run_v4_tests.js', 'run_export_tests.js', 'run_desktop_tests.js'];

const run = (cmd, args) => new Promise((resolve) => {
  const p = spawn(cmd, args, { stdio: 'inherit' });
  p.on('exit', (code) => resolve(code));
  p.on('error', () => resolve(1));
});

(async () => {
  if (!fs.existsSync(path.join(__dirname, 'assets', 'truth.json'))) {
    console.log('Making the test assets (needs Python 3 with numpy, and ffmpeg)…');
    const py = python();
    if (!py || await run(py[0], [...py.slice(1), path.join(__dirname, 'make_test_song.py')]) !== 0) {
      console.error(py ? 'Could not make the test assets. Check that numpy and ffmpeg are installed, then run npm test again.'
        : 'Could not find Python 3 (tried python3, python and py -3). Install it with numpy, then run npm test again.');
      process.exit(1);
    }
  }
  const server = createServer(ROOT);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port + '/';
  const pick = process.argv.slice(2).filter((a) => SUITES.includes(a));
  const failed = [];
  const t0 = Date.now();
  for (const s of pick.length ? pick : SUITES) {
    console.log('\n=== ' + s + '\n');
    if (await run(process.execPath, [path.join(__dirname, s), base]) !== 0) failed.push(s);
  }
  server.close();
  console.log('\n' + (failed.length ? 'FAILED: ' + failed.join(', ') : 'All test suites passed.') + ' (' + Math.round((Date.now() - t0) / 1000) + ' s)');
  process.exit(failed.length ? 1 : 0);
})();
