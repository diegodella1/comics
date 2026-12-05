package com.diegodella.comics

import android.content.Context
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.webkit.JavascriptInterface
import org.json.JSONObject

class ComicsWebBridge(
    private val context: Context,
    private val prefs: Prefs,
    private val offlineStore: OfflineStore,
    private val onReaderStateChangedCallback: (Boolean) -> Unit,
    private val onOpenSettingsCallback: () -> Unit,
) {
    @JavascriptInterface
    fun isNativeApp(): Boolean = true

    @JavascriptInterface
    fun getAppVersion(): String = BuildConfig.VERSION_NAME

    @JavascriptInterface
    fun isFullFullEnabled(): Boolean = prefs.immersiveReader

    @JavascriptInterface
    fun onReaderStateChanged(isOpen: Boolean) {
        onReaderStateChangedCallback(isOpen)
    }

    @JavascriptInterface
    fun openSettings() {
        onOpenSettingsCallback()
    }

    @JavascriptInterface
    fun deleteOfflineComic(comicId: String) {
        val origin = prefs.serverUrl
        if (origin.isNotEmpty() && comicId.isNotBlank()) {
            offlineStore.deleteOfflineComic(origin, comicId)
        }
    }

    @JavascriptInterface
    fun hasOfflinePage(comicId: String, pageIndex: Int): Boolean {
        val origin = prefs.serverUrl
        if (origin.isEmpty() || comicId.isBlank()) return false
        return offlineStore.hasOfflinePage(origin, comicId, pageIndex)
    }

    @JavascriptInterface
    fun getStorageEstimateJson(): String {
        val origin = prefs.serverUrl
        val summary = if (origin.isNotEmpty()) {
            offlineStore.getStorageSummary(origin)
        } else {
            StorageSummary(0, 0L, 0L)
        }
        val freeBytes = context.filesDir.usableSpace
        return JSONObject().apply {
            put("usage", summary.offlineBytes)
            put("quota", summary.offlineBytes + freeBytes)
            put("comicCount", summary.offlineComicCount)
        }.toString()
    }

    @JavascriptInterface
    fun haptic(durationMs: Int) {
        val ms = durationMs.coerceIn(4, 40).toLong()
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val mgr = context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
                mgr?.defaultVibrator?.vibrate(
                    VibrationEffect.createOneShot(ms, VibrationEffect.DEFAULT_AMPLITUDE)
                )
            } else {
                @Suppress("DEPRECATION")
                val vibrator = context.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    vibrator?.vibrate(
                        VibrationEffect.createOneShot(ms, VibrationEffect.DEFAULT_AMPLITUDE)
                    )
                } else {
                    @Suppress("DEPRECATION")
                    vibrator?.vibrate(ms)
                }
            }
        } catch (_: Exception) {
            // Device may lack vibrator (common on tablets)
        }
    }
}
