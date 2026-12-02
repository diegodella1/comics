import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import {
  buildSessionCookie,
  checkSameOrigin,
  generateToken,
  getClientIp,
  hashPassword,
  hashToken,
  parseCookies,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  verifyPassword,
} from './lib/auth.mjs';
import {
  CANONICAL_TYPES,
  DEFAULT_MODELS,
  enrichComicWithAi,
  listProviderModels,
  mergeComicMetadata,
  PROVIDER_MODEL_PRESETS,
  resolveAiConfig,
  testAiProvider,
} from './lib/ai.mjs';
import { ALLOWED_EXTENSIONS, createComicProcessor, normalizePageWidth, parseFilenameMetadata } from './lib/comics.mjs';
import { createDatabase } from './lib/db.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Optional lightweight .env loader (never overrides existing environment variables)
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    const rawEnv = fs.readFileSync(envPath, 'utf8');
    for (const line of rawEnv.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  }
} catch {
  // ignore
}

const PORT = Number(process.env.PORT || 3491);
const LISTEN_HOST = process.env.LISTEN_HOST || '127.0.0.1';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES || 2 * 1024 * 1024 * 1024); // 2 GB
const CHUNK_SIZE = 16 * 1024 * 1024; // 16 MB (safely below Cloudflare's 100 MB request cap)
const MAX_CHUNK_BYTES = 24 * 1024 * 1024;

const FILES_DIR = path.join(DATA_DIR, 'files');
const COVERS_DIR = path.join(DATA_DIR, 'covers');
const CACHE_DIR = path.join(DATA_DIR, 'cache');
const TMP_DIR = path.join(DATA_DIR, 'tmp');

for (const dir of [DATA_DIR, FILES_DIR, COVERS_DIR, CACHE_DIR, TMP_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

const db = createDatabase(path.join(DATA_DIR, 'comics.sqlite'));
const processor = createComicProcessor({
  scriptPath: path.join(__dirname, 'scripts', 'comic_tool.py'),
  cacheDir: CACHE_DIR,
});

function isAdminConfigured() {
  return Boolean(
    db.getSetting('admin_password_hash', '') ||
      process.env.ADMIN_PASSWORD_HASH ||
      process.env.ADMIN_PASSWORD,
  );
}

function getAdminUsername() {
  return db.getSetting('admin_username', '') || process.env.ADMIN_USERNAME || 'admin';
}

function verifyAdminCredentials(username, password) {
  const expectedUser = getAdminUsername().toLowerCase();
  if (String(username || '').trim().toLowerCase() !== expectedUser) return false;

  const dbHash = db.getSetting('admin_password_hash', '');
  if (dbHash) return verifyPassword(password, dbHash);

  const envHash = process.env.ADMIN_PASSWORD_HASH || '';
  if (envHash) return verifyPassword(password, envHash);

  const envPlain = process.env.ADMIN_PASSWORD || '';
  if (envPlain) {
    const a = Buffer.from(String(password || ''), 'utf8');
    const b = Buffer.from(envPlain, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  return false;
}

function getAdminSession(req) {
  const cookies = parseCookies(req);
  const rawToken = cookies[SESSION_COOKIE];
  if (!rawToken) return null;
  return db.getSession(hashToken(rawToken));
}

function detectProviderFromKey(apiKey) {
  const k = String(apiKey || '').trim();
  if (!k) return null;
  if (k.startsWith('AIza')) return 'gemini';
  if (k.startsWith('sk-ant-')) return 'anthropic';
  if (k.startsWith('sk-or-')) return 'openrouter';
  if (k.startsWith('gsk_')) return 'groq';
  if (k.startsWith('sk-')) return 'openai';
  return null;
}

function sanitizeModelForProvider(model, provider) {
  const m = String(model || '').trim();
  if (!m || m === 'heuristics+wikipedia') return DEFAULT_MODELS[provider] || '';
  if (provider === 'openai' && (/^(gemini|claude)/i.test(m) || m.includes('/'))) return DEFAULT_MODELS.openai;
  if (provider === 'gemini' && /^(gpt-|o[134]-|claude)/i.test(m)) return DEFAULT_MODELS.gemini;
  if (provider === 'anthropic' && /^(gpt-|gemini)/i.test(m)) return DEFAULT_MODELS.anthropic;
  return m;
}

function getSafeAiStatus() {
  const cfg = resolveAiConfig(db);
  const keyTail = cfg.apiKey && cfg.apiKey.length >= 4 ? `••••${cfg.apiKey.slice(-4)}` : '';
  const explicitModel = db.getSetting('ai_model', '').trim();
  return {
    provider: db.getSetting('ai_provider', 'auto') || 'auto',
    activeProvider: cfg.provider,
    model: explicitModel === 'heuristics+wikipedia' ? '' : explicitModel,
    activeModel: cfg.model || '',
    baseUrl: db.getSetting('ai_base_url', '') || cfg.baseUrl || '',
    hasKey: Boolean(cfg.apiKey),
    keyHint: keyTail,
    defaultModels: DEFAULT_MODELS,
    modelPresets: PROVIDER_MODEL_PRESETS,
    canonicalTypes: CANONICAL_TYPES,
  };
}

// Active chunked uploads tracked in memory
const pendingUploads = new Map();

// Remove orphaned temporary .part files left behind after crashes/restarts
fsp.readdir(TMP_DIR).then((files) => {
  for (const name of files) {
    if (name.endsWith('.part')) {
      fsp.rm(path.join(TMP_DIR, name), { force: true }).catch(() => {});
    }
  }
}).catch(() => {});

// Clean stale temporary uploads older than 6 hours
setInterval(async () => {
  const cutoff = Date.now() - 6 * 60 * 60 * 1000;
  for (const [id, up] of pendingUploads.entries()) {
    if (up.updatedAt < cutoff) {
      pendingUploads.delete(id);
      await fsp.rm(up.tmpPath, { force: true }).catch(() => {});
    }
  }
}, 30 * 60 * 1000).unref();

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const DOWNLOAD_MIME = {
  '.cbr': 'application/vnd.comicbook-rar',
  '.cbz': 'application/vnd.comicbook+zip',
  '.cb7': 'application/x-cb7',
  '.cbt': 'application/x-cbt',
  '.pdf': 'application/pdf',
  '.epub': 'application/epub+zip',
};

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
  );
}

const COMPRESSIBLE_EXTS = new Set(['.html', '.css', '.js', '.mjs', '.json', '.webmanifest', '.svg']);

function pickEncoding(req) {
  const ae = String(req?.headers?.['accept-encoding'] || '');
  if (ae.includes('br')) return 'br';
  if (ae.includes('gzip')) return 'gzip';
  return null;
}

function sendJson(res, status, data, extraHeaders = {}, req = null) {
  const raw = Buffer.from(JSON.stringify(data), 'utf8');
  const enc = raw.length >= 1024 ? pickEncoding(req) : null;
  let body = raw;
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  };
  if (enc === 'br') {
    body = zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } });
    headers['Content-Encoding'] = 'br';
    headers.Vary = 'Accept-Encoding';
  } else if (enc === 'gzip') {
    body = zlib.gzipSync(raw, { level: 6 });
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = 'Accept-Encoding';
  }
  headers['Content-Length'] = body.length;
  res.writeHead(status, headers);
  res.end(body);
}

function sendError(res, status, message, extra = {}) {
  sendJson(res, status, { error: message, ...extra });
}

async function readJsonBody(req, maxBytes = 128 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Cuerpo de solicitud demasiado grande'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(Object.assign(new Error('JSON inválido'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sanitizeDownloadName(name) {
  const cleaned = path.basename(String(name || 'comic')).replace(/[\r\n"\\]/g, '_').trim();
  return cleaned || 'comic.cbz';
}

function encodeRFC5987(str) {
  return encodeURIComponent(str)
    .replace(/['()]/g, escape)
    .replace(/\*/g, '%2A');
}

function parseTagsInput(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((t) => String(t).trim()).filter(Boolean))].slice(0, 16);
  }
  if (typeof raw === 'string') {
    return [...new Set(raw.split(/[,;]/).map((t) => t.trim()).filter(Boolean))].slice(0, 16);
  }
  return [];
}

async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

const staticCompressCache = new Map(); // `${filePath}:${mtimeMs}:${enc}` -> Buffer

function pipeFileSafely(res, filePath, opts) {
  const stream = fs.createReadStream(filePath, opts);
  const cleanup = () => {
    if (!stream.destroyed) stream.destroy();
  };
  res.once('close', cleanup);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(500);
      res.end();
    } else if (!res.writableEnded) {
      res.destroy();
    }
  });
  stream.pipe(res);
}

async function serveFileStream(
  req,
  res,
  filePath,
  { contentType, downloadName, cacheControl, etag, extraHeaders = {}, compress = false } = {},
) {
  let st;
  try {
    st = await fsp.stat(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      sendError(res, 404, 'Recurso no encontrado');
      return { started: false, notFound: true };
    }
    throw err;
  }

  const fileSize = st.size;
  const enc = compress && !downloadName && !req.headers.range && fileSize >= 1024 && fileSize <= 2 * 1024 * 1024 ? pickEncoding(req) : null;
  const computedEtag = etag || `"${st.size}-${Math.floor(st.mtimeMs)}${enc ? `-${enc}` : ''}"`;

  if (!downloadName && req.headers['if-none-match'] === computedEtag) {
    res.writeHead(304, {
      ETag: computedEtag,
      'Cache-Control': cacheControl || 'public, max-age=604800',
      ...(enc ? { Vary: 'Accept-Encoding' } : {}),
    });
    res.end();
    return { started: false };
  }

  const headers = {
    'Content-Type': contentType || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    ETag: computedEtag,
    'Cache-Control': cacheControl || 'public, max-age=3600',
    ...extraHeaders,
  };
  if (downloadName) {
    const asciiSafe = sanitizeDownloadName(downloadName).replace(/[^\x20-\x7E]/g, '_');
    headers['Content-Disposition'] = `attachment; filename="${asciiSafe}"; filename*=UTF-8''${encodeRFC5987(sanitizeDownloadName(downloadName))}`;
  }

  if (enc) {
    const cacheKey = `${filePath}:${Math.floor(st.mtimeMs)}:${enc}`;
    let buf = staticCompressCache.get(cacheKey);
    if (!buf) {
      const raw = await fsp.readFile(filePath);
      buf =
        enc === 'br'
          ? zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })
          : zlib.gzipSync(raw, { level: 6 });
      if (staticCompressCache.size >= 40) staticCompressCache.clear();
      staticCompressCache.set(cacheKey, buf);
    }
    headers['Content-Encoding'] = enc;
    headers.Vary = 'Accept-Encoding';
    headers['Content-Length'] = buf.length;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return { started: true };
    }
    res.end(buf);
    return { started: true };
  }

  const rangeHeader = req.headers.range;
  if (rangeHeader && /^bytes=\d*-\d*$/.test(rangeHeader)) {
    const [startStr, endStr] = rangeHeader.replace('bytes=', '').split('-');
    let start = startStr ? Number(startStr) : 0;
    let end = endStr ? Number(endStr) : fileSize - 1;
    if (!startStr && endStr) {
      start = Math.max(0, fileSize - Number(endStr));
      end = fileSize - 1;
    }
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= fileSize) {
      res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
      res.end();
      return { started: false };
    }
    end = Math.min(end, fileSize - 1);
    headers['Content-Range'] = `bytes ${start}-${end}/${fileSize}`;
    headers['Content-Length'] = end - start + 1;
    res.writeHead(206, headers);
    if (req.method === 'HEAD') {
      res.end();
      return { started: start === 0 };
    }
    pipeFileSafely(res, filePath, { start, end });
    return { started: start === 0 };
  }

  headers['Content-Length'] = fileSize;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return { started: true };
  }
  pipeFileSafely(res, filePath);
  return { started: true };
}

async function handleRequest(req, res) {
  setSecurityHeaders(res);

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  const method = req.method || 'GET';

  try {
    // Healthcheck
    if (pathname === '/healthz' && (method === 'GET' || method === 'HEAD')) {
      return sendJson(res, 200, { ok: true, service: 'comics' });
    }

    // Config endpoint (limits & supported formats)
    if (pathname === '/api/config' && method === 'GET') {
      return sendJson(res, 200, {
        chunkSize: CHUNK_SIZE,
        maxUploadBytes: MAX_UPLOAD_BYTES,
        allowedExtensions: [...ALLOWED_EXTENSIONS],
      });
    }

    // --- ADMIN AUTH, METADATA CRUD & AI ENRICHMENT API ---
    if (pathname === '/api/admin/me' && method === 'GET') {
      const session = getAdminSession(req);
      return sendJson(
        res,
        200,
        {
          configured: isAdminConfigured(),
          authenticated: Boolean(session),
          username: session?.username || null,
          expectedUsername: getAdminUsername(),
          ai: session ? getSafeAiStatus() : undefined,
        },
        {},
        req,
      );
    }

    if (pathname === '/api/admin/setup' && method === 'POST') {
      if (!checkSameOrigin(req)) return sendError(res, 403, 'Origen no permitido');
      if (isAdminConfigured()) {
        return sendError(res, 409, 'La cuenta de administración ya está configurada. Iniciá sesión.');
      }
      const body = await readJsonBody(req);
      const username = String(body.username || 'admin').trim().slice(0, 64) || 'admin';
      const password = String(body.password || '');
      if (password.length < 6) {
        return sendError(res, 400, 'La contraseña debe tener al menos 6 caracteres.');
      }
      db.setSetting('admin_username', username);
      db.setSetting('admin_password_hash', hashPassword(password));
      const token = generateToken();
      db.createSession(hashToken(token), username, SESSION_TTL_MS, getClientIp(req));
      return sendJson(
        res,
        201,
        { ok: true, username, ai: getSafeAiStatus() },
        { 'Set-Cookie': buildSessionCookie(req, token, Math.floor(SESSION_TTL_MS / 1000)) },
      );
    }

    if (pathname === '/api/admin/login' && method === 'POST') {
      if (!checkSameOrigin(req)) return sendError(res, 403, 'Origen no permitido');
      if (!isAdminConfigured()) {
        return sendError(res, 400, 'Primero creá la contraseña de administración.');
      }
      const ip = getClientIp(req);
      const limit = db.checkRateLimit(ip);
      if (!limit.allowed) {
        return sendError(
          res,
          429,
          `Demasiados intentos fallidos. Intentá nuevamente en ${Math.ceil(limit.retryAfterSec / 60)} min.`,
        );
      }
      const body = await readJsonBody(req);
      const username = String(body.username || getAdminUsername()).trim();
      const password = String(body.password || '');
      if (!verifyAdminCredentials(username, password)) {
        db.recordFailedLogin(ip);
        return sendError(res, 401, 'Usuario o contraseña incorrectos.');
      }
      db.clearLoginAttempts(ip);
      const token = generateToken();
      db.createSession(hashToken(token), getAdminUsername(), SESSION_TTL_MS, ip);
      return sendJson(
        res,
        200,
        { ok: true, username: getAdminUsername(), ai: getSafeAiStatus() },
        { 'Set-Cookie': buildSessionCookie(req, token, Math.floor(SESSION_TTL_MS / 1000)) },
      );
    }

    if (pathname === '/api/admin/logout' && method === 'POST') {
      if (!checkSameOrigin(req)) return sendError(res, 403, 'Origen no permitido');
      const cookies = parseCookies(req);
      if (cookies[SESSION_COOKIE]) {
        db.deleteSession(hashToken(cookies[SESSION_COOKIE]));
      }
      return sendJson(
        res,
        200,
        { ok: true },
        { 'Set-Cookie': buildSessionCookie(req, '', 0) },
      );
    }

    if (pathname.startsWith('/api/admin/')) {
      const session = getAdminSession(req);
      if (!session) return sendError(res, 401, 'Sesión de administrador requerida');
      if (method !== 'GET' && !checkSameOrigin(req)) {
        return sendError(res, 403, 'Origen no permitido');
      }

      if (pathname === '/api/admin/password' && method === 'POST') {
        const body = await readJsonBody(req);
        const currentPassword = String(body.currentPassword || '');
        const newPassword = String(body.newPassword || '');
        if (!verifyAdminCredentials(session.username, currentPassword)) {
          return sendError(res, 401, 'La contraseña actual no coincide.');
        }
        if (newPassword.length < 6) {
          return sendError(res, 400, 'La nueva contraseña debe tener al menos 6 caracteres.');
        }
        db.setSetting('admin_password_hash', hashPassword(newPassword));
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === '/api/admin/ai-settings' && method === 'GET') {
        return sendJson(res, 200, { ai: getSafeAiStatus() }, {}, req);
      }

      if (pathname === '/api/admin/ai-settings' && method === 'PUT') {
        const body = await readJsonBody(req);
        const allowedProviders = new Set(['auto', 'gemini', 'openai', 'anthropic', 'openrouter', 'groq', 'openai_compatible', 'local']);
        let provider = String(body.provider || 'auto').trim().toLowerCase();
        if (!allowedProviders.has(provider)) {
          return sendError(res, 400, 'Proveedor de IA inválido.');
        }
        const incomingKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
        if (provider === 'auto' && incomingKey) {
          provider = detectProviderFromKey(incomingKey) || 'openai';
        }
        db.setSetting('ai_provider', provider);
        if (body.model !== undefined) {
          const rawModel = String(body.model || '').trim().slice(0, 140);
          db.setSetting('ai_model', rawModel === 'heuristics+wikipedia' ? '' : rawModel);
        }
        if (body.baseUrl !== undefined) db.setSetting('ai_base_url', String(body.baseUrl || '').trim().slice(0, 300));
        if (body.clearKey) {
          db.deleteSetting('ai_api_key');
        } else if (incomingKey) {
          db.setSetting('ai_api_key', incomingKey);
        }
        return sendJson(res, 200, { ok: true, ai: getSafeAiStatus() });
      }

      if (pathname === '/api/admin/ai-models' && method === 'POST') {
        const body = await readJsonBody(req);
        const saved = resolveAiConfig(db);
        const incomingKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
        const apiKey = incomingKey || saved.apiKey;
        const requested = String(body.provider || saved.provider || 'local').trim().toLowerCase();
        const resolved = requested === 'auto' ? detectProviderFromKey(apiKey) || saved.provider : requested;
        const baseUrl = (typeof body.baseUrl === 'string' && body.baseUrl.trim()) ? body.baseUrl.trim() : saved.baseUrl;
        const result = await listProviderModels({ provider: resolved, apiKey, baseUrl });
        return sendJson(res, 200, { provider: resolved, ...result });
      }

      if (pathname === '/api/admin/ai-test' && method === 'POST') {
        const body = await readJsonBody(req);
        const saved = resolveAiConfig(db);
        const incomingKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
        const apiKey = incomingKey || saved.apiKey;
        const requestedProvider = String(body.provider || saved.provider || 'local').trim().toLowerCase();
        const resolvedProvider =
          requestedProvider === 'auto'
            ? detectProviderFromKey(apiKey) || saved.provider
            : requestedProvider;
        const rawModel = typeof body.model === 'string' ? body.model.trim() : '';
        const cfg = {
          provider: resolvedProvider,
          apiKey,
          model: sanitizeModelForProvider(rawModel || saved.model, resolvedProvider),
          baseUrl: (typeof body.baseUrl === 'string' && body.baseUrl.trim()) ? body.baseUrl.trim() : saved.baseUrl,
        };
        const result = await testAiProvider(cfg);
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/admin/comics/bulk-update' && method === 'POST') {
        const body = await readJsonBody(req);
        const ids = Array.isArray(body.ids) ? body.ids.filter((id) => typeof id === 'string') : [];
        const rawPatch = body.patch && typeof body.patch === 'object' ? body.patch : {};
        if (!ids.length) return sendError(res, 400, 'Seleccioná al menos un cómic.');
        const cleanPatch = {};
        for (const k of ['series', 'comicType', 'hero', 'storyArc', 'writer', 'artist', 'publisher', 'language', 'readingDirection', 'volume']) {
          if (rawPatch[k] !== undefined && rawPatch[k] !== null && String(rawPatch[k]).trim() !== '') {
            cleanPatch[k] = String(rawPatch[k]).trim();
          }
        }
        if (rawPatch.year !== undefined && rawPatch.year !== '' && rawPatch.year !== null) {
          cleanPatch.year = Number(rawPatch.year) || null;
        }
        if (rawPatch.tags !== undefined && String(rawPatch.tags).trim() !== '') {
          cleanPatch.tags = parseTagsInput(rawPatch.tags);
        }
        const updated = [];
        for (const id of ids) {
          const c = db.updateComic(id, cleanPatch);
          if (c) updated.push(c);
        }
        return sendJson(res, 200, { ok: true, count: updated.length, comics: updated });
      }

      const adminAiMatch = pathname.match(/^\/api\/admin\/comics\/([a-f0-9-]{36})\/ai-fill$/);
      if (adminAiMatch && method === 'POST') {
        const id = adminAiMatch[1];
        const comic = db.getComicInternal(id);
        if (!comic) return sendError(res, 404, 'Cómic no encontrado');
        const body = await readJsonBody(req);
        const mode = ['overwrite', 'enhance', 'fill_empty'].includes(body.mode) ? body.mode : 'fill_empty';
        const apply = Boolean(body.apply);
        const coverPath = path.join(COVERS_DIR, comic.coverFilename);
        const taxonomy = db.getFacets();

        const aiResult = await enrichComicWithAi(comic, { db, coverPath, taxonomy, mode });
        const patch = mergeComicMetadata(comic, aiResult.suggestion, mode);
        let updatedComic = null;
        if (apply && Object.keys(patch).length > 0) {
          updatedComic = db.updateComic(id, patch);
        } else if (apply) {
          updatedComic = db.getComic(id);
        }
        return sendJson(res, 200, {
          ok: true,
          provider: aiResult.provider,
          model: aiResult.model,
          usedVision: aiResult.usedVision,
          suggestion: aiResult.suggestion,
          patch,
          comic: updatedComic,
        });
      }

      const adminComicMatch = pathname.match(/^\/api\/admin\/comics\/([a-f0-9-]{36})$/);
      if (adminComicMatch && method === 'PATCH') {
        const id = adminComicMatch[1];
        const existing = db.getComicInternal(id);
        if (!existing) return sendError(res, 404, 'Cómic no encontrado');
        const body = await readJsonBody(req);
        const patch = {};
        for (const k of ['title', 'series', 'issueNumber', 'volume', 'comicType', 'hero', 'storyArc', 'writer', 'artist', 'publisher', 'language', 'summary', 'readingDirection']) {
          if (body[k] !== undefined) patch[k] = body[k];
        }
        if (body.year !== undefined) patch.year = body.year;
        if (body.tags !== undefined) patch.tags = parseTagsInput(body.tags);

        if (body.coverPage !== undefined) {
          const requestedCoverPage = Math.max(0, Math.min(Math.max(0, existing.pageCount - 1), Number(body.coverPage) || 0));
          if (requestedCoverPage !== existing.coverPage) {
            const filePath = path.join(FILES_DIR, existing.storedFilename);
            const coverPath = path.join(COVERS_DIR, existing.coverFilename);
            const regen = await processor.regenerateCover(existing, filePath, coverPath, requestedCoverPage);
            patch.coverPage = regen.coverPage;
            patch.coverWidth = regen.coverWidth;
            patch.coverHeight = regen.coverHeight;
            patch.dominantColor = regen.dominantColor;
          }
        }

        const updated = db.updateComic(id, patch);
        return sendJson(res, 200, { ok: true, comic: updated });
      }

      if (adminComicMatch && method === 'DELETE') {
        const id = adminComicMatch[1];
        const deleted = db.deleteComic(id);
        if (!deleted) return sendError(res, 404, 'Cómic no encontrado');
        await fsp.rm(path.join(FILES_DIR, deleted.storedFilename), { force: true }).catch(() => {});
        await fsp.rm(path.join(COVERS_DIR, deleted.coverFilename), { force: true }).catch(() => {});
        await processor.clearComicCache(id);
        return sendJson(res, 200, { ok: true, id });
      }

      return sendError(res, 404, 'Endpoint de administración no encontrado');
    }

    // --- LIBRARY API ---
    if (pathname === '/api/comics' && method === 'GET') {
      const q = url.searchParams.get('q') || '';
      const series = url.searchParams.get('series') || '';
      const comicType = url.searchParams.get('comicType') || '';
      const hero = url.searchParams.get('hero') || '';
      const storyArc = url.searchParams.get('storyArc') || '';
      const writer = url.searchParams.get('writer') || '';
      const publisher = url.searchParams.get('publisher') || '';
      const format = url.searchParams.get('format') || '';
      const tag = url.searchParams.get('tag') || '';
      const sort = url.searchParams.get('sort') || 'series';
      const comics = db.listComics({ q, series, comicType, hero, storyArc, writer, publisher, format, tag, sort });
      const facets = db.getFacets();
      return sendJson(res, 200, { comics, facets }, {}, req);
    }

    // Single comic metadata
    const comicMatch = pathname.match(/^\/api\/comics\/([a-f0-9-]{36})$/);
    if (comicMatch && method === 'GET') {
      const comic = db.getComic(comicMatch[1]);
      if (!comic) return sendError(res, 404, 'Cómic no encontrado');
      return sendJson(res, 200, { comic }, {}, req);
    }

    // Download original comic file
    const downloadMatch = pathname.match(/^\/api\/comics\/([a-f0-9-]{36})\/download$/);
    if (downloadMatch && (method === 'GET' || method === 'HEAD')) {
      const id = downloadMatch[1];
      const comic = db.getComicInternal(id);
      if (!comic) return sendError(res, 404, 'Cómic no encontrado');
      const filePath = path.join(FILES_DIR, comic.storedFilename);
      const ext = path.extname(comic.originalFilename).toLowerCase();
      const contentType = DOWNLOAD_MIME[ext] || 'application/octet-stream';
      const result = await serveFileStream(req, res, filePath, {
        contentType,
        downloadName: comic.originalFilename,
        cacheControl: 'private, max-age=3600',
      });
      if (method === 'GET' && result.started) {
        db.incrementDownload(id);
      }
      return;
    }

    // Serve extracted reader page (supports ?w=1200|1800|2400 & ?priority=low)
    const pageMatch = pathname.match(/^\/api\/comics\/([a-f0-9-]{36})\/pages\/(\d+)$/);
    if (pageMatch && (method === 'GET' || method === 'HEAD')) {
      const id = pageMatch[1];
      const pageIndex = Number(pageMatch[2]);
      const comic = db.getComicInternal(id);
      if (!comic) return sendError(res, 404, 'Cómic no encontrado');
      if (pageIndex < 0 || pageIndex >= comic.pageCount) {
        return sendError(res, 404, 'Página fuera de rango');
      }
      const filePath = path.join(FILES_DIR, comic.storedFilename);
      try {
        await fsp.access(filePath);
      } catch {
        return sendError(res, 404, 'Archivo no encontrado');
      }

      const maxWidth = normalizePageWidth(url.searchParams.get('w'));
      const priority = url.searchParams.get('priority') === 'low' ? 'low' : 'high';
      const page = await processor.getPageFile(comic, filePath, pageIndex, { maxWidth, priority });
      if (method === 'GET' && pageIndex === 0 && priority !== 'low') {
        db.incrementView(id);
      }
      const extraHeaders = {};
      if (page.width) extraHeaders['X-Page-Width'] = String(page.width);
      if (page.height) extraHeaders['X-Page-Height'] = String(page.height);
      await serveFileStream(req, res, page.filePath, {
        contentType: page.mime,
        cacheControl: 'public, max-age=31536000, immutable',
        extraHeaders,
      });
      return;
    }

    // --- OPEN CHUNKED UPLOADS (STRICT FORMAT + AUTOMATIC METADATA CATEGORIZATION) ---
    if (pathname === '/api/uploads/init' && method === 'POST') {
      if (!checkSameOrigin(req)) return sendError(res, 403, 'Origen no permitido');
      const ip = getClientIp(req);
      if (pendingUploads.size >= 40) {
        return sendError(res, 429, 'Hay demasiadas subidas activas en este momento. Intentá en unos segundos.');
      }

      const body = await readJsonBody(req);
      const originalFilename = sanitizeDownloadName(body.filename || '');
      const ext = path.extname(originalFilename).toLowerCase();
      const size = Number(body.size || 0);

      if (!originalFilename || !ALLOWED_EXTENSIONS.has(ext)) {
        return sendError(
          res,
          400,
          'Formato no permitido. Solo se aceptan archivos de cómic: .cbr, .cbz, .cb7, .cbt, .pdf y .epub.',
        );
      }
      if (!Number.isFinite(size) || size <= 0 || size > MAX_UPLOAD_BYTES) {
        return sendError(
          res,
          400,
          `Tamaño inválido. Máximo permitido: ${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MB.`,
        );
      }

      const uploadId = crypto.randomUUID();
      const tmpPath = path.join(TMP_DIR, `${uploadId}${ext}.part`);
      await fsp.writeFile(tmpPath, Buffer.alloc(0));

      pendingUploads.set(uploadId, {
        uploadId,
        ip,
        originalFilename,
        ext,
        expectedSize: size,
        receivedBytes: 0,
        tmpPath,
        hash: crypto.createHash('sha256'),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      return sendJson(res, 200, {
        uploadId,
        chunkSize: CHUNK_SIZE,
      });
    }

    const chunkMatch = pathname.match(/^\/api\/uploads\/([a-f0-9-]{36})\/chunk$/);
    if (chunkMatch && method === 'PUT') {
      if (!checkSameOrigin(req)) return sendError(res, 403, 'Origen no permitido');
      const uploadId = chunkMatch[1];
      const up = pendingUploads.get(uploadId);
      if (!up) return sendError(res, 404, 'Sesión de subida no encontrada o expirada');

      const offset = Number(url.searchParams.get('offset') || 0);
      if (!Number.isInteger(offset) || offset !== up.receivedBytes) {
        return sendError(res, 409, `Offset inesperado (esperado ${up.receivedBytes}, recibido ${offset})`);
      }

      const contentLen = Number(req.headers['content-length'] || 0);
      if (contentLen > MAX_CHUNK_BYTES) {
        return sendError(res, 413, 'Bloque demasiado grande');
      }

      let chunkBytes = 0;
      const writeStream = fs.createWriteStream(up.tmpPath, { flags: 'a' });
      try {
        await new Promise((resolve, reject) => {
          req.on('data', (buf) => {
            chunkBytes += buf.length;
            if (chunkBytes > MAX_CHUNK_BYTES || up.receivedBytes + chunkBytes > up.expectedSize) {
              req.destroy();
              writeStream.destroy();
              reject(Object.assign(new Error('El bloque excede el tamaño declarado'), { status: 413 }));
              return;
            }
            up.hash.update(buf);
            if (!writeStream.write(buf)) {
              req.pause();
              writeStream.once('drain', () => req.resume());
            }
          });
          req.on('end', () => writeStream.end(resolve));
          req.on('error', reject);
          writeStream.on('error', reject);
        });
      } catch (err) {
        return sendError(res, err.status || 400, err.message || 'Error al escribir bloque');
      }

      up.receivedBytes += chunkBytes;
      up.updatedAt = Date.now();
      return sendJson(res, 200, {
        ok: true,
        receivedBytes: up.receivedBytes,
        expectedSize: up.expectedSize,
      });
    }

    const completeMatch = pathname.match(/^\/api\/uploads\/([a-f0-9-]{36})\/complete$/);
    if (completeMatch && method === 'POST') {
      if (!checkSameOrigin(req)) return sendError(res, 403, 'Origen no permitido');
      const uploadId = completeMatch[1];
      const up = pendingUploads.get(uploadId);
      if (!up) return sendError(res, 404, 'Sesión de subida no encontrada');
      pendingUploads.delete(uploadId);

      const cleanupTmp = () => fsp.rm(up.tmpPath, { force: true }).catch(() => {});

      if (up.receivedBytes !== up.expectedSize) {
        await cleanupTmp();
        return sendError(res, 400, `Archivo incompleto (${up.receivedBytes} de ${up.expectedSize} bytes)`);
      }

      const sha256 = up.hash ? up.hash.digest('hex') : await computeFileSha256(up.tmpPath);
      const dup = db.findBySha256(sha256);
      if (dup) {
        await cleanupTmp();
        return sendError(res, 409, `Este cómic ya está en la biblioteca como "${dup.title}".`, {
          duplicate: dup,
        });
      }

      const id = crypto.randomUUID();
      const storedFilename = `${id}${up.ext}`;
      const coverFilename = `${id}.webp`;
      const finalFilePath = path.join(FILES_DIR, storedFilename);
      const coverPath = path.join(COVERS_DIR, coverFilename);

      try {
        const inspected = await processor.inspectComic(up.tmpPath, coverPath, {
          coverPage: 0,
          originalExt: up.ext,
          comicId: id,
        });

        await fsp.rename(up.tmpPath, finalFilePath);

        const parsedName = parseFilenameMetadata(up.originalFilename);
        const embedded = inspected.metadata || {};
        const now = new Date().toISOString();

        // Automatically categorize purely from embedded format metadata + filename fallback
        const title = String(embedded.title || parsedName.title || up.originalFilename).trim().slice(0, 240);
        const series = String(embedded.series || parsedName.series || '').trim().slice(0, 180);
        const issueNumber = String(embedded.issueNumber ?? parsedName.issueNumber ?? '').trim().slice(0, 32);
        const volume = String(embedded.volume ?? parsedName.volume ?? '').trim().slice(0, 32);
        const comicType = String(embedded.comicType || '').trim().slice(0, 80);
        const hero = String(embedded.hero || '').trim().slice(0, 140);
        const storyArc = String(embedded.storyArc || parsedName.storyArc || '').trim().slice(0, 180);
        const writer = String(embedded.writer || '').trim().slice(0, 180);
        const artist = String(embedded.artist || '').trim().slice(0, 180);
        const publisher = String(embedded.publisher || '').trim().slice(0, 140);
        const yearVal = embedded.year ?? parsedName.year ?? null;
        const year = yearVal ? Number(yearVal) || null : null;
        const language = String(embedded.language || '').trim().slice(0, 16);
        const summary = String(embedded.summary || '').trim().slice(0, 4000);
        const tags = parseTagsInput(embedded.tags ?? []);
        const readingDirection = embedded.readingDirection === 'rtl' ? 'rtl' : 'ltr';

        const comic = db.insertComic({
          id,
          title,
          series,
          issueNumber,
          volume,
          comicType,
          hero,
          storyArc,
          writer,
          artist,
          publisher,
          year,
          language,
          summary,
          tags,
          format: inspected.detectedFormat,
          readingDirection,
          originalFilename: up.originalFilename,
          storedFilename,
          fileSize: up.expectedSize,
          fileSha256: sha256,
          pageCount: inspected.pageCount,
          coverPage: inspected.coverPage || 0,
          coverFilename,
          coverWidth: inspected.coverWidth,
          coverHeight: inspected.coverHeight,
          dominantColor: inspected.dominantColor,
          createdAt: now,
          updatedAt: now,
        });

        return sendJson(res, 201, { comic });
      } catch (err) {
        await cleanupTmp();
        await fsp.rm(finalFilePath, { force: true }).catch(() => {});
        await fsp.rm(coverPath, { force: true }).catch(() => {});
        return sendError(res, 422, err.message || 'El archivo no es un cómic válido');
      }
    }

    const cancelMatch = pathname.match(/^\/api\/uploads\/([a-f0-9-]{36})$/);
    if (cancelMatch && method === 'DELETE') {
      if (!checkSameOrigin(req)) return sendError(res, 403, 'Origen no permitido');
      const up = pendingUploads.get(cancelMatch[1]);
      if (up) {
        pendingUploads.delete(cancelMatch[1]);
        await fsp.rm(up.tmpPath, { force: true }).catch(() => {});
      }
      return sendJson(res, 200, { ok: true });
    }

    // --- COVERS ---
    const coverMatch = pathname.match(/^\/covers\/([a-f0-9-]{36}\.(?:webp|jpg))$/);
    if (coverMatch && (method === 'GET' || method === 'HEAD')) {
      const coverPath = path.join(COVERS_DIR, coverMatch[1]);
      await serveFileStream(req, res, coverPath, {
        contentType: coverMatch[1].endsWith('.webp') ? 'image/webp' : 'image/jpeg',
        cacheControl: 'public, max-age=2592000',
      });
      return;
    }

    // --- STATIC FRONTEND ---
    if (method === 'GET' || method === 'HEAD') {
      let relPath = pathname === '/' ? '/index.html' : (pathname === '/admin' || pathname === '/admin/') ? '/admin.html' : pathname;
      try {
        relPath = decodeURIComponent(relPath);
      } catch {
        return sendError(res, 400, 'Ruta inválida');
      }
      const resolved = path.resolve(PUBLIC_DIR, `.${relPath}`);
      if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== PUBLIC_DIR) {
        return sendError(res, 403, 'Acceso denegado');
      }
      let target = resolved;
      try {
        const st = await fsp.stat(target);
        if (st.isDirectory()) target = path.join(target, 'index.html');
      } catch {
        if (!path.extname(relPath)) {
          target = path.join(PUBLIC_DIR, 'index.html');
        } else {
          return sendError(res, 404, 'Recurso no encontrado');
        }
      }
      const ext = path.extname(target).toLowerCase();
      const isSw = path.basename(target) === 'sw.js';
      if (isSw) {
        res.setHeader('Service-Worker-Allowed', '/');
      }
      const isMutableAsset = ['.html', '.js', '.mjs', '.css', '.webmanifest'].includes(ext) || isSw;
      await serveFileStream(req, res, target, {
        contentType: STATIC_MIME[ext] || 'application/octet-stream',
        cacheControl: isMutableAsset ? 'no-cache, must-revalidate' : 'public, max-age=86400',
        compress: COMPRESSIBLE_EXTS.has(ext),
      });
      return;
    }

    return sendError(res, 404, 'Endpoint no encontrado');
  } catch (err) {
    console.error('[comics] error:', err);
    if (!res.headersSent) {
      sendError(res, err.status || 500, err.message || 'Error interno del servidor');
    }
  }
}

const server = http.createServer(handleRequest);
server.requestTimeout = 300_000;
server.headersTimeout = 60_000;

server.listen(PORT, LISTEN_HOST, () => {
  console.log(`[comics] listening on http://${LISTEN_HOST}:${PORT} (data: ${DATA_DIR})`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    processor.shutdown();
    server.closeAllConnections?.();
    server.close(() => {
      db.close();
      process.exit(0);
    });
  });
}
