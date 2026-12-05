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
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.ByteArrayInputStream
import java.net.URLDecoder
import java.util.concurrent.TimeUnit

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

    private val httpClient = OkHttpClient.Builder()
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(45, TimeUnit.SECONDS)
        .followRedirects(true)
        .build()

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

    private fun buildResponse(
        bytes: ByteArray,
        mimeType: String,
        extraHeaders: Map<String, String> = emptyMap(),
    ): WebResourceResponse {
        val encoding = if (mimeType.startsWith("text/") ||
            mimeType.contains("javascript") ||
            mimeType.contains("json") ||
            mimeType.contains("svg")
        ) "UTF-8" else null

        val headers = HashMap<String, String>()
        headers["Access-Control-Allow-Origin"] = "*"
        headers["X-Comics-Android-Source"] = "offline-store"
        headers.putAll(extraHeaders)

        return WebResourceResponse(
            mimeType.substringBefore(';').trim().ifEmpty { "application/octet-stream" },
            encoding,
            200,
            "OK",
            headers,
            ByteArrayInputStream(bytes),
        )
    }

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
        val origin = currentOrigin()
        if (!isSameOrigin(uri, origin)) return null

        val path = uri.path ?: "/"
        val offlineActive = isForcedOffline() || !isNetworkOnline()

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

            // Serve instantly from persistent Android offline storage if available
            if (!isBust) {
                val cached = offlineStore.getOfflinePage(origin, comicId, pageIndex)
                if (cached != null) {
                    return buildResponse(
                        cached.bytes,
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
                    return buildResponse(
                        fetched.first,
                        fetched.second,
                        mapOf("Cache-Control" to "public, max-age=31536000, immutable"),
                    )
                }
            }

            return null
        }

        // 2. Comic covers: /covers/*
        if (path.startsWith("/covers/")) {
            val cachedCover = offlineStore.getOfflineCover(origin, path)
            if (cachedCover != null) {
                return buildResponse(
                    cachedCover.bytes,
                    cachedCover.mimeType,
                    mapOf("Cache-Control" to "public, max-age=604800"),
                )
            }
            if (!offlineActive) {
                val fetched = fetchViaOkHttp(uri.toString())
                if (fetched != null) {
                    if (fetched.first.size <= 1_500_000) {
                        offlineStore.saveOfflineCover(origin, path, fetched.first, fetched.second)
                    }
                    return buildResponse(fetched.first, fetched.second)
                }
            }
            return null
        }

        // 3. Offline fallback for API endpoints so COMICS app switches cleanly into Offline mode
        if (offlineActive) {
            if (path == "/api/comics") {
                val json = """{"offline":true,"comics":[]}""".toByteArray(Charsets.UTF_8)
                return buildResponse(json, "application/json")
            }
            if (path == "/api/config") {
                val json = "{}".toByteArray(Charsets.UTF_8)
                return buildResponse(json, "application/json")
            }
        }

        // 4. App Shell assets: cache when online (if missing) or serve locally when offline
        if (path in shellPaths) {
            if (offlineActive) {
                val asset = offlineStore.getShellAsset(origin, path)
                if (asset != null) {
                    return buildResponse(asset.bytes, asset.mimeType)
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
