const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { Readable } = require('stream');

const PORT = Number(process.env.PORT) || 3000;
const ROOT = __dirname;
const YTDLP = path.join(ROOT, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
const INVIDIOUS_HOST = 'https://yt.chocolatemoo53.com';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type');
}

async function resolveFromInvidious(id) {
  const r = await fetch(`${INVIDIOUS_HOST}/api/v1/videos/${encodeURIComponent(id)}`);
  if (!r.ok) throw new Error(`Invidious ${r.status}`);
  const data = await r.json();
  const formats = Array.isArray(data?.adaptiveFormats) ? data.adaptiveFormats : [];
  const pick =
    formats.find(f => Number(f.itag) === 140 && f.url) ||
    formats.find(f => String(f.type || '').includes('audio/mp4') && f.url) ||
    formats.find(f => String(f.type || '').startsWith('audio/') && f.url);
  if (!pick?.url) throw new Error('No audio format');
  return { url: pick.url, type: pick.type || 'audio/mp4' };
}

function resolveFromYtDlp(id) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(YTDLP)) return reject(new Error('yt-dlp not found'));
    execFile(
      YTDLP,
      ['-f', '140/bestaudio[ext=m4a]/bestaudio', '-g', '--no-playlist', `https://www.youtube.com/watch?v=${id}`],
      { timeout: 15000 },
      (err, stdout) => {
        if (err) return reject(err);
        const url = String(stdout || '').trim().split(/\r?\n/)[0];
        if (!url) return reject(new Error('No URL from yt-dlp'));
        resolve({ url, type: 'audio/mp4' });
      }
    );
  });
}

async function handleAudio(req, res, id) {
  if (!/^[A-Za-z0-9_-]{6,20}$/.test(id)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid video id' }));
    return;
  }
  try {
    let resolved;
    try {
      resolved = await resolveFromInvidious(id);
    } catch (_) {
      resolved = await resolveFromYtDlp(id);
    }
    const headers = {};
    if (req.headers.range) headers.Range = req.headers.range;
    const upstream = await fetch(resolved.url, { headers });
    if (!upstream.ok && upstream.status !== 206) {
      throw new Error(`Upstream ${upstream.status}`);
    }
    const outHeaders = {
      'Content-Type': upstream.headers.get('content-type') || resolved.type.split(';')[0] || 'audio/mp4',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=3600'
    };
    const cl = upstream.headers.get('content-length');
    const cr = upstream.headers.get('content-range');
    if (cl) outHeaders['Content-Length'] = cl;
    if (cr) outHeaders['Content-Range'] = cr;
    setCors(res);
    res.writeHead(upstream.status, outHeaders);
    Readable.fromWeb(upstream.body).pipe(res);
  } catch (err) {
    setCors(res);
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: err.message || 'Audio fetch failed' }));
  }
}

function serveStatic(res, reqPath) {
  const clean = reqPath === '/' ? '/index.html' : reqPath.split('?')[0];
  const filePath = path.resolve(ROOT, '.' + clean);
  if (!filePath.startsWith(ROOT + path.sep) && filePath !== path.join(ROOT, 'index.html')) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

http.createServer((req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname === '/api/audio') {
    handleAudio(req, res, url.searchParams.get('id') || '');
    return;
  }
  if (url.pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  serveStatic(res, url.pathname);
}).listen(PORT, '0.0.0.0', () => {
  console.log(`NexoMusic server running at http://localhost:${PORT}`);
});
