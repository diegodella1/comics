package com.diegodella.comics

import android.content.Context
import android.util.LruCache
import java.io.BufferedInputStream
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.security.MessageDigest
import java.util.concurrent.Executors

data class StoredStream(
    val stream: InputStream,
    val mimeType: String,
)

data class StoredCover(
    val bytes: ByteArray,
    val mimeType: String,
)

data class StorageSummary(
    val offlineComicCount: Int,
    val offlineBytes: Long,
    val tempCacheBytes: Long,
)

class OfflineStore(private val context: Context) {
    private val rootDir = File(context.filesDir, "offline_store").apply { mkdirs() }
    private val tempCacheDir = File(context.cacheDir, "comics_temp_cache").apply { mkdirs() }

    // Async single-threaded disk writer so WebView never blocks on flash renameTo() for covers/shell
    private val diskWriter = Executors.newSingleThreadExecutor { r ->
        Thread(r, "ComicsDiskWriter").apply { isDaemon = true }
    }

    // 16 MB in-memory cover LRU for <0.2ms hits during Library scroll & 120fps CoverFlow
    private val coverMemoryCache = object : LruCache<String, StoredCover>(16 * 1024 * 1024) {
        override fun sizeOf(key: String, value: StoredCover): Int = value.bytes.size.coerceAtLeast(1)
    }

    private fun sha256Short(value: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
        return digest.take(12).joinToString("") { "%02x".format(it) }
    }

    private fun sanitizeId(id: String): String =
        id.replace(Regex("[^a-zA-Z0-9._-]"), "_").take(96).ifEmpty { sha256Short(id) }

    private fun serverDir(origin: String): File =
        File(rootDir, sha256Short(origin.lowercase().trimEnd('/'))).apply { mkdirs() }

    private fun comicPagesDir(origin: String, comicId: String): File =
        File(File(serverDir(origin), "pages"), sanitizeId(comicId))

    private fun coversDir(origin: String): File =
        File(serverDir(origin), "covers").apply { mkdirs() }

    private fun shellDir(origin: String): File =
        File(serverDir(origin), "shell").apply { mkdirs() }

    private fun writeAtomic(target: File, data: ByteArray) {
        target.parentFile?.mkdirs()
        val tmp = File(target.parentFile, "${target.name}.tmp")
        tmp.writeBytes(data)
        if (!tmp.renameTo(target)) {
            target.writeBytes(data)
            tmp.delete()
        }
    }

    private fun extForMime(mimeType: String): String = when (mimeType.substringBefore(';').trim().lowercase()) {
        "image/webp" -> "webp"
        "image/png" -> "png"
        "image/gif" -> "gif"
        "image/avif" -> "avif"
        "image/jpeg", "image/jpg" -> "jpg"
        "text/html" -> "html"
        "application/javascript", "text/javascript" -> "js"
        "text/css" -> "css"
        "application/json" -> "json"
        "application/manifest+json" -> "webmanifest"
        "image/svg+xml" -> "svg"
        else -> "bin"
    }

    private fun mimeForExt(ext: String): String = when (ext.lowercase()) {
        "jpg", "jpeg" -> "image/jpeg"
        "webp" -> "image/webp"
        "png" -> "image/png"
        "gif" -> "image/gif"
        "avif" -> "image/avif"
        "html" -> "text/html"
        "js" -> "application/javascript"
        "css" -> "text/css"
        "json" -> "application/json"
        "webmanifest" -> "application/manifest+json"
        "svg" -> "image/svg+xml"
        else -> "image/jpeg"
    }

    // ---- OFFLINE COMIC PAGES (1-file format with legacy .bin+.mime read compatibility) ----

    fun saveOfflinePage(origin: String, comicId: String, pageIndex: Int, bytes: ByteArray, mimeType: String) {
        val dir = comicPagesDir(origin, comicId).apply { mkdirs() }
        val ext = extForMime(mimeType)
        writeAtomic(File(dir, "$pageIndex.$ext"), bytes)
    }

    fun getOfflinePageStream(origin: String, comicId: String, pageIndex: Int): StoredStream? {
        val dir = comicPagesDir(origin, comicId)
        if (!dir.isDirectory) return null

        // New single-file format (0.jpg / 0.webp / 0.png / 0.avif)
        for (ext in IMAGE_EXTS) {
            val f = File(dir, "$pageIndex.$ext")
            if (f.isFile) {
                return StoredStream(BufferedInputStream(FileInputStream(f), 32 * 1024), mimeForExt(ext))
            }
        }

        // Legacy v1.0–v1.2 fallback (0.bin + 0.mime)
        val legacyBin = File(dir, "$pageIndex.bin")
        if (legacyBin.isFile) {
            val mimeFile = File(dir, "$pageIndex.mime")
            val mime = if (mimeFile.isFile) {
                mimeFile.readText(Charsets.UTF_8).trim().ifEmpty { "image/jpeg" }
            } else {
                "image/jpeg"
            }
            return StoredStream(BufferedInputStream(FileInputStream(legacyBin), 32 * 1024), mime)
        }
        return null
    }

    fun hasOfflinePage(origin: String, comicId: String, pageIndex: Int): Boolean {
        val dir = comicPagesDir(origin, comicId)
        if (!dir.isDirectory) return false
        for (ext in IMAGE_EXTS) {
            if (File(dir, "$pageIndex.$ext").isFile) return true
        }
        return File(dir, "$pageIndex.bin").isFile
    }

    fun deleteOfflineComic(origin: String, comicId: String) {
        val dir = comicPagesDir(origin, comicId)
        if (dir.exists()) {
            dir.deleteRecursively()
        }
    }

    // ---- COVERS (16 MB RAM LRU + async single-file disk persistence) ----

    private fun coverMemKey(origin: String, path: String): String = "${origin.lowercase()}|$path"

    fun saveOfflineCoverAsync(origin: String, path: String, bytes: ByteArray, mimeType: String) {
        coverMemoryCache.put(coverMemKey(origin, path), StoredCover(bytes, mimeType))
        diskWriter.execute {
            runCatching {
                val key = sha256Short(path)
                val ext = extForMime(mimeType)
                writeAtomic(File(coversDir(origin), "$key.$ext"), bytes)
            }
        }
    }

    fun getOfflineCoverStream(origin: String, path: String): StoredStream? {
        val mem = coverMemoryCache.get(coverMemKey(origin, path))
        if (mem != null) {
            return StoredStream(ByteArrayInputStream(mem.bytes), mem.mimeType)
        }

        val key = sha256Short(path)
        val dir = coversDir(origin)
        for (ext in IMAGE_EXTS) {
            val f = File(dir, "$key.$ext")
            if (f.isFile) {
                val mime = mimeForExt(ext)
                return try {
                    val bytes = f.readBytes()
                    if (bytes.size <= 1_500_000) {
                        coverMemoryCache.put(coverMemKey(origin, path), StoredCover(bytes, mime))
                    }
                    StoredStream(ByteArrayInputStream(bytes), mime)
                } catch (_: Exception) {
                    null
                }
            }
        }

        // Legacy v1.0–v1.2 fallback
        val legacyBin = File(dir, "$key.bin")
        if (legacyBin.isFile) {
            val mimeFile = File(dir, "$key.mime")
            val mime = if (mimeFile.isFile) {
                mimeFile.readText(Charsets.UTF_8).trim().ifEmpty { "image/jpeg" }
            } else {
                "image/jpeg"
            }
            return try {
                val bytes = legacyBin.readBytes()
                if (bytes.size <= 1_500_000) {
                    coverMemoryCache.put(coverMemKey(origin, path), StoredCover(bytes, mime))
                }
                StoredStream(ByteArrayInputStream(bytes), mime)
            } catch (_: Exception) {
                null
            }
        }
        return null
    }

    // ---- APP SHELL (live-cached asynchronously + bundled assets/web/ fallback) ----

    fun saveShellAssetAsync(origin: String, path: String, bytes: ByteArray, mimeType: String) {
        diskWriter.execute {
            runCatching {
                val normalized = normalizeShellPath(path)
                val key = sha256Short(normalized)
                val dir = shellDir(origin)
                writeAtomic(File(dir, "$key.bin"), bytes)
                writeAtomic(File(dir, "$key.mime"), mimeType.toByteArray(Charsets.UTF_8))
            }
        }
    }

    fun getShellAssetStream(origin: String, path: String): StoredStream? {
        val normalized = normalizeShellPath(path)
        val key = sha256Short(normalized)
        val dir = shellDir(origin)
        val bin = File(dir, "$key.bin")
        if (bin.isFile) {
            val mimeFile = File(dir, "$key.mime")
            val mime = if (mimeFile.isFile) mimeFile.readText(Charsets.UTF_8).trim() else guessMimeType(normalized)
            return StoredStream(
                BufferedInputStream(FileInputStream(bin), 16 * 1024),
                mime.ifEmpty { guessMimeType(normalized) },
            )
        }

        // Fall back to bundled copy of public/ in assets/web/
        val assetPath = "web/${normalized.trimStart('/')}"
        return try {
            val stream = context.assets.open(assetPath)
            StoredStream(stream, guessMimeType(normalized))
        } catch (_: Exception) {
            null
        }
    }

    // ---- QUERIES (always call from Dispatchers.IO) ----

    fun hasOfflineComics(origin: String): Boolean {
        if (origin.isBlank()) return false
        val pagesRoot = File(serverDir(origin), "pages")
        val dirs = pagesRoot.listFiles { f -> f.isDirectory } ?: return false
        return dirs.any { dir ->
            dir.listFiles()?.any { f ->
                f.isFile && !f.name.endsWith(".tmp") && !f.name.endsWith(".mime")
            } == true
        }
    }

    fun getStorageSummary(origin: String): StorageSummary {
        if (origin.isBlank()) {
            return StorageSummary(0, 0L, folderSize(tempCacheDir) + folderSize(File(context.cacheDir, "WebView")))
        }
        val srvDir = serverDir(origin)
        val pagesRoot = File(srvDir, "pages")
        val comicDirs = pagesRoot.listFiles { f -> f.isDirectory } ?: emptyArray()
        var comicCount = 0
        var offlineBytes = 0L
        for (dir in comicDirs) {
            val size = folderSize(dir)
            if (size > 0L) {
                comicCount++
                offlineBytes += size
            }
        }
        offlineBytes += folderSize(File(srvDir, "covers"))
        val tempBytes = folderSize(tempCacheDir) + folderSize(File(context.cacheDir, "WebView"))
        return StorageSummary(
            offlineComicCount = comicCount,
            offlineBytes = offlineBytes,
            tempCacheBytes = tempBytes,
        )
    }

    fun clearTempCache() {
        coverMemoryCache.evictAll()
        tempCacheDir.listFiles()?.forEach { it.deleteRecursively() }
    }

    private fun folderSize(file: File): Long {
        if (!file.exists()) return 0L
        if (file.isFile) return file.length()
        var total = 0L
        file.listFiles()?.forEach { child -> total += folderSize(child) }
        return total
    }

    companion object {
        private val IMAGE_EXTS = arrayOf("jpg", "webp", "png", "avif", "gif")

        fun normalizeShellPath(path: String): String {
            val clean = path.substringBefore('?').ifEmpty { "/" }
            return if (clean == "/") "/index.html" else clean
        }

        fun guessMimeType(path: String): String {
            val clean = path.substringBefore('?').lowercase()
            return when {
                clean.endsWith(".html") || clean == "/" -> "text/html"
                clean.endsWith(".js") || clean.endsWith(".mjs") -> "application/javascript"
                clean.endsWith(".css") -> "text/css"
                clean.endsWith(".json") -> "application/json"
                clean.endsWith(".webmanifest") -> "application/manifest+json"
                clean.endsWith(".svg") -> "image/svg+xml"
                clean.endsWith(".png") -> "image/png"
                clean.endsWith(".jpg") || clean.endsWith(".jpeg") -> "image/jpeg"
                clean.endsWith(".webp") -> "image/webp"
                clean.endsWith(".woff2") -> "font/woff2"
                else -> "application/octet-stream"
            }
        }

        fun formatBytes(bytes: Long): String {
            if (bytes <= 0L) return "0 B"
            val units = arrayOf("B", "KB", "MB", "GB")
            var value = bytes.toDouble()
            var idx = 0
            while (value >= 1024.0 && idx < units.lastIndex) {
                value /= 1024.0
                idx++
            }
            return if (idx == 0) "${value.toLong()} B" else "%.1f %s".format(value, units[idx])
        }
    }
}
