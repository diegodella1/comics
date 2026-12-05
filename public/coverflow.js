/**
 * Silky 60/120fps 3D CoverFlow engine:
 * - Delta-time normalized spring physics (identical feel on 60Hz, 90Hz, 120Hz)
 * - ResizeObserver-cached viewport width (zero layout reads per frame)
 * - Compositor-only opacity dimming overlay (no per-frame GPU filter: brightness)
 * - Axis-locked touch gestures & smart wheel handling so vertical scrolling on tablet & desktop never gets blocked
 */

export class CoverFlow {
  constructor({ viewport, track, aura, scrubber, scrubberTooltip, counter, prevBtn, nextBtn, onSelect, onOpen }) {
    this.viewport = viewport;
    this.track = track;
    this.aura = aura;
    this.scrubber = scrubber;
    this.scrubberTooltip = scrubberTooltip;
    this.counter = counter;
    this.prevBtn = prevBtn;
    this.nextBtn = nextBtn;
    this.onSelect = onSelect;
    this.onOpen = onOpen;
    this.tooltipHideTimer = null;

    this.items = [];
    this.nodes = [];
    this.dimNodes = [];
    this.targetIndex = 0;
    this.currentPos = 0;
    this.rafId = null;
    this.lastFrameTime = 0;

    this.viewportWidth = viewport?.clientWidth || window.innerWidth || 1000;
    this.viewportHeight = viewport?.clientHeight || window.innerHeight || 600;
    this.cardWidth = 0;

    this.pointerId = null;
    this.isDragging = false;
    this.dragAxis = null; // null | 'x' | 'y'
    this.dragStartX = 0;
    this.dragStartY = 0;
    this.dragStartPos = 0;
    this.dragMoved = false;
    this.dragLastX = 0;
    this.dragVelocity = 0;
    this.wheelLock = 0;

    this._bindEvents();
  }

  setItems(comics, preserveId = null) {
    this.items = comics || [];
    this.track.innerHTML = '';
    this.nodes = [];
    this.dimNodes = [];

    if (!this.items.length) {
      this.targetIndex = 0;
      this.currentPos = 0;
      this.scrubber.max = '0';
      this.scrubber.value = '0';
      this.counter.textContent = '00 / 00';
      return;
    }

    let initialIdx = 0;
    if (preserveId) {
      const found = this.items.findIndex((c) => c.id === preserveId);
      if (found >= 0) initialIdx = found;
    }
    this.targetIndex = Math.max(0, Math.min(this.items.length - 1, initialIdx));
    this.currentPos = this.targetIndex;

    const frag = document.createDocumentFragment();
    this.items.forEach((comic, idx) => {
      const el = document.createElement('div');
      el.className = 'cf-item';
      el.dataset.index = String(idx);

      const card = document.createElement('div');
      card.className = 'cf-card book-physical';
      // Physical book page-edge thickness scaled smoothly from thin issue (3px) to 1,200p omnibus (11px)
      const pages = Number(comic.pageCount || 32);
      const thickness = Math.max(3, Math.min(11, Math.round(2.5 + Math.sqrt(pages) * 0.25)));
      card.style.setProperty('--book-thickness', `${thickness}px`);

      const img = document.createElement('img');
      img.src = comic.coverUrl;
      img.alt = comic.title;
      img.loading = Math.abs(idx - this.targetIndex) <= 4 ? 'eager' : 'lazy';
      img.decoding = 'async';

      const dim = document.createElement('div');
      dim.className = 'cf-dim';
      dim.setAttribute('aria-hidden', 'true');

      const badge = document.createElement('span');
      badge.className = 'cf-badge';
      badge.textContent = comic.format;

      const readHint = document.createElement('span');
      readHint.className = 'cf-read-pill';
      readHint.textContent = 'Leer';
      readHint.setAttribute('aria-hidden', 'true');

      card.append(img, dim, badge, readHint);

      if (comic.issueNumber) {
        const ribbon = document.createElement('span');
        ribbon.className = 'cf-issue-ribbon';
        ribbon.textContent = `#${comic.issueNumber}`;
        card.appendChild(ribbon);
      }

      const refl = document.createElement('div');
      refl.className = 'cf-reflection';
      refl.setAttribute('aria-hidden', 'true');
      const rImg = document.createElement('img');
      rImg.src = comic.coverUrl;
      rImg.alt = '';
      rImg.loading = 'lazy';
      rImg.decoding = 'async';
      refl.appendChild(rImg);

      el.append(card, refl);

      el.addEventListener('click', (ev) => {
        if (this.dragMoved) return;
        ev.stopPropagation();
        if (idx === this.targetIndex || Math.abs(idx - this.currentPos) < 0.45) {
          this.onOpen?.(this.items[idx]);
        } else {
          this.goTo(idx);
        }
      });

      el.addEventListener('dblclick', (ev) => {
        ev.stopPropagation();
        this.goTo(idx, true);
        this.onOpen?.(this.items[idx]);
      });

      this.nodes.push(el);
      this.dimNodes.push(dim);
      frag.appendChild(el);
    });

    this.track.appendChild(frag);
    this.viewportWidth = this.viewport.clientWidth || window.innerWidth || 1000;
    this.viewportHeight = this.viewport.clientHeight || window.innerHeight || 600;
    this.cardWidth = this.nodes[0]?.offsetWidth || 0;
    this.scrubber.min = '0';
    this.scrubber.max = String(Math.max(0, this.items.length - 1));
    this.scrubber.value = String(this.targetIndex);
    this._renderFrame();
    this._emitActive();
  }

  goTo(index, immediate = false) {
    if (!this.items.length) return;
    const clamped = Math.max(0, Math.min(this.items.length - 1, Math.round(index)));
    const changed = clamped !== this.targetIndex;
    this.targetIndex = clamped;
    this.scrubber.value = String(clamped);
    if (immediate) {
      this.currentPos = clamped;
      this._renderFrame();
    } else {
      this._startAnimation();
    }
    if (changed || immediate) {
      this._emitActive();
    }
  }

  step(delta) {
    this.goTo(this.targetIndex + delta);
  }

  getActiveComic() {
    return this.items[this.targetIndex] || null;
  }

  _showScrubberTooltip(idx) {
    if (!this.scrubberTooltip || !this.items.length) return;
    const comic = this.items[idx];
    if (!comic) return;
    clearTimeout(this.tooltipHideTimer);
    const max = Math.max(1, this.items.length - 1);
    const pct = (idx / max) * 100;
    const prefix = comic.issueNumber ? `#${comic.issueNumber} · ` : comic.volume ? `Vol. ${comic.volume} · ` : '';
    this.scrubberTooltip.textContent = `${prefix}${comic.title}`;
    this.scrubberTooltip.style.left = `calc(${Math.max(8, Math.min(92, pct))}% )`;
    this.scrubberTooltip.classList.remove('hidden');
  }

  _hideScrubberTooltipSoon() {
    if (!this.scrubberTooltip) return;
    clearTimeout(this.tooltipHideTimer);
    this.tooltipHideTimer = setTimeout(() => {
      this.scrubberTooltip.classList.add('hidden');
    }, 600);
  }

  _emitActive() {
    const comic = this.items[this.targetIndex];
    const total = this.items.length;
    this.counter.textContent = `${String(this.targetIndex + 1).padStart(2, '0')} / ${String(total).padStart(2, '0')}`;
    if (comic && this.aura) {
      this.aura.style.setProperty('--stage-glow', comic.dominantColor || '#e63b2e');
    }
    try {
      if (navigator.vibrate && this.isDragging) navigator.vibrate(5);
    } catch {}
    this.onSelect?.(comic || null, this.targetIndex);
  }

  _startAnimation() {
    if (this.rafId !== null) return;
    this.lastFrameTime = performance.now();
    const tick = (now) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - this.lastFrameTime) / 1000));
      this.lastFrameTime = now;

      if (this.isDragging && this.dragAxis === 'x') {
        this._renderFrame();
        this.rafId = requestAnimationFrame(tick);
        return;
      }
      const diff = this.targetIndex - this.currentPos;
      if (Math.abs(diff) < 0.0025) {
        this.currentPos = this.targetIndex;
        this._renderFrame();
        this.rafId = null;
        return;
      }
      // Frame-rate independent exponential smoothing (identical feel on 60Hz and 120Hz)
      const factor = 1 - Math.exp(-11.5 * dt);
      this.currentPos += diff * factor;
      this._renderFrame();
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  _renderFrame() {
    const vw = this.viewportWidth || 1000;
    const vh = this.viewportHeight || window.innerHeight || 600;
    const isPortrait = vh >= vw;
    const isCompact = vw <= 640;
    const measuredW = this.cardWidth || this.nodes[0]?.offsetWidth || 0;
    const cardW =
      measuredW > 60
        ? measuredW
        : isCompact
          ? Math.max(148, Math.min(190, vw * 0.44))
          : Math.max(180, Math.min(268, vw * 0.22));
    const centerGap = cardW * (isPortrait ? 0.68 : 0.78);
    const sideStep = cardW * (isPortrait ? 0.28 : 0.34);
    const maxVisible = isCompact ? 3 : isPortrait ? 4 : 7;

    for (let i = 0; i < this.nodes.length; i++) {
      const node = this.nodes[i];
      const d = i - this.currentPos;
      const absD = Math.abs(d);

      if (absD > maxVisible + 0.5) {
        if (node.style.display !== 'none') node.style.display = 'none';
        continue;
      }
      if (node.style.display !== 'block') node.style.display = 'block';

      const sign = d < 0 ? -1 : d > 0 ? 1 : 0;
      let tx = 0;
      let tz = 0;
      let ry = 0;
      let scale = 1;

      if (absD <= 1) {
        tx = d * centerGap;
        tz = (isCompact ? 95 : 155) * (1 - absD) - 55 * absD;
        ry = -d * (isPortrait ? 52 : 56);
        scale = 1.05 - 0.15 * absD;
      } else {
        tx = sign * (centerGap + (absD - 1) * sideStep);
        tz = -55 - (absD - 1) * 42;
        ry = -sign * Math.min(66, (isPortrait ? 52 : 56) + (absD - 1) * 3.5);
        scale = Math.max(0.66, 0.9 - (absD - 1) * 0.055);
      }

      const opacity = absD > maxVisible - 1 ? Math.max(0, 1 - (absD - (maxVisible - 1)) * 0.65) : 1;
      const dimOpacity = absD < 0.08 ? 0 : Math.min(0.62, absD * 0.18);

      node.style.transform = `translate3d(${tx.toFixed(1)}px, 0px, ${tz.toFixed(1)}px) rotateY(${ry.toFixed(1)}deg) scale(${scale.toFixed(3)})`;
      node.style.zIndex = String(100 - Math.round(absD * 10));
      node.style.opacity = opacity.toFixed(3);
      this.dimNodes[i].style.opacity = dimOpacity.toFixed(3);
      node.classList.toggle('is-active', absD < 0.35);
    }
  }

  _bindEvents() {
    this.prevBtn?.addEventListener('click', () => this.step(-1));
    this.nextBtn?.addEventListener('click', () => this.step(1));

    this.scrubber?.addEventListener('input', () => {
      const idx = Number(this.scrubber.value);
      this.goTo(idx);
      this._showScrubberTooltip(idx);
    });
    this.scrubber?.addEventListener('pointerup', () => this._hideScrubberTooltipSoon());
    this.scrubber?.addEventListener('change', () => this._hideScrubberTooltipSoon());

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver((entries) => {
        const rect = entries[0]?.contentRect;
        if (rect && rect.width > 0) {
          this.viewportWidth = rect.width;
          this.viewportHeight = rect.height || window.innerHeight || 600;
          this.cardWidth = this.nodes[0]?.offsetWidth || 0;
          if (this.items.length) this._renderFrame();
        }
      });
      ro.observe(this.viewport);
    } else {
      window.addEventListener('resize', () => {
        this.viewportWidth = this.viewport.clientWidth || window.innerWidth || 1000;
        this.viewportHeight = this.viewport.clientHeight || window.innerHeight || 600;
        this.cardWidth = this.nodes[0]?.offsetWidth || 0;
        if (this.items.length) this._renderFrame();
      });
    }

    // Axis-locked drag: does NOT call setPointerCapture on pointerdown so vertical touch scrolling on tablets works!
    this.viewport.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      if (!this.items.length) return;
      this.pointerId = e.pointerId;
      this.isDragging = true;
      this.dragAxis = null;
      this.dragMoved = false;
      this.dragStartX = e.clientX;
      this.dragStartY = e.clientY;
      this.dragLastX = e.clientX;
      this.dragVelocity = 0;
      this.dragStartPos = this.currentPos;
    });

    this.viewport.addEventListener('pointermove', (e) => {
      if (!this.isDragging || e.pointerId !== this.pointerId) return;
      const dx = e.clientX - this.dragStartX;
      const dy = e.clientY - this.dragStartY;

      if (!this.dragAxis) {
        if (Math.hypot(dx, dy) < 10) return;
        if (Math.abs(dy) > Math.abs(dx) * 1.15 && e.pointerType !== 'mouse') {
          // Vertical scroll gesture on touch/tablet -> release control to native scroll!
          this.dragAxis = 'y';
          this.isDragging = false;
          this.pointerId = null;
          return;
        }
        this.dragAxis = 'x';
        this.dragMoved = true;
        try {
          this.viewport.setPointerCapture?.(e.pointerId);
        } catch {}
        this._startAnimation();
      }

      if (this.dragAxis !== 'x') return;

      this.dragVelocity = e.clientX - this.dragLastX;
      this.dragLastX = e.clientX;
      const sensitivity = this.viewportWidth <= 640 ? 125 : 175;
      const raw = this.dragStartPos - dx / sensitivity;
      const min = -0.35;
      const max = this.items.length - 1 + 0.35;
      this.currentPos = Math.max(min, Math.min(max, raw));
      const nearest = Math.max(0, Math.min(this.items.length - 1, Math.round(this.currentPos)));
      if (nearest !== this.targetIndex) {
        this.targetIndex = nearest;
        this.scrubber.value = String(nearest);
        this._emitActive();
      }
    });

    const endDrag = (e) => {
      if (!this.isDragging || (e && e.pointerId !== this.pointerId)) return;
      const wasHorizontal = this.dragAxis === 'x';
      this.isDragging = false;
      this.dragAxis = null;
      this.pointerId = null;
      if (wasHorizontal) {
        let target = Math.round(this.currentPos);
        if (Math.abs(this.dragVelocity) > 10 && Math.abs(this.currentPos - this.dragStartPos) < 0.75) {
          target = Math.round(this.dragStartPos) + (this.dragVelocity < 0 ? 1 : -1);
        }
        this.goTo(target);
        setTimeout(() => {
          this.dragMoved = false;
        }, 45);
      }
    };

    this.viewport.addEventListener('pointerup', endDrag);
    this.viewport.addEventListener('pointercancel', endDrag);

    // Smart wheel: horizontal wheel or Shift+wheel always scrubs CoverFlow.
    // Vertical wheel lets the page scroll vertically when the page has overflow!
    this.viewport.addEventListener(
      'wheel',
      (e) => {
        if (!this.items.length) return;
        const isHorizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY);
        const pageCanScrollY = document.documentElement.scrollHeight > window.innerHeight + 24;
        if (!isHorizontal && !e.shiftKey && pageCanScrollY) {
          return; // Allow natural vertical scrolling on desktop & tablet trackpads!
        }
        const dominant = isHorizontal ? e.deltaX : e.deltaY;
        if (Math.abs(dominant) < 6) return;
        e.preventDefault();
        const now = performance.now();
        if (now - this.wheelLock < 95) return;
        this.wheelLock = now;
        this.step(dominant > 0 ? 1 : -1);
      },
      { passive: false },
    );
  }
}
