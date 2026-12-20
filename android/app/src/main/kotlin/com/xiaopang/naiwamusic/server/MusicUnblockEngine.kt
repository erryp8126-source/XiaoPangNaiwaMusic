package com.xiaopang.naiwamusic.server

import android.util.Log
import com.google.gson.Gson
import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.Call
import okhttp3.FormBody
import okhttp3.Headers
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.ByteArrayOutputStream
import java.io.InterruptedIOException
import java.net.URI
import java.net.URLEncoder
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.abs

/**
 * 手机内置多音源解锁与 CORS-Free HTTP 引擎
 * 支持酷我 / 酷狗 / 咪咕 / GD音乐台以及 LX Music 脚本与云同步无跨域请求代理
 */
class MusicUnblockEngine internal constructor(
    private val clockMs: () -> Long = { System.currentTimeMillis() },
    private val customSourceRunner: ((String) -> UnblockResult?)? = null,
    private val customProbeExecutor: ((Request) -> Response)? = null
) {
    constructor() : this(
        clockMs = { System.currentTimeMillis() },
        customSourceRunner = null,
        customProbeExecutor = null
    )

    internal constructor(customProbeExecutor: ((Request) -> Response)?) : this(
        clockMs = { System.currentTimeMillis() },
        customSourceRunner = null,
        customProbeExecutor = customProbeExecutor
    )

    @Volatile
    private var customHttpTextExecutor: ((String, Map<String, String>) -> String?)? = null

    @Volatile
    private var crossPlatformIdStore: CrossPlatformTrackIdStore? = null

    @Volatile
    private var idMappingObserver: ((IdMappingEvent) -> Unit)? = null

    fun setCrossPlatformTrackIdStore(store: CrossPlatformTrackIdStore?) {
        crossPlatformIdStore = store
    }

    internal fun configureCrossPlatformTesting(
        store: CrossPlatformTrackIdStore? = null,
        httpTextExecutor: ((String, Map<String, String>) -> String?)? = null,
        observer: ((IdMappingEvent) -> Unit)? = null
    ) {
        crossPlatformIdStore = store
        customHttpTextExecutor = httpTextExecutor
        idMappingObserver = observer
    }

    internal val healthTracker = SourceHealthTracker(clockMs = clockMs)
    private val idMappingStats = ConcurrentHashMap<String, AtomicLong>()

    private fun recordIdMappingEvent(platform: String, hitType: IdMappingHitType) {
        val statKey = "${platform}_${hitType.name.lowercase(Locale.ROOT)}"
        idMappingStats.computeIfAbsent(statKey) { AtomicLong(0L) }.incrementAndGet()
        idMappingObserver?.invoke(IdMappingEvent(platform = platform, hitType = hitType))
    }

    fun getIdMappingStats(): Map<String, Long> =
        idMappingStats.entries.associate { it.key to it.value.get() }

    fun crossPlatformClearGeneration(): Long = crossPlatformIdStore?.currentGeneration() ?: 0L

    fun clearCrossPlatformTrackMappings() {
        crossPlatformIdStore?.clear()
    }

    fun confirmPlaybackForUrl(
        originalSource: String?,
        songId: String,
        songName: String,
        artists: String,
        expectedDurationMs: Long,
        actualDurationMs: Long,
        playUrl: String,
        expectedGeneration: Long = crossPlatformClearGeneration()
    ): Boolean {
        val store = crossPlatformIdStore ?: return false
        val identity = TrackIdentity.from(
            originalSource = originalSource,
            songId = songId,
            songName = songName,
            artists = artists,
            expectedDurationMs = expectedDurationMs
        ) ?: return false
        val learnedPlatform = store.confirmPendingCandidate(
            url = playUrl,
            identity = identity,
            actualDurationMs = actualDurationMs,
            expectedDurationMs = expectedDurationMs,
            expectedGeneration = expectedGeneration
        ) ?: return false
        recordIdMappingEvent(learnedPlatform.key, IdMappingHitType.LEARNED)
        return true
    }

    private data class WorkerCancelContext(
        val timeoutSeen: AtomicBoolean,
        val cancelCallbacks: CopyOnWriteArrayList<() -> Unit> = CopyOnWriteArrayList(),
        val cancelled: AtomicBoolean = AtomicBoolean(false),
        val skipProbe: Boolean = false
    )

    private class RaceWorkerHandle(
        val job: Job,
        val ctx: WorkerCancelContext
    ) {
        fun cancelAll() {
            if (ctx.cancelled.compareAndSet(false, true)) {
                ctx.cancelCallbacks.forEach { cb -> runCatching { cb.invoke() } }
            }
            job.cancel()
        }
    }

    private val raceWorkerScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val activeWorkerContext = ThreadLocal<WorkerCancelContext?>()

    internal fun registerWorkerCancelCallback(onCancel: () -> Unit) {
        val ctx = activeWorkerContext.get()
        if (ctx != null) {
            ctx.cancelCallbacks.add(onCancel)
            if (ctx.cancelled.get() || Thread.currentThread().isInterrupted) {
                runCatching { onCancel.invoke() }
            }
        } else if (Thread.currentThread().isInterrupted) {
            runCatching { onCancel.invoke() }
        }
    }

    private fun registerActiveCall(call: Call) {
        registerWorkerCancelCallback { call.cancel() }
    }

    private fun isCurrentWorkerCancelled(): Boolean =
        activeWorkerContext.get()?.cancelled?.get() == true || Thread.currentThread().isInterrupted

    @Volatile
    private var syncHostsProvider: () -> Set<String> = { emptySet() }

    fun setSyncHostsProvider(provider: () -> Set<String>) {
        syncHostsProvider = provider
    }

    companion object {
        private const val TAG = "MusicUnblockEngine"
        private const val DEFAULT_UA =
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36"
        internal val DEFAULT_ENABLED_SOURCES = listOf("pyncmd", "gdmusic", "migu", "kugou", "kuwo")
        internal val PRIMARY_TIER_SOURCES = setOf("pyncmd", "gdmusic", "migu", "kugou")
        internal const val SEARCH_HTTP_TIMEOUT_MS = 3_500L
        internal const val ID_MAP_HTTP_TIMEOUT_MS = 1_500L
        internal const val ID_MAP_TOTAL_BUDGET_MS = 2_000L
        internal const val CATALOG_HTTP_TIMEOUT_MS = 6_500L
        internal const val PROBE_HTTP_TIMEOUT_MS = 1_800L
        internal const val TOTAL_UNBLOCK_TIMEOUT_MS = 6_000L
        internal const val MAX_CONCURRENT_SOURCES = 2
        internal const val VERIFIED_URL_CACHE_TTL_MS = 4L * 60L * 1000L
        internal const val MAX_VERIFIED_CACHE_ENTRIES = 300

        internal fun buildVerifiedCacheKey(
            originalSource: String?,
            songId: String,
            songName: String,
            artists: String,
            expectedDurationMs: Long,
            candidates: List<String>
        ): String {
            val normalizedOrigin = TrackIdentity.normalizeOriginalSource(originalSource, songId)
                ?: originalSource?.trim()?.lowercase(Locale.ROOT).orEmpty()
            val durationBucket = TrackIdentity.durationBucket(expectedDurationMs)
            val normArtists = TrackIdentity.normalizeArtistsForKey(artists)
            val orderedSources = candidates.joinToString(",") { SourceHealthTracker.normalizeSourceKey(it) }
            return "$normalizedOrigin|${songId.trim()}|${normalizeTrackText(songName)}|$normArtists|$durationBucket|$orderedSources"
        }
        internal const val SOURCE_FAILURE_THRESHOLD = 2
        internal const val SOURCE_COOLDOWN_MS = 5L * 60L * 1000L
        internal const val MIN_VALID_AUDIO_BYTES = 800L * 1024L // 800 KB：拦截 11s 320k 酷我提示音（~450 KB）等占位小文件
        internal const val MIN_SHORT_TRACK_AUDIO_BYTES = 80L * 1024L // 80 KB：原曲 < 30 秒时适度放宽
        private const val MAX_MP3_ID3_SKIP_BYTES = 262_144L
        private const val MP3_HEADER_SLICE_BYTES = 2048L
        internal const val SHORT_TRACK_DURATION_THRESHOLD_MS = 30_000L
        internal const val MIN_CANDIDATE_PASS_SCORE = 35
        internal const val REJECT_CANDIDATE_SCORE = Int.MIN_VALUE
        internal const val MAX_PROXY_RESPONSE_BYTES = 6 * 1024 * 1024 // 6 MB 上限，防恶意流触发 OOM
        internal const val MAX_UNBLOCK_TEXT_BYTES = 4 * 1024 * 1024 // 4 MB 文本读取上限
        internal const val MIN_PROXY_TIMEOUT_MS = 1_000L
        internal const val MAX_PROXY_TIMEOUT_MS = 60_000L

        internal fun clampProxyTimeoutMs(timeoutMs: Long): Long =
            timeoutMs.coerceIn(MIN_PROXY_TIMEOUT_MS, MAX_PROXY_TIMEOUT_MS)

        internal fun isSourceApplicable(sourceKey: String, songId: String, keyword: String): Boolean {
            return when (SourceHealthTracker.normalizeSourceKey(sourceKey)) {
                "pyncmd" -> songId.isNotBlank() && songId.all { it.isDigit() }
                "gdmusic" -> keyword.isNotBlank() || decodeExternalTrackId(songId)?.first == "joox"
                "kuwo", "kugou", "migu" -> keyword.isNotBlank()
                else -> false
            }
        }

        private val EXTERNAL_ID_REGEX = Regex("^ext_(joox|migu|qq|generic)_([A-Za-z0-9_-]{1,160})$")

        internal fun decodeExternalTrackId(songId: String): Pair<String, String>? {
            val match = EXTERNAL_ID_REGEX.matchEntire(songId.trim()) ?: return null
            val provider = match.groupValues[1]
            val encoded = match.groupValues[2]
            return runCatching {
                val decoded = String(java.util.Base64.getUrlDecoder().decode(encoded), Charsets.UTF_8).trim()
                if (decoded.isEmpty()) null else provider to decoded
            }.getOrNull()
        }

        internal fun independentFirst(sources: List<String>): List<String> {
            val gd = setOf("pyncmd", "gdmusic")
            if (sources.size < 3 || sources.take(2).any { it !in gd }) return sources
            val index = sources.indexOfFirst { it !in gd }
            return if (index < 2) sources else sources.toMutableList().apply { add(1, removeAt(index)) }
        }

        internal class SourceHealthTracker(
            private val failureThreshold: Int = SOURCE_FAILURE_THRESHOLD,
            private val cooldownMs: Long = SOURCE_COOLDOWN_MS,
            private val clockMs: () -> Long = { System.currentTimeMillis() }
        ) {
            companion object {
                fun normalizeSourceKey(raw: String): String {
                    return when (val trimmed = raw.trim().lowercase(Locale.ROOT)) {
                        "qq", "joox" -> "gdmusic"
                        else -> trimmed
                    }
                }
            }

            private data class State(
                var consecutiveFailures: Int = 0,
                var cooldownUntilMs: Long = 0L
            )

            private val lock = Any()
            private val states = ConcurrentHashMap<String, State>()

            fun recordGdConnection(ok: Boolean) {
                if (ok) recordSuccess("gd-transport") else recordFailure("gd-transport")
            }

            fun isCoolingDown(source: String): Boolean {
                val key = normalizeSourceKey(source)
                if (key.isEmpty()) return false
                if ((key == "pyncmd" || key == "gdmusic") && isCoolingDown("gd-transport")) return true
                val now = clockMs()
                synchronized(lock) {
                    val state = states[key] ?: return false
                    if (state.cooldownUntilMs <= 0L) return false
                    if (now >= state.cooldownUntilMs) {
                        state.consecutiveFailures = 0
                        state.cooldownUntilMs = 0L
                        return false
                    }
                    return true
                }
            }

            fun recordSuccess(source: String) {
                val key = normalizeSourceKey(source)
                if (key.isEmpty()) return
                synchronized(lock) {
                    val state = states.getOrPut(key) { State() }
                    state.consecutiveFailures = 0
                    state.cooldownUntilMs = 0L
                }
            }

            fun recordFailure(source: String) {
                val key = normalizeSourceKey(source)
                if (key.isEmpty()) return
                val now = clockMs()
                synchronized(lock) {
                    val state = states.getOrPut(key) { State() }
                    if (state.cooldownUntilMs > 0L && now >= state.cooldownUntilMs) {
                        state.consecutiveFailures = 0
                        state.cooldownUntilMs = 0L
                    }
                    state.consecutiveFailures += 1
                    if (state.consecutiveFailures >= failureThreshold) {
                        state.cooldownUntilMs = now + cooldownMs
                    }
                }
            }

            fun partitionSources(ordered: List<String>): Pair<List<String>, List<String>> {
                val healthy = ArrayList<String>(ordered.size)
                val cooled = ArrayList<String>()
                val seen = LinkedHashSet<String>()
                for (raw in ordered) {
                    val key = normalizeSourceKey(raw)
                    if (key.isEmpty() || !seen.add(key)) continue
                    if (isCoolingDown(key)) {
                        cooled.add(key)
                    } else {
                        healthy.add(key)
                    }
                }
                return healthy to cooled
            }
        }

        internal fun readBoundedResponseText(
            resp: Response,
            maxBytes: Int,
            throwOnOverflow: Boolean = true
        ): String {
            val body = resp.body ?: return ""
            val contentLength = body.contentLength()
            if (throwOnOverflow && contentLength > maxBytes.toLong()) {
                throw IllegalStateException("Response body exceeds $maxBytes byte limit")
            }
            val out = ByteArrayOutputStream()
            val buf = ByteArray(8192)
            var totalRead = 0
            body.byteStream().use { input ->
                while (true) {
                    val read = input.read(buf)
                    if (read == -1) break
                    if (totalRead + read > maxBytes) {
                        if (throwOnOverflow) {
                            throw IllegalStateException("Response body exceeds $maxBytes byte limit")
                        }
                        val remaining = maxBytes - totalRead
                        if (remaining > 0) {
                            out.write(buf, 0, remaining)
                        }
                        break
                    }
                    out.write(buf, 0, read)
                    totalRead += read
                }
            }
            val charset = runCatching { body.contentType()?.charset(Charsets.UTF_8) }.getOrNull() ?: Charsets.UTF_8
            return out.toString(charset.name())
        }

        internal fun serializeResponseHeaders(headers: Headers): JsonObject {
            val respHeaders = JsonObject()
            for (name in headers.names()) {
                val values = headers.values(name)
                val lowerName = name.lowercase(Locale.ROOT)
                if (values.size > 1) {
                    val arr = JsonArray()
                    values.forEach { arr.add(it) }
                    respHeaders.add(lowerName, arr)
                } else if (values.size == 1) {
                    respHeaders.addProperty(lowerName, values[0])
                }
            }
            return respHeaders
        }

        private fun nextNonWhitespaceChar(text: String, startIdx: Int): Char? {
            var idx = startIdx
            while (idx < text.length) {
                val ch = text[idx]
                if (!ch.isWhitespace()) return ch
                idx++
            }
            return null
        }

        private fun convertSingleQuotedJsonToStandard(raw: String): String {
            val sb = StringBuilder(raw.length)
            var inDoubleQuote = false
            var inSingleQuote = false
            var escaped = false
            var i = 0
            while (i < raw.length) {
                val ch = raw[i]
                if (inDoubleQuote) {
                    sb.append(ch)
                    if (escaped) {
                        escaped = false
                    } else if (ch == '\\') {
                        escaped = true
                    } else if (ch == '"') {
                        inDoubleQuote = false
                    }
                } else if (inSingleQuote) {
                    if (escaped) {
                        if (ch == '\'') {
                            sb.append('\'')
                        } else {
                            sb.append('\\').append(ch)
                        }
                        escaped = false
                    } else if (ch == '\\') {
                        escaped = true
                    } else if (ch == '"') {
                        sb.append("\\\"")
                    } else if (ch == '\'') {
                        val nextNonWs = nextNonWhitespaceChar(raw, i + 1)
                        val isClosingDelimiter =
                            nextNonWs == null ||
                                nextNonWs == ',' ||
                                nextNonWs == ':' ||
                                nextNonWs == '}' ||
                                nextNonWs == ']'
                        if (isClosingDelimiter) {
                            inSingleQuote = false
                            sb.append('"')
                        } else {
                            sb.append('\'')
                        }
                    } else {
                        sb.append(ch)
                    }
                } else {
                    when (ch) {
                        '"' -> {
                            inDoubleQuote = true
                            sb.append(ch)
                        }
                        '\'' -> {
                            inSingleQuote = true
                            sb.append('"')
                        }
                        else -> sb.append(ch)
                    }
                }
                i++
            }
            return sb.toString()
        }

        internal fun parseKuwoSearchJson(rawBody: String): JsonObject? {
            val trimmed = rawBody.trim()
            if (trimmed.isEmpty()) return null
            val direct = runCatching {
                val el = JsonParser.parseString(trimmed)
                if (el.isJsonObject) el.asJsonObject else null
            }.getOrNull()
            if (direct != null) return direct

            val normalized = convertSingleQuotedJsonToStandard(trimmed)
            return runCatching {
                val el = JsonParser.parseString(normalized)
                if (el.isJsonObject) el.asJsonObject else null
            }.getOrNull()
        }
        private const val MAX_SEARCH_CANDIDATES = 8
        private const val MAX_PROBING_CANDIDATES = 3
        private val CONTENT_RANGE_INFO_REGEX = Regex("""^bytes\s+(\d+)-(\d+)/(\d+|\*)$""", RegexOption.IGNORE_CASE)
        private val AUDIO_URL_EXT_REGEX = Regex("""\.(?:mp3|flac|m4a|aac|ogg|oga|wav|opus)(?:$|[?#])""", RegexOption.IGNORE_CASE)
        private val DURATION_CLOCK_REGEX = Regex("""^(\d+):(\d{1,2})(?::(\d{1,2}))?$""")
        private val ARTIST_SPLIT_REGEX = Regex("""[\s/,&、+·;；|×]+""")
        private val TRAILING_VERSION_DASH_REGEX = Regex(
            """\s+[\-–—]\s+(?:live|现场|dj|remix|伴奏|翻唱|cover|片段|铃声|纯音乐|instrumental|karaoke|ktv|试听|串烧|高潮版|slowed|sped\s+up|speed\s+up|ver\.?|version|edit|mix|acoustic|single|album(?:\s+version)?|remaster(?:ed)?(?:\s+\d{4})?|\d{4}\s+(?:remaster(?:ed)?|ver\.?|version|mix|live)|radio(?:\s+edit)?|studio|original|原版|专辑|电影|电视剧|影视|主题曲|插曲|片尾曲|片头曲|ost).*$""",
            RegexOption.IGNORE_CASE
        )
        private val TRAILING_FEAT_REGEX = Regex(
            """\s+(?:feat\.?|ft\.?|featuring)(?:\s+.*)?$""",
            RegexOption.IGNORE_CASE
        )
        private val ALIAS_NOISE_ASCII_MARKERS = listOf(
            "feat", "ft", "featuring", "ver", "version", "edit", "mix", "acoustic",
            "remaster", "remastered", "single", "album", "studio", "demo",
            "original", "ost", "vip", "from", "radio"
        )
        private val ALIAS_NOISE_CN_MARKERS = listOf(
            "专辑", "电影", "电视剧", "影视", "原声", "主题曲", "插曲",
            "片尾曲", "片头曲", "原版", "完整版", "官方", "版"
        )
        private val ARTIST_CONNECTOR_TOKENS = setOf("feat", "ft", "featuring")
        private val GENERIC_ARTIST_STOPWORDS = setOf(
            "the", "a", "an", "and", "of", "in", "on", "to", "for", "with", "by", "from",
            "dj", "mc", "mr", "ms", "mrs", "dr", "band", "music", "official", "studio",
            "orchestra", "chorus", "feat", "ft", "featuring", "vs"
        )

        private fun isCjkChar(ch: Char): Boolean = ch in '\u4E00'..'\u9FFF' || ch in '\u3400'..'\u4DBF'

        private fun artistTokensMatch(a: String, b: String): Boolean {
            if (a == b) return true
            val (shorter, longer) = if (a.length <= b.length) a to b else b to a
            if (shorter.length < 2) return false
            val cjkPart = longer.filter(::isCjkChar)
            val asciiPart = longer.filter { it in 'a'..'z' || it in '0'..'9' }
            if (cjkPart.isEmpty() || asciiPart.isEmpty()) return false
            return (cjkPart.length >= 2 && shorter == cjkPart) ||
                (asciiPart.length >= 2 && shorter == asciiPart)
        }
        private val SEVERE_ASCII_VERSION_MARKERS = listOf(
            "dj",
            "remix",
            "cover",
            "instrumental",
            "karaoke",
            "ktv",
            "slowed",
            "sped up",
            "speed up"
        )
        private val SEVERE_CN_VERSION_MARKERS = listOf(
            "伴奏",
            "翻唱",
            "片段",
            "铃声",
            "纯音乐",
            "试听",
            "串烧",
            "高潮版"
        )
        private val KUWO_SUSPICIOUS_URL_REGEX = Regex(
            """(^|[/?&_=-])(audition|shiting|tishi|viptip|vip[_-]?tip|free[_-]?tip|notice|prompt|trylisten|try[_-]?listen|preview)([/?&_=.-]|$)""",
            RegexOption.IGNORE_CASE
        )
        private val DISALLOWED_AUDIO_CONTENT_TYPES = setOf(
            "text/html",
            "application/json",
            "application/xml",
            "text/plain",
            "text/xml"
        )

        private fun isAsciiLetter(ch: Char): Boolean = ch in 'a'..'z' || ch in 'A'..'Z'

        internal fun containsAsciiWord(normalizedLower: String, wordLower: String): Boolean {
            if (normalizedLower.isEmpty() || wordLower.isEmpty()) return false
            var fromIndex = 0
            while (fromIndex <= normalizedLower.length - wordLower.length) {
                val idx = normalizedLower.indexOf(wordLower, startIndex = fromIndex)
                if (idx < 0) return false
                val beforeOk = idx == 0 || !isAsciiLetter(normalizedLower[idx - 1])
                val afterIdx = idx + wordLower.length
                val afterOk = afterIdx >= normalizedLower.length || !isAsciiLetter(normalizedLower[afterIdx])
                if (beforeOk && afterOk) return true
                fromIndex = idx + 1
            }
            return false
        }

        internal fun hasLiveMarker(normalizedLower: String): Boolean {
            return containsAsciiWord(normalizedLower, "live") || normalizedLower.contains("现场")
        }

        private fun hasSevereVersionMismatch(candNorm: String, targetNorm: String): Boolean {
            for (marker in SEVERE_ASCII_VERSION_MARKERS) {
                if (containsAsciiWord(candNorm, marker) && !containsAsciiWord(targetNorm, marker)) {
                    return true
                }
            }
            for (marker in SEVERE_CN_VERSION_MARKERS) {
                if (candNorm.contains(marker) && !targetNorm.contains(marker)) {
                    return true
                }
            }
            return false
        }

        private fun hasMissingRequestedSevereVersion(candNorm: String, targetNorm: String): Boolean {
            for (marker in SEVERE_ASCII_VERSION_MARKERS) {
                if (containsAsciiWord(targetNorm, marker) && !containsAsciiWord(candNorm, marker)) {
                    return true
                }
            }
            for (marker in SEVERE_CN_VERSION_MARKERS) {
                if (targetNorm.contains(marker) && !candNorm.contains(marker)) {
                    return true
                }
            }
            return false
        }

        private fun extractBracketGroupsContent(text: String): List<String> {
            if (text.isBlank()) return emptyList()
            val groups = ArrayList<String>()
            val current = StringBuilder()
            var parenDepth = 0
            var squareDepth = 0
            var curlyDepth = 0
            fun totalDepth() = parenDepth + squareDepth + curlyDepth
            for (ch in text) {
                when (ch) {
                    '(' -> {
                        if (totalDepth() > 0) current.append(ch)
                        parenDepth++
                    }
                    ')' -> if (parenDepth > 0) {
                        parenDepth--
                        if (totalDepth() == 0) {
                            val item = current.toString().trim()
                            if (item.isNotEmpty()) groups.add(item)
                            current.setLength(0)
                        } else {
                            current.append(ch)
                        }
                    }
                    '[' -> {
                        if (totalDepth() > 0) current.append(ch)
                        squareDepth++
                    }
                    ']' -> if (squareDepth > 0) {
                        squareDepth--
                        if (totalDepth() == 0) {
                            val item = current.toString().trim()
                            if (item.isNotEmpty()) groups.add(item)
                            current.setLength(0)
                        } else {
                            current.append(ch)
                        }
                    }
                    '{' -> {
                        if (totalDepth() > 0) current.append(ch)
                        curlyDepth++
                    }
                    '}' -> if (curlyDepth > 0) {
                        curlyDepth--
                        if (totalDepth() == 0) {
                            val item = current.toString().trim()
                            if (item.isNotEmpty()) groups.add(item)
                            current.setLength(0)
                        } else {
                            current.append(ch)
                        }
                    }
                    else -> if (totalDepth() > 0) current.append(ch)
                }
            }
            return groups
        }

        private fun containsNoiseVersionMarker(groupNorm: String): Boolean {
            if (hasLiveMarker(groupNorm)) return true
            if (SEVERE_ASCII_VERSION_MARKERS.any { containsAsciiWord(groupNorm, it) }) return true
            if (SEVERE_CN_VERSION_MARKERS.any { groupNorm.contains(it) }) return true
            if (ALIAS_NOISE_ASCII_MARKERS.any { containsAsciiWord(groupNorm, it) }) return true
            if (ALIAS_NOISE_CN_MARKERS.any { groupNorm.contains(it) }) return true
            return false
        }

        private fun extractTitleAliases(normalized: String): List<String> {
            return extractBracketGroupsContent(normalized)
                .filterNot { containsNoiseVersionMarker(it) }
                .map { compactTrackText(it) }
                .filter { it.length >= 2 }
                .distinct()
        }

        private fun stripBracketGroups(text: String): String {
            if (text.isBlank()) return ""
            val sb = StringBuilder(text.length)
            var parenDepth = 0
            var squareDepth = 0
            var curlyDepth = 0
            for (ch in text) {
                when (ch) {
                    '(' -> parenDepth++
                    ')' -> if (parenDepth > 0) {
                        parenDepth--
                        if (parenDepth == 0 && squareDepth == 0 && curlyDepth == 0) sb.append(' ')
                    }
                    '[' -> squareDepth++
                    ']' -> if (squareDepth > 0) {
                        squareDepth--
                        if (parenDepth == 0 && squareDepth == 0 && curlyDepth == 0) sb.append(' ')
                    }
                    '{' -> curlyDepth++
                    '}' -> if (curlyDepth > 0) {
                        curlyDepth--
                        if (parenDepth == 0 && squareDepth == 0 && curlyDepth == 0) sb.append(' ')
                    }
                    else -> if (parenDepth == 0 && squareDepth == 0 && curlyDepth == 0) {
                        sb.append(ch)
                    }
                }
            }
            return sb.toString()
        }

        private fun extractWordTokens(text: String): List<String> {
            val tokens = ArrayList<String>()
            val current = StringBuilder()
            for (ch in text) {
                if (ch.isLetterOrDigit()) {
                    current.append(ch.lowercaseChar())
                } else {
                    if (current.length >= 2) {
                        tokens.add(current.toString())
                    }
                    current.setLength(0)
                }
            }
            if (current.length >= 2) {
                tokens.add(current.toString())
            }
            return tokens
        }

        private val dictionary by lazy {
            openCCData.flatMap { it.split(' ') }.associate { it.substringBefore('=') to it.substringAfter('=') }
        }
        private val maxLengths by lazy {
            dictionary.keys.groupBy { it.first() }.mapValues { (_, keys) -> keys.maxOf { it.length } }
        }

        internal fun foldTraditionalChinese(raw: String): String = buildString(raw.length) {
            var i = 0
            while (i < raw.length) {
                var end = minOf(raw.length, i + (maxLengths[raw[i]] ?: 1))
                while (end > i + 1 && raw.substring(i, end) !in dictionary) end--
                val key = raw.substring(i, end)
                append(dictionary[key] ?: key)
                i = end
            }
        }

        internal fun normalizeTrackText(raw: String?): String {
            if (raw.isNullOrBlank()) return ""
            val decoded = raw
                .replace("&amp;", "&", ignoreCase = true)
                .replace("&apos;", "'", ignoreCase = true)
                .replace("&#39;", "'")
                .replace("&quot;", "\"", ignoreCase = true)
                .replace("&nbsp;", " ", ignoreCase = true)
            val sb = StringBuilder(decoded.length)
            for (ch in foldTraditionalChinese(decoded)) {
                val mapped = when {
                    ch in '\uFF01'..'\uFF5E' -> (ch.code - 0xFEE0).toChar()
                    ch == '\u3000' -> ' '
                    ch == '【' || ch == '「' -> '['
                    ch == '】' || ch == '」' -> ']'
                    ch == '《' || ch == '》' -> ' '
                    else -> ch
                }
                sb.append(mapped)
            }
            return sb.toString()
                .lowercase(Locale.ROOT)
                .replace(Regex("""\s+"""), " ")
                .trim()
        }

        internal fun stripBracketSuffixes(normalized: String): String {
            if (normalized.isBlank()) return ""
            val stripped = stripBracketGroups(normalized)
                .replace(TRAILING_VERSION_DASH_REGEX, "")
                .replace(TRAILING_FEAT_REGEX, "")
                .replace(Regex("""\s+"""), " ")
                .trim()
            return stripped.ifBlank { normalized }
        }

        internal fun compactTrackText(text: String): String {
            if (text.isBlank()) return ""
            val sb = StringBuilder(text.length)
            for (ch in text) {
                if (ch.isLetterOrDigit()) {
                    sb.append(ch.lowercaseChar())
                }
            }
            return sb.toString()
        }

        private data class ArtistTokenSets(
            val primary: List<String>,
            val aliases: List<String>
        )

        private fun tokenizeArtistPart(part: String): List<String> {
            if (part.isBlank()) return emptyList()
            val tokens = part.split(ARTIST_SPLIT_REGEX)
                .map { compactTrackText(it) }
                .filter { it.isNotEmpty() && it !in ARTIST_CONNECTOR_TOKENS }
                .distinct()
            val meaningful = tokens.filter { it !in GENERIC_ARTIST_STOPWORDS }
            return meaningful.ifEmpty { tokens }
        }

        private fun extractArtistTokenSets(artists: String?): ArtistTokenSets {
            val norm = normalizeTrackText(artists)
            if (norm.isBlank()) return ArtistTokenSets(emptyList(), emptyList())
            val primary = tokenizeArtistPart(stripBracketGroups(norm)).ifEmpty { tokenizeArtistPart(norm) }
            val aliases = extractBracketGroupsContent(norm)
                .filterNot { g ->
                    hasLiveMarker(g) ||
                        SEVERE_ASCII_VERSION_MARKERS.any { containsAsciiWord(g, it) } ||
                        SEVERE_CN_VERSION_MARKERS.any { g.contains(it) }
                }
                .flatMap { tokenizeArtistPart(it) }
                .filter { it !in primary }
                .distinct()
            return ArtistTokenSets(primary, aliases)
        }

        private fun splitArtistTokens(artists: String?): List<String> {
            val sets = extractArtistTokenSets(artists)
            return (sets.primary + sets.aliases).distinct()
        }

        internal fun parseDurationToMs(raw: String?): Long {
            val trimmed = raw?.trim().orEmpty()
            if (trimmed.isEmpty()) return 0L
            DURATION_CLOCK_REGEX.find(trimmed)?.let { m ->
                val p1 = m.groupValues[1].toLongOrNull() ?: 0L
                val p2 = m.groupValues[2].toLongOrNull() ?: 0L
                val p3Str = m.groupValues.getOrNull(3).orEmpty()
                return if (p3Str.isNotEmpty()) {
                    val p3 = p3Str.toLongOrNull() ?: 0L
                    (p1 * 3600L + p2 * 60L + p3) * 1000L
                } else {
                    (p1 * 60L + p2) * 1000L
                }
            }
            val num = trimmed.toDoubleOrNull() ?: return 0L
            return parseDurationNumberToMs(num)
        }

        internal fun parseDurationNumberToMs(value: Double): Long {
            if (!value.isFinite() || value <= 0.0) return 0L
            return if (value < 10_000.0) {
                (value * 1000.0).toLong()
            } else {
                value.toLong()
            }
        }

        internal fun scoreCandidateMatch(
            targetTitle: String,
            targetArtists: String,
            expectedDurationMs: Long,
            candidateTitle: String,
            candidateArtists: String,
            candidateDurationMs: Long = 0L
        ): Int {
            val targetRawNorm = normalizeTrackText(targetTitle)
            val candRawNorm = normalizeTrackText(candidateTitle)
            val targetCoreStr = stripBracketSuffixes(targetRawNorm)
            val candCoreStr = stripBracketSuffixes(candRawNorm)

            val targetRawCompact = compactTrackText(targetRawNorm)
            val candRawCompact = compactTrackText(candRawNorm)
            val targetCore = compactTrackText(targetCoreStr).ifEmpty { targetRawCompact }
            val candCore = compactTrackText(candCoreStr).ifEmpty { candRawCompact }

            var score = 0

            // 1. 歌名匹配（硬性防串歌闸门）
            if (targetCore.isNotEmpty()) {
                if (candCore.isEmpty()) return REJECT_CANDIDATE_SCORE
                val targetAliases = extractTitleAliases(targetRawNorm)
                val candAliases = extractTitleAliases(candRawNorm)
                val aliasMatched = (targetCore.length >= 2 && candAliases.any { it == targetCore }) ||
                    (candCore.length >= 2 && targetAliases.any { it == candCore })
                score += when {
                    candCore == targetCore || (candRawCompact.isNotEmpty() && candRawCompact == targetRawCompact) -> {
                        if (candRawCompact == targetRawCompact) 70 else 60
                    }
                    aliasMatched -> 52
                    targetCore.length >= 2 && candCore.contains(targetCore) -> 42
                    candCore.length >= 2 && targetCore.contains(candCore) &&
                        candCore.length.toDouble() / targetCore.length.toDouble() >= 0.5 -> 32
                    else -> {
                        val targetTokens = extractWordTokens(targetCoreStr)
                        if (targetTokens.size >= 2 && targetTokens.all { candCore.contains(it) }) {
                            30
                        } else {
                            return REJECT_CANDIDATE_SCORE
                        }
                    }
                }
            }

            // 2. 歌手匹配
            val targetSet = extractArtistTokenSets(targetArtists)
            val candSet = extractArtistTokenSets(candidateArtists)
            val candAll = (candSet.primary + candSet.aliases).distinct()
            fun tokenMatches(t: String, pool: List<String>): Boolean = pool.any { c -> artistTokensMatch(t, c) }
            if ((targetSet.primary.isNotEmpty() || targetSet.aliases.isNotEmpty()) && candAll.isNotEmpty()) {
                val primaryMatched = targetSet.primary.count { tokenMatches(it, candAll) }
                val aliasMatched = targetSet.aliases.count { tokenMatches(it, candAll) }
                if (primaryMatched == 0 && aliasMatched == 0) {
                    return REJECT_CANDIDATE_SCORE
                }
                score += when {
                    targetSet.primary.isNotEmpty() && primaryMatched == targetSet.primary.size -> 40
                    targetSet.aliases.isNotEmpty() && aliasMatched == targetSet.aliases.size -> 40
                    else -> 30
                }
            }

            // 3. 版本黑名单降权/过滤（原曲本身未带对应标识时惩罚；用户明确搜索 Live/伴奏等版本时降权缺失该标识的候选）
            if (hasLiveMarker(candRawNorm) && !hasLiveMarker(targetRawNorm)) {
                score -= 45
            }
            if (hasLiveMarker(targetRawNorm) && !hasLiveMarker(candRawNorm)) {
                score -= 30
            }
            if (hasSevereVersionMismatch(candRawNorm, targetRawNorm)) {
                score -= 105
            }
            if (hasMissingRequestedSevereVersion(candRawNorm, targetRawNorm)) {
                score -= 30
            }

            // 4. 时长一致性校验（分档优选：<=3s > 3~10s > >10s且<=20% > 未知时长 > 20%~35% > >35%）
            if (expectedDurationMs > SHORT_TRACK_DURATION_THRESHOLD_MS && candidateDurationMs > 0L) {
                val diffMs = abs(candidateDurationMs - expectedDurationMs)
                val ratio = diffMs.toDouble() / expectedDurationMs.toDouble()
                score += when {
                    diffMs <= 3_000L -> 25
                    diffMs <= 10_000L && ratio <= 0.20 -> 18
                    ratio <= 0.20 -> 8
                    ratio <= 0.35 -> -15
                    else -> -85
                }
            }

            return score
        }

        internal fun <T> rankCandidates(
            items: List<T>,
            targetTitle: String,
            targetArtists: String,
            expectedDurationMs: Long,
            extractor: (T) -> TrackCandidate
        ): List<ScoredCandidate<T>> {
            data class RankedEntry<E>(val candidate: ScoredCandidate<E>, val durationDiffMs: Long)
            return items.mapIndexedNotNull { idx, item ->
                val info = extractor(item)
                val score = scoreCandidateMatch(
                    targetTitle = targetTitle,
                    targetArtists = targetArtists,
                    expectedDurationMs = expectedDurationMs,
                    candidateTitle = info.title,
                    candidateArtists = info.artists,
                    candidateDurationMs = info.durationMs
                )
                if (score >= MIN_CANDIDATE_PASS_SCORE) {
                    val durationDiffMs = if (expectedDurationMs > SHORT_TRACK_DURATION_THRESHOLD_MS && info.durationMs > 0L) {
                        abs(info.durationMs - expectedDurationMs)
                    } else {
                        Long.MAX_VALUE
                    }
                    RankedEntry(ScoredCandidate(item, score, idx), durationDiffMs)
                } else {
                    null
                }
            }.sortedWith(
                compareByDescending<RankedEntry<T>> { it.candidate.score }
                    .thenBy { it.durationDiffMs }
                    .thenBy { it.candidate.index }
            ).map { it.candidate }
        }
    }

    internal data class TrackCandidate(
        val title: String,
        val artists: String,
        val durationMs: Long = 0L
    )

    internal data class ScoredCandidate<T>(
        val item: T,
        val score: Int,
        val index: Int
    )

    private val gson = Gson()

    private val client: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(8, TimeUnit.SECONDS)
        .readTimeout(12, TimeUnit.SECONDS)
        .writeTimeout(10, TimeUnit.SECONDS)
        .followRedirects(false)
        .followSslRedirects(false)
        .dns(SafeHttpGuard.createSafeDns(SafeHttpGuard.AUDIO_AND_PROXY_ALLOWED_DOMAINS))
        .build()

    // 解灰搜索专用短超时客户端（3.5s）
    private val searchClient: OkHttpClient = client.newBuilder()
        .connectTimeout(SEARCH_HTTP_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .readTimeout(SEARCH_HTTP_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .writeTimeout(SEARCH_HTTP_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .callTimeout(SEARCH_HTTP_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .build()

    // 跨平台 ID 直取短超时客户端（1.5s，确保直取失败后原 deadline 内仍保留关键词搜索预算）
    private val idLookupClient: OkHttpClient = client.newBuilder()
        .connectTimeout(ID_MAP_HTTP_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .readTimeout(ID_MAP_HTTP_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .writeTimeout(ID_MAP_HTTP_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .callTimeout(ID_MAP_HTTP_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .build()

    // 全网目录搜索客户端（6.5s，对齐 Netlify/iOS/QQ 搜索超时）
    private val catalogClient: OkHttpClient = client.newBuilder()
        .connectTimeout(CATALOG_HTTP_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .readTimeout(CATALOG_HTTP_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .writeTimeout(CATALOG_HTTP_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .callTimeout(CATALOG_HTTP_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .build()

    // 音频流 CDN 探测客户端（2.5s）：仅约束公网 IP + 手动重定向校验，允许第三方公网音频 CDN
    private val mediaProbeClient: OkHttpClient = client.newBuilder()
        .connectTimeout(PROBE_HTTP_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .readTimeout(PROBE_HTTP_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .writeTimeout(PROBE_HTTP_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .callTimeout(PROBE_HTTP_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .dns(SafeHttpGuard.createPublicIpOnlyDns())
        .build()

    data class UnblockResult(
        val url: String,
        val br: Int = 320000,
        val size: Long = 0,
        val platform: String,
        val verified: Boolean = true,
        val fromCache: Boolean = false
    )

    private data class CachedUnblockEntry(
        val result: UnblockResult,
        val expiresAtMs: Long
    )

    private val verifiedUrlCache = ConcurrentHashMap<String, CachedUnblockEntry>()

    // Only bridge the two checks of the same fast-path candidate. This is not
    // the multi-minute resolved URL cache. Other requests must verify normally.
    private data class ProbeKey(val url: String, val durationMs: Long, val bitrate: Int)
    private val recentStrictProbes = LinkedHashMap<ProbeKey, Long>()

    internal fun checkPlaybackProbe(
        url: String, expectedDurationMs: Long, bitrateBps: Int, timeoutSeen: AtomicBoolean
    ): Boolean {
        if (SafeHttpGuard.validateStrictProbeUrlSyntax(url) == null) return false
        val key = ProbeKey(url, expectedDurationMs, bitrateBps)
        val checkedAt = synchronized(recentStrictProbes) { recentStrictProbes.remove(key) }
        if (checkedAt != null && clockMs() - checkedAt in 0L until 3_000L) return true
        return checkAudioUrlReachable(url, expectedDurationMs, bitrateBps,
            strictProbeEndpoint = true, timeoutSeen = timeoutSeen)
    }

    internal fun clearVerifiedCache() {
        verifiedUrlCache.clear()
        synchronized(recentStrictProbes) { recentStrictProbes.clear() }
    }

    private fun getCachedVerifiedResult(cacheKey: String): UnblockResult? {
        val entry = verifiedUrlCache[cacheKey] ?: return null
        if (clockMs() >= entry.expiresAtMs) {
            verifiedUrlCache.remove(cacheKey, entry)
            return null
        }
        return entry.result.copy(fromCache = true)
    }

    private fun putCachedVerifiedResult(cacheKey: String, result: UnblockResult) {
        if (!result.verified) return
        if (verifiedUrlCache.size >= MAX_VERIFIED_CACHE_ENTRIES) {
            verifiedUrlCache.keys.firstOrNull()?.let { verifiedUrlCache.remove(it) }
        }
        verifiedUrlCache[cacheKey] = CachedUnblockEntry(
            result = result.copy(verified = true, fromCache = false),
            expiresAtMs = clockMs() + VERIFIED_URL_CACHE_TTL_MS
        )
    }

    fun unblock(
        songId: String,
        songName: String,
        artists: String,
        enabledSources: List<String> = DEFAULT_ENABLED_SOURCES,
        expectedDurationMs: Long = 0L,
        isCancelled: (() -> Boolean)? = null,
        skipProbe: Boolean = false,
        forceRefresh: Boolean = false,
        timeoutSeen: AtomicBoolean = AtomicBoolean(),
        rejectedUrl: String? = null,
        originalSource: String? = null
    ): UnblockResult? {
        val keyword = "$songName $artists".trim()
        if (keyword.isBlank() && songId.isBlank()) return null
        if (isCancelled?.invoke() == true) return null

        val configured = if (enabledSources.isEmpty()) DEFAULT_ENABLED_SOURCES else enabledSources
        // The renderer races individual sources. Expanding each request here duplicates
        // upstream calls and can return the same failing URL for every provider.
        val allCandidates = configured.map { SourceHealthTracker.normalizeSourceKey(it) }.distinct()
            .filter { isSourceApplicable(it, songId, keyword) }
        val identity = TrackIdentity.from(
            originalSource = originalSource,
            songId = songId,
            songName = songName,
            artists = artists,
            expectedDurationMs = expectedDurationMs
        )
        val clearGen = crossPlatformClearGeneration()
        val cacheKey = buildVerifiedCacheKey(
            originalSource = originalSource,
            songId = songId,
            songName = songName,
            artists = artists,
            expectedDurationMs = expectedDurationMs,
            candidates = allCandidates
        )

        if (!rejectedUrl.isNullOrBlank()) {
            crossPlatformIdStore?.discardPendingByUrl(rejectedUrl)
        }
        if (forceRefresh || !rejectedUrl.isNullOrBlank()) {
            verifiedUrlCache.remove(cacheKey)
        } else if (!skipProbe) {
            getCachedVerifiedResult(cacheKey)?.let { cached ->
                safeLogD("Unblock cache hit [$keyword/$songId] via ${cached.platform}")
                return cached
            }
        }

        if (allCandidates.isEmpty()) return null

        val (healthySources, cooledSources) = healthTracker.partitionSources(allCandidates)
        val deadlineMs = clockMs() + TOTAL_UNBLOCK_TIMEOUT_MS

        if (healthySources.isNotEmpty()) {
            val orderedHealthy = healthySources.filter { it in PRIMARY_TIER_SOURCES } +
                healthySources.filter { it !in PRIMARY_TIER_SOURCES }
            val raceBudgetMs = (deadlineMs - clockMs()).coerceAtLeast(1L)
            val racedWinner = raceConcurrentSources(
                independentFirst(orderedHealthy),
                songId,
                keyword,
                songName,
                artists,
                expectedDurationMs,
                raceBudgetMs,
                isCancelled,
                skipProbe,
                timeoutSeen,
                rejectedUrl,
                identity,
                clearGen
            )
            if (isCancelled?.invoke() == true) return null
            if (racedWinner != null && racedWinner.url.startsWith("http")) {
                if (!skipProbe) putCachedVerifiedResult(cacheKey, racedWinner)
                safeLogD("Unblocked [$keyword/$songId] via ${racedWinner.platform} (race<=2): ${racedWinner.url.take(80)}")
                return racedWinner
            }
        } else if (cooledSources.isNotEmpty()) {
            // 若所有源均处于冷却期（如短暂断网后恢复），保留最多 2 个源并行保底尝试避免彻底无声
            val raceBudgetMs = (deadlineMs - clockMs()).coerceAtLeast(1L)
            val fallbackWinner = raceConcurrentSources(
                cooledSources.take(MAX_CONCURRENT_SOURCES),
                songId,
                keyword,
                songName,
                artists,
                expectedDurationMs,
                raceBudgetMs,
                isCancelled,
                skipProbe,
                timeoutSeen,
                rejectedUrl,
                identity,
                clearGen
            )
            if (isCancelled?.invoke() == true) return null
            if (fallbackWinner != null && fallbackWinner.url.startsWith("http")) {
                if (!skipProbe) putCachedVerifiedResult(cacheKey, fallbackWinner)
                safeLogD("Unblocked [$keyword/$songId] via cooled fallback ${fallbackWinner.platform}")
                return fallbackWinner
            }
        }
        return null
    }

    private fun executeSourceSearch(
        sourceKey: String,
        songId: String,
        keyword: String,
        songName: String,
        artists: String,
        expectedDurationMs: Long,
        rejectedUrl: String? = null,
        identity: TrackIdentity? = null,
        clearGen: Long = crossPlatformClearGeneration()
    ): UnblockResult? {
        if (isCurrentWorkerCancelled()) throw InterruptedException()
        customSourceRunner?.let { runner ->
            return runner.invoke(sourceKey)
        }
        return when (sourceKey) {
            "pyncmd" -> if (songId.isNotBlank()) searchPyncmd(songId, expectedDurationMs) else null
            "kuwo" -> if (keyword.isNotBlank()) searchKuwo(keyword, songName, artists, expectedDurationMs, rejectedUrl, identity, clearGen) else null
            "kugou" -> if (keyword.isNotBlank()) searchKugou(keyword, songName, artists, expectedDurationMs) else null
            "migu" -> if (keyword.isNotBlank()) searchMigu(keyword, songName, artists, expectedDurationMs, rejectedUrl, identity, clearGen) else null
            "gdmusic" -> {
                // Direct Joox resolution shares the GD service and its cancellation/deadline.
                val direct = decodeExternalTrackId(songId)?.takeIf { it.first == "joox" }?.let {
                    resolveDirectExternalUrl(it.first, it.second, expectedDurationMs, activeWorkerContext.get()?.skipProbe == true)
                }
                direct ?: if (keyword.isNotBlank()) searchGdMusic(keyword, songId, songName, artists, expectedDurationMs) else null
            }
            else -> null
        }
    }

    private fun raceConcurrentSources(
        sources: List<String>,
        songId: String,
        keyword: String,
        songName: String,
        artists: String,
        expectedDurationMs: Long,
        timeoutMs: Long,
        isCancelled: (() -> Boolean)? = null,
        skipProbe: Boolean,
        timeoutSeen: AtomicBoolean,
        rejectedUrl: String?,
        identity: TrackIdentity? = null,
        clearGen: Long = crossPlatformClearGeneration()
    ): UnblockResult? {
        if (sources.isEmpty() || timeoutMs <= 0L || isCancelled?.invoke() == true) return null
        if (sources.size == 1) {
            return runSourceWithTimeout(
                sources[0], songId, keyword, songName, artists, expectedDurationMs, timeoutMs,
                isCancelled, skipProbe, timeoutSeen, rejectedUrl, identity, clearGen
            )
        }
        return runBlocking {
            val winner = CompletableDeferred<UnblockResult?>()
            val winnerClaimed = AtomicBoolean(false)
            val externalCancelled = AtomicBoolean(false)
            val timedOut = AtomicBoolean(false)
            // Count and refill under the same lock. Two simultaneous misses must
            // not signal exhaustion after a third provider has already started.
            var inFlight = 0
            val queueLock = Any()
            val queue = ArrayDeque(sources)
            val pendingSources = ConcurrentHashMap.newKeySet<String>()
            val handles = CopyOnWriteArrayList<RaceWorkerHandle>()

            fun launchWorkersLocked() {
                while (
                    !winnerClaimed.get() &&
                    !externalCancelled.get() &&
                    !timedOut.get() &&
                    inFlight < MAX_CONCURRENT_SOURCES &&
                    queue.isNotEmpty()
                ) {
                    val src = queue.removeFirst()
                    inFlight++
                    pendingSources.add(src)
                    val ctx = WorkerCancelContext(timeoutSeen, skipProbe = skipProbe)
                    val job = raceWorkerScope.launch(start = CoroutineStart.LAZY) {
                        try {
                            val res = runInterruptible {
                                activeWorkerContext.set(ctx)
                                try {
                                    executeSourceSearch(src, songId, keyword, songName, artists, expectedDurationMs, rejectedUrl, identity, clearGen)
                                } finally {
                                    activeWorkerContext.remove()
                                }
                            }
                            if (res != null && res.url == rejectedUrl) return@launch
                            if (res != null && res.url.startsWith("http")) {
                                if (!ctx.cancelled.get() && !externalCancelled.get() && !timedOut.get() &&
                                    winnerClaimed.compareAndSet(false, true)
                                ) {
                                    healthTracker.recordSuccess(src)
                                    val finalRes = res.copy(verified = !skipProbe)
                                    handles.forEach { h ->
                                        if (h.ctx !== ctx) h.cancelAll()
                                    }
                                    winner.complete(finalRes)
                                }
                            } else if (!winnerClaimed.get() && !ctx.cancelled.get() && !externalCancelled.get() && !timedOut.get()) {
                                healthTracker.recordFailure(src)
                            }
                        } catch (_: CancellationException) {
                            // 被胜出源或切歌取消时不计为失败
                        } catch (_: InterruptedException) {
                            // 被中断取消时不计为失败
                        } catch (_: Throwable) {
                            if (!winnerClaimed.get() && !ctx.cancelled.get() && !externalCancelled.get() && !timedOut.get()) {
                                healthTracker.recordFailure(src)
                            }
                        } finally {
                            pendingSources.remove(src)
                            synchronized(queueLock) {
                                inFlight--
                                if (!winnerClaimed.get() && !externalCancelled.get() && !timedOut.get()) {
                                    launchWorkersLocked()
                                }
                            }
                        }
                    }
                    handles.add(RaceWorkerHandle(job, ctx))
                    job.start()
                }
                if (!winnerClaimed.get() && inFlight == 0 && queue.isEmpty()) {
                    winner.complete(null)
                }
            }

            synchronized(queueLock) {
                launchWorkersLocked()
            }

            val cancelMonitorJob = if (isCancelled != null) {
                launch {
                    while (!winner.isCompleted) {
                        if (isCancelled.invoke()) {
                            externalCancelled.set(true)
                            winner.complete(null)
                            break
                        }
                        delay(40L)
                    }
                }
            } else null

            var timedOutSources: List<String> = emptyList()
            val raced = try {
                // A completed search with no match is distinct from an expired deadline.
                val result = withTimeoutOrNull(timeoutMs) { Result.success(winner.await()) }
                if (result == null && !winnerClaimed.get() && !externalCancelled.get()) {
                    timeoutSeen.set(true)
                    timedOut.set(true)
                    timedOutSources = pendingSources.toList()
                }
                result?.getOrNull()
            } finally {
                cancelMonitorJob?.cancel()
                handles.forEach { it.cancelAll() }
            }

            timedOutSources.forEach { timedOutSrc ->
                healthTracker.recordFailure(timedOutSrc)
            }
            raced
        }
    }

    private fun runSourceWithTimeout(
        sourceKey: String,
        songId: String,
        keyword: String,
        songName: String,
        artists: String,
        expectedDurationMs: Long,
        timeoutMs: Long,
        isCancelled: (() -> Boolean)? = null,
        skipProbe: Boolean,
        timeoutSeen: AtomicBoolean,
        rejectedUrl: String?,
        identity: TrackIdentity? = null,
        clearGen: Long = crossPlatformClearGeneration()
    ): UnblockResult? {
        if (timeoutMs <= 0L || isCancelled?.invoke() == true) return null
        return runBlocking {
            val completedNormal = AtomicBoolean(false)
            val externalCancelled = AtomicBoolean(false)
            val deferred = CompletableDeferred<UnblockResult?>()
            val ctx = WorkerCancelContext(timeoutSeen, skipProbe = skipProbe)
            val workerJob = raceWorkerScope.launch {
                try {
                    val out = runInterruptible {
                        activeWorkerContext.set(ctx)
                        try {
                            executeSourceSearch(sourceKey, songId, keyword, songName, artists, expectedDurationMs, rejectedUrl, identity, clearGen)
                        } finally {
                            activeWorkerContext.remove()
                        }
                    }
                    if (!ctx.cancelled.get() && !externalCancelled.get()) {
                        completedNormal.set(true)
                        deferred.complete(out)
                    } else {
                        deferred.complete(null)
                    }
                } catch (_: CancellationException) {
                    deferred.complete(null)
                } catch (_: InterruptedException) {
                    deferred.complete(null)
                } catch (_: Throwable) {
                    if (!ctx.cancelled.get() && !externalCancelled.get()) {
                        completedNormal.set(true)
                    }
                    deferred.complete(null)
                }
            }
            val handle = RaceWorkerHandle(workerJob, ctx)
            val cancelMonitorJob = if (isCancelled != null) {
                launch {
                    while (!deferred.isCompleted) {
                        if (isCancelled.invoke()) {
                            externalCancelled.set(true)
                            deferred.complete(null)
                            break
                        }
                        delay(40L)
                    }
                }
            } else null

            val res = try {
                val result = withTimeoutOrNull(timeoutMs) { Result.success(deferred.await()) }
                if (result == null && !externalCancelled.get()) timeoutSeen.set(true)
                result?.getOrNull()
            } finally {
                cancelMonitorJob?.cancel()
                handle.cancelAll()
            }

            if (externalCancelled.get() || (res != null && res.url == rejectedUrl)) {
                null
            } else if (res != null && res.url.startsWith("http")) {
                healthTracker.recordSuccess(sourceKey)
                res.copy(verified = !skipProbe)
            } else {
                // 仅当源真实失败或获得了完整搜索超时配额却超时才计为失败，避免剩余预算不足误伤后备源
                if (completedNormal.get() || timeoutMs >= SEARCH_HTTP_TIMEOUT_MS) {
                    healthTracker.recordFailure(sourceKey)
                }
                null
            }
        }
    }

    /**
     * 精准网易云 ID 无损解析（对齐 @unblockneteasemusic/server pyncmd 通道）
     */
    private fun searchPyncmd(songId: String, expectedDurationMs: Long = 0L): UnblockResult? {
        val cleanId = songId.trim()
        if (cleanId.isEmpty() || !cleanId.all { it.isDigit() }) return null
        val baseUrl = "https://music-api.gdstudio.xyz/api.php"
        for (br in listOf("999", "320")) {
            val urlEndpoint = "$baseUrl?types=url&source=netease&id=$cleanId&br=$br"
            val urlBody = httpGetGdText(urlEndpoint) ?: continue
            val urlObj = runCatching { JsonParser.parseString(urlBody).asJsonObject }.getOrNull() ?: continue
            val rawUrl = urlObj.get("url")?.takeIf { !it.isJsonNull }?.asString?.replace("\\", "")?.trim()
            if (!rawUrl.isNullOrBlank() && rawUrl.startsWith("http")) {
                val playUrl = NeteaseApiClient.normalizePlaybackUrl(rawUrl)
                val bitrate = (urlObj.get("br")?.takeIf { !it.isJsonNull }?.asInt ?: 320) * 1000
                if (!validateCandidateAudioUrl(playUrl, expectedDurationMs, bitrate)) continue
                val size = urlObj.get("size")?.takeIf { !it.isJsonNull }?.asLong ?: 0L
                return UnblockResult(url = playUrl, br = bitrate, size = size, platform = "pyncmd")
            }
        }
        return null
    }

    private fun parseDurationFromJson(obj: JsonObject, vararg keys: String): Long {
        for (k in keys) {
            val el = obj.get(k)?.takeIf { !it.isJsonNull } ?: continue
            if (el.isJsonPrimitive) {
                val prim = el.asJsonPrimitive
                val ms = when {
                    prim.isNumber -> parseDurationNumberToMs(prim.asDouble)
                    prim.isString -> parseDurationToMs(prim.asString)
                    else -> 0L
                }
                if (ms > 0L) return ms
            }
        }
        return 0L
    }

    private fun extractGdArtistNames(item: JsonObject): String {
        val raw = item.get("artist")?.takeIf { !it.isJsonNull } ?: return ""
        return when {
            raw.isJsonArray -> raw.asJsonArray.mapNotNull { el ->
                el.takeIf { !it.isJsonNull }?.let {
                    if (it.isJsonObject) it.asJsonObject.get("name")?.takeIf { n -> !n.isJsonNull }?.asString
                    else it.asString
                }
            }.joinToString(" ")
            raw.isJsonPrimitive -> raw.asString
            else -> ""
        }
    }

    internal fun resolveKuwoById(
        trackId: KuwoTrackId,
        expectedDurationMs: Long = 0L,
        rejectedUrl: String? = null,
        fastIdBudget: Boolean = false,
        lookupDeadlineMs: Long = Long.MAX_VALUE,
        timeoutOverride: AtomicBoolean? = null
    ): UnblockResult? {
        val valid = KuwoTrackId.parse(trackId.rid) ?: return null
        if (isCurrentWorkerCancelled()) throw InterruptedException()
        val encodedRid = enc(valid.rid)
        val urlApi = "https://antiserver.kuwo.cn/anti.s?type=convert_url3&rid=$encodedRid&format=mp3"
        val urlBody = httpGetText(
            urlApi,
            mapOf("User-Agent" to DEFAULT_UA),
            fastIdBudget = fastIdBudget,
            timeoutOverride = timeoutOverride
        )
        val urlJson = urlBody?.let { runCatching { JsonParser.parseString(it).asJsonObject }.getOrNull() }
        val playUrl = urlJson?.get("url")?.takeIf { !it.isJsonNull }?.asString?.trim()
        if (!playUrl.isNullOrBlank() && playUrl.startsWith("http") && playUrl != rejectedUrl &&
            validateCandidateAudioUrl(playUrl, expectedDurationMs, 320_000)
        ) {
            return UnblockResult(url = playUrl, br = 320000, platform = "kuwo")
        }
        if (isCurrentWorkerCancelled()) throw InterruptedException()
        if (fastIdBudget && clockMs() >= lookupDeadlineMs) return null
        // convert_url3 返回酷我短提示音或失效时，继续尝试备选 playUrl 接口
        val altApi = "http://www.kuwo.cn/api/v1/www/music/playUrl?mid=$encodedRid&type=music&httpsStatus=1&br=320kmp3"
        val altBody = httpGetText(
            altApi,
            mapOf("User-Agent" to DEFAULT_UA, "Referer" to "http://www.kuwo.cn/"),
            fastIdBudget = fastIdBudget,
            timeoutOverride = timeoutOverride
        ) ?: return null
        val altJson = runCatching { JsonParser.parseString(altBody).asJsonObject }.getOrNull()
        val altUrl = altJson?.getAsJsonObject("data")?.get("url")?.takeIf { !it.isJsonNull }?.asString?.trim()
        if (!altUrl.isNullOrBlank() && altUrl.startsWith("http") && altUrl != rejectedUrl &&
            validateCandidateAudioUrl(altUrl, expectedDurationMs, 320_000)
        ) {
            return UnblockResult(url = altUrl, br = 320000, platform = "kuwo")
        }
        return null
    }

    private fun searchKuwo(
        keyword: String,
        songName: String,
        artists: String,
        expectedDurationMs: Long = 0L,
        rejectedUrl: String? = null,
        identity: TrackIdentity? = null,
        clearGen: Long = crossPlatformClearGeneration()
    ): UnblockResult? {
        val idStore = crossPlatformIdStore
        if (idStore != null && identity != null) {
            val remembered = idStore.lookup(identity, TargetPlatform.KUWO) as? KuwoTrackId
            if (remembered != null) {
                val directDeadlineMs = clockMs() + ID_MAP_TOTAL_BUDGET_MS
                val directTimeoutSeen = AtomicBoolean(false)
                val directRes = resolveKuwoById(
                    trackId = remembered,
                    expectedDurationMs = expectedDurationMs,
                    rejectedUrl = rejectedUrl,
                    fastIdBudget = true,
                    lookupDeadlineMs = directDeadlineMs,
                    timeoutOverride = directTimeoutSeen
                )
                if (directRes != null) {
                    if (isCurrentWorkerCancelled()) throw InterruptedException()
                    recordIdMappingEvent(TargetPlatform.KUWO.key, IdMappingHitType.ID_MAP_HIT)
                    return directRes
                }
                if (isCurrentWorkerCancelled()) throw InterruptedException()
                val timedOutOrBudgetExhausted = directTimeoutSeen.get() || clockMs() >= directDeadlineMs
                if (!timedOutOrBudgetExhausted && idStore.evict(identity, TargetPlatform.KUWO, clearGen)) {
                    recordIdMappingEvent(TargetPlatform.KUWO.key, IdMappingHitType.EVICTED)
                }
                recordIdMappingEvent(TargetPlatform.KUWO.key, IdMappingHitType.ID_MAP_FALLBACK)
            }
        }

        val q = enc(keyword)
        val searchUrl =
            "http://search.kuwo.cn/r.s?all=$q&ft=music&rformat=json&encoding=utf8&pcjson=1&vipver=1&pn=0&rn=$MAX_SEARCH_CANDIDATES"
        val body = httpGetText(searchUrl, mapOf("User-Agent" to DEFAULT_UA)) ?: return null
        val root = parseKuwoSearchJson(body) ?: return null
        val list = root.getAsJsonArray("abslist") ?: return null
        if (list.size() == 0) return null

        val rawItems = (0 until minOf(MAX_SEARCH_CANDIDATES, list.size())).mapNotNull { idx ->
            runCatching { list[idx].asJsonObject }.getOrNull()
        }
        val ranked = rankCandidates(rawItems, songName, artists, expectedDurationMs) { obj ->
            val title = obj.get("SONGNAME")?.takeIf { !it.isJsonNull }?.asString
                ?: obj.get("NAME")?.takeIf { !it.isJsonNull }?.asString
                ?: ""
            val artistStr = obj.get("ARTIST")?.takeIf { !it.isJsonNull }?.asString ?: ""
            val durMs = parseDurationFromJson(obj, "DURATION", "duration")
            TrackCandidate(title = title, artists = artistStr, durationMs = durMs)
        }

        for (candidate in ranked.take(MAX_PROBING_CANDIDATES)) {
            val obj = candidate.item
            val trackId = KuwoTrackId.parse(
                obj.get("MUSICRID")?.takeIf { !it.isJsonNull }?.asString
            ) ?: continue
            val res = resolveKuwoById(trackId, expectedDurationMs, rejectedUrl) ?: continue
            if (isCurrentWorkerCancelled()) throw InterruptedException()
            if (identity != null) {
                crossPlatformIdStore?.recordPendingCandidate(res.url, identity, trackId, expectedDurationMs, clearGen)
            }
            recordIdMappingEvent(TargetPlatform.KUWO.key, IdMappingHitType.KEYWORD_SEARCH)
            return res
        }
        return null
    }

    private fun searchKugou(
        keyword: String,
        songName: String,
        artists: String,
        expectedDurationMs: Long = 0L
    ): UnblockResult? {
        val q = enc(keyword)
        val searchUrl =
            "http://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=$q&page=1&pagesize=$MAX_SEARCH_CANDIDATES&showtype=1"
        val body = httpGetText(searchUrl, mapOf("User-Agent" to DEFAULT_UA)) ?: return null
        val root = runCatching { JsonParser.parseString(body).asJsonObject }.getOrNull() ?: return null
        val info = root.getAsJsonObject("data")?.getAsJsonArray("info") ?: return null
        val rawItems = (0 until minOf(MAX_SEARCH_CANDIDATES, info.size())).mapNotNull { idx ->
            runCatching { info[idx].asJsonObject }.getOrNull()
        }
        val ranked = rankCandidates(rawItems, songName, artists, expectedDurationMs) { obj ->
            val title = obj.get("songname_original")?.takeIf { !it.isJsonNull }?.asString?.takeIf { it.isNotBlank() }
                ?: obj.get("songname")?.takeIf { !it.isJsonNull }?.asString?.takeIf { it.isNotBlank() }
                ?: obj.get("filename")?.takeIf { !it.isJsonNull }?.asString
                ?: ""
            val artistStr = obj.get("singername")?.takeIf { !it.isJsonNull }?.asString ?: ""
            val durMs = parseDurationFromJson(obj, "duration", "timelength")
            TrackCandidate(title = title, artists = artistStr, durationMs = durMs)
        }

        for (candidate in ranked.take(MAX_PROBING_CANDIDATES)) {
            val obj = candidate.item
            val hash = obj.get("320hash")?.takeIf { !it.isJsonNull }?.asString?.takeIf { it.isNotBlank() }
                ?: obj.get("hash")?.takeIf { !it.isJsonNull }?.asString?.takeIf { it.isNotBlank() }
                ?: continue
            val albumId = obj.get("album_id")?.takeIf { !it.isJsonNull }?.asString ?: ""
            val playApi =
                "https://wwwapi.kugou.com/yy/index.php?r=play/getdata&hash=$hash&album_id=$albumId&mid=1"
            val playBody = httpGetText(
                playApi,
                mapOf(
                    "User-Agent" to DEFAULT_UA,
                    "Cookie" to "kg_mid=2333; kg_dfid=2333"
                )
            ) ?: continue
            val playJson = runCatching { JsonParser.parseString(playBody).asJsonObject }.getOrNull()
            val data = playJson?.getAsJsonObject("data")
            val playUrl = data?.get("play_url")?.takeIf { !it.isJsonNull }?.asString?.takeIf { it.startsWith("http") }
                ?: data?.get("play_backup_url")?.takeIf { !it.isJsonNull }?.asString?.takeIf { it.startsWith("http") }
            val bitrate = (data?.get("bitrate")?.takeIf { !it.isJsonNull }?.asInt ?: 320) * 1000
            if (!playUrl.isNullOrBlank() && validateCandidateAudioUrl(playUrl, expectedDurationMs, bitrate)) {
                return UnblockResult(url = playUrl, br = bitrate, platform = "kugou")
            }
        }
        return null
    }

    internal fun resolveMiguById(
        trackId: MiguTrackId,
        expectedDurationMs: Long = 0L,
        rejectedUrl: String? = null,
        fastIdBudget: Boolean = false,
        lookupDeadlineMs: Long = Long.MAX_VALUE,
        timeoutOverride: AtomicBoolean? = null
    ): UnblockResult? {
        val valid = MiguTrackId.parse(trackId.copyrightId, trackId.contentId) ?: return null
        if (isCurrentWorkerCancelled()) throw InterruptedException()
        val encodedCopyrightId = enc(valid.copyrightId)
        val encodedContentId = enc(valid.contentId)
        val urlApi =
            "https://c.musicapp.migu.cn/MIGUM2.0/v1.0/content/resourceinfo.do?copyrightId=$encodedCopyrightId&resourceType=2"
        val urlBody = httpGetText(
            urlApi,
            mapOf("User-Agent" to DEFAULT_UA),
            fastIdBudget = fastIdBudget,
            timeoutOverride = timeoutOverride
        )
        val uRoot = urlBody?.let { runCatching { JsonParser.parseString(it).asJsonObject }.getOrNull() }
        val resArr = uRoot?.getAsJsonArray("resource")
        if (resArr != null && resArr.size() > 0) {
            val resObj = resArr[0].asJsonObject
            val formats = resObj.getAsJsonArray("newRateFormats") ?: resObj.getAsJsonArray("rateFormats")
            if (formats != null && formats.size() > 0) {
                for (i in formats.size() - 1 downTo 0) {
                    val f = formats[i].asJsonObject
                    val rawPath = f.get("androidUrl")?.takeIf { !it.isJsonNull }?.asString
                        ?: f.get("url")?.takeIf { !it.isJsonNull }?.asString
                        ?: continue
                    val finalUrl = rawPath.replace(Regex("ftp://[^/]+"), "https://freetyst.nf.migu.cn")
                    if (finalUrl.startsWith("http") && finalUrl != rejectedUrl &&
                        validateCandidateAudioUrl(finalUrl, expectedDurationMs, 320_000)
                    ) {
                        return UnblockResult(url = finalUrl, br = 320000, platform = "migu")
                    }
                }
            }
        }
        if (isCurrentWorkerCancelled()) throw InterruptedException()
        if (fastIdBudget && clockMs() >= lookupDeadlineMs) return null
        // 备选直接拼接
        val direct =
            "https://app.pd.nf.migu.cn/MIGUM3.0/v1.0/content/sub/listenSong.do?channel=mx&copyrightId=$encodedCopyrightId&contentId=$encodedContentId&toneFlag=HQ&resourceType=2&userId=15548614588710179085069&netType=00"
        if (direct != rejectedUrl && validateCandidateAudioUrl(direct, expectedDurationMs, 320_000)) {
            return UnblockResult(url = direct, br = 320000, platform = "migu")
        }
        return null
    }

    private fun searchMigu(
        keyword: String,
        songName: String,
        artists: String,
        expectedDurationMs: Long = 0L,
        rejectedUrl: String? = null,
        identity: TrackIdentity? = null,
        clearGen: Long = crossPlatformClearGeneration()
    ): UnblockResult? {
        val idStore = crossPlatformIdStore
        if (idStore != null && identity != null) {
            val remembered = idStore.lookup(identity, TargetPlatform.MIGU) as? MiguTrackId
            if (remembered != null) {
                val directDeadlineMs = clockMs() + ID_MAP_TOTAL_BUDGET_MS
                val directTimeoutSeen = AtomicBoolean(false)
                val directRes = resolveMiguById(
                    trackId = remembered,
                    expectedDurationMs = expectedDurationMs,
                    rejectedUrl = rejectedUrl,
                    fastIdBudget = true,
                    lookupDeadlineMs = directDeadlineMs,
                    timeoutOverride = directTimeoutSeen
                )
                if (directRes != null) {
                    if (isCurrentWorkerCancelled()) throw InterruptedException()
                    recordIdMappingEvent(TargetPlatform.MIGU.key, IdMappingHitType.ID_MAP_HIT)
                    return directRes
                }
                if (isCurrentWorkerCancelled()) throw InterruptedException()
                val timedOutOrBudgetExhausted = directTimeoutSeen.get() || clockMs() >= directDeadlineMs
                if (!timedOutOrBudgetExhausted && idStore.evict(identity, TargetPlatform.MIGU, clearGen)) {
                    recordIdMappingEvent(TargetPlatform.MIGU.key, IdMappingHitType.EVICTED)
                }
                recordIdMappingEvent(TargetPlatform.MIGU.key, IdMappingHitType.ID_MAP_FALLBACK)
            }
        }

        val q = enc(keyword)
        val searchUrl =
            "https://pd.musicapp.migu.cn/MIGUM3.0/v1.0/content/search_all.do?text=$q&pageNo=1&pageSize=$MAX_SEARCH_CANDIDATES&searchSwitch=%7B%22song%22%3A1%7D"
        val body = httpGetText(
            searchUrl,
            mapOf(
                "User-Agent" to DEFAULT_UA,
                "Referer" to "https://m.music.migu.cn/",
                "channel" to "0140210"
            )
        ) ?: return null
        val root = runCatching { JsonParser.parseString(body).asJsonObject }.getOrNull() ?: return null
        val resultList = root.getAsJsonObject("songResultData")?.getAsJsonArray("result") ?: return null
        val rawItems = (0 until minOf(MAX_SEARCH_CANDIDATES, resultList.size())).mapNotNull { idx ->
            runCatching { resultList[idx].asJsonObject }.getOrNull()
        }
        val ranked = rankCandidates(rawItems, songName, artists, expectedDurationMs) { obj ->
            val title = obj.get("name")?.takeIf { !it.isJsonNull }?.asString
                ?: obj.get("songName")?.takeIf { !it.isJsonNull }?.asString
                ?: ""
            val singersArr = obj.getAsJsonArray("singers")
            val artistStr = singersArr?.mapNotNull { s ->
                s.takeIf { it.isJsonObject }?.asJsonObject?.get("name")?.takeIf { !it.isJsonNull }?.asString
            }?.joinToString(" ")?.takeIf { it.isNotBlank() }
                ?: obj.get("singer")?.takeIf { !it.isJsonNull }?.asString
                ?: ""
            val durMs = parseDurationFromJson(obj, "duration", "length", "songTime")
            TrackCandidate(title = title, artists = artistStr, durationMs = durMs)
        }

        for (candidate in ranked.take(MAX_PROBING_CANDIDATES)) {
            val obj = candidate.item
            val trackId = MiguTrackId.parse(
                copyrightId = obj.get("copyrightId")?.takeIf { !it.isJsonNull }?.asString,
                contentId = obj.get("contentId")?.takeIf { !it.isJsonNull }?.asString
            ) ?: continue
            val res = resolveMiguById(trackId, expectedDurationMs, rejectedUrl) ?: continue
            if (isCurrentWorkerCancelled()) throw InterruptedException()
            if (identity != null) {
                crossPlatformIdStore?.recordPendingCandidate(res.url, identity, trackId, expectedDurationMs, clearGen)
            }
            recordIdMappingEvent(TargetPlatform.MIGU.key, IdMappingHitType.KEYWORD_SEARCH)
            return res
        }
        return null
    }

    private fun searchGdMusic(
        keyword: String,
        songId: String,
        songName: String,
        artists: String,
        expectedDurationMs: Long = 0L
    ): UnblockResult? {
        val sources = listOf("joox", "netease")
        val baseUrl = "https://music-api.gdstudio.xyz/api.php"
        for (source in sources) {
            val searchUrl = "$baseUrl?types=search&source=$source&name=${enc(keyword)}&count=$MAX_SEARCH_CANDIDATES&pages=1"
            val body = httpGetGdText(searchUrl) ?: continue
            val arr = runCatching { JsonParser.parseString(body).asJsonArray }.getOrNull() ?: continue
            if (arr.size() == 0) continue
            val rawItems = (0 until minOf(MAX_SEARCH_CANDIDATES, arr.size())).mapNotNull { idx ->
                runCatching { arr[idx].asJsonObject }.getOrNull()
            }
            val ranked = rankCandidates(rawItems, songName, artists, expectedDurationMs) { item ->
                val title = item.get("name")?.takeIf { !it.isJsonNull }?.asString ?: ""
                val artistStr = extractGdArtistNames(item)
                val durMs = parseDurationFromJson(item, "duration", "dt", "time")
                TrackCandidate(title = title, artists = artistStr, durationMs = durMs)
            }
            for (candidate in ranked.take(MAX_PROBING_CANDIDATES)) {
                val item = candidate.item
                val trackId = item.get("id")?.takeIf { !it.isJsonNull }?.asString ?: continue
                val trackSource = item.get("source")?.takeIf { !it.isJsonNull }?.asString ?: source
                val urlEndpoint = "$baseUrl?types=url&source=$trackSource&id=$trackId&br=999"
                val urlBody = httpGetGdText(urlEndpoint) ?: continue
                val urlObj = runCatching { JsonParser.parseString(urlBody).asJsonObject }.getOrNull() ?: continue
                val playUrl = urlObj.get("url")?.takeIf { !it.isJsonNull }?.asString?.replace("\\", "")?.trim()
                    ?.let { NeteaseApiClient.normalizePlaybackUrl(it) }
                val br = (urlObj.get("br")?.takeIf { !it.isJsonNull }?.asInt ?: 320) * 1000
                if (!playUrl.isNullOrBlank() && playUrl.startsWith("http") && validateCandidateAudioUrl(playUrl, expectedDurationMs, br)) {
                    val size = urlObj.get("size")?.takeIf { !it.isJsonNull }?.asLong ?: 0L
                    return UnblockResult(url = playUrl, br = br, size = size, platform = "gdmusic:$trackSource")
                }
            }
        }
        return null
    }

    private fun gdHeaders(): Map<String, String> = mapOf(
        "User-Agent" to DEFAULT_UA,
        "Accept" to "application/json, text/plain, */*",
        "Accept-Language" to "zh-CN,zh;q=0.9",
        "Referer" to "https://music.gdstudio.xyz/",
        "Origin" to "https://music.gdstudio.xyz"
    )

    private fun resolveDirectExternalUrl(
        provider: String,
        externalId: String,
        expectedDurationMs: Long = 0L,
        skipProbe: Boolean = false
    ): UnblockResult? {
        if (provider != "joox" || externalId.isBlank()) return null
        val baseUrl = "https://music-api.gdstudio.xyz/api.php"
        val urlEndpoint = "$baseUrl?types=url&source=joox&id=${enc(externalId)}&br=320"
        val urlBody = httpGetGdText(urlEndpoint) ?: return null
        val urlObj = runCatching { JsonParser.parseString(urlBody).asJsonObject }.getOrNull() ?: return null
        val playUrl = urlObj.get("url")?.takeIf { !it.isJsonNull }?.asString?.replace("\\", "")?.trim()
        val resolvedBr = (urlObj.get("br")?.takeIf { !it.isJsonNull }?.asInt ?: 320) * 1000
        if (!playUrl.isNullOrBlank() && playUrl.startsWith("http") &&
            !isSuspiciousKuwoPlaceholderUrl(playUrl) &&
            (skipProbe || checkAudioUrlReachable(playUrl, expectedDurationMs, resolvedBr))
        ) {
            val size = urlObj.get("size")?.takeIf { !it.isJsonNull }?.asLong ?: 0L
            return UnblockResult(
                url = playUrl,
                br = resolvedBr,
                size = size,
                platform = "gdmusic:joox",
                verified = !skipProbe
            )
        }
        return null
    }

    internal fun searchMiguCatalogPage(
        keywords: String,
        page: Int = 1,
        limit: Int = 30
    ): CatalogPage {
        val cleanKeywords = keywords.trim().take(80)
        if (cleanKeywords.isEmpty()) throw IllegalStateException("Invalid catalog response")
        val safePage = page.coerceIn(1, 10)
        val safeLimit = limit.coerceIn(1, 50)
        val effectiveLimit = minOf(safeLimit, 20)
        val searchUrl =
            "https://pd.musicapp.migu.cn/MIGUM3.0/v1.0/content/search_all.do?text=${enc(cleanKeywords)}&pageNo=$safePage&pageSize=$effectiveLimit&searchSwitch=${enc("{\"song\":1}")}"
        val body = httpGetText(
            searchUrl,
            mapOf("User-Agent" to DEFAULT_UA, "Accept" to "application/json, text/plain, */*"),
            strict = true
        ) ?: throw IllegalStateException("Invalid catalog response")
        val root = runCatching { JsonParser.parseString(body).asJsonObject }.getOrNull() ?: throw IllegalStateException("Invalid catalog response")
        val list = root.getAsJsonObject("songResultData")?.getAsJsonArray("result") ?: throw IllegalStateException("Invalid catalog response")
        val out = ArrayList<Map<String, Any?>>(list.size())
        for (el in list) {
            val s = runCatching { el.asJsonObject }.getOrNull() ?: continue
            val trackId = (s.get("copyrightId")?.takeIf { !it.isJsonNull }?.asString
                ?: s.get("contentId")?.takeIf { !it.isJsonNull }?.asString
                ?: s.get("id")?.takeIf { !it.isJsonNull }?.asString
                ?: "").trim().take(160)
            val name = s.get("name")?.takeIf { !it.isJsonNull }?.asString?.trim()?.take(120).orEmpty()
            if (trackId.isEmpty() || name.isEmpty()) continue
            val singers = s.getAsJsonArray("singers")
            val artists = singers?.mapNotNull { a ->
                a.asJsonObject.get("name")?.takeIf { !it.isJsonNull }?.asString?.trim()?.take(60)
            }?.filter { it.isNotEmpty() }?.map { mapOf("id" to 0, "name" to it) }
                ?.takeIf { it.isNotEmpty() }
                ?: listOf(mapOf("id" to 0, "name" to "未知歌手"))
            val imgItems = s.getAsJsonArray("imgItems")
            val rawImg = if (imgItems != null && imgItems.size() > 0) {
                (imgItems[0].asJsonObject.get("img")?.takeIf { !it.isJsonNull }?.asString
                    ?: imgItems[imgItems.size() - 1].asJsonObject.get("img")?.takeIf { !it.isJsonNull }?.asString
                    ?: "").trim()
            } else ""
            val picUrl = if (rawImg.startsWith("http://", ignoreCase = true)) {
                "https://" + rawImg.substring(7)
            } else rawImg
            val albums = s.getAsJsonArray("albums")
            val albumName = if (albums != null && albums.size() > 0) {
                albums[0].asJsonObject.get("name")?.takeIf { !it.isJsonNull }?.asString?.trim()?.take(120).orEmpty()
            } else ""
            out.add(
                mapOf(
                    "provider" to "migu",
                    "trackId" to trackId,
                    "picUrl" to picUrl,
                    "name" to name,
                    "artists" to artists,
                    "album" to albumName,
                    "dt" to parseDurationFromJson(s, "duration", "length", "songTime")
                )
            )
        }
        return CatalogPage(out, list.size() >= effectiveLimit)
    }

    internal fun searchJooxCatalogPage(
        keywords: String,
        page: Int = 1,
        limit: Int = 30
    ): CatalogPage {
        val cleanKeywords = keywords.trim().take(80)
        if (cleanKeywords.isEmpty()) throw IllegalStateException("Invalid catalog response")
        val safePage = page.coerceIn(1, 10)
        val safeLimit = limit.coerceIn(1, 50)
        val searchUrl =
            "https://music-api.gdstudio.xyz/api.php?types=search&source=joox&name=${enc(cleanKeywords)}&count=$safeLimit&pages=$safePage"
        val body = httpGetText(searchUrl, gdHeaders(), strict = true) ?: throw IllegalStateException("Invalid catalog response")
        val arr = runCatching { JsonParser.parseString(body).asJsonArray }.getOrNull() ?: throw IllegalStateException("Invalid catalog response")
        val out = ArrayList<Map<String, Any?>>(arr.size())
        val jooxPicRegex = Regex("^[0-9a-fA-F]{8,40}$")
        for (el in arr) {
            val obj = runCatching { el.asJsonObject }.getOrNull() ?: continue
            val trackId = (obj.get("url_id")?.takeIf { !it.isJsonNull }?.asString
                ?: obj.get("id")?.takeIf { !it.isJsonNull }?.asString
                ?: "").trim().take(160)
            val name = obj.get("name")?.takeIf { !it.isJsonNull }?.asString?.trim()?.take(120).orEmpty()
            if (trackId.isEmpty() || name.isEmpty()) continue
            val artistList = extractGdArtistList(obj)
            val picId = obj.get("pic_id")?.takeIf { !it.isJsonNull }?.asString?.trim()?.take(80).orEmpty()
            val lyricId = (obj.get("lyric_id")?.takeIf { !it.isJsonNull }?.asString
                ?: obj.get("id")?.takeIf { !it.isJsonNull }?.asString
                ?: trackId).trim().take(160)
            val picUrl = if (jooxPicRegex.matches(picId)) {
                "https://image.joox.com/JOOXcover/0/$picId/500"
            } else ""
            val album = obj.get("album")?.takeIf { !it.isJsonNull }?.asString?.trim()?.take(120).orEmpty()
            val dt = parseDurationFromJson(obj, "duration", "dt", "time")
            out.add(
                mapOf(
                    "provider" to "joox",
                    "trackId" to trackId,
                    "picId" to picId,
                    "lyricId" to lyricId,
                    "picUrl" to picUrl,
                    "name" to name,
                    "artists" to artistList,
                    "album" to album,
                    "dt" to dt
                )
            )
        }
        return CatalogPage(out, arr.size() >= safeLimit)
    }

    fun fetchExternalLyric(
        provider: String,
        lyricId: String,
        songName: String,
        artist: String
    ): Pair<String, String> {
        fun fetchJooxLyricById(idVal: String): Pair<String, String>? {
            if (idVal.isBlank()) return null
            val url = "https://music-api.gdstudio.xyz/api.php?types=lyric&source=joox&id=${enc(idVal)}"
            val body = httpGetGdText(url) ?: return null
            val obj = runCatching { JsonParser.parseString(body).asJsonObject }.getOrNull() ?: return null
            val lrc = obj.get("lyric")?.takeIf { !it.isJsonNull }?.asString.orEmpty()
            val tLrc = obj.get("tlyric")?.takeIf { !it.isJsonNull }?.asString.orEmpty()
            return if (lrc.isNotBlank()) lrc to tLrc else null
        }

        if (provider.equals("joox", ignoreCase = true) && lyricId.isNotBlank()) {
            fetchJooxLyricById(lyricId)?.let { return it }
        }
        if (songName.isNotBlank()) {
            val query = "$songName $artist".trim()
            val candidates = runCatching { searchJooxCatalogPage(query, 1, 5).songs }.getOrDefault(emptyList())
            if (candidates.isNotEmpty()) {
                val ranked = rankCandidates(candidates, songName, artist, 0L) { c ->
                    val artistNames = (c["artists"] as? List<*>)
                        ?.mapNotNull { (it as? Map<*, *>)?.get("name") as? String }
                        ?.joinToString(" ")
                        .orEmpty()
                    TrackCandidate(
                        title = (c["name"] as? String).orEmpty(),
                        artists = artistNames,
                        durationMs = (c["dt"] as? Long) ?: 0L
                    )
                }
                val top = ranked.firstOrNull()?.item ?: candidates.first()
                val topId = ((top["lyricId"] as? String)?.takeIf { it.isNotBlank() }
                    ?: (top["trackId"] as? String).orEmpty())
                fetchJooxLyricById(topId)?.let { return it }
            }
        }
        return "" to ""
    }

    private fun extractGdArtistList(obj: JsonObject): List<Map<String, Any>> {
        val el = obj.get("artist") ?: return listOf(mapOf("id" to 0, "name" to "未知歌手"))
        val names = when {
            el.isJsonArray -> el.asJsonArray.mapNotNull { item ->
                when {
                    item.isJsonPrimitive -> item.asString.trim().takeIf { it.isNotEmpty() }
                    item.isJsonObject -> item.asJsonObject.get("name")?.takeIf { !it.isJsonNull }?.asString?.trim()?.takeIf { it.isNotEmpty() }
                    else -> null
                }
            }
            el.isJsonPrimitive -> listOf(el.asString.trim()).filter { it.isNotEmpty() }
            else -> emptyList()
        }
        return if (names.isEmpty()) listOf(mapOf("id" to 0, "name" to "未知歌手"))
        else names.map { mapOf("id" to 0, "name" to it.take(60)) }
    }

    internal fun resolveMinValidAudioBytes(expectedDurationMs: Long): Long {
        return if (expectedDurationMs in 1L until SHORT_TRACK_DURATION_THRESHOLD_MS) {
            MIN_SHORT_TRACK_AUDIO_BYTES
        } else {
            MIN_VALID_AUDIO_BYTES
        }
    }

    internal fun isSuspiciousKuwoPlaceholderUrl(url: String): Boolean {
        val trimmed = url.trim()
        if (trimmed.isEmpty()) return false
        val lowerUrl = trimmed.lowercase()
        val parsed = runCatching { URI(trimmed) }.getOrNull()
        val host = parsed?.host?.lowercase().orEmpty()
        val isKuwoUrl = host.contains("kuwo") || host.contains("kwcdn") ||
            lowerUrl.contains("kuwo") || lowerUrl.contains("kwcdn")
        if (!isKuwoUrl) return false
        val target = buildString {
            append(parsed?.path.orEmpty())
            val q = parsed?.rawQuery.orEmpty()
            if (q.isNotEmpty()) {
                append('?').append(q)
            }
        }.ifBlank { lowerUrl }
        return KUWO_SUSPICIOUS_URL_REGEX.containsMatchIn(target)
    }

    internal data class ContentRangeInfo(
        val valid: Boolean,
        val totalBytes: Long?
    )

    internal fun parseContentRangeInfo(
        code: Int,
        contentLengthHeader: String?,
        contentRangeHeader: String?
    ): ContentRangeInfo {
        if (code == 206) {
            val range = contentRangeHeader?.trim().orEmpty()
            if (range.isEmpty()) return ContentRangeInfo(true, null)
            val match = CONTENT_RANGE_INFO_REGEX.find(range) ?: return ContentRangeInfo(false, null)
            val start = match.groupValues[1].toLongOrNull() ?: return ContentRangeInfo(false, null)
            val end = match.groupValues[2].toLongOrNull() ?: return ContentRangeInfo(false, null)
            if (start < 0L || end < start) return ContentRangeInfo(false, null)
            val totalRaw = match.groupValues[3]
            if (totalRaw == "*") return ContentRangeInfo(true, null)
            val total = totalRaw.toLongOrNull() ?: return ContentRangeInfo(false, null)
            return if (total > 0L) ContentRangeInfo(true, total) else ContentRangeInfo(false, null)
        }
        val cl = contentLengthHeader?.trim().orEmpty()
        if (cl.isEmpty()) return ContentRangeInfo(true, null)
        val parsed = cl.toLongOrNull() ?: return ContentRangeInfo(false, null)
        return if (parsed > 0L) ContentRangeInfo(true, parsed) else ContentRangeInfo(false, null)
    }

    internal fun parseTotalBytesFromHeaders(
        code: Int,
        contentLengthHeader: String?,
        contentRangeHeader: String?
    ): Long? {
        val info = parseContentRangeInfo(code, contentLengthHeader, contentRangeHeader)
        return if (info.valid) info.totalBytes else null
    }

    internal fun isValidAudioContentType(contentType: String?, rawUrl: String = ""): Boolean {
        val normalized = contentType?.substringBefore(';')?.trim()?.lowercase().orEmpty()
        if (normalized.isEmpty()) {
            return AUDIO_URL_EXT_REGEX.containsMatchIn(rawUrl)
        }
        if (normalized in DISALLOWED_AUDIO_CONTENT_TYPES) return false
        if (
            normalized.startsWith("text/") ||
            normalized.startsWith("image/") ||
            normalized.startsWith("multipart/") ||
            normalized.startsWith("font/")
        ) {
            return false
        }
        if (normalized.startsWith("audio/")) return true
        return normalized == "application/ogg" ||
            normalized == "application/octet-stream" ||
            normalized == "binary/octet-stream" ||
            normalized == "video/mp4"
    }

    internal fun isReasonableAudioByteSize(
        totalBytes: Long?,
        expectedDurationMs: Long = 0L,
        bitrateBps: Int = 0
    ): Boolean {
        if (totalBytes == null) return true
        val minValidBytes = resolveMinValidAudioBytes(expectedDurationMs)
        if (totalBytes < minValidBytes) return false
        if (expectedDurationMs >= 90_000L) {
            val normalizedBps = when {
                bitrateBps in 1 until 2000 -> bitrateBps.toLong() * 1000L
                bitrateBps >= 2000 -> bitrateBps.toLong()
                else -> 0L
            }
            if (normalizedBps > 0L) {
                val estimatedDurationMs = (totalBytes * 8L * 1000L) / normalizedBps
                if (estimatedDurationMs * 100L < expectedDurationMs * 38L) {
                    return false
                }
            } else {
                val minDurationBytes = (expectedDurationMs / 1000L) * 4400L
                if (totalBytes < minDurationBytes) {
                    return false
                }
            }
        }
        return true
    }

    // Some providers report the PCM rate (e.g. 1411 kbps) instead of the
    // compressed FLAC rate. Read sample count and rate from STREAMINFO.
    internal fun flacMatchesDuration(header: ByteArray, expectedMs: Long): Boolean {
        if (header.size < 42 || expectedMs < 90_000L ||
            String(header, 0, 4, Charsets.US_ASCII) != "fLaC" ||
            (header[4].toInt() and 0x7f) != 0 || header[5].toInt() != 0 ||
            header[6].toInt() != 0 || header[7].toInt() != 34) return false
        var packed = 0L
        for (index in 18..25) packed = (packed shl 8) or (header[index].toLong() and 0xffL)
        val rate = packed ushr 44
        val samples = packed and 0xfffffffffL
        if (rate !in 8_000L..384_000L || samples == 0L) return false
        return kotlin.math.abs(samples * 1000L / rate - expectedMs) <= 1500L
    }

    internal fun isMp3Candidate(contentType: String?, rawUrl: String): Boolean {
        val normalized = contentType?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT).orEmpty()
        if (normalized == "audio/mpeg" || normalized == "audio/mp3") return true
        if (normalized.isEmpty() || normalized == "application/octet-stream" || normalized == "binary/octet-stream") {
            val cleanPath = rawUrl.substringBefore('#').substringBefore('?').lowercase(Locale.ROOT)
            return cleanPath.endsWith(".mp3")
        }
        return false
    }

    internal fun parseId3v2TagSize(buf: ByteArray): Long? {
        if (buf.size < 10) return null
        if (buf[0] != 'I'.code.toByte() || buf[1] != 'D'.code.toByte() || buf[2] != '3'.code.toByte()) {
            return 0L
        }
        val major = buf[3].toInt() and 0xFF
        val flags = buf[5].toInt() and 0xFF
        if (major !in 2..4) return null
        var synchsafe = 0L
        for (idx in 6..9) {
            val b = buf[idx].toInt() and 0xFF
            if ((b and 0x80) != 0) return null
            synchsafe = (synchsafe shl 7) or b.toLong()
        }
        val size = 10L + synchsafe + (if ((flags and 0x10) != 0) 10L else 0L)
        return if (size in 10L..MAX_MP3_ID3_SKIP_BYTES) size else null
    }

    internal fun mp3XingHeaderMatchesDuration(
        buf: ByteArray,
        baseOffset: Long,
        totalBytes: Long,
        expectedMs: Long,
        scanStart: Int = 0
    ): Boolean {
        if (baseOffset < 0L || expectedMs !in 90_000L..86_400_000L ||
            totalBytes < MIN_VALID_AUDIO_BYTES || totalBytes > 0xFFFF_FFFFL
        ) return false
        if (scanStart < 0 || scanStart >= buf.size - 4) return false
        val brV1L3 = intArrayOf(0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0)
        val brV2L3 = intArrayOf(0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0)
        val srV1 = intArrayOf(44100, 48000, 32000, 0)
        val srV2 = intArrayOf(22050, 24000, 16000, 0)
        val srV25 = intArrayOf(11025, 12000, 8000, 0)
        fun readU32(idx: Int): Long =
            ((buf[idx].toLong() and 0xFF) shl 24) or
                ((buf[idx + 1].toLong() and 0xFF) shl 16) or
                ((buf[idx + 2].toLong() and 0xFF) shl 8) or
                (buf[idx + 3].toLong() and 0xFF)

        val scanEnd = minOf(scanStart + 64, buf.size - 5)
        for (i in scanStart..scanEnd) {
            val b0 = buf[i].toInt() and 0xFF
            val b1 = buf[i + 1].toInt() and 0xFF
            if (b0 != 0xFF || (b1 and 0xE0) != 0xE0) continue
            val vBits = (b1 shr 3) and 0x03
            val layerBits = (b1 shr 1) and 0x03
            if (vBits == 1 || layerBits != 1) continue
            val b2 = buf[i + 2].toInt() and 0xFF
            val b3 = buf[i + 3].toInt() and 0xFF
            val brIdx = (b2 shr 4) and 0x0F
            val srIdx = (b2 shr 2) and 0x03
            val pad = (b2 shr 1) and 0x01
            if (brIdx !in 1..14 || srIdx !in 0..2) continue
            val mpeg1 = vBits == 3
            val brKbps = if (mpeg1) brV1L3[brIdx] else brV2L3[brIdx]
            val sr = when (vBits) {
                3 -> srV1[srIdx]
                2 -> srV2[srIdx]
                else -> srV25[srIdx]
            }
            if (brKbps <= 0 || sr <= 0) continue
            val samplesPerFrame = if (mpeg1) 1152L else 576L
            val frameSize = ((samplesPerFrame.toInt() / 8) * brKbps * 1000) / sr + pad
            if (frameSize < 24) continue
            val nextIdx = i + frameSize
            if (nextIdx + 3 >= buf.size) return false
            val nb0 = buf[nextIdx].toInt() and 0xFF
            val nb1 = buf[nextIdx + 1].toInt() and 0xFF
            val nb2 = buf[nextIdx + 2].toInt() and 0xFF
            val nVer = (nb1 shr 3) and 0x03
            val nLayer = (nb1 shr 1) and 0x03
            val nBrIdx = (nb2 shr 4) and 0x0F
            val nSrIdx = (nb2 shr 2) and 0x03
            if (nb0 != 0xFF || (nb1 and 0xE0) != 0xE0 ||
                nVer != vBits || nLayer != 1 || nBrIdx !in 1..14 || nSrIdx != srIdx
            ) {
                continue
            }
            val mono = ((b3 shr 6) and 0x03) == 3
            val sideInfo = if (mpeg1) (if (mono) 17 else 32) else (if (mono) 9 else 17)
            val xOff = i + 4 + sideInfo
            if (xOff + 16 > buf.size) return false
            val sig = String(buf, xOff, 4, Charsets.US_ASCII)
            if (sig != "Xing" && sig != "Info") return false
            val flags = readU32(xOff + 4).toInt()
            if ((flags and 0x01) == 0 || (flags and 0x02) == 0) return false
            val frames = readU32(xOff + 8)
            val tagBytes = readU32(xOff + 12)
            if (frames <= 0L || frames > 20_000_000L || tagBytes <= 0L) return false
            val audioOff = baseOffset + i.toLong()
            val actualAudioBytes = totalBytes - audioOff
            if (actualAudioBytes <= 0L) return false
            val diffBytes = actualAudioBytes - tagBytes
            if (diffBytes !in 0L..16_384L || diffBytes * 100L > actualAudioBytes * 5L) return false
            val durationMs = (frames * samplesPerFrame * 1000L) / sr.toLong()
            if (durationMs <= 0L || abs(durationMs - expectedMs) * 10L > expectedMs) {
                return false
            }
            val avgBps = (tagBytes * 8000L) / durationMs
            if (avgBps !in 48_000L..340_000L) return false
            if (sig == "Info" && avgBps !in (brKbps.toLong() * 850L)..(brKbps.toLong() * 1150L)) {
                return false
            }
            return true
        }
        return false
    }

    private fun verifyMp3XingHeader(
        url: String,
        totalBytes: Long,
        expectedDurationMs: Long,
        runProbe: (Request) -> Response
    ): Boolean {
        fun fetchSlice(start: Long, maxLen: Long): ByteArray? {
            val end = minOf(start + maxLen - 1L, totalBytes - 1L)
            if (start < 0L || end < start) return null
            val expectedLen = end - start + 1L
            if (expectedLen !in 1L..MP3_HEADER_SLICE_BYTES) return null
            val sliceReq = Request.Builder()
                .url(url)
                .get()
                .header("User-Agent", DEFAULT_UA)
                .header("Range", "bytes=$start-$end")
                .build()
            return runProbe(sliceReq).use { resp ->
                if (resp.code != 206) return@use null
                val sliceCt = resp.header("Content-Type")
                if (!isValidAudioContentType(sliceCt, url) || !isMp3Candidate(sliceCt, url)) return@use null
                val cr = resp.header("Content-Range")?.trim().orEmpty()
                val match = CONTENT_RANGE_INFO_REGEX.matchEntire(cr) ?: return@use null
                val rStart = match.groupValues[1].toLongOrNull() ?: return@use null
                val rEnd = match.groupValues[2].toLongOrNull() ?: return@use null
                val rTotal = match.groupValues[3].toLongOrNull() ?: return@use null
                if (rStart != start || rEnd != end || rTotal != totalBytes) return@use null
                val contentLengthRaw = resp.header("Content-Length")?.trim()
                if (!contentLengthRaw.isNullOrEmpty()) {
                    val cl = contentLengthRaw.toLongOrNull() ?: return@use null
                    if (cl != expectedLen) return@use null
                }
                val src = resp.body?.source() ?: return@use null
                val need = expectedLen.toInt()
                val out = ByteArrayOutputStream(need)
                val tmp = ByteArray(1024)
                var left = need
                while (left > 0) {
                    val read = src.read(tmp, 0, minOf(tmp.size, left))
                    if (read <= 0) return@use null
                    out.write(tmp, 0, read)
                    left -= read
                }
                if (out.size() != need) return@use null
                out.toByteArray()
            }
        }
        val buf0 = fetchSlice(0L, MP3_HEADER_SLICE_BYTES) ?: return false
        val id3Size = parseId3v2TagSize(buf0) ?: return false
        if (id3Size >= totalBytes - 128L) return false
        if (id3Size + 640L <= buf0.size.toLong()) {
            return mp3XingHeaderMatchesDuration(buf0, 0L, totalBytes, expectedDurationMs, id3Size.toInt())
        }
        val buf1 = fetchSlice(id3Size, MP3_HEADER_SLICE_BYTES) ?: return false
        return mp3XingHeaderMatchesDuration(buf1, id3Size, totalBytes, expectedDurationMs, 0)
    }

    internal fun validateCandidateAudioUrl(
        url: String,
        expectedDurationMs: Long = 0L,
        bitrateBps: Int = 0,
        skipProbe: Boolean = activeWorkerContext.get()?.skipProbe == true
    ): Boolean {
        if (isSuspiciousKuwoPlaceholderUrl(url)) return false
        if (skipProbe) {
            // Kuwo can return a spoken notice. Migu's playback endpoint can return
            // HTTP 200 with a JSON error instead of audio. Check both before use.
            val host = runCatching { URI(url).host?.lowercase()?.trimEnd('.') }.getOrNull() ?: return false
            val needsProbe = host == "app.pd.nf.migu.cn" || host == "kuwo.cn" ||
                host.endsWith(".kuwo.cn") || host.contains("kwcdn")
            if (!needsProbe) return true
            if (SafeHttpGuard.validateStrictProbeUrlSyntax(url) != null) {
                val key = ProbeKey(url, expectedDurationMs, bitrateBps)
                synchronized(recentStrictProbes) { recentStrictProbes.remove(key) }
                val ok = checkAudioUrlReachable(url, expectedDurationMs, bitrateBps, strictProbeEndpoint = true)
                if (ok && !isCurrentWorkerCancelled()) synchronized(recentStrictProbes) {
                    val now = clockMs()
                    recentStrictProbes.entries.removeAll { now - it.value !in 0L until 3_000L }
                    if (recentStrictProbes.size >= 8) recentStrictProbes.remove(recentStrictProbes.keys.first())
                    recentStrictProbes[key] = now
                }
                return ok
            }
        }
        return checkAudioUrlReachable(url, expectedDurationMs, bitrateBps)
    }

    private fun safeLogD(message: String) {
        runCatching { Log.d(TAG, message) }
    }

    private fun safeLogW(message: String) {
        runCatching { Log.w(TAG, message) }
    }

    internal fun checkAudioUrlReachable(
        url: String,
        expectedDurationMs: Long = 0L,
        bitrateBps: Int = 0,
        strictProbeEndpoint: Boolean = false,
        timeoutSeen: AtomicBoolean? = activeWorkerContext.get()?.timeoutSeen,
        economyPositionMs: Long? = null
    ): Boolean {
        if (strictProbeEndpoint && SafeHttpGuard.validateStrictProbeUrlSyntax(url) == null) {
            return false
        }
        if (isSuspiciousKuwoPlaceholderUrl(url)) {
            safeLogW("Rejected suspicious Kuwo notice/audition URL: ${url.take(100)}")
            return false
        }
        val runProbe: (Request) -> Response = { req ->
            customProbeExecutor?.invoke(req)
                ?: SafeHttpGuard.executePublicMediaWithSafeRedirects(
                    mediaProbeClient,
                    req,
                    strictProbe = strictProbeEndpoint,
                    onCallCreated = ::registerActiveCall
                )
        }
        return try {
            // An origin may serve the intro but reject a seek. Read one small block near
            // the requested position; only the player uses this stronger probe.
            val rangeStart = if (economyPositionMs != null) {
                if (expectedDurationMs <= 2_000L || bitrateBps !in 1..150_000 ||
                    economyPositionMs !in 1L until expectedDurationMs) return false
                (minOf(economyPositionMs, expectedDurationMs - 2_000L) * (bitrateBps / 8000.0)).toLong()
            } else 0L
            val inspectLossless = economyPositionMs == null && expectedDurationMs >= 90_000L &&
                bitrateBps >= 900_000
            val rangeEnd = when {
                economyPositionMs != null -> rangeStart + 8191L
                inspectLossless -> 41L
                else -> 1L
            }
            val rangeReq = Request.Builder()
                .url(url)
                .get()
                .header("User-Agent", DEFAULT_UA)
                .header("Range", "bytes=$rangeStart-$rangeEnd")
                .build()
            runProbe(rangeReq).use { resp ->
                if (resp.code != 200 && resp.code != 206) {
                    return false
                }
                if (!isValidAudioContentType(resp.header("Content-Type"), url)) {
                    return false
                }
                val rangeInfo = parseContentRangeInfo(
                    resp.code,
                    resp.header("Content-Length"),
                    resp.header("Content-Range")
                )
                if (!rangeInfo.valid) {
                    return false
                }
                if (economyPositionMs != null) {
                    val bytes = rangeInfo.totalBytes ?: return false
                    val range = CONTENT_RANGE_INFO_REGEX.matchEntire(resp.header("Content-Range")?.trim().orEmpty())
                        ?: return false
                    if (resp.code != 206 || bytes <= rangeEnd ||
                        range.groupValues[1].toLongOrNull() != rangeStart ||
                        range.groupValues[2].toLongOrNull() != rangeEnd) return false
                    val actual = bytes * 8000.0 / expectedDurationMs
                    if (actual !in bitrateBps * 0.85..minOf(150_000.0, bitrateBps * 1.15)) return false
                    if (resp.body?.source()?.request(rangeEnd - rangeStart + 1L) != true) return false
                }
                if (!isReasonableAudioByteSize(rangeInfo.totalBytes, expectedDurationMs, bitrateBps)) {
                    // Keep the size floor and require a valid bounded response.
                    // Only a matching lossless header can disprove the bitrate estimate.
                    if (inspectLossless && resp.code == 206 && rangeInfo.totalBytes != null &&
                        resp.header("Content-Range")?.trim()?.equals(
                            "bytes 0-41/${rangeInfo.totalBytes}", ignoreCase = true
                        ) == true && isReasonableAudioByteSize(rangeInfo.totalBytes, expectedDurationMs, 900_000)) {
                        val header = resp.body?.source()?.readByteArray(42L)
                        if (header != null && flacMatchesDuration(header, expectedDurationMs)) return true
                    }
                    // Some MP3 endpoints (e.g. Kuwo convert_url3 format=mp3) serve complete
                    // 128 kbps MP3 while the caller assumed 320 kbps. Accept only when a bounded
                    // Xing/Info header + 2nd frame sync cross-checks total bytes and duration.
                    val normalizedBps = when {
                        bitrateBps in 1 until 2000 -> bitrateBps.toLong() * 1000L
                        bitrateBps >= 2000 -> bitrateBps.toLong()
                        else -> 0L
                    }
                    val totalBytes = rangeInfo.totalBytes
                    val initLenRaw = resp.header("Content-Length")?.trim()
                    val initLenOk = initLenRaw.isNullOrEmpty() || initLenRaw.toLongOrNull() == 2L
                    if (economyPositionMs == null && resp.code == 206 && totalBytes != null &&
                        expectedDurationMs in 90_000L..86_400_000L &&
                        totalBytes in resolveMinValidAudioBytes(expectedDurationMs)..0xFFFF_FFFFL &&
                        totalBytes >= (expectedDurationMs / 1000L) * 4400L &&
                        normalizedBps in 128_001L..320_000L &&
                        isMp3Candidate(resp.header("Content-Type"), url) &&
                        resp.header("Content-Range")?.trim()?.equals("bytes 0-1/$totalBytes", ignoreCase = true) == true &&
                        initLenOk &&
                        resp.body?.source()?.request(2L) == true &&
                        verifyMp3XingHeader(url, totalBytes, expectedDurationMs, runProbe)
                    ) {
                        return true
                    }
                    safeLogW("Rejected undersized/trial audio (${rangeInfo.totalBytes}B) via Range GET: ${url.take(100)}")
                    return false
                }
                true
            }
        } catch (e: InterruptedException) {
            throw e
        } catch (e: InterruptedIOException) {
            if (isCurrentWorkerCancelled()) throw InterruptedException()
            timeoutSeen?.set(true)
            false
        } catch (_: Exception) {
            if (isCurrentWorkerCancelled()) throw InterruptedException()
            false
        }
    }

    private fun httpGetGdText(url: String): String? {
        val response = fetchGdResponse(url)
        if (!isCurrentWorkerCancelled()) healthTracker.recordGdConnection(response != null)
        return response
    }

    private fun fetchGdResponse(url: String): String? {
        val headers = gdHeaders()
        for (attempt in 0 until 3) {
            if (isCurrentWorkerCancelled()) throw InterruptedException()
            var retryableStatus = false
            val text = try {
                val builder = Request.Builder().url(url).get()
                headers.forEach { (k, v) -> builder.header(k, v) }
                SafeHttpGuard.executeWithSafeRedirects(
                    searchClient,
                    builder.build(),
                    SafeHttpGuard.AUDIO_AND_PROXY_ALLOWED_DOMAINS,
                    onCallCreated = ::registerActiveCall
                ).use { resp ->
                    if (resp.code == 503 || resp.code == 429) {
                        retryableStatus = true
                        null
                    } else if (!resp.isSuccessful) {
                        null
                    } else {
                        readBoundedResponseText(resp, MAX_UNBLOCK_TEXT_BYTES, throwOnOverflow = true)
                    }
                }
            } catch (e: InterruptedException) {
                throw e
            } catch (e: InterruptedIOException) {
                if (isCurrentWorkerCancelled()) throw InterruptedException()
                activeWorkerContext.get()?.timeoutSeen?.set(true)
                retryableStatus = attempt < 2
                null
            } catch (_: Exception) {
                if (isCurrentWorkerCancelled()) throw InterruptedException()
                retryableStatus = attempt < 2
                null
            }
            if (text != null) return text
            if (retryableStatus && attempt < 2) {
                Thread.sleep(if (attempt == 0) 550L else 950L)
                continue
            }
            return null
        }
        return null
    }

    private fun httpGetText(
        url: String,
        headers: Map<String, String>,
        strict: Boolean = false,
        fastIdBudget: Boolean = false,
        timeoutOverride: AtomicBoolean? = null
    ): String? {
        val textExecutor = customHttpTextExecutor
        if (!strict && textExecutor != null) {
            return try {
                if (isCurrentWorkerCancelled()) throw InterruptedException()
                val text = textExecutor.invoke(url, headers)
                if (isCurrentWorkerCancelled()) throw InterruptedException()
                text
            } catch (e: InterruptedException) {
                throw e
            } catch (e: InterruptedIOException) {
                if (isCurrentWorkerCancelled()) throw InterruptedException()
                (timeoutOverride ?: activeWorkerContext.get()?.timeoutSeen)?.set(true)
                null
            } catch (_: Exception) {
                if (isCurrentWorkerCancelled()) throw InterruptedException()
                null
            }
        }
        return try {
            val builder = Request.Builder().url(url).get()
            headers.forEach { (k, v) -> builder.header(k, v) }
            val targetClient = if (strict) catalogClient else searchClient
            val requestClient = if (!strict && fastIdBudget) idLookupClient else targetClient
            SafeHttpGuard.executeWithSafeRedirects(
                requestClient,
                builder.build(),
                SafeHttpGuard.AUDIO_AND_PROXY_ALLOWED_DOMAINS,
                onCallCreated = ::registerActiveCall
            ).use { resp ->
                if (!resp.isSuccessful) {
                    if (strict) throw java.io.IOException("Catalog HTTP ${resp.code}")
                    return null
                }
                readBoundedResponseText(resp, MAX_UNBLOCK_TEXT_BYTES, throwOnOverflow = true)
            }
        } catch (e: InterruptedException) {
            throw e
        } catch (e: InterruptedIOException) {
            if (isCurrentWorkerCancelled()) throw InterruptedException()
            (timeoutOverride ?: activeWorkerContext.get()?.timeoutSeen)?.set(true)
            if (strict) throw e
            null
        } catch (e: Exception) {
            if (isCurrentWorkerCancelled()) throw InterruptedException()
            if (strict) throw e
            null
        }
    }

    /**
     * 供 LX Music 脚本、GD 音乐台、自定义 API 插件与云同步调用的无跨域 HTTP 请求器
     * 默认执行核心域名白名单 + 全量公网 IP 校验 + 手动 3 跳重定向；
     * 当 isCustomLx = true 时，放开用户自主启用的自定义 LX 音源第三方公网域名，同时严格保留 SSRF / 内网 / Supabase 阻断。
     */
    fun proxyHttpRequest(
        url: String,
        method: String = "GET",
        headers: Map<String, String> = emptyMap(),
        body: String? = null,
        form: Map<String, String>? = null,
        timeoutMs: Long = 15000,
        isCustomLx: Boolean = false,
        isSyncRequest: Boolean = false
    ): JsonObject {
        val savedSyncHosts = syncHostsProvider()
        val lxBlockedDomains = SafeHttpGuard.CUSTOM_LX_BLOCKED_DOMAINS + savedSyncHosts
        val allowed = when {
            isCustomLx -> SafeHttpGuard.validateCustomLxUrlAndResolve(url, lxBlockedDomains)
            isSyncRequest -> SafeHttpGuard.validateSyncUrlAndResolve(url, savedSyncHosts)
            else -> SafeHttpGuard.validateUrlAndResolve(url, SafeHttpGuard.AUDIO_AND_PROXY_ALLOWED_DOMAINS)
        }
        if (!allowed) {
            throw SecurityException(
                when {
                    isCustomLx -> "Blocked unsafe or restricted LX proxy URL"
                    isSyncRequest -> "Blocked non-allowlisted or non-HTTPS sync URL"
                    else -> "Blocked non-allowlisted or unsafe proxy URL"
                }
            )
        }
        val safeTimeoutMs = clampProxyTimeoutMs(timeoutMs)
        val customClient = client.newBuilder()
            .connectTimeout(safeTimeoutMs, TimeUnit.MILLISECONDS)
            .readTimeout(safeTimeoutMs, TimeUnit.MILLISECONDS)
            .writeTimeout(safeTimeoutMs, TimeUnit.MILLISECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
            .dns(
                when {
                    isCustomLx -> SafeHttpGuard.createCustomLxSafeDns(lxBlockedDomains)
                    isSyncRequest -> SafeHttpGuard.createSyncSafeDns(savedSyncHosts)
                    else -> SafeHttpGuard.createSafeDns(SafeHttpGuard.AUDIO_AND_PROXY_ALLOWED_DOMAINS)
                }
            )
            .build()

        val reqBuilder = Request.Builder().url(url)
        var hasUa = false
        var contentType: String? = null
        headers.forEach { (k, v) ->
            if (k.equals("user-agent", ignoreCase = true)) hasUa = true
            if (k.equals("content-type", ignoreCase = true)) contentType = v
            reqBuilder.header(k, v)
        }
        if (!hasUa) {
            reqBuilder.header("User-Agent", DEFAULT_UA)
        }

        val upperMethod = method.uppercase()
        if (upperMethod == "GET" || upperMethod == "HEAD") {
            reqBuilder.method(upperMethod, null)
        } else {
            val reqBody = when {
                form != null -> {
                    val fb = FormBody.Builder()
                    form.forEach { (k, v) -> fb.add(k, v) }
                    fb.build()
                }
                body != null -> {
                    val mt = (contentType ?: "application/json; charset=utf-8").toMediaTypeOrNull()
                    body.toRequestBody(mt)
                }
                else -> "".toRequestBody(null)
            }
            reqBuilder.method(upperMethod, reqBody)
        }

        val respBlock = when {
            isCustomLx -> SafeHttpGuard.executeCustomLxWithSafeRedirects(customClient, reqBuilder.build(), lxBlockedDomains)
            isSyncRequest -> SafeHttpGuard.executeSyncWithSafeRedirects(customClient, reqBuilder.build(), savedSyncHosts)
            else -> SafeHttpGuard.executeWithSafeRedirects(
                customClient,
                reqBuilder.build(),
                SafeHttpGuard.AUDIO_AND_PROXY_ALLOWED_DOMAINS
            )
        }
        respBlock.use { resp ->
            val rawText = readBoundedResponseText(resp, MAX_PROXY_RESPONSE_BYTES, throwOnOverflow = true)
            val respHeaders = serializeResponseHeaders(resp.headers)

            val parsedBody: JsonElement = runCatching {
                val trimmed = rawText.trim()
                if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
                    JsonParser.parseString(trimmed)
                } else {
                    gson.toJsonTree(rawText)
                }
            }.getOrElse { gson.toJsonTree(rawText) }

            return JsonObject().apply {
                addProperty("statusCode", resp.code)
                add("headers", respHeaders)
                add("body", parsedBody)
                addProperty("finalUrl", resp.request.url.toString())
            }
        }
    }

    private fun enc(value: String): String = URLEncoder.encode(value, "UTF-8")
}
