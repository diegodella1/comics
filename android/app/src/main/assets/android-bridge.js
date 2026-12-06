(function () {
  if (window.__comicsAndroidBridgeInstalled) return;
  window.__comicsAndroidBridgeInstalled = true;

  const nativeBridge = window.ComicsNative;
  if (!nativeBridge) return;

  let fullFullEnabled = true;
  try {
    fullFullEnabled = Boolean(nativeBridge.isFullFullEnabled());
  } catch {}

  // 1. Polyfill Cache API on plain HTTP LAN origins so COMICS offline.js works seamlessly
  if (!('caches' in window)) {
    const keyStore = new Set();
    const lanProgress = new Map();
    const fakeCache = {
      async put(req) {
        const url = typeof req === 'string' ? req : req?.url || '';
        if (url) {
          keyStore.add(url);
          const m = url.match(/\/api\/comics\/([^/]+)\/pages\/(\d+)/);
          if (m && m[1]) {
            const cid = decodeURIComponent(m[1]);
            const count = (lanProgress.get(cid) || 0) + 1;
            lanProgress.set(cid, count);
            try {
              const idx = JSON.parse(localStorage.getItem('comics_offline_index_v1') || '{}');
              const title = idx[cid]?.comic?.title || 'Cómic';
              nativeBridge.notifyOfflineProgress?.(cid, title, count, 0, Math.min(95, count));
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
          try {
            nativeBridge.deleteOfflineComic(decodeURIComponent(m[1]));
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
  }

  // 2. Mirror offline download progress, completion & deletion to native Android notifications & storage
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

  // 5. Full-Full Tablet CSS (true edge-to-edge with zero wasted padding/menus)
  function injectFullFullStyles() {
    if (document.getElementById('comicsAndroidFullFullStyle')) return;
    const style = document.createElement('style');
    style.id = 'comicsAndroidFullFullStyle';
    style.textContent = `
      /* ===== ANDROID FULL-FULL TABLET MODE (LIBRARY & COVERFLOW) ===== */
      body.comics-fullfull:not(.admin-body) .masthead {
        position: fixed !important;
        top: 0 !important;
        left: 0 !important;
        right: 0 !important;
        z-index: 430 !important;
        transform: translateY(-115%);
        opacity: 0;
        pointer-events: none;
        transition: transform 0.24s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.2s ease;
      }

      body.comics-fullfull:not(.admin-body) .filter-bar {
        position: fixed !important;
        top: var(--comics-masthead-h, 58px) !important;
        left: 0 !important;
        right: 0 !important;
        z-index: 420 !important;
        background: rgba(15, 13, 12, 0.96) !important;
        backdrop-filter: blur(16px);
        -webkit-backdrop-filter: blur(16px);
        box-shadow: 0 14px 38px rgba(0, 0, 0, 0.65);
        transform: translateY(-220%);
        opacity: 0;
        pointer-events: none;
        transition: transform 0.26s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.2s ease;
      }

      body.comics-fullfull:not(.admin-body) .mobile-bottom-nav {
        transform: translateY(120%);
        opacity: 0;
        pointer-events: none;
        transition: transform 0.24s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.2s ease;
      }

      body.comics-fullfull.comics-chrome-revealed:not(.admin-body) .masthead,
      body.comics-fullfull.comics-chrome-revealed:not(.admin-body) .filter-bar,
      body.comics-fullfull.comics-chrome-revealed:not(.admin-body) .mobile-bottom-nav {
        transform: translateY(0) !important;
        opacity: 1 !important;
        pointer-events: auto !important;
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
        z-index: 415 !important;
        opacity: 0 !important;
        pointer-events: none !important;
        transition: opacity 0.22s ease, transform 0.24s cubic-bezier(0.22, 1, 0.36, 1) !important;
      }

      body.comics-fullfull.comics-chrome-revealed:not(.admin-body) .coverflow-section .cf-context-bar {
        opacity: 1 !important;
        pointer-events: auto !important;
        transform: translateX(-50%) translateY(0) !important;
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

      /* Clean old-school iPod caption below the reflective floor */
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

      /* Hide action buttons in pure iPod mode; reveal them when user pulls down menu */
      body.comics-fullfull:not(.admin-body) .coverflow-section .colophon-actions {
        display: none !important;
        margin-top: 4px !important;
        flex-direction: row !important;
        flex-wrap: wrap !important;
        justify-content: center !important;
        gap: 8px !important;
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

      /* Ultra-subtle top handle pill ONLY outside reader when menus are hidden */
      #comicsTopPullHandle {
        position: fixed;
        top: 0;
        left: 50%;
        transform: translateX(-50%);
        width: 96px;
        height: 22px;
        z-index: 410;
        display: none;
        align-items: flex-start;
        justify-content: center;
        padding-top: 6px;
        background: transparent;
        border: 0;
        cursor: pointer;
        -webkit-tap-highlight-color: transparent;
      }
      #comicsTopPullHandle::after {
        content: "";
        width: 34px;
        height: 3.5px;
        border-radius: 999px;
        background: rgba(244, 239, 233, 0.26);
        box-shadow: 0 1px 6px rgba(0, 0, 0, 0.55);
      }
      body.comics-fullfull:not(.admin-body):not(.reader-open):not(.comics-chrome-revealed) #comicsTopPullHandle {
        display: flex;
      }

      /* One-time subtle gesture hint toast */
      #comicsGestureToast {
        position: fixed;
        top: 18px;
        left: 50%;
        transform: translateX(-50%) translateY(-16px);
        z-index: 999;
        padding: 9px 16px;
        border-radius: 999px;
        background: rgba(18, 16, 14, 0.92);
        border: 1px solid rgba(212, 162, 89, 0.38);
        color: #f4efe9;
        font-size: 12.5px;
        font-weight: 500;
        letter-spacing: 0.01em;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.65);
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.28s ease, transform 0.28s ease;
        white-space: nowrap;
        max-width: 92vw;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #comicsGestureToast.visible {
        opacity: 1;
        transform: translateX(-50%) translateY(0);
      }

      /* ===== ANDROID FULL-FULL READER (100% EDGE-TO-EDGE, ZERO PADDING/BORDERS) ===== */
      body.comics-fullfull .reader-overlay {
        width: 100vw !important;
        height: 100dvh !important;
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

  window.__comicsOnOrientationChanged = function (isLandscape) {
    if (document.documentElement) {
      document.documentElement.dataset.tabletOrientation = isLandscape ? 'landscape' : 'portrait';
    }
    updateMastheadHeightVar();
    try {
      window.dispatchEvent(new Event('resize'));
    } catch {}
    // Re-settle layout after Chromium finishes updating 100dvh/100vw on rotation
    setTimeout(() => {
      updateMastheadHeightVar();
      try {
        window.dispatchEvent(new Event('resize'));
      } catch {}
    }, 140);
  };

  // 6. Smart Android Back button handler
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

    // If floating library chrome is revealed in Full-Full mode, Back tucks it away first
    if (fullFullEnabled && document.body && document.body.classList.contains('comics-chrome-revealed')) {
      setChromeRevealed(false);
      return true;
    }

    const colBack = document.getElementById('collectionBackBtn');
    if (colBack && colBack.offsetParent !== null) {
      colBack.click();
      return true;
    }

    return false;
  };

  // 7. Hardware volume-key page turning inside the reader
  window.__comicsVolumeTurn = function (dir) {
    const readerOverlay = document.getElementById('readerOverlay');
    if (!readerOverlay || readerOverlay.classList.contains('hidden')) return false;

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

  // 8. Gesture controller for Full-Full mode:
  //    - Swipe down from top edge -> show menu (library or reader)
  //    - Swipe up from bottom edge -> show menu (library or reader)
  //    - Swipe up on top area when menu is visible -> hide menu
  //    - Two-finger tap anywhere -> toggle menu
  function bindFullFullGestures() {
    let edgeSwipe = null;
    let twoFingerTap = null;

    window.addEventListener(
      'touchstart',
      (e) => {
        if (!fullFullEnabled) return;

        if (e.touches.length === 2) {
          edgeSwipe = null;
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
          const vh = window.innerHeight || 800;
          const y = touch.clientY;
          const x = touch.clientX;
          const readerOpen = isReaderCurrentlyOpen();
          const menuVisible = readerOpen
            ? !document.getElementById('readerOverlay')?.classList.contains('hud-hidden')
            : document.body.classList.contains('comics-chrome-revealed');

          let zone = null;
          if (!menuVisible && y <= 84) zone = 'top-pull';
          else if (!menuVisible && y >= vh - 72) zone = 'bottom-pull';
          else if (menuVisible && y <= 230) zone = 'top-dismiss';

          if (zone) {
            edgeSwipe = { zone, startX: x, startY: y, handled: false };
          } else {
            edgeSwipe = null;
          }
        } else {
          edgeSwipe = null;
          twoFingerTap = null;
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
          if (d0 > 22 || d1 > 22) twoFingerTap.moved = true;
          return;
        }

        if (!edgeSwipe || edgeSwipe.handled || e.touches.length !== 1) return;
        const touch = e.touches[0];
        const dx = touch.clientX - edgeSwipe.startX;
        const dy = touch.clientY - edgeSwipe.startY;

        if (Math.abs(dy) < 42 || Math.abs(dy) < Math.abs(dx) * 1.35) return;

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
        } else if (edgeSwipe.zone === 'bottom-pull' && dy < 0) {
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
          if (readerOpen) {
            document.getElementById('readerOverlay')?.classList.add('hud-hidden');
          } else {
            setChromeRevealed(false);
          }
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
          if (!twoFingerTap.moved && elapsed <= 340) {
            toggleMenuForCurrentContext();
          }
          twoFingerTap = null;
        }
        if (e.touches.length === 0) {
          edgeSwipe = null;
        }
      },
      { passive: true, capture: true },
    );

    // Tap outside revealed library chrome to auto-hide it
    document.addEventListener(
      'click',
      (e) => {
        if (!fullFullEnabled || !document.body.classList.contains('comics-chrome-revealed')) return;
        if (isReaderCurrentlyOpen()) return;
        const target = e.target;
        if (!target || typeof target.closest !== 'function') return;

        // If user switched a view tab, tuck the menu away cleanly after switching
        if (target.closest('.view-btn') || target.closest('.mobile-nav-btn')) {
          setTimeout(() => setChromeRevealed(false), 180);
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

    // Top pull handle pill (outside reader) so 1-tap or swipe from top always opens the menu
    if (!document.getElementById('comicsTopPullHandle') && document.body && !document.body.classList.contains('admin-body')) {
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

    let lastReaderOpen = null;
    function syncReaderState() {
      const isOpen = isReaderCurrentlyOpen();
      if (isOpen !== lastReaderOpen) {
        lastReaderOpen = isOpen;
        if (isOpen && fullFullEnabled) {
          setChromeRevealed(false);
          // Start reading immediately in true Full-Full with zero HUD bars
          const readerOverlay = document.getElementById('readerOverlay');
          if (readerOverlay) {
            requestAnimationFrame(() => readerOverlay.classList.add('hud-hidden'));
          }
        }
        try {
          nativeBridge.onReaderStateChanged(Boolean(isOpen));
        } catch {}
      }
    }

    syncReaderState();
    const observer = new MutationObserver(syncReaderState);
    if (document.body) {
      observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    }
    const readerOverlay = document.getElementById('readerOverlay');
    if (readerOverlay) {
      observer.observe(readerOverlay, { attributes: true, attributeFilter: ['class'] });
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

    // Show one-time gesture onboarding toast on first launch in Full-Full mode
    if (fullFullEnabled && !document.body.classList.contains('admin-body')) {
      try {
        if (!localStorage.getItem('comics_android_ff_hint_v1')) {
          localStorage.setItem('comics_android_ff_hint_v1', '1');
          setTimeout(() => {
            showGestureToast('Pantalla completa · Deslizá desde arriba o tocá con 2 dedos para ver el menú', 4500);
          }, 700);
        }
      } catch {}
    }
  }

  // 10. Real Cylindrical Bending 3D Paper Curl fallback for unmodified servers
  //     (automatically yields if the server already ships reader.js with __comicsRealCurlV2)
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

    function renderCurl(canvas, frontImg, underImg, progress, grabY, rtl) {
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const rect = canvas.getBoundingClientRect();
      const w = rect.width;
      const h = rect.height;
      if (w < 8 || h < 8) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const bw = Math.max(1, Math.round(w * dpr));
      const bh = Math.max(1, Math.round(h * dpr));
      if (canvas.width !== bw || canvas.height !== bh) {
        canvas.width = bw;
        canvas.height = bh;
      }

      const p = Math.max(0, Math.min(1, progress));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const drawPageLocal = (img, mirror) => {
        const flip = Boolean(mirror) !== Boolean(rtl);
        ctx.save();
        if (flip) {
          ctx.translate(w, 0);
          ctx.scale(-1, 1);
        }
        drawContained(ctx, img, w, h);
        ctx.restore();
      };

      ctx.save();
      if (rtl) {
        ctx.translate(w, 0);
        ctx.scale(-1, 1);
      }

      ctx.fillStyle = '#0c0b0a';
      ctx.fillRect(0, 0, w, h);
      if (underImg && underImg.complete && underImg.naturalWidth) drawPageLocal(underImg, false);

      if (p >= 0.999) {
        ctx.restore();
        return;
      }
      if (p <= 0.001) {
        drawPageLocal(frontImg, false);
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

      // Cast shadow on next page
      const shadowReach = R * (1.7 + 1.1 * liftEnv);
      if (shadowReach > 2) {
        const shGrad = ctx.createLinearGradient(foldU, 0, foldU + shadowReach, 0);
        shGrad.addColorStop(0, `rgba(0,0,0,${(0.56 * (0.45 + 0.55 * liftEnv)).toFixed(3)})`);
        shGrad.addColorStop(0.35, `rgba(0,0,0,${(0.24 * liftEnv).toFixed(3)})`);
        shGrad.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = shGrad;
        ctx.fillRect(foldU, -halfV - 20, shadowReach, halfV * 2 + 40);
      }

      // Flat uncurled front
      if (foldU > -halfU) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(-halfU - 20, -halfV - 20, foldU - (-halfU - 20) + 0.6, halfV * 2 + 40);
        ctx.clip();
        ctx.save();
        ctx.rotate(-tilt);
        ctx.translate(-cx, -cy);
        drawPageLocal(frontImg, false);
        ctx.restore();

        const creaseW = R * 0.48;
        const crGrad = ctx.createLinearGradient(foldU - creaseW, 0, foldU, 0);
        crGrad.addColorStop(0, 'rgba(0,0,0,0)');
        crGrad.addColorStop(1, `rgba(0,0,0,${(0.18 * (0.4 + 0.6 * liftEnv)).toFixed(3)})`);
        ctx.fillStyle = crGrad;
        ctx.fillRect(foldU - creaseW, -halfV - 20, creaseW + 1, halfV * 2 + 40);
        ctx.restore();
      }

      // Curved ascending front arch
      const halfPi = Math.PI * 0.5;
      const steps = 12;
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
        ctx.rect(x0 - 0.35, -halfV - 20, dx + 1.0, halfV * 2 + 40);
        ctx.clip();
        ctx.save();
        ctx.translate(x0, 0);
        ctx.scale(dx / du, 1);
        ctx.translate(-u0, 0);
        clipPageRectInUV();
        ctx.fillStyle = '#141210';
        ctx.fillRect(0, 0, w, h);
        drawPageLocal(frontImg, false);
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

      // Curled-over backside flap
      const flapStart = foldU + Math.PI * R;
      if (flapStart < halfU) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(-halfU * 3 - 40, -halfV - 20, foldU - (-halfU * 3 - 40) + 0.8, halfV * 2 + 40);
        ctx.clip();
        ctx.save();
        ctx.translate(2 * foldU + Math.PI * R, 0);
        ctx.scale(-1, 1);

        ctx.save();
        ctx.rotate(-tilt);
        ctx.translate(-cx, -cy);
        ctx.shadowColor = `rgba(0,0,0,${(0.42 * (0.35 + 0.65 * liftEnv)).toFixed(3)})`;
        ctx.shadowBlur = 22;
        ctx.shadowOffsetX = -6;
        ctx.shadowOffsetY = 4;
        ctx.fillStyle = '#ddd6c7';
        ctx.fillRect(0, 0, w, h);
        ctx.restore();

        ctx.save();
        clipPageRectInUV();
        ctx.fillStyle = '#dfd8c8';
        ctx.fillRect(0, 0, w, h);
        ctx.globalAlpha = 0.22;
        drawPageLocal(frontImg, false);
        ctx.globalAlpha = 1;
        ctx.translate(cx, cy);
        ctx.rotate(tilt);
        const flapGrad = ctx.createLinearGradient(flapStart, 0, halfU, 0);
        flapGrad.addColorStop(0, 'rgba(0,0,0,0.28)');
        flapGrad.addColorStop(0.28, 'rgba(0,0,0,0.06)');
        flapGrad.addColorStop(0.75, 'rgba(255,255,255,0.08)');
        flapGrad.addColorStop(1, 'rgba(0,0,0,0.12)');
        ctx.fillStyle = flapGrad;
        ctx.fillRect(flapStart - 2, -halfV - 20, halfU - flapStart + 24, halfV * 2 + 40);
        ctx.restore();

        ctx.restore();
        ctx.restore();
      }

      // Curved descending backside arch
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
        ctx.rect(x1 - 0.55, -halfV - 20, dx + 1.1, halfV * 2 + 40);
        ctx.clip();
        ctx.save();
        ctx.translate(x0, 0);
        ctx.scale(-dx / du, 1);
        ctx.translate(-u0, 0);
        clipPageRectInUV();
        ctx.fillStyle = '#e5dfd1';
        ctx.fillRect(0, 0, w, h);
        ctx.globalAlpha = 0.22;
        drawPageLocal(frontImg, false);
        ctx.globalAlpha = 1;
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
      const m = tr.match(/matrix3d\(([^)]+)\)/);
      if (m) {
        const vals = m[1].split(',').map(Number);
        const cosTheta = Math.max(-1, Math.min(1, vals[0]));
        const angleRad = Math.acos(cosTheta);
        return Math.max(0, Math.min(1, angleRad / ((172 * Math.PI) / 180)));
      }
      const m2 = tr.match(/matrix\(([^)]+)\)/);
      if (m2) {
        const vals = m2[1].split(',').map(Number);
        const cosTheta = Math.max(-1, Math.min(1, vals[0]));
        const angleRad = Math.acos(cosTheta);
        return Math.max(0, Math.min(1, angleRad / ((172 * Math.PI) / 180)));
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
