package com.diegodella.comics

import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.webkit.CookieManager
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import okhttp3.Request
import java.io.ByteArrayInputStream
import java.io.InputStream
import java.net.URLDecoder
import java.util.concurrent.ConcurrentHashMap

class ComicsWebClient(
    private val context: Context,
    private val prefs: Prefs,
    private val offlineStore: OfflineStore,
    private val bridgeScriptProvider: () -> String,
    private val usesDocumentStartScript: () -> Boolean,
    private val isForcedOffline: () -> Boolean,
    private val onMainPageLoaded: () -> Unit,
    private val onMainFrameError: (String) -> Unit,
) : WebViewClient() {

    private val httpClient get() = HttpClients.shared

    private val pageRegex = Regex("^/api/comics/([^/]+)/pages/(\\d+)$")

    private val shellPaths = setOf(
        "/",
        "/index.html",
        "/styles.css",
        "/app.js",
        "/coverflow.js",
        "/reader.js",
        "/offline.js",
        "/manifest.webmanifest",
        "/favicon.svg",
        "/icons/icon-192.png",
        "/icons/icon-512.png",
        "/icons/icon-maskable-512.png",
        "/icons/apple-touch-icon.png",
    )

    // Avoid re-caching the same shell asset repeatedly within a single app session
    private val cachedShellThisSession = ConcurrentHashMap.newKeySet<String>()

    fun isNetworkOnline(): Boolean {
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            ?: return true
        val net = cm.activeNetwork ?: return false
        val caps = cm.getNetworkCapabilities(net) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    }

    private fun currentOrigin(): String = prefs.serverUrl.trimEnd('/')

    private fun isSameOrigin(uri: Uri, origin: String): Boolean {
        if (origin.isEmpty()) return false
        val originUri = Uri.parse(origin)
        if (!uri.scheme.equals(originUri.scheme, ignoreCase = true)) return false
        if (!uri.host.equals(originUri.host, ignoreCase = true)) return false
        val uriPort = if (uri.port != -1) uri.port else defaultPort(uri.scheme)
        val originPort = if (originUri.port != -1) originUri.port else defaultPort(originUri.scheme)
        return uriPort == originPort
    }

    private fun defaultPort(scheme: String?): Int = when (scheme?.lowercase()) {
        "https" -> 443
        "http" -> 80
        else -> -1
    }

    private fun buildStreamResponse(
        stream: InputStream,
        mimeType: String,
        extraHeaders: Map<String, String> = emptyMap(),
    ): WebResourceResponse {
        val cleanMime = mimeType.substringBefore(';').trim().ifEmpty { "application/octet-stream" }
        val encoding = if (cleanMime.startsWith("text/") ||
            cleanMime.contains("javascript") ||
            cleanMime.contains("json") ||
            cleanMime.contains("svg")
        ) "UTF-8" else null

        val headers = HashMap<String, String>()
        headers["Access-Control-Allow-Origin"] = "*"
        headers["X-Comics-Android-Source"] = "offline-store"
        headers.putAll(extraHeaders)

        return WebResourceResponse(cleanMime, encoding, 200, "OK", headers, stream)
    }

    private fun buildBytesResponse(
        bytes: ByteArray,
        mimeType: String,
        extraHeaders: Map<String, String> = emptyMap(),
    ): WebResourceResponse = buildStreamResponse(ByteArrayInputStream(bytes), mimeType, extraHeaders)

    private fun fetchViaOkHttp(url: String): Pair<ByteArray, String>? {
        val reqBuilder = Request.Builder()
            .url(url)
            .get()
        val cookies = CookieManager.getInstance().getCookie(url)
        if (!cookies.isNullOrEmpty()) {
            reqBuilder.header("Cookie", cookies)
        }
        return try {
            httpClient.newCall(reqBuilder.build()).execute().use { resp ->
                if (!resp.isSuccessful) return null
                val bytes = resp.body?.bytes() ?: return null
                val mime = resp.header("Content-Type")?.substringBefore(';')?.trim()
                    ?: "application/octet-stream"
                bytes to mime
            }
        } catch (_: Exception) {
            null
        }
    }

    fun interceptRequest(request: WebResourceRequest): WebResourceResponse? {
        if (!request.method.equals("GET", ignoreCase = true)) return null
        val uri = request.url ?: return null
        val offlineActive = isForcedOffline() || !isNetworkOnline()

        // Short-circuit external Google Fonts immediately when offline so splash & first paint never stall
        val host = uri.host?.lowercase().orEmpty()
        if (offlineActive && (host == "fonts.googleapis.com" || host == "fonts.gstatic.com")) {
            return buildBytesResponse(ByteArray(0), "text/css")
        }

        val origin = currentOrigin()
        if (!isSameOrigin(uri, origin)) return null

        val path = uri.path ?: "/"

        // 1. Comic page requests: /api/comics/:id/pages/:n
        val pageMatch = pageRegex.matchEntire(path)
        if (pageMatch != null) {
            val comicId = try {
                URLDecoder.decode(pageMatch.groupValues[1], "UTF-8")
            } catch (_: Exception) {
                pageMatch.groupValues[1]
            }
            val pageIndex = pageMatch.groupValues[2].toIntOrNull() ?: return null
            val isOfflineDownload = uri.getQueryParameter("priority") == "low"
            val isBust = uri.getQueryParameter("r") != null

            // Zero-copy stream from persistent Android offline storage if available
            if (!isBust) {
                val cached = offlineStore.getOfflinePageStream(origin, comicId, pageIndex)
                if (cached != null) {
                    return buildStreamResponse(
                        cached.stream,
                        cached.mimeType,
                        mapOf("Cache-Control" to "public, max-age=31536000, immutable"),
                    )
                }
            }

            // Mirror offline downloads (priority=low) into persistent Android filesDir
            if (isOfflineDownload && !offlineActive) {
                val fetched = fetchViaOkHttp(uri.toString())
                if (fetched != null) {
                    offlineStore.saveOfflinePage(origin, comicId, pageIndex, fetched.first, fetched.second)
                    return buildBytesResponse(
                        fetched.first,
                        fetched.second,
                        mapOf("Cache-Control" to "public, max-age=31536000, immutable"),
                    )
                }
            }

            return null
        }

        // 2. Comic covers: /covers/* (RAM LRU -> Disk -> Network + async disk write)
        if (path.startsWith("/covers/")) {
            val cachedCover = offlineStore.getOfflineCoverStream(origin, path)
            if (cachedCover != null) {
                return buildStreamResponse(
                    cachedCover.stream,
                    cachedCover.mimeType,
                    mapOf("Cache-Control" to "public, max-age=604800"),
                )
            }
            if (!offlineActive) {
                val fetched = fetchViaOkHttp(uri.toString())
                if (fetched != null) {
                    if (fetched.first.size <= 1_500_000) {
                        offlineStore.saveOfflineCoverAsync(origin, path, fetched.first, fetched.second)
                    }
                    return buildBytesResponse(
                        fetched.first,
                        fetched.second,
                        mapOf("Cache-Control" to "public, max-age=604800"),
                    )
                }
            }
            return null
        }

        // 3. Offline fallback for API endpoints so COMICS app switches cleanly into Offline mode
        if (offlineActive) {
            if (path == "/api/comics") {
                val json = """{"offline":true,"comics":[]}""".toByteArray(Charsets.UTF_8)
                return buildBytesResponse(json, "application/json")
            }
            if (path == "/api/config") {
                val json = "{}".toByteArray(Charsets.UTF_8)
                return buildBytesResponse(json, "application/json")
            }
        }

        // 4. App Shell assets: serve locally when offline, or silently refresh live shell copy once per session
        if (path in shellPaths) {
            if (offlineActive) {
                val asset = offlineStore.getShellAssetStream(origin, path)
                if (asset != null) {
                    return buildStreamResponse(asset.stream, asset.mimeType)
                }
            } else {
                val sessionKey = "$origin|$path"
                if (cachedShellThisSession.add(sessionKey)) {
                    val fetched = fetchViaOkHttp(uri.toString())
                    if (fetched != null) {
                        offlineStore.saveShellAssetAsync(origin, path, fetched.first, fetched.second)
                        return buildBytesResponse(fetched.first, fetched.second)
                    } else {
                        cachedShellThisSession.remove(sessionKey)
                    }
                }
            }
        }

        return null
    }

    override fun shouldInterceptRequest(
        view: WebView?,
        request: WebResourceRequest?,
    ): WebResourceResponse? {
        if (request == null) return null
        return interceptRequest(request)
    }

    override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
        val uri = request?.url ?: return false
        val origin = currentOrigin()
        if (isSameOrigin(uri, origin)) {
            return false
        }
        val scheme = uri.scheme?.lowercase()
        if (scheme == "http" || scheme == "https" || scheme == "mailto") {
            try {
                val intent = Intent(Intent.ACTION_VIEW, uri)
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(intent)
            } catch (_: Exception) {
                // No browser installed
            }
            return true
        }
        return false
    }

    override fun onPageFinished(view: WebView?, url: String?) {
        super.onPageFinished(view, url)
        if (view != null && !usesDocumentStartScript()) {
            view.evaluateJavascript(bridgeScriptProvider(), null)
        }
        onMainPageLoaded()
    }

    override fun onReceivedError(
        view: WebView?,
        request: WebResourceRequest?,
        error: WebResourceError?,
    ) {
        super.onReceivedError(view, request, error)
        if (request?.isForMainFrame == true) {
            val desc = error?.description?.toString() ?: "Error de red"
            onMainFrameError(desc)
        }
    }
}
