package com.xiaopang.naiwamusic.player

import com.xiaopang.naiwamusic.server.MusicUnblockEngine
import com.xiaopang.naiwamusic.server.MusicUnblockEngine.Companion.RequestDiagnostics
import com.xiaopang.naiwamusic.server.MusicUnblockEngine.Companion.SourceAttemptRecord
import com.xiaopang.naiwamusic.server.MusicUnblockEngine.Companion.SourceOutcomeCategory
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.SocketTimeoutException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class BackgroundPrefetchFailureCacheTest {

    private fun jsonResp(req: Request, code: Int, body: String): Response =
        Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(code)
            .message(if (code in 200..299) "OK" else "ERR")
            .body(body.toResponseBody("application/json; charset=utf-8".toMediaType()))
            .build()

    private fun audioResp(req: Request, totalBytes: Long): Response =
        Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(206)
            .message("Partial Content")
            .header("Content-Type", "audio/mpeg")
            .header("Content-Range", "bytes 0-1/$totalBytes")
            .body(byteArrayOf(0x49, 0x44).toResponseBody("audio/mpeg".toMediaType()))
            .build()

    private fun diag(
        songId: String,
        winner: String?,
        outcomes: Map<String, SourceOutcomeCategory>,
        ts: Long = 1000L
    ): RequestDiagnostics = RequestDiagnostics(
        requestId = 1L,
        songId = songId,
        winnerSource = winner,
        fromCache = false,
        outcomes = outcomes.mapValues { (src, cat) ->
            SourceAttemptRecord(src, cat, cat.penalizesHealth, 10L)
        },
        timestampMs = ts
    )

    @Test
    fun perCallDiagnosticsCallbackIsIndependentOfGlobalObserverAndLastDiagnostics() {
        val now = AtomicLong(1_000_000L)
        val globalEvents = CopyOnWriteArrayList<String>()
        val engine = MusicUnblockEngine(
            clockMs = { now.get() },
            customProbeExecutor = { req -> audioResp(req, 181_521L) }
        )
        engine.configureSourceDiagnosticsTesting(
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> jsonResp(req, 200, """{"abslist":[]}""")
                    url.contains("pd.musicapp.migu.cn") -> jsonResp(req, 200, """{"songResultData":{"result":[]}}""")
                    else -> jsonResp(req, 200, "{}")
                }
            },
            gdRetryDelayMs = 0L
        )
        engine.setSourceOutcomeObserver { d -> globalEvents.add(d.songId) }

        var perCallA: RequestDiagnostics? = null
        var perCallB: RequestDiagnostics? = null
        assertNull(
            engine.unblock(
                "111", "空歌甲", "歌手甲", listOf("kuwo"), 200_000L,
                onRequestDiagnostics = { perCallA = it }
            )
        )
        assertNull(
            engine.unblock(
                "222", "空歌乙", "歌手乙", listOf("migu"), 200_000L,
                onRequestDiagnostics = { perCallB = it }
            )
        )
        assertNotNull(perCallA)
        assertNotNull(perCallB)
        assertEquals("111", perCallA!!.songId)
        assertEquals(SourceOutcomeCategory.SEARCH_EMPTY, perCallA!!.outcomes["kuwo"]?.category)
        assertEquals("222", perCallB!!.songId)
        assertEquals(SourceOutcomeCategory.SEARCH_EMPTY, perCallB!!.outcomes["migu"]?.category)
        assertEquals(listOf("111", "222"), globalEvents.toList())
        assertEquals("222", engine.getLastRequestDiagnostics()?.songId)

        // Pre-cancelled call makes no attempt and must NOT invoke callback
        var cancelledCallbackInvoked = false
        assertNull(
            engine.unblock(
                "333", "取消歌", "歌手丙", listOf("kuwo"), 200_000L,
                isCancelled = { true },
                onRequestDiagnostics = { cancelledCallbackInvoked = true }
            )
        )
        assertFalse(cancelledCallbackInvoked)
    }

    @Test
    fun suppressesRepeatedDefinitiveFailuresUntilTtlExpiresAndHandlesMixedCooldownRecovery() {
        val now = AtomicLong(2_000_000L)
        val cache = BackgroundPrefetchFailureCache(ttlMs = 180_000L, maxEntries = 4, clockMs = { now.get() })
        val sources = listOf("kuwo", "migu")
        val key = BackgroundPrefetchFailureCache.buildKey("65800", "netease", "higher", "guest", sources, 210_000L)!!

        // kuwo definitively empty, migu was cooled_skipped
        val epoch = cache.currentEpoch()
        assertTrue(
            cache.recordDefinitiveFailuresIfEpochMatches(
                expectedEpoch = epoch,
                key = key,
                attemptedSources = sources,
                diagnostics = diag(
                    "65800", null,
                    mapOf("kuwo" to SourceOutcomeCategory.SEARCH_EMPTY, "migu" to SourceOutcomeCategory.COOLED_SKIPPED)
                ),
                cancelled = false,
                online = true
            )
        )

        // While migu is still cooled, speculative preload is fully suppressed without force-hitting migu
        val planWhileCooled = cache.planSourcesForPrefetch(
            key, sources, "65800", "测试歌 歌手",
            isSourceCooled = { it == "migu" }
        )
        assertTrue(planWhileCooled.fullySuppressed)
        assertEquals(listOf("kuwo"), planWhileCooled.suppressedSources)
        assertEquals(listOf("migu"), planWhileCooled.cooledRemainingSources)
        assertTrue(planWhileCooled.remainingSources.isEmpty())

        // Once migu recovers from cooldown, ONLY migu runs (kuwo stays suppressed)
        val planAfterCooldown = cache.planSourcesForPrefetch(
            key, sources, "65800", "测试歌 歌手",
            isSourceCooled = { false }
        )
        assertFalse(planAfterCooldown.fullySuppressed)
        assertEquals(listOf("migu"), planAfterCooldown.remainingSources)
        assertEquals(listOf("kuwo"), planAfterCooldown.suppressedSources)

        // Record migu definitive failure too -> fully suppressed on repeated triggers
        assertTrue(
            cache.recordDefinitiveFailuresIfEpochMatches(
                expectedEpoch = cache.currentEpoch(),
                key = key,
                attemptedSources = listOf("migu"),
                diagnostics = diag("65800", null, mapOf("migu" to SourceOutcomeCategory.AUDIO_REJECTED_DURATION)),
                cancelled = false,
                online = true
            )
        )
        repeat(10) {
            val repeated = cache.planSourcesForPrefetch(key, sources, "65800", "测试歌 歌手")
            assertTrue(repeated.fullySuppressed)
            assertTrue(repeated.remainingSources.isEmpty())
        }

        // After TTL expiry, full sources are probed again
        now.addAndGet(180_001L)
        val afterTtl = cache.planSourcesForPrefetch(key, sources, "65800", "测试歌 歌手")
        assertFalse(afterTtl.fullySuppressed)
        assertEquals(listOf("kuwo", "migu"), afterTtl.remainingSources)
    }

    @Test
    fun transientErrorsCancellationOfflineAndMixedFailuresNeverSuppressWholeTrack() {
        val now = AtomicLong(3_000_000L)
        val cache = BackgroundPrefetchFailureCache(clockMs = { now.get() })
        val sources = listOf("kuwo", "migu")
        val key = BackgroundPrefetchFailureCache.buildKey("7001", "netease", "higher", "acct_1", sources, 200_000L)!!

        // Pure transient/429/network/parse/http_empty/unknown never write
        for (cat in listOf(
            SourceOutcomeCategory.TIMEOUT,
            SourceOutcomeCategory.NETWORK_ERROR,
            SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR,
            SourceOutcomeCategory.PARSE_ERROR,
            SourceOutcomeCategory.HTTP_EMPTY,
            SourceOutcomeCategory.UNKNOWN_FAILURE,
            SourceOutcomeCategory.UNAUTHORIZED_OR_NOT_FOUND,
            SourceOutcomeCategory.COOLED_SKIPPED
        )) {
            assertFalse(
                "cat=$cat",
                cache.recordDefinitiveFailuresIfEpochMatches(
                    cache.currentEpoch(), key, sources,
                    diag("7001", null, mapOf("kuwo" to cat, "migu" to cat)),
                    cancelled = false, online = true
                )
            )
        }

        // Cancelled or offline or winner!=null or mixed CANCELLED never write
        assertFalse(
            cache.recordDefinitiveFailuresIfEpochMatches(
                cache.currentEpoch(), key, sources,
                diag("7001", null, mapOf("kuwo" to SourceOutcomeCategory.SEARCH_EMPTY, "migu" to SourceOutcomeCategory.CANCELLED)),
                cancelled = false, online = true
            )
        )
        assertFalse(
            cache.recordDefinitiveFailuresIfEpochMatches(
                cache.currentEpoch(), key, sources,
                diag("7001", null, mapOf("kuwo" to SourceOutcomeCategory.SEARCH_EMPTY)),
                cancelled = true, online = true
            )
        )
        assertFalse(
            cache.recordDefinitiveFailuresIfEpochMatches(
                cache.currentEpoch(), key, sources,
                diag("7001", null, mapOf("kuwo" to SourceOutcomeCategory.SEARCH_EMPTY)),
                cancelled = false, online = false
            )
        )
        assertFalse(
            cache.recordDefinitiveFailuresIfEpochMatches(
                cache.currentEpoch(), key, sources,
                diag("7001", "migu", mapOf("kuwo" to SourceOutcomeCategory.SEARCH_EMPTY, "migu" to SourceOutcomeCategory.OK)),
                cancelled = false, online = true
            )
        )
        assertEquals(0, cache.getStats().activeTrackEntries)

        // Mixed definitive + transient: only definitive source is suppressed; transient source stays runnable
        assertTrue(
            cache.recordDefinitiveFailuresIfEpochMatches(
                cache.currentEpoch(), key, sources,
                diag("7001", null, mapOf("kuwo" to SourceOutcomeCategory.CANDIDATES_FILTERED, "migu" to SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR)),
                cancelled = false, online = true
            )
        )
        val plan = cache.planSourcesForPrefetch(key, sources, "7001", "歌名 歌手")
        assertFalse(plan.fullySuppressed)
        assertEquals(listOf("migu"), plan.remainingSources)
        assertEquals(listOf("kuwo"), plan.suppressedSources)
    }

    @Test
    fun isolatesContextKeysInvalidatesOnNetworkRecoveryCacheClearSongSuccessAndEnforcesLruAndEpoch() {
        val now = AtomicLong(4_000_000L)
        val cache = BackgroundPrefetchFailureCache(maxEntries = 2, clockMs = { now.get() })
        val sources = listOf("kuwo")
        val k1 = BackgroundPrefetchFailureCache.buildKey("10", "netease", "higher", "acct_a", sources, 200_000L)!!
        val kDiffQuality = BackgroundPrefetchFailureCache.buildKey("10", "netease", "lossless", "acct_a", sources, 200_000L)!!
        val kDiffAccount = BackgroundPrefetchFailureCache.buildKey("10", "netease", "higher", "acct_b", sources, 200_000L)!!
        val kDiffSources = BackgroundPrefetchFailureCache.buildKey("10", "netease", "higher", "acct_a", listOf("kuwo", "migu"), 200_000L)!!
        val kDiffDur = BackgroundPrefetchFailureCache.buildKey("10", "netease", "higher", "acct_a", sources, 260_000L)!!

        val ep = cache.currentEpoch()
        assertTrue(cache.recordDefinitiveFailuresIfEpochMatches(ep, k1, sources, diag("10", null, mapOf("kuwo" to SourceOutcomeCategory.SEARCH_EMPTY)), false, true))
        assertTrue(cache.planSourcesForPrefetch(k1, sources, "10", "t").fullySuppressed)
        assertFalse(cache.planSourcesForPrefetch(kDiffQuality, sources, "10", "t").fullySuppressed)
        assertFalse(cache.planSourcesForPrefetch(kDiffAccount, sources, "10", "t").fullySuppressed)
        assertFalse(cache.planSourcesForPrefetch(kDiffSources, listOf("kuwo", "migu"), "10", "t").fullySuppressed)
        assertFalse(cache.planSourcesForPrefetch(kDiffDur, sources, "10", "t").fullySuppressed)

        // Key contains zero cookie/URL/artist/title fields
        val keyStr = k1.toString()
        assertFalse(keyStr.contains("http") || keyStr.contains("MUSIC_U"))

        // Offline -> online transition clears hints automatically
        assertFalse(cache.observeOnlineState(false))
        assertTrue(cache.observeOnlineState(true))
        assertFalse(cache.planSourcesForPrefetch(k1, sources, "10", "t").fullySuppressed)

        // Song invalidation blocks stale concurrent write-back with old epoch
        val staleEpoch = cache.currentEpoch()
        assertTrue(cache.recordDefinitiveFailuresIfEpochMatches(staleEpoch, k1, sources, diag("10", null, mapOf("kuwo" to SourceOutcomeCategory.SEARCH_EMPTY)), false, true))
        cache.invalidateSong("10")
        assertFalse(cache.planSourcesForPrefetch(k1, sources, "10", "t").fullySuppressed)
        assertFalse(cache.recordDefinitiveFailuresIfEpochMatches(staleEpoch, k1, sources, diag("10", null, mapOf("kuwo" to SourceOutcomeCategory.SEARCH_EMPTY)), false, true))
        assertEquals(1L, cache.getStats().staleWriteBlockedCount)

        // LRU cap evicts oldest entry
        val k2 = BackgroundPrefetchFailureCache.buildKey("20", "netease", "higher", "acct_a", sources, 200_000L)!!
        val k3 = BackgroundPrefetchFailureCache.buildKey("30", "netease", "higher", "acct_a", sources, 200_000L)!!
        val e2 = cache.currentEpoch()
        assertTrue(cache.recordDefinitiveFailuresIfEpochMatches(e2, k1, sources, diag("10", null, mapOf("kuwo" to SourceOutcomeCategory.SEARCH_EMPTY)), false, true))
        assertTrue(cache.recordDefinitiveFailuresIfEpochMatches(e2, k2, sources, diag("20", null, mapOf("kuwo" to SourceOutcomeCategory.SEARCH_EMPTY)), false, true))
        assertTrue(cache.recordDefinitiveFailuresIfEpochMatches(e2, k3, sources, diag("30", null, mapOf("kuwo" to SourceOutcomeCategory.SEARCH_EMPTY)), false, true))
        assertEquals(2, cache.getStats().activeTrackEntries)
        assertFalse(cache.planSourcesForPrefetch(k1, sources, "10", "t").fullySuppressed)
        assertTrue(cache.planSourcesForPrefetch(k2, sources, "20", "t").fullySuppressed)
        assertTrue(cache.planSourcesForPrefetch(k3, sources, "30", "t").fullySuppressed)

        // clear() resets entries and blocks stale writes
        val beforeClear = cache.currentEpoch()
        cache.clear()
        assertEquals(0, cache.getStats().activeTrackEntries)
        assertFalse(cache.recordDefinitiveFailuresIfEpochMatches(beforeClear, k2, sources, diag("20", null, mapOf("kuwo" to SourceOutcomeCategory.SEARCH_EMPTY)), false, true))
    }

    @Test
    fun realUnblockEngineTimeoutIsNotCachedAsDefinitiveFailure() {
        val now = AtomicLong(5_000_000L)
        val cache = BackgroundPrefetchFailureCache(clockMs = { now.get() })
        val calls = AtomicInteger(0)
        val engine = MusicUnblockEngine(clockMs = { now.get() })
        engine.configureSourceDiagnosticsTesting(
            textHttpExecutor = {
                calls.incrementAndGet()
                throw SocketTimeoutException("simulated timeout")
            },
            gdRetryDelayMs = 0L
        )
        val sources = listOf("kuwo")
        val key = BackgroundPrefetchFailureCache.buildKey("8888", "netease", "higher", "guest", sources, 200_000L)!!
        var captured: RequestDiagnostics? = null
        val epoch = cache.currentEpoch()
        assertNull(
            engine.unblock("8888", "超时歌", "歌手甲", sources, 200_000L, onRequestDiagnostics = { captured = it })
        )
        assertFalse(cache.recordDefinitiveFailuresIfEpochMatches(epoch, key, sources, captured, false, true))
        assertEquals(0, cache.getStats().activeTrackEntries)
        assertTrue(calls.get() >= 1)
    }
}
