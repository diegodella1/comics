package com.diegodella.comics

import android.annotation.SuppressLint
import android.app.AlertDialog
import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.webkit.CookieManager
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.ServiceWorkerClientCompat
import androidx.webkit.ServiceWorkerControllerCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.google.android.material.switchmaterial.SwitchMaterial
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.util.concurrent.TimeUnit

class MainActivity : AppCompatActivity() {

    private lateinit var prefs: Prefs
    private lateinit var offlineStore: OfflineStore
    private lateinit var webView: WebView
    private lateinit var pageProgress: ProgressBar
    private lateinit var setupOverlay: View
    private lateinit var errorOverlay: View
    private lateinit var serverUrlInput: EditText
    private lateinit var setupStatusText: TextView
    private lateinit var setupOfflineBtn: Button
    private lateinit var recentServersContainer: View
    private lateinit var recentServersList: LinearLayout
    private lateinit var errorDetailText: TextView

    private lateinit var comicsWebClient: ComicsWebClient
    private val uiScope = CoroutineScope(Dispatchers.Main + Job())

    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null
    private var readerOpen = false
    private var forcedOfflineMode = false
    private var documentStartSupported = false
    private var lastBackPressMs = 0L

    private val bridgeScript: String by lazy {
        assets.open("android-bridge.js").bufferedReader().use { it.readText() }
    }

    private val probeClient = OkHttpClient.Builder()
        .connectTimeout(7, TimeUnit.SECONDS)
        .readTimeout(10, TimeUnit.SECONDS)
        .followRedirects(true)
        .build()

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = fileChooserCallback
        fileChooserCallback = null
        if (callback == null) return@registerForActivityResult

        val data = result.data
        val uris = mutableListOf<Uri>()
        if (result.resultCode == RESULT_OK && data != null) {
            val clipData = data.clipData
            if (clipData != null) {
                for (i in 0 until clipData.itemCount) {
                    clipData.getItemAt(i)?.uri?.let { uris.add(it) }
                }
            } else {
                data.data?.let { uris.add(it) }
            }
        }
        callback.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }
        @Suppress("DEPRECATION")
        window.statusBarColor = Color.TRANSPARENT
        @Suppress("DEPRECATION")
        window.navigationBarColor = Color.TRANSPARENT

        setContentView(R.layout.activity_main)

        prefs = Prefs(this)
        offlineStore = OfflineStore(this)

        webView = findViewById(R.id.webView)
        pageProgress = findViewById(R.id.pageProgress)
        setupOverlay = findViewById(R.id.setupOverlay)
        errorOverlay = findViewById(R.id.errorOverlay)
        serverUrlInput = findViewById(R.id.serverUrlInput)
        setupStatusText = findViewById(R.id.setupStatusText)
        setupOfflineBtn = findViewById(R.id.setupOfflineBtn)
        recentServersContainer = findViewById(R.id.recentServersContainer)
        recentServersList = findViewById(R.id.recentServersList)
        errorDetailText = findViewById(R.id.errorDetailText)

        setupWebView()
        setupOverlays()
        setupBackNavigation()
        applyReaderWindowModes()

        val savedUrl = prefs.serverUrl
        if (savedUrl.isEmpty()) {
            showSetupOverlay()
        } else {
            loadServer(savedUrl, forceOffline = false)
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupWebView() {
        webView.setBackgroundColor(Color.parseColor("#0B0A09"))
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)

        val settings = webView.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.cacheMode = WebSettings.LOAD_DEFAULT
        settings.allowFileAccess = true
        settings.allowContentAccess = true
        settings.mediaPlaybackRequiresUserGesture = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
        settings.loadWithOverviewMode = true
        settings.useWideViewPort = true
        settings.setSupportZoom(false)
        settings.builtInZoomControls = false
        settings.displayZoomControls = false
        settings.userAgentString = "${settings.userAgentString} ComicsAndroid/${BuildConfig.VERSION_NAME}"

        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(webView, true)

        val bridge = ComicsWebBridge(
            context = this,
            prefs = prefs,
            offlineStore = offlineStore,
            onReaderStateChangedCallback = { isOpen ->
                runOnUiThread {
                    readerOpen = isOpen
                    applyReaderWindowModes()
                }
            },
            onOpenSettingsCallback = {
                runOnUiThread { showSettingsDialog() }
            },
        )
        webView.addJavascriptInterface(bridge, "ComicsNative")

        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(webView, bridgeScript, setOf("*"))
            documentStartSupported = true
        }

        comicsWebClient = ComicsWebClient(
            context = this,
            prefs = prefs,
            offlineStore = offlineStore,
            bridgeScriptProvider = { bridgeScript },
            usesDocumentStartScript = { documentStartSupported },
            isForcedOffline = { forcedOfflineMode },
            onMainPageLoaded = {
                runOnUiThread {
                    pageProgress.visibility = View.GONE
                }
            },
            onMainFrameError = { desc ->
                runOnUiThread {
                    if (!forcedOfflineMode && offlineStore.hasOfflineComics(prefs.serverUrl)) {
                        // Automatically fall back to offline reader if comics are stored locally
                        Toast.makeText(
                            this,
                            "Sin conexión al servidor · Abriendo tus cómics offline",
                            Toast.LENGTH_SHORT
                        ).show()
                        loadServer(prefs.serverUrl, forceOffline = true)
                    } else {
                        showErrorOverlay(desc)
                    }
                }
            },
        )
        webView.webViewClient = comicsWebClient

        // Intercept Service Worker fetches too so HTTPS offline downloads persist natively in filesDir
        if (WebViewFeature.isFeatureSupported(WebViewFeature.SERVICE_WORKER_BASIC_USAGE)) {
            try {
                ServiceWorkerControllerCompat.getInstance().setServiceWorkerClient(
                    object : ServiceWorkerClientCompat() {
                        override fun shouldInterceptRequest(request: WebResourceRequest): WebResourceResponse? {
                            return comicsWebClient.interceptRequest(request)
                        }
                    }
                )
            } catch (_: Exception) {
                // Some WebView builds may restrict SW controller
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                if (newProgress in 1..99) {
                    pageProgress.visibility = View.VISIBLE
                    pageProgress.progress = newProgress
                } else {
                    pageProgress.visibility = View.GONE
                }
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?,
            ): Boolean {
                fileChooserCallback?.onReceiveValue(null)
                fileChooserCallback = filePathCallback

                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                }
                return try {
                    fileChooserLauncher.launch(intent)
                    true
                } catch (_: Exception) {
                    fileChooserCallback = null
                    false
                }
            }
        }

        // Handle original comic file downloads (/api/comics/:id/download) natively into Downloads/
        webView.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            try {
                val fileName = URLUtil.guessFileName(url, contentDisposition, mimeType)
                val req = DownloadManager.Request(Uri.parse(url)).apply {
                    setTitle(fileName)
                    setDescription("Descargando cómic desde COMICS")
                    setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                    setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName)
                    val cookies = CookieManager.getInstance().getCookie(url)
                    if (!cookies.isNullOrEmpty()) addRequestHeader("Cookie", cookies)
                    if (!userAgent.isNullOrEmpty()) addRequestHeader("User-Agent", userAgent)
                }
                val dm = getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
                dm.enqueue(req)
                Toast.makeText(this, "Descargando $fileName en Descargas...", Toast.LENGTH_SHORT).show()
            } catch (e: Exception) {
                Toast.makeText(this, "No se pudo iniciar la descarga: ${e.message}", Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun setupOverlays() {
        findViewById<Button>(R.id.testConnectionBtn).setOnClickListener {
            testServerUrl(serverUrlInput.text.toString())
        }

        findViewById<Button>(R.id.connectServerBtn).setOnClickListener {
            connectFromInput()
        }

        serverUrlInput.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_GO || actionId == EditorInfo.IME_ACTION_DONE) {
                connectFromInput()
                true
            } else {
                false
            }
        }

        setupOfflineBtn.setOnClickListener {
            val url = Prefs.normalizeServerUrl(serverUrlInput.text.toString()).ifEmpty { prefs.serverUrl }
            if (url.isNotEmpty()) {
                prefs.serverUrl = url
                loadServer(url, forceOffline = true)
            }
        }

        findViewById<Button>(R.id.errorRetryBtn).setOnClickListener {
            loadServer(prefs.serverUrl, forceOffline = false)
        }

        findViewById<Button>(R.id.errorOfflineBtn).setOnClickListener {
            loadServer(prefs.serverUrl, forceOffline = true)
        }

        findViewById<Button>(R.id.errorChangeServerBtn).setOnClickListener {
            showSetupOverlay()
        }
    }

    private fun connectFromInput() {
        val normalized = Prefs.normalizeServerUrl(serverUrlInput.text.toString())
        if (normalized.isEmpty()) {
            showSetupStatus("Ingresá una URL válida (ej: https://comics.tudominio.com o 192.168.1.50:3491)", isError = true)
            return
        }
        prefs.serverUrl = normalized
        loadServer(normalized, forceOffline = false)
    }

    private fun testServerUrl(raw: String) {
        val normalized = Prefs.normalizeServerUrl(raw)
        if (normalized.isEmpty()) {
            showSetupStatus("Ingresá una dirección de servidor para probar.", isError = true)
            return
        }
        serverUrlInput.setText(normalized)
        showSetupStatus("Probando conexión con $normalized ...", isError = false)

        uiScope.launch {
            val result = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder()
                        .url("$normalized/api/comics")
                        .get()
                        .build()
                    probeClient.newCall(req).execute().use { resp ->
                        if (!resp.isSuccessful) {
                            return@withContext Result.failure<String>(Exception("HTTP ${resp.code}"))
                        }
                        val body = resp.body?.string().orEmpty()
                        val json = JSONObject(body)
                        val count = json.optJSONArray("comics")?.length() ?: 0
                        Result.success("✓ Conectado · $count cómics disponibles en tu biblioteca")
                    }
                } catch (e: Exception) {
                    Result.failure(e)
                }
            }

            result.onSuccess { msg ->
                showSetupStatus(msg, isError = false, isSuccess = true)
            }.onFailure { err ->
                showSetupStatus("No se pudo conectar: ${err.message ?: "error de red"}", isError = true)
            }
        }
    }

    private fun showSetupStatus(message: String, isError: Boolean, isSuccess: Boolean = false) {
        setupStatusText.visibility = View.VISIBLE
        setupStatusText.text = message
        val colorRes = when {
            isError -> R.color.accent_red
            isSuccess -> R.color.success_green
            else -> R.color.ink_secondary
        }
        setupStatusText.setTextColor(getColor(colorRes))
    }

    private fun showSetupOverlay() {
        readerOpen = false
        applyReaderWindowModes()
        errorOverlay.visibility = View.GONE
        setupOverlay.visibility = View.VISIBLE
        setupStatusText.visibility = View.GONE

        if (prefs.serverUrl.isNotEmpty()) {
            serverUrlInput.setText(prefs.serverUrl)
            serverUrlInput.setSelection(prefs.serverUrl.length)
        }

        val hasOffline = prefs.serverUrl.isNotEmpty() && offlineStore.hasOfflineComics(prefs.serverUrl)
        setupOfflineBtn.visibility = if (hasOffline) View.VISIBLE else View.GONE

        val recents = prefs.getRecentServers()
        recentServersList.removeAllViews()
        if (recents.isNotEmpty()) {
            recentServersContainer.visibility = View.VISIBLE
            for (url in recents) {
                val item = Button(this).apply {
                    text = url
                    isAllCaps = false
                    setTextColor(getColor(R.color.ink_primary))
                    setBackgroundResource(R.drawable.bg_btn_secondary)
                    backgroundTintList = null
                    textSize = 13f
                    val params = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.MATCH_PARENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT
                    )
                    params.topMargin = (6 * resources.displayMetrics.density).toInt()
                    layoutParams = params
                    setOnClickListener {
                        serverUrlInput.setText(url)
                        prefs.serverUrl = url
                        loadServer(url, forceOffline = false)
                    }
                }
                recentServersList.addView(item)
            }
        } else {
            recentServersContainer.visibility = View.GONE
        }
    }

    private fun showErrorOverlay(detail: String) {
        readerOpen = false
        applyReaderWindowModes()
        setupOverlay.visibility = View.GONE
        errorOverlay.visibility = View.VISIBLE
        errorDetailText.text = "${prefs.serverUrl}\n\nDetalle: $detail"
    }

    private fun loadServer(url: String, forceOffline: Boolean) {
        forcedOfflineMode = forceOffline
        setupOverlay.visibility = View.GONE
        errorOverlay.visibility = View.GONE
        pageProgress.visibility = View.VISIBLE
        applyReaderWindowModes()
        val target = if (forceOffline) "$url/?view=offline" else url
        webView.loadUrl(target)
    }

    private fun applyReaderWindowModes() {
        val keepScreen = readerOpen && prefs.keepScreenOn
        if (keepScreen) {
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }

        val inOverlay = setupOverlay.visibility == View.VISIBLE || errorOverlay.visibility == View.VISIBLE
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        if (prefs.immersiveReader && !inOverlay) {
            controller.systemBarsBehavior =
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            controller.hide(WindowInsetsCompat.Type.systemBars())
        } else {
            controller.show(WindowInsetsCompat.Type.systemBars())
        }
    }

    private fun setupBackNavigation() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (setupOverlay.visibility == View.VISIBLE && prefs.serverUrl.isNotEmpty() && webView.url != null) {
                    setupOverlay.visibility = View.GONE
                    return
                }
                if (setupOverlay.visibility == View.VISIBLE || errorOverlay.visibility == View.VISIBLE) {
                    finish()
                    return
                }

                webView.evaluateJavascript("window.__comicsHandleBack ? window.__comicsHandleBack() : false") { result ->
                    if (result == "true") return@evaluateJavascript
                    if (webView.canGoBack()) {
                        webView.goBack()
                    } else {
                        val now = System.currentTimeMillis()
                        if (now - lastBackPressMs < 2000L) {
                            finish()
                        } else {
                            lastBackPressMs = now
                            Toast.makeText(
                                this@MainActivity,
                                getString(R.string.back_exit_hint),
                                Toast.LENGTH_SHORT
                            ).show()
                        }
                    }
                }
            }
        })
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (readerOpen && prefs.volumeKeysEnabled) {
            when (event.keyCode) {
                KeyEvent.KEYCODE_VOLUME_DOWN -> {
                    if (event.action == KeyEvent.ACTION_DOWN) {
                        webView.evaluateJavascript("window.__comicsVolumeTurn && window.__comicsVolumeTurn(1)", null)
                    }
                    return true
                }
                KeyEvent.KEYCODE_VOLUME_UP -> {
                    if (event.action == KeyEvent.ACTION_DOWN) {
                        webView.evaluateJavascript("window.__comicsVolumeTurn && window.__comicsVolumeTurn(-1)", null)
                    }
                    return true
                }
            }
        }
        return super.dispatchKeyEvent(event)
    }

    private fun showSettingsDialog() {
        val view = layoutInflater.inflate(R.layout.dialog_settings, null)
        val dialog = AlertDialog.Builder(this, R.style.ComicsDialogTheme)
            .setView(view)
            .create()

        view.findViewById<TextView>(R.id.settingsServerUrl).text =
            prefs.serverUrl.ifEmpty { "Sin configurar" }

        val switchVolume = view.findViewById<SwitchMaterial>(R.id.switchVolumeKeys)
        val switchKeepScreen = view.findViewById<SwitchMaterial>(R.id.switchKeepScreen)
        val switchImmersive = view.findViewById<SwitchMaterial>(R.id.switchImmersive)
        val storageInfo = view.findViewById<TextView>(R.id.settingsStorageInfo)

        switchVolume.isChecked = prefs.volumeKeysEnabled
        switchKeepScreen.isChecked = prefs.keepScreenOn
        switchImmersive.isChecked = prefs.immersiveReader

        switchVolume.setOnCheckedChangeListener { _, checked ->
            prefs.volumeKeysEnabled = checked
        }
        switchKeepScreen.setOnCheckedChangeListener { _, checked ->
            prefs.keepScreenOn = checked
            applyReaderWindowModes()
        }
        switchImmersive.setOnCheckedChangeListener { _, checked ->
            prefs.immersiveReader = checked
            applyReaderWindowModes()
            webView.evaluateJavascript(
                "window.__comicsSetFullFull && window.__comicsSetFullFull($checked)",
                null
            )
        }

        fun refreshStorageText() {
            val summary = offlineStore.getStorageSummary(prefs.serverUrl)
            storageInfo.text =
                "Cómics offline: ${summary.offlineComicCount} (${OfflineStore.formatBytes(summary.offlineBytes)}) · " +
                "Caché temporal: ${OfflineStore.formatBytes(summary.tempCacheBytes)}"
        }
        refreshStorageText()

        view.findViewById<Button>(R.id.settingsChangeServerBtn).setOnClickListener {
            dialog.dismiss()
            showSetupOverlay()
        }

        view.findViewById<Button>(R.id.settingsAdminBtn).setOnClickListener {
            dialog.dismiss()
            val base = prefs.serverUrl
            if (base.isNotEmpty()) {
                forcedOfflineMode = false
                webView.loadUrl("$base/admin")
            }
        }

        view.findViewById<Button>(R.id.settingsClearCacheBtn).setOnClickListener {
            offlineStore.clearTempCache()
            webView.clearCache(true)
            refreshStorageText()
            Toast.makeText(this, "Caché temporal limpiada (tus cómics offline siguen intactos)", Toast.LENGTH_SHORT).show()
        }

        view.findViewById<Button>(R.id.settingsReloadBtn).setOnClickListener {
            dialog.dismiss()
            forcedOfflineMode = false
            webView.reload()
        }

        view.findViewById<Button>(R.id.settingsCloseBtn).setOnClickListener {
            dialog.dismiss()
        }

        dialog.show()
        dialog.window?.setBackgroundDrawableResource(android.R.color.transparent)
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) {
            applyReaderWindowModes()
        }
    }

    override fun onResume() {
        super.onResume()
        applyReaderWindowModes()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        applyReaderWindowModes()
        val isLandscape = newConfig.orientation == Configuration.ORIENTATION_LANDSCAPE
        webView.postDelayed({
            applyReaderWindowModes()
            webView.evaluateJavascript(
                "window.__comicsOnOrientationChanged && window.__comicsOnOrientationChanged($isLandscape)",
                null
            )
        }, 80L)
    }

    override fun onDestroy() {
        uiScope.cancel()
        webView.destroy()
        super.onDestroy()
    }
}
