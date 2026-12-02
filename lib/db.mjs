import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export function createDatabase(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -16000;
    PRAGMA mmap_size = 67108864;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS comics (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      series TEXT NOT NULL DEFAULT '',
      issue_number TEXT NOT NULL DEFAULT '',
      volume TEXT NOT NULL DEFAULT '',
      comic_type TEXT NOT NULL DEFAULT '',
      hero TEXT NOT NULL DEFAULT '',
      story_arc TEXT NOT NULL DEFAULT '',
      writer TEXT NOT NULL DEFAULT '',
      artist TEXT NOT NULL DEFAULT '',
      publisher TEXT NOT NULL DEFAULT '',
      year INTEGER,
      language TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      tags TEXT NOT NULL DEFAULT '[]',
      format TEXT NOT NULL,
      reading_direction TEXT NOT NULL DEFAULT 'ltr',
      original_filename TEXT NOT NULL,
      stored_filename TEXT NOT NULL UNIQUE,
      file_size INTEGER NOT NULL,
      file_sha256 TEXT NOT NULL,
      page_count INTEGER NOT NULL DEFAULT 0,
      cover_page INTEGER NOT NULL DEFAULT 0,
      cover_filename TEXT NOT NULL,
      cover_width INTEGER NOT NULL DEFAULT 0,
      cover_height INTEGER NOT NULL DEFAULT 0,
      dominant_color TEXT NOT NULL DEFAULT '#e63b2e',
      download_count INTEGER NOT NULL DEFAULT 0,
      view_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_comics_series ON comics(series);
    CREATE INDEX IF NOT EXISTS idx_comics_format ON comics(format);
    CREATE INDEX IF NOT EXISTS idx_comics_created ON comics(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_comics_sha256 ON comics(file_sha256);

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      ip TEXT NOT NULL DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

    CREATE TABLE IF NOT EXISTS login_attempts (
      ip TEXT PRIMARY KEY,
      count INTEGER NOT NULL DEFAULT 0,
      reset_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  // Idempotent additive migrations for existing DBs
  const existingCols = new Set(db.prepare('PRAGMA table_info(comics)').all().map((c) => c.name));
  for (const [col, def] of [
    ['comic_type', "TEXT NOT NULL DEFAULT ''"],
    ['hero', "TEXT NOT NULL DEFAULT ''"],
    ['story_arc', "TEXT NOT NULL DEFAULT ''"],
  ]) {
    if (!existingCols.has(col)) {
      db.exec(`ALTER TABLE comics ADD COLUMN ${col} ${def}`);
    }
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_comics_type ON comics(comic_type);
    CREATE INDEX IF NOT EXISTS idx_comics_hero ON comics(hero);
    CREATE INDEX IF NOT EXISTS idx_comics_arc ON comics(story_arc);
  `);

  function hydrateComic(row) {
    if (!row) return null;
    let tags = [];
    try {
      const parsed = JSON.parse(row.tags || '[]');
      if (Array.isArray(parsed)) tags = parsed;
    } catch {
      tags = [];
    }
    return {
      id: row.id,
      title: row.title,
      series: row.series,
      issueNumber: row.issue_number,
      volume: row.volume,
      comicType: row.comic_type || '',
      hero: row.hero || '',
      storyArc: row.story_arc || '',
      writer: row.writer,
      artist: row.artist,
      publisher: row.publisher,
      year: row.year ?? null,
      language: row.language,
      summary: row.summary,
      tags,
      format: row.format,
      readingDirection: row.reading_direction || 'ltr',
      originalFilename: row.original_filename,
      storedFilename: row.stored_filename,
      fileSize: row.file_size,
      fileSha256: row.file_sha256,
      pageCount: row.page_count,
      coverPage: row.cover_page,
      coverFilename: row.cover_filename,
      coverUrl: `/covers/${encodeURIComponent(row.cover_filename)}?v=${encodeURIComponent(row.updated_at)}`,
      coverWidth: row.cover_width,
      coverHeight: row.cover_height,
      dominantColor: row.dominant_color || '#e63b2e',
      downloadCount: row.download_count,
      viewCount: row.view_count,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function toPublicComic(comic) {
    if (!comic) return null;
    const { storedFilename: _s, fileSha256: _h, coverFilename: _c, ...pub } = comic;
    return pub;
  }

  const SORT_CLAUSES = {
    newest: 'created_at DESC, title COLLATE NOCASE ASC',
    oldest: 'created_at ASC, title COLLATE NOCASE ASC',
    title: 'title COLLATE NOCASE ASC',
    series:
      "CASE WHEN series = '' THEN 1 ELSE 0 END, series COLLATE NOCASE ASC, CASE WHEN story_arc = '' THEN 1 ELSE 0 END, story_arc COLLATE NOCASE ASC, CAST(volume AS REAL) ASC, CAST(issue_number AS REAL) ASC, issue_number COLLATE NOCASE ASC, title COLLATE NOCASE ASC",
    year: 'CASE WHEN year IS NULL THEN 1 ELSE 0 END, year DESC, title COLLATE NOCASE ASC',
    popular: 'download_count DESC, view_count DESC, created_at DESC',
    size: 'file_size DESC',
  };

  const stmtGetById = db.prepare('SELECT * FROM comics WHERE id = ?');
  const stmtFindBySha = db.prepare('SELECT * FROM comics WHERE file_sha256 = ?');
  const stmtIncDownload = db.prepare('UPDATE comics SET download_count = download_count + 1 WHERE id = ?');
  const stmtIncView = db.prepare('UPDATE comics SET view_count = view_count + 1 WHERE id = ?');
  const stmtStats = db.prepare(`
    SELECT
      COUNT(*) AS totalComics,
      COALESCE(SUM(page_count), 0) AS totalPages,
      COALESCE(SUM(file_size), 0) AS totalBytes,
      COALESCE(SUM(download_count), 0) AS totalDownloads
    FROM comics
  `);
  const stmtFormats = db.prepare(`
    SELECT format AS name, COUNT(*) AS count
    FROM comics
    GROUP BY format
    ORDER BY count DESC, format ASC
  `);
  const stmtTags = db.prepare(`SELECT tags FROM comics WHERE tags != '[]'`);

  const facetStmts = {
    series: db.prepare(`SELECT series AS name, COUNT(*) AS count FROM comics WHERE series != '' GROUP BY series ORDER BY count DESC, series COLLATE NOCASE ASC`),
    comic_type: db.prepare(`SELECT comic_type AS name, COUNT(*) AS count FROM comics WHERE comic_type != '' GROUP BY comic_type ORDER BY count DESC, comic_type COLLATE NOCASE ASC`),
    hero: db.prepare(`SELECT hero AS name, COUNT(*) AS count FROM comics WHERE hero != '' GROUP BY hero ORDER BY count DESC, hero COLLATE NOCASE ASC`),
    story_arc: db.prepare(`SELECT story_arc AS name, COUNT(*) AS count FROM comics WHERE story_arc != '' GROUP BY story_arc ORDER BY count DESC, story_arc COLLATE NOCASE ASC`),
    writer: db.prepare(`SELECT writer AS name, COUNT(*) AS count FROM comics WHERE writer != '' GROUP BY writer ORDER BY count DESC, writer COLLATE NOCASE ASC`),
    publisher: db.prepare(`SELECT publisher AS name, COUNT(*) AS count FROM comics WHERE publisher != '' GROUP BY publisher ORDER BY count DESC, publisher COLLATE NOCASE ASC`),
  };

  let cachedFacets = null;
  function invalidateFacets() {
    cachedFacets = null;
  }

  function facetQuery(col) {
    return facetStmts[col].all();
  }

  return {
    close() {
      db.close();
    },

    listComics({ q = '', series = '', comicType = '', hero = '', storyArc = '', writer = '', publisher = '', format = '', tag = '', sort = 'newest' } = {}) {
      const where = [];
      const params = [];

      if (q.trim()) {
        const like = `%${q.trim().toLowerCase()}%`;
        where.push(`(
          LOWER(title) LIKE ? OR
          LOWER(series) LIKE ? OR
          LOWER(comic_type) LIKE ? OR
          LOWER(hero) LIKE ? OR
          LOWER(story_arc) LIKE ? OR
          LOWER(writer) LIKE ? OR
          LOWER(artist) LIKE ? OR
          LOWER(publisher) LIKE ? OR
          LOWER(summary) LIKE ? OR
          LOWER(tags) LIKE ? OR
          LOWER(original_filename) LIKE ?
        )`);
        for (let i = 0; i < 11; i++) params.push(like);
      }
      if (series.trim()) {
        where.push('LOWER(series) = LOWER(?)');
        params.push(series.trim());
      }
      if (comicType.trim()) {
        where.push('LOWER(comic_type) = LOWER(?)');
        params.push(comicType.trim());
      }
      if (hero.trim()) {
        where.push('LOWER(hero) = LOWER(?)');
        params.push(hero.trim());
      }
      if (storyArc.trim()) {
        where.push('LOWER(story_arc) = LOWER(?)');
        params.push(storyArc.trim());
      }
      if (writer.trim()) {
        where.push('(LOWER(writer) = LOWER(?) OR LOWER(artist) = LOWER(?))');
        params.push(writer.trim(), writer.trim());
      }
      if (publisher.trim()) {
        where.push('LOWER(publisher) = LOWER(?)');
        params.push(publisher.trim());
      }
      if (format.trim()) {
        where.push('UPPER(format) = UPPER(?)');
        params.push(format.trim());
      }
      if (tag.trim()) {
        where.push('LOWER(tags) LIKE ?');
        params.push(`%"${tag.trim().toLowerCase()}"%`);
      }

      const orderBy = SORT_CLAUSES[sort] || SORT_CLAUSES.newest;
      const sql = `SELECT * FROM comics ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${orderBy}`;
      const rows = db.prepare(sql).all(...params);
      return rows.map((r) => toPublicComic(hydrateComic(r)));
    },

    getFacets() {
      if (cachedFacets) return cachedFacets;
      const statsRow = stmtStats.get();
      const formatRows = stmtFormats.all();
      const tagRows = stmtTags.all();
      const tagMap = new Map();
      for (const r of tagRows) {
        try {
          for (const t of JSON.parse(r.tags || '[]')) {
            const clean = String(t).trim();
            if (!clean) continue;
            tagMap.set(clean, (tagMap.get(clean) || 0) + 1);
          }
        } catch {
          // ignore
        }
      }
      const tags = [...tagMap.entries()]
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

      cachedFacets = {
        stats: {
          totalComics: Number(statsRow.totalComics || 0),
          totalPages: Number(statsRow.totalPages || 0),
          totalBytes: Number(statsRow.totalBytes || 0),
          totalDownloads: Number(statsRow.totalDownloads || 0),
        },
        series: facetQuery('series'),
        comicTypes: facetQuery('comic_type'),
        heroes: facetQuery('hero'),
        storyArcs: facetQuery('story_arc'),
        writers: facetQuery('writer'),
        publishers: facetQuery('publisher'),
        formats: formatRows,
        tags,
      };
      return cachedFacets;
    },

    getComicInternal(id) {
      const row = stmtGetById.get(id);
      return hydrateComic(row);
    },

    getComic(id) {
      return toPublicComic(this.getComicInternal(id));
    },

    findBySha256(sha) {
      const row = stmtFindBySha.get(sha);
      return toPublicComic(hydrateComic(row));
    },

    insertComic(comic) {
      const stmt = db.prepare(`
        INSERT INTO comics (
          id, title, series, issue_number, volume, comic_type, hero, story_arc,
          writer, artist, publisher, year,
          language, summary, tags, format, reading_direction,
          original_filename, stored_filename, file_size, file_sha256,
          page_count, cover_page, cover_filename, cover_width, cover_height,
          dominant_color, download_count, view_count, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, 0, 0, ?, ?
        )
      `);
      stmt.run(
        comic.id,
        comic.title,
        comic.series || '',
        comic.issueNumber || '',
        comic.volume || '',
        comic.comicType || '',
        comic.hero || '',
        comic.storyArc || '',
        comic.writer || '',
        comic.artist || '',
        comic.publisher || '',
        comic.year ?? null,
        comic.language || '',
        comic.summary || '',
        JSON.stringify(comic.tags || []),
        comic.format,
        comic.readingDirection === 'rtl' ? 'rtl' : 'ltr',
        comic.originalFilename,
        comic.storedFilename,
        comic.fileSize,
        comic.fileSha256,
        comic.pageCount,
        comic.coverPage || 0,
        comic.coverFilename,
        comic.coverWidth || 0,
        comic.coverHeight || 0,
        comic.dominantColor || '#e63b2e',
        comic.createdAt,
        comic.updatedAt,
      );
      invalidateFacets();
      return this.getComic(comic.id);
    },

    updateComic(id, patch) {
      const existing = this.getComicInternal(id);
      if (!existing) return null;
      const now = new Date().toISOString();
      const merged = {
        title: patch.title !== undefined ? String(patch.title).trim().slice(0, 240) : existing.title,
        series: patch.series !== undefined ? String(patch.series).trim().slice(0, 180) : existing.series,
        issueNumber: patch.issueNumber !== undefined ? String(patch.issueNumber).trim().slice(0, 32) : existing.issueNumber,
        volume: patch.volume !== undefined ? String(patch.volume).trim().slice(0, 32) : existing.volume,
        comicType: patch.comicType !== undefined ? String(patch.comicType).trim().slice(0, 80) : existing.comicType,
        hero: patch.hero !== undefined ? String(patch.hero).trim().slice(0, 140) : existing.hero,
        storyArc: patch.storyArc !== undefined ? String(patch.storyArc).trim().slice(0, 180) : existing.storyArc,
        writer: patch.writer !== undefined ? String(patch.writer).trim().slice(0, 180) : existing.writer,
        artist: patch.artist !== undefined ? String(patch.artist).trim().slice(0, 180) : existing.artist,
        publisher: patch.publisher !== undefined ? String(patch.publisher).trim().slice(0, 140) : existing.publisher,
        year: patch.year !== undefined ? (patch.year === '' || patch.year === null ? null : Number(patch.year) || null) : existing.year,
        language: patch.language !== undefined ? String(patch.language).trim().slice(0, 16) : existing.language,
        summary: patch.summary !== undefined ? String(patch.summary).trim().slice(0, 4000) : existing.summary,
        tags: patch.tags !== undefined ? patch.tags : existing.tags,
        readingDirection: patch.readingDirection === 'rtl' ? 'rtl' : (patch.readingDirection === 'ltr' ? 'ltr' : existing.readingDirection),
        coverPage: patch.coverPage !== undefined ? Number(patch.coverPage) : existing.coverPage,
        coverWidth: patch.coverWidth !== undefined ? Number(patch.coverWidth) : existing.coverWidth,
        coverHeight: patch.coverHeight !== undefined ? Number(patch.coverHeight) : existing.coverHeight,
        dominantColor: patch.dominantColor !== undefined ? String(patch.dominantColor) : existing.dominantColor,
      };
      if (!merged.title) merged.title = existing.title;

      db.prepare(`
        UPDATE comics SET
          title = ?, series = ?, issue_number = ?, volume = ?,
          comic_type = ?, hero = ?, story_arc = ?,
          writer = ?, artist = ?, publisher = ?, year = ?,
          language = ?, summary = ?, tags = ?, reading_direction = ?,
          cover_page = ?, cover_width = ?, cover_height = ?, dominant_color = ?,
          updated_at = ?
        WHERE id = ?
      `).run(
        merged.title,
        merged.series,
        merged.issueNumber,
        merged.volume,
        merged.comicType,
        merged.hero,
        merged.storyArc,
        merged.writer,
        merged.artist,
        merged.publisher,
        merged.year,
        merged.language,
        merged.summary,
        JSON.stringify(merged.tags),
        merged.readingDirection,
        merged.coverPage,
        merged.coverWidth,
        merged.coverHeight,
        merged.dominantColor,
        now,
        id,
      );
      invalidateFacets();
      return this.getComic(id);
    },

    deleteComic(id) {
      const existing = this.getComicInternal(id);
      if (!existing) return null;
      db.prepare('DELETE FROM comics WHERE id = ?').run(id);
      invalidateFacets();
      return existing;
    },

    incrementDownload(id) {
      stmtIncDownload.run(id);
      invalidateFacets();
    },

    incrementView(id) {
      stmtIncView.run(id);
    },

    createSession(tokenHash, username, ttlMs, ip) {
      const now = Date.now();
      db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
      db.prepare('INSERT INTO sessions (token_hash, username, created_at, expires_at, ip) VALUES (?, ?, ?, ?, ?)')
        .run(tokenHash, username, now, now + ttlMs, ip || '');
    },

    getSession(tokenHash) {
      const now = Date.now();
      const row = db.prepare('SELECT * FROM sessions WHERE token_hash = ? AND expires_at > ?').get(tokenHash, now);
      return row || null;
    },

    deleteSession(tokenHash) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    },

    checkRateLimit(ip, maxAttempts = 10, windowMs = 15 * 60 * 1000) {
      const now = Date.now();
      const row = db.prepare('SELECT * FROM login_attempts WHERE ip = ?').get(ip);
      if (!row || row.reset_at < now) {
        return { allowed: true, remaining: maxAttempts, retryAfterSec: 0 };
      }
      if (row.count >= maxAttempts) {
        return { allowed: false, remaining: 0, retryAfterSec: Math.ceil((row.reset_at - now) / 1000) };
      }
      return { allowed: true, remaining: maxAttempts - row.count, retryAfterSec: 0 };
    },

    recordFailedLogin(ip, windowMs = 15 * 60 * 1000) {
      const now = Date.now();
      const row = db.prepare('SELECT * FROM login_attempts WHERE ip = ?').get(ip);
      if (!row || row.reset_at < now) {
        db.prepare('INSERT OR REPLACE INTO login_attempts (ip, count, reset_at) VALUES (?, 1, ?)')
          .run(ip, now + windowMs);
      } else {
        db.prepare('UPDATE login_attempts SET count = count + 1 WHERE ip = ?').run(ip);
      }
    },

    clearLoginAttempts(ip) {
      db.prepare('DELETE FROM login_attempts WHERE ip = ?').run(ip);
    },

    getSetting(key, fallback = '') {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
      return row ? row.value : fallback;
    },

    setSetting(key, value) {
      const now = new Date().toISOString();
      db.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(
        key,
        String(value ?? ''),
        now,
      );
    },

    deleteSetting(key) {
      db.prepare('DELETE FROM settings WHERE key = ?').run(key);
    },
  };
}
