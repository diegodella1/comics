package com.diegodella.comics

import android.content.Context
import java.io.File
import java.security.MessageDigest

data class StoredFile(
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

    fun saveOfflinePage(origin: String, comicId: String, pageIndex: Int, bytes: ByteArray, mimeType: String) {
        val dir = comicPagesDir(origin, comicId).apply { mkdirs() }
        writeAtomic(File(dir, "$pageIndex.bin"), bytes)
        writeAtomic(File(dir, "$pageIndex.mime"), mimeType.toByteArray(Charsets.UTF_8))
    }

    fun getOfflinePage(origin: String, comicId: String, pageIndex: Int): StoredFile? {
        val dir = comicPagesDir(origin, comicId)
        val bin = File(dir, "$pageIndex.bin")
        if (!bin.isFile) return null
        val mimeFile = File(dir, "$pageIndex.mime")
        val mime = if (mimeFile.isFile) mimeFile.readText(Charsets.UTF_8).trim().ifEmpty { "image/jpeg" } else "image/jpeg"
        return StoredFile(bin.readBytes(), mime)
    }

    fun hasOfflinePage(origin: String, comicId: String, pageIndex: Int): Boolean =
        File(comicPagesDir(origin, comicId), "$pageIndex.bin").isFile

    fun deleteOfflineComic(origin: String, comicId: String) {
        val dir = comicPagesDir(origin, comicId)
        if (dir.exists()) {
            dir.deleteRecursively()
        }
    }

    fun saveOfflineCover(origin: String, path: String, bytes: ByteArray, mimeType: String) {
        val key = sha256Short(path)
        val dir = coversDir(origin)
        writeAtomic(File(dir, "$key.bin"), bytes)
        writeAtomic(File(dir, "$key.mime"), mimeType.toByteArray(Charsets.UTF_8))
    }

    fun getOfflineCover(origin: String, path: String): StoredFile? {
        val key = sha256Short(path)
        val dir = coversDir(origin)
        val bin = File(dir, "$key.bin")
        if (!bin.isFile) return null
        val mimeFile = File(dir, "$key.mime")
        val mime = if (mimeFile.isFile) mimeFile.readText(Charsets.UTF_8).trim().ifEmpty { "image/jpeg" } else "image/jpeg"
        return StoredFile(bin.readBytes(), mime)
    }

    fun saveShellAsset(origin: String, path: String, bytes: ByteArray, mimeType: String) {
        val key = sha256Short(normalizeShellPath(path))
        val dir = shellDir(origin)
        writeAtomic(File(dir, "$key.bin"), bytes)
        writeAtomic(File(dir, "$key.mime"), mimeType.toByteArray(Charsets.UTF_8))
    }

    fun getShellAsset(origin: String, path: String): StoredFile? {
        val normalized = normalizeShellPath(path)
        val key = sha256Short(normalized)
        val dir = shellDir(origin)
        val bin = File(dir, "$key.bin")
        if (bin.isFile) {
            val mimeFile = File(dir, "$key.mime")
            val mime = if (mimeFile.isFile) mimeFile.readText(Charsets.UTF_8).trim() else guessMimeType(normalized)
            return StoredFile(bin.readBytes(), mime.ifEmpty { guessMimeType(normalized) })
        }

        // Fall back to bundled copy of public/ in assets/web/
        val assetPath = "web/${normalized.trimStart('/')}"
        return try {
            val bytes = context.assets.open(assetPath).use { it.readBytes() }
            StoredFile(bytes, guessMimeType(normalized))
        } catch (_: Exception) {
            null
        }
    }

    fun hasOfflineComics(origin: String): Boolean {
        val pagesRoot = File(serverDir(origin), "pages")
        val dirs = pagesRoot.listFiles { f -> f.isDirectory } ?: return false
        return dirs.any { dir -> dir.listFiles()?.any { it.name.endsWith(".bin") } == true }
    }

    fun listSavedPageKeys(origin: String, comicId: String): List<Int> {
        val dir = comicPagesDir(origin, comicId)
        if (!dir.isDirectory) return emptyList()
        return dir.listFiles()
            ?.filter { it.isFile && it.name.endsWith(".bin") }
            ?.mapNotNull { it.name.removeSuffix(".bin").toIntOrNull() }
            ?.sorted()
            ?: emptyList()
    }

    fun getStorageSummary(origin: String): StorageSummary {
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
