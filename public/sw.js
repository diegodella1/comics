/**
 * COMICS PWA Service Worker
 * - Stale-while-revalidate App Shell for instant <50ms startup
 * - Offline-first page & cover serving with query-agnostic matching (supports ?w=... & ?priority=...)
 * - Bounded LRU Runtime Cache so reading 1,000+ page omnibuses never bloats storage
 * - Low-priority background download queue harmonized with server CBR batch extraction
 */

const SHELL_CACHE = 'comics-shell-v5';
const RUNTIME_CACHE = 'comics-runtime-v5';
const OFFLINE_CACHE = 'comics-offline-v2';
const MAX_RUNTIME_ENTRIES = 160;

const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/styles.css?v=7',
  '/app.js?v=5',
  '/coverflow.js?v=5',
  '/reader.js?v=5',
  '/offline.js?v=5',
  '/manifest.webmanifest',
  '/favicon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
];

const activeDownloads = new Map(); // comicId -> { aborted: boolean }
let runtimeWrites = 0;

function broadcast(msg) {
  self.clients.matchAll({ includeUncontrolled: true, type: 'window' }).then((clients) => {
    for (const client of clients) {
      client.postMessage(msg);
    }
  });
}

function normalizePageCacheKey(urlObj) {
  const w = urlObj.searchParams.get('w');
  return w ? `${urlObj.pathname}?w=${w}` : urlObj.pathname;
}

async function trimRuntimeCacheIfNeeded(cache) {
  runtimeWrites += 1;
  if (runtimeWrites < 20) return;
  runtimeWrites = 0;
  try {
    const keys = await cache.keys();
    if (keys.length <= MAX_RUNTIME_ENTRIES) return;
    const toDelete = keys.slice(0, keys.length - MAX_RUNTIME_ENTRIES + 25);
    await Promise.all(toDelete.map((k) => cache.delete(k)));
  } catch {
    // non-fatal
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  const keep = new Set([SHELL_CACHE, RUNTIME_CACHE, OFFLINE_CACHE]);
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => !keep.has(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Background download of all pages + cover of a comic inside SW
async function runBackgroundDownload(comic) {
  const comicId = comic.id;
  if (activeDownloads.has(comicId)) return;
  const controller = { aborted: false };
  activeDownloads.set(comicId, controller);

  const total = Math.max(1, Number(comic.pageCount || 0));
  const items = [];
  if (comic.coverUrl) {
    items.push({ cacheKey: comic.coverUrl, fetchUrl: comic.coverUrl, isPage: false });
  }
  for (let i = 0; i < total; i++) {
    const base = `/api/comics/${encodeURIComponent(comicId)}/pages/${i}`;
    items.push({ cacheKey: base, fetchUrl: `${base}?w=1800&priority=low`, isPage: true });
  }

  let done = 0;
  let bytes = 0;
  const cache = await caches.open(OFFLINE_CACHE);

  broadcast({ type: 'PROGRESS', comicId, done: 0, total, bytes: 0, status: 'downloading' });

  try {
    // Concurrency of 2 pairs cleanly with server-side CBR batch extraction without starving live reads
    let cursor = 0;
    const workers = Array.from({ length: Math.min(2, items.length) }, async () => {
      while (cursor < items.length) {
        if (controller.aborted) return;
        const idx = cursor++;
        const item = items[idx];

        let resp = await cache.match(item.cacheKey, { ignoreSearch: true });
        if (!resp) {
          const fetched = await fetch(item.fetchUrl, { credentials: 'same-origin' });
          if (!fetched.ok) {
            throw new Error(`Error al descargar página (${fetched.status})`);
          }
          const clone = fetched.clone();
          const buf = await fetched.arrayBuffer();
          bytes += buf.byteLength;
          await cache.put(item.cacheKey, clone);
        } else {
          const buf = await resp.clone().arrayBuffer();
          bytes += buf.byteLength;
        }

        if (item.isPage) {
          done += 1;
          broadcast({ type: 'PROGRESS', comicId, done, total, bytes, status: 'downloading' });
        }
      }
    });

    await Promise.all(workers);

    if (controller.aborted) {
      await removeComicFromCache(comicId, total, comic.coverUrl);
      broadcast({ type: 'CANCELLED', comicId });
      return;
    }

    broadcast({ type: 'DONE', comicId, done: total, total, bytes, comic });
  } catch (err) {
    broadcast({ type: 'ERROR', comicId, error: err?.message || 'Error en descarga en segundo plano' });
  } finally {
    activeDownloads.delete(comicId);
  }
}

async function removeComicFromCache(comicId, pageCount, coverUrl) {
  const cache = await caches.open(OFFLINE_CACHE);
  const keys = await cache.keys();
  const prefix = `/api/comics/${encodeURIComponent(comicId)}/pages/`;
  await Promise.all(
    keys
      .filter((req) => {
        const u = new URL(req.url);
        return u.pathname.startsWith(prefix) || (coverUrl && u.pathname + u.search === coverUrl);
      })
      .map((req) => cache.delete(req)),
  );
  broadcast({ type: 'REMOVED', comicId });
}

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'DOWNLOAD_COMIC' && data.comic) {
    event.waitUntil(runBackgroundDownload(data.comic));
  } else if (data.type === 'CANCEL_DOWNLOAD' && data.comicId) {
    const active = activeDownloads.get(data.comicId);
    if (active) active.aborted = true;
  } else if (data.type === 'REMOVE_OFFLINE' && data.comicId) {
    event.waitUntil(removeComicFromCache(data.comicId, data.pageCount || 0, data.coverUrl || ''));
  } else if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('backgroundfetchsuccess', (event) => {
  const bgFetch = event.registration;
  const comicId = bgFetch.id.replace(/^comic-/, '');
  event.waitUntil(
    (async () => {
      const cache = await caches.open(OFFLINE_CACHE);
      const records = await bgFetch.matchAll();
      let bytes = 0;
      let pages = 0;
      for (const record of records) {
        const resp = await record.responseReady;
        if (resp && resp.ok) {
          const clone = resp.clone();
          const buf = await resp.arrayBuffer();
          bytes += buf.byteLength;
          await cache.put(record.request, clone);
          if (record.request.url.includes('/pages/')) pages += 1;
        }
      }
      await event.updateUI({ title: 'Cómic guardado para leer offline' });
      broadcast({ type: 'BG_FETCH_DONE', comicId, total: pages, bytes });
    })(),
  );
});

self.addEventListener('backgroundfetchfail', (event) => {
  const comicId = event.registration.id.replace(/^comic-/, '');
  event.waitUntil(
    event.updateUI({ title: 'No se pudo completar la descarga offline' }).then(() => {
      broadcast({ type: 'ERROR', comicId, error: 'Descarga en segundo plano interrumpida' });
    }),
  );
});

self.addEventListener('backgroundfetchabort', (event) => {
  const comicId = event.registration.id.replace(/^comic-/, '');
  broadcast({ type: 'CANCELLED', comicId });
});

self.addEventListener('backgroundfetchclick', (event) => {
  event.waitUntil(self.clients.openWindow('/?view=offline'));
});

// Fetch routing
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never intercept admin routes/APIs or original file downloads
  if (url.pathname === '/admin' || url.pathname.startsWith('/admin/') || url.pathname.startsWith('/api/admin/')) return;
  if (/^\/api\/comics\/[^/]+\/download$/.test(url.pathname)) return;

  // Reader pages: Offline cache FIRST (query-agnostic), then normalized Runtime cache, then network
  if (/^\/api\/comics\/[^/]+\/pages\/\d+$/.test(url.pathname)) {
    const normKey = normalizePageCacheKey(url);
    event.respondWith(
      caches.open(OFFLINE_CACHE).then(async (offCache) => {
        const cached = await offCache.match(url.pathname, { ignoreSearch: true });
        if (cached) return cached;
        const rtCache = await caches.open(RUNTIME_CACHE);
        const rtCached = await rtCache.match(normKey);
        if (rtCached) return rtCached;
        const resp = await fetch(req);
        if (resp.ok) {
          rtCache.put(normKey, resp.clone()).then(() => trimRuntimeCacheIfNeeded(rtCache));
        }
        return resp;
      }),
    );
    return;
  }

  // Covers: Cache-first (offline -> runtime -> network)
  if (url.pathname.startsWith('/covers/')) {
    event.respondWith(
      caches.open(OFFLINE_CACHE).then(async (offCache) => {
        const hit = await offCache.match(req);
        if (hit) return hit;
        const rtCache = await caches.open(RUNTIME_CACHE);
        const rtHit = await rtCache.match(req);
        if (rtHit) return rtHit;
        const resp = await fetch(req);
        if (resp.ok) {
          rtCache.put(req, resp.clone()).then(() => trimRuntimeCacheIfNeeded(rtCache));
        }
        return resp;
      }),
    );
    return;
  }

  // API catalog & config: Network-first with offline cache fallback
  if (url.pathname.startsWith('/api/')) {
    event.respondWith(
      caches.open(RUNTIME_CACHE).then(async (cache) => {
        try {
          const resp = await fetch(req);
          if (resp.ok) cache.put(req, resp.clone());
          return resp;
        } catch {
          const cached = await cache.match(req);
          if (cached) return cached;
          return new Response(JSON.stringify({ offline: true, comics: [], facets: {} }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }),
    );
    return;
  }

  // Navigation: Stale-while-revalidate for instant launch, updating shell in background
  if (req.mode === 'navigate') {
    event.respondWith(
      caches.open(SHELL_CACHE).then(async (cache) => {
        const cached = await cache.match('/index.html');
        const netPromise = fetch(req)
          .then((resp) => {
            if (resp.ok) cache.put('/index.html', resp.clone());
            return resp;
          })
          .catch(() => null);
        return cached || (await netPromise) || new Response('Sin conexión', { status: 503 });
      }),
    );
    return;
  }

  // App shell static assets: Stale-While-Revalidate (instant startup + silent background update)
  event.respondWith(
    caches.open(SHELL_CACHE).then(async (cache) => {
      const cached = await cache.match(req);
      const netPromise = fetch(req)
        .then((resp) => {
          if (resp.ok) cache.put(req, resp.clone());
          return resp;
        })
        .catch(() => null);
      return cached || (await netPromise) || Response.error();
    }),
  );
});
