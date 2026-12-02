/**
 * High-Performance Native-Feel Comic Book Reader
 * - Mode 1 ('curl'): 60/120fps 3D physical page-turn with reusable DOM, rAF-batched live drag,
 *   synchronized shadows/sheen, translucent printed reverse, and interruptible turns.
 * - Mode 2 ('slide'): Ultra-fast 1:1 horizontal swipe carousel with inertia (zero 3D overhead).
 * - Mode 3 ('scroll'): Virtualized continuous vertical paper roll with memory recycling,
 *   accurate aspect-ratio placeholders, tablet/desktop momentum scroll, and keyboard navigation.
 * - Mode 4 ('spread'): Open two-page trade paperback spread with reusable DOM and spine crease.
 * - Features: LRU pre-decoded image cache (img.decode), staged priority prefetch, debounced slider,
 *   responsive width buckets, vertical scroll in fit-width/original, and safe tablet pointer handling.
 */

import { haptic } from './offline.js?v=4';

const PROGRESS_KEY = 'comics_reader_progress_v1';
const MODE_KEY = 'comics_reader_mode_v1';
const VALID_MODES = ['curl', 'slide', 'scroll', 'spread'];
const IMAGE_CACHE_LIMIT = 10;

function loadProgressMap() {
  try {
    return JSON.parse(localStorage.getItem(PROGRESS_KEY) || '{}') || {};
  } catch {
    return {};
  }
}

let progressSaveTimer = null;
function saveProgressDebounced(comicId, pageIndex) {
  clearTimeout(progressSaveTimer);
  progressSaveTimer = setTimeout(() => {
    try {
      const map = loadProgressMap();
      map[comicId] = pageIndex;
      localStorage.setItem(PROGRESS_KEY, JSON.stringify(map));
    } catch {
      // storage disabled
    }
  }, 260);
}

export class ComicReader {
  constructor({ offlineManager } = {}) {
    this.offlineManager = offlineManager;
    this.overlay = document.getElementById('readerOverlay');
    this.canvas = document.getElementById('readerCanvas');
    this.stage = document.getElementById('readerStage');
    this.spinner = document.getElementById('readerSpinner');

    this.titleEl = document.getElementById('readerTitle');
    this.subEl = document.getElementById('readerSub');
    this.slider = document.getElementById('readerSlider');
    this.counter = document.getElementById('readerPageCounter');
    this.downloadBtn = document.getElementById('readerDownloadBtn');
    this.offlineBtn = document.getElementById('readerOfflineBtn');

    this.modeBtn = document.getElementById('readerModeBtn');
    this.dirBtn = document.getElementById('readerDirBtn');
    this.fitBtn = document.getElementById('readerFitBtn');
    this.zoomLabel = document.getElementById('readerZoomLabel');

    this.comic = null;
    this.pageIndex = 0;
    const savedMode = localStorage.getItem(MODE_KEY) || 'curl';
    this.readMode = VALID_MODES.includes(savedMode) ? savedMode : 'curl';
    this.rtl = false;
    this.fitMode = 'height'; // 'height' | 'width' | 'original'
    this.zoom = 100;
    this.panX = 0;
    this.panY = 0;

    // LRU decoded image cache: key -> { img, url, ready, promise }
    this.imgCache = new Map();
    this.prefetchToken = 0;
    this.sliderTimer = null;

    // Turn animation state (interruptible)
    this.isTurning = false;
    this.finishTurnNow = null;
    this.curlNodes = null;
    this.slideNodes = null;
    this.spreadNodes = null;

    // Scroll mode virtualization state
    this.scrollObserver = null;
    this.scrollPageNodes = [];
    this.ignoreScrollSync = false;
    this.scrollRaf = null;
    this.scrollResizeHandler = null;

    // Interactive gesture state
    this.drag = null;
    this.dragRaf = null;
    this.lastTapTime = 0;
    this.pendingTapTimer = null;
    this.pinchStartDist = null;
    this.pinchStartZoom = 100;
    this.pinchRaf = null;

    // Ensure canvas can receive keyboard scroll focus on desktop
    this.canvas.setAttribute('tabindex', '-1');

    this._bindEvents();
  }

  isOpen() {
    return !this.overlay.classList.contains('hidden');
  }

  _targetWidthBucket() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const vw = window.innerWidth || 1024;
    if (this.fitMode === 'original' || this.zoom > 150) return 2400;
    if (vw * dpr <= 1150) return 1200;
    return 1800;
  }

  _pageUrl(index, { priority = 'high', width = null } = {}) {
    const w = width || this._targetWidthBucket();
    const base = `/api/comics/${encodeURIComponent(this.comic.id)}/pages/${index}`;
    const qs = priority === 'low' ? `?w=${w}&priority=low` : `?w=${w}`;
    return `${base}${qs}`;
  }

  _cacheKey(index, width = null) {
    const w = width || this._targetWidthBucket();
    return `${this.comic?.id || ''}:${w}:${index}`;
  }

  _loadPageImage(index, { priority = 'high' } = {}) {
    if (!this.comic || index < 0 || index >= this.comic.pageCount) return null;
    const width = this._targetWidthBucket();
    const key = this._cacheKey(index, width);
    const existing = this.imgCache.get(key);
    if (existing) {
      // Refresh LRU position
      this.imgCache.delete(key);
      this.imgCache.set(key, existing);
      return existing;
    }

    const url = this._pageUrl(index, { priority, width });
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
    return e && e.ready ? e : null;
  }

  _preloadAround(idx) {
    if (!this.comic) return;
    const total = this.comic.pageCount;
    const token = ++this.prefetchToken;
    const comicId = this.comic.id;

    // Staged prefetch: wait until current page is ready before saturating bandwidth/CBR worker
    const current = this._loadPageImage(idx, { priority: 'high' });
    const runPrefetch = async () => {
      if (current && !current.ready) await current.promise;
      if (token !== this.prefetchToken || !this.comic || this.comic.id !== comicId) return;

      // Priority order: next page first, then +2, -1, +3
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

  open(comic, startPage = null) {
    if (!comic || !comic.pageCount) return;
    this.comic = comic;
    this.rtl = comic.readingDirection === 'rtl';
    this.zoom = 100;
    this.panX = 0;
    this.panY = 0;
    this.imgCache.clear();
    this.prefetchToken++;
    this.overlay.classList.remove('hud-hidden');

    const saved = loadProgressMap()[comic.id];
    const initial = startPage !== null ? startPage : typeof saved === 'number' ? saved : 0;
    this.pageIndex = Math.max(0, Math.min(comic.pageCount - 1, initial));

    this.titleEl.textContent = comic.title;
    const subParts = [];
    if (comic.series) subParts.push(comic.series);
    if (comic.issueNumber) subParts.push(`#${comic.issueNumber}`);
    if (comic.storyArc) subParts.push(comic.storyArc);
    subParts.push(comic.format);
    this.subEl.textContent = subParts.join(' · ');

    this.downloadBtn.href = `/api/comics/${encodeURIComponent(comic.id)}/download`;
    this.downloadBtn.setAttribute('download', comic.originalFilename || 'comic');
    this.slider.min = '1';
    this.slider.max = String(comic.pageCount);

    this._syncButtons();
    this.syncOfflineButton();
    document.body.classList.add('reader-open');
    this.overlay.classList.remove('hidden');
    this.renderCurrentMode();
    // Focus canvas for desktop keyboard vertical scrolling
    requestAnimationFrame(() => this.canvas.focus({ preventScroll: true }));
  }

  close() {
    if (!this.isOpen()) return;
    clearTimeout(this.sliderTimer);
    clearTimeout(this.pendingTapTimer);
    this.prefetchToken++;
    if (this.finishTurnNow) {
      this.finishTurnNow(false);
    }
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
    }
    this._cleanupScrollMode();
    this.overlay.classList.add('hidden');
    document.body.classList.remove('reader-open');
    this.stage.innerHTML = '';
    this.curlNodes = null;
    this.slideNodes = null;
    this.spreadNodes = null;
    this.imgCache.clear();
    this.comic = null;
  }

  syncOfflineButton() {
    if (!this.comic || !this.offlineBtn || !this.offlineManager) return;
    const id = this.comic.id;
    const saved = this.offlineManager.isSaved(id);
    const prog = this.offlineManager.getProgress(id);

    this.offlineBtn.classList.toggle('active', saved);
    if (prog) {
      this.offlineBtn.textContent = `${prog.pct}%`;
      this.offlineBtn.title = `Descargando en segundo plano (${prog.done}/${prog.total})`;
    } else if (saved) {
      this.offlineBtn.textContent = '✓ Offline';
      this.offlineBtn.title = 'Guardado en este dispositivo para leer sin conexión';
    } else {
      this.offlineBtn.textContent = 'Offline';
      this.offlineBtn.title = 'Descargar en segundo plano para leer sin conexión';
    }
  }

  _syncButtons() {
    const modeLabels = { curl: 'Hoja 3D', slide: 'Deslizar', scroll: 'Scroll', spread: 'Pliego' };
    this.modeBtn.textContent = modeLabels[this.readMode] || 'Hoja 3D';
    this.modeBtn.classList.toggle('active', this.readMode === 'curl' || this.readMode === 'slide');

    this.dirBtn.textContent = this.rtl ? 'Manga RTL' : 'LTR';
    this.dirBtn.classList.toggle('active', this.rtl);

    const fitNames = { height: 'Alto', width: 'Ancho', original: 'Original' };
    this.fitBtn.textContent = fitNames[this.fitMode];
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
    this.renderCurrentMode();
  }

  toggleDirection() {
    this.rtl = !this.rtl;
    haptic(6);
    this._syncButtons();
    if (this.readMode !== 'scroll') this.renderCurrentMode();
  }

  cycleFitMode() {
    const order = ['height', 'width', 'original'];
    this.fitMode = order[(order.indexOf(this.fitMode) + 1) % order.length];
    this.zoom = 100;
    this.panX = 0;
    this.panY = 0;
    this._syncButtons();
    this._applyZoomAndFit();
    // Refresh image resolution if switching to original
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
    const maxX = Math.max(80, ((scale - 1) * cw) * 0.55);
    const maxY = Math.max(80, ((scale - 1) * ch) * 0.55);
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
    if (this.scrollRaf) {
      cancelAnimationFrame(this.scrollRaf);
      this.scrollRaf = null;
    }
    this.scrollPageNodes = [];
  }

  _updateCounter(text) {
    this.slider.value = String(this.pageIndex + 1);
    this.counter.textContent = text || `${this.pageIndex + 1} / ${this.comic.pageCount}`;
    saveProgressDebounced(this.comic.id, this.pageIndex);
  }

  _assignImage(imgEl, pageIdx, { showSpinner = false, priority = 'high' } = {}) {
    if (!this.comic || pageIdx < 0 || pageIdx >= this.comic.pageCount) {
      imgEl.removeAttribute('src');
      imgEl.style.visibility = 'hidden';
      return;
    }
    imgEl.style.visibility = '';
    const url = this._pageUrl(pageIdx, { priority });
    const cached = this._getCachedEntry(pageIdx);
    const cid = this.comic.id;

    if (cached && cached.url === url) {
      if (imgEl.getAttribute('src') !== url) {
        imgEl.src = url;
      }
      if (showSpinner) this.spinner.classList.add('hidden');
      return;
    }

    const entry = this._loadPageImage(pageIdx, { priority });
    if (showSpinner) {
      this.spinner.classList.remove('hidden');
    }
    if (imgEl.getAttribute('src') !== url) {
      imgEl.src = url;
    }
    if (showSpinner && entry) {
      entry.promise.then(() => {
        if (!this.comic || this.comic.id !== cid) return;
        if (this.pageIndex === pageIdx) {
          this.spinner.classList.add('hidden');
        }
      });
    }
  }

  renderCurrentMode() {
    if (!this.comic) return;
    if (this.finishTurnNow) {
      this.finishTurnNow(false);
    }
    this._cleanupScrollMode();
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

  // ==================== MODE 1: SMOOTH 3D PAGE CURL (REUSABLE DOM) ====================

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
    book.append(under, top);

    this.stage.innerHTML = '';
    this.stage.appendChild(book);

    this.curlNodes = { book, under, underImg, underShadow, top, frontImg, backMirror, sheen };
    return this.curlNodes;
  }

  _syncCurlState() {
    const total = this.comic.pageCount;
    const nodes = this._ensureCurlStage();
    this._updateCounter(`${this.pageIndex + 1} / ${total}`);

    // Reset transforms instantly without flicker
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

  _animateCurlTurn(direction) {
    if (!this.comic) return;
    // Interruptible animation: finish in-progress turn instantly so fast tapping feels snappy!
    if (this.isTurning && this.finishTurnNow) {
      this.finishTurnNow(true);
    }

    const total = this.comic.pageCount;
    const targetIdx = this.pageIndex + direction;
    if (targetIdx < 0 || targetIdx >= total) return;

    const nodes = this._ensureCurlStage();
    this.isTurning = true;
    haptic(7);

    const hingeDir = this.rtl ? 1 : -1;
    const durationMs = 340;
    const easing = 'cubic-bezier(0.22, 0.88, 0.32, 1)';
    let doneCalled = false;
    let fallbackTimer = null;

    const finish = (commit) => {
      if (doneCalled) return;
      doneCalled = true;
      clearTimeout(fallbackTimer);
      nodes.top.removeEventListener('transitionend', onEnd);
      this.finishTurnNow = null;
      this.isTurning = false;
      if (commit) {
        this.pageIndex = targetIdx;
      }
      this._syncCurlState();
    };
    const onEnd = (ev) => {
      if (ev.target === nodes.top && ev.propertyName === 'transform') {
        finish(true);
      }
    };
    this.finishTurnNow = finish;

    if (direction > 0) {
      this._assignImage(nodes.underImg, targetIdx, { showSpinner: false, priority: 'high' });
      nodes.top.classList.add('is-turning');
      nodes.top.style.transition = `transform ${durationMs}ms ${easing}`;
      nodes.underShadow.style.transition = `opacity ${durationMs}ms ease-out`;
      nodes.sheen.style.transition = `opacity ${Math.round(durationMs * 0.65)}ms ease-out`;

      nodes.top.addEventListener('transitionend', onEnd);
      requestAnimationFrame(() => {
        nodes.top.style.transform = `rotateY(${hingeDir * 172}deg)`;
        nodes.underShadow.style.opacity = '0';
        nodes.sheen.style.opacity = '0.82';
      });
      fallbackTimer = setTimeout(() => finish(true), durationMs + 60);
    } else {
      this._assignImage(nodes.underImg, this.pageIndex, { showSpinner: false, priority: 'high' });
      this._assignImage(nodes.frontImg, targetIdx, { showSpinner: false, priority: 'high' });
      this._assignImage(nodes.backMirror, targetIdx, { showSpinner: false, priority: 'high' });

      nodes.top.style.transition = 'none';
      nodes.top.style.transform = `rotateY(${hingeDir * 172}deg)`;
      nodes.underShadow.style.transition = 'none';
      nodes.underShadow.style.opacity = '0';
      nodes.sheen.style.transition = 'none';
      nodes.sheen.style.opacity = '0.82';
      nodes.top.classList.add('is-turning');

      // Single double-rAF avoids forced synchronous reflow
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (doneCalled) return;
          nodes.top.style.transition = `transform ${durationMs}ms ${easing}`;
          nodes.underShadow.style.transition = `opacity ${durationMs}ms ease-in`;
          nodes.sheen.style.transition = `opacity ${durationMs}ms ease-in`;
          nodes.top.addEventListener('transitionend', onEnd);
          nodes.top.style.transform = 'rotateY(0deg)';
          nodes.underShadow.style.opacity = '1';
          nodes.sheen.style.opacity = '0';
        });
      });
      fallbackTimer = setTimeout(() => finish(true), durationMs + 90);
    }
  }

  // ==================== MODE 2: ULTRA-FAST 1:1 SLIDE CAROUSEL ====================

  _ensureSlideStage() {
    if (this.slideNodes && this.stage.contains(this.slideNodes.wrap)) {
      return this.slideNodes;
    }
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
    if (this.canvas.classList.contains('allow-scroll-y')) {
      this.canvas.scrollTop = 0;
    }
    this._preloadAround(this.pageIndex);
  }

  _renderSlideMode() {
    this._syncSlideState();
  }

  _animateSlideTurn(direction) {
    if (!this.comic) return;
    if (this.isTurning && this.finishTurnNow) {
      this.finishTurnNow(true);
    }
    const total = this.comic.pageCount;
    const targetIdx = this.pageIndex + direction;
    if (targetIdx < 0 || targetIdx >= total) return;

    const nodes = this._ensureSlideStage();
    this.isTurning = true;
    haptic(6);

    const w = this.canvas.clientWidth || window.innerWidth;
    const visualDir = this.rtl ? -direction : direction; // +1 moves track left (-w)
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
          const prio = Math.abs(i - centerIdx) <= 1 ? 'high' : 'low';
          img.src = this._pageUrl(i, { priority: prio });
        }
      } else if (Math.abs(i - centerIdx) > unloadDist && img.getAttribute('src')) {
        // Preserve measured height before releasing decoded bitmap to prevent scroll jumps!
        const h = wrap.offsetHeight;
        if (h > 120) wrap.style.minHeight = `${h}px`;
        img.removeAttribute('src');
      }
    }
  }

  _renderScrollMode() {
    const total = this.comic.pageCount;
    this._updateCounter(`${this.pageIndex + 1} / ${total}`);
    this.spinner.classList.add('hidden');

    const strip = document.createElement('div');
    strip.className = `scroll-strip fit-${this.fitMode}`;

    // Estimate page aspect ratio from comic cover so placeholders match real heights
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
      wrap.className = 'scroll-page-sheet';
      wrap.dataset.pageIndex = String(i);
      wrap.style.minHeight = `${Math.max(320, Math.min(estHeight, 1200))}px`;

      const img = document.createElement('img');
      img.alt = `Página ${i + 1} de ${total}`;
      img.decoding = 'async';
      img.onload = () => {
        if (img.naturalHeight > 0) {
          wrap.style.minHeight = '';
        }
      };

      const num = document.createElement('span');
      num.className = 'scroll-page-num';
      num.textContent = `${i + 1} / ${total}`;

      wrap._img = img;
      wrap.append(img, num);
      this.scrollPageNodes.push(wrap);
      frag.appendChild(wrap);
    }

    strip.appendChild(frag);
    this.stage.innerHTML = '';
    this.stage.appendChild(strip);

    // Hydrate initial window right away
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

  // ==================== MODE 4: DOUBLE-PAGE SPREAD (REUSABLE DOM) ====================

  _ensureSpreadStage() {
    if (this.spreadNodes && this.stage.contains(this.spreadNodes.spread)) {
      return this.spreadNodes;
    }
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

  _renderSpreadMode() {
    const total = this.comic.pageCount;
    const showTwo = this.pageIndex > 0 && this.pageIndex + 1 < total;
    this._updateCounter(
      showTwo ? `${this.pageIndex + 1}–${this.pageIndex + 2} / ${total}` : `${this.pageIndex + 1} / ${total}`,
    );

    const nodes = this._ensureSpreadStage();
    nodes.spread.classList.toggle('rtl', this.rtl);
    nodes.spread.classList.toggle('is-double', showTwo);
    nodes.leaf2.classList.toggle('hidden', !showTwo);
    nodes.crease.classList.toggle('hidden', !showTwo);

    nodes.img1.alt = `Página ${this.pageIndex + 1} de ${total}`;
    this._assignImage(nodes.img1, this.pageIndex, { showSpinner: true, priority: 'high' });

    if (showTwo) {
      nodes.img2.alt = `Página ${this.pageIndex + 2} de ${total}`;
      this._assignImage(nodes.img2, this.pageIndex + 1, { showSpinner: false, priority: 'high' });
    } else {
      nodes.img2.removeAttribute('src');
    }

    this._applyZoomAndFit();
    if (this.canvas.classList.contains('allow-scroll-y')) {
      this.canvas.scrollTop = 0;
    }
    this._preloadAround(this.pageIndex + (showTwo ? 1 : 0));
  }

  // ==================== NAVIGATION ====================

  next() {
    if (!this.comic) return;
    if (this.readMode === 'scroll') {
      this.goToPage(Math.min(this.comic.pageCount - 1, this.pageIndex + 1));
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
    const nextIdx = Math.min(this.comic.pageCount - 1, this.pageIndex + step);
    if (nextIdx !== this.pageIndex) {
      haptic(7);
      this.pageIndex = nextIdx;
      this._renderSpreadMode();
    }
  }

  prev() {
    if (!this.comic) return;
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
    // 2-finger pinch-to-zoom (rAF throttled, no DOM thrashing)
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

    // Single-pointer interactive 3D curl / slide / pan / tap zones
    this.canvas.addEventListener('pointerdown', (e) => {
      if (!this.comic || this.pinchStartDist) return;
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      if (e.target.closest('button, a, input')) return;
      if (this.isTurning && this.finishTurnNow) {
        this.finishTurnNow(true);
      }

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
        mode: null, // 'pan' | 'curl-next' | 'curl-prev' | 'slide' | 'swipe'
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
        if (this.readMode === 'scroll') {
          // Let native vertical scroll handle scrolling without interference
          return;
        }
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

      if (!d.mode) return;
      if (this.dragRaf) return;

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
          // Resistance at book edges
          let offset = d.dx;
          const atStart = this.pageIndex === 0;
          const atEnd = this.pageIndex >= this.comic.pageCount - 1;
          const pullingPrev = this.rtl ? d.dx < 0 : d.dx > 0;
          const pullingNext = !pullingPrev;
          if ((atStart && pullingPrev) || (atEnd && pullingNext)) {
            offset *= 0.25;
          }
          this.slideNodes.track.style.transform = `translate3d(${offset.toFixed(1)}px, 0px, 0px)`;
          return;
        }

        if ((d.mode === 'curl-next' || d.mode === 'curl-prev') && this.curlNodes) {
          const hingeDir = this.rtl ? 1 : -1;
          const w = d.bookWidth;
          if (d.mode === 'curl-next') {
            const forwardDx = this.rtl ? Math.max(0, d.dx) : Math.max(0, -d.dx);
            const p = Math.max(0, Math.min(1, forwardDx / (w * 0.72)));
            d.progress = p;
            this.curlNodes.top.style.transform = `rotateY(${(hingeDir * p * 172).toFixed(1)}deg)`;
            this.curlNodes.underShadow.style.opacity = (1 - p).toFixed(3);
            this.curlNodes.sheen.style.opacity = (Math.sin(p * Math.PI) * 0.85).toFixed(3);
          } else {
            const backDx = this.rtl ? Math.max(0, -d.dx) : Math.max(0, d.dx);
            const p = Math.max(0, Math.min(1, backDx / (w * 0.72)));
            d.progress = p;
            const remaining = 1 - p;
            this.curlNodes.top.style.transform = `rotateY(${(hingeDir * remaining * 172).toFixed(1)}deg)`;
            this.curlNodes.underShadow.style.opacity = (1 - remaining).toFixed(3);
            this.curlNodes.sheen.style.opacity = (Math.sin(remaining * Math.PI) * 0.85).toFixed(3);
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
      // Crucial for tablets: pointercancel fires when native vertical scroll takes over!
      // NEVER treat pointercancel as a tap (prevents HUD flicker & scroll interruption).
      if (d.mode === 'curl-next' || d.mode === 'curl-prev') {
        this._syncCurlState();
      } else if (d.mode === 'slide') {
        this._syncSlideState();
      }
    };

    const handlePointerUp = (e) => {
      if (!this.drag || e.pointerId !== this.drag.pointerId) return;
      const d = this.drag;
      this.drag = null;
      if (this.dragRaf) {
        cancelAnimationFrame(this.dragRaf);
        this.dragRaf = null;
      }

      // If canvas scrolled vertically during touch, do NOT treat as tap!
      if (Math.abs(this.canvas.scrollTop - d.startScrollTop) > 6) {
        return;
      }

      if (!d.moved) {
        const now = performance.now();
        const xRatio = e.clientX / window.innerWidth;

        // Scroll mode: simple tap toggles HUD
        if (this.readMode === 'scroll') {
          this.overlay.classList.toggle('hud-hidden');
          return;
        }

        // Double-tap zoom (properly cancels pending single-tap turn!)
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
          return;
        }
        this.lastTapTime = now;

        const runTapAction = () => {
          this.pendingTapTimer = null;
          if (!this.isOpen()) return;
          if (xRatio < 0.27) {
            this.rtl ? this.next() : this.prev();
          } else if (xRatio > 0.73) {
            this.rtl ? this.prev() : this.next();
          } else {
            this.overlay.classList.toggle('hud-hidden');
          }
        };

        // On mouse, act immediately; on touch/pen, brief 210ms window for double-tap zoom in center zone
        if (d.pointerType === 'mouse' || xRatio < 0.27 || xRatio > 0.73) {
          runTapAction();
        } else {
          this.pendingTapTimer = setTimeout(runTapAction, 210);
        }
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
        if (d.dx < -threshold || flickLeft) {
          stepDir = this.rtl ? -1 : 1;
        } else if (d.dx > threshold || flickRight) {
          stepDir = this.rtl ? 1 : -1;
        }
        const targetIdx = this.pageIndex + stepDir;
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
        const nodes = this.curlNodes;
        const hingeDir = this.rtl ? 1 : -1;
        const flickForward = this.rtl ? d.velocityX > 7 : d.velocityX < -7;
        const flickBack = this.rtl ? d.velocityX < -7 : d.velocityX > 7;
        const shouldCommit =
          d.mode === 'curl-next' ? d.progress > 0.2 || flickForward : d.progress > 0.2 || flickBack;

        const durationMs = 260;
        const easing = 'cubic-bezier(0.22, 1, 0.36, 1)';
        this.isTurning = true;
        let done = false;
        let timer = null;

        const finish = (applyCommit) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          nodes.top.removeEventListener('transitionend', onEnd);
          this.finishTurnNow = null;
          this.isTurning = false;
          if (applyCommit && shouldCommit) {
            this.pageIndex += d.mode === 'curl-next' ? 1 : -1;
          }
          this._syncCurlState();
        };
        const onEnd = (ev) => {
          if (ev.target === nodes.top && ev.propertyName === 'transform') finish(true);
        };
        this.finishTurnNow = finish;

        nodes.top.style.transition = `transform ${durationMs}ms ${easing}`;
        nodes.underShadow.style.transition = `opacity ${durationMs}ms ease-out`;
        nodes.sheen.style.transition = `opacity ${durationMs}ms ease-out`;
        nodes.top.addEventListener('transitionend', onEnd);

        if (d.mode === 'curl-next') {
          if (shouldCommit) {
            haptic(7);
            nodes.top.style.transform = `rotateY(${hingeDir * 172}deg)`;
            nodes.underShadow.style.opacity = '0';
            nodes.sheen.style.opacity = '0';
          } else {
            nodes.top.style.transform = 'rotateY(0deg)';
            nodes.underShadow.style.opacity = '1';
            nodes.sheen.style.opacity = '0';
          }
        } else {
          if (shouldCommit) {
            haptic(7);
            nodes.top.style.transform = 'rotateY(0deg)';
            nodes.underShadow.style.opacity = '1';
            nodes.sheen.style.opacity = '0';
          } else {
            nodes.top.style.transform = `rotateY(${hingeDir * 172}deg)`;
            nodes.underShadow.style.opacity = '0';
            nodes.sheen.style.opacity = '0';
          }
        }
        timer = setTimeout(() => finish(true), durationMs + 50);
      }
    };

    this.canvas.addEventListener('pointerup', handlePointerUp);
    this.canvas.addEventListener('pointercancel', handleCancel);
  }

  _bindEvents() {
    document.getElementById('readerCloseBtn').addEventListener('click', () => this.close());
    this.modeBtn.addEventListener('click', () => this.cycleReadMode());
    this.dirBtn.addEventListener('click', () => this.toggleDirection());
    this.fitBtn.addEventListener('click', () => this.cycleFitMode());
    document.getElementById('readerZoomIn').addEventListener('click', () => this.adjustZoom(25));
    document.getElementById('readerZoomOut').addEventListener('click', () => this.adjustZoom(-25));

    this.offlineBtn?.addEventListener('click', () => {
      if (!this.comic || !this.offlineManager) return;
      if (this.offlineManager.isDownloading(this.comic.id)) {
        this.offlineManager.cancelDownload(this.comic.id);
      } else if (this.offlineManager.isSaved(this.comic.id)) {
        this.offlineManager.removeComic(this.comic);
      } else {
        this.offlineManager.downloadComic(this.comic);
      }
    });

    document.getElementById('readerFullscreenBtn')?.addEventListener('click', () => {
      if (!document.fullscreenElement) {
        this.overlay.requestFullscreen?.().catch(() => {});
      } else {
        document.exitFullscreen?.().catch(() => {});
      }
    });

    document.getElementById('readerPrevBtn').addEventListener('click', () => (this.rtl ? this.next() : this.prev()));
    document.getElementById('readerNextBtn').addEventListener('click', () => (this.rtl ? this.prev() : this.next()));

    // Debounced slider: updates page counter live while dragging, loads image on pause/release!
    this.slider.addEventListener('input', () => {
      if (!this.comic) return;
      const target = Math.max(0, Math.min(this.comic.pageCount - 1, Number(this.slider.value) - 1));
      this.counter.textContent = `${target + 1} / ${this.comic.pageCount}`;
      clearTimeout(this.sliderTimer);
      this.sliderTimer = setTimeout(() => {
        this.goToPage(target);
      }, 130);
    });
    this.slider.addEventListener('change', () => {
      if (!this.comic) return;
      clearTimeout(this.sliderTimer);
      const target = Math.max(0, Math.min(this.comic.pageCount - 1, Number(this.slider.value) - 1));
      this.goToPage(target);
    });

    this._bindGestureHandlers();

    window.addEventListener('keydown', (e) => {
      if (!this.isOpen()) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        this.close();
      } else if (this.readMode === 'scroll') {
        // Explicit keyboard vertical scroll support in Scroll mode on desktop/tablet keyboards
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
          document.getElementById('readerFullscreenBtn')?.click();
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
        document.getElementById('readerFullscreenBtn')?.click();
      }
    });
  }
}
