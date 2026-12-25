package com.xiaopang.naiwamusic.auth

import android.annotation.SuppressLint
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.xiaopang.naiwamusic.NaiwaApp
import com.xiaopang.naiwamusic.server.PlatformAuthProxy
import com.xiaopang.naiwamusic.server.SafeHttpGuard
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.net.URI
import java.util.Locale

/**
 * 隔离的 QQ 音乐官方网页登录页：
 * - 独立 Activity（exported=false）与独立 WebView，绝不注入任何 JavascriptInterface（不暴露 AlgerAndroid）
 * - 严格禁止 file:// / content:// / 混合内容，仅放行腾讯与微信官方 HTTPS 登录域
 * - 用户在官方页面亲自完成登录与安全校验后，仅提取 QQ 白名单 Cookie 并经 PlatformAuthProxy 真实验签
 * - 开始与退出均仅清理 QQ 相关域 Cookie，绝不调用 removeAllCookies 误清网易云会话
 */
class QqWebLoginActivity : AppCompatActivity() {

    companion object {
        const val EXTRA_RESULT_JSON = "qq_web_login_result_json"

        internal const val INITIAL_LOGIN_URL = "https://y.qq.com/n/ryqq/profile"
        internal const val MOBILE_USER_AGENT =
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36"
        internal const val DESKTOP_USER_AGENT =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"

        internal val ALLOWED_WEB_HOST_SUFFIXES: Set<String> = setOf(
            "qq.com",
            "gtimg.cn",
            "qpic.cn",
            "idqqimg.com",
            "wechat.com",
            "tenpay.com"
        )

        internal val ALLOWED_APP_LAUNCH_SCHEMES: Set<String> = setOf(
            "wtloginmqq",
            "mqq",
            "mqqapi",
            "mqqopensdkapi",
            "tim",
            "weixin"
        )

        internal val ALLOWED_INTENT_PACKAGES: Set<String> = setOf(
            "com.tencent.mobileqq",
            "com.tencent.tim",
            "com.tencent.mm"
        )

        internal val QQ_AUTH_KEYS: Set<String> = setOf(
            "qm_keyst",
            "qqmusic_key",
            "p_skey",
            "skey",
            "pt4_token"
        )

        // 从泛域到主域排序，后出现的主域字段覆盖泛域同名字段
        internal val QQ_COOKIE_READ_URLS: List<String> = listOf(
            "https://qq.com",
            "https://i.y.qq.com",
            "https://u.y.qq.com",
            "https://c.y.qq.com",
            "https://y.qq.com",
            "https://y.qq.com/n/ryqq/profile"
        )

        internal const val DEFAULT_DESKTOP_MODE = true
        internal const val COOKIE_DETECT_POLL_MS = 1_500L

        internal fun computeDesktopInitialScalePercent(widthPx: Int, heightPx: Int): Int {
            if (widthPx <= 0 || heightPx <= 0) return 0
            val byWidth = (widthPx.toFloat() / 1280f) * 100f
            val byHeight = ((heightPx.toFloat() * 0.78f) / 620f) * 100f
            return minOf(byWidth, byHeight).toInt().coerceIn(45, 160)
        }

        internal val QQ_COOKIE_CLEANUP_URLS: List<String> = listOf(
            "https://y.qq.com",
            "https://c.y.qq.com",
            "https://u.y.qq.com",
            "https://i.y.qq.com",
            "https://ssl.ptlogin2.qq.com",
            "https://xui.ptlogin2.qq.com",
            "https://ptlogin2.qq.com",
            "https://graph.qq.com",
            "https://qq.com"
        )

        private val SAFE_COOKIE_NAME_REGEX = Regex("^[A-Za-z0-9._-]{1,64}$")

        internal fun isAllowedLoginNavigationUrl(rawUrl: String?): Boolean {
            val trimmed = rawUrl?.trim().orEmpty()
            if (trimmed.isEmpty() || trimmed.length > 4096) return false
            val parsed = SafeHttpGuard.validatePublicHttpUrlSyntax(trimmed, requireHttps = true)
                ?: return false
            val host = parsed.host?.lowercase(Locale.ROOT)?.trim()?.trimEnd('.').orEmpty()
            if (host.isEmpty()) return false
            return SafeHttpGuard.isAllowedDomain(host, ALLOWED_WEB_HOST_SUFFIXES)
        }

        internal fun isAllowedAppLaunchScheme(scheme: String?): Boolean {
            val clean = scheme?.trim()?.lowercase(Locale.ROOT).orEmpty()
            return clean.isNotEmpty() && clean in ALLOWED_APP_LAUNCH_SCHEMES
        }

        internal fun isAllowedIntentPackage(pkg: String?): Boolean {
            val clean = pkg?.trim().orEmpty()
            return clean.isNotEmpty() && clean in ALLOWED_INTENT_PACKAGES
        }

        /**
         * 从多域 Cookie 字符串按严格白名单合并提取 QQ 音乐登录会话：
         * 必须同时包含合法 uin/p_uin 及至少一个有效鉴权字段，绝不透传无关 Cookie 或控制字符
         */
        internal fun extractWhitelistedQqCookie(cookieHeadersByUrl: List<String?>): String {
            val merged = LinkedHashMap<String, Pair<String, String>>()
            for (header in cookieHeadersByUrl) {
                if (header.isNullOrBlank()) continue
                for (part in header.split(';')) {
                    val trimmed = part.trim()
                    val eq = trimmed.indexOf('=')
                    if (eq <= 0) continue
                    val rawKey = trimmed.substring(0, eq).trim()
                    val rawVal = trimmed.substring(eq + 1).trim()
                    if (rawKey.isEmpty() || rawVal.isEmpty()) continue
                    if (rawVal.equals("deleted", ignoreCase = true) || rawVal.equals("null", ignoreCase = true)) {
                        continue
                    }
                    if (rawKey.any { it.code < 0x20 || it.code == 0x7F || it == ';' } ||
                        rawVal.any { it.code < 0x20 || it.code == 0x7F || it == ';' }
                    ) {
                        continue
                    }
                    merged[rawKey.lowercase(Locale.ROOT)] = rawKey to rawVal
                }
            }
            if (merged.isEmpty()) return ""
            val combined = merged.values.joinToString("; ") { "${it.first}=${it.second}" }
            val filtered = PlatformAuthProxy.extractQqCookieMap(emptyList(), combined)
            val uid = PlatformAuthProxy.normalizeQqUin(filtered["uin"] ?: filtered["p_uin"])
            val hasAuth = QQ_AUTH_KEYS.any { !filtered[it].isNullOrBlank() }
            if (uid.isEmpty() || !hasAuth) return ""
            return filtered.entries.joinToString("; ") { "${it.key}=${it.value}" }
        }

        /**
         * 仅针对指定 QQ 域生成定向过期 Set-Cookie 指令（严禁全局清空，保护网易云等其他域会话）
         */
        internal fun buildQqCookieExpireDirectives(
            targetUrl: String,
            rawCookieHeader: String?
        ): List<Pair<String, String>> {
            if (rawCookieHeader.isNullOrBlank()) return emptyList()
            val host = runCatching { URI(targetUrl).host?.lowercase(Locale.ROOT) }.getOrNull().orEmpty()
            if (host.isEmpty() || !SafeHttpGuard.isAllowedDomain(host, setOf("qq.com"))) {
                return emptyList()
            }
            val names = LinkedHashSet<String>()
            for (part in rawCookieHeader.split(';')) {
                val eq = part.indexOf('=')
                if (eq <= 0) continue
                val name = part.substring(0, eq).trim()
                if (SAFE_COOKIE_NAME_REGEX.matches(name)) {
                    names.add(name)
                }
            }
            if (names.isEmpty()) return emptyList()

            val domains = mutableListOf<String?>(null)
            if (host == "y.qq.com" || host.endsWith(".y.qq.com")) {
                domains.add(".y.qq.com")
            }
            if (host == "ptlogin2.qq.com" || host.endsWith(".ptlogin2.qq.com")) {
                domains.add(".ptlogin2.qq.com")
            }
            domains.add(".qq.com")

            val result = ArrayList<Pair<String, String>>(names.size * domains.size)
            for (name in names) {
                for (domain in domains) {
                    val domainPart = if (domain != null) "; Domain=$domain" else ""
                    result.add(
                        targetUrl to "$name=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/$domainPart"
                    )
                }
            }
            return result
        }
    }

    private val activityScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val mainHandler = Handler(Looper.getMainLooper())

    private lateinit var rootLayout: LinearLayout
    private lateinit var toolbarLayout: LinearLayout
    private lateinit var hintBanner: TextView
    private lateinit var subtitleView: TextView
    private lateinit var modeToggleBtn: TextView
    private lateinit var confirmBtn: TextView
    private lateinit var progressBar: ProgressBar
    private lateinit var webContainer: FrameLayout
    private lateinit var primaryWebView: WebView
    private var popupWebView: WebView? = null

    private var desktopMode = DEFAULT_DESKTOP_MODE
    private var verifying = false
    private var detectedSessionReady = false
    private var cookiePollRunning = false
    private var lastVerifyError: String? = null

    private val cookiePollRunnable = object : Runnable {
        override fun run() {
            if (!cookiePollRunning || isFinishing || isDestroyed) return
            refreshDetectedSessionBanner()
            mainHandler.postDelayed(this, COOKIE_DETECT_POLL_MS)
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }

        buildUi()
        setupBackNavigation()

        // 每次进入前仅清理历史残留 QQ 域 Cookie，避免误复用到已解绑的旧会话（绝不触碰网易云 Cookie）
        clearQqWebViewCookiesOnly()

        primaryWebView = createIsolatedWebView(isPopup = false)
        webContainer.addView(
            primaryWebView,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        )
        primaryWebView.loadUrl(INITIAL_LOGIN_URL)
    }

    override fun onResume() {
        super.onResume()
        if (::primaryWebView.isInitialized) {
            primaryWebView.onResume()
            refreshDetectedSessionBanner()
        }
        popupWebView?.onResume()
        startLocalCookiePoll()
    }

    override fun onPause() {
        stopLocalCookiePoll()
        popupWebView?.onPause()
        if (::primaryWebView.isInitialized) {
            primaryWebView.onPause()
        }
        super.onPause()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        if (::primaryWebView.isInitialized) {
            applyWebViewInitialScale(primaryWebView)
        }
    }

    override fun onDestroy() {
        stopLocalCookiePoll()
        activityScope.cancel()
        clearQqWebViewCookiesOnly()
        destroyPopupWebView()
        if (::primaryWebView.isInitialized) {
            runCatching {
                primaryWebView.stopLoading()
                primaryWebView.clearCache(true)
                primaryWebView.clearHistory()
                primaryWebView.clearFormData()
                webContainer.removeView(primaryWebView)
                primaryWebView.destroy()
            }
        }
        super.onDestroy()
    }

    private fun buildUi() {
        rootLayout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#131316"))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }

        toolbarLayout = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#18181D"))
            setPadding(dp(12), dp(10), dp(12), dp(10))
        }

        val cancelBtn = TextView(this).apply {
            text = "取消"
            setTextColor(Color.parseColor("#D4D4D8"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            setPadding(dp(8), dp(8), dp(10), dp(8))
            minHeight = dp(44)
            gravity = Gravity.CENTER
            setOnClickListener { finishCancelled() }
        }

        val titleCol = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginStart = dp(4)
                marginEnd = dp(6)
            }
        }

        val titleView = TextView(this).apply {
            text = "QQ 音乐官方登录"
            setTextColor(Color.WHITE)
            setTypeface(null, Typeface.BOLD)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }

        subtitleView = TextView(this).apply {
            text = "登录后点击右上角「完成绑定」"
            setTextColor(Color.parseColor("#A1A1AA"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }

        titleCol.addView(titleView)
        titleCol.addView(subtitleView)

        modeToggleBtn = TextView(this).apply {
            text = if (desktopMode) "移动版" else "桌面版"
            setTextColor(Color.parseColor("#E4E4E7"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            setPadding(dp(10), dp(7), dp(10), dp(7))
            minHeight = dp(36)
            gravity = Gravity.CENTER
            background = GradientDrawable().apply {
                cornerRadius = dp(18).toFloat()
                setColor(Color.parseColor("#27272A"))
                setStroke(dp(1), Color.parseColor("#3F3F46"))
            }
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply {
                marginEnd = dp(8)
            }
            setOnClickListener { toggleUserAgentMode() }
        }

        confirmBtn = TextView(this).apply {
            text = "完成绑定"
            setTextColor(Color.WHITE)
            setTypeface(null, Typeface.BOLD)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            setPadding(dp(14), dp(8), dp(14), dp(8))
            minHeight = dp(36)
            gravity = Gravity.CENTER
            background = buildConfirmButtonDrawable(highlighted = false)
            setOnClickListener { handleConfirmAndVerify() }
        }

        toolbarLayout.addView(cancelBtn)
        toolbarLayout.addView(titleCol)
        toolbarLayout.addView(modeToggleBtn)
        toolbarLayout.addView(confirmBtn)

        progressBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            visibility = View.GONE
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                dp(3)
            )
        }

        hintBanner = TextView(this).apply {
            text = "点击网页右上角「登录」，推荐在弹窗左下角用「密码登录」或用另一台设备扫码"
            setTextColor(Color.parseColor("#D4D4D8"))
            setBackgroundColor(Color.parseColor("#1F1F26"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            setPadding(dp(12), dp(6), dp(12), dp(6))
            maxLines = 2
            ellipsize = TextUtils.TruncateAt.END
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            )
        }

        webContainer = FrameLayout(this).apply {
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                0,
                1f
            )
            setBackgroundColor(Color.WHITE)
        }

        rootLayout.addView(toolbarLayout)
        rootLayout.addView(hintBanner)
        rootLayout.addView(progressBar)
        rootLayout.addView(webContainer)
        setContentView(rootLayout)

        ViewCompat.setOnApplyWindowInsetsListener(rootLayout) { _, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            toolbarLayout.setPadding(dp(12), bars.top + dp(8), dp(12), dp(8))
            webContainer.setPadding(0, 0, 0, bars.bottom)
            insets
        }
    }

    private fun buildConfirmButtonDrawable(highlighted: Boolean): GradientDrawable {
        return GradientDrawable().apply {
            cornerRadius = dp(18).toFloat()
            setColor(Color.parseColor(if (highlighted) "#10B981" else "#059669"))
        }
    }

    private fun setupBackNavigation() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val popup = popupWebView
                if (popup != null) {
                    if (popup.canGoBack()) {
                        popup.goBack()
                    } else {
                        destroyPopupWebView()
                    }
                    return
                }
                if (::primaryWebView.isInitialized && primaryWebView.canGoBack()) {
                    primaryWebView.goBack()
                    return
                }
                finishCancelled()
            }
        })
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createIsolatedWebView(isPopup: Boolean): WebView {
        val view = WebView(this)
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            cacheMode = WebSettings.LOAD_DEFAULT
            useWideViewPort = true
            loadWithOverviewMode = true
            setSupportZoom(true)
            builtInZoomControls = true
            displayZoomControls = false
            setSupportMultipleWindows(!isPopup)
            javaScriptCanOpenWindowsAutomatically = !isPopup
            textZoom = 100
            userAgentString = if (desktopMode) DESKTOP_USER_AGENT else MOBILE_USER_AGENT
        }
        applyWebViewInitialScale(view)
        runCatching {
            val cm = CookieManager.getInstance()
            cm.setAcceptCookie(true)
            cm.setAcceptThirdPartyCookies(view, true)
        }
        // 严禁调用 addJavascriptInterface，确保外部登录页无法访问 AlgerAndroid

        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                webView: WebView,
                request: WebResourceRequest
            ): Boolean {
                val uri = request.url ?: return true
                val rawUrl = uri.toString()
                if (isAllowedLoginNavigationUrl(rawUrl)) {
                    return false
                }
                val scheme = uri.scheme?.lowercase(Locale.ROOT).orEmpty()
                if (isAllowedAppLaunchScheme(scheme)) {
                    launchAllowedExternalApp(Intent(Intent.ACTION_VIEW, uri))
                    return true
                }
                if (scheme == "intent") {
                    tryLaunchAllowedIntentUri(rawUrl)
                    return true
                }
                // 拦截非白名单域名、App 下载跳转（qqmusic:// / market://）及危险协议
                return true
            }

            override fun onPageFinished(webView: WebView?, url: String?) {
                super.onPageFinished(webView, url)
                refreshDetectedSessionBanner()
            }
        }

        view.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(webView: WebView?, newProgress: Int) {
                if (newProgress in 1..99) {
                    progressBar.visibility = View.VISIBLE
                    progressBar.progress = newProgress
                } else {
                    progressBar.visibility = View.GONE
                }
            }

            override fun onCreateWindow(
                webView: WebView?,
                isDialog: Boolean,
                isUserGesture: Boolean,
                resultMsg: Message?
            ): Boolean {
                if (isPopup || resultMsg == null) return false
                destroyPopupWebView()
                val child = createIsolatedWebView(isPopup = true)
                popupWebView = child
                webContainer.addView(
                    child,
                    FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT
                    )
                )
                val transport = resultMsg.obj as? WebView.WebViewTransport ?: return false
                transport.webView = child
                resultMsg.sendToTarget()
                return true
            }

            override fun onCloseWindow(window: WebView?) {
                if (window != null && window === popupWebView) {
                    destroyPopupWebView()
                    refreshDetectedSessionBanner()
                }
            }
        }

        return view
    }

    private fun destroyPopupWebView() {
        val popup = popupWebView ?: return
        popupWebView = null
        runCatching {
            popup.stopLoading()
            popup.clearHistory()
            popup.clearFormData()
            webContainer.removeView(popup)
            popup.destroy()
        }
    }

    private fun launchAllowedExternalApp(intent: Intent) {
        runCatching {
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            startActivity(intent)
        }.onFailure {
            Toast.makeText(this, "未检测到对应客户端，可直接在当前页面登录", Toast.LENGTH_SHORT).show()
        }
    }

    private fun tryLaunchAllowedIntentUri(rawUrl: String) {
        runCatching {
            val parsed = Intent.parseUri(rawUrl, Intent.URI_INTENT_SCHEME)
            val pkg = parsed.`package`
            if (!isAllowedIntentPackage(pkg)) return
            parsed.component = null
            parsed.selector = null
            parsed.addCategory(Intent.CATEGORY_BROWSABLE)
            launchAllowedExternalApp(parsed)
        }
    }

    private fun toggleUserAgentMode() {
        if (verifying) return
        desktopMode = !desktopMode
        modeToggleBtn.text = if (desktopMode) "移动版" else "桌面版"
        destroyPopupWebView()
        primaryWebView.settings.userAgentString = if (desktopMode) DESKTOP_USER_AGENT else MOBILE_USER_AGENT
        applyWebViewInitialScale(primaryWebView)
        primaryWebView.loadUrl(INITIAL_LOGIN_URL)
        refreshDetectedSessionBanner()
    }

    private fun applyWebViewInitialScale(view: WebView) {
        if (desktopMode) {
            val dm = resources.displayMetrics
            val scale = computeDesktopInitialScalePercent(dm.widthPixels, dm.heightPixels)
            view.setInitialScale(scale)
        } else {
            view.setInitialScale(0)
        }
    }

    private fun startLocalCookiePoll() {
        if (cookiePollRunning) return
        cookiePollRunning = true
        mainHandler.removeCallbacks(cookiePollRunnable)
        mainHandler.postDelayed(cookiePollRunnable, COOKIE_DETECT_POLL_MS)
    }

    private fun stopLocalCookiePoll() {
        cookiePollRunning = false
        mainHandler.removeCallbacks(cookiePollRunnable)
    }

    private fun readCurrentWhitelistedQqCookie(): String {
        return runCatching {
            val cm = CookieManager.getInstance()
            cm.flush()
            val rawList = QQ_COOKIE_READ_URLS.map { url -> cm.getCookie(url) }
            extractWhitelistedQqCookie(rawList)
        }.getOrDefault("")
    }

    private fun refreshDetectedSessionBanner() {
        if (verifying) return
        val ready = readCurrentWhitelistedQqCookie().isNotEmpty()
        val becameReady = ready && !detectedSessionReady
        detectedSessionReady = ready
        if (becameReady) {
            lastVerifyError = null
        }
        val stickyError = lastVerifyError
        if (stickyError != null && ready) {
            subtitleView.text = stickyError
            subtitleView.setTextColor(Color.parseColor("#FB7185"))
            confirmBtn.background = buildConfirmButtonDrawable(highlighted = true)
            return
        }
        if (ready) {
            subtitleView.text = "已检测到登录态，点击右侧「完成绑定」"
            subtitleView.setTextColor(Color.parseColor("#34D399"))
            confirmBtn.background = buildConfirmButtonDrawable(highlighted = true)
            hintBanner.text = "已检测到 QQ 音乐登录会话，点击右上角绿色「完成绑定」即可核验保存"
            hintBanner.setTextColor(Color.parseColor("#6EE7B7"))
            hintBanner.setBackgroundColor(Color.parseColor("#064E3B"))
        } else {
            subtitleView.text = "登录后点击右上角「完成绑定」"
            subtitleView.setTextColor(Color.parseColor("#A1A1AA"))
            confirmBtn.background = buildConfirmButtonDrawable(highlighted = false)
            hintBanner.text = if (desktopMode) {
                "点击网页右上角「登录」，推荐在弹窗左下角用「密码登录」或用另一台设备扫码"
            } else {
                "移动版一键登录可能跳去系统浏览器，建议点右上角切回「桌面版」使用密码登录或扫码"
            }
            hintBanner.setTextColor(Color.parseColor("#D4D4D8"))
            hintBanner.setBackgroundColor(Color.parseColor("#1F1F26"))
        }
    }

    private fun handleConfirmAndVerify() {
        if (verifying) return
        val cookieStr = readCurrentWhitelistedQqCookie()
        if (cookieStr.isEmpty()) {
            subtitleView.text = "未检测到登录态，请先在下方网页完成登录"
            subtitleView.setTextColor(Color.parseColor("#FBBF24"))
            Toast.makeText(this, "尚未检测到 QQ 音乐登录态，请先完成登录", Toast.LENGTH_SHORT).show()
            return
        }

        lastVerifyError = null
        verifying = true
        confirmBtn.isEnabled = false
        confirmBtn.text = "核验中..."
        subtitleView.text = "正在核验 QQ 音乐账号会话..."
        subtitleView.setTextColor(Color.parseColor("#FBBF24"))

        activityScope.launch {
            val (statusCode, bodyJson) = withContext(Dispatchers.IO) {
                runCatching {
                    val proxy = PlatformAuthProxy.createForProduction(NaiwaApp.instance.unblockEngine)
                    proxy.handle("/bind/qq/profile", mapOf("cookie" to cookieStr))
                }.getOrElse {
                    503 to """{"code":503,"status":"error","verified":false,"message":"网络异常，核验 QQ 会话失败，请稍后重试"}"""
                }
            }

            val parsed = runCatching { JsonParser.parseString(bodyJson).asJsonObject }.getOrNull()
            val verified = statusCode == 200 &&
                parsed?.get("code")?.asInt == 200 &&
                parsed.get("verified")?.asBoolean == true &&
                parsed.get("profile")?.isJsonObject == true &&
                !parsed.get("cookie")?.asString.isNullOrBlank()

            if (parsed != null && verified) {
                val resultJson = JsonObject().apply {
                    addProperty("status", "verified")
                    add("profile", parsed.getAsJsonObject("profile"))
                    addProperty("cookie", parsed.get("cookie").asString)
                }
                clearQqWebViewCookiesOnly()
                setResult(RESULT_OK, Intent().putExtra(EXTRA_RESULT_JSON, resultJson.toString()))
                finish()
                return@launch
            }

            val errMsg = parsed?.get("message")?.takeIf { !it.isJsonNull }?.asString?.trim()
                ?.takeIf { it.isNotEmpty() }
                ?: "登录态核验未通过，请确认已在页面内完成登录并重试"
            verifying = false
            lastVerifyError = errMsg
            confirmBtn.isEnabled = true
            confirmBtn.text = "完成绑定"
            subtitleView.text = errMsg
            subtitleView.setTextColor(Color.parseColor("#FB7185"))
            hintBanner.text = errMsg
            hintBanner.setTextColor(Color.parseColor("#FDA4AF"))
            hintBanner.setBackgroundColor(Color.parseColor("#4C0519"))
            Toast.makeText(this@QqWebLoginActivity, errMsg, Toast.LENGTH_LONG).show()
        }
    }

    private fun clearQqWebViewCookiesOnly() {
        runCatching {
            val cm = CookieManager.getInstance()
            for (url in QQ_COOKIE_CLEANUP_URLS) {
                val raw = cm.getCookie(url)
                val directives = buildQqCookieExpireDirectives(url, raw)
                for ((targetUrl, header) in directives) {
                    cm.setCookie(targetUrl, header)
                }
            }
            cm.flush()
        }
    }

    private fun finishCancelled() {
        clearQqWebViewCookiesOnly()
        val cancelJson = JsonObject().apply {
            addProperty("status", "cancelled")
        }
        setResult(RESULT_CANCELED, Intent().putExtra(EXTRA_RESULT_JSON, cancelJson.toString()))
        finish()
    }

    private fun dp(value: Int): Int {
        return TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value.toFloat(),
            resources.displayMetrics
        ).toInt()
    }
}
