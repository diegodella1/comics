package com.diegodella.comics

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.CookieManager
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.BufferedInputStream
import java.util.concurrent.TimeUnit
import kotlin.math.min

class NativeComicUploader(
    private val context: Context,
    private val notifications: OfflineNotificationHelper,
) {
    private val client = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .writeTimeout(90, TimeUnit.SECONDS)
        .readTimeout(90, TimeUnit.SECONDS)
        .build()

    data class UploadResult(
        val success: Boolean,
        val fileName: String,
        val message: String,
    )

    private fun resolveFileMeta(uri: Uri): Pair<String, Long> {
        var name = "comic.cbz"
        var size = -1L
        context.contentResolver.query(uri, null, null, null, null)?.use { cursor ->
            val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
            if (cursor.moveToFirst()) {
                if (nameIdx >= 0) name = cursor.getString(nameIdx)?.trim().orEmpty().ifEmpty { name }
                if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) size = cursor.getLong(sizeIdx)
            }
        }
        if (size <= 0L) {
            context.contentResolver.openAssetFileDescriptor(uri, "r")?.use { afd ->
                if (afd.length > 0L) size = afd.length
            }
        }
        return name to size
    }

    fun uploadUri(serverUrl: String, uri: Uri): UploadResult {
        val origin = serverUrl.trimEnd('/')
        if (origin.isEmpty()) {
            return UploadResult(false, "", "Primero configurá la URL de tu servidor COMICS.")
        }

        val (fileName, knownSize) = resolveFileMeta(uri)
        val ext = fileName.substringAfterLast('.', "").lowercase()
        val allowed = setOf("cbr", "cbz", "cb7", "cbt", "pdf", "epub")
        if (ext !in allowed) {
            return UploadResult(false, fileName, "Formato no admitido (.$ext). Usá CBR, CBZ, CB7, CBT, PDF o EPUB.")
        }

        val totalSize = if (knownSize > 0L) knownSize else {
            var count = 0L
            val buf = ByteArray(64 * 1024)
            context.contentResolver.openInputStream(uri)?.use { stream ->
                while (true) {
                    val r = stream.read(buf)
                    if (r <= 0) break
                    count += r
                }
            }
            count
        }
        if (totalSize <= 0L) {
            return UploadResult(false, fileName, "No se pudo leer el archivo seleccionado.")
        }

        val uploadKey = "$fileName:$totalSize"
        notifications.showUploadProgress(uploadKey, fileName, 1)

        val cookies = CookieManager.getInstance().getCookie(origin)

        try {
            // 1. Init chunked upload session
            val initPayload = JSONObject().apply {
                put("filename", fileName)
                put("size", totalSize)
            }.toString()

            val initReq = Request.Builder()
                .url("$origin/api/uploads/init")
                .header("Origin", origin)
                .header("Referer", "$origin/")
                .apply { if (!cookies.isNullOrEmpty()) header("Cookie", cookies) }
                .post(initPayload.toRequestBody("application/json; charset=utf-8".toMediaType()))
                .build()

            val (uploadId, serverChunkSize) = client.newCall(initReq).execute().use { resp ->
                val text = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) {
                    val err = runCatching { JSONObject(text).optString("error") }.getOrNull().orEmpty()
                    val msg = err.ifEmpty { "Error al iniciar subida (HTTP ${resp.code})" }
                    notifications.showUploadDone(uploadKey, fileName, msg)
                    return UploadResult(false, fileName, msg)
                }
                val json = JSONObject(text)
                json.getString("uploadId") to json.optInt("chunkSize", 16 * 1024 * 1024)
            }

            // 2. Stream chunks (4 MB slices for responsive tablet progress & low RAM usage)
            val sliceSize = min(serverChunkSize, 4 * 1024 * 1024).coerceAtLeast(256 * 1024)
            val buffer = ByteArray(sliceSize)
            var offset = 0L

            context.contentResolver.openInputStream(uri)?.use { raw ->
                val input = BufferedInputStream(raw, 64 * 1024)
                while (offset < totalSize) {
                    var filled = 0
                    val toRead = min(sliceSize.toLong(), totalSize - offset).toInt()
                    while (filled < toRead) {
                        val read = input.read(buffer, filled, toRead - filled)
                        if (read <= 0) break
                        filled += read
                    }
                    if (filled <= 0) break

                    val chunkReq = Request.Builder()
                        .url("$origin/api/uploads/$uploadId/chunk?offset=$offset")
                        .header("Origin", origin)
                        .header("Referer", "$origin/")
                        .apply { if (!cookies.isNullOrEmpty()) header("Cookie", cookies) }
                        .put(buffer.toRequestBody("application/octet-stream".toMediaType(), 0, filled))
                        .build()

                    client.newCall(chunkReq).execute().use { resp ->
                        if (!resp.isSuccessful) {
                            val text = resp.body?.string().orEmpty()
                            val err = runCatching { JSONObject(text).optString("error") }.getOrNull().orEmpty()
                            val msg = err.ifEmpty { "Error al subir bloque (HTTP ${resp.code})" }
                            notifications.showUploadDone(uploadKey, fileName, msg)
                            return UploadResult(false, fileName, msg)
                        }
                    }

                    offset += filled
                    val pct = min(98, ((offset * 100L) / totalSize).toInt().coerceAtLeast(2))
                    notifications.showUploadProgress(uploadKey, fileName, pct)
                }
            } ?: return UploadResult(false, fileName, "No se pudo abrir el archivo.")

            // 3. Complete upload & trigger server ingestion
            notifications.showUploadProgress(uploadKey, fileName, 99)
            val completeReq = Request.Builder()
                .url("$origin/api/uploads/$uploadId/complete")
                .header("Origin", origin)
                .header("Referer", "$origin/")
                .apply { if (!cookies.isNullOrEmpty()) header("Cookie", cookies) }
                .post("{}".toRequestBody("application/json; charset=utf-8".toMediaType()))
                .build()

            client.newCall(completeReq).execute().use { resp ->
                val text = resp.body?.string().orEmpty()
                if (resp.code == 409) {
                    val msg = runCatching { JSONObject(text).optString("error") }.getOrNull()
                        ?.ifEmpty { "Este cómic ya estaba en tu biblioteca" }
                        ?: "Este cómic ya estaba en tu biblioteca"
                    notifications.showUploadDone(uploadKey, fileName, msg)
                    return UploadResult(true, fileName, msg)
                }
                if (!resp.isSuccessful) {
                    val err = runCatching { JSONObject(text).optString("error") }.getOrNull().orEmpty()
                    val msg = err.ifEmpty { "Error al procesar cómic (HTTP ${resp.code})" }
                    notifications.showUploadDone(uploadKey, fileName, msg)
                    return UploadResult(false, fileName, msg)
                }
                val title = runCatching { JSONObject(text).optJSONObject("comic")?.optString("title") }
                    .getOrNull()?.ifBlank { null } ?: fileName
                val msg = "✓ Guardado en tu bóveda: $title"
                notifications.showUploadDone(uploadKey, fileName, "✓ Cómic agregado a COMICS")
                return UploadResult(true, title, msg)
            }
        } catch (e: Exception) {
            val msg = "Error de red al subir: ${e.message ?: "desconocido"}"
            notifications.showUploadDone(uploadKey, fileName, msg)
            return UploadResult(false, fileName, msg)
        }
    }
}
