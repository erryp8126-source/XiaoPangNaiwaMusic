package com.xiaopang.naiwamusic.server

import com.google.gson.Gson
import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder
import java.util.Locale
import java.util.concurrent.TimeUnit

/**
 * 第三方平台（B 站 / QQ 音乐）安全绑定与资源读取代理
 * - 所有外发请求强制受 SafeHttpGuard.PLATFORM_AUTH_ALLOWED_DOMAINS 白名单与公网 DNS 约束
 * - 绝不在日志或响应错误中回显敏感 Cookie / qrsig / p_skey
 */
class PlatformAuthProxy internal constructor(
    private val qqPostExecutor: ((url: String, jsonBody: String, headers: Map<String, String>) -> String)? = null,
    private val mediaProbeChecker: ((url: String, expectedDurationMs: Long, bitrateBps: Int) -> Boolean)? = null,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
    private val qqHttpExecutor: ((Request) -> QqHttpResponse)? = null,
    private val sleepMs: (Long) -> Unit = { ms -> if (ms > 0L) Thread.sleep(ms) }
) {
    constructor() : this(null, null, { System.currentTimeMillis() }, null, { ms -> if (ms > 0L) Thread.sleep(ms) })

    internal data class QqHttpResponse(
        val statusCode: Int,
        val contentType: String = "",
        val bodyBytes: ByteArray = ByteArray(0),
        val setCookies: List<String> = emptyList()
    )

    internal enum class QqAuthVerifyOutcome {
        VERIFIED,
        EXPIRED,
        RETRYABLE_UNVERIFIED
    }

    internal data class QqAuthVerifyResult(
        val outcome: QqAuthVerifyOutcome,
        val reason: String,
        val httpStatus: Int,
        val message: String,
        val upstreamStatus: Int? = null,
        val verifiedNickname: String = "",
        val verifiedAvatar: String = ""
    )

    internal fun hasMediaProbeChecker(): Boolean = mediaProbeChecker != null

    companion object {
        internal const val MAX_QQ_UNBLOCK_TOTAL_MS = 6_000L
        private const val MIN_QQ_UNBLOCK_TOTAL_MS = 1_000L
        internal const val MAX_QQ_POLL_VERIFY_BUDGET_MS = 10_000L
        internal const val QQ_VERIFY_RETRY_BACKOFF_MS = 250L
        internal const val QQ_VERIFY_RETRY_MIN_REMAINING_MS = 2_500L
        internal const val MAX_QQ_VERIFY_ATTEMPTS_ON_POLL = 2
        private const val QQ_VERIFY_CALL_TIMEOUT_MAX_MS = 5_000L
        private const val QQ_VERIFY_CALL_TIMEOUT_MIN_MS = 1_500L

        fun createForProduction(unblockEngine: MusicUnblockEngine): PlatformAuthProxy =
            createForProduction(unblockEngine, null, { System.currentTimeMillis() })

        internal fun createForProduction(
            unblockEngine: MusicUnblockEngine,
            qqPostExecutor: ((url: String, jsonBody: String, headers: Map<String, String>) -> String)? = null,
            clockMs: () -> Long = { System.currentTimeMillis() }
        ): PlatformAuthProxy = PlatformAuthProxy(
            qqPostExecutor = qqPostExecutor,
            mediaProbeChecker = { url, expectedDurationMs, bitrateBps ->
                unblockEngine.checkStrictAudioUrlWithBridgeCache(
                    url = url,
                    expectedDurationMs = expectedDurationMs,
                    bitrateBps = bitrateBps
                )
            },
            clockMs = clockMs
        )

        private const val BROWSER_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
        private const val BILIBILI_REFERER = "https://www.bilibili.com/"
        private const val QQ_REFERER = "https://y.qq.com/"
        private const val QQ_PTLOGIN_REFERER = "https://xui.ptlogin2.qq.com/"
        private const val MAX_QQ_SIG_HOPS = 5
        private const val MAX_QQ_VKEY_ATTEMPTS = 3
        // Rank one bounded metadata page. This does not increase the playback request budget.
        private const val QQ_BOUND_SEARCH_LIMIT = 20
        private const val QQ_DEFAULT_SIP = "https://ws.stream.qqmusic.qq.com/"

        private val QQ_SONG_MID_REGEX = Regex("^[A-Za-z0-9]{6,32}$")
        private val STRICT_INT_REGEX = Regex("^-?\\d+$")
        private val QQ_AUTH_EXPIRED_CODES = setOf(1000, 1001, 2000, 400001)
        private val QQ_UNKNOWN_ARTIST_NAMES = setOf(
            "未知歌手", "未知", "unknown", "unknown artist", "various artists", "群星", "va", "none", "null"
        )
        private val QQ_TRIAL_PURL_REGEX = Regex(
            """(?:^|[/?&_=-])(?:audition|shiting|preview|trylisten|try_listen|free_trial|viptip|vip_tip)(?:[/?&_=.-]|$)""",
            RegexOption.IGNORE_CASE
        )

        private val BILIBILI_KEYS = listOf("SESSDATA", "bili_jct", "DedeUserID", "DedeUserID__ckMd5")
        private val QQ_COOKIE_KEYS = listOf(
            "uin",
            "p_uin",
            "qm_keyst",
            "qqmusic_key",
            "p_skey",
            "skey",
            "pt4_token",
            "tmeLoginType",
            "euin"
        )
        private val QQ_AUTH_KEYS = setOf("qm_keyst", "qqmusic_key", "p_skey", "skey", "pt4_token")
        private val QQ_UNSUPPORTED_OR_DOWNLOAD_REGEX = Regex(
            """(?:暂不支持|不支持(?:扫码|该登录|当前|此方式)|下载\s*qq\s*音乐|请下载\s*qq|前往.*客户端|下载客户端)""",
            RegexOption.IGNORE_CASE
        )
        private val QQ_EXPLICIT_SECURITY_REJECT_REGEX = Regex(
            """(?:access\s+denied|403\s+forbidden|安全校验(?:未通过|拦截|拒绝|失败)|风控(?:拦截|限制)|安全拦截|禁止登录|异常登录|风险拦截)""",
            RegexOption.IGNORE_CASE
        )
        private val QQ_HTML_MARKER_REGEX = Regex(
            """<!doctype\s+html|<html\b|<head\b|<body\b|<script\b|<div\b""",
            RegexOption.IGNORE_CASE
        )
        private val RETRYABLE_POLL_REASONS = setOf(
            "network_error",
            "rate_limited",
            "service_unavailable",
            "empty_response",
            "http_error"
        )

        data class QqPtuiResult(
            val status: String,
            val code: String,
            val redirectUrl: String,
            val nickname: String,
            val message: String,
            val reason: String = ""
        )

        /**
         * 严格结构化解析顶级 `ptuiCB('arg0','arg1',...)` 回调：
         * - 必须整段为 `ptuiCB(...)`（允许前后空白与单个可选末尾分号），拒绝从任意 HTML/脚本中提取
         * - 参数逐字符状态机解析，正确支持引号内的括号、逗号与转义引号
         * - 至少包含 5 个合法单引号字符串参数，拒绝尾随垃圾或未闭合引号
         */
        internal fun parseQqPtuiArgs(rawText: String): List<String>? {
            var trimmed = rawText.trim()
            if (trimmed.endsWith(";")) {
                trimmed = trimmed.dropLast(1).trimEnd()
            }
            if (!trimmed.startsWith("ptuiCB(") || !trimmed.endsWith(")")) return null
            val innerStart = "ptuiCB(".length
            val innerEnd = trimmed.length - 1
            if (innerEnd <= innerStart) return null

            val args = ArrayList<String>(6)
            var i = innerStart
            while (i < innerEnd) {
                while (i < innerEnd && trimmed[i].isWhitespace()) i++
                if (i >= innerEnd) return null
                if (trimmed[i] != '\'') return null
                i++ // consume opening single quote
                val sb = StringBuilder()
                var closed = false
                while (i < innerEnd) {
                    val ch = trimmed[i]
                    if (ch == '\\' && i + 1 < innerEnd) {
                        val next = trimmed[i + 1]
                        when (next) {
                            '\'' -> sb.append('\'')
                            '\\' -> sb.append('\\')
                            'n' -> sb.append('\n')
                            'r' -> sb.append('\r')
                            't' -> sb.append('\t')
                            else -> sb.append(next)
                        }
                        i += 2
                        continue
                    }
                    if (ch == '\'') {
                        closed = true
                        i++ // consume closing single quote
                        break
                    }
                    sb.append(ch)
                    i++
                }
                if (!closed) return null
                args.add(sb.toString())
                while (i < innerEnd && trimmed[i].isWhitespace()) i++
                if (i == innerEnd) break
                if (trimmed[i] != ',') return null
                i++ // consume comma
                while (i < innerEnd && trimmed[i].isWhitespace()) i++
                if (i == innerEnd) return null // trailing comma not allowed
            }
            return if (args.size in 5..8) args else null
        }

        internal fun detectValidQrImageMime(contentType: String?, bytes: ByteArray): String? {
            if (bytes.size < 32 || bytes.size > 2 * 1024 * 1024) return null
            val ct = contentType?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT).orEmpty()
            if (ct.isNotEmpty() && (
                    ct.startsWith("text/") ||
                        ct.contains("html") ||
                        ct.contains("json") ||
                        ct.contains("xml") ||
                        ct.contains("javascript")
                    )
            ) {
                return null
            }
            val isPng = bytes.size >= 8 &&
                bytes[0] == 0x89.toByte() && bytes[1] == 0x50.toByte() &&
                bytes[2] == 0x4E.toByte() && bytes[3] == 0x47.toByte() &&
                bytes[4] == 0x0D.toByte() && bytes[5] == 0x0A.toByte() &&
                bytes[6] == 0x1A.toByte() && bytes[7] == 0x0A.toByte()
            if (isPng) return "image/png"
            val isJpeg = bytes.size >= 3 &&
                bytes[0] == 0xFF.toByte() && bytes[1] == 0xD8.toByte() && bytes[2] == 0xFF.toByte()
            if (isJpeg) return "image/jpeg"
            val isGif = bytes.size >= 6 &&
                bytes[0] == 0x47.toByte() && bytes[1] == 0x49.toByte() &&
                bytes[2] == 0x46.toByte() && bytes[3] == 0x38.toByte()
            if (isGif) return "image/gif"
            val isWebp = bytes.size >= 12 &&
                bytes[0] == 0x52.toByte() && bytes[1] == 0x49.toByte() &&
                bytes[2] == 0x46.toByte() && bytes[3] == 0x46.toByte() &&
                bytes[8] == 0x57.toByte() && bytes[9] == 0x45.toByte() &&
                bytes[10] == 0x42.toByte() && bytes[11] == 0x50.toByte()
            if (isWebp) return "image/webp"
            return null
        }

        internal fun sanitizeBilibiliCookieHeader(rawCookie: String?): String {
            val trimmed = rawCookie?.trim().orEmpty()
            if (trimmed.isEmpty()) return ""
            val rawJar = LinkedHashMap<String, String>()
            trimmed.split(';').forEach { part ->
                val idx = part.indexOf('=')
                if (idx > 0) {
                    val k = part.substring(0, idx).trim()
                    val v = part.substring(idx + 1).trim()
                    if (k.isNotEmpty() && v.isNotEmpty() &&
                        !k.contains('\r') && !k.contains('\n') &&
                        !v.contains('\r') && !v.contains('\n')
                    ) {
                        rawJar[k] = v
                    }
                }
            }
            val filtered = LinkedHashMap<String, String>()
            for (key in BILIBILI_KEYS) {
                val matched = rawJar.entries.firstOrNull { it.key.equals(key, ignoreCase = true) }
                if (matched != null && matched.value.isNotEmpty()) {
                    filtered[key] = matched.value
                }
            }
            return formatCookieMap(filtered)
        }

        internal fun computeQqPtqrToken(qrsig: String): Int {
            var e = 0
            for (ch in qrsig) {
                e += (e shl 5) + ch.code
            }
            return e and 2147483647
        }

        private data class QqVkeyOutcome(
            val url: String? = null,
            val br: Int = 320_000,
            val authExpired: Boolean = false
        )

        internal fun isValidQqSongMid(raw: String?): Boolean {
            val trimmed = raw?.trim().orEmpty()
            if (!QQ_SONG_MID_REGEX.matches(trimmed)) return false
            // 严格要求至少包含一个 ASCII 字母，避免把纯数字网易云 ID 或序号误当成 QQ songmid
            return trimmed.any { it in 'A'..'Z' || it in 'a'..'z' }
        }

        internal fun validateSafeQqMediaUrl(sipRaw: String?, purlRaw: String?): String? {
            val purl = purlRaw?.trim().orEmpty()
            if (purl.isEmpty()) return null
            if (purl.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7F || it == '@' } || purl.contains("..")) {
                return null
            }
            val fileUpper = purl.substringBefore('?').substringAfterLast('/').uppercase(Locale.ROOT)
            if (fileUpper.startsWith("RS01") || fileUpper.startsWith("RS02") || fileUpper.startsWith("R400")) {
                return null
            }
            if (QQ_TRIAL_PURL_REGEX.containsMatchIn(purl)) {
                return null
            }
            val candidate = if (
                purl.startsWith("http://", ignoreCase = true) ||
                purl.startsWith("https://", ignoreCase = true) ||
                purl.startsWith("//")
            ) {
                upgradeHttps(purl)
            } else {
                val baseSipRaw = sipRaw?.trim()?.takeIf { it.isNotEmpty() } ?: QQ_DEFAULT_SIP
                val baseSip = upgradeHttps(baseSipRaw)
                val parsedSip = SafeHttpGuard.validateStrictProbeUrlSyntax(baseSip) ?: return null
                val sipHost = parsedSip.host ?: return null
                if (!SafeHttpGuard.isAllowedDomain(sipHost, SafeHttpGuard.QQ_MEDIA_ALLOWED_DOMAINS)) return null
                "${baseSip.trimEnd('/')}/${purl.trimStart('/')}"
            }
            val parsed = SafeHttpGuard.validateStrictProbeUrlSyntax(candidate) ?: return null
            val host = parsed.host ?: return null
            if (!SafeHttpGuard.isAllowedDomain(host, SafeHttpGuard.QQ_MEDIA_ALLOWED_DOMAINS)) return null
            return candidate
        }

        internal fun selectQqBoundCandidates(
            songList: JsonArray?,
            targetTitle: String,
            targetArtists: String,
            expectedDurationMs: Long,
            strictSameRecording: Boolean = false
        ): List<JsonObject> {
            if (songList == null || songList.size() == 0) return emptyList()
            val hasTargetArtists = targetArtists.isNotBlank()
            val rawItems = (0 until minOf(QQ_BOUND_SEARCH_LIMIT, songList.size())).mapNotNull { idx ->
                // A malformed entry must not discard the rest of the page.
                val obj = songList[idx].takeIf { it.isJsonObject }?.asJsonObject ?: return@mapNotNull null
                if (listOf("name", "title", "subtitle", "mid").any { key ->
                        val value = obj.get(key)
                        value != null && !value.isJsonNull && (!value.isJsonPrimitive || !value.asJsonPrimitive.isString)
                    }) return@mapNotNull null
                val baseTitle = obj.get("name")?.takeUnless { it.isJsonNull }?.asString?.trim()?.takeIf { it.isNotEmpty() }
                    ?: obj.get("title")?.takeUnless { it.isJsonNull }?.asString?.trim()?.takeIf { it.isNotEmpty() }
                    ?: return@mapNotNull null
                val subtitle = obj.get("subtitle")?.takeUnless { it.isJsonNull }?.asString?.trim().orEmpty()
                val title = if (subtitle.isNotEmpty() && !baseTitle.contains(subtitle, ignoreCase = true)) {
                    "$baseTitle ($subtitle)"
                } else baseTitle
                val singerNames = obj.get("singer")?.takeIf { it.isJsonArray }?.asJsonArray?.mapNotNull { s ->
                    s.takeIf { it.isJsonObject }?.asJsonObject?.get("name")
                        ?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isString }?.asString?.trim()
                        ?.takeIf { it.isNotEmpty() && it.lowercase(Locale.ROOT) !in QQ_UNKNOWN_ARTIST_NAMES }
                }.orEmpty()
                if (hasTargetArtists && singerNames.isEmpty()) return@mapNotNull null
                val interval = obj.get("interval")?.takeUnless { it.isJsonNull }
                val intervalSec = if (interval == null) 0L else interval.takeIf { it.isJsonPrimitive }
                    ?.asString?.toLongOrNull()?.takeIf { it in 0L..86_400L } ?: return@mapNotNull null
                if (strictSameRecording) {
                    if (expectedDurationMs >= 90_000L && intervalSec <= 0L) return@mapNotNull null
                    val pay = obj.get("pay")?.takeUnless { it.isJsonNull }
                    if (pay != null && !pay.isJsonObject) return@mapNotNull null
                    val flag = pay?.asJsonObject?.get("payplay")?.takeUnless { it.isJsonNull }
                    val payPlay = if (flag == null) 0 else flag.takeIf { it.isJsonPrimitive }
                        ?.asString?.toIntOrNull() ?: return@mapNotNull null
                    if (expectedDurationMs >= 90_000L && payPlay > 0 && intervalSec in 1L..59L) {
                        return@mapNotNull null
                    }
                }
                obj to MusicUnblockEngine.TrackCandidate(title, singerNames.joinToString(" "), intervalSec * 1000L)
            }
            return MusicUnblockEngine.rankCandidatesWithDiagnostics(
                items = rawItems,
                targetTitle = targetTitle,
                targetArtists = targetArtists,
                expectedDurationMs = expectedDurationMs,
                allowVersionFallback = !strictSameRecording,
                strictSecondaryMatch = strictSameRecording,
                requireSameRecording = strictSameRecording
            ) { it.second }.ranked.map { it.item.first }
        }

        internal fun inferQqBitrateFromPurl(purl: String): Int {
            val file = purl.substringBefore('?').substringAfterLast('/').uppercase(Locale.ROOT)
            return when {
                file.startsWith("F000") || file.endsWith(".FLAC") -> 999_000
                file.startsWith("M800") -> 320_000
                file.startsWith("M500") || file.startsWith("C400") || file.startsWith("C200") ||
                    file.startsWith("C100") || file.startsWith("O400") || file.endsWith(".M4A") -> 128_000
                else -> 320_000
            }
        }

        internal fun parseQqPtuiCB(rawText: String, httpStatus: Int = 200): QqPtuiResult {
            if (httpStatus == 429) {
                return QqPtuiResult(
                    status = "error",
                    code = "http_429",
                    redirectUrl = "",
                    nickname = "",
                    message = "QQ 登录服务当前访问受限，请稍后重试",
                    reason = "rate_limited"
                )
            }
            if (httpStatus in 500..599) {
                return QqPtuiResult(
                    status = "error",
                    code = "http_$httpStatus",
                    redirectUrl = "",
                    nickname = "",
                    message = "QQ 登录服务暂时不可用，请稍后重试",
                    reason = "service_unavailable"
                )
            }
            if (httpStatus !in 200..299) {
                if (httpStatus == 403 && QQ_EXPLICIT_SECURITY_REJECT_REGEX.containsMatchIn(rawText)) {
                    return QqPtuiResult(
                        status = "risk_control",
                        code = "http_403",
                        redirectUrl = "",
                        nickname = "",
                        message = "QQ 安全校验拒绝了本次扫码请求，请稍后再试",
                        reason = "security_rejected"
                    )
                }
                return QqPtuiResult(
                    status = "error",
                    code = "http_$httpStatus",
                    redirectUrl = "",
                    nickname = "",
                    message = "QQ 登录状态查询异常，请稍后重试",
                    reason = "http_error"
                )
            }

            val trimmed = rawText.trim()
            if (trimmed.isEmpty()) {
                return QqPtuiResult(
                    status = "error",
                    code = "empty",
                    redirectUrl = "",
                    nickname = "",
                    message = "QQ 登录服务返回空响应，请稍后重试",
                    reason = "empty_response"
                )
            }

            val args = parseQqPtuiArgs(trimmed)
            if (args == null) {
                if (QQ_UNSUPPORTED_OR_DOWNLOAD_REGEX.containsMatchIn(trimmed)) {
                    return QqPtuiResult(
                        status = "error",
                        code = "unsupported",
                        redirectUrl = "",
                        nickname = "",
                        message = "当前 QQ 扫码登录通道暂不支持或跳转到了客户端下载提示",
                        reason = "qr_unsupported_or_download_required"
                    )
                }
                if (QQ_EXPLICIT_SECURITY_REJECT_REGEX.containsMatchIn(trimmed)) {
                    return QqPtuiResult(
                        status = "risk_control",
                        code = "rejected",
                        redirectUrl = "",
                        nickname = "",
                        message = "QQ 安全校验拒绝了本次扫码请求，请稍后再试",
                        reason = "security_rejected"
                    )
                }
                if (QQ_HTML_MARKER_REGEX.containsMatchIn(trimmed)) {
                    return QqPtuiResult(
                        status = "error",
                        code = "unexpected_html",
                        redirectUrl = "",
                        nickname = "",
                        message = "QQ 登录服务返回了非预期页面，请稍后重试",
                        reason = "unexpected_html"
                    )
                }
                return QqPtuiResult(
                    status = "error",
                    code = "invalid",
                    redirectUrl = "",
                    nickname = "",
                    message = "QQ 登录回调格式异常，请刷新二维码后重试",
                    reason = "invalid_callback"
                )
            }

            val code = args.getOrNull(0)?.trim().orEmpty()
            val redirectUrl = args.getOrNull(2)?.trim().orEmpty()
            val rawMsg = args.getOrNull(4)?.trim().orEmpty()
            val nickname = args.getOrNull(5)?.trim().orEmpty()

            return when (code) {
                "66" -> QqPtuiResult("waiting", code, "", "", "等待使用手机 QQ 扫码", "waiting")
                "67" -> QqPtuiResult("scanned", code, "", nickname, "已扫码，请在手机 QQ 上确认授权", "scanned")
                "65" -> QqPtuiResult("expired", code, "", "", "二维码已过期，请点击刷新", "qr_expired")
                "68" -> QqPtuiResult("rejected", code, "", "", "您已在手机 QQ 中取消授权", "user_cancelled")
                "0" -> {
                    val safeRedirect = SafeHttpGuard.validateUrlSyntax(
                        redirectUrl,
                        SafeHttpGuard.QQ_AUTH_ALLOWED_DOMAINS,
                        requireHttps = true
                    )
                    if (safeRedirect == null) {
                        QqPtuiResult(
                            status = "error",
                            code = "invalid_redirect",
                            redirectUrl = "",
                            nickname = "",
                            message = "QQ 登录回调缺少可信跳转地址，请刷新重试",
                            reason = "invalid_callback"
                        )
                    } else {
                        QqPtuiResult("confirmed", code, redirectUrl, nickname, "QQ 扫码成功，正在核验授权状态", "confirmed")
                    }
                }
                else -> when {
                    QQ_UNSUPPORTED_OR_DOWNLOAD_REGEX.containsMatchIn(rawMsg) -> QqPtuiResult(
                        status = "error",
                        code = code.ifEmpty { "unknown" },
                        redirectUrl = "",
                        nickname = "",
                        message = "当前 QQ 扫码登录通道暂不支持或要求前往官方客户端",
                        reason = "qr_unsupported_or_download_required"
                    )
                    QQ_EXPLICIT_SECURITY_REJECT_REGEX.containsMatchIn(rawMsg) -> QqPtuiResult(
                        status = "risk_control",
                        code = code.ifEmpty { "unknown" },
                        redirectUrl = "",
                        nickname = "",
                        message = "QQ 安全校验暂未放行本次扫码，请稍后再试",
                        reason = "security_rejected"
                    )
                    else -> QqPtuiResult(
                        status = "error",
                        code = code.ifEmpty { "unknown" },
                        redirectUrl = "",
                        nickname = "",
                        message = "QQ 登录返回了未识别状态，请刷新二维码后重试",
                        reason = "unknown_pt_code"
                    )
                }
            }
        }

        internal fun extractBilibiliCookieMap(
            setCookies: List<String>,
            redirectUrl: String?
        ): Map<String, String> {
            val jar = LinkedHashMap<String, String>()
            parseSetCookiesInto(setCookies, jar)
            if (!redirectUrl.isNullOrBlank()) {
                val qIdx = redirectUrl.indexOf('?')
                if (qIdx >= 0) {
                    val query = redirectUrl.substring(qIdx + 1).substringBefore('#')
                    for (pair in query.split('&')) {
                        val eq = pair.indexOf('=')
                        if (eq <= 0) continue
                        val k = runCatching { URLDecoder.decode(pair.substring(0, eq), "UTF-8") }.getOrDefault("")
                        val v = runCatching { URLDecoder.decode(pair.substring(eq + 1), "UTF-8") }.getOrDefault("")
                        if (k in BILIBILI_KEYS && v.isNotBlank() && !jar.containsKey(k)) {
                            jar[k] = v
                        }
                    }
                }
            }
            val filtered = LinkedHashMap<String, String>()
            for (k in BILIBILI_KEYS) {
                val v = jar[k]
                if (!v.isNullOrBlank()) filtered[k] = v
            }
            return filtered
        }

        internal fun extractQqCookieMap(
            setCookies: List<String>,
            existingCookie: String? = null
        ): Map<String, String> {
            val rawJar = LinkedHashMap<String, String>()
            if (!existingCookie.isNullOrBlank()) {
                for (part in existingCookie.split(';')) {
                    val trimmed = part.trim()
                    val eq = trimmed.indexOf('=')
                    if (eq <= 0) continue
                    val k = trimmed.substring(0, eq).trim()
                    val v = trimmed.substring(eq + 1).trim()
                    if (k.isNotEmpty() && v.isNotEmpty()) {
                        rawJar[k] = v
                    }
                }
            }
            parseSetCookiesInto(setCookies, rawJar)
            val filtered = LinkedHashMap<String, String>()
            for (key in QQ_COOKIE_KEYS) {
                val matchedEntry = rawJar.entries.firstOrNull { it.key.equals(key, ignoreCase = true) }
                val value = matchedEntry?.value?.trim().orEmpty()
                if (value.isNotEmpty()) {
                    filtered[key] = value
                }
            }
            return filtered
        }

        private val QQ_PLACEHOLDER_NICK_REGEX = Regex("^[?？\\uFFFD\\s]+$")

        internal fun sanitizeQqNickname(raw: String?): String {
            val trimmed = raw?.trim().orEmpty()
            if (trimmed.isEmpty() || QQ_PLACEHOLDER_NICK_REGEX.matches(trimmed)) return ""
            return trimmed
        }

        internal fun computeQqGtk(cookieMap: Map<String, String>): Long {
            val secret = cookieMap["p_skey"]?.takeIf { it.isNotBlank() }
                ?: cookieMap["skey"]?.takeIf { it.isNotBlank() }
                ?: cookieMap["qm_keyst"]?.takeIf { it.isNotBlank() }
                ?: cookieMap["qqmusic_key"]?.takeIf { it.isNotBlank() }
                ?: return 5381L
            var hash = 5381L
            for (ch in secret) {
                hash += (hash shl 5) + ch.code.toLong()
            }
            return hash and 0x7fffffffL
        }

        internal fun normalizeQqUin(rawUin: String?): String {
            val clean = rawUin.orEmpty()
                .trim()
                .trimStart('o', 'O', 'q', 'Q')
                .trimStart('0')
            return if (clean.length in 5..15 && clean.all { it.isDigit() }) clean else ""
        }

        private fun parseSetCookiesInto(setCookies: List<String>, jar: MutableMap<String, String>) {
            for (raw in setCookies) {
                val first = raw.substringBefore(';').trim()
                val eq = first.indexOf('=')
                if (eq <= 0) continue
                val k = first.substring(0, eq).trim()
                val v = first.substring(eq + 1).trim()
                if (k.isNotEmpty() && v.isNotEmpty() && !v.equals("deleted", ignoreCase = true)) {
                    jar[k] = v
                }
            }
        }

        private fun formatCookieMap(map: Map<String, String>): String {
            return map.entries.joinToString("; ") { "${it.key}=${it.value}" }
        }

        private fun upgradeHttps(url: String?): String {
            val raw = url?.trim().orEmpty()
            return when {
                raw.startsWith("http://music.163.com") ||
                    raw.startsWith("http://") -> "https://${raw.removePrefix("http://")}"
                raw.startsWith("//") -> "https:$raw"
                else -> raw
            }
        }
    }

    private val gson = Gson()
    private val bilibiliClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .writeTimeout(12, TimeUnit.SECONDS)
        .followRedirects(false)
        .followSslRedirects(false)
        .dns(SafeHttpGuard.createSafeDns(SafeHttpGuard.BILIBILI_AUTH_ALLOWED_DOMAINS))
        .build()

    private val qqClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .writeTimeout(12, TimeUnit.SECONDS)
        .followRedirects(false)
        .followSslRedirects(false)
        .dns(SafeHttpGuard.createSafeDns(SafeHttpGuard.QQ_AUTH_ALLOWED_DOMAINS))
        .build()

    fun handle(path: String, params: Map<String, String>): Pair<Int, String> {
        return try {
            when (path) {
                "/bind/bilibili/qr/generate" -> 200 to generateBilibiliQr()
                "/bind/bilibili/qr/poll" -> 200 to pollBilibiliQr(params)
                "/bind/bilibili/nav" -> handleBilibiliNav(params)
                "/bind/bilibili/fav/folders" -> 200 to fetchBilibiliFavFolders(params)
                "/bind/bilibili/fav/resources" -> 200 to fetchBilibiliFavResources(params)
                "/bind/bilibili/audio/resolve" -> 200 to resolveBilibiliAudio(params)
                "/bind/qq/qr/generate" -> 200 to generateQqQr()
                "/bind/qq/qr/poll" -> 200 to pollQqQr(params)
                "/bind/qq/profile" -> handleQqProfile(params)
                "/bind/qq/playlists" -> 200 to fetchQqPlaylists(params)
                "/bind/qq/playlist/detail" -> 200 to fetchQqPlaylistDetail(params)
                "/bind/qq/unblock" -> resolveQqBoundUnblock(params)
                else -> 404 to gson.toJson(mapOf("code" to 404, "message" to "Unknown bind endpoint"))
            }
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            499 to gson.toJson(mapOf("code" to 499, "cancelled" to true, "message" to "请求已取消"))
        } catch (e: SecurityException) {
            403 to gson.toJson(mapOf("code" to 403, "message" to (e.message ?: "Blocked unsafe request")))
        } catch (e: Exception) {
            502 to gson.toJson(mapOf("code" to 502, "message" to "平台认证请求失败，请稍后重试"))
        }
    }

    private fun executeGetText(
        url: String,
        headers: Map<String, String>,
        targetClient: OkHttpClient,
        allowedDomains: Set<String>
    ): String {
        val req = Request.Builder().url(url).get().apply {
            header("User-Agent", BROWSER_UA)
            headers.forEach { (k, v) -> header(k, v) }
        }.build()
        SafeHttpGuard.executeWithSafeRedirects(
            targetClient,
            req,
            allowedDomains,
            requireHttps = true
        ).use { resp ->
            return resp.body?.string() ?: "{}"
        }
    }

    private fun executePostJson(
        url: String,
        jsonBody: String,
        headers: Map<String, String>,
        targetClient: OkHttpClient,
        allowedDomains: Set<String>,
        strict: Boolean = false
    ): String {
        val body = jsonBody.toRequestBody("application/json; charset=utf-8".toMediaType())
        val req = Request.Builder().url(url).post(body).apply {
            header("User-Agent", BROWSER_UA)
            headers.forEach { (k, v) -> header(k, v) }
        }.build()
        SafeHttpGuard.executeWithSafeRedirects(
            targetClient,
            req,
            allowedDomains,
            requireHttps = true
        ).use { resp ->
            check(!strict || resp.isSuccessful) { "QQ catalog HTTP status: ${resp.code}" }
            return resp.body?.string() ?: "{}"
        }
    }

    private fun generateBilibiliQr(): String {
        val raw = executeGetText(
            "https://passport.bilibili.com/x/passport-login/web/qrcode/generate",
            mapOf("Referer" to BILIBILI_REFERER),
            bilibiliClient,
            SafeHttpGuard.BILIBILI_AUTH_ALLOWED_DOMAINS
        )
        val root = JsonParser.parseString(raw).asJsonObject
        val dataObj = root.getAsJsonObject("data")
        val qrKey = dataObj?.get("qrcode_key")?.asString ?: ""
        val qrUrl = dataObj?.get("url")?.asString ?: ""
        if (qrKey.isBlank() || qrUrl.isBlank()) {
            return gson.toJson(mapOf("code" to 502, "message" to "获取 B 站登录二维码失败"))
        }
        val qrImg = NeteaseCrypto.generateQrPngDataUrl(qrUrl)
        return gson.toJson(
            mapOf(
                "code" to 200,
                "data" to mapOf(
                    "qrcode_key" to qrKey,
                    "url" to qrUrl,
                    "qrImg" to qrImg
                )
            )
        )
    }

    private fun pollBilibiliQr(params: Map<String, String>): String {
        val qrKey = params["qrcode_key"]?.trim().orEmpty()
        if (qrKey.isEmpty()) {
            return gson.toJson(mapOf("code" to 400, "status" to "error", "message" to "缺少 qrcode_key"))
        }
        val pollUrl =
            "https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${enc(qrKey)}"
        val req = Request.Builder().url(pollUrl).get()
            .header("User-Agent", BROWSER_UA)
            .header("Referer", BILIBILI_REFERER)
            .build()

        var setCookies: List<String> = emptyList()
        val bodyText: String
        SafeHttpGuard.executeWithSafeRedirects(
            bilibiliClient,
            req,
            SafeHttpGuard.BILIBILI_AUTH_ALLOWED_DOMAINS,
            requireHttps = true
        ).use { resp ->
            setCookies = resp.headers("Set-Cookie")
            bodyText = resp.body?.string() ?: "{}"
        }

        val root = runCatching { JsonParser.parseString(bodyText).asJsonObject }.getOrNull() ?: JsonObject()
        val dataObj = root.getAsJsonObject("data") ?: root
        val pollCode = dataObj.get("code")?.asInt ?: -1
        return when (pollCode) {
            86101 -> gson.toJson(mapOf("code" to 200, "status" to "waiting", "message" to "等待使用哔哩哔哩 App 扫码"))
            86090 -> gson.toJson(mapOf("code" to 200, "status" to "scanned", "message" to "已扫码，请在手机 B 站确认登录"))
            86038 -> gson.toJson(mapOf("code" to 200, "status" to "expired", "message" to "二维码已过期，请点击刷新"))
            0 -> {
                val redirectUrl = dataObj.get("url")?.takeIf { !it.isJsonNull }?.asString
                val cookieMap = extractBilibiliCookieMap(setCookies, redirectUrl)
                if (cookieMap["SESSDATA"].isNullOrBlank()) {
                    return gson.toJson(
                        mapOf("code" to 200, "status" to "error", "message" to "未获取到 B 站登录凭据，请刷新重试")
                    )
                }
                val cookieStr = formatCookieMap(cookieMap)
                val profile = fetchBilibiliProfileInternal(cookieStr, cookieMap["DedeUserID"])
                gson.toJson(
                    mapOf(
                        "code" to 200,
                        "status" to "confirmed",
                        "message" to "B 站绑定成功",
                        "profile" to profile,
                        "cookie" to cookieStr
                    )
                )
            }
            else -> {
                val msg = dataObj.get("message")?.takeIf { !it.isJsonNull }?.asString
                    ?: "获取 B 站扫码状态失败"
                gson.toJson(mapOf("code" to 200, "status" to "error", "message" to msg))
            }
        }
    }

    private fun fetchBilibiliProfileInternal(cookie: String, fallbackUid: String?): Map<String, Any?> {
        val raw = runCatching {
            executeGetText(
                "https://api.bilibili.com/x/web-interface/nav",
                mapOf("Referer" to BILIBILI_REFERER, "Cookie" to cookie),
                bilibiliClient,
                SafeHttpGuard.BILIBILI_AUTH_ALLOWED_DOMAINS
            )
        }.getOrNull()
        val root = raw?.let { runCatching { JsonParser.parseString(it).asJsonObject }.getOrNull() }
        val dataObj = root?.getAsJsonObject("data")
        val isLogin = dataObj?.get("isLogin")?.asBoolean == true
        val mid = dataObj?.get("mid")?.takeIf { !it.isJsonNull }?.asString ?: fallbackUid.orEmpty()
        val uname = dataObj?.get("uname")?.takeIf { !it.isJsonNull }?.asString
            ?: if (mid.isNotBlank()) "B站用户 $mid" else "哔哩哔哩用户"
        val face = upgradeHttps(dataObj?.get("face")?.takeIf { !it.isJsonNull }?.asString)
        val vipStatus = dataObj?.get("vipStatus")?.takeIf { !it.isJsonNull }?.asInt ?: 0
        return mapOf(
            "isLogin" to isLogin,
            "uid" to mid,
            "nickname" to uname,
            "avatar" to face,
            "isVip" to (vipStatus == 1)
        )
    }

    private fun handleBilibiliNav(params: Map<String, String>): Pair<Int, String> {
        val cookie = sanitizeBilibiliCookieHeader(params["cookie"])
        if (cookie.isEmpty()) {
            return 401 to gson.toJson(mapOf("code" to 401, "message" to "B 站尚未绑定"))
        }
        val profile = fetchBilibiliProfileInternal(cookie, null)
        if (profile["isLogin"] != true) {
            return 401 to gson.toJson(mapOf("code" to 401, "message" to "B 站登录状态已过期，请重新扫码绑定"))
        }
        return 200 to gson.toJson(mapOf("code" to 200, "profile" to profile))
    }

    private fun fetchBilibiliFavFolders(params: Map<String, String>): String {
        val cookie = sanitizeBilibiliCookieHeader(params["cookie"])
        var uid = params["uid"]?.trim().orEmpty()
        if (uid.isEmpty() && cookie.isNotEmpty()) {
            uid = extractBilibiliCookieMap(emptyList(), null).ifEmpty {
                extractQqCookieMap(emptyList(), cookie)
            }.let {
                cookie.split(';').firstOrNull { it.trim().startsWith("DedeUserID=") }
                    ?.substringAfter("=")?.trim().orEmpty()
            }
        }
        if (uid.isEmpty()) {
            val profile = fetchBilibiliProfileInternal(cookie, null)
            uid = profile["uid"]?.toString().orEmpty()
        }
        if (uid.isEmpty()) {
            return gson.toJson(mapOf("code" to 400, "folders" to emptyList<Any>(), "message" to "缺少 B 站用户 UID"))
        }
        val raw = executeGetText(
            "https://api.bilibili.com/x/v3/fav/folder/created/list-all?up_mid=${enc(uid)}&type=2",
            mapOf("Referer" to BILIBILI_REFERER, "Cookie" to cookie),
            bilibiliClient,
            SafeHttpGuard.BILIBILI_AUTH_ALLOWED_DOMAINS
        )
        val root = JsonParser.parseString(raw).asJsonObject
        val list = root.getAsJsonObject("data")?.getAsJsonArray("list")
        val folders = mutableListOf<Map<String, Any>>()
        list?.forEach { el ->
            val o = el.asJsonObject
            folders.add(
                mapOf(
                    "id" to (o.get("id")?.asLong ?: 0L),
                    "title" to (o.get("title")?.takeIf { !it.isJsonNull }?.asString ?: "默认收藏夹"),
                    "mediaCount" to (o.get("media_count")?.asInt ?: 0)
                )
            )
        }
        return gson.toJson(mapOf("code" to 200, "folders" to folders))
    }

    private fun fetchBilibiliFavResources(params: Map<String, String>): String {
        val mediaId = params["mediaId"]?.trim().orEmpty()
        val pn = params["pn"]?.toIntOrNull()?.coerceAtLeast(1) ?: 1
        val ps = params["ps"]?.toIntOrNull()?.coerceIn(1, 20) ?: 20
        val cookie = sanitizeBilibiliCookieHeader(params["cookie"])
        if (mediaId.isEmpty()) {
            return gson.toJson(mapOf("code" to 400, "items" to emptyList<Any>(), "message" to "缺少收藏夹 ID"))
        }
        val raw = executeGetText(
            "https://api.bilibili.com/x/v3/fav/resource/list?media_id=${enc(mediaId)}&pn=$pn&ps=$ps&platform=web",
            mapOf("Referer" to BILIBILI_REFERER, "Cookie" to cookie),
            bilibiliClient,
            SafeHttpGuard.BILIBILI_AUTH_ALLOWED_DOMAINS
        )
        val root = JsonParser.parseString(raw).asJsonObject
        val dataObj = root.getAsJsonObject("data")
        val hasMore = dataObj?.get("has_more")?.asBoolean == true
        val medias = dataObj?.getAsJsonArray("medias")
        val items = mutableListOf<Map<String, Any>>()
        medias?.forEach { el ->
            val o = el.asJsonObject
            val bvid = o.get("bvid")?.takeIf { !it.isJsonNull }?.asString.orEmpty()
            val firstPage = o.getAsJsonObject("ugc")?.get("first_cid")?.takeIf { !it.isJsonNull }?.asLong ?: 0L
            val upperName = o.getAsJsonObject("upper")?.get("name")?.takeIf { !it.isJsonNull }?.asString ?: "UP主"
            if (bvid.isNotEmpty()) {
                items.add(
                    mapOf(
                        "id" to (o.get("id")?.asLong ?: 0L),
                        "bvid" to bvid,
                        "cid" to firstPage,
                        "title" to (o.get("title")?.takeIf { !it.isJsonNull }?.asString ?: bvid),
                        "cover" to upgradeHttps(o.get("cover")?.takeIf { !it.isJsonNull }?.asString),
                        "durationSec" to (o.get("duration")?.asLong ?: 0L),
                        "authorName" to upperName
                    )
                )
            }
        }
        return gson.toJson(mapOf("code" to 200, "hasMore" to hasMore, "items" to items))
    }

    private fun resolveBilibiliAudio(params: Map<String, String>): String {
        val bvid = params["bvid"]?.trim().orEmpty()
        var cid = params["cid"]?.toLongOrNull() ?: 0L
        val cookie = sanitizeBilibiliCookieHeader(params["cookie"])
        if (bvid.isEmpty()) {
            return gson.toJson(mapOf("code" to 400, "message" to "缺少 bvid"))
        }
        val headers = LinkedHashMap<String, String>().apply {
            put("Referer", BILIBILI_REFERER)
            if (cookie.isNotEmpty()) put("Cookie", cookie)
        }
        if (cid <= 0L) {
            val viewRaw = executeGetText(
                "https://api.bilibili.com/x/web-interface/view?bvid=${enc(bvid)}",
                headers,
                bilibiliClient,
                SafeHttpGuard.BILIBILI_AUTH_ALLOWED_DOMAINS
            )
            val viewObj = runCatching { JsonParser.parseString(viewRaw).asJsonObject }.getOrNull()
            val viewData = viewObj?.getAsJsonObject("data")
            cid = viewData?.get("cid")?.takeIf { !it.isJsonNull }?.asLong
                ?: viewData?.getAsJsonArray("pages")?.firstOrNull()?.asJsonObject?.get("cid")?.asLong
                ?: 0L
        }
        if (cid <= 0L) {
            return gson.toJson(mapOf("code" to 404, "message" to "未找到 B 站音频分 P 信息"))
        }
        val playRaw = executeGetText(
            "https://api.bilibili.com/x/player/playurl?bvid=${enc(bvid)}&cid=$cid&qn=80&fnval=16&fourk=1",
            headers,
            bilibiliClient,
            SafeHttpGuard.BILIBILI_AUTH_ALLOWED_DOMAINS
        )
        val playObj = JsonParser.parseString(playRaw).asJsonObject
        val dataObj = playObj.getAsJsonObject("data")
        val dashAudio = dataObj?.getAsJsonObject("dash")?.getAsJsonArray("audio")
        var bestUrl = ""
        var bestBw = 0L
        dashAudio?.forEach { el ->
            val a = el.asJsonObject
            val bw = a.get("bandwidth")?.asLong ?: 0L
            val base = a.get("baseUrl")?.takeIf { !it.isJsonNull }?.asString
                ?: a.get("base_url")?.takeIf { !it.isJsonNull }?.asString
                ?: ""
            if (base.isNotEmpty() && bw >= bestBw) {
                bestBw = bw
                bestUrl = base
            }
        }
        if (bestUrl.isEmpty()) {
            bestUrl = dataObj?.getAsJsonArray("durl")?.firstOrNull()?.asJsonObject
                ?.get("url")?.takeIf { !it.isJsonNull }?.asString.orEmpty()
        }
        val safeUrl = upgradeHttps(bestUrl)
        if (safeUrl.isEmpty()) {
            return gson.toJson(mapOf("code" to 404, "message" to "未能提取该 B 站音频播放地址"))
        }
        return gson.toJson(
            mapOf(
                "code" to 200,
                "data" to mapOf(
                    "url" to safeUrl,
                    "br" to if (bestBw > 0) bestBw else 192000L,
                    "bvid" to bvid,
                    "cid" to cid
                )
            )
        )
    }

    private fun executeQqRequest(
        req: Request,
        maxRedirects: Int = 5,
        onHopCookies: ((List<String>) -> Unit)? = null,
        callTimeoutMs: Long? = null
    ): QqHttpResponse {
        val exec = qqHttpExecutor
        if (exec != null) {
            SafeHttpGuard.validateUrlSyntax(
                req.url.toString(),
                SafeHttpGuard.QQ_AUTH_ALLOWED_DOMAINS,
                requireHttps = true
            ) ?: throw SecurityException("Blocked unsafe QQ auth request")
            val resp = exec.invoke(req)
            if (resp.setCookies.isNotEmpty()) {
                onHopCookies?.invoke(resp.setCookies)
            }
            return resp
        }
        val targetClient = if (callTimeoutMs != null) {
            val boundedMs = callTimeoutMs.coerceIn(QQ_VERIFY_CALL_TIMEOUT_MIN_MS, QQ_VERIFY_CALL_TIMEOUT_MAX_MS)
            qqClient.newBuilder()
                .connectTimeout(boundedMs.coerceAtMost(4_000L), TimeUnit.MILLISECONDS)
                .readTimeout(boundedMs, TimeUnit.MILLISECONDS)
                .callTimeout(boundedMs, TimeUnit.MILLISECONDS)
                .build()
        } else {
            qqClient
        }
        SafeHttpGuard.executeWithSafeRedirects(
            targetClient,
            req,
            SafeHttpGuard.QQ_AUTH_ALLOWED_DOMAINS,
            maxRedirects = maxRedirects,
            requireHttps = true,
            onHopResponse = { hopResp ->
                val sc = hopResp.headers("Set-Cookie")
                if (sc.isNotEmpty()) onHopCookies?.invoke(sc)
            }
        ).use { resp ->
            return QqHttpResponse(
                statusCode = resp.code,
                contentType = resp.header("Content-Type").orEmpty(),
                bodyBytes = resp.body?.bytes() ?: ByteArray(0),
                setCookies = resp.headers("Set-Cookie")
            )
        }
    }

    private fun generateQqQr(): String {
        val url =
            "https://ssl.ptlogin2.qq.com/ptqrshow?appid=716027609&e=2&l=M&s=3&d=72&v=4&t=${Math.random()}&daid=383&pt_3rd_aid=100497308"
        val req = Request.Builder().url(url).get()
            .header("User-Agent", BROWSER_UA)
            .header("Referer", QQ_PTLOGIN_REFERER)
            .build()
        val resp = try {
            executeQqRequest(req)
        } catch (e: InterruptedException) {
            throw e
        } catch (e: SecurityException) {
            throw e
        } catch (_: Exception) {
            return gson.toJson(
                mapOf(
                    "code" to 503,
                    "status" to "error",
                    "reason" to "network_error",
                    "retryable" to true,
                    "verified" to false,
                    "message" to "网络异常，获取 QQ 登录二维码失败，请稍后重试"
                )
            )
        }
        if (resp.statusCode == 429) {
            return gson.toJson(
                mapOf(
                    "code" to 503,
                    "status" to "error",
                    "reason" to "rate_limited",
                    "retryable" to true,
                    "verified" to false,
                    "message" to "QQ 登录服务当前访问受限，请稍后重试"
                )
            )
        }
        if (resp.statusCode in 500..599) {
            return gson.toJson(
                mapOf(
                    "code" to 503,
                    "status" to "error",
                    "reason" to "service_unavailable",
                    "retryable" to true,
                    "verified" to false,
                    "message" to "QQ 登录服务暂时不可用，请稍后重试"
                )
            )
        }
        if (resp.statusCode !in 200..299) {
            return gson.toJson(
                mapOf(
                    "code" to 502,
                    "status" to "error",
                    "reason" to "qr_http_error",
                    "retryable" to true,
                    "verified" to false,
                    "message" to "获取 QQ 登录二维码失败，请稍后重试"
                )
            )
        }
        var qrsig = ""
        for (c in resp.setCookies) {
            val first = c.substringBefore(';').trim()
            if (first.startsWith("qrsig=")) {
                val candidate = first.substringAfter("qrsig=").trim()
                if (candidate.isNotEmpty() && candidate.none { it == ';' || it.isWhitespace() || it.code < 0x20 || it.code == 0x7F }) {
                    qrsig = candidate
                }
            }
        }
        val mime = detectValidQrImageMime(resp.contentType, resp.bodyBytes)
        if (qrsig.isEmpty() || mime == null) {
            return gson.toJson(
                mapOf(
                    "code" to 502,
                    "status" to "error",
                    "reason" to "invalid_qr_image",
                    "retryable" to true,
                    "verified" to false,
                    "message" to "QQ 登录二维码响应异常，请稍后重试"
                )
            )
        }
        val b64 = java.util.Base64.getEncoder().encodeToString(resp.bodyBytes)
        return gson.toJson(
            mapOf(
                "code" to 200,
                "data" to mapOf(
                    "qrsig" to qrsig,
                    "qrImg" to "data:$mime;base64,$b64"
                )
            )
        )
    }

    private fun pollQqQr(params: Map<String, String>): String {
        val pollStartMs = clockMs()
        val qrsig = params["qrsig"]?.trim().orEmpty()
        if (qrsig.isEmpty() || qrsig.any { it == ';' || it.isWhitespace() || it.code < 0x20 || it.code == 0x7F }) {
            return gson.toJson(
                mapOf(
                    "code" to 400,
                    "status" to "error",
                    "stage" to "poll",
                    "reason" to "invalid_qrsig",
                    "retryable" to false,
                    "verified" to false,
                    "message" to "缺少或非法的二维码会话参数"
                )
            )
        }
        val ptqrtoken = computeQqPtqrToken(qrsig)
        val u1 = enc("https://y.qq.com/n/ryqq/profile")
        val pollUrl =
            "https://ssl.ptlogin2.qq.com/ptqrlogin?u1=$u1&ptqrtoken=$ptqrtoken&ptredirect=1&h=1&t=1&g=1&from_ui=1&ptlang=2052&action=0-0-${clockMs()}&js_ver=23090814&js_type=1&login_sig=&pt_uistyle=40&aid=716027609&daid=383&pt_3rd_aid=100497308&"
        val req = Request.Builder().url(pollUrl).get()
            .header("User-Agent", BROWSER_UA)
            .header("Referer", QQ_PTLOGIN_REFERER)
            .header("Cookie", "qrsig=$qrsig")
            .build()

        val collectedCookies = mutableListOf<String>()
        val pollResp = try {
            executeQqRequest(req, onHopCookies = { collectedCookies.addAll(it) })
        } catch (e: InterruptedException) {
            throw e
        } catch (e: SecurityException) {
            throw e
        } catch (_: Exception) {
            return gson.toJson(
                mapOf(
                    "code" to 200,
                    "status" to "error",
                    "stage" to "poll",
                    "reason" to "network_error",
                    "retryable" to true,
                    "verified" to false,
                    "message" to "网络异常，暂时无法获取 QQ 扫码状态，请稍后重试"
                )
            )
        }
        if (collectedCookies.isEmpty() && pollResp.setCookies.isNotEmpty()) {
            collectedCookies.addAll(pollResp.setCookies)
        }
        val bodyText = pollResp.bodyBytes.toString(Charsets.UTF_8)

        val parsed = parseQqPtuiCB(bodyText, pollResp.statusCode)
        if (parsed.status != "confirmed") {
            val isPollHttp403 = parsed.status == "error" && pollResp.statusCode == 403
            val isRetryable = if (isPollHttp403) {
                false
            } else {
                parsed.reason in RETRYABLE_POLL_REASONS
            }
            val payload = LinkedHashMap<String, Any>().apply {
                put("code", 200)
                put("status", parsed.status)
                if (parsed.status == "error" || parsed.status == "risk_control") {
                    put("stage", "poll")
                    if (pollResp.statusCode !in 200..299) {
                        put("upstreamStatus", pollResp.statusCode)
                    }
                }
                put("reason", parsed.reason)
                put("ptCode", parsed.code)
                put("retryable", isRetryable)
                put("verified", false)
                put("message", parsed.message)
            }
            return gson.toJson(payload)
        }

        // 手动沿 QQ_AUTH_ALLOWED_DOMAINS 强制 HTTPS 安全跟随 check_sig 跳转，跨 Host 自动剥离 Cookie
        if (parsed.redirectUrl.isNotBlank()) {
            val currentJar = extractQqCookieMap(collectedCookies)
            val initialHost = runCatching { URI(parsed.redirectUrl).host }.getOrNull().orEmpty()
            val hopReq = Request.Builder().url(parsed.redirectUrl).get()
                .header("User-Agent", BROWSER_UA)
                .header("Referer", QQ_REFERER)
                .apply {
                    if (initialHost.equals("ssl.ptlogin2.qq.com", ignoreCase = true) && currentJar.isNotEmpty()) {
                        header("Cookie", formatCookieMap(currentJar))
                    }
                }
                .build()
            val callbackResp = try {
                executeQqRequest(
                    hopReq,
                    maxRedirects = MAX_QQ_SIG_HOPS,
                    onHopCookies = { collectedCookies.addAll(it) }
                )
            } catch (e: InterruptedException) {
                throw e
            } catch (e: SecurityException) {
                throw e
            } catch (_: Exception) {
                return gson.toJson(
                    mapOf(
                        "code" to 200,
                        "status" to "error",
                        "stage" to "callback",
                        "reason" to "network_error",
                        "retryable" to true,
                        "verified" to false,
                        "message" to "网络异常，完成 QQ 授权跳转失败，请稍后重试"
                    )
                )
            }
            if (callbackResp.statusCode !in 200..299) {
                val cbReason = when {
                    callbackResp.statusCode == 401 -> "auth_expired"
                    callbackResp.statusCode == 429 -> "rate_limited"
                    callbackResp.statusCode in 500..599 -> "service_unavailable"
                    else -> "http_error"
                }
                val cbExpired = callbackResp.statusCode == 401
                val cbRetryable = callbackResp.statusCode == 408 ||
                    callbackResp.statusCode == 429 ||
                    callbackResp.statusCode in 500..599
                val cbMessage = when (cbReason) {
                    "auth_expired" -> "QQ 授权回调已失效，请重新扫码"
                    "rate_limited" -> "QQ 授权回调当前繁忙，请稍后重新扫码"
                    "service_unavailable" -> "QQ 授权回调服务暂时不可用，请稍后重试"
                    else -> "QQ 授权安全回调响应异常，请重新扫码"
                }
                return gson.toJson(
                    mapOf(
                        "code" to 200,
                        "status" to "error",
                        "stage" to "callback",
                        "upstreamStatus" to callbackResp.statusCode,
                        "reason" to cbReason,
                        "authExpired" to cbExpired,
                        "retryable" to cbRetryable,
                        "verified" to false,
                        "message" to cbMessage
                    )
                )
            }
        }

        val cookieMap = extractQqCookieMap(collectedCookies)
        val hasAuth = QQ_AUTH_KEYS.any { !cookieMap[it].isNullOrBlank() }
        val uid = normalizeQqUin(cookieMap["uin"] ?: cookieMap["p_uin"])
        if (!hasAuth || uid.isEmpty()) {
            return gson.toJson(
                mapOf(
                    "code" to 200,
                    "status" to "error",
                    "stage" to "callback",
                    "reason" to "missing_auth_cookies",
                    "retryable" to false,
                    "verified" to false,
                    "message" to "QQ 授权回调未返回完整登录凭据，无法确认绑定"
                )
            )
        }

        val cookieStr = formatCookieMap(cookieMap)
        val verify = verifyQqAuthSessionForPoll(
            uid = uid,
            normalizedCookie = cookieStr,
            deadlineMs = pollStartMs + MAX_QQ_POLL_VERIFY_BUDGET_MS
        )
        if (verify.outcome != QqAuthVerifyOutcome.VERIFIED) {
            val isExpired = verify.outcome == QqAuthVerifyOutcome.EXPIRED
            val payload = LinkedHashMap<String, Any>().apply {
                put("code", 200)
                put("status", "error")
                put("stage", "verify")
                if (verify.upstreamStatus != null) {
                    put("upstreamStatus", verify.upstreamStatus)
                }
                put("reason", verify.reason)
                put("authExpired", isExpired)
                put("retryable", verify.outcome == QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED)
                put("verified", false)
                put("message", verify.message)
            }
            return gson.toJson(payload)
        }

        val profile = fetchQqProfileInternal(uid, cookieStr, parsed.nickname)
        return gson.toJson(
            mapOf(
                "code" to 200,
                "status" to "confirmed",
                "reason" to "verified",
                "verified" to true,
                "message" to "QQ 音乐账号授权核验通过",
                "profile" to profile,
                "cookie" to cookieStr
            )
        )
    }

    private fun isTransientVerifyRetryable(result: QqAuthVerifyResult): Boolean {
        if (result.outcome != QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED) return false
        if (result.reason == "network_error" && result.upstreamStatus == null) return true
        val up = result.upstreamStatus ?: return false
        return up == 408 || up in 500..599
    }

    private fun verifyQqAuthSessionForPoll(
        uid: String,
        normalizedCookie: String,
        deadlineMs: Long
    ): QqAuthVerifyResult {
        var attempt = 0
        var lastResult: QqAuthVerifyResult? = null
        while (attempt < MAX_QQ_VERIFY_ATTEMPTS_ON_POLL) {
            if (Thread.currentThread().isInterrupted) {
                throw InterruptedException("QQ verify cancelled")
            }
            val remainingBeforeMs = deadlineMs - clockMs()
            val callBudgetMs = remainingBeforeMs.coerceIn(QQ_VERIFY_CALL_TIMEOUT_MIN_MS, QQ_VERIFY_CALL_TIMEOUT_MAX_MS)
            val result = verifyQqAuthSession(
                uid = uid,
                normalizedCookie = normalizedCookie,
                callTimeoutMs = callBudgetMs,
                allowSelfProfileFallbackOnDiss = false
            )
            lastResult = result
            attempt++
            if (result.outcome == QqAuthVerifyOutcome.VERIFIED) {
                return result
            }
            if (attempt >= MAX_QQ_VERIFY_ATTEMPTS_ON_POLL || !isTransientVerifyRetryable(result)) {
                return result
            }
            val remainingAfterMs = deadlineMs - clockMs()
            if (remainingAfterMs < QQ_VERIFY_RETRY_MIN_REMAINING_MS) {
                return result
            }
            sleepMs(QQ_VERIFY_RETRY_BACKOFF_MS)
        }
        return lastResult!!
    }

    internal fun verifyQqAuthSession(
        uid: String,
        normalizedCookie: String,
        callTimeoutMs: Long? = null,
        allowSelfProfileFallbackOnDiss: Boolean = true
    ): QqAuthVerifyResult {
        val cookieMap = extractQqCookieMap(emptyList(), normalizedCookie)
        val gtk = computeQqGtk(cookieMap)
        val url =
            "https://c.y.qq.com/rsc/fcgi-bin/fcg_user_created_diss?hostuin=${enc(uid)}&sin=0&size=5&r=${clockMs()}&g_tk=$gtk&loginUin=${enc(uid)}&format=json&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0"
        val req = Request.Builder().url(url).get()
            .header("User-Agent", BROWSER_UA)
            .header("Referer", QQ_REFERER)
            .header("Cookie", normalizedCookie)
            .build()
        val resp = try {
            executeQqRequest(req, callTimeoutMs = callTimeoutMs)
        } catch (e: InterruptedException) {
            throw e
        } catch (e: SecurityException) {
            throw e
        } catch (_: Exception) {
            return QqAuthVerifyResult(
                outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                reason = "network_error",
                httpStatus = 503,
                message = "网络异常，暂时无法确认 QQ 音乐登录状态，请稍后重试",
                upstreamStatus = null
            )
        }

        when {
            resp.statusCode == 401 -> return QqAuthVerifyResult(
                outcome = QqAuthVerifyOutcome.EXPIRED,
                reason = "auth_expired",
                httpStatus = 401,
                message = "QQ 音乐登录态已失效，请重新授权",
                upstreamStatus = 401
            )
            resp.statusCode == 429 -> return QqAuthVerifyResult(
                outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                reason = "rate_limited",
                httpStatus = 503,
                message = "QQ 音乐服务当前繁忙，暂时无法确认登录状态，请稍后重试",
                upstreamStatus = 429
            )
            resp.statusCode in 500..599 -> return QqAuthVerifyResult(
                outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                reason = "service_unavailable",
                httpStatus = 503,
                message = "QQ 音乐服务暂时不可用，暂时无法确认登录状态，请稍后重试",
                upstreamStatus = resp.statusCode
            )
            resp.statusCode !in 200..299 -> return QqAuthVerifyResult(
                outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                reason = "http_error",
                httpStatus = 502,
                message = "暂时无法确认 QQ 音乐登录状态，请稍后重试",
                upstreamStatus = resp.statusCode
            )
        }

        val rawText = resp.bodyBytes.toString(Charsets.UTF_8).trim()
        if (rawText.isEmpty()) {
            return QqAuthVerifyResult(
                outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                reason = "invalid_response",
                httpStatus = 502,
                message = "QQ 音乐核验返回空响应，暂时无法确认登录状态，请稍后重试"
            )
        }
        val root = runCatching { JsonParser.parseString(rawText).takeIf { it.isJsonObject }?.asJsonObject }.getOrNull()
            ?: return QqAuthVerifyResult(
                outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                reason = "invalid_response",
                httpStatus = 502,
                message = "QQ 音乐核验响应格式异常，暂时无法确认登录状态，请稍后重试"
            )

        val topCode = extractStrictInt(root, "code")
            ?: return QqAuthVerifyResult(
                outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                reason = "invalid_response",
                httpStatus = 502,
                message = "QQ 音乐核验响应缺少有效整数状态码，暂时无法确认登录状态，请稍后重试"
            )
        val hasSubCode = root.has("subcode") && !root.get("subcode").isJsonNull
        val subCode = if (hasSubCode) {
            extractStrictInt(root, "subcode")
                ?: return QqAuthVerifyResult(
                    outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                    reason = "invalid_response",
                    httpStatus = 502,
                    message = "QQ 音乐核验响应子状态码异常，暂时无法确认登录状态，请稍后重试"
                )
        } else {
            null
        }
        if (topCode in QQ_AUTH_EXPIRED_CODES || (subCode != null && subCode in QQ_AUTH_EXPIRED_CODES)) {
            return QqAuthVerifyResult(
                outcome = QqAuthVerifyOutcome.EXPIRED,
                reason = "auth_expired",
                httpStatus = 401,
                message = "QQ 音乐登录态已失效，请重新授权"
            )
        }
        if (topCode != 0 || (subCode != null && subCode != 0)) {
            return QqAuthVerifyResult(
                outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                reason = "unknown_verify_code",
                httpStatus = 502,
                message = "暂时无法确认 QQ 音乐登录状态，请稍后重试"
            )
        }

        val dataObj = root.get("data")?.takeIf { it.isJsonObject }?.asJsonObject
            ?: return QqAuthVerifyResult(
                outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                reason = "invalid_response",
                httpStatus = 502,
                message = "QQ 音乐核验响应缺少必要数据，暂时无法确认登录状态，请稍后重试"
            )
        dataObj.get("disslist")?.takeIf { it.isJsonArray }?.asJsonArray
            ?: return QqAuthVerifyResult(
                outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                reason = "invalid_response",
                httpStatus = 502,
                message = "QQ 音乐核验响应缺少歌单结构，暂时无法确认登录状态，请稍后重试"
            )

        // 严格要求正向可信会话身份证据（仅接受 data.uin / data.loginUin / data.login_uin，绝不把公开查询回显 hostuin 或 creator/昵称当登录有效证据）
        var hasPositiveSessionIdentity = false
        for (sessionKey in listOf("uin", "loginUin", "login_uin")) {
            val (present, rawVal) = extractStrictPrimitiveText(dataObj, sessionKey)
            if (!present) continue
            if (rawVal.isNullOrEmpty()) {
                return QqAuthVerifyResult(
                    outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                    reason = "invalid_response",
                    httpStatus = 502,
                    message = "QQ 音乐核验响应身份字段无效，暂时无法确认登录状态，请稍后重试"
                )
            }
            if (rawVal == "0") {
                return QqAuthVerifyResult(
                    outcome = QqAuthVerifyOutcome.EXPIRED,
                    reason = "auth_expired",
                    httpStatus = 401,
                    message = "QQ 音乐登录态已失效，请重新授权"
                )
            }
            val normUin = normalizeQqUin(rawVal)
            if (normUin.isEmpty()) {
                return QqAuthVerifyResult(
                    outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                    reason = "invalid_response",
                    httpStatus = 502,
                    message = "QQ 音乐核验响应身份格式异常，暂时无法确认登录状态，请稍后重试"
                )
            }
            if (normUin != uid) {
                return QqAuthVerifyResult(
                    outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                    reason = "identity_mismatch",
                    httpStatus = 502,
                    message = "QQ 音乐账号身份核验不一致，暂时无法确认登录状态"
                )
            }
            hasPositiveSessionIdentity = true
        }

        // 若附带公开查询字段 hostuin 或 creator.uin，仅作冲突拦截（不得作为正向登录证据）
        val secondaryUinPairs = listOf(
            extractStrictPrimitiveText(dataObj, "hostuin"),
            extractStrictPrimitiveText(dataObj.get("creator")?.takeIf { it.isJsonObject }?.asJsonObject, "uin")
        )
        for ((present, rawSecondary) in secondaryUinPairs) {
            if (!present) continue
            if (rawSecondary == null) {
                return QqAuthVerifyResult(
                    outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                    reason = "invalid_response",
                    httpStatus = 502,
                    message = "QQ 音乐核验响应附加身份字段格式异常，暂时无法确认登录状态"
                )
            }
            if (rawSecondary.isEmpty() || rawSecondary == "0") continue
            val normSecondary = normalizeQqUin(rawSecondary)
            if (normSecondary.isEmpty()) {
                return QqAuthVerifyResult(
                    outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                    reason = "invalid_response",
                    httpStatus = 502,
                    message = "QQ 音乐核验响应附加身份字段无效，暂时无法确认登录状态"
                )
            }
            if (normSecondary != uid) {
                return QqAuthVerifyResult(
                    outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                    reason = "identity_mismatch",
                    httpStatus = 502,
                    message = "QQ 音乐账号身份核验不一致，暂时无法确认登录状态"
                )
            }
        }

        val dissHostname = sanitizeQqNickname(
            dataObj.get("hostname")?.takeIf { !it.isJsonNull && it.isJsonPrimitive }?.asString
        )

        if (!hasPositiveSessionIdentity) {
            val hasEncryptUin = !dataObj.get("encrypt_uin")
                ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                ?.asString?.trim().isNullOrEmpty()
            if (allowSelfProfileFallbackOnDiss || hasEncryptUin) {
                return verifyQqSelfProfileHomepage(
                    uid = uid,
                    normalizedCookie = normalizedCookie,
                    gtk = gtk,
                    callTimeoutMs = callTimeoutMs,
                    fallbackHostname = dissHostname
                )
            }
            return QqAuthVerifyResult(
                outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                reason = "unverified_identity",
                httpStatus = 502,
                message = "QQ 音乐核验响应缺少有效登录身份证据，暂时无法确认登录状态，请稍后重试"
            )
        }

        return QqAuthVerifyResult(
            outcome = QqAuthVerifyOutcome.VERIFIED,
            reason = "verified",
            httpStatus = 200,
            message = "QQ 音乐登录态核验通过"
        )
    }

    /**
     * 无 userid 参数的本人主页自查核验：
     * - 真实 fcg_user_created_diss 不返回 data.uin，且对假 Cookie 也会返回公开歌单；
     * - 本接口不传 userid/hostuin，仅依赖 Cookie 鉴权，无效或过期 Cookie 会直接返回 code=1000（401 auth_expired）
     */
    private fun verifyQqSelfProfileHomepage(
        uid: String,
        normalizedCookie: String,
        gtk: Long,
        callTimeoutMs: Long? = null,
        fallbackHostname: String = ""
    ): QqAuthVerifyResult {
        val url =
            "https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg?cid=205360838&ct=20&reqfrom=1&utf8=1&g_tk=$gtk&format=json&inCharset=utf8&outCharset=utf-8"
        val req = Request.Builder().url(url).get()
            .header("User-Agent", BROWSER_UA)
            .header("Referer", QQ_REFERER)
            .header("Cookie", normalizedCookie)
            .build()
        val resp = try {
            executeQqRequest(req, callTimeoutMs = callTimeoutMs)
        } catch (e: InterruptedException) {
            throw e
        } catch (e: SecurityException) {
            throw e
        } catch (_: Exception) {
            return QqAuthVerifyResult(
                outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                reason = "network_error",
                httpStatus = 503,
                message = "网络异常，暂时无法确认 QQ 音乐登录状态，请稍后重试",
                upstreamStatus = null
            )
        }

        when {
            resp.statusCode == 401 -> return QqAuthVerifyResult(
                outcome = QqAuthVerifyOutcome.EXPIRED,
                reason = "auth_expired",
                httpStatus = 401,
                message = "QQ 音乐登录态已失效，请重新授权",
                upstreamStatus = 401
            )
            resp.statusCode == 429 -> return QqAuthVerifyResult(
                outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                reason = "rate_limited",
                httpStatus = 503,
                message = "QQ 音乐服务当前繁忙，暂时无法确认登录状态，请稍后重试",
                upstreamStatus = 429
            )
            resp.statusCode in 500..599 -> return QqAuthVerifyResult(
                outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                reason = "service_unavailable",
                httpStatus = 503,
                message = "QQ 音乐服务暂时不可用，暂时无法确认登录状态，请稍后重试",
                upstreamStatus = resp.statusCode
            )
            resp.statusCode !in 200..299 -> return QqAuthVerifyResult(
                outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                reason = "http_error",
                httpStatus = 502,
                message = "暂时无法确认 QQ 音乐登录状态，请稍后重试",
                upstreamStatus = resp.statusCode
            )
        }

        val rawText = resp.bodyBytes.toString(Charsets.UTF_8).trim()
        val root = runCatching { JsonParser.parseString(rawText).takeIf { it.isJsonObject }?.asJsonObject }.getOrNull()
            ?: return QqAuthVerifyResult(
                outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                reason = "unverified_identity",
                httpStatus = 502,
                message = "QQ 音乐核验响应缺少有效登录身份证据，暂时无法确认登录状态，请稍后重试"
            )

        val topCode = extractStrictInt(root, "code")
        val subCode = if (root.has("subcode") && !root.get("subcode").isJsonNull) {
            extractStrictInt(root, "subcode")
        } else {
            null
        }
        if (topCode in QQ_AUTH_EXPIRED_CODES || (subCode != null && subCode in QQ_AUTH_EXPIRED_CODES)) {
            return QqAuthVerifyResult(
                outcome = QqAuthVerifyOutcome.EXPIRED,
                reason = "auth_expired",
                httpStatus = 401,
                message = "QQ 音乐登录态已失效，请重新授权"
            )
        }
        if (topCode != 0 || (subCode != null && subCode != 0)) {
            return QqAuthVerifyResult(
                outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                reason = "unknown_verify_code",
                httpStatus = 502,
                message = "暂时无法确认 QQ 音乐登录状态，请稍后重试"
            )
        }

        val dataObj = root.get("data")?.takeIf { it.isJsonObject }?.asJsonObject
            ?: return QqAuthVerifyResult(
                outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                reason = "unverified_identity",
                httpStatus = 502,
                message = "QQ 音乐核验响应缺少有效登录身份证据，暂时无法确认登录状态，请稍后重试"
            )

        val hasSelfHomepageStructure =
            dataObj.get("mydiss")?.isJsonObject == true || dataObj.get("mymusic")?.isJsonArray == true
        val creatorObj = dataObj.get("creator")?.takeIf { it.isJsonObject }?.asJsonObject
        if (!hasSelfHomepageStructure || creatorObj == null) {
            return QqAuthVerifyResult(
                outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                reason = "unverified_identity",
                httpStatus = 502,
                message = "QQ 音乐核验响应缺少有效登录身份证据，暂时无法确认登录状态，请稍后重试"
            )
        }

        val encryptUin = creatorObj.get("encrypt_uin")
            ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
            ?.asString?.trim().orEmpty()
        val rawNick = creatorObj.get("nick")
            ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
            ?.asString?.trim().orEmpty()
        val cleanNick = sanitizeQqNickname(rawNick)
        val headpic = upgradeHttps(
            creatorObj.get("headpic")
                ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                ?.asString?.trim()
        )

        val (uinPresent, rawCreatorUin) = extractStrictPrimitiveText(creatorObj, "uin")
        var matchedCreatorUin = false
        if (uinPresent && !rawCreatorUin.isNullOrEmpty()) {
            if (rawCreatorUin == "0") {
                if (encryptUin.isEmpty()) {
                    return QqAuthVerifyResult(
                        outcome = QqAuthVerifyOutcome.EXPIRED,
                        reason = "auth_expired",
                        httpStatus = 401,
                        message = "QQ 音乐登录态已失效，请重新授权"
                    )
                }
            } else {
                val normUin = normalizeQqUin(rawCreatorUin)
                if (normUin.isEmpty() || normUin != uid) {
                    return QqAuthVerifyResult(
                        outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                        reason = "identity_mismatch",
                        httpStatus = 502,
                        message = "QQ 音乐账号身份核验不一致，暂时无法确认登录状态"
                    )
                }
                matchedCreatorUin = true
            }
        }

        if (!matchedCreatorUin && encryptUin.isEmpty() && rawNick.isEmpty()) {
            return QqAuthVerifyResult(
                outcome = QqAuthVerifyOutcome.RETRYABLE_UNVERIFIED,
                reason = "unverified_identity",
                httpStatus = 502,
                message = "QQ 音乐核验响应缺少有效登录身份证据，暂时无法确认登录状态，请稍后重试"
            )
        }

        val resolvedNick = cleanNick.ifEmpty { fallbackHostname }

        return QqAuthVerifyResult(
            outcome = QqAuthVerifyOutcome.VERIFIED,
            reason = "verified",
            httpStatus = 200,
            message = "QQ 音乐登录态核验通过",
            verifiedNickname = resolvedNick,
            verifiedAvatar = headpic
        )
    }

    private fun fetchQqProfileInternal(
        uid: String,
        cookie: String,
        fallbackNick: String = ""
    ): Map<String, Any> {
        var nickname = sanitizeQqNickname(fallbackNick).ifEmpty { "QQ 音乐用户 $uid" }
        var avatar = "https://q1.qlogo.cn/g?b=qq&nk=$uid&s=140"
        runCatching {
            val req = Request.Builder()
                .url("https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg?cid=205360838&ct=20&userid=${enc(uid)}&reqfrom=1&utf8=1&format=json&inCharset=utf8&outCharset=utf-8")
                .get()
                .header("User-Agent", BROWSER_UA)
                .header("Referer", QQ_REFERER)
                .header("Cookie", cookie)
                .build()
            val resp = executeQqRequest(req)
            if (resp.statusCode in 200..299) {
                val raw = resp.bodyBytes.toString(Charsets.UTF_8)
                val root = JsonParser.parseString(raw).asJsonObject
                val creator = root.getAsJsonObject("data")?.getAsJsonObject("creator")
                val nick = sanitizeQqNickname(creator?.get("nick")?.takeIf { !it.isJsonNull }?.asString)
                val head = upgradeHttps(creator?.get("headpic")?.takeIf { !it.isJsonNull }?.asString)
                if (nick.isNotEmpty()) nickname = nick
                if (head.isNotBlank()) avatar = head
            }
        }
        return mapOf(
            "uid" to uid,
            "nickname" to nickname,
            "avatar" to avatar
        )
    }

    private fun handleQqProfile(params: Map<String, String>): Pair<Int, String> {
        val rawCookie = params["cookie"]?.trim().orEmpty()
        val cookieMap = extractQqCookieMap(emptyList(), rawCookie)
        val uid = normalizeQqUin(cookieMap["uin"] ?: cookieMap["p_uin"])
        val hasAuth = QQ_AUTH_KEYS.any { !cookieMap[it].isNullOrBlank() }
        if (uid.isEmpty() || !hasAuth) {
            return 400 to gson.toJson(
                mapOf(
                    "code" to 400,
                    "status" to "error",
                    "reason" to "invalid_cookie",
                    "retryable" to false,
                    "verified" to false,
                    "message" to "Cookie 缺少 uin 或有效鉴权字段"
                )
            )
        }
        val normalizedCookie = formatCookieMap(cookieMap)
        val verify = verifyQqAuthSession(uid, normalizedCookie)
        if (verify.outcome == QqAuthVerifyOutcome.EXPIRED) {
            val payload = LinkedHashMap<String, Any>().apply {
                put("code", 401)
                put("status", "error")
                put("stage", "verify")
                if (verify.upstreamStatus != null) {
                    put("upstreamStatus", verify.upstreamStatus)
                }
                put("reason", "auth_expired")
                put("authExpired", true)
                put("retryable", false)
                put("verified", false)
                put("message", verify.message)
            }
            return 401 to gson.toJson(payload)
        }
        if (verify.outcome != QqAuthVerifyOutcome.VERIFIED) {
            val payload = LinkedHashMap<String, Any>().apply {
                put("code", verify.httpStatus)
                put("status", "error")
                put("stage", "verify")
                if (verify.upstreamStatus != null) {
                    put("upstreamStatus", verify.upstreamStatus)
                }
                put("reason", verify.reason)
                put("retryable", true)
                put("verified", false)
                put("message", verify.message)
            }
            return verify.httpStatus to gson.toJson(payload)
        }
        val profile = if (verify.verifiedNickname.isNotBlank()) {
            mapOf(
                "uid" to uid,
                "nickname" to verify.verifiedNickname,
                "avatar" to verify.verifiedAvatar.ifBlank { "https://q1.qlogo.cn/g?b=qq&nk=$uid&s=140" }
            )
        } else {
            fetchQqProfileInternal(uid, normalizedCookie)
        }
        return 200 to gson.toJson(
            mapOf(
                "code" to 200,
                "status" to "verified",
                "reason" to "verified",
                "verified" to true,
                "message" to verify.message,
                "profile" to profile,
                "cookie" to normalizedCookie
            )
        )
    }

    private fun fetchQqPlaylists(params: Map<String, String>): String {
        val rawCookie = params["cookie"]?.trim().orEmpty()
        val cookieMap = extractQqCookieMap(emptyList(), rawCookie)
        val uid = params["uid"]?.trim()?.takeIf { it.isNotEmpty() }
            ?: normalizeQqUin(cookieMap["uin"] ?: cookieMap["p_uin"])
        val normalizedCookie = formatCookieMap(cookieMap)
        if (uid.isEmpty() || normalizedCookie.isEmpty()) {
            return gson.toJson(mapOf("code" to 401, "playlists" to emptyList<Any>(), "message" to "QQ 音乐尚未绑定"))
        }
        val gtk = computeQqGtk(cookieMap)
        val raw = executeGetText(
            "https://c.y.qq.com/rsc/fcgi-bin/fcg_user_created_diss?hostuin=${enc(uid)}&sin=0&size=50&r=${System.currentTimeMillis()}&g_tk=$gtk&loginUin=${enc(uid)}&format=json&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0",
            mapOf("Referer" to QQ_REFERER, "Cookie" to normalizedCookie),
            qqClient,
            SafeHttpGuard.QQ_AUTH_ALLOWED_DOMAINS
        )
        val root = JsonParser.parseString(raw).asJsonObject
        val dissList = root.getAsJsonObject("data")?.getAsJsonArray("disslist")
        val playlists = mutableListOf<Map<String, Any>>()
        dissList?.forEach { el ->
            val o = el.asJsonObject
            val tid = o.get("tid")?.asLong ?: 0L
            val name = o.get("diss_name")?.takeIf { !it.isJsonNull }?.asString ?: ""
            if (tid > 0L && name.isNotBlank()) {
                playlists.add(
                    mapOf(
                        "tid" to tid.toString(),
                        "name" to name,
                        "cover" to upgradeHttps(o.get("diss_cover")?.takeIf { !it.isJsonNull }?.asString),
                        "songCount" to (o.get("song_cnt")?.asInt ?: 0)
                    )
                )
            }
        }
        return gson.toJson(mapOf("code" to 200, "playlists" to playlists))
    }

    private fun fetchQqPlaylistDetail(params: Map<String, String>): String {
        val tid = params["tid"]?.trim().orEmpty()
        val rawCookie = params["cookie"]?.trim().orEmpty()
        val cookieMap = extractQqCookieMap(emptyList(), rawCookie)
        val uid = normalizeQqUin(cookieMap["uin"] ?: cookieMap["p_uin"]).ifEmpty { "0" }
        val normalizedCookie = formatCookieMap(cookieMap)
        if (tid.isEmpty()) {
            return gson.toJson(mapOf("code" to 400, "message" to "缺少歌单 ID"))
        }
        val raw = executeGetText(
            "https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?type=1&json=1&utf8=1&onlysong=0&new_format=1&disstid=${enc(tid)}&g_tk=5381&loginUin=${enc(uid)}&hostUin=0&format=json&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0",
            mapOf("Referer" to QQ_REFERER, "Cookie" to normalizedCookie),
            qqClient,
            SafeHttpGuard.QQ_AUTH_ALLOWED_DOMAINS
        )
        val root = JsonParser.parseString(raw).asJsonObject
        val cd = root.getAsJsonArray("cdlist")?.firstOrNull()?.asJsonObject
            ?: return gson.toJson(mapOf("code" to 404, "message" to "未找到 QQ 音乐歌单详情"))
        val tracks = mutableListOf<Map<String, Any>>()
        cd.getAsJsonArray("songlist")?.forEach { el ->
            val s = el.asJsonObject
            val mid = s.get("mid")?.takeIf { !it.isJsonNull }?.asString.orEmpty()
            val albumObj = s.getAsJsonObject("album")
            val albumMid = albumObj?.get("mid")?.takeIf { !it.isJsonNull }?.asString.orEmpty()
            val cover = if (albumMid.isNotEmpty()) {
                "https://y.qq.com/music/photo_new/T002R300x300M000$albumMid.jpg"
            } else {
                ""
            }
            val singers = mutableListOf<Map<String, Any>>()
            s.getAsJsonArray("singer")?.forEach { ar ->
                val ao = ar.asJsonObject
                singers.add(
                    mapOf(
                        "id" to (ao.get("id")?.asLong ?: 0L),
                        "name" to (ao.get("name")?.takeIf { !it.isJsonNull }?.asString ?: "")
                    )
                )
            }
            tracks.add(
                mapOf(
                    "id" to (s.get("id")?.asLong ?: 0L),
                    "mid" to mid,
                    "name" to (s.get("name")?.takeIf { !it.isJsonNull }?.asString ?: "未知歌曲"),
                    "artists" to singers,
                    "albumName" to (albumObj?.get("name")?.takeIf { !it.isJsonNull }?.asString ?: ""),
                    "albumMid" to albumMid,
                    "durationMs" to ((s.get("interval")?.asLong ?: 0L) * 1000L),
                    "picUrl" to cover
                )
            )
        }
        return gson.toJson(
            mapOf(
                "code" to 200,
                "playlist" to mapOf(
                    "tid" to tid,
                    "name" to (cd.get("dissname")?.takeIf { !it.isJsonNull }?.asString ?: "QQ 音乐歌单"),
                    "cover" to upgradeHttps(cd.get("logo")?.takeIf { !it.isJsonNull }?.asString),
                    "tracks" to tracks
                )
            )
        )
    }

    private fun postQqMusicu(payload: String, normalizedCookie: String): String {
        val url = "https://u.y.qq.com/cgi-bin/musicu.fcg"
        val headers = mapOf(
            "Referer" to QQ_REFERER,
            "Origin" to "https://y.qq.com",
            "Cookie" to normalizedCookie
        )
        val exec = qqPostExecutor
        return if (exec != null) {
            exec.invoke(url, payload, headers)
        } else {
            executePostJson(
                url,
                payload,
                headers,
                qqClient,
                SafeHttpGuard.QQ_AUTH_ALLOWED_DOMAINS
            )
        }
    }

    private fun extractOptionalInt(obj: JsonObject?, key: String): Int? {
        val el = obj?.get(key)?.takeIf { !it.isJsonNull } ?: return null
        return runCatching { el.asInt }.getOrNull()
    }

    private fun extractStrictInt(obj: JsonObject?, key: String): Int? {
        val el = obj?.get(key) ?: return null
        if (!el.isJsonPrimitive) return null
        val prim = el.asJsonPrimitive
        if (!prim.isNumber) return null
        val raw = prim.asString.trim()
        if (!STRICT_INT_REGEX.matches(raw)) return null
        return raw.toIntOrNull()
    }

    private fun extractStrictPrimitiveText(obj: JsonObject?, key: String): Pair<Boolean, String?> {
        if (obj == null || !obj.has(key)) return false to null
        val el = obj.get(key)
        if (el == null || el.isJsonNull || !el.isJsonPrimitive) return true to null
        val prim = el.asJsonPrimitive
        if (prim.isBoolean) return true to null
        if (prim.isNumber) {
            val rawNum = prim.asString.trim()
            if (!STRICT_INT_REGEX.matches(rawNum)) return true to null
            return true to rawNum
        }
        if (prim.isString) {
            return true to prim.asString.trim()
        }
        return true to null
    }

    private fun resolveQqBoundUnblock(params: Map<String, String>): Pair<Int, String> {
        val songName = params["name"]?.trim().orEmpty()
        val artist = params["artist"]?.trim().orEmpty()
        val expectedDurationMs = params["dt"]?.toLongOrNull()?.takeIf { it > 0L } ?: 0L
        val rawMid = params["mid"]?.trim().orEmpty()
        val exactMid = rawMid.takeIf { isValidQqSongMid(it) }
        val allowSearchFallback = params["allowSearchFallback"]?.trim()?.lowercase(Locale.ROOT) != "false"
        val rawCookie = params["cookie"]?.trim().orEmpty()
        val cookieMap = extractQqCookieMap(emptyList(), rawCookie)
        val uid = normalizeQqUin(cookieMap["uin"] ?: cookieMap["p_uin"])
        val hasAuth = QQ_AUTH_KEYS.any { !cookieMap[it].isNullOrBlank() }
        val normalizedCookie = formatCookieMap(cookieMap)
        if (uid.isEmpty() || !hasAuth || normalizedCookie.isEmpty()) {
            return 401 to gson.toJson(
                mapOf("code" to 401, "authExpired" to true, "message" to "QQ 音乐凭据无效或已失效")
            )
        }
        if (exactMid == null && songName.isEmpty()) {
            return 404 to gson.toJson(mapOf("code" to 404, "message" to "缺少歌曲名或有效 QQ 曲目 ID"))
        }

        val requestedTimeoutMs = params["timeoutMs"]?.toLongOrNull()
        val totalBudgetMs = (requestedTimeoutMs ?: MAX_QQ_UNBLOCK_TOTAL_MS)
            .coerceIn(MIN_QQ_UNBLOCK_TOTAL_MS, MAX_QQ_UNBLOCK_TOTAL_MS)
        val deadlineMs = clockMs() + totalBudgetMs
        fun isBudgetExhausted(): Boolean = clockMs() >= deadlineMs

        fun authExpiredResponse(): Pair<Int, String> =
            401 to gson.toJson(
                mapOf("code" to 401, "authExpired" to true, "message" to "QQ 音乐登录状态已失效")
            )

        fun requestQqVkey(mid: String): QqVkeyOutcome {
            if (Thread.currentThread().isInterrupted) throw InterruptedException()
            if (isBudgetExhausted()) return QqVkeyOutcome()
            val vkeyPayload = gson.toJson(
                mapOf(
                    "comm" to mapOf("uin" to (uid.toLongOrNull() ?: 0L), "format" to "json", "ct" to 24, "cv" to 0),
                    "req_vkey" to mapOf(
                        "module" to "music.vkey.GetVkey",
                        "method" to "CgiGetVkey",
                        "param" to mapOf(
                            "guid" to "8912432100",
                            "songmid" to listOf(mid),
                            "songtype" to listOf(0),
                            "uin" to uid,
                            "loginflag" to 1,
                            "platform" to "20"
                        )
                    )
                )
            )
            val vkeyRaw = postQqMusicu(vkeyPayload, normalizedCookie)
            if (Thread.currentThread().isInterrupted) throw InterruptedException()
            val vkeyRoot = runCatching { JsonParser.parseString(vkeyRaw).asJsonObject }.getOrNull()
                ?: return QqVkeyOutcome()
            val topCode = extractOptionalInt(vkeyRoot, "code")
            val reqVkeyObj = vkeyRoot.getAsJsonObject("req_vkey")
            val reqCode = extractOptionalInt(reqVkeyObj, "code")
            if (topCode in QQ_AUTH_EXPIRED_CODES || reqCode in QQ_AUTH_EXPIRED_CODES) {
                return QqVkeyOutcome(authExpired = true)
            }
            if ((topCode != null && topCode != 0) || (reqCode != null && reqCode != 0)) {
                return QqVkeyOutcome()
            }
            val vkeyData = reqVkeyObj?.getAsJsonObject("data") ?: return QqVkeyOutcome()
            val retCode = extractOptionalInt(vkeyData, "retcode")
            if (retCode != null && retCode != 0) {
                return QqVkeyOutcome()
            }
            val infoObj = vkeyData.getAsJsonArray("midurlinfo")
                ?.firstOrNull()
                ?.takeIf { it.isJsonObject }
                ?.asJsonObject
                ?: return QqVkeyOutcome()
            val infoResult = extractOptionalInt(infoObj, "result")
            val infoSubcode = extractOptionalInt(infoObj, "subcode")
            if ((infoResult != null && infoResult != 0) || (infoSubcode != null && infoSubcode != 0)) {
                return QqVkeyOutcome()
            }
            val echoedMid = infoObj.get("songmid")?.takeIf { !it.isJsonNull }?.asString?.trim().orEmpty()
            if (echoedMid.isNotEmpty() && echoedMid != mid) {
                return QqVkeyOutcome()
            }
            val purl = infoObj.get("purl")?.takeIf { !it.isJsonNull }?.asString?.trim().orEmpty()
            if (purl.isEmpty()) return QqVkeyOutcome()

            val sipCandidates = ArrayList<String?>()
            val sipArr = vkeyData.getAsJsonArray("sip")
            if (sipArr != null && sipArr.size() > 0) {
                for (el in sipArr) {
                    val s = runCatching { el.takeIf { !it.isJsonNull }?.asString?.trim() }.getOrNull()
                    if (!s.isNullOrEmpty()) sipCandidates.add(s)
                }
            }
            if (sipCandidates.isEmpty()) {
                sipCandidates.add(QQ_DEFAULT_SIP)
            }
            val safeUrl = sipCandidates.firstNotNullOfOrNull { sip -> validateSafeQqMediaUrl(sip, purl) }
                ?: return QqVkeyOutcome()
            val br = inferQqBitrateFromPurl(purl)
            val probe = mediaProbeChecker
            if (probe != null) {
                if (isBudgetExhausted()) return QqVkeyOutcome()
                if (!probe.invoke(safeUrl, expectedDurationMs, br)) {
                    return QqVkeyOutcome()
                }
            }
            return QqVkeyOutcome(url = safeUrl, br = br)
        }

        fun successResponse(url: String, br: Int, matchedMid: String, matchedBy: String): Pair<Int, String> =
            200 to gson.toJson(
                mapOf(
                    "code" to 200,
                    "message" to "success",
                    "data" to mapOf(
                        "url" to url,
                        "br" to br,
                        "size" to 0,
                        "platform" to "qq-bound",
                        "gain" to 0,
                        "mid" to matchedMid,
                        "matchedBy" to matchedBy,
                        "verified" to (mediaProbeChecker != null)
                    )
                )
            )

        val attemptedMids = LinkedHashSet<String>()
        var vkeyAttempts = 0

        // 1. 优先复用已验证的精确 QQ mid 直取播放链接，避免无谓模糊搜索
        if (exactMid != null) {
            attemptedMids.add(exactMid)
            vkeyAttempts++
            val direct = requestQqVkey(exactMid)
            if (direct.authExpired) return authExpiredResponse()
            if (direct.url != null) {
                return successResponse(direct.url, direct.br, exactMid, "exact_mid")
            }
        }

        // 2. 原始 mid 不可用或未提供有效 mid 时，按受限同录音严格匹配回退搜索，总取链次数 <= 3
        if (allowSearchFallback && songName.isNotEmpty() && vkeyAttempts < MAX_QQ_VKEY_ATTEMPTS && !isBudgetExhausted()) {
            if (Thread.currentThread().isInterrupted) throw InterruptedException()
            val keyword = "$songName $artist".trim()
            val searchPayload = gson.toJson(
                mapOf(
                    "comm" to mapOf("uin" to (uid.toLongOrNull() ?: 0L), "format" to "json", "ct" to 24, "cv" to 0),
                    "req_0" to mapOf(
                        "module" to "music.search.SearchCgiService",
                        "method" to "DoSearchForQQMusicDesktop",
                        "param" to mapOf(
                            "query" to keyword,
                            "page_num" to 1,
                            "num_per_page" to QQ_BOUND_SEARCH_LIMIT,
                            "search_type" to 0
                        )
                    )
                )
            )
            val searchRaw = postQqMusicu(searchPayload, normalizedCookie)
            if (Thread.currentThread().isInterrupted) throw InterruptedException()
            val searchRoot = runCatching { JsonParser.parseString(searchRaw).asJsonObject }.getOrNull()
                ?: return 404 to gson.toJson(mapOf("code" to 404, "message" to "QQ 音乐搜索响应异常"))
            val topSearchCode = extractOptionalInt(searchRoot, "code")
            val reqSearchObj = searchRoot.getAsJsonObject("req_0")
            val reqSearchCode = extractOptionalInt(reqSearchObj, "code")
            if (topSearchCode in QQ_AUTH_EXPIRED_CODES || reqSearchCode in QQ_AUTH_EXPIRED_CODES) {
                return authExpiredResponse()
            }
            if ((topSearchCode != null && topSearchCode != 0) || (reqSearchCode != null && reqSearchCode != 0)) {
                return 404 to gson.toJson(mapOf("code" to 404, "message" to "QQ 音乐搜索暂不可用"))
            }
            val songList = reqSearchObj
                ?.getAsJsonObject("data")
                ?.getAsJsonObject("body")
                ?.getAsJsonObject("song")
                ?.getAsJsonArray("list")
            val rankedCandidates = selectQqBoundCandidates(
                songList = songList,
                targetTitle = songName,
                targetArtists = artist,
                expectedDurationMs = expectedDurationMs,
                strictSameRecording = true
            )
            for (candidate in rankedCandidates) {
                if (vkeyAttempts >= MAX_QQ_VKEY_ATTEMPTS || isBudgetExhausted()) break
                val candMid = candidate.get("mid")?.takeIf { !it.isJsonNull }?.asString?.trim().orEmpty()
                if (!isValidQqSongMid(candMid) || !attemptedMids.add(candMid)) continue
                vkeyAttempts++
                val res = requestQqVkey(candMid)
                if (res.authExpired) return authExpiredResponse()
                if (res.url != null) {
                    return successResponse(res.url, res.br, candMid, "search")
                }
            }
        }
        return 404 to gson.toJson(mapOf("code" to 404, "message" to "当前 QQ 凭据未能取得该曲目播放链接"))
    }

    internal fun searchQqCatalogPage(
        keywords: String,
        page: Int = 1,
        limit: Int = 30,
        rawCookie: String = ""
    ): CatalogPage {
        val cleanQuery = keywords.trim().take(80)
        if (cleanQuery.isEmpty() || rawCookie.isBlank()) throw IllegalStateException("Invalid QQ catalog response")
        val cookieMap = extractQqCookieMap(emptyList(), rawCookie)
        val uid = normalizeQqUin(cookieMap["uin"] ?: cookieMap["p_uin"])
        val normalizedCookie = formatCookieMap(cookieMap)
        if (uid.isEmpty() || normalizedCookie.isEmpty()) throw IllegalStateException("Invalid QQ catalog response")

        val safePage = page.coerceIn(1, 10)
        val safeLimit = limit.coerceIn(1, 50)
        val payload = gson.toJson(
            mapOf(
                "comm" to mapOf("uin" to (uid.toLongOrNull() ?: 0L), "format" to "json", "ct" to 24, "cv" to 0),
                "req_0" to mapOf(
                    "module" to "music.search.SearchCgiService",
                    "method" to "DoSearchForQQMusicDesktop",
                    "param" to mapOf(
                        "query" to cleanQuery,
                        "page_num" to safePage,
                        "num_per_page" to safeLimit,
                        "search_type" to 0
                    )
                )
            )
        )
        val raw = executePostJson(
            "https://u.y.qq.com/cgi-bin/musicu.fcg",
            payload,
            mapOf("Referer" to QQ_REFERER, "Origin" to "https://y.qq.com", "Cookie" to normalizedCookie),
            qqClient.newBuilder().callTimeout(6500, TimeUnit.MILLISECONDS).build(),
            SafeHttpGuard.QQ_AUTH_ALLOWED_DOMAINS,
            strict = true
        )
        val root = JsonParser.parseString(raw).asJsonObject
        val list = root.getAsJsonObject("req_0")
            ?.getAsJsonObject("data")
            ?.getAsJsonObject("body")
            ?.getAsJsonObject("song")
            ?.getAsJsonArray("list")
            ?: throw IllegalStateException("Invalid QQ catalog response")

        val albumMidRegex = Regex("^[A-Za-z0-9]{6,32}$")
        val out = ArrayList<Map<String, Any?>>(list.size())
        for (el in list) {
            val s = runCatching { el.asJsonObject }.getOrNull() ?: continue
            val mid = s.get("mid")?.takeIf { !it.isJsonNull }?.asString?.trim()?.take(64).orEmpty()
            val name = s.get("name")?.takeIf { !it.isJsonNull }?.asString?.trim()?.take(120).orEmpty()
            if (mid.isEmpty() || name.isEmpty()) continue
            val singers = s.getAsJsonArray("singer")
            val artists = singers?.mapNotNull { a ->
                a.asJsonObject.get("name")?.takeIf { !it.isJsonNull }?.asString?.trim()?.take(60)
            }?.filter { it.isNotEmpty() }?.map { mapOf("id" to 0, "name" to it) }
                ?.takeIf { it.isNotEmpty() }
                ?: listOf(mapOf("id" to 0, "name" to "未知歌手"))
            val albumObj = s.getAsJsonObject("album")
            val albumMid = albumObj?.get("mid")?.takeIf { !it.isJsonNull }?.asString?.trim().orEmpty()
            val albumName = albumObj?.get("name")?.takeIf { !it.isJsonNull }?.asString?.trim()?.take(120).orEmpty()
            val picUrl = if (albumMidRegex.matches(albumMid)) {
                "https://y.qq.com/music/photo_new/T002R300x300M000$albumMid.jpg"
            } else ""
            val intervalSec = s.get("interval")?.takeIf { !it.isJsonNull }?.asLong ?: 0L
            out.add(
                mapOf(
                    "provider" to "qq",
                    "trackId" to mid,
                    "picId" to albumMid,
                    "picUrl" to picUrl,
                    "name" to name,
                    "artists" to artists,
                    "album" to albumName,
                    "dt" to intervalSec * 1000L
                )
            )
        }
        return CatalogPage(out, list.size() >= safeLimit)
    }

    private fun enc(value: String): String = URLEncoder.encode(value, "UTF-8")
}
