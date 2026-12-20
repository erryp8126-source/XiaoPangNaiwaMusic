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
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class SourceOutcomeHealthIsolationTest {

    private fun jsonResponse(req: Request, code: Int, body: String): Response =
        Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(code)
            .message(if (code in 200..299) "OK" else "ERR")
            .body(body.toResponseBody("application/json; charset=utf-8".toMediaType()))
            .build()

    private fun audioProbeResponse(
        req: Request,
        code: Int,
        contentType: String,
        contentRange: String? = null,
        bytes: ByteArray = byteArrayOf(0x49, 0x44)
    ): Response {
        val builder = Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(code)
            .message(if (code in 200..299) "OK" else "ERR")
            .header("Content-Type", contentType)
        if (contentRange != null) builder.header("Content-Range", contentRange)
        return builder.body(bytes.toResponseBody(contentType.toMediaType())).build()
    }

    private fun makeEngine(
        clockMs: () -> Long = { System.currentTimeMillis() },
        probeExecutor: ((Request) -> Response)? = null,
        textHttpExecutor: ((Request) -> Response)? = null,
        raceTimeoutMs: Long? = null,
        gdRetryDelayMs: Long? = 0L
    ): MusicUnblockEngine {
        val engine = MusicUnblockEngine(
            clockMs = clockMs,
            customSourceRunner = null,
            customProbeExecutor = probeExecutor
        )
        engine.configureSourceDiagnosticsTesting(
            textHttpExecutor = textHttpExecutor,
            raceTimeoutMs = raceTimeoutMs,
            gdRetryDelayMs = gdRetryDelayMs
        )
        return engine
    }

    @Test
    fun consecutiveSearchEmptyAcrossDifferentSongsNeverCoolsDownHealthyPlatforms() {
        val callCount = AtomicInteger(0)
        val engine = makeEngine(
            textHttpExecutor = { req ->
                val url = req.url.toString()
                callCount.incrementAndGet()
                when {
                    url.contains("search.kuwo.cn") -> jsonResponse(req, 200, """{"abslist":[]}""")
                    url.contains("pd.musicapp.migu.cn") -> jsonResponse(req, 200, """{"songResultData":{"result":[]}}""")
                    url.contains("mobilecdn.kugou.com") -> jsonResponse(req, 200, """{"data":{"info":[]}}""")
                    else -> jsonResponse(req, 200, "{}")
                }
            }
        )

        for (i in 1..3) {
            assertNull(engine.unblock("100$i", "RareSong$i", "Artist$i", listOf("kuwo"), 200_000L))
            val dKuwo = engine.getLastRequestDiagnostics()!!
            assertEquals(SourceOutcomeCategory.SEARCH_EMPTY, dKuwo.outcomes["kuwo"]?.category)
            assertFalse(dKuwo.outcomes["kuwo"]!!.penalizedHealth)

            assertNull(engine.unblock("200$i", "RareMigu$i", "Artist$i", listOf("migu"), 200_000L))
            val dMigu = engine.getLastRequestDiagnostics()!!
            assertEquals(SourceOutcomeCategory.SEARCH_EMPTY, dMigu.outcomes["migu"]?.category)
            assertFalse(dMigu.outcomes["migu"]!!.penalizedHealth)

            assertNull(engine.unblock("300$i", "RareKg$i", "Artist$i", listOf("kugou"), 200_000L))
            val dKg = engine.getLastRequestDiagnostics()!!
            assertEquals(SourceOutcomeCategory.SEARCH_EMPTY, dKg.outcomes["kugou"]?.category)
            assertFalse(dKg.outcomes["kugou"]!!.penalizedHealth)
        }

        assertFalse(engine.healthTracker.isCoolingDown("kuwo"))
        assertFalse(engine.healthTracker.isCoolingDown("migu"))
        assertFalse(engine.healthTracker.isCoolingDown("kugou"))
        assertTrue(callCount.get() >= 9)
    }

    @Test
    fun consecutiveCandidatesFilteredAndUrlEmptyAnd404NeverCoolDown() {
        val engine = makeEngine(
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    // Candidates exist but wrong title/artist/duration -> CANDIDATES_FILTERED
                    url.contains("pd.musicapp.migu.cn") -> jsonResponse(
                        req, 200,
                        """{"songResultData":{"result":[{"name":"Completely Other Track","singers":[{"name":"Stranger"}],"duration":40,"copyrightId":"123456","contentId":"654321"}]}}"""
                    )
                    // Kuwo returns a matching candidate whose convert_url3 gives empty URL and alt gives 404
                    url.contains("search.kuwo.cn") -> jsonResponse(
                        req, 200,
                        """{"abslist":[{"SONGNAME":"Target","ARTIST":"Singer","DURATION":"200","MUSICRID":"MUSIC_998877"}]}"""
                    )
                    url.contains("antiserver.kuwo.cn") -> jsonResponse(req, 200, """{"url":""}""")
                    url.contains("www.kuwo.cn/api/v1") -> jsonResponse(req, 404, """{"code":404}""")
                    // Kugou returns 404 on search
                    url.contains("mobilecdn.kugou.com") -> jsonResponse(req, 404, """{}""")
                    else -> jsonResponse(req, 200, "{}")
                }
            }
        )

        for (i in 1..3) {
            assertNull(engine.unblock("1$i", "Target", "Singer", listOf("migu"), 200_000L))
            assertEquals(
                SourceOutcomeCategory.CANDIDATES_FILTERED,
                engine.getLastRequestDiagnostics()?.outcomes?.get("migu")?.category
            )

            assertNull(engine.unblock("2$i", "Target", "Singer", listOf("kuwo"), 200_000L))
            assertEquals(
                SourceOutcomeCategory.URL_EMPTY_OR_INVALID,
                engine.getLastRequestDiagnostics()?.outcomes?.get("kuwo")?.category
            )

            assertNull(engine.unblock("3$i", "Target", "Singer", listOf("kugou"), 200_000L))
            assertEquals(
                SourceOutcomeCategory.UNAUTHORIZED_OR_NOT_FOUND,
                engine.getLastRequestDiagnostics()?.outcomes?.get("kugou")?.category
            )
        }

        assertFalse(engine.healthTracker.isCoolingDown("migu"))
        assertFalse(engine.healthTracker.isCoolingDown("kuwo"))
        assertFalse(engine.healthTracker.isCoolingDown("kugou"))
    }

    @Test
    fun audioRejectionsDistinguishNoticeDurationAndContentWithoutCoolingDown() {
        var mode = "notice"
        val engine = makeEngine(
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> jsonResponse(
                        req, 200,
                        """{"abslist":[{"SONGNAME":"Alpha","ARTIST":"Beta","DURATION":"200","MUSICRID":"MUSIC_112233"}]}"""
                    )
                    url.contains("antiserver.kuwo.cn") || url.contains("www.kuwo.cn/api/v1") -> {
                        val audioUrl = when (mode) {
                            "notice" -> "https://other.sycdn.kuwo.cn/resource/audition/112233.mp3"
                            "trial" -> "https://cdn.example.org/trial-450kb.mp3"
                            else -> "https://cdn.example.org/blocked.mp3"
                        }
                        if (url.contains("www.kuwo.cn")) jsonResponse(req, 200, """{"data":{"url":"$audioUrl"}}""")
                        else jsonResponse(req, 200, """{"url":"$audioUrl"}""")
                    }
                    else -> jsonResponse(req, 200, "{}")
                }
            },
            probeExecutor = { req ->
                when {
                    req.url.toString().contains("trial-450kb.mp3") ->
                        audioProbeResponse(req, 206, "audio/mpeg", "bytes 0-1/460800")
                    else ->
                        audioProbeResponse(req, 200, "text/html; charset=utf-8", null, "<html>err</html>".toByteArray())
                }
            }
        )

        repeat(3) { idx ->
            assertNull(engine.unblock("10$idx", "Alpha", "Beta", listOf("kuwo"), 200_000L))
            val rec = engine.getLastRequestDiagnostics()?.outcomes?.get("kuwo")
            assertEquals(SourceOutcomeCategory.AUDIO_REJECTED_NOTICE, rec?.category)
            assertFalse(rec!!.penalizedHealth)
        }
        assertFalse(engine.healthTracker.isCoolingDown("kuwo"))

        mode = "trial"
        repeat(3) { idx ->
            assertNull(engine.unblock("20$idx", "Alpha", "Beta", listOf("kuwo"), 200_000L))
            val rec = engine.getLastRequestDiagnostics()?.outcomes?.get("kuwo")
            assertEquals(SourceOutcomeCategory.AUDIO_REJECTED_DURATION, rec?.category)
            assertFalse(rec!!.penalizedHealth)
        }
        assertFalse(engine.healthTracker.isCoolingDown("kuwo"))

        mode = "html"
        repeat(3) { idx ->
            assertNull(engine.unblock("30$idx", "Alpha", "Beta", listOf("kuwo"), 200_000L))
            val rec = engine.getLastRequestDiagnostics()?.outcomes?.get("kuwo")
            assertEquals(SourceOutcomeCategory.AUDIO_REJECTED_CONTENT, rec?.category)
            assertFalse(rec!!.penalizedHealth)
        }
        assertFalse(engine.healthTracker.isCoolingDown("kuwo"))
    }

    @Test
    fun trackNoMatchDoesNotResetRealFailureStreak() {
        var miguStatus = 503
        val engine = makeEngine(
            textHttpExecutor = { req ->
                if (miguStatus == 503) jsonResponse(req, 503, """{"err":"down"}""")
                else jsonResponse(req, 200, """{"songResultData":{"result":[]}}""")
            }
        )

        // Strike 1: real service error
        assertNull(engine.unblock("1", "SongA", "Art", listOf("migu"), 200_000L))
        assertEquals(SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR, engine.getLastRequestDiagnostics()?.outcomes?.get("migu")?.category)
        assertFalse(engine.healthTracker.isCoolingDown("migu"))

        // Track-level empty result must NOT act as fake success to reset strike 1
        miguStatus = 200
        assertNull(engine.unblock("2", "SongB", "Art", listOf("migu"), 200_000L))
        assertEquals(SourceOutcomeCategory.SEARCH_EMPTY, engine.getLastRequestDiagnostics()?.outcomes?.get("migu")?.category)
        assertFalse(engine.healthTracker.isCoolingDown("migu"))

        // Strike 2: real service error -> MUST cool down now
        miguStatus = 503
        assertNull(engine.unblock("3", "SongC", "Art", listOf("migu"), 200_000L))
        assertTrue(engine.healthTracker.isCoolingDown("migu"))
    }

    @Test
    fun realServiceFaultsCoolDownAndRecoverAfterCooldownWindow() {
        val scenarios = listOf(
            "429" to SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR,
            "503" to SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR,
            "empty" to SourceOutcomeCategory.HTTP_EMPTY,
            "badjson" to SourceOutcomeCategory.PARSE_ERROR,
            "dns" to SourceOutcomeCategory.NETWORK_ERROR,
            "connect" to SourceOutcomeCategory.NETWORK_ERROR,
            "timeout" to SourceOutcomeCategory.TIMEOUT
        )
        for ((mode, expectedCat) in scenarios) {
            var nowMs = 1_000_000L
            val engine = makeEngine(
                clockMs = { nowMs },
                textHttpExecutor = { req ->
                    when (mode) {
                        "429" -> jsonResponse(req, 429, """{"err":"rate"}""")
                        "503" -> jsonResponse(req, 503, """{"err":"svc"}""")
                        "empty" -> jsonResponse(req, 200, "   ")
                        "badjson" -> jsonResponse(req, 200, "{not-valid-json")
                        "dns" -> throw UnknownHostException("dns fail")
                        "connect" -> throw ConnectException("conn refused")
                        "timeout" -> throw SocketTimeoutException("read timed out")
                        else -> jsonResponse(req, 200, "{}")
                    }
                }
            )

            assertNull("mode=$mode strike1", engine.unblock("1", "S", "A", listOf("migu"), 200_000L))
            val d1 = engine.getLastRequestDiagnostics()?.outcomes?.get("migu")
            assertEquals("mode=$mode cat", expectedCat, d1?.category)
            assertTrue("mode=$mode penalized", d1!!.penalizedHealth)
            assertFalse("mode=$mode not yet cooled", engine.healthTracker.isCoolingDown("migu"))

            assertNull("mode=$mode strike2", engine.unblock("2", "S2", "A", listOf("migu"), 200_000L))
            assertTrue("mode=$mode cooled after 2", engine.healthTracker.isCoolingDown("migu"))

            nowMs += MusicUnblockEngine.SOURCE_COOLDOWN_MS
            assertFalse("mode=$mode recovered", engine.healthTracker.isCoolingDown("migu"))
        }
    }

    @Test
    fun gdServiceFailureCoolsGdTransportOnlyWhileMiguStillWinsAndGdEmptyDoesNotCool() {
        var gdMode = "empty"
        val engine = makeEngine(
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("music-api.gdstudio.xyz") -> when (gdMode) {
                        "empty" -> if (url.contains("types=search")) jsonResponse(req, 200, "[]") else jsonResponse(req, 200, """{"url":""}""")
                        "404" -> jsonResponse(req, 404, """{}""")
                        else -> jsonResponse(req, 503, """{"err":"gd down"}""")
                    }
                    url.contains("pd.musicapp.migu.cn") -> jsonResponse(
                        req, 200,
                        """{"songResultData":{"result":[{"name":"WinSong","singers":[{"name":"WinArtist"}],"duration":200,"copyrightId":"60054701999","contentId":"60054701888"}]}}"""
                    )
                    url.contains("c.musicapp.migu.cn") -> jsonResponse(
                        req, 200,
                        """{"resource":[{"newRateFormats":[{"androidUrl":"https://freetyst.nf.migu.cn/win.mp3"}]}]}"""
                    )
                    else -> jsonResponse(req, 200, "{}")
                }
            },
            probeExecutor = { req ->
                audioProbeResponse(req, 206, "audio/mpeg", "bytes 0-1/4194304")
            }
        )

        // GD empty responses and 404 must NOT cool down gd-transport
        repeat(3) { i ->
            assertNull(engine.unblock("10$i", "NoGd", "Art", listOf("pyncmd"), 200_000L))
            assertEquals(SourceOutcomeCategory.URL_EMPTY_OR_INVALID, engine.getLastRequestDiagnostics()?.outcomes?.get("pyncmd")?.category)
            assertNull(engine.unblock("20$i", "NoGd2", "Art", listOf("gdmusic"), 200_000L))
            assertEquals(SourceOutcomeCategory.SEARCH_EMPTY, engine.getLastRequestDiagnostics()?.outcomes?.get("gdmusic")?.category)
        }
        assertFalse(engine.healthTracker.isCoolingDown("gd-transport"))
        assertFalse(engine.healthTracker.isCoolingDown("pyncmd"))
        assertFalse(engine.healthTracker.isCoolingDown("gdmusic"))

        gdMode = "404"
        repeat(3) { i ->
            assertNull(engine.unblock("30$i", "Gd404", "Art", listOf("pyncmd"), 200_000L))
            assertEquals(SourceOutcomeCategory.UNAUTHORIZED_OR_NOT_FOUND, engine.getLastRequestDiagnostics()?.outcomes?.get("pyncmd")?.category)
        }
        assertFalse(engine.healthTracker.isCoolingDown("gd-transport"))

        // GD 503 cools gd-transport (both pyncmd and gdmusic), yet migu stays healthy and wins
        gdMode = "503"
        val res1 = engine.unblock("501", "WinSong", "WinArtist", listOf("pyncmd", "migu", "gdmusic"), 200_000L)
        assertNotNull(res1)
        assertEquals("migu", res1!!.platform)
        assertFalse(engine.healthTracker.isCoolingDown("migu"))

        // Hit pyncmd explicitly to trigger gd-transport threshold
        assertNull(engine.unblock("502", "WinSong", "WinArtist", listOf("pyncmd"), 200_000L))
        assertNull(engine.unblock("503", "WinSong", "WinArtist", listOf("gdmusic"), 200_000L))
        assertTrue(engine.healthTracker.isCoolingDown("gd-transport"))
        assertTrue(engine.healthTracker.isCoolingDown("pyncmd"))
        assertTrue(engine.healthTracker.isCoolingDown("gdmusic"))
        assertFalse(engine.healthTracker.isCoolingDown("migu"))

        val resAfterCool = engine.unblock("504", "WinSong", "WinArtist", listOf("pyncmd", "gdmusic", "migu"), 200_000L)
        assertNotNull(resAfterCool)
        assertEquals("migu", resAfterCool!!.platform)
        val diag = engine.getLastRequestDiagnostics()!!
        assertEquals(SourceOutcomeCategory.COOLED_SKIPPED, diag.outcomes["pyncmd"]?.category)
        assertEquals(SourceOutcomeCategory.COOLED_SKIPPED, diag.outcomes["gdmusic"]?.category)
        assertEquals(SourceOutcomeCategory.OK, diag.outcomes["migu"]?.category)
    }

    @Test
    fun queuedOrShortBudgetTimeoutDoesNotCoolDownAndCancelledSiblingIsSafe() {
        val started = CopyOnWriteArrayList<String>()
        val engine = MusicUnblockEngine(
            customSourceRunner = { src ->
                started.add(src)
                try {
                    Thread.sleep(2_000L)
                } catch (_: InterruptedException) {
                    throw InterruptedException()
                }
                null
            }
        )
        engine.configureSourceDiagnosticsTesting(raceTimeoutMs = 220L)

        assertNull(engine.unblock("777", "SlowSong", "Artist", listOf("migu", "kugou", "kuwo"), 200_000L))
        val diag = engine.getLastRequestDiagnostics()!!
        // Queue max concurrency is 2, so kuwo never even started before 220ms deadline
        assertEquals(SourceOutcomeCategory.CANCELLED, diag.outcomes["kuwo"]?.category)
        assertFalse(diag.outcomes["kuwo"]!!.penalizedHealth)
        assertEquals(SourceOutcomeCategory.TIMEOUT, diag.outcomes["migu"]?.category)
        assertFalse("Short remaining budget without own HTTP timeout must not penalize", diag.outcomes["migu"]!!.penalizedHealth)
        assertFalse(engine.healthTracker.isCoolingDown("migu"))
        assertFalse(engine.healthTracker.isCoolingDown("kugou"))
        assertFalse(engine.healthTracker.isCoolingDown("kuwo"))
        assertTrue(started.size <= 2)
    }

    @Test
    fun concurrentRequestsKeepDiagnosticsIsolatedBoundedAndSanitized() {
        val barrier = CountDownLatch(2)
        val engine = makeEngine(
            textHttpExecutor = { req ->
                val url = req.url.toString()
                if (url.contains("search.kuwo.cn") && url.contains("SecretKeyWordOne")) {
                    barrier.countDown()
                    barrier.await(2, TimeUnit.SECONDS)
                    jsonResponse(req, 200, """{"abslist":[]}""")
                } else if (url.contains("search.kuwo.cn")) {
                    barrier.countDown()
                    barrier.await(2, TimeUnit.SECONDS)
                    jsonResponse(req, 503, """{"err":"boom"}""")
                } else {
                    jsonResponse(req, 200, "{}")
                }
            }
        )

        val pool = Executors.newFixedThreadPool(2)
        try {
            val f1 = pool.submit {
                engine.unblock("11111", "SecretKeyWordOne", "PrivateArtist", listOf("kuwo"), 200_000L)
            }
            val f2 = pool.submit {
                engine.unblock("22222", "SecretKeyWordTwo", "PrivateArtist", listOf("kuwo"), 200_000L)
            }
            f1.get(5, TimeUnit.SECONDS)
            f2.get(5, TimeUnit.SECONDS)
        } finally {
            pool.shutdownNow()
        }

        val diags = engine.getRecentRequestDiagnostics()
        val d1 = diags.first { it.songId == "11111" }
        val d2 = diags.first { it.songId == "22222" }
        assertEquals(SourceOutcomeCategory.SEARCH_EMPTY, d1.outcomes["kuwo"]?.category)
        assertEquals(SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR, d2.outcomes["kuwo"]?.category)
        val serialized = diags.joinToString("\n") { it.toString() }
        assertFalse(serialized.contains("http://"))
        assertFalse(serialized.contains("https://"))
        assertFalse(serialized.contains("SecretKeyWord"))

        // Bounded ring buffer (MAX_RECENT_DIAGNOSTICS = 32)
        for (i in 1..40) {
            engine.unblock("900$i", "S$i", "A", listOf("kuwo"), 200_000L)
        }
        assertTrue(engine.getRecentRequestDiagnostics().size <= MusicUnblockEngine.MAX_RECENT_DIAGNOSTICS)
    }

    @Test
    fun aggregatedOutcomePrefersTrackLevelRejectionOverFaultAndOrdersFaultsCorrectly() {
        assertEquals(
            SourceOutcomeCategory.AUDIO_REJECTED_NOTICE,
            MusicUnblockEngine.selectAggregatedOutcome(
                listOf(SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR, SourceOutcomeCategory.AUDIO_REJECTED_NOTICE)
            )
        )
        assertEquals(
            SourceOutcomeCategory.AUDIO_REJECTED_DURATION,
            MusicUnblockEngine.selectAggregatedOutcome(
                listOf(SourceOutcomeCategory.NETWORK_ERROR, SourceOutcomeCategory.AUDIO_REJECTED_DURATION)
            )
        )
        assertEquals(
            SourceOutcomeCategory.SEARCH_EMPTY,
            MusicUnblockEngine.selectAggregatedOutcome(
                listOf(SourceOutcomeCategory.HTTP_EMPTY, SourceOutcomeCategory.SEARCH_EMPTY)
            )
        )
        assertEquals(
            SourceOutcomeCategory.TIMEOUT,
            MusicUnblockEngine.selectAggregatedOutcome(
                listOf(SourceOutcomeCategory.HTTP_EMPTY, SourceOutcomeCategory.TIMEOUT, SourceOutcomeCategory.PARSE_ERROR)
            )
        )
    }
}
