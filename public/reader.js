/**
 * High-Performance Native-Feel Comic Book Reader
 * - Mode 1 ('curl'): 60/120fps 3D physical page-turn with reusable DOM, rAF-batched live drag,
 *   synchronized shadows/sheen, translucent printed reverse, and interruptible turns.
 * - Mode 2 ('slide'): Ultra-fast 1:1 horizontal swipe carousel with inertia (zero 3D overhead).
 * - Mode 3 ('scroll'): Virtualized continuous vertical paper roll with shimmer placeholders,
 *   memory recycling, accurate aspect-ratio placeholders, and keyboard navigation.
 * - Mode 4 ('spread'): Open two-page trade paperback spread with reusable DOM and spine crease.
 * - UX Craft: 3 reading atmospheres (Obsidiana / Estudio / Papel Prensa), page-error retry card,
 *   end-of-issue next-episode transition card, mobile options popover, live slider preview bubble,
 *   ephemeral HUD feedback pill, one-time gesture guide, and timestamped reading progress.
 */

import { haptic } from './offline.js?v=5';

const PROGRESS_KEY = 'comics_reader_progress_v1';
const MODE_KEY = 'comics_reader_mode_v1';
const THEME_KEY = 'comics_reader_theme_v1';
const HINT_KEY = 'comics_reader_hint_v1';
const VALID_MODES = ['curl', 'slide', 'scroll', 'spread'];
const VALID_THEMES = ['obsidian', 'studio', 'paper'];
const THEME_LABELS = { obsidian: 'Obsidiana', studio: 'Estudio', paper: 'Papel Prensa' };
const IMAGE_CACHE_LIMIT = 10;

window.__comicsRealCurlV2 = true;

function drawContainedImage(ctx, img, w, h) {
  if (!img || !img.complete || !img.naturalWidth || !img.naturalHeight) return;
  const imgRatio = img.naturalWidth / img.naturalHeight;
  const boxRatio = w / h;
  let dw = w;
  let dh = h;
  let dx = 0;
  let dy = 0;
  if (Math.abs(imgRatio - boxRatio) > 0.015) {
    if (imgRatio > boxRatio) {
      dh = w / imgRatio;
      dy = (h - dh) * 0.5;
    } else {
      dw = h * imgRatio;
      dx = (w - dw) * 0.5;
    }
  }
  ctx.drawImage(img, dx, dy, dw, dh);
}

/**
 * High-FPS cylindrical bending 3D paper curl renderer (60/120fps GPU-composited Canvas 2D).
 * Pre-rasterizes front, under, and translucent paper backside buffers once per turn, uses 8+8
 * cylindrical strips and gradient shadows (zero software shadowBlur) for <3ms frame times.
 */
function ensureCurlBuffers(canvas, frontImg, underImg, w, h, dpr, rtl) {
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

  const maxDim = 1280;
  const scale = Math.min(dpr, maxDim / Math.max(w, h, 1));
  const bw = Math.max(1, Math.round(w * scale));
  const bh = Math.max(1, Math.round(h * scale));

  const fKey = frontImg && frontImg.complete && frontImg.naturalWidth ? `${frontImg.src}|${frontImg.naturalWidth}` : '';
  const uKey = underImg && underImg.complete && underImg.naturalWidth ? `${underImg.src}|${underImg.naturalWidth}` : '';
  const sizeChanged = cache.w !== bw || cache.h !== bh || cache.rtl !== Boolean(rtl);

  const bakePage = (buf, img, fillColor, alpha) => {
    buf.width = bw;
    buf.height = bh;
    const bctx = buf.getContext('2d', { alpha: false });
    if (!bctx) return;
    bctx.fillStyle = fillColor;
    bctx.fillRect(0, 0, bw, bh);
    if (img && img.complete && img.naturalWidth) {
      bctx.save();
      if (rtl) {
        bctx.translate(bw, 0);
        bctx.scale(-1, 1);
      }
      if (alpha < 1) bctx.globalAlpha = alpha;
      drawContainedImage(bctx, img, bw, bh);
      bctx.restore();
    }
  };

  if (sizeChanged || cache.frontKey !== fKey) {
    bakePage(cache.front, frontImg, '#141210', 1);
    bakePage(cache.back, frontImg, '#e2dacb', 0.22);
    cache.frontKey = fKey;
  }
  if (sizeChanged || cache.underKey !== uKey) {
    bakePage(cache.under, underImg, '#0c0b0a', 1);
    cache.underKey = uKey;
  }

  cache.w = bw;
  cache.h = bh;
  cache.rtl = Boolean(rtl);
  return cache;
}

function renderCylindricalPageCurl(canvas, frontImg, underImg, progress, grabY = 0.72, rtl = false) {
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

  const buffers = ensureCurlBuffers(canvas, frontImg, underImg, w, h, dpr, rtl);
  const p = Math.max(0, Math.min(1, progress));
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  // Canonical LTR space: turning edge on right (x = w), spine on left (x = 0).
  ctx.save();
  if (rtl) {
    ctx.translate(w, 0);
    ctx.scale(-1, 1);
  }

  // Layer 1: Next page underneath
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
  const clampedGrabY = Math.max(0.14, Math.min(0.86, grabY));
  const liftEnv = Math.sin(p * Math.PI);
  const tilt = (clampedGrabY - 0.5) * 0.46 * Math.sin(Math.min(1, p * 1.1) * Math.PI * 0.85 + 0.12);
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

  // Enter rotated cylinder-axis coordinate frame (u along curl travel, v along cylinder axis)
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(tilt);

  // Layer 2: Soft cast shadow from the raised curved arch onto the next page underneath
  const shadowReach = R * (1.7 + 1.1 * liftEnv);
  if (shadowReach > 2) {
    const shGrad = ctx.createLinearGradient(foldU, 0, foldU + shadowReach, 0);
    shGrad.addColorStop(0, `rgba(0, 0, 0, ${(0.56 * (0.45 + 0.55 * liftEnv)).toFixed(3)})`);
    shGrad.addColorStop(0.35, `rgba(0, 0, 0, ${(0.24 * liftEnv).toFixed(3)})`);
    shGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = shGrad;
    ctx.fillRect(foldU, -halfV - 20, shadowReach, halfV * 2 + 40);
  }

  // Layer 3: Flat uncurled portion of current page (u <= foldU)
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

    // Subtle concave shadow leading into the cylinder bend
    const creaseW = R * 0.48;
    const crGrad = ctx.createLinearGradient(foldU - creaseW, 0, foldU, 0);
    crGrad.addColorStop(0, 'rgba(0, 0, 0, 0)');
    crGrad.addColorStop(1, `rgba(0, 0, 0, ${(0.18 * (0.4 + 0.6 * liftEnv)).toFixed(3)})`);
    ctx.fillStyle = crGrad;
    ctx.fillRect(foldU - creaseW, -halfV - 20, creaseW + 1, halfV * 2 + 40);
    ctx.restore();
  }

  // Layer 4: Curved FRONT ascending arch (alpha: 0 -> PI/2, 8 fast pre-baked strips)
  const steps = 8;
  const halfPi = Math.PI * 0.5;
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
      ctx.fillStyle = `rgba(255, 252, 244, ${spec.toFixed(3)})`;
      ctx.fillRect(0, 0, w, h);
    }
    if (shade > 0.01) {
      ctx.fillStyle = `rgba(0, 0, 0, ${shade.toFixed(3)})`;
      ctx.fillRect(0, 0, w, h);
    }
    ctx.restore();
    ctx.restore();
  }

  // Layer 5: Curled-over flat backside flap (u > foldU + PI * R), zero software shadowBlur
  const flapSourceStart = foldU + Math.PI * R;
  if (flapSourceStart < halfU) {
    const flapOuterEdgeX = 2 * foldU + Math.PI * R - halfU;

    // Fast gradient drop shadow cast to the left of the curled flap (replaces costly shadowBlur)
    const flapShadowW = R * (0.95 + 0.55 * liftEnv);
    if (flapShadowW > 2) {
      const fsh = ctx.createLinearGradient(flapOuterEdgeX - flapShadowW, 0, flapOuterEdgeX + 2, 0);
      fsh.addColorStop(0, 'rgba(0, 0, 0, 0)');
      fsh.addColorStop(1, `rgba(0, 0, 0, ${(0.36 * (0.35 + 0.65 * liftEnv)).toFixed(3)})`);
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
    const flapGrad = ctx.createLinearGradient(flapSourceStart, 0, halfU, 0);
    flapGrad.addColorStop(0, 'rgba(0, 0, 0, 0.28)');
    flapGrad.addColorStop(0.28, 'rgba(0, 0, 0, 0.06)');
    flapGrad.addColorStop(0.75, 'rgba(255, 255, 255, 0.08)');
    flapGrad.addColorStop(1, 'rgba(0, 0, 0, 0.14)');
    ctx.fillStyle = flapGrad;
    ctx.fillRect(flapSourceStart - 2, -halfV - 20, halfU - flapSourceStart + 24, halfV * 2 + 40);
    ctx.restore();

    ctx.restore();
    ctx.restore();
  }

  // Layer 6: Curved BACK descending arch of the cylinder (alpha: PI/2 -> PI, 8 pre-baked strips)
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
    const highlight = Math.pow(Math.sin(t * Math.PI), 1.4) * 0.28;
    const shade = (1 - Math.sin(t * Math.PI)) * 0.26 + t * 0.12;
    if (highlight > 0.01) {
      ctx.fillStyle = `rgba(255, 255, 255, ${highlight.toFixed(3)})`;
      ctx.fillRect(0, 0, w, h);
    }
    if (shade > 0.01) {
      ctx.fillStyle = `rgba(20, 16, 12, ${shade.toFixed(3)})`;
      ctx.fillRect(0, 0, w, h);
    }

    ctx.restore();
    ctx.restore();
  }

  ctx.restore(); // exit UV space
  ctx.restore(); // exit RTL/LTR space
}

export function getReadingProgressMap() {
  try {
    const raw = JSON.parse(localStorage.getItem(PROGRESS_KEY) || '{}') || {};
    const out = {};
    for (const [id, val] of Object.entries(raw)) {
      if (typeof val === 'number') {
        out[id] = { page: val, total: 0, updatedAt: 0 };
      } else if (val && typeof val === 'object' && typeof val.page === 'number') {
        out[id] = {
          page: val.page,
          total: Number(val.total || 0),
          updatedAt: Number(val.updatedAt || 0),
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function getComicProgress(comicId) {
  return getReadingProgressMap()[comicId] || null;
}

let progressSaveTimer = null;
function saveProgressDebounced(comicId, pageIndex, totalPages, onSaved) {
  clearTimeout(progressSaveTimer);
  progressSaveTimer = setTimeout(() => {
    try {
      const map = getReadingProgressMap();
      map[comicId] = { page: pageIndex, total: totalPages, updatedAt: Date.now() };
      localStorage.setItem(PROGRESS_KEY, JSON.stringify(map));
      onSaved?.(comicId, map[comicId]);
    } catch {
      // storage disabled
    }
  }, 240);
}

export class ComicReader {
  constructor({ offlineManager, getNextComic, onOpen, onClose, onProgressChange } = {}) {
    this.offlineManager = offlineManager;
    this.getNextComic = getNextComic;
    this.onOpen = onOpen;
    this.onClose = onClose;
    this.onProgressChange = onProgressChange;

    this.overlay = document.getElementById('readerOverlay');
    this.canvas = document.getElementById('readerCanvas');
    this.stage = document.getElementById('readerStage');
    this.spinner = document.getElementById('readerSpinner');

    this.titleEl = document.getElementById('readerTitle');
    this.subEl = document.getElementById('readerSub');
    this.slider = document.getElementById('readerSlider');
    this.sliderBubble = document.getElementById('readerSliderBubble');
    this.counter = document.getElementById('readerPageCounter');
    this.downloadBtn = document.getElementById('readerDownloadBtn');
    this.offlineBtn = document.getElementById('readerOfflineBtn');

    this.modeBtn = document.getElementById('readerModeBtn');
    this.dirBtn = document.getElementById('readerDirBtn');
    this.fitBtn = document.getElementById('readerFitBtn');
    this.themeBtn = document.getElementById('readerThemeBtn');
    this.zoomLabel = document.getElementById('readerZoomLabel');

    // Mobile popover elements
    this.moreBtn = document.getElementById('readerMoreBtn');
    this.moreMenu = document.getElementById('readerMoreMenu');

    // UX overlay cards
    this.hudPill = document.getElementById('readerHudPill');
    this.gestureHint = document.getElementById('readerGestureHint');
    this.errorCard = document.getElementById('readerErrorCard');
    this.endCard = document.getElementById('readerEndCard');

    this.comic = null;
    this.pageIndex = 0;
    const savedMode = localStorage.getItem(MODE_KEY) || 'curl';
    this.readMode = VALID_MODES.includes(savedMode) ? savedMode : 'curl';
    const savedTheme = localStorage.getItem(THEME_KEY) || 'obsidian';
    this.theme = VALID_THEMES.includes(savedTheme) ? savedTheme : 'obsidian';
    this.rtl = false;
    this.fitMode = 'height';
    this.zoom = 100;
    this.panX = 0;
    this.panY = 0;

    this.imgCache = new Map();
    this.prefetchToken = 0;
    this.sliderTimer = null;
    this.sliderBubbleTimer = null;
    this.hudPillTimer = null;
    this.hintTimer = null;

    this.isTurning = false;
    this.finishTurnNow = null;
    this.curlNodes = null;
    this.slideNodes = null;
    this.spreadNodes = null;

    this.scrollObserver = null;
    this.scrollPageNodes = [];
    this.ignoreScrollSync = false;

    this.drag = null;
    this.dragRaf = null;
    this.lastTapTime = 0;
    this.pendingTapTimer = null;
    this.pinchStartDist = null;
    this.pinchStartZoom = 100;
    this.pinchRaf = null;
    this._nextComicRef = null;

    this.canvas.setAttribute('tabindex', '-1');
    this._applyTheme();
    this._bindEvents();
  }

  isOpen() {
    return !this.overlay.classList.contains('hidden');
  }

  _flashHudPill(text) {
    if (!this.hudPill) return;
    clearTimeout(this.hudPillTimer);
    this.hudPill.textContent = text;
    this.hudPill.classList.remove('hidden');
    this.hudPillTimer = setTimeout(() => {
      this.hudPill.classList.add('hidden');
    }, 900);
  }

  _applyTheme() {
    this.overlay.classList.remove('theme-obsidian', 'theme-studio', 'theme-paper');
    this.overlay.classList.add(`theme-${this.theme}`);
    const label = THEME_LABELS[this.theme] || 'Obsidiana';
    if (this.themeBtn) this.themeBtn.textContent = label;
    const rmTheme = document.getElementById('rmThemeVal');
    if (rmTheme) rmTheme.textContent = label;
  }

  cycleTheme() {
    this.theme = VALID_THEMES[(VALID_THEMES.indexOf(this.theme) + 1) % VALID_THEMES.length];
    localStorage.setItem(THEME_KEY, this.theme);
    this._applyTheme();
    haptic(6);
    this._flashHudPill(`Fondo: ${THEME_LABELS[this.theme]}`);
  }

  _closeMoreMenu() {
    if (!this.moreMenu) return;
    this.moreMenu.classList.add('hidden');
    this.moreBtn?.setAttribute('aria-expanded', 'false');
  }

  _hideOverlayCards() {
    this.errorCard?.classList.add('hidden');
    this.endCard?.classList.add('hidden');
  }

  _showErrorCard(pageIdx) {
    if (!this.errorCard) return;
    this.spinner.classList.add('hidden');
    document.getElementById('readerErrorTitle').textContent = `No se pudo cargar la página ${pageIdx + 1}`;
    this.errorCard.classList.remove('hidden');
  }

  _showEndCard() {
    if (!this.comic || !this.endCard) return;
    this._closeMoreMenu();
    this.errorCard?.classList.add('hidden');
    this.overlay.classList.remove('hud-hidden');

    document.getElementById('readerEndTitle').textContent = `Terminaste "${this.comic.title}"`;
    document.getElementById('readerEndSub').textContent = `${this.comic.pageCount} páginas leídas · ${this.comic.series || this.comic.format}`;

    const nextComic = this.getNextComic ? this.getNextComic(this.comic) : null;
    this._nextComicRef = nextComic || null;
    const prevWrap = document.getElementById('readerNextPreview');
    const openNextBtn = document.getElementById('readerOpenNextBtn');

    if (nextComic) {
      document.getElementById('readerNextCover').src = nextComic.coverUrl;
      document.getElementById('readerNextCover').alt = nextComic.title;
      document.getElementById('readerNextTitle').textContent = nextComic.title;
      document.getElementById('readerNextMeta').textContent = [
        nextComic.volume ? `Vol. ${nextComic.volume}` : '',
        nextComic.issueNumber ? `#${nextComic.issueNumber}` : '',
        `${nextComic.pageCount} págs`,
      ]
        .filter(Boolean)
        .join(' · ');
      prevWrap.classList.remove('hidden');
      openNextBtn.classList.remove('hidden');
    } else {
      prevWrap.classList.add('hidden');
      openNextBtn.classList.add('hidden');
    }

    haptic(12);
    this.endCard.classList.remove('hidden');
  }

  _targetWidthBucket() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const vw = window.innerWidth || 1024;
    if (this.fitMode === 'original' || this.zoom > 150) return 2400;
    if (vw * dpr <= 1150) return 1200;
    return 1800;
  }

  _pageUrl(index, { priority = 'high', width = null, bust = false } = {}) {
    const w = width || this._targetWidthBucket();
    const base = `/api/comics/${encodeURIComponent(this.comic.id)}/pages/${index}`;
    const params = [`w=${w}`];
    if (priority === 'low') params.push('priority=low');
    if (bust) params.push(`r=${Date.now()}`);
    return `${base}?${params.join('&')}`;
  }

  _cacheKey(index, width = null) {
    const w = width || this._targetWidthBucket();
    return `${this.comic?.id || ''}:${w}:${index}`;
  }

  _loadPageImage(index, { priority = 'high', forceReload = false } = {}) {
    if (!this.comic || index < 0 || index >= this.comic.pageCount) return null;
    const width = this._targetWidthBucket();
    const key = this._cacheKey(index, width);
    if (forceReload) {
      this.imgCache.delete(key);
    }
    const existing = this.imgCache.get(key);
    if (existing && !existing.error) {
      this.imgCache.delete(key);
      this.imgCache.set(key, existing);
      return existing;
    }

    const url = this._pageUrl(index, { priority, width, bust: forceReload });
    const img = new Image();
    img.decoding = 'async';
    try {
      img.fetchPriority = priority === 'high' ? 'high' : 'low';
    } catch {}

    const entry = {
      key,
      index,
      url,
      img,
      ready: false,
      error: false,
      promise: null,
    };

    entry.promise = new Promise((resolve) => {
      const done = (ok) => {
        entry.ready = ok;
        entry.error = !ok;
        resolve(entry);
      };
      img.onload = () => {
        if (typeof img.decode === 'function') {
          img.decode().then(() => done(true), () => done(true));
        } else {
          done(true);
        }
      };
      img.onerror = () => done(false);
      img.src = url;
    });

    this.imgCache.set(key, entry);
    while (this.imgCache.size > IMAGE_CACHE_LIMIT) {
      const oldestKey = this.imgCache.keys().next().value;
      this.imgCache.delete(oldestKey);
    }
    return entry;
  }

  _getCachedEntry(index) {
    const key = this._cacheKey(index);
    const e = this.imgCache.get(key);
    return e && e.ready && !e.error ? e : null;
  }

  _preloadAround(idx) {
    if (!this.comic) return;
    const total = this.comic.pageCount;
    const token = ++this.prefetchToken;
    const comicId = this.comic.id;

    const current = this._loadPageImage(idx, { priority: 'high' });
    const runPrefetch = async () => {
      if (current && !current.ready) await current.promise;
      if (token !== this.prefetchToken || !this.comic || this.comic.id !== comicId) return;

      const order = [idx + 1, idx + 2, idx - 1, idx + 3];
      for (const p of order) {
        if (token !== this.prefetchToken || !this.comic || this.comic.id !== comicId) return;
        if (p < 0 || p >= total) continue;
        const entry = this._loadPageImage(p, { priority: 'low' });
        if (entry && !entry.ready) {
          await entry.promise;
        }
      }
    };
    runPrefetch().catch(() => {});
  }

  open(comic, startPage = null, { fromHistory = false } = {}) {
    if (!comic || !comic.pageCount) return;
    const wasOpen = this.isOpen();
    this.comic = comic;
    this.rtl = comic.readingDirection === 'rtl';
    this.zoom = 100;
    this.panX = 0;
    this.panY = 0;
    this.imgCache.clear();
    this.prefetchToken++;
    this._hideOverlayCards();
    this._closeMoreMenu();
    this.overlay.classList.remove('hud-hidden');
    this.overlay.style.setProperty('--reader-accent', comic.dominantColor || '#e8412f');

    const saved = getComicProgress(comic.id);
    const initial = startPage !== null ? startPage : saved ? saved.page : 0;
    this.pageIndex = Math.max(0, Math.min(comic.pageCount - 1, initial));

    this.titleEl.textContent = comic.title;
    const subParts = [];
    if (comic.series) subParts.push(comic.series);
    if (comic.issueNumber) subParts.push(`#${comic.issueNumber}`);
    if (comic.storyArc) subParts.push(comic.storyArc);
    subParts.push(comic.format);
    this.subEl.textContent = subParts.join(' · ');

    const dlUrl = `/api/comics/${encodeURIComponent(comic.id)}/download`;
    this.downloadBtn.href = dlUrl;
    this.downloadBtn.setAttribute('download', comic.originalFilename || 'comic');
    const rmDl = document.getElementById('rmDownloadBtn');
    if (rmDl) {
      rmDl.href = dlUrl;
      rmDl.setAttribute('download', comic.originalFilename || 'comic');
    }

    this.slider.min = '1';
    this.slider.max = String(comic.pageCount);

    this._syncButtons();
    this.syncOfflineButton();
    document.body.classList.add('reader-open');
    this.overlay.classList.remove('hidden');
    this.renderCurrentMode();

    // Show subtle 1-time tap-zone onboarding in page-turn modes
    if (this.readMode !== 'scroll' && !localStorage.getItem(HINT_KEY) && this.gestureHint) {
      localStorage.setItem(HINT_KEY, '1');
      this.gestureHint.classList.remove('hidden');
      clearTimeout(this.hintTimer);
      this.hintTimer = setTimeout(() => this.gestureHint.classList.add('hidden'), 3200);
    }

    if (!wasOpen) {
      this.onOpen?.(comic, { fromHistory });
    }
    requestAnimationFrame(() => this.canvas.focus({ preventScroll: true }));
  }

  close({ fromHistory = false } = {}) {
    if (!this.isOpen()) return;
    clearTimeout(this.sliderTimer);
    clearTimeout(this.pendingTapTimer);
    clearTimeout(this.hintTimer);
    this.prefetchToken++;
    if (this.finishTurnNow) this.finishTurnNow(false);
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
    }
    this._cleanupScrollMode();
    this._hideOverlayCards();
    this._closeMoreMenu();
    this.overlay.classList.add('hidden');
    document.body.classList.remove('reader-open');
    this.stage.innerHTML = '';
    this.curlNodes = null;
    this.slideNodes = null;
    this.spreadNodes = null;
    this.imgCache.clear();
    const closedComic = this.comic;
    this.comic = null;
    this.onClose?.(closedComic, { fromHistory });
  }

  syncOfflineButton() {
    if (!this.comic || !this.offlineManager) return;
    const id = this.comic.id;
    const saved = this.offlineManager.isSaved(id);
    const prog = this.offlineManager.getProgress(id);

    const text = prog ? `${prog.pct}%` : saved ? '✓ Offline' : 'Offline';
    if (this.offlineBtn) {
      this.offlineBtn.classList.toggle('active', saved);
      this.offlineBtn.textContent = text;
      this.offlineBtn.title = prog
        ? `Descargando (${prog.done}/${prog.total})`
        : saved
          ? 'Guardado offline (tocá para quitar)'
          : 'Descargar para leer sin conexión';
    }
    const rmOff = document.getElementById('rmOfflineVal');
    if (rmOff) rmOff.textContent = prog ? `${prog.pct}%` : saved ? '✓ Guardado' : 'Guardar';
  }

  _syncButtons() {
    const modeLabels = { curl: 'Hoja 3D', slide: 'Deslizar', scroll: 'Scroll', spread: 'Pliego' };
    this.modeBtn.textContent = modeLabels[this.readMode] || 'Hoja 3D';
    this.modeBtn.classList.toggle('active', this.readMode === 'curl' || this.readMode === 'slide');

    const dirLabel = this.rtl ? 'Manga RTL' : 'LTR';
    if (this.dirBtn) {
      this.dirBtn.textContent = dirLabel;
      this.dirBtn.classList.toggle('active', this.rtl);
    }
    const rmDir = document.getElementById('rmDirVal');
    if (rmDir) rmDir.textContent = dirLabel;

    const fitNames = { height: 'Alto', width: 'Ancho', original: 'Original' };
    if (this.fitBtn) this.fitBtn.textContent = fitNames[this.fitMode];
    const rmFit = document.getElementById('rmFitVal');
    if (rmFit) rmFit.textContent = fitNames[this.fitMode];

    this.zoomLabel.textContent = `${Math.round(this.zoom)}%`;
  }

  cycleReadMode() {
    this.readMode = VALID_MODES[(VALID_MODES.indexOf(this.readMode) + 1) % VALID_MODES.length];
    localStorage.setItem(MODE_KEY, this.readMode);
    this.zoom = 100;
    this.panX = 0;
    this.panY = 0;
    haptic(8);
    this._syncButtons();
    const names = { curl: 'Hoja 3D', slide: 'Deslizar', scroll: 'Scroll continuo', spread: 'Pliego doble' };
    this._flashHudPill(`Modo: ${names[this.readMode]}`);
    this.renderCurrentMode();
  }

  toggleDirection() {
    this.rtl = !this.rtl;
    haptic(6);
    this._syncButtons();
    this._flashHudPill(this.rtl ? 'Lectura: Manga (Der → Izq)' : 'Lectura: Occidental (Izq → Der)');
    if (this.readMode !== 'scroll') this.renderCurrentMode();
  }

  cycleFitMode() {
    const order = ['height', 'width', 'original'];
    this.fitMode = order[(order.indexOf(this.fitMode) + 1) % order.length];
    this.zoom = 100;
    this.panX = 0;
    this.panY = 0;
    this._syncButtons();
    const labels = { height: 'Ajustar al alto', width: 'Ajustar al ancho', original: 'Tamaño original' };
    this._flashHudPill(labels[this.fitMode]);
    this._applyZoomAndFit();
    if (this.fitMode === 'original' && this.readMode !== 'scroll') {
      this.renderCurrentMode();
    }
  }

  adjustZoom(delta) {
    const prevBucket = this._targetWidthBucket();
    this.zoom = Math.max(100, Math.min(280, this.zoom + delta));
    if (this.zoom <= 101) {
      this.zoom = 100;
      this.panX = 0;
      this.panY = 0;
    }
    this._clampPan();
    this._syncButtons();
    this._applyZoomAndFit();
    this._flashHudPill(`Zoom ${Math.round(this.zoom)}%`);
    if (this._targetWidthBucket() !== prevBucket && this.readMode !== 'scroll') {
      this._preloadAround(this.pageIndex);
    }
  }

  _clampPan() {
    if (this.zoom <= 100) {
      this.panX = 0;
      this.panY = 0;
      return;
    }
    const cw = this.canvas.clientWidth || window.innerWidth;
    const ch = this.canvas.clientHeight || window.innerHeight;
    const scale = this.zoom / 100;
    const maxX = Math.max(80, (scale - 1) * cw * 0.55);
    const maxY = Math.max(80, (scale - 1) * ch * 0.55);
    this.panX = Math.max(-maxX, Math.min(maxX, this.panX));
    this.panY = Math.max(-maxY, Math.min(maxY, this.panY));
  }

  _updateCanvasScrollability() {
    const isScrollMode = this.readMode === 'scroll';
    const allowVerticalOverflow = !isScrollMode && this.zoom <= 100 && (this.fitMode === 'width' || this.fitMode === 'original');
    this.canvas.classList.toggle('mode-scroll', isScrollMode);
    this.canvas.classList.toggle('allow-scroll-y', allowVerticalOverflow);
  }

  _applyZoomAndFit() {
    this._updateCanvasScrollability();
    const target = this.stage.querySelector('.book-stage, .slide-stage, .spread-stage, .scroll-strip');
    if (!target) return;
    target.classList.remove('fit-height', 'fit-width', 'fit-original');
    target.classList.add(`fit-${this.fitMode}`);
    if (this.readMode !== 'scroll') {
      if (this.zoom <= 100) {
        target.style.transform = '';
      } else {
        this._clampPan();
        target.style.transform = `translate3d(${this.panX.toFixed(1)}px, ${this.panY.toFixed(1)}px, 0) scale(${(this.zoom / 100).toFixed(3)})`;
      }
    }
  }

  _cleanupScrollMode() {
    if (this.scrollObserver) {
      this.scrollObserver.disconnect();
      this.scrollObserver = null;
    }
    this.scrollPageNodes = [];
  }

  _updateCounter(text) {
    this.slider.value = String(this.pageIndex + 1);
    this.counter.textContent = text || `${this.pageIndex + 1} / ${this.comic.pageCount}`;
    saveProgressDebounced(this.comic.id, this.pageIndex, this.comic.pageCount, (id, prog) => {
      this.onProgressChange?.(id, prog);
    });
  }

  _assignImage(imgEl, pageIdx, { showSpinner = false, priority = 'high', forceReload = false } = {}) {
    if (!this.comic || pageIdx < 0 || pageIdx >= this.comic.pageCount) {
      imgEl.removeAttribute('src');
      imgEl.style.visibility = 'hidden';
      return;
    }
    imgEl.style.visibility = '';
    const cached = forceReload ? null : this._getCachedEntry(pageIdx);
    const cid = this.comic.id;

    if (cached) {
      if (imgEl.getAttribute('src') !== cached.url) imgEl.src = cached.url;
      if (showSpinner) {
        this.spinner.classList.add('hidden');
        this.errorCard?.classList.add('hidden');
      }
      return;
    }

    const entry = this._loadPageImage(pageIdx, { priority, forceReload });
    if (showSpinner) {
      this.errorCard?.classList.add('hidden');
      this.spinner.classList.remove('hidden');
    }
    if (entry && imgEl.getAttribute('src') !== entry.url) {
      imgEl.src = entry.url;
    }
    if (showSpinner && entry) {
      entry.promise.then((res) => {
        if (!this.comic || this.comic.id !== cid) return;
        if (this.pageIndex === pageIdx) {
          this.spinner.classList.add('hidden');
          if (res.error) {
            this._showErrorCard(pageIdx);
          } else {
            this.errorCard?.classList.add('hidden');
          }
        }
      });
    }
  }

  retryCurrentPage() {
    if (!this.comic) return;
    this.errorCard?.classList.add('hidden');
    this.imgCache.delete(this._cacheKey(this.pageIndex));
    if (this.readMode === 'curl' && this.curlNodes) {
      this._assignImage(this.curlNodes.frontImg, this.pageIndex, { showSpinner: true, priority: 'high', forceReload: true });
      this._assignImage(this.curlNodes.backMirror, this.pageIndex, { showSpinner: false, priority: 'high' });
    } else if (this.readMode === 'slide' && this.slideNodes) {
      this._assignImage(this.slideNodes.center.img, this.pageIndex, { showSpinner: true, priority: 'high', forceReload: true });
    } else if (this.readMode === 'spread') {
      this._renderSpreadMode(true);
    } else {
      this.renderCurrentMode();
    }
  }

  renderCurrentMode() {
    if (!this.comic) return;
    if (this.finishTurnNow) this.finishTurnNow(false);
    this._cleanupScrollMode();
    this._hideOverlayCards();
    this.isTurning = false;
    this.curlNodes = null;
    this.slideNodes = null;
    this.spreadNodes = null;
    this._updateCanvasScrollability();

    if (this.readMode === 'scroll') {
      this._renderScrollMode();
    } else if (this.readMode === 'spread') {
      this._renderSpreadMode();
    } else if (this.readMode === 'slide') {
      this._renderSlideMode();
    } else {
      this._renderCurlMode();
    }
  }

  // ==================== MODE 1: SMOOTH 3D PAGE CURL ====================

  _ensureCurlStage() {
    if (this.curlNodes && this.stage.contains(this.curlNodes.book)) {
      this.curlNodes.book.classList.toggle('is-rtl', this.rtl);
      return this.curlNodes;
    }

    const book = document.createElement('div');
    book.className = `book-stage fit-${this.fitMode}${this.rtl ? ' is-rtl' : ''}`;

    const under = document.createElement('div');
    under.className = 'book-sheet sheet-under';
    const underImg = document.createElement('img');
    underImg.alt = '';
    underImg.decoding = 'async';
    const underShadow = document.createElement('div');
    underShadow.className = 'sheet-cast-shadow';
    under.append(underImg, underShadow);

    const top = document.createElement('div');
    top.className = 'book-sheet sheet-top';

    const frontFace = document.createElement('div');
    frontFace.className = 'sheet-face sheet-front';
    const frontImg = document.createElement('img');
    frontImg.decoding = 'async';
    const sheen = document.createElement('div');
    sheen.className = 'sheet-sheen';
    const gutter = document.createElement('div');
    gutter.className = 'sheet-gutter';
    frontFace.append(frontImg, sheen, gutter);

    const backFace = document.createElement('div');
    backFace.className = 'sheet-face sheet-back';
    const backMirror = document.createElement('img');
    backMirror.className = 'sheet-back-mirror';
    backMirror.alt = '';
    backMirror.decoding = 'async';
    backFace.appendChild(backMirror);

    top.append(frontFace, backFace);

    const fxCanvas = document.createElement('canvas');
    fxCanvas.className = 'curl-fx-canvas';
    fxCanvas.style.cssText =
      'position:absolute;inset:0;width:100%;height:100%;z-index:6;pointer-events:none;display:none;';

    book.append(under, top, fxCanvas);

    this.stage.innerHTML = '';
    this.stage.appendChild(book);

    this.curlNodes = { book, under, underImg, underShadow, top, frontImg, backMirror, sheen, fxCanvas };
    return this.curlNodes;
  }

  _hideCurlFx() {
    if (!this.curlNodes) return;
    if (this.curlAnimRaf) {
      cancelAnimationFrame(this.curlAnimRaf);
      this.curlAnimRaf = null;
    }
    this.curlNodes.fxCanvas.style.display = 'none';
    this.curlNodes.top.style.opacity = '';
    this.curlNodes.under.style.opacity = '';
  }

  _drawCurlFrame(progress, grabY = 0.72) {
    if (!this.curlNodes) return;
    const nodes = this.curlNodes;
    nodes.fxCanvas.style.display = 'block';
    nodes.top.style.opacity = '0';
    nodes.under.style.opacity = '0';
    renderCylindricalPageCurl(nodes.fxCanvas, nodes.frontImg, nodes.underImg, progress, grabY, this.rtl);
  }

  _syncCurlState() {
    const total = this.comic.pageCount;
    const nodes = this._ensureCurlStage();
    this._hideCurlFx();
    this._hideOverlayCards();
    this._updateCounter(`${this.pageIndex + 1} / ${total}`);

    nodes.top.style.transition = 'none';
    nodes.top.style.transform = 'rotateY(0deg)';
    nodes.top.classList.remove('is-turning');
    nodes.underShadow.style.transition = 'none';
    nodes.underShadow.style.opacity = '1';
    nodes.sheen.style.transition = 'none';
    nodes.sheen.style.opacity = '0';

    nodes.frontImg.alt = `Página ${this.pageIndex + 1} de ${total}`;
    this._assignImage(nodes.frontImg, this.pageIndex, { showSpinner: true, priority: 'high' });
    this._assignImage(nodes.backMirror, this.pageIndex, { showSpinner: false, priority: 'high' });

    if (this.pageIndex + 1 < total) {
      this._assignImage(nodes.underImg, this.pageIndex + 1, { showSpinner: false, priority: 'low' });
    } else {
      nodes.underImg.removeAttribute('src');
      nodes.underImg.style.visibility = 'hidden';
    }

    this._applyZoomAndFit();
    if (this.canvas.classList.contains('allow-scroll-y')) {
      this.canvas.scrollTop = 0;
    }
    this._preloadAround(this.pageIndex);
  }

  _renderCurlMode() {
    this._syncCurlState();
  }

  _animateCurlCanvas(fromP, toP, durationMs, grabY, onComplete) {
    if (this.curlAnimRaf) {
      cancelAnimationFrame(this.curlAnimRaf);
      this.curlAnimRaf = null;
    }
    const startTime = performance.now();
    const easeOut = (t) => 1 - Math.pow(1 - t, 2.8);

    const step = (now) => {
      const raw = Math.min(1, (now - startTime) / Math.max(1, durationMs));
      const p = fromP + (toP - fromP) * easeOut(raw);
      this._drawCurlFrame(p, grabY);
      if (raw < 1) {
        this.curlAnimRaf = requestAnimationFrame(step);
      } else {
        this.curlAnimRaf = null;
        onComplete();
      }
    };
    this.curlAnimRaf = requestAnimationFrame(step);
  }

  _animateCurlTurn(direction) {
    if (!this.comic) return;
    if (this.isTurning && this.finishTurnNow) this.finishTurnNow(true);

    const total = this.comic.pageCount;
    const targetIdx = this.pageIndex + direction;
    if (targetIdx >= total) {
      this._showEndCard();
      return;
    }
    if (targetIdx < 0) return;

    const nodes = this._ensureCurlStage();
    this._hideOverlayCards();
    this.isTurning = true;
    haptic(7);

    let doneCalled = false;
    const finish = (commit) => {
      if (doneCalled) return;
      doneCalled = true;
      this._hideCurlFx();
      this.finishTurnNow = null;
      this.isTurning = false;
      if (commit) this.pageIndex = targetIdx;
      this._syncCurlState();
    };
    this.finishTurnNow = finish;

    const durationMs = 360;
    const naturalGrabY = 0.72;

    if (direction > 0) {
      this._assignImage(nodes.underImg, targetIdx, { showSpinner: false, priority: 'high' });
      nodes.top.classList.add('is-turning');
      this._animateCurlCanvas(0.01, 1, durationMs, naturalGrabY, () => finish(true));
    } else {
      this._assignImage(nodes.underImg, this.pageIndex, { showSpinner: false, priority: 'high' });
      this._assignImage(nodes.frontImg, targetIdx, { showSpinner: false, priority: 'high' });
      this._assignImage(nodes.backMirror, targetIdx, { showSpinner: false, priority: 'high' });
      nodes.top.classList.add('is-turning');
      this._animateCurlCanvas(0.99, 0, durationMs, naturalGrabY, () => finish(true));
    }
  }

  // ==================== MODE 2: ULTRA-FAST 1:1 SLIDE CAROUSEL ====================

  _ensureSlideStage() {
    if (this.slideNodes && this.stage.contains(this.slideNodes.wrap)) return this.slideNodes;
    const wrap = document.createElement('div');
    wrap.className = `slide-stage fit-${this.fitMode}`;

    const track = document.createElement('div');
    track.className = 'slide-track';

    const makeSlot = (cls) => {
      const slot = document.createElement('div');
      slot.className = `slide-slot ${cls}`;
      const img = document.createElement('img');
      img.decoding = 'async';
      slot.appendChild(img);
      return { slot, img };
    };

    const left = makeSlot('slot-left');
    const center = makeSlot('slot-center');
    const right = makeSlot('slot-right');

    track.append(left.slot, center.slot, right.slot);
    wrap.appendChild(track);
    this.stage.innerHTML = '';
    this.stage.appendChild(wrap);

    this.slideNodes = { wrap, track, left, center, right };
    return this.slideNodes;
  }

  _syncSlideState() {
    const total = this.comic.pageCount;
    const nodes = this._ensureSlideStage();
    this._hideOverlayCards();
    this._updateCounter(`${this.pageIndex + 1} / ${total}`);

    nodes.track.style.transition = 'none';
    nodes.track.style.transform = 'translate3d(0px, 0px, 0px)';

    const leftIdx = this.rtl ? this.pageIndex + 1 : this.pageIndex - 1;
    const rightIdx = this.rtl ? this.pageIndex - 1 : this.pageIndex + 1;

    nodes.center.img.alt = `Página ${this.pageIndex + 1} de ${total}`;
    this._assignImage(nodes.center.img, this.pageIndex, { showSpinner: true, priority: 'high' });
    this._assignImage(nodes.left.img, leftIdx, { showSpinner: false, priority: 'low' });
    this._assignImage(nodes.right.img, rightIdx, { showSpinner: false, priority: 'low' });

    this._applyZoomAndFit();
    if (this.canvas.classList.contains('allow-scroll-y')) this.canvas.scrollTop = 0;
    this._preloadAround(this.pageIndex);
  }

  _renderSlideMode() {
    this._syncSlideState();
  }

  _animateSlideTurn(direction) {
    if (!this.comic) return;
    if (this.isTurning && this.finishTurnNow) this.finishTurnNow(true);
    const total = this.comic.pageCount;
    const targetIdx = this.pageIndex + direction;
    if (targetIdx >= total) {
      this._showEndCard();
      return;
    }
    if (targetIdx < 0) return;

    const nodes = this._ensureSlideStage();
    this._hideOverlayCards();
    this.isTurning = true;
    haptic(6);

    const w = this.canvas.clientWidth || window.innerWidth;
    const visualDir = this.rtl ? -direction : direction;
    const durationMs = 240;
    let doneCalled = false;
    let timer = null;

    const finish = (commit) => {
      if (doneCalled) return;
      doneCalled = true;
      clearTimeout(timer);
      nodes.track.removeEventListener('transitionend', onEnd);
      this.finishTurnNow = null;
      this.isTurning = false;
      if (commit) this.pageIndex = targetIdx;
      this._syncSlideState();
    };
    const onEnd = (ev) => {
      if (ev.target === nodes.track && ev.propertyName === 'transform') finish(true);
    };
    this.finishTurnNow = finish;

    nodes.track.style.transition = `transform ${durationMs}ms cubic-bezier(0.22, 1, 0.36, 1)`;
    nodes.track.addEventListener('transitionend', onEnd);
    requestAnimationFrame(() => {
      nodes.track.style.transform = `translate3d(${-visualDir * w}px, 0px, 0px)`;
    });
    timer = setTimeout(() => finish(true), durationMs + 50);
  }

  // ==================== MODE 3: VIRTUALIZED CONTINUOUS PAPER SCROLL ====================

  _hydrateScrollWindow(centerIdx) {
    if (!this.comic || !this.scrollPageNodes.length) return;
    const total = this.scrollPageNodes.length;
    const loadMin = Math.max(0, centerIdx - 3);
    const loadMax = Math.min(total - 1, centerIdx + 5);
    const unloadDist = 14;

    for (let i = 0; i < total; i++) {
      const wrap = this.scrollPageNodes[i];
      const img = wrap._img;
      if (!img) continue;

      if (i >= loadMin && i <= loadMax) {
        if (!img.getAttribute('src')) {
          wrap.classList.add('is-loading');
          const prio = Math.abs(i - centerIdx) <= 1 ? 'high' : 'low';
          img.src = this._pageUrl(i, { priority: prio });
        }
      } else if (Math.abs(i - centerIdx) > unloadDist && img.getAttribute('src')) {
        const h = wrap.offsetHeight;
        if (h > 120) wrap.style.minHeight = `${h}px`;
        img.removeAttribute('src');
        wrap.classList.add('is-loading');
      }
    }
  }

  _renderScrollMode() {
    const total = this.comic.pageCount;
    this._updateCounter(`${this.pageIndex + 1} / ${total}`);
    this.spinner.classList.add('hidden');

    const strip = document.createElement('div');
    strip.className = `scroll-strip fit-${this.fitMode}`;

    const ratio =
      this.comic.coverWidth && this.comic.coverHeight
        ? Math.max(0.45, Math.min(1.6, this.comic.coverWidth / this.comic.coverHeight))
        : 0.66;
    const estWidth = Math.min(940, (this.canvas.clientWidth || window.innerWidth) - 24);
    const estHeight = Math.round(estWidth / ratio);

    this.scrollPageNodes = [];
    const frag = document.createDocumentFragment();
    for (let i = 0; i < total; i++) {
      const wrap = document.createElement('div');
      wrap.className = 'scroll-page-sheet is-loading';
      wrap.dataset.pageIndex = String(i);
      wrap.style.minHeight = `${Math.max(320, Math.min(estHeight, 1200))}px`;

      const img = document.createElement('img');
      img.alt = `Página ${i + 1} de ${total}`;
      img.decoding = 'async';
      img.onload = () => {
        wrap.classList.remove('is-loading', 'has-error');
        if (img.naturalHeight > 0) wrap.style.minHeight = '';
      };
      img.onerror = () => {
        wrap.classList.remove('is-loading');
        wrap.classList.add('has-error');
      };

      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn btn-secondary scroll-retry-btn';
      retryBtn.textContent = `Reintentar pág. ${i + 1}`;
      retryBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        wrap.classList.remove('has-error');
        wrap.classList.add('is-loading');
        img.src = this._pageUrl(i, { priority: 'high', bust: true });
      });

      const num = document.createElement('span');
      num.className = 'scroll-page-num';
      num.textContent = `${i + 1} / ${total}`;

      wrap._img = img;
      wrap.append(img, retryBtn, num);
      this.scrollPageNodes.push(wrap);
      frag.appendChild(wrap);
    }

    // Inline end-of-issue footer inside scroll mode too!
    const endFooter = document.createElement('div');
    endFooter.className = 'scroll-end-footer';
    const nextComic = this.getNextComic ? this.getNextComic(this.comic) : null;
    if (nextComic) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-primary btn-lg';
      btn.textContent = `Siguiente: ${nextComic.title} →`;
      btn.addEventListener('click', () => this.open(nextComic, 0));
      endFooter.appendChild(btn);
    } else {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-secondary';
      btn.textContent = 'Fin del ejemplar · Volver a biblioteca';
      btn.addEventListener('click', () => this.close());
      endFooter.appendChild(btn);
    }
    frag.appendChild(endFooter);

    strip.appendChild(frag);
    this.stage.innerHTML = '';
    this.stage.appendChild(strip);

    this._hydrateScrollWindow(this.pageIndex);

    this.scrollObserver = new IntersectionObserver(
      (entries) => {
        let bestIdx = null;
        let bestRatio = 0;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const idx = Number(entry.target.dataset.pageIndex);
          if (entry.intersectionRatio >= bestRatio) {
            bestRatio = entry.intersectionRatio;
            bestIdx = idx;
          }
        }
        if (bestIdx !== null) {
          this._hydrateScrollWindow(bestIdx);
          if (!this.ignoreScrollSync && bestIdx !== this.pageIndex) {
            this.pageIndex = bestIdx;
            this._updateCounter(`${this.pageIndex + 1} / ${total}`);
          }
        }
      },
      { root: this.canvas, rootMargin: '600px 0px', threshold: [0.05, 0.25, 0.55] },
    );

    this.scrollPageNodes.forEach((node) => this.scrollObserver.observe(node));

    if (this.pageIndex > 0) {
      requestAnimationFrame(() => {
        const targetNode = this.scrollPageNodes[this.pageIndex];
        if (targetNode) {
          this.ignoreScrollSync = true;
          targetNode.scrollIntoView({ behavior: 'instant', block: 'start' });
          setTimeout(() => {
            this.ignoreScrollSync = false;
          }, 250);
        }
      });
    } else {
      this.canvas.scrollTop = 0;
    }
  }

  // ==================== MODE 4: DOUBLE-PAGE SPREAD ====================

  _ensureSpreadStage() {
    if (this.spreadNodes && this.stage.contains(this.spreadNodes.spread)) return this.spreadNodes;
    const spread = document.createElement('div');
    spread.className = `spread-stage fit-${this.fitMode}`;

    const leaf1 = document.createElement('div');
    leaf1.className = 'spread-leaf leaf-first';
    const img1 = document.createElement('img');
    img1.decoding = 'async';
    leaf1.appendChild(img1);

    const leaf2 = document.createElement('div');
    leaf2.className = 'spread-leaf leaf-second';
    const img2 = document.createElement('img');
    img2.decoding = 'async';
    leaf2.appendChild(img2);

    const crease = document.createElement('div');
    crease.className = 'spread-crease';

    spread.append(leaf1, leaf2, crease);
    this.stage.innerHTML = '';
    this.stage.appendChild(spread);

    this.spreadNodes = { spread, leaf1, img1, leaf2, img2, crease };
    return this.spreadNodes;
  }

  _renderSpreadMode(forceReload = false) {
    const total = this.comic.pageCount;
    const showTwo = this.pageIndex > 0 && this.pageIndex + 1 < total;
    this._hideOverlayCards();
    this._updateCounter(
      showTwo ? `${this.pageIndex + 1}–${this.pageIndex + 2} / ${total}` : `${this.pageIndex + 1} / ${total}`,
    );

    const nodes = this._ensureSpreadStage();
    nodes.spread.classList.toggle('rtl', this.rtl);
    nodes.spread.classList.toggle('is-double', showTwo);
    nodes.leaf2.classList.toggle('hidden', !showTwo);
    nodes.crease.classList.toggle('hidden', !showTwo);

    nodes.img1.alt = `Página ${this.pageIndex + 1} de ${total}`;
    this._assignImage(nodes.img1, this.pageIndex, { showSpinner: true, priority: 'high', forceReload });

    if (showTwo) {
      nodes.img2.alt = `Página ${this.pageIndex + 2} de ${total}`;
      this._assignImage(nodes.img2, this.pageIndex + 1, { showSpinner: false, priority: 'high', forceReload });
    } else {
      nodes.img2.removeAttribute('src');
    }

    this._applyZoomAndFit();
    if (this.canvas.classList.contains('allow-scroll-y')) this.canvas.scrollTop = 0;
    this._preloadAround(this.pageIndex + (showTwo ? 1 : 0));
  }

  // ==================== NAVIGATION ====================

  next() {
    if (!this.comic) return;
    if (this.readMode === 'scroll') {
      if (this.pageIndex >= this.comic.pageCount - 1) {
        this._showEndCard();
      } else {
        this.goToPage(Math.min(this.comic.pageCount - 1, this.pageIndex + 1));
      }
      return;
    }
    if (this.readMode === 'curl') {
      this._animateCurlTurn(1);
      return;
    }
    if (this.readMode === 'slide') {
      this._animateSlideTurn(1);
      return;
    }
    const step = this.pageIndex === 0 ? 1 : 2;
    if (this.pageIndex + step >= this.comic.pageCount) {
      this._showEndCard();
      return;
    }
    haptic(7);
    this.pageIndex = Math.min(this.comic.pageCount - 1, this.pageIndex + step);
    this._renderSpreadMode();
  }

  prev() {
    if (!this.comic) return;
    if (!this.endCard.classList.contains('hidden')) {
      this.endCard.classList.add('hidden');
      return;
    }
    if (this.readMode === 'scroll') {
      this.goToPage(Math.max(0, this.pageIndex - 1));
      return;
    }
    if (this.readMode === 'curl') {
      this._animateCurlTurn(-1);
      return;
    }
    if (this.readMode === 'slide') {
      this._animateSlideTurn(-1);
      return;
    }
    const prevIdx = this.pageIndex > 1 ? Math.max(0, this.pageIndex - 2) : Math.max(0, this.pageIndex - 1);
    if (prevIdx !== this.pageIndex) {
      haptic(7);
      this.pageIndex = prevIdx;
      this._renderSpreadMode();
    }
  }

  goToPage(idx) {
    if (!this.comic) return;
    this._hideOverlayCards();
    const clamped = Math.max(0, Math.min(this.comic.pageCount - 1, idx));
    this.pageIndex = clamped;
    if (this.readMode === 'scroll') {
      this._updateCounter(`${this.pageIndex + 1} / ${this.comic.pageCount}`);
      this._hydrateScrollWindow(clamped);
      const node = this.scrollPageNodes[clamped];
      if (node) {
        this.ignoreScrollSync = true;
        node.scrollIntoView({ behavior: 'instant', block: 'start' });
        setTimeout(() => {
          this.ignoreScrollSync = false;
        }, 300);
      }
      return;
    }
    if (this.readMode === 'curl') {
      if (this.finishTurnNow) this.finishTurnNow(false);
      this._syncCurlState();
      return;
    }
    if (this.readMode === 'slide') {
      if (this.finishTurnNow) this.finishTurnNow(false);
      this._syncSlideState();
      return;
    }
    this._renderSpreadMode();
  }

  // ==================== INTERACTIVE TOUCH / DRAG / PINCH ====================

  _bindGestureHandlers() {
    this.canvas.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches.length === 2 && this.readMode !== 'scroll') {
          const dx = e.touches[0].clientX - e.touches[1].clientX;
          const dy = e.touches[0].clientY - e.touches[1].clientY;
          this.pinchStartDist = Math.hypot(dx, dy);
          this.pinchStartZoom = this.zoom;
          this.drag = null;
        }
      },
      { passive: true },
    );

    this.canvas.addEventListener(
      'touchmove',
      (e) => {
        if (e.touches.length === 2 && this.pinchStartDist && this.readMode !== 'scroll') {
          e.preventDefault();
          const dx = e.touches[0].clientX - e.touches[1].clientX;
          const dy = e.touches[0].clientY - e.touches[1].clientY;
          const dist = Math.hypot(dx, dy);
          const nextZoom = Math.max(100, Math.min(280, this.pinchStartZoom * (dist / this.pinchStartDist)));
          if (!this.pinchRaf) {
            this.pinchRaf = requestAnimationFrame(() => {
              this.pinchRaf = null;
              this.zoom = nextZoom <= 102 ? 100 : nextZoom;
              if (this.zoom === 100) {
                this.panX = 0;
                this.panY = 0;
              }
              this.zoomLabel.textContent = `${Math.round(this.zoom)}%`;
              this._applyZoomAndFit();
            });
          }
        }
      },
      { passive: false },
    );

    this.canvas.addEventListener(
      'touchend',
      (e) => {
        if (e.touches.length < 2) this.pinchStartDist = null;
      },
      { passive: true },
    );

    this.canvas.addEventListener('pointerdown', (e) => {
      if (!this.comic || this.pinchStartDist) return;
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      if (e.target.closest('button, a, input, .reader-modal-card, .reader-more-menu')) return;
      this._closeMoreMenu();
      if (this.isTurning && this.finishTurnNow) this.finishTurnNow(true);

      const bookWidth =
        this.readMode === 'curl'
          ? Math.max(260, this.curlNodes?.book?.clientWidth || window.innerWidth)
          : Math.max(260, this.canvas.clientWidth || window.innerWidth);

      this.drag = {
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        dx: 0,
        dy: 0,
        velocityX: 0,
        moved: false,
        mode: null,
        startPanX: this.panX,
        startPanY: this.panY,
        bookWidth,
        progress: 0,
        startScrollTop: this.canvas.scrollTop,
      };
    });

    this.canvas.addEventListener('pointermove', (e) => {
      if (!this.drag || e.pointerId !== this.drag.pointerId) return;
      const d = this.drag;
      d.dx = e.clientX - d.startX;
      d.dy = e.clientY - d.startY;
      d.velocityX = e.clientX - d.lastX;
      d.lastX = e.clientX;
      d.lastY = e.clientY;

      if (!d.moved && Math.hypot(d.dx, d.dy) > 9) {
        d.moved = true;
        if (this.readMode === 'scroll') return;
        if (this.zoom > 105) {
          d.mode = 'pan';
        } else if (Math.abs(d.dx) > Math.abs(d.dy) * 1.15) {
          if (this.readMode === 'curl' && this.curlNodes) {
            const goingForward = this.rtl ? d.dx > 0 : d.dx < 0;
            if (goingForward && this.pageIndex + 1 < this.comic.pageCount) {
              d.mode = 'curl-next';
              this._assignImage(this.curlNodes.underImg, this.pageIndex + 1, { showSpinner: false, priority: 'high' });
              this.curlNodes.top.style.transition = 'none';
              this.curlNodes.underShadow.style.transition = 'none';
              this.curlNodes.sheen.style.transition = 'none';
              this.curlNodes.top.classList.add('is-turning');
            } else if (!goingForward && this.pageIndex > 0) {
              d.mode = 'curl-prev';
              this._assignImage(this.curlNodes.underImg, this.pageIndex, { showSpinner: false, priority: 'high' });
              this._assignImage(this.curlNodes.frontImg, this.pageIndex - 1, { showSpinner: false, priority: 'high' });
              this._assignImage(this.curlNodes.backMirror, this.pageIndex - 1, { showSpinner: false, priority: 'high' });
              this.curlNodes.top.style.transition = 'none';
              this.curlNodes.underShadow.style.transition = 'none';
              this.curlNodes.sheen.style.transition = 'none';
              this.curlNodes.top.classList.add('is-turning');
            }
          } else if (this.readMode === 'slide' && this.slideNodes) {
            d.mode = 'slide';
            this.slideNodes.track.style.transition = 'none';
          } else if (this.readMode === 'spread') {
            d.mode = 'swipe';
          }
        }
      }

      if (!d.mode || this.dragRaf) return;
      this.dragRaf = requestAnimationFrame(() => {
        this.dragRaf = null;
        if (!this.drag || this.drag !== d) return;

        if (d.mode === 'pan') {
          this.panX = d.startPanX + d.dx;
          this.panY = d.startPanY + d.dy;
          this._applyZoomAndFit();
          return;
        }

        if (d.mode === 'slide' && this.slideNodes) {
          let offset = d.dx;
          const atStart = this.pageIndex === 0;
          const atEnd = this.pageIndex >= this.comic.pageCount - 1;
          const pullingPrev = this.rtl ? d.dx < 0 : d.dx > 0;
          if ((atStart && pullingPrev) || (atEnd && !pullingPrev)) offset *= 0.25;
          this.slideNodes.track.style.transform = `translate3d(${offset.toFixed(1)}px, 0px, 0px)`;
          return;
        }

        if ((d.mode === 'curl-next' || d.mode === 'curl-prev') && this.curlNodes) {
          const w = d.bookWidth;
          const bookRect = this.curlNodes.book.getBoundingClientRect();
          const grabY = bookRect.height > 10 ? (d.lastY - bookRect.top) / bookRect.height : 0.72;
          d.grabY = Math.max(0.14, Math.min(0.86, grabY));
          if (d.mode === 'curl-next') {
            const forwardDx = this.rtl ? Math.max(0, d.dx) : Math.max(0, -d.dx);
            const p = Math.max(0, Math.min(1, forwardDx / (w * 0.76)));
            d.progress = p;
            this._drawCurlFrame(p, d.grabY);
          } else {
            const backDx = this.rtl ? Math.max(0, -d.dx) : Math.max(0, d.dx);
            const p = Math.max(0, Math.min(1, backDx / (w * 0.76)));
            d.progress = p;
            this._drawCurlFrame(1 - p, d.grabY);
          }
        }
      });
    });

    const handleCancel = (e) => {
      if (!this.drag || e.pointerId !== this.drag.pointerId) return;
      const d = this.drag;
      this.drag = null;
      if (this.dragRaf) {
        cancelAnimationFrame(this.dragRaf);
        this.dragRaf = null;
      }
      if (d.mode === 'curl-next' || d.mode === 'curl-prev') this._syncCurlState();
      else if (d.mode === 'slide') this._syncSlideState();
    };

    const handlePointerUp = (e) => {
      if (!this.drag || e.pointerId !== this.drag.pointerId) return;
      const d = this.drag;
      this.drag = null;
      if (this.dragRaf) {
        cancelAnimationFrame(this.dragRaf);
        this.dragRaf = null;
      }

      if (Math.abs(this.canvas.scrollTop - d.startScrollTop) > 6) return;

      if (!d.moved) {
        const now = performance.now();
        const xRatio = e.clientX / window.innerWidth;

        if (this.readMode === 'scroll') {
          this.overlay.classList.toggle('hud-hidden');
          return;
        }

        if (now - this.lastTapTime < 260) {
          this.lastTapTime = 0;
          clearTimeout(this.pendingTapTimer);
          this.pendingTapTimer = null;
          if (this.zoom > 105) {
            this.zoom = 100;
            this.panX = 0;
            this.panY = 0;
          } else {
            this.zoom = 200;
          }
          haptic(8);
          this._syncButtons();
          this._applyZoomAndFit();
          this._flashHudPill(`Zoom ${Math.round(this.zoom)}%`);
          return;
        }
        this.lastTapTime = now;

        const runTapAction = () => {
          this.pendingTapTimer = null;
          if (!this.isOpen()) return;
          if (xRatio < 0.27) this.rtl ? this.next() : this.prev();
          else if (xRatio > 0.73) this.rtl ? this.prev() : this.next();
          else this.overlay.classList.toggle('hud-hidden');
        };

        if (d.pointerType === 'mouse' || xRatio < 0.27 || xRatio > 0.73) runTapAction();
        else this.pendingTapTimer = setTimeout(runTapAction, 210);
        return;
      }

      if (d.mode === 'swipe') {
        if (Math.abs(d.dx) > 55) {
          if (d.dx < 0) this.rtl ? this.prev() : this.next();
          else this.rtl ? this.next() : this.prev();
        }
        return;
      }

      if (d.mode === 'slide' && this.slideNodes) {
        const w = d.bookWidth;
        const flickRight = d.velocityX > 7;
        const flickLeft = d.velocityX < -7;
        const threshold = w * 0.2;
        let stepDir = 0;
        if (d.dx < -threshold || flickLeft) stepDir = this.rtl ? -1 : 1;
        else if (d.dx > threshold || flickRight) stepDir = this.rtl ? 1 : -1;

        const targetIdx = this.pageIndex + stepDir;
        if (stepDir > 0 && targetIdx >= this.comic.pageCount) {
          this._syncSlideState();
          this._showEndCard();
          return;
        }
        const valid = stepDir !== 0 && targetIdx >= 0 && targetIdx < this.comic.pageCount;

        this.isTurning = true;
        const nodes = this.slideNodes;
        const durationMs = 220;
        let done = false;
        let timer = null;
        const finish = (commit) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          nodes.track.removeEventListener('transitionend', onEnd);
          this.finishTurnNow = null;
          this.isTurning = false;
          if (commit && valid) this.pageIndex = targetIdx;
          this._syncSlideState();
        };
        const onEnd = (ev) => {
          if (ev.target === nodes.track && ev.propertyName === 'transform') finish(true);
        };
        this.finishTurnNow = finish;

        nodes.track.style.transition = `transform ${durationMs}ms cubic-bezier(0.22, 1, 0.36, 1)`;
        nodes.track.addEventListener('transitionend', onEnd);
        if (valid) {
          haptic(6);
          const visualDir = this.rtl ? -stepDir : stepDir;
          nodes.track.style.transform = `translate3d(${-visualDir * w}px, 0px, 0px)`;
        } else {
          nodes.track.style.transform = 'translate3d(0px, 0px, 0px)';
        }
        timer = setTimeout(() => finish(true), durationMs + 50);
        return;
      }

      if ((d.mode === 'curl-next' || d.mode === 'curl-prev') && this.curlNodes) {
        const flickForward = this.rtl ? d.velocityX > 7 : d.velocityX < -7;
        const flickBack = this.rtl ? d.velocityX < -7 : d.velocityX > 7;
        const shouldCommit =
          d.mode === 'curl-next' ? d.progress > 0.2 || flickForward : d.progress > 0.2 || flickBack;

        const durationMs = 260;
        const grabY = typeof d.grabY === 'number' ? d.grabY : 0.72;
        this.isTurning = true;
        let done = false;

        const finish = (applyCommit) => {
          if (done) return;
          done = true;
          this._hideCurlFx();
          this.finishTurnNow = null;
          this.isTurning = false;
          if (applyCommit && shouldCommit) {
            this.pageIndex += d.mode === 'curl-next' ? 1 : -1;
          }
          this._syncCurlState();
        };
        this.finishTurnNow = finish;

        if (d.mode === 'curl-next') {
          if (shouldCommit) haptic(7);
          const targetP = shouldCommit ? 1 : 0;
          this._animateCurlCanvas(d.progress, targetP, durationMs, grabY, () => finish(true));
        } else {
          if (shouldCommit) haptic(7);
          const startP = 1 - d.progress;
          const targetP = shouldCommit ? 0 : 1;
          this._animateCurlCanvas(startP, targetP, durationMs, grabY, () => finish(true));
        }
      }
    };

    this.canvas.addEventListener('pointerup', handlePointerUp);
    this.canvas.addEventListener('pointercancel', handleCancel);
  }

  _toggleOfflineAction() {
    if (!this.comic || !this.offlineManager) return;
    if (this.offlineManager.isDownloading(this.comic.id)) {
      this.offlineManager.cancelDownload(this.comic.id);
    } else if (this.offlineManager.isSaved(this.comic.id)) {
      if (confirm(`¿Quitar "${this.comic.title}" del almacenamiento offline de este dispositivo?`)) {
        this.offlineManager.removeComic(this.comic);
      }
    } else {
      this.offlineManager.downloadComic(this.comic);
    }
  }

  _toggleFullscreenAction() {
    if (!document.fullscreenElement) {
      this.overlay.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  }

  _bindEvents() {
    document.getElementById('readerCloseBtn').addEventListener('click', () => this.close());
    this.modeBtn.addEventListener('click', () => this.cycleReadMode());
    this.dirBtn?.addEventListener('click', () => this.toggleDirection());
    this.fitBtn?.addEventListener('click', () => this.cycleFitMode());
    this.themeBtn?.addEventListener('click', () => this.cycleTheme());
    document.getElementById('readerZoomIn')?.addEventListener('click', () => this.adjustZoom(25));
    document.getElementById('readerZoomOut')?.addEventListener('click', () => this.adjustZoom(-25));
    this.offlineBtn?.addEventListener('click', () => this._toggleOfflineAction());
    document.getElementById('readerFullscreenBtn')?.addEventListener('click', () => this._toggleFullscreenAction());

    // Mobile options popover wiring
    this.moreBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = this.moreMenu.classList.contains('hidden');
      this.moreMenu.classList.toggle('hidden', !willOpen);
      this.moreBtn.setAttribute('aria-expanded', String(willOpen));
    });
    document.getElementById('rmDirBtn')?.addEventListener('click', () => { this.toggleDirection(); this._closeMoreMenu(); });
    document.getElementById('rmFitBtn')?.addEventListener('click', () => { this.cycleFitMode(); this._closeMoreMenu(); });
    document.getElementById('rmThemeBtn')?.addEventListener('click', () => { this.cycleTheme(); this._closeMoreMenu(); });
    document.getElementById('rmOfflineBtn')?.addEventListener('click', () => { this._toggleOfflineAction(); this._closeMoreMenu(); });
    document.getElementById('rmFullscreenBtn')?.addEventListener('click', () => { this._toggleFullscreenAction(); this._closeMoreMenu(); });

    // Error retry & End-of-issue card actions
    document.getElementById('readerRetryBtn')?.addEventListener('click', () => this.retryCurrentPage());
    document.getElementById('readerSkipNextBtn')?.addEventListener('click', () => this.next());
    document.getElementById('readerOpenNextBtn')?.addEventListener('click', () => {
      if (this._nextComicRef) this.open(this._nextComicRef, 0);
    });
    document.getElementById('readerRestartBtn')?.addEventListener('click', () => this.goToPage(0));
    document.getElementById('readerEndCloseBtn')?.addEventListener('click', () => this.close());

    document.getElementById('readerPrevBtn').addEventListener('click', () => (this.rtl ? this.next() : this.prev()));
    document.getElementById('readerNextBtn').addEventListener('click', () => (this.rtl ? this.prev() : this.next()));

    // Debounced slider + floating preview bubble
    const showBubble = (val, total) => {
      if (!this.sliderBubble) return;
      clearTimeout(this.sliderBubbleTimer);
      const pct = total > 1 ? ((val - 1) / (total - 1)) * 100 : 0;
      const readPct = Math.round((val / total) * 100);
      this.sliderBubble.textContent = `Pág. ${val} / ${total} · ${readPct}%`;
      this.sliderBubble.style.left = `${Math.max(10, Math.min(90, pct))}%`;
      this.sliderBubble.classList.remove('hidden');
    };
    const hideBubbleSoon = () => {
      if (!this.sliderBubble) return;
      clearTimeout(this.sliderBubbleTimer);
      this.sliderBubbleTimer = setTimeout(() => this.sliderBubble.classList.add('hidden'), 500);
    };

    this.slider.addEventListener('input', () => {
      if (!this.comic) return;
      const val = Number(this.slider.value);
      const target = Math.max(0, Math.min(this.comic.pageCount - 1, val - 1));
      this.counter.textContent = `${target + 1} / ${this.comic.pageCount}`;
      showBubble(target + 1, this.comic.pageCount);
      clearTimeout(this.sliderTimer);
      this.sliderTimer = setTimeout(() => this.goToPage(target), 130);
    });
    this.slider.addEventListener('change', () => {
      if (!this.comic) return;
      clearTimeout(this.sliderTimer);
      hideBubbleSoon();
      const target = Math.max(0, Math.min(this.comic.pageCount - 1, Number(this.slider.value) - 1));
      this.goToPage(target);
    });
    this.slider.addEventListener('pointerup', hideBubbleSoon);

    this._bindGestureHandlers();

    window.addEventListener('keydown', (e) => {
      if (!this.isOpen()) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        if (!this.endCard.classList.contains('hidden')) {
          this.endCard.classList.add('hidden');
          return;
        }
        this.close();
      } else if (e.key === 't' || e.key === 'T') {
        this.cycleTheme();
      } else if (this.readMode === 'scroll') {
        const step = Math.round((this.canvas.clientHeight || window.innerHeight) * 0.78);
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          this.canvas.scrollBy({ top: 160, behavior: 'smooth' });
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          this.canvas.scrollBy({ top: -160, behavior: 'smooth' });
        } else if (e.key === 'PageDown' || (e.key === ' ' && !e.shiftKey)) {
          e.preventDefault();
          this.canvas.scrollBy({ top: step, behavior: 'smooth' });
        } else if (e.key === 'PageUp' || (e.key === ' ' && e.shiftKey)) {
          e.preventDefault();
          this.canvas.scrollBy({ top: -step, behavior: 'smooth' });
        } else if (e.key === 'Home') {
          e.preventDefault();
          this.goToPage(0);
        } else if (e.key === 'End' && this.comic) {
          e.preventDefault();
          this.goToPage(this.comic.pageCount - 1);
        } else if (e.key === 'd' || e.key === 'D') {
          this.cycleReadMode();
        } else if (e.key === 'w' || e.key === 'W') {
          this.cycleFitMode();
        } else if (e.key === 'f' || e.key === 'F') {
          this._toggleFullscreenAction();
        }
        return;
      } else if (e.key === 'ArrowRight' || e.key === ' ') {
        e.preventDefault();
        this.rtl ? this.prev() : this.next();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        this.rtl ? this.next() : this.prev();
      } else if (e.key === 'ArrowDown' && this.canvas.classList.contains('allow-scroll-y')) {
        e.preventDefault();
        this.canvas.scrollBy({ top: 180, behavior: 'smooth' });
      } else if (e.key === 'ArrowUp' && this.canvas.classList.contains('allow-scroll-y')) {
        e.preventDefault();
        this.canvas.scrollBy({ top: -180, behavior: 'smooth' });
      } else if (e.key === 'Home') {
        e.preventDefault();
        this.goToPage(0);
      } else if (e.key === 'End' && this.comic) {
        e.preventDefault();
        this.goToPage(this.comic.pageCount - 1);
      } else if (e.key === 'd' || e.key === 'D') {
        this.cycleReadMode();
      } else if (e.key === 'm' || e.key === 'M') {
        this.toggleDirection();
      } else if (e.key === 'w' || e.key === 'W') {
        this.cycleFitMode();
      } else if (e.key === '+' || e.key === '=') {
        this.adjustZoom(25);
      } else if (e.key === '-') {
        this.adjustZoom(-25);
      } else if (e.key === '0') {
        this.zoom = 100;
        this.panX = 0;
        this.panY = 0;
        this._syncButtons();
        this._applyZoomAndFit();
      } else if (e.key === 'f' || e.key === 'F') {
        this._toggleFullscreenAction();
      }
    });
  }
}
