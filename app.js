// NexoMusic — static PWA.
// Library (likes, playlists, recents) is stored in the existing Supabase `profiles` table.
// Search uses a public Invidious catalog. Playback uses a real audio element so it
// continues in the background, and songs can be saved on this device.

const SUPABASE_URL = 'https://tzqbecfsgsevayycmgcv.supabase.co';
const SUPABASE_KEY = 'sb_publishable_R8HCtLEznIitLNT9_M85TQ_i_uMeoBl';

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
function art(t) {
  if (t?.thumb) return t.thumb;
  if (t?.id) return `https://i.ytimg.com/vi/${encodeURIComponent(t.id)}/hqdefault.jpg`;
  return '';
}
function toast(msg, isError) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.toggle('error', !!isError);
  el.classList.remove('hidden');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.add('hidden'), 2600);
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
  ctxTrack: null
};

// Two audio elements. The idle one preloads the next song so skip stays quick.
// A real <audio> element keeps playing when the screen locks or the app is in the background.
const audios = [0, 1].map(() => {
  const a = new Audio();
  a.preload = 'auto';
  a.setAttribute('playsinline', '');
  return a;
});
let active = 0;
let cuedId = null;
let playToken = 0;
let errorSkips = 0;
const standby = () => 1 - active;
const blobUrls = new Map();
const downloading = new Set();
const downloadedIds = new Set();
let downloadMeta = [];
let dbPromise = null;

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
  const db = await openDB();
  const rows = await idbDone(db.transaction('meta').objectStore('meta').getAll());
  downloadMeta = Array.isArray(rows) ? rows : [];
  downloadedIds.clear();
  downloadMeta.forEach(row => downloadedIds.add(row.id));
  updateDownloadBtn();
}

async function readBlob(id) {
  const db = await openDB();
  return idbDone(db.transaction('files').objectStore('files').get(id));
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
    mime: mime || blob.type || 'audio/mp4',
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
  updateDownloadBtn();
  if (S.view === 'library') renderLibrary();
}

async function removeDownload(id) {
  const db = await openDB();
  const tx = db.transaction(['meta', 'files'], 'readwrite');
  tx.objectStore('meta').delete(id);
  tx.objectStore('files').delete(id);
  await new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  downloadedIds.delete(id);
  downloadMeta = downloadMeta.filter(row => row.id !== id);
  const url = blobUrls.get(id);
  if (url) {
    URL.revokeObjectURL(url);
    blobUrls.delete(id);
  }
  updateDownloadBtn();
  refreshTrackRows();
  if (S.view === 'library') renderLibrary();
}

function fileName(track, mime) {
  const ext = String(mime || '').includes('webm') ? 'webm' : 'm4a';
  const base = String(track.title || 'song').replace(/[\\/:*?"<>|]+/g, '').trim() || 'song';
  return `${base}.${ext}`;
}

async function resolveAudioUrl(id) {
  let lastError = null;
  for (const host of searchHosts) {
    for (const itag of [140, 251]) {
      const url = `${host}/latest_version?id=${encodeURIComponent(id)}&itag=${itag}&local=true`;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      try {
        const response = await fetch(url, { signal: ctrl.signal, headers: { Range: 'bytes=0-1' } });
        const type = response.headers.get('content-type') || '';
        if ((response.ok || response.status === 206) && (type.includes('audio') || type.includes('octet-stream'))) {
          response.body?.cancel?.();
          return url;
        }
        response.body?.cancel?.();
        lastError = new Error('No audio from ' + host);
      } catch (err) {
        lastError = err;
      } finally {
        clearTimeout(timer);
      }
    }
  }
  throw lastError || new Error('Audio unavailable');
}

async function prepareSource(track) {
  const blob = await readBlob(track.id);
  if (blob && blob.size > 1000) return { src: blobUrl(track.id, blob), local: true };
  const src = await resolveAudioUrl(track.id);
  return { src, local: false };
}

function player() {
  return audios[active];
}

function mediaTime() {
  const time = player()?.currentTime;
  return Number.isFinite(time) ? time : 0;
}

function mediaDur() {
  const dur = player()?.duration;
  return Number.isFinite(dur) ? dur : 0;
}

function applyVolume(v) {
  S.volume = Math.max(0, Math.min(100, v));
  $('volume-fill').style.width = S.volume + '%';
  $('volume-thumb').style.left = S.volume + '%';
  audios.forEach(a => {
    a.volume = S.volume / 100;
    a.muted = S.muted;
  });
}

function updateDownloadBtn() {
  const btn = $('btn-download');
  if (!btn) return;
  const on = !!(S.current && downloadedIds.has(S.current.id));
  btn.classList.toggle('downloaded', on);
  btn.classList.toggle('busy', !!(S.current && downloading.has(S.current.id)));
  btn.title = on ? 'Remove download' : 'Download';
}

function onEnginePlaying(i) {
  if (i !== active) return;
  errorSkips = 0;
  S.playing = true;
  S.wantPlay = true;
  updateBtn();
  startLoop();
  setSessionState('playing');
  updateMediaPosition();
  cueUpcoming();
  refreshTrackRows();
}

function onEnginePause(i) {
  if (i !== active) return;
  const el = audios[i];
  if (el.ended) return;
  if (S.wantPlay && document.visibilityState === 'hidden') {
    el.play().catch(() => {});
    return;
  }
  if (S.wantPlay) return;
  S.playing = false;
  updateBtn();
  setSessionState('paused');
  refreshTrackRows();
}

function onEngineEnded(i) {
  if (i !== active) return;
  if (S.repeat) {
    audios[i].currentTime = 0;
    audios[i].play().catch(() => {});
    return;
  }
  nextTrack();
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
  toast('Skipping a song that would not load');
  nextTrack();
}

audios.forEach((el, i) => {
  el.addEventListener('playing', () => onEnginePlaying(i));
  el.addEventListener('pause', () => onEnginePause(i));
  el.addEventListener('ended', () => onEngineEnded(i));
  el.addEventListener('error', () => {
    if (i !== active) {
      cuedId = null;
      return;
    }
    onAudioFail();
  });
});

function cueUpcoming() {
  if (!S.queue.length) return;
  S.plannedNext = pickNextIndex();
  const next = S.queue[S.plannedNext];
  if (!next || next.id === S.current?.id) return;
  if (cuedId === next.id) return;
  const token = next.id;
  cuedId = token;
  prepareSource(next).then(found => {
    if (cuedId !== token) return;
    const idle = audios[standby()];
    idle.src = found.src;
    idle.load();
  }).catch(() => {
    if (cuedId === token) cuedId = null;
  });
}

async function playTrack(t, startTime = 0) {
  if (!t?.id) return;
  const token = ++playToken;
  S.current = t;
  S.wantPlay = true;
  S.playing = true;
  updateBtn();
  updateNP();
  updateDownloadBtn();
  addRecent(t);
  refreshTrackRows();

  const canSwap = startTime <= 0 && cuedId === t.id && audios[standby()].readyState >= 2;
  if (canSwap) {
    const prev = active;
    active = standby();
    cuedId = null;
    audios[prev].pause();
    applyVolume(S.volume);
    try {
      await audios[active].play();
    } catch (err) {
      if (err?.name === 'NotAllowedError') {
        S.playing = false;
        S.wantPlay = false;
        updateBtn();
        return;
      }
      onAudioFail();
    }
    acquireWakeLock();
    return;
  }

  cuedId = null;
  let found;
  try {
    found = await prepareSource(t);
  } catch (_) {
    if (token !== playToken) return;
    onAudioFail();
    return;
  }
  if (token !== playToken) return;

  audios[standby()].pause();
  const el = audios[active];
  applyVolume(S.volume);
  const start = () => {
    if (token !== playToken) return;
    if (startTime > 0 && Number.isFinite(el.duration)) {
      el.currentTime = Math.min(startTime, Math.max(0, el.duration - 0.5));
    }
    el.play().catch(err => {
      if (token !== playToken) return;
      if (err?.name === 'NotAllowedError') {
        S.playing = false;
        S.wantPlay = false;
        updateBtn();
        return;
      }
      onAudioFail();
    });
  };
  el.src = found.src;
  if (el.readyState >= 1) start();
  else el.addEventListener('loadedmetadata', start, { once: true });
  acquireWakeLock();
}

async function downloadTrack(track) {
  if (!track?.id || downloading.has(track.id)) return;
  if (downloadedIds.has(track.id)) {
    await removeDownload(track.id);
    toast('Removed from this device');
    refreshTrackRows();
    return;
  }
  downloading.add(track.id);
  updateDownloadBtn();
  refreshTrackRows();
  toast('Downloading…');
  try {
    const url = await resolveAudioUrl(track.id);
    const response = await fetch(url);
    if (!response.ok) throw new Error('Download failed');
    const blob = await response.blob();
    if (!blob.size) throw new Error('Empty file');
    const mime = blob.type || 'audio/mp4';
    await saveDownload(track, blob, mime);
    const fileUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = fileUrl;
    link.download = fileName(track, mime);
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(fileUrl), 4000);
    toast('Saved on this device');
  } catch (_) {
    toast('Could not download this song', true);
  } finally {
    downloading.delete(track.id);
    updateDownloadBtn();
    refreshTrackRows();
  }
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
    player().currentTime = 0;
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
  $('np-artist').textContent = t.artist || 'YouTube';
  const cover = art(t);
  $('np-thumb').innerHTML = cover ? `<img src="${esc(cover)}" alt="">` : '♪';
  $('btn-like-player').classList.toggle('liked', S.liked.some(l => l.id === t.id));
  document.title = `${t.title} — NexoMusic`;

  if (!('mediaSession' in navigator)) return;
  const artwork = cover ? [{ src: cover, sizes: '512x512', type: 'image/jpeg' }] : [];
  navigator.mediaSession.metadata = new MediaMetadata({
    title: t.title || 'NexoMusic',
    artist: t.artist || 'YouTube',
    album: 'NexoMusic',
    artwork
  });
  const actions = [
    ['play', () => { S.wantPlay = true; player()?.play().catch(() => {}); }],
    ['pause', () => { S.wantPlay = false; player()?.pause(); S.playing = false; updateBtn(); }],
    ['previoustrack', prevTrack],
    ['nexttrack', nextTrack],
    ['seekto', details => {
      if (details.seekTime == null || !player()) return;
      player().currentTime = details.seekTime;
      setTimeout(updateMediaPosition, 200);
    }],
    ['stop', () => {
      S.wantPlay = false;
      player()?.pause();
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
    if (S.wantPlay && player()?.paused) player().play().catch(() => {});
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
  if (player()) player().currentTime = pct * dragDuration;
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
    player()?.pause();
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
  player()?.play().catch(() => {});
  acquireWakeLock();
});
$('btn-download').addEventListener('click', () => { if (S.current) downloadTrack(S.current); });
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

// ── Search ────────────────────────────────────────────────────────────────────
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
    if (hosts.length) searchHosts = hosts.slice(0, 4);
  } catch (_) {}
}

function toTrack(item) {
  const seconds = Number(item.lengthSeconds) || 0;
  return {
    id: item.videoId || '',
    title: item.title || 'Untitled',
    artist: item.author || 'YouTube',
    thumb: item.videoId ? `https://i.ytimg.com/vi/${item.videoId}/hqdefault.jpg` : (item.thumbnail || ''),
    duration: seconds > 0 ? fmt(seconds) : ''
  };
}

async function searchVideos(q) {
  let lastError = null;
  for (const host of searchHosts) {
    try {
      const data = await fetchJson(`${host}/api/v1/search?type=video&q=${encodeURIComponent(q)}`);
      if (!Array.isArray(data)) throw new Error('Unexpected search result');
      return data.filter(v => v && v.videoId && v.lengthSeconds > 0).slice(0, 24);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('Search unavailable');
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
    const items = await searchVideos(q);
    load.classList.add('hidden');
    if (!items.length) {
      emp.classList.remove('hidden');
      emp.querySelector('h3').textContent = 'No songs found';
      emp.querySelector('p').textContent = 'Try another name';
      return;
    }
    const tracks = items.map(toTrack).filter(t => t.id);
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
  return src ? `<img src="${esc(src)}" alt="" loading="lazy">` : '♪';
}

function renderList(container, tracks, queue) {
  container.innerHTML = '';
  tracks.forEach((t, i) => {
    const liked = S.liked.some(l => l.id === t.id);
    const playing = S.current?.id === t.id;
    const row = document.createElement('div');
    row.className = 'track-row' + (playing ? ' playing' : '');
    row.dataset.trackId = t.id;
    row.dataset.rowNum = String(i + 1);
    row.innerHTML = `
      <div class="tr-num">${playing ? '&#9654;' : i + 1}</div>
      <div class="tr-thumb">${thumbHTML(t)}</div>
      <div class="tr-info"><div class="tr-title">${esc(t.title)}</div><div class="tr-artist">${esc(t.artist)}</div></div>
      <div class="tr-right">
        <button class="tr-dl${downloadedIds.has(t.id) ? ' downloaded' : ''}${downloading.has(t.id) ? ' busy' : ''}" title="${downloadedIds.has(t.id) ? 'Remove download' : 'Download'}" ${downloading.has(t.id) ? 'disabled' : ''}>&#8595;</button>
        <button class="tr-like${liked ? ' liked' : ''}" title="Like">&#9829;</button>
        <span class="tr-duration">${esc(t.duration)}</span>
        <button class="tr-more" title="More">&#8943;</button>
      </div>`;
    row.querySelector('.tr-dl').addEventListener('click', e => {
      e.stopPropagation();
      downloadTrack(t);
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
    const dl = row.querySelector('.tr-dl');
    if (dl) {
      const saved = downloadedIds.has(row.dataset.trackId);
      const busy = downloading.has(row.dataset.trackId);
      dl.classList.toggle('downloaded', saved);
      dl.disabled = busy;
      dl.title = saved ? 'Remove download' : 'Download';
    }
    const playing = S.current?.id === row.dataset.trackId;
    row.classList.toggle('playing', playing);
    const numEl = row.querySelector('.tr-num');
    if (!numEl) return;
    numEl.innerHTML = playing ? (S.playing ? '&#9654;' : '&#9208;') : row.dataset.rowNum;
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
    const items = await searchVideos('popular music hits');
    const tracks = items.slice(0, 8).map(toTrack).filter(t => t.id);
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
      el.innerHTML = '<div class="empty-state"><div class="empty-icon">🎶</div><h3>No playlists yet</h3><p>Use the + button</p></div>';
      return;
    }
    el.innerHTML = S.playlists.map((pl, i) =>
      `<div class="track-row" data-pl="${i}"><div class="tr-num">${i + 1}</div><div class="tr-thumb">🎵</div><div class="tr-info"><div class="tr-title">${esc(pl.name)}</div><div class="tr-artist">${pl.tracks.length} songs</div></div><div class="tr-right"></div></div>`
    ).join('');
    el.querySelectorAll('.track-row').forEach(r => r.addEventListener('click', () => openPlaylist(+r.dataset.pl)));
  } else if (tab === 'downloads') {
    if (!downloadMeta.length) {
      el.innerHTML = '<div class="empty-state"><div class="empty-icon">↓</div><h3>No downloads yet</h3><p>Save a song to play it offline and with the screen off</p></div>';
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

$('btn-add-playlist').addEventListener('click', () => {
  $('playlist-modal').classList.remove('hidden');
  $('playlist-name-input').value = '';
  $('playlist-name-input').focus();
});
$('btn-cancel-playlist').addEventListener('click', () => $('playlist-modal').classList.add('hidden'));
$('btn-create-playlist').addEventListener('click', () => {
  const name = $('playlist-name-input').value.trim() || `Playlist ${S.playlists.length + 1}`;
  S.playlists.push({ name, tracks: [] });
  save();
  renderSidebar();
  $('playlist-modal').classList.add('hidden');
  toast(`“${name}” created`);
});
$('playlist-name-input').addEventListener('keydown', e => {
  if (e.key === 'Enter') $('btn-create-playlist').click();
});

// ── Likes, recents, queue, menu ───────────────────────────────────────────────
async function toggleLike(t, btn) {
  const idx = S.liked.findIndex(l => l.id === t.id);
  if (idx > -1) {
    S.liked.splice(idx, 1);
    toast('Removed from Liked');
  } else {
    S.liked.unshift(t);
    toast('Added to Liked');
  }
  save();
  $('liked-count').textContent = `${S.liked.length} songs`;
  const on = idx === -1;
  if (btn) btn.classList.toggle('liked', on);
  if (S.current?.id === t.id) $('btn-like-player').classList.toggle('liked', on);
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
  ctx.classList.remove('hidden');
  $('ctx-submenu').classList.add('hidden');
  const x = Math.min(e.clientX, window.innerWidth - 220);
  const y = Math.min(e.clientY, window.innerHeight - 240);
  ctx.style.left = x + 'px';
  ctx.style.top = y + 'px';
  $('ctx-like').textContent = S.liked.some(l => l.id === t.id) ? 'Unlike' : 'Like';
  $('ctx-download').textContent = downloadedIds.has(t.id) ? 'Remove download' : 'Download';
  const sub = $('ctx-submenu');
  sub.innerHTML = S.playlists.length
    ? S.playlists.map((pl, i) => `<div class="ctx-item" data-pl="${i}">${esc(pl.name)}</div>`).join('')
    : '<div class="ctx-item" style="color:var(--text-muted)">No playlists</div>';
  sub.querySelectorAll('[data-pl]').forEach(item => item.addEventListener('click', ev => {
    ev.stopPropagation();
    const pl = S.playlists[+item.dataset.pl];
    if (pl && !pl.tracks.find(x => x.id === S.ctxTrack.id)) {
      pl.tracks.push(S.ctxTrack);
      save();
      toast(`Added to ${pl.name}`);
      if (S.currentPl === +item.dataset.pl) openPlaylist(S.currentPl);
      renderSidebar();
    }
    hideCtx();
  }));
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
$('ctx-download').addEventListener('click', () => { if (S.ctxTrack) downloadTrack(S.ctxTrack); hideCtx(); });
$('ctx-add-playlist').addEventListener('click', e => { e.stopPropagation(); $('ctx-submenu').classList.toggle('hidden'); });
$('ctx-copy-link').addEventListener('click', async () => {
  if (S.ctxTrack) {
    try {
      await navigator.clipboard.writeText(`https://youtu.be/${S.ctxTrack.id}`);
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

// ── Supabase library ──────────────────────────────────────────────────────────
window.sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
let currentUser = null;
try { currentUser = JSON.parse(localStorage.getItem('nx_currentUser') || 'null'); } catch (_) { currentUser = null; }

let saveTimer;
function save() {
  if (!currentUser?.email || !window.sb) return;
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
  const { data, error } = await window.sb.from('profiles')
    .select('liked, playlists, recent')
    .eq('email', currentUser.email)
    .maybeSingle();
  if (error) throw error;
  S.liked = Array.isArray(data?.liked) ? data.liked : [];
  S.playlists = Array.isArray(data?.playlists) ? data.playlists : [];
  S.recent = Array.isArray(data?.recent) ? data.recent : [];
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
  player()?.pauseVideo?.();
  updateBtn();
  $('account-dropdown').classList.add('hidden');
  setAuthedUI(false);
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
    time: safeCall(player(), 'getCurrentTime', 0),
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

loadPlaybackState();
initAuth();
refreshSearchHosts();
