/**
 * PWA Registration, Install Prompt, and Background Offline Download Manager.
 * Uses native Background Fetch API when available (Android/Chrome) and seamlessly
 * falls back to Service Worker background download queue (iOS Safari / Desktop).
 */

const OFFLINE_INDEX_KEY = 'comics_offline_index_v1';

export function haptic(ms = 8) {
  try {
    if (navigator.vibrate) navigator.vibrate(ms);
  } catch {
    // unsupported
  }
}

function loadSavedMap() {
  try {
    return JSON.parse(localStorage.getItem(OFFLINE_INDEX_KEY) || '{}') || {};
  } catch {
    return {};
  }
}

function saveSavedMap(map) {
  try {
    localStorage.setItem(OFFLINE_INDEX_KEY, JSON.stringify(map));
  } catch {
    // quota or disabled
  }
}

export class OfflineManager {
  constructor({ onChange, onInstallReady } = {}) {
    this.onChange = onChange;
    this.onInstallReady = onInstallReady;
    this.saved = loadSavedMap(); // comicId -> { comic, bytes, savedAt }
    this.downloading = new Map(); // comicId -> { done, total, pct, bytes, comic, bgFetch? }
    this.registration = null;
    this.deferredInstallPrompt = null;
    this.isOnline = navigator.onLine;
  }

  async init() {
    window.addEventListener('online', () => {
      this.isOnline = true;
      this.onChange?.({ event: 'connectivity', online: true });
    });
    window.addEventListener('offline', () => {
      this.isOnline = false;
      this.onChange?.({ event: 'connectivity', online: false });
    });

    // Capture native PWA install prompt
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      this.deferredInstallPrompt = e;
      this.onInstallReady?.(true);
    });
    window.addEventListener('appinstalled', () => {
      this.deferredInstallPrompt = null;
      this.onInstallReady?.(false);
    });

    // Listen for SW background progress messages
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', (e) => this._handleSwMessage(e.data));
      try {
        this.registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      } catch (err) {
        console.warn('[PWA] Service Worker registration failed:', err);
      }
    }
  }

  canPromptInstall() {
    return Boolean(this.deferredInstallPrompt);
  }

  isStandalone() {
    return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  }

  isIosSafari() {
    const ua = navigator.userAgent;
    return /iP(hone|ad|od)/.test(ua) && /WebKit/.test(ua) && !/CriOS|FxiOS/.test(ua);
  }

  async promptInstall() {
    if (!this.deferredInstallPrompt) return false;
    this.deferredInstallPrompt.prompt();
    const { outcome } = await this.deferredInstallPrompt.userChoice;
    this.deferredInstallPrompt = null;
    this.onInstallReady?.(false);
    return outcome === 'accepted';
  }

  async _attachExistingBackgroundFetches() {
    if (!this.registration || !('backgroundFetch' in this.registration)) return;
    const ids = await this.registration.backgroundFetch.getIds();
    for (const id of ids) {
      const bg = await this.registration.backgroundFetch.get(id);
      if (!bg) continue;
      const comicId = id.replace(/^comic-/, '');
      const existing = this.downloading.get(comicId);
      if (!existing) {
        this.downloading.set(comicId, {
          done: 0,
          total: 100,
          pct: bg.downloadTotal ? Math.round((bg.downloaded / bg.downloadTotal) * 100) : 5,
          bytes: bg.downloaded || 0,
          bgFetch: bg,
        });
      }
      bg.addEventListener('progress', () => {
        const pct = bg.downloadTotal ? Math.min(99, Math.round((bg.downloaded / bg.downloadTotal) * 100)) : 50;
        const entry = this.downloading.get(comicId);
        if (entry) {
          entry.pct = pct;
          entry.bytes = bg.downloaded;
          this.onChange?.({ event: 'progress', comicId, entry });
        }
      });
    }
  }

  _handleSwMessage(msg) {
    if (!msg || !msg.type) return;
    const { type, comicId } = msg;

    if (type === 'PROGRESS') {
      const total = Math.max(1, msg.total || 1);
      const done = msg.done || 0;
      const prev = this.downloading.get(comicId) || {};
      const entry = {
        ...prev,
        done,
        total,
        pct: Math.min(99, Math.round((done / total) * 100)),
        bytes: msg.bytes || 0,
      };
      this.downloading.set(comicId, entry);
      this.onChange?.({ event: 'progress', comicId, entry });
    } else if (type === 'DONE' || type === 'BG_FETCH_DONE') {
      const prev = this.downloading.get(comicId);
      const comic = msg.comic || prev?.comic;
      this.downloading.delete(comicId);
      if (comic) {
        this.saved[comicId] = {
          comic,
          bytes: msg.bytes || comic.fileSize || 0,
          savedAt: new Date().toISOString(),
        };
        saveSavedMap(this.saved);
      }
      haptic(14);
      this.onChange?.({ event: 'done', comicId, comic });
    } else if (type === 'CANCELLED') {
      this.downloading.delete(comicId);
      this.onChange?.({ event: 'cancelled', comicId });
    } else if (type === 'ERROR') {
      this.downloading.delete(comicId);
      this.onChange?.({ event: 'error', comicId, error: msg.error });
    } else if (type === 'REMOVED') {
      delete this.saved[comicId];
      saveSavedMap(this.saved);
      this.onChange?.({ event: 'removed', comicId });
    }
  }

  isSaved(comicId) {
    return Boolean(this.saved[comicId]);
  }

  isDownloading(comicId) {
    return this.downloading.has(comicId);
  }

  getProgress(comicId) {
    return this.downloading.get(comicId) || null;
  }

  getSavedComics() {
    return Object.values(this.saved)
      .sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)))
      .map((entry) => entry.comic);
  }

  getTotalOfflineBytes() {
    return Object.values(this.saved).reduce((sum, item) => sum + Number(item.bytes || 0), 0);
  }

  getActiveDownloadCount() {
    return this.downloading.size;
  }

  async downloadComic(comic) {
    if (!comic || this.isSaved(comic.id) || this.isDownloading(comic.id)) return;
    haptic(10);

    // Ask browser for persistent storage so offline comics are never auto-evicted
    navigator.storage?.persist?.().catch(() => {});

    const total = Math.max(1, Number(comic.pageCount || 1));
    this.downloading.set(comic.id, { done: 0, total, pct: 2, bytes: 0, comic });
    this.onChange?.({ event: 'start', comicId: comic.id, comic });

    // Delegate download to Service Worker background queue (event.waitUntil)
    // Works reliably across Android Chrome, iOS Safari, Firefox & Desktop without permission stalls
    const reg = this.registration || (await navigator.serviceWorker?.ready?.catch(() => null));
    const worker = reg?.active || navigator.serviceWorker?.controller;
    if (worker) {
      worker.postMessage({ type: 'DOWNLOAD_COMIC', comic });
      return;
    }

    // Direct Cache API fallback if SW is not active yet on first load
    await this._directCacheFallback(comic);
  }

  async _directCacheFallback(comic) {
    const total = Math.max(1, Number(comic.pageCount || 1));
    try {
      const cache = await caches.open('comics-offline-v2');
      let bytes = 0;
      if (comic.coverUrl) {
        const cr = await fetch(comic.coverUrl);
        if (cr.ok) await cache.put(comic.coverUrl, cr.clone());
      }
      for (let i = 0; i < total; i++) {
        if (!this.downloading.has(comic.id)) return;
        const baseUrl = `/api/comics/${encodeURIComponent(comic.id)}/pages/${i}`;
        const resp = await fetch(`${baseUrl}?w=1800&priority=low`);
        if (!resp.ok) throw new Error(`Error al guardar página ${i + 1}`);
        const clone = resp.clone();
        bytes += (await resp.arrayBuffer()).byteLength;
        await cache.put(baseUrl, clone);
        const entry = { done: i + 1, total, pct: Math.min(99, Math.round(((i + 1) / total) * 100)), bytes, comic };
        this.downloading.set(comic.id, entry);
        this.onChange?.({ event: 'progress', comicId: comic.id, entry });
      }
      this._handleSwMessage({ type: 'DONE', comicId: comic.id, total, bytes, comic });
    } catch (err) {
      this._handleSwMessage({ type: 'ERROR', comicId: comic.id, error: err.message });
    }
  }

  async cancelDownload(comicId) {
    const entry = this.downloading.get(comicId);
    if (entry?.bgFetch) {
      await entry.bgFetch.abort().catch(() => {});
    }
    this.downloading.delete(comicId);
    const worker = this.registration?.active || navigator.serviceWorker?.controller;
    worker?.postMessage({ type: 'CANCEL_DOWNLOAD', comicId });
    this.onChange?.({ event: 'cancelled', comicId });
  }

  async getStorageEstimate() {
    try {
      if (navigator.storage?.estimate) {
        const est = await navigator.storage.estimate();
        return { usage: Number(est.usage || 0), quota: Number(est.quota || 0) };
      }
    } catch {}
    return { usage: this.getTotalOfflineBytes(), quota: 0 };
  }

  async downloadCollection(comics) {
    const list = (comics || []).filter((c) => c && !this.isSaved(c.id) && !this.isDownloading(c.id));
    if (!list.length) return 0;
    for (const c of list) {
      await this.downloadComic(c);
    }
    return list.length;
  }

  async clearAllOffline() {
    const list = this.getSavedComics();
    for (const c of list) {
      await this.removeComic(c);
    }
  }

  async removeComic(comic) {
    if (!comic) return;
    haptic(8);
    delete this.saved[comic.id];
    saveSavedMap(this.saved);
    const worker = this.registration?.active || navigator.serviceWorker?.controller;
    if (worker) {
      worker.postMessage({ type: 'REMOVE_OFFLINE', comicId: comic.id, pageCount: comic.pageCount, coverUrl: comic.coverUrl });
    } else if ('caches' in window) {
      const cache = await caches.open('comics-offline-v2');
      const keys = await cache.keys();
      const prefix = `/api/comics/${encodeURIComponent(comic.id)}/pages/`;
      await Promise.all(keys.filter((r) => new URL(r.url).pathname.startsWith(prefix)).map((r) => cache.delete(r)));
    }
    this.onChange?.({ event: 'removed', comicId: comic.id });
  }
}
