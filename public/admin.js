/**
 * Admin Studio frontend:
 * - First-time setup & scrypt session authentication
 * - Full comic catalog CRUD (edit every field, regenerate cover page, upload, delete)
 * - Single-comic & batch "Llenar con AI" with live preview highlighting & multi-provider settings
 */

const state = {
  authenticated: false,
  configured: false,
  comics: [],
  facets: {},
  ai: null,
  filter: 'all',
  search: '',
  sort: 'newest',
  selected: new Set(),
  editingComic: null,
  batchAborted: false,
  uploadQueue: [],
  isUploading: false,
  chunkSize: 16 * 1024 * 1024,
};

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
  }, 3800);
}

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

async function api(url, opts = {}) {
  const res = await fetch(url, { credentials: 'same-origin', ...opts });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = new Error(data?.error || `Error HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function openModal(id) { document.getElementById(id).classList.remove('hidden'); }
function closeModal(id) { document.getElementById(id).classList.add('hidden'); }

function computeCompleteness(c) {
  const checks = [
    Boolean(c.title),
    Boolean(c.series),
    Boolean(c.comicType),
    Boolean(c.hero),
    Boolean(c.writer),
    Boolean(c.publisher),
    Boolean(c.year),
    Boolean(c.summary),
  ];
  const score = checks.filter(Boolean).length;
  return Math.round((score / checks.length) * 100);
}

// ---------- AUTH ----------

async function checkAuth() {
  const me = await api('/api/admin/me');
  state.configured = me.configured;
  state.authenticated = me.authenticated;
  state.ai = me.ai || null;

  if (!state.authenticated) {
    document.getElementById('adminWorkspace').classList.add('hidden');
    document.getElementById('adminHeaderActions').classList.add('hidden');
    document.getElementById('authSection').classList.remove('hidden');
    document.getElementById('authUser').value = me.expectedUsername || 'admin';

    if (!state.configured) {
      document.getElementById('authEyebrow').textContent = 'CONFIGURACIÓN INICIAL';
      document.getElementById('authTitle').textContent = 'Crear clave de Admin';
      document.getElementById('authDesc').textContent = 'Es tu primera vez en Admin Studio. Definí tu contraseña para proteger la edición y borrado de cómics.';
      document.getElementById('authPassConfirmWrap').classList.remove('hidden');
      document.getElementById('authPassConfirm').required = true;
      document.getElementById('authSubmitBtn').textContent = 'Crear acceso y entrar';
    } else {
      document.getElementById('authEyebrow').textContent = 'ACCESO RESTRINGIDO';
      document.getElementById('authTitle').textContent = 'Iniciar sesión';
      document.getElementById('authDesc').textContent = 'Ingresá tu usuario y contraseña de administración.';
      document.getElementById('authPassConfirmWrap').classList.add('hidden');
      document.getElementById('authPassConfirm').required = false;
      document.getElementById('authSubmitBtn').textContent = 'Entrar al Studio';
    }
    return;
  }

  document.getElementById('authSection').classList.add('hidden');
  document.getElementById('adminHeaderActions').classList.remove('hidden');
  document.getElementById('adminWorkspace').classList.remove('hidden');
  syncAiPill();
  await loadCatalog();
}

function syncAiPill() {
  const pill = document.getElementById('aiStatusPill');
  if (!state.ai) return;
  const labels = {
    gemini: 'Gemini Vision',
    openai: 'OpenAI Vision',
    anthropic: 'Claude Vision',
    openrouter: 'OpenRouter',
    groq: 'Groq Vision',
    openai_compatible: 'LLM Local',
    local: 'Local + Wikipedia',
  };
  const active = state.ai.activeProvider || 'local';
  pill.textContent = `✨ IA: ${labels[active] || active}`;
  pill.classList.toggle('active', active !== 'local');
}

// ---------- CATALOG ----------

async function loadCatalog() {
  const params = new URLSearchParams({ sort: state.sort });
  const data = await api(`/api/comics?${params.toString()}`);
  state.comics = data.comics || [];
  state.facets = data.facets || {};

  // Remove stale selections
  const validIds = new Set(state.comics.map((c) => c.id));
  for (const id of [...state.selected]) {
    if (!validIds.has(id)) state.selected.delete(id);
  }

  populateDatalists();
  renderKpis();
  renderTable();
  syncBulkBar();
}

function populateDatalists() {
  const fill = (id, list) => {
    const dl = document.getElementById(id);
    if (!dl) return;
    dl.innerHTML = '';
    for (const item of list || []) {
      const opt = document.createElement('option');
      opt.value = item.name;
      dl.appendChild(opt);
    }
  };
  fill('dlSeries', state.facets.series);
  fill('dlHeroes', state.facets.heroes);
  fill('dlArcs', state.facets.storyArcs);
  fill('dlWriters', state.facets.writers);
  fill('dlPublishers', state.facets.publishers);
}

function renderKpis() {
  const stats = state.facets.stats || {};
  const incomplete = state.comics.filter((c) => computeCompleteness(c) < 75).length;
  document.getElementById('kpiTotal').textContent = formatNumber(state.comics.length);
  document.getElementById('kpiIncomplete').textContent = formatNumber(incomplete);
  document.getElementById('kpiPages').textContent = formatNumber(stats.totalPages || 0);
  document.getElementById('kpiBytes').textContent = formatBytes(stats.totalBytes || 0);
}

function getFilteredComics() {
  const q = state.search.trim().toLowerCase();
  return state.comics.filter((c) => {
    if (state.filter === 'incomplete' && computeCompleteness(c) >= 75) return false;
    if (state.filter === 'no-series' && c.series) return false;
    if (state.filter === 'no-writer' && (c.writer || c.artist)) return false;
    if (state.filter === 'no-summary' && c.summary) return false;
    if (q) {
      const hay = [c.title, c.series, c.hero, c.storyArc, c.writer, c.artist, c.publisher, c.originalFilename, c.comicType]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function syncBulkBar() {
  const bar = document.getElementById('bulkBar');
  const count = state.selected.size;
  bar.classList.toggle('hidden', count === 0);
  document.getElementById('bulkCountLabel').textContent = `${count} ${count === 1 ? 'cómic seleccionado' : 'cómics seleccionados'}`;
}

function renderTable() {
  const tbody = document.getElementById('adminTableBody');
  const list = getFilteredComics();
  tbody.innerHTML = '';

  if (!list.length) {
    const tr = document.createElement('tr');
    tr.className = 'admin-empty-row';
    tr.innerHTML = `<td colspan="6" style="text-align:center; padding: 44px 16px; color: var(--ink-muted);">Ningún cómic coincide con este filtro.</td>`;
    tbody.appendChild(tr);
    return;
  }

  const frag = document.createDocumentFragment();
  for (const comic of list) {
    const tr = document.createElement('tr');
    const isSel = state.selected.has(comic.id);
    if (isSel) tr.classList.add('is-selected');
    const comp = computeCompleteness(comic);

    // 1. Checkbox
    const tdChk = document.createElement('td');
    tdChk.className = 'col-check';
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = isSel;
    chk.addEventListener('change', () => {
      if (chk.checked) {
        state.selected.add(comic.id);
        tr.classList.add('is-selected');
      } else {
        state.selected.delete(comic.id);
        tr.classList.remove('is-selected');
      }
      syncBulkBar();
    });
    tdChk.appendChild(chk);

    // 2. Comic (Cover + Title + Format/Size + Synopsis preview)
    const tdItem = document.createElement('td');
    tdItem.className = 'col-comic';
    const itemWrap = document.createElement('div');
    itemWrap.className = 'admin-comic-cell';

    const thumb = document.createElement('img');
    thumb.className = 'admin-thumb';
    thumb.src = comic.coverUrl;
    thumb.alt = comic.title;
    thumb.loading = 'lazy';
    thumb.addEventListener('click', () => openEditModal(comic));

    const textDiv = document.createElement('div');
    textDiv.className = 'admin-comic-text';

    const titleEl = document.createElement('div');
    titleEl.className = 'admin-comic-title';
    titleEl.textContent = comic.title;
    titleEl.title = comic.title;
    titleEl.addEventListener('click', () => openEditModal(comic));

    const subEl = document.createElement('div');
    subEl.className = 'admin-comic-meta';
    const fmtTag = document.createElement('span');
    fmtTag.className = 'admin-fmt-pill';
    fmtTag.textContent = comic.format;
    const statsSpan = document.createElement('span');
    statsSpan.textContent = `${comic.pageCount} págs · ${formatBytes(comic.fileSize)}`;
    subEl.append(fmtTag, statsSpan);

    textDiv.append(titleEl, subEl);

    if (comic.summary) {
      const synPreview = document.createElement('div');
      synPreview.className = 'admin-syn-preview';
      synPreview.textContent = comic.summary;
      synPreview.title = comic.summary;
      textDiv.appendChild(synPreview);
    }

    itemWrap.append(thumb, textDiv);
    tdItem.appendChild(itemWrap);

    // 3. Series + Volume/Issue + Arc + Hero/Type chips
    const tdSeries = document.createElement('td');
    tdSeries.className = 'col-series';

    const sTop = document.createElement('div');
    sTop.className = `admin-cell-primary${comic.series ? '' : ' is-empty'}`;
    const numBits = [comic.volume ? `Vol. ${comic.volume}` : '', comic.issueNumber ? `#${comic.issueNumber}` : '']
      .filter(Boolean)
      .join(' ');
    sTop.textContent = comic.series ? (numBits ? `${comic.series} · ${numBits}` : comic.series) : 'Sin serie';
    sTop.title = sTop.textContent;
    tdSeries.appendChild(sTop);

    if (comic.storyArc) {
      const sArc = document.createElement('div');
      sArc.className = 'admin-cell-sub';
      sArc.textContent = comic.storyArc;
      sArc.title = comic.storyArc;
      tdSeries.appendChild(sArc);
    }

    const chipRow = document.createElement('div');
    chipRow.className = 'admin-chip-row';
    if (comic.comicType) {
      const c1 = document.createElement('span');
      c1.className = 'admin-mini-chip';
      c1.textContent = comic.comicType;
      chipRow.appendChild(c1);
    }
    if (comic.hero) {
      const c2 = document.createElement('span');
      c2.className = 'admin-mini-chip is-hero';
      c2.textContent = comic.hero;
      chipRow.appendChild(c2);
    }
    if (chipRow.childNodes.length) tdSeries.appendChild(chipRow);

    // 4. Writer/Artist + Publisher/Year
    const tdAuth = document.createElement('td');
    tdAuth.className = 'col-credits';
    const credits = [comic.writer, comic.artist && comic.artist !== comic.writer ? comic.artist : ''].filter(Boolean).join(' · ');
    const a1 = document.createElement('div');
    a1.className = `admin-cell-primary${credits ? '' : ' is-empty'}`;
    a1.textContent = credits || 'Sin autor';
    a1.title = credits || '';

    const pubLine = [comic.publisher, comic.year].filter(Boolean).join(' · ');
    const a2 = document.createElement('div');
    a2.className = 'admin-cell-sub';
    a2.textContent = pubLine || 'Sin editorial';
    a2.title = pubLine || '';
    tdAuth.append(a1, a2);

    // 5. Quality / Status (progress bar + % + synopsis dot)
    const tdQual = document.createElement('td');
    tdQual.className = 'col-status';
    const qualTier = comp >= 85 ? 'q-high' : comp >= 50 ? 'q-mid' : 'q-low';
    const badge = document.createElement('span');
    badge.className = `qual-pill ${qualTier}`;
    badge.textContent = `${comp}%`;

    const barTrack = document.createElement('div');
    barTrack.className = 'admin-qual-track';
    const barFill = document.createElement('div');
    barFill.className = `admin-qual-fill ${qualTier}`;
    barFill.style.width = `${comp}%`;
    barTrack.appendChild(barFill);

    const synNote = document.createElement('div');
    synNote.className = `admin-syn-flag${comic.summary ? ' has-syn' : ''}`;
    synNote.textContent = comic.summary ? '● Sinopsis' : '○ Sin sinopsis';

    tdQual.append(badge, barTrack, synNote);

    // 6. Actions (clean compact buttons + trash icon)
    const tdAct = document.createElement('td');
    tdAct.className = 'col-act';
    const acts = document.createElement('div');
    acts.className = 'admin-row-actions';

    const aiBtn = document.createElement('button');
    aiBtn.type = 'button';
    aiBtn.className = 'btn btn-ai btn-xs';
    aiBtn.textContent = '✨ AI';
    aiBtn.title = 'Completar campos vacíos con IA';
    aiBtn.addEventListener('click', () => quickAiRow(comic, aiBtn, 'fill_empty'));

    const enhanceBtn = document.createElement('button');
    enhanceBtn.type = 'button';
    enhanceBtn.className = 'btn btn-enhance btn-xs';
    enhanceBtn.textContent = '🪄 Mejorar';
    enhanceBtn.title = 'Pulir metadatos, enriquecer tags y generar/mejorar sinopsis en español con IA';
    enhanceBtn.addEventListener('click', () => quickAiRow(comic, enhanceBtn, 'enhance'));

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn btn-secondary btn-xs';
    editBtn.textContent = 'Editar';
    editBtn.addEventListener('click', () => openEditModal(comic));

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'admin-del-icon';
    delBtn.title = `Eliminar "${comic.title}"`;
    delBtn.setAttribute('aria-label', `Eliminar ${comic.title}`);
    delBtn.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>`;
    delBtn.addEventListener('click', () => confirmDeleteComic(comic));

    acts.append(aiBtn, enhanceBtn, editBtn, delBtn);
    tdAct.appendChild(acts);

    tr.append(tdChk, tdItem, tdSeries, tdAuth, tdQual, tdAct);
    frag.appendChild(tr);
  }
  tbody.appendChild(frag);
}

// ---------- EDIT MODAL & AI FILL ----------

function clearAiHighlights() {
  document.querySelectorAll('#editForm .ai-filled').forEach((el) => el.classList.remove('ai-filled'));
}

function openEditModal(comic) {
  state.editingComic = comic;
  clearAiHighlights();
  document.getElementById('editFormError').classList.add('hidden');
  document.getElementById('editAiBadge').classList.add('hidden');

  document.getElementById('editModalTitle').textContent = comic.title;
  document.getElementById('editFilenameHint').textContent = `Archivo: ${comic.originalFilename} · ${comic.pageCount} págs`;
  document.getElementById('editCoverPreview').src = comic.coverUrl;
  document.getElementById('editMaxPage').textContent = String(Math.max(0, comic.pageCount - 1));
  document.getElementById('fCoverPage').max = String(Math.max(0, comic.pageCount - 1));
  document.getElementById('fCoverPage').value = String(comic.coverPage || 0);

  document.getElementById('fTitle').value = comic.title || '';
  document.getElementById('fSeries').value = comic.series || '';
  document.getElementById('fVolume').value = comic.volume || '';
  document.getElementById('fIssue').value = comic.issueNumber || '';
  document.getElementById('fType').value = comic.comicType || '';
  document.getElementById('fHero').value = comic.hero || '';
  document.getElementById('fArc').value = comic.storyArc || '';
  document.getElementById('fWriter').value = comic.writer || '';
  document.getElementById('fArtist').value = comic.artist || '';
  document.getElementById('fPublisher').value = comic.publisher || '';
  document.getElementById('fYear').value = comic.year || '';
  document.getElementById('fLang').value = comic.language || '';
  document.getElementById('fDir').value = comic.readingDirection || 'ltr';
  document.getElementById('fTags').value = (comic.tags || []).join(', ');
  document.getElementById('fSummary').value = comic.summary || '';

  openModal('editModal');
}

async function runModalAiFill(mode = 'fill_empty') {
  const comic = state.editingComic;
  if (!comic) return;
  const fillBtn = document.getElementById('editAiFillBtn');
  const enhBtn = document.getElementById('editAiEnhanceBtn');
  const activeBtn = mode === 'enhance' ? enhBtn : fillBtn;
  fillBtn.disabled = true;
  enhBtn.disabled = true;
  const origText = activeBtn.textContent;
  activeBtn.textContent = mode === 'enhance' ? '🪄 Mejorando...' : '✨ Analizando...';
  document.getElementById('editFormError').classList.add('hidden');

  try {
    const res = await api(`/api/admin/comics/${encodeURIComponent(comic.id)}/ai-fill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, apply: false }),
    });

    const patch = res.patch || {};
    const fieldMap = {
      title: 'fTitle',
      series: 'fSeries',
      volume: 'fVolume',
      issueNumber: 'fIssue',
      comicType: 'fType',
      hero: 'fHero',
      storyArc: 'fArc',
      writer: 'fWriter',
      artist: 'fArtist',
      publisher: 'fPublisher',
      year: 'fYear',
      language: 'fLang',
      readingDirection: 'fDir',
      summary: 'fSummary',
    };

    clearAiHighlights();
    let changedCount = 0;
    for (const [key, domId] of Object.entries(fieldMap)) {
      if (patch[key] !== undefined && patch[key] !== null && String(patch[key]).trim() !== '') {
        const el = document.getElementById(domId);
        if (el) {
          el.value = String(patch[key]);
          el.classList.add('ai-filled');
          changedCount++;
        }
      }
    }
    if (Array.isArray(patch.tags) && patch.tags.length) {
      const el = document.getElementById('fTags');
      el.value = patch.tags.join(', ');
      el.classList.add('ai-filled');
      changedCount++;
    }

    const badge = document.getElementById('editAiBadge');
    const actionWord = mode === 'enhance' ? 'mejorados' : 'sugeridos';
    badge.textContent = `IA (${res.provider}${res.usedVision ? ' + Visión' : ''}): ${changedCount} campos ${actionWord}. Revisá y tocá Guardar.`;
    badge.classList.remove('hidden');
    toast(
      changedCount > 0
        ? `IA ${mode === 'enhance' ? 'mejoró' : 'completó'} ${changedCount} campos (${res.provider})`
        : 'Sin campos vacíos nuevos — probá el botón "🪄 Mejorar + Sinopsis"',
      changedCount > 0 ? 'success' : 'info',
    );
  } catch (err) {
    document.getElementById('editFormError').textContent = err.message;
    document.getElementById('editFormError').classList.remove('hidden');
  } finally {
    fillBtn.disabled = false;
    enhBtn.disabled = false;
    activeBtn.textContent = origText;
  }
}

async function quickAiRow(comic, btn, mode = 'fill_empty') {
  const origLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = '...';
  try {
    const res = await api(`/api/admin/comics/${encodeURIComponent(comic.id)}/ai-fill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, apply: true }),
    });
    const n = Object.keys(res.patch || {}).length;
    const hasSyn = Boolean(res.patch?.summary);
    if (n > 0) {
      toast(
        `${mode === 'enhance' ? '🪄' : '✨'} ${comic.title}: ${n} campos ${mode === 'enhance' ? 'mejorados' : 'completados'}${hasSyn ? ' + sinopsis' : ''} (${res.provider})`,
        'success',
      );
    } else {
      toast(
        mode === 'enhance'
          ? `${comic.title}: la IA no sugirió cambios adicionales`
          : `${comic.title}: sin vacíos — usá "🪄 Mejorar" para enriquecer y pulir sinopsis`,
        'info',
      );
    }
    await loadCatalog();
  } catch (err) {
    toast(err.message, 'error');
    btn.disabled = false;
    btn.textContent = origLabel;
  }
}

async function confirmDeleteComic(comic) {
  if (!confirm(`¿Eliminar definitivamente "${comic.title}" del servidor y de la biblioteca? Esta acción no se puede deshacer.`)) {
    return;
  }
  try {
    await api(`/api/admin/comics/${encodeURIComponent(comic.id)}`, { method: 'DELETE' });
    state.selected.delete(comic.id);
    closeModal('editModal');
    toast(`Eliminado: ${comic.title}`, 'success');
    await loadCatalog();
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ---------- BATCH AI FILL ----------

async function runBatchAiFill(mode = 'fill_empty') {
  const ids = [...state.selected];
  if (!ids.length) return;
  state.batchAborted = false;

  const box = document.getElementById('batchAiProgress');
  const titleEl = document.getElementById('batchAiTitle');
  const statEl = document.getElementById('batchAiStat');
  const fillEl = document.getElementById('batchAiFill');
  const subEl = document.getElementById('batchAiSub');

  box.classList.remove('hidden');
  let done = 0;
  let updated = 0;
  const icon = mode === 'enhance' ? '🪄' : '✨';

  for (const id of ids) {
    if (state.batchAborted) break;
    const comic = state.comics.find((c) => c.id === id);
    titleEl.textContent = `${icon} ${mode === 'enhance' ? 'Mejorando' : 'Analizando'}: ${comic?.title || id}`;
    statEl.textContent = `${done} / ${ids.length}`;
    fillEl.style.width = `${Math.max(4, Math.round((done / ids.length) * 100))}%`;
    try {
      const res = await api(`/api/admin/comics/${encodeURIComponent(id)}/ai-fill`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode, apply: true }),
      });
      const n = Object.keys(res.patch || {}).length;
      if (n > 0) updated++;
      subEl.textContent = `${comic?.title || ''}: ${n} campos${res.patch?.summary ? ' + sinopsis' : ''} (${res.provider})`;
    } catch (err) {
      subEl.textContent = `Error en ${comic?.title || id}: ${err.message}`;
    }
    done++;
    statEl.textContent = `${done} / ${ids.length}`;
    fillEl.style.width = `${Math.round((done / ids.length) * 100)}%`;
  }

  setTimeout(() => box.classList.add('hidden'), 1200);
  toast(
    state.batchAborted
      ? `Lote detenido (${updated} actualizados)`
      : `${icon} Lote completado: ${updated} de ${ids.length} cómics ${mode === 'enhance' ? 'mejorados' : 'enriquecidos'}`,
    'success',
  );
  state.selected.clear();
  await loadCatalog();
}

// ---------- XHR CHUNKED UPLOAD IN ADMIN (CONTINUOUS PROGRESS, MB/s, CANCEL, EDIT) ----------

function enqueueAdminFiles(fileList) {
  const validExt = /\.(cbr|cbz|cb7|cbt|pdf|epub)$/i;
  for (const file of Array.from(fileList)) {
    if (!validExt.test(file.name)) {
      toast(`Formato no permitido: ${file.name}`, 'error');
      continue;
    }
    if (file.size <= 0) {
      toast(`Archivo vacío: ${file.name}`, 'error');
      continue;
    }
    state.uploadQueue.push({
      file,
      status: 'pending',
      progress: 0,
      message: `${formatBytes(file.size)} · En cola`,
      error: '',
      comic: null,
      cancelled: false,
      xhr: null,
      uploadId: null,
    });
  }
  renderAdminUploadQueue();
  if (!state.isUploading) processAdminUploadQueue();
}

function cancelAdminUploadItem(item) {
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
    renderAdminUploadQueue();
  }
}

function sendAdminChunkXhr(url, blob, item, onProgress) {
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
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else {
        let msg = `Error bloque (${xhr.status})`;
        try { const d = JSON.parse(xhr.responseText); if (d?.error) msg = d.error; } catch {}
        reject(new Error(msg));
      }
    };
    xhr.onerror = () => { item.xhr = null; reject(new Error('Error de red')); };
    xhr.onabort = () => { item.xhr = null; reject(Object.assign(new Error('Cancelado'), { aborted: true })); };
    xhr.send(blob);
  });
}

function renderAdminUploadQueue() {
  const wrap = document.getElementById('adminUploadQueue');
  wrap.innerHTML = '';
  for (const item of state.uploadQueue) {
    const row = document.createElement('div');
    row.className = 'queue-item';
    row.innerHTML = `
      <div class="queue-head"><span class="queue-name"></span><span class="queue-status ${item.status}"></span></div>
      <div class="progress-track"><div class="progress-fill ${item.status}" style="width:${item.progress}%"></div></div>
    `;
    row.querySelector('.queue-name').textContent = item.file.name;
    row.querySelector('.queue-status').textContent = item.message;

    if (item.status === 'pending' || item.status === 'uploading') {
      const f = document.createElement('div');
      f.className = 'offline-dl-footer';
      const cBtn = document.createElement('button');
      cBtn.type = 'button';
      cBtn.className = 'btn-link';
      cBtn.textContent = 'Cancelar';
      cBtn.addEventListener('click', () => cancelAdminUploadItem(item));
      f.append(document.createElement('span'), cBtn);
      row.appendChild(f);
    } else if (item.status === 'done' && item.comic) {
      const f = document.createElement('div');
      f.className = 'offline-dl-footer';
      const eBtn = document.createElement('button');
      eBtn.type = 'button';
      eBtn.className = 'btn btn-secondary btn-xs';
      eBtn.textContent = 'Editar metadatos';
      eBtn.addEventListener('click', () => {
        closeModal('adminUploadModal');
        openEditModal(item.comic);
      });
      f.append(document.createElement('span'), eBtn);
      row.appendChild(f);
    }

    if (item.error) {
      const e = document.createElement('div');
      e.className = 'queue-err-msg';
      e.textContent = item.error;
      row.appendChild(e);
    }
    wrap.appendChild(row);
  }
}

async function processAdminUploadQueue() {
  if (state.isUploading) return;
  state.isUploading = true;
  const runAi = document.getElementById('autoAiOnUpload').checked;
  let added = 0;

  while (true) {
    const item = state.uploadQueue.find((i) => i.status === 'pending');
    if (!item) break;
    if (item.cancelled) continue;
    item.status = 'uploading';
    item.progress = 2;
    item.message = 'Iniciando...';
    renderAdminUploadQueue();

    const startedAt = performance.now();
    let lastRenderAt = 0;
    try {
      const init = await api('/api/uploads/init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: item.file.name, size: item.file.size }),
      });
      item.uploadId = init.uploadId;
      const chunkSize = init.chunkSize || state.chunkSize;
      let offset = 0;

      while (offset < item.file.size) {
        if (item.cancelled) throw Object.assign(new Error('Cancelado'), { aborted: true });
        const end = Math.min(offset + chunkSize, item.file.size);
        const startOffset = offset;
        await sendAdminChunkXhr(
          `/api/uploads/${encodeURIComponent(item.uploadId)}/chunk?offset=${offset}`,
          item.file.slice(offset, end),
          item,
          (loaded) => {
            const now = performance.now();
            if (now - lastRenderAt < 120) return;
            lastRenderAt = now;
            const sent = Math.min(item.file.size, startOffset + loaded);
            const bps = sent / Math.max(0.2, (now - startedAt) / 1000);
            item.progress = Math.min(90, Math.round((sent / item.file.size) * 90));
            item.message = `${item.progress}% · ${formatBytes(bps)}/s`;
            renderAdminUploadQueue();
          },
        );
        offset = end;
        item.progress = Math.min(90, Math.round((offset / item.file.size) * 90));
        item.message = `${item.progress}%`;
        renderAdminUploadQueue();
      }

      item.progress = 94;
      item.message = 'Indexando portada y páginas...';
      renderAdminUploadQueue();

      const completed = await api(`/api/uploads/${encodeURIComponent(item.uploadId)}/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });

      let finalComic = completed.comic;
      if (runAi && finalComic) {
        item.progress = 97;
        item.message = '✨ Completando con IA...';
        renderAdminUploadQueue();
        const aiDone = await api(`/api/admin/comics/${encodeURIComponent(finalComic.id)}/ai-fill`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'enhance', apply: true }),
        }).catch(() => null);
        if (aiDone?.comic) finalComic = aiDone.comic;
      }

      item.comic = finalComic;
      item.status = 'done';
      item.progress = 100;
      item.message = `Listo · ${finalComic.pageCount} págs`;
      added++;
      renderAdminUploadQueue();
    } catch (err) {
      if (item.uploadId) fetch(`/api/uploads/${encodeURIComponent(item.uploadId)}`, { method: 'DELETE' }).catch(() => {});
      if (err.aborted || item.cancelled) {
        item.status = 'cancelled';
        item.progress = 0;
        item.message = 'Cancelado';
      } else {
        item.status = 'error';
        item.progress = 100;
        item.message = 'Error';
        item.error = err.message;
      }
      renderAdminUploadQueue();
    }
  }

  state.isUploading = false;
  if (added > 0) {
    toast(`${added} ${added === 1 ? 'cómic agregado' : 'cómics agregados'}`, 'success');
    await loadCatalog();
  }
}

// ---------- SETTINGS ----------

function getSelectedModelValue() {
  const sel = document.getElementById('sAiModelSelect').value;
  if (sel === '__custom__') return document.getElementById('sAiModelCustom').value.trim();
  return sel === '__default__' ? '' : sel;
}

function populateModelDropdown(provider, selectedModel = '', customModels = null) {
  const sel = document.getElementById('sAiModelSelect');
  const customInput = document.getElementById('sAiModelCustom');
  const effProv = provider === 'auto' ? (state.ai?.activeProvider || 'gemini') : provider;
  const presets = customModels || state.ai?.modelPresets?.[effProv] || [];
  const defModel = state.ai?.defaultModels?.[effProv] || '';

  sel.innerHTML = '';

  const defOpt = document.createElement('option');
  defOpt.value = '__default__';
  defOpt.textContent = defModel ? `Recomendado (${defModel})` : 'Automático';
  sel.appendChild(defOpt);

  const seen = new Set();
  for (const m of presets) {
    if (!m.id || seen.has(m.id)) continue;
    seen.add(m.id);
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.label || m.id;
    sel.appendChild(opt);
  }

  const customOpt = document.createElement('option');
  customOpt.value = '__custom__';
  customOpt.textContent = 'Otro (escribir ID manual)...';
  sel.appendChild(customOpt);

  const cleanSelected = selectedModel && selectedModel !== 'heuristics+wikipedia' ? selectedModel : '';
  if (!cleanSelected) {
    sel.value = '__default__';
    customInput.classList.add('hidden');
    customInput.value = '';
  } else if (seen.has(cleanSelected)) {
    sel.value = cleanSelected;
    customInput.classList.add('hidden');
    customInput.value = '';
  } else {
    sel.value = '__custom__';
    customInput.classList.remove('hidden');
    customInput.value = cleanSelected;
  }
}

async function fetchLiveModelsForSettings() {
  const btn = document.getElementById('refreshModelsBtn');
  const prov = document.getElementById('sAiProvider').value;
  btn.disabled = true;
  btn.textContent = '…';
  try {
    const res = await api('/api/admin/ai-models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: prov,
        apiKey: document.getElementById('sAiKey').value.trim(),
        baseUrl: document.getElementById('sAiBaseUrl').value.trim(),
      }),
    });
    const currentVal = getSelectedModelValue();
    populateModelDropdown(res.provider || prov, currentVal, res.models);
    if (res.source === 'live') {
      toast(`${res.models.length} modelos cargados en vivo desde ${res.provider}`, 'success');
    } else if (res.error) {
      toast(`Usando lista sugerida (${res.error})`, 'info');
    } else {
      toast('Lista de modelos sugeridos actualizada');
    }
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '🔄';
  }
}

function openSettingsModal() {
  const ai = state.ai || {};
  const prov = ai.provider || 'auto';
  document.getElementById('sAiProvider').value = prov;
  populateModelDropdown(prov, ai.model || '');
  document.getElementById('sAiBaseUrl').value = ai.baseUrl || '';
  document.getElementById('sAiKey').value = '';
  document.getElementById('sAiKeyHint').textContent = ai.hasKey ? `(guardada ${ai.keyHint || 'OK'})` : '(sin clave guardada)';
  document.getElementById('pCurrent').value = '';
  document.getElementById('pNew').value = '';
  openModal('settingsModal');
}

// ---------- EVENTS ----------

function bindEvents() {
  document.getElementById('authForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('authError');
    errEl.classList.add('hidden');
    const username = document.getElementById('authUser').value.trim();
    const password = document.getElementById('authPass').value;

    try {
      if (!state.configured) {
        const confirmPass = document.getElementById('authPassConfirm').value;
        if (password !== confirmPass) {
          throw new Error('Las contraseñas no coinciden.');
        }
        await api('/api/admin/setup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password }),
        });
        toast('Cuenta de administración creada', 'success');
      } else {
        await api('/api/admin/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password }),
        });
      }
      document.getElementById('authPass').value = '';
      document.getElementById('authPassConfirm').value = '';
      await checkAuth();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  document.getElementById('adminLogoutBtn').addEventListener('click', async () => {
    await api('/api/admin/logout', { method: 'POST' }).catch(() => {});
    await checkAuth();
  });

  document.getElementById('adminSettingsBtn').addEventListener('click', openSettingsModal);
  document.getElementById('aiStatusPill').addEventListener('click', openSettingsModal);

  document.getElementById('adminSearchInput').addEventListener('input', (e) => {
    state.search = e.target.value;
    renderTable();
  });

  document.getElementById('adminFilterPills').addEventListener('click', (e) => {
    const btn = e.target.closest('.pill');
    if (!btn) return;
    state.filter = btn.dataset.filter;
    document.querySelectorAll('#adminFilterPills .pill').forEach((p) => p.classList.toggle('active', p === btn));
    renderTable();
  });

  document.getElementById('adminSortSelect').addEventListener('change', (e) => {
    state.sort = e.target.value;
    loadCatalog();
  });

  document.getElementById('selectAllChk').addEventListener('change', (e) => {
    const list = getFilteredComics();
    if (e.target.checked) list.forEach((c) => state.selected.add(c.id));
    else list.forEach((c) => state.selected.delete(c.id));
    renderTable();
    syncBulkBar();
  });

  document.getElementById('bulkClearBtn').addEventListener('click', () => {
    state.selected.clear();
    document.getElementById('selectAllChk').checked = false;
    renderTable();
    syncBulkBar();
  });

  document.getElementById('bulkAiBtn').addEventListener('click', () => runBatchAiFill('fill_empty'));
  document.getElementById('bulkEnhanceBtn').addEventListener('click', () => runBatchAiFill('enhance'));
  document.getElementById('batchAiCancelBtn').addEventListener('click', () => {
    state.batchAborted = true;
  });

  document.getElementById('bulkEditBtn').addEventListener('click', () => {
    document.getElementById('bulkModalHint').textContent = `Se aplicará a ${state.selected.size} cómics`;
    document.getElementById('bulkEditForm').reset();
    openModal('bulkEditModal');
  });

  document.getElementById('bulkEditForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const patch = {
      series: document.getElementById('bSeries').value.trim(),
      comicType: document.getElementById('bType').value,
      hero: document.getElementById('bHero').value.trim(),
      storyArc: document.getElementById('bArc').value.trim(),
      writer: document.getElementById('bWriter').value.trim(),
      publisher: document.getElementById('bPublisher').value.trim(),
      language: document.getElementById('bLang').value.trim(),
      readingDirection: document.getElementById('bDir').value,
    };
    try {
      const res = await api('/api/admin/comics/bulk-update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [...state.selected], patch }),
      });
      closeModal('bulkEditModal');
      state.selected.clear();
      toast(`${res.count} cómics actualizados`, 'success');
      await loadCatalog();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  document.getElementById('bulkDeleteBtn').addEventListener('click', async () => {
    const ids = [...state.selected];
    if (!ids.length) return;
    if (!confirm(`¿Eliminar definitivamente ${ids.length} cómics? Esta acción no se puede deshacer.`)) return;
    let ok = 0;
    for (const id of ids) {
      try {
        await api(`/api/admin/comics/${encodeURIComponent(id)}`, { method: 'DELETE' });
        ok++;
      } catch {}
    }
    state.selected.clear();
    toast(`${ok} cómics eliminados`, 'success');
    await loadCatalog();
  });

  // Edit modal
  document.getElementById('editAiFillBtn').addEventListener('click', () => runModalAiFill('fill_empty'));
  document.getElementById('editAiEnhanceBtn').addEventListener('click', () => runModalAiFill('enhance'));
  document.getElementById('editDeleteBtn').addEventListener('click', () => {
    if (state.editingComic) confirmDeleteComic(state.editingComic);
  });

  document.getElementById('editForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const comic = state.editingComic;
    if (!comic) return;
    const saveBtn = document.getElementById('editSaveBtn');
    const errEl = document.getElementById('editFormError');
    errEl.classList.add('hidden');
    saveBtn.disabled = true;
    saveBtn.textContent = 'Guardando...';

    try {
      const payload = {
        title: document.getElementById('fTitle').value.trim(),
        series: document.getElementById('fSeries').value.trim(),
        volume: document.getElementById('fVolume').value.trim(),
        issueNumber: document.getElementById('fIssue').value.trim(),
        comicType: document.getElementById('fType').value,
        hero: document.getElementById('fHero').value.trim(),
        storyArc: document.getElementById('fArc').value.trim(),
        writer: document.getElementById('fWriter').value.trim(),
        artist: document.getElementById('fArtist').value.trim(),
        publisher: document.getElementById('fPublisher').value.trim(),
        year: document.getElementById('fYear').value ? Number(document.getElementById('fYear').value) : null,
        language: document.getElementById('fLang').value.trim(),
        readingDirection: document.getElementById('fDir').value,
        tags: document.getElementById('fTags').value,
        summary: document.getElementById('fSummary').value.trim(),
        coverPage: Number(document.getElementById('fCoverPage').value || 0),
      };

      await api(`/api/admin/comics/${encodeURIComponent(comic.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      closeModal('editModal');
      toast('Metadatos guardados', 'success');
      await loadCatalog();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = 'Guardar cambios';
    }
  });

  // Upload modal
  document.getElementById('adminUploadBtn').addEventListener('click', () => {
    state.uploadQueue = state.uploadQueue.filter((i) => i.status === 'uploading');
    renderAdminUploadQueue();
    openModal('adminUploadModal');
  });
  const dz = document.getElementById('adminDropZone');
  const fi = document.getElementById('adminFileInput');
  dz.addEventListener('click', () => fi.click());
  fi.addEventListener('change', () => {
    if (fi.files?.length) {
      enqueueAdminFiles(fi.files);
      fi.value = '';
    }
  });
  ['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag-over'); }));
  ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag-over'); }));
  dz.addEventListener('drop', (e) => {
    if (e.dataTransfer?.files?.length) enqueueAdminFiles(e.dataTransfer.files);
  });

  // AI settings
  document.getElementById('sAiProvider').addEventListener('change', (e) => {
    populateModelDropdown(e.target.value, '');
  });

  document.getElementById('sAiModelSelect').addEventListener('change', (e) => {
    const customInput = document.getElementById('sAiModelCustom');
    const isCustom = e.target.value === '__custom__';
    customInput.classList.toggle('hidden', !isCustom);
    if (isCustom) customInput.focus();
  });

  document.getElementById('refreshModelsBtn').addEventListener('click', fetchLiveModelsForSettings);

  document.getElementById('aiSettingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await api('/api/admin/ai-settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: document.getElementById('sAiProvider').value,
          model: getSelectedModelValue(),
          apiKey: document.getElementById('sAiKey').value.trim(),
          baseUrl: document.getElementById('sAiBaseUrl').value.trim(),
        }),
      });
      state.ai = res.ai;
      syncAiPill();
      populateModelDropdown(state.ai.provider || 'auto', state.ai.model || '');
      document.getElementById('sAiKey').value = '';
      document.getElementById('sAiKeyHint').textContent = state.ai.hasKey ? `(guardada ${state.ai.keyHint || 'OK'})` : '(sin clave guardada)';
      toast('Configuración de IA guardada', 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  document.getElementById('clearAiKeyBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/admin/ai-settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: document.getElementById('sAiProvider').value,
          clearKey: true,
        }),
      });
      state.ai = res.ai;
      syncAiPill();
      document.getElementById('sAiKeyHint').textContent = '(sin clave guardada)';
      toast('Clave de IA eliminada');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  document.getElementById('testAiBtn').addEventListener('click', async () => {
    const btn = document.getElementById('testAiBtn');
    btn.disabled = true;
    btn.textContent = 'Probando...';
    try {
      const res = await api('/api/admin/ai-test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: document.getElementById('sAiProvider').value,
          model: getSelectedModelValue(),
          apiKey: document.getElementById('sAiKey').value.trim(),
          baseUrl: document.getElementById('sAiBaseUrl').value.trim(),
        }),
      });
      toast(`Conexión OK (${res.provider} / ${res.model})`, 'success');
    } catch (err) {
      toast(`Falló la prueba: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Probar conexión IA';
    }
  });

  document.getElementById('passwordForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/admin/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          currentPassword: document.getElementById('pCurrent').value,
          newPassword: document.getElementById('pNew').value,
        }),
      });
      document.getElementById('pCurrent').value = '';
      document.getElementById('pNew').value = '';
      toast('Contraseña actualizada', 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });
  document.querySelectorAll('.modal-backdrop').forEach((bg) => {
    bg.addEventListener('click', (e) => {
      if (e.target === bg) bg.classList.add('hidden');
    });
  });
}

bindEvents();
checkAuth().catch((err) => {
  console.error(err);
  toast('No se pudo conectar con Admin Studio', 'error');
});
