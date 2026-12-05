#!/usr/bin/env node
// Tiny static server for Chop Shop. `npm run serve` opens it on http://localhost:8000
// (the microphone only works on localhost or https). Also used by the test runner.
const http = require('http');
const fs = require('fs');
const path = require('path');

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.md': 'text/markdown; charset=utf-8',
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.m4a': 'audio/mp4', '.mp4': 'video/mp4',
};

function createServer(root) {
  root = path.resolve(root);
  return http.createServer((req, res) => {
    let url;
    try { url = decodeURIComponent((req.url || '/').split('?')[0]); } catch (e) { res.writeHead(400); res.end(); return; }
    let file = path.normalize(path.join(root, url));
    if (file !== root && !file.startsWith(root + path.sep)) { res.writeHead(403); res.end(); return; }
    if (url.endsWith('/')) file = path.join(file, 'index.html');
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
  });
}

module.exports = { createServer };

if (require.main === module) {
  const port = +process.env.PORT || 8000;
  createServer(path.join(__dirname, '..')).listen(port, '127.0.0.1', () => {
    console.log('Chop Shop is running at http://localhost:' + port + '  (Ctrl+C to stop)');
  });
}
