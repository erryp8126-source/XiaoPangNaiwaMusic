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

        // Two consecutive GD 502 faults enter shared cooldown (gd-transport)
        assertNull(engine.unblock("10001", "好歌", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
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
                        2 -> jsonResp(req, 200, """{"url":""}""")
                        else -> jsonResp(req, 502, """{"error":"down"}""")
                    }
                } else {
                    jsonResp(req, 200, "{}")
                }
            }
        )

        // Trip cooldown at t=0
        assertNull(engine.unblock("20001", "测试", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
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

        // Re-trip and confirm 200 empty also clears shared cooldown, and natural 5-min expiry restores
        gdMode.set(0)
        assertNull(engine.unblock("20008", "测试", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
        assertTrue(engine.healthTracker.isCoolingDown("gdmusic"))
        now.addAndGet(20_000L)
        gdMode.set(2) // HTTP 200 empty
        assertNull(engine.unblock("20009", "测试", "歌手", listOf("gdmusic"), 200_000L, yieldCooledSharedGd = true))
        assertFalse("HTTP 200 empty clears gd-transport cooldown", engine.healthTracker.isCoolingDown("pyncmd"))

        gdMode.set(0)
        assertNull(engine.unblock("20010", "测试", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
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

        assertNull(engine.unblock("30001", "取消测试", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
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
                            2 -> jsonResp(req, 200, """{"url":""}""")
                            else -> jsonResp(req, 502, "{}")
                        }
                    }
                    url.contains("search.kuwo.cn") -> jsonResp(req, 502, "{}")
                    url.contains("pd.musicapp.migu.cn") -> jsonResp(req, 502, "{}")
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

        // 3. Trip shared GD cooldown
        gdMode.set(0)
        assertNull(engine.unblock("40011", "故障曲", "歌手", listOf("pyncmd"), 200_000L, yieldCooledSharedGd = true))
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

        // 6. Truly multi-source all-cooled fallback still executes up to 2 sources even if yieldCooledSharedGd=true
        engine.healthTracker.recordFailure("kuwo")
        engine.healthTracker.recordFailure("kuwo")
        engine.healthTracker.recordFailure("migu")
        engine.healthTracker.recordFailure("migu")
        val callsBeforeMulti = gdCalls.get()
        assertNull(engine.unblock("40013", "全冷曲", "歌手", listOf("pyncmd", "migu", "kuwo"), 200_000L, yieldCooledSharedGd = true))
        assertTrue("All-cooled multi-source fallback must still attempt cooled sources", gdCalls.get() > callsBeforeMulti)
    }
}
