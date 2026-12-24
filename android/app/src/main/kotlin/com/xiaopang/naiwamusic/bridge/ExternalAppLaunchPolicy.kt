package com.xiaopang.naiwamusic.bridge

/**
 * Pure launch routing policy for external app URLs invoked by the WebView bridge.
 *
 * Security & UX invariants:
 * - Only allows the explicit scheme allowlist.
 * - Bare `mqqapi://` MUST ONLY target Mobile QQ (`com.tencent.mobileqq`) launcher home
 *   and NEVER fall back to implicit `ACTION_VIEW`, app stores, download pages, or QQ Music.
 * - Bare `orpheus://` retains direct NetEase Cloud Music home launch.
 * - All other allowed URLs (including `bilibili://`, `https://`, non-bare deep links) keep
 *   existing implicit-first behavior.
 */
object ExternalAppLaunchPolicy {
    const val PKG_NETEASE_CLOUDMUSIC = "com.netease.cloudmusic"
    const val PKG_MOBILE_QQ = "com.tencent.mobileqq"
    const val PKG_BILIBILI = "tv.danmaku.bili"
    const val PKG_QQ_MUSIC = "com.tencent.qqmusic"

    const val TOAST_MOBILE_QQ_FALLBACK =
        "未能直接打开手机 QQ，请手动打开手机 QQ（企鹅图标）并使用扫一扫"
    const val TOAST_NETEASE_FALLBACK =
        "未检测到网易云音乐，可先保存二维码后手动打开扫一扫"
    const val TOAST_GENERIC_FALLBACK =
        "未检测到对应 App，可先保存二维码后打开扫一扫"

    private val ALLOWED_SCHEMES = setOf("https", "http", "orpheus", "bilibili", "mqqapi", "qqmusic")
    private val SCHEME_PREFIX_REGEX = Regex("^([a-zA-Z][a-zA-Z0-9+.-]*):")

    enum class DispatchOutcome {
        IGNORED,
        LAUNCHED_PACKAGE_HOME,
        LAUNCHED_IMPLICIT,
        FALLBACK_TOAST_SHOWN
    }

    fun extractAllowedScheme(rawUrl: String): String? {
        val raw = rawUrl.trim()
        if (raw.isEmpty()) return null
        val match = SCHEME_PREFIX_REGEX.find(raw) ?: return null
        val scheme = match.groupValues[1].lowercase()
        return if (ALLOWED_SCHEMES.contains(scheme)) scheme else null
    }

    fun dispatch(
        rawUrl: String,
        launchPackageHome: (packageName: String) -> Boolean,
        launchImplicitView: (url: String) -> Boolean,
        showToast: (message: String) -> Unit
    ): DispatchOutcome {
        val raw = rawUrl.trim()
        val scheme = extractAllowedScheme(raw) ?: return DispatchOutcome.IGNORED

        if (raw.equals("orpheus://", ignoreCase = true)) {
            return if (launchPackageHome(PKG_NETEASE_CLOUDMUSIC)) {
                DispatchOutcome.LAUNCHED_PACKAGE_HOME
            } else {
                showToast(TOAST_NETEASE_FALLBACK)
                DispatchOutcome.FALLBACK_TOAST_SHOWN
            }
        }

        if (raw.equals("mqqapi://", ignoreCase = true)) {
            return if (launchPackageHome(PKG_MOBILE_QQ)) {
                DispatchOutcome.LAUNCHED_PACKAGE_HOME
            } else {
                showToast(TOAST_MOBILE_QQ_FALLBACK)
                DispatchOutcome.FALLBACK_TOAST_SHOWN
            }
        }

        if (launchImplicitView(raw)) {
            return DispatchOutcome.LAUNCHED_IMPLICIT
        }

        if (scheme != "http" && scheme != "https") {
            val fallbackPackage = when (scheme) {
                "orpheus" -> PKG_NETEASE_CLOUDMUSIC
                "bilibili" -> PKG_BILIBILI
                "mqqapi" -> PKG_MOBILE_QQ
                "qqmusic" -> PKG_QQ_MUSIC
                else -> null
            }
            if (fallbackPackage != null && launchPackageHome(fallbackPackage)) {
                return DispatchOutcome.LAUNCHED_PACKAGE_HOME
            }
            showToast(TOAST_GENERIC_FALLBACK)
            return DispatchOutcome.FALLBACK_TOAST_SHOWN
        }

        return DispatchOutcome.IGNORED
    }
}
