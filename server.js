const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { Readable } = require('stream');

const PORT = Number(process.env.PORT) || 3000;
const ROOT = __dirname;
const YTDLP = path.join(ROOT, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
const YTDLP_COOKIES = path.join(ROOT, 'cookies.txt');
const INVIDIOUS_HOST = 'https://yt.chocolatemoo53.com';
const AUDIUS_API_BASE = 'https://api.audius.co';
const AUDIUS_APP_NAME = 'NexoMusic';
const urlCache = new Map();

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
  const r = await fetch(`${INVIDIOUS_HOST}/api/v1/videos/${encodeURIComponent(id)}`, {
    signal: AbortSignal.timeout(6000)
  });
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
    const jsRuntime = fs.existsSync('/usr/local/bin/deno')
      ? 'deno:/usr/local/bin/deno'
      : `node:${process.execPath}`;
    const args = [
      '--js-runtimes', jsRuntime,
      '--remote-components', 'ejs:github',
      '-f', '140/bestaudio[ext=m4a]/bestaudio',
      '-g',
      '--no-playlist'
    ];
    if (fs.existsSync(YTDLP_COOKIES)) {
      args.push('--cookies', YTDLP_COOKIES);
    }
    args.push(`https://www.youtube.com/watch?v=${id}`);
    execFile(
      YTDLP,
      args,
      { timeout: 25000 },
      (err, stdout) => {
        if (err) return reject(err);
        const url = String(stdout || '').trim().split(/\r?\n/)[0];
        if (!url) return reject(new Error('No URL from yt-dlp'));
        resolve({ url, type: 'audio/mp4' });
      }
    );
  });
}

async function fetchUpstream(url, rangeHeader) {
  const headers = {};
  if (rangeHeader) headers.Range = rangeHeader;
  return fetch(url, { headers });
}

async function handleAudio(req, res, id, source = 'youtube') {
  if (!/^[A-Za-z0-9_-]{2,40}$/.test(id)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid track id' }));
    return;
  }
  try {
    const range = req.headers.range;
    let upstream = null;
    let fallbackType = source === 'audius' ? 'audio/mpeg' : 'audio/mp4';

    if (source === 'audius') {
      const streamUrl = `${AUDIUS_API_BASE}/v1/tracks/${encodeURIComponent(id)}/stream?app_name=${encodeURIComponent(AUDIUS_APP_NAME)}`;
      upstream = await fetchUpstream(streamUrl, range);
      if (!upstream.ok && upstream.status !== 206) {
        throw new Error(`Upstream ${upstream.status}`);
      }
    } else {
      let resolved = urlCache.get(id);
      if (resolved && resolved.exp <= Date.now()) {
        urlCache.delete(id);
        resolved = null;
      }

      if (resolved) {
        upstream = await fetchUpstream(resolved.url, range);
        if (!upstream.ok && upstream.status !== 206) {
          urlCache.delete(id);
          upstream = null;
        }
      }

      if (!upstream) {
        try {
          const inv = await resolveFromInvidious(id);
          const attempt = await fetchUpstream(inv.url, range);
          if (attempt.ok || attempt.status === 206) {
            resolved = { ...inv, exp: Date.now() + 15 * 60 * 1000 };
            urlCache.set(id, resolved);
            upstream = attempt;
          }
        } catch (_) {}
      }

      if (!upstream) {
        const ytd = await resolveFromYtDlp(id);
        const attempt = await fetchUpstream(ytd.url, range);
        if (!attempt.ok && attempt.status !== 206) {
          throw new Error(`Upstream ${attempt.status}`);
        }
        resolved = { ...ytd, exp: Date.now() + 15 * 60 * 1000 };
        urlCache.set(id, resolved);
        upstream = attempt;
      }
      if (resolved?.type) fallbackType = resolved.type.split(';')[0] || 'audio/mp4';
    }

    const outHeaders = {
      'Content-Type': upstream.headers.get('content-type') || fallbackType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=3600'
    };
    const cl = upstream.headers.get('content-length');
    const cr = upstream.headers.get('content-range');
    if (cl) outHeaders['Content-Length'] = cl;
    if (cr) outHeaders['Content-Range'] = cr;
    if (!upstream.body) throw new Error('Empty upstream body');
    setCors(res);
    res.writeHead(upstream.status, outHeaders);
    if (req.method === 'HEAD') {
      upstream.body.cancel().catch(() => {});
      res.end();
      return;
    }
    const bodyStream = Readable.fromWeb(upstream.body);
    bodyStream.on('error', () => { if (!res.destroyed) res.destroy(); });
    res.on('close', () => { if (!bodyStream.destroyed) bodyStream.destroy(); });
    bodyStream.pipe(res);
  } catch (err) {
    setCors(res);
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: err.message || 'Audio fetch failed' }));
  }
}

function serveStatic(res, reqPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(reqPath.split('?')[0]);
  } catch (_) {
    res.writeHead(400);
    res.end('Bad request');
    return;
  }
  const clean = decoded === '/' ? '/index.html' : decoded;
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
    const source = url.searchParams.get('source') === 'audius' ? 'audius' : 'youtube';
    handleAudio(req, res, url.searchParams.get('id') || '', source);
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
