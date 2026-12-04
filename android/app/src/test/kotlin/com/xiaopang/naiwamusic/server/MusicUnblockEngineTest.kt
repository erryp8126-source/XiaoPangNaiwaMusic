package com.xiaopang.naiwamusic.server

import com.sun.net.httpserver.HttpServer
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.net.InetSocketAddress
import java.util.Collections
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class MusicUnblockEngineTest {
    private lateinit var server: HttpServer
    private lateinit var baseUrl: String
    private val probeRequests = Collections.synchronizedList(mutableListOf<Pair<String, String?>>())

    private val localClient = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .build()

    private val engine = MusicUnblockEngine { req ->
        localClient.newCall(req).execute()
    }

    @Before
    fun setUp() {
        probeRequests.clear()
        server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)

        server.createContext("/kuwo-80kb.mp3") { ex ->
            probeRequests.add(ex.requestMethod to ex.requestHeaders.getFirst("Range"))
            ex.responseHeaders.add("Content-Type", "audio/mpeg")
            ex.responseHeaders.add("Content-Length", "81920")
            ex.sendResponseHeaders(200, -1)
            ex.close()
        }

        server.createContext("/kuwo-450kb.mp3") { ex ->
            probeRequests.add(ex.requestMethod to ex.requestHeaders.getFirst("Range"))
            ex.responseHeaders.add("Content-Type", "audio/mpeg")
            ex.responseHeaders.add("Content-Length", "460800")
            ex.sendResponseHeaders(200, -1)
            ex.close()
        }

        server.createContext("/fallback-405-450kb.mp3") { ex ->
            probeRequests.add(ex.requestMethod to ex.requestHeaders.getFirst("Range"))
            if (ex.requestMethod.equals("HEAD", ignoreCase = true)) {
                ex.sendResponseHeaders(405, -1)
            } else {
                val payload = byteArrayOf(0x49, 0x44)
                ex.responseHeaders.add("Content-Type", "audio/mpeg")
                ex.responseHeaders.add("Content-Range", "bytes 0-1/460800")
                ex.sendResponseHeaders(206, payload.size.toLong())
                ex.responseBody.write(payload)
            }
            ex.close()
        }

        server.createContext("/normal-3mb.mp3") { ex ->
            probeRequests.add(ex.requestMethod to ex.requestHeaders.getFirst("Range"))
            ex.responseHeaders.add("Content-Type", "audio/mpeg")
            ex.responseHeaders.add("Content-Length", "3145728")
            ex.sendResponseHeaders(200, -1)
            ex.close()
        }

        server.createContext("/short-120kb.mp3") { ex ->
            probeRequests.add(ex.requestMethod to ex.requestHeaders.getFirst("Range"))
            ex.responseHeaders.add("Content-Type", "audio/mpeg")
            ex.responseHeaders.add("Content-Length", "122880")
            ex.sendResponseHeaders(200, -1)
            ex.close()
        }

        server.createContext("/short-50kb.mp3") { ex ->
            probeRequests.add(ex.requestMethod to ex.requestHeaders.getFirst("Range"))
            ex.responseHeaders.add("Content-Type", "audio/mpeg")
            ex.responseHeaders.add("Content-Length", "51200")
            ex.sendResponseHeaders(200, -1)
            ex.close()
        }

        server.createContext("/head-no-cl-valid.mp3") { ex ->
            probeRequests.add(ex.requestMethod to ex.requestHeaders.getFirst("Range"))
            ex.responseHeaders.add("Content-Type", "audio/mpeg")
            if (ex.requestMethod.equals("HEAD", ignoreCase = true)) {
                ex.sendResponseHeaders(200, -1)
            } else {
                val payload = byteArrayOf(0x49, 0x44)
                ex.responseHeaders.add("Content-Range", "bytes 0-1/2097152")
                ex.sendResponseHeaders(206, payload.size.toLong())
                ex.responseBody.write(payload)
            }
            ex.close()
        }

        server.createContext("/head-no-cl-80kb.mp3") { ex ->
            probeRequests.add(ex.requestMethod to ex.requestHeaders.getFirst("Range"))
            ex.responseHeaders.add("Content-Type", "audio/mpeg")
            if (ex.requestMethod.equals("HEAD", ignoreCase = true)) {
                ex.sendResponseHeaders(200, -1)
            } else {
                val payload = byteArrayOf(0x49, 0x44)
                ex.responseHeaders.add("Content-Range", "bytes 0-1/81920")
                ex.sendResponseHeaders(206, payload.size.toLong())
                ex.responseBody.write(payload)
            }
            ex.close()
        }

        for (code in listOf(403, 405, 501)) {
            server.createContext("/fallback-$code-valid.mp3") { ex ->
                probeRequests.add(ex.requestMethod to ex.requestHeaders.getFirst("Range"))
                if (ex.requestMethod.equals("HEAD", ignoreCase = true)) {
                    ex.sendResponseHeaders(code, -1)
                } else {
                    val payload = byteArrayOf(0x49, 0x44)
                    ex.responseHeaders.add("Content-Type", "audio/mpeg")
                    ex.responseHeaders.add("Content-Range", "bytes 0-1/3145728")
                    ex.sendResponseHeaders(206, payload.size.toLong())
                    ex.responseBody.write(payload)
                }
                ex.close()
            }

            server.createContext("/fallback-$code-80kb.mp3") { ex ->
                probeRequests.add(ex.requestMethod to ex.requestHeaders.getFirst("Range"))
                if (ex.requestMethod.equals("HEAD", ignoreCase = true)) {
                    ex.sendResponseHeaders(code, -1)
                } else {
                    val payload = byteArrayOf(0x49, 0x44)
                    ex.responseHeaders.add("Content-Type", "audio/mpeg")
                    ex.responseHeaders.add("Content-Range", "bytes 0-1/81920")
                    ex.sendResponseHeaders(206, payload.size.toLong())
                    ex.responseBody.write(payload)
                }
                ex.close()
            }
        }

        server.createContext("/html-error.mp3") { ex ->
            ex.responseHeaders.add("Content-Type", "text/html; charset=utf-8")
            ex.responseHeaders.add("Content-Length", "3145728")
            ex.sendResponseHeaders(200, -1)
            ex.close()
        }

        server.start()
        baseUrl = "http://127.0.0.1:${server.address.port}"
    }

    @After
    fun tearDown() {
        server.stop(0)
    }

    @Test
    fun `rejects 80KB and 450KB kuwo prompt mp3s and accepts 3MB normal track`() {
        assertEquals(800L * 1024L, MusicUnblockEngine.MIN_VALID_AUDIO_BYTES)
        assertFalse(engine.checkAudioUrlReachable("$baseUrl/kuwo-80kb.mp3"))
        assertFalse(engine.checkAudioUrlReachable("$baseUrl/kuwo-450kb.mp3"))
        probeRequests.clear()
        assertFalse(engine.checkAudioUrlReachable("$baseUrl/fallback-405-450kb.mp3"))
        assertEquals(listOf("HEAD" to null, "GET" to "bytes=0-1"), probeRequests.toList())
        assertTrue(engine.checkAudioUrlReachable("$baseUrl/normal-3mb.mp3"))
    }

    @Test
    fun `relaxes size threshold only for tracks shorter than 30 seconds`() {
        assertFalse(engine.checkAudioUrlReachable("$baseUrl/short-120kb.mp3", expectedDurationMs = 0L))
        assertTrue(engine.checkAudioUrlReachable("$baseUrl/short-120kb.mp3", expectedDurationMs = 15_000L))
        assertFalse(engine.checkAudioUrlReachable("$baseUrl/short-50kb.mp3", expectedDurationMs = 15_000L))
    }

    @Test
    fun `falls back from HEAD 403 405 501 to Range GET and enforces total size via Content-Range`() {
        for (code in listOf(403, 405, 501)) {
            probeRequests.clear()
            assertTrue(
                "Expected HEAD $code -> Range GET 206 (3MB) to pass",
                engine.checkAudioUrlReachable("$baseUrl/fallback-$code-valid.mp3")
            )
            assertEquals(listOf("HEAD" to null, "GET" to "bytes=0-1"), probeRequests.toList())

            probeRequests.clear()
            assertFalse(
                "Expected HEAD $code -> Range GET 206 (80KB) to be rejected",
                engine.checkAudioUrlReachable("$baseUrl/fallback-$code-80kb.mp3")
            )
            assertEquals(listOf("HEAD" to null, "GET" to "bytes=0-1"), probeRequests.toList())
        }
    }

    @Test
    fun `falls back to Range GET when HEAD 200 omits Content-Length`() {
        assertTrue(engine.checkAudioUrlReachable("$baseUrl/head-no-cl-valid.mp3"))
        assertFalse(engine.checkAudioUrlReachable("$baseUrl/head-no-cl-80kb.mp3"))
    }

    @Test
    fun `rejects html pages and suspicious kuwo prompt urls`() {
        assertFalse(engine.checkAudioUrlReachable("$baseUrl/html-error.mp3"))
        assertTrue(engine.isSuspiciousKuwoPlaceholderUrl("https://other.sycdn.kuwo.cn/resource/audition/123456.mp3"))
        assertTrue(engine.isSuspiciousKuwoPlaceholderUrl("https://other.sycdn.kuwo.cn/resource/notice_tip.mp3"))
        assertFalse(engine.checkAudioUrlReachable("https://other.sycdn.kuwo.cn/resource/audition/123456.mp3"))
        assertFalse(engine.isSuspiciousKuwoPlaceholderUrl("https://sycdn.kuwo.cn/resource/n1/12/34/567890.mp3"))
    }

    @Test
    fun `demotes kuwo to lowest priority in default unblock sources`() {
        assertEquals(
            listOf("pyncmd", "gdmusic", "migu", "kugou", "kuwo"),
            MusicUnblockEngine.DEFAULT_ENABLED_SOURCES
        )
    }

    @Test
    fun `ranks studio original above live and filters out wrong song wrong artist and duration mismatch`() {
        val wrongSong = MusicUnblockEngine.TrackCandidate("世界这么大还是遇见你", "程响", 256_000L)
        val wrongArtist = MusicUnblockEngine.TrackCandidate("推开世界的门", "某翻唱歌手", 256_000L)
        val shortLiveClip = MusicUnblockEngine.TrackCandidate("推开世界的门 (Live)", "杨乃文", 120_000L)
        val accompaniment = MusicUnblockEngine.TrackCandidate("推开世界的门 (伴奏)", "杨乃文", 256_000L)
        val sameArtistFullLive = MusicUnblockEngine.TrackCandidate("推开世界的门 (Live)", "杨乃文", 256_000L)
        val studioOriginal = MusicUnblockEngine.TrackCandidate("推开世界的门", "杨乃文", 256_000L)

        assertEquals(
            MusicUnblockEngine.REJECT_CANDIDATE_SCORE,
            MusicUnblockEngine.scoreCandidateMatch(
                "推开世界的门",
                "杨乃文",
                256_000L,
                wrongSong.title,
                wrongSong.artists,
                wrongSong.durationMs
            )
        )

        assertTrue(
            MusicUnblockEngine.scoreCandidateMatch(
                "推开世界的门",
                "杨乃文",
                256_000L,
                wrongArtist.title,
                wrongArtist.artists,
                wrongArtist.durationMs
            ) < MusicUnblockEngine.MIN_CANDIDATE_PASS_SCORE
        )

        assertTrue(
            MusicUnblockEngine.scoreCandidateMatch(
                "推开世界的门",
                "杨乃文",
                256_000L,
                shortLiveClip.title,
                shortLiveClip.artists,
                shortLiveClip.durationMs
            ) < MusicUnblockEngine.MIN_CANDIDATE_PASS_SCORE
        )

        assertTrue(
            MusicUnblockEngine.scoreCandidateMatch(
                "推开世界的门",
                "杨乃文",
                256_000L,
                accompaniment.title,
                accompaniment.artists,
                accompaniment.durationMs
            ) < MusicUnblockEngine.MIN_CANDIDATE_PASS_SCORE
        )

        val ranked = MusicUnblockEngine.rankCandidates(
            items = listOf(wrongSong, wrongArtist, shortLiveClip, accompaniment, sameArtistFullLive, studioOriginal),
            targetTitle = "推开世界的门",
            targetArtists = "杨乃文",
            expectedDurationMs = 256_000L
        ) { it }

        assertEquals(listOf(studioOriginal, sameArtistFullLive), ranked.map { it.item })
        assertTrue(ranked[0].score > ranked[1].score)
    }

    @Test
    fun `preserves english words like Alive and Discover and allows explicit Live queries`() {
        val aliveScore = MusicUnblockEngine.scoreCandidateMatch(
            "Alive",
            "Daft Punk",
            210_000L,
            "Alive",
            "Daft Punk",
            210_000L
        )
        assertEquals(135, aliveScore)

        val discoverScore = MusicUnblockEngine.scoreCandidateMatch(
            "Discover",
            "Artist",
            200_000L,
            "Discover",
            "Artist",
            200_000L
        )
        assertEquals(135, discoverScore)

        val explicitLiveScore = MusicUnblockEngine.scoreCandidateMatch(
            "推开世界的门 (Live)",
            "杨乃文",
            256_000L,
            "推开世界的门 (Live)",
            "杨乃文",
            256_000L
        )
        assertTrue(explicitLiveScore >= 130)
    }

    @Test
    fun `parses candidate durations from seconds milliseconds and clock strings`() {
        assertEquals(256_000L, MusicUnblockEngine.parseDurationToMs("256"))
        assertEquals(256_000L, MusicUnblockEngine.parseDurationToMs("256000"))
        assertEquals(256_000L, MusicUnblockEngine.parseDurationToMs("04:16"))
        assertEquals(3_723_000L, MusicUnblockEngine.parseDurationToMs("01:02:03"))
    }

    @Test
    fun `strips paren square and curly bracket suffixes safely and instantiates engine without regex crash`() {
        val defaultEngine = MusicUnblockEngine()
        assertEquals(
            "推开世界的门",
            MusicUnblockEngine.stripBracketSuffixes(
                MusicUnblockEngine.normalizeTrackText("推开世界的门 (Live) [DJ] {Remix}")
            )
        )
        assertEquals(
            "推开世界的门",
            MusicUnblockEngine.stripBracketSuffixes(
                MusicUnblockEngine.normalizeTrackText("推开世界的门（《影视原声》）【VIP】")
            )
        )
        assertFalse(defaultEngine.checkAudioUrlReachable("https://other.sycdn.kuwo.cn/resource/audition/123.mp3"))
    }

    @Test
    fun `clamps proxy timeoutMs bounds caps response text size and preserves multi-value headers`() {
        assertEquals(1_000L, MusicUnblockEngine.clampProxyTimeoutMs(0L))
        assertEquals(1_000L, MusicUnblockEngine.clampProxyTimeoutMs(-500L))
        assertEquals(15_000L, MusicUnblockEngine.clampProxyTimeoutMs(15_000L))
        assertEquals(60_000L, MusicUnblockEngine.clampProxyTimeoutMs(600_000L))
        assertEquals(6 * 1024 * 1024, MusicUnblockEngine.MAX_PROXY_RESPONSE_BYTES)
        assertEquals(4 * 1024 * 1024, MusicUnblockEngine.MAX_UNBLOCK_TEXT_BYTES)

        server.createContext("/bounded-overflow") { ex ->
            val payload = ByteArray(128) { 'A'.code.toByte() }
            ex.responseHeaders.add("Content-Type", "text/plain")
            ex.sendResponseHeaders(200, payload.size.toLong())
            ex.responseBody.write(payload)
            ex.close()
        }
        server.createContext("/multi-headers") { ex ->
            val payload = "hello".toByteArray(Charsets.UTF_8)
            ex.responseHeaders.add("Set-Cookie", "sid=1; Path=/")
            ex.responseHeaders.add("Set-Cookie", "csrf=2; HttpOnly")
            ex.responseHeaders.add("X-Single", "only-one")
            ex.sendResponseHeaders(200, payload.size.toLong())
            ex.responseBody.write(payload)
            ex.close()
        }

        localClient.newCall(okhttp3.Request.Builder().url("$baseUrl/bounded-overflow").get().build()).execute().use { resp ->
            var threw = false
            try {
                MusicUnblockEngine.readBoundedResponseText(resp, maxBytes = 16, throwOnOverflow = true)
            } catch (_: IllegalStateException) {
                threw = true
            }
            assertTrue("Expected readBoundedResponseText to throw on oversized payload", threw)
        }

        localClient.newCall(okhttp3.Request.Builder().url("$baseUrl/bounded-overflow").get().build()).execute().use { resp ->
            val clipped = MusicUnblockEngine.readBoundedResponseText(resp, maxBytes = 16, throwOnOverflow = false)
            assertEquals(16, clipped.length)
        }

        localClient.newCall(okhttp3.Request.Builder().url("$baseUrl/multi-headers").get().build()).execute().use { resp ->
            val headersJson = MusicUnblockEngine.serializeResponseHeaders(resp.headers)
            assertTrue(headersJson.get("set-cookie").isJsonArray)
            val cookies = headersJson.getAsJsonArray("set-cookie")
            assertEquals(2, cookies.size())
            assertEquals("sid=1; Path=/", cookies[0].asString)
            assertEquals("csrf=2; HttpOnly", cookies[1].asString)
            assertEquals("only-one", headersJson.get("x-single").asString)
        }
    }

    @Test
    fun `parseKuwoSearchJson handles English apostrophes in both standard and single-quoted JSON`() {
        val standardJson = """{"abslist":[{"SONGNAME":"It's My Life","ARTIST":"Bon Jovi","MUSICRID":"MUSIC_101"}]}"""
        val parsedStandard = MusicUnblockEngine.parseKuwoSearchJson(standardJson)!!
        assertEquals(
            "It's My Life",
            parsedStandard.getAsJsonArray("abslist")[0].asJsonObject.get("SONGNAME").asString
        )

        val singleQuoted = "{'abslist':[{'SONGNAME':'It's My Life','ARTIST':'Bon Jovi','NOTE':'Rock \'n\' Roll','MUSICRID':'MUSIC_102'}]}"
        val parsedSingle = MusicUnblockEngine.parseKuwoSearchJson(singleQuoted)!!
        val item = parsedSingle.getAsJsonArray("abslist")[0].asJsonObject
        assertEquals("It's My Life", item.get("SONGNAME").asString)
        assertEquals("Bon Jovi", item.get("ARTIST").asString)
        assertEquals("Rock 'n' Roll", item.get("NOTE").asString)
    }

    @Test
    fun `races primary tier sources concurrently without penalizing cancelled slow siblings`() {
        assertEquals(3_500L, MusicUnblockEngine.SEARCH_HTTP_TIMEOUT_MS)
        assertEquals(2_500L, MusicUnblockEngine.PROBE_HTTP_TIMEOUT_MS)
        assertEquals(6_000L, MusicUnblockEngine.TOTAL_UNBLOCK_TIMEOUT_MS)
        assertEquals(2, MusicUnblockEngine.SOURCE_FAILURE_THRESHOLD)
        assertEquals(5L * 60L * 1000L, MusicUnblockEngine.SOURCE_COOLDOWN_MS)

        val invoked = CopyOnWriteArrayList<String>()
        val racingEngine = MusicUnblockEngine(
            customSourceRunner = { src ->
                invoked.add(src)
                when (src) {
                    "pyncmd", "kugou" -> {
                        Thread.sleep(2_500L)
                        MusicUnblockEngine.UnblockResult(
                            url = "https://cdn.example.invalid/$src.mp3",
                            platform = src
                        )
                    }
                    "migu" -> {
                        Thread.sleep(15L)
                        null
                    }
                    "gdmusic" -> {
                        Thread.sleep(60L)
                        MusicUnblockEngine.UnblockResult(
                            url = "https://cdn.example.invalid/gdmusic-fast.mp3",
                            platform = "gdmusic"
                        )
                    }
                    else -> null
                }
            }
        )

        val startedAt = System.currentTimeMillis()
        val res = racingEngine.unblock(
            songId = "12345",
            songName = "Test Song",
            artists = "Test Artist",
            enabledSources = listOf("pyncmd", "gdmusic", "migu", "kugou")
        )
        val elapsedMs = System.currentTimeMillis() - startedAt

        assertNotNull(res)
        assertEquals("gdmusic", res!!.platform)
        assertEquals("https://cdn.example.invalid/gdmusic-fast.mp3", res.url)
        assertTrue("Expected concurrent race to finish well under 1500ms, took ${elapsedMs}ms", elapsedMs < 1_500L)
        assertTrue(invoked.containsAll(listOf("pyncmd", "gdmusic", "migu", "kugou")))
        // Cancelled slow siblings must NOT be penalized
        assertFalse(racingEngine.healthTracker.isCoolingDown("pyncmd"))
        assertFalse(racingEngine.healthTracker.isCoolingDown("kugou"))
        assertFalse(racingEngine.healthTracker.isCoolingDown("migu"))
    }

    @Test
    fun `demotes source into 5 minute cooldown after 2 consecutive failures and recovers afterwards`() {
        var nowMs = 10_000_000L
        val invoked = CopyOnWriteArrayList<String>()
        var failPyncmd = true
        var failGdMusic = true

        val cooldownEngine = MusicUnblockEngine(
            clockMs = { nowMs },
            customSourceRunner = { src ->
                invoked.add(src)
                when (src) {
                    "pyncmd" -> if (failPyncmd) null else MusicUnblockEngine.UnblockResult(
                        url = "https://cdn.example.invalid/pyncmd-recovered.mp3",
                        platform = "pyncmd"
                    )
                    "gdmusic" -> if (failGdMusic) null else MusicUnblockEngine.UnblockResult(
                        url = "https://cdn.example.invalid/gdmusic-ok.mp3",
                        platform = "gdmusic"
                    )
                    else -> null
                }
            }
        )

        // Strike 1
        assertNull(cooldownEngine.unblock("1", "Song", "Artist", listOf("pyncmd")))
        assertFalse(cooldownEngine.healthTracker.isCoolingDown("pyncmd"))

        // Strike 2 -> cooldown activated
        assertNull(cooldownEngine.unblock("1", "Song", "Artist", listOf("pyncmd")))
        assertTrue(cooldownEngine.healthTracker.isCoolingDown("pyncmd"))

        // Healthy source exists -> cooled source pyncmd must be skipped
        invoked.clear()
        failGdMusic = false
        val duringCooldown = cooldownEngine.unblock("1", "Song", "Artist", listOf("pyncmd", "gdmusic"))
        assertNotNull(duringCooldown)
        assertEquals("gdmusic", duringCooldown!!.platform)
        assertFalse("Cooled source should be skipped when healthy sources exist", invoked.contains("pyncmd"))

        // Advance clock by 5 minutes -> cooldown clears and pyncmd can win again
        nowMs += MusicUnblockEngine.SOURCE_COOLDOWN_MS
        assertFalse(cooldownEngine.healthTracker.isCoolingDown("pyncmd"))
        invoked.clear()
        failPyncmd = false
        failGdMusic = true
        val afterCooldown = cooldownEngine.unblock("1", "Song", "Artist", listOf("pyncmd", "gdmusic"))
        assertNotNull(afterCooldown)
        assertEquals("pyncmd", afterCooldown!!.platform)
        assertTrue(invoked.contains("pyncmd"))
    }

    @Test
    fun `cancels active call hooks immediately and returns without waiting on uninterruptible slow siblings`() {
        val callCancelFired = AtomicBoolean(false)
        val callLatch = CountDownLatch(1)
        lateinit var engineRef: MusicUnblockEngine
        engineRef = MusicUnblockEngine(
            customSourceRunner = { src ->
                when (src) {
                    "pyncmd" -> {
                        engineRef.registerWorkerCancelCallback {
                            callCancelFired.set(true)
                            callLatch.countDown()
                        }
                        // Simulate blocking OkHttp socket read that only wakes on Call.cancel(), ignoring Thread.interrupt()
                        val end = System.currentTimeMillis() + 3_000L
                        while (!callCancelFired.get() && System.currentTimeMillis() < end) {
                            try {
                                callLatch.await(50L, TimeUnit.MILLISECONDS)
                            } catch (_: InterruptedException) {
                                // Ignore interrupt like blocking socket read
                            }
                        }
                        null
                    }
                    "kugou" -> {
                        // Simulate stuck native DNS lookup ignoring both interrupt and Call.cancel() for 2s
                        val end = System.currentTimeMillis() + 2_000L
                        while (System.currentTimeMillis() < end) {
                            try {
                                Thread.sleep(50L)
                            } catch (_: InterruptedException) {
                                // Ignore interrupt
                            }
                        }
                        null
                    }
                    "gdmusic" -> {
                        Thread.sleep(40L)
                        MusicUnblockEngine.UnblockResult(
                            url = "https://cdn.example.invalid/gd-fast-win.mp3",
                            platform = "gdmusic"
                        )
                    }
                    else -> null
                }
            }
        )

        val t0 = System.currentTimeMillis()
        val winner = engineRef.unblock(
            songId = "99",
            songName = "Fast Song",
            artists = "Singer",
            enabledSources = listOf("pyncmd", "gdmusic", "kugou")
        )
        val elapsedMs = System.currentTimeMillis() - t0

        assertNotNull(winner)
        assertEquals("gdmusic", winner!!.platform)
        assertTrue("Expected race to return immediately (<800ms) despite 2s uninterruptible sibling, took ${elapsedMs}ms", elapsedMs < 800L)
        assertTrue("Expected losing sibling's active Call cancel callback to fire immediately", callCancelFired.get())
        assertFalse(engineRef.healthTracker.isCoolingDown("pyncmd"))
        assertFalse(engineRef.healthTracker.isCoolingDown("kugou"))
    }

    @Test
    fun `skips inapplicable sources without recording bogus failures`() {
        val trackingEngine = MusicUnblockEngine(
            customSourceRunner = { null }
        )

        // Blank songId -> pyncmd is inapplicable and must NOT accumulate failure strikes
        assertNull(trackingEngine.unblock("", "Only Keyword", "Artist", listOf("pyncmd", "gdmusic")))
        assertNull(trackingEngine.unblock("", "Only Keyword", "Artist", listOf("pyncmd", "gdmusic")))
        assertFalse("pyncmd must not cool down when songId was blank", trackingEngine.healthTracker.isCoolingDown("pyncmd"))
        assertTrue("gdmusic actually ran and failed twice so it cools down", trackingEngine.healthTracker.isCoolingDown("gdmusic"))

        // Blank keyword -> keyword sources are inapplicable and must NOT accumulate failure strikes
        assertNull(trackingEngine.unblock("12345", "", "", listOf("migu", "pyncmd")))
        assertNull(trackingEngine.unblock("12345", "", "", listOf("migu", "pyncmd")))
        assertFalse("migu must not cool down when keyword was blank", trackingEngine.healthTracker.isCoolingDown("migu"))
        assertTrue("pyncmd actually ran and failed twice so it cools down", trackingEngine.healthTracker.isCoolingDown("pyncmd"))
    }

    @Test
    fun `rejects pyncmd for external non-numeric ids and decodes ext_joox tokens safely`() {
        val rawJooxId = "boNzgrt_gYV99EjfVOfw8Q=="
        val encodedB64 = java.util.Base64.getUrlEncoder().withoutPadding()
            .encodeToString(rawJooxId.toByteArray(Charsets.UTF_8))
        val extId = "ext_joox_$encodedB64"

        assertFalse(MusicUnblockEngine.isSourceApplicable("pyncmd", extId, "蒲公英的约定 周杰伦"))
        assertTrue(MusicUnblockEngine.isSourceApplicable("pyncmd", "186016", "晴天 周杰伦"))
        assertEquals("joox" to rawJooxId, MusicUnblockEngine.decodeExternalTrackId(extId))
        assertNull(MusicUnblockEngine.decodeExternalTrackId("ext_unknown_abc"))
        assertNull(MusicUnblockEngine.decodeExternalTrackId("186016"))
    }

    @Test
    fun `scoreCandidateMatch normalizes Traditional and Simplified Chinese characters`() {
        val score = MusicUnblockEngine.scoreCandidateMatch(
            targetTitle = "我的地盘",
            targetArtists = "周杰伦",
            expectedDurationMs = 0L,
            candidateTitle = "我的地盤",
            candidateArtists = "周杰倫"
        )
        assertTrue(
            "Expected Trad/Simp match score >= ${MusicUnblockEngine.MIN_CANDIDATE_PASS_SCORE}, got $score",
            score >= MusicUnblockEngine.MIN_CANDIDATE_PASS_SCORE
        )
    }
}
