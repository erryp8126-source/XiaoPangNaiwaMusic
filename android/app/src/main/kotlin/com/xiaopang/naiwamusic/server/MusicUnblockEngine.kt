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
import java.io.IOException
import java.io.InterruptedIOException
import java.net.URI
import java.net.URLEncoder
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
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
    private var customTextHttpExecutor: ((Request) -> Response)? = null

    @Volatile
    private var sourceOutcomeObserver: ((RequestDiagnostics) -> Unit)? = null

    @Volatile
    private var testRaceTimeoutMs: Long? = null

    @Volatile
    private var testGdRetryDelayMs: Long? = null

    @Volatile
    private var crossPlatformIdStore: CrossPlatformTrackIdStore? = null

    @Volatile
    private var idMappingObserver: ((IdMappingEvent) -> Unit)? = null

    fun setCrossPlatformTrackIdStore(store: CrossPlatformTrackIdStore?) {
        crossPlatformIdStore = store
    }

    fun setSourceOutcomeObserver(observer: ((RequestDiagnostics) -> Unit)?) {
        sourceOutcomeObserver = observer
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

    internal fun configureSourceDiagnosticsTesting(
        textHttpExecutor: ((Request) -> Response)? = null,
        observer: ((RequestDiagnostics) -> Unit)? = null,
        raceTimeoutMs: Long? = null,
        gdRetryDelayMs: Long? = null
    ) {
        customTextHttpExecutor = textHttpExecutor
        sourceOutcomeObserver = observer
        testRaceTimeoutMs = raceTimeoutMs
        testGdRetryDelayMs = gdRetryDelayMs
    }

    internal val healthTracker = SourceHealthTracker(clockMs = clockMs)
    private val idMappingStats = ConcurrentHashMap<String, AtomicLong>()
    private val requestIdSeq = AtomicLong(0L)
    private val sourceOutcomeStats = ConcurrentHashMap<String, AtomicLong>()
    private val diagnosticsLock = Any()
    private val recentDiagnostics = ArrayDeque<RequestDiagnostics>()

    private fun recordRequestDiagnostics(
        songId: String,
        winnerSource: String?,
        fromCache: Boolean,
        outcomes: Map<String, SourceAttemptRecord>,
        onRequestDiagnostics: ((RequestDiagnostics) -> Unit)? = null
    ) {
        val safeSongId = songId.trim().replace(Regex("[^A-Za-z0-9_-]"), "_").take(80)
        val snapshot = LinkedHashMap<String, SourceAttemptRecord>(outcomes.size)
        for ((k, v) in outcomes.entries.sortedBy { it.key }) {
            snapshot[k] = v
            val statKey = "${v.source}_${v.category.code}"
            sourceOutcomeStats.computeIfAbsent(statKey) { AtomicLong(0L) }.incrementAndGet()
        }
        val diag = RequestDiagnostics(
            requestId = requestIdSeq.incrementAndGet(),
            songId = safeSongId,
            winnerSource = winnerSource,
            fromCache = fromCache,
            outcomes = snapshot,
            timestampMs = clockMs()
        )
        synchronized(diagnosticsLock) {
            if (recentDiagnostics.size >= MAX_RECENT_DIAGNOSTICS) {
                recentDiagnostics.removeFirst()
            }
            recentDiagnostics.addLast(diag)
        }
        sourceOutcomeObserver?.let { obs -> runCatching { obs.invoke(diag) } }
        onRequestDiagnostics?.let { cb -> runCatching { cb.invoke(diag) } }
    }

    fun getRecentRequestDiagnostics(): List<RequestDiagnostics> =
        synchronized(diagnosticsLock) { recentDiagnostics.toList() }

    fun getLastRequestDiagnostics(): RequestDiagnostics? =
        synchronized(diagnosticsLock) { recentDiagnostics.lastOrNull() }

    fun getSourceOutcomeSummary(): Map<String, Long> =
        sourceOutcomeStats.entries.associate { it.key to it.value.get() }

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
        clearKuwoRetryDemotions()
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
        val skipProbe: Boolean = false,
        val startedAtMs: Long = 0L,
        val deadlineMs: Long = Long.MAX_VALUE,
        val workerTimeoutSeen: AtomicBoolean = AtomicBoolean(false),
        val outcomeRef: AtomicReference<SourceOutcomeCategory?> = AtomicReference(null),
        val lastHttpOutcome: AtomicReference<SourceOutcomeCategory?> = AtomicReference(null),
        val lastHttpCode: AtomicInteger = AtomicInteger(0),
        val lastProbeOutcome: AtomicReference<SourceOutcomeCategory?> = AtomicReference(null),
        val lastProbeHttpCode: AtomicInteger = AtomicInteger(0),
        val secondarySearchAttempted: AtomicBoolean = AtomicBoolean(false),
        val retryDemotionApplied: AtomicBoolean = AtomicBoolean(false),
        val hardRejectExtensionProbes: AtomicInteger = AtomicInteger(0),
        val rawCandidateCount: AtomicInteger = AtomicInteger(0),
        val rejectionReasons: ConcurrentHashMap<String, Int> = ConcurrentHashMap(),
        val failureDetailCounts: ConcurrentHashMap<String, Int> = ConcurrentHashMap(),
        val fastAbortGdRateLimit: Boolean = false,
        val gdRateLimitedInWorker: AtomicBoolean = AtomicBoolean(false),
        val gdTransportFaultRecordedInWorker: AtomicBoolean = AtomicBoolean(false),
        val gdTransportFaultObserved: AtomicBoolean = AtomicBoolean(false),
        val isExternallyCancelled: (() -> Boolean)? = null,
        val allowKuwoCooledTailSearch: Boolean = false,
        val speculativePrefetchEpoch: Long? = null
    )

    private fun setWorkerOutcome(category: SourceOutcomeCategory) {
        activeWorkerContext.get()?.outcomeRef?.set(category)
    }

    private fun canRunSecondarySearch(): Boolean {
        val ctx = activeWorkerContext.get() ?: return false
        if (isCurrentWorkerCancelled()) return false
        return (ctx.deadlineMs - clockMs()) >= MIN_SECONDARY_SEARCH_BUDGET_MS
    }

    private fun mergeWorkerRejections(reasons: Map<CandidateRejectionReason, Int>, rawDelta: Int) {
        val ctx = activeWorkerContext.get() ?: return
        if (rawDelta > 0) ctx.rawCandidateCount.addAndGet(rawDelta)
        for ((reason, count) in reasons) {
            if (count > 0) {
                ctx.rejectionReasons.merge(reason.code, count) { a, b -> a + b }
            }
        }
    }

    private fun recordWorkerFailureDetail(detail: KugouFailureDetail) {
        activeWorkerContext.get()?.failureDetailCounts?.merge(detail.code, 1) { a, b -> a + b }
    }

    private fun recordAttemptIfAbsent(
        sink: ConcurrentHashMap<String, SourceAttemptRecord>?,
        source: String,
        category: SourceOutcomeCategory,
        penalizedHealth: Boolean,
        elapsedMs: Long,
        ctx: WorkerCancelContext? = null
    ) {
        sink?.putIfAbsent(
            source,
            SourceAttemptRecord(
                source = source,
                category = category,
                penalizedHealth = penalizedHealth,
                elapsedMs = elapsedMs.coerceAtLeast(0L),
                secondarySearchAttempted = ctx?.secondarySearchAttempted?.get() == true,
                retryDemotionApplied = ctx?.retryDemotionApplied?.get() == true,
                hardRejectExtensionProbes = ctx?.hardRejectExtensionProbes?.get() ?: 0,
                rawCandidateCount = ctx?.rawCandidateCount?.get() ?: 0,
                rejectionReasons = ctx?.rejectionReasons?.takeIf { it.isNotEmpty() }?.toMap() ?: emptyMap(),
                failureDetailCounts = ctx?.failureDetailCounts?.takeIf { it.isNotEmpty() }?.toMap() ?: emptyMap()
            )
        )
    }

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
        internal const val MAX_RECENT_DIAGNOSTICS = 32

        enum class SourceOutcomeCategory(val code: String, val penalizesHealth: Boolean) {
            OK("ok", false),
            HTTP_EMPTY("http_empty", true),
            TIMEOUT("timeout", true),
            NETWORK_ERROR("network_error", true),
            RATE_LIMITED_OR_SERVICE_ERROR("rate_limited_or_service_error", true),
            UNAUTHORIZED_OR_NOT_FOUND("unauthorized_or_not_found", false),
            PARSE_ERROR("parse_error", true),
            SEARCH_EMPTY("search_empty", false),
            CANDIDATES_FILTERED("candidates_filtered", false),
            URL_EMPTY_OR_INVALID("url_empty_or_invalid", false),
            AUDIO_REJECTED_NOTICE("audio_rejected_notice", false),
            AUDIO_REJECTED_DURATION("audio_rejected_duration", false),
            AUDIO_REJECTED_CONTENT("audio_rejected_content", false),
            CANCELLED("cancelled", false),
            COOLED_SKIPPED("cooled_skipped", false),
            FOREGROUND_IN_FLIGHT_SKIPPED("fg_in_flight_skipped", false),
            UNKNOWN_FAILURE("unknown_failure", true)
        }

        enum class KugouFailureDetail(val code: String) {
            API_BUSINESS_REJECTED("api_business_rejected"),
            BUSINESS_REJECTED("business_rejected"),
            PERMISSION_RESTRICTED("permission_restricted"),
            RATE_LIMITED("rate_limited"),
            MISSING_OR_MALFORMED_DATA("missing_or_malformed_data"),
            VALID_EMPTY_LINK("valid_empty_link"),
            INVALID_IDENTIFIER("invalid_identifier"),
            TRIAL_OR_DURATION_REJECTED("trial_or_duration_rejected"),
            AUDIO_REJECTED("audio_rejected"),
            HTTP_OR_NETWORK_ERROR("http_or_network_error"),
            PREFETCH_YIELDED("prefetch_yielded")
        }

        data class SourceAttemptRecord(
            val source: String,
            val category: SourceOutcomeCategory,
            val penalizedHealth: Boolean,
            val elapsedMs: Long,
            val secondarySearchAttempted: Boolean = false,
            val rawCandidateCount: Int = 0,
            val rejectionReasons: Map<String, Int> = emptyMap(),
            val retryDemotionApplied: Boolean = false,
            val hardRejectExtensionProbes: Int = 0,
            val failureDetailCounts: Map<String, Int> = emptyMap()
        )

        data class RequestDiagnostics(
            val requestId: Long,
            val songId: String,
            val winnerSource: String?,
            val fromCache: Boolean,
            val outcomes: Map<String, SourceAttemptRecord>,
            val timestampMs: Long
        )

        internal fun selectAggregatedOutcome(observed: List<SourceOutcomeCategory>): SourceOutcomeCategory {
            if (observed.isEmpty()) return SourceOutcomeCategory.UNKNOWN_FAILURE
            val trackLevelOrder = listOf(
                SourceOutcomeCategory.AUDIO_REJECTED_NOTICE,
                SourceOutcomeCategory.AUDIO_REJECTED_DURATION,
                SourceOutcomeCategory.AUDIO_REJECTED_CONTENT,
                SourceOutcomeCategory.URL_EMPTY_OR_INVALID,
                SourceOutcomeCategory.UNAUTHORIZED_OR_NOT_FOUND,
                SourceOutcomeCategory.CANDIDATES_FILTERED,
                SourceOutcomeCategory.SEARCH_EMPTY
            )
            for (cat in trackLevelOrder) {
                if (cat in observed) return cat
            }
            val faultOrder = listOf(
                SourceOutcomeCategory.TIMEOUT,
                SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR,
                SourceOutcomeCategory.NETWORK_ERROR,
                SourceOutcomeCategory.PARSE_ERROR,
                SourceOutcomeCategory.HTTP_EMPTY,
                SourceOutcomeCategory.CANCELLED,
                SourceOutcomeCategory.UNKNOWN_FAILURE
            )
            for (cat in faultOrder) {
                if (cat in observed) return cat
            }
            return SourceOutcomeCategory.UNKNOWN_FAILURE
        }

        internal const val PREFETCH_HANDOFF_TTL_MS = 10_000L
        internal const val EXHAUSTED_PYNCMD_HANDOFF_TTL_MS = 8_000L
        internal const val EXHAUSTED_PYNCMD_HANDOFF_MAX_ENTRIES = 16
        internal const val TRUSTED_DURATION_DIFF_MS = 5_000L
        internal const val TOLERATED_DURATION_DIFF_MS = 10_000L
        internal const val PREFETCH_HANDOFF_MAX_ENTRIES = 16
        internal const val FOREGROUND_IN_FLIGHT_TTL_MS = 10_000L
        internal const val FOREGROUND_IN_FLIGHT_MAX_ENTRIES = 32
        private val PREFETCH_HANDOFF_PLATFORMS = setOf("migu", "kuwo")

        internal fun buildExhaustedPyncmdHandoffKey(
            originalSource: String?,
            songId: String,
            songName: String,
            artists: String,
            expectedDurationMs: Long,
            platform: String
        ): String? {
            val cleanId = songId.trim()
            if (cleanId.isEmpty() || !cleanId.all { it.isDigit() }) return null
            val normPlatform = SourceHealthTracker.normalizeSourceKey(platform)
            if (normPlatform != "pyncmd") return null
            val identity = TrackIdentity.from(
                originalSource = originalSource,
                songId = cleanId,
                songName = songName,
                artists = artists,
                expectedDurationMs = expectedDurationMs
            ) ?: return null
            if (identity.originalSource != "netease") return null
            val normTitle = normalizeTrackText(songName)
            val normArtists = TrackIdentity.normalizeArtistsForKey(artists)
            if (normTitle.isEmpty() || normArtists.isEmpty() || expectedDurationMs <= 0L) return null
            return "netease|$cleanId|$normTitle|$normArtists|$expectedDurationMs|pyncmd"
        }

        internal fun buildPrefetchHandoffKey(
            originalSource: String?,
            songId: String,
            songName: String,
            artists: String,
            expectedDurationMs: Long,
            platform: String
        ): String? {
            val cleanId = songId.trim()
            if (cleanId.isEmpty() || !cleanId.all { it.isDigit() }) return null
            val normPlatform = SourceHealthTracker.normalizeSourceKey(platform)
            if (normPlatform !in PREFETCH_HANDOFF_PLATFORMS) return null
            val identity = TrackIdentity.from(
                originalSource = originalSource,
                songId = cleanId,
                songName = songName,
                artists = artists,
                expectedDurationMs = expectedDurationMs
            ) ?: return null
            if (identity.originalSource != "netease") return null
            val normTitle = normalizeTrackText(songName)
            val normArtists = TrackIdentity.normalizeArtistsForKey(artists)
            if (normTitle.isEmpty() || normArtists.isEmpty() || expectedDurationMs <= 0L) return null
            return "netease|$cleanId|$normTitle|$normArtists|$expectedDurationMs|$normPlatform"
        }

        internal fun buildVerifiedCacheKey(
            originalSource: String?,
            songId: String,
            songName: String,
            artists: String,
            expectedDurationMs: Long,
            candidates: List<String>,
            allowKugouStdHashDowngrade: Boolean = false
        ): String {
            val normalizedOrigin = TrackIdentity.normalizeOriginalSource(originalSource, songId)
                ?: originalSource?.trim()?.lowercase(Locale.ROOT).orEmpty()
            val durationBucket = TrackIdentity.durationBucket(expectedDurationMs)
            val normArtists = TrackIdentity.normalizeArtistsForKey(artists)
            val normalizedCandidates = candidates.map { SourceHealthTracker.normalizeSourceKey(it) }
            val orderedSources = normalizedCandidates.joinToString(",")
            val base = "$normalizedOrigin|${songId.trim()}|${normalizeTrackText(songName)}|$normArtists|$durationBucket|$orderedSources"
            return if (allowKugouStdHashDowngrade && "kugou" in normalizedCandidates) {
                "$base|kgstd=1"
            } else {
                base
            }
        }
        internal const val SOURCE_FAILURE_THRESHOLD = 2
        internal const val SOURCE_COOLDOWN_MS = 5L * 60L * 1000L
        internal const val GD_TRANSPORT_KEY = "gd-transport"
        internal const val GD_COOLING_PROBE_INITIAL_DELAY_MS = 20_000L
        internal const val GD_COOLING_PROBE_MAX_DELAY_MS = 60_000L
        internal const val KUWO_HARD_REJECT_DEMOTION_TTL_MS = 30_000L
        internal const val MAX_KUWO_DEMOTION_TRACKS = 64
        internal const val MAX_KUWO_DEMOTION_RIDS_PER_TRACK = 16
        internal const val MAX_KUWO_HARD_REJECT_EXTENSION_CANDIDATES = 2
        internal const val MIN_KUWO_EXTENSION_BUDGET_MS = 1_400L
        internal const val MIN_KUGOU_BACKUP_PROBE_BUDGET_MS = 1_000L
        internal const val MIN_KUGOU_STD_HASH_BUDGET_MS = 1_500L
        internal const val KUGOU_PREFETCH_YIELD_MIN_DISTINCT_TRACKS = 2
        internal const val KUGOU_PREFETCH_YIELD_WINDOW_MS = 30_000L
        internal const val KUGOU_PREFETCH_YIELD_DURATION_MS = 30_000L
        internal const val MAX_KUGOU_PREFETCH_YIELD_TRACKS = 16
        private val SAFE_KUGOU_HASH_REGEX = Regex("^[a-z0-9_-]{1,128}$")
        private val SAFE_GD_ID_REGEX = Regex("^[A-Za-z0-9._~+/=-]{1,160}$")
        private val EMPTY_LOOKUP_ID = Regex("0+|null|undefined", RegexOption.IGNORE_CASE)
        private val SAFE_KUGOU_ALBUM_ID_REGEX = Regex("^[A-Za-z0-9_-]{1,64}$")
        internal const val MAX_KUWO_COOLED_TAIL_SEARCH_CANDIDATES = 20
        private val KUWO_CLOCK = Regex("""\d+:[0-5]?\d(?::[0-5]?\d)?""")
        private val KUWO_NUMBER = Regex("""\d+(?:\.\d+)?""")
        internal const val MIN_KUWO_COOLED_TAIL_SEARCH_BUDGET_MS = 2_200L
        private val HARD_AUDIO_REJECT_CATEGORIES = setOf(
            SourceOutcomeCategory.AUDIO_REJECTED_DURATION,
            SourceOutcomeCategory.AUDIO_REJECTED_NOTICE
        )
        private val TRANSIENT_OR_NON_DEMOTABLE_CATEGORIES = setOf(
            SourceOutcomeCategory.TIMEOUT,
            SourceOutcomeCategory.NETWORK_ERROR,
            SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR,
            SourceOutcomeCategory.UNAUTHORIZED_OR_NOT_FOUND,
            SourceOutcomeCategory.CANCELLED,
            SourceOutcomeCategory.HTTP_EMPTY,
            SourceOutcomeCategory.PARSE_ERROR,
            SourceOutcomeCategory.UNKNOWN_FAILURE
        )
        private val SHARED_GD_TRANSPORT_FAILURE_CATEGORIES = setOf(
            SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR,
            SourceOutcomeCategory.TIMEOUT,
            SourceOutcomeCategory.NETWORK_ERROR
        )

        internal fun isEligibleForKuwoHardRejectDemotion(candOutcomes: List<SourceOutcomeCategory>): Boolean =
            candOutcomes.any { it in HARD_AUDIO_REJECT_CATEGORIES } &&
                candOutcomes.none { it in TRANSIENT_OR_NON_DEMOTABLE_CATEGORIES }
        internal const val MIN_VALID_AUDIO_BYTES = 800L * 1024L // 800 KB：拦截 11s 320k 酷我提示音（~450 KB）等占位小文件
        internal const val MIN_SHORT_TRACK_AUDIO_BYTES = 80L * 1024L // 80 KB：原曲 < 30 秒时适度放宽
        private const val MAX_MP3_ID3_SKIP_BYTES = 262_144L
        private const val MP3_HEADER_SLICE_BYTES = 2048L
        internal const val SHORT_TRACK_DURATION_THRESHOLD_MS = 30_000L
        internal const val KUWO_PRIMARY_STRICT_DURATION_MIN_EXPECTED_MS = 90_000L
        internal const val KUWO_PRIMARY_MAX_DURATION_DIFF_MS = 10_000L

        internal fun isKuwoPrimaryDurationMismatch(
            expectedDurationMs: Long,
            candidateDurationMs: Long
        ): Boolean = isRecordingDurationMismatch(expectedDurationMs, candidateDurationMs)

        private fun isRecordingDurationMismatch(
            expectedDurationMs: Long,
            candidateDurationMs: Long
        ): Boolean =
            expectedDurationMs >= KUWO_PRIMARY_STRICT_DURATION_MIN_EXPECTED_MS &&
                candidateDurationMs > 0L &&
                abs(candidateDurationMs - expectedDurationMs) > KUWO_PRIMARY_MAX_DURATION_DIFF_MS
        internal const val MIGU_STRICT_DURATION_MIN_EXPECTED_MS = 90_000L
        internal const val MIGU_MAX_DURATION_DIFF_MS = 10_000L

        internal fun isMiguKnownDurationMismatch(
            expectedDurationMs: Long,
            resolvedDurationMs: Long,
            searchDurationMs: Long
        ): Boolean {
            if (expectedDurationMs < MIGU_STRICT_DURATION_MIN_EXPECTED_MS) return false
            val effectiveDurMs = when {
                resolvedDurationMs > 0L -> resolvedDurationMs
                searchDurationMs > 0L -> searchDurationMs
                else -> 0L
            }
            return effectiveDurMs > 0L && abs(effectiveDurMs - expectedDurationMs) > MIGU_MAX_DURATION_DIFF_MS
        }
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

        internal fun deduplicateSharedGdCooledSources(cooledSources: List<String>): List<String> {
            if (cooledSources.size <= 1) return cooledSources
            val out = ArrayList<String>(cooledSources.size)
            var gdIncluded = false
            for (src in cooledSources) {
                if (SourceHealthTracker.isSharedGdSource(src)) {
                    if (gdIncluded) continue
                    gdIncluded = true
                }
                out.add(src)
            }
            return out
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

                fun isSharedGdSource(source: String): Boolean {
                    val key = normalizeSourceKey(source)
                    return key == "pyncmd" || key == "gdmusic"
                }

                private fun isSharedGdGroupKey(key: String): Boolean =
                    key == GD_TRANSPORT_KEY || key == "pyncmd" || key == "gdmusic"
            }

            private data class State(
                var consecutiveFailures: Int = 0,
                var cooldownUntilMs: Long = 0L,
                var cooldownStartedAtMs: Long = 0L,
                var lastRecoveredAtMs: Long = 0L
            )

            private val lock = Any()
            private val states = ConcurrentHashMap<String, State>()
            private var gdProbeNextAtMs: Long = 0L
            private var gdProbeBackoffMs: Long = GD_COOLING_PROBE_INITIAL_DELAY_MS
            private var gdProbeInFlight: Boolean = false
            private var gdExpiryHalfOpenPending: Boolean = false
            private var activeGdProbeWasExpiry: Boolean = false
            private var gdProbeTokenCounter: Long = 0L
            private var activeGdProbeToken: Long = 0L

            private fun clearGdProbeStateLocked() {
                gdProbeInFlight = false
                activeGdProbeToken = 0L
                activeGdProbeWasExpiry = false
                gdExpiryHalfOpenPending = false
                gdProbeNextAtMs = 0L
                gdProbeBackoffMs = GD_COOLING_PROBE_INITIAL_DELAY_MS
            }

            private fun resetKeyStateLocked(key: String, recoveredAtMs: Long = 0L) {
                val state = states.getOrPut(key) { State() }
                state.consecutiveFailures = 0
                state.cooldownUntilMs = 0L
                state.cooldownStartedAtMs = 0L
                if (recoveredAtMs > state.lastRecoveredAtMs) {
                    state.lastRecoveredAtMs = recoveredAtMs
                }
            }

            private fun isKeyCoolingDownLocked(key: String, now: Long): Boolean {
                val state = states[key] ?: return false
                if (state.cooldownUntilMs <= 0L) return false
                if (now >= state.cooldownUntilMs) {
                    state.consecutiveFailures = 0
                    state.cooldownUntilMs = 0L
                    state.cooldownStartedAtMs = 0L
                    if (isSharedGdGroupKey(key)) {
                        gdExpiryHalfOpenPending = true
                    }
                    return false
                }
                return true
            }

            internal enum class GdProbeOutcome {
                SUCCEEDED,
                CANCELLED,
                NEUTRAL_MISS,
                FAULT
            }

            internal enum class SharedGdDispatchDecision {
                NORMAL,
                PROCEED_PROBE,
                SKIP_COOLED
            }

            internal data class SharedGdDispatchGate(
                val decision: SharedGdDispatchDecision,
                val token: Long = 0L
            )

            fun recordGdConnection(ok: Boolean, attemptStartedAtMs: Long? = null) {
                if (ok) {
                    val now = clockMs()
                    synchronized(lock) {
                        if (gdProbeInFlight) return
                        resetKeyStateLocked(GD_TRANSPORT_KEY, now)
                        if (!isKeyCoolingDownLocked("pyncmd", now) && !isKeyCoolingDownLocked("gdmusic", now)) {
                            clearGdProbeStateLocked()
                        }
                    }
                } else {
                    recordFailure(GD_TRANSPORT_KEY, attemptStartedAtMs)
                }
            }

            fun isCoolingDown(source: String): Boolean {
                val key = normalizeSourceKey(source)
                if (key.isEmpty()) return false
                val now = clockMs()
                synchronized(lock) {
                    if (isSharedGdSource(key)) {
                        val transportCooling = isKeyCoolingDownLocked(GD_TRANSPORT_KEY, now)
                        val aliasCooling = isKeyCoolingDownLocked(key, now)
                        if (!gdProbeInFlight && !gdExpiryHalfOpenPending &&
                            !transportCooling && !aliasCooling &&
                            !isKeyCoolingDownLocked("pyncmd", now) &&
                            !isKeyCoolingDownLocked("gdmusic", now)
                        ) {
                            clearGdProbeStateLocked()
                        }
                        return transportCooling || aliasCooling
                    }
                    val cooling = isKeyCoolingDownLocked(key, now)
                    if (key == GD_TRANSPORT_KEY && !gdProbeInFlight && !gdExpiryHalfOpenPending && !cooling &&
                        !isKeyCoolingDownLocked("pyncmd", now) &&
                        !isKeyCoolingDownLocked("gdmusic", now)
                    ) {
                        clearGdProbeStateLocked()
                    }
                    return cooling
                }
            }

            internal fun isSharedGdProbeInFlight(): Boolean = synchronized(lock) { gdProbeInFlight }

            fun recordSuccess(source: String) {
                val key = normalizeSourceKey(source)
                if (key.isEmpty()) return
                val now = clockMs()
                synchronized(lock) {
                    when {
                        key == GD_TRANSPORT_KEY -> {
                            if (gdProbeInFlight) return
                            resetKeyStateLocked(GD_TRANSPORT_KEY, now)
                            if (!isKeyCoolingDownLocked("pyncmd", now) && !isKeyCoolingDownLocked("gdmusic", now)) {
                                clearGdProbeStateLocked()
                            }
                        }
                        isSharedGdSource(key) -> {
                            resetKeyStateLocked(key, now)
                            if (!gdProbeInFlight) {
                                resetKeyStateLocked(GD_TRANSPORT_KEY, now)
                                if (!isKeyCoolingDownLocked("pyncmd", now) && !isKeyCoolingDownLocked("gdmusic", now)) {
                                    clearGdProbeStateLocked()
                                }
                            }
                        }
                        else -> {
                            resetKeyStateLocked(key, now)
                        }
                    }
                }
            }

            fun recordFailure(source: String, attemptStartedAtMs: Long? = null) {
                val key = normalizeSourceKey(source)
                if (key.isEmpty()) return
                val now = clockMs()
                synchronized(lock) {
                    val state = states.getOrPut(key) { State() }
                    val sharedTransport = if (isSharedGdGroupKey(key)) states[GD_TRANSPORT_KEY] else null
                    if (attemptStartedAtMs != null) {
                        val latestRecovery = maxOf(state.lastRecoveredAtMs, sharedTransport?.lastRecoveredAtMs ?: 0L)
                        if (latestRecovery > 0L && attemptStartedAtMs < latestRecovery) {
                            return
                        }
                        val activeCooldownStart = when {
                            state.cooldownUntilMs > now && state.cooldownStartedAtMs > 0L -> state.cooldownStartedAtMs
                            sharedTransport != null && sharedTransport.cooldownUntilMs > now && sharedTransport.cooldownStartedAtMs > 0L ->
                                sharedTransport.cooldownStartedAtMs
                            else -> 0L
                        }
                        if (activeCooldownStart > 0L && attemptStartedAtMs < activeCooldownStart) {
                            return
                        }
                    }
                    if (state.cooldownUntilMs > 0L && now >= state.cooldownUntilMs) {
                        state.consecutiveFailures = 0
                        state.cooldownUntilMs = 0L
                        state.cooldownStartedAtMs = 0L
                    }
                    state.consecutiveFailures += 1
                    if (state.consecutiveFailures >= failureThreshold) {
                        if (state.cooldownUntilMs <= now) {
                            state.cooldownStartedAtMs = now
                        }
                        state.cooldownUntilMs = now + cooldownMs
                        if (isSharedGdGroupKey(key)) {
                            gdExpiryHalfOpenPending = false
                            if (gdProbeNextAtMs <= 0L) {
                                gdProbeBackoffMs = GD_COOLING_PROBE_INITIAL_DELAY_MS
                                gdProbeNextAtMs = now + gdProbeBackoffMs
                            }
                        }
                    }
                }
            }

            internal fun canDispatchSharedGdNow(source: String, allowProbe: Boolean): Boolean {
                val key = normalizeSourceKey(source)
                if (!isSharedGdSource(key)) return true
                val now = clockMs()
                synchronized(lock) {
                    val transportCooling = isKeyCoolingDownLocked(GD_TRANSPORT_KEY, now)
                    val aliasCooling = isKeyCoolingDownLocked(key, now)
                    val targetCooling = transportCooling || aliasCooling
                    if (targetCooling) {
                        if (!allowProbe || gdProbeInFlight) return false
                        if (gdProbeNextAtMs <= 0L) {
                            gdProbeBackoffMs = GD_COOLING_PROBE_INITIAL_DELAY_MS
                            gdProbeNextAtMs = now + gdProbeBackoffMs
                            return false
                        }
                        return now >= gdProbeNextAtMs
                    }
                    if (gdProbeInFlight) return false
                    if (gdExpiryHalfOpenPending) return allowProbe
                    return true
                }
            }

            internal fun tryAcquireSharedGdDispatch(source: String, allowProbe: Boolean): SharedGdDispatchGate {
                val key = normalizeSourceKey(source)
                if (!isSharedGdSource(key)) return SharedGdDispatchGate(SharedGdDispatchDecision.NORMAL)
                val now = clockMs()
                synchronized(lock) {
                    val transportCooling = isKeyCoolingDownLocked(GD_TRANSPORT_KEY, now)
                    val aliasCooling = isKeyCoolingDownLocked(key, now)
                    val targetCooling = transportCooling || aliasCooling
                    if (targetCooling) {
                        if (!allowProbe || gdProbeInFlight) {
                            return SharedGdDispatchGate(SharedGdDispatchDecision.SKIP_COOLED)
                        }
                        if (gdProbeNextAtMs <= 0L) {
                            gdProbeBackoffMs = GD_COOLING_PROBE_INITIAL_DELAY_MS
                            gdProbeNextAtMs = now + gdProbeBackoffMs
                            return SharedGdDispatchGate(SharedGdDispatchDecision.SKIP_COOLED)
                        }
                        if (now < gdProbeNextAtMs) {
                            return SharedGdDispatchGate(SharedGdDispatchDecision.SKIP_COOLED)
                        }
                        gdProbeInFlight = true
                        activeGdProbeWasExpiry = false
                        val token = ++gdProbeTokenCounter
                        activeGdProbeToken = token
                        return SharedGdDispatchGate(SharedGdDispatchDecision.PROCEED_PROBE, token)
                    }
                    if (gdProbeInFlight) {
                        return SharedGdDispatchGate(SharedGdDispatchDecision.SKIP_COOLED)
                    }
                    if (gdExpiryHalfOpenPending) {
                        if (!allowProbe) {
                            return SharedGdDispatchGate(SharedGdDispatchDecision.SKIP_COOLED)
                        }
                        gdProbeInFlight = true
                        activeGdProbeWasExpiry = true
                        val token = ++gdProbeTokenCounter
                        activeGdProbeToken = token
                        return SharedGdDispatchGate(SharedGdDispatchDecision.PROCEED_PROBE, token)
                    }
                    if (!isKeyCoolingDownLocked("pyncmd", now) && !isKeyCoolingDownLocked("gdmusic", now)) {
                        clearGdProbeStateLocked()
                    }
                    return SharedGdDispatchGate(SharedGdDispatchDecision.NORMAL)
                }
            }

            internal fun tryAcquireSharedGdExpiryProbe(source: String = GD_TRANSPORT_KEY): Long {
                val key = normalizeSourceKey(source)
                if (!isSharedGdGroupKey(key)) return -1L
                synchronized(lock) {
                    if (gdProbeInFlight) return 0L
                    if (!gdExpiryHalfOpenPending) return -1L
                    gdProbeInFlight = true
                    activeGdProbeWasExpiry = true
                    val token = ++gdProbeTokenCounter
                    activeGdProbeToken = token
                    return token
                }
            }

            internal fun tryAcquireSharedGdRecoveryProbe(source: String = GD_TRANSPORT_KEY): Long {
                val key = normalizeSourceKey(source)
                val now = clockMs()
                synchronized(lock) {
                    val targetCooling = if (isSharedGdSource(key)) {
                        isKeyCoolingDownLocked(GD_TRANSPORT_KEY, now) || isKeyCoolingDownLocked(key, now)
                    } else {
                        isKeyCoolingDownLocked(GD_TRANSPORT_KEY, now) ||
                            isKeyCoolingDownLocked("pyncmd", now) ||
                            isKeyCoolingDownLocked("gdmusic", now)
                    }
                    if (!targetCooling) {
                        if (gdProbeInFlight) return 0L
                        if (gdExpiryHalfOpenPending) {
                            gdProbeInFlight = true
                            activeGdProbeWasExpiry = true
                            val token = ++gdProbeTokenCounter
                            activeGdProbeToken = token
                            return token
                        }
                        if (!isKeyCoolingDownLocked(GD_TRANSPORT_KEY, now) &&
                            !isKeyCoolingDownLocked("pyncmd", now) &&
                            !isKeyCoolingDownLocked("gdmusic", now)
                        ) {
                            clearGdProbeStateLocked()
                        }
                        return -1L
                    }
                    if (gdProbeInFlight) return 0L
                    if (gdProbeNextAtMs <= 0L) {
                        gdProbeBackoffMs = GD_COOLING_PROBE_INITIAL_DELAY_MS
                        gdProbeNextAtMs = now + gdProbeBackoffMs
                        return 0L
                    }
                    if (now < gdProbeNextAtMs) return 0L
                    gdProbeInFlight = true
                    activeGdProbeWasExpiry = false
                    val token = ++gdProbeTokenCounter
                    activeGdProbeToken = token
                    return token
                }
            }

            internal fun completeSharedGdRecoveryProbe(token: Long, probedSource: String, outcome: GdProbeOutcome) {
                if (token <= 0L) return
                val now = clockMs()
                synchronized(lock) {
                    if (activeGdProbeToken != token) return
                    val wasExpiry = activeGdProbeWasExpiry
                    gdProbeInFlight = false
                    activeGdProbeToken = 0L
                    activeGdProbeWasExpiry = false
                    when (outcome) {
                        GdProbeOutcome.SUCCEEDED -> {
                            gdExpiryHalfOpenPending = false
                            resetKeyStateLocked(GD_TRANSPORT_KEY, now)
                            val key = normalizeSourceKey(probedSource)
                            if (isSharedGdSource(key)) {
                                resetKeyStateLocked(key, now)
                            }
                            if (!isKeyCoolingDownLocked("pyncmd", now) && !isKeyCoolingDownLocked("gdmusic", now)) {
                                clearGdProbeStateLocked()
                            } else {
                                gdProbeBackoffMs = GD_COOLING_PROBE_INITIAL_DELAY_MS
                                gdProbeNextAtMs = now + gdProbeBackoffMs
                            }
                        }
                        GdProbeOutcome.CANCELLED -> {
                            if (wasExpiry) {
                                gdExpiryHalfOpenPending = true
                            } else {
                                gdProbeNextAtMs = now
                            }
                        }
                        GdProbeOutcome.NEUTRAL_MISS -> {
                            if (wasExpiry) {
                                clearGdProbeStateLocked()
                            } else {
                                gdProbeNextAtMs = now + gdProbeBackoffMs
                            }
                        }
                        GdProbeOutcome.FAULT -> {
                            gdExpiryHalfOpenPending = false
                            if (wasExpiry) {
                                val transportState = states.getOrPut(GD_TRANSPORT_KEY) { State() }
                                if (transportState.cooldownUntilMs <= now) {
                                    transportState.consecutiveFailures = failureThreshold
                                    transportState.cooldownStartedAtMs = now
                                    transportState.cooldownUntilMs = now + cooldownMs
                                }
                            }
                            gdProbeBackoffMs = (gdProbeBackoffMs * 2L).coerceAtMost(GD_COOLING_PROBE_MAX_DELAY_MS)
                            gdProbeNextAtMs = now + gdProbeBackoffMs
                        }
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
        internal const val MAX_SECONDARY_SEARCH_CANDIDATES = 20
        internal const val MIN_SECONDARY_SEARCH_BUDGET_MS = 2_200L
        private const val MAX_PROBING_CANDIDATES = 3
        private val CONTENT_RANGE_INFO_REGEX = Regex("""^bytes\s+(\d+)-(\d+)/(\d+|\*)$""", RegexOption.IGNORE_CASE)
        private val AUDIO_URL_EXT_REGEX = Regex("""\.(?:mp3|flac|m4a|aac|ogg|oga|wav|opus)(?:$|[?#])""", RegexOption.IGNORE_CASE)
        private val DURATION_CLOCK_REGEX = Regex("""^(\d+):(\d{1,2})(?::(\d{1,2}))?(?:\.\d+)?$""")
        private val ARTIST_SPLIT_REGEX = Regex("""[\s/,&、+·;；|×]+""")
        private val TRAILING_VERSION_DASH_REGEX = Regex(
            """\s+[\-–—]\s+(?:live|现场|dj|remix|伴奏|翻唱|cover|片段|铃声|纯音乐|instrumental|karaoke|ktv|试听|串烧|高潮版|slowed|sped\s+up|speed\s+up|ver\.?|version|edit|mix|acoustic|single|album(?:\s+version)?|remaster(?:ed)?(?:\s+\d{4})?|\d{4}\s+(?:remaster(?:ed)?|ver\.?|version|mix|live)|radio(?:\s+edit)?|studio|original|原版|专辑|电影|电视剧|影视|主题曲|插曲|片尾曲|片头曲|ost).*$""",
            RegexOption.IGNORE_CASE
        )
        private val TRAILING_FEAT_REGEX = Regex(
            """\s+(?:feat\.?|ft\.?|featuring)\s+\S.*$""",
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

        internal fun extractBracketGroupsContent(text: String): List<String> {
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

        internal fun extractTitleAliasesForSearch(rawTitle: String?): List<String> {
            val normalized = normalizeTrackText(rawTitle)
            if (normalized.isBlank()) return emptyList()
            return extractBracketGroupsContent(normalized)
                .filterNot { containsNoiseVersionMarker(it) }
                .map { it.trim() }
                .filter { compactTrackText(it).length >= 2 }
                .distinct()
        }

        internal fun extractArtistBracketAliases(rawArtists: String?): List<String> {
            val normalized = normalizeTrackText(rawArtists)
            if (normalized.isBlank()) return emptyList()
            return extractBracketGroupsContent(normalized)
                .filterNot { g ->
                    hasLiveMarker(g) ||
                        SEVERE_ASCII_VERSION_MARKERS.any { containsAsciiWord(g, it) } ||
                        SEVERE_CN_VERSION_MARKERS.any { g.contains(it) }
                }
                .map { it.trim() }
                .filter { compactTrackText(it).length >= 2 }
                .distinct()
        }

        internal fun parseMiguTrackCandidate(obj: JsonObject): TrackCandidate {
            val title = obj.get("name")?.takeIf { it.isJsonPrimitive }?.asString?.trim()
                ?.takeIf { it.isNotEmpty() }
                ?: obj.get("songName")?.takeIf { it.isJsonPrimitive }?.asString?.trim()
                ?: ""
            val singersArr = obj.get("singers")?.takeIf { it.isJsonArray }?.asJsonArray
            val artistsArr = obj.get("artists")?.takeIf { it.isJsonArray }?.asJsonArray
            val artistStr = singersArr?.mapNotNull { s ->
                s.takeIf { it.isJsonObject }?.asJsonObject?.get("name")?.takeIf { it.isJsonPrimitive }?.asString?.trim()
                    ?.takeIf { it.isNotEmpty() }
            }?.joinToString(" / ")?.takeIf { it.isNotBlank() }
                ?: artistsArr?.mapNotNull { s ->
                    s.takeIf { it.isJsonObject }?.asJsonObject?.get("name")?.takeIf { it.isJsonPrimitive }?.asString?.trim()
                        ?.takeIf { it.isNotEmpty() }
                }?.joinToString(" / ")?.takeIf { it.isNotBlank() }
                ?: obj.get("singer")?.takeIf { it.isJsonPrimitive }?.asString?.trim()?.takeIf { it.isNotBlank() }
                ?: obj.get("singerName")?.takeIf { it.isJsonPrimitive }?.asString?.trim()
                ?: ""
            val durMs = parseDurationFromJson(obj, "duration", "length", "songTime", "timeLength", "playTime")
            return TrackCandidate(title = title, artists = artistStr, durationMs = durMs)
        }

        internal fun stripBracketGroups(text: String): String {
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

        private val HALFWIDTH_KATAKANA_MAP = charArrayOf(
            '。', '[', ']', '、', '・', 'ヲ', 'ァ', 'ィ', 'ゥ', 'ェ', 'ォ', 'ャ', 'ュ', 'ョ', 'ッ',
            'ー', 'ア', 'イ', 'ウ', 'エ', 'オ', 'カ', 'キ', 'ク', 'ケ', 'コ', 'サ', 'シ', 'ス', 'セ', 'ソ',
            'タ', 'チ', 'ツ', 'テ', 'ト', 'ナ', 'ニ', 'ヌ', 'ネ', 'ノ', 'ハ', 'ヒ', 'フ', 'ヘ', 'ホ', 'マ',
            'ミ', 'ム', 'メ', 'モ', 'ヤ', 'ユ', 'ヨ', 'ラ', 'リ', 'ル', 'レ', 'ロ', 'ワ', 'ン', '\u3099', '\u309A'
        )

        private fun composeKanaDakuten(base: Char): Char? = when (base) {
            'う' -> 'ゔ'
            'か' -> 'が'; 'き' -> 'ぎ'; 'く' -> 'ぐ'; 'け' -> 'げ'; 'こ' -> 'ご'
            'さ' -> 'ざ'; 'し' -> 'じ'; 'す' -> 'ず'; 'せ' -> 'ぜ'; 'そ' -> 'ぞ'
            'た' -> 'だ'; 'ち' -> 'ぢ'; 'つ' -> 'づ'; 'て' -> 'で'; 'と' -> 'ど'
            'は' -> 'ば'; 'ひ' -> 'び'; 'ふ' -> 'ぶ'; 'へ' -> 'べ'; 'ほ' -> 'ぼ'
            'ウ' -> 'ヴ'; 'ワ' -> 'ヷ'; 'ヰ' -> 'ヸ'; 'ヱ' -> 'ヹ'; 'ヲ' -> 'ヺ'
            'カ' -> 'ガ'; 'キ' -> 'ギ'; 'ク' -> 'グ'; 'ケ' -> 'ゲ'; 'コ' -> 'ゴ'
            'サ' -> 'ザ'; 'シ' -> 'ジ'; 'ス' -> 'ズ'; 'セ' -> 'ゼ'; 'ソ' -> 'ゾ'
            'タ' -> 'ダ'; 'チ' -> 'ヂ'; 'ツ' -> 'ヅ'; 'テ' -> 'デ'; 'ト' -> 'ド'
            'ハ' -> 'バ'; 'ヒ' -> 'ビ'; 'フ' -> 'ブ'; 'ヘ' -> 'ベ'; 'ホ' -> 'ボ'
            else -> null
        }

        private fun composeKanaHandakuten(base: Char): Char? = when (base) {
            'は' -> 'ぱ'; 'ひ' -> 'ぴ'; 'ふ' -> 'ぷ'; 'へ' -> 'ぺ'; 'ほ' -> 'ぽ'
            'ハ' -> 'パ'; 'ヒ' -> 'ピ'; 'フ' -> 'プ'; 'ヘ' -> 'ペ'; 'ホ' -> 'ポ'
            else -> null
        }

        /**
         * Conservative Japanese kana canonicalization without broad NFKC:
         * folds half-width katakana (\uFF61..\uFF9F) to full-width equivalents and composes
         * kana + dakuten/handakuten combining or spacing marks into canonical NFC kana,
         * leaving superscripts, fractions, Roman numerals, and circled numbers untouched.
         */
        internal fun normalizeJapaneseKana(raw: String): String {
            if (raw.isEmpty()) return raw
            var needsWork = false
            for (ch in raw) {
                if (ch in '\uFF61'..'\uFF9F' || ch == '\u3099' || ch == '\u309A' || ch == '\u309B' || ch == '\u309C') {
                    needsWork = true
                    break
                }
            }
            if (!needsWork) return raw
            val sb = StringBuilder(raw.length)
            for (ch in raw) {
                val mapped = if (ch in '\uFF61'..'\uFF9F') {
                    HALFWIDTH_KATAKANA_MAP[ch.code - 0xFF61]
                } else {
                    ch
                }
                if ((mapped == '\u3099' || mapped == '\u309B') && sb.isNotEmpty()) {
                    val composed = composeKanaDakuten(sb[sb.length - 1])
                    if (composed != null) {
                        sb.setCharAt(sb.length - 1, composed)
                        continue
                    }
                } else if ((mapped == '\u309A' || mapped == '\u309C') && sb.isNotEmpty()) {
                    val composed = composeKanaHandakuten(sb[sb.length - 1])
                    if (composed != null) {
                        sb.setCharAt(sb.length - 1, composed)
                        continue
                    }
                }
                sb.append(mapped)
            }
            return sb.toString()
        }

        internal fun normalizeTrackText(raw: String?): String {
            if (raw.isNullOrBlank()) return ""
            val decoded = raw
                .replace("&amp;", "&", ignoreCase = true)
                .replace("&apos;", "'", ignoreCase = true)
                .replace("&#39;", "'")
                .replace("&#x27;", "'", ignoreCase = true)
                .replace("&quot;", "\"", ignoreCase = true)
                .replace("&nbsp;", " ", ignoreCase = true)
            val canonicalKana = normalizeJapaneseKana(foldTraditionalChinese(decoded))
            val sb = StringBuilder(canonicalKana.length)
            for (ch in canonicalKana) {
                val mapped = when {
                    ch in '\uFF01'..'\uFF5E' -> (ch.code - 0xFEE0).toChar()
                    ch == '\u3000' -> ' '
                    ch == '【' || ch == '「' -> '['
                    ch == '】' || ch == '」' -> ']'
                    ch == '《' || ch == '》' -> ' '
                    ch == '\u2018' || ch == '\u2019' || ch == '\u02BC' || ch == '\u2032' -> '\''
                    ch == '\u201C' || ch == '\u201D' -> '"'
                    ch == '\u2010' || ch == '\u2011' || ch == '\u2012' || ch == '\u2013' || ch == '\u2014' || ch == '\u2212' -> '-'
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

        internal fun parseDurationFromJson(obj: JsonObject, vararg keys: String): Long {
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

        internal data class CandidateEvaluation(
            val score: Int,
            val rejectionReason: CandidateRejectionReason?,
            val hasVersionPenalty: Boolean,
            val durationWithinTolerance: Boolean,
            val titleCoreReliable: Boolean = false,
            val artistReliable: Boolean = false,
            val artistMatchTier: Int = 0,
            val durationTrustTier: Int = 0,
            val bandVariant: Boolean = false
        )

        private fun normalizeAlbumForCompare(raw: String): String {
            val norm = normalizeTrackText(raw)
            if (norm.isBlank()) return ""
            return compactTrackText(stripBracketSuffixes(norm)).ifEmpty { compactTrackText(norm) }
        }

        private fun albumsMatch(targetAlbum: String, candidateAlbum: String): Boolean {
            val t = normalizeAlbumForCompare(targetAlbum)
            val c = normalizeAlbumForCompare(candidateAlbum)
            if (t.length < 2 || c.length < 2) return false
            if (t == "unknown" || t == "unknownalbum" || c == "unknown" || c == "unknownalbum") return false
            return t == c || c.contains(t) || t.contains(c)
        }

        internal data class RankedCandidatesResult<T>(
            val ranked: List<ScoredCandidate<T>>,
            val rejectionCounts: Map<CandidateRejectionReason, Int>
        )

        private val UNKNOWN_ARTIST_PLACEHOLDERS = setOf(
            "未知歌手", "未知", "unknown", "unknownartist", "variousartists", "群星", "va", "none", "null"
        )

        internal fun evaluateCandidateMatch(
            targetTitle: String,
            targetArtists: String,
            expectedDurationMs: Long,
            candidateTitle: String,
            candidateArtists: String,
            candidateDurationMs: Long = 0L,
            allowVersionFallback: Boolean = true,
            strictSecondaryMatch: Boolean = false
        ): CandidateEvaluation {
            val targetRawNorm = normalizeTrackText(targetTitle)
            val candRawNorm = normalizeTrackText(candidateTitle)
            val targetCoreStr = stripBracketSuffixes(targetRawNorm)
            val candCoreStr = stripBracketSuffixes(candRawNorm)

            val targetRawCompact = compactTrackText(targetRawNorm)
            val candRawCompact = compactTrackText(candRawNorm)
            val targetCore = compactTrackText(targetCoreStr).ifEmpty { targetRawCompact }
            val candCore = compactTrackText(candCoreStr).ifEmpty { candRawCompact }

            var score = 0
            var titleScore = 0

            // 1. 歌名匹配（硬性防串歌闸门）
            if (targetCore.isNotEmpty()) {
                if (candCore.isEmpty()) {
                    return CandidateEvaluation(REJECT_CANDIDATE_SCORE, CandidateRejectionReason.BLANK_TITLE, false, false)
                }
                // 1a. 古典乐章与作品号防串门（优先归因乐章/作品号不符，避免被宽泛 title_mismatch 掩盖或放行错乐章/错作品）
                if (TrackSearchStrategy.hasMovementMismatch(candRawNorm, targetRawNorm)) {
                    return CandidateEvaluation(REJECT_CANDIDATE_SCORE, CandidateRejectionReason.MOVEMENT_MISMATCH, false, false)
                }
                if (TrackSearchStrategy.hasOpusMismatch(candRawNorm, targetRawNorm)) {
                    return CandidateEvaluation(REJECT_CANDIDATE_SCORE, CandidateRejectionReason.TITLE_MISMATCH, false, false)
                }
                val targetAliases = extractTitleAliases(targetRawNorm)
                val candAliases = extractTitleAliases(candRawNorm)
                val aliasMatched = (targetCore.length >= 2 && candAliases.any { it == targetCore }) ||
                    (candCore.length >= 2 && targetAliases.any { it == candCore })
                titleScore = when {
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
                            val targetClassicalStr = TrackSearchStrategy.canonicalizeClassicalTitleForCompare(targetCoreStr)
                            val candClassicalStr = TrackSearchStrategy.canonicalizeClassicalTitleForCompare(candCoreStr)
                            val targetClassicalCore = compactTrackText(targetClassicalStr)
                            val candClassicalCore = compactTrackText(candClassicalStr)
                            val classicalChanged = targetClassicalCore != targetCore || candClassicalCore != candCore
                            if (classicalChanged && targetClassicalCore.length >= 2 && candClassicalCore == targetClassicalCore) {
                                58
                            } else {
                                return CandidateEvaluation(REJECT_CANDIDATE_SCORE, CandidateRejectionReason.TITLE_MISMATCH, false, false)
                            }
                        }
                    }
                }
                score += titleScore
            } else if (candCore.isEmpty()) {
                return CandidateEvaluation(REJECT_CANDIDATE_SCORE, CandidateRejectionReason.BLANK_TITLE, false, false)
            }

            val titleCoreReliable = targetCore.isEmpty() || titleScore >= 52

            // 2. 歌手匹配（二搜模式下禁止缺歌手或未知歌手占位符蒙混过关）
            val targetSet = extractArtistTokenSets(targetArtists)
            val candSet = extractArtistTokenSets(candidateArtists)
            val candAll = (candSet.primary + candSet.aliases).distinct()
            val hasTargetArtist = targetSet.primary.isNotEmpty() || targetSet.aliases.isNotEmpty()
            val candEffectivePool = run {
                val candCompactWhole = compactTrackText(normalizeTrackText(candidateArtists))
                if (candCompactWhole in UNKNOWN_ARTIST_PLACEHOLDERS) emptyList()
                else candAll.filterNot { it in UNKNOWN_ARTIST_PLACEHOLDERS }
            }
            val candEffectivePrimary = if (candEffectivePool.isEmpty()) {
                emptyList()
            } else {
                candSet.primary.filterNot { it in UNKNOWN_ARTIST_PLACEHOLDERS }.ifEmpty { candEffectivePool }
            }
            val candArtistPool = if (strictSecondaryMatch) candEffectivePool else candAll
            if (strictSecondaryMatch && hasTargetArtist && candArtistPool.isEmpty()) {
                return CandidateEvaluation(REJECT_CANDIDATE_SCORE, CandidateRejectionReason.ARTIST_MISMATCH, false, false)
            }
            fun tokenMatches(t: String, pool: List<String>): Boolean = pool.any { c -> artistTokensMatch(t, c) }
            if (hasTargetArtist && candArtistPool.isNotEmpty()) {
                val primaryMatched = targetSet.primary.count { tokenMatches(it, candArtistPool) }
                val aliasMatched = targetSet.aliases.count { tokenMatches(it, candArtistPool) }
                if (primaryMatched == 0 && aliasMatched == 0) {
                    return CandidateEvaluation(REJECT_CANDIDATE_SCORE, CandidateRejectionReason.ARTIST_MISMATCH, false, false)
                }
                score += when {
                    targetSet.primary.isNotEmpty() && primaryMatched == targetSet.primary.size -> 40
                    targetSet.aliases.isNotEmpty() && aliasMatched == targetSet.aliases.size -> 40
                    else -> 30
                }
            }
            val artistReliable: Boolean
            val artistMatchTier: Int
            if (!hasTargetArtist) {
                artistReliable = true
                artistMatchTier = 0
            } else if (candEffectivePool.isEmpty()) {
                artistReliable = false
                artistMatchTier = 0
            } else {
                val effPrimaryMatched = targetSet.primary.count { tokenMatches(it, candEffectivePool) }
                val effAliasMatched = targetSet.aliases.count { tokenMatches(it, candEffectivePool) }
                val anyMatched = effPrimaryMatched > 0 || effAliasMatched > 0
                val allTargetMatched = (targetSet.primary.isNotEmpty() && effPrimaryMatched == targetSet.primary.size) ||
                    (targetSet.aliases.isNotEmpty() && effAliasMatched == targetSet.aliases.size)
                val targetAll = (targetSet.primary + targetSet.aliases).distinct()
                val hasExtraCandidateArtist = candEffectivePrimary.any { c -> targetAll.none { t -> artistTokensMatch(t, c) } }
                artistReliable = anyMatched
                artistMatchTier = when {
                    allTargetMatched && !hasExtraCandidateArtist -> 3
                    allTargetMatched -> 2
                    anyMatched -> 1
                    else -> 0
                }
            }

            // 3. 版本黑名单降权/过滤（原曲本身未带对应标识时惩罚；用户明确搜索 Live/伴奏等版本时降权缺失该标识的候选）
            var versionPenalty = false
            if (hasLiveMarker(candRawNorm) && !hasLiveMarker(targetRawNorm)) {
                score -= 45
                versionPenalty = true
            }
            if (hasLiveMarker(targetRawNorm) && !hasLiveMarker(candRawNorm)) {
                score -= 30
                versionPenalty = true
            }
            if (hasSevereVersionMismatch(candRawNorm, targetRawNorm)) {
                score -= 105
                versionPenalty = true
            }
            if (hasMissingRequestedSevereVersion(candRawNorm, targetRawNorm)) {
                score -= 30
                versionPenalty = true
            }
            if ((!allowVersionFallback || strictSecondaryMatch) && versionPenalty) {
                return CandidateEvaluation(REJECT_CANDIDATE_SCORE, CandidateRejectionReason.VERSION_MISMATCH, true, false)
            }

            // 4. 时长一致性校验（二搜模式下正常曲目偏差 >10s 直接拒绝；缺省时长要求更严格的标题核心/别名匹配）
            var durationPenalty = false
            var durationWithinTolerance = false
            var durationTrustTier = 0
            if (expectedDurationMs > SHORT_TRACK_DURATION_THRESHOLD_MS) {
                if (candidateDurationMs > 0L) {
                    val diffMs = abs(candidateDurationMs - expectedDurationMs)
                    if (strictSecondaryMatch && diffMs > TOLERATED_DURATION_DIFF_MS) {
                        return CandidateEvaluation(REJECT_CANDIDATE_SCORE, CandidateRejectionReason.DURATION_MISMATCH, false, false)
                    }
                    val ratio = diffMs.toDouble() / expectedDurationMs.toDouble()
                    durationTrustTier = when {
                        diffMs <= TRUSTED_DURATION_DIFF_MS && ratio <= 0.20 -> 3
                        diffMs <= TOLERATED_DURATION_DIFF_MS && ratio <= 0.20 -> 2
                        ratio <= 0.20 -> 1
                        else -> -1
                    }
                    score += when {
                        diffMs <= 3_000L -> {
                            durationWithinTolerance = true
                            25
                        }
                        diffMs <= TOLERATED_DURATION_DIFF_MS && ratio <= 0.20 -> {
                            durationWithinTolerance = true
                            18
                        }
                        ratio <= 0.20 -> 8
                        ratio <= 0.35 -> {
                            durationPenalty = true
                            -15
                        }
                        else -> {
                            durationPenalty = true
                            -85
                        }
                    }
                } else if (strictSecondaryMatch && targetCore.isNotEmpty() && titleScore < 52) {
                    return CandidateEvaluation(REJECT_CANDIDATE_SCORE, CandidateRejectionReason.TITLE_MISMATCH, false, false)
                }
            }

            val rejection = if (score < MIN_CANDIDATE_PASS_SCORE) {
                when {
                    versionPenalty -> CandidateRejectionReason.VERSION_MISMATCH
                    durationPenalty -> CandidateRejectionReason.DURATION_MISMATCH
                    else -> CandidateRejectionReason.LOW_SCORE
                }
            } else {
                null
            }
            return CandidateEvaluation(
                score = score,
                rejectionReason = rejection,
                hasVersionPenalty = versionPenalty,
                durationWithinTolerance = durationWithinTolerance,
                titleCoreReliable = titleCoreReliable,
                artistReliable = artistReliable,
                artistMatchTier = artistMatchTier,
                durationTrustTier = durationTrustTier
            )
        }

        internal fun hasExplicitTargetForKuwoCooledTail(
            songName: String,
            artists: String,
            expectedDurationMs: Long
        ): Boolean {
            if (expectedDurationMs < KUWO_PRIMARY_STRICT_DURATION_MIN_EXPECTED_MS) return false
            val targetRawNorm = normalizeTrackText(songName)
            val targetCore = compactTrackText(stripBracketSuffixes(targetRawNorm))
                .ifEmpty { compactTrackText(targetRawNorm) }
            if (targetCore.isEmpty()) return false
            if (artists.isBlank()) return false
            val artistCompactWhole = compactTrackText(normalizeTrackText(artists))
            if (artistCompactWhole.isEmpty() || artistCompactWhole in UNKNOWN_ARTIST_PLACEHOLDERS) return false
            val targetSet = extractArtistTokenSets(artists)
            return (targetSet.primary + targetSet.aliases).any { it.isNotEmpty() && it !in UNKNOWN_ARTIST_PLACEHOLDERS }
        }

        internal fun scoreCandidateMatch(
            targetTitle: String,
            targetArtists: String,
            expectedDurationMs: Long,
            candidateTitle: String,
            candidateArtists: String,
            candidateDurationMs: Long = 0L
        ): Int = evaluateCandidateMatch(
            targetTitle = targetTitle,
            targetArtists = targetArtists,
            expectedDurationMs = expectedDurationMs,
            candidateTitle = candidateTitle,
            candidateArtists = candidateArtists,
            candidateDurationMs = candidateDurationMs
        ).score

        // Keep the display/lookup metadata intact. A suffix alone is not enough to
        // infer a band name without both the full title and a close, known duration.
        private val bandStem = Regex("""^[\u3400-\u4dbf\u4e00-\u9fff]{2,}$""")
        private fun isBandCreditVariant(
            target: AutomaticRecordingVersion.Credits, expectedMs: Long, item: TrackCandidate
        ): Boolean {
            if (target.artists == item.artists || target.guests.isNotEmpty() ||
                expectedMs < KUWO_PRIMARY_STRICT_DURATION_MIN_EXPECTED_MS || item.durationMs <= 0 ||
                abs(item.durationMs - expectedMs) > TRUSTED_DURATION_DIFF_MS) return false
            val a = normalizeTrackText(target.artists)
            val b = normalizeTrackText(item.artists)
            val (short, long) = if (a.length < b.length) a to b else b to a
            if (long != short + "乐队" || !bandStem.matches(short) ||
                short.endsWith("乐队") || short in UNKNOWN_ARTIST_PLACEHOLDERS) return false
            val name = normalizeTrackText(target.title)
            return compactTrackText(name).isNotEmpty() && name == normalizeTrackText(item.title)
        }

        // Ordinary search may return related songs. Only silent substitutions must pass this gate.
        private fun evaluateRecordingCandidate(
            target: AutomaticRecordingVersion.Credits,
            expectedMs: Long,
            item: TrackCandidate,
            allowVersionFallback: Boolean,
            strictSecondaryMatch: Boolean
        ): CandidateEvaluation {
            val candidate = AutomaticRecordingVersion.credits(item.title, item.artists)
            // Stage-name aliases may identify the lead, but cannot stand in for a guest.
            fun accountsForGuests(row: AutomaticRecordingVersion.Credits, required: List<String>): Boolean {
                val lead = compactTrackText(normalizeTrackText(row.lead))
                if (lead.isEmpty() || lead in UNKNOWN_ARTIST_PLACEHOLDERS || compactTrackText(row.title).isEmpty()) return false
                if (required.isEmpty()) return true
                val primary = extractArtistTokenSets(row.artists).primary
                return required.flatMap(::splitArtistTokens).all { t -> primary.any { artistTokensMatch(t, it) } }
            }
            if ((target.guests.isNotEmpty() || candidate.guests.isNotEmpty()) &&
                (!accountsForGuests(target, candidate.guests) || !accountsForGuests(candidate, target.guests))) {
                return CandidateEvaluation(REJECT_CANDIDATE_SCORE, CandidateRejectionReason.ARTIST_MISMATCH, false, false)
            }
            val bandVariant = isBandCreditVariant(target, expectedMs, item)
            val result = evaluateCandidateMatch(
                target.title, target.artists, expectedMs, candidate.title,
                if (bandVariant) target.artists else candidate.artists, item.durationMs,
                allowVersionFallback, strictSecondaryMatch
            )
            return if (bandVariant) result.copy(bandVariant = true) else result
        }

        private fun recordingRejection(
            targetTitle: String,
            targetTags: Set<String>,
            expectedMs: Long,
            candidate: TrackCandidate,
            eval: CandidateEvaluation
        ): CandidateRejectionReason? {
            if (expectedMs == 0L && candidate.durationMs in 1..SHORT_TRACK_DURATION_THRESHOLD_MS && "clip" !in targetTags) {
                return CandidateRejectionReason.DURATION_MISMATCH
            }
            if (!eval.titleCoreReliable && !(eval.durationWithinTolerance && eval.artistMatchTier == 3 &&
                    TrackSearchStrategy.sameMovementTitle(targetTitle, candidate.title))) {
                return CandidateRejectionReason.TITLE_MISMATCH
            }
            if (!eval.artistReliable || eval.artistMatchTier in 1..2) return CandidateRejectionReason.ARTIST_MISMATCH
            if (AutomaticRecordingVersion.tags(candidate.title) != targetTags) return CandidateRejectionReason.VERSION_MISMATCH
            if (eval.hasVersionPenalty) {
                val cand = normalizeTrackText(candidate.title)
                val target = normalizeTrackText(targetTitle)
                if ("live" !in targetTags || hasSevereVersionMismatch(cand, target) || hasMissingRequestedSevereVersion(cand, target)) {
                    return CandidateRejectionReason.VERSION_MISMATCH
                }
            }
            return null
        }

        internal fun <T> rankCandidatesWithDiagnostics(
            items: List<T>,
            targetTitle: String,
            targetArtists: String,
            expectedDurationMs: Long,
            allowVersionFallback: Boolean = true,
            strictSecondaryMatch: Boolean = false,
            targetAlbum: String = "",
            playbackSource: TargetPlatform? = null,
            requireSameRecording: Boolean = false,
            extractor: (T) -> TrackCandidate
        ): RankedCandidatesResult<T> {
            data class RankedEntry<E>(
                val candidate: ScoredCandidate<E>,
                val bandVariant: Boolean,
                val durationDiffMs: Long,
                val hasVersionPenalty: Boolean,
                val coreAndArtistReliable: Boolean,
                val durationTrustTier: Int,
                val artistMatchTier: Int,
                val albumMatched: Boolean
            )
            val rejectionCounts = LinkedHashMap<CandidateRejectionReason, Int>()
            // Only Kuwo and Migu have a cross-platform ID store. Other automatic lookups
            // still need the same recording checks, independent of that store.
            val targetTags = if (playbackSource != null || requireSameRecording) {
                AutomaticRecordingVersion.tags(targetTitle)
            } else null
            val credits = targetTags?.let { AutomaticRecordingVersion.credits(targetTitle, targetArtists) }
            val ranked = items.mapIndexedNotNull { idx, item ->
                val info = extractor(item)
                val eval = if (credits != null) {
                    evaluateRecordingCandidate(credits, expectedDurationMs, info, allowVersionFallback, strictSecondaryMatch)
                } else evaluateCandidateMatch(
                    targetTitle = targetTitle,
                    targetArtists = targetArtists,
                    expectedDurationMs = expectedDurationMs,
                    candidateTitle = info.title,
                    candidateArtists = info.artists,
                    candidateDurationMs = info.durationMs,
                    allowVersionFallback = allowVersionFallback,
                    strictSecondaryMatch = strictSecondaryMatch
                )
                if (eval.score >= MIN_CANDIDATE_PASS_SCORE) {
                    if (targetTags != null) {
                        val reason = if ((playbackSource == TargetPlatform.KUWO || requireSameRecording) &&
                            isRecordingDurationMismatch(expectedDurationMs, info.durationMs)
                        ) {
                            CandidateRejectionReason.DURATION_MISMATCH
                        } else recordingRejection(targetTitle, targetTags, expectedDurationMs, info, eval)
                        if (reason != null) {
                            rejectionCounts[reason] = (rejectionCounts[reason] ?: 0) + 1
                            return@mapIndexedNotNull null
                        }
                    }
                    val durationDiffMs = if (expectedDurationMs > SHORT_TRACK_DURATION_THRESHOLD_MS && info.durationMs > 0L) {
                        abs(info.durationMs - expectedDurationMs)
                    } else {
                        Long.MAX_VALUE
                    }
                    RankedEntry(
                        ScoredCandidate(item, eval.score, idx),
                        eval.bandVariant,
                        durationDiffMs,
                        eval.hasVersionPenalty,
                        eval.titleCoreReliable && eval.artistReliable,
                        eval.durationTrustTier,
                        eval.artistMatchTier,
                        albumsMatch(targetAlbum, info.album)
                    )
                } else {
                    val reason = eval.rejectionReason ?: CandidateRejectionReason.LOW_SCORE
                    rejectionCounts[reason] = (rejectionCounts[reason] ?: 0) + 1
                    null
                }
            }.sortedWith(
                compareBy<RankedEntry<T>> { it.bandVariant }
                    .thenBy { it.hasVersionPenalty }
                    .thenByDescending { it.coreAndArtistReliable }
                    .thenByDescending { it.durationTrustTier }
                    .thenByDescending { it.artistMatchTier }
                    .thenByDescending { it.albumMatched }
                    .thenByDescending { it.candidate.score }
                    .thenBy { it.durationDiffMs }
                    .thenBy { it.candidate.index }
            ).map { it.candidate }
            return RankedCandidatesResult(ranked, rejectionCounts)
        }

        internal fun <T> rankCandidates(
            items: List<T>,
            targetTitle: String,
            targetArtists: String,
            expectedDurationMs: Long,
            targetAlbum: String = "",
            extractor: (T) -> TrackCandidate
        ): List<ScoredCandidate<T>> = rankCandidatesWithDiagnostics(
            items, targetTitle, targetArtists, expectedDurationMs, allowVersionFallback = true, targetAlbum = targetAlbum, extractor = extractor
        ).ranked
    }

    internal data class TrackCandidate(
        val title: String,
        val artists: String,
        val durationMs: Long = 0L,
        val album: String = ""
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

    private data class PrefetchHandoffEntry(
        val result: UnblockResult,
        val createdAtMs: Long,
        val createdMonoNs: Long
    )

    private data class ForegroundInFlightEntry(
        val token: Long,
        val key: String,
        val epoch: Long,
        val startedAtMs: Long,
        val startedMonoNs: Long
    )

    private val prefetchHandoffLock = Any()
    private val prefetchHandoffEpoch = AtomicLong(0L)
    private val prefetchHandoffHits = AtomicLong(0L)
    private val exhaustedPyncmdHandoffPublishes = AtomicLong(0L)
    private val exhaustedPyncmdHandoffHits = AtomicLong(0L)
    private val foregroundInFlightSeq = AtomicLong(0L)
    private val prefetchForegroundYields = AtomicLong(0L)
    private val speculativePrefetchHandoff = LinkedHashMap<String, PrefetchHandoffEntry>(
        PREFETCH_HANDOFF_MAX_ENTRIES + 4,
        0.75f,
        true
    )
    private val exhaustedPyncmdPrefetchHandoff = LinkedHashMap<String, PrefetchHandoffEntry>(
        EXHAUSTED_PYNCMD_HANDOFF_MAX_ENTRIES + 4,
        0.75f,
        true
    )
    private val foregroundInFlight = LinkedHashMap<Long, ForegroundInFlightEntry>(
        FOREGROUND_IN_FLIGHT_MAX_ENTRIES + 4,
        0.75f,
        false
    )

    private fun isExhaustedPyncmdHandoffAlive(entry: PrefetchHandoffEntry, nowMs: Long, nowMonoNs: Long): Boolean {
        val wallAgeMs = nowMs - entry.createdAtMs
        if (wallAgeMs < 0L || wallAgeMs >= EXHAUSTED_PYNCMD_HANDOFF_TTL_MS) return false
        val monoAgeNs = nowMonoNs - entry.createdMonoNs
        if (monoAgeNs < 0L || monoAgeNs >= TimeUnit.MILLISECONDS.toNanos(EXHAUSTED_PYNCMD_HANDOFF_TTL_MS)) return false
        return true
    }

    private fun isPrefetchHandoffAlive(entry: PrefetchHandoffEntry, nowMs: Long, nowMonoNs: Long): Boolean {
        val wallAgeMs = nowMs - entry.createdAtMs
        if (wallAgeMs < 0L || wallAgeMs >= PREFETCH_HANDOFF_TTL_MS) return false
        val monoAgeNs = nowMonoNs - entry.createdMonoNs
        if (monoAgeNs < 0L || monoAgeNs >= TimeUnit.MILLISECONDS.toNanos(PREFETCH_HANDOFF_TTL_MS)) return false
        return true
    }

    private fun isForegroundInFlightAlive(entry: ForegroundInFlightEntry, nowMs: Long, nowMonoNs: Long): Boolean {
        val wallAgeMs = nowMs - entry.startedAtMs
        if (wallAgeMs < 0L || wallAgeMs >= FOREGROUND_IN_FLIGHT_TTL_MS) return false
        val monoAgeNs = nowMonoNs - entry.startedMonoNs
        if (monoAgeNs < 0L || monoAgeNs >= TimeUnit.MILLISECONDS.toNanos(FOREGROUND_IN_FLIGHT_TTL_MS)) return false
        return true
    }

    internal fun currentPrefetchHandoffEpoch(): Long = prefetchHandoffEpoch.get()

    internal fun getPrefetchHandoffHitCount(): Long = prefetchHandoffHits.get()

    internal fun getExhaustedPyncmdHandoffPublishCount(): Long = exhaustedPyncmdHandoffPublishes.get()

    internal fun getExhaustedPyncmdHandoffHitCount(): Long = exhaustedPyncmdHandoffHits.get()

    internal fun getPrefetchForegroundYieldCount(): Long = prefetchForegroundYields.get()

    internal fun activeForegroundInFlightCount(): Int =
        synchronized(prefetchHandoffLock) { foregroundInFlight.size }

    internal fun invalidateSpeculativePrefetchHandoff() {
        synchronized(prefetchHandoffLock) {
            prefetchHandoffEpoch.incrementAndGet()
            speculativePrefetchHandoff.clear()
            exhaustedPyncmdPrefetchHandoff.clear()
            foregroundInFlight.clear()
        }
    }

    internal fun invalidateExhaustedPyncmdHandoffForSong(songId: String) {
        val cleanId = songId.trim()
        if (cleanId.isEmpty()) return
        val prefix = "netease|$cleanId|"
        synchronized(prefetchHandoffLock) {
            val it = exhaustedPyncmdPrefetchHandoff.entries.iterator()
            while (it.hasNext()) {
                if (it.next().key.startsWith(prefix)) {
                    it.remove()
                }
            }
            prefetchHandoffEpoch.incrementAndGet()
        }
    }

    private fun registerForegroundInFlight(key: String): Long {
        synchronized(prefetchHandoffLock) {
            // Sample both clocks under the same lock as the maps. A waiter with
            // an older timestamp would otherwise expire a newer entry as clock rollback.
            val nowMs = clockMs()
            val nowMonoNs = System.nanoTime()
            val token = foregroundInFlightSeq.incrementAndGet()
            val epoch = prefetchHandoffEpoch.get()
            val it = foregroundInFlight.entries.iterator()
            while (it.hasNext()) {
                val entry = it.next().value
                if (!isForegroundInFlightAlive(entry, nowMs, nowMonoNs) || entry.epoch != epoch) {
                    it.remove()
                }
            }
            while (foregroundInFlight.size >= FOREGROUND_IN_FLIGHT_MAX_ENTRIES) {
                val eldestToken = foregroundInFlight.keys.firstOrNull() ?: break
                foregroundInFlight.remove(eldestToken)
            }
            foregroundInFlight[token] = ForegroundInFlightEntry(
                token = token,
                key = key,
                epoch = epoch,
                startedAtMs = nowMs,
                startedMonoNs = nowMonoNs
            )
            return token
        }
    }

    private fun unregisterForegroundInFlight(token: Long) {
        if (token == 0L) return
        synchronized(prefetchHandoffLock) {
            foregroundInFlight.remove(token)
        }
    }

    private fun isForegroundInFlightActiveForPrefetch(key: String, expectedEpoch: Long): Boolean {
        synchronized(prefetchHandoffLock) {
            if (prefetchHandoffEpoch.get() != expectedEpoch) return false
            val nowMs = clockMs()
            val nowMonoNs = System.nanoTime()
            val it = foregroundInFlight.entries.iterator()
            while (it.hasNext()) {
                val entry = it.next().value
                if (!isForegroundInFlightAlive(entry, nowMs, nowMonoNs)) {
                    it.remove()
                    continue
                }
                if (entry.epoch == expectedEpoch && entry.key == key) {
                    return true
                }
            }
            return false
        }
    }

    private fun recordSpeculativePrefetchHandoffIfEpochMatches(
        expectedEpoch: Long,
        originalSource: String?,
        songId: String,
        songName: String,
        artists: String,
        expectedDurationMs: Long,
        result: UnblockResult,
        isCancelled: (() -> Boolean)?
    ): Boolean {
        if (!result.verified || result.fromCache || !result.url.startsWith("http")) return false
        val key = buildPrefetchHandoffKey(
            originalSource = originalSource,
            songId = songId,
            songName = songName,
            artists = artists,
            expectedDurationMs = expectedDurationMs,
            platform = result.platform
        ) ?: return false
        synchronized(prefetchHandoffLock) {
            if (prefetchHandoffEpoch.get() != expectedEpoch || isCancelled?.invoke() == true) return false
            val nowMs = clockMs()
            val nowMonoNs = System.nanoTime()
            val it = speculativePrefetchHandoff.entries.iterator()
            while (it.hasNext()) {
                if (!isPrefetchHandoffAlive(it.next().value, nowMs, nowMonoNs)) it.remove()
            }
            while (speculativePrefetchHandoff.size >= PREFETCH_HANDOFF_MAX_ENTRIES) {
                val eldestKey = speculativePrefetchHandoff.keys.firstOrNull() ?: break
                speculativePrefetchHandoff.remove(eldestKey)
            }
            speculativePrefetchHandoff[key] = PrefetchHandoffEntry(
                result = result.copy(verified = true, fromCache = false),
                createdAtMs = nowMs,
                createdMonoNs = nowMonoNs
            )
            return true
        }
    }

    private fun recordExhaustedPyncmdPrefetchIfEpochMatches(
        expectedEpoch: Long,
        originalSource: String?,
        songId: String,
        songName: String,
        artists: String,
        expectedDurationMs: Long,
        enabledCandidates: List<String>,
        result: UnblockResult,
        isCancelled: (() -> Boolean)?
    ): Boolean {
        if (!result.verified || result.fromCache || !result.url.startsWith("http")) return false
        if (SourceHealthTracker.normalizeSourceKey(result.platform) != "pyncmd") return false
        if ("pyncmd" !in enabledCandidates) return false
        val key = buildExhaustedPyncmdHandoffKey(
            originalSource = originalSource,
            songId = songId,
            songName = songName,
            artists = artists,
            expectedDurationMs = expectedDurationMs,
            platform = result.platform
        ) ?: return false
        synchronized(prefetchHandoffLock) {
            if (prefetchHandoffEpoch.get() != expectedEpoch || isCancelled?.invoke() == true) return false
            val nowMs = clockMs()
            val nowMonoNs = System.nanoTime()
            val it = exhaustedPyncmdPrefetchHandoff.entries.iterator()
            while (it.hasNext()) {
                if (!isExhaustedPyncmdHandoffAlive(it.next().value, nowMs, nowMonoNs)) it.remove()
            }
            while (exhaustedPyncmdPrefetchHandoff.size >= EXHAUSTED_PYNCMD_HANDOFF_MAX_ENTRIES) {
                val eldestKey = exhaustedPyncmdPrefetchHandoff.keys.firstOrNull() ?: break
                exhaustedPyncmdPrefetchHandoff.remove(eldestKey)
            }
            exhaustedPyncmdPrefetchHandoff[key] = PrefetchHandoffEntry(
                result = result.copy(verified = true, fromCache = false),
                createdAtMs = nowMs,
                createdMonoNs = nowMonoNs
            )
            exhaustedPyncmdHandoffPublishes.incrementAndGet()
            return true
        }
    }

    private fun invalidateSpeculativePrefetchHandoffForRequest(
        originalSource: String?,
        songId: String,
        songName: String,
        artists: String,
        expectedDurationMs: Long,
        candidates: List<String>,
        rejectedUrl: String?
    ) {
        if (rejectedUrl.isNullOrBlank() && candidates.none { it in PREFETCH_HANDOFF_PLATFORMS || it == "pyncmd" }) return
        synchronized(prefetchHandoffLock) {
            if (!rejectedUrl.isNullOrBlank()) {
                val it = speculativePrefetchHandoff.entries.iterator()
                while (it.hasNext()) {
                    if (it.next().value.result.url == rejectedUrl) it.remove()
                }
                val pyIt = exhaustedPyncmdPrefetchHandoff.entries.iterator()
                while (pyIt.hasNext()) {
                    if (pyIt.next().value.result.url == rejectedUrl) pyIt.remove()
                }
            }
            val candidateKeys = HashSet<String>()
            for (src in candidates) {
                buildPrefetchHandoffKey(
                    originalSource = originalSource,
                    songId = songId,
                    songName = songName,
                    artists = artists,
                    expectedDurationMs = expectedDurationMs,
                    platform = src
                )?.let {
                    speculativePrefetchHandoff.remove(it)
                    candidateKeys.add(it)
                }
                if (src == "pyncmd") {
                    buildExhaustedPyncmdHandoffKey(
                        originalSource = originalSource,
                        songId = songId,
                        songName = songName,
                        artists = artists,
                        expectedDurationMs = expectedDurationMs,
                        platform = src
                    )?.let {
                        exhaustedPyncmdPrefetchHandoff.remove(it)
                    }
                }
            }
            if (candidateKeys.isNotEmpty()) {
                val inFlightIt = foregroundInFlight.entries.iterator()
                while (inFlightIt.hasNext()) {
                    if (inFlightIt.next().value.key in candidateKeys) {
                        inFlightIt.remove()
                    }
                }
            }
            prefetchHandoffEpoch.incrementAndGet()
        }
    }

    fun consumeExhaustedPyncmdPrefetchHandoff(
        originalSource: String?,
        songId: String,
        songName: String,
        artists: String,
        expectedDurationMs: Long,
        platform: String = "pyncmd",
        isCancelled: (() -> Boolean)? = null
    ): UnblockResult? {
        if (isCancelled?.invoke() == true) return null
        val key = buildExhaustedPyncmdHandoffKey(
            originalSource = originalSource,
            songId = songId,
            songName = songName,
            artists = artists,
            expectedDurationMs = expectedDurationMs,
            platform = platform
        ) ?: return null
        synchronized(prefetchHandoffLock) {
            val entry = exhaustedPyncmdPrefetchHandoff.remove(key) ?: return null
            if (isCancelled?.invoke() == true) return null
            if (!isExhaustedPyncmdHandoffAlive(entry, clockMs(), System.nanoTime())) return null
            exhaustedPyncmdHandoffHits.incrementAndGet()
            return entry.result.copy(fromCache = true, verified = true)
        }
    }

    private fun consumeSpeculativePrefetchHandoff(
        originalSource: String?,
        songId: String,
        songName: String,
        artists: String,
        expectedDurationMs: Long,
        platform: String
    ): UnblockResult? {
        val key = buildPrefetchHandoffKey(
            originalSource = originalSource,
            songId = songId,
            songName = songName,
            artists = artists,
            expectedDurationMs = expectedDurationMs,
            platform = platform
        ) ?: return null
        synchronized(prefetchHandoffLock) {
            val entry = speculativePrefetchHandoff.remove(key) ?: return null
            if (!isPrefetchHandoffAlive(entry, clockMs(), System.nanoTime())) return null
            prefetchHandoffHits.incrementAndGet()
            return entry.result.copy(fromCache = true, verified = true)
        }
    }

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

    internal fun checkStrictAudioUrlWithBridgeCache(
        url: String, expectedDurationMs: Long, bitrateBps: Int
    ): Boolean {
        if (SafeHttpGuard.validateStrictProbeUrlSyntax(url) == null) return false
        val key = ProbeKey(url, expectedDurationMs, bitrateBps)
        synchronized(recentStrictProbes) { recentStrictProbes.remove(key) }
        val ok = checkAudioUrlReachable(url, expectedDurationMs, bitrateBps, strictProbeEndpoint = true)
        if (ok && !Thread.currentThread().isInterrupted && !isCurrentWorkerCancelled()) {
            synchronized(recentStrictProbes) {
                val now = clockMs()
                recentStrictProbes.entries.removeAll { now - it.value !in 0L until 3_000L }
                if (recentStrictProbes.size >= 8) recentStrictProbes.remove(recentStrictProbes.keys.first())
                recentStrictProbes[key] = now
            }
        }
        return ok
    }

    private fun rebindRecentStrictProbeBitrate(
        url: String,
        expectedDurationMs: Long,
        fromBitrate: Int,
        toBitrate: Int
    ) {
        if (fromBitrate == toBitrate) return
        val oldKey = ProbeKey(url, expectedDurationMs, fromBitrate)
        val newKey = ProbeKey(url, expectedDurationMs, toBitrate)
        synchronized(recentStrictProbes) {
            val ts = recentStrictProbes.remove(oldKey)
            if (ts != null) {
                recentStrictProbes[newKey] = ts
            }
        }
    }

    private data class KuwoDemotionEntry(
        val rids: Set<String>,
        val expiresAtMs: Long
    )

    private val kuwoDemotionLock = Any()
    private val kuwoDemotionGeneration = AtomicLong(0L)
    private val kuwoHardRejectExtensionTotal = AtomicLong(0L)
    private val kuwoCooledTailSearchExpandTotal = AtomicLong(0L)
    private val kuwoCooledTailProbeTotal = AtomicLong(0L)
    private val kuwoCooledTailWinTotal = AtomicLong(0L)

    fun getKuwoHardRejectExtensionCount(): Long = kuwoHardRejectExtensionTotal.get()
    fun getKuwoCooledTailSearchExpandCount(): Long = kuwoCooledTailSearchExpandTotal.get()
    fun getKuwoCooledTailProbeCount(): Long = kuwoCooledTailProbeTotal.get()
    fun getKuwoCooledTailWinCount(): Long = kuwoCooledTailWinTotal.get()
    private val kuwoHardRejectedRids = object : LinkedHashMap<String, KuwoDemotionEntry>(
        MAX_KUWO_DEMOTION_TRACKS,
        0.75f,
        true
    ) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, KuwoDemotionEntry>?): Boolean =
            size > MAX_KUWO_DEMOTION_TRACKS
    }

    internal fun clearKuwoRetryDemotions() {
        synchronized(kuwoDemotionLock) {
            kuwoDemotionGeneration.incrementAndGet()
            kuwoHardRejectedRids.clear()
        }
    }

    private fun getActiveKuwoDemotedRids(identity: TrackIdentity?): Set<String> {
        if (identity == null) return emptySet()
        synchronized(kuwoDemotionLock) {
            val entry = kuwoHardRejectedRids[identity.storageKey] ?: return emptySet()
            if (clockMs() >= entry.expiresAtMs) {
                kuwoHardRejectedRids.remove(identity.storageKey)
                return emptySet()
            }
            return entry.rids
        }
    }

    private fun clearKuwoDemotionForTrack(identity: TrackIdentity?) {
        if (identity == null) return
        synchronized(kuwoDemotionLock) {
            kuwoHardRejectedRids.remove(identity.storageKey)
        }
    }

    private fun recordKuwoHardRejectedRids(
        identity: TrackIdentity?,
        rids: Set<String>,
        expectedDemotionGen: Long,
        expectedClearGen: Long
    ) {
        if (identity == null || rids.isEmpty()) return
        if (expectedClearGen != crossPlatformClearGeneration()) return
        val now = clockMs()
        synchronized(kuwoDemotionLock) {
            if (expectedDemotionGen != kuwoDemotionGeneration.get()) return
            if (expectedClearGen != crossPlatformClearGeneration()) return
            val existing = kuwoHardRejectedRids[identity.storageKey]
                ?.takeIf { now < it.expiresAtMs }
                ?.rids
                .orEmpty()
            val merged = LinkedHashSet<String>(MAX_KUWO_DEMOTION_RIDS_PER_TRACK)
            merged.addAll(existing)
            for (rid in rids) {
                if (merged.size >= MAX_KUWO_DEMOTION_RIDS_PER_TRACK) break
                if (rid.isNotBlank()) merged.add(rid)
            }
            if (merged.isNotEmpty()) {
                kuwoHardRejectedRids[identity.storageKey] = KuwoDemotionEntry(
                    rids = merged.toSet(),
                    expiresAtMs = now + KUWO_HARD_REJECT_DEMOTION_TTL_MS
                )
            }
        }
    }

    private val kugouPrefetchYieldLock = Any()
    private val kugouEndpointRejectTracks = LinkedHashMap<String, Long>()
    private var kugouPrefetchYieldUntilMs: Long = 0L
    private val kugouPrefetchYieldSkips = AtomicLong(0L)

    internal fun getKugouPrefetchYieldSkipCount(): Long = kugouPrefetchYieldSkips.get()

    internal fun isKugouPrefetchYieldActive(nowMs: Long = clockMs()): Boolean {
        synchronized(kugouPrefetchYieldLock) {
            if (kugouPrefetchYieldUntilMs <= 0L) return false
            if (nowMs >= kugouPrefetchYieldUntilMs) {
                kugouPrefetchYieldUntilMs = 0L
                kugouEndpointRejectTracks.clear()
                return false
            }
            return true
        }
    }

    private fun resetKugouPrefetchYieldState() {
        synchronized(kugouPrefetchYieldLock) {
            kugouEndpointRejectTracks.clear()
            kugouPrefetchYieldUntilMs = 0L
        }
    }

    private fun recordKugouEndpointBusinessRejectionForPrefetchYield(
        trackKey: String?,
        speculativeEpoch: Long?
    ) {
        val cleanKey = trackKey?.trim()?.take(160).orEmpty()
        if (cleanKey.isEmpty()) return
        if (isCurrentWorkerCancelled() || activeWorkerContext.get()?.isExternallyCancelled?.invoke() == true) return
        if (speculativeEpoch != null && speculativeEpoch != currentPrefetchHandoffEpoch()) return
        val now = clockMs()
        synchronized(kugouPrefetchYieldLock) {
            val it = kugouEndpointRejectTracks.entries.iterator()
            while (it.hasNext()) {
                if (now - it.next().value >= KUGOU_PREFETCH_YIELD_WINDOW_MS) {
                    it.remove()
                }
            }
            kugouEndpointRejectTracks.remove(cleanKey)
            while (kugouEndpointRejectTracks.size >= MAX_KUGOU_PREFETCH_YIELD_TRACKS) {
                val eldest = kugouEndpointRejectTracks.keys.firstOrNull() ?: break
                kugouEndpointRejectTracks.remove(eldest)
            }
            kugouEndpointRejectTracks[cleanKey] = now
            if (kugouEndpointRejectTracks.size >= KUGOU_PREFETCH_YIELD_MIN_DISTINCT_TRACKS) {
                kugouPrefetchYieldUntilMs = maxOf(kugouPrefetchYieldUntilMs, now + KUGOU_PREFETCH_YIELD_DURATION_MS)
            }
        }
    }

    private val verifiedEpoch = AtomicLong()

    internal fun onPlaybackRouteChanged() {
        invalidateRouteUrls()
        client.connectionPool.evictAll()
    }

    @Synchronized
    private fun invalidateRouteUrls() {
        verifiedEpoch.incrementAndGet()
        verifiedUrlCache.clear()
        invalidateSpeculativePrefetchHandoff()
    }

    internal fun clearVerifiedCache() {
        invalidateRouteUrls()
        resetKugouPrefetchYieldState()
        synchronized(recentStrictProbes) { recentStrictProbes.clear() }
        clearKuwoRetryDemotions()
    }

    private fun getCachedVerifiedResult(cacheKey: String): UnblockResult? {
        val entry = verifiedUrlCache[cacheKey] ?: return null
        if (clockMs() >= entry.expiresAtMs) {
            verifiedUrlCache.remove(cacheKey, entry)
            return null
        }
        return entry.result.copy(fromCache = true)
    }

    @Synchronized
    private fun putCachedVerifiedResult(cacheKey: String, result: UnblockResult, epoch: Long) {
        if (!result.verified || epoch != verifiedEpoch.get()) return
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
        originalSource: String? = null,
        allowHardRejectExtension: Boolean = false,
        yieldCooledSharedGd: Boolean = false,
        speculativePrefetchHandoffEpoch: Long? = null,
        allowPrefetchHandoff: Boolean = false,
        allowKugouStdHashDowngrade: Boolean = false,
        onRequestDiagnostics: ((RequestDiagnostics) -> Unit)? = null
    ): UnblockResult? {
        val keyword = "$songName $artists".trim()
        if (keyword.isBlank() && songId.isBlank()) return null
        if (isCancelled?.invoke() == true) return null

        val requestEpoch = verifiedEpoch.get()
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
        val normalizedOriginForDowngrade = TrackIdentity.normalizeOriginalSource(originalSource, songId)
        val isExternalOriginForDowngrade = decodeExternalTrackId(songId) != null ||
            (normalizedOriginForDowngrade != null && normalizedOriginForDowngrade != "netease")
        val effectiveAllowKugouStdHashDowngrade =
            allowKugouStdHashDowngrade &&
                !forceRefresh &&
                speculativePrefetchHandoffEpoch == null &&
                !isExternalOriginForDowngrade
        val baseCacheKey = buildVerifiedCacheKey(
            originalSource = originalSource,
            songId = songId,
            songName = songName,
            artists = artists,
            expectedDurationMs = expectedDurationMs,
            candidates = allCandidates,
            allowKugouStdHashDowngrade = false
        )
        val cacheKey = buildVerifiedCacheKey(
            originalSource = originalSource,
            songId = songId,
            songName = songName,
            artists = artists,
            expectedDurationMs = expectedDurationMs,
            candidates = allCandidates,
            allowKugouStdHashDowngrade = effectiveAllowKugouStdHashDowngrade
        )

        val requestOutcomes = ConcurrentHashMap<String, SourceAttemptRecord>()
        var winnerSourceForDiag: String? = null
        var fromCacheForDiag = false

        if (!rejectedUrl.isNullOrBlank()) {
            crossPlatformIdStore?.discardPendingByUrl(rejectedUrl)
        }
        if (forceRefresh || !rejectedUrl.isNullOrBlank()) {
            verifiedUrlCache.remove(baseCacheKey)
            if (cacheKey != baseCacheKey) {
                verifiedUrlCache.remove(cacheKey)
            } else if ("kugou" in allCandidates) {
                verifiedUrlCache.remove(
                    buildVerifiedCacheKey(
                        originalSource = originalSource,
                        songId = songId,
                        songName = songName,
                        artists = artists,
                        expectedDurationMs = expectedDurationMs,
                        candidates = allCandidates,
                        allowKugouStdHashDowngrade = true
                    )
                )
            }
            invalidateSpeculativePrefetchHandoffForRequest(
                originalSource = originalSource,
                songId = songId,
                songName = songName,
                artists = artists,
                expectedDurationMs = expectedDurationMs,
                candidates = allCandidates,
                rejectedUrl = rejectedUrl
            )
        } else {
            if (!skipProbe) {
                getCachedVerifiedResult(cacheKey)?.let { cached ->
                    winnerSourceForDiag = cached.platform
                    fromCacheForDiag = true
                    recordRequestDiagnostics(songId, winnerSourceForDiag, true, emptyMap(), onRequestDiagnostics)
                    safeLogD("Unblock cache hit [$songId] via ${cached.platform}")
                    return cached
                }
            }
            if (allowPrefetchHandoff && allCandidates.size == 1 && allCandidates[0] in PREFETCH_HANDOFF_PLATFORMS) {
                consumeSpeculativePrefetchHandoff(
                    originalSource = originalSource,
                    songId = songId,
                    songName = songName,
                    artists = artists,
                    expectedDurationMs = expectedDurationMs,
                    platform = allCandidates[0]
                )?.let { hit ->
                    recordAttemptIfAbsent(requestOutcomes, allCandidates[0], SourceOutcomeCategory.OK, false, 0L)
                    winnerSourceForDiag = hit.platform
                    fromCacheForDiag = true
                    recordRequestDiagnostics(songId, winnerSourceForDiag, true, requestOutcomes, onRequestDiagnostics)
                    safeLogD("Unblock prefetch handoff hit [$songId] via ${hit.platform}")
                    return hit
                }
            }
        }

        if (allCandidates.isEmpty()) return null

        val effectiveHandoffEpoch =
            if (!skipProbe && !forceRefresh && rejectedUrl.isNullOrBlank() && !allowPrefetchHandoff) speculativePrefetchHandoffEpoch else null
        val foregroundInFlightKey = if (
            allowPrefetchHandoff &&
            speculativePrefetchHandoffEpoch == null &&
            !forceRefresh &&
            rejectedUrl.isNullOrBlank() &&
            allCandidates.size == 1 &&
            allCandidates[0] in PREFETCH_HANDOFF_PLATFORMS
        ) {
            buildPrefetchHandoffKey(
                originalSource = originalSource,
                songId = songId,
                songName = songName,
                artists = artists,
                expectedDurationMs = expectedDurationMs,
                platform = allCandidates[0]
            )
        } else {
            null
        }
        val speculativeYieldCheck: ((String) -> Boolean)? = effectiveHandoffEpoch?.let { expectedEpoch ->
            { src: String ->
                if (src !in PREFETCH_HANDOFF_PLATFORMS) {
                    false
                } else {
                    val key = buildPrefetchHandoffKey(
                        originalSource = originalSource,
                        songId = songId,
                        songName = songName,
                        artists = artists,
                        expectedDurationMs = expectedDurationMs,
                        platform = src
                    )
                    key != null && isForegroundInFlightActiveForPrefetch(key, expectedEpoch)
                }
            }
        }
        val (healthySources, cooledSources) = healthTracker.partitionSources(allCandidates)
        val isSpeculativePrefetchCall = effectiveHandoffEpoch != null || speculativePrefetchHandoffEpoch != null
        val isSingleSharedGdAutoMode = yieldCooledSharedGd &&
            allCandidates.isNotEmpty() &&
            allCandidates.all { SourceHealthTracker.isSharedGdSource(it) }
        // 对所有自动多源、共享GD自动模式和预取统一启用共享GD单试探门控；仅保留显式单源手动模式（size==1 且未开启 yield 且非预取）的兼容语义
        val enforceSharedGdProbeGate = yieldCooledSharedGd || allCandidates.size > 1 || isSpeculativePrefetchCall
        val allowSharedGdProbe = !isSpeculativePrefetchCall
        val deadlineMs = clockMs() + (testRaceTimeoutMs ?: TOTAL_UNBLOCK_TIMEOUT_MS)

        if (isCancelled?.invoke() == true) return null
        val fgInFlightToken = foregroundInFlightKey?.let { registerForegroundInFlight(it) } ?: 0L
        try {
            if (healthySources.isNotEmpty()) {
                for (cSrc in cooledSources) {
                    recordAttemptIfAbsent(requestOutcomes, cSrc, SourceOutcomeCategory.COOLED_SKIPPED, false, 0L)
                }
                val isValidSpeculativePrefetch =
                    effectiveHandoffEpoch != null &&
                        effectiveHandoffEpoch == currentPrefetchHandoffEpoch()
                val hasOtherSchedulableHealthySource =
                    isValidSpeculativePrefetch &&
                        "kugou" in healthySources &&
                        healthySources.any { src ->
                            src != "kugou" && speculativeYieldCheck?.invoke(src) != true
                        }
                val effectiveHealthySources = if (
                    hasOtherSchedulableHealthySource &&
                    isKugouPrefetchYieldActive()
                ) {
                    kugouPrefetchYieldSkips.incrementAndGet()
                    requestOutcomes.putIfAbsent(
                        "kugou",
                        SourceAttemptRecord(
                            source = "kugou",
                            category = SourceOutcomeCategory.COOLED_SKIPPED,
                            penalizedHealth = false,
                            elapsedMs = 0L,
                            failureDetailCounts = mapOf(KugouFailureDetail.PREFETCH_YIELDED.code to 1)
                        )
                    )
                    healthySources.filterNot { it == "kugou" }
                } else {
                    healthySources
                }
                val orderedHealthy = effectiveHealthySources.filter { it in PRIMARY_TIER_SOURCES } +
                    effectiveHealthySources.filter { it !in PRIMARY_TIER_SOURCES }
                val raceBudgetMs = (deadlineMs - clockMs()).coerceAtLeast(1L)
                val isExactSingleKuwoForegroundSkipProbe =
                    skipProbe &&
                        foregroundInFlightKey != null &&
                        allCandidates.size == 1 &&
                        allCandidates[0] == "kuwo"
                val allowKuwoCooledTailSearch =
                    allowHardRejectExtension &&
                        !forceRefresh &&
                        speculativePrefetchHandoffEpoch == null &&
                        (!skipProbe || isExactSingleKuwoForegroundSkipProbe)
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
                    clearGen,
                    requestOutcomes,
                    forceRefresh = forceRefresh,
                    allowHardRejectExtension = allowHardRejectExtension,
                    allowKuwoCooledTailSearch = allowKuwoCooledTailSearch,
                    allowKugouStdHashDowngrade = effectiveAllowKugouStdHashDowngrade,
                    fastAbortGdRateLimit = isSingleSharedGdAutoMode,
                    shouldYieldSpeculativeSource = speculativeYieldCheck,
                    speculativePrefetchEpoch = speculativePrefetchHandoffEpoch,
                    enforceSharedGdProbeGate = enforceSharedGdProbeGate,
                    allowSharedGdProbe = allowSharedGdProbe
                )
                if (isCancelled?.invoke() == true) return null
                if (racedWinner != null && racedWinner.url.startsWith("http")) {
                    if (!skipProbe) {
                        putCachedVerifiedResult(cacheKey, racedWinner, requestEpoch)
                        if (effectiveHandoffEpoch != null) {
                            recordSpeculativePrefetchHandoffIfEpochMatches(
                                expectedEpoch = effectiveHandoffEpoch,
                                originalSource = originalSource,
                                songId = songId,
                                songName = songName,
                                artists = artists,
                                expectedDurationMs = expectedDurationMs,
                                result = racedWinner,
                                isCancelled = isCancelled
                            )
                            recordExhaustedPyncmdPrefetchIfEpochMatches(
                                expectedEpoch = effectiveHandoffEpoch,
                                originalSource = originalSource,
                                songId = songId,
                                songName = songName,
                                artists = artists,
                                expectedDurationMs = expectedDurationMs,
                                enabledCandidates = allCandidates,
                                result = racedWinner,
                                isCancelled = isCancelled
                            )
                        }
                    }
                    winnerSourceForDiag = racedWinner.platform
                    safeLogD("Unblocked [$songId] via ${racedWinner.platform} (race<=2)")
                    return racedWinner
                }
            } else if (cooledSources.isNotEmpty()) {
                val dedupCooled = deduplicateSharedGdCooledSources(cooledSources)
                val eligibleCooled = if (enforceSharedGdProbeGate) {
                    val out = ArrayList<String>(dedupCooled.size)
                    for (src in dedupCooled) {
                        if (SourceHealthTracker.isSharedGdSource(src) &&
                            !healthTracker.canDispatchSharedGdNow(src, allowSharedGdProbe)
                        ) {
                            for (gdSrc in cooledSources) {
                                if (SourceHealthTracker.isSharedGdSource(gdSrc)) {
                                    recordAttemptIfAbsent(
                                        requestOutcomes,
                                        gdSrc,
                                        SourceOutcomeCategory.COOLED_SKIPPED,
                                        false,
                                        0L
                                    )
                                }
                            }
                            continue
                        }
                        out.add(src)
                    }
                    out
                } else {
                    dedupCooled
                }
                if (eligibleCooled.isEmpty()) {
                    return null
                }
                // 全源冷却保底：未到共享 GD 探测窗口时跳过共享源、保留最多 2 个独立源保底；到窗口时共享 GD 最多占 1 席并受单试探原子门控
                val fallbackSources = if (isSingleSharedGdAutoMode) {
                    eligibleCooled.take(1)
                } else {
                    eligibleCooled.take(MAX_CONCURRENT_SOURCES)
                }
                val raceBudgetMs = (deadlineMs - clockMs()).coerceAtLeast(1L)
                val fallbackWinner = raceConcurrentSources(
                    fallbackSources,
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
                    clearGen,
                    requestOutcomes,
                    forceRefresh = forceRefresh,
                    fastAbortGdRateLimit = enforceSharedGdProbeGate,
                    shouldYieldSpeculativeSource = speculativeYieldCheck,
                    speculativePrefetchEpoch = speculativePrefetchHandoffEpoch,
                    enforceSharedGdProbeGate = enforceSharedGdProbeGate,
                    allowSharedGdProbe = allowSharedGdProbe
                )
                if (isCancelled?.invoke() == true) return null
                if (fallbackWinner != null && fallbackWinner.url.startsWith("http")) {
                    if (!skipProbe) {
                        putCachedVerifiedResult(cacheKey, fallbackWinner, requestEpoch)
                        if (effectiveHandoffEpoch != null) {
                            recordSpeculativePrefetchHandoffIfEpochMatches(
                                expectedEpoch = effectiveHandoffEpoch,
                                originalSource = originalSource,
                                songId = songId,
                                songName = songName,
                                artists = artists,
                                expectedDurationMs = expectedDurationMs,
                                result = fallbackWinner,
                                isCancelled = isCancelled
                            )
                            recordExhaustedPyncmdPrefetchIfEpochMatches(
                                expectedEpoch = effectiveHandoffEpoch,
                                originalSource = originalSource,
                                songId = songId,
                                songName = songName,
                                artists = artists,
                                expectedDurationMs = expectedDurationMs,
                                enabledCandidates = allCandidates,
                                result = fallbackWinner,
                                isCancelled = isCancelled
                            )
                        }
                    }
                    winnerSourceForDiag = fallbackWinner.platform
                    safeLogD("Unblocked [$songId] via cooled fallback ${fallbackWinner.platform}")
                    return fallbackWinner
                }
            }
            return null
        } finally {
            if (fgInFlightToken != 0L) unregisterForegroundInFlight(fgInFlightToken)
            recordRequestDiagnostics(songId, winnerSourceForDiag, fromCacheForDiag, requestOutcomes, onRequestDiagnostics)
        }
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
        clearGen: Long = crossPlatformClearGeneration(),
        forceRefresh: Boolean = false,
        allowHardRejectExtension: Boolean = false,
        allowKugouStdHashDowngrade: Boolean = false
    ): UnblockResult? {
        if (isCurrentWorkerCancelled()) throw InterruptedException()
        customSourceRunner?.let { runner ->
            return runner.invoke(sourceKey)
        }
        return when (sourceKey) {
            "pyncmd" -> if (songId.isNotBlank()) searchPyncmd(songId, expectedDurationMs) else null
            "kuwo" -> if (keyword.isNotBlank()) searchKuwo(keyword, songName, artists, expectedDurationMs, rejectedUrl, identity, clearGen, forceRefresh, allowHardRejectExtension) else null
            "kugou" -> if (keyword.isNotBlank()) searchKugou(keyword, songName, artists, expectedDurationMs, rejectedUrl, allowKugouStdHashDowngrade, identity) else null
            "migu" -> if (keyword.isNotBlank()) searchMigu(keyword, songName, artists, expectedDurationMs, rejectedUrl, identity, clearGen) else null
            "gdmusic" -> {
                // Direct Joox resolution shares the GD service and its cancellation/deadline.
                val direct = decodeExternalTrackId(songId)?.takeIf { it.first == "joox" }?.let {
                    resolveDirectExternalUrl(it.first, it.second, expectedDurationMs, activeWorkerContext.get()?.skipProbe == true)
                }
                if (direct != null) {
                    direct
                } else if (activeWorkerContext.get()?.let { it.fastAbortGdRateLimit && it.gdRateLimitedInWorker.get() } == true) {
                    setWorkerOutcome(SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR)
                    null
                } else if (keyword.isNotBlank()) {
                    searchGdMusic(keyword, songId, songName, artists, expectedDurationMs)
                } else {
                    null
                }
            }
            else -> null
        }
    }

    private class GdProbeLease(
        val source: String,
        val token: Long,
        val released: AtomicBoolean = AtomicBoolean(false)
    )

    private fun releaseGdProbeLease(lease: GdProbeLease?, outcome: SourceHealthTracker.GdProbeOutcome) {
        if (lease != null && lease.token > 0L && lease.released.compareAndSet(false, true)) {
            healthTracker.completeSharedGdRecoveryProbe(lease.token, lease.source, outcome)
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
        clearGen: Long = crossPlatformClearGeneration(),
        requestOutcomes: ConcurrentHashMap<String, SourceAttemptRecord>? = null,
        forceRefresh: Boolean = false,
        allowHardRejectExtension: Boolean = false,
        allowKuwoCooledTailSearch: Boolean = false,
        allowKugouStdHashDowngrade: Boolean = false,
        fastAbortGdRateLimit: Boolean = false,
        gdTransportFaultObservedOut: AtomicBoolean? = null,
        shouldYieldSpeculativeSource: ((String) -> Boolean)? = null,
        speculativePrefetchEpoch: Long? = null,
        enforceSharedGdProbeGate: Boolean = false,
        allowSharedGdProbe: Boolean = true
    ): UnblockResult? {
        if (sources.isEmpty() || timeoutMs <= 0L || isCancelled?.invoke() == true) return null
        if (sources.size == 1) {
            if (shouldYieldSpeculativeSource?.invoke(sources[0]) == true) {
                prefetchForegroundYields.incrementAndGet()
                recordAttemptIfAbsent(
                    requestOutcomes,
                    sources[0],
                    SourceOutcomeCategory.FOREGROUND_IN_FLIGHT_SKIPPED,
                    false,
                    0L
                )
                return null
            }
            return runSourceWithTimeout(
                sources[0], songId, keyword, songName, artists, expectedDurationMs, timeoutMs,
                isCancelled, skipProbe, timeoutSeen, rejectedUrl, identity, clearGen, requestOutcomes, forceRefresh,
                allowHardRejectExtension,
                allowKuwoCooledTailSearch = allowKuwoCooledTailSearch,
                allowKugouStdHashDowngrade = allowKugouStdHashDowngrade,
                fastAbortGdRateLimit = fastAbortGdRateLimit,
                gdTransportFaultObservedOut = gdTransportFaultObservedOut,
                speculativePrefetchEpoch = speculativePrefetchEpoch,
                enforceSharedGdProbeGate = enforceSharedGdProbeGate,
                allowSharedGdProbe = allowSharedGdProbe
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
            val pendingContexts = ConcurrentHashMap<String, WorkerCancelContext>()
            val pendingProbeLeases = ConcurrentHashMap<String, GdProbeLease>()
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
                    if (shouldYieldSpeculativeSource?.invoke(src) == true) {
                        prefetchForegroundYields.incrementAndGet()
                        recordAttemptIfAbsent(
                            requestOutcomes,
                            src,
                            SourceOutcomeCategory.FOREGROUND_IN_FLIGHT_SKIPPED,
                            false,
                            0L
                        )
                        continue
                    }
                    var gdProbeLease: GdProbeLease? = null
                    if (enforceSharedGdProbeGate && SourceHealthTracker.isSharedGdSource(src)) {
                        val gate = healthTracker.tryAcquireSharedGdDispatch(src, allowSharedGdProbe)
                        when (gate.decision) {
                            SourceHealthTracker.SharedGdDispatchDecision.SKIP_COOLED -> {
                                recordAttemptIfAbsent(
                                    requestOutcomes,
                                    src,
                                    SourceOutcomeCategory.COOLED_SKIPPED,
                                    false,
                                    0L
                                )
                                continue
                            }
                            SourceHealthTracker.SharedGdDispatchDecision.PROCEED_PROBE -> {
                                val lease = GdProbeLease(src, gate.token)
                                gdProbeLease = lease
                                pendingProbeLeases[src] = lease
                            }
                            SourceHealthTracker.SharedGdDispatchDecision.NORMAL -> Unit
                        }
                    }
                    inFlight++
                    pendingSources.add(src)
                    val startedAt = clockMs()
                    val ctx = WorkerCancelContext(
                        timeoutSeen = timeoutSeen,
                        skipProbe = skipProbe,
                        startedAtMs = startedAt,
                        deadlineMs = startedAt + timeoutMs,
                        fastAbortGdRateLimit = fastAbortGdRateLimit || (gdProbeLease != null),
                        isExternallyCancelled = isCancelled,
                        allowKuwoCooledTailSearch = allowKuwoCooledTailSearch,
                        speculativePrefetchEpoch = speculativePrefetchEpoch
                    )
                    pendingContexts[src] = ctx
                    val job = raceWorkerScope.launch(start = CoroutineStart.LAZY) {
                        var workerWon = false
                        var workerCancelled = false
                        try {
                            val res = runInterruptible {
                                activeWorkerContext.set(ctx)
                                try {
                                    executeSourceSearch(src, songId, keyword, songName, artists, expectedDurationMs, rejectedUrl, identity, clearGen, forceRefresh, allowHardRejectExtension, allowKugouStdHashDowngrade)
                                } finally {
                                    activeWorkerContext.remove()
                                }
                            }
                            val elapsed = clockMs() - startedAt
                            if (res != null && res.url == rejectedUrl) {
                                recordAttemptIfAbsent(requestOutcomes, src, SourceOutcomeCategory.URL_EMPTY_OR_INVALID, false, elapsed, ctx)
                                return@launch
                            }
                            if (res != null && res.url.startsWith("http")) {
                                if (!ctx.cancelled.get() && !externalCancelled.get() && !timedOut.get() &&
                                    winnerClaimed.compareAndSet(false, true)
                                ) {
                                    workerWon = true
                                    if (gdProbeLease != null) {
                                        releaseGdProbeLease(gdProbeLease, SourceHealthTracker.GdProbeOutcome.SUCCEEDED)
                                    } else {
                                        healthTracker.recordSuccess(src)
                                    }
                                    if (src == "kugou") resetKugouPrefetchYieldState()
                                    recordAttemptIfAbsent(requestOutcomes, src, SourceOutcomeCategory.OK, false, elapsed, ctx)
                                    val finalRes = res.copy(verified = !skipProbe)
                                    handles.forEach { h ->
                                        if (h.ctx !== ctx) h.cancelAll()
                                    }
                                    winner.complete(finalRes)
                                }
                            } else if (!winnerClaimed.get() && !ctx.cancelled.get() && !externalCancelled.get() && !timedOut.get()) {
                                val cat = ctx.outcomeRef.get() ?: SourceOutcomeCategory.UNKNOWN_FAILURE
                                val shouldPenalize = cat.penalizesHealth
                                val alreadyRecordedSharedGdFault = SourceHealthTracker.isSharedGdSource(src) &&
                                    ctx.gdTransportFaultRecordedInWorker.get() &&
                                    cat in SHARED_GD_TRANSPORT_FAILURE_CATEGORIES
                                if (shouldPenalize && !alreadyRecordedSharedGdFault) {
                                    healthTracker.recordFailure(src, startedAt)
                                }
                                recordAttemptIfAbsent(requestOutcomes, src, cat, shouldPenalize, elapsed, ctx)
                            } else {
                                workerCancelled = true
                                recordAttemptIfAbsent(requestOutcomes, src, SourceOutcomeCategory.CANCELLED, false, elapsed, ctx)
                            }
                        } catch (_: CancellationException) {
                            workerCancelled = true
                            recordAttemptIfAbsent(requestOutcomes, src, SourceOutcomeCategory.CANCELLED, false, clockMs() - startedAt, ctx)
                        } catch (_: InterruptedException) {
                            workerCancelled = true
                            recordAttemptIfAbsent(requestOutcomes, src, SourceOutcomeCategory.CANCELLED, false, clockMs() - startedAt, ctx)
                        } catch (_: Throwable) {
                            val elapsed = clockMs() - startedAt
                            if (!winnerClaimed.get() && !ctx.cancelled.get() && !externalCancelled.get() && !timedOut.get()) {
                                healthTracker.recordFailure(src, startedAt)
                                recordAttemptIfAbsent(requestOutcomes, src, SourceOutcomeCategory.UNKNOWN_FAILURE, true, elapsed, ctx)
                            } else {
                                workerCancelled = true
                                recordAttemptIfAbsent(requestOutcomes, src, SourceOutcomeCategory.CANCELLED, false, elapsed, ctx)
                            }
                        } finally {
                            if (gdProbeLease != null) {
                                val outcomeCat = requestOutcomes?.get(src)?.category
                                val wasCancelled = workerCancelled ||
                                    ctx.cancelled.get() ||
                                    externalCancelled.get() ||
                                    (winnerClaimed.get() && !workerWon) ||
                                    outcomeCat == SourceOutcomeCategory.CANCELLED
                                val probeOutcome = when {
                                    workerWon -> SourceHealthTracker.GdProbeOutcome.SUCCEEDED
                                    wasCancelled -> SourceHealthTracker.GdProbeOutcome.CANCELLED
                                    ctx.gdTransportFaultObserved.get() || outcomeCat == null || outcomeCat.penalizesHealth ->
                                        SourceHealthTracker.GdProbeOutcome.FAULT
                                    else -> SourceHealthTracker.GdProbeOutcome.NEUTRAL_MISS
                                }
                                releaseGdProbeLease(gdProbeLease, probeOutcome)
                                pendingProbeLeases.remove(src, gdProbeLease)
                            }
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
            var unstartedQueued: List<String> = emptyList()
            val raced = try {
                // A completed search with no match is distinct from an expired deadline.
                val result = withTimeoutOrNull(timeoutMs) { Result.success(winner.await()) }
                if (result == null && !winnerClaimed.get() && !externalCancelled.get()) {
                    timeoutSeen.set(true)
                    timedOut.set(true)
                    synchronized(queueLock) {
                        timedOutSources = pendingSources.toList()
                        unstartedQueued = queue.toList()
                    }
                }
                result?.getOrNull()
            } finally {
                cancelMonitorJob?.cancel()
                handles.forEach { it.cancelAll() }
                // Synchronously release any still-held GD probe lease before returning to caller
                // (e.g. independent source won and cancelled GD, external cancel, or timeout).
                pendingProbeLeases.forEach { (src, lease) ->
                    if (!lease.released.get()) {
                        val ctx = pendingContexts[src]
                        val elapsed = if (ctx != null) (clockMs() - ctx.startedAtMs).coerceAtLeast(0L) else 0L
                        val isRealTimeoutFault = timedOut.get() &&
                            !winnerClaimed.get() &&
                            !externalCancelled.get() &&
                            (ctx?.gdTransportFaultObserved?.get() == true ||
                                ctx?.workerTimeoutSeen?.get() == true ||
                                elapsed >= SEARCH_HTTP_TIMEOUT_MS)
                        val outcome = if (isRealTimeoutFault) {
                            SourceHealthTracker.GdProbeOutcome.FAULT
                        } else {
                            SourceHealthTracker.GdProbeOutcome.CANCELLED
                        }
                        releaseGdProbeLease(lease, outcome)
                    }
                }
            }

            timedOutSources.forEach { timedOutSrc ->
                val ctx = pendingContexts[timedOutSrc]
                val elapsed = if (ctx != null) (clockMs() - ctx.startedAtMs).coerceAtLeast(0L) else 0L
                val penalize = (ctx?.workerTimeoutSeen?.get() == true) || elapsed >= SEARCH_HTTP_TIMEOUT_MS
                val alreadyRecordedSharedGdFault = SourceHealthTracker.isSharedGdSource(timedOutSrc) &&
                    ctx?.gdTransportFaultRecordedInWorker?.get() == true
                if (penalize && !alreadyRecordedSharedGdFault) {
                    healthTracker.recordFailure(timedOutSrc, ctx?.startedAtMs)
                }
                recordAttemptIfAbsent(requestOutcomes, timedOutSrc, SourceOutcomeCategory.TIMEOUT, penalize, elapsed, ctx)
            }
            unstartedQueued.forEach { queuedSrc ->
                recordAttemptIfAbsent(requestOutcomes, queuedSrc, SourceOutcomeCategory.CANCELLED, false, 0L)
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
        clearGen: Long = crossPlatformClearGeneration(),
        requestOutcomes: ConcurrentHashMap<String, SourceAttemptRecord>? = null,
        forceRefresh: Boolean = false,
        allowHardRejectExtension: Boolean = false,
        allowKuwoCooledTailSearch: Boolean = false,
        allowKugouStdHashDowngrade: Boolean = false,
        fastAbortGdRateLimit: Boolean = false,
        gdTransportFaultObservedOut: AtomicBoolean? = null,
        speculativePrefetchEpoch: Long? = null,
        enforceSharedGdProbeGate: Boolean = false,
        allowSharedGdProbe: Boolean = true
    ): UnblockResult? {
        if (timeoutMs <= 0L || isCancelled?.invoke() == true) {
            recordAttemptIfAbsent(requestOutcomes, sourceKey, SourceOutcomeCategory.CANCELLED, false, 0L)
            return null
        }
        var gdProbeLease: GdProbeLease? = null
        if (enforceSharedGdProbeGate && SourceHealthTracker.isSharedGdSource(sourceKey)) {
            val gate = healthTracker.tryAcquireSharedGdDispatch(sourceKey, allowSharedGdProbe)
            when (gate.decision) {
                SourceHealthTracker.SharedGdDispatchDecision.SKIP_COOLED -> {
                    recordAttemptIfAbsent(requestOutcomes, sourceKey, SourceOutcomeCategory.COOLED_SKIPPED, false, 0L)
                    return null
                }
                SourceHealthTracker.SharedGdDispatchDecision.PROCEED_PROBE -> {
                    gdProbeLease = GdProbeLease(sourceKey, gate.token)
                }
                SourceHealthTracker.SharedGdDispatchDecision.NORMAL -> Unit
            }
        }
        var probeSucceeded = false
        var probeCancelled = false
        var probeTimedOutPenalize = false
        var probeFaultObserved = false
        return try {
            runBlocking {
                val completedNormal = AtomicBoolean(false)
                val externalCancelled = AtomicBoolean(false)
                val thrownUnexpected = AtomicBoolean(false)
                val deferred = CompletableDeferred<UnblockResult?>()
                val startedAt = clockMs()
                val ctx = WorkerCancelContext(
                    timeoutSeen = timeoutSeen,
                    skipProbe = skipProbe,
                    startedAtMs = startedAt,
                    deadlineMs = startedAt + timeoutMs,
                    fastAbortGdRateLimit = fastAbortGdRateLimit || (gdProbeLease != null),
                    isExternallyCancelled = isCancelled,
                    allowKuwoCooledTailSearch = allowKuwoCooledTailSearch,
                    speculativePrefetchEpoch = speculativePrefetchEpoch
                )
                val workerJob = raceWorkerScope.launch {
                    try {
                        val out = runInterruptible {
                            activeWorkerContext.set(ctx)
                            try {
                                executeSourceSearch(sourceKey, songId, keyword, songName, artists, expectedDurationMs, rejectedUrl, identity, clearGen, forceRefresh, allowHardRejectExtension, allowKugouStdHashDowngrade)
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
                            thrownUnexpected.set(true)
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

                if (ctx.gdTransportFaultObserved.get()) {
                    probeFaultObserved = true
                    gdTransportFaultObservedOut?.set(true)
                }
                val elapsed = clockMs() - startedAt
                if (externalCancelled.get()) {
                    probeCancelled = true
                    recordAttemptIfAbsent(requestOutcomes, sourceKey, SourceOutcomeCategory.CANCELLED, false, elapsed, ctx)
                    null
                } else if (res != null && res.url == rejectedUrl) {
                    recordAttemptIfAbsent(requestOutcomes, sourceKey, SourceOutcomeCategory.URL_EMPTY_OR_INVALID, false, elapsed, ctx)
                    null
                } else if (res != null && res.url.startsWith("http")) {
                    probeSucceeded = true
                    if (gdProbeLease != null) {
                        releaseGdProbeLease(gdProbeLease, SourceHealthTracker.GdProbeOutcome.SUCCEEDED)
                    } else {
                        healthTracker.recordSuccess(sourceKey)
                    }
                    if (sourceKey == "kugou") resetKugouPrefetchYieldState()
                    recordAttemptIfAbsent(requestOutcomes, sourceKey, SourceOutcomeCategory.OK, false, elapsed, ctx)
                    res.copy(verified = !skipProbe)
                } else if (completedNormal.get()) {
                    val cat = if (thrownUnexpected.get()) {
                        SourceOutcomeCategory.UNKNOWN_FAILURE
                    } else {
                        ctx.outcomeRef.get() ?: SourceOutcomeCategory.UNKNOWN_FAILURE
                    }
                    val penalize = cat.penalizesHealth
                    val alreadyRecordedSharedGdFault = SourceHealthTracker.isSharedGdSource(sourceKey) &&
                        ctx.gdTransportFaultRecordedInWorker.get() &&
                        cat in SHARED_GD_TRANSPORT_FAILURE_CATEGORIES
                    if (penalize && !alreadyRecordedSharedGdFault) {
                        healthTracker.recordFailure(sourceKey, startedAt)
                    }
                    recordAttemptIfAbsent(requestOutcomes, sourceKey, cat, penalize, elapsed, ctx)
                    null
                } else {
                    // 仅当源实际遇到超时或获得了完整搜索超时配额却超时才计为失败，避免剩余预算不足误伤后备源
                    val penalize = ctx.workerTimeoutSeen.get() || timeoutMs >= SEARCH_HTTP_TIMEOUT_MS
                    probeTimedOutPenalize = penalize
                    val alreadyRecordedSharedGdFault = SourceHealthTracker.isSharedGdSource(sourceKey) &&
                        ctx.gdTransportFaultRecordedInWorker.get()
                    if (penalize && !alreadyRecordedSharedGdFault) {
                        healthTracker.recordFailure(sourceKey, startedAt)
                    }
                    recordAttemptIfAbsent(requestOutcomes, sourceKey, SourceOutcomeCategory.TIMEOUT, penalize, elapsed, ctx)
                    null
                }
            }
        } catch (e: CancellationException) {
            probeCancelled = true
            throw e
        } catch (e: InterruptedException) {
            probeCancelled = true
            throw e
        } finally {
            if (gdProbeLease != null) {
                val outcomeCat = requestOutcomes?.get(sourceKey)?.category
                val wasCancelled = probeCancelled ||
                    Thread.currentThread().isInterrupted ||
                    (isCancelled?.invoke() == true) ||
                    outcomeCat == SourceOutcomeCategory.CANCELLED
                val probeOutcome = when {
                    probeSucceeded -> SourceHealthTracker.GdProbeOutcome.SUCCEEDED
                    wasCancelled -> SourceHealthTracker.GdProbeOutcome.CANCELLED
                    probeFaultObserved || probeTimedOutPenalize || outcomeCat == null || outcomeCat.penalizesHealth ->
                        SourceHealthTracker.GdProbeOutcome.FAULT
                    else -> SourceHealthTracker.GdProbeOutcome.NEUTRAL_MISS
                }
                releaseGdProbeLease(gdProbeLease, probeOutcome)
            }
        }
    }

    /**
     * 精准网易云 ID 无损解析（对齐 @unblockneteasemusic/server pyncmd 通道）
     */
    private fun searchPyncmd(songId: String, expectedDurationMs: Long = 0L): UnblockResult? {
        val cleanId = songId.trim()
        if (cleanId.isEmpty() || !cleanId.all { it.isDigit() }) {
            setWorkerOutcome(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
            return null
        }
        val baseUrl = "https://music-api.gdstudio.xyz/api.php"
        val observed = ArrayList<SourceOutcomeCategory>()
        for (br in listOf("999", "320")) {
            val urlEndpoint = "$baseUrl?types=url&source=netease&id=$cleanId&br=$br"
            val urlBody = httpGetGdText(urlEndpoint) ?: run {
                val ctx = activeWorkerContext.get()
                if (ctx != null && ctx.fastAbortGdRateLimit && ctx.gdRateLimitedInWorker.get()) {
                    setWorkerOutcome(SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR)
                    return null
                }
                observed.add(ctx?.lastHttpOutcome?.get() ?: SourceOutcomeCategory.HTTP_EMPTY)
                continue
            }
            val urlObj = runCatching { JsonParser.parseString(urlBody).asJsonObject }.getOrNull() ?: run {
                observed.add(SourceOutcomeCategory.PARSE_ERROR)
                continue
            }
            val rawUrl = urlObj.get("url")?.takeIf { !it.isJsonNull }?.asString?.replace("\\", "")?.trim()
            if (!rawUrl.isNullOrBlank() && rawUrl.startsWith("http")) {
                val playUrl = NeteaseApiClient.normalizePlaybackUrl(rawUrl)
                val bitrate = (urlObj.get("br")?.takeIf { !it.isJsonNull }?.asInt ?: 320) * 1000
                if (!validateCandidateAudioUrl(playUrl, expectedDurationMs, bitrate)) {
                    observed.add(activeWorkerContext.get()?.lastProbeOutcome?.get() ?: SourceOutcomeCategory.AUDIO_REJECTED_CONTENT)
                    continue
                }
                val size = urlObj.get("size")?.takeIf { !it.isJsonNull }?.asLong ?: 0L
                return UnblockResult(url = playUrl, br = bitrate, size = size, platform = "pyncmd")
            } else {
                observed.add(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
            }
        }
        setWorkerOutcome(selectAggregatedOutcome(observed))
        return null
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
        timeoutOverride: AtomicBoolean? = null,
        observedOutcomes: MutableList<SourceOutcomeCategory>? = null,
        forceAudioProbe: Boolean = false
    ): UnblockResult? {
        val effectiveSkipProbe = if (forceAudioProbe) false else (activeWorkerContext.get()?.skipProbe == true)
        fun checkedKuwoTrack(url: String): UnblockResult? {
            // Validate against the requested rate first. A short preview cannot lower its own size gate.
            val requested = 320_000
            val measured = AtomicLong(0L)
            if (!validateCandidateAudioUrl(url, expectedDurationMs, requested, skipProbe = effectiveSkipProbe,
                    probedTotalBytesOut = measured)) return null
            val size = measured.get()
            // convert_url3 often returns 128k for an MP3 request. Only remap a clear match,
            // allowing a little space for ID3 tags and differences between catalog durations.
            val br = if (size > 0L && expectedDurationMs >= 90_000L) {
                val bps = size * 8000.0 / expectedDurationMs
                intArrayOf(128_000, 160_000, 192_000, 224_000, 256_000, 320_000)
                    .firstOrNull { abs(bps - it) <= it * 0.05 } ?: requested
            } else requested
            if (effectiveSkipProbe && size > 0L && !isCurrentWorkerCancelled()) {
                rebindRecentStrictProbeBitrate(url, expectedDurationMs, requested, br)
            }
            return UnblockResult(url = url, br = br, size = size, platform = "kuwo")
        }
        val valid = KuwoTrackId.parse(trackId.rid) ?: run {
            observedOutcomes?.add(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
            return null
        }
        if (isCurrentWorkerCancelled()) throw InterruptedException()
        val encodedRid = enc(valid.rid)
        val urlApi = "https://antiserver.kuwo.cn/anti.s?type=convert_url3&rid=$encodedRid&format=mp3"
        val urlBody = httpGetText(
            urlApi,
            mapOf("User-Agent" to DEFAULT_UA),
            fastIdBudget = fastIdBudget,
            timeoutOverride = timeoutOverride
        )
        if (urlBody == null) {
            observedOutcomes?.add(activeWorkerContext.get()?.lastHttpOutcome?.get() ?: SourceOutcomeCategory.HTTP_EMPTY)
        } else {
            val urlJson = runCatching { JsonParser.parseString(urlBody).asJsonObject }.getOrNull()
            if (urlJson == null) {
                observedOutcomes?.add(SourceOutcomeCategory.PARSE_ERROR)
            } else {
                val playUrl = urlJson.get("url")?.takeIf { !it.isJsonNull }?.asString?.trim()
                if (playUrl.isNullOrBlank() || !playUrl.startsWith("http") || playUrl == rejectedUrl) {
                    observedOutcomes?.add(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
                } else {
                    checkedKuwoTrack(playUrl)?.let { return it }
                    observedOutcomes?.add(activeWorkerContext.get()?.lastProbeOutcome?.get() ?: SourceOutcomeCategory.AUDIO_REJECTED_CONTENT)
                }
            }
        }
        if (isCurrentWorkerCancelled()) throw InterruptedException()
        if (fastIdBudget && clockMs() >= lookupDeadlineMs) {
            observedOutcomes?.add(SourceOutcomeCategory.TIMEOUT)
            return null
        }
        // convert_url3 返回酷我短提示音或失效时，继续尝试备选 playUrl 接口
        val altApi = "https://www.kuwo.cn/api/v1/www/music/playUrl?mid=$encodedRid&type=music&httpsStatus=1&br=320kmp3"
        val altBody = httpGetText(
            altApi,
            mapOf("User-Agent" to DEFAULT_UA, "Referer" to "https://www.kuwo.cn/"),
            fastIdBudget = fastIdBudget,
            timeoutOverride = timeoutOverride
        ) ?: run {
            observedOutcomes?.add(activeWorkerContext.get()?.lastHttpOutcome?.get() ?: SourceOutcomeCategory.HTTP_EMPTY)
            return null
        }
        val altJson = runCatching { JsonParser.parseString(altBody).asJsonObject }.getOrNull() ?: run {
            observedOutcomes?.add(SourceOutcomeCategory.PARSE_ERROR)
            return null
        }
        val altUrl = altJson.getAsJsonObject("data")?.get("url")?.takeIf { !it.isJsonNull }?.asString?.trim()
        if (altUrl.isNullOrBlank() || !altUrl.startsWith("http") || altUrl == rejectedUrl) {
            observedOutcomes?.add(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
            return null
        }
        checkedKuwoTrack(altUrl)?.let { return it }
        observedOutcomes?.add(activeWorkerContext.get()?.lastProbeOutcome?.get() ?: SourceOutcomeCategory.AUDIO_REJECTED_CONTENT)
        return null
    }

    private fun searchKuwo(
        keyword: String,
        songName: String,
        artists: String,
        expectedDurationMs: Long = 0L,
        rejectedUrl: String? = null,
        identity: TrackIdentity? = null,
        clearGen: Long = crossPlatformClearGeneration(),
        forceRefresh: Boolean = false,
        allowHardRejectExtension: Boolean = false
    ): UnblockResult? {
        val demotionGen = kuwoDemotionGeneration.get()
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
                    clearKuwoDemotionForTrack(identity)
                    recordIdMappingEvent(TargetPlatform.KUWO.key, IdMappingHitType.ID_MAP_HIT)
                    return directRes
                }
                if (isCurrentWorkerCancelled()) throw InterruptedException()
                val timedOutOrBudgetExhausted = directTimeoutSeen.get() || clockMs() >= directDeadlineMs
                if (!timedOutOrBudgetExhausted && idStore.evict(identity, TargetPlatform.KUWO, clearGen)) {
                    recordIdMappingEvent(TargetPlatform.KUWO.key, IdMappingHitType.EVICTED)
                }
                recordIdMappingEvent(TargetPlatform.KUWO.key, IdMappingHitType.ID_MAP_FALLBACK)
                activeWorkerContext.get()?.lastHttpOutcome?.set(null)
                activeWorkerContext.get()?.lastProbeOutcome?.set(null)
            }
        }

        fun fetchKuwoItems(queryText: String, pageSize: Int): Pair<SourceOutcomeCategory?, List<JsonObject>> {
            val q = enc(queryText)
            val searchUrl =
                "https://search.kuwo.cn/r.s?all=$q&ft=music&rformat=json&encoding=utf8&pcjson=1&vipver=1&pn=0&rn=$pageSize"
            val body = httpGetText(searchUrl, mapOf("User-Agent" to DEFAULT_UA))
                ?: return (activeWorkerContext.get()?.lastHttpOutcome?.get() ?: SourceOutcomeCategory.HTTP_EMPTY) to emptyList()
            val root = parseKuwoSearchJson(body) ?: return SourceOutcomeCategory.PARSE_ERROR to emptyList()
            val list = root.getAsJsonArray("abslist") ?: return SourceOutcomeCategory.SEARCH_EMPTY to emptyList()
            if (list.size() == 0) return SourceOutcomeCategory.SEARCH_EMPTY to emptyList()
            val items = (0 until minOf(pageSize, list.size())).mapNotNull { idx ->
                runCatching { list[idx].asJsonObject }.getOrNull()
            }
            return (if (items.isEmpty()) SourceOutcomeCategory.SEARCH_EMPTY else null) to items
        }

        fun kuwoItemKey(obj: JsonObject): String =
            KuwoTrackId.parse(obj.get("MUSICRID")?.takeIf { it.isJsonPrimitive && !it.asJsonPrimitive.isBoolean }?.asString)?.rid.orEmpty()

        val blockedRids = HashSet<String>()
        // Metadata from a preview may rule out a conflicting re-recording when dt
        // is unknown. The preview RID itself can never be used for playback.
        val referenceDurations = HashSet<Long>()
        fun recordingKey(text: String) = compactTrackText(normalizeTrackText(text))
        fun registerPreviewOnlyRows(rows: List<JsonObject>) {
            for (row in rows) {
                val payInfo = row.get("payInfo")?.takeIf { it.isJsonObject }?.asJsonObject ?: continue
                fun flag(key: String) = payInfo.get(key)?.takeIf { it.isJsonPrimitive }?.asString?.trim()
                if (flag("play") == "1111" && flag("listen_fragment") == "1") {
                    val rid = kuwoItemKey(row).takeIf { it.isNotEmpty() } ?: continue
                    blockedRids.add(rid)
                    if (expectedDurationMs <= 0L && artists.isNotBlank()) {
                        fun text(key: String) = row.get(key)?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isString }?.asString.orEmpty()
                        val title = text("SONGNAME").ifBlank { text("NAME") }
                        if (recordingKey(title) == recordingKey(songName) && recordingKey(text("ARTIST")) == recordingKey(artists)) {
                            val duration = parseDurationFromJson(row, "DURATION", "duration")
                            if (duration >= KUWO_PRIMARY_STRICT_DURATION_MIN_EXPECTED_MS) referenceDurations.add(duration)
                        }
                    }
                }
            }
        }

        fun validKuwoRow(row: JsonObject): Boolean {
            val rid = kuwoItemKey(row)
            if (rid.isEmpty() || rid in blockedRids) return false
            if (referenceDurations.isNotEmpty()) {
                val ms = parseDurationFromJson(row, "DURATION", "duration")
                if (ms <= 0L || referenceDurations.none { !isKuwoPrimaryDurationMismatch(it, ms) }) return false
            }
            val duration = row.get("DURATION")?.takeUnless { it.isJsonNull } ?: row.get("duration")
            if (duration == null || duration.isJsonNull) return true
            if (!duration.isJsonPrimitive || duration.asJsonPrimitive.isBoolean) return false
            val raw = duration.asString.trim()
            return raw.isEmpty() || KUWO_CLOCK.matches(raw) ||
                (KUWO_NUMBER.matches(raw) && raw.toDoubleOrNull()?.isFinite() == true)
        }

        fun extractKuwoCandidate(obj: JsonObject): TrackCandidate {
            fun text(key: String) = obj.get(key)?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isString }?.asString?.trim().orEmpty()
            val title = text("SONGNAME").ifBlank { text("NAME") }
            val artistStr = text("ARTIST")
            val durMs = parseDurationFromJson(obj, "DURATION", "duration")
            return TrackCandidate(title = title, artists = artistStr, durationMs = durMs)
        }

        val workerCtxBeforeSearch = activeWorkerContext.get()
        val remainingBeforeSearchMs = if (workerCtxBeforeSearch != null) {
            workerCtxBeforeSearch.deadlineMs - clockMs()
        } else {
            Long.MAX_VALUE
        }
        val canExpandCatalog =
            workerCtxBeforeSearch?.allowKuwoCooledTailSearch == true &&
                allowHardRejectExtension &&
                !forceRefresh &&
                !isCurrentWorkerCancelled() &&
                workerCtxBeforeSearch.isExternallyCancelled?.invoke() != true &&
                hasExplicitTargetForKuwoCooledTail(songName, artists, expectedDurationMs) &&
                remainingBeforeSearchMs >= MIN_KUWO_COOLED_TAIL_SEARCH_BUDGET_MS
        val expandRound1ForCooledSharedGd = canExpandCatalog &&
            healthTracker.isCoolingDown("pyncmd") && healthTracker.isCoolingDown("gdmusic")
        // The production single-source foreground handoff can inspect more metadata in
        // the same request, even with healthy peers. It does not get extra probe slots.
        val inspectExtraRows = expandRound1ForCooledSharedGd ||
            (canExpandCatalog && workerCtxBeforeSearch?.skipProbe == true)
        if (expandRound1ForCooledSharedGd) {
            kuwoCooledTailSearchExpandTotal.incrementAndGet()
        }
        val round1PageSize = if (inspectExtraRows) {
            MAX_KUWO_COOLED_TAIL_SEARCH_CANDIDATES
        } else {
            MAX_SEARCH_CANDIDATES
        }
        val (round1Err, round1RawItems) = fetchKuwoItems(keyword, round1PageSize)
        if (round1Err != null && round1Err != SourceOutcomeCategory.SEARCH_EMPTY) {
            setWorkerOutcome(round1Err)
            return null
        }

        // Keep head 1..8 ranking and secondary-search seenKeys unchanged; 9..20 stay strictly as backup tail.
        registerPreviewOnlyRows(round1RawItems)
        val round1Items = round1RawItems.take(MAX_SEARCH_CANDIDATES)
        val cooledTailItems = if (inspectExtraRows && round1RawItems.size > MAX_SEARCH_CANDIDATES) {
            round1RawItems.drop(MAX_SEARCH_CANDIDATES)
        } else {
            emptyList()
        }

        val seenKeys = LinkedHashSet<String>()
        round1Items.mapNotNullTo(seenKeys) { kuwoItemKey(it).takeIf { k -> k.isNotEmpty() } }
        var artistConflict = false
        val round1Ranked = if (round1Items.isNotEmpty()) {
            val res = rankCandidatesWithDiagnostics(round1Items, songName, artists, expectedDurationMs,
                playbackSource = TargetPlatform.KUWO, extractor = ::extractKuwoCandidate)
            artistConflict = CandidateRejectionReason.ARTIST_MISMATCH in res.rejectionCounts
            mergeWorkerRejections(res.rejectionCounts, round1Items.size)
            res.ranked.filter { validKuwoRow(it.item) }
        } else {
            emptyList()
        }

        val round1HasUsableId = round1Ranked.isNotEmpty()
        // If metadata preflight removed the entire head, do not discard the same page's
        // matching rows. Require a real head preview and a known, close duration for this path.
        val lateMatches = if (!round1HasUsableId && cooledTailItems.isNotEmpty() && seenKeys.any { it in blockedRids }) {
            val eligible = cooledTailItems.filter { obj ->
                validKuwoRow(obj) && kuwoItemKey(obj) !in seenKeys &&
                    extractKuwoCandidate(obj).durationMs.let { it > 0L && abs(it - expectedDurationMs) <= TRUSTED_DURATION_DIFF_MS }
            }
            rankCandidatesWithDiagnostics(eligible, songName, artists, expectedDurationMs,
                playbackSource = TargetPlatform.KUWO, extractor = ::extractKuwoCandidate).ranked
        } else emptyList()
        var usedDemotion = false
        val candidatesToProbe = if (round1HasUsableId) {
            val activeDemoted = if (forceRefresh) getActiveKuwoDemotedRids(identity) else emptySet()
            if (activeDemoted.isNotEmpty()) {
                usedDemotion = true
                val strictFresh = ArrayList<ScoredCandidate<JsonObject>>()
                val fallbackOrder = ArrayList<ScoredCandidate<JsonObject>>(round1Ranked.size)
                for (cand in round1Ranked) {
                    val rid = kuwoItemKey(cand.item)
                    if (rid.isNotEmpty() && rid !in activeDemoted) {
                        val info = extractKuwoCandidate(cand.item)
                        val eval = evaluateCandidateMatch(
                            targetTitle = songName,
                            targetArtists = artists,
                            expectedDurationMs = expectedDurationMs,
                            candidateTitle = info.title,
                            candidateArtists = info.artists,
                            candidateDurationMs = info.durationMs,
                            allowVersionFallback = false,
                            strictSecondaryMatch = true
                        )
                        if (eval.score >= MIN_CANDIDATE_PASS_SCORE && !eval.hasVersionPenalty) {
                            strictFresh.add(cand)
                            continue
                        }
                    }
                    fallbackOrder.add(cand)
                }
                if (strictFresh.isNotEmpty()) {
                    activeWorkerContext.get()?.retryDemotionApplied?.set(true)
                    strictFresh + fallbackOrder
                } else {
                    round1Ranked
                }
            } else {
                round1Ranked
            }
        } else if (lateMatches.isNotEmpty()) {
            lateMatches
        } else {
            val round1Outcome = when {
                round1Items.isEmpty() -> SourceOutcomeCategory.SEARCH_EMPTY
                round1Ranked.isEmpty() -> SourceOutcomeCategory.CANDIDATES_FILTERED
                else -> SourceOutcomeCategory.URL_EMPTY_OR_INVALID
            }
            // A relaxed artist query would drop one of the requested collaborators and
            // repeat the conflict, or issue a second search for an unknown placeholder.
            val keepsArtistIdentity = compactTrackText(normalizeTrackText(artists)) !in UNKNOWN_ARTIST_PLACEHOLDERS &&
                !(artistConflict && TrackSearchStrategy.hasExplicitCollaboration(artists))
            val secondaryQuery = if (keepsArtistIdentity && canRunSecondarySearch()) {
                TrackSearchStrategy.buildSecondarySearchQuery(keyword, songName, artists)
            } else null
            if (secondaryQuery != null && activeWorkerContext.get()?.secondarySearchAttempted?.compareAndSet(false, true) == true) {
                val (secErr, secItems) = fetchKuwoItems(secondaryQuery, MAX_SECONDARY_SEARCH_CANDIDATES)
                if (secErr != null && secErr != SourceOutcomeCategory.SEARCH_EMPTY) {
                    setWorkerOutcome(round1Outcome)
                    return null
                }
                registerPreviewOnlyRows(secItems)
                val deduped = secItems.filter { obj ->
                    val k = kuwoItemKey(obj)
                    validKuwoRow(obj) && seenKeys.add(k)
                }
                if (deduped.isNotEmpty()) {
                    val secRes = rankCandidatesWithDiagnostics(deduped, songName, artists, expectedDurationMs,
                        allowVersionFallback = false, strictSecondaryMatch = true, playbackSource = TargetPlatform.KUWO, extractor = ::extractKuwoCandidate)
                    mergeWorkerRejections(secRes.rejectionCounts, deduped.size)
                    secRes.ranked
                } else {
                    setWorkerOutcome(round1Outcome)
                    return null
                }
            } else {
                setWorkerOutcome(round1Outcome)
                return null
            }
        }
        if (candidatesToProbe.isEmpty()) {
            setWorkerOutcome(SourceOutcomeCategory.CANDIDATES_FILTERED)
            return null
        }

        val observed = ArrayList<SourceOutcomeCategory>()
        val probedRids = LinkedHashSet<String>()
        val hardRejectedRids = LinkedHashSet<String>()
        var probed = 0
        for (candidate in candidatesToProbe) {
            if (probed >= MAX_PROBING_CANDIDATES) break
            val obj = candidate.item
            val trackId = KuwoTrackId.parse(
                obj.get("MUSICRID")?.takeIf { !it.isJsonNull }?.asString
            ) ?: run {
                observed.add(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
                continue
            }
            if (!probedRids.add(trackId.rid)) continue
            probed++
            val candOutcomes = ArrayList<SourceOutcomeCategory>()
            if (lateMatches.isNotEmpty() && workerCtxBeforeSearch != null &&
                workerCtxBeforeSearch.deadlineMs - clockMs() < MIN_KUWO_EXTENSION_BUDGET_MS) break
            val res = resolveKuwoById(trackId, expectedDurationMs, rejectedUrl, observedOutcomes = candOutcomes,
                forceAudioProbe = lateMatches.isNotEmpty())
            observed.addAll(candOutcomes)
            if (res == null) {
                if (isEligibleForKuwoHardRejectDemotion(candOutcomes)) {
                    hardRejectedRids.add(trackId.rid)
                }
                continue
            }
            if (isCurrentWorkerCancelled()) throw InterruptedException()
            clearKuwoDemotionForTrack(identity)
            if (identity != null) {
                crossPlatformIdStore?.recordPendingCandidate(res.url, identity, trackId, expectedDurationMs, clearGen)
            }
            recordIdMappingEvent(TargetPlatform.KUWO.key, IdMappingHitType.KEYWORD_SEARCH)
            return res
        }
        val workerCtx = activeWorkerContext.get()
        fun collectStrictTailCandidates(excludeRids: Set<String>): List<KuwoTrackId> {
            if (!expandRound1ForCooledSharedGd || cooledTailItems.isEmpty()) return emptyList()
            data class TailEntry(
                val trackId: KuwoTrackId,
                val bandVariant: Boolean,
                val artistMatchTier: Int,
                val durationTrustTier: Int,
                val score: Int,
                val originalIndex: Int
            )
            val seenTailRids = LinkedHashSet<String>()
            val survivors = ArrayList<TailEntry>()
            val targetTags = AutomaticRecordingVersion.tags(songName)
            val credits = AutomaticRecordingVersion.credits(songName, artists)
            for ((idx, obj) in cooledTailItems.withIndex()) {
                if (!validKuwoRow(obj)) continue
                val trackId = KuwoTrackId.parse(
                    obj.get("MUSICRID")?.takeIf { !it.isJsonNull }?.asString
                ) ?: continue
                if (trackId.rid in seenKeys || trackId.rid in excludeRids || !seenTailRids.add(trackId.rid)) continue
                val info = extractKuwoCandidate(obj)
                if (info.durationMs <= 0L) continue
                if (isKuwoPrimaryDurationMismatch(expectedDurationMs, info.durationMs)) continue
                if (info.artists.isBlank()) continue
                val eval = evaluateRecordingCandidate(
                    credits, expectedDurationMs, info,
                    allowVersionFallback = false,
                    strictSecondaryMatch = true
                )
                if (
                    eval.score >= MIN_CANDIDATE_PASS_SCORE &&
                    !eval.hasVersionPenalty &&
                    recordingRejection(songName, targetTags, expectedDurationMs, info, eval) == null &&
                    eval.durationWithinTolerance
                ) {
                    survivors.add(
                        TailEntry(
                            trackId = trackId,
                            bandVariant = eval.bandVariant,
                            artistMatchTier = eval.artistMatchTier,
                            durationTrustTier = eval.durationTrustTier,
                            score = eval.score,
                            originalIndex = idx
                        )
                    )
                }
            }
            return survivors
                .sortedWith(
                    compareBy<TailEntry> { it.bandVariant }
                        .thenByDescending { it.artistMatchTier }
                        .thenByDescending { it.durationTrustTier }
                        .thenByDescending { it.score }
                        .thenBy { it.originalIndex }
                )
                .map { it.trackId }
        }

        // Phase 2a: when 1..2 head candidates were all hard-rejected (no transient faults),
        // use remaining normal probe slots (up to MAX_PROBING_CANDIDATES) on strict tail 9..20.
        var tailAbortedOnNonHardReject = false
        val canUseNormalSlotsForCooledTail =
            expandRound1ForCooledSharedGd &&
                cooledTailItems.isNotEmpty() &&
                !forceRefresh &&
                !usedDemotion &&
                round1HasUsableId &&
                probed in 1 until MAX_PROBING_CANDIDATES &&
                hardRejectedRids.size == probed &&
                observed.none { it in TRANSIENT_OR_NON_DEMOTABLE_CATEGORIES } &&
                !isCurrentWorkerCancelled() &&
                workerCtx?.isExternallyCancelled?.invoke() != true
        if (canUseNormalSlotsForCooledTail) {
            for (trackId in collectStrictTailCandidates(probedRids)) {
                if (probed >= MAX_PROBING_CANDIDATES) break
                if (isCurrentWorkerCancelled() || workerCtx?.isExternallyCancelled?.invoke() == true) {
                    throw InterruptedException()
                }
                val remainingMs = if (workerCtx != null) workerCtx.deadlineMs - clockMs() else Long.MAX_VALUE
                if (remainingMs < MIN_KUWO_EXTENSION_BUDGET_MS) break
                if (!probedRids.add(trackId.rid)) continue
                probed++
                kuwoCooledTailProbeTotal.incrementAndGet()
                val candOutcomes = ArrayList<SourceOutcomeCategory>()
                val res = resolveKuwoById(
                    trackId,
                    expectedDurationMs,
                    rejectedUrl,
                    observedOutcomes = candOutcomes,
                    forceAudioProbe = true
                )
                observed.addAll(candOutcomes)
                if (res == null) {
                    if (isEligibleForKuwoHardRejectDemotion(candOutcomes)) {
                        hardRejectedRids.add(trackId.rid)
                        continue
                    }
                    tailAbortedOnNonHardReject = true
                    break
                }
                if (isCurrentWorkerCancelled()) throw InterruptedException()
                clearKuwoDemotionForTrack(identity)
                if (identity != null) {
                    crossPlatformIdStore?.recordPendingCandidate(res.url, identity, trackId, expectedDurationMs, clearGen)
                }
                recordIdMappingEvent(TargetPlatform.KUWO.key, IdMappingHitType.KEYWORD_SEARCH)
                kuwoCooledTailWinTotal.incrementAndGet()
                return res
            }
        }

        // Phase 2b: existing R44 extension (strictly capped at MAX_KUWO_HARD_REJECT_EXTENSION_CANDIDATES = 2, total <= 3 + 2).
        val canAttemptHardRejectExtension =
            allowHardRejectExtension &&
                !forceRefresh &&
                !usedDemotion &&
                !tailAbortedOnNonHardReject &&
                round1HasUsableId &&
                probed == MAX_PROBING_CANDIDATES &&
                hardRejectedRids.size == MAX_PROBING_CANDIDATES &&
                observed.none { it in TRANSIENT_OR_NON_DEMOTABLE_CATEGORIES } &&
                !isCurrentWorkerCancelled() &&
                workerCtx?.isExternallyCancelled?.invoke() != true
        if (canAttemptHardRejectExtension) {
            val extensionCandidates = ArrayList<Pair<KuwoTrackId, Boolean>>(MAX_KUWO_HARD_REJECT_EXTENSION_CANDIDATES)
            val seenExtRids = LinkedHashSet<String>()
            for (cand in round1Ranked) {
                val trackId = KuwoTrackId.parse(
                    cand.item.get("MUSICRID")?.takeIf { !it.isJsonNull }?.asString
                ) ?: continue
                if (trackId.rid in probedRids || !seenExtRids.add(trackId.rid)) continue
                val info = extractKuwoCandidate(cand.item)
                if (artists.isNotBlank() && info.artists.isBlank()) continue
                val eval = evaluateCandidateMatch(
                    targetTitle = songName,
                    targetArtists = artists,
                    expectedDurationMs = expectedDurationMs,
                    candidateTitle = info.title,
                    candidateArtists = info.artists,
                    candidateDurationMs = info.durationMs,
                    allowVersionFallback = false,
                    strictSecondaryMatch = true
                )
                if (eval.score >= MIN_CANDIDATE_PASS_SCORE && !eval.hasVersionPenalty) {
                    extensionCandidates.add(trackId to false)
                    if (extensionCandidates.size >= MAX_KUWO_HARD_REJECT_EXTENSION_CANDIDATES) break
                }
            }
            if (expandRound1ForCooledSharedGd &&
                cooledTailItems.isNotEmpty() &&
                extensionCandidates.size < MAX_KUWO_HARD_REJECT_EXTENSION_CANDIDATES
            ) {
                for (trackId in collectStrictTailCandidates(probedRids)) {
                    if (!seenExtRids.add(trackId.rid)) continue
                    extensionCandidates.add(trackId to true)
                    if (extensionCandidates.size >= MAX_KUWO_HARD_REJECT_EXTENSION_CANDIDATES) break
                }
            }
            for ((trackId, isTail) in extensionCandidates) {
                if (isCurrentWorkerCancelled() || workerCtx?.isExternallyCancelled?.invoke() == true) {
                    throw InterruptedException()
                }
                val remainingMs = if (workerCtx != null) workerCtx.deadlineMs - clockMs() else Long.MAX_VALUE
                if (remainingMs < MIN_KUWO_EXTENSION_BUDGET_MS) break
                if (!probedRids.add(trackId.rid)) continue
                workerCtx?.hardRejectExtensionProbes?.incrementAndGet()
                kuwoHardRejectExtensionTotal.incrementAndGet()
                if (isTail) {
                    kuwoCooledTailProbeTotal.incrementAndGet()
                }
                val candOutcomes = ArrayList<SourceOutcomeCategory>()
                val res = resolveKuwoById(
                    trackId,
                    expectedDurationMs,
                    rejectedUrl,
                    observedOutcomes = candOutcomes,
                    forceAudioProbe = isTail
                )
                observed.addAll(candOutcomes)
                if (res == null) {
                    if (isEligibleForKuwoHardRejectDemotion(candOutcomes)) {
                        hardRejectedRids.add(trackId.rid)
                        continue
                    }
                    break
                }
                if (isCurrentWorkerCancelled()) throw InterruptedException()
                clearKuwoDemotionForTrack(identity)
                if (identity != null) {
                    crossPlatformIdStore?.recordPendingCandidate(res.url, identity, trackId, expectedDurationMs, clearGen)
                }
                recordIdMappingEvent(TargetPlatform.KUWO.key, IdMappingHitType.KEYWORD_SEARCH)
                if (isTail) {
                    kuwoCooledTailWinTotal.incrementAndGet()
                }
                return res
            }
        }
        if (!isCurrentWorkerCancelled() &&
            workerCtx?.isExternallyCancelled?.invoke() != true &&
            hardRejectedRids.isNotEmpty()
        ) {
            recordKuwoHardRejectedRids(identity, hardRejectedRids, demotionGen, clearGen)
        }
        setWorkerOutcome(selectAggregatedOutcome(observed))
        return null
    }

    private fun searchKugou(
        keyword: String,
        songName: String,
        artists: String,
        expectedDurationMs: Long = 0L,
        rejectedUrl: String? = null,
        allowKugouStdHashDowngrade: Boolean = false,
        identity: TrackIdentity? = null
    ): UnblockResult? {
        fun safeStr(obj: JsonObject?, key: String): String {
            val el = obj?.get(key) ?: return ""
            if (el.isJsonNull || !el.isJsonPrimitive) return ""
            val prim = el.asJsonPrimitive
            return if (prim.isString || prim.isNumber) runCatching { prim.asString.trim() }.getOrDefault("") else ""
        }

        fun safeInt(obj: JsonObject?, key: String): Int? {
            val el = obj?.get(key) ?: return null
            if (el.isJsonNull || !el.isJsonPrimitive) return null
            val prim = el.asJsonPrimitive
            return when {
                prim.isNumber -> runCatching { prim.asString.trim().toIntOrNull() }.getOrNull()
                prim.isString -> runCatching { prim.asString.trim().toIntOrNull() }.getOrNull()
                else -> null
            }
        }

        fun strictNonEmptyString(obj: JsonObject?, key: String): String? {
            val el = obj?.get(key) ?: return null
            if (el.isJsonNull || !el.isJsonPrimitive) return null
            val prim = el.asJsonPrimitive
            if (!prim.isString) return null
            return runCatching { prim.asString.trim() }.getOrNull()?.takeIf { it.isNotEmpty() }
        }

        fun safeBoolFlag(obj: JsonObject?, key: String): Boolean {
            val el = obj?.get(key) ?: return false
            if (el.isJsonNull || !el.isJsonPrimitive) return false
            val prim = el.asJsonPrimitive
            return when {
                prim.isBoolean -> runCatching { prim.asBoolean }.getOrDefault(false)
                prim.isNumber -> runCatching { prim.asInt != 0 }.getOrDefault(false)
                prim.isString -> {
                    val s = runCatching { prim.asString.trim() }.getOrDefault("")
                    s == "1" || s.equals("true", ignoreCase = true)
                }
                else -> false
            }
        }

        fun safeObj(obj: JsonObject?, key: String): JsonObject? =
            obj?.get(key)?.takeIf { it.isJsonObject }?.asJsonObject

        fun extractHttpUrls(el: JsonElement?): List<String> {
            if (el == null || el.isJsonNull) return emptyList()
            val out = LinkedHashSet<String>()
            fun accept(raw: String) {
                val u = raw.trim()
                if (u.startsWith("http://", ignoreCase = true) || u.startsWith("https://", ignoreCase = true)) {
                    out.add(u)
                }
            }
            when {
                el.isJsonPrimitive && el.asJsonPrimitive.isString -> {
                    runCatching { el.asString }.getOrNull()?.let(::accept)
                }
                el.isJsonArray -> {
                    for (item in el.asJsonArray) {
                        if (item != null && item.isJsonPrimitive && item.asJsonPrimitive.isString) {
                            runCatching { item.asString }.getOrNull()?.let(::accept)
                        }
                    }
                }
            }
            return out.toList()
        }

        fun isExplicitEmptyUrlField(el: JsonElement?): Boolean {
            if (el == null || el.isJsonNull) return true
            if (el.isJsonPrimitive && el.asJsonPrimitive.isString) {
                return runCatching { el.asString.isBlank() }.getOrDefault(false)
            }
            if (el.isJsonArray) {
                return el.asJsonArray.all { item ->
                    item == null || item.isJsonNull ||
                        (item.isJsonPrimitive && item.asJsonPrimitive.isString &&
                            runCatching { item.asString.isBlank() }.getOrDefault(false))
                }
            }
            return false
        }

        fun isUnrestrictedIntFlag(obj: JsonObject?, key: String): Boolean {
            val el = obj?.get(key)
            if (el == null || el.isJsonNull) return true
            val parsed = safeInt(obj, key) ?: return false
            return parsed == 0
        }

        fun isUnrestrictedBoolFalseFlag(obj: JsonObject?, key: String): Boolean {
            val el = obj?.get(key)
            if (el == null || el.isJsonNull) return true
            if (!el.isJsonPrimitive) return false
            val prim = el.asJsonPrimitive
            return when {
                prim.isBoolean -> !runCatching { prim.asBoolean }.getOrDefault(true)
                prim.isNumber -> runCatching { prim.asInt == 0 }.getOrDefault(false)
                prim.isString -> {
                    val s = runCatching { prim.asString.trim() }.getOrDefault("")
                    s.isEmpty() || s == "0" || s.equals("false", ignoreCase = true)
                }
                else -> false
            }
        }

        fun isTransParamUnrestricted(obj: JsonObject?): Boolean {
            val el = obj?.get("trans_param") ?: return true
            if (el.isJsonNull) return true
            if (!el.isJsonObject) return false
            val tp = el.asJsonObject
            return isUnrestrictedIntFlag(tp, "pay_block_tpl") &&
                isUnrestrictedIntFlag(tp, "musicpack_advance")
        }

        fun isKugouObjUnrestrictedForDowngrade(obj: JsonObject): Boolean {
            val hasPrivEl = obj.get("has_privilege")
            if (hasPrivEl != null && !hasPrivEl.isJsonNull && !safeBoolFlag(obj, "has_privilege")) {
                return false
            }
            return isUnrestrictedIntFlag(obj, "privilege") &&
                isUnrestrictedIntFlag(obj, "pay_type") &&
                isUnrestrictedIntFlag(obj, "pay_type_320") &&
                isUnrestrictedIntFlag(obj, "fail_process") &&
                isUnrestrictedIntFlag(obj, "fail_process_320") &&
                isUnrestrictedIntFlag(obj, "price") &&
                isUnrestrictedIntFlag(obj, "price_320") &&
                isUnrestrictedIntFlag(obj, "pkg_price") &&
                isUnrestrictedIntFlag(obj, "pkg_price_320") &&
                isUnrestrictedBoolFalseFlag(obj, "is_free_part") &&
                isUnrestrictedBoolFalseFlag(obj, "forbid_seek") &&
                isTransParamUnrestricted(obj)
        }

        fun sanitizeHash(raw: String): String {
            val norm = raw.trim().lowercase(Locale.ROOT)
            return if (SAFE_KUGOU_HASH_REGEX.matches(norm) && !EMPTY_LOOKUP_ID.matches(norm)) norm else ""
        }

        fun sanitizeAlbumId(raw: String): String {
            val trimmed = raw.trim()
            return if (SAFE_KUGOU_ALBUM_ID_REGEX.matches(trimmed)) trimmed else ""
        }

        fun remainingBudgetMs(): Long {
            val ctx = activeWorkerContext.get() ?: return Long.MAX_VALUE
            return ctx.deadlineMs - clockMs()
        }

        fun fetchKugouItems(queryText: String, pageSize: Int): Pair<SourceOutcomeCategory?, List<JsonObject>> {
            val q = enc(queryText)
            val searchUrl =
                "https://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=$q&page=1&pagesize=$pageSize&showtype=1"
            val body = httpGetText(searchUrl, mapOf("User-Agent" to DEFAULT_UA))
                ?: return (activeWorkerContext.get()?.lastHttpOutcome?.get() ?: SourceOutcomeCategory.HTTP_EMPTY) to emptyList()
            val root = runCatching { JsonParser.parseString(body).asJsonObject }.getOrNull()
                ?: return SourceOutcomeCategory.PARSE_ERROR to emptyList()
            val info = safeObj(root, "data")?.get("info")?.takeIf { it.isJsonArray }?.asJsonArray
                ?: return SourceOutcomeCategory.SEARCH_EMPTY to emptyList()
            if (info.size() == 0) return SourceOutcomeCategory.SEARCH_EMPTY to emptyList()
            val items = (0 until minOf(pageSize, info.size())).mapNotNull { idx ->
                info[idx]?.takeIf { it.isJsonObject }?.asJsonObject
            }
            return (if (items.isEmpty()) SourceOutcomeCategory.SEARCH_EMPTY else null) to items
        }

        fun kugouItemHash(obj: JsonObject): String {
            val h320 = sanitizeHash(safeStr(obj, "320hash"))
            if (h320.isNotEmpty()) return h320
            return sanitizeHash(safeStr(obj, "hash"))
        }

        fun extractKugouCandidate(obj: JsonObject): TrackCandidate {
            val original = safeStr(obj, "songname_original")
            val displayed = safeStr(obj, "songname")
            // songname_original can omit the performance label shown in songname.
            val title = when {
                original.isBlank() -> displayed.ifBlank { safeStr(obj, "filename") }
                displayed != original && displayed.isNotBlank() &&
                    (AutomaticRecordingVersion.tags(displayed).isNotEmpty() ||
                        AutomaticRecordingVersion.credits(displayed, "").guests.isNotEmpty()) -> displayed
                else -> original
            }
            val artistStr = safeStr(obj, "singername")
            val durMs = parseDurationFromJson(obj, "duration", "timelength")
            return TrackCandidate(title = title, artists = artistStr, durationMs = durMs)
        }

        val (round1Err, round1Items) = fetchKugouItems(keyword, MAX_SEARCH_CANDIDATES)
        if (round1Err != null && round1Err != SourceOutcomeCategory.SEARCH_EMPTY) {
            setWorkerOutcome(round1Err)
            return null
        }

        val seenHashes = LinkedHashSet<String>()
        round1Items.mapNotNullTo(seenHashes) { kugouItemHash(it).takeIf { h -> h.isNotEmpty() } }
        val round1Ranked = if (round1Items.isNotEmpty()) {
            val res = rankCandidatesWithDiagnostics(round1Items, songName, artists, expectedDurationMs,
                requireSameRecording = true, extractor = ::extractKugouCandidate)
            mergeWorkerRejections(res.rejectionCounts, round1Items.size)
            res.ranked
        } else {
            emptyList()
        }

        val round1HasUsableId = round1Ranked.any { kugouItemHash(it.item).isNotEmpty() }
        val candidatesToProbe = if (round1HasUsableId) {
            round1Ranked
        } else {
            val round1Outcome = when {
                round1Items.isEmpty() -> SourceOutcomeCategory.SEARCH_EMPTY
                round1Ranked.isEmpty() -> SourceOutcomeCategory.CANDIDATES_FILTERED
                else -> SourceOutcomeCategory.URL_EMPTY_OR_INVALID
            }
            fun failRound1(): UnblockResult? {
                if (round1Outcome == SourceOutcomeCategory.URL_EMPTY_OR_INVALID) {
                    recordWorkerFailureDetail(KugouFailureDetail.INVALID_IDENTIFIER)
                }
                setWorkerOutcome(round1Outcome)
                return null
            }
            val secondaryQuery = if (canRunSecondarySearch()) {
                TrackSearchStrategy.buildSecondarySearchQuery(keyword, songName, artists)
            } else null
            if (secondaryQuery != null && activeWorkerContext.get()?.secondarySearchAttempted?.compareAndSet(false, true) == true) {
                val (secErr, secItems) = fetchKugouItems(secondaryQuery, MAX_SECONDARY_SEARCH_CANDIDATES)
                if (secErr != null && secErr != SourceOutcomeCategory.SEARCH_EMPTY) {
                    if (secErr == SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR) {
                        recordWorkerFailureDetail(KugouFailureDetail.RATE_LIMITED)
                        setWorkerOutcome(secErr)
                        return null
                    }
                    return failRound1()
                }
                val deduped = secItems.filter { obj ->
                    val h = kugouItemHash(obj)
                    h.isEmpty() || seenHashes.add(h)
                }
                if (deduped.isNotEmpty()) {
                    val secRes = rankCandidatesWithDiagnostics(deduped, songName, artists, expectedDurationMs,
                        allowVersionFallback = false, strictSecondaryMatch = true, requireSameRecording = true,
                        extractor = ::extractKugouCandidate)
                    mergeWorkerRejections(secRes.rejectionCounts, deduped.size)
                    secRes.ranked
                } else {
                    return failRound1()
                }
            } else {
                return failRound1()
            }
        }
        if (candidatesToProbe.isEmpty()) {
            setWorkerOutcome(SourceOutcomeCategory.CANDIDATES_FILTERED)
            return null
        }

        data class DeferredStdHashFallback(
            val stdHash: String,
            val albumId: String,
            val searchCandidate: TrackCandidate
        )
        data class KugouHashResolveAttempt(
            val result: UnblockResult?,
            val allowDeferredStdHash: Boolean,
            val abortRateLimit: Boolean = false,
            val abortApiBusinessReject: Boolean = false
        )

        fun isEndpointLevelKugouBusinessRejection(status: Int?, errCode: Int?, playJson: JsonObject): Boolean {
            val statusEl = playJson.get("status")
            val errCodeEl = playJson.get("err_code")
            if (statusEl == null || !statusEl.isJsonPrimitive || !statusEl.asJsonPrimitive.isNumber) return false
            if (errCodeEl == null || !errCodeEl.isJsonPrimitive || !errCodeEl.asJsonPrimitive.isNumber) return false
            if (status != 0 || errCode != 30020) return false
            val dataObj = safeObj(playJson, "data") ?: return false
            return strictNonEmptyString(dataObj, "SSA-CODE") != null &&
                strictNonEmptyString(dataObj, "SSA-HMID") != null
        }

        fun recordProbeFailureDetail(probeErr: SourceOutcomeCategory, probeHttpCode: Int) {
            when {
                probeHttpCode == 429 -> recordWorkerFailureDetail(KugouFailureDetail.RATE_LIMITED)
                probeErr == SourceOutcomeCategory.AUDIO_REJECTED_DURATION ->
                    recordWorkerFailureDetail(KugouFailureDetail.TRIAL_OR_DURATION_REJECTED)
                probeErr == SourceOutcomeCategory.TIMEOUT ||
                    probeErr == SourceOutcomeCategory.NETWORK_ERROR ||
                    probeErr == SourceOutcomeCategory.HTTP_EMPTY ||
                    probeErr == SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR ->
                    recordWorkerFailureDetail(KugouFailureDetail.HTTP_OR_NETWORK_ERROR)
                else -> recordWorkerFailureDetail(KugouFailureDetail.AUDIO_REJECTED)
            }
        }

        val observed = ArrayList<SourceOutcomeCategory>()
        val probedHashes = LinkedHashSet<String>()
        var deferredStdHash: DeferredStdHashFallback? = null
        var rateLimitedAborted = false
        var apiBusinessRejectedAborted = false
        val rejectedNormalized = rejectedUrl?.trim()?.takeIf { it.isNotEmpty() }

        fun resolveKugouHash(
            hash: String,
            albumId: String,
            searchCandidate: TrackCandidate,
            defaultKbps: Int,
            forceAudioProbe: Boolean,
            canConsiderStdHashDowngrade: Boolean
        ): KugouHashResolveAttempt {
            if (isCurrentWorkerCancelled() || activeWorkerContext.get()?.isExternallyCancelled?.invoke() == true) {
                throw InterruptedException()
            }
            val encodedHash = enc(hash)
            val encodedAlbumId = enc(albumId)
            val playApi =
                "https://wwwapi.kugou.com/yy/index.php?r=play/getdata&hash=$encodedHash&album_id=$encodedAlbumId&mid=1"
            val playBody = httpGetText(
                playApi,
                mapOf(
                    "User-Agent" to DEFAULT_UA,
                    "Cookie" to "kg_mid=2333; kg_dfid=2333"
                )
            ) ?: run {
                val httpErr = activeWorkerContext.get()?.lastHttpOutcome?.get() ?: SourceOutcomeCategory.HTTP_EMPTY
                val httpCode = activeWorkerContext.get()?.lastHttpCode?.get() ?: 0
                observed.add(httpErr)
                if (httpCode == 429) {
                    recordWorkerFailureDetail(KugouFailureDetail.RATE_LIMITED)
                    return KugouHashResolveAttempt(null, false, abortRateLimit = true)
                }
                recordWorkerFailureDetail(KugouFailureDetail.HTTP_OR_NETWORK_ERROR)
                return KugouHashResolveAttempt(null, false)
            }
            val playJson = runCatching { JsonParser.parseString(playBody).asJsonObject }.getOrNull() ?: run {
                recordWorkerFailureDetail(KugouFailureDetail.MISSING_OR_MALFORMED_DATA)
                observed.add(SourceOutcomeCategory.PARSE_ERROR)
                return KugouHashResolveAttempt(null, false)
            }
            val statusEl = playJson.get("status")
            val errCodeEl = playJson.get("err_code")
            val status = safeInt(playJson, "status")
            val errCode = safeInt(playJson, "err_code")
            val statusMalformed = statusEl != null && !statusEl.isJsonNull && status == null
            val errCodeMalformed = errCodeEl != null && !errCodeEl.isJsonNull && errCode == null
            if (errCode == 429) {
                recordWorkerFailureDetail(KugouFailureDetail.RATE_LIMITED)
                observed.add(SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR)
                return KugouHashResolveAttempt(null, false, abortRateLimit = true)
            }
            if (statusMalformed || errCodeMalformed) {
                recordWorkerFailureDetail(KugouFailureDetail.MISSING_OR_MALFORMED_DATA)
                observed.add(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
                return KugouHashResolveAttempt(null, false)
            }
            if ((status != null && status != 1) || (errCode != null && errCode != 0)) {
                val isEndpointReject = isEndpointLevelKugouBusinessRejection(status, errCode, playJson)
                if (isEndpointReject) {
                    recordKugouEndpointBusinessRejectionForPrefetchYield(
                        trackKey = identity?.storageKey,
                        speculativeEpoch = activeWorkerContext.get()?.speculativePrefetchEpoch
                    )
                }
                recordWorkerFailureDetail(
                    if (isEndpointReject) KugouFailureDetail.API_BUSINESS_REJECTED
                    else KugouFailureDetail.BUSINESS_REJECTED
                )
                observed.add(SourceOutcomeCategory.UNAUTHORIZED_OR_NOT_FOUND)
                return KugouHashResolveAttempt(null, false, abortApiBusinessReject = isEndpointReject)
            }
            val data = safeObj(playJson, "data") ?: run {
                recordWorkerFailureDetail(KugouFailureDetail.MISSING_OR_MALFORMED_DATA)
                observed.add(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
                return KugouHashResolveAttempt(null, false)
            }
            if (safeBoolFlag(data, "is_free_part")) {
                recordWorkerFailureDetail(KugouFailureDetail.TRIAL_OR_DURATION_REJECTED)
                observed.add(SourceOutcomeCategory.AUDIO_REJECTED_DURATION)
                return KugouHashResolveAttempt(null, false)
            }
            val dataPrivilege = safeInt(data, "privilege")
            val dataPayType = safeInt(data, "pay_type")
            if ((dataPrivilege != null && (dataPrivilege == 5 || dataPrivilege >= 10)) || dataPayType == 3) {
                recordWorkerFailureDetail(KugouFailureDetail.PERMISSION_RESTRICTED)
                observed.add(SourceOutcomeCategory.UNAUTHORIZED_OR_NOT_FOUND)
                return KugouHashResolveAttempt(null, false)
            }
            val resolvedDurMs = parseDurationFromJson(data, "timelength", "duration")
            if (expectedDurationMs >= KUWO_PRIMARY_STRICT_DURATION_MIN_EXPECTED_MS && resolvedDurMs > 0L) {
                val isShortTrial = resolvedDurMs * 100L < expectedDurationMs * 55L
                val isDurMismatch = abs(resolvedDurMs - expectedDurationMs) > KUWO_PRIMARY_MAX_DURATION_DIFF_MS
                if (isShortTrial || isDurMismatch) {
                    recordWorkerFailureDetail(KugouFailureDetail.TRIAL_OR_DURATION_REJECTED)
                    observed.add(SourceOutcomeCategory.AUDIO_REJECTED_DURATION)
                    return KugouHashResolveAttempt(null, false)
                }
            }
            val dataTitle = safeStr(data, "song_name")
            if (dataTitle.isNotBlank()) {
                val dataArtist = safeStr(data, "author_name").ifBlank { searchCandidate.artists }
                val dataEval = evaluateCandidateMatch(
                    targetTitle = songName,
                    targetArtists = artists,
                    expectedDurationMs = expectedDurationMs,
                    candidateTitle = dataTitle,
                    candidateArtists = dataArtist,
                    candidateDurationMs = if (resolvedDurMs > 0L) resolvedDurMs else searchCandidate.durationMs,
                    allowVersionFallback = false,
                    strictSecondaryMatch = true
                )
                if (dataEval.hasVersionPenalty || dataEval.score < MIN_CANDIDATE_PASS_SCORE) {
                    recordWorkerFailureDetail(KugouFailureDetail.AUDIO_REJECTED)
                    observed.add(SourceOutcomeCategory.AUDIO_REJECTED_CONTENT)
                    return KugouHashResolveAttempt(null, false)
                }
            }

            val primaryUrlEl = data.get("play_url")
            val backupUrlEl = data.get("play_backup_url")
            val primaryUrl = extractHttpUrls(primaryUrlEl).firstOrNull()
            val backupUrls = extractHttpUrls(backupUrlEl)
            val bitrate = (safeInt(data, "bitrate")?.takeIf { it in 32..2000 } ?: defaultKbps) * 1000
            val excludedUrls = LinkedHashSet<String>()
            if (rejectedNormalized != null) excludedUrls.add(rejectedNormalized)
            val primaryEffectiveSkipProbe = if (forceAudioProbe) false else (activeWorkerContext.get()?.skipProbe == true)

            var allowBackup = false
            var primaryMissingOrRejected = false
            var primaryWasExcluded = false
            if (primaryUrl != null) {
                if (primaryUrl in excludedUrls) {
                    primaryMissingOrRejected = true
                    primaryWasExcluded = true
                    allowBackup = true
                } else {
                    excludedUrls.add(primaryUrl)
                    if (isCurrentWorkerCancelled() || activeWorkerContext.get()?.isExternallyCancelled?.invoke() == true) {
                        throw InterruptedException()
                    }
                    if (validateCandidateAudioUrl(primaryUrl, expectedDurationMs, bitrate, skipProbe = primaryEffectiveSkipProbe)) {
                        return KugouHashResolveAttempt(UnblockResult(url = primaryUrl, br = bitrate, platform = "kugou"), false)
                    }
                    val probeErr = activeWorkerContext.get()?.lastProbeOutcome?.get()
                        ?: SourceOutcomeCategory.AUDIO_REJECTED_CONTENT
                    val probeHttpCode = activeWorkerContext.get()?.lastProbeHttpCode?.get() ?: 0
                    observed.add(probeErr)
                    recordProbeFailureDetail(probeErr, probeHttpCode)
                    if (probeHttpCode == 429) {
                        return KugouHashResolveAttempt(null, false, abortRateLimit = true)
                    }
                    allowBackup = when (probeErr) {
                        SourceOutcomeCategory.AUDIO_REJECTED_CONTENT,
                        SourceOutcomeCategory.NETWORK_ERROR,
                        SourceOutcomeCategory.TIMEOUT -> true
                        SourceOutcomeCategory.UNAUTHORIZED_OR_NOT_FOUND ->
                            probeHttpCode == 404 || probeHttpCode == 410
                        else -> false
                    }
                }
            } else {
                primaryMissingOrRejected = true
                allowBackup = true
            }

            val backupUrl = if (allowBackup) backupUrls.firstOrNull { it !in excludedUrls } else null
            if (backupUrl != null) {
                if (isCurrentWorkerCancelled() || activeWorkerContext.get()?.isExternallyCancelled?.invoke() == true) {
                    throw InterruptedException()
                }
                if (remainingBudgetMs() >= MIN_KUGOU_BACKUP_PROBE_BUDGET_MS) {
                    if (validateCandidateAudioUrl(backupUrl, expectedDurationMs, bitrate, skipProbe = false)) {
                        return KugouHashResolveAttempt(UnblockResult(url = backupUrl, br = bitrate, platform = "kugou"), false)
                    }
                    val backupProbeErr = activeWorkerContext.get()?.lastProbeOutcome?.get()
                        ?: SourceOutcomeCategory.AUDIO_REJECTED_CONTENT
                    val backupProbeHttpCode = activeWorkerContext.get()?.lastProbeHttpCode?.get() ?: 0
                    observed.add(backupProbeErr)
                    recordProbeFailureDetail(backupProbeErr, backupProbeHttpCode)
                    return KugouHashResolveAttempt(null, false, abortRateLimit = (backupProbeHttpCode == 429))
                }
            }

            val bothFieldsExplicitEmpty =
                isExplicitEmptyUrlField(primaryUrlEl) && isExplicitEmptyUrlField(backupUrlEl)
            val dataUnrestricted = isKugouObjUnrestrictedForDowngrade(data)
            if (primaryMissingOrRejected) {
                observed.add(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
                when {
                    primaryWasExcluded -> recordWorkerFailureDetail(KugouFailureDetail.AUDIO_REJECTED)
                    !bothFieldsExplicitEmpty -> recordWorkerFailureDetail(KugouFailureDetail.MISSING_OR_MALFORMED_DATA)
                    !dataUnrestricted -> recordWorkerFailureDetail(KugouFailureDetail.PERMISSION_RESTRICTED)
                    status == 1 && errCode == 0 -> recordWorkerFailureDetail(KugouFailureDetail.VALID_EMPTY_LINK)
                    else -> recordWorkerFailureDetail(KugouFailureDetail.MISSING_OR_MALFORMED_DATA)
                }
            }
            val explicitOkEmptyLinks =
                canConsiderStdHashDowngrade &&
                    primaryUrl == null &&
                    backupUrls.isEmpty() &&
                    bothFieldsExplicitEmpty &&
                    status == 1 &&
                    errCode == 0 &&
                    dataUnrestricted
            return KugouHashResolveAttempt(null, explicitOkEmptyLinks)
        }

        var probed = 0
        for (candidate in candidatesToProbe) {
            if (probed >= MAX_PROBING_CANDIDATES) break
            val obj = candidate.item
            val hash320 = sanitizeHash(safeStr(obj, "320hash"))
            val hashStd = sanitizeHash(safeStr(obj, "hash"))
            val hash = hash320.ifEmpty { hashStd }.takeIf { it.isNotEmpty() } ?: run {
                recordWorkerFailureDetail(KugouFailureDetail.INVALID_IDENTIFIER)
                observed.add(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
                continue
            }
            if (!probedHashes.add(hash)) continue
            probed++
            val albumId = sanitizeAlbumId(safeStr(obj, "album_id"))
            val candInfo = extractKugouCandidate(obj)
            val isUsing320 = hash320.isNotEmpty() && hash == hash320
            val distinctStdHash = if (isUsing320 && hashStd.isNotEmpty() && hashStd != hash320) hashStd else ""
            val itemUnrestricted = isKugouObjUnrestrictedForDowngrade(obj)
            val strictItemMatch = if (
                allowKugouStdHashDowngrade &&
                distinctStdHash.isNotEmpty() &&
                itemUnrestricted &&
                deferredStdHash == null
            ) {
                val ev = evaluateCandidateMatch(
                    targetTitle = songName,
                    targetArtists = artists,
                    expectedDurationMs = expectedDurationMs,
                    candidateTitle = candInfo.title,
                    candidateArtists = candInfo.artists,
                    candidateDurationMs = candInfo.durationMs,
                    allowVersionFallback = false,
                    strictSecondaryMatch = true
                )
                ev.score >= MIN_CANDIDATE_PASS_SCORE &&
                    !ev.hasVersionPenalty &&
                    ev.titleCoreReliable &&
                    (artists.isBlank() || ev.artistReliable) &&
                    ev.durationWithinTolerance
            } else {
                false
            }

            val attempt = resolveKugouHash(
                hash = hash,
                albumId = albumId,
                searchCandidate = candInfo,
                defaultKbps = if (isUsing320) 320 else 128,
                forceAudioProbe = false,
                canConsiderStdHashDowngrade = strictItemMatch
            )
            if (attempt.result != null) {
                return attempt.result
            }
            if (attempt.abortRateLimit) {
                rateLimitedAborted = true
                break
            }
            if (attempt.abortApiBusinessReject) {
                apiBusinessRejectedAborted = true
                break
            }
            if (attempt.allowDeferredStdHash && deferredStdHash == null && distinctStdHash.isNotEmpty()) {
                deferredStdHash = DeferredStdHashFallback(
                    stdHash = distinctStdHash,
                    albumId = albumId,
                    searchCandidate = candInfo
                )
            }
        }

        // Phase 2: at most one same-entry standard-hash fallback strictly within MAX_PROBING_CANDIDATES,
        // strictly gated by opt-in automatic playback mode, after normal primary candidates have had priority,
        // never during cooldown or after fault/rate-limit/endpoint-rejection.
        val deferred = deferredStdHash
        val nonRetryableForStdHash = setOf(
            SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR,
            SourceOutcomeCategory.UNAUTHORIZED_OR_NOT_FOUND,
            SourceOutcomeCategory.TIMEOUT,
            SourceOutcomeCategory.NETWORK_ERROR,
            SourceOutcomeCategory.CANCELLED
        )
        if (allowKugouStdHashDowngrade &&
            !rateLimitedAborted &&
            !apiBusinessRejectedAborted &&
            deferred != null &&
            probed < MAX_PROBING_CANDIDATES &&
            !healthTracker.isCoolingDown("kugou") &&
            observed.none { it in nonRetryableForStdHash } &&
            !isCurrentWorkerCancelled() &&
            activeWorkerContext.get()?.isExternallyCancelled?.invoke() != true &&
            remainingBudgetMs() >= MIN_KUGOU_STD_HASH_BUDGET_MS &&
            probedHashes.add(deferred.stdHash)
        ) {
            probed++
            val stdAttempt = resolveKugouHash(
                hash = deferred.stdHash,
                albumId = deferred.albumId,
                searchCandidate = deferred.searchCandidate,
                defaultKbps = 128,
                forceAudioProbe = true,
                canConsiderStdHashDowngrade = false
            )
            if (stdAttempt.result != null) {
                return stdAttempt.result
            }
            if (stdAttempt.abortRateLimit) {
                rateLimitedAborted = true
            } else if (stdAttempt.abortApiBusinessReject) {
                apiBusinessRejectedAborted = true
            }
        }

        setWorkerOutcome(
            when {
                rateLimitedAborted -> SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR
                apiBusinessRejectedAborted -> SourceOutcomeCategory.UNAUTHORIZED_OR_NOT_FOUND
                else -> selectAggregatedOutcome(observed)
            }
        )
        return null
    }

    internal fun resolveMiguById(
        trackId: MiguTrackId,
        expectedDurationMs: Long = 0L,
        rejectedUrl: String? = null,
        fastIdBudget: Boolean = false,
        lookupDeadlineMs: Long = Long.MAX_VALUE,
        timeoutOverride: AtomicBoolean? = null,
        observedOutcomes: MutableList<SourceOutcomeCategory>? = null,
        resolvedDurationOut: AtomicLong? = null,
        searchDurationMs: Long = 0L,
        searchItem: JsonObject? = null,
        probedUrls: MutableSet<String> = HashSet()
    ): UnblockResult? {
        val valid = MiguGuestPlanner.normalizeTrackId(trackId) ?: run {
            observedOutcomes?.add(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
            return null
        }
        if (isCurrentWorkerCancelled()) throw InterruptedException()
        val encodedCopyrightId = enc(valid.copyrightId)
        val urlApi =
            "https://c.musicapp.migu.cn/MIGUM2.0/v1.0/content/resourceinfo.do?copyrightId=$encodedCopyrightId&resourceType=2"
        val urlBody = httpGetText(
            urlApi,
            mapOf("User-Agent" to DEFAULT_UA),
            fastIdBudget = fastIdBudget,
            timeoutOverride = timeoutOverride
        )
        if (urlBody == null) {
            if (isMiguKnownDurationMismatch(expectedDurationMs, 0L, searchDurationMs)) {
                observedOutcomes?.add(SourceOutcomeCategory.AUDIO_REJECTED_DURATION)
            } else {
                observedOutcomes?.add(activeWorkerContext.get()?.lastHttpOutcome?.get() ?: SourceOutcomeCategory.HTTP_EMPTY)
            }
            return null
        }
        val uRoot = runCatching { JsonParser.parseString(urlBody).asJsonObject }.getOrNull() ?: run {
            observedOutcomes?.add(SourceOutcomeCategory.PARSE_ERROR)
            return null
        }
        val plan = when (
            val planRes = MiguGuestPlanner.planResourcePlayback(
                trackId = valid,
                searchObj = searchItem,
                infoRoot = uRoot,
                expectedDurationMs = expectedDurationMs,
                searchDurationMs = searchDurationMs
            )
        ) {
            is MiguGuestPlanner.ResourcePlanResult.Rejected -> {
                if (planRes.resolvedDurationMs > 0L) {
                    resolvedDurationOut?.set(planRes.resolvedDurationMs)
                }
                observedOutcomes?.add(planRes.category)
                return null
            }
            is MiguGuestPlanner.ResourcePlanResult.Ok -> {
                if (planRes.plan.resolvedDurationMs > 0L) {
                    resolvedDurationOut?.set(planRes.plan.resolvedDurationMs)
                }
                planRes.plan
            }
        }

        for (cand in plan.candidates) {
            if (isCurrentWorkerCancelled()) throw InterruptedException()
            if (fastIdBudget && clockMs() >= lookupDeadlineMs) {
                observedOutcomes?.add(SourceOutcomeCategory.TIMEOUT)
                return null
            }
            if (!cand.url.startsWith("http") || cand.url == rejectedUrl) {
                observedOutcomes?.add(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
                continue
            }
            if (!probedUrls.add(cand.url)) continue
            val probedBytes = AtomicLong(-1L)
            if (validateCandidateAudioUrl(
                    cand.url,
                    expectedDurationMs,
                    MiguGuestPlanner.MIGU_PROBE_BITRATE_FLOOR_BPS,
                    probedTotalBytesOut = probedBytes,
                    forceProbe = true
                )
            ) {
                val totalBytes = probedBytes.get().takeIf { it > 0L }
                val mappedBr = MiguGuestPlanner.resolveMappedBitrateBps(
                    probedTotalBytes = totalBytes,
                    pqSize = plan.pqSize,
                    hqSize = plan.hqSize,
                    candidate = cand
                )
                if (mappedBr in 0 until MiguGuestPlanner.MIGU_PROBE_BITRATE_FLOOR_BPS &&
                    activeWorkerContext.get()?.skipProbe == true
                ) {
                    rebindRecentStrictProbeBitrate(
                        url = cand.url,
                        expectedDurationMs = expectedDurationMs,
                        fromBitrate = MiguGuestPlanner.MIGU_PROBE_BITRATE_FLOOR_BPS,
                        toBitrate = mappedBr
                    )
                }
                return UnblockResult(
                    url = cand.url,
                    br = mappedBr,
                    size = totalBytes ?: cand.expectedSize,
                    platform = "migu"
                )
            } else {
                observedOutcomes?.add(activeWorkerContext.get()?.lastProbeOutcome?.get() ?: SourceOutcomeCategory.AUDIO_REJECTED_CONTENT)
            }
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
                val directResolvedDur = AtomicLong(0L)
                val directRes = resolveMiguById(
                    trackId = remembered,
                    expectedDurationMs = expectedDurationMs,
                    rejectedUrl = rejectedUrl,
                    fastIdBudget = true,
                    lookupDeadlineMs = directDeadlineMs,
                    timeoutOverride = directTimeoutSeen,
                    resolvedDurationOut = directResolvedDur
                )
                val directDurationMismatch = isMiguKnownDurationMismatch(
                    expectedDurationMs,
                    directResolvedDur.get(),
                    0L
                )
                if (directRes != null && !directDurationMismatch) {
                    if (isCurrentWorkerCancelled()) throw InterruptedException()
                    recordIdMappingEvent(TargetPlatform.MIGU.key, IdMappingHitType.ID_MAP_HIT)
                    return directRes
                }
                if (isCurrentWorkerCancelled()) throw InterruptedException()
                val timedOutOrBudgetExhausted = directTimeoutSeen.get() || clockMs() >= directDeadlineMs
                if ((!timedOutOrBudgetExhausted || directDurationMismatch) &&
                    idStore.evict(identity, TargetPlatform.MIGU, clearGen)
                ) {
                    recordIdMappingEvent(TargetPlatform.MIGU.key, IdMappingHitType.EVICTED)
                }
                recordIdMappingEvent(TargetPlatform.MIGU.key, IdMappingHitType.ID_MAP_FALLBACK)
                activeWorkerContext.get()?.lastHttpOutcome?.set(null)
                activeWorkerContext.get()?.lastProbeOutcome?.set(null)
            }
        }

        fun fetchMiguItems(queryText: String, pageSize: Int): Pair<SourceOutcomeCategory?, List<JsonObject>> {
            val q = enc(queryText)
            val searchUrl =
                "https://pd.musicapp.migu.cn/MIGUM3.0/v1.0/content/search_all.do?text=$q&pageNo=1&pageSize=$pageSize&searchSwitch=%7B%22song%22%3A1%7D"
            val body = httpGetText(
                searchUrl,
                mapOf(
                    "User-Agent" to DEFAULT_UA,
                    "Referer" to "https://m.music.migu.cn/",
                    "channel" to "0140210"
                )
            ) ?: return (activeWorkerContext.get()?.lastHttpOutcome?.get() ?: SourceOutcomeCategory.HTTP_EMPTY) to emptyList()
            val root = runCatching { JsonParser.parseString(body).asJsonObject }.getOrNull()
                ?: return SourceOutcomeCategory.PARSE_ERROR to emptyList()
            if (!MiguGuestPlanner.isSuccessResponse(root)) {
                return SourceOutcomeCategory.UNAUTHORIZED_OR_NOT_FOUND to emptyList()
            }
            val resultList = root.getAsJsonObject("songResultData")?.getAsJsonArray("result")
                ?: return SourceOutcomeCategory.SEARCH_EMPTY to emptyList()
            if (resultList.size() == 0) return SourceOutcomeCategory.SEARCH_EMPTY to emptyList()
            val items = (0 until minOf(pageSize, resultList.size())).mapNotNull { idx ->
                runCatching { resultList[idx].asJsonObject }.getOrNull()
            }
            return (if (items.isEmpty()) SourceOutcomeCategory.SEARCH_EMPTY else null) to items
        }

        fun parseMiguId(obj: JsonObject): MiguTrackId? = MiguGuestPlanner.parseValidTrackId(obj)

        fun miguItemKey(obj: JsonObject): String =
            parseMiguId(obj)?.let { "${it.copyrightId}|${it.contentId}" }.orEmpty()

        val (round1Err, round1Items) = fetchMiguItems(keyword, MAX_SEARCH_CANDIDATES)
        if (round1Err != null && round1Err != SourceOutcomeCategory.SEARCH_EMPTY) {
            setWorkerOutcome(round1Err)
            return null
        }

        val seenKeys = LinkedHashSet<String>()
        round1Items.mapNotNullTo(seenKeys) { miguItemKey(it).takeIf { k -> k.isNotEmpty() } }
        val round1Ranked = if (round1Items.isNotEmpty()) {
            val res = rankCandidatesWithDiagnostics(round1Items, songName, artists, expectedDurationMs,
                playbackSource = TargetPlatform.MIGU, extractor = ::parseMiguTrackCandidate)
            mergeWorkerRejections(res.rejectionCounts, round1Items.size)
            res.ranked
        } else {
            emptyList()
        }

        val round1HasUsableId = round1Ranked.any { parseMiguId(it.item) != null }
        var fromSecondarySearch = false
        val candidatesToProbe = if (round1HasUsableId) {
            round1Ranked
        } else {
            val round1Outcome = when {
                round1Items.isEmpty() -> SourceOutcomeCategory.SEARCH_EMPTY
                round1Ranked.isEmpty() -> SourceOutcomeCategory.CANDIDATES_FILTERED
                else -> SourceOutcomeCategory.URL_EMPTY_OR_INVALID
            }
            val secondaryQuery = if (canRunSecondarySearch()) {
                TrackSearchStrategy.buildSecondarySearchQuery(keyword, songName, artists)
            } else null
            if (secondaryQuery != null && activeWorkerContext.get()?.secondarySearchAttempted?.compareAndSet(false, true) == true) {
                val (secErr, secItems) = fetchMiguItems(secondaryQuery, MAX_SECONDARY_SEARCH_CANDIDATES)
                if (secErr != null && secErr != SourceOutcomeCategory.SEARCH_EMPTY) {
                    setWorkerOutcome(round1Outcome)
                    return null
                }
                val deduped = secItems.filter { obj ->
                    val k = miguItemKey(obj)
                    k.isEmpty() || seenKeys.add(k)
                }
                if (deduped.isNotEmpty()) {
                    fromSecondarySearch = true
                    val secRes = rankCandidatesWithDiagnostics(deduped, songName, artists, expectedDurationMs,
                        allowVersionFallback = false, strictSecondaryMatch = true, playbackSource = TargetPlatform.MIGU, extractor = ::parseMiguTrackCandidate)
                    mergeWorkerRejections(secRes.rejectionCounts, deduped.size)
                    secRes.ranked
                } else {
                    setWorkerOutcome(round1Outcome)
                    return null
                }
            } else {
                setWorkerOutcome(round1Outcome)
                return null
            }
        }
        if (candidatesToProbe.isEmpty()) {
            setWorkerOutcome(SourceOutcomeCategory.CANDIDATES_FILTERED)
            return null
        }

        data class DeferredMiguWinner(val result: UnblockResult, val trackId: MiguTrackId)
        val observed = ArrayList<SourceOutcomeCategory>()
        val probedMiguKeys = LinkedHashSet<String>()
        val probedCandidateUrls = HashSet<String>()
        var deferredMismatch: DeferredMiguWinner? = null
        var probed = 0
        for ((idx, candidate) in candidatesToProbe.withIndex()) {
            if (probed >= MAX_PROBING_CANDIDATES) break
            val obj = candidate.item
            val trackId = when (val check = MiguGuestPlanner.inspectSearchItem(obj)) {
                is MiguGuestPlanner.SearchItemCheck.Ok -> check.trackId
                is MiguGuestPlanner.SearchItemCheck.Restricted -> {
                    observed.add(SourceOutcomeCategory.UNAUTHORIZED_OR_NOT_FOUND)
                    continue
                }
                is MiguGuestPlanner.SearchItemCheck.Invalid -> {
                    observed.add(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
                    continue
                }
            }
            if (!probedMiguKeys.add("${trackId.copyrightId}|${trackId.contentId}")) continue
            probed++
            val searchDurMs = parseMiguTrackCandidate(obj).durationMs
            val resolvedDur = AtomicLong(0L)
            val res = resolveMiguById(
                trackId = trackId,
                expectedDurationMs = expectedDurationMs,
                rejectedUrl = rejectedUrl,
                observedOutcomes = observed,
                resolvedDurationOut = resolvedDur,
                searchDurationMs = searchDurMs,
                searchItem = obj,
                probedUrls = probedCandidateUrls
            ) ?: continue
            if (isCurrentWorkerCancelled()) throw InterruptedException()
            val resolvedDurMs = resolvedDur.get()
            val knownDurMs = resolvedDurMs.takeIf { it > 0L } ?: searchDurMs
            val isOver10sMismatch = expectedDurationMs > SHORT_TRACK_DURATION_THRESHOLD_MS &&
                knownDurMs > 0L && abs(knownDurMs - expectedDurationMs) > 10_000L
            if (isMiguKnownDurationMismatch(expectedDurationMs, resolvedDurMs, searchDurMs) ||
                (fromSecondarySearch && isOver10sMismatch)
            ) {
                // 已知时长偏差 >10s（主搜 >=90s 或二搜 >30s）：直接拒绝，禁止进入 deferredMismatch 或待记忆
                observed.add(SourceOutcomeCategory.AUDIO_REJECTED_DURATION)
                continue
            }
            val hasMoreProbeBudget = probed < MAX_PROBING_CANDIDATES && idx + 1 < candidatesToProbe.size
            if (isOver10sMismatch && hasMoreProbeBudget) {
                if (deferredMismatch == null) {
                    deferredMismatch = DeferredMiguWinner(res, trackId)
                }
                continue
            }
            if (identity != null) {
                crossPlatformIdStore?.recordPendingCandidate(res.url, identity, trackId, expectedDurationMs, clearGen)
            }
            recordIdMappingEvent(TargetPlatform.MIGU.key, IdMappingHitType.KEYWORD_SEARCH)
            return res
        }
        if (deferredMismatch != null) {
            if (identity != null) {
                crossPlatformIdStore?.recordPendingCandidate(
                    deferredMismatch.result.url, identity, deferredMismatch.trackId, expectedDurationMs, clearGen
                )
            }
            recordIdMappingEvent(TargetPlatform.MIGU.key, IdMappingHitType.KEYWORD_SEARCH)
            return deferredMismatch.result
        }
        setWorkerOutcome(selectAggregatedOutcome(observed))
        return null
    }

    private fun gdPlaybackId(item: JsonObject): String? {
        // Some catalogs supply a distinct playback ID alongside the display ID.
        for (key in listOf("url_id", "id")) {
            val raw = item.get(key)?.takeIf { it.isJsonPrimitive }?.asJsonPrimitive ?: continue
            if (!raw.isString && !raw.isNumber) continue
            val id = raw.asString.trim()
            if (SAFE_GD_ID_REGEX.matches(id) && !EMPTY_LOOKUP_ID.matches(id)) return id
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
        val observed = ArrayList<SourceOutcomeCategory>()
        for (source in sources) {
            val searchUrl = "$baseUrl?types=search&source=$source&name=${enc(keyword)}&count=$MAX_SEARCH_CANDIDATES&pages=1"
            val body = httpGetGdText(searchUrl) ?: run {
                val ctx = activeWorkerContext.get()
                if (ctx != null && ctx.fastAbortGdRateLimit && ctx.gdRateLimitedInWorker.get()) {
                    setWorkerOutcome(SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR)
                    return null
                }
                observed.add(ctx?.lastHttpOutcome?.get() ?: SourceOutcomeCategory.HTTP_EMPTY)
                continue
            }
            val arr = runCatching { JsonParser.parseString(body).asJsonArray }.getOrNull() ?: run {
                observed.add(SourceOutcomeCategory.PARSE_ERROR)
                continue
            }
            if (arr.size() == 0) {
                observed.add(SourceOutcomeCategory.SEARCH_EMPTY)
                continue
            }
            val rawItems = (0 until minOf(MAX_SEARCH_CANDIDATES, arr.size())).mapNotNull { idx ->
                runCatching { arr[idx].asJsonObject }.getOrNull()
            }
            if (rawItems.isEmpty()) {
                observed.add(SourceOutcomeCategory.SEARCH_EMPTY)
                continue
            }
            val result = rankCandidatesWithDiagnostics(rawItems, songName, artists, expectedDurationMs,
                requireSameRecording = true) { item ->
                val title = item.get("name")?.takeIf { !it.isJsonNull }?.asString ?: ""
                val artistStr = extractGdArtistNames(item)
                val durMs = parseDurationFromJson(item, "duration", "dt", "time")
                TrackCandidate(title = title, artists = artistStr, durationMs = durMs)
            }
            mergeWorkerRejections(result.rejectionCounts, rawItems.size)
            val ranked = result.ranked
            if (ranked.isEmpty()) {
                observed.add(SourceOutcomeCategory.CANDIDATES_FILTERED)
                continue
            }
            // Preserve the request limit per source, not per row in the search results.
            val lookedUp = HashSet<String>()
            for (candidate in ranked) {
                if (lookedUp.size >= MAX_PROBING_CANDIDATES) break
                val trackId = gdPlaybackId(candidate.item) ?: run {
                    observed.add(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
                    continue
                }
                if (!lookedUp.add(trackId)) continue
                val urlEndpoint = "$baseUrl?types=url&source=$source&id=${enc(trackId)}&br=999"
                val urlBody = httpGetGdText(urlEndpoint) ?: run {
                    val ctx = activeWorkerContext.get()
                    if (ctx != null && ctx.fastAbortGdRateLimit && ctx.gdRateLimitedInWorker.get()) {
                        setWorkerOutcome(SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR)
                        return null
                    }
                    observed.add(ctx?.lastHttpOutcome?.get() ?: SourceOutcomeCategory.HTTP_EMPTY)
                    continue
                }
                val urlObj = runCatching { JsonParser.parseString(urlBody).asJsonObject }.getOrNull() ?: run {
                    observed.add(SourceOutcomeCategory.PARSE_ERROR)
                    continue
                }
                val playUrl = urlObj.get("url")?.takeIf { !it.isJsonNull }?.asString?.replace("\\", "")?.trim()
                    ?.let { NeteaseApiClient.normalizePlaybackUrl(it) }
                val br = (urlObj.get("br")?.takeIf { !it.isJsonNull }?.asInt ?: 320) * 1000
                if (playUrl.isNullOrBlank() || !playUrl.startsWith("http")) {
                    observed.add(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
                } else if (validateCandidateAudioUrl(playUrl, expectedDurationMs, br)) {
                    val size = urlObj.get("size")?.takeIf { !it.isJsonNull }?.asLong ?: 0L
                    return UnblockResult(url = playUrl, br = br, size = size, platform = "gdmusic:$source")
                } else {
                    observed.add(activeWorkerContext.get()?.lastProbeOutcome?.get() ?: SourceOutcomeCategory.AUDIO_REJECTED_CONTENT)
                }
            }
        }
        setWorkerOutcome(selectAggregatedOutcome(observed))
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
        if (provider != "joox" || externalId.isBlank()) {
            setWorkerOutcome(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
            return null
        }
        val baseUrl = "https://music-api.gdstudio.xyz/api.php"
        val urlEndpoint = "$baseUrl?types=url&source=joox&id=${enc(externalId)}&br=320"
        val urlBody = httpGetGdText(urlEndpoint) ?: run {
            setWorkerOutcome(activeWorkerContext.get()?.lastHttpOutcome?.get() ?: SourceOutcomeCategory.HTTP_EMPTY)
            return null
        }
        val urlObj = runCatching { JsonParser.parseString(urlBody).asJsonObject }.getOrNull() ?: run {
            setWorkerOutcome(SourceOutcomeCategory.PARSE_ERROR)
            return null
        }
        val playUrl = urlObj.get("url")?.takeIf { !it.isJsonNull }?.asString?.replace("\\", "")?.trim()
        val resolvedBr = (urlObj.get("br")?.takeIf { !it.isJsonNull }?.asInt ?: 320) * 1000
        if (playUrl.isNullOrBlank() || !playUrl.startsWith("http")) {
            setWorkerOutcome(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
            return null
        }
        if (isSuspiciousKuwoPlaceholderUrl(playUrl)) {
            activeWorkerContext.get()?.lastProbeOutcome?.set(SourceOutcomeCategory.AUDIO_REJECTED_NOTICE)
            setWorkerOutcome(SourceOutcomeCategory.AUDIO_REJECTED_NOTICE)
            return null
        }
        if (skipProbe || checkAudioUrlReachable(playUrl, expectedDurationMs, resolvedBr)) {
            val size = urlObj.get("size")?.takeIf { !it.isJsonNull }?.asLong ?: 0L
            return UnblockResult(
                url = playUrl,
                br = resolvedBr,
                size = size,
                platform = "gdmusic:joox",
                verified = !skipProbe
            )
        }
        setWorkerOutcome(activeWorkerContext.get()?.lastProbeOutcome?.get() ?: SourceOutcomeCategory.AUDIO_REJECTED_CONTENT)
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
        return parseMiguCatalogPage(root, effectiveLimit)
    }

    internal fun parseMiguCatalogPage(root: JsonObject, effectiveLimit: Int): CatalogPage {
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
                    // A hint for the terminal error only. Never infer permission from duration
                    // or block a verified download / a different authorised provider.
                    "guestRestricted" to (MiguGuestPlanner.inspectSearchItem(s) === MiguGuestPlanner.SearchItemCheck.Restricted),
                    "trackId" to trackId,
                    "picUrl" to picUrl,
                    "name" to name,
                    "artists" to artists,
                    "album" to albumName,
                    "dt" to parseDurationFromJson(s, "duration", "length", "songTime", "timeLength", "playTime")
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

    private fun isMiguHostUrl(rawUrl: String): Boolean {
        val host = runCatching { URI(rawUrl.trim()).host?.lowercase(Locale.ROOT)?.trimEnd('.') }.getOrNull()
            ?: return false
        return host == "migu.cn" || host.endsWith(".migu.cn")
    }

    private fun isDiscernibleAudioMime(contentType: String?): Boolean {
        val normalized = contentType?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT).orEmpty()
        return normalized.startsWith("audio/") ||
            normalized == "application/ogg" ||
            normalized == "video/mp4"
    }

    internal fun hasRecognizableAudioMagicBytes(prefix: ByteArray): Boolean {
        if (prefix.size < 4) return false
        val b0 = prefix[0].toInt() and 0xFF
        val b1 = prefix[1].toInt() and 0xFF
        val b2 = prefix[2].toInt() and 0xFF
        val b3 = prefix[3].toInt() and 0xFF
        if (b0 == 0x49 && b1 == 0x44 && b2 == 0x33 && b3 in 2..4) return true
        if (b0 == 0xFF && (b1 and 0xE0) == 0xE0 && b1 != 0xFF) return true
        if (b0 == 0x66 && b1 == 0x4C && b2 == 0x61 && b3 == 0x43) return true
        if (b0 == 0x4F && b1 == 0x67 && b2 == 0x67 && b3 == 0x53) return true
        if (b0 == 0x52 && b1 == 0x49 && b2 == 0x46 && b3 == 0x46) {
            return prefix.size < 12 || (
                prefix[8] == 'W'.code.toByte() &&
                    prefix[9] == 'A'.code.toByte() &&
                    prefix[10] == 'V'.code.toByte() &&
                    prefix[11] == 'E'.code.toByte()
                )
        }
        if (b0 == 0x41 && b1 == 0x44 && b2 == 0x49 && b3 == 0x46) return true
        if (prefix.size >= 8 &&
            prefix[4] == 'f'.code.toByte() &&
            prefix[5] == 't'.code.toByte() &&
            prefix[6] == 'y'.code.toByte() &&
            prefix[7] == 'p'.code.toByte()
        ) return true
        return false
    }

    internal fun validateCandidateAudioUrl(
        url: String,
        expectedDurationMs: Long = 0L,
        bitrateBps: Int = 0,
        skipProbe: Boolean = activeWorkerContext.get()?.skipProbe == true,
        probedTotalBytesOut: AtomicLong? = null,
        forceProbe: Boolean = false
    ): Boolean {
        val ctx = activeWorkerContext.get()
        ctx?.lastProbeOutcome?.set(null)
        ctx?.lastProbeHttpCode?.set(0)
        if (isSuspiciousKuwoPlaceholderUrl(url)) {
            ctx?.lastProbeOutcome?.set(SourceOutcomeCategory.AUDIO_REJECTED_NOTICE)
            return false
        }
        if (skipProbe) {
            // Kuwo can return a spoken notice. Migu's playback endpoint and inline CDNs can return
            // HTTP 200 with a JSON error instead of audio. Check both before use.
            val host = runCatching { URI(url).host?.lowercase()?.trimEnd('.') }.getOrNull() ?: run {
                ctx?.lastProbeOutcome?.set(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
                return false
            }
            val isMiguHost = host == "app.pd.nf.migu.cn" || host == "migu.cn" || host.endsWith(".migu.cn")
            val needsProbe = forceProbe || isMiguHost || host == "kuwo.cn" ||
                host.endsWith(".kuwo.cn") || host.contains("kwcdn")
            if (!needsProbe) return true
            if (SafeHttpGuard.validateStrictProbeUrlSyntax(url) != null) {
                val key = ProbeKey(url, expectedDurationMs, bitrateBps)
                synchronized(recentStrictProbes) { recentStrictProbes.remove(key) }
                val ok = checkAudioUrlReachable(
                    url,
                    expectedDurationMs,
                    bitrateBps,
                    strictProbeEndpoint = true,
                    probedTotalBytesOut = probedTotalBytesOut,
                    requireTrustedMigu200 = forceProbe || isMiguHost
                )
                if (ok && !isCurrentWorkerCancelled()) synchronized(recentStrictProbes) {
                    val now = clockMs()
                    recentStrictProbes.entries.removeAll { now - it.value !in 0L until 3_000L }
                    if (recentStrictProbes.size >= 8) recentStrictProbes.remove(recentStrictProbes.keys.first())
                    recentStrictProbes[key] = now
                }
                if (ok) ctx?.lastProbeOutcome?.set(null)
                return ok
            }
        }
        val ok = checkAudioUrlReachable(
            url,
            expectedDurationMs,
            bitrateBps,
            probedTotalBytesOut = probedTotalBytesOut,
            requireTrustedMigu200 = forceProbe || isMiguHostUrl(url)
        )
        if (ok) ctx?.lastProbeOutcome?.set(null)
        return ok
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
        economyPositionMs: Long? = null,
        probedTotalBytesOut: AtomicLong? = null,
        requireTrustedMigu200: Boolean = isMiguHostUrl(url)
    ): Boolean {
        val ctx = activeWorkerContext.get()
        ctx?.lastProbeOutcome?.set(null)
        ctx?.lastProbeHttpCode?.set(0)
        fun failProbe(category: SourceOutcomeCategory): Boolean {
            ctx?.lastProbeOutcome?.set(category)
            return false
        }
        if (strictProbeEndpoint && SafeHttpGuard.validateStrictProbeUrlSyntax(url) == null) {
            return failProbe(SourceOutcomeCategory.AUDIO_REJECTED_CONTENT)
        }
        if (isSuspiciousKuwoPlaceholderUrl(url)) {
            safeLogW("Rejected suspicious Kuwo notice/audition URL")
            return failProbe(SourceOutcomeCategory.AUDIO_REJECTED_NOTICE)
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
                    economyPositionMs !in 1L until expectedDurationMs) {
                    return failProbe(SourceOutcomeCategory.AUDIO_REJECTED_DURATION)
                }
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
                ctx?.lastProbeHttpCode?.set(resp.code)
                if (resp.code == 429 || resp.code >= 500) {
                    return failProbe(SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR)
                }
                if (resp.code in 400..499) {
                    return failProbe(SourceOutcomeCategory.UNAUTHORIZED_OR_NOT_FOUND)
                }
                if (resp.code != 200 && resp.code != 206) {
                    return failProbe(SourceOutcomeCategory.AUDIO_REJECTED_CONTENT)
                }
                val effectiveContentType = resp.header("Content-Type")?.takeIf { it.isNotBlank() }
                    ?: resp.body?.contentType()?.toString()
                if (!isValidAudioContentType(effectiveContentType, url)) {
                    return failProbe(SourceOutcomeCategory.AUDIO_REJECTED_CONTENT)
                }
                val rangeInfo = parseContentRangeInfo(
                    resp.code,
                    resp.header("Content-Length"),
                    resp.header("Content-Range")
                )
                if (!rangeInfo.valid) {
                    return failProbe(SourceOutcomeCategory.AUDIO_REJECTED_CONTENT)
                }
                if (requireTrustedMigu200 && resp.code == 200 &&
                    rangeInfo.totalBytes == null && !isDiscernibleAudioMime(effectiveContentType)
                ) {
                    val knownBodyLen = resp.body?.contentLength()?.takeIf { it >= 0L }
                    if (knownBodyLen != null &&
                        !isReasonableAudioByteSize(knownBodyLen, expectedDurationMs, bitrateBps)
                    ) {
                        return failProbe(SourceOutcomeCategory.AUDIO_REJECTED_CONTENT)
                    }
                    val src = resp.body?.source() ?: return failProbe(SourceOutcomeCategory.AUDIO_REJECTED_CONTENT)
                    if (!src.request(512L)) {
                        return failProbe(SourceOutcomeCategory.AUDIO_REJECTED_CONTENT)
                    }
                    val prefix = src.buffer.snapshot().toByteArray()
                    if (!hasRecognizableAudioMagicBytes(prefix)) {
                        return failProbe(SourceOutcomeCategory.AUDIO_REJECTED_CONTENT)
                    }
                }
                if (economyPositionMs != null) {
                    val bytes = rangeInfo.totalBytes ?: return failProbe(SourceOutcomeCategory.AUDIO_REJECTED_CONTENT)
                    val range = CONTENT_RANGE_INFO_REGEX.matchEntire(resp.header("Content-Range")?.trim().orEmpty())
                        ?: return failProbe(SourceOutcomeCategory.AUDIO_REJECTED_CONTENT)
                    if (resp.code != 206 || bytes <= rangeEnd ||
                        range.groupValues[1].toLongOrNull() != rangeStart ||
                        range.groupValues[2].toLongOrNull() != rangeEnd) {
                        return failProbe(SourceOutcomeCategory.AUDIO_REJECTED_CONTENT)
                    }
                    val actual = bytes * 8000.0 / expectedDurationMs
                    if (actual !in bitrateBps * 0.85..minOf(150_000.0, bitrateBps * 1.15)) {
                        return failProbe(SourceOutcomeCategory.AUDIO_REJECTED_DURATION)
                    }
                    if (resp.body?.source()?.request(rangeEnd - rangeStart + 1L) != true) {
                        return failProbe(SourceOutcomeCategory.AUDIO_REJECTED_CONTENT)
                    }
                }
                if (!isReasonableAudioByteSize(rangeInfo.totalBytes, expectedDurationMs, bitrateBps)) {
                    // Keep the size floor and require a valid bounded response.
                    // Only a matching lossless header can disprove the bitrate estimate.
                    if (inspectLossless && resp.code == 206 && rangeInfo.totalBytes != null &&
                        resp.header("Content-Range")?.trim()?.equals(
                            "bytes 0-41/${rangeInfo.totalBytes}", ignoreCase = true
                        ) == true && isReasonableAudioByteSize(rangeInfo.totalBytes, expectedDurationMs, 900_000)) {
                        val header = resp.body?.source()?.readByteArray(42L)
                        if (header != null && flacMatchesDuration(header, expectedDurationMs)) {
                            probedTotalBytesOut?.set(rangeInfo.totalBytes)
                            return true
                        }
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
                        isMp3Candidate(effectiveContentType, url) &&
                        resp.header("Content-Range")?.trim()?.equals("bytes 0-1/$totalBytes", ignoreCase = true) == true &&
                        initLenOk &&
                        resp.body?.source()?.request(2L) == true &&
                        verifyMp3XingHeader(url, totalBytes, expectedDurationMs, runProbe)
                    ) {
                        probedTotalBytesOut?.set(totalBytes)
                        return true
                    }
                    safeLogW("Rejected undersized/trial audio (${rangeInfo.totalBytes}B) via Range GET")
                    return failProbe(SourceOutcomeCategory.AUDIO_REJECTED_DURATION)
                }
                rangeInfo.totalBytes?.let { probedTotalBytesOut?.set(it) }
                true
            }
        } catch (e: InterruptedException) {
            throw e
        } catch (e: InterruptedIOException) {
            if (isCurrentWorkerCancelled()) throw InterruptedException()
            timeoutSeen?.set(true)
            ctx?.workerTimeoutSeen?.set(true)
            failProbe(SourceOutcomeCategory.TIMEOUT)
        } catch (_: IOException) {
            if (isCurrentWorkerCancelled()) throw InterruptedException()
            failProbe(SourceOutcomeCategory.NETWORK_ERROR)
        } catch (_: Exception) {
            if (isCurrentWorkerCancelled()) throw InterruptedException()
            failProbe(SourceOutcomeCategory.AUDIO_REJECTED_CONTENT)
        }
    }

    private fun httpGetGdText(url: String): String? {
        val response = fetchGdResponse(url)
        if (!isCurrentWorkerCancelled()) {
            val ctx = activeWorkerContext.get()
            if (response != null) {
                healthTracker.recordGdConnection(true)
            } else {
                val cat = ctx?.lastHttpOutcome?.get() ?: SourceOutcomeCategory.UNKNOWN_FAILURE
                if (cat.penalizesHealth) {
                    ctx?.gdTransportFaultObserved?.set(true)
                    val shouldRecord = ctx == null || ctx.gdTransportFaultRecordedInWorker.compareAndSet(false, true)
                    if (shouldRecord) {
                        healthTracker.recordGdConnection(false, ctx?.startedAtMs)
                    }
                }
            }
        }
        return response
    }

    private fun fetchGdResponse(url: String): String? {
        val headers = gdHeaders()
        val ctx = activeWorkerContext.get()
        ctx?.lastHttpOutcome?.set(null)
        ctx?.lastHttpCode?.set(0)
        val rawExecutor = customTextHttpExecutor
        for (attempt in 0 until 3) {
            if (isCurrentWorkerCancelled()) throw InterruptedException()
            var retryableStatus = false
            val text = try {
                val builder = Request.Builder().url(url).get()
                headers.forEach { (k, v) -> builder.header(k, v) }
                val req = builder.build()
                val resp = rawExecutor?.invoke(req) ?: SafeHttpGuard.executeWithSafeRedirects(
                    searchClient,
                    req,
                    SafeHttpGuard.AUDIO_AND_PROXY_ALLOWED_DOMAINS,
                    onCallCreated = ::registerActiveCall
                )
                resp.use { r ->
                    when {
                        r.code == 503 || r.code == 429 -> {
                            ctx?.lastHttpOutcome?.set(SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR)
                            if (ctx?.fastAbortGdRateLimit == true) {
                                ctx.gdRateLimitedInWorker.set(true)
                                retryableStatus = false
                            } else {
                                retryableStatus = true
                            }
                            null
                        }
                        r.code >= 500 -> {
                            ctx?.lastHttpOutcome?.set(SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR)
                            null
                        }
                        r.code in 400..499 -> {
                            ctx?.lastHttpOutcome?.set(SourceOutcomeCategory.UNAUTHORIZED_OR_NOT_FOUND)
                            null
                        }
                        !r.isSuccessful -> {
                            ctx?.lastHttpOutcome?.set(SourceOutcomeCategory.HTTP_EMPTY)
                            null
                        }
                        else -> {
                            val body = readBoundedResponseText(r, MAX_UNBLOCK_TEXT_BYTES, throwOnOverflow = true)
                            if (body.isBlank()) {
                                ctx?.lastHttpOutcome?.set(SourceOutcomeCategory.HTTP_EMPTY)
                                null
                            } else {
                                ctx?.lastHttpOutcome?.set(null)
                                body
                            }
                        }
                    }
                }
            } catch (e: InterruptedException) {
                throw e
            } catch (e: InterruptedIOException) {
                if (isCurrentWorkerCancelled()) throw InterruptedException()
                ctx?.timeoutSeen?.set(true)
                ctx?.workerTimeoutSeen?.set(true)
                ctx?.lastHttpOutcome?.set(SourceOutcomeCategory.TIMEOUT)
                retryableStatus = attempt < 2
                null
            } catch (_: IOException) {
                if (isCurrentWorkerCancelled()) throw InterruptedException()
                ctx?.lastHttpOutcome?.set(SourceOutcomeCategory.NETWORK_ERROR)
                retryableStatus = attempt < 2
                null
            } catch (_: Exception) {
                if (isCurrentWorkerCancelled()) throw InterruptedException()
                ctx?.lastHttpOutcome?.set(SourceOutcomeCategory.UNKNOWN_FAILURE)
                retryableStatus = attempt < 2
                null
            }
            if (text != null) return text
            if (retryableStatus && attempt < 2) {
                val delayMs = testGdRetryDelayMs ?: if (attempt == 0) 550L else 950L
                if (delayMs > 0L) Thread.sleep(delayMs)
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
        val ctx = activeWorkerContext.get()
        ctx?.lastHttpOutcome?.set(null)
        ctx?.lastHttpCode?.set(0)
        val textExecutor = customHttpTextExecutor
        if (!strict && textExecutor != null) {
            return try {
                if (isCurrentWorkerCancelled()) throw InterruptedException()
                val text = textExecutor.invoke(url, headers)
                if (isCurrentWorkerCancelled()) throw InterruptedException()
                if (text.isNullOrBlank()) {
                    ctx?.lastHttpOutcome?.set(SourceOutcomeCategory.HTTP_EMPTY)
                    null
                } else {
                    text
                }
            } catch (e: InterruptedException) {
                throw e
            } catch (e: InterruptedIOException) {
                if (isCurrentWorkerCancelled()) throw InterruptedException()
                (timeoutOverride ?: ctx?.timeoutSeen)?.set(true)
                ctx?.workerTimeoutSeen?.set(true)
                ctx?.lastHttpOutcome?.set(SourceOutcomeCategory.TIMEOUT)
                null
            } catch (_: IOException) {
                if (isCurrentWorkerCancelled()) throw InterruptedException()
                ctx?.lastHttpOutcome?.set(SourceOutcomeCategory.NETWORK_ERROR)
                null
            } catch (_: Exception) {
                if (isCurrentWorkerCancelled()) throw InterruptedException()
                ctx?.lastHttpOutcome?.set(SourceOutcomeCategory.UNKNOWN_FAILURE)
                null
            }
        }
        return try {
            val builder = Request.Builder().url(url).get()
            headers.forEach { (k, v) -> builder.header(k, v) }
            val targetClient = if (strict) catalogClient else searchClient
            val requestClient = if (!strict && fastIdBudget) idLookupClient else targetClient
            val req = builder.build()
            val rawExecutor = if (!strict) customTextHttpExecutor else null
            val resp = rawExecutor?.invoke(req) ?: SafeHttpGuard.executeWithSafeRedirects(
                requestClient,
                req,
                SafeHttpGuard.AUDIO_AND_PROXY_ALLOWED_DOMAINS,
                onCallCreated = ::registerActiveCall
            )
            resp.use { r ->
                if (!strict) ctx?.lastHttpCode?.set(r.code)
                if (!r.isSuccessful) {
                    if (strict) throw java.io.IOException("Catalog HTTP ${r.code}")
                    when {
                        r.code == 429 || r.code >= 500 ->
                            ctx?.lastHttpOutcome?.set(SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR)
                        r.code in 400..499 ->
                            ctx?.lastHttpOutcome?.set(SourceOutcomeCategory.UNAUTHORIZED_OR_NOT_FOUND)
                        else ->
                            ctx?.lastHttpOutcome?.set(SourceOutcomeCategory.HTTP_EMPTY)
                    }
                    return null
                }
                val body = readBoundedResponseText(r, MAX_UNBLOCK_TEXT_BYTES, throwOnOverflow = true)
                if (body.isBlank()) {
                    if (!strict) ctx?.lastHttpOutcome?.set(SourceOutcomeCategory.HTTP_EMPTY)
                    return null
                }
                body
            }
        } catch (e: InterruptedException) {
            throw e
        } catch (e: InterruptedIOException) {
            if (isCurrentWorkerCancelled()) throw InterruptedException()
            (timeoutOverride ?: ctx?.timeoutSeen)?.set(true)
            ctx?.workerTimeoutSeen?.set(true)
            if (!strict) ctx?.lastHttpOutcome?.set(SourceOutcomeCategory.TIMEOUT)
            if (strict) throw e
            null
        } catch (e: IOException) {
            if (isCurrentWorkerCancelled()) throw InterruptedException()
            if (!strict) ctx?.lastHttpOutcome?.set(SourceOutcomeCategory.NETWORK_ERROR)
            if (strict) throw e
            null
        } catch (e: Exception) {
            if (isCurrentWorkerCancelled()) throw InterruptedException()
            if (!strict) ctx?.lastHttpOutcome?.set(SourceOutcomeCategory.UNKNOWN_FAILURE)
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
        if (!isCustomLx && !isSyncRequest) {
            throw SecurityException("Blocked HTTP proxy request: explicit scope (lx or sync) is required")
        }
        val savedSyncHosts = syncHostsProvider()
        val lxBlockedDomains = SafeHttpGuard.CUSTOM_LX_BLOCKED_DOMAINS + savedSyncHosts
        val allowed = when {
            isCustomLx -> SafeHttpGuard.validateCustomLxUrlAndResolve(url, lxBlockedDomains)
            else -> SafeHttpGuard.validateSyncUrlAndResolve(url, savedSyncHosts)
        }
        if (!allowed) {
            throw SecurityException(
                when {
                    isCustomLx -> "Blocked unsafe or restricted LX proxy URL"
                    else -> "Blocked non-allowlisted or non-HTTPS sync URL"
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
                    else -> SafeHttpGuard.createSyncSafeDns(savedSyncHosts)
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
            else -> SafeHttpGuard.executeSyncWithSafeRedirects(customClient, reqBuilder.build(), savedSyncHosts)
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
