// NexoMusic — PWA with background <audio> playback + offline IndexedDB downloads.
// Library (likes, playlists, recents) syncs to Supabase `profiles` and caches locally for offline use.

const SUPABASE_URL = 'https://tzqbecfsgsevayycmgcv.supabase.co';
const SUPABASE_KEY = 'sb_publishable_R8HCtLEznIitLNT9_M85TQ_i_uMeoBl';
const AUDIUS_API_BASE = 'https://api.audius.co';
const AUDIUS_APP_NAME = 'NexoMusic';

const $ = id => document.getElementById(id);
const fmt = s => {
  s = Math.floor(s || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
};
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}
function trackSource(t) {
  if (t?.source === 'audius' || t?.source === 'youtube') return t.source;
  if (t?.permalink || String(t?.thumb || '').includes('audius') || String(t?.thumb || '').includes('/content/')) {
    return 'audius';
  }
  return 'youtube';
}
function getMusicSources() {
  try {
    const raw = JSON.parse(localStorage.getItem('nx_sources') || 'null');
    if (raw && (raw.audius || raw.youtube)) {
      return { audius: !!raw.audius, youtube: !!raw.youtube };
    }
  } catch (_) {}
  return { audius: true, youtube: true };
}
function setMusicSources(next) {
  const clean = { audius: !!next.audius, youtube: !!next.youtube };
  if (!clean.audius && !clean.youtube) clean.audius = true;
  localStorage.setItem('nx_sources', JSON.stringify(clean));
  return clean;
}
function art(t) {
  if (t?.thumb) return t.thumb;
  if (t?.id && trackSource(t) === 'youtube') {
    return `https://i.ytimg.com/vi/${encodeURIComponent(t.id)}/hqdefault.jpg`;
  }
  return '';
}
function toast(msg, isError) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.toggle('error', !!isError);
  el.classList.remove('hidden');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.add('hidden'), 3000);
}

const S = {
  queue: [],
  queueIdx: -1,
  plannedNext: -1,
  liked: [],
  playlists: [],
  recent: [],
  shuffle: false,
  repeat: false,
  volume: 80,
  muted: false,
  playing: false,
  wantPlay: false,
  current: null,
  view: 'home',
  currentPl: null,
  ctxTrack: null,
  ytReady: false
};

// ── Offline IndexedDB Audio Storage ──────────────────────────────────────────
const blobUrls = new Map();
const downloading = new Set();
const downloadedIds = new Set();
let downloadMeta = [];
let dbPromise = null;
let proxyTipShown = false;

function openDB() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open('nexomusic', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('files')) db.createObjectStore('files');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

function idbDone(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function loadDownloadIndex() {
  try {
    const db = await openDB();
    const rows = await idbDone(db.transaction('meta').objectStore('meta').getAll());
    downloadMeta = Array.isArray(rows) ? rows : [];
    downloadedIds.clear();
    downloadMeta.forEach(row => downloadedIds.add(row.id));
    refreshTrackRows();
  } catch (_) {}
}

async function readBlob(id) {
  try {
    const db = await openDB();
    return await idbDone(db.transaction('files').objectStore('files').get(id));
  } catch (_) {
    return null;
  }
}

function blobUrl(id, blob) {
  if (blobUrls.has(id)) return blobUrls.get(id);
  const url = URL.createObjectURL(blob);
  blobUrls.set(id, url);
  return url;
}

async function saveDownload(track, blob, mime) {
  const db = await openDB();
  const meta = {
    id: track.id,
    title: track.title || 'Untitled',
    artist: track.artist || '',
    thumb: track.thumb || '',
    duration: track.duration || '',
    source: trackSource(track),
    permalink: track.permalink || '',
    mime: mime || blob.type || (trackSource(track) === 'audius' ? 'audio/mpeg' : 'audio/mp4'),
    size: blob.size || 0,
    savedAt: Date.now()
  };
  const tx = db.transaction(['meta', 'files'], 'readwrite');
  tx.objectStore('meta').put(meta);
  tx.objectStore('files').put(blob, track.id);
  await new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  downloadedIds.add(track.id);
  downloadMeta = downloadMeta.filter(row => row.id !== track.id);
  downloadMeta.unshift(meta);
  refreshTrackRows();
  if (S.view === 'library') renderLibrary();
}

async function removeDownload(id) {
  try {
    const db = await openDB();
    const tx = db.transaction(['meta', 'files'], 'readwrite');
    tx.objectStore('meta').delete(id);
    tx.objectStore('files').delete(id);
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  } catch (_) {}
  downloadedIds.delete(id);
  downloadMeta = downloadMeta.filter(row => row.id !== id);
  const url = blobUrls.get(id);
  if (url) {
    URL.revokeObjectURL(url);
    blobUrls.delete(id);
  }
  refreshTrackRows();
  if (S.view === 'library') renderLibrary();
}

let hasSameOriginApi = false;
function getProxyBase() {
  const custom = (localStorage.getItem('nx_proxyUrl') || '').trim().replace(/\/+$/, '');
  if (custom) return custom;
  if (hasSameOriginApi) return location.origin;
  return '';
}
async function detectSameOriginApi() {
  if (!location.protocol.startsWith('http') || location.hostname.endsWith('github.io')) return;
  try {
    const r = await fetch('./api/health', { cache: 'no-store' });
    if (r.ok) {
      const j = await r.json().catch(() => null);
      if (j?.ok) hasSameOriginApi = true;
    }
  } catch (_) {}
}

function audiusStreamUrl(id) {
  return `${AUDIUS_API_BASE}/v1/tracks/${encodeURIComponent(id)}/stream?app_name=${encodeURIComponent(AUDIUS_APP_NAME)}`;
}

function canPlayOpus() {
  try {
    return !!audioEl.canPlayType('audio/webm; codecs="opus"');
  } catch (_) {
    return false;
  }
}

function pickAudioFormat(formats) {
  const audioOnly = (Array.isArray(formats) ? formats : []).filter(
    f => f && f.url && String(f.type || '').startsWith('audio/')
  );
  const byItag = tag => audioOnly.find(f => Number(f.itag) === tag);
  const opusOk = canPlayOpus();
  return (
    byItag(140) ||
    byItag(139) ||
    audioOnly.find(f => String(f.type).includes('audio/mp4')) ||
    (opusOk && (byItag(251) || byItag(250) || byItag(249) || audioOnly[0])) ||
    audioOnly[0] ||
    null
  );
}

const streamCache = new Map();
async function resolveYouTubeAudioUrl(id) {
  const cached = streamCache.get(id);
  if (cached && cached.exp > Date.now()) return cached.url;
  let lastError = null;
  for (const host of searchHosts) {
    try {
      const data = await fetchJson(`${host}/api/v1/videos/${encodeURIComponent(id)}`, 9000);
      const fmtObj = pickAudioFormat(data?.adaptiveFormats);
      if (fmtObj?.url) {
        streamCache.set(id, { url: fmtObj.url, exp: Date.now() + 20 * 60 * 1000 });
        return fmtObj.url;
      }
      lastError = new Error('No audio stream found');
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('Audio unavailable');
}

async function fetchAudioBlob(track) {
  const src = trackSource(track);
  const candidates = [];
  const proxied = proxyAudioUrl(track.id, src);
  if (proxied) candidates.push(proxied);
  if (src === 'audius') candidates.push(audiusStreamUrl(track.id));

  let directErr = null;
  for (const url of candidates) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 45000);
      try {
        const res = await fetch(url, { signal: ctrl.signal });
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (res.ok && !ct.includes('text/html') && !ct.includes('application/json')) {
          const blob = await res.blob();
          if (blob.size > 1024) return blob;
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      directErr = err;
    }
  }
  if (src === 'youtube') {
    try {
      const directUrl = await resolveYouTubeAudioUrl(track.id);
      const res = await fetch(directUrl);
      if (res.ok) {
        const blob = await res.blob();
        if (blob.size > 1024) return blob;
      }
    } catch (err) {
      directErr = directErr || err;
    }
  }
  throw directErr || new Error(src === 'youtube' ? 'OFFLINE_SERVER_REQUIRED' : 'Audio download failed');
}

async function downloadTrack(track, { silent = false } = {}) {
  if (!track?.id || downloading.has(track.id) || downloadedIds.has(track.id)) return;
  if (!navigator.onLine) {
    if (!silent) toast('You are offline — connect to download', true);
    return;
  }
  const src = trackSource(track);
  downloading.add(track.id);
  refreshTrackRows();
  try {
    const blob = await fetchAudioBlob(track);
    await saveDownload(track, blob, blob.type || (src === 'audius' ? 'audio/mpeg' : 'audio/mp4'));
    toast(`Saved offline: ${track.title}`);
  } catch (_) {
    if (src === 'youtube') {
      if (!silent) {
        toast('Set Offline Download Server in menu to save YouTube songs offline', true);
      } else if (!proxyTipShown && !getProxyBase()) {
        proxyTipShown = true;
        toast('Liked! Set Offline Download Server in menu to save YouTube audio offline');
      }
    } else if (!silent) {
      toast('Could not download song for offline playback', true);
    }
  } finally {
    downloading.delete(track.id);
    refreshTrackRows();
  }
}

// ── Playback Engine (Native <audio> for Audius/PWA + YT.Player fallback) ──────
const audioEl = new Audio();
audioEl.preload = 'auto';
audioEl.setAttribute('playsinline', '');
let engine = 'audio'; // 'audio' | 'yt'
let cuedAudio = null;
let playToken = 0;

const players = [null, null];
let active = 0;
let cuedId = null;
let readyCount = 0;
let pendingPlay = null;
let ytBlockedTimer = null;
let errorSkips = 0;
const standby = () => 1 - active;

audioEl.addEventListener('playing', () => {
  if (engine !== 'audio') return;
  errorSkips = 0;
  S.playing = true;
  S.wantPlay = true;
  updateBtn();
  startLoop();
  setSessionState('playing');
  updateMediaPosition();
  cueUpcoming();
  refreshTrackRows();
});

audioEl.addEventListener('pause', () => {
  if (engine !== 'audio') return;
  if (audioEl.ended) return;
  if (S.wantPlay) {
    if (document.visibilityState === 'hidden') {
      audioEl.play().catch(() => {});
    }
    return;
  }
  S.playing = false;
  updateBtn();
  setSessionState('paused');
  refreshTrackRows();
});

audioEl.addEventListener('ended', () => {
  if (engine !== 'audio') return;
  if (S.repeat) {
    audioEl.currentTime = 0;
    audioEl.play().catch(() => {});
    return;
  }
  nextTrack();
});

audioEl.addEventListener('error', () => {
  if (engine !== 'audio' || !S.current) return;
  if (trackSource(S.current) === 'youtube' && navigator.onLine && S.ytReady) {
    startYTTrack(S.current, 0);
    return;
  }
  onAudioFail();
});

window.onYouTubeIframeAPIReady = () => {
  [0, 1].forEach(i => {
    players[i] = new YT.Player(i === 0 ? 'yt-player-a' : 'yt-player-b', {
      width: '320',
      height: '180',
      playerVars: {
        autoplay: 0,
        controls: 0,
        disablekb: 1,
        fs: 0,
        rel: 0,
        modestbranding: 1,
        playsinline: 1,
        iv_load_policy: 3,
        origin: location.origin
      },
      events: {
        onReady: () => {
          readyCount += 1;
          applyVolume(S.volume);
          if (readyCount < 2) return;
          S.ytReady = true;
          clearTimeout(ytBlockedTimer);
          if (pendingPlay) {
            const job = pendingPlay;
            pendingPlay = null;
            startYTTrack(job.t, job.startTime);
          }
        },
        onStateChange: e => onYT(i, e),
        onError: () => onPlayerError(i)
      }
    });
  });
};

function onYT(i, e) {
  if (engine !== 'yt' || i !== active || !S.ytReady) return;
  const P = YT.PlayerState;
  if (e.data === P.PLAYING) {
    errorSkips = 0;
    S.playing = true;
    S.wantPlay = true;
    updateBtn();
    startLoop();
    setSessionState('playing');
    updateMediaPosition();
    cueUpcoming();
    refreshTrackRows();
  } else if (e.data === P.PAUSED) {
    if (S.wantPlay) return;
    S.playing = false;
    updateBtn();
    setSessionState('paused');
    refreshTrackRows();
  } else if (e.data === P.ENDED) {
    if (S.repeat) {
      players[active].seekTo(0, true);
      players[active].playVideo();
    } else {
      nextTrack();
    }
  }
}

function onPlayerError(i) {
  if (engine !== 'yt' || i !== active) {
    cuedId = null;
    return;
  }
  onAudioFail();
}

function onAudioFail() {
  errorSkips += 1;
  if (errorSkips > 4 || !S.queue.length) {
    S.wantPlay = false;
    S.playing = false;
    updateBtn();
    toast('Could not play this song', true);
    return;
  }
  toast('Skipping a song that could not play');
  nextTrack();
}

function player() {
  return players[active];
}

function safeCall(p, fn, fallback) {
  try {
    if (p && typeof p[fn] === 'function') return p[fn]();
  } catch (_) {}
  return fallback;
}

function mediaTime() {
  if (engine === 'audio') return Number.isFinite(audioEl.currentTime) ? audioEl.currentTime : 0;
  return safeCall(player(), 'getCurrentTime', 0);
}

function mediaDur() {
  if (engine === 'audio') return Number.isFinite(audioEl.duration) ? audioEl.duration : 0;
  return safeCall(player(), 'getDuration', 0);
}

function seekMedia(sec) {
  if (engine === 'audio') {
    audioEl.currentTime = Math.max(0, sec);
    return;
  }
  player()?.seekTo?.(sec, true);
}

function pauseMedia() {
  if (engine === 'audio') {
    audioEl.pause();
    return;
  }
  player()?.pauseVideo?.();
}

function resumeMedia() {
  if (engine === 'audio') {
    audioEl.play().catch(err => {
      if (err?.name === 'NotAllowedError') {
        S.playing = false;
        S.wantPlay = false;
        updateBtn();
      }
    });
    return;
  }
  player()?.playVideo?.();
}

function applyVolume(v) {
  S.volume = Math.max(0, Math.min(100, v));
  $('volume-fill').style.width = S.volume + '%';
  $('volume-thumb').style.left = S.volume + '%';
  audioEl.volume = S.volume / 100;
  audioEl.muted = S.muted;
  players.forEach(p => {
    if (!p || typeof p.setVolume !== 'function') return;
    p.setVolume(S.volume);
    if (S.muted) p.mute();
    else p.unMute();
  });
}

function cueUpcoming() {
  if (!S.queue.length) return;
  S.plannedNext = pickNextIndex();
  const next = S.queue[S.plannedNext];
  if (!next || next.id === S.current?.id) return;
  const nextSrc = trackSource(next);
  if (cuedAudio?.id !== next.id) {
    cuedAudio = null;
    readBlob(next.id).then(blob => {
      if (blob && blob.size > 1000) {
        cuedAudio = { id: next.id, src: blobUrl(next.id, blob) };
        return;
      }
      if (!navigator.onLine) return;
      if (nextSrc === 'audius') {
        cuedAudio = { id: next.id, src: proxyAudioUrl(next.id, 'audius') || audiusStreamUrl(next.id) };
      } else {
        resolveYouTubeAudioUrl(next.id).then(url => {
          cuedAudio = { id: next.id, src: url };
        }).catch(() => {});
      }
    });
  }
  if (nextSrc === 'youtube' && S.ytReady) {
    const idle = players[standby()];
    if (idle && typeof idle.cueVideoById === 'function' && cuedId !== next.id) {
      cuedId = next.id;
      idle.cueVideoById(next.id);
    }
  }
}

function startYTTrack(t, startTime = 0) {
  engine = 'yt';
  audioEl.pause();
  if (!S.ytReady) {
    pendingPlay = { t, startTime };
    toast('Starting player…');
    clearTimeout(ytBlockedTimer);
    ytBlockedTimer = setTimeout(() => {
      if (pendingPlay && !S.ytReady) {
        pendingPlay = null;
        toast('Playback unavailable right now', true);
      }
    }, 10000);
    return;
  }
  const canSwap = startTime <= 0 && cuedId === t.id && players[standby()];
  if (canSwap) {
    const prev = active;
    active = standby();
    cuedId = null;
    applyVolume(S.volume);
    players[active].playVideo();
    if (players[prev] && typeof players[prev].pauseVideo === 'function') players[prev].pauseVideo();
  } else {
    cuedId = null;
    applyVolume(S.volume);
    const other = players[standby()];
    if (other && typeof other.pauseVideo === 'function') other.pauseVideo();
    if (startTime > 0) player().loadVideoById({ videoId: t.id, startSeconds: startTime });
    else player().loadVideoById(t.id);
  }
}

function proxyAudioUrl(id, source = 'youtube') {
  const proxyBase = getProxyBase();
  if (!proxyBase) return '';
  const qs = `id=${encodeURIComponent(id)}&source=${encodeURIComponent(source)}`;
  return proxyBase.endsWith('/api/audio') ? `${proxyBase}?${qs}` : `${proxyBase}/api/audio?${qs}`;
}

async function playTrack(t, startTime = 0) {
  if (!t?.id) return;
  const token = ++playToken;
  const srcType = trackSource(t);
  S.current = t;
  S.wantPlay = true;
  S.playing = true;
  updateBtn();
  updateNP();
  addRecent(t);
  refreshTrackRows();
  acquireWakeLock();

  // 1. Check offline IndexedDB first
  const blob = await readBlob(t.id);
  if (token !== playToken) return;
  if (blob && blob.size > 1000) {
    startAudioSource(blobUrl(t.id, blob), startTime, token);
    return;
  }

  if (!navigator.onLine) {
    S.playing = false;
    S.wantPlay = false;
    updateBtn();
    toast('Offline — only liked & downloaded songs can play offline', true);
    return;
  }

  // 2. If an optional audio proxy server/worker is configured, stream through it
  const proxied = proxyAudioUrl(t.id, srcType);
  if (proxied) {
    startAudioSource(proxied, startTime, token);
    return;
  }

  // 3. Audius streams directly in <audio>
  if (srcType === 'audius') {
    const url = cuedAudio?.id === t.id && cuedAudio.src ? cuedAudio.src : audiusStreamUrl(t.id);
    if (cuedAudio?.id === t.id) cuedAudio = null;
    startAudioSource(url, startTime, token);
    return;
  }

  // 4. YouTube: try Invidious audio URL first, then YouTube IFrame Player fallback
  if (cuedAudio?.id === t.id && cuedAudio.src) {
    const url = cuedAudio.src;
    cuedAudio = null;
    startAudioSource(url, startTime, token);
    return;
  }

  try {
    const url = await resolveYouTubeAudioUrl(t.id);
    if (token !== playToken) return;
    startAudioSource(url, startTime, token);
  } catch (_) {
    if (token !== playToken) return;
    startYTTrack(t, startTime);
  }
}

function startAudioSource(src, startTime, token) {
  engine = 'audio';
  pendingPlay = null;
  players.forEach(p => { try { p?.pauseVideo?.(); } catch (_) {} });
  applyVolume(S.volume);
  if (startTime > 0) {
    audioEl.addEventListener('loadedmetadata', () => {
      if (token !== playToken || engine !== 'audio') return;
      if (Number.isFinite(audioEl.duration)) {
        audioEl.currentTime = Math.min(startTime, Math.max(0, audioEl.duration - 0.5));
      }
    }, { once: true });
  }
  audioEl.src = src;
  audioEl.play().catch(err => {
    if (token !== playToken) return;
    if (err?.name === 'NotAllowedError') {
      S.playing = false;
      S.wantPlay = false;
      updateBtn();
      return;
    }
    if (S.current && trackSource(S.current) === 'youtube' && navigator.onLine && S.ytReady) {
      startYTTrack(S.current, startTime);
    } else {
      onAudioFail();
    }
  });
}

function playQueue(tracks, idx) {
  S.queue = tracks.slice();
  S.queueIdx = idx;
  S.plannedNext = -1;
  cuedId = null;
  playTrack(S.queue[idx]);
  renderQueue();
}

function pickNextIndex() {
  if (!S.queue.length) return -1;
  if (S.queue.length === 1) return 0;
  if (S.shuffle) {
    let i = S.queueIdx;
    while (i === S.queueIdx) i = Math.floor(Math.random() * S.queue.length);
    return i;
  }
  return (S.queueIdx + 1) % S.queue.length;
}

function nextTrack() {
  if (!S.queue.length) return;
  const idx = S.plannedNext >= 0 && S.plannedNext < S.queue.length ? S.plannedNext : pickNextIndex();
  S.plannedNext = -1;
  S.queueIdx = idx;
  playTrack(S.queue[idx]);
  renderQueue();
}

function prevTrack() {
  if (!S.queue.length) return;
  const cur = mediaTime();
  if (cur > 3) {
    seekMedia(0);
    return;
  }
  S.queueIdx = (S.queueIdx - 1 + S.queue.length) % S.queue.length;
  S.plannedNext = -1;
  cuedId = null;
  playTrack(S.queue[S.queueIdx]);
  renderQueue();
}

// ── Media session + wake lock (lock screen / headset controls) ───────────────
function setSessionState(state) {
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = state;
}

function updateMediaPosition() {
  if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
  const dur = mediaDur();
  const cur = mediaTime();
  if (!(dur > 0)) return;
  const position = Math.min(Math.max(0, cur), dur);
  try {
    navigator.mediaSession.setPositionState({ duration: dur, playbackRate: 1, position });
  } catch (_) {}
}

function updateNP() {
  const t = S.current;
  if (!t) return;
  $('np-title').textContent = t.title || 'Untitled';
  $('np-artist').textContent = t.artist || 'Audius';
  const cover = art(t);
  $('np-thumb').innerHTML = cover ? `<img src="${esc(cover)}" alt="">` : '♪';
  $('btn-like-player').classList.toggle('liked', S.liked.some(l => l.id === t.id));
  document.title = `${t.title} — NexoMusic`;

  if (!('mediaSession' in navigator)) return;
  const artwork = cover ? [{ src: cover, sizes: '512x512', type: 'image/jpeg' }] : [];
  navigator.mediaSession.metadata = new MediaMetadata({
    title: t.title || 'NexoMusic',
    artist: t.artist || 'Audius',
    album: 'NexoMusic',
    artwork
  });
  const actions = [
    ['play', () => { S.wantPlay = true; S.playing = true; updateBtn(); resumeMedia(); }],
    ['pause', () => { S.wantPlay = false; pauseMedia(); S.playing = false; updateBtn(); setSessionState('paused'); }],
    ['previoustrack', prevTrack],
    ['nexttrack', nextTrack],
    ['seekto', details => {
      if (details.seekTime == null) return;
      seekMedia(details.seekTime);
      setTimeout(updateMediaPosition, 200);
    }],
    ['stop', () => {
      S.wantPlay = false;
      pauseMedia();
      S.playing = false;
      updateBtn();
      setSessionState('none');
      releaseWakeLock();
    }]
  ];
  for (const [name, handler] of actions) {
    try { navigator.mediaSession.setActionHandler(name, handler); } catch (_) {}
  }
}

let wakeLock = null;
async function acquireWakeLock() {
  if (!('wakeLock' in navigator)) return;
  try {
    if (!wakeLock) wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.onrelease = () => { wakeLock = null; };
  } catch (_) {}
}
function releaseWakeLock() {
  if (wakeLock) wakeLock.release().catch(() => {});
  wakeLock = null;
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    savePlaybackState();
    if (engine === 'audio' && S.wantPlay && audioEl.paused) {
      audioEl.play().catch(() => {});
    }
    return;
  }
  if (S.playing) acquireWakeLock();
});

// ── Progress + volume ─────────────────────────────────────────────────────────
let loopId;
let draggingProgress = false;
let dragDuration = 0;

function updateProgressUI(pct, cur, dur) {
  $('progress-fill').style.width = pct + '%';
  $('progress-thumb').style.left = pct + '%';
  if (cur !== undefined) $('time-current').textContent = fmt(cur);
  if (dur !== undefined) $('time-total').textContent = fmt(dur);
}

function startLoop() {
  clearInterval(loopId);
  loopId = setInterval(() => {
    if (!S.playing || draggingProgress) return;
    const dur = mediaDur();
    const cur = mediaTime();
    if (!dur) return;
    updateProgressUI((cur / dur) * 100, cur, dur);
    updateMediaPosition();
  }, 250);
}

function progressPct(e) {
  const r = $('progress-bar').getBoundingClientRect();
  const pct = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  updateProgressUI(pct * 100, pct * dragDuration, dragDuration);
  return pct;
}

$('progress-bar').addEventListener('pointerdown', e => {
  if (!S.current) return;
  dragDuration = mediaDur();
  if (!dragDuration) return;
  draggingProgress = true;
  $('progress-bar').setPointerCapture(e.pointerId);
  progressPct(e);
});
$('progress-bar').addEventListener('pointermove', e => { if (draggingProgress) progressPct(e); });
$('progress-bar').addEventListener('pointerup', e => {
  if (!draggingProgress) return;
  draggingProgress = false;
  $('progress-bar').releasePointerCapture(e.pointerId);
  const pct = progressPct(e);
  seekMedia(pct * dragDuration);
  setTimeout(updateMediaPosition, 200);
});

let draggingVolume = false;
function volumeFromEvent(e) {
  const r = $('volume-bar').getBoundingClientRect();
  applyVolume(((e.clientX - r.left) / r.width) * 100);
}
$('volume-bar').addEventListener('pointerdown', e => {
  draggingVolume = true;
  $('volume-bar').setPointerCapture(e.pointerId);
  volumeFromEvent(e);
});
$('volume-bar').addEventListener('pointermove', e => { if (draggingVolume) volumeFromEvent(e); });
$('volume-bar').addEventListener('pointerup', e => {
  if (!draggingVolume) return;
  draggingVolume = false;
  $('volume-bar').releasePointerCapture(e.pointerId);
  volumeFromEvent(e);
});

function updateBtn() {
  $('icon-play').classList.toggle('hidden', S.playing);
  $('icon-pause').classList.toggle('hidden', !S.playing);
}

$('btn-play-pause').addEventListener('click', () => {
  if (!S.current && !restoredState) return;
  if (S.playing) {
    S.wantPlay = false;
    S.playing = false;
    updateBtn();
    pauseMedia();
    setSessionState('paused');
    releaseWakeLock();
    return;
  }
  if (restoredState) {
    const rs = restoredState;
    restoredState = null;
    playTrack(rs.track, rs.time);
    return;
  }
  S.wantPlay = true;
  S.playing = true;
  updateBtn();
  resumeMedia();
  acquireWakeLock();
});
$('btn-next').addEventListener('click', nextTrack);
$('btn-prev').addEventListener('click', prevTrack);
$('btn-shuffle').addEventListener('click', function () {
  S.shuffle = !S.shuffle;
  this.classList.toggle('active', S.shuffle);
  S.plannedNext = -1;
  cuedId = null;
  if (S.playing) cueUpcoming();
});
$('btn-repeat').addEventListener('click', function () {
  S.repeat = !S.repeat;
  this.classList.toggle('active', S.repeat);
});
$('btn-mute').addEventListener('click', () => {
  S.muted = !S.muted;
  applyVolume(S.volume);
  $('icon-volume').classList.toggle('hidden', S.muted);
  $('icon-muted').classList.toggle('hidden', !S.muted);
});

// ── Search (Audius + YouTube) ─────────────────────────────────────────────────
let searchHosts = ['https://yt.chocolatemoo53.com'];

async function fetchJson(url, ms = 9000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    if (!r.ok) throw new Error('Search failed (' + r.status + ')');
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

async function refreshSearchHosts() {
  try {
    const list = await fetchJson('https://api.invidious.io/instances.json?sort_by=health', 7000);
    const hosts = (Array.isArray(list) ? list : [])
      .filter(row => row[1]?.api && row[1]?.cors && row[1]?.type === 'https' && row[1]?.monitor?.down !== true)
      .map(row => String(row[1].uri).replace(/\/$/, ''));
    if (hosts.length) {
      searchHosts = [...new Set([...hosts.slice(0, 4), 'https://yt.chocolatemoo53.com'])];
    }
  } catch (_) {}
}

function toAudiusTrack(item) {
  const seconds = Number(item.duration) || 0;
  return {
    id: item.id || '',
    source: 'audius',
    title: item.title || 'Untitled',
    artist: item.user?.name || item.user?.handle || 'Audius',
    thumb: item.artwork?.['480x480'] || item.artwork?.['1000x1000'] || item.artwork?.['150x150'] || '',
    duration: seconds > 0 ? fmt(seconds) : '',
    permalink: item.permalink || ''
  };
}

function toYouTubeTrack(item) {
  const seconds = Number(item.lengthSeconds) || 0;
  return {
    id: item.videoId || '',
    source: 'youtube',
    title: item.title || 'Untitled',
    artist: item.author || 'YouTube',
    thumb: item.videoId ? `https://i.ytimg.com/vi/${item.videoId}/hqdefault.jpg` : (item.thumbnail || ''),
    duration: seconds > 0 ? fmt(seconds) : ''
  };
}

function isStreamableTrack(v) {
  return v && v.id && v.is_streamable !== false && !v.is_stream_gated;
}

async function searchAudiusTracks(q, limit = 20) {
  const url = `${AUDIUS_API_BASE}/v1/tracks/search?query=${encodeURIComponent(q)}&app_name=${encodeURIComponent(AUDIUS_APP_NAME)}`;
  const payload = await fetchJson(url);
  if (!Array.isArray(payload?.data)) throw new Error('Unexpected Audius search result');
  return payload.data.filter(isStreamableTrack).slice(0, limit).map(toAudiusTrack).filter(t => t.id);
}

async function searchYouTubeTracks(q, limit = 20) {
  let lastError = null;
  for (const host of searchHosts) {
    try {
      const data = await fetchJson(`${host}/api/v1/search?type=video&q=${encodeURIComponent(q)}`);
      if (!Array.isArray(data)) throw new Error('Unexpected YouTube search result');
      return data
        .filter(v => v && v.videoId && v.lengthSeconds > 0)
        .slice(0, limit)
        .map(toYouTubeTrack)
        .filter(t => t.id);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('YouTube search unavailable');
}

function interleaveLists(a, b, limit = 24) {
  const out = [];
  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max && out.length < limit; i++) {
    if (i < a.length) out.push(a[i]);
    if (out.length < limit && i < b.length) out.push(b[i]);
  }
  return out;
}

async function searchTracks(q) {
  const sources = getMusicSources();
  const tasks = [];
  if (sources.audius) tasks.push(searchAudiusTracks(q, sources.youtube ? 14 : 24));
  if (sources.youtube) tasks.push(searchYouTubeTracks(q, sources.audius ? 14 : 24));
  if (!tasks.length) return [];

  const results = await Promise.allSettled(tasks);
  const okLists = results.filter(r => r.status === 'fulfilled').map(r => r.value);
  if (!okLists.length) {
    const firstErr = results.find(r => r.status === 'rejected')?.reason;
    throw firstErr || new Error('Search unavailable');
  }
  if (okLists.length === 1) return okLists[0];
  return interleaveLists(okLists[0], okLists[1], 24);
}

let searchTimer;
const searchInput = $('search-input');
const clearSearchBtn = $('btn-clear-search');

function showEmpty() {
  $('search-results').innerHTML = '';
  $('search-loading').classList.add('hidden');
  $('search-empty').classList.remove('hidden');
  $('results-count').textContent = '';
}

searchInput.addEventListener('input', () => {
  const q = searchInput.value.trim();
  clearSearchBtn.classList.toggle('hidden', !q);
  if (!q) { showEmpty(); return; }
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => doSearch(q), 380);
  if (S.view !== 'search') showView('search');
});
searchInput.addEventListener('focus', () => {
  if (S.view !== 'search') showView('search');
  if (!searchInput.value) showEmpty();
});
clearSearchBtn.addEventListener('click', () => {
  searchInput.value = '';
  clearSearchBtn.classList.add('hidden');
  showEmpty();
  searchInput.focus();
});

async function doSearch(q) {
  const res = $('search-results');
  const load = $('search-loading');
  const emp = $('search-empty');
  res.innerHTML = '';
  emp.classList.add('hidden');
  load.classList.remove('hidden');
  $('results-count').textContent = '';
  try {
    const tracks = await searchTracks(q);
    load.classList.add('hidden');
    if (!tracks.length) {
      emp.classList.remove('hidden');
      emp.querySelector('h3').textContent = 'No songs found';
      emp.querySelector('p').textContent = 'Try another name';
      return;
    }
    $('results-count').textContent = `${tracks.length} results`;
    renderList(res, tracks, tracks);
  } catch (err) {
    load.classList.add('hidden');
    res.innerHTML = `<div class="empty-state"><div class="empty-icon">⚠️</div><h3>Search failed</h3><p>${esc(err.message || 'Try again')}</p></div>`;
  }
}

// ── Lists ─────────────────────────────────────────────────────────────────────
function thumbHTML(t) {
  const src = art(t);
  return src ? `<img src="${esc(src)}" alt="" loading="lazy" onerror="this.style.display='none'">` : '♪';
}

function renderList(container, tracks, queue) {
  container.innerHTML = '';
  tracks.forEach((t, i) => {
    const liked = S.liked.some(l => l.id === t.id);
    const playing = S.current?.id === t.id;
    const dl = downloadedIds.has(t.id);
    const busy = downloading.has(t.id);
    const row = document.createElement('div');
    row.className = 'track-row' + (playing ? ' playing' : '');
    row.dataset.trackId = t.id;
    row.dataset.rowNum = String(i + 1);
    const srcLabel = trackSource(t) === 'audius' ? 'Audius' : 'YouTube';
    row.innerHTML = `
      <div class="tr-num">${playing ? '&#9654;' : i + 1}</div>
      <div class="tr-thumb">${thumbHTML(t)}</div>
      <div class="tr-info"><div class="tr-title">${esc(t.title)}</div><div class="tr-artist">${esc(t.artist)}<span class="tr-source ${trackSource(t)}">${srcLabel}</span></div></div>
      <div class="tr-right">
        <button class="tr-dl${dl ? ' downloaded' : busy ? ' downloading' : ''}" title="${dl ? 'Saved offline (click to remove)' : 'Save offline'}" ${busy ? 'disabled' : ''}>${dl ? '&#10003;' : busy ? '&#8635;' : '&#8595;'}</button>
        <button class="tr-like${liked ? ' liked' : ''}" title="Like">&#9829;</button>
        <span class="tr-duration">${esc(t.duration)}</span>
        <button class="tr-more" title="More">&#8943;</button>
      </div>`;
    row.querySelector('.tr-dl').addEventListener('click', e => {
      e.stopPropagation();
      if (downloadedIds.has(t.id)) {
        removeDownload(t.id).then(() => toast('Removed offline copy'));
      } else {
        downloadTrack(t);
      }
    });
    row.querySelector('.tr-like').addEventListener('click', e => {
      e.stopPropagation();
      toggleLike(t, row.querySelector('.tr-like'));
    });
    row.querySelector('.tr-more').addEventListener('click', e => {
      e.stopPropagation();
      showCtx(e, t);
    });
    row.addEventListener('click', e => {
      if (e.target.closest('.tr-like, .tr-more, .tr-dl')) return;
      playQueue(queue, i);
    });
    container.appendChild(row);
  });
}

function mkCard(t) {
  const c = document.createElement('div');
  c.className = 'track-card';
  c.innerHTML = `<div class="tc-thumb">${thumbHTML(t)}<div class="tc-play"><svg viewBox="0 0 24 24"><polygon points="5 3 19 12 5 21 5 3"/></svg></div></div><div class="tc-title">${esc(t.title)}</div><div class="tc-artist">${esc(t.artist)}</div>`;
  return c;
}

function refreshTrackRows() {
  document.querySelectorAll('.track-row[data-track-id]').forEach(row => {
    const id = row.dataset.trackId;
    const playing = S.current?.id === id;
    row.classList.toggle('playing', playing);
    const numEl = row.querySelector('.tr-num');
    if (numEl) numEl.innerHTML = playing ? (S.playing ? '&#9654;' : '&#9208;') : row.dataset.rowNum;
    const dlBtn = row.querySelector('.tr-dl');
    if (dlBtn) {
      const dl = downloadedIds.has(id);
      const busy = downloading.has(id);
      dlBtn.classList.toggle('downloaded', dl);
      dlBtn.classList.toggle('downloading', busy);
      dlBtn.disabled = busy;
      dlBtn.innerHTML = dl ? '&#10003;' : busy ? '&#8635;' : '&#8595;';
      dlBtn.title = dl ? 'Saved offline (click to remove)' : 'Save offline';
    }
    const likeBtn = row.querySelector('.tr-like');
    if (likeBtn) likeBtn.classList.toggle('liked', S.liked.some(l => l.id === id));
  });
  document.querySelectorAll('.queue-item').forEach((el, i) => {
    const on = i === S.queueIdx;
    el.classList.toggle('active', on);
    const num = el.querySelector('.qi-num');
    if (num) num.innerHTML = on ? (S.playing ? '&#9654;' : '&#9208;') : String(i + 1);
  });
}

// ── Views ─────────────────────────────────────────────────────────────────────
function showView(name) {
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
  const v = $('view-' + name);
  if (v) v.classList.add('active');
  document.querySelectorAll('.nav-item[data-view="' + name + '"]').forEach(n => n.classList.add('active'));
  S.view = name;
  if (name !== 'playlist') S.currentPl = null;
}

document.querySelectorAll('.nav-item').forEach(el => {
  el.addEventListener('click', e => {
    e.preventDefault();
    const v = el.dataset.view;
    showView(v);
    if (v === 'liked') renderLiked();
    if (v === 'library') renderLibrary();
    if (v === 'search') { searchInput.focus(); if (!searchInput.value.trim()) showEmpty(); }
    if (v === 'home') renderRecent();
  });
});
$('btn-back').addEventListener('click', () => history.back());
$('btn-forward').addEventListener('click', () => history.forward());

function greet() {
  const h = new Date().getHours();
  $('greeting-time').textContent = h < 12 ? 'Morning' : h < 18 ? 'Afternoon' : 'Evening';
}

const GENRES = [
  { l: 'Top Hits', q: 'top hits music', e: '🔥' },
  { l: 'Chill', q: 'chill music', e: '🌊' },
  { l: 'Hip-Hop', q: 'hip hop music', e: '🎤' },
  { l: 'Pop', q: 'pop music hits', e: '⭐' },
  { l: 'R&B', q: 'rnb soul music', e: '🎷' },
  { l: 'Electronic', q: 'electronic music', e: '🎛️' },
  { l: 'Rock', q: 'rock music', e: '🎸' },
  { l: 'Jazz', q: 'jazz music', e: '🎹' }
];

function renderHome() {
  greet();
  $('featured-grid').innerHTML = GENRES.map(g =>
    `<button class="featured-card" data-q="${esc(g.q)}"><div class="fc-thumb">${g.e}</div><span>${esc(g.l)}</span></button>`
  ).join('');
  $('featured-grid').querySelectorAll('.featured-card').forEach(c => c.addEventListener('click', () => {
    searchInput.value = c.dataset.q;
    clearSearchBtn.classList.remove('hidden');
    showView('search');
    doSearch(c.dataset.q);
  }));
  renderRecent();
  loadTrending();
}

function renderRecent() {
  const el = $('recent-tracks');
  if (!S.recent.length) {
    el.innerHTML = '<p class="hint">Nothing yet — search for a song.</p>';
    return;
  }
  el.innerHTML = '';
  S.recent.slice(0, 8).forEach((t, i) => {
    const c = mkCard(t);
    c.addEventListener('click', () => playQueue(S.recent, i));
    el.appendChild(c);
  });
}

async function loadTrending() {
  const el = $('trending-tracks');
  el.innerHTML = '<div class="spinner" style="margin:20px auto"></div>';
  try {
    const sources = getMusicSources();
    const tasks = [];
    if (sources.audius) {
      tasks.push(
        fetchJson(`${AUDIUS_API_BASE}/v1/tracks/trending?app_name=${encodeURIComponent(AUDIUS_APP_NAME)}&limit=12`)
          .then(p => (Array.isArray(p?.data) ? p.data.filter(isStreamableTrack).slice(0, 8).map(toAudiusTrack).filter(t => t.id) : []))
      );
    }
    if (sources.youtube) {
      tasks.push(searchYouTubeTracks('popular music hits', 8));
    }
    const results = await Promise.allSettled(tasks);
    const okLists = results.filter(r => r.status === 'fulfilled').map(r => r.value);
    const tracks = okLists.length > 1 ? interleaveLists(okLists[0], okLists[1], 8) : (okLists[0] || []).slice(0, 8);
    if (!tracks.length) throw new Error('empty');
    el.innerHTML = '';
    tracks.forEach((t, i) => {
      const c = mkCard(t);
      c.addEventListener('click', () => playQueue(tracks, i));
      el.appendChild(c);
    });
  } catch (_) {
    el.innerHTML = '<p class="hint">Could not load trending right now.</p>';
  }
}

function renderLiked() {
  $('liked-count').textContent = `${S.liked.length} songs`;
  const el = $('liked-tracks');
  const em = $('liked-empty');
  if (!S.liked.length) { el.innerHTML = ''; em.classList.remove('hidden'); return; }
  em.classList.add('hidden');
  renderList(el, S.liked, S.liked);
}

function renderLibrary() {
  renderLibTab(document.querySelector('.lib-tab.active')?.dataset.tab || 'playlists');
}
document.querySelectorAll('.lib-tab').forEach(t => t.addEventListener('click', () => {
  document.querySelectorAll('.lib-tab').forEach(x => x.classList.remove('active'));
  t.classList.add('active');
  renderLibTab(t.dataset.tab);
}));

function renderLibTab(tab) {
  const el = $('library-content');
  if (tab === 'playlists') {
    if (!S.playlists.length) {
      el.innerHTML = '<div class="empty-state"><div class="empty-icon">🎶</div><h3>No playlists yet</h3><p>Tap + New Playlist above to create one</p></div>';
      return;
    }
    el.innerHTML = S.playlists.map((pl, i) =>
      `<div class="track-row" data-pl="${i}"><div class="tr-num">${i + 1}</div><div class="tr-thumb">🎵</div><div class="tr-info"><div class="tr-title">${esc(pl.name)}</div><div class="tr-artist">${pl.tracks.length} songs</div></div><div class="tr-right"></div></div>`
    ).join('');
    el.querySelectorAll('.track-row').forEach(r => r.addEventListener('click', () => openPlaylist(+r.dataset.pl)));
  } else if (tab === 'downloads') {
    if (!downloadMeta.length) {
      el.innerHTML = '<div class="empty-state"><div class="empty-icon">📥</div><h3>No offline songs yet</h3><p>Like a song to save it for offline listening</p></div>';
      return;
    }
    renderList(el, downloadMeta, downloadMeta);
  } else if (!S.recent.length) {
    el.innerHTML = '<div class="empty-state"><div class="empty-icon">🕒</div><h3>Nothing played yet</h3></div>';
  } else {
    renderList(el, S.recent, S.recent);
  }
}

function renderSidebar() {
  $('playlist-list').innerHTML = S.playlists.map((pl, i) =>
    `<div class="playlist-item ${S.currentPl === i ? 'active' : ''}" data-pl="${i}"><div class="pl-icon">🎵</div><div><div class="pl-name">${esc(pl.name)}</div><div class="pl-count">${pl.tracks.length} songs</div></div></div>`
  ).join('');
  $('playlist-list').querySelectorAll('.playlist-item').forEach(item =>
    item.addEventListener('click', () => openPlaylist(+item.dataset.pl))
  );
}

function openPlaylist(idx) {
  S.currentPl = idx;
  const pl = S.playlists[idx];
  if (!pl) return;
  $('playlist-header-view').innerHTML = `<div class="phv-cover">🎵</div><div><span class="phv-tag">Playlist</span><h2 class="phv-title">${esc(pl.name)}</h2><p class="phv-meta">${pl.tracks.length} songs</p><button class="btn-primary" id="btn-play-playlist" ${pl.tracks.length ? '' : 'disabled'}>Play</button></div>`;
  const playBtn = $('btn-play-playlist');
  if (playBtn) playBtn.addEventListener('click', () => playQueue(pl.tracks, 0));
  const el = $('playlist-tracks');
  const em = $('playlist-empty');
  if (!pl.tracks.length) { el.innerHTML = ''; em.classList.remove('hidden'); }
  else { em.classList.add('hidden'); renderList(el, pl.tracks, pl.tracks); }
  showView('playlist');
  S.currentPl = idx;
  renderSidebar();
}

let pendingPlaylistTrack = null;
function openPlaylistModal(trackToAdd = null) {
  pendingPlaylistTrack = trackToAdd;
  $('playlist-modal').classList.remove('hidden');
  $('playlist-name-input').value = '';
  $('playlist-name-input').focus();
}

$('btn-add-playlist').addEventListener('click', () => openPlaylistModal(null));
$('btn-add-playlist-lib')?.addEventListener('click', () => openPlaylistModal(null));
$('btn-cancel-playlist').addEventListener('click', () => {
  pendingPlaylistTrack = null;
  $('playlist-modal').classList.add('hidden');
});
$('btn-create-playlist').addEventListener('click', () => {
  const name = $('playlist-name-input').value.trim() || `Playlist ${S.playlists.length + 1}`;
  const tracks = pendingPlaylistTrack ? [pendingPlaylistTrack] : [];
  const addedTrack = pendingPlaylistTrack;
  pendingPlaylistTrack = null;
  S.playlists.push({ name, tracks });
  save();
  renderSidebar();
  if (S.view === 'library') renderLibrary();
  $('playlist-modal').classList.add('hidden');
  toast(addedTrack ? `Created “${name}” & added song` : `“${name}” created`);
});
$('playlist-name-input').addEventListener('keydown', e => {
  if (e.key === 'Enter') $('btn-create-playlist').click();
});

// ── Likes, recents, queue, menu ───────────────────────────────────────────────
async function toggleLike(t, btn) {
  const idx = S.liked.findIndex(l => l.id === t.id);
  const on = idx === -1;
  if (idx > -1) {
    S.liked.splice(idx, 1);
    toast('Removed from Liked');
    removeDownload(t.id);
  } else {
    S.liked.unshift(t);
    toast('Added to Liked');
    downloadTrack(t, { silent: true });
  }
  save();
  $('liked-count').textContent = `${S.liked.length} songs`;
  if (btn) btn.classList.toggle('liked', on);
  if (S.current?.id === t.id) $('btn-like-player').classList.toggle('liked', on);
  refreshTrackRows();
  if (S.view === 'liked') renderLiked();
}
$('btn-like-player').addEventListener('click', () => { if (S.current) toggleLike(S.current, null); });

function addRecent(t) {
  S.recent = S.recent.filter(r => r.id !== t.id);
  S.recent.unshift(t);
  if (S.recent.length > 30) S.recent.length = 30;
  save();
  if (S.view === 'home') renderRecent();
}

const ctx = $('context-menu');
function showCtx(e, t) {
  S.ctxTrack = t;
  e.stopPropagation();
  const sub = $('ctx-submenu');
  sub.classList.add('hidden');
  sub.classList.remove('flip-left');
  $('ctx-like').textContent = S.liked.some(l => l.id === t.id) ? 'Unlike' : 'Like';
  $('ctx-copy-link').textContent = trackSource(t) === 'audius' ? 'Copy Audius Link' : 'Copy YouTube Link';
  sub.innerHTML =
    S.playlists.map((pl, i) => `<div class="ctx-item" data-pl="${i}">${esc(pl.name)}</div>`).join('') +
    '<div class="ctx-item ctx-new-pl" id="ctx-new-playlist-item">+ New Playlist</div>';
  sub.querySelectorAll('[data-pl]').forEach(item => item.addEventListener('click', ev => {
    ev.stopPropagation();
    const pl = S.playlists[+item.dataset.pl];
    if (pl && !pl.tracks.find(x => x.id === S.ctxTrack.id)) {
      pl.tracks.push(S.ctxTrack);
      save();
      toast(`Added to ${pl.name}`);
      if (S.currentPl === +item.dataset.pl) openPlaylist(S.currentPl);
      renderSidebar();
      if (S.view === 'library') renderLibrary();
    } else if (pl) {
      toast(`Already in ${pl.name}`);
    }
    hideCtx();
  }));
  const newPlBtn = $('ctx-new-playlist-item');
  if (newPlBtn) {
    newPlBtn.addEventListener('click', ev => {
      ev.stopPropagation();
      const trackToAdd = S.ctxTrack;
      hideCtx();
      openPlaylistModal(trackToAdd);
    });
  }

  ctx.classList.remove('hidden');
  const w = ctx.offsetWidth || 200;
  const h = ctx.offsetHeight || 220;
  const x = Math.max(12, Math.min(e.clientX, window.innerWidth - w - 12));
  const y = Math.max(12, Math.min(e.clientY, window.innerHeight - h - 12));
  ctx.style.left = x + 'px';
  ctx.style.top = y + 'px';
  if (window.innerWidth > 768 && x + w + 190 > window.innerWidth) {
    sub.classList.add('flip-left');
  }
}
function hideCtx() { ctx.classList.add('hidden'); }
document.addEventListener('click', hideCtx);
$('ctx-add-queue').addEventListener('click', () => {
  if (S.ctxTrack) {
    S.queue.push(S.ctxTrack);
    if (S.queueIdx < 0) S.queueIdx = 0;
    renderQueue();
    toast('Added to queue');
  }
  hideCtx();
});
$('ctx-like').addEventListener('click', () => { if (S.ctxTrack) toggleLike(S.ctxTrack, null); hideCtx(); });
$('ctx-add-playlist').addEventListener('click', e => {
  e.stopPropagation();
  $('ctx-submenu').classList.toggle('hidden');
  const top = Math.max(12, Math.min(parseFloat(ctx.style.top) || 12, window.innerHeight - ctx.offsetHeight - 12));
  ctx.style.top = top + 'px';
});
$('ctx-copy-link').addEventListener('click', async () => {
  if (S.ctxTrack) {
    try {
      const url = trackSource(S.ctxTrack) === 'audius'
        ? (S.ctxTrack.permalink ? `https://audius.co${S.ctxTrack.permalink}` : `https://audius.co/tracks/${encodeURIComponent(S.ctxTrack.id)}`)
        : `https://youtu.be/${S.ctxTrack.id}`;
      await navigator.clipboard.writeText(url);
      toast('Link copied');
    } catch (_) { toast('Could not copy the link', true); }
  }
  hideCtx();
});

$('btn-queue').addEventListener('click', () => {
  const p = $('queue-panel');
  const show = p.classList.contains('hidden');
  p.classList.toggle('hidden', !show);
  $('app').classList.toggle('queue-open', show);
  if (show) renderQueue();
});
$('btn-close-queue').addEventListener('click', () => {
  $('queue-panel').classList.add('hidden');
  $('app').classList.remove('queue-open');
});

function renderQueue() {
  const list = $('queue-list');
  if (!S.queue.length) {
    list.innerHTML = '<p class="hint">Queue is empty.</p>';
    return;
  }
  list.innerHTML = S.queue.map((t, i) => {
    const on = i === S.queueIdx;
    return `<div class="queue-item${on ? ' active' : ''}" data-i="${i}">
      <div class="qi-num">${on ? '&#9654;' : i + 1}</div>
      <div class="qi-thumb">${thumbHTML(t)}</div>
      <div class="qi-info"><div class="qi-title">${esc(t.title)}</div><div class="qi-artist">${esc(t.artist)}</div></div>
    </div>`;
  }).join('');
  list.querySelectorAll('.queue-item').forEach(item => item.addEventListener('click', () => {
    S.queueIdx = +item.dataset.i;
    S.plannedNext = -1;
    cuedId = null;
    playTrack(S.queue[S.queueIdx]);
    renderQueue();
  }));
}

// ── Supabase library + offline cache ──────────────────────────────────────────
window.sb = window.supabase?.createClient ? window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY) : null;
let currentUser = null;
try { currentUser = JSON.parse(localStorage.getItem('nx_currentUser') || 'null'); } catch (_) { currentUser = null; }

const libCacheKey = email => `nx_lib_${email}`;

function readLocalLibrary(email) {
  try {
    const cached = JSON.parse(localStorage.getItem(libCacheKey(email)) || 'null');
    if (!cached) return false;
    S.liked = Array.isArray(cached.liked) ? cached.liked : [];
    S.playlists = Array.isArray(cached.playlists) ? cached.playlists : [];
    S.recent = Array.isArray(cached.recent) ? cached.recent : [];
    return true;
  } catch (_) {
    return false;
  }
}

function writeLocalLibrary(email) {
  if (!email) return;
  try {
    localStorage.setItem(libCacheKey(email), JSON.stringify({
      liked: S.liked,
      playlists: S.playlists,
      recent: S.recent
    }));
  } catch (_) {}
}

let saveTimer;
function save() {
  if (!currentUser?.email) return;
  writeLocalLibrary(currentUser.email);
  if (!window.sb || !navigator.onLine) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    const { error } = await window.sb.from('profiles').update({
      liked: S.liked,
      playlists: S.playlists,
      recent: S.recent
    }).eq('email', currentUser.email);
    if (error) console.error('Save error', error);
  }, 350);
}

async function loadUserState() {
  const hasLocal = readLocalLibrary(currentUser.email);
  if (!window.sb || !navigator.onLine) return;
  try {
    const { data, error } = await window.sb.from('profiles')
      .select('liked, playlists, recent')
      .eq('email', currentUser.email)
      .maybeSingle();
    if (error) throw error;
    S.liked = Array.isArray(data?.liked) ? data.liked : [];
    S.playlists = Array.isArray(data?.playlists) ? data.playlists : [];
    S.recent = Array.isArray(data?.recent) ? data.recent : [];
    writeLocalLibrary(currentUser.email);
  } catch (err) {
    if (!hasLocal) throw err;
  }
}

function setAuthedUI(on) {
  $('auth-modal').classList.toggle('hidden', on);
  $('app').style.filter = on ? 'none' : 'blur(5px)';
  $('player-bar').style.filter = on ? 'none' : 'blur(5px)';
  $('mobile-nav').style.filter = on ? 'none' : 'blur(5px)';
}

async function initAuth() {
  if (!currentUser?.email) {
    currentUser = null;
    setAuthedUI(false);
    return;
  }
  setAuthedUI(true);
  $('user-avatar').textContent = currentUser.email[0].toUpperCase();
  $('account-email').textContent = currentUser.email;
  try {
    await loadUserState();
  } catch (err) {
    console.error(err);
    toast('Could not load your library', true);
  }
  renderHome();
  renderSidebar();
  $('liked-count').textContent = `${S.liked.length} songs`;
}

const authForm = $('auth-form');
let authMode = 'login';
$('btn-auth-toggle').addEventListener('click', () => {
  authMode = authMode === 'login' ? 'signup' : 'login';
  $('auth-title').textContent = authMode === 'login' ? 'Sign In' : 'Create Account';
  $('btn-auth-submit').textContent = authMode === 'login' ? 'Sign In' : 'Sign Up';
  $('btn-auth-toggle').textContent = authMode === 'login' ? 'Create an account instead' : 'Already have an account? Sign In';
});

authForm.addEventListener('submit', async e => {
  e.preventDefault();
  const email = $('auth-email').value.trim().toLowerCase();
  const pass = $('auth-password').value;
  const submit = $('btn-auth-submit');
  submit.disabled = true;
  submit.textContent = 'Please wait…';
  try {
    if (authMode === 'signup') {
      const { data: existing, error: lookupError } = await window.sb.from('profiles').select('email').eq('email', email).maybeSingle();
      if (lookupError) throw lookupError;
      if (existing) { toast('That email is already registered', true); return; }
      const { error } = await window.sb.from('profiles').insert([{ email, password: pass }]);
      if (error) throw error;
      currentUser = { email };
      toast('Account created');
    } else {
      const { data: user, error } = await window.sb.from('profiles')
        .select('email')
        .eq('email', email)
        .eq('password', pass)
        .maybeSingle();
      if (error) throw error;
      if (!user) { toast('Wrong email or password', true); return; }
      currentUser = { email: user.email };
      toast('Signed in');
    }
    localStorage.setItem('nx_currentUser', JSON.stringify(currentUser));
    await initAuth();
  } catch (err) {
    console.error(err);
    toast(err.message || 'Could not sign in', true);
  } finally {
    submit.disabled = false;
    submit.textContent = authMode === 'login' ? 'Sign In' : 'Sign Up';
  }
});

$('user-avatar').addEventListener('click', e => {
  e.stopPropagation();
  $('account-dropdown').classList.toggle('hidden');
});
document.addEventListener('click', e => {
  if (!e.target.closest('#account-menu-container')) $('account-dropdown').classList.add('hidden');
});

$('btn-logout').addEventListener('click', () => {
  currentUser = null;
  localStorage.removeItem('nx_currentUser');
  S.liked = [];
  S.playlists = [];
  S.recent = [];
  S.queue = [];
  S.wantPlay = false;
  S.playing = false;
  pauseMedia();
  updateBtn();
  $('account-dropdown').classList.add('hidden');
  setAuthedUI(false);
});

$('btn-music-source')?.addEventListener('click', () => {
  $('account-dropdown').classList.add('hidden');
  const src = getMusicSources();
  $('source-toggle-audius').checked = src.audius;
  $('source-toggle-youtube').checked = src.youtube;
  $('source-modal').classList.remove('hidden');
});

function onSourceToggleChange(changedKey) {
  const audiusEl = $('source-toggle-audius');
  const ytEl = $('source-toggle-youtube');
  if (!audiusEl.checked && !ytEl.checked) {
    if (changedKey === 'audius') audiusEl.checked = true;
    else ytEl.checked = true;
    toast('Keep at least one music source enabled');
    return;
  }
  const saved = setMusicSources({ audius: audiusEl.checked, youtube: ytEl.checked });
  const label = saved.audius && saved.youtube ? 'Audius + YouTube' : saved.audius ? 'Audius' : 'YouTube';
  toast(`Music source: ${label}`);
  loadTrending();
  const q = searchInput.value.trim();
  if (S.view === 'search' && q) doSearch(q);
}

$('source-toggle-audius')?.addEventListener('change', () => onSourceToggleChange('audius'));
$('source-toggle-youtube')?.addEventListener('change', () => onSourceToggleChange('youtube'));
$('btn-close-source')?.addEventListener('click', () => $('source-modal').classList.add('hidden'));

$('btn-offline-server')?.addEventListener('click', () => {
  $('account-dropdown').classList.add('hidden');
  $('proxy-url-input').value = localStorage.getItem('nx_proxyUrl') || '';
  $('proxy-modal').classList.remove('hidden');
  $('proxy-url-input').focus();
});
$('btn-cancel-proxy')?.addEventListener('click', () => $('proxy-modal').classList.add('hidden'));
$('btn-save-proxy')?.addEventListener('click', () => {
  let val = $('proxy-url-input').value.trim().replace(/\/+$/, '');
  if (val && !/^https?:\/\//i.test(val)) val = 'https://' + val;
  if (val) localStorage.setItem('nx_proxyUrl', val);
  else localStorage.removeItem('nx_proxyUrl');
  proxyTipShown = false;
  $('proxy-modal').classList.add('hidden');
  toast(val ? 'Offline download server saved' : 'Offline download server cleared');
});

// ── Install + resume ──────────────────────────────────────────────────────────
let installEvent = null;
window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault();
  installEvent = e;
  $('btn-install').classList.remove('hidden');
});
$('btn-install').addEventListener('click', async () => {
  if (!installEvent) return;
  installEvent.prompt();
  await installEvent.userChoice.catch(() => {});
  installEvent = null;
  $('btn-install').classList.add('hidden');
  $('account-dropdown').classList.add('hidden');
});

let restoredState = null;
function savePlaybackState() {
  if (!S.current) return;
  localStorage.setItem('nx_playback', JSON.stringify({
    queue: S.queue,
    queueIdx: S.queueIdx,
    current: S.current,
    time: mediaTime(),
    volume: S.volume,
    shuffle: S.shuffle,
    repeat: S.repeat
  }));
}
window.addEventListener('pagehide', savePlaybackState);
setInterval(savePlaybackState, 5000);

function loadPlaybackState() {
  try {
    const saved = JSON.parse(localStorage.getItem('nx_playback') || 'null');
    if (!saved?.current) return;
    S.queue = Array.isArray(saved.queue) ? saved.queue : [];
    S.queueIdx = saved.queueIdx || 0;
    S.volume = saved.volume ?? 80;
    S.shuffle = !!saved.shuffle;
    S.repeat = !!saved.repeat;
    $('btn-shuffle').classList.toggle('active', S.shuffle);
    $('btn-repeat').classList.toggle('active', S.repeat);
    applyVolume(S.volume);
    S.current = saved.current;
    S.playing = false;
    S.wantPlay = false;
    updateNP();
    updateBtn();
    renderQueue();
    restoredState = { track: saved.current, time: saved.time || 0 };
  } catch (_) {}
}

document.addEventListener('keydown', e => {
  if (['INPUT', 'TEXTAREA'].includes(e.target.tagName)) return;
  if (e.code === 'Space') { e.preventDefault(); $('btn-play-pause').click(); }
  if (e.code === 'ArrowRight') nextTrack();
  if (e.code === 'ArrowLeft') prevTrack();
});

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(err => console.error('SW', err));
  });
}

detectSameOriginApi();
loadDownloadIndex();
loadPlaybackState();
initAuth();
refreshSearchHosts();
