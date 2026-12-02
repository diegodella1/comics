import { CoverFlow } from './coverflow.js?v=5';
import { OfflineManager, haptic } from './offline.js?v=5';
import { ComicReader, getComicProgress, getReadingProgressMap } from './reader.js?v=5';

const GROUP_LABELS = {
  series: { label: 'Serie', plural: 'Series', empty: 'Ejemplares independientes' },
  comicType: { label: 'Tipo', plural: 'Tipos de cómic', empty: 'Sin tipo en metadatos' },
  hero: { label: 'Héroe', plural: 'Héroes y personajes', empty: 'Sin héroe en metadatos' },
  writer: { label: 'Autor', plural: 'Autores', empty: 'Autor sin especificar' },
  storyArc: { label: 'Arco', plural: 'Arcos y sagas', empty: 'Historias autoconclusivas' },
  publisher: { label: 'Editorial', plural: 'Editoriales', empty: 'Editorial sin especificar' },
  all: { label: 'Todos', plural: 'Todos los números', empty: '' },
};

const state = {
  loading: true,
  allComics: [],
  comics: [],
  facets: {
    stats: { totalComics: 0, totalPages: 0, totalBytes: 0, totalDownloads: 0 },
    series: [],
    comicTypes: [],
    heroes: [],
    storyArcs: [],
    writers: [],
    publishers: [],
    formats: [],
    tags: [],
  },
  config: { chunkSize: 16 * 1024 * 1024, maxUploadBytes: 2 * 1024 * 1024 * 1024 },
  view: new URLSearchParams(location.search).get('view') || localStorage.getItem('comics_view') || 'library',
  groupBy: localStorage.getItem('comics_group_by') || 'series',
  activeCollection: null,
  filters: { q: '', format: '', tag: '', sort: 'series' },
  selectedComicId: null,
  uploadQueue: [],
  isUploading: false,
};

let activeDetailComic = null;
let fetchAbortController = null;
let historyDepth = 0;

function pushHistoryLayer(layer) {
  try {
    historyDepth += 1;
    window.history.pushState({ comicsLayer: layer, depth: historyDepth }, '');
  } catch {}
}

function popHistoryIfLayer() {
  if (historyDepth > 0) {
    historyDepth -= 1;
    try {
      window.history.back();
    } catch {}
  }
}

function bookThicknessPx(pageCount) {
  const pages = Number(pageCount || 32);
  return Math.max(3, Math.min(11, Math.round(2.5 + Math.sqrt(pages) * 0.25)));
}

function findNextComicInOrder(comic) {
  if (!comic) return null;
  const searchPool = state.comics.length > 1 ? state.comics : state.allComics;
  const idx = searchPool.findIndex((c) => c.id === comic.id);
  if (idx >= 0 && idx + 1 < searchPool.length) {
    const candidate = searchPool[idx + 1];
    // If browsing a collection or same series, always offer next
    if (state.activeCollection || (comic.series && candidate.series && comic.series.toLowerCase() === candidate.series.toLowerCase())) {
      return candidate;
    }
  }
  if (comic.series) {
    const sameSeries = state.allComics.filter(
      (c) => c.series && c.series.toLowerCase() === comic.series.toLowerCase(),
    );
    const sIdx = sameSeries.findIndex((c) => c.id === comic.id);
    if (sIdx >= 0 && sIdx + 1 < sameSeries.length) return sameSeries[sIdx + 1];
  }
  return null;
}

const offlineManager = new OfflineManager({
  onChange: (ev) => handleOfflineEvent(ev),
  onInstallReady: (ready) => {
    document.getElementById('installAppBtn')?.classList.toggle('hidden', !ready);
  },
});

const reader = new ComicReader({
  offlineManager,
  getNextComic: (comic) => findNextComicInOrder(comic),
  onOpen: (_comic, { fromHistory } = {}) => {
    if (!fromHistory) pushHistoryLayer('reader');
  },
  onClose: (_comic, { fromHistory } = {}) => {
    if (!fromHistory && window.history.state?.comicsLayer === 'reader') {
      popHistoryIfLayer();
    }
    if (!state.loading) {
      renderContinueReading();
      if (state.view === 'coverflow') {
        const active = coverflow.getActiveComic();
        if (active) renderColophon(active);
      } else if (state.view === 'library') {
        renderLibrary();
      } else if (state.view === 'list') {
        renderList();
      }
    }
  },
  onProgressChange: () => {
    renderContinueReading();
  },
});

const coverflow = new CoverFlow({
  viewport: document.getElementById('coverflowViewport'),
  track: document.getElementById('coverflowTrack'),
  aura: document.getElementById('coverflowAura'),
  scrubber: document.getElementById('cfScrubber'),
  scrubberTooltip: document.getElementById('cfScrubberTooltip'),
  counter: document.getElementById('cfCounter'),
  prevBtn: document.getElementById('cfPrevBtn'),
  nextBtn: document.getElementById('cfNextBtn'),
  onSelect: (comic) => renderColophon(comic),
  onOpen: (comic) => reader.open(comic),
});

// ---------- FORMATTERS ----------

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let val = bytes;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return `${val >= 10 || i === 0 ? Math.round(val) : val.toFixed(1)} ${units[i]}`;
}

function formatNumber(n) {
  return new Intl.NumberFormat('es-AR').format(Number(n || 0));
}

function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return `~${Math.max(1, Math.round(seconds))}s`;
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return `~${m}m ${s}s`;
}

function toast(message, type = 'info') {
  const stack = document.getElementById('toastStack');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(8px)';
    el.style.transition = 'opacity 0.2s ease, transform 0.2s ease';
    setTimeout(() => el.remove(), 220);
  }, 3600);
}

function notifyDownloadStart(comic) {
  if (!comic) return;
  toast(`Iniciando descarga: ${comic.title} (${formatBytes(comic.fileSize)})`, 'info');
}

// ---------- OFFLINE & PWA EVENTS ----------

function handleOfflineEvent(ev) {
  if (ev.event === 'connectivity') {
    document.getElementById('offlineBanner').classList.toggle('hidden', ev.online);
    if (ev.online) {
      toast('Conexión recuperada', 'success');
      fetchComics().catch(() => {});
    } else {
      toast('Modo sin conexión activo');
    }
  } else if (ev.event === 'done' && ev.comic) {
    toast(`Guardado offline: ${ev.comic.title}`, 'success');
  } else if (ev.event === 'error') {
    toast(ev.error || 'Error al descargar offline', 'error');
  } else if (ev.event === 'removed') {
    toast('Eliminado del almacenamiento offline');
  }
  syncOfflineUi();
}

function syncOfflineUi() {
  const saved = offlineManager.getSavedComics();
  const activeCount = offlineManager.getActiveDownloadCount();
  const badgeVal = activeCount > 0 ? `${activeCount}` : saved.length > 0 ? `${saved.length}` : '';

  for (const id of ['navOfflineBadge', 'mobileOfflineBadge']) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.textContent = badgeVal;
    el.classList.toggle('hidden', !badgeVal);
    el.classList.toggle('is-active-dl', activeCount > 0);
  }

  const pill = document.getElementById('bgDownloadPill');
  if (activeCount > 0) {
    const entries = [...offlineManager.downloading.values()];
    const first = entries[0];
    const avgPct = Math.round(entries.reduce((s, e) => s + (e.pct || 0), 0) / entries.length);
    const title = first?.comic?.title || 'Cómic';
    document.getElementById('bgPillText').textContent =
      entries.length === 1
        ? `Descargando ${title} · ${avgPct}%`
        : `Descargando ${entries.length} cómics · ${avgPct}%`;
    document.getElementById('bgPillFill').style.width = `${Math.max(4, avgPct)}%`;
    pill.classList.remove('hidden');
  } else {
    pill.classList.add('hidden');
  }

  // Global reactive sync across ALL rendered offline buttons in Grid, List, CoverFlow, Detail, Reader!
  document.querySelectorAll('[data-offline-comic-id]').forEach((btn) => {
    const cid = btn.dataset.offlineComicId;
    const isShort = btn.dataset.offlineShort === '1';
    const isSaved = offlineManager.isSaved(cid);
    const prog = offlineManager.getProgress(cid);
    btn.classList.toggle('is-saved', isSaved);
    btn.classList.toggle('is-downloading', Boolean(prog));
    if (prog) {
      btn.style.setProperty('--dl-pct', `${prog.pct}%`);
      btn.textContent = `${prog.pct}%`;
    } else {
      btn.style.removeProperty('--dl-pct');
      btn.textContent = isSaved ? '✓ Offline' : isShort ? 'Offline' : 'Guardar offline';
    }
  });

  document.querySelectorAll('[data-offline-tag-id]').forEach((tag) => {
    const cid = tag.dataset.offlineTagId;
    const fmt = tag.dataset.comicFormat || '';
    const isSaved = offlineManager.isSaved(cid);
    tag.classList.toggle('is-offline-tag', isSaved);
    tag.textContent = isSaved ? `✓ ${fmt}` : fmt;
  });

  const activeCf = coverflow.getActiveComic();
  if (activeCf) {
    syncOfflineButtonState(activeCf, document.getElementById('cfOfflineBtn'), document.getElementById('cfOfflineLabel'));
  }
  if (activeDetailComic && !document.getElementById('detailModal').classList.contains('hidden')) {
    syncOfflineButtonState(activeDetailComic, document.getElementById('detailOfflineBtn'));
  }
  reader.syncOfflineButton();

  if (state.view === 'offline') {
    renderOfflineView();
  }
}

function syncOfflineButtonState(comic, btn, labelEl = null) {
  if (!comic || !btn) return;
  const saved = offlineManager.isSaved(comic.id);
  const prog = offlineManager.getProgress(comic.id);
  const target = labelEl || btn;

  btn.classList.toggle('is-saved', saved);
  btn.classList.toggle('is-downloading', Boolean(prog));
  if (prog) {
    btn.style.setProperty('--dl-pct', `${prog.pct}%`);
    target.textContent = `${prog.pct}%`;
  } else if (saved) {
    btn.style.removeProperty('--dl-pct');
    target.textContent = '✓ Offline';
  } else {
    btn.style.removeProperty('--dl-pct');
    target.textContent = labelEl ? 'Offline' : 'Guardar offline';
  }
}

function toggleOfflineForComic(comic) {
  if (!comic) return;
  if (offlineManager.isDownloading(comic.id)) {
    offlineManager.cancelDownload(comic.id);
  } else if (offlineManager.isSaved(comic.id)) {
    if (confirm(`¿Quitar "${comic.title}" del almacenamiento offline de este dispositivo?`)) {
      offlineManager.removeComic(comic);
    }
  } else {
    offlineManager.downloadComic(comic);
  }
}

// ---------- API ----------

async function api(url, opts = {}) {
  const res = await fetch(url, opts);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = new Error(data?.error || `Error HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

async function fetchConfig() {
  try {
    const data = await api('/api/config');
    state.config = { ...state.config, ...data };
  } catch {
    // offline or defaults
  }
}

async function fetchComics(preserveId = null) {
  if (fetchAbortController) fetchAbortController.abort();
  fetchAbortController = new AbortController();
  const signal = fetchAbortController.signal;

  const params = new URLSearchParams();
  if (state.filters.q) params.set('q', state.filters.q);
  if (state.filters.format) params.set('format', state.filters.format);
  if (state.filters.tag) params.set('tag', state.filters.tag);
  if (state.filters.sort) params.set('sort', state.filters.sort);

  try {
    const data = await api(`/api/comics?${params.toString()}`, { signal });
    if (data.offline && !data.comics?.length) {
      document.getElementById('offlineBanner').classList.remove('hidden');
      state.allComics = offlineManager.getSavedComics();
    } else {
      document.getElementById('offlineBanner').classList.add('hidden');
      state.allComics = data.comics || [];
      if (data.facets?.stats) state.facets = data.facets;
    }
  } catch (err) {
    if (err.name === 'AbortError') return;
    document.getElementById('offlineBanner').classList.remove('hidden');
    state.allComics = offlineManager.getSavedComics();
  }

  state.loading = false;
  document.getElementById('loadingSkeleton')?.classList.add('hidden');
  applyActiveCollectionScope();
  renderStatsAndFacets();
  renderActiveFilterChips();
  renderActiveView(preserveId || state.selectedComicId);
  syncOfflineUi();
}

function getGroupValue(comic, field) {
  if (field === 'writer') return (comic.writer || comic.artist || '').trim();
  return String(comic[field] || '').trim();
}

function applyActiveCollectionScope() {
  if (!state.activeCollection) {
    state.comics = state.allComics;
    return;
  }
  const { field, value } = state.activeCollection;
  const filtered = state.allComics.filter((c) => {
    const v = getGroupValue(c, field);
    return value === '__unassigned__' ? v === '' : v.toLowerCase() === value.toLowerCase();
  });
  if (!filtered.length && state.allComics.length) {
    state.activeCollection = null;
    state.comics = state.allComics;
  } else {
    state.comics = filtered;
  }
}

// ---------- MODALS ----------

function openModal(id, { fromHistory = false } = {}) {
  const el = document.getElementById(id);
  if (!el) return;
  const wasHidden = el.classList.contains('hidden');
  el.classList.remove('hidden');
  if (wasHidden && !fromHistory) {
    pushHistoryLayer(`modal:${id}`);
  }
}

function closeModal(id, { fromHistory = false } = {}) {
  const el = document.getElementById(id);
  if (!el || el.classList.contains('hidden')) return;
  el.classList.add('hidden');
  if (!fromHistory && window.history.state?.comicsLayer === `modal:${id}`) {
    popHistoryIfLayer();
  }
  syncUploadPillVisibility();
}

function closeAllModals({ fromHistory = false } = {}) {
  document.querySelectorAll('.modal-backdrop:not(.hidden)').forEach((m) => {
    closeModal(m.id, { fromHistory });
  });
}

// ---------- STATS, FACETS & ACTIVE FILTER CHIPS ----------

function renderStatsAndFacets() {
  const { stats, formats } = state.facets;
  document.getElementById('statComics').textContent = formatNumber(stats.totalComics || state.allComics.length);
  document.getElementById('statPages').textContent = formatNumber(stats.totalPages);
  document.getElementById('statSize').textContent = formatBytes(stats.totalBytes);

  const pillsWrap = document.getElementById('formatPills');
  pillsWrap.innerHTML = '';
  const allBtn = document.createElement('button');
  allBtn.className = `pill${state.filters.format === '' ? ' active' : ''}`;
  allBtn.dataset.format = '';
  allBtn.textContent = 'Todos';
  pillsWrap.appendChild(allBtn);

  for (const f of formats || []) {
    const btn = document.createElement('button');
    btn.className = `pill${state.filters.format === f.name ? ' active' : ''}`;
    btn.dataset.format = f.name;
    btn.textContent = `${f.name} (${f.count})`;
    pillsWrap.appendChild(btn);
  }

  const hasFilters = Boolean(state.filters.q || state.filters.format || state.filters.tag || state.activeCollection);
  document.getElementById('clearFiltersBtn').classList.toggle('hidden', !hasFilters);
}

function renderActiveFilterChips() {
  const wrap = document.getElementById('activeFilterChips');
  if (!wrap) return;
  wrap.innerHTML = '';
  const chips = [];

  if (state.filters.q) {
    chips.push({
      label: `Búsqueda: "${state.filters.q}"`,
      onRemove: () => {
        state.filters.q = '';
        document.getElementById('searchInput').value = '';
        syncSearchClearBtn();
        fetchComics();
      },
    });
  }
  if (state.filters.tag) {
    chips.push({
      label: `Etiqueta: #${state.filters.tag}`,
      onRemove: () => {
        state.filters.tag = '';
        fetchComics();
      },
    });
  }
  if (state.filters.format) {
    chips.push({
      label: `Formato: ${state.filters.format}`,
      onRemove: () => {
        state.filters.format = '';
        fetchComics();
      },
    });
  }
  if (state.activeCollection) {
    chips.push({
      label: state.activeCollection.label,
      onRemove: () => {
        state.activeCollection = null;
        applyActiveCollectionScope();
        renderStatsAndFacets();
        renderActiveFilterChips();
        renderActiveView();
      },
    });
  }

  if (!chips.length) {
    wrap.classList.add('hidden');
    return;
  }

  wrap.classList.remove('hidden');
  for (const ch of chips) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'active-chip';
    btn.innerHTML = `<span></span><span class="chip-x" aria-hidden="true">&times;</span>`;
    btn.querySelector('span').textContent = ch.label;
    btn.addEventListener('click', ch.onRemove);
    wrap.appendChild(btn);
  }
}

// ---------- CONTINUE READING RAIL ----------

function renderContinueReading() {
  const section = document.getElementById('continueReadingSection');
  const rail = document.getElementById('continueReadingRail');
  const countEl = document.getElementById('continueReadingCount');
  if (!section || !rail) return;

  // Hide continue reading while actively searching to keep results above the fold
  if (state.filters.q || state.filters.tag || !state.allComics.length) {
    section.classList.add('hidden');
    return;
  }

  const progMap = getReadingProgressMap();
  const byId = new Map(state.allComics.map((c) => [c.id, c]));
  const entries = Object.entries(progMap)
    .map(([id, p]) => ({ comic: byId.get(id), prog: p }))
    .filter((x) => x.comic && x.prog.page > 0 && x.comic.pageCount > 1)
    .sort((a, b) => (b.prog.updatedAt || 0) - (a.prog.updatedAt || 0))
    .slice(0, 8);

  if (!entries.length) {
    section.classList.add('hidden');
    return;
  }

  section.classList.remove('hidden');
  countEl.textContent = `${entries.length} ${entries.length === 1 ? 'ejemplar en curso' : 'ejemplares en curso'}`;
  rail.innerHTML = '';
  const frag = document.createDocumentFragment();

  for (const { comic, prog } of entries) {
    const pct = Math.min(100, Math.round(((prog.page + 1) / comic.pageCount) * 100));
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'continue-card';
    card.style.setProperty('--card-glow', comic.dominantColor || '#e8412f');
    card.addEventListener('click', () => {
      haptic(8);
      reader.open(comic);
    });

    const cover = document.createElement('div');
    cover.className = 'continue-cover book-physical';
    cover.style.setProperty('--book-thickness', `${bookThicknessPx(comic.pageCount)}px`);
    const img = document.createElement('img');
    img.src = comic.coverUrl;
    img.alt = comic.title;
    img.loading = 'lazy';
    img.decoding = 'async';
    cover.appendChild(img);

    const info = document.createElement('div');
    info.className = 'continue-info';

    const title = document.createElement('div');
    title.className = 'continue-title';
    title.textContent = comic.title;

    const meta = document.createElement('div');
    meta.className = 'continue-meta';
    meta.textContent = `Pág. ${prog.page + 1} de ${comic.pageCount} · ${pct}%`;

    const bar = document.createElement('div');
    bar.className = 'continue-bar';
    const fill = document.createElement('div');
    fill.className = 'continue-bar-fill';
    fill.style.width = `${pct}%`;
    bar.appendChild(fill);

    const cta = document.createElement('span');
    cta.className = 'continue-cta';
    cta.textContent = pct >= 98 ? 'Releer →' : 'Continuar →';

    info.append(title, meta, bar, cta);
    card.append(cover, info);
    frag.appendChild(card);
  }
  rail.appendChild(frag);
}

// ---------- VIEW & GROUPING ----------

function setView(viewName, { preserveId = null, skipRender = false } = {}) {
  if (!['library', 'coverflow', 'offline', 'list'].includes(viewName)) viewName = 'library';
  state.view = viewName;
  localStorage.setItem('comics_view', viewName);

  document.querySelectorAll('.view-btn, .tab-item[data-view]').forEach((btn) => {
    const active = btn.dataset.view === viewName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  document.getElementById('filterBar').classList.toggle('hidden', viewName === 'offline');
  if (!skipRender && !state.loading) {
    renderActiveView(preserveId || state.selectedComicId);
  }
}

function setGroupBy(field) {
  if (!GROUP_LABELS[field]) field = 'series';
  state.groupBy = field;
  localStorage.setItem('comics_group_by', field);
  document.querySelectorAll('.group-tab').forEach((btn) => {
    const active = btn.dataset.group === field;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  if (state.view === 'library' && !state.loading) renderLibrary();
}

function openCollectionInCoverFlow(field, value, displayTitle, startComicId = null) {
  haptic(8);
  state.activeCollection = { field, value, label: displayTitle };
  applyActiveCollectionScope();
  renderStatsAndFacets();
  renderActiveFilterChips();
  pushHistoryLayer('collection');
  setView('coverflow', { preserveId: startComicId });
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function renderActiveView(preserveId = null) {
  if (state.loading) return;
  const libEl = document.getElementById('libraryView');
  const cfEl = document.getElementById('coverflowView');
  const offEl = document.getElementById('offlineView');
  const listEl = document.getElementById('listView');
  const emptyEl = document.getElementById('emptyState');

  if (state.view === 'offline') {
    libEl.classList.add('hidden');
    cfEl.classList.add('hidden');
    listEl.classList.add('hidden');
    emptyEl.classList.add('hidden');
    offEl.classList.remove('hidden');
    renderOfflineView();
    return;
  }

  offEl.classList.add('hidden');
  const sourceList = state.view === 'library' ? state.allComics : state.comics;

  if (!sourceList.length) {
    libEl.classList.add('hidden');
    cfEl.classList.add('hidden');
    listEl.classList.add('hidden');
    emptyEl.classList.remove('hidden');

    const hasFilters = Boolean(state.filters.q || state.filters.format || state.filters.tag || state.activeCollection);
    document.getElementById('emptyTitle').textContent = hasFilters
      ? 'Ningún cómic coincide con este filtro'
      : 'Subí tu primer cómic al archivo';
    document.getElementById('emptyResetBtn').classList.toggle('hidden', !hasFilters);
    document.getElementById('emptyActionBtn').classList.toggle('hidden', hasFilters);
    return;
  }

  emptyEl.classList.add('hidden');
  libEl.classList.toggle('hidden', state.view !== 'library');
  cfEl.classList.toggle('hidden', state.view !== 'coverflow');
  listEl.classList.toggle('hidden', state.view !== 'list');

  if (state.view === 'library') {
    renderContinueReading();
    renderLibrary();
  } else if (state.view === 'coverflow') {
    renderCoverFlowContext();
    coverflow.setItems(state.comics, preserveId);
  } else {
    renderList();
  }
}

// ---------- OFFLINE VIEW ----------

async function renderOfflineQuota() {
  const label = document.getElementById('offlineQuotaLabel');
  const fill = document.getElementById('offlineQuotaFill');
  const clearBtn = document.getElementById('clearAllOfflineBtn');
  if (!label || !fill) return;
  const savedCount = offlineManager.getSavedComics().length;
  clearBtn?.classList.toggle('hidden', savedCount === 0);

  const est = await offlineManager.getStorageEstimate();
  if (est.quota > 0) {
    const pct = Math.min(100, Math.round((est.usage / est.quota) * 100));
    label.textContent = `Almacenamiento usado: ${formatBytes(est.usage)} de ${formatBytes(est.quota)} (${pct}%)`;
    fill.style.width = `${Math.max(pct > 0 ? 2 : 0, pct)}%`;
  } else {
    label.textContent = `Guardado en caché local: ${formatBytes(offlineManager.getTotalOfflineBytes())}`;
    fill.style.width = savedCount > 0 ? '18%' : '0%';
  }
}

function renderOfflineView() {
  const saved = offlineManager.getSavedComics();
  const totalBytes = offlineManager.getTotalOfflineBytes();
  document.getElementById('offlineStorageSummary').textContent =
    `${saved.length} ${saved.length === 1 ? 'cómic guardado' : 'cómics guardados'} · ${formatBytes(totalBytes)} en este dispositivo`;
  renderOfflineQuota();

  const activeWrap = document.getElementById('offlineActiveQueue');
  activeWrap.innerHTML = '';
  for (const [comicId, prog] of offlineManager.downloading.entries()) {
    const row = document.createElement('div');
    row.className = 'queue-item';
    row.innerHTML = `
      <div class="queue-head">
        <span class="queue-name"></span>
        <span class="queue-status"></span>
      </div>
      <div class="progress-track"><div class="progress-fill" style="width:${prog.pct}%"></div></div>
      <div class="offline-dl-footer">
        <span class="queue-detail-msg">Descargando en segundo plano (${prog.done}/${prog.total} págs)</span>
        <button class="btn-link cancel-dl-btn" type="button">Cancelar</button>
      </div>
    `;
    row.querySelector('.queue-name').textContent = prog.comic?.title || 'Cómic';
    row.querySelector('.queue-status').textContent = `${prog.pct}%`;
    row.querySelector('.cancel-dl-btn').addEventListener('click', () => offlineManager.cancelDownload(comicId));
    activeWrap.appendChild(row);
  }

  const grid = document.getElementById('offlineGrid');
  const empty = document.getElementById('offlineEmpty');
  grid.innerHTML = '';

  if (!saved.length && !offlineManager.downloading.size) {
    empty.classList.remove('hidden');
    grid.classList.add('hidden');
    return;
  }

  empty.classList.add('hidden');
  grid.classList.remove('hidden');
  const frag = document.createDocumentFragment();

  for (const comic of saved) {
    const prog = getComicProgress(comic.id);
    const pct = prog && comic.pageCount ? Math.min(100, Math.round(((prog.page + 1) / comic.pageCount) * 100)) : 0;

    const card = document.createElement('article');
    card.className = 'comic-card';

    const coverWrap = document.createElement('div');
    coverWrap.className = 'comic-cover-wrap book-physical';
    coverWrap.style.setProperty('--book-thickness', `${bookThicknessPx(comic.pageCount)}px`);
    coverWrap.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      reader.open(comic);
    });

    const img = document.createElement('img');
    img.src = comic.coverUrl;
    img.alt = comic.title;
    img.loading = 'lazy';

    const badge = document.createElement('span');
    badge.className = 'comic-format-tag is-offline-tag';
    badge.textContent = '✓ OFFLINE';

    const hover = document.createElement('div');
    hover.className = 'comic-hover-actions';
    const row = document.createElement('div');
    row.className = 'comic-hover-row';

    const readBtn = document.createElement('button');
    readBtn.className = 'btn btn-primary';
    readBtn.type = 'button';
    readBtn.textContent = pct > 0 ? 'Continuar' : 'Leer';
    readBtn.addEventListener('click', () => reader.open(comic));

    const rmBtn = document.createElement('button');
    rmBtn.className = 'btn btn-danger';
    rmBtn.type = 'button';
    rmBtn.textContent = 'Quitar';
    rmBtn.addEventListener('click', () => {
      if (confirm(`¿Quitar "${comic.title}" del almacenamiento offline?`)) {
        offlineManager.removeComic(comic);
      }
    });

    row.append(readBtn, rmBtn);
    hover.appendChild(row);
    coverWrap.append(img, badge, hover);

    if (pct > 0) {
      const pBar = document.createElement('div');
      pBar.className = 'card-progress-bar';
      pBar.innerHTML = `<div style="width:${pct}%"></div>`;
      coverWrap.appendChild(pBar);
    }

    const meta = document.createElement('div');
    meta.className = 'comic-meta';
    const tLine = document.createElement('div');
    tLine.className = 'comic-title-line';
    tLine.textContent = comic.title;
    tLine.addEventListener('click', () => reader.open(comic));
    const sub = document.createElement('div');
    sub.className = 'comic-sub-line';
    sub.textContent = pct > 0 ? `Pág. ${prog.page + 1}/${comic.pageCount} · Listo offline` : `${comic.pageCount} págs · Listo sin conexión`;
    meta.append(tLine, sub);

    card.append(coverWrap, meta);
    frag.appendChild(card);
  }

  grid.appendChild(frag);
}

// ---------- LIBRARY GROUPED & DIRECT SEARCH RENDERER ----------

function renderLibrary() {
  const collectionsGrid = document.getElementById('collectionsGrid');
  const flatGrid = document.getElementById('comicGrid');
  const hint = document.getElementById('libraryHint');

  // Direct search UX: when typing a query or filtering a tag, show matching comics directly!
  const directMode = state.groupBy === 'all' || Boolean(state.filters.q) || Boolean(state.filters.tag);
  if (directMode) {
    collectionsGrid.classList.add('hidden');
    flatGrid.classList.remove('hidden');
    hint.textContent = state.filters.q
      ? `${state.allComics.length} ${state.allComics.length === 1 ? 'resultado directo' : 'resultados directos'} para "${state.filters.q}".`
      : `${state.allComics.length} ejemplares · Tocá una portada para leer o el título para ver la ficha.`;
    renderFlatGrid(state.allComics);
    return;
  }

  flatGrid.classList.add('hidden');
  collectionsGrid.classList.remove('hidden');

  const field = state.groupBy;
  const meta = GROUP_LABELS[field];
  const progMap = getReadingProgressMap();
  const buckets = new Map();

  for (const comic of state.allComics) {
    const raw = getGroupValue(comic, field);
    const key = raw ? raw.toLowerCase() : '__unassigned__';
    if (!buckets.has(key)) {
      buckets.set(key, {
        key: raw || '__unassigned__',
        title: raw || meta.empty,
        unassigned: !raw,
        comics: [],
        totalPages: 0,
        totalBytes: 0,
        startedCount: 0,
        formats: new Set(),
      });
    }
    const b = buckets.get(key);
    b.comics.push(comic);
    b.totalPages += comic.pageCount || 0;
    b.totalBytes += comic.fileSize || 0;
    if (progMap[comic.id]?.page > 0) b.startedCount += 1;
    b.formats.add(comic.format);
  }

  const groups = [...buckets.values()].sort((a, b) => {
    if (a.unassigned !== b.unassigned) return a.unassigned ? 1 : -1;
    return b.comics.length - a.comics.length || a.title.localeCompare(b.title, 'es');
  });

  hint.textContent = `${groups.length} ${groups.length === 1 ? 'colección' : 'colecciones'} por ${meta.label.toLowerCase()} · Tocá una para explorar sus episodios en CoverFlow 3D.`;

  collectionsGrid.innerHTML = '';
  const frag = document.createDocumentFragment();

  groups.forEach((g, idx) => {
    const card = document.createElement('article');
    card.className = 'collection-card anim-card';
    card.style.setProperty('--stagger', `${Math.min(idx, 10) * 24}ms`);
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.style.setProperty('--card-glow', g.comics[0]?.dominantColor || '#e8412f');

    const openGroup = () => openCollectionInCoverFlow(field, g.key, `${meta.label}: ${g.title}`);
    card.addEventListener('click', openGroup);
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openGroup();
      }
    });

    const stack = document.createElement('div');
    stack.className = 'collection-stack';
    g.comics.slice(0, 3).forEach((c, cIdx) => {
      const wrap = document.createElement('div');
      wrap.className = `stack-cover layer-${cIdx} book-physical`;
      wrap.style.setProperty('--book-thickness', `${bookThicknessPx(c.pageCount)}px`);
      const img = document.createElement('img');
      img.src = c.coverUrl;
      img.alt = cIdx === 0 ? g.title : '';
      img.loading = 'lazy';
      img.decoding = 'async';
      wrap.appendChild(img);
      stack.appendChild(wrap);
    });

    const info = document.createElement('div');
    info.className = 'collection-meta';

    const kicker = document.createElement('div');
    kicker.className = 'collection-kicker';
    const kLabel = document.createElement('span');
    kLabel.textContent = meta.label;
    const kCount = document.createElement('span');
    kCount.className = 'collection-count';
    kCount.textContent = `${g.comics.length} ${g.comics.length === 1 ? 'ep.' : 'eps.'}`;
    kicker.append(kLabel, kCount);

    const h3 = document.createElement('h3');
    h3.className = 'collection-title';
    h3.textContent = g.title;

    const sub = document.createElement('div');
    sub.className = 'collection-sub';
    const extras = [];
    if (g.startedCount > 0) extras.push(`${g.startedCount} en curso`);
    extras.push(`${formatNumber(g.totalPages)} págs`);
    extras.push([...g.formats].slice(0, 3).join(' · '));
    sub.textContent = extras.join(' · ');

    const cta = document.createElement('div');
    cta.className = 'collection-cta';
    cta.innerHTML = '<span>Abrir en CoverFlow</span><span class="cta-arrow">→</span>';

    info.append(kicker, h3, sub, cta);
    card.append(stack, info);
    frag.appendChild(card);
  });

  collectionsGrid.appendChild(frag);
}

function renderFlatGrid(list) {
  const grid = document.getElementById('comicGrid');
  grid.innerHTML = '';
  const frag = document.createDocumentFragment();
  const progMap = getReadingProgressMap();

  list.forEach((comic, idx) => {
    const prog = progMap[comic.id];
    const pct = prog && comic.pageCount ? Math.min(100, Math.round(((prog.page + 1) / comic.pageCount) * 100)) : 0;

    const card = document.createElement('article');
    card.className = 'comic-card anim-card';
    card.style.setProperty('--stagger', `${Math.min(idx, 10) * 20}ms`);

    const coverWrap = document.createElement('div');
    coverWrap.className = 'comic-cover-wrap book-physical';
    coverWrap.style.setProperty('--book-thickness', `${bookThicknessPx(comic.pageCount)}px`);
    coverWrap.addEventListener('click', (e) => {
      if (e.target.closest('button, a')) return;
      reader.open(comic);
    });

    const img = document.createElement('img');
    img.src = comic.coverUrl;
    img.alt = comic.title;
    img.loading = 'lazy';
    img.decoding = 'async';

    const fmt = document.createElement('span');
    fmt.dataset.offlineTagId = comic.id;
    fmt.dataset.comicFormat = comic.format;
    fmt.className = `comic-format-tag${offlineManager.isSaved(comic.id) ? ' is-offline-tag' : ''}`;
    fmt.textContent = offlineManager.isSaved(comic.id) ? `✓ ${comic.format}` : comic.format;

    const hover = document.createElement('div');
    hover.className = 'comic-hover-actions';

    const readBtn = document.createElement('button');
    readBtn.className = 'btn btn-primary';
    readBtn.type = 'button';
    readBtn.textContent = pct > 0 ? 'Continuar' : 'Leer';
    readBtn.addEventListener('click', () => reader.open(comic));

    const offBtn = document.createElement('button');
    offBtn.className = `btn btn-secondary${offlineManager.isSaved(comic.id) ? ' is-saved' : ''}`;
    offBtn.type = 'button';
    offBtn.dataset.offlineComicId = comic.id;
    offBtn.dataset.offlineShort = '1';
    offBtn.textContent = offlineManager.isSaved(comic.id) ? '✓ Offline' : 'Offline';
    offBtn.addEventListener('click', () => toggleOfflineForComic(comic));

    const row = document.createElement('div');
    row.className = 'comic-hover-row';
    row.append(readBtn, offBtn);
    hover.appendChild(row);

    coverWrap.append(img, fmt, hover);

    if (pct > 0) {
      const pBar = document.createElement('div');
      pBar.className = 'card-progress-bar';
      pBar.innerHTML = `<div style="width:${pct}%"></div>`;
      coverWrap.appendChild(pBar);
    }

    const meta = document.createElement('div');
    meta.className = 'comic-meta';

    if (comic.series || comic.issueNumber || comic.hero) {
      const sLine = document.createElement('div');
      sLine.className = 'comic-series-line';
      sLine.textContent = [comic.series || comic.hero, comic.issueNumber ? `#${comic.issueNumber}` : ''].filter(Boolean).join(' ');
      meta.appendChild(sLine);
    }

    const tLine = document.createElement('div');
    tLine.className = 'comic-title-line';
    tLine.textContent = comic.title;
    tLine.addEventListener('click', () => openDetailModal(comic));

    const sub = document.createElement('div');
    sub.className = 'comic-sub-line';
    sub.textContent = pct > 0
      ? `Pág. ${prog.page + 1}/${comic.pageCount} · ${formatBytes(comic.fileSize)}`
      : `${comic.pageCount} págs · ${formatBytes(comic.fileSize)}${comic.year ? ` · ${comic.year}` : ''}`;

    // Always-visible tactile action bar on touch devices (no invisible :hover actions!)
    const touchBar = document.createElement('div');
    touchBar.className = 'card-touch-actions';
    const tRead = document.createElement('button');
    tRead.type = 'button';
    tRead.className = 'btn btn-primary btn-xs';
    tRead.textContent = pct > 0 ? 'Continuar' : 'Leer';
    tRead.addEventListener('click', () => reader.open(comic));

    const tOff = document.createElement('button');
    tOff.type = 'button';
    tOff.className = `btn btn-secondary btn-xs${offlineManager.isSaved(comic.id) ? ' is-saved' : ''}`;
    tOff.dataset.offlineComicId = comic.id;
    tOff.dataset.offlineShort = '1';
    tOff.textContent = offlineManager.isSaved(comic.id) ? '✓ Offline' : 'Offline';
    tOff.addEventListener('click', () => toggleOfflineForComic(comic));

    touchBar.append(tRead, tOff);

    meta.append(tLine, sub, touchBar);
    card.append(coverWrap, meta);
    frag.appendChild(card);
  });

  grid.appendChild(frag);
}

// ---------- COVERFLOW CONTEXT & COLOPHON ----------

function renderCoverFlowContext() {
  const label = document.getElementById('cfContextLabel');
  const resetBtn = document.getElementById('cfShowAllBtn');
  const colOffBtn = document.getElementById('cfCollectionOfflineBtn');

  if (state.activeCollection) {
    label.textContent = `${state.activeCollection.label} · ${state.comics.length} ${state.comics.length === 1 ? 'episodio' : 'episodios'}`;
    resetBtn.classList.remove('hidden');
    colOffBtn?.classList.toggle('hidden', state.comics.length < 2);
  } else {
    label.textContent = `Todos los episodios · ${state.comics.length}`;
    resetBtn.classList.add('hidden');
    colOffBtn?.classList.add('hidden');
  }
}

function renderColophon(comic) {
  if (!comic) return;
  state.selectedComicId = comic.id;

  const card = document.getElementById('colophonCard');
  card?.style.setProperty('--card-glow', comic.dominantColor || '#e8412f');

  document.getElementById('cfFormat').textContent = comic.format;
  const seriesParts = [];
  if (comic.series) seriesParts.push(comic.series);
  if (comic.volume) seriesParts.push(`Vol. ${comic.volume}`);
  if (comic.issueNumber) seriesParts.push(`#${comic.issueNumber}`);
  document.getElementById('cfSeries').textContent = seriesParts.join(' · ') || 'EJEMPLAR ÚNICO';

  const toggleBadge = (id, val, prefix = '') => {
    const el = document.getElementById(id);
    if (!el) return;
    if (val) {
      el.textContent = `${prefix}${val}`;
      el.classList.remove('hidden');
    } else {
      el.classList.add('hidden');
    }
  };
  toggleBadge('cfArc', comic.storyArc, 'ARCO: ');
  toggleBadge('cfHero', comic.hero);
  toggleBadge('cfType', comic.comicType);

  document.getElementById('cfRtl').classList.toggle('hidden', comic.readingDirection !== 'rtl');
  document.getElementById('cfTitle').textContent = comic.title;

  const metaParts = [];
  if (comic.writer) metaParts.push(comic.writer);
  if (comic.artist && comic.artist !== comic.writer) metaParts.push(comic.artist);
  if (comic.publisher) metaParts.push(comic.publisher);
  if (comic.year) metaParts.push(String(comic.year));
  metaParts.push(`${comic.pageCount} págs.`);
  metaParts.push(formatBytes(comic.fileSize));
  if (comic.downloadCount > 0) metaParts.push(`${comic.downloadCount} desc.`);
  document.getElementById('cfMeta').textContent = metaParts.join(' · ');

  const summaryEl = document.getElementById('cfSummary');
  if (comic.summary) {
    summaryEl.textContent = comic.summary;
    summaryEl.classList.remove('hidden');
  } else {
    summaryEl.classList.add('hidden');
  }

  // Reading progress indicator + dynamic CTA label
  const prog = getComicProgress(comic.id);
  const progWrap = document.getElementById('cfProgressWrap');
  const readLabel = document.getElementById('cfReadLabel');
  if (prog && prog.page > 0 && comic.pageCount > 1) {
    const pct = Math.min(100, Math.round(((prog.page + 1) / comic.pageCount) * 100));
    document.getElementById('cfProgressFill').style.width = `${pct}%`;
    document.getElementById('cfProgressText').textContent = `Pág. ${prog.page + 1} de ${comic.pageCount} (${pct}%)`;
    progWrap.classList.remove('hidden');
    readLabel.textContent = pct >= 98 ? 'Releer' : `Continuar · pág. ${prog.page + 1}`;
  } else {
    progWrap.classList.add('hidden');
    readLabel.textContent = 'Leer ahora';
  }

  const dlBtn = document.getElementById('cfDownloadBtn');
  dlBtn.href = `/api/comics/${encodeURIComponent(comic.id)}/download`;
  dlBtn.setAttribute('download', comic.originalFilename);
  document.getElementById('cfDownloadLabel').textContent = `${comic.format} · ${formatBytes(comic.fileSize)}`;

  syncOfflineButtonState(comic, document.getElementById('cfOfflineBtn'), document.getElementById('cfOfflineLabel'));
}

// ---------- LIST VIEW (CLEAN RESPONSIVE TABLE) ----------

function renderList() {
  const tbody = document.getElementById('comicListBody');
  tbody.innerHTML = '';
  const frag = document.createDocumentFragment();
  const progMap = getReadingProgressMap();

  state.comics.forEach((comic, idx) => {
    const prog = progMap[comic.id];
    const pct = prog && comic.pageCount ? Math.min(100, Math.round(((prog.page + 1) / comic.pageCount) * 100)) : 0;

    const tr = document.createElement('tr');

    const tdIdx = document.createElement('td');
    tdIdx.className = 'col-index';
    tdIdx.textContent = String(idx + 1).padStart(3, '0');

    const tdItem = document.createElement('td');
    tdItem.className = 'plist-comic';
    const itemWrap = document.createElement('div');
    itemWrap.className = 'list-item-cell';
    const thumb = document.createElement('img');
    thumb.className = 'list-thumb';
    thumb.src = comic.coverUrl;
    thumb.alt = comic.title;
    thumb.loading = 'lazy';
    thumb.addEventListener('click', () => reader.open(comic));

    const textDiv = document.createElement('div');
    textDiv.className = 'list-text-col';
    const titleEl = document.createElement('div');
    titleEl.className = 'list-title';
    titleEl.textContent = comic.title;
    titleEl.title = comic.title;
    titleEl.addEventListener('click', () => openDetailModal(comic));

    const subEl = document.createElement('div');
    subEl.className = 'list-sub';
    subEl.textContent = [
      comic.series,
      comic.volume ? `Vol.${comic.volume}` : '',
      comic.issueNumber ? `#${comic.issueNumber}` : '',
      comic.writer,
    ].filter(Boolean).join(' · ') || comic.originalFilename;
    subEl.title = subEl.textContent;

    textDiv.append(titleEl, subEl);
    itemWrap.append(thumb, textDiv);
    tdItem.appendChild(itemWrap);

    const tdClass = document.createElement('td');
    tdClass.className = 'plist-class hide-mobile';
    const c1 = document.createElement('div');
    c1.className = 'list-class-main';
    c1.textContent = [comic.comicType, comic.hero].filter(Boolean).join(' · ') || '—';
    const c2 = document.createElement('div');
    c2.className = 'list-sub';
    c2.textContent = [comic.publisher, comic.year].filter(Boolean).join(' · ');
    tdClass.append(c1, c2);

    const tdProg = document.createElement('td');
    tdProg.className = 'plist-prog hide-mobile';
    if (pct > 0) {
      tdProg.innerHTML = `<div class="list-prog-val">${pct}%</div><div class="admin-qual-track"><div class="admin-qual-fill q-high" style="width:${pct}%"></div></div>`;
    } else {
      tdProg.innerHTML = `<span class="list-sub">Sin empezar</span>`;
    }

    const tdMeta = document.createElement('td');
    tdMeta.className = 'plist-meta hide-mobile';
    const badge = document.createElement('span');
    badge.className = 'badge-format';
    badge.textContent = comic.format;
    const sizeLine = document.createElement('div');
    sizeLine.className = 'list-sub';
    sizeLine.style.marginTop = '4px';
    sizeLine.textContent = `${comic.pageCount} págs · ${formatBytes(comic.fileSize)}`;
    tdMeta.append(badge, sizeLine);

    const tdAct = document.createElement('td');
    tdAct.className = 'col-actions';
    const actions = document.createElement('div');
    actions.className = 'row-actions';

    const readBtn = document.createElement('button');
    readBtn.className = 'btn btn-primary btn-xs';
    readBtn.type = 'button';
    readBtn.textContent = pct > 0 ? 'Continuar' : 'Leer';
    readBtn.addEventListener('click', () => reader.open(comic));

    const offBtn = document.createElement('button');
    offBtn.className = `btn btn-secondary btn-xs${offlineManager.isSaved(comic.id) ? ' is-saved' : ''}`;
    offBtn.type = 'button';
    offBtn.dataset.offlineComicId = comic.id;
    offBtn.dataset.offlineShort = '1';
    offBtn.textContent = offlineManager.isSaved(comic.id) ? '✓ Offline' : 'Offline';
    offBtn.addEventListener('click', () => toggleOfflineForComic(comic));

    const fichaBtn = document.createElement('button');
    fichaBtn.className = 'btn btn-ghost btn-xs';
    fichaBtn.type = 'button';
    fichaBtn.textContent = 'Ficha';
    fichaBtn.addEventListener('click', () => openDetailModal(comic));

    const dlLink = document.createElement('a');
    dlLink.className = 'btn btn-ghost btn-xs';
    dlLink.href = `/api/comics/${encodeURIComponent(comic.id)}/download`;
    dlLink.setAttribute('download', comic.originalFilename);
    dlLink.textContent = '↓';
    dlLink.title = `Descargar ${comic.originalFilename} (${formatBytes(comic.fileSize)})`;
    dlLink.addEventListener('click', () => notifyDownloadStart(comic));

    actions.append(readBtn, offBtn, fichaBtn, dlLink);
    tdAct.appendChild(actions);
    tr.append(tdIdx, tdItem, tdClass, tdProg, tdMeta, tdAct);
    frag.appendChild(tr);
  });

  tbody.appendChild(frag);
}

// ---------- DETAIL MODAL ----------

function openDetailModal(comic) {
  if (!comic) return;
  activeDetailComic = comic;
  document.getElementById('detailModalPanel')?.style.setProperty('--card-glow', comic.dominantColor || '#e8412f');
  document.getElementById('detailBookWrap')?.style.setProperty('--book-thickness', `${bookThicknessPx(comic.pageCount)}px`);
  document.getElementById('detailCover').src = comic.coverUrl;
  document.getElementById('detailCover').alt = comic.title;

  const badges = document.getElementById('detailBadges');
  badges.innerHTML = '';
  const fmtB = document.createElement('span');
  fmtB.className = 'badge-format';
  fmtB.textContent = comic.format;
  badges.appendChild(fmtB);
  if (comic.comicType) {
    const tb = document.createElement('span');
    tb.className = 'badge-chip';
    tb.textContent = comic.comicType;
    badges.appendChild(tb);
  }
  if (comic.readingDirection === 'rtl') {
    const rtlB = document.createElement('span');
    rtlB.className = 'badge-rtl';
    rtlB.textContent = 'MANGA RTL';
    badges.appendChild(rtlB);
  }

  document.getElementById('detailSeries').textContent = [
    comic.series,
    comic.volume ? `Vol. ${comic.volume}` : '',
    comic.issueNumber ? `#${comic.issueNumber}` : '',
    comic.storyArc ? `Arco: ${comic.storyArc}` : '',
  ].filter(Boolean).join(' · ') || 'ARCHIVO INDIVIDUAL';

  document.getElementById('detailTitle').textContent = comic.title;

  const prog = getComicProgress(comic.id);
  const readBtn = document.getElementById('detailReadBtn');
  if (prog && prog.page > 0 && comic.pageCount > 1) {
    const pct = Math.min(100, Math.round(((prog.page + 1) / comic.pageCount) * 100));
    readBtn.textContent = `Continuar (pág. ${prog.page + 1} · ${pct}%)`;
  } else {
    readBtn.textContent = 'Leer ahora';
  }

  const specs = document.getElementById('detailSpecs');
  specs.innerHTML = '';
  const pairs = [
    ['Tipo de cómic', comic.comicType || '—'],
    ['Héroe / Personaje', comic.hero || '—'],
    ['Arco / Saga', comic.storyArc || '—'],
    ['Páginas / Tamaño', `${comic.pageCount} págs · ${formatBytes(comic.fileSize)}`],
    ['Guionista', comic.writer || '—'],
    ['Dibujante', comic.artist || '—'],
    ['Editorial / Año', [comic.publisher, comic.year].filter(Boolean).join(' · ') || '—'],
    ['Descargas / Lecturas', `${formatNumber(comic.downloadCount)} / ${formatNumber(comic.viewCount)}`],
  ];
  for (const [k, v] of pairs) {
    const div = document.createElement('div');
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    div.append(dt, dd);
    specs.appendChild(div);
  }

  const sumEl = document.getElementById('detailSummary');
  sumEl.textContent = comic.summary || '';
  sumEl.classList.toggle('hidden', !comic.summary);

  const tagsEl = document.getElementById('detailTags');
  tagsEl.innerHTML = '';
  for (const tag of comic.tags || []) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'tag-chip';
    chip.textContent = `#${tag}`;
    chip.addEventListener('click', () => {
      state.filters.tag = tag;
      state.activeCollection = null;
      closeModal('detailModal');
      setView('library', { skipRender: true });
      fetchComics();
    });
    tagsEl.appendChild(chip);
  }

  const dl = document.getElementById('detailDownloadBtn');
  dl.href = `/api/comics/${encodeURIComponent(comic.id)}/download`;
  dl.setAttribute('download', comic.originalFilename);
  dl.textContent = `Descargar (${formatBytes(comic.fileSize)})`;

  syncOfflineButtonState(comic, document.getElementById('detailOfflineBtn'));
  openModal('detailModal');
}

// ---------- XHR CHUNKED UPLOADER (CONTINUOUS PROGRESS, MB/s, ETA, CANCEL, FLOATING PILL) ----------

function syncUploadPillVisibility() {
  const pill = document.getElementById('bgUploadPill');
  const modalOpen = !document.getElementById('uploadModal').classList.contains('hidden');
  const active = state.uploadQueue.find((i) => i.status === 'uploading' || i.status === 'processing');
  if (!pill) return;
  if (!active || modalOpen) {
    pill.classList.add('hidden');
    return;
  }
  const pending = state.uploadQueue.filter((i) => i.status === 'pending' || i.status === 'uploading' || i.status === 'processing').length;
  document.getElementById('bgUploadText').textContent =
    pending > 1
      ? `Subiendo ${active.file.name} (${active.progress}%) · ${pending} en cola`
      : `Subiendo ${active.file.name} · ${active.message}`;
  document.getElementById('bgUploadFill').style.width = `${Math.max(4, active.progress)}%`;
  pill.classList.remove('hidden');
}

function enqueueFiles(fileList) {
  const validExt = /\.(cbr|cbz|cb7|cbt|pdf|epub)$/i;
  const maxBytes = state.config.maxUploadBytes || 2 * 1024 * 1024 * 1024;
  for (const file of Array.from(fileList)) {
    if (!validExt.test(file.name)) {
      toast(`Formato no permitido: ${file.name}. Usá CBR, CBZ, CB7, CBT, PDF o EPUB.`, 'error');
      continue;
    }
    if (file.size <= 0) {
      toast(`Archivo vacío: ${file.name}`, 'error');
      continue;
    }
    if (file.size > maxBytes) {
      toast(`${file.name} excede el máximo permitido (${formatBytes(maxBytes)}).`, 'error');
      continue;
    }
    state.uploadQueue.push({
      id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
      file,
      status: 'pending',
      progress: 0,
      message: `${formatBytes(file.size)} · En cola`,
      detail: '',
      error: '',
      comic: null,
      cancelled: false,
      xhr: null,
      uploadId: null,
    });
  }
  renderUploadQueue();
  if (!state.isUploading && state.uploadQueue.some((i) => i.status === 'pending')) {
    processUploadQueue();
  }
}

function cancelUploadItem(item) {
  item.cancelled = true;
  if (item.xhr) {
    try { item.xhr.abort(); } catch {}
  }
  if (item.uploadId) {
    fetch(`/api/uploads/${encodeURIComponent(item.uploadId)}`, { method: 'DELETE' }).catch(() => {});
  }
  if (item.status === 'pending') {
    item.status = 'cancelled';
    item.message = 'Cancelado';
    item.progress = 0;
    renderUploadQueue();
  }
}

function renderUploadQueue() {
  const wrap = document.getElementById('uploadQueue');
  wrap.innerHTML = '';
  for (const item of state.uploadQueue) {
    const row = document.createElement('div');
    row.className = 'queue-item';
    row.innerHTML = `
      <div class="queue-head">
        <span class="queue-name"></span>
        <span class="queue-status ${item.status}"></span>
      </div>
      <div class="progress-track"><div class="progress-fill ${item.status}" style="width:${item.progress}%"></div></div>
    `;
    row.querySelector('.queue-name').textContent = item.file.name;
    row.querySelector('.queue-status').textContent = item.message;

    const footer = document.createElement('div');
    footer.className = 'offline-dl-footer';
    let hasFooter = false;

    if (item.detail) {
      const det = document.createElement('span');
      det.className = 'queue-detail-msg';
      det.textContent = item.detail;
      footer.appendChild(det);
      hasFooter = true;
    }
    if (item.status === 'pending' || item.status === 'uploading') {
      if (!hasFooter) footer.appendChild(document.createElement('span'));
      const cBtn = document.createElement('button');
      cBtn.type = 'button';
      cBtn.className = 'btn-link';
      cBtn.textContent = 'Cancelar';
      cBtn.addEventListener('click', () => cancelUploadItem(item));
      footer.appendChild(cBtn);
      hasFooter = true;
    } else if (item.status === 'done' && item.comic) {
      const rBtn = document.createElement('button');
      rBtn.type = 'button';
      rBtn.className = 'btn btn-primary btn-xs';
      rBtn.textContent = 'Leer ahora';
      rBtn.addEventListener('click', () => {
        closeModal('uploadModal');
        reader.open(item.comic, 0);
      });
      footer.appendChild(rBtn);
      hasFooter = true;
    }
    if (hasFooter) row.appendChild(footer);

    if (item.error) {
      const errDiv = document.createElement('div');
      errDiv.className = 'queue-err-msg';
      errDiv.textContent = item.error;
      row.appendChild(errDiv);
    }
    wrap.appendChild(row);
  }
  syncUploadPillVisibility();
}

function sendChunkWithXhr(url, blob, item, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    item.xhr = xhr;
    xhr.open('PUT', url, true);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) onProgress(ev.loaded);
    };
    xhr.onload = () => {
      item.xhr = null;
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
      } else {
        let msg = `Error subiendo bloque (${xhr.status})`;
        try {
          const d = JSON.parse(xhr.responseText);
          if (d?.error) msg = d.error;
        } catch {}
        reject(new Error(msg));
      }
    };
    xhr.onerror = () => {
      item.xhr = null;
      reject(new Error('Error de red al subir bloque'));
    };
    xhr.onabort = () => {
      item.xhr = null;
      reject(Object.assign(new Error('Subida cancelada'), { aborted: true }));
    };
    xhr.send(blob);
  });
}

async function uploadSingleItem(item) {
  if (item.cancelled) return null;
  item.status = 'uploading';
  item.progress = 1;
  item.message = 'Iniciando subida...';
  renderUploadQueue();

  const startedAt = performance.now();
  let lastRenderAt = 0;

  try {
    const init = await api('/api/uploads/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: item.file.name, size: item.file.size }),
    });
    item.uploadId = init.uploadId;
    const chunkSize = init.chunkSize || state.config.chunkSize;
    let offset = 0;

    while (offset < item.file.size) {
      if (item.cancelled) throw Object.assign(new Error('Subida cancelada'), { aborted: true });
      const end = Math.min(offset + chunkSize, item.file.size);
      const blob = item.file.slice(offset, end);
      const chunkStartOffset = offset;

      await sendChunkWithXhr(
        `/api/uploads/${encodeURIComponent(item.uploadId)}/chunk?offset=${offset}`,
        blob,
        item,
        (loadedInChunk) => {
          const now = performance.now();
          if (now - lastRenderAt < 120) return;
          lastRenderAt = now;
          const totalSent = Math.min(item.file.size, chunkStartOffset + loadedInChunk);
          const elapsedSec = Math.max(0.2, (now - startedAt) / 1000);
          const bps = totalSent / elapsedSec;
          const eta = bps > 0 ? (item.file.size - totalSent) / bps : 0;
          const pct = Math.min(92, Math.round((totalSent / item.file.size) * 92));
          item.progress = pct;
          item.message = `${pct}% · ${formatBytes(bps)}/s ${formatEta(eta)}`;
          renderUploadQueue();
        },
      );
      offset = end;
      const pct = Math.min(92, Math.round((offset / item.file.size) * 92));
      item.progress = pct;
      item.message = `${pct}% · ${formatBytes(offset)} / ${formatBytes(item.file.size)}`;
      renderUploadQueue();
    }

    item.status = 'processing';
    item.progress = 95;
    item.message = 'Indexando portada y metadatos...';
    renderUploadQueue();

    const completed = await api(`/api/uploads/${encodeURIComponent(item.uploadId)}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });

    const c = completed.comic;
    item.comic = c;
    item.status = 'done';
    item.progress = 100;
    item.message = `Listo · ${c.pageCount} págs · ${c.format}`;
    item.detail = [c.title, c.comicType, c.hero, c.writer].filter(Boolean).join(' · ');
    renderUploadQueue();
    return c;
  } catch (err) {
    if (item.uploadId && item.status === 'uploading') {
      fetch(`/api/uploads/${encodeURIComponent(item.uploadId)}`, { method: 'DELETE' }).catch(() => {});
    }
    if (err.aborted || item.cancelled) {
      item.status = 'cancelled';
      item.progress = 0;
      item.message = 'Cancelado';
      item.error = '';
    } else {
      item.status = 'error';
      item.progress = 100;
      item.message = 'Rechazado';
      item.error = err.message || 'No se pudo subir el archivo';
    }
    renderUploadQueue();
    return null;
  }
}

async function processUploadQueue() {
  if (state.isUploading) return;
  state.isUploading = true;
  let lastCreated = null;
  let successCount = 0;

  while (true) {
    const next = state.uploadQueue.find((i) => i.status === 'pending');
    if (!next) break;
    const comic = await uploadSingleItem(next);
    if (comic) {
      lastCreated = comic;
      successCount += 1;
    }
  }

  state.isUploading = false;
  renderUploadQueue();
  if (successCount > 0) {
    haptic(12);
    toast(successCount === 1 ? `Agregado: ${lastCreated.title}` : `${successCount} cómics agregados`, 'success');
    await fetchComics(lastCreated?.id || null);
  }
}

// ---------- EVENT WIRING ----------

function syncSearchClearBtn() {
  const input = document.getElementById('searchInput');
  const clearBtn = document.getElementById('searchClearBtn');
  const kbd = document.getElementById('searchKbdHint');
  const hasVal = Boolean(input?.value.trim());
  clearBtn?.classList.toggle('hidden', !hasVal);
  kbd?.classList.toggle('hidden', hasVal);
}

function bindGlobalDragAndDrop() {
  const overlay = document.getElementById('globalDropOverlay');
  let dragDepth = 0;

  window.addEventListener('dragenter', (e) => {
    if (reader.isOpen()) return;
    if (!e.dataTransfer?.types?.includes('Files')) return;
    dragDepth += 1;
    overlay.classList.remove('hidden');
  });
  window.addEventListener('dragover', (e) => {
    if (reader.isOpen()) return;
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) overlay.classList.add('hidden');
  });
  window.addEventListener('drop', (e) => {
    dragDepth = 0;
    overlay.classList.add('hidden');
    if (reader.isOpen()) return;
    if (e.target.closest('#dropZone')) return;
    if (e.dataTransfer?.files?.length) {
      e.preventDefault();
      openModal('uploadModal');
      enqueueFiles(e.dataTransfer.files);
    }
  });
}

function bindEvents() {
  const masthead = document.querySelector('.masthead');
  const searchInput = document.getElementById('searchInput');

  // Native-feeling Back button support (closes reader -> modals -> collection)
  window.addEventListener('popstate', () => {
    if (historyDepth > 0) historyDepth -= 1;
    if (reader.isOpen()) {
      reader.close({ fromHistory: true });
      return;
    }
    const openBackdrop = document.querySelector('.modal-backdrop:not(.hidden)');
    if (openBackdrop) {
      closeModal(openBackdrop.id, { fromHistory: true });
      return;
    }
    if (state.view === 'coverflow' && state.activeCollection) {
      state.activeCollection = null;
      applyActiveCollectionScope();
      renderStatsAndFacets();
      renderActiveFilterChips();
      setView('library');
    }
  });

  // Warn before closing tab during active upload
  window.addEventListener('beforeunload', (e) => {
    if (state.isUploading) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  bindGlobalDragAndDrop();

  // Install PWA button
  document.getElementById('installAppBtn').addEventListener('click', async () => {
    if (offlineManager.canPromptInstall()) {
      await offlineManager.promptInstall();
    } else if (offlineManager.isIosSafari() && !offlineManager.isStandalone()) {
      toast('En Safari tocá Compartir → "Agregar a pantalla de inicio" para instalar la app');
    }
  });
  if (offlineManager.isIosSafari() && !offlineManager.isStandalone()) {
    document.getElementById('installAppBtn').classList.remove('hidden');
  }

  document.getElementById('mobileSearchToggle').addEventListener('click', () => {
    const opened = masthead.classList.toggle('search-open');
    document.getElementById('mobileSearchToggle').setAttribute('aria-expanded', String(opened));
    if (opened) searchInput.focus();
  });

  document.getElementById('brandHome').addEventListener('click', (e) => {
    e.preventDefault();
    state.filters = { q: '', format: '', tag: '', sort: 'series' };
    state.activeCollection = null;
    searchInput.value = '';
    syncSearchClearBtn();
    document.getElementById('sortSelect').value = 'series';
    setView('library', { skipRender: true });
    fetchComics();
  });

  document.querySelectorAll('.view-btn, .tab-item[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      haptic(6);
      setView(btn.dataset.view);
    });
  });

  document.getElementById('offlineExploreBtn').addEventListener('click', () => setView('library'));
  document.getElementById('bgPillOpenBtn').addEventListener('click', () => setView('offline'));
  document.getElementById('bgUploadOpenBtn').addEventListener('click', () => openModal('uploadModal'));

  document.getElementById('clearAllOfflineBtn')?.addEventListener('click', async () => {
    const count = offlineManager.getSavedComics().length;
    if (!count) return;
    if (confirm(`¿Eliminar los ${count} cómics guardados offline en este dispositivo?`)) {
      await offlineManager.clearAllOffline();
    }
  });

  document.getElementById('groupTabs').addEventListener('click', (e) => {
    const btn = e.target.closest('.group-tab');
    if (!btn) return;
    haptic(6);
    setGroupBy(btn.dataset.group);
  });

  document.getElementById('cfBackToLibBtn').addEventListener('click', () => {
    state.activeCollection = null;
    applyActiveCollectionScope();
    renderStatsAndFacets();
    renderActiveFilterChips();
    setView('library');
  });
  document.getElementById('cfShowAllBtn').addEventListener('click', () => {
    state.activeCollection = null;
    applyActiveCollectionScope();
    renderStatsAndFacets();
    renderActiveFilterChips();
    renderActiveView();
  });
  document.getElementById('cfCollectionOfflineBtn')?.addEventListener('click', async () => {
    const pending = state.comics.filter((c) => !offlineManager.isSaved(c.id) && !offlineManager.isDownloading(c.id));
    if (!pending.length) {
      toast('Todos los episodios de esta colección ya están guardados offline', 'info');
      return;
    }
    if (confirm(`¿Descargar los ${pending.length} episodios restantes de esta colección para leer sin conexión?`)) {
      const queued = await offlineManager.downloadCollection(pending);
      toast(`Encolados ${queued} cómics para descarga offline`, 'success');
    }
  });

  let searchTimer = null;
  searchInput.addEventListener('input', () => {
    syncSearchClearBtn();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.filters.q = searchInput.value.trim();
      fetchComics();
    }, 180);
  });

  document.getElementById('searchClearBtn')?.addEventListener('click', () => {
    searchInput.value = '';
    syncSearchClearBtn();
    state.filters.q = '';
    fetchComics();
    searchInput.focus();
  });

  document.getElementById('formatPills').addEventListener('click', (e) => {
    const btn = e.target.closest('.pill');
    if (!btn) return;
    state.filters.format = btn.dataset.format || '';
    fetchComics();
  });

  document.getElementById('sortSelect').addEventListener('change', (e) => {
    state.filters.sort = e.target.value;
    fetchComics();
  });

  const resetFilters = () => {
    state.filters = { q: '', format: '', tag: '', sort: 'series' };
    state.activeCollection = null;
    searchInput.value = '';
    syncSearchClearBtn();
    document.getElementById('sortSelect').value = 'series';
    fetchComics();
  };
  document.getElementById('clearFiltersBtn').addEventListener('click', resetFilters);
  document.getElementById('emptyResetBtn').addEventListener('click', resetFilters);

  // Colophon actions
  document.getElementById('cfReadBtn').addEventListener('click', () => {
    const c = coverflow.getActiveComic();
    if (c) reader.open(c);
  });
  document.getElementById('cfOfflineBtn').addEventListener('click', () => {
    const c = coverflow.getActiveComic();
    if (c) toggleOfflineForComic(c);
  });
  document.getElementById('cfDetailBtn').addEventListener('click', () => {
    const c = coverflow.getActiveComic();
    if (c) openDetailModal(c);
  });
  document.getElementById('cfDownloadBtn').addEventListener('click', () => {
    const c = coverflow.getActiveComic();
    if (c) notifyDownloadStart(c);
  });

  // Detail actions
  document.getElementById('detailReadBtn').addEventListener('click', () => {
    const c = activeDetailComic;
    closeModal('detailModal');
    if (c) reader.open(c);
  });
  document.getElementById('detailOfflineBtn').addEventListener('click', () => {
    if (activeDetailComic) toggleOfflineForComic(activeDetailComic);
  });
  document.getElementById('detailDownloadBtn').addEventListener('click', () => {
    if (activeDetailComic) notifyDownloadStart(activeDetailComic);
  });

  const openUpload = () => {
    haptic(6);
    state.uploadQueue = state.uploadQueue.filter((i) => i.status === 'uploading' || i.status === 'processing' || i.status === 'pending');
    renderUploadQueue();
    openModal('uploadModal');
  };
  document.getElementById('uploadBtn').addEventListener('click', openUpload);
  document.getElementById('mobileUploadTab').addEventListener('click', openUpload);
  document.getElementById('emptyActionBtn').addEventListener('click', openUpload);

  const dropZone = document.getElementById('dropZone');
  const fileInput = document.getElementById('fileInput');
  dropZone.addEventListener('click', () => fileInput.click());
  dropZone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });
  fileInput.addEventListener('change', () => {
    if (fileInput.files?.length) {
      enqueueFiles(fileInput.files);
      fileInput.value = '';
    }
  });
  ['dragenter', 'dragover'].forEach((evt) => {
    dropZone.addEventListener(evt, (e) => {
      e.preventDefault();
      dropZone.classList.add('drag-over');
    });
  });
  ['dragleave', 'drop'].forEach((evt) => {
    dropZone.addEventListener(evt, (e) => {
      e.preventDefault();
      dropZone.classList.remove('drag-over');
    });
  });
  dropZone.addEventListener('drop', (e) => {
    if (e.dataTransfer?.files?.length) enqueueFiles(e.dataTransfer.files);
  });

  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });
  document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) closeModal(backdrop.id);
    });
  });

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if (reader.isOpen()) return;
    const modalOpen = Boolean(document.querySelector('.modal-backdrop:not(.hidden)'));
    if (e.key === 'Escape' && modalOpen) {
      closeAllModals();
      return;
    }
    if (modalOpen) return;

    const inInput = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName);
    if (e.key === '/' && !inInput) {
      e.preventDefault();
      masthead.classList.add('search-open');
      searchInput.focus();
      return;
    }
    if (inInput) return;

    if (e.key === '1') setView('library');
    else if (e.key === '2') setView('coverflow');
    else if (e.key === '3') setView('offline');
    else if (e.key === '4') setView('list');
    else if (state.view === 'coverflow' && state.comics.length) {
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        coverflow.step(1);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        coverflow.step(-1);
      } else if (e.key === 'Enter') {
        const c = coverflow.getActiveComic();
        if (c) reader.open(c);
      }
    }
  });
}

// ---------- BOOTSTRAP ----------

async function init() {
  bindEvents();
  if (!navigator.onLine) {
    document.getElementById('offlineBanner').classList.remove('hidden');
  }
  setGroupBy(state.groupBy);
  // Sync tab highlight only; keep loading skeleton visible until fetchComics resolves (no empty-state flash!)
  setView(state.view, { skipRender: true });
  const swPromise = offlineManager.init().catch(() => {});
  await Promise.all([fetchConfig(), fetchComics()]);
  await swPromise;
  syncOfflineUi();
}

init().catch((err) => {
  console.error(err);
  state.loading = false;
  document.getElementById('loadingSkeleton')?.classList.add('hidden');
  toast('No se pudo cargar la biblioteca', 'error');
});
