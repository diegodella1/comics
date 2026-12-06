package com.diegodella.comics

import android.content.Context
import org.json.JSONArray

class Prefs(context: Context) {
    private val prefs = context.getSharedPreferences("comics_android_prefs", Context.MODE_PRIVATE)

    var serverUrl: String
        get() = prefs.getString(KEY_SERVER_URL, "") ?: ""
        set(value) {
            val normalized = normalizeServerUrl(value)
            prefs.edit().putString(KEY_SERVER_URL, normalized).apply()
            if (normalized.isNotEmpty()) {
                addRecentServer(normalized)
            }
        }

    var volumeKeysEnabled: Boolean
        get() = prefs.getBoolean(KEY_VOLUME_KEYS, true)
        set(value) = prefs.edit().putBoolean(KEY_VOLUME_KEYS, value).apply()

    var keepScreenOn: Boolean
        get() = prefs.getBoolean(KEY_KEEP_SCREEN_ON, true)
        set(value) = prefs.edit().putBoolean(KEY_KEEP_SCREEN_ON, value).apply()

    var immersiveReader: Boolean
        get() = prefs.getBoolean(KEY_IMMERSIVE_READER, true)
        set(value) = prefs.edit().putBoolean(KEY_IMMERSIVE_READER, value).apply()

    var brightnessGestureEnabled: Boolean
        get() = prefs.getBoolean(KEY_BRIGHTNESS_GESTURE, true)
        set(value) = prefs.edit().putBoolean(KEY_BRIGHTNESS_GESTURE, value).apply()

    var autoSpreadLandscape: Boolean
        get() = prefs.getBoolean(KEY_AUTO_SPREAD_LANDSCAPE, false)
        set(value) = prefs.edit().putBoolean(KEY_AUTO_SPREAD_LANDSCAPE, value).apply()

    fun getRecentServers(): List<String> {
        val raw = prefs.getString(KEY_RECENT_SERVERS, "[]") ?: "[]"
        return try {
            val arr = JSONArray(raw)
            buildList {
                for (i in 0 until arr.length()) {
                    val item = arr.optString(i).trim()
                    if (item.isNotEmpty()) add(item)
                }
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    private fun addRecentServer(url: String) {
        val list = getRecentServers().toMutableList()
        list.removeAll { it.equals(url, ignoreCase = true) }
        list.add(0, url)
        val trimmed = list.take(6)
        val arr = JSONArray()
        trimmed.forEach { arr.put(it) }
        prefs.edit().putString(KEY_RECENT_SERVERS, arr.toString()).apply()
    }

    companion object {
        private const val KEY_SERVER_URL = "server_url"
        private const val KEY_RECENT_SERVERS = "recent_servers"
        private const val KEY_VOLUME_KEYS = "volume_keys_enabled"
        private const val KEY_KEEP_SCREEN_ON = "keep_screen_on"
        private const val KEY_IMMERSIVE_READER = "immersive_reader"
        private const val KEY_BRIGHTNESS_GESTURE = "brightness_gesture"
        private const val KEY_AUTO_SPREAD_LANDSCAPE = "auto_spread_landscape"

        fun normalizeServerUrl(raw: String): String {
            var s = raw.trim()
            if (s.isEmpty()) return ""
            if (!s.startsWith("http://", ignoreCase = true) &&
                !s.startsWith("https://", ignoreCase = true)
            ) {
                val lower = s.lowercase()
                val isLocal = lower.startsWith("localhost") ||
                    lower.startsWith("127.") ||
                    lower.startsWith("192.168.") ||
                    lower.startsWith("10.") ||
                    lower.startsWith("100.") ||
                    Regex("^172\\.(1[6-9]|2\\d|3[0-1])\\.").containsMatchIn(lower) ||
                    lower.contains(".local") ||
                    lower.contains(":")
                s = if (isLocal) "http://$s" else "https://$s"
            }
            return s.trimEnd('/')
        }
    }
}
