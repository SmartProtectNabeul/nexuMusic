// Optional Cloudflare Worker for offline song downloads when hosting NexoMusic on GitHub Pages.
// Deploy at https://workers.cloudflare.com/ (free), then paste the Worker URL into:
// NexoMusic -> Account Menu -> Offline Download Server

const FALLBACK_INVIDIOUS_HOSTS = ['https://yt.chocolatemoo53.com'];
const AUDIUS_API_BASE = 'https://api.audius.co';
const AUDIUS_APP_NAME = 'NexoMusic';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, Content-Type'
};

async function getInvidiousHosts() {
  try {
    const r = await fetch('https://api.invidious.io/instances.json?sort_by=health');
    if (r.ok) {
      const list = await r.json();
      const hosts = (Array.isArray(list) ? list : [])
        .filter(row => row[1]?.api && row[1]?.type === 'https' && row[1]?.monitor?.down !== true)
        .map(row => String(row[1].uri).replace(/\/$/, ''));
      if (hosts.length) return [...new Set([...hosts.slice(0, 6), ...FALLBACK_INVIDIOUS_HOSTS])];
    }
  } catch (_) {}
  return FALLBACK_INVIDIOUS_HOSTS;
}

async function fetchYouTubeStream(id, headers) {
  const hosts = await getInvidiousHosts();
  for (const host of hosts) {
    try {
      const metaRes = await fetch(`${host}/api/v1/videos/${encodeURIComponent(id)}`);
      if (metaRes.ok) {
        const data = await metaRes.json();
        const formats = Array.isArray(data?.adaptiveFormats) ? data.adaptiveFormats : [];
        const pick =
          formats.find(f => Number(f.itag) === 140 && f.url) ||
          formats.find(f => String(f.type || '').includes('audio/mp4') && f.url) ||
          formats.find(f => String(f.type || '').startsWith('audio/') && f.url);
        if (pick?.url) {
          const direct = await fetch(pick.url, { headers });
          if (direct.ok || direct.status === 206) return direct;
        }
      }
    } catch (_) {}
    try {
      const proxied = await fetch(`${host}/latest_version?id=${encodeURIComponent(id)}&itag=140&local=true`, { headers });
      const ct = (proxied.headers.get('Content-Type') || '').toLowerCase();
      if ((proxied.ok || proxied.status === 206) && !ct.includes('text/html')) return proxied;
    } catch (_) {}
  }
  return null;
}

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    const reqUrl = new URL(request.url);
    const id = reqUrl.searchParams.get('id') || '';
    const source = reqUrl.searchParams.get('source') === 'audius' ? 'audius' : 'youtube';
    if (!/^[A-Za-z0-9_-]{2,40}$/.test(id)) {
      return new Response(JSON.stringify({ error: 'Missing or invalid id' }), {
        status: 400,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
      });
    }

    const headers = new Headers();
    const range = request.headers.get('Range');
    if (range) headers.set('Range', range);

    let upstream = null;
    if (source === 'audius') {
      const streamUrl = `${AUDIUS_API_BASE}/v1/tracks/${encodeURIComponent(id)}/stream?app_name=${encodeURIComponent(AUDIUS_APP_NAME)}`;
      upstream = await fetch(streamUrl, { headers });
    } else {
      upstream = await fetchYouTubeStream(id, headers);
    }

    if (!upstream || (!upstream.ok && upstream.status !== 206)) {
      return new Response(JSON.stringify({ error: 'Audio stream lookup failed' }), {
        status: 502,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
      });
    }

    const out = new Headers(CORS_HEADERS);
    out.set('Content-Type', upstream.headers.get('Content-Type') || (source === 'audius' ? 'audio/mpeg' : 'audio/mp4'));
    out.set('Accept-Ranges', 'bytes');
    const cl = upstream.headers.get('Content-Length');
    const cr = upstream.headers.get('Content-Range');
    if (cl) out.set('Content-Length', cl);
    if (cr) out.set('Content-Range', cr);

    return new Response(upstream.body, { status: upstream.status, headers: out });
  }
};
