import { CoverFlow } from './coverflow.js?v=4';
import { OfflineManager, haptic } from './offline.js?v=4';
import { ComicReader } from './reader.js?v=4';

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

const offlineManager = new OfflineManager({
  onChange: (ev) => handleOfflineEvent(ev),
  onInstallReady: (ready) => {
    document.getElementById('installAppBtn')?.classList.toggle('hidden', !ready);
  },
});

const reader = new ComicReader({ offlineManager });

const coverflow = new CoverFlow({
  viewport: document.getElementById('coverflowViewport'),
  track: document.getElementById('coverflowTrack'),
  aura: document.getElementById('coverflowAura'),
  scrubber: document.getElementById('cfScrubber'),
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

  // Floating background download activity pill
  const pill = document.getElementById('bgDownloadPill');
  if (activeCount > 0) {
    const entries = [...offlineManager.downloading.values()];
    const first = entries[0];
    const avgPct = Math.round(entries.reduce((s, e) => s + (e.pct || 0), 0) / entries.length);
    const title = first?.comic?.title || 'Cómic';
    document.getElementById('bgPillText').textContent =
      entries.length === 1
        ? `Descargando ${title} · ${avgPct}%`
        : `Descargando ${entries.length} cómics en segundo plano · ${avgPct}%`;
    document.getElementById('bgPillFill').style.width = `${Math.max(4, avgPct)}%`;
    pill.classList.remove('hidden');
  } else {
    pill.classList.add('hidden');
  }

  // Sync CoverFlow colophon offline button
  const activeCf = coverflow.getActiveComic();
  if (activeCf) syncOfflineButtonState(activeCf, document.getElementById('cfOfflineBtn'), document.getElementById('cfOfflineLabel'));

  // Sync Detail modal offline button
  if (activeDetailComic && !document.getElementById('detailModal').classList.contains('hidden')) {
    syncOfflineButtonState(activeDetailComic, document.getElementById('detailOfflineBtn'));
  }

  // Sync Reader offline button
  reader.syncOfflineButton();

  // Re-render Offline view if currently open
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
    target.textContent = `${prog.pct}%`;
  } else if (saved) {
    target.textContent = '✓ Offline';
  } else {
    target.textContent = labelEl ? 'Offline' : 'Guardar offline';
  }
}

function toggleOfflineForComic(comic) {
  if (!comic) return;
  if (offlineManager.isDownloading(comic.id)) {
    offlineManager.cancelDownload(comic.id);
  } else if (offlineManager.isSaved(comic.id)) {
    offlineManager.removeComic(comic);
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
  const params = new URLSearchParams();
  if (state.filters.q) params.set('q', state.filters.q);
  if (state.filters.format) params.set('format', state.filters.format);
  if (state.filters.tag) params.set('tag', state.filters.tag);
  if (state.filters.sort) params.set('sort', state.filters.sort);

  try {
    const data = await api(`/api/comics?${params.toString()}`);
    if (data.offline && !data.comics?.length) {
      document.getElementById('offlineBanner').classList.remove('hidden');
      state.allComics = offlineManager.getSavedComics();
    } else {
      document.getElementById('offlineBanner').classList.add('hidden');
      state.allComics = data.comics || [];
      if (data.facets?.stats) state.facets = data.facets;
    }
  } catch {
    // Completely offline fallback -> populate library from saved offline comics!
    document.getElementById('offlineBanner').classList.remove('hidden');
    state.allComics = offlineManager.getSavedComics();
  }

  applyActiveCollectionScope();
  renderStatsAndFacets();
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

function openModal(id) { document.getElementById(id).classList.remove('hidden'); }
function closeModal(id) { document.getElementById(id).classList.add('hidden'); }
function closeAllModals() { document.querySelectorAll('.modal-backdrop').forEach((m) => m.classList.add('hidden')); }

// ---------- STATS & FACETS ----------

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

// ---------- VIEW & GROUPING ----------

function setView(viewName, { preserveId = null } = {}) {
  if (!['library', 'coverflow', 'offline', 'list'].includes(viewName)) viewName = 'library';
  state.view = viewName;
  localStorage.setItem('comics_view', viewName);

  document.querySelectorAll('.view-btn, .tab-item[data-view]').forEach((btn) => {
    const active = btn.dataset.view === viewName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  document.getElementById('filterBar').classList.toggle('hidden', viewName === 'offline');
  renderActiveView(preserveId || state.selectedComicId);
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
  if (state.view === 'library') renderLibrary();
}

function openCollectionInCoverFlow(field, value, displayTitle, startComicId = null) {
  haptic(8);
  state.activeCollection = { field, value, label: displayTitle };
  applyActiveCollectionScope();
  renderStatsAndFacets();
  setView('coverflow', { preserveId: startComicId });
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function renderActiveView(preserveId = null) {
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
    renderLibrary();
  } else if (state.view === 'coverflow') {
    renderCoverFlowContext();
    coverflow.setItems(state.comics, preserveId);
  } else {
    renderList();
  }
}

// ---------- OFFLINE VIEW ----------

function renderOfflineView() {
  const saved = offlineManager.getSavedComics();
  const totalBytes = offlineManager.getTotalOfflineBytes();
  document.getElementById('offlineStorageSummary').textContent =
    `${saved.length} ${saved.length === 1 ? 'cómic guardado' : 'cómics guardados'} · ${formatBytes(totalBytes)} en este dispositivo`;

  // Active background downloads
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
    const card = document.createElement('article');
    card.className = 'comic-card';

    const coverWrap = document.createElement('div');
    coverWrap.className = 'comic-cover-wrap';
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
    readBtn.textContent = 'Leer';
    readBtn.addEventListener('click', () => reader.open(comic));

    const rmBtn = document.createElement('button');
    rmBtn.className = 'btn btn-danger';
    rmBtn.type = 'button';
    rmBtn.textContent = 'Quitar';
    rmBtn.addEventListener('click', () => offlineManager.removeComic(comic));

    row.append(readBtn, rmBtn);
    hover.appendChild(row);
    coverWrap.append(img, badge, hover);

    const meta = document.createElement('div');
    meta.className = 'comic-meta';
    const tLine = document.createElement('div');
    tLine.className = 'comic-title-line';
    tLine.textContent = comic.title;
    tLine.addEventListener('click', () => reader.open(comic));
    const sub = document.createElement('div');
    sub.className = 'comic-sub-line';
    sub.textContent = `${comic.pageCount} págs · Listo sin conexión`;
    meta.append(tLine, sub);

    card.append(coverWrap, meta);
    frag.appendChild(card);
  }

  grid.appendChild(frag);
}

// ---------- LIBRARY GROUPED RENDERER ----------

function renderLibrary() {
  const collectionsGrid = document.getElementById('collectionsGrid');
  const flatGrid = document.getElementById('comicGrid');
  const hint = document.getElementById('libraryHint');

  if (state.groupBy === 'all') {
    collectionsGrid.classList.add('hidden');
    flatGrid.classList.remove('hidden');
    hint.textContent = `${state.allComics.length} ejemplares individuales · Tocá cualquiera para abrirlo en CoverFlow, leer o guardar offline.`;
    renderFlatGrid(state.allComics);
    return;
  }

  flatGrid.classList.add('hidden');
  collectionsGrid.classList.remove('hidden');

  const field = state.groupBy;
  const meta = GROUP_LABELS[field];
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
        formats: new Set(),
      });
    }
    const b = buckets.get(key);
    b.comics.push(comic);
    b.totalPages += comic.pageCount || 0;
    b.totalBytes += comic.fileSize || 0;
    b.formats.add(comic.format);
  }

  const groups = [...buckets.values()].sort((a, b) => {
    if (a.unassigned !== b.unassigned) return a.unassigned ? 1 : -1;
    return b.comics.length - a.comics.length || a.title.localeCompare(b.title, 'es');
  });

  hint.textContent = `${groups.length} ${groups.length === 1 ? 'colección' : 'colecciones'} por ${meta.label.toLowerCase()} · Tocá una para explorar sus episodios en CoverFlow 3D.`;

  collectionsGrid.innerHTML = '';
  const frag = document.createDocumentFragment();

  for (const g of groups) {
    const card = document.createElement('article');
    card.className = 'collection-card';
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.style.setProperty('--card-glow', g.comics[0]?.dominantColor || '#e63b2e');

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
    g.comics.slice(0, 3).forEach((c, idx) => {
      const img = document.createElement('img');
      img.className = `stack-cover layer-${idx}`;
      img.src = c.coverUrl;
      img.alt = idx === 0 ? g.title : '';
      img.loading = 'lazy';
      img.decoding = 'async';
      stack.appendChild(img);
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
    const arcs = [...new Set(g.comics.map((c) => c.storyArc).filter(Boolean))];
    if (arcs.length && field !== 'storyArc') {
      extras.push(`${arcs.length} ${arcs.length === 1 ? 'arco' : 'arcos'}`);
    }
    extras.push(`${formatNumber(g.totalPages)} págs`);
    extras.push([...g.formats].slice(0, 3).join(' · '));
    sub.textContent = extras.join(' · ');

    const cta = document.createElement('div');
    cta.className = 'collection-cta';
    cta.innerHTML = '<span>Abrir en CoverFlow</span><span>→</span>';

    info.append(kicker, h3, sub, cta);
    card.append(stack, info);
    frag.appendChild(card);
  }

  collectionsGrid.appendChild(frag);
}

function renderFlatGrid(list) {
  const grid = document.getElementById('comicGrid');
  grid.innerHTML = '';
  const frag = document.createDocumentFragment();

  for (const comic of list) {
    const card = document.createElement('article');
    card.className = 'comic-card';

    const coverWrap = document.createElement('div');
    coverWrap.className = 'comic-cover-wrap';
    coverWrap.addEventListener('click', (e) => {
      if (e.target.closest('button, a')) return;
      state.activeCollection = null;
      applyActiveCollectionScope();
      setView('coverflow', { preserveId: comic.id });
    });

    const img = document.createElement('img');
    img.src = comic.coverUrl;
    img.alt = comic.title;
    img.loading = 'lazy';
    img.decoding = 'async';

    const fmt = document.createElement('span');
    fmt.className = `comic-format-tag${offlineManager.isSaved(comic.id) ? ' is-offline-tag' : ''}`;
    fmt.textContent = offlineManager.isSaved(comic.id) ? `✓ ${comic.format}` : comic.format;

    const hover = document.createElement('div');
    hover.className = 'comic-hover-actions';

    const readBtn = document.createElement('button');
    readBtn.className = 'btn btn-primary';
    readBtn.type = 'button';
    readBtn.textContent = 'Leer';
    readBtn.addEventListener('click', () => reader.open(comic));

    const offBtn = document.createElement('button');
    offBtn.className = 'btn btn-secondary';
    offBtn.type = 'button';
    offBtn.textContent = offlineManager.isSaved(comic.id) ? '✓ Offline' : 'Offline';
    offBtn.addEventListener('click', () => toggleOfflineForComic(comic));

    const row = document.createElement('div');
    row.className = 'comic-hover-row';
    row.append(readBtn, offBtn);
    hover.appendChild(row);

    coverWrap.append(img, fmt, hover);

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
    sub.textContent = `${comic.pageCount} págs · ${formatBytes(comic.fileSize)}${comic.year ? ` · ${comic.year}` : ''}`;

    meta.append(tLine, sub);
    card.append(coverWrap, meta);
    frag.appendChild(card);
  }

  grid.appendChild(frag);
}

// ---------- COVERFLOW CONTEXT & COLOPHON ----------

function renderCoverFlowContext() {
  const label = document.getElementById('cfContextLabel');
  const resetBtn = document.getElementById('cfShowAllBtn');
  if (state.activeCollection) {
    label.textContent = `${state.activeCollection.label} · ${state.comics.length} ${state.comics.length === 1 ? 'episodio' : 'episodios'}`;
    resetBtn.classList.remove('hidden');
  } else {
    label.textContent = `Todos los episodios · ${state.comics.length}`;
    resetBtn.classList.add('hidden');
  }
}

function renderColophon(comic) {
  if (!comic) return;
  state.selectedComicId = comic.id;

  document.getElementById('cfFormat').textContent = comic.format;
  const seriesParts = [];
  if (comic.series) seriesParts.push(comic.series);
  if (comic.volume) seriesParts.push(`Vol. ${comic.volume}`);
  if (comic.issueNumber) seriesParts.push(`#${comic.issueNumber}`);
  document.getElementById('cfSeries').textContent = seriesParts.join(' · ') || 'EJEMPLAR ÚNICO';

  const arcEl = document.getElementById('cfArc');
  if (comic.storyArc) {
    arcEl.textContent = `ARCO: ${comic.storyArc}`;
    arcEl.classList.remove('hidden');
  } else {
    arcEl.classList.add('hidden');
  }

  const heroEl = document.getElementById('cfHero');
  if (comic.hero) {
    heroEl.textContent = comic.hero;
    heroEl.classList.remove('hidden');
  } else {
    heroEl.classList.add('hidden');
  }

  const typeEl = document.getElementById('cfType');
  if (comic.comicType) {
    typeEl.textContent = comic.comicType;
    typeEl.classList.remove('hidden');
  } else {
    typeEl.classList.add('hidden');
  }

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

  const dlBtn = document.getElementById('cfDownloadBtn');
  dlBtn.href = `/api/comics/${encodeURIComponent(comic.id)}/download`;
  dlBtn.setAttribute('download', comic.originalFilename);

  syncOfflineButtonState(comic, document.getElementById('cfOfflineBtn'), document.getElementById('cfOfflineLabel'));
}

// ---------- LIST VIEW ----------

function renderList() {
  const tbody = document.getElementById('comicListBody');
  tbody.innerHTML = '';
  const frag = document.createDocumentFragment();

  state.comics.forEach((comic, idx) => {
    const tr = document.createElement('tr');

    const tdIdx = document.createElement('td');
    tdIdx.className = 'col-index';
    tdIdx.textContent = String(idx + 1).padStart(3, '0');

    const tdItem = document.createElement('td');
    const itemWrap = document.createElement('div');
    itemWrap.className = 'list-item-cell';
    const thumb = document.createElement('img');
    thumb.className = 'list-thumb';
    thumb.src = comic.coverUrl;
    thumb.alt = comic.title;
    thumb.loading = 'lazy';
    thumb.addEventListener('click', () => openDetailModal(comic));

    const textDiv = document.createElement('div');
    const titleEl = document.createElement('div');
    titleEl.className = 'list-title';
    titleEl.textContent = comic.title;
    titleEl.addEventListener('click', () => openDetailModal(comic));

    const subEl = document.createElement('div');
    subEl.className = 'list-sub';
    subEl.textContent = [
      comic.series,
      comic.issueNumber ? `#${comic.issueNumber}` : '',
      comic.storyArc,
      comic.writer,
    ].filter(Boolean).join(' · ') || comic.originalFilename;

    textDiv.append(titleEl, subEl);
    itemWrap.append(thumb, textDiv);
    tdItem.appendChild(itemWrap);

    const tdClass = document.createElement('td');
    tdClass.className = 'hide-mobile mono-cell';
    tdClass.textContent = [comic.comicType, comic.hero].filter(Boolean).join(' · ') || '—';

    const tdFmt = document.createElement('td');
    const badge = document.createElement('span');
    badge.className = 'badge-format';
    badge.textContent = comic.format;
    tdFmt.appendChild(badge);

    const tdPages = document.createElement('td');
    tdPages.className = 'mono-cell hide-mobile';
    tdPages.textContent = String(comic.pageCount);

    const tdSize = document.createElement('td');
    tdSize.className = 'mono-cell hide-mobile';
    tdSize.textContent = formatBytes(comic.fileSize);

    const tdAct = document.createElement('td');
    tdAct.className = 'col-actions';
    const actions = document.createElement('div');
    actions.className = 'row-actions';

    const readBtn = document.createElement('button');
    readBtn.className = 'btn btn-primary';
    readBtn.type = 'button';
    readBtn.textContent = 'Leer';
    readBtn.addEventListener('click', () => reader.open(comic));

    const offBtn = document.createElement('button');
    offBtn.className = 'btn btn-secondary hide-mobile';
    offBtn.type = 'button';
    offBtn.textContent = offlineManager.isSaved(comic.id) ? '✓ Offline' : 'Offline';
    offBtn.addEventListener('click', () => toggleOfflineForComic(comic));

    const dlLink = document.createElement('a');
    dlLink.className = 'btn btn-ghost';
    dlLink.href = `/api/comics/${encodeURIComponent(comic.id)}/download`;
    dlLink.setAttribute('download', comic.originalFilename);
    dlLink.textContent = 'Bajar';

    actions.append(readBtn, offBtn, dlLink);
    tdAct.appendChild(actions);
    tr.append(tdIdx, tdItem, tdClass, tdFmt, tdPages, tdSize, tdAct);
    frag.appendChild(tr);
  });

  tbody.appendChild(frag);
}

// ---------- DETAIL MODAL ----------

function openDetailModal(comic) {
  if (!comic) return;
  activeDetailComic = comic;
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
      fetchComics();
    });
    tagsEl.appendChild(chip);
  }

  const dl = document.getElementById('detailDownloadBtn');
  dl.href = `/api/comics/${encodeURIComponent(comic.id)}/download`;
  dl.setAttribute('download', comic.originalFilename);

  syncOfflineButtonState(comic, document.getElementById('detailOfflineBtn'));
  openModal('detailModal');
}

// ---------- CHUNKED MULTI-FILE UPLOADER ----------

function enqueueFiles(fileList) {
  const validExt = /\.(cbr|cbz|cb7|cbt|pdf|epub)$/i;
  for (const file of Array.from(fileList)) {
    if (!validExt.test(file.name)) {
      toast(`Formato no permitido: ${file.name}. Usá CBR, CBZ, CB7, CBT, PDF o EPUB.`, 'error');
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
    });
  }
  renderUploadQueue();
  if (!state.isUploading && state.uploadQueue.some((i) => i.status === 'pending')) {
    processUploadQueue();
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
    if (item.detail) {
      const detDiv = document.createElement('div');
      detDiv.className = 'queue-detail-msg';
      detDiv.textContent = item.detail;
      row.appendChild(detDiv);
    }
    if (item.error) {
      const errDiv = document.createElement('div');
      errDiv.className = 'queue-err-msg';
      errDiv.textContent = item.error;
      row.appendChild(errDiv);
    }
    wrap.appendChild(row);
  }
}

async function uploadSingleItem(item) {
  item.status = 'uploading';
  item.progress = 2;
  item.message = 'Validando formato...';
  renderUploadQueue();

  let uploadId = null;
  try {
    const init = await api('/api/uploads/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: item.file.name,
        size: item.file.size,
      }),
    });
    uploadId = init.uploadId;
    const chunkSize = init.chunkSize || state.config.chunkSize;
    let offset = 0;

    while (offset < item.file.size) {
      const end = Math.min(offset + chunkSize, item.file.size);
      const blob = item.file.slice(offset, end);
      const res = await fetch(`/api/uploads/${encodeURIComponent(uploadId)}/chunk?offset=${offset}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: blob,
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `Error subiendo bloque (${res.status})`);
      }
      offset = end;
      const pct = Math.min(92, Math.round((offset / item.file.size) * 92));
      item.progress = pct;
      item.message = `${pct}% · ${formatBytes(offset)} / ${formatBytes(item.file.size)}`;
      renderUploadQueue();
    }

    item.status = 'processing';
    item.progress = 95;
    item.message = 'Leyendo metadatos y portada...';
    renderUploadQueue();

    const completed = await api(`/api/uploads/${encodeURIComponent(uploadId)}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });

    const c = completed.comic;
    item.status = 'done';
    item.progress = 100;
    item.message = `Listo · ${c.pageCount} págs · ${c.format}`;
    item.detail = [c.title, c.comicType, c.hero, c.writer, c.storyArc ? `Arco: ${c.storyArc}` : '']
      .filter(Boolean)
      .join(' · ');
    renderUploadQueue();
    return c;
  } catch (err) {
    if (uploadId && item.status === 'uploading') {
      fetch(`/api/uploads/${encodeURIComponent(uploadId)}`, { method: 'DELETE' }).catch(() => {});
    }
    item.status = 'error';
    item.progress = 100;
    item.message = 'Rechazado';
    item.error = err.message || 'No se pudo subir el archivo';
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
    toast(successCount === 1 ? `Agregado: ${lastCreated.title}` : `${successCount} cómics agregados automáticamente`, 'success');
    await fetchComics(lastCreated?.id || null);
  }
}

// ---------- EVENT WIRING ----------

function bindEvents() {
  const masthead = document.querySelector('.masthead');
  const searchInput = document.getElementById('searchInput');

  // Install PWA button
  document.getElementById('installAppBtn').addEventListener('click', async () => {
    if (offlineManager.canPromptInstall()) {
      await offlineManager.promptInstall();
    } else if (offlineManager.isIosSafari() && !offlineManager.isStandalone()) {
      toast('En Safari tocá Compartir → "Agregar a pantalla de inicio" para instalar la app');
    }
  });

  // Show iOS install hint button on Safari iOS if not already installed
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
    document.getElementById('sortSelect').value = 'series';
    setView('library');
    fetchComics();
  });

  // Desktop & mobile view switchers
  document.querySelectorAll('.view-btn, .tab-item[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      haptic(6);
      setView(btn.dataset.view);
    });
  });

  document.getElementById('offlineExploreBtn').addEventListener('click', () => setView('library'));
  document.getElementById('bgPillOpenBtn').addEventListener('click', () => setView('offline'));

  document.getElementById('groupTabs').addEventListener('click', (e) => {
    const btn = e.target.closest('.group-tab');
    if (!btn) return;
    haptic(6);
    setGroupBy(btn.dataset.group);
  });

  document.getElementById('cfBackToLibBtn').addEventListener('click', () => setView('library'));
  document.getElementById('cfShowAllBtn').addEventListener('click', () => {
    state.activeCollection = null;
    applyActiveCollectionScope();
    renderStatsAndFacets();
    renderActiveView();
  });

  let searchTimer = null;
  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.filters.q = searchInput.value.trim();
      fetchComics();
    }, 180);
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

  // Detail actions
  document.getElementById('detailReadBtn').addEventListener('click', () => {
    const c = activeDetailComic;
    closeModal('detailModal');
    if (c) reader.open(c);
  });
  document.getElementById('detailOfflineBtn').addEventListener('click', () => {
    if (activeDetailComic) toggleOfflineForComic(activeDetailComic);
  });

  const openUpload = () => {
    haptic(6);
    state.uploadQueue = state.uploadQueue.filter((i) => i.status === 'uploading' || i.status === 'processing');
    renderUploadQueue();
    openModal('uploadModal');
  };
  document.getElementById('uploadBtn').addEventListener('click', openUpload);
  document.getElementById('mobileUploadTab').addEventListener('click', openUpload);
  document.getElementById('emptyActionBtn').addEventListener('click', openUpload);

  // Dropzone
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
      if (e.target === backdrop) backdrop.classList.add('hidden');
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
  setView(state.view);
  // Start SW registration, config, and catalog fetch in parallel (no serial waterfall!)
  const swPromise = offlineManager.init().catch(() => {});
  await Promise.all([fetchConfig(), fetchComics()]);
  await swPromise;
  syncOfflineUi();
}

init().catch((err) => {
  console.error(err);
  toast('No se pudo cargar la biblioteca', 'error');
});
