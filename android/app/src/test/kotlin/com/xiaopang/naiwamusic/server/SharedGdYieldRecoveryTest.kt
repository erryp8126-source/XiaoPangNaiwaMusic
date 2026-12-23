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
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class SharedGdYieldRecoveryTest {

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
    fun cooledSharedGdFastYieldsSingleSourceWhileIndependentSourcesProceedNormally() {
        val now = AtomicLong(1_700_000_000_000L)
        val gdCalls = AtomicInteger(0)
        val kuwoCalls = AtomicInteger(0)
        val engine = makeEngine(
            clockMs = now::get,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("music-api.gdstudio.xyz") -> {
                        gdCalls.incrementAndGet()
                        jsonResp(req, 502, """{"error":"bad gateway"}""")
                    }
                    url.contains("search.kuwo.cn") -> {
                        kuwoCalls.incrementAndGet()
                        jsonResp(req, 200, """{"abslist":[{"MUSICRID":"MUSIC_701","SONGNAME":"好歌","ARTIST":"歌手","DURATION":"200"}]}""")
                    }
                    url.contains("antiserver.kuwo.cn") ->
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_701.mp3"}""")
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )

        // Two consecutive GD 502 requests enter shared cooldown (1 request = 1 shared failure)
        assertNull(engine.unblock("10011", "好歌", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        assertFalse("Single failing request must not trip cooldown", engine.healthTracker.isCoolingDown("pyncmd"))
        assertFalse(engine.healthTracker.isCoolingDown("gdmusic"))
        assertNull(engine.unblock("10012", "好歌", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        val callsAfterTrip = gdCalls.get()
        assertTrue("Expected GD calls to trip cooldown", callsAfterTrip >= 2)
        assertTrue(engine.healthTracker.isCoolingDown("pyncmd"))
        assertTrue(engine.healthTracker.isCoolingDown("gdmusic"))

        // First round, same-song retry, forceRefresh, and alias gdmusic all fast-skip with 0 HTTP calls
        for ((src, refresh) in listOf("pyncmd" to false, "pyncmd" to true, "gdmusic" to false, "gdmusic" to true)) {
            val timeoutSeen = AtomicBoolean(false)
            val res = engine.unblock(
                songId = "10001",
                songName = "好歌",
                artists = "歌手",
                enabledSources = listOf(src),
                expectedDurationMs = 200_000L,
                forceRefresh = refresh,
                timeoutSeen = timeoutSeen,
                yieldCooledSharedGd = true
            )
            assertNull(res)
            assertFalse("Cooled skip must not set timeoutSeen", timeoutSeen.get())
            val rec = engine.getLastRequestDiagnostics()!!.outcomes[src]!!
            assertEquals(SourceOutcomeCategory.COOLED_SKIPPED, rec.category)
            assertFalse(rec.penalizedHealth)
            assertEquals(0L, rec.elapsedMs)
        }
        assertEquals("Cooled skips must issue zero GD requests", callsAfterTrip, gdCalls.get())

        // Independent source (kuwo) continues completely unaffected
        val kw = engine.unblock("10001", "好歌", "歌手", listOf("kuwo"), 200_000L)
        assertNotNull(kw)
        assertEquals("kuwo", kw!!.platform)
        assertEquals(1, kuwoCalls.get())
    }

    @Test
    fun halfOpenSingleProbeIsAtomicAcrossAliasesBacksOff20To40To60AndClearsBothOnRecovery() {
        val now = AtomicLong(1_700_000_000_000L)
        val gdCalls = AtomicInteger(0)
        val gdMode = AtomicInteger(0) // 0=502 fault, 1=200 ok, 2=200 empty
        val probeEntered = CountDownLatch(1)
        val releaseProbe = CountDownLatch(1)
        val blockNextProbe = AtomicBoolean(false)

        val engine = makeEngine(
            clockMs = now::get,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                if (url.contains("music-api.gdstudio.xyz")) {
                    gdCalls.incrementAndGet()
                    if (blockNextProbe.getAndSet(false)) {
                        probeEntered.countDown()
                        releaseProbe.await(5, TimeUnit.SECONDS)
                    }
                    when (gdMode.get()) {
                        1 -> jsonResp(req, 200, """{"url":"https://cdn.example.org/gd_ok.mp3","br":320}""")
                        2 -> if (url.contains("types=search")) {
                            jsonResp(req, 200, "[]")
                        } else {
                            jsonResp(req, 200, """{"url":""}""")
                        }
                        else -> jsonResp(req, 502, """{"error":"down"}""")
                    }
                } else {
                    jsonResp(req, 200, "{}")
                }
            }
        )

        // Trip cooldown at t=0 with two consecutive failing requests
        assertNull(engine.unblock("20011", "测试", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        assertFalse("First fault alone must not cool down GD", engine.healthTracker.isCoolingDown("pyncmd"))
        assertNull(engine.unblock("20012", "测试", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        val baselineCalls = gdCalls.get()
        assertTrue(engine.healthTracker.isCoolingDown("pyncmd"))

        // At t=+19_999ms still inside 20s initial backoff -> 0 calls
        now.addAndGet(19_999L)
        assertNull(engine.unblock("20002", "测试", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        assertEquals(baselineCalls, gdCalls.get())

        // At t=+20_000ms: concurrent pyncmd + gdmusic -> EXACTLY ONE probe admitted!
        now.addAndGet(1L)
        blockNextProbe.set(true)
        val pool = Executors.newFixedThreadPool(2)
        try {
            val f1 = pool.submit<MusicUnblockEngine.UnblockResult?> {
                engine.unblock("20003", "测试", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true)
            }
            assertTrue("First probe should enter HTTP executor", probeEntered.await(3, TimeUnit.SECONDS))
            val concurrentSkipped = engine.unblock("20003", "测试", "歌手", listOf("gdmusic"), 200_000L, yieldCooledSharedGd = true)
            assertNull(concurrentSkipped)
            assertEquals(
                SourceOutcomeCategory.COOLED_SKIPPED,
                engine.getLastRequestDiagnostics()!!.outcomes["gdmusic"]!!.category
            )
            releaseProbe.countDown()
            assertNull(f1.get(5, TimeUnit.SECONDS))
        } finally {
            pool.shutdownNow()
        }
        val afterProbe1Calls = gdCalls.get()
        assertTrue("Exactly one probe burst executed", afterProbe1Calls > baselineCalls)

        // Probe #1 failed -> backoff doubled to 40s (next allowed at t=60_000)
        now.addAndGet(39_999L) // t=59_999
        assertNull(engine.unblock("20004", "测试", "歌手", listOf("gdmusic"), 200_000L, yieldCooledSharedGd = true))
        assertEquals(afterProbe1Calls, gdCalls.get())

        // Probe #2 at t=60_000 fails -> backoff capped at 60s (next allowed at t=120_000)
        now.addAndGet(1L)
        assertNull(engine.unblock("20005", "测试", "歌手", listOf("gdmusic"), 200_000L, yieldCooledSharedGd = true))
        val afterProbe2Calls = gdCalls.get()
        assertTrue(afterProbe2Calls > afterProbe1Calls)

        now.addAndGet(59_999L) // t=119_999
        assertNull(engine.unblock("20006", "测试", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        assertEquals(afterProbe2Calls, gdCalls.get())

        // Probe #3 at t=120_000 returns 200 OK -> clears cooldown for BOTH aliases!
        now.addAndGet(1L)
        gdMode.set(1)
        val recovered = engine.unblock("20007", "测试", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true)
        assertNotNull(recovered)
        assertEquals("pyncmd", recovered!!.platform)
        assertFalse(engine.healthTracker.isCoolingDown("pyncmd"))
        assertFalse(engine.healthTracker.isCoolingDown("gdmusic"))

        // Re-trip and confirm HTTP 200 empty (NEUTRAL_MISS) keeps cooldown protected without doubling backoff
        gdMode.set(0)
        assertNull(engine.unblock("20081", "测试", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        assertNull(engine.unblock("20082", "测试", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        assertTrue(engine.healthTracker.isCoolingDown("gdmusic"))
        now.addAndGet(20_000L)
        gdMode.set(2) // HTTP 200 empty
        val callsBeforeEmpty = gdCalls.get()
        assertNull(engine.unblock("20091", "测试", "歌手", listOf("gdmusic"), 200_000L, yieldCooledSharedGd = true))
        val callsAfterEmpty = gdCalls.get()
        assertTrue("Empty probe should have run", callsAfterEmpty > callsBeforeEmpty)
        assertTrue("HTTP 200 empty must not lift cooldown early", engine.healthTracker.isCoolingDown("pyncmd"))
        assertTrue("HTTP 200 empty must not lift cooldown early", engine.healthTracker.isCoolingDown("gdmusic"))

        // Backoff stays at 20s (not doubled to 40s, not wedged)
        now.addAndGet(19_999L)
        assertNull(engine.unblock("20092", "测试", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        assertEquals(callsAfterEmpty, gdCalls.get())
        now.addAndGet(1L)
        gdMode.set(1)
        val recoveredAfterEmpty = engine.unblock("20093", "测试", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true)
        assertNotNull("Real playable result recovers after neutral miss", recoveredAfterEmpty)
        assertFalse(engine.healthTracker.isCoolingDown("pyncmd"))
        assertFalse(engine.healthTracker.isCoolingDown("gdmusic"))

        gdMode.set(0)
        assertNull(engine.unblock("20101", "测试", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        assertNull(engine.unblock("20102", "测试", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        assertTrue(engine.healthTracker.isCoolingDown("pyncmd"))
        now.addAndGet(MusicUnblockEngine.SOURCE_COOLDOWN_MS)
        assertFalse("Natural cooldown expiry restores both aliases", engine.healthTracker.isCoolingDown("pyncmd"))
        assertFalse(engine.healthTracker.isCoolingDown("gdmusic"))
    }

    @Test
    fun cancelledHalfOpenProbeReleasesGateImmediatelyWithoutExtendingBackoff() {
        val now = AtomicLong(1_700_000_000_000L)
        val gdCalls = AtomicInteger(0)
        val gdMode = AtomicInteger(0)
        val cancelledFlag = AtomicBoolean(false)
        val probeEntered = CountDownLatch(1)

        val engine = makeEngine(
            clockMs = now::get,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                if (url.contains("music-api.gdstudio.xyz")) {
                    gdCalls.incrementAndGet()
                    if (gdMode.get() == 1) {
                        probeEntered.countDown()
                        Thread.sleep(300L)
                        jsonResp(req, 502, "{}")
                    } else if (gdMode.get() == 2) {
                        if (url.contains("types=search")) {
                            jsonResp(req, 200, """[{"id":"555","name":"取消测试","artist":["歌手"],"source":"joox"}]""")
                        } else {
                            jsonResp(req, 200, """{"url":"https://cdn.example.org/ok_after_cancel.mp3","br":320}""")
                        }
                    } else {
                        jsonResp(req, 502, "{}")
                    }
                } else {
                    jsonResp(req, 200, "{}")
                }
            }
        )

        assertNull(engine.unblock("30011", "取消测试", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        assertNull(engine.unblock("30012", "取消测试", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        assertTrue(engine.healthTracker.isCoolingDown("pyncmd"))

        now.addAndGet(20_000L)
        gdMode.set(1)
        val pool = Executors.newSingleThreadExecutor()
        try {
            val f = pool.submit<MusicUnblockEngine.UnblockResult?> {
                engine.unblock(
                    "30002", "取消测试", "歌手", listOf("pyncmd"), 200_000L,
                    isCancelled = { cancelledFlag.get() },
                    yieldCooledSharedGd = true
                )
            }
            assertTrue(probeEntered.await(3, TimeUnit.SECONDS))
            cancelledFlag.set(true)
            assertNull(f.get(5, TimeUnit.SECONDS))
        } finally {
            pool.shutdownNow()
        }

        // Immediately (0ms later!) the next request must be allowed to probe instead of waiting 40s
        gdMode.set(2)
        val callsBeforeRetry = gdCalls.get()
        val ok = engine.unblock("30003", "取消测试", "歌手", listOf("gdmusic"), 200_000L, yieldCooledSharedGd = true)
        assertNotNull("Cancelled probe must release gate immediately", ok)
        assertTrue(gdCalls.get() > callsBeforeRetry)
        assertFalse(engine.healthTracker.isCoolingDown("pyncmd"))
    }

    @Test
    fun scopeBoundariesPreserveManualGdOnlyAllCooledFallbackCacheHitAndNonFaultMisses() {
        val now = AtomicLong(1_700_000_000_000L)
        val gdCalls = AtomicInteger(0)
        val independentCalls = AtomicInteger(0)
        val gdMode = AtomicInteger(1) // start healthy to populate cache
        val engine = makeEngine(
            clockMs = now::get,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("music-api.gdstudio.xyz") -> {
                        gdCalls.incrementAndGet()
                        when (gdMode.get()) {
                            1 -> jsonResp(req, 200, """{"url":"https://cdn.example.org/cached_gd.mp3","br":320}""")
                            2 -> if (url.contains("types=search")) {
                            jsonResp(req, 200, "[]")
                        } else {
                            jsonResp(req, 200, """{"url":""}""")
                        }
                            else -> jsonResp(req, 502, "{}")
                        }
                    }
                    url.contains("search.kuwo.cn") -> {
                        independentCalls.incrementAndGet()
                        jsonResp(req, 502, "{}")
                    }
                    url.contains("pd.musicapp.migu.cn") -> {
                        independentCalls.incrementAndGet()
                        jsonResp(req, 502, "{}")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )

        // 1. Non-fault HTTP 200 empty misses never cool down GD
        gdMode.set(2)
        repeat(3) {
            assertNull(engine.unblock("4000$it", "空结果", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        }
        assertFalse(engine.healthTracker.isCoolingDown("pyncmd"))

        // 2. Populate verified cache while healthy
        gdMode.set(1)
        val cachedSeed = engine.unblock("40010", "缓存曲", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true)
        assertNotNull(cachedSeed)

        // 3. Trip shared GD cooldown with two consecutive failing requests
        gdMode.set(0)
        assertNull(engine.unblock("40011", "故障曲", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        assertFalse(engine.healthTracker.isCoolingDown("pyncmd"))
        assertNull(engine.unblock("40012", "故障曲", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        assertTrue(engine.healthTracker.isCoolingDown("pyncmd"))
        val callsAfterTrip = gdCalls.get()

        // 4. Verified cache hit still succeeds even while cooled with yieldCooledSharedGd=true
        val cacheHit = engine.unblock("40010", "缓存曲", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true)
        assertNotNull(cacheHit)
        assertTrue(cacheHit!!.fromCache)
        assertEquals(callsAfterTrip, gdCalls.get())

        // 5. yieldCooledSharedGd=false (manual / GD-only / legacy callers) still executes fallback request
        assertNull(engine.unblock("40012", "手动曲", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = false))
        assertTrue("Manual/GD-only must bypass yield skip", gdCalls.get() > callsAfterTrip)

        // 6. Truly multi-source all-cooled fallback before GD probe window must keep GD at 0 while attempting independent cooled sources
        engine.healthTracker.recordFailure("kuwo")
        engine.healthTracker.recordFailure("kuwo")
        engine.healthTracker.recordFailure("migu")
        engine.healthTracker.recordFailure("migu")
        val callsBeforeMulti = gdCalls.get()
        val indCallsBeforeMulti = independentCalls.get()
        assertNull(engine.unblock("40013", "全冷曲", "歌手", listOf("pyncmd", "migu", "kuwo"), 200_000L, yieldCooledSharedGd = true))
        assertEquals("Shared GD must remain at 0 calls before probe window even in all-cooled fallback", callsBeforeMulti, gdCalls.get())
        assertTrue("Independent cooled sources must still run as all-cooled fallback", independentCalls.get() > indCallsBeforeMulti)
    }

    @Test
    fun intermediateHttp200DuringHalfOpenProbeKeepsGateClosedForBothAliases() {
        val now = AtomicLong(1_700_000_000_000L)
        val gdCalls = AtomicInteger(0)
        val phase = AtomicInteger(0)
        val br320Entered = CountDownLatch(1)
        val releaseBr320 = CountDownLatch(1)
        val gdUrlEntered = CountDownLatch(1)
        val releaseGdUrl = CountDownLatch(1)

        val engine = makeEngine(
            clockMs = now::get,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                if (!url.contains("music-api.gdstudio.xyz")) {
                    jsonResp(req, 200, "{}")
                } else {
                    gdCalls.incrementAndGet()
                    when (phase.get()) {
                        // Phase 0: trip with 502
                        0 -> jsonResp(req, 502, """{"error":"down"}""")
                        // Phase 1: pyncmd br=999 returns 200 empty, br=320 blocks then returns 502
                        1 -> if (url.contains("br=999")) {
                            jsonResp(req, 200, """{"url":""}""")
                        } else {
                            br320Entered.countDown()
                            releaseBr320.await(5, TimeUnit.SECONDS)
                            jsonResp(req, 502, """{"error":"down"}""")
                        }
                        // Phase 2: gdmusic search returns 200 list, url blocks then returns valid audio
                        2 -> if (url.contains("types=search")) {
                            jsonResp(req, 200, """[{"id":"888","name":"中间态","artist":["歌手"],"source":"joox"}]""")
                        } else {
                            gdUrlEntered.countDown()
                            releaseGdUrl.await(5, TimeUnit.SECONDS)
                            jsonResp(req, 200, """{"url":"https://cdn.example.org/final_ok.mp3","br":320}""")
                        }
                        else -> jsonResp(req, 502, "{}")
                    }
                }
            }
        )

        // Part A: pyncmd intermediate HTTP 200 empty on br=999 must NOT release gate or clear cooldown
        assertNull(engine.unblock("50011", "中间态", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        assertNull(engine.unblock("50012", "中间态", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        assertTrue(engine.healthTracker.isCoolingDown("pyncmd"))
        assertTrue(engine.healthTracker.isCoolingDown("gdmusic"))

        now.addAndGet(20_000L)
        phase.set(1)
        val pool = Executors.newFixedThreadPool(2)
        try {
            val f1 = pool.submit<MusicUnblockEngine.UnblockResult?> {
                engine.unblock("50002", "中间态", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true)
            }
            assertTrue("pyncmd br=320 should have entered after 200 empty on br=999", br320Entered.await(3, TimeUnit.SECONDS))
            assertTrue("Cooldown must stay active after intermediate HTTP 200", engine.healthTracker.isCoolingDown("pyncmd"))
            val callsWhileBlocked = gdCalls.get()
            val barged = engine.unblock("50002", "中间态", "歌手", listOf("gdmusic"), 200_000L, yieldCooledSharedGd = true)
            assertNull(barged)
            assertEquals(callsWhileBlocked, gdCalls.get())
            val rec = engine.getLastRequestDiagnostics()!!.outcomes["gdmusic"]!!
            assertEquals(SourceOutcomeCategory.COOLED_SKIPPED, rec.category)
            assertFalse(rec.penalizedHealth)

            releaseBr320.countDown()
            assertNull(f1.get(5, TimeUnit.SECONDS))
        } finally {
            pool.shutdownNow()
        }

        // Subsequent 502 fault in br=320 doubled backoff to 40s
        val callsAfterFailedProbe = gdCalls.get()
        assertTrue(engine.healthTracker.isCoolingDown("pyncmd"))
        now.addAndGet(39_999L)
        assertNull(engine.unblock("50003", "中间态", "歌手", listOf("gdmusic"), 200_000L, yieldCooledSharedGd = true))
        assertEquals(callsAfterFailedProbe, gdCalls.get())

        // Part B: gdmusic intermediate HTTP 200 on types=search must NOT release gate; final audio recovers both
        now.addAndGet(1L)
        phase.set(2)
        val pool2 = Executors.newFixedThreadPool(2)
        try {
            val f2 = pool2.submit<MusicUnblockEngine.UnblockResult?> {
                engine.unblock("50004", "中间态", "歌手", listOf("gdmusic"), 200_000L, yieldCooledSharedGd = true)
            }
            assertTrue("gdmusic types=url should enter after search 200", gdUrlEntered.await(3, TimeUnit.SECONDS))
            assertTrue("Cooldown must stay active after search HTTP 200", engine.healthTracker.isCoolingDown("gdmusic"))
            val callsWhileBlocked2 = gdCalls.get()
            val barged2 = engine.unblock("50004", "中间态", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true)
            assertNull(barged2)
            assertEquals(callsWhileBlocked2, gdCalls.get())
            assertEquals(
                SourceOutcomeCategory.COOLED_SKIPPED,
                engine.getLastRequestDiagnostics()!!.outcomes["pyncmd"]!!.category
            )

            releaseGdUrl.countDown()
            val recovered = f2.get(5, TimeUnit.SECONDS)
            assertNotNull("Real final playable URL must recover", recovered)
            assertFalse(engine.healthTracker.isCoolingDown("pyncmd"))
            assertFalse(engine.healthTracker.isCoolingDown("gdmusic"))
        } finally {
            pool2.shutdownNow()
        }
    }

    @Test
    fun independentAliasFailureIsNotErasedByOtherAliasSuccessAndStaleTokenIsIgnored() {
        val now = AtomicLong(1_700_000_000_000L)
        val engine = makeEngine(
            clockMs = now::get,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("types=search") ->
                        jsonResp(req, 200, """[{"id":"909","name":"隔离曲","artist":["歌手"],"source":"joox"}]""")
                    url.contains("types=url") ->
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/iso_ok.mp3","br":320}""")
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )

        // One independent failure on pyncmd must NOT be erased by a healthy gdmusic request
        engine.healthTracker.recordFailure("pyncmd")
        assertFalse(engine.healthTracker.isCoolingDown("pyncmd"))
        val gdOk = engine.unblock("60001", "隔离曲", "歌手", listOf("gdmusic"), 200_000L, yieldCooledSharedGd = true)
        assertNotNull(gdOk)
        engine.healthTracker.recordFailure("pyncmd")
        assertTrue("pyncmd prior failure must not have been wiped by gdmusic success", engine.healthTracker.isCoolingDown("pyncmd"))
        assertFalse("gdmusic stays healthy when only pyncmd failed independently", engine.healthTracker.isCoolingDown("gdmusic"))

        // Clear pyncmd and verify stale-token late release cannot clobber a newer active probe
        engine.healthTracker.recordSuccess("pyncmd")
        engine.healthTracker.recordGdConnection(false)
        engine.healthTracker.recordGdConnection(false)
        assertTrue(engine.healthTracker.isCoolingDown("gd-transport"))
        now.addAndGet(20_000L)
        val token1 = engine.healthTracker.tryAcquireSharedGdRecoveryProbe("pyncmd")
        assertTrue(token1 > 0L)
        assertEquals(0L, engine.healthTracker.tryAcquireSharedGdRecoveryProbe("gdmusic"))
        engine.healthTracker.completeSharedGdRecoveryProbe(
            token1,
            "pyncmd",
            MusicUnblockEngine.Companion.SourceHealthTracker.GdProbeOutcome.CANCELLED
        )
        val token2 = engine.healthTracker.tryAcquireSharedGdRecoveryProbe("gdmusic")
        assertTrue(token2 > token1)
        // Late stale token1 completion must be ignored
        engine.healthTracker.completeSharedGdRecoveryProbe(
            token1,
            "pyncmd",
            MusicUnblockEngine.Companion.SourceHealthTracker.GdProbeOutcome.SUCCEEDED
        )
        assertTrue("Stale token must not clear cooldown", engine.healthTracker.isCoolingDown("gd-transport"))
        assertEquals("Stale token must not release active probe slot", 0L, engine.healthTracker.tryAcquireSharedGdRecoveryProbe("pyncmd"))
        engine.healthTracker.completeSharedGdRecoveryProbe(
            token2,
            "gdmusic",
            MusicUnblockEngine.Companion.SourceHealthTracker.GdProbeOutcome.SUCCEEDED
        )
        assertFalse(engine.healthTracker.isCoolingDown("gd-transport"))
        assertFalse(engine.healthTracker.isCoolingDown("pyncmd"))
        assertFalse(engine.healthTracker.isCoolingDown("gdmusic"))
    }

    @Test
    fun autoSingleGdModeFastAborts429And503WithoutRetryOrLoopsWhilePreservingEmptyFallbackAndManualMode() {
        for (statusCode in listOf(429, 503)) {
            val now = AtomicLong(1_700_000_000_000L)
            val gdCalls = AtomicInteger(0)
            val gdMode = AtomicInteger(0) // 0=429/503, 1=200 ok, 2=search ok + url statusCode, 3=br=999 empty + br=320 ok
            val engine = MusicUnblockEngine(
                clockMs = now::get,
                customProbeExecutor = { req -> validAudioResp(req) }
            )
            val textExecutor: (Request) -> Response = { req ->
                val url = req.url.toString()
                when {
                    url.contains("music-api.gdstudio.xyz") -> {
                        gdCalls.incrementAndGet()
                        when (gdMode.get()) {
                            0 -> jsonResp(req, statusCode, """{"error":"limited"}""")
                            1 -> jsonResp(req, 200, """{"url":"https://cdn.example.org/rl_ok.mp3","br":320}""")
                            2 -> if (url.contains("types=search")) {
                                jsonResp(req, 200, """[{"id":"1","name":"限流曲","artist":["歌手"],"source":"joox"},{"id":"2","name":"限流曲","artist":["歌手"],"source":"joox"}]""")
                            } else {
                                jsonResp(req, statusCode, """{"error":"limited"}""")
                            }
                            3 -> if (url.contains("br=999")) {
                                jsonResp(req, 200, """{"url":""}""")
                            } else {
                                jsonResp(req, 200, """{"url":"https://cdn.example.org/fallback320.mp3","br":320}""")
                            }
                            else -> jsonResp(req, 200, "{}")
                        }
                    }
                    url.contains("search.kuwo.cn") ->
                        jsonResp(req, 200, """{"abslist":[{"MUSICRID":"MUSIC_801","SONGNAME":"限流曲","ARTIST":"歌手","DURATION":"200"}]}""")
                    url.contains("antiserver.kuwo.cn") ->
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_801.mp3"}""")
                    else -> jsonResp(req, 200, "{}")
                }
            }
            engine.configureSourceDiagnosticsTesting(
                textHttpExecutor = textExecutor,
                gdRetryDelayMs = 200L
            )

            // 1. pyncmd auto mode: exact 1 HTTP call (no retry, no br=320, no 200ms sleep), 1 fault != cooled
            val t0 = System.nanoTime()
            assertNull(engine.unblock("70001", "限流曲", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
            val elapsedMs1 = (System.nanoTime() - t0) / 1_000_000L
            assertEquals("status=$statusCode pyncmd auto must make exactly 1 request", 1, gdCalls.get())
            assertTrue("status=$statusCode auto fast-abort must not sleep for retries (got ${elapsedMs1}ms)", elapsedMs1 < 180L)
            assertEquals(
                SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR,
                engine.getLastRequestDiagnostics()!!.outcomes["pyncmd"]!!.category
            )
            assertFalse("Single $statusCode request must not trip cooldown", engine.healthTracker.isCoolingDown("pyncmd"))

            // 2. 2nd consecutive pyncmd auto mode request trips shared cooldown with exact 1 HTTP call
            assertNull(engine.unblock("70002", "限流曲", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
            assertEquals(2, gdCalls.get())
            assertTrue(engine.healthTracker.isCoolingDown("pyncmd"))
            assertTrue(engine.healthTracker.isCoolingDown("gdmusic"))

            // 3. Cooled skip makes 0 requests; independent kuwo unaffected
            assertNull(engine.unblock("70003", "限流曲", "歌手", listOf("gdmusic"), 200_000L, yieldCooledSharedGd = true))
            assertEquals(2, gdCalls.get())
            assertEquals(
                SourceOutcomeCategory.COOLED_SKIPPED,
                engine.getLastRequestDiagnostics()!!.outcomes["gdmusic"]!!.category
            )
            val kw = engine.unblock("70003", "限流曲", "歌手", listOf("kuwo"), 200_000L)
            assertNotNull(kw)
            assertEquals("kuwo", kw!!.platform)

            // 4. Recovery after 20s clears cooldown
            now.addAndGet(20_000L)
            gdMode.set(1)
            val recovered = engine.unblock("70004", "限流曲", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true)
            assertNotNull(recovered)
            assertFalse(engine.healthTracker.isCoolingDown("pyncmd"))

            // 5. gdmusic auto mode on joox search 429/503 -> exact 1 request (no retry, no netease loop)
            gdMode.set(0)
            gdCalls.set(0)
            assertNull(engine.unblock("70005", "限流曲", "歌手", listOf("gdmusic"), 200_000L, yieldCooledSharedGd = true))
            assertEquals("status=$statusCode gdmusic search auto must make exactly 1 request", 1, gdCalls.get())
            assertEquals(
                SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR,
                engine.getLastRequestDiagnostics()!!.outcomes["gdmusic"]!!.category
            )

            // 6. gdmusic auto mode on search 200 + url 429/503 -> exact 2 requests (no retry, no 2nd candidate, no netease)
            engine.healthTracker.recordSuccess("gd-transport")
            gdMode.set(2)
            gdCalls.set(0)
            assertNull(engine.unblock("70006", "限流曲", "歌手", listOf("gdmusic"), 200_000L, yieldCooledSharedGd = true))
            assertEquals("status=$statusCode gdmusic url auto must make exactly 2 requests", 2, gdCalls.get())
            assertEquals(
                SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR,
                engine.getLastRequestDiagnostics()!!.outcomes["gdmusic"]!!.category
            )

            // 7. Normal HTTP 200 empty on br=999 in auto mode STILL switches to br=320 and succeeds
            engine.healthTracker.recordSuccess("gd-transport")
            gdMode.set(3)
            gdCalls.set(0)
            val fallback320 = engine.unblock("70007", "限流曲", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true)
            assertNotNull(fallback320)
            assertEquals(2, gdCalls.get())

            // 8. Manual / legacy caller (yieldCooledSharedGd=false) preserves 3x retry per quality (6 total)
            engine.healthTracker.recordSuccess("gd-transport")
            gdMode.set(0)
            gdCalls.set(0)
            engine.configureSourceDiagnosticsTesting(
                textHttpExecutor = textExecutor,
                gdRetryDelayMs = 0L
            )
            assertNull(engine.unblock("70008", "限流曲", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = false))
            assertEquals("status=$statusCode legacy caller must keep 3x retry across br=999/320", 6, gdCalls.get())
        }
    }
}
