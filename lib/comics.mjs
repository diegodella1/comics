import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';

export const ALLOWED_EXTENSIONS = new Set(['.cbr', '.cbz', '.cb7', '.cbt', '.pdf', '.epub']);

const WIDTH_BUCKETS = [1200, 1800, 2400];

export function normalizePageWidth(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 1800;
  for (const b of WIDTH_BUCKETS) {
    if (n <= b) return b;
  }
  return WIDTH_BUCKETS[WIDTH_BUCKETS.length - 1];
}

export function parseFilenameMetadata(filename) {
  const base = path.basename(filename, path.extname(filename));
  let cleaned = base.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();

  let year = null;
  const yearMatch = cleaned.match(/\((\d{4})\)|\[(\d{4})\]/);
  if (yearMatch) {
    const y = Number(yearMatch[1] || yearMatch[2]);
    if (y >= 1900 && y <= 2099) {
      year = y;
      cleaned = cleaned.replace(yearMatch[0], ' ').replace(/\s+/g, ' ').trim();
    }
  }

  // Strip scan/release tags in parentheses/brackets
  const stripped = cleaned.replace(/\s*[\(\[][^\)\]]{2,44}[\)\]]\s*/g, ' ').replace(/\s+/g, ' ').trim() || cleaned;

  let volume = '';
  let work = stripped;
  const volMatch = work.match(/\b(?:v|vol\.?|tomo|t\.?)\s*0*(\d+)\b/i);
  if (volMatch) {
    volume = volMatch[1];
    work = work.replace(volMatch[0], ' ').replace(/\s+/g, ' ').trim();
  }

  let issueNumber = '';
  let series = '';
  let storyArc = '';

  const hashMatch = work.match(/^(.*?)\s*#\s*0*(\d+(?:\.\d+)?)\b(.*)$/);
  if (hashMatch) {
    const left = hashMatch[1].trim().replace(/[-–—:]$/, '').trim();
    issueNumber = hashMatch[2];
    const dashSplit = left.split(/\s+[-–—:]\s+/);
    if (dashSplit.length >= 2 && dashSplit[0].length >= 2) {
      series = dashSplit[0].trim();
      storyArc = dashSplit.slice(1).join(' - ').trim();
    } else {
      series = left;
    }
  } else {
    const numTail = work.match(/^(.*?)\s+(?:n[º°]?\.?\s*)?0*(\d{1,4})(?:\s+of\s+\d+)?$/i);
    if (numTail && numTail[1].trim().length >= 2) {
      const left = numTail[1].trim().replace(/[-–—:]$/, '').trim();
      issueNumber = numTail[2];
      const dashSplit = left.split(/\s+[-–—:]\s+/);
      if (dashSplit.length >= 2 && dashSplit[0].length >= 2) {
        series = dashSplit[0].trim();
        storyArc = dashSplit.slice(1).join(' - ').trim();
      } else {
        series = left;
      }
    } else {
      const dashSplit = work.split(/\s+[-–—:]\s+/);
      if (dashSplit.length >= 2 && dashSplit[0].length >= 2) {
        series = dashSplit[0].trim();
        storyArc = dashSplit.slice(1).join(' - ').trim();
      }
    }
  }

  const title = stripped || base;
  return {
    title,
    series,
    storyArc,
    issueNumber,
    volume,
    year,
  };
}

class PythonWorker {
  constructor(scriptPath) {
    this.scriptPath = scriptPath;
    this.proc = null;
    this.rl = null;
    this.busy = false;
    this.current = null;
    this.reqSeq = 1;
    this.closed = false;
  }

  _ensureStarted() {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return;
    this.proc = spawn('python3', [this.scriptPath, 'worker'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.rl = readline.createInterface({ input: this.proc.stdout });
    let stderrBuf = '';
    this.proc.stderr.on('data', (chunk) => {
      stderrBuf = (stderrBuf + chunk.toString()).slice(-2000);
    });
    this.rl.on('line', (line) => {
      if (!this.current) return;
      const cur = this.current;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (err) {
        this.current = null;
        this.busy = false;
        clearTimeout(cur.timer);
        cur.reject(new Error(`Respuesta inválida del worker: ${err.message}`));
        cur.onIdle();
        return;
      }
      // Streaming event while a batch is still running (e.g. single page ready!)
      if (msg.event === 'page') {
        cur.onEvent?.(msg);
        return;
      }
      this.current = null;
      this.busy = false;
      clearTimeout(cur.timer);
      if (msg.ok) cur.resolve(msg.result);
      else cur.reject(new Error(msg.error || 'Error al procesar el cómic'));
      cur.onIdle();
    });
    const onExit = (code, sig) => {
      this.proc = null;
      if (this.rl) {
        this.rl.close();
        this.rl = null;
      }
      if (this.current) {
        const cur = this.current;
        this.current = null;
        this.busy = false;
        clearTimeout(cur.timer);
        cur.reject(new Error(stderrBuf.trim() || `Worker detenido (${code ?? sig})`));
        cur.onIdle();
      } else {
        this.busy = false;
      }
    };
    this.proc.on('exit', onExit);
    this.proc.on('error', (err) => {
      if (this.current) {
        const cur = this.current;
        this.current = null;
        this.busy = false;
        clearTimeout(cur.timer);
        cur.reject(err);
        cur.onIdle();
      }
    });
  }

  run(payload, timeoutMs, onIdle, onEvent = null) {
    if (this.closed) return Promise.reject(new Error('Worker cerrado'));
    this._ensureStarted();
    this.busy = true;
    const id = this.reqSeq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.current && this.current.id === id) {
          const cur = this.current;
          this.current = null;
          this.busy = false;
          try {
            this.proc?.kill('SIGKILL');
          } catch {}
          cur.reject(new Error('Tiempo agotado al procesar el cómic'));
          cur.onIdle();
        }
      }, timeoutMs);

      this.current = { id, resolve, reject, timer, onIdle, onEvent };
      try {
        this.proc.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.current = null;
        this.busy = false;
        reject(err);
        onIdle();
      }
    });
  }

  shutdown() {
    this.closed = true;
    try {
      this.proc?.stdin.end();
      this.proc?.kill('SIGTERM');
    } catch {}
  }
}

export function createComicProcessor({
  scriptPath,
  cacheDir,
  maxCacheBytes = 1200 * 1024 * 1024, // 1.2 GB LRU disk cache
  workerCount = 2,
}) {
  const workers = Array.from({ length: Math.max(1, workerCount) }, () => new PythonWorker(scriptPath));
  const highQueue = [];
  const lowQueue = [];
  const inflightPages = new Map(); // `${comicId}:${width}:${pageIndex}` -> Promise<pageResult>
  const comicLocks = new Map(); // comicId -> Promise chain (prevents parallel scans of same RAR)
  const manifestBackends = new Map(); // comicId -> 'zip' | 'libarchive' | '7z' | 'tar' | 'pdf'
  const lastTouchMap = new Map(); // path -> timestamp

  let writesSincePrune = 0;
  let lastPruneAt = Date.now();
  let pruneRunning = false;

  function pumpQueue() {
    for (const w of workers) {
      if (w.busy || w.closed) continue;
      const task = highQueue.shift() || lowQueue.shift();
      if (!task) return;
      w.run(task.payload, task.timeoutMs, () => pumpQueue(), task.onEvent).then(task.resolve, task.reject);
    }
  }

  function enqueueWorker(payload, { priority = 'high', timeoutMs = 120000, onEvent = null } = {}) {
    return new Promise((resolve, reject) => {
      const task = { payload, timeoutMs, resolve, reject, onEvent };
      if (priority === 'low') lowQueue.push(task);
      else highQueue.push(task);
      pumpQueue();
    });
  }

  function withComicLock(comicId, fn) {
    const prev = comicLocks.get(comicId) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const cleanup = next.finally(() => {
      if (comicLocks.get(comicId) === cleanup) comicLocks.delete(comicId);
    });
    comicLocks.set(comicId, cleanup);
    return next;
  }

  async function touchLru(filePath) {
    const now = Date.now();
    const prev = lastTouchMap.get(filePath) || 0;
    if (now - prev < 10 * 60 * 1000) return;
    lastTouchMap.set(filePath, now);
    if (lastTouchMap.size > 4000) lastTouchMap.clear();
    const ts = now / 1000;
    await fs.utimes(filePath, ts, ts).catch(() => {});
  }

  async function pruneCacheIfNeeded() {
    if (pruneRunning) return;
    const now = Date.now();
    if (writesSincePrune < 25 && (writesSincePrune === 0 || now - lastPruneAt < 180_000)) return;
    pruneRunning = true;
    writesSincePrune = 0;
    lastPruneAt = now;

    try {
      const groups = new Map(); // `${dir}/${stem}` -> { paths: [], size: 0, mtimeMs: 0 }
      const comicDirs = await fs.readdir(cacheDir, { withFileTypes: true });
      let total = 0;

      for (const dir of comicDirs) {
        if (!dir.isDirectory()) continue;
        const fullDir = path.join(cacheDir, dir.name);
        const files = await fs.readdir(fullDir, { withFileTypes: true });
        for (const f of files) {
          if (!f.isFile()) continue;
          if (f.name === 'manifest.json') continue; // tiny index file, keep hot
          const fp = path.join(fullDir, f.name);
          const st = await fs.stat(fp).catch(() => null);
          if (!st) continue;
          total += st.size;
          const stem = f.name.replace(/\.(bin|json)$/, '');
          const gKey = `${fullDir}/${stem}`;
          let g = groups.get(gKey);
          if (!g) {
            g = { paths: [], size: 0, mtimeMs: 0 };
            groups.set(gKey, g);
          }
          g.paths.push(fp);
          g.size += st.size;
          if (st.mtimeMs > g.mtimeMs) g.mtimeMs = st.mtimeMs;
        }
      }

      if (total <= maxCacheBytes) return;
      const ordered = [...groups.values()].sort((a, b) => a.mtimeMs - b.mtimeMs);
      const target = maxCacheBytes * 0.78;
      for (const g of ordered) {
        if (total <= target) break;
        for (const p of g.paths) {
          await fs.rm(p, { force: true }).catch(() => {});
        }
        total -= g.size;
      }
    } catch {
      // non-fatal
    } finally {
      pruneRunning = false;
    }
  }

  async function inspectComic(filePath, coverOutPath, { coverPage = 0, originalExt = '', comicId = '' } = {}) {
    const manifestOut = comicId ? path.join(cacheDir, comicId, 'manifest.json') : null;
    return enqueueWorker(
      {
        cmd: 'inspect',
        file: filePath,
        cover_out: coverOutPath,
        cover_page: coverPage,
        original_ext: originalExt,
        manifest_out: manifestOut,
      },
      { priority: 'high', timeoutMs: 180000 },
    );
  }

  async function readCachedPage(dir, pageIndex, widthBucket) {
    const metaPath = path.join(dir, `p_${pageIndex}_${widthBucket}.json`);
    const imgPath = path.join(dir, `p_${pageIndex}_${widthBucket}.bin`);
    try {
      const rawMeta = await fs.readFile(metaPath, 'utf8');
      const meta = JSON.parse(rawMeta);
      await fs.access(imgPath);
      touchLru(imgPath);
      return { filePath: imgPath, mime: meta.mime, width: meta.width, height: meta.height };
    } catch {
      return null;
    }
  }

  async function detectBackendHint(comic, dir, filePath) {
    const cached = manifestBackends.get(comic.id);
    if (cached) return cached;
    try {
      const raw = await fs.readFile(path.join(dir, 'manifest.json'), 'utf8');
      const m = JSON.parse(raw);
      if (m && m.backend) {
        manifestBackends.set(comic.id, m.backend);
        return m.backend;
      }
    } catch {
      // not yet built
    }
    // Peek magic bytes (4 bytes) so .cbr files that are actually ZIP get instant O(1) mode on first read!
    if (filePath) {
      let fh;
      try {
        fh = await fs.open(filePath, 'r');
        const buf = Buffer.alloc(4);
        await fh.read(buf, 0, 4, 0);
        if (buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05)) {
          manifestBackends.set(comic.id, 'zip');
          return 'zip';
        }
      } catch {
        // ignore
      } finally {
        await fh?.close().catch(() => {});
      }
    }
    const fmt = String(comic.format || '').toUpperCase();
    if (fmt === 'CBZ' || fmt === 'EPUB') return 'zip';
    return 'sequential';
  }

  async function getPageFile(comic, filePath, pageIndex, { maxWidth = 1800, priority = 'high' } = {}) {
    const widthBucket = normalizePageWidth(maxWidth);
    const dir = path.join(cacheDir, comic.id);

    const hit = await readCachedPage(dir, pageIndex, widthBucket);
    if (hit) return hit;

    const pageKey = `${comic.id}:${widthBucket}:${pageIndex}`;
    if (inflightPages.has(pageKey)) {
      return inflightPages.get(pageKey);
    }

    // Serialize batch scheduling per comic so simultaneous requests coalesce into ONE archive pass,
    // while resolving the caller's Promise the millisecond its own page streams to disk!
    return new Promise((resolveCaller, rejectCaller) => {
      withComicLock(comic.id, async () => {
        try {
          const hitAfterWait = await readCachedPage(dir, pageIndex, widthBucket);
          if (hitAfterWait) {
            resolveCaller(hitAfterWait);
            return;
          }
          if (inflightPages.has(pageKey)) {
            inflightPages.get(pageKey).then(resolveCaller, rejectCaller);
            return;
          }

          const backendHint = await detectBackendHint(comic, dir, filePath);
          const isRandomAccess = backendHint === 'zip';
          const batchSize = isRandomAccess ? 1 : (priority === 'low' ? 12 : 8);

          const batchIndices = [pageIndex];
          const maxPage = Math.max(0, Number(comic.pageCount || 1) - 1);
          for (let offset = 1; offset < batchSize && pageIndex + offset <= maxPage; offset++) {
            const idx = pageIndex + offset;
            const k = `${comic.id}:${widthBucket}:${idx}`;
            if (inflightPages.has(k)) continue;
            const already = await readCachedPage(dir, idx, widthBucket);
            if (!already) batchIndices.push(idx);
          }

          const manifestPath = path.join(dir, 'manifest.json');
          const resolvers = new Map();

          for (const idx of batchIndices) {
            const k = `${comic.id}:${widthBucket}:${idx}`;
            let resFn;
            let rejFn;
            const p = new Promise((resolve, reject) => {
              resFn = resolve;
              rejFn = reject;
            });
            p.catch(() => {});
            inflightPages.set(k, p);
            resolvers.set(idx, { resolve: resFn, reject: rejFn, key: k, settled: false, promise: p });
          }

          // Caller resolves as soon as pageIndex finishes (streaming!), while lock holds for the full batch
          resolvers.get(pageIndex).promise.then(resolveCaller, rejectCaller);

          try {
            await fs.mkdir(dir, { recursive: true });
            const batchRes = await enqueueWorker(
              {
                cmd: 'batch_pages',
                file: filePath,
                pages: batchIndices,
                out_dir: dir,
                max_width: widthBucket,
                width_tag: String(widthBucket),
                quality: widthBucket <= 1200 ? 80 : 83,
                manifest_path: manifestPath,
              },
              {
                priority,
                timeoutMs: 180000,
                onEvent: (ev) => {
                  if (ev.event !== 'page') return;
                  const r = resolvers.get(ev.index);
                  if (r && !r.settled && ev.info) {
                    r.settled = true;
                    r.resolve({
                      filePath: path.join(dir, `p_${ev.index}_${widthBucket}.bin`),
                      mime: ev.info.mime,
                      width: ev.info.width,
                      height: ev.info.height,
                    });
                  }
                },
              },
            );

            if (batchRes.container === 'zip' || batchRes.container === 'epub') {
              manifestBackends.set(comic.id, 'zip');
            }

            const pageMap = batchRes.pages || {};
            writesSincePrune += Object.keys(pageMap).length;
            pruneCacheIfNeeded().catch(() => {});

            for (const [idx, r] of resolvers.entries()) {
              if (r.settled) continue;
              r.settled = true;
              const info = pageMap[String(idx)];
              if (info) {
                r.resolve({
                  filePath: path.join(dir, `p_${idx}_${widthBucket}.bin`),
                  mime: info.mime,
                  width: info.width,
                  height: info.height,
                });
              } else {
                r.reject(new Error(`No se pudo extraer la página ${idx + 1}`));
              }
            }
          } catch (err) {
            for (const r of resolvers.values()) {
              if (!r.settled) {
                r.settled = true;
                r.reject(err);
              }
            }
          } finally {
            for (const r of resolvers.values()) {
              inflightPages.delete(r.key);
            }
          }
        } catch (err) {
          rejectCaller(err);
        }
      });
    });
  }

  async function clearComicCache(comicId) {
    manifestBackends.delete(comicId);
    await fs.rm(path.join(cacheDir, comicId), { recursive: true, force: true }).catch(() => {});
  }

  async function regenerateCover(comic, filePath, coverOutPath, coverPage = 0) {
    const manifestPath = path.join(cacheDir, comic.id, 'manifest.json');
    return enqueueWorker(
      {
        cmd: 'cover',
        file: filePath,
        cover_out: coverOutPath,
        cover_page: coverPage,
        manifest_path: manifestPath,
      },
      { priority: 'high', timeoutMs: 120000 },
    );
  }

  function shutdown() {
    for (const w of workers) w.shutdown();
  }

  return {
    inspectComic,
    regenerateCover,
    getPageFile,
    clearComicCache,
    shutdown,
  };
}
