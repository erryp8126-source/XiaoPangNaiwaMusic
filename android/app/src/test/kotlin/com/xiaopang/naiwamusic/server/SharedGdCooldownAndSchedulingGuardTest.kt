package com.xiaopang.naiwamusic.server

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
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class SharedGdCooldownAndSchedulingGuardTest {

    private fun jsonResp(req: Request, code: Int, body: String): Response =
        Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(code)
            .message(if (code in 200..299) "OK" else "ERR")
            .body(body.toResponseBody("application/json; charset=utf-8".toMediaType()))
            .build()

    private fun validAudioResp(req: Request): Response =
        Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(206)
            .message("Partial Content")
            .header("Content-Type", "audio/mpeg")
            .header("Content-Range", "bytes 0-1/13631488")
            .body(byteArrayOf(0x49, 0x44).toResponseBody("audio/mpeg".toMediaType()))
            .build()

    private fun makeEngine(
        clockMs: () -> Long,
        textHttpExecutor: (Request) -> Response
    ): MusicUnblockEngine {
        val engine = MusicUnblockEngine(
            clockMs = clockMs,
            customProbeExecutor = { req -> validAudioResp(req) }
        )
        engine.configureSourceDiagnosticsTesting(
            textHttpExecutor = textHttpExecutor,
            gdRetryDelayMs = 0L
        )
        return engine
    }

    @Test
    fun cooldownNaturalExpiryAllowsAtMostOneConcurrentProbeAndDoesNotBlockHealthyIndependentSource() {
        val now = AtomicLong(1_700_000_000_000L)
        val gdCalls = AtomicInteger(0)
        val phase = AtomicInteger(0) // 0=503 fail, 1=block then succeed
        val expiryProbeEntered = CountDownLatch(1)
        val releaseExpiryProbe = CountDownLatch(1)

        val engine = makeEngine(
            clockMs = now::get,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("music-api.gdstudio.xyz") -> {
                        gdCalls.incrementAndGet()
                        if (phase.get() == 0) {
                            jsonResp(req, 503, """{"error":"busy"}""")
                        } else {
                            expiryProbeEntered.countDown()
                            releaseExpiryProbe.await(5, TimeUnit.SECONDS)
                            jsonResp(req, 200, """{"url":"https://cdn.example.org/expiry_recovered.mp3","br":320}""")
                        }
                    }
                    url.contains("search.kuwo.cn") ->
                        jsonResp(req, 200, """{"abslist":[{"MUSICRID":"MUSIC_9001","SONGNAME":"独立源曲","ARTIST":"歌手","DURATION":"200"}]}""")
                    url.contains("antiserver.kuwo.cn") ->
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kuwo_9001.mp3"}""")
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )

        // Trip shared GD cooldown (5 minutes = 300_000ms)
        assertNull(engine.unblock("81001", "过期试探", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        assertNull(engine.unblock("81002", "过期试探", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        assertTrue(engine.healthTracker.isCoolingDown("pyncmd"))
        assertTrue(engine.healthTracker.isCoolingDown("gdmusic"))

        // Advance to exact natural cooldown expiry
        now.addAndGet(300_000L)
        assertFalse("Natural expiry reports non-cooling status", engine.healthTracker.isCoolingDown("pyncmd"))
        phase.set(1)
        gdCalls.set(0)

        val pool = Executors.newFixedThreadPool(2)
        try {
            val probeFuture = pool.submit<MusicUnblockEngine.UnblockResult?> {
                engine.unblock("81003", "过期试探", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true)
            }
            assertTrue("First user request must enter expiry probe", expiryProbeEntered.await(3, TimeUnit.SECONDS))

            // Concurrent second shared-GD request must NOT send a duplicate probe while the first is in flight
            val concurrentGd = engine.unblock("81004", "过期试探", "歌手", listOf("gdmusic"), 200_000L, yieldCooledSharedGd = true)
            assertNull("Concurrent second GD request must yield during active expiry probe", concurrentGd)
            assertEquals("At most 1 GD probe allowed at cooldown expiry", 1, gdCalls.get())
            val diag = engine.getLastRequestDiagnostics()!!.outcomes["gdmusic"]!!
            assertEquals(SourceOutcomeCategory.COOLED_SKIPPED, diag.category)
            assertFalse(diag.penalizedHealth)

            // Healthy independent source (kuwo) must remain completely unblocked during GD expiry probe
            val independentRes = engine.unblock("81005", "独立源曲", "歌手", listOf("kuwo"), 200_000L)
            assertNotNull("Healthy independent source must not be blocked", independentRes)
            assertEquals("kuwo", independentRes!!.platform)

            releaseExpiryProbe.countDown()
            val recovered = probeFuture.get(5, TimeUnit.SECONDS)
            assertNotNull("Single expiry probe should succeed and recover", recovered)
            assertFalse(engine.healthTracker.isCoolingDown("pyncmd"))
            assertFalse(engine.healthTracker.isCoolingDown("gdmusic"))
        } finally {
            pool.shutdownNow()
        }
    }

    @Test
    fun staleInFlightFailureDoesNotExtendCooldownOrCorruptRecoveredHealth() {
        val now = AtomicLong(1_700_000_000_000L)
        val staleEntered = CountDownLatch(1)
        val releaseStale = CountDownLatch(1)
        val mode = AtomicInteger(0) // 0=stale slow 502, 1=fast 502, 2=fast 200 ok

        val engine = makeEngine(
            clockMs = now::get,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                if (!url.contains("music-api.gdstudio.xyz")) {
                    jsonResp(req, 200, "{}")
                } else if (url.contains("id=82000")) {
                    staleEntered.countDown()
                    releaseStale.await(5, TimeUnit.SECONDS)
                    jsonResp(req, 502, """{"error":"stale_down"}""")
                } else if (mode.get() == 2) {
                    jsonResp(req, 200, """{"url":"https://cdn.example.org/fresh_ok.mp3","br":320}""")
                } else {
                    jsonResp(req, 502, """{"error":"down"}""")
                }
            }
        )

        val pool = Executors.newSingleThreadExecutor()
        try {
            // Start slow request at t=0 BEFORE cooldown trips
            val staleFuture = pool.submit<MusicUnblockEngine.UnblockResult?> {
                engine.unblock("82000", "过期请求", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true)
            }
            assertTrue(staleEntered.await(3, TimeUnit.SECONDS))

            // Trip cooldown at t=2_000L -> cooldownUntilMs must be 302_000L
            mode.set(1)
            now.addAndGet(1_000L)
            assertNull(engine.unblock("82001", "故障1", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
            now.addAndGet(1_000L)
            assertNull(engine.unblock("82002", "故障2", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
            assertTrue(engine.healthTracker.isCoolingDown("pyncmd"))

            // Advance 15s (to t=17_000L) and let stale t=0 request finally finish with 502
            now.addAndGet(15_000L)
            releaseStale.countDown()
            assertNull(staleFuture.get(5, TimeUnit.SECONDS))

            // Stale pre-cooldown failure must NOT extend cooldown past t=302_000L
            now.set(1_700_000_000_000L + 302_000L)
            assertFalse("Stale pre-cooldown failure must not extend cooldown window", engine.healthTracker.isCoolingDown("pyncmd"))

            // Scenario B: Stale failure after recovery must NOT pollute healthy failure counter
            val stale2Entered = CountDownLatch(1)
            val releaseStale2 = CountDownLatch(1)
            val engine2 = makeEngine(
                clockMs = now::get,
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("id=82100") -> {
                            stale2Entered.countDown()
                            releaseStale2.await(5, TimeUnit.SECONDS)
                            jsonResp(req, 502, """{"error":"stale_after_recovery"}""")
                        }
                        url.contains("id=82103") ->
                            jsonResp(req, 200, """{"url":"https://cdn.example.org/recovered_82103.mp3","br":320}""")
                        else -> jsonResp(req, 502, """{"error":"down"}""")
                    }
                }
            )
            val fStale2 = pool.submit<MusicUnblockEngine.UnblockResult?> {
                engine2.unblock("82100", "过期请求2", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true)
            }
            assertTrue(stale2Entered.await(3, TimeUnit.SECONDS))

            // Trip and recover via half-open probe at +20s
            now.addAndGet(1_000L)
            assertNull(engine2.unblock("82101", "故障", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
            assertNull(engine2.unblock("82102", "故障", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
            assertTrue(engine2.healthTracker.isCoolingDown("pyncmd"))
            now.addAndGet(20_000L)
            assertNotNull(engine2.unblock("82103", "恢复", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
            assertFalse(engine2.healthTracker.isCoolingDown("pyncmd"))

            // Now release the stale request started BEFORE recovery
            now.addAndGet(500L)
            releaseStale2.countDown()
            assertNull(fStale2.get(5, TimeUnit.SECONDS))

            // A single fresh failure afterwards must NOT trip cooldown (threshold is 2, stale must be ignored!)
            now.addAndGet(500L)
            assertNull(engine2.unblock("82104", "新单次故障", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
            assertFalse("Stale pre-recovery failure must not pollute post-recovery failure count", engine2.healthTracker.isCoolingDown("pyncmd"))
        } finally {
            pool.shutdownNow()
        }
    }

    @Test
    fun allCooledFallbackDeduplicatesSharedGdAliasesAndPreservesIndependentSource() {
        val now = AtomicLong(1_700_000_000_000L)
        val gdCalls = AtomicInteger(0)
        val gdSearchCalls = AtomicInteger(0)
        val miguCalls = AtomicInteger(0)

        val engine = makeEngine(
            clockMs = now::get,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("music-api.gdstudio.xyz") -> {
                        gdCalls.incrementAndGet()
                        if (url.contains("types=search")) gdSearchCalls.incrementAndGet()
                        jsonResp(req, 503, """{"error":"limited"}""")
                    }
                    url.contains("pd.musicapp.migu.cn") -> {
                        miguCalls.incrementAndGet()
                        jsonResp(req, 200, """{"songResultData":{"result":[{"name":"去重曲","singers":[{"name":"歌手"}],"duration":200,"copyrightId":"60054709001","contentId":"60054709002"}]}}""")
                    }
                    url.contains("c.musicapp.migu.cn") ->
                        jsonResp(req, 200, """{"resource":[{"duration":"03:20","newRateFormats":[{"androidUrl":"https://freetyst.nf.migu.cn/dedup.mp3"}]}]}""")
                    else -> jsonResp(req, 502, "{}")
                }
            }
        )

        // Cool down shared GD + migu + kuwo
        engine.healthTracker.recordGdConnection(false)
        engine.healthTracker.recordGdConnection(false)
        engine.healthTracker.recordFailure("migu")
        engine.healthTracker.recordFailure("migu")
        engine.healthTracker.recordFailure("kuwo")
        engine.healthTracker.recordFailure("kuwo")

        // 1. Shared-GD-only pair ["pyncmd", "gdmusic"] with yieldCooledSharedGd=true must yield before probe window
        gdCalls.set(0)
        assertNull(engine.unblock("83001", "去重曲", "歌手", listOf("pyncmd", "gdmusic"), 200_000L, yieldCooledSharedGd = true))
        assertEquals("Cooled shared-GD-only pair must not bypass single-probe yield gate", 0, gdCalls.get())

        // 2. All-cooled multi-source ["pyncmd", "gdmusic", "migu", "kuwo"] must NOT fire both pyncmd & gdmusic;
        //    migu (independent source) must be included in the fallback batch and succeed!
        gdCalls.set(0)
        miguCalls.set(0)
        val res = engine.unblock(
            "83002", "去重曲", "歌手",
            listOf("pyncmd", "gdmusic", "migu", "kuwo"),
            200_000L,
            yieldCooledSharedGd = true
        )
        assertNotNull("Independent source migu must not be starved by duplicate shared GD aliases", res)
        assertEquals("migu", res!!.platform)
        assertTrue("migu must have been attempted", miguCalls.get() >= 1)
        assertEquals("gdmusic must not run concurrently with pyncmd in cooled fallback", 0, gdSearchCalls.get())
        assertTrue("At most 1 shared GD alias request on 503 in cooled fallback batch", gdCalls.get() <= 1)
    }

    @Test
    fun emptyResultsMismatchAndCancelDoNotPenalizeAndPrefetchYieldsToForegroundWithoutDuplicate() {
        val now = AtomicLong(1_700_000_000_000L)
        val fgEntered = CountDownLatch(1)
        val releaseFg = CountDownLatch(1)
        val kuwoCalls = AtomicInteger(0)

        val engine = makeEngine(
            clockMs = now::get,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("music-api.gdstudio.xyz") ->
                        jsonResp(req, 200, """{"url":""}""")
                    url.contains("pd.musicapp.migu.cn") ->
                        jsonResp(req, 200, """{"songResultData":{"result":[{"name":"完全无关的歌","singers":[{"name":"路人"}],"duration":200,"copyrightId":"1","contentId":"2"}]}}""")
                    url.contains("search.kuwo.cn") -> {
                        kuwoCalls.incrementAndGet()
                        fgEntered.countDown()
                        releaseFg.await(5, TimeUnit.SECONDS)
                        jsonResp(req, 200, """{"abslist":[{"MUSICRID":"MUSIC_8401","SONGNAME":"前台优先","ARTIST":"歌手","DURATION":"200"}]}""")
                    }
                    url.contains("antiserver.kuwo.cn") ->
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/fg_8401.mp3"}""")
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )

        // Repeated empty results & candidate mismatches never cool down GD or migu
        repeat(3) { i ->
            assertNull(engine.unblock("8400$i", "前台优先", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
            assertNull(engine.unblock("8400$i", "前台优先", "歌手", listOf("migu"), 200_000L))
        }
        assertFalse(engine.healthTracker.isCoolingDown("pyncmd"))
        assertFalse(engine.healthTracker.isCoolingDown("gdmusic"))
        assertFalse(engine.healthTracker.isCoolingDown("migu"))

        // Foreground-first: speculative prefetch yields to active foreground kuwo request with 0 duplicate search
        val epoch = engine.currentPrefetchHandoffEpoch()
        val pool = Executors.newSingleThreadExecutor()
        try {
            val fgFuture = pool.submit<MusicUnblockEngine.UnblockResult?> {
                engine.unblock(
                    "84010", "前台优先", "歌手",
                    listOf("kuwo"), 200_000L,
                    allowPrefetchHandoff = true
                )
            }
            assertTrue(fgEntered.await(3, TimeUnit.SECONDS))
            val callsBeforePrefetch = kuwoCalls.get()

            val prefetchRes = engine.unblock(
                "84010", "前台优先", "歌手",
                listOf("kuwo"), 200_000L,
                speculativePrefetchHandoffEpoch = epoch
            )
            assertNull(prefetchRes)
            assertEquals("Prefetch must not issue duplicate network call while foreground is in flight", callsBeforePrefetch, kuwoCalls.get())
            assertEquals(
                SourceOutcomeCategory.FOREGROUND_IN_FLIGHT_SKIPPED,
                engine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.category
            )

            releaseFg.countDown()
            val fgRes = fgFuture.get(5, TimeUnit.SECONDS)
            assertNotNull(fgRes)
            assertEquals("kuwo", fgRes!!.platform)
        } finally {
            pool.shutdownNow()
        }
    }
}
