package com.xiaopang.naiwamusic

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.OpenableColumns
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import com.xiaopang.naiwamusic.auth.QqWebLoginActivity
import com.xiaopang.naiwamusic.bridge.AndroidJsBridge
import com.xiaopang.naiwamusic.download.NativeDownloadManager
import com.xiaopang.naiwamusic.local.LocalMusicScanner
import com.xiaopang.naiwamusic.lyric.FloatingLyricManager
import com.xiaopang.naiwamusic.player.MusicPlaybackService
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import org.json.JSONObject
import java.net.URI

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var localScanner: LocalMusicScanner
    private lateinit var downloadManager: NativeDownloadManager
    private lateinit var floatingLyricManager: FloatingLyricManager
    private var lyricCommandHandler: ((String) -> Unit)? = null
    private lateinit var jsBridge: AndroidJsBridge

    private var topInsetDp: Int = 0
    private var bottomInsetDp: Int = 0
    private var sideGestureDp: Int = 0
    @Volatile
    private var isWebViewReady: Boolean = false
    private val playbackEvents: (String, String) -> Unit = ::pushEventToJs
    @Volatile
    private var pendingWidgetRoute: String? = null
    @Volatile
    private var pendingWidgetAutoplay: Boolean = false

    private var pendingAudioPermissionCallback: ((Boolean) -> Unit)? = null
    private var pendingFilePickCallback: ((JsonObject?) -> Unit)? = null
    private var pendingQqWebLoginCallback: ((JsonObject) -> Unit)? = null
    private var pendingCameraPermissionRequest: PermissionRequest? = null
    private var connectivityManager: ConnectivityManager? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    private val requestCameraPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        val req = pendingCameraPermissionRequest
        pendingCameraPermissionRequest = null
        if (req == null) return@registerForActivityResult
        val isGranted = granted || hasCameraPermission()
        if (!isGranted || !isAllowedCameraPermissionOrigin(req.origin)) {
            runCatching { req.deny() }
            return@registerForActivityResult
        }
        val camResources = filterCameraOnlyResources(req.resources)
        if (camResources.isNotEmpty()) {
            runCatching { req.grant(camResources) }
        } else {
            runCatching { req.deny() }
        }
    }

    private val requestPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { results ->
        val audioPerm = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            Manifest.permission.READ_MEDIA_AUDIO
        } else {
            Manifest.permission.READ_EXTERNAL_STORAGE
        }
        val granted = results[audioPerm] == true || hasAudioPermission()
        pendingAudioPermissionCallback?.invoke(granted)
        pendingAudioPermissionCallback = null
    }

    private val qqWebLoginLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val cb = pendingQqWebLoginCallback
        pendingQqWebLoginCallback = null
        if (cb == null) return@registerForActivityResult
        val raw = result.data?.getStringExtra(QqWebLoginActivity.EXTRA_RESULT_JSON)
        val parsed = raw?.let { runCatching { JsonParser.parseString(it).asJsonObject }.getOrNull() }
        if (result.resultCode == RESULT_OK && parsed != null) {
            cb(parsed)
        } else {
            cb(parsed ?: JsonObject().apply { addProperty("status", "cancelled") })
        }
    }

    private val openDocumentLauncher = registerForActivityResult(
        ActivityResultContracts.OpenDocument()
    ) { uri: Uri? ->
        val cb = pendingFilePickCallback
        pendingFilePickCallback = null
        if (cb == null) return@registerForActivityResult
        if (uri == null) {
            cb(null)
            return@registerForActivityResult
        }
        runCatching {
            val content = contentResolver.openInputStream(uri)?.bufferedReader(Charsets.UTF_8)?.use {
                it.readText()
            } ?: ""
            var displayName = "plugin"
            contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) displayName = c.getString(0) ?: displayName
            }
            cb(JsonObject().apply {
                addProperty("name", displayName)
                addProperty("content", content)
            })
        }.onFailure {
            cb(null)
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Edge-to-Edge 沉浸式状态栏与手势导航栏
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT

        val app = NaiwaApp.instance
        localScanner = LocalMusicScanner(this, { app.localServerPort }, { app.localAuthToken })
        downloadManager = NativeDownloadManager(this) { channel, payloadJson ->
            pushEventToJs(channel, payloadJson)
        }
        val lyricCmdHandler: (String) -> Unit = { cmd ->
            when (cmd) {
                "close" -> pushEventToJs("floating-lyric-closed", "{}")
                "next" -> {
                    val svc = MusicPlaybackService.instance
                    if (svc != null) svc.handleExternalTrackCommand("nexttrack", 1)
                    else pushEventToJs("lyric-control-back", JSONObject.quote(cmd))
                }
                "prev" -> {
                    val svc = MusicPlaybackService.instance
                    if (svc != null) svc.handleExternalTrackCommand("previoustrack", -1)
                    else pushEventToJs("lyric-control-back", JSONObject.quote(cmd))
                }
                "playpause" -> {
                    val svc = MusicPlaybackService.instance
                    if (svc != null) svc.togglePlayPauseFromOverlay()
                    else pushEventToJs("lyric-control-back", JSONObject.quote(cmd))
                }
                else -> pushEventToJs("lyric-control-back", JSONObject.quote(cmd))
            }
        }
        lyricCommandHandler = lyricCmdHandler
        val existingLyricMgr = FloatingLyricManager.activeInstance?.takeUnless { it.isReleasedState() }
        floatingLyricManager = if (existingLyricMgr != null) {
            existingLyricMgr.onControlCommand = lyricCmdHandler
            existingLyricMgr
        } else {
            FloatingLyricManager(applicationContext, app.prefs, lyricCmdHandler)
        }

        // 将原生播放器事件回传绑定到当前 WebView
        MusicPlaybackService.isWebViewReady = false
        MusicPlaybackService.eventEmitter = playbackEvents

        webView = WebView(this)
        setContentView(webView)

        handleWidgetIntent(intent)
        setupInsetsInjection()
        setupWebView(app)
        setupNetworkMonitoring()
        setupBackNavigation()
        requestInitialNotificationPermission()

        // 如果用户之前开启了悬浮歌词，且权限仍然有效，则自动恢复
        if (app.prefs.floatingLyricEnabled) {
            floatingLyricManager.show()
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        // 熄屏时也可能先收到跳转意图。只有 onResume 才表明页面回到前台。
        handleWidgetIntent(intent)
    }

    private fun handleWidgetIntent(intent: Intent?) {
        if (intent == null) return
        val route = intent.getStringExtra("widget_route")
        val autoplay = intent.getBooleanExtra("widget_autoplay", false)
        if (!route.isNullOrBlank()) {
            intent.removeExtra("widget_route")
            if (isWebViewReady) {
                pushEventToJs("widget-navigate", JSONObject.quote(route))
            } else {
                pendingWidgetRoute = route
            }
        }
        if (autoplay) {
            intent.removeExtra("widget_autoplay")
            if (isWebViewReady) {
                pushEventToJs("widget-autoplay", "{}")
            } else {
                pendingWidgetAutoplay = true
            }
        }
    }

    fun consumePendingWidgetActionJson(): String {
        val route = pendingWidgetRoute
        val autoplay = pendingWidgetAutoplay
        pendingWidgetRoute = null
        pendingWidgetAutoplay = false
        val obj = JSONObject()
        if (!route.isNullOrBlank()) obj.put("route", route)
        obj.put("autoplay", autoplay)
        return obj.toString()
    }

    override fun onResume() {
        super.onResume()
        MusicPlaybackService.onAppForegroundChanged(true)
        syncNetworkStatusToWebView()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (::floatingLyricManager.isInitialized) {
            floatingLyricManager.onOrientationChanged(newConfig.orientation)
        }
    }

    override fun onPause() {
        MusicPlaybackService.onAppForegroundChanged(false)
        super.onPause()
    }

    override fun onDestroy() {
        runCatching {
            networkCallback?.let { connectivityManager?.unregisterNetworkCallback(it) }
        }
        networkCallback = null
        if (::floatingLyricManager.isInitialized) {
            floatingLyricManager.detachControlCommand(lyricCommandHandler)
            if (MusicPlaybackService.instance == null) {
                floatingLyricManager.release()
            }
        }
        lyricCommandHandler = null
        isWebViewReady = false
        if (MusicPlaybackService.eventEmitter === playbackEvents) {
            MusicPlaybackService.isWebViewReady = false
            MusicPlaybackService.eventEmitter = null
        }
        runCatching { pendingCameraPermissionRequest?.deny() }
        pendingCameraPermissionRequest = null
        pendingQqWebLoginCallback?.invoke(JsonObject().apply { addProperty("status", "cancelled") })
        pendingQqWebLoginCallback = null
        webView.destroy()
        super.onDestroy()
    }

    private fun setupInsetsInjection() {
        ViewCompat.setOnApplyWindowInsetsListener(webView) { _, insets ->
            val sysBars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            val density = resources.displayMetrics.density
            topInsetDp = (sysBars.top / density).toInt()
            bottomInsetDp = (sysBars.bottom / density).toInt()
            val gestures = insets.getInsets(WindowInsetsCompat.Type.systemGestures())
            sideGestureDp = kotlin.math.ceil(maxOf(gestures.left, gestures.right) / density).toInt()
            injectSafeAreaCssVars()
            insets
        }
    }

    private fun injectSafeAreaCssVars() {
        val js = """
            (function() {
              document.documentElement.style.setProperty('--safe-area-inset-top', '${topInsetDp}px');
              document.documentElement.style.setProperty('--safe-area-inset-bottom', '${bottomInsetDp}px');
              document.documentElement.style.setProperty('--side-gesture-inset', '${sideGestureDp}px');
            })();
        """.trimIndent()
        webView.post { webView.evaluateJavascript(js, null) }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupWebView(app: NaiwaApp) {
        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            cacheMode = WebSettings.LOAD_DEFAULT
            useWideViewPort = true
            loadWithOverviewMode = true
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            // 确保前端 isMobile 始终精准识别为 Android 手机端
            if (!userAgentString.contains("AlgerAndroid")) {
                userAgentString = "$userAgentString AlgerAndroid/${BuildConfig.VERSION_NAME} Mobile"
            }
        }
        runCatching {
            CookieManager.getInstance().setAcceptCookie(true)
        }

        webView.setBackgroundColor(Color.parseColor("#F6FAFD"))
        applySystemBarAppearance(false)

        jsBridge = AndroidJsBridge(
            activity = this,
            app = app,
            localScanner = localScanner,
            downloadManager = downloadManager,
            floatingLyricManager = floatingLyricManager,
            onStatusBarStyle = { isDark -> applySystemBarAppearance(isDark) },
            onRequestAudioPermission = { cb -> ensureAudioPermission(cb) },
            onPickTextFile = { _, cb ->
                pendingFilePickCallback = cb
                openDocumentLauncher.launch(arrayOf("text/*", "application/javascript", "application/json", "*/*"))
            },
            onConfirmSyncHosts = { hosts, cb -> showConfirmSyncHostsDialog(hosts, cb) },
            onLaunchQqWebLogin = { cb ->
                pendingQqWebLoginCallback?.invoke(JsonObject().apply { addProperty("status", "cancelled") })
                pendingQqWebLoginCallback = cb
                runCatching {
                    qqWebLoginLauncher.launch(Intent(this, QqWebLoginActivity::class.java))
                }.onFailure {
                    pendingQqWebLoginCallback = null
                    cb(JsonObject().apply {
                        addProperty("status", "error")
                        addProperty("message", "无法打开 QQ 官方登录页，请稍后重试")
                    })
                }
            },
            callbackDispatcher = { callbackId, success, resultJson ->
                dispatchAsyncCallbackToJs(callbackId, success, resultJson)
            }
        )

        webView.addJavascriptInterface(jsBridge, "AlgerAndroid")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest
            ): WebResourceResponse? {
                val res = assetLoader.shouldInterceptRequest(request.url)
                if (res != null) {
                    val headers = res.responseHeaders?.toMutableMap() ?: mutableMapOf()
                    var modified = false
                    if (request.url.path?.endsWith("index.html") == true) {
                        headers["Cache-Control"] = "no-store, no-cache, must-revalidate"
                        modified = true
                    }
                    val workerCsp = workerCspHeaderFor(
                        request.url.path,
                        request.requestHeaders?.get("Sec-Fetch-Dest")
                    )
                    if (workerCsp != null) {
                        headers["Content-Security-Policy"] = workerCsp
                        modified = true
                    }
                    if (modified) {
                        res.responseHeaders = headers
                    }
                }
                return res
            }

            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest
            ): Boolean {
                val url = request.url
                val rawUrl = url?.toString()
                if (url != null &&
                    url.scheme?.lowercase() == "https" &&
                    url.host?.lowercase() == INTERNAL_WEBVIEW_HOST &&
                    url.userInfo == null &&
                    (url.port == -1 || url.port == 443) &&
                    isAllowedInternalWebViewUrl(rawUrl)
                ) {
                    return false
                }
                // 外链（如 GitHub、会员页、文档）仅主 Frame 放行合法 http/https 链接交由系统浏览器打开
                if (request.isForMainFrame &&
                    url != null &&
                    url.scheme?.lowercase() in EXTERNAL_BROWSER_SCHEMES &&
                    isAllowedExternalBrowserUrl(rawUrl)
                ) {
                    runCatching {
                        startActivity(Intent(Intent.ACTION_VIEW, url))
                    }
                }
                return true
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                if (isDestroyed || MusicPlaybackService.eventEmitter !== playbackEvents) return
                isWebViewReady = true
                MusicPlaybackService.isWebViewReady = true
                injectSafeAreaCssVars()
                syncNetworkStatusToWebView()
                MusicPlaybackService.instance?.flushPendingFavoriteActionsToWebView()
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(consoleMessage: ConsoleMessage?): Boolean {
                return super.onConsoleMessage(consoleMessage)
            }

            override fun onPermissionRequest(request: PermissionRequest?) {
                if (request == null) return
                runOnUiThread {
                    if (isDestroyed || !isAllowedCameraPermissionOrigin(request.origin)) {
                        runCatching { request.deny() }
                        return@runOnUiThread
                    }
                    val cameraResources = filterCameraOnlyResources(request.resources)
                    if (cameraResources.isEmpty()) {
                        runCatching { request.deny() }
                        return@runOnUiThread
                    }
                    if (hasCameraPermission()) {
                        runCatching { request.grant(cameraResources) }
                    } else {
                        runCatching { pendingCameraPermissionRequest?.deny() }
                        pendingCameraPermissionRequest = request
                        requestCameraPermissionLauncher.launch(Manifest.permission.CAMERA)
                    }
                }
            }

            override fun onPermissionRequestCanceled(request: PermissionRequest?) {
                runOnUiThread {
                    if (request != null && pendingCameraPermissionRequest === request) {
                        pendingCameraPermissionRequest = null
                    }
                }
            }
        }

        val pkgInfo = runCatching { packageManager.getPackageInfo(packageName, 0) }.getOrNull()
        val curVersionCode = pkgInfo?.let {
            runCatching { androidx.core.content.pm.PackageInfoCompat.getLongVersionCode(it) }.getOrNull()
        } ?: 0L
        val lastUpdateTime = pkgInfo?.lastUpdateTime ?: 0L
        val installSignature = "$curVersionCode:$lastUpdateTime"
        val webMetaPrefs = getSharedPreferences("alger_webview_meta", MODE_PRIVATE)
        val lastVersionCode = webMetaPrefs.getLong("last_version_code", -1L)
        val lastInstallSignature = webMetaPrefs.getString("last_install_signature", null)
        if ((curVersionCode > 0L && curVersionCode != lastVersionCode) ||
            (lastUpdateTime > 0L && installSignature != lastInstallSignature)
        ) {
            // 覆盖升级新版 APK（含同版本号热修复覆盖安装）时自动清掉 WebView 旧版 JS/HTML 缓存（绝不影响 localStorage 里的历史与收藏）
            webView.clearCache(true)
            webMetaPrefs.edit()
                .putLong("last_version_code", curVersionCode)
                .putString("last_install_signature", installSignature)
                .apply()
        }

        webView.loadUrl("https://appassets.androidplatform.net/assets/www/index.html?v=${curVersionCode}_${lastUpdateTime}")
    }

    private fun isSystemNetworkOnline(): Boolean {
        return runCatching {
            val cm = connectivityManager ?: getSystemService(ConnectivityManager::class.java)
            val active = cm?.activeNetwork ?: return false
            val caps = cm.getNetworkCapabilities(active) ?: return false
            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        }.getOrDefault(true)
    }

    private fun syncNetworkStatusToWebView(online: Boolean = isSystemNetworkOnline()) {
        runOnUiThread {
            if (isDestroyed) return@runOnUiThread
            runCatching { webView.setNetworkAvailable(online) }
            if (isWebViewReady) {
                val payload = JSONObject().put("online", online)
                runCatching { NaiwaApp.instance.refreshPlaybackRoute() }.getOrNull()?.let {
                    payload.put("profile", it.profile).put("generation", it.generation)
                }
                pushEventToJs("network-status-changed", payload.toString())
            }
        }
    }

    private fun setupNetworkMonitoring() {
        connectivityManager = runCatching {
            getSystemService(ConnectivityManager::class.java)
        }.getOrNull()
        val cm = connectivityManager ?: return
        syncNetworkStatusToWebView()
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onLinkPropertiesChanged(network: Network, linkProperties: android.net.LinkProperties) {
                syncNetworkStatusToWebView()
            }
            override fun onAvailable(network: Network) {
                val hasInternet = runCatching {
                    cm.getNetworkCapabilities(network)?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                }.getOrNull()
                syncNetworkStatusToWebView(hasInternet ?: true)
            }

            override fun onLost(network: Network) {
                syncNetworkStatusToWebView(isSystemNetworkOnline())
            }

            override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
                val online = networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                syncNetworkStatusToWebView(online)
            }
        }
        runCatching {
            cm.registerDefaultNetworkCallback(callback)
            networkCallback = callback
        }
    }

    private fun setupBackNavigation() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                webView.evaluateJavascript(
                    "(function(){ return window.__algerHandleBack ? window.__algerHandleBack() : false; })()"
                ) { result ->
                    if (result != "true") {
                        // 在首页按返回键时退至后台，保持音乐不中断
                        moveTaskToBack(true)
                    }
                }
            }
        })
    }

    private fun applySystemBarAppearance(isDarkBackground: Boolean) {
        val controller = WindowCompat.getInsetsController(window, webView)
        controller.isAppearanceLightStatusBars = !isDarkBackground
        controller.isAppearanceLightNavigationBars = !isDarkBackground
        webView.setBackgroundColor(Color.parseColor(if (isDarkBackground) "#09090B" else "#F6FAFD"))
    }

    private fun hasAudioPermission(): Boolean {
        val perm = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            Manifest.permission.READ_MEDIA_AUDIO
        } else {
            Manifest.permission.READ_EXTERNAL_STORAGE
        }
        return ContextCompat.checkSelfPermission(this, perm) == PackageManager.PERMISSION_GRANTED
    }

    private fun hasCameraPermission(): Boolean {
        return ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.CAMERA
        ) == PackageManager.PERMISSION_GRANTED
    }

    private fun showConfirmSyncHostsDialog(hosts: List<String>, callback: (Boolean) -> Unit) {
        if (hosts.isEmpty() || isFinishing || isDestroyed) {
            callback(false)
            return
        }
        val settled = java.util.concurrent.atomic.AtomicBoolean(false)
        val finish: (Boolean) -> Unit = { approved ->
            if (settled.compareAndSet(false, true)) {
                callback(approved)
            }
        }
        val hostLines = hosts.joinToString("\n") { "• $it" }
        androidx.appcompat.app.AlertDialog.Builder(this)
            .setTitle("确认允许自建同步服务器")
            .setMessage("即将允许应用通过 HTTPS 连接以下自建同步服务器主机：\n\n$hostLines\n\n请确认上述地址为您本人所有或完全可信。")
            .setPositiveButton("允许连接") { _, _ -> finish(true) }
            .setNegativeButton("拒绝") { _, _ -> finish(false) }
            .setOnCancelListener { finish(false) }
            .show()
    }

    private fun ensureAudioPermission(callback: (Boolean) -> Unit) {
        if (hasAudioPermission()) {
            callback(true)
            return
        }
        pendingAudioPermissionCallback = callback
        val perm = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            Manifest.permission.READ_MEDIA_AUDIO
        } else {
            Manifest.permission.READ_EXTERNAL_STORAGE
        }
        requestPermissionLauncher.launch(arrayOf(perm))
    }

    private fun requestInitialNotificationPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) {
                requestPermissionLauncher.launch(arrayOf(Manifest.permission.POST_NOTIFICATIONS))
            }
        }
    }

    private fun dispatchAsyncCallbackToJs(callbackId: String, success: Boolean, resultJson: String) {
        val quotedId = JSONObject.quote(callbackId)
        val quotedRes = JSONObject.quote(resultJson)
        val js = "window.__algerNativeCallback && window.__algerNativeCallback($quotedId, $success, $quotedRes);"
        runOnUiThread {
            if (!isDestroyed) {
                webView.evaluateJavascript(js, null)
            }
        }
    }

    private fun pushEventToJs(channel: String, payloadJson: String) {
        val quotedChannel = JSONObject.quote(channel)
        val quotedPayload = JSONObject.quote(payloadJson)
        val js = "window.__algerNativeEvent && window.__algerNativeEvent($quotedChannel, $quotedPayload);"
        runOnUiThread {
            if (!isDestroyed) {
                webView.evaluateJavascript(js, null)
            }
        }
    }

    companion object {
        internal const val INTERNAL_WEBVIEW_HOST = "appassets.androidplatform.net"
        internal const val WORKER_SANDBOX_CSP =
            "default-src 'none'; script-src 'self' 'unsafe-eval' blob:; connect-src 'none'; worker-src 'none'; child-src 'none'; object-src 'none'"
        private val EXTERNAL_BROWSER_SCHEMES = setOf("http", "https")

        internal fun workerCspHeaderFor(urlPath: String?, secFetchDest: String? = null): String? {
            val dest = secFetchDest?.trim()?.lowercase().orEmpty()
            if (dest == "worker" || dest == "sharedworker") {
                return WORKER_SANDBOX_CSP
            }
            val path = urlPath?.trim()?.lowercase().orEmpty()
            if (path.endsWith(".js") &&
                (path.contains("lxscriptsandbox") || path.contains(".worker") || path.contains("worker-"))
            ) {
                return WORKER_SANDBOX_CSP
            }
            return null
        }

        private fun hasAuthorityBackslashOrControl(raw: String): Boolean {
            if (raw.any { it.code < 0x20 || it.code == 0x7F }) return true
            val schemeEnd = raw.indexOf("://")
            if (schemeEnd < 0) return false
            val afterScheme = raw.substring(schemeEnd + 3)
            val authEnd = afterScheme.indexOfAny(charArrayOf('/', '?', '#')).let {
                if (it < 0) afterScheme.length else it
            }
            val authority = afterScheme.substring(0, authEnd)
            return authority.contains('\\')
        }

        internal fun isAllowedInternalWebViewUrl(rawUrl: String?): Boolean {
            val trimmed = rawUrl?.trim().orEmpty()
            if (trimmed.isEmpty() || hasAuthorityBackslashOrControl(trimmed)) return false
            val uri = runCatching { URI(trimmed) }.getOrNull() ?: return false
            val scheme = uri.scheme?.lowercase() ?: return false
            if (scheme != "https") return false
            if (uri.userInfo != null || uri.rawUserInfo != null) return false
            val host = uri.host?.lowercase() ?: return false
            if (host != INTERNAL_WEBVIEW_HOST) return false
            if (uri.port != -1 && uri.port != 443) return false
            val rawAuth = uri.rawAuthority?.lowercase() ?: return false
            return rawAuth == INTERNAL_WEBVIEW_HOST || rawAuth == "$INTERNAL_WEBVIEW_HOST:443"
        }

        internal fun isAllowedExternalBrowserUrl(rawUrl: String?): Boolean {
            val trimmed = rawUrl?.trim().orEmpty()
            if (trimmed.isEmpty() || hasAuthorityBackslashOrControl(trimmed)) return false
            val uri = runCatching { URI(trimmed) }.getOrNull() ?: return false
            val scheme = uri.scheme?.lowercase() ?: return false
            if (scheme !in EXTERNAL_BROWSER_SCHEMES) return false
            val host = uri.host?.trim().orEmpty()
            return host.isNotEmpty()
        }

        internal fun isAllowedCameraPermissionOrigin(origin: String?): Boolean {
            return isAllowedInternalWebViewUrl(origin)
        }

        internal fun isAllowedCameraPermissionOrigin(origin: Uri?): Boolean {
            return isAllowedCameraPermissionOrigin(origin?.toString())
        }

        internal fun filterCameraOnlyResources(resources: Array<out String>?): Array<String> {
            return (resources ?: emptyArray())
                .filter { it == PermissionRequest.RESOURCE_VIDEO_CAPTURE }
                .distinct()
                .toTypedArray()
        }
    }
}
