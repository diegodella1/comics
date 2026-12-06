package com.diegodella.comics

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.Settings
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import android.view.animation.DecelerateInterpolator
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
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import androidx.core.view.ViewCompat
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
import okhttp3.Request
import org.json.JSONObject

class MainActivity : AppCompatActivity() {

    private lateinit var prefs: Prefs
    private lateinit var offlineStore: OfflineStore
    private lateinit var notifications: OfflineNotificationHelper
    private lateinit var comicUploader: NativeComicUploader
    private lateinit var webView: WebView
    private lateinit var pageProgress: ProgressBar
    private lateinit var setupOverlay: View
    private lateinit var errorOverlay: View
    private lateinit var splashOverlay: View
    private lateinit var splashEmblem: ImageView
    private lateinit var splashTitleGroup: View
    private lateinit var splashProgress: View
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
    private var splashShownAtMs = 0L
    private var splashDismissed = false
    private var askedNotifPerm = false

    private val notifPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { /* optional permission */ }

    private val bridgeScript: String by lazy {
        assets.open("android-bridge.js").bufferedReader().use { it.readText() }
    }

    private var customBrightness: Float = WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE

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
        installSplashScreen()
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
        notifications = OfflineNotificationHelper(this)
        comicUploader = NativeComicUploader(this, notifications)

        webView = findViewById(R.id.webView)
        pageProgress = findViewById(R.id.pageProgress)
        setupOverlay = findViewById(R.id.setupOverlay)
        errorOverlay = findViewById(R.id.errorOverlay)
        splashOverlay = findViewById(R.id.splashOverlay)
        splashEmblem = findViewById(R.id.splashEmblem)
        splashTitleGroup = findViewById(R.id.splashTitleGroup)
        splashProgress = findViewById(R.id.splashProgress)
        serverUrlInput = findViewById(R.id.serverUrlInput)
        setupStatusText = findViewById(R.id.setupStatusText)
        setupOfflineBtn = findViewById(R.id.setupOfflineBtn)
        recentServersContainer = findViewById(R.id.recentServersContainer)
        recentServersList = findViewById(R.id.recentServersList)
        errorDetailText = findViewById(R.id.errorDetailText)

        startEditorialSplashAnimation()
        setupWebView()
        setupOverlays()
        setupOverlayInsets()
        setupBackNavigation()
        applyReaderWindowModes()

        val savedUrl = prefs.serverUrl
        val routeOverride = extractShortcutRoute(intent)
        if (savedUrl.isEmpty()) {
            dismissSplash(immediate = true)
            showSetupOverlay()
        } else {
            loadServer(savedUrl, forceOffline = false, routeOverride = routeOverride)
            handleIncomingShareOrViewIntent(intent)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val savedUrl = prefs.serverUrl
        if (savedUrl.isEmpty()) {
            showSetupOverlay()
            return
        }
        val route = extractShortcutRoute(intent)
        if (!route.isNullOrEmpty()) {
            loadServer(savedUrl, forceOffline = false, routeOverride = route)
        }
        handleIncomingShareOrViewIntent(intent)
    }

    private fun startEditorialSplashAnimation() {
        splashShownAtMs = System.currentTimeMillis()
        splashDismissed = false
        splashOverlay.visibility = View.VISIBLE
        splashOverlay.alpha = 1f

        splashEmblem.alpha = 0f
        splashEmblem.scaleX = 0.78f
        splashEmblem.scaleY = 0.78f
        splashEmblem.translationY = 24f

        splashTitleGroup.alpha = 0f
        splashTitleGroup.translationY = 18f

        splashProgress.alpha = 0f

        val ease = DecelerateInterpolator(2.2f)
        splashEmblem.animate()
            .alpha(1f)
            .scaleX(1f)
            .scaleY(1f)
            .translationY(0f)
            .setDuration(520L)
            .setInterpolator(ease)
            .start()

        splashTitleGroup.animate()
            .alpha(1f)
            .translationY(0f)
            .setStartDelay(160L)
            .setDuration(440L)
            .setInterpolator(ease)
            .start()

        splashProgress.animate()
            .alpha(0.9f)
            .setStartDelay(320L)
            .setDuration(300L)
            .start()

        // Safety cap so splash never hangs even on a slow network
        splashOverlay.postDelayed({ dismissSplash(immediate = false) }, 2600L)
    }

    private fun dismissSplash(immediate: Boolean = false) {
        if (splashDismissed) return
        if (immediate) {
            splashDismissed = true
            splashOverlay.visibility = View.GONE
            return
        }
        val elapsed = System.currentTimeMillis() - splashShownAtMs
        val minDisplayMs = 450L
        val delay = (minDisplayMs - elapsed).coerceAtLeast(0L)
        splashOverlay.postDelayed({
            if (splashDismissed) return@postDelayed
            splashDismissed = true
            splashOverlay.animate()
                .alpha(0f)
                .scaleX(1.04f)
                .scaleY(1.04f)
                .setDuration(320L)
                .setInterpolator(DecelerateInterpolator())
                .withEndAction {
                    splashOverlay.visibility = View.GONE
                    splashOverlay.scaleX = 1f
                    splashOverlay.scaleY = 1f
                }
                .start()
        }, delay)
    }

    private fun ensureNotificationPermission() {
        if (askedNotifPerm) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) {
                askedNotifPerm = true
                runOnUiThread {
                    notifPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                }
            }
        }
    }

    private fun extractShortcutRoute(intent: Intent?): String? {
        if (intent == null) return null
        if (intent.action == OfflineNotificationHelper.ACTION_OPEN_ROUTE) {
            return intent.getStringExtra(OfflineNotificationHelper.EXTRA_ROUTE)
        }
        return null
    }

    private fun handleIncomingShareOrViewIntent(intent: Intent?) {
        if (intent == null) return
        val uris = mutableListOf<Uri>()
        when (intent.action) {
            Intent.ACTION_SEND -> {
                @Suppress("DEPRECATION")
                val uri = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
                } else {
                    intent.getParcelableExtra(Intent.EXTRA_STREAM)
                }
                if (uri != null) uris.add(uri)
            }
            Intent.ACTION_SEND_MULTIPLE -> {
                @Suppress("DEPRECATION")
                val list = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
                } else {
                    intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)
                }
                if (list != null) uris.addAll(list)
            }
            Intent.ACTION_VIEW -> {
                val uri = intent.data
                if (uri != null && (uri.scheme == "content" || uri.scheme == "file")) {
                    uris.add(uri)
                }
            }
        }
        if (uris.isEmpty()) return

        val serverUrl = prefs.serverUrl
        if (serverUrl.isEmpty()) {
            Toast.makeText(this, "Configurá primero tu servidor COMICS para subir archivos.", Toast.LENGTH_LONG).show()
            return
        }

        ensureNotificationPermission()
        Toast.makeText(
            this,
            if (uris.size == 1) "Subiendo cómic a tu servidor COMICS..." else "Subiendo ${uris.size} cómics a tu servidor...",
            Toast.LENGTH_SHORT
        ).show()

        uiScope.launch {
            var anySuccess = false
            for (uri in uris) {
                val res = withContext(Dispatchers.IO) {
                    comicUploader.uploadUri(serverUrl, uri)
                }
                if (res.success) anySuccess = true
                Toast.makeText(this@MainActivity, res.message, Toast.LENGTH_LONG).show()
            }
            if (anySuccess) {
                webView.reload()
            }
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
            notifications = notifications,
            onAppReadyCallback = {
                runOnUiThread { dismissSplash(immediate = false) }
            },
            onReaderStateChangedCallback = { isOpen ->
                runOnUiThread {
                    readerOpen = isOpen
                    if (!isOpen) {
                        restoreSystemBrightness()
                    } else if (customBrightness > 0f) {
                        applyWindowBrightness(customBrightness)
                    }
                    applyReaderWindowModes()
                }
            },
            onOpenSettingsCallback = {
                runOnUiThread { showSettingsDialog() }
            },
            onEnsureNotificationPermission = {
                ensureNotificationPermission()
            },
            onSetBrightness = { level ->
                runOnUiThread {
                    customBrightness = level
                    applyWindowBrightness(level)
                }
            },
            onGetBrightness = {
                if (customBrightness > 0f) customBrightness else readSystemBrightnessNormalized()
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
                    dismissSplash(immediate = false)
                }
            },
            onMainFrameError = { desc ->
                uiScope.launch {
                    dismissSplash(immediate = true)
                    val hasLocal = if (!forcedOfflineMode && prefs.serverUrl.isNotEmpty()) {
                        withContext(Dispatchers.IO) { offlineStore.hasOfflineComics(prefs.serverUrl) }
                    } else false

                    if (hasLocal) {
                        Toast.makeText(
                            this@MainActivity,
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
                    HttpClients.probe.newCall(req).execute().use { resp ->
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

        setupOfflineBtn.visibility = View.GONE
        val checkUrl = prefs.serverUrl
        if (checkUrl.isNotEmpty()) {
            uiScope.launch {
                val hasOffline = withContext(Dispatchers.IO) { offlineStore.hasOfflineComics(checkUrl) }
                if (setupOverlay.visibility == View.VISIBLE) {
                    setupOfflineBtn.visibility = if (hasOffline) View.VISIBLE else View.GONE
                }
            }
        }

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

    private fun loadServer(url: String, forceOffline: Boolean, routeOverride: String? = null) {
        forcedOfflineMode = forceOffline
        setupOverlay.visibility = View.GONE
        errorOverlay.visibility = View.GONE
        pageProgress.visibility = View.VISIBLE
        applyReaderWindowModes()
        val target = when {
            !routeOverride.isNullOrEmpty() -> "$url$routeOverride"
            forceOffline -> "$url/?view=offline"
            else -> url
        }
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
        val switchBrightness = view.findViewById<SwitchMaterial>(R.id.switchBrightnessGesture)
        val switchAutoSpread = view.findViewById<SwitchMaterial>(R.id.switchAutoSpread)
        val storageInfo = view.findViewById<TextView>(R.id.settingsStorageInfo)

        switchVolume.isChecked = prefs.volumeKeysEnabled
        switchKeepScreen.isChecked = prefs.keepScreenOn
        switchImmersive.isChecked = prefs.immersiveReader
        switchBrightness.isChecked = prefs.brightnessGestureEnabled
        switchAutoSpread.isChecked = prefs.autoSpreadLandscape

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
        switchBrightness.setOnCheckedChangeListener { _, checked ->
            prefs.brightnessGestureEnabled = checked
            if (!checked) restoreSystemBrightness()
            webView.evaluateJavascript(
                "window.__comicsSetBrightnessGesture && window.__comicsSetBrightnessGesture($checked)",
                null
            )
        }
        switchAutoSpread.setOnCheckedChangeListener { _, checked ->
            prefs.autoSpreadLandscape = checked
            webView.evaluateJavascript(
                "window.__comicsSetAutoSpread && window.__comicsSetAutoSpread($checked)",
                null
            )
        }

        fun refreshStorageText() {
            storageInfo.text = "Calculando almacenamiento..."
            val url = prefs.serverUrl
            uiScope.launch {
                val summary = withContext(Dispatchers.IO) { offlineStore.getStorageSummary(url) }
                storageInfo.text =
                    "Cómics offline: ${summary.offlineComicCount} (${OfflineStore.formatBytes(summary.offlineBytes)}) · " +
                    "Caché temporal: ${OfflineStore.formatBytes(summary.tempCacheBytes)}"
            }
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
            webView.clearCache(true)
            uiScope.launch {
                withContext(Dispatchers.IO) { offlineStore.clearTempCache() }
                refreshStorageText()
                Toast.makeText(
                    this@MainActivity,
                    "Caché temporal limpiada (tus cómics offline siguen intactos)",
                    Toast.LENGTH_SHORT
                ).show()
            }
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

    private fun setupOverlayInsets() {
        val basePad = (24 * resources.displayMetrics.density).toInt()
        val applyInsets = { target: View ->
            ViewCompat.setOnApplyWindowInsetsListener(target) { v, insets ->
                val bars = insets.getInsets(
                    WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
                )
                v.setPadding(
                    basePad + bars.left,
                    basePad + bars.top,
                    basePad + bars.right,
                    basePad + bars.bottom
                )
                insets
            }
        }
        applyInsets(setupOverlay)
        applyInsets(errorOverlay)
    }

    private fun applyWindowBrightness(level: Float) {
        val lp = window.attributes
        lp.screenBrightness = level.coerceIn(0.05f, 1.0f)
        window.attributes = lp
    }

    private fun restoreSystemBrightness() {
        val lp = window.attributes
        if (lp.screenBrightness != WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE) {
            lp.screenBrightness = WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
            window.attributes = lp
        }
    }

    private fun readSystemBrightnessNormalized(): Float {
        return try {
            val raw = Settings.System.getInt(contentResolver, Settings.System.SCREEN_BRIGHTNESS, 140)
            (raw / 255f).coerceIn(0.08f, 1.0f)
        } catch (_: Exception) {
            0.55f
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) {
            applyReaderWindowModes()
        }
    }

    override fun onResume() {
        super.onResume()
        webView.onResume()
        applyReaderWindowModes()
    }

    override fun onPause() {
        CookieManager.getInstance().flush()
        webView.onPause()
        super.onPause()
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
        CookieManager.getInstance().flush()
        uiScope.cancel()
        webView.destroy()
        super.onDestroy()
    }
}
