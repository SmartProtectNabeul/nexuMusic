// Optional Cloudflare Worker for offline song downloads when hosting NexoMusic on GitHub Pages.
// Deploy at https://workers.cloudflare.com/ (free), then paste the Worker URL into:
// NexoMusic -> Account Menu -> Offline Download Server

const INVIDIOUS_HOST = 'https://yt.chocolatemoo53.com';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, Content-Type'
};

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    const reqUrl = new URL(request.url);
    const id = reqUrl.searchParams.get('id') || '';
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(id)) {
      return new Response(JSON.stringify({ error: 'Missing or invalid id' }), {
        status: 400,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
      });
    }

    const metaRes = await fetch(`${INVIDIOUS_HOST}/api/v1/videos/${encodeURIComponent(id)}`);
    if (!metaRes.ok) {
      return new Response(JSON.stringify({ error: 'Video lookup failed' }), {
        status: 502,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
      });
    }
    const data = await metaRes.json();
    const formats = Array.isArray(data?.adaptiveFormats) ? data.adaptiveFormats : [];
    const pick =
      formats.find(f => Number(f.itag) === 140 && f.url) ||
      formats.find(f => String(f.type || '').includes('audio/mp4') && f.url) ||
      formats.find(f => String(f.type || '').startsWith('audio/') && f.url);

    if (!pick?.url) {
      return new Response(JSON.stringify({ error: 'No audio stream found' }), {
        status: 404,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
      });
    }

    const headers = new Headers();
    const range = request.headers.get('Range');
    if (range) headers.set('Range', range);
    const upstream = await fetch(pick.url, { headers });

    const out = new Headers(CORS_HEADERS);
    out.set('Content-Type', upstream.headers.get('Content-Type') || 'audio/mp4');
    out.set('Accept-Ranges', 'bytes');
    const cl = upstream.headers.get('Content-Length');
    const cr = upstream.headers.get('Content-Range');
    if (cl) out.set('Content-Length', cl);
    if (cr) out.set('Content-Range', cr);

    return new Response(upstream.body, { status: upstream.status, headers: out });
  }
};
