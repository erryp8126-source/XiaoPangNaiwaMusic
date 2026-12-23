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

    @Test
    fun mixedAutoArrivesFirstAtExpiryCompetesAtomicallyWithSingleGdAuto() {
        val now = AtomicLong(1_700_000_000_000L)
        val gdCalls = AtomicInteger(0)
        val phase = AtomicInteger(0) // 0=503 trip, 1=block then 200 ok
        val mixedGdEntered = CountDownLatch(1)
        val releaseMixedGd = CountDownLatch(1)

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
                            mixedGdEntered.countDown()
                            releaseMixedGd.await(5, TimeUnit.SECONDS)
                            jsonResp(req, 200, """{"url":"https://cdn.example.org/mixed_expiry_ok.mp3","br":320}""")
                        }
                    }
                    url.contains("pd.musicapp.migu.cn") ->
                        jsonResp(req, 200, """{"songResultData":{"result":[]}}""")
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )

        // Trip shared GD cooldown
        assertNull(engine.unblock("85001", "混合到期", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        assertNull(engine.unblock("85002", "混合到期", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        assertTrue(engine.healthTracker.isCoolingDown("pyncmd"))

        // Advance to natural cooldown expiry (300_000ms)
        now.addAndGet(300_000L)
        phase.set(1)
        gdCalls.set(0)

        val pool = Executors.newSingleThreadExecutor()
        try {
            // Mixed auto caller (without yieldCooledSharedGd=true, matching native multi-source/recovery) arrives FIRST
            val mixedFuture = pool.submit<MusicUnblockEngine.UnblockResult?> {
                engine.unblock("85003", "混合到期", "歌手", listOf("pyncmd", "migu"), 200_000L, yieldCooledSharedGd = false)
            }
            assertTrue("Mixed auto must enter expiry GD probe", mixedGdEntered.await(3, TimeUnit.SECONDS))

            // Concurrent single-GD auto arriving at same expiry must yield with 0 GD calls
            val concurrentSingleGd = engine.unblock("85004", "混合到期", "歌手", listOf("gdmusic"), 200_000L, yieldCooledSharedGd = true)
            assertNull("Single-GD auto must yield while mixed expiry probe is in flight", concurrentSingleGd)
            assertEquals("Exactly 1 GD expiry probe allowed across mixed + single-GD", 1, gdCalls.get())
            assertEquals(
                SourceOutcomeCategory.COOLED_SKIPPED,
                engine.getLastRequestDiagnostics()!!.outcomes["gdmusic"]!!.category
            )

            // Concurrent GD-only multi-source (without yieldCooledSharedGd) must ALSO skip in-flight GD probe
            val concurrentGdPair = engine.unblock("85005", "混合到期", "歌手", listOf("pyncmd", "gdmusic"), 200_000L, yieldCooledSharedGd = false)
            assertNull("GD-only pair must skip while expiry probe is in flight", concurrentGdPair)
            assertEquals("Still exactly 1 GD call", 1, gdCalls.get())

            releaseMixedGd.countDown()
            val mixedRes = mixedFuture.get(5, TimeUnit.SECONDS)
            assertNotNull("Mixed expiry probe should succeed", mixedRes)
            assertEquals("pyncmd", mixedRes!!.platform)
            assertFalse(engine.healthTracker.isCoolingDown("pyncmd"))
        } finally {
            pool.shutdownNow()
        }
    }

    @Test
    fun allCooledMixedBeforeProbeWindowSkipsSharedGdAndPreservesIndependentFallback() {
        val now = AtomicLong(1_700_000_000_000L)
        val gdCalls = AtomicInteger(0)
        val miguCalls = AtomicInteger(0)

        val engine = makeEngine(
            clockMs = now::get,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("music-api.gdstudio.xyz") -> {
                        gdCalls.incrementAndGet()
                        jsonResp(req, 503, """{"error":"limited"}""")
                    }
                    url.contains("pd.musicapp.migu.cn") -> {
                        miguCalls.incrementAndGet()
                        jsonResp(req, 200, """{"songResultData":{"result":[{"name":"全冷保底","singers":[{"name":"歌手"}],"duration":200,"copyrightId":"60054709101","contentId":"60054709102"}]}}""")
                    }
                    url.contains("c.musicapp.migu.cn") ->
                        jsonResp(req, 200, """{"resource":[{"duration":"03:20","newRateFormats":[{"androidUrl":"https://freetyst.nf.migu.cn/all_cooled_ok.mp3"}]}]}""")
                    else -> jsonResp(req, 502, "{}")
                }
            }
        )

        // Trip shared GD, migu, and kuwo at t=0 (GD probe window opens at t=20_000L)
        engine.healthTracker.recordGdConnection(false)
        engine.healthTracker.recordGdConnection(false)
        engine.healthTracker.recordFailure("migu")
        engine.healthTracker.recordFailure("migu")
        engine.healthTracker.recordFailure("kuwo")
        engine.healthTracker.recordFailure("kuwo")

        // At t=5_000L (BEFORE 20s window), mixed all-cooled caller (even with yieldCooledSharedGd=false)
        // MUST make 0 GD calls while preserving independent cooled fallback (migu)
        now.addAndGet(5_000L)
        gdCalls.set(0)
        miguCalls.set(0)
        val res = engine.unblock(
            "86001", "全冷保底", "歌手",
            listOf("pyncmd", "gdmusic", "migu", "kuwo"),
            200_000L,
            yieldCooledSharedGd = false
        )
        assertNotNull("Independent fallback migu must succeed when all sources cooled", res)
        assertEquals("migu", res!!.platform)
        assertEquals("Shared GD calls MUST be 0 before probe window even in all-cooled mixed mode", 0, gdCalls.get())
        assertTrue("Independent migu must have been attempted", miguCalls.get() >= 1)
    }

    @Test
    fun prefetchYieldsSharedGdProbeSlotAtExpiryAndDuringCooldownToForeground() {
        val now = AtomicLong(1_700_000_000_000L)
        val gdCalls = AtomicInteger(0)
        val miguCalls = AtomicInteger(0)
        val gdHealthy = AtomicInteger(0)

        val engine = makeEngine(
            clockMs = now::get,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("music-api.gdstudio.xyz") -> {
                        gdCalls.incrementAndGet()
                        if (gdHealthy.get() == 1) {
                            jsonResp(req, 200, """{"url":"https://cdn.example.org/fg_probe_ok.mp3","br":320}""")
                        } else {
                            jsonResp(req, 503, """{"error":"busy"}""")
                        }
                    }
                    url.contains("pd.musicapp.migu.cn") -> {
                        miguCalls.incrementAndGet()
                        jsonResp(req, 200, """{"songResultData":{"result":[]}}""")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )

        // Trip shared GD cooldown
        assertNull(engine.unblock("87001", "预取让位", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        assertNull(engine.unblock("87002", "预取让位", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        assertTrue(engine.healthTracker.isCoolingDown("pyncmd"))

        // Advance to natural expiry (300_000ms) -> prefetch arrives before foreground
        now.addAndGet(300_000L)
        gdHealthy.set(1)
        gdCalls.set(0)
        miguCalls.set(0)
        val epoch = engine.currentPrefetchHandoffEpoch()

        val prefetchRes = engine.unblock(
            "87003", "预取让位", "歌手",
            listOf("pyncmd", "migu"),
            200_000L,
            speculativePrefetchHandoffEpoch = epoch
        )
        assertNull(prefetchRes)
        assertEquals("Speculative prefetch must yield shared GD expiry probe (0 GD calls)", 0, gdCalls.get())
        assertTrue("Healthy independent migu must still run in prefetch", miguCalls.get() >= 1)
        assertEquals(
            SourceOutcomeCategory.COOLED_SKIPPED,
            engine.getLastRequestDiagnostics()!!.outcomes["pyncmd"]!!.category
        )

        // Foreground immediately gets the expiry probe slot and recovers GD
        val fgRes = engine.unblock("87004", "预取让位", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true)
        assertNotNull("Foreground must win the expiry probe after prefetch yielded", fgRes)
        assertEquals(1, gdCalls.get())
        assertFalse(engine.healthTracker.isCoolingDown("pyncmd"))
    }

    @Test
    fun independentSourceWinDuringMixedGdProbeReleasesTokenWithoutMarkingGdSuccessOrFault() {
        val now = AtomicLong(1_700_000_000_000L)
        val gdCalls = AtomicInteger(0)
        val gdPhase = AtomicInteger(0) // 0=block during mixed race, 1=200 ok for immediate next probe
        val gdProbeEntered = CountDownLatch(1)
        val miguMayWin = CountDownLatch(1)

        val engine = makeEngine(
            clockMs = now::get,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("music-api.gdstudio.xyz") -> {
                        gdCalls.incrementAndGet()
                        if (gdPhase.get() == 0) {
                            gdProbeEntered.countDown()
                            // Stay blocked until interrupted when independent migu wins
                            try {
                                Thread.sleep(5_000L)
                            } catch (e: InterruptedException) {
                                throw e
                            }
                            jsonResp(req, 502, "{}")
                        } else if (url.contains("types=search")) {
                            jsonResp(req, 200, """[{"id":"999","name":"独立胜出","artist":["歌手"],"source":"joox"}]""")
                        } else {
                            jsonResp(req, 200, """{"url":"https://cdn.example.org/gd_after_release.mp3","br":320}""")
                        }
                    }
                    url.contains("pd.musicapp.migu.cn") -> {
                        // Wait until GD probe has actually started so we test active-probe cancellation!
                        gdProbeEntered.await(3, TimeUnit.SECONDS)
                        miguMayWin.await(3, TimeUnit.SECONDS)
                        jsonResp(req, 200, """{"songResultData":{"result":[{"name":"独立胜出","singers":[{"name":"歌手"}],"duration":200,"copyrightId":"60054709201","contentId":"60054709202"}]}}""")
                    }
                    url.contains("c.musicapp.migu.cn") ->
                        jsonResp(req, 200, """{"resource":[{"duration":"03:20","newRateFormats":[{"androidUrl":"https://freetyst.nf.migu.cn/ind_win.mp3"}]}]}""")
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )

        // Trip shared GD and migu cooldown at t=0, advance to t=20_000ms (GD cooling probe window open!)
        engine.healthTracker.recordGdConnection(false)
        engine.healthTracker.recordGdConnection(false)
        engine.healthTracker.recordFailure("migu")
        engine.healthTracker.recordFailure("migu")
        assertTrue(engine.healthTracker.isCoolingDown("pyncmd"))
        now.addAndGet(20_000L)
        gdCalls.set(0)

        val pool = Executors.newSingleThreadExecutor()
        try {
            val mixedFuture = pool.submit<MusicUnblockEngine.UnblockResult?> {
                engine.unblock("88001", "独立胜出", "歌手", listOf("pyncmd", "migu"), 200_000L, yieldCooledSharedGd = false)
            }
            assertTrue("pyncmd should enter cooling probe in mixed race", gdProbeEntered.await(3, TimeUnit.SECONDS))
            // Prove mixed pyncmd ACTUALLY holds the single GD probe token while in flight
            val callsWhileHeld = gdCalls.get()
            assertNull(engine.unblock("88099", "并发探测", "歌手", listOf("gdmusic"), 200_000L, yieldCooledSharedGd = true))
            assertEquals("Concurrent GD must yield while mixed probe holds token", callsWhileHeld, gdCalls.get())
            // Allow independent migu to win while pyncmd probe is in flight
            miguMayWin.countDown()
            val winner = mixedFuture.get(5, TimeUnit.SECONDS)
            assertNotNull(winner)
            assertEquals("migu", winner!!.platform)
        } finally {
            pool.shutdownNow()
        }

        // 1. Independent migu win MUST NOT have marked cooling GD as recovered!
        assertTrue("Independent migu win must NOT mark cooling GD as succeeded/recovered", engine.healthTracker.isCoolingDown("pyncmd"))
        // 2. Token MUST be released synchronously without fault backoff (0ms later next GD probe immediately succeeds!)
        assertFalse("Probe slot must already be released", engine.healthTracker.isSharedGdProbeInFlight())
        gdPhase.set(1)
        val callsBeforeNext = gdCalls.get()
        val nextGd = engine.unblock("88002", "独立胜出", "歌手", listOf("gdmusic"), 200_000L, yieldCooledSharedGd = true)
        assertNotNull("Next request must immediately probe GD (0ms later, no 40s fault backoff)", nextGd)
        assertTrue(gdCalls.get() > callsBeforeNext)
        assertFalse(engine.healthTracker.isCoolingDown("gdmusic"))
    }
}
