(function () {
  if (window.__comicsAndroidBridgeInstalled) return;
  window.__comicsAndroidBridgeInstalled = true;

  const nativeBridge = window.ComicsNative;
  if (!nativeBridge) return;

  let fullFullEnabled = true;
  let brightnessGestureEnabled = true;
  let autoSpreadLandscape = false;
  try {
    fullFullEnabled = Boolean(nativeBridge.isFullFullEnabled());
    brightnessGestureEnabled = Boolean(nativeBridge.isBrightnessGestureEnabled());
    autoSpreadLandscape = Boolean(nativeBridge.isAutoSpreadLandscape());
  } catch {}

  // Keep lightweight comic metadata map (id -> { title, pageCount }) for accurate LAN offline progress
  const comicMetaMap = new Map();
  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      const url = typeof input === 'string' ? input : input?.url || '';
      const p = origFetch(input, init);
      if (url.includes('/api/comics') && !url.includes('/pages/')) {
        p.then((resp) => {
          if (!resp || !resp.ok) return;
          resp
            .clone()
            .json()
            .then((data) => {
              const list = Array.isArray(data?.comics) ? data.comics : [];
              for (const c of list) {
                if (c && c.id) {
                  comicMetaMap.set(String(c.id), {
                    title: String(c.title || 'Cómic'),
                    pageCount: Math.max(1, Number(c.pageCount || 1)),
                  });
                }
              }
            })
            .catch(() => {});
        }).catch(() => {});
      }
      return p;
    };
  }

  // 1. Polyfill Cache API on plain HTTP LAN origins + accurate completion detection
  const activeLanDownloads = new Map(); // comicId -> count
  if (!('caches' in window)) {
    const keyStore = new Set();
    const fakeCache = {
      async put(req) {
        const url = typeof req === 'string' ? req : req?.url || '';
        if (url) {
          keyStore.add(url);
          const m = url.match(/\/api\/comics\/([^/]+)\/pages\/(\d+)/);
          if (m && m[1]) {
            const cid = decodeURIComponent(m[1]);
            const count = (activeLanDownloads.get(cid) || 0) + 1;
            activeLanDownloads.set(cid, count);
            const meta = comicMetaMap.get(cid);
            const title = meta?.title || 'Cómic';
            const total = meta?.pageCount || 0;
            const pct = total > 0 ? Math.min(99, Math.round((count / total) * 100)) : Math.min(95, count);
            try {
              nativeBridge.notifyOfflineProgress?.(cid, title, count, total, pct);
            } catch {}
          }
        }
      },
      async match() {
        return undefined;
      },
      async keys() {
        return Array.from(keyStore).map((u) => ({ url: new URL(u, location.origin).href }));
      },
      async delete(req) {
        const url = typeof req === 'string' ? req : req?.url || '';
        keyStore.delete(url);
        const m = url.match(/\/api\/comics\/([^/]+)\/pages\//);
        if (m && m[1]) {
          const cid = decodeURIComponent(m[1]);
          activeLanDownloads.delete(cid);
          try {
            nativeBridge.deleteOfflineComic(cid);
          } catch {}
        }
        return true;
      },
    };
    try {
      Object.defineProperty(window, 'caches', {
        configurable: true,
        value: {
          async open() {
            return fakeCache;
          },
          async keys() {
            return ['comics-offline-v2'];
          },
          async delete() {
            return true;
          },
        },
      });
    } catch {}

    // Detect exact completion/removal on HTTP LAN when offline.js writes comics_offline_index_v1
    try {
      const origSetItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        origSetItem.call(this, key, value);
        if (key === 'comics_offline_index_v1' && activeLanDownloads.size > 0) {
          try {
            const map = JSON.parse(String(value || '{}')) || {};
            for (const cid of Array.from(activeLanDownloads.keys())) {
              if (map[cid]) {
                const title = map[cid]?.comic?.title || comicMetaMap.get(cid)?.title || 'Cómic';
                activeLanDownloads.delete(cid);
                nativeBridge.notifyOfflineDone?.(cid, String(title));
              }
            }
          } catch {}
        }
      };
    } catch {}
  }

  // 2. Mirror offline download progress, completion & deletion from HTTPS Service Worker
  const offlineTitleMap = new Map();
  if (typeof ServiceWorker !== 'undefined' && ServiceWorker.prototype && ServiceWorker.prototype.postMessage) {
    const origPostMessage = ServiceWorker.prototype.postMessage;
    ServiceWorker.prototype.postMessage = function (msg, transfer) {
      try {
        if (msg && msg.type === 'DOWNLOAD_COMIC' && msg.comic && msg.comic.id) {
          const cid = String(msg.comic.id);
          const title = String(msg.comic.title || 'Cómic');
          offlineTitleMap.set(cid, title);
          nativeBridge.notifyOfflineProgress?.(cid, title, 0, Number(msg.comic.pageCount || 1), 1);
        } else if (msg && (msg.type === 'REMOVE_OFFLINE' || msg.type === 'CANCEL_DOWNLOAD') && msg.comicId) {
          const cid = String(msg.comicId);
          nativeBridge.deleteOfflineComic(cid);
          nativeBridge.notifyOfflineCancelled?.(cid);
        }
      } catch {}
      return origPostMessage.call(this, msg, transfer);
    };
  }

  if (navigator.serviceWorker && typeof navigator.serviceWorker.addEventListener === 'function') {
    navigator.serviceWorker.addEventListener('message', (e) => {
      const msg = e?.data;
      if (!msg || !msg.type || !msg.comicId) return;
      const cid = String(msg.comicId);
      const title = String(msg.comic?.title || offlineTitleMap.get(cid) || 'Cómic');
      try {
        if (msg.type === 'PROGRESS') {
          const total = Math.max(1, Number(msg.total || 1));
          const done = Number(msg.done || 0);
          const pct = Math.min(99, Math.round((done / total) * 100));
          nativeBridge.notifyOfflineProgress?.(cid, title, done, total, pct);
        } else if (msg.type === 'DONE' || msg.type === 'BG_FETCH_DONE') {
          nativeBridge.notifyOfflineDone?.(cid, title);
        } else if (msg.type === 'ERROR') {
          nativeBridge.notifyOfflineError?.(cid, title, String(msg.error || 'Error de descarga'));
        } else if (msg.type === 'CANCELLED' || msg.type === 'REMOVED') {
          nativeBridge.notifyOfflineCancelled?.(cid);
        }
      } catch {}
    });
  }

  // 3. Provide accurate Android disk estimate to offline view
  if (navigator.storage && typeof navigator.storage.estimate === 'function') {
    const origEstimate = navigator.storage.estimate.bind(navigator.storage);
    navigator.storage.estimate = async function () {
      try {
        const data = JSON.parse(nativeBridge.getStorageEstimateJson());
        if (data && typeof data.usage === 'number') {
          return { usage: data.usage, quota: data.quota || 0 };
        }
      } catch {}
      return origEstimate();
    };
  }

  // 4. Native haptic bridge fallback
  if (typeof navigator.vibrate !== 'function') {
    navigator.vibrate = function (pattern) {
      try {
        const ms = Array.isArray(pattern) ? Number(pattern[0] || 10) : Number(pattern || 10);
        nativeBridge.haptic(ms);
        return true;
      } catch {
        return false;
      }
    };
  }

  // 5. High-FPS Full-Full Tablet CSS (no expensive animating backdrop-filter blur)
  function injectFullFullStyles() {
    if (document.getElementById('comicsAndroidFullFullStyle')) return;
    const style = document.createElement('style');
    style.id = 'comicsAndroidFullFullStyle';
    style.textContent = `
      /* ===== GPU-FRIENDLY CHROME SURFACES ON ANDROID TABLET ===== */
      body.comics-fullfull .masthead,
      body.comics-fullfull .filter-bar,
      body.comics-fullfull .reader-bar,
      body.comics-fullfull .mobile-bottom-nav {
        backdrop-filter: none !important;
        -webkit-backdrop-filter: none !important;
      }

      /* ===== ANDROID FULL-FULL TABLET MODE (LIBRARY & COVERFLOW) ===== */
      body.comics-fullfull:not(.admin-body) .masthead {
        position: fixed !important;
        top: 0 !important;
        left: 0 !important;
        right: 0 !important;
        z-index: 430 !important;
        background: rgba(13, 12, 11, 0.97) !important;
        transform: translateY(-115%);
        opacity: 0;
        pointer-events: none;
        transition: transform 0.22s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.18s ease;
      }

      body.comics-fullfull:not(.admin-body) .filter-bar {
        position: fixed !important;
        top: var(--comics-masthead-h, 58px) !important;
        left: 0 !important;
        right: 0 !important;
        z-index: 420 !important;
        background: rgba(17, 15, 13, 0.97) !important;
        box-shadow: 0 14px 36px rgba(0, 0, 0, 0.65);
        transform: translateY(-220%);
        opacity: 0;
        pointer-events: none;
        transition: transform 0.24s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.18s ease;
      }

      body.comics-fullfull:not(.admin-body) .mobile-bottom-nav {
        background: rgba(13, 12, 11, 0.97) !important;
        transform: translateY(120%);
        opacity: 0;
        pointer-events: none;
        transition: transform 0.22s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.18s ease;
      }

      body.comics-fullfull.comics-chrome-revealed:not(.admin-body) .masthead,
      body.comics-fullfull.comics-chrome-revealed:not(.admin-body) .filter-bar,
      body.comics-fullfull.comics-chrome-revealed:not(.admin-body) .mobile-bottom-nav {
        transform: translateY(0) !important;
        opacity: 1 !important;
        pointer-events: auto !important;
      }

      /* Translucent scrim behind revealed library menu for clear tap-outside dismissal */
      #comicsChromeScrim {
        position: fixed;
        inset: 0;
        z-index: 412;
        background: rgba(0, 0, 0, 0.46);
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.2s ease;
      }
      body.comics-fullfull.comics-chrome-revealed:not(.admin-body):not(.reader-open) #comicsChromeScrim {
        opacity: 1;
        pointer-events: auto;
      }

      body.comics-fullfull:not(.admin-body) .main-stage {
        min-height: 100dvh !important;
        padding-top: 6px !important;
        padding-bottom: 12px !important;
      }

      /* ===== OLD-SCHOOL iPOD FULLSCREEN COVERFLOW (PORTRAIT & LANDSCAPE) ===== */
      body.comics-fullfull:not(.admin-body) .coverflow-section:not(.hidden) {
        position: fixed !important;
        inset: 0 !important;
        width: 100vw !important;
        height: 100dvh !important;
        min-height: 100dvh !important;
        padding: 0 !important;
        margin: 0 !important;
        z-index: 50 !important;
        background: radial-gradient(ellipse at 50% 42%, #151311 0%, #050505 56%, #000000 100%) !important;
        display: flex !important;
        flex-direction: column !important;
        justify-content: space-between !important;
        align-items: center !important;
        overflow: hidden !important;
      }

      body.comics-fullfull:not(.admin-body) .coverflow-section .coverflow-aura {
        top: 6% !important;
        width: 120vw !important;
        height: 68dvh !important;
        opacity: 0.9 !important;
      }

      body.comics-fullfull:not(.admin-body) .coverflow-section .cf-context-bar {
        position: fixed !important;
        top: calc(var(--comics-chrome-bottom, 114px) + 10px) !important;
        left: 50% !important;
        transform: translateX(-50%) translateY(-18px) !important;
        z-index: 418 !important;
        opacity: 0 !important;
        pointer-events: none !important;
        transition: opacity 0.2s ease, transform 0.22s cubic-bezier(0.22, 1, 0.36, 1) !important;
      }

      body.comics-fullfull.comics-chrome-revealed:not(.admin-body) .coverflow-section .cf-context-bar {
        opacity: 1 !important;
        pointer-events: auto !important;
        transform: translateX(-50%) translateY(0) !important;
      }

      /* Minimal ghost return pill inside CoverFlow Fullscreen (hidden in reader & when menu open) */
      #comicsCfGhostBack {
        position: fixed;
        top: 12px;
        left: 14px;
        z-index: 405;
        display: none;
        align-items: center;
        gap: 5px;
        padding: 6px 12px 6px 9px;
        border-radius: 999px;
        border: 1px solid rgba(255, 255, 255, 0.14);
        background: rgba(12, 11, 10, 0.55);
        color: rgba(244, 239, 233, 0.78);
        font-size: 12px;
        font-weight: 600;
        opacity: 0.42;
        cursor: pointer;
        transition: opacity 0.18s ease, background 0.18s ease;
        -webkit-tap-highlight-color: transparent;
      }
      #comicsCfGhostBack:active {
        opacity: 1;
        background: rgba(24, 21, 18, 0.92);
      }
      body.comics-fullfull.comics-in-coverflow:not(.admin-body):not(.reader-open):not(.comics-chrome-revealed) #comicsCfGhostBack {
        display: inline-flex;
      }

      body.comics-fullfull:not(.admin-body) .coverflow-section .coverflow-viewport {
        width: 100vw !important;
        max-width: none !important;
        flex: 1 1 auto !important;
        height: auto !important;
        min-height: 0 !important;
        perspective: 1650px !important;
        perspective-origin: 50% 48% !important;
        margin: 0 !important;
      }

      body.comics-fullfull:not(.admin-body) .coverflow-section .coverflow-plinth {
        left: 4% !important;
        right: 4% !important;
        bottom: 6px !important;
        opacity: 0.55 !important;
      }

      /* Portrait (vertical) giant glossy iPod hero cover */
      body.comics-fullfull:not(.admin-body) .coverflow-section .cf-item {
        --ipod-card-w: clamp(210px, min(54vw, 37dvh), 350px);
        width: var(--ipod-card-w) !important;
        margin-left: calc(var(--ipod-card-w) / -2) !important;
        margin-top: calc(var(--ipod-card-w) * -0.86) !important;
      }

      /* Landscape (horizontal) classic panoramic iPod Touch CoverFlow */
      @media (orientation: landscape) {
        body.comics-fullfull:not(.admin-body) .coverflow-section .cf-item {
          --ipod-card-w: clamp(195px, min(28vw, 44dvh), 340px);
          width: var(--ipod-card-w) !important;
          margin-left: calc(var(--ipod-card-w) / -2) !important;
          margin-top: calc(var(--ipod-card-w) * -0.88) !important;
        }
      }

      body.comics-fullfull:not(.admin-body) .coverflow-section .cf-reflection {
        top: calc(100% + 5px) !important;
        height: 42% !important;
        opacity: 0.34 !important;
      }

      body.comics-fullfull:not(.admin-body) .coverflow-section .cf-badge,
      body.comics-fullfull:not(.admin-body) .coverflow-section .cf-read-pill {
        display: none !important;
      }

      body.comics-fullfull:not(.admin-body) .coverflow-section .colophon-card {
        order: 2 !important;
        width: min(700px, 94vw) !important;
        background: transparent !important;
        border: 0 !important;
        box-shadow: none !important;
        backdrop-filter: none !important;
        -webkit-backdrop-filter: none !important;
        padding: 0 20px 6px !important;
        flex-direction: column !important;
        align-items: center !important;
        text-align: center !important;
        gap: 6px !important;
        flex-shrink: 0 !important;
      }

      body.comics-fullfull:not(.admin-body) .coverflow-section .colophon-info {
        width: 100% !important;
        display: flex !important;
        flex-direction: column !important;
        align-items: center !important;
      }

      body.comics-fullfull:not(.admin-body) .coverflow-section .colophon-eyebrow,
      body.comics-fullfull:not(.admin-body) .coverflow-section .colophon-summary {
        display: none !important;
      }

      body.comics-fullfull:not(.admin-body) .coverflow-section .colophon-title {
        font-size: clamp(18px, 2.4vw, 24px) !important;
        font-weight: 700 !important;
        color: #ffffff !important;
        letter-spacing: -0.01em !important;
        text-shadow: 0 2px 14px rgba(0, 0, 0, 0.85) !important;
        white-space: nowrap !important;
        overflow: hidden !important;
        text-overflow: ellipsis !important;
        max-width: 90vw !important;
      }

      body.comics-fullfull:not(.admin-body) .coverflow-section .colophon-meta {
        margin-top: 2px !important;
        font-size: 13px !important;
        color: rgba(244, 239, 233, 0.64) !important;
      }

      body.comics-fullfull:not(.admin-body) .coverflow-section .colophon-progress {
        width: min(260px, 68vw) !important;
        margin-top: 4px !important;
      }

      body.comics-fullfull:not(.admin-body) .coverflow-section .colophon-actions {
        display: none !important;
        margin-top: 4px !important;
        flex-direction: row !important;
        flex-wrap: wrap !important;
        justify-content: center !important;
        gap: 8px !important;
        position: relative;
        z-index: 418;
      }

      body.comics-fullfull.comics-chrome-revealed:not(.admin-body) .coverflow-section .colophon-actions {
        display: flex !important;
      }

      body.comics-fullfull:not(.admin-body) .coverflow-section .coverflow-controls {
        order: 3 !important;
        width: min(500px, 84vw) !important;
        margin: 2px 0 18px !important;
        gap: 10px !important;
        flex-shrink: 0 !important;
      }

      body.comics-fullfull:not(.admin-body) .coverflow-section .cf-nav-btn {
        width: 32px !important;
        height: 32px !important;
        background: rgba(255, 255, 255, 0.06) !important;
        border-color: rgba(255, 255, 255, 0.14) !important;
      }

      body.comics-fullfull:not(.admin-body) .coverflow-section .cf-scrubber {
        height: 3.5px !important;
        background: rgba(255, 255, 255, 0.2) !important;
      }

      @media (orientation: landscape) and (max-height: 620px) {
        body.comics-fullfull:not(.admin-body) .coverflow-section .coverflow-controls {
          margin: 0 0 10px !important;
        }
        body.comics-fullfull:not(.admin-body) .coverflow-section .colophon-title {
          font-size: 17px !important;
        }
      }

      /* Generous 116x30 hit target for top pull pill (visually ultra-subtle 36x3.5px) */
      #comicsTopPullHandle {
        position: fixed;
        top: 0;
        left: 50%;
        transform: translateX(-50%);
        width: 116px;
        height: 30px;
        z-index: 410;
        display: none;
        align-items: flex-start;
        justify-content: center;
        padding-top: 7px;
        background: transparent;
        border: 0;
        cursor: pointer;
        -webkit-tap-highlight-color: transparent;
      }
      #comicsTopPullHandle::after {
        content: "";
        width: 36px;
        height: 3.5px;
        border-radius: 999px;
        background: rgba(244, 239, 233, 0.28);
        box-shadow: 0 1px 6px rgba(0, 0, 0, 0.55);
      }
      body.comics-fullfull:not(.admin-body):not(.reader-open):not(.comics-chrome-revealed) #comicsTopPullHandle {
        display: flex;
      }

      /* Floating gesture / brightness pills */
      #comicsGestureToast,
      #comicsBrightnessPill {
        position: fixed;
        left: 50%;
        z-index: 999;
        padding: 8px 16px;
        border-radius: 999px;
        background: rgba(16, 14, 12, 0.94);
        border: 1px solid rgba(212, 162, 89, 0.42);
        color: #f4efe9;
        font-size: 12.5px;
        font-weight: 600;
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.65);
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.22s ease, transform 0.22s ease;
        white-space: nowrap;
        max-width: 92vw;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #comicsGestureToast {
        top: 18px;
        transform: translateX(-50%) translateY(-14px);
      }
      #comicsGestureToast.visible {
        opacity: 1;
        transform: translateX(-50%) translateY(0);
      }
      #comicsBrightnessPill {
        top: 50%;
        transform: translate(-50%, -50%) scale(0.92);
        font-family: monospace;
        font-size: 14px;
        padding: 10px 18px;
      }
      #comicsBrightnessPill.visible {
        opacity: 1;
        transform: translate(-50%, -50%) scale(1);
      }

      /* ===== ANDROID FULL-FULL READER (100% EDGE-TO-EDGE, ZERO PADDING/BORDERS) ===== */
      body.comics-fullfull .reader-overlay {
        width: 100vw !important;
        height: 100dvh !important;
      }

      body.comics-fullfull .reader-overlay .reader-bar {
        background: rgba(13, 12, 11, 0.95) !important;
      }

      body.comics-fullfull .reader-overlay.hud-hidden .reader-canvas,
      body.comics-fullfull .reader-overlay.hud-hidden .reader-canvas.mode-scroll,
      body.comics-fullfull .reader-overlay.hud-hidden .reader-canvas.allow-scroll-y {
        padding: 0 !important;
      }

      body.comics-fullfull .reader-overlay.hud-hidden .book-stage.fit-height img,
      body.comics-fullfull .reader-overlay.hud-hidden .slide-stage.fit-height img,
      body.comics-fullfull .reader-overlay.hud-hidden .spread-stage.fit-height img {
        max-height: 100dvh !important;
        max-width: 100vw !important;
        border-radius: 0 !important;
      }

      body.comics-fullfull .reader-overlay.hud-hidden .spread-stage.fit-height.is-double img {
        max-width: 50vw !important;
        max-height: 100dvh !important;
      }

      body.comics-fullfull .reader-overlay.hud-hidden .book-stage.fit-width img,
      body.comics-fullfull .reader-overlay.hud-hidden .slide-stage.fit-width img,
      body.comics-fullfull .reader-overlay.hud-hidden .spread-stage.fit-width img {
        width: 100vw !important;
        max-width: 100vw !important;
        border-radius: 0 !important;
      }

      body.comics-fullfull .reader-overlay.hud-hidden .spread-stage.fit-width.is-double img {
        width: 50vw !important;
        max-width: 50vw !important;
      }

      body.comics-fullfull .reader-overlay.hud-hidden .scroll-strip {
        max-width: 100vw !important;
        gap: 2px !important;
      }

      body.comics-fullfull .reader-overlay.hud-hidden .scroll-strip.fit-height .scroll-page-sheet img {
        max-height: 100dvh !important;
        max-width: 100vw !important;
        border-radius: 0 !important;
      }

      body.comics-fullfull .reader-overlay.hud-hidden .scroll-strip.fit-width .scroll-page-sheet img {
        width: 100vw !important;
        max-width: 100vw !important;
        max-height: none !important;
        border-radius: 0 !important;
      }

      body.comics-fullfull .reader-overlay.hud-hidden .scroll-strip.fit-original .scroll-page-sheet img {
        max-width: 100vw !important;
        border-radius: 0 !important;
      }

      body.comics-fullfull .reader-overlay.hud-hidden .scroll-page-num {
        opacity: 0 !important;
      }

      body.comics-fullfull .reader-overlay.hud-hidden .book-sheet,
      body.comics-fullfull .reader-overlay.hud-hidden .sheet-face,
      body.comics-fullfull .reader-overlay.hud-hidden .slide-stage img,
      body.comics-fullfull .reader-overlay.hud-hidden .scroll-page-sheet img {
        border-radius: 0 !important;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function isReaderCurrentlyOpen() {
    const readerOverlay = document.getElementById('readerOverlay');
    return Boolean(
      (document.body && document.body.classList.contains('reader-open')) ||
        (readerOverlay && !readerOverlay.classList.contains('hidden')),
    );
  }

  function isCoverFlowCurrentlyOpen() {
    const cf = document.getElementById('coverflowView');
    return Boolean(cf && !cf.classList.contains('hidden'));
  }

  function isReaderZoomed() {
    const lbl = document.getElementById('readerZoomLabel')?.textContent || '100%';
    const num = parseInt(lbl, 10);
    return Number.isFinite(num) && num > 102;
  }

  function updateMastheadHeightVar() {
    const masthead = document.querySelector('.masthead');
    const filterBar = document.querySelector('.filter-bar');
    let mh = 58;
    if (masthead) {
      const h = masthead.getBoundingClientRect().height;
      if (h > 20) {
        mh = Math.round(h);
        document.documentElement.style.setProperty('--comics-masthead-h', `${mh}px`);
      }
    }
    const fh = filterBar ? Math.round(filterBar.getBoundingClientRect().height) : 0;
    document.documentElement.style.setProperty('--comics-chrome-bottom', `${mh + fh}px`);
  }

  function setChromeRevealed(revealed) {
    if (!document.body || document.body.classList.contains('admin-body')) return;
    if (revealed) updateMastheadHeightVar();
    document.body.classList.toggle('comics-chrome-revealed', Boolean(revealed));
  }

  function toggleMenuForCurrentContext() {
    if (isReaderCurrentlyOpen()) {
      const readerOverlay = document.getElementById('readerOverlay');
      if (readerOverlay) {
        readerOverlay.classList.toggle('hud-hidden');
        try {
          nativeBridge.haptic(8);
        } catch {}
      }
    } else if (fullFullEnabled && !document.body.classList.contains('admin-body')) {
      const next = !document.body.classList.contains('comics-chrome-revealed');
      setChromeRevealed(next);
      try {
        nativeBridge.haptic(8);
      } catch {}
    }
  }

  function showGestureToast(message, durationMs = 3800) {
    if (!document.body) return;
    let el = document.getElementById('comicsGestureToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'comicsGestureToast';
      document.body.appendChild(el);
    }
    el.textContent = message;
    el.classList.add('visible');
    clearTimeout(el._hideTimer);
    el._hideTimer = setTimeout(() => {
      el.classList.remove('visible');
    }, durationMs);
  }

  function showBrightnessPill(pct) {
    if (!document.body) return;
    let el = document.getElementById('comicsBrightnessPill');
    if (!el) {
      el = document.createElement('div');
      el.id = 'comicsBrightnessPill';
      document.body.appendChild(el);
    }
    el.textContent = `☀ ${Math.round(pct)}%`;
    el.classList.add('visible');
    clearTimeout(el._hideTimer);
    el._hideTimer = setTimeout(() => {
      el.classList.remove('visible');
    }, 900);
  }

  // Auto-spread helper: cycles #readerModeBtn cleanly until desired label ('Pliego' or saved portrait mode)
  let savedPortraitModeLabel = null;
  function cycleReaderModeTo(targetLabel) {
    const modeBtn = document.getElementById('readerModeBtn');
    if (!modeBtn || !targetLabel) return;
    const norm = (s) => String(s || '').trim().toLowerCase();
    for (let i = 0; i < 4; i++) {
      if (norm(modeBtn.textContent) === norm(targetLabel)) return;
      modeBtn.click();
    }
  }

  function applyAutoSpreadForOrientation(isLandscape) {
    if (!autoSpreadLandscape || !isReaderCurrentlyOpen()) return;
    const modeBtn = document.getElementById('readerModeBtn');
    if (!modeBtn) return;
    const currentLabel = (modeBtn.textContent || '').trim();
    if (isLandscape) {
      if (currentLabel.toLowerCase() !== 'pliego') {
        savedPortraitModeLabel = currentLabel || 'Hoja 3D';
        cycleReaderModeTo('Pliego');
      }
    } else if (savedPortraitModeLabel && currentLabel.toLowerCase() === 'pliego') {
      const target = savedPortraitModeLabel;
      savedPortraitModeLabel = null;
      cycleReaderModeTo(target);
    }
  }

  window.__comicsSetFullFull = function (enabled) {
    fullFullEnabled = Boolean(enabled);
    if (!document.body) return;
    document.body.classList.toggle('comics-fullfull', fullFullEnabled);
    if (!fullFullEnabled) {
      document.body.classList.remove('comics-chrome-revealed');
    } else {
      setChromeRevealed(false);
      updateMastheadHeightVar();
      if (isReaderCurrentlyOpen()) {
        document.getElementById('readerOverlay')?.classList.add('hud-hidden');
      }
    }
  };

  window.__comicsSetBrightnessGesture = function (enabled) {
    brightnessGestureEnabled = Boolean(enabled);
  };

  window.__comicsSetAutoSpread = function (enabled) {
    autoSpreadLandscape = Boolean(enabled);
    if (autoSpreadLandscape && isReaderCurrentlyOpen()) {
      const isLandscape = (window.innerWidth || 0) > (window.innerHeight || 0);
      applyAutoSpreadForOrientation(isLandscape);
    }
  };

  window.__comicsOnOrientationChanged = function (isLandscape) {
    if (document.documentElement) {
      document.documentElement.dataset.tabletOrientation = isLandscape ? 'landscape' : 'portrait';
    }
    updateMastheadHeightVar();
    applyAutoSpreadForOrientation(Boolean(isLandscape));
    try {
      window.dispatchEvent(new Event('resize'));
    } catch {}
    setTimeout(() => {
      updateMastheadHeightVar();
      try {
        window.dispatchEvent(new Event('resize'));
      } catch {}
    }, 140);
  };

  // 6. Smart Android Back button handler (now handles CoverFlow -> Library cleanly!)
  window.__comicsHandleBack = function () {
    const readerOverlay = document.getElementById('readerOverlay');
    if (readerOverlay && !readerOverlay.classList.contains('hidden')) {
      const moreMenu = document.getElementById('readerMoreMenu');
      if (moreMenu && !moreMenu.classList.contains('hidden')) {
        moreMenu.classList.add('hidden');
        return true;
      }
      const endCard = document.getElementById('readerEndCard');
      if (endCard && !endCard.classList.contains('hidden')) {
        endCard.classList.add('hidden');
        return true;
      }
      const closeBtn = document.getElementById('readerCloseBtn');
      if (closeBtn) {
        closeBtn.click();
        return true;
      }
    }

    for (const modalId of ['detailModal', 'uploadModal']) {
      const modal = document.getElementById(modalId);
      if (modal && !modal.classList.contains('hidden')) {
        const closeBtn = modal.querySelector('.modal-close');
        if (closeBtn) {
          closeBtn.click();
          return true;
        }
      }
    }

    if (fullFullEnabled && document.body && document.body.classList.contains('comics-chrome-revealed')) {
      setChromeRevealed(false);
      return true;
    }

    // CoverFlow Fullscreen -> cleanly return to Biblioteca!
    if (isCoverFlowCurrentlyOpen()) {
      const cfBack = document.getElementById('cfBackToLibBtn');
      if (cfBack) {
        cfBack.click();
        return true;
      }
    }

    const colBack = document.getElementById('collectionBackBtn');
    if (colBack && colBack.offsetParent !== null) {
      colBack.click();
      return true;
    }

    return false;
  };

  // 7. Hardware volume-key page turning inside the reader (+ auto-hide reader HUD)
  window.__comicsVolumeTurn = function (dir) {
    const readerOverlay = document.getElementById('readerOverlay');
    if (!readerOverlay || readerOverlay.classList.contains('hidden')) return false;

    if (fullFullEnabled && !readerOverlay.classList.contains('hud-hidden')) {
      readerOverlay.classList.add('hud-hidden');
    }

    const modeBtn = document.getElementById('readerModeBtn');
    const isScrollMode = modeBtn && modeBtn.textContent && modeBtn.textContent.toLowerCase().includes('scroll');

    if (isScrollMode) {
      const canvas = document.getElementById('readerCanvas');
      if (canvas) {
        const step = Math.round((canvas.clientHeight || window.innerHeight) * 0.78);
        canvas.scrollBy({ top: dir > 0 ? step : -step, behavior: 'smooth' });
        return true;
      }
    }

    const targetBtn = document.getElementById(dir > 0 ? 'readerNextBtn' : 'readerPrevBtn');
    if (targetBtn) {
      targetBtn.click();
      return true;
    }
    return false;
  };

  // 8. Zero-conflict Tablet Gesture Controller:
  //    - Safe top-zone swipe down (y in [28, 128]) -> reveal menu (avoids Android notification shade!)
  //    - No bottom-edge conflict (leaves LineageOS Home/Recents swipe untouched!)
  //    - Strict 2-finger tap (maxDrift < 12px, < 220ms, disabled when zoomed) -> toggle menu
  //    - Left-edge vertical drag inside reader (x <= 12% width) -> live screen brightness!
  function bindFullFullGestures() {
    let edgeSwipe = null;
    let twoFingerTap = null;
    let brightnessDrag = null;
    let currentBrightness = 0.65;
    try {
      const initB = Number(nativeBridge.getReaderBrightness?.());
      if (Number.isFinite(initB) && initB > 0) currentBrightness = initB;
    } catch {}

    window.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches.length === 2) {
          edgeSwipe = null;
          brightnessDrag = null;
          if (!fullFullEnabled || (isReaderCurrentlyOpen() && isReaderZoomed())) {
            twoFingerTap = null;
            return;
          }
          twoFingerTap = {
            t: Date.now(),
            x0: e.touches[0].clientX,
            y0: e.touches[0].clientY,
            x1: e.touches[1].clientX,
            y1: e.touches[1].clientY,
            moved: false,
          };
          return;
        }

        if (e.touches.length === 1) {
          twoFingerTap = null;
          const touch = e.touches[0];
          const vw = window.innerWidth || 800;
          const vh = window.innerHeight || 800;
          const y = touch.clientY;
          const x = touch.clientX;
          const readerOpen = isReaderCurrentlyOpen();
          const menuVisible = readerOpen
            ? !document.getElementById('readerOverlay')?.classList.contains('hud-hidden')
            : document.body.classList.contains('comics-chrome-revealed');

          // Left-edge brightness drag inside reader (only when not zoomed and HUD hidden)
          if (readerOpen && brightnessGestureEnabled && !isReaderZoomed() && x <= Math.max(54, vw * 0.12) && y > 60 && y < vh - 60) {
            brightnessDrag = {
              startX: x,
              startY: y,
              startVal: currentBrightness,
              active: false,
            };
          } else {
            brightnessDrag = null;
          }

          if (!fullFullEnabled) {
            edgeSwipe = null;
            return;
          }

          // Safe top pull zone below Android system bezel (28..128px)
          let zone = null;
          if (!menuVisible && y >= 28 && y <= 128) zone = 'top-pull';
          else if (menuVisible && !readerOpen && y <= 160) zone = 'top-dismiss';

          edgeSwipe = zone ? { zone, startX: x, startY: y, handled: false } : null;
        } else {
          edgeSwipe = null;
          twoFingerTap = null;
          brightnessDrag = null;
        }
      },
      { passive: true, capture: true },
    );

    window.addEventListener(
      'touchmove',
      (e) => {
        if (twoFingerTap && e.touches.length === 2) {
          const d0 = Math.hypot(e.touches[0].clientX - twoFingerTap.x0, e.touches[0].clientY - twoFingerTap.y0);
          const d1 = Math.hypot(e.touches[1].clientX - twoFingerTap.x1, e.touches[1].clientY - twoFingerTap.y1);
          if (d0 > 12 || d1 > 12) twoFingerTap.moved = true;
          return;
        }

        if (e.touches.length !== 1) return;
        const touch = e.touches[0];

        // Reader left-edge brightness gesture
        if (brightnessDrag && isReaderCurrentlyOpen()) {
          const dx = touch.clientX - brightnessDrag.startX;
          const dy = touch.clientY - brightnessDrag.startY;
          if (!brightnessDrag.active) {
            if (Math.abs(dy) > 18 && Math.abs(dy) > Math.abs(dx) * 1.6) {
              brightnessDrag.active = true;
              edgeSwipe = null;
            } else if (Math.abs(dx) > 16) {
              brightnessDrag = null;
            }
          }
          if (brightnessDrag && brightnessDrag.active) {
            const vh = Math.max(300, window.innerHeight || 800);
            const delta = -dy / (vh * 0.55);
            currentBrightness = Math.max(0.05, Math.min(1.0, brightnessDrag.startVal + delta));
            try {
              nativeBridge.setReaderBrightness?.(currentBrightness);
            } catch {}
            showBrightnessPill(currentBrightness * 100);
            return;
          }
        }

        if (!edgeSwipe || edgeSwipe.handled) return;
        const dx = touch.clientX - edgeSwipe.startX;
        const dy = touch.clientY - edgeSwipe.startY;
        if (Math.abs(dy) < 42 || Math.abs(dy) < Math.abs(dx) * 1.45) return;

        const readerOpen = isReaderCurrentlyOpen();

        if (edgeSwipe.zone === 'top-pull' && dy > 0) {
          edgeSwipe.handled = true;
          if (readerOpen) {
            document.getElementById('readerOverlay')?.classList.remove('hud-hidden');
          } else {
            setChromeRevealed(true);
          }
          try {
            nativeBridge.haptic(8);
          } catch {}
        } else if (edgeSwipe.zone === 'top-dismiss' && dy < 0) {
          edgeSwipe.handled = true;
          setChromeRevealed(false);
          try {
            nativeBridge.haptic(6);
          } catch {}
        }
      },
      { passive: true, capture: true },
    );

    window.addEventListener(
      'touchend',
      (e) => {
        if (twoFingerTap && e.touches.length === 0) {
          const elapsed = Date.now() - twoFingerTap.t;
          if (!twoFingerTap.moved && elapsed <= 220) {
            toggleMenuForCurrentContext();
          }
          twoFingerTap = null;
        }
        if (e.touches.length === 0) {
          edgeSwipe = null;
          brightnessDrag = null;
        }
      },
      { passive: true, capture: true },
    );

    // Click handling for chrome auto-dismiss + auto-hide reader HUD on page turn
    document.addEventListener(
      'click',
      (e) => {
        const target = e.target;
        if (!target || typeof target.closest !== 'function') return;

        if (fullFullEnabled && isReaderCurrentlyOpen()) {
          if (target.closest('#readerPrevBtn') || target.closest('#readerNextBtn')) {
            document.getElementById('readerOverlay')?.classList.add('hud-hidden');
          }
          return;
        }

        if (!fullFullEnabled || !document.body.classList.contains('comics-chrome-revealed')) return;

        if (target.closest('.view-btn') || target.closest('.mobile-nav-btn')) {
          setTimeout(() => setChromeRevealed(false), 160);
          return;
        }

        if (target.id === 'comicsChromeScrim') {
          setChromeRevealed(false);
          return;
        }

        const insideChrome =
          target.closest('.masthead') ||
          target.closest('.filter-bar') ||
          target.closest('.mobile-bottom-nav') ||
          target.closest('.cf-context-bar') ||
          target.closest('.colophon-actions') ||
          target.closest('#comicsTopPullHandle');

        if (!insideChrome) {
          const activeTag = document.activeElement?.tagName;
          if (activeTag !== 'INPUT' && activeTag !== 'SELECT' && activeTag !== 'TEXTAREA') {
            setChromeRevealed(false);
          }
        }
      },
      true,
    );
  }

  // 9. DOM enhancements once loaded
  function onDomReady() {
    injectFullFullStyles();
    if (document.body) {
      document.body.classList.toggle('comics-fullfull', fullFullEnabled);
    }
    updateMastheadHeightVar();
    window.addEventListener('resize', updateMastheadHeightVar, { passive: true });

    // Signal native Splash Screen that the DOM shell is ready for fast dismiss
    try {
      nativeBridge.onAppReady?.();
    } catch {}

    if (document.body && !document.body.classList.contains('admin-body')) {
      if (!document.getElementById('comicsChromeScrim')) {
        const scrim = document.createElement('div');
        scrim.id = 'comicsChromeScrim';
        document.body.appendChild(scrim);
      }

      if (!document.getElementById('comicsTopPullHandle')) {
        const handle = document.createElement('button');
        handle.id = 'comicsTopPullHandle';
        handle.type = 'button';
        handle.setAttribute('aria-label', 'Mostrar menú');
        handle.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          setChromeRevealed(true);
        });
        document.body.appendChild(handle);
      }

      if (!document.getElementById('comicsCfGhostBack')) {
        const ghostBack = document.createElement('button');
        ghostBack.id = 'comicsCfGhostBack';
        ghostBack.type = 'button';
        ghostBack.innerHTML =
          '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>' +
          '<span>Biblioteca</span>';
        ghostBack.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          document.getElementById('cfBackToLibBtn')?.click();
        });
        document.body.appendChild(ghostBack);
      }
    }

    let lastReaderOpen = null;
    function syncUiStates() {
      const isOpen = isReaderCurrentlyOpen();
      const inCf = isCoverFlowCurrentlyOpen();
      if (document.body) {
        document.body.classList.toggle('comics-in-coverflow', inCf);
      }

      if (isOpen !== lastReaderOpen) {
        lastReaderOpen = isOpen;
        if (isOpen && fullFullEnabled) {
          setChromeRevealed(false);
          const readerOverlay = document.getElementById('readerOverlay');
          if (readerOverlay) {
            requestAnimationFrame(() => readerOverlay.classList.add('hud-hidden'));
          }
        }
        if (isOpen && autoSpreadLandscape) {
          const isLandscape = (window.innerWidth || 0) > (window.innerHeight || 0);
          requestAnimationFrame(() => applyAutoSpreadForOrientation(isLandscape));
        }
        if (!isOpen) {
          savedPortraitModeLabel = null;
        }
        try {
          nativeBridge.onReaderStateChanged(Boolean(isOpen));
        } catch {}
      }
    }

    syncUiStates();
    const observer = new MutationObserver(syncUiStates);
    if (document.body) {
      observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    }
    const readerOverlay = document.getElementById('readerOverlay');
    if (readerOverlay) {
      observer.observe(readerOverlay, { attributes: true, attributeFilter: ['class'] });
    }
    const coverflowView = document.getElementById('coverflowView');
    if (coverflowView) {
      observer.observe(coverflowView, { attributes: true, attributeFilter: ['class'] });
    }

    // Hide browser PWA install button inside the native Android APK
    const installBtn = document.getElementById('installAppBtn');
    if (installBtn) {
      installBtn.style.display = 'none';
    }

    // Inject Android Settings button + Hide Menu button into masthead actions
    const actions = document.querySelector('.masthead-actions');
    if (actions && !document.getElementById('comicsAndroidSettingsBtn')) {
      const btn = document.createElement('button');
      btn.id = 'comicsAndroidSettingsBtn';
      btn.className = 'icon-btn';
      btn.type = 'button';
      btn.title = 'Ajustes Android y servidor';
      btn.setAttribute('aria-label', 'Ajustes Android y servidor');
      btn.innerHTML =
        '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '<rect x="4" y="2" width="16" height="20" rx="2" ry="2"/>' +
        '<line x1="12" y1="18" x2="12.01" y2="18"/>' +
        '</svg>';
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        nativeBridge.openSettings();
      });
      actions.appendChild(btn);

      if (!document.body.classList.contains('admin-body')) {
        const hideBtn = document.createElement('button');
        hideBtn.id = 'comicsHideMenuBtn';
        hideBtn.className = 'icon-btn';
        hideBtn.type = 'button';
        hideBtn.title = 'Ocultar menú (Full-Full)';
        hideBtn.setAttribute('aria-label', 'Ocultar menú');
        hideBtn.innerHTML =
          '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' +
          '<polyline points="18 15 12 9 6 15"/>' +
          '</svg>';
        hideBtn.addEventListener('click', (e) => {
          e.preventDefault();
          setChromeRevealed(false);
        });
        actions.appendChild(hideBtn);
      }
    }

    bindFullFullGestures();
    attachLegacyCurlUpgrader();

    // One-time gesture onboarding toast on first launch
    if (fullFullEnabled && !document.body.classList.contains('admin-body')) {
      try {
        if (!localStorage.getItem('comics_android_ff_hint_v2')) {
          localStorage.setItem('comics_android_ff_hint_v2', '1');
          setTimeout(() => {
            showGestureToast('Deslizá hacia abajo o tocá la barra superior para ver el menú', 4200);
          }, 600);
        }
      } catch {}
    }
  }

  // 10. High-FPS Pre-Rasterized Cylindrical 3D Paper Curl fallback for unmodified servers
  function attachLegacyCurlUpgrader() {
    let lastGrabY = 0.72;
    let rafId = null;

    document.addEventListener(
      'pointerdown',
      (e) => {
        const book = document.querySelector('#readerStage .book-stage');
        if (!book) return;
        const r = book.getBoundingClientRect();
        if (r.height > 10) {
          lastGrabY = Math.max(0.14, Math.min(0.86, (e.clientY - r.top) / r.height));
        }
      },
      { passive: true, capture: true },
    );

    document.addEventListener(
      'pointermove',
      (e) => {
        if (e.buttons === 0 && e.pointerType === 'mouse') return;
        const book = document.querySelector('#readerStage .book-stage');
        if (!book) return;
        const top = book.querySelector('.sheet-top');
        if (!top || !top.classList.contains('is-turning')) return;
        const r = book.getBoundingClientRect();
        if (r.height > 10) {
          lastGrabY = Math.max(0.14, Math.min(0.86, (e.clientY - r.top) / r.height));
        }
      },
      { passive: true, capture: true },
    );

    function drawContained(ctx, img, w, h) {
      if (!img || !img.complete || !img.naturalWidth || !img.naturalHeight) return;
      const ir = img.naturalWidth / img.naturalHeight;
      const br = w / h;
      let dw = w;
      let dh = h;
      let dx = 0;
      let dy = 0;
      if (Math.abs(ir - br) > 0.015) {
        if (ir > br) {
          dh = w / ir;
          dy = (h - dh) * 0.5;
        } else {
          dw = h * ir;
          dx = (w - dw) * 0.5;
        }
      }
      ctx.drawImage(img, dx, dy, dw, dh);
    }

    function ensureBuffers(canvas, frontImg, underImg, w, h, dpr, rtl) {
      let cache = canvas._curlCache;
      if (!cache) {
        cache = {
          front: document.createElement('canvas'),
          under: document.createElement('canvas'),
          back: document.createElement('canvas'),
          frontKey: '',
          underKey: '',
          w: 0,
          h: 0,
          rtl: false,
        };
        canvas._curlCache = cache;
      }

      const scale = Math.min(dpr, 1280 / Math.max(w, h, 1));
      const bw = Math.max(1, Math.round(w * scale));
      const bh = Math.max(1, Math.round(h * scale));
      const fKey = frontImg && frontImg.complete && frontImg.naturalWidth ? `${frontImg.src}|${frontImg.naturalWidth}` : '';
      const uKey = underImg && underImg.complete && underImg.naturalWidth ? `${underImg.src}|${underImg.naturalWidth}` : '';
      const changed = cache.w !== bw || cache.h !== bh || cache.rtl !== Boolean(rtl);

      const bake = (buf, img, fill, alpha) => {
        buf.width = bw;
        buf.height = bh;
        const bctx = buf.getContext('2d', { alpha: false });
        if (!bctx) return;
        bctx.fillStyle = fill;
        bctx.fillRect(0, 0, bw, bh);
        if (img && img.complete && img.naturalWidth) {
          bctx.save();
          if (rtl) {
            bctx.translate(bw, 0);
            bctx.scale(-1, 1);
          }
          if (alpha < 1) bctx.globalAlpha = alpha;
          drawContained(bctx, img, bw, bh);
          bctx.restore();
        }
      };

      if (changed || cache.frontKey !== fKey) {
        bake(cache.front, frontImg, '#141210', 1);
        bake(cache.back, frontImg, '#e2dacb', 0.22);
        cache.frontKey = fKey;
      }
      if (changed || cache.underKey !== uKey) {
        bake(cache.under, underImg, '#0c0b0a', 1);
        cache.underKey = uKey;
      }
      cache.w = bw;
      cache.h = bh;
      cache.rtl = Boolean(rtl);
      return cache;
    }

    function renderCurl(canvas, frontImg, underImg, progress, grabY, rtl) {
      const ctx = canvas.getContext('2d', { alpha: false });
      if (!ctx) return;
      const rect = canvas.getBoundingClientRect();
      const w = rect.width;
      const h = rect.height;
      if (w < 8 || h < 8) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      const bw = Math.max(1, Math.round(w * dpr));
      const bh = Math.max(1, Math.round(h * dpr));
      if (canvas.width !== bw || canvas.height !== bh) {
        canvas.width = bw;
        canvas.height = bh;
      }

      const buffers = ensureBuffers(canvas, frontImg, underImg, w, h, dpr, rtl);
      const p = Math.max(0, Math.min(1, progress));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      ctx.save();
      if (rtl) {
        ctx.translate(w, 0);
        ctx.scale(-1, 1);
      }

      ctx.drawImage(buffers.under, 0, 0, w, h);
      if (p >= 0.999) {
        ctx.restore();
        return;
      }
      if (p <= 0.001) {
        ctx.drawImage(buffers.front, 0, 0, w, h);
        ctx.restore();
        return;
      }

      const cx = w * 0.5;
      const cy = h * 0.5;
      const liftEnv = Math.sin(p * Math.PI);
      const tilt = (grabY - 0.5) * 0.46 * Math.sin(Math.min(1, p * 1.1) * Math.PI * 0.85 + 0.12);
      const cosT = Math.cos(tilt);
      const sinT = Math.sin(tilt);
      const halfU = cx * Math.abs(cosT) + cy * Math.abs(sinT);
      const halfV = cx * Math.abs(sinT) + cy * Math.abs(cosT);
      const R = w * (0.085 + 0.085 * liftEnv);
      const foldU = halfU - p * (2 * halfU + Math.PI * R * 0.48);

      const clipPageRectInUV = () => {
        ctx.rotate(-tilt);
        ctx.translate(-cx, -cy);
        ctx.beginPath();
        ctx.rect(0, 0, w, h);
        ctx.clip();
      };

      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(tilt);

      const shadowReach = R * (1.7 + 1.1 * liftEnv);
      if (shadowReach > 2) {
        const shGrad = ctx.createLinearGradient(foldU, 0, foldU + shadowReach, 0);
        shGrad.addColorStop(0, `rgba(0,0,0,${(0.56 * (0.45 + 0.55 * liftEnv)).toFixed(3)})`);
        shGrad.addColorStop(0.35, `rgba(0,0,0,${(0.24 * liftEnv).toFixed(3)})`);
        shGrad.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = shGrad;
        ctx.fillRect(foldU, -halfV - 20, shadowReach, halfV * 2 + 40);
      }

      if (foldU > -halfU) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(-halfU - 20, -halfV - 20, foldU - (-halfU - 20) + 0.6, halfV * 2 + 40);
        ctx.clip();
        ctx.save();
        ctx.rotate(-tilt);
        ctx.translate(-cx, -cy);
        ctx.drawImage(buffers.front, 0, 0, w, h);
        ctx.restore();

        const creaseW = R * 0.48;
        const crGrad = ctx.createLinearGradient(foldU - creaseW, 0, foldU, 0);
        crGrad.addColorStop(0, 'rgba(0,0,0,0)');
        crGrad.addColorStop(1, `rgba(0,0,0,${(0.18 * (0.4 + 0.6 * liftEnv)).toFixed(3)})`);
        ctx.fillStyle = crGrad;
        ctx.fillRect(foldU - creaseW, -halfV - 20, creaseW + 1, halfV * 2 + 40);
        ctx.restore();
      }

      const halfPi = Math.PI * 0.5;
      const steps = 8;
      for (let i = 0; i < steps; i++) {
        const a0 = (i / steps) * halfPi;
        const a1 = ((i + 1) / steps) * halfPi;
        const u0 = foldU + R * a0;
        const u1 = foldU + R * a1;
        if (u0 > halfU || u1 < -halfU) continue;
        const x0 = foldU + R * Math.sin(a0);
        const x1 = foldU + R * Math.sin(a1);
        const du = u1 - u0;
        const dx = x1 - x0;
        if (dx < 0.08 || du < 0.08) continue;

        ctx.save();
        ctx.beginPath();
        ctx.rect(x0 - 0.4, -halfV - 20, dx + 1.1, halfV * 2 + 40);
        ctx.clip();
        ctx.save();
        ctx.translate(x0, 0);
        ctx.scale(dx / du, 1);
        ctx.translate(-u0, 0);
        clipPageRectInUV();
        ctx.drawImage(buffers.front, 0, 0, w, h);
        const midA = (a0 + a1) * 0.5;
        const spec = Math.pow(Math.sin(midA * 1.12), 2.2) * 0.22;
        const shade = Math.pow(midA / halfPi, 3.0) * 0.24 + Math.pow(1 - midA / halfPi, 2.2) * 0.14;
        if (spec > 0.01) {
          ctx.fillStyle = `rgba(255,252,244,${spec.toFixed(3)})`;
          ctx.fillRect(0, 0, w, h);
        }
        if (shade > 0.01) {
          ctx.fillStyle = `rgba(0,0,0,${shade.toFixed(3)})`;
          ctx.fillRect(0, 0, w, h);
        }
        ctx.restore();
        ctx.restore();
      }

      const flapStart = foldU + Math.PI * R;
      if (flapStart < halfU) {
        const flapOuterEdgeX = 2 * foldU + Math.PI * R - halfU;
        const flapShadowW = R * (0.95 + 0.55 * liftEnv);
        if (flapShadowW > 2) {
          const fsh = ctx.createLinearGradient(flapOuterEdgeX - flapShadowW, 0, flapOuterEdgeX + 2, 0);
          fsh.addColorStop(0, 'rgba(0,0,0,0)');
          fsh.addColorStop(1, `rgba(0,0,0,${(0.36 * (0.35 + 0.65 * liftEnv)).toFixed(3)})`);
          ctx.fillStyle = fsh;
          ctx.fillRect(flapOuterEdgeX - flapShadowW, -halfV - 20, flapShadowW + 4, halfV * 2 + 40);
        }

        ctx.save();
        ctx.beginPath();
        ctx.rect(-halfU * 3 - 40, -halfV - 20, foldU - (-halfU * 3 - 40) + 0.8, halfV * 2 + 40);
        ctx.clip();
        ctx.save();
        ctx.translate(2 * foldU + Math.PI * R, 0);
        ctx.scale(-1, 1);

        ctx.save();
        clipPageRectInUV();
        ctx.drawImage(buffers.back, 0, 0, w, h);
        ctx.translate(cx, cy);
        ctx.rotate(tilt);
        const flapGrad = ctx.createLinearGradient(flapStart, 0, halfU, 0);
        flapGrad.addColorStop(0, 'rgba(0,0,0,0.28)');
        flapGrad.addColorStop(0.28, 'rgba(0,0,0,0.06)');
        flapGrad.addColorStop(0.75, 'rgba(255,255,255,0.08)');
        flapGrad.addColorStop(1, 'rgba(0,0,0,0.14)');
        ctx.fillStyle = flapGrad;
        ctx.fillRect(flapStart - 2, -halfV - 20, halfU - flapStart + 24, halfV * 2 + 40);
        ctx.restore();

        ctx.restore();
        ctx.restore();
      }

      for (let i = 0; i < steps; i++) {
        const a0 = halfPi + (i / steps) * halfPi;
        const a1 = halfPi + ((i + 1) / steps) * halfPi;
        const u0 = foldU + R * a0;
        const u1 = foldU + R * a1;
        if (u0 > halfU || u1 < -halfU) continue;
        const x0 = foldU + R * Math.sin(a0);
        const x1 = foldU + R * Math.sin(a1);
        const du = u1 - u0;
        const dx = x0 - x1;
        if (dx < 0.08 || du < 0.08) continue;

        ctx.save();
        ctx.beginPath();
        ctx.rect(x1 - 0.6, -halfV - 20, dx + 1.2, halfV * 2 + 40);
        ctx.clip();
        ctx.save();
        ctx.translate(x0, 0);
        ctx.scale(-dx / du, 1);
        ctx.translate(-u0, 0);
        clipPageRectInUV();
        ctx.drawImage(buffers.back, 0, 0, w, h);
        const t = (i + 0.5) / steps;
        const hi = Math.pow(Math.sin(t * Math.PI), 1.4) * 0.28;
        const sh = (1 - Math.sin(t * Math.PI)) * 0.26 + t * 0.12;
        if (hi > 0.01) {
          ctx.fillStyle = `rgba(255,255,255,${hi.toFixed(3)})`;
          ctx.fillRect(0, 0, w, h);
        }
        if (sh > 0.01) {
          ctx.fillStyle = `rgba(20,16,12,${sh.toFixed(3)})`;
          ctx.fillRect(0, 0, w, h);
        }
        ctx.restore();
        ctx.restore();
      }

      ctx.restore();
      ctx.restore();
    }

    function readProgressFromTransform(el) {
      const tr = getComputedStyle(el).transform;
      if (!tr || tr === 'none') return 0;
      const m = tr.match(/matrix3d\(([^)]+)\)/) || tr.match(/matrix\(([^)]+)\)/);
      if (m) {
        const vals = m[1].split(',').map(Number);
        const cosTheta = Math.max(-1, Math.min(1, vals[0]));
        return Math.max(0, Math.min(1, Math.acos(cosTheta) / ((172 * Math.PI) / 180)));
      }
      return 0;
    }

    function tickLegacyCurl() {
      rafId = null;
      if (window.__comicsRealCurlV2) return;
      const book = document.querySelector('#readerStage .book-stage');
      if (!book) return;
      const top = book.querySelector('.sheet-top');
      const under = book.querySelector('.sheet-under');
      if (!top || !under) return;

      let canvas = book.querySelector('.comics-android-curl-canvas');
      if (!top.classList.contains('is-turning')) {
        if (canvas) canvas.style.display = 'none';
        top.style.opacity = '';
        under.style.opacity = '';
        return;
      }

      if (fullFullEnabled) {
        document.getElementById('readerOverlay')?.classList.add('hud-hidden');
      }

      if (!canvas) {
        canvas = document.createElement('canvas');
        canvas.className = 'comics-android-curl-canvas';
        canvas.style.cssText =
          'position:absolute;inset:0;width:100%;height:100%;z-index:8;pointer-events:none;display:none;';
        book.appendChild(canvas);
      }

      const frontImg = top.querySelector('.sheet-front img');
      const underImg = under.querySelector('img');
      const p = readProgressFromTransform(top);
      canvas.style.display = 'block';
      top.style.opacity = '0';
      under.style.opacity = '0';
      renderCurl(canvas, frontImg, underImg, p, lastGrabY, book.classList.contains('is-rtl'));

      rafId = requestAnimationFrame(tickLegacyCurl);
    }

    const stage = document.getElementById('readerStage');
    if (stage) {
      const obs = new MutationObserver(() => {
        if (window.__comicsRealCurlV2) return;
        const top = stage.querySelector('.book-stage .sheet-top');
        if (top && top.classList.contains('is-turning')) {
          if (!rafId) rafId = requestAnimationFrame(tickLegacyCurl);
        } else {
          const canvas = stage.querySelector('.comics-android-curl-canvas');
          if (canvas) canvas.style.display = 'none';
          const u = stage.querySelector('.book-stage .sheet-under');
          if (top) top.style.opacity = '';
          if (u) u.style.opacity = '';
        }
      });
      obs.observe(stage, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onDomReady, { once: true });
  } else {
    onDomReady();
  }
})();
