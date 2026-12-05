(function () {
  if (window.__comicsAndroidBridgeInstalled) return;
  window.__comicsAndroidBridgeInstalled = true;

  const nativeBridge = window.ComicsNative;
  if (!nativeBridge) return;

  // 1. Polyfill Cache API on plain HTTP LAN origins so COMICS offline.js works seamlessly
  //    (actual page/cover bytes are persisted natively by Android's ComicsWebClient into filesDir)
  if (!('caches' in window)) {
    const keyStore = new Set();
    const fakeCache = {
      async put(req) {
        const url = typeof req === 'string' ? req : req?.url || '';
        if (url) keyStore.add(url);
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

  // 2. Mirror offline deletion & cancellation from HTTPS Service Worker to native Android storage
  if (typeof ServiceWorker !== 'undefined' && ServiceWorker.prototype && ServiceWorker.prototype.postMessage) {
    const origPostMessage = ServiceWorker.prototype.postMessage;
    ServiceWorker.prototype.postMessage = function (msg, transfer) {
      try {
        if (msg && (msg.type === 'REMOVE_OFFLINE' || msg.type === 'CANCEL_DOWNLOAD') && msg.comicId) {
          nativeBridge.deleteOfflineComic(String(msg.comicId));
        }
      } catch {}
      return origPostMessage.call(this, msg, transfer);
    };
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

  // 5. Smart Android Back button handler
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

    const colBack = document.getElementById('collectionBackBtn');
    if (colBack && colBack.offsetParent !== null) {
      colBack.click();
      return true;
    }

    return false;
  };

  // 6. Hardware volume-key page turning inside the reader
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

  // 7. DOM enhancements once loaded: reader state observer + Android Settings button in masthead
  function onDomReady() {
    let lastReaderOpen = null;
    function syncReaderState() {
      const isOpen =
        document.body.classList.contains('reader-open') ||
        (document.getElementById('readerOverlay') &&
          !document.getElementById('readerOverlay').classList.contains('hidden'));
      if (isOpen !== lastReaderOpen) {
        lastReaderOpen = isOpen;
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

    // Inject native Android Settings button into masthead actions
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
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onDomReady, { once: true });
  } else {
    onDomReady();
  }
})();
