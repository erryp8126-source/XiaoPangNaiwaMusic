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
import java.util.concurrent.atomic.AtomicInteger

class MusicUnblockEngineTest {
    @Test
    fun onlyOneIdenticalPromptPlaybackProbeCanReuseStrictSuccess() {
        var now = 10_000L
        val calls = AtomicInteger()
        var allow = true
        val engine = MusicUnblockEngine(clockMs = { now }, customProbeExecutor = { req ->
            calls.incrementAndGet()
            val path = if (allow) "/normal-3mb.mp3" else "/html-error.mp3"
            localClient.newCall(req.newBuilder().url(baseUrl + path).build()).execute()
        })
        val url = "https://app.pd.nf.migu.cn/listenSong.do?a=1"
        fun prepare() = engine.validateCandidateAudioUrl(url, 180_000, 320_000, skipProbe = true)
        fun probe(link: String = url, duration: Long = 180_000, bitrate: Int = 320_000) =
            engine.checkPlaybackProbe(link, duration, bitrate, AtomicBoolean())

        assertTrue(prepare())
        assertTrue(probe())
        assertEquals(1, calls.get())
        allow = false
        assertFalse(probe())
        assertFalse(prepare())
        assertFalse(probe())
        assertEquals(4, calls.get())
        allow = true
        assertTrue(prepare())
        allow = false
        assertFalse(probe(link = url + "0"))
        assertFalse(probe(duration = 181_000))
        assertFalse(probe(bitrate = 128_000))
        assertFalse(probe(link = url.replace("https:", "http:")))
        now += 3000
        assertFalse(probe())
        allow = true
        assertTrue(prepare())
        engine.clearVerifiedCache()
        allow = false
        assertFalse(probe())
    }

    @Test
    fun compressedFlacRequiresMatchingStreamInfoBeforeOverridingPcmBitrateEstimate() {
        val expected = 248_438L
        val header = ByteArray(42)
        "fLaC".toByteArray().copyInto(header)
        header[7] = 34
        fun duration(ms: Long) {
            val packed = (44_100L shl 44) or (1L shl 41) or (15L shl 36) or (44_100L * ms / 1000)
            java.nio.ByteBuffer.wrap(header).putLong(18, packed)
        }
        var size = 14_131_752
        server.createContext("/compressed") { ex ->
            probeRequests.add(ex.requestMethod to ex.requestHeaders.getFirst("Range"))
            ex.responseHeaders.add("Content-Type", "audio/mpeg")
            ex.responseHeaders.add("Content-Range", "bytes 0-41/$size")
            ex.sendResponseHeaders(206, header.size.toLong())
            ex.responseBody.use { it.write(header) }
        }
        fun probe() = engine.checkAudioUrlReachable("$baseUrl/compressed", expected, 1_411_000)
        duration(expected)
        assertFalse(engine.isReasonableAudioByteSize(size.toLong(), expected, 1_411_000))
        assertTrue(probe())
        assertEquals("bytes=0-41", probeRequests.single().second)
        assertFalse(engine.flacMatchesDuration(header.copyOf(25), expected))
        duration(52_000)
        assertFalse(probe())
        duration(0)
        assertFalse(probe())
        duration(expected)
        size = 500_000
        assertFalse(probe())
        size = 14_131_752
        header[0] = 0
        assertFalse(probe())
    }

    @Test
    fun fastRaceSkipsMiguJsonErrorAndCanStillSelectPlayableResponse() {
        val requests = mutableListOf<String?>()
        val fast = MusicUnblockEngine(customProbeExecutor = { req ->
            requests.add(req.header("Range"))
            localClient.newCall(req.newBuilder().url(baseUrl + req.url.encodedPath).build()).execute()
        })
        val root = "https://app.pd.nf.migu.cn"
        val winner = listOf("$root/listenSong.do", "$root/normal-3mb.mp3").firstOrNull {
            fast.validateCandidateAudioUrl(it, 123_759L, 320_000, skipProbe = true)
        }
        assertEquals("$root/normal-3mb.mp3", winner)
        assertEquals(listOf("bytes=0-1", "bytes=0-1"), requests)
    }

    @Test
    fun fastRaceStillChecksKuwoForShortNoticesBeforePickingWinner() {
        val requests = AtomicInteger()
        val fast = MusicUnblockEngine(customProbeExecutor = { req ->
            requests.incrementAndGet()
            localClient.newCall(req.newBuilder().url(baseUrl + req.url.encodedPath).build()).execute()
        })
        fun accepts(host: String, file: String) = fast.validateCandidateAudioUrl(
            "https://$host/$file.mp3", 180_000L, 320_000, skipProbe = true
        )
        assertFalse(accepts("kw-bj.kuwo.cn", "kuwo-450kb"))
        assertTrue(accepts("sycdn.kuwo.cn", "normal-3mb"))
        assertEquals(2, requests.get())
        assertTrue(accepts("cdn.example.org", "normal-3mb"))
        assertEquals(2, requests.get())
    }

    @Test
    fun simultaneousMissesDoNotCancelLastProvider() {
        repeat(12) {
            val bothStarted = CountDownLatch(2)
            val calls = AtomicInteger()
            val arrived = AtomicInteger()
            val engine = MusicUnblockEngine(customSourceRunner = { provider ->
                if (calls.incrementAndGet() <= 2) {
                    bothStarted.countDown()
                    if (bothStarted.await(2, TimeUnit.SECONDS)) arrived.incrementAndGet()
                    null
                } else {
                    Thread.sleep(10)
                    MusicUnblockEngine.UnblockResult("https://example.org/last.mp3", platform = provider)
                }
            })
            val result = engine.unblock("123", "测试曲", "歌手", listOf("pyncmd", "migu", "kugou"))
            assertEquals(2, arrived.get())
            assertEquals(3, calls.get())
            assertEquals("https://example.org/last.mp3", result?.url)
        }
    }

    @Test
    fun knownBadLinkCannotBeatFreshSignedLinkOrPoisonAnotherSong() {
        val old = "https://example.org/song.mp3?signature=expired"
        val fresh = "https://example.org/song.mp3?signature=renewed"
        val fast = CountDownLatch(1)
        val resolver = MusicUnblockEngine(customSourceRunner = { src ->
            if (src == "migu") {
                fast.countDown()
                MusicUnblockEngine.UnblockResult(old, platform = src)
            } else {
                fast.await(2, TimeUnit.SECONDS)
                Thread.sleep(20)
                MusicUnblockEngine.UnblockResult(fresh, platform = src)
            }
        })
        val pair = listOf("migu", "kugou")
        assertEquals(fresh, resolver.unblock("123", "测试曲", "歌手", pair, rejectedUrl = old)?.url)
        assertTrue(resolver.unblock("123", "测试曲", "歌手", pair)?.fromCache == true)
        val single = listOf("migu")
        assertEquals(old, resolver.unblock("123", "测试曲", "歌手", single)?.url)
        repeat(3) {
            assertNull(resolver.unblock("123", "测试曲", "歌手", single, rejectedUrl = old))
        }
        assertFalse(resolver.healthTracker.isCoolingDown("migu"))
        assertEquals(old, resolver.unblock("321", "另一首歌", "歌手", single)?.url)
    }

    @Test
    fun providerAliasesShareOneVerifiedEntryWithoutWideningSelection() {
        val calls = CopyOnWriteArrayList<String>()
        val resolver = MusicUnblockEngine(customSourceRunner = { src ->
            calls.add(src)
            MusicUnblockEngine.UnblockResult("https://example.org/ok.mp3", platform = src)
        })
        assertNotNull(resolver.unblock("123", "测试曲", "歌手", listOf("qq", "joox", "GDmusic")))
        assertTrue(resolver.unblock("123", "测试曲", "歌手", listOf("gdmusic"))?.fromCache == true)
        assertEquals(listOf("gdmusic"), calls.toList())
    }

    @Test
    fun explicitSourceDoesNotRunOtherProvidersEvenForJooxIds() {
        val calls = CopyOnWriteArrayList<String>()
        val resolver = MusicUnblockEngine(customSourceRunner = { key -> calls.add(key); null })
        for (id in listOf("123", "ext_joox_YWJj")) {
            val timeout = AtomicBoolean()
            assertNull(resolver.unblock(id, "测试歌曲", "歌手", listOf("migu"), timeoutSeen = timeout))
            assertFalse(timeout.get())
        }
        assertEquals(listOf("migu", "migu"), calls.toList())
        assertTrue(MusicUnblockEngine.isSourceApplicable("joox", "ext_joox_YWJj", ""))
    }

    @Test
    fun completedRaceWithoutMatchesIsNotATimeout() {
        val timeout = AtomicBoolean()
        val resolver = MusicUnblockEngine(customSourceRunner = { null })
        assertNull(resolver.unblock("123", "Song", "Artist", timeoutSeen = timeout))
        assertFalse(timeout.get())
    }

    @Test
    fun onlyProbeTimeoutAllowsDecoderConfirmation() {
        val slow = MusicUnblockEngine { throw java.net.SocketTimeoutException("read timed out") }
        val timedOut = AtomicBoolean()
        assertFalse(slow.checkAudioUrlReachable("https://cdn.example.org/test.mp3",
            strictProbeEndpoint = true, timeoutSeen = timedOut))
        assertTrue(timedOut.get())
        val rejected = AtomicBoolean()
        assertFalse(slow.checkAudioUrlReachable("http://cdn.example.org/test.mp3",
            strictProbeEndpoint = true, timeoutSeen = rejected))
        assertFalse(engine.checkAudioUrlReachable("$baseUrl/kuwo-80kb.mp3", timeoutSeen = rejected))
        assertFalse(engine.checkAudioUrlReachable("$baseUrl/not-found.mp3", timeoutSeen = rejected))
        assertFalse(rejected.get())
    }

    @Test
    fun sourceDeadlineCancelsWorkerAndReportsTimeout() {
        val timeout = AtomicBoolean()
        val cancelled = AtomicBoolean()
        lateinit var resolver: MusicUnblockEngine
        resolver = MusicUnblockEngine(customSourceRunner = {
            resolver.registerWorkerCancelCallback { cancelled.set(true) }
            Thread.sleep(15000)
            null
        })
        assertNull(resolver.unblock("123", "Song", "Artist", listOf("migu"), timeoutSeen = timeout))
        assertTrue(timeout.get())
        assertTrue(cancelled.get())
    }

    @Test
    fun sharedServiceUsesOneCooldownAndIndependentFirstPair() {
        assertEquals("园游会 乾隆 干杯", MusicUnblockEngine.normalizeTrackText("園遊會 乾隆 乾杯"))
        assertEquals(listOf("pyncmd", "migu", "gdmusic"),
            MusicUnblockEngine.independentFirst(listOf("pyncmd", "gdmusic", "migu")))
        var time = 100L
        val health = MusicUnblockEngine.Companion.SourceHealthTracker(2, 1000L) { time }
        health.recordGdConnection(false)
        health.recordGdConnection(false)
        assertTrue(health.isCoolingDown("pyncmd"))
        assertFalse(health.isCoolingDown("migu"))
        time += 1001L
        assertFalse(health.isCoolingDown("gdmusic"))
    }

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
            val payload = byteArrayOf(0x49, 0x44)
            ex.responseHeaders.add("Content-Type", "audio/mpeg")
            ex.responseHeaders.add("Content-Range", "bytes 0-1/81920")
            ex.sendResponseHeaders(206, payload.size.toLong())
            ex.responseBody.write(payload)
            ex.close()
        }

        server.createContext("/kuwo-450kb.mp3") { ex ->
            probeRequests.add(ex.requestMethod to ex.requestHeaders.getFirst("Range"))
            val payload = byteArrayOf(0x49, 0x44)
            ex.responseHeaders.add("Content-Type", "audio/mpeg")
            ex.responseHeaders.add("Content-Range", "bytes 0-1/460800")
            ex.sendResponseHeaders(206, payload.size.toLong())
            ex.responseBody.write(payload)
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
            val payload = byteArrayOf(0x49, 0x44)
            ex.responseHeaders.add("Content-Type", "audio/mpeg")
            ex.responseHeaders.add("Content-Range", "bytes 0-1/3145728")
            ex.sendResponseHeaders(206, payload.size.toLong())
            ex.responseBody.write(payload)
            ex.close()
        }

        server.createContext("/short-120kb.mp3") { ex ->
            probeRequests.add(ex.requestMethod to ex.requestHeaders.getFirst("Range"))
            val payload = byteArrayOf(0x49, 0x44)
            ex.responseHeaders.add("Content-Type", "audio/mpeg")
            ex.responseHeaders.add("Content-Range", "bytes 0-1/122880")
            ex.sendResponseHeaders(206, payload.size.toLong())
            ex.responseBody.write(payload)
            ex.close()
        }

        server.createContext("/short-50kb.mp3") { ex ->
            probeRequests.add(ex.requestMethod to ex.requestHeaders.getFirst("Range"))
            val payload = byteArrayOf(0x49, 0x44)
            ex.responseHeaders.add("Content-Type", "audio/mpeg")
            ex.responseHeaders.add("Content-Range", "bytes 0-1/51200")
            ex.sendResponseHeaders(206, payload.size.toLong())
            ex.responseBody.write(payload)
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

        server.createContext("/listenSong.do") { ex ->
            ex.responseHeaders.add("Content-Type", "application/json;charset=utf-8")
            ex.sendResponseHeaders(200, 0)
            ex.responseBody.use { it.write("{}".toByteArray()) }
        }

        server.createContext("/html-error.mp3") { ex ->
            val payload = "<html>err</html>".toByteArray(Charsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "text/html; charset=utf-8")
            ex.sendResponseHeaders(200, payload.size.toLong())
            ex.responseBody.write(payload)
            ex.close()
        }

        server.createContext("/image-wrong-mime.mp3") { ex ->
            val payload = byteArrayOf(0x01, 0x02)
            ex.responseHeaders.add("Content-Type", "image/jpeg")
            ex.responseHeaders.add("Content-Range", "bytes 0-1/3145728")
            ex.sendResponseHeaders(206, payload.size.toLong())
            ex.responseBody.write(payload)
            ex.close()
        }

        server.createContext("/missing-404.mp3") { ex ->
            ex.sendResponseHeaders(404, -1)
            ex.close()
        }

        server.createContext("/trial-30s-320k.mp3") { ex ->
            val payload = byteArrayOf(0x49, 0x44)
            ex.responseHeaders.add("Content-Type", "audio/mpeg")
            ex.responseHeaders.add("Content-Range", "bytes 0-1/1200000")
            ex.sendResponseHeaders(206, payload.size.toLong())
            ex.responseBody.write(payload)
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
        assertEquals(listOf("GET" to "bytes=0-1"), probeRequests.toList())
        assertTrue(engine.checkAudioUrlReachable("$baseUrl/normal-3mb.mp3"))
    }

    @Test
    fun `relaxes size threshold only for tracks shorter than 30 seconds`() {
        assertFalse(engine.checkAudioUrlReachable("$baseUrl/short-120kb.mp3", expectedDurationMs = 0L))
        assertTrue(engine.checkAudioUrlReachable("$baseUrl/short-120kb.mp3", expectedDurationMs = 15_000L))
        assertFalse(engine.checkAudioUrlReachable("$baseUrl/short-50kb.mp3", expectedDurationMs = 15_000L))
    }

    @Test
    fun `uses single Range GET without HEAD preflight and enforces total size via Content-Range`() {
        for (code in listOf(403, 405, 501)) {
            probeRequests.clear()
            assertTrue(
                "Expected direct Range GET 206 (3MB) to pass",
                engine.checkAudioUrlReachable("$baseUrl/fallback-$code-valid.mp3")
            )
            assertEquals(listOf("GET" to "bytes=0-1"), probeRequests.toList())

            probeRequests.clear()
            assertFalse(
                "Expected direct Range GET 206 (80KB) to be rejected",
                engine.checkAudioUrlReachable("$baseUrl/fallback-$code-80kb.mp3")
            )
            assertEquals(listOf("GET" to "bytes=0-1"), probeRequests.toList())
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
    fun `races at most 2 sources concurrently cancels losing sibling and skips remaining queue`() {
        assertEquals(3_500L, MusicUnblockEngine.SEARCH_HTTP_TIMEOUT_MS)
        assertEquals(1_800L, MusicUnblockEngine.PROBE_HTTP_TIMEOUT_MS)
        assertEquals(6_000L, MusicUnblockEngine.TOTAL_UNBLOCK_TIMEOUT_MS)
        assertEquals(2, MusicUnblockEngine.MAX_CONCURRENT_SOURCES)
        assertEquals(4L * 60L * 1000L, MusicUnblockEngine.VERIFIED_URL_CACHE_TTL_MS)
        assertEquals(2, MusicUnblockEngine.SOURCE_FAILURE_THRESHOLD)
        assertEquals(5L * 60L * 1000L, MusicUnblockEngine.SOURCE_COOLDOWN_MS)

        val invoked = CopyOnWriteArrayList<String>()
        val activeCount = AtomicInteger(0)
        val maxObservedActive = AtomicInteger(0)
        val racingEngine = MusicUnblockEngine(
            customSourceRunner = { src ->
                invoked.add(src)
                val current = activeCount.incrementAndGet()
                maxObservedActive.updateAndGet { prev -> maxOf(prev, current) }
                try {
                    when (src) {
                        "pyncmd", "kugou" -> {
                            Thread.sleep(2_500L)
                            MusicUnblockEngine.UnblockResult(
                                url = "https://cdn.example.invalid/$src.mp3",
                                platform = src
                            )
                        }
                        "gdmusic" -> {
                            Thread.sleep(60L)
                            MusicUnblockEngine.UnblockResult(
                                url = "https://cdn.example.invalid/gdmusic-fast.mp3",
                                platform = "gdmusic"
                            )
                        }
                        "migu" -> {
                            Thread.sleep(15L)
                            null
                        }
                        else -> null
                    }
                } finally {
                    activeCount.decrementAndGet()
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
        assertTrue("Max concurrent sources must not exceed 2, observed ${maxObservedActive.get()}", maxObservedActive.get() <= 2)
        assertEquals(3, invoked.size)
        assertEquals(setOf("pyncmd", "migu"), invoked.take(2).toSet())
        assertEquals("gdmusic", invoked.last())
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
                    "migu" -> {
                        Thread.sleep(40L)
                        MusicUnblockEngine.UnblockResult(
                            url = "https://cdn.example.invalid/migu-fast-win.mp3",
                            platform = "migu"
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
            enabledSources = listOf("pyncmd", "migu", "kugou")
        )
        val elapsedMs = System.currentTimeMillis() - t0

        assertNotNull(winner)
        assertEquals("migu", winner!!.platform)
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

    @Test
    fun `behavioral spec rejects 404 wrong mime and 30s 320k trial switches failed source with max 2 concurrency and caches verified url`() {
        // 1. Direct Range probe checks: 404, non-audio Content-Type, and 30s 320k trial (>800KB!) on 4-min track
        assertFalse(engine.checkAudioUrlReachable("$baseUrl/missing-404.mp3"))
        assertFalse(engine.checkAudioUrlReachable("$baseUrl/image-wrong-mime.mp3"))
        assertFalse(
            "1.2MB 30s 320kbps trial snippet must be rejected for a 240s song",
            engine.checkAudioUrlReachable(
                "$baseUrl/trial-30s-320k.mp3",
                expectedDurationMs = 240_000L,
                bitrateBps = 320_000
            )
        )
        assertTrue(
            engine.checkAudioUrlReachable(
                "$baseUrl/normal-3mb.mp3",
                expectedDurationMs = 240_000L,
                bitrateBps = 128_000
            )
        )

        // 2. Sliding max-2 race: pyncmd returns 404 (fails probe), gdmusic is slow (2s), migu enters freed slot and wins fast, cache hits on repeat
        var nowMs = 50_000_000L
        val active = AtomicInteger(0)
        val maxActive = AtomicInteger(0)
        val calls = CopyOnWriteArrayList<String>()
        lateinit var specEngine: MusicUnblockEngine
        specEngine = MusicUnblockEngine(
            clockMs = { nowMs },
            customProbeExecutor = { req -> localClient.newCall(req).execute() },
            customSourceRunner = { src ->
                calls.add(src)
                val cur = active.incrementAndGet()
                maxActive.updateAndGet { prev -> maxOf(prev, cur) }
                try {
                    when (src) {
                        "pyncmd" -> {
                            // Returns 404 URL -> probe rejects -> slot frees for 3rd source ("migu")
                            val candidate = "$baseUrl/missing-404.mp3"
                            if (specEngine.checkAudioUrlReachable(candidate, 240_000L, 320_000)) {
                                MusicUnblockEngine.UnblockResult(url = candidate, platform = "pyncmd")
                            } else null
                        }
                        "gdmusic" -> {
                            Thread.sleep(2_000L)
                            MusicUnblockEngine.UnblockResult(url = "$baseUrl/normal-3mb.mp3", platform = "gdmusic")
                        }
                        "migu" -> {
                            // First tries short trial (rejected), then valid 3MB audio
                            val trialOk = specEngine.checkAudioUrlReachable("$baseUrl/trial-30s-320k.mp3", 240_000L, 320_000)
                            assertFalse(trialOk)
                            val validUrl = "$baseUrl/normal-3mb.mp3"
                            if (specEngine.checkAudioUrlReachable(validUrl, 240_000L, 128_000)) {
                                MusicUnblockEngine.UnblockResult(url = validUrl, br = 128_000, platform = "migu")
                            } else null
                        }
                        else -> null
                    }
                } finally {
                    active.decrementAndGet()
                }
            }
        )

        val first = specEngine.unblock(
            songId = "186016",
            songName = "晴天",
            artists = "周杰伦",
            enabledSources = listOf("pyncmd", "gdmusic", "migu", "kugou"),
            expectedDurationMs = 240_000L
        )
        assertNotNull(first)
        assertEquals("migu", first!!.platform)
        assertFalse(first.fromCache)
        assertTrue("Expected max concurrent sources <= 2, got ${maxActive.get()}", maxActive.get() <= 2)

        // Repeat click within 4-minute TTL -> instant cache hit with 0 new source calls
        val callCountBeforeCache = calls.size
        nowMs += 60_000L
        val cachedHit = specEngine.unblock(
            songId = "186016",
            songName = "晴天",
            artists = "周杰伦",
            enabledSources = listOf("pyncmd", "gdmusic", "migu", "kugou"),
            expectedDurationMs = 240_000L
        )
        assertNotNull(cachedHit)
        assertTrue(cachedHit!!.fromCache)
        assertEquals("migu", cachedHit.platform)
        assertEquals(callCountBeforeCache, calls.size)

        // Advance past 4-minute TTL -> cache expires and re-resolves
        nowMs += MusicUnblockEngine.VERIFIED_URL_CACHE_TTL_MS + 1L
        val afterExpiry = specEngine.unblock(
            songId = "186016",
            songName = "晴天",
            artists = "周杰伦",
            enabledSources = listOf("pyncmd", "gdmusic", "migu", "kugou"),
            expectedDurationMs = 240_000L
        )
        assertNotNull(afterExpiry)
        assertFalse(afterExpiry!!.fromCache)
        assertTrue(calls.size > callCountBeforeCache)
    }

    @Test
    fun `strict probe endpoint rejects http non-443 creds overlength private dns and allows valid https`() {
        val invokedUrls = CopyOnWriteArrayList<String>()
        val strictEngine = MusicUnblockEngine(
            customProbeExecutor = { req ->
                invokedUrls.add(req.url.toString())
                localClient.newCall(req).execute()
            }
        )

        val overlengthUrl = "https://cdn.example.net/" + "a".repeat(2030) + ".mp3"
        val rejectedUrls = listOf(
            "http://cdn.example.net/valid.mp3",
            "https://cdn.example.net:8443/valid.mp3",
            "https://cdn.example.net:80/valid.mp3",
            "https://cdn.example.net:444/valid.mp3",
            "https://user:pass@cdn.example.net/valid.mp3",
            "https://user@cdn.example.net/valid.mp3",
            "https://:@cdn.example.net/valid.mp3",
            overlengthUrl,
            "https://demo.supabase.co/storage/a.mp3",
            "https://localhost/a.mp3",
            "https://svc.internal/a.mp3",
            "https://127.0.0.1/a.mp3",
            "https://169.254.169.254/latest/meta-data/"
        )

        for (bad in rejectedUrls) {
            assertNull("Expected strict syntax check to reject $bad", SafeHttpGuard.validateStrictProbeUrlSyntax(bad))
            assertFalse(
                "Expected checkAudioUrlReachable(strictProbeEndpoint=true) to reject $bad",
                strictEngine.checkAudioUrlReachable(bad, expectedDurationMs = 240_000L, bitrateBps = 128_000, strictProbeEndpoint = true)
            )
        }
        assertEquals("Rejected strict probe URLs must perform 0 HTTP requests", 0, invokedUrls.size)

        // Private / metadata / mixed DNS results must be blocked
        val publicAddr = java.net.InetAddress.getByName("93.184.216.34")
        val loopbackAddr = java.net.InetAddress.getByName("127.0.0.1")
        val lanAddr = java.net.InetAddress.getByName("10.0.0.5")
        val metaAddr = java.net.InetAddress.getByName("169.254.169.254")
        assertFalse(
            SafeHttpGuard.validateStrictProbeUrlAndResolve("https://priv.example.net/a.mp3") { listOf(loopbackAddr) }
        )
        assertFalse(
            SafeHttpGuard.validateStrictProbeUrlAndResolve("https://priv.example.net/a.mp3") { listOf(lanAddr) }
        )
        assertFalse(
            SafeHttpGuard.validateStrictProbeUrlAndResolve("https://priv.example.net/a.mp3") { listOf(metaAddr) }
        )
        assertFalse(
            SafeHttpGuard.validateStrictProbeUrlAndResolve("https://mixed.example.net/a.mp3") { listOf(publicAddr, lanAddr) }
        )
        assertTrue(
            SafeHttpGuard.validateStrictProbeUrlAndResolve("https://cdn.example.net/valid.mp3") { listOf(publicAddr) }
        )
        assertTrue(
            SafeHttpGuard.validateStrictProbeUrlAndResolve("https://cdn.example.net:443/valid.mp3") { listOf(publicAddr) }
        )

        // Mock HTTPS probe response through customProbeExecutor for valid https URLs (omitted & :443)
        val probeCalls = CopyOnWriteArrayList<Pair<String, String?>>()
        val okEngine = MusicUnblockEngine(
            customProbeExecutor = { req ->
                probeCalls.add(req.method to req.header("Range"))
                okhttp3.Response.Builder()
                    .request(req)
                    .protocol(okhttp3.Protocol.HTTP_1_1)
                    .code(206)
                    .message("Partial Content")
                    .header("Content-Type", "audio/mpeg")
                    .header("Content-Range", "bytes 0-1/4194304")
                    .body(okhttp3.ResponseBody.create(null, byteArrayOf(0x49, 0x44)))
                    .build()
            }
        )
        assertTrue(
            okEngine.checkAudioUrlReachable(
                "https://cdn.example.net/normal-3mb.mp3",
                expectedDurationMs = 240_000L,
                bitrateBps = 128_000,
                strictProbeEndpoint = true
            )
        )
        assertTrue(
            okEngine.checkAudioUrlReachable(
                "https://cdn.example.net:443/normal-3mb.mp3",
                expectedDurationMs = 240_000L,
                bitrateBps = 128_000,
                strictProbeEndpoint = true
            )
        )
        assertEquals(listOf("GET" to "bytes=0-1", "GET" to "bytes=0-1"), probeCalls.toList())
    }

    @Test
    fun `mp3 xing and info header cross-check accepts complete 128kbps mp3 and rejects forged truncated or placeholder files`() {
        fun buildSyntheticMp3(
            id3BodySize: Int,
            tag: String?,
            frames: Long,
            tagBytes: Long,
            brIdx: Int = 9, // 128 kbps MPEG-1 L3
            includeSecondSync: Boolean = true,
            flags: Int = 0x03,
            invalidId3Byte: Boolean = false
        ): ByteArray {
            val totalId3 = if (id3BodySize >= 0) 10 + id3BodySize else 0
            val brTable = intArrayOf(0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0)
            val frameSize = (144 * brTable[brIdx] * 1000) / 44100
            val out = ByteArray(maxOf(totalId3 + frameSize + 64, totalId3 + 2048))
            if (id3BodySize >= 0) {
                out[0] = 'I'.code.toByte(); out[1] = 'D'.code.toByte(); out[2] = '3'.code.toByte()
                out[3] = 3; out[4] = 0; out[5] = 0
                if (invalidId3Byte) {
                    out[6] = 0x80.toByte()
                } else {
                    out[6] = ((id3BodySize shr 21) and 0x7F).toByte()
                    out[7] = ((id3BodySize shr 14) and 0x7F).toByte()
                    out[8] = ((id3BodySize shr 7) and 0x7F).toByte()
                    out[9] = (id3BodySize and 0x7F).toByte()
                }
            }
            val f = totalId3
            // MPEG-1 Layer III, 44.1kHz, stereo (sideInfo = 32)
            out[f] = 0xFF.toByte()
            out[f + 1] = 0xFB.toByte()
            out[f + 2] = ((brIdx shl 4) and 0xF0).toByte()
            out[f + 3] = 0x00
            if (tag != null) {
                val x = f + 4 + 32
                tag.toByteArray(Charsets.US_ASCII).copyInto(out, x)
                fun writeU32(off: Int, v: Long) {
                    out[off] = ((v shr 24) and 0xFF).toByte()
                    out[off + 1] = ((v shr 16) and 0xFF).toByte()
                    out[off + 2] = ((v shr 8) and 0xFF).toByte()
                    out[off + 3] = (v and 0xFF).toByte()
                }
                writeU32(x + 4, flags.toLong())
                writeU32(x + 8, frames)
                writeU32(x + 12, tagBytes)
            }
            if (includeSecondSync) {
                val n = f + frameSize
                out[n] = 0xFF.toByte()
                out[n + 1] = 0xFB.toByte()
                out[n + 2] = ((brIdx shl 4) and 0xF0).toByte()
                out[n + 3] = 0x00
            }
            return out
        }

        fun makeMockEngine(
            fileBytes: ByteArray,
            totalBytes: Long,
            sliceCode: Int = 206,
            sliceTotalOverride: Long? = null,
            sliceEndOverride: Int? = null,
            sliceContentType: String = "audio/mpeg",
            sliceContentLengthOverride: String? = null,
            sliceBodyTruncateTo: Int? = null,
            initialEndOverride: Int? = null,
            initialBodyOverride: ByteArray? = null,
            initialContentLengthOverride: String? = null,
            rangesSeen: MutableList<String?> = mutableListOf()
        ): MusicUnblockEngine = MusicUnblockEngine(
            customProbeExecutor = { req ->
                val range = req.header("Range")
                rangesSeen.add(range)
                val match = Regex("""bytes=(\d+)-(\d+)""").matchEntire(range.orEmpty())!!
                val start = match.groupValues[1].toInt()
                val reqEnd = match.groupValues[2].toInt()
                val end = minOf(reqEnd, fileBytes.size - 1).coerceAtLeast(start)
                val fullSlice = if (start < fileBytes.size) fileBytes.copyOfRange(start, end + 1) else ByteArray(2)
                val isFirstTinyProbe = range == "bytes=0-1"
                val respCode = if (isFirstTinyProbe) 206 else sliceCode
                val respTotal = if (isFirstTinyProbe) totalBytes else (sliceTotalOverride ?: totalBytes)
                val respEnd = if (isFirstTinyProbe) (initialEndOverride ?: end) else (sliceEndOverride ?: reqEnd)
                val respCt = if (isFirstTinyProbe) "audio/mpeg" else sliceContentType
                val respBody = if (isFirstTinyProbe) {
                    initialBodyOverride ?: fullSlice
                } else {
                    if (sliceBodyTruncateTo != null) fullSlice.copyOf(minOf(sliceBodyTruncateTo, fullSlice.size)) else fullSlice
                }
                val builder = okhttp3.Response.Builder()
                    .request(req)
                    .protocol(okhttp3.Protocol.HTTP_1_1)
                    .code(respCode)
                    .message("Partial")
                    .header("Content-Type", respCt)
                    .header("Content-Range", "bytes $start-$respEnd/$respTotal")
                    .body(okhttp3.ResponseBody.create(null, respBody))
                val clOverride = if (isFirstTinyProbe) initialContentLengthOverride else sliceContentLengthOverride
                when (clOverride) {
                    "__OMIT__" -> {}
                    null -> builder.header("Content-Length", fullSlice.size.toString())
                    else -> builder.header("Content-Length", clOverride)
                }
                builder.build()
            }
        )

        // Positive 1: Matches real Kuwo 128kbps MP3 evidence for 学不会 (ID3 93B + Info 8004 frames / 3345762B + 128B ID3v1 = 3345983B)
        // durationMs = 209084ms vs expectedMs = 229500ms (8.9% <= 10%), diffBytes = +128B (>= 0)
        val kuwoBytes = buildSyntheticMp3(id3BodySize = 83, tag = "Info", frames = 8004L, tagBytes = 3_345_762L)
        val posRanges = mutableListOf<String?>()
        val posEngine = makeMockEngine(kuwoBytes, totalBytes = 3_345_983L, rangesSeen = posRanges)
        assertTrue(posEngine.checkAudioUrlReachable("https://kw-er.kuwo.cn/track.mp3", 229_500L, 320_000, strictProbeEndpoint = true))
        assertTrue(posEngine.checkPlaybackProbe("https://kw-er.kuwo.cn/track.mp3", 229_500L, 320_000, java.util.concurrent.atomic.AtomicBoolean()))
        assertEquals(listOf("bytes=0-1", "bytes=0-2047", "bytes=0-1", "bytes=0-2047"), posRanges)

        // Positive 2: VBR Xing header after a 4096B ID3v2 tag uses a bounded 2nd Range GET
        val vbrBytes = buildSyntheticMp3(id3BodySize = 4086, tag = "Xing", frames = 8004L, tagBytes = 3_345_762L)
        val vbrRanges = mutableListOf<String?>()
        val vbrEngine = makeMockEngine(vbrBytes, totalBytes = 3_349_986L, rangesSeen = vbrRanges)
        assertTrue(vbrEngine.checkAudioUrlReachable("https://kw-er.kuwo.cn/vbr.mp3", 229_500L, 320_000))
        assertEquals(listOf("bytes=0-1", "bytes=0-2047", "bytes=4096-6143"), vbrRanges)

        // Positive 3: Exact 128kbps diffBytes = 0 (~92.9% duration) and omitted Content-Length with complete slice body
        val exactBytes = buildSyntheticMp3(id3BodySize = 83, tag = "Info", frames = 8004L, tagBytes = 3_345_890L)
        val exactRanges = mutableListOf<String?>()
        assertTrue(
            makeMockEngine(exactBytes, totalBytes = 3_345_983L, sliceContentLengthOverride = "__OMIT__", rangesSeen = exactRanges)
                .checkAudioUrlReachable("https://kw-er.kuwo.cn/exact.mp3", 225_000L, 320_000)
        )
        assertEquals(listOf("bytes=0-1", "bytes=0-2047"), exactRanges)

        // Positive/Negative 10% duration boundary around 209084ms
        assertTrue(makeMockEngine(kuwoBytes, totalBytes = 3_345_983L).checkAudioUrlReachable("https://kw-er.kuwo.cn/b1.mp3", 232_315L, 320_000))
        assertFalse(makeMockEngine(kuwoBytes, totalBytes = 3_345_983L).checkAudioUrlReachable("https://kw-er.kuwo.cn/b2.mp3", 232_316L, 320_000))

        // Negative 1: Missing Xing/Info tag
        val noTag = buildSyntheticMp3(id3BodySize = 83, tag = null, frames = 8004L, tagBytes = 3_345_762L)
        assertFalse(makeMockEngine(noTag, 3_345_983L).checkAudioUrlReachable("https://kw-er.kuwo.cn/a.mp3", 229_500L, 320_000))

        // Negative 2: Missing declared audio bytes (diffBytes = -1, -500, and large truncation)
        val miss1 = buildSyntheticMp3(id3BodySize = 83, tag = "Info", frames = 8004L, tagBytes = 3_345_891L)
        assertFalse(makeMockEngine(miss1, 3_345_983L).checkAudioUrlReachable("https://kw-er.kuwo.cn/m1.mp3", 229_500L, 320_000))
        val miss500 = buildSyntheticMp3(id3BodySize = 83, tag = "Info", frames = 8004L, tagBytes = 3_346_390L)
        assertFalse(makeMockEngine(miss500, 3_345_983L).checkAudioUrlReachable("https://kw-er.kuwo.cn/m2.mp3", 229_500L, 320_000))
        val trunc = buildSyntheticMp3(id3BodySize = 83, tag = "Info", frames = 8004L, tagBytes = 3_500_000L)
        assertFalse(makeMockEngine(trunc, 3_345_983L).checkAudioUrlReachable("https://kw-er.kuwo.cn/b.mp3", 229_500L, 320_000))

        // Negative 3: 60% short clip (~137.7s for 229.5s) and overly long durations (111% and 120%)
        val clip60 = buildSyntheticMp3(id3BodySize = 83, tag = "Info", frames = 5272L, tagBytes = 2_203_700L)
        val clip60Ranges = mutableListOf<String?>()
        assertFalse(makeMockEngine(clip60, 2_203_921L, rangesSeen = clip60Ranges).checkAudioUrlReachable("https://kw-er.kuwo.cn/c60.mp3", 229_500L, 320_000))
        assertEquals(listOf("bytes=0-1", "bytes=0-2047"), clip60Ranges)
        // 128kbps overly long files exceed the normal 38% 320kbps floor, so verify mp3XingHeaderMatchesDuration directly
        val tooLong111 = buildSyntheticMp3(id3BodySize = 83, tag = "Info", frames = 9760L, tagBytes = 4_079_500L)
        assertFalse(posEngine.mp3XingHeaderMatchesDuration(tooLong111, 0L, 4_079_721L, 229_500L, 93))
        val tooLong120 = buildSyntheticMp3(id3BodySize = 83, tag = "Info", frames = 10_555L, tagBytes = 4_411_900L)
        assertFalse(posEngine.mp3XingHeaderMatchesDuration(tooLong120, 0L, 4_412_121L, 229_500L, 93))
        // And verify end-to-end rejection via verifyMp3XingHeader with 96kbps MP3s (< 38% of 320kbps floor)
        val tooLong111Low = buildSyntheticMp3(id3BodySize = 83, tag = "Info", frames = 9760L, tagBytes = 3_054_880L, brIdx = 7)
        val long111Ranges = mutableListOf<String?>()
        assertFalse(makeMockEngine(tooLong111Low, 3_055_101L, rangesSeen = long111Ranges).checkAudioUrlReachable("https://kw-er.kuwo.cn/c111.mp3", 229_500L, 320_000))
        assertEquals(listOf("bytes=0-1", "bytes=0-2047"), long111Ranges)
        val tooLong120Low = buildSyntheticMp3(id3BodySize = 83, tag = "Info", frames = 10_555L, tagBytes = 3_303_715L, brIdx = 7)
        val long120Ranges = mutableListOf<String?>()
        assertFalse(makeMockEngine(tooLong120Low, 3_303_936L, rangesSeen = long120Ranges).checkAudioUrlReachable("https://kw-er.kuwo.cn/c120.mp3", 229_500L, 320_000))
        assertEquals(listOf("bytes=0-1", "bytes=0-2047"), long120Ranges)

        // Negative 4: Forged Info/Xing claiming 209s on an 850KB file (avgBps < 48kbps & CBR mismatch)
        val forged = buildSyntheticMp3(id3BodySize = 83, tag = "Info", frames = 8004L, tagBytes = 870_000L)
        assertFalse(makeMockEngine(forged, 870_221L).checkAudioUrlReachable("https://kw-er.kuwo.cn/d.mp3", 229_500L, 320_000))
        val forgedXing = buildSyntheticMp3(id3BodySize = 83, tag = "Xing", frames = 8004L, tagBytes = 870_000L)
        assertFalse(makeMockEngine(forgedXing, 870_221L).checkAudioUrlReachable("https://kw-er.kuwo.cn/d2.mp3", 229_500L, 320_000))

        // Negative 5: Missing 2nd MPEG frame sync
        val noSync2 = buildSyntheticMp3(id3BodySize = 83, tag = "Info", frames = 8004L, tagBytes = 3_345_762L, includeSecondSync = false)
        assertFalse(makeMockEngine(noSync2, 3_345_983L).checkAudioUrlReachable("https://kw-er.kuwo.cn/e.mp3", 229_500L, 320_000))

        // Negative 6: 181,521B Kuwo placeholder rejected immediately in 1 HTTP request (no MP3 header read)
        val phRanges = mutableListOf<String?>()
        assertFalse(makeMockEngine(kuwoBytes, 181_521L, rangesSeen = phRanges).checkAudioUrlReachable("https://kw-bj.kuwo.cn/ph.mp3", 229_500L, 320_000))
        assertEquals(listOf("bytes=0-1"), phRanges)

        // Negative 7: Oversized ID3v2 (> 256KB), non-206 slice, and mismatched Content-Range totalBytes
        val hugeId3 = buildSyntheticMp3(id3BodySize = 300_000, tag = "Info", frames = 8004L, tagBytes = 3_045_762L)
        assertFalse(makeMockEngine(hugeId3, 3_345_983L).checkAudioUrlReachable("https://kw-er.kuwo.cn/f.mp3", 229_500L, 320_000))
        assertFalse(makeMockEngine(kuwoBytes, 3_345_983L, sliceCode = 200).checkAudioUrlReachable("https://kw-er.kuwo.cn/g.mp3", 229_500L, 320_000))
        assertFalse(makeMockEngine(kuwoBytes, 3_345_983L, sliceTotalOverride = 9_999_999L).checkAudioUrlReachable("https://kw-er.kuwo.cn/h.mp3", 229_500L, 320_000))

        // Negative 8: Fake Content-Range end (slice and initial probe)
        assertFalse(makeMockEngine(kuwoBytes, 3_345_983L, sliceEndOverride = 511).checkAudioUrlReachable("https://kw-er.kuwo.cn/fe1.mp3", 229_500L, 320_000))
        assertFalse(makeMockEngine(kuwoBytes, 3_345_983L, initialEndOverride = 0).checkAudioUrlReachable("https://kw-er.kuwo.cn/fe2.mp3", 229_500L, 320_000))

        // Negative 9: Valid 206 headers with truncated body / early EOF (slice and initial probe)
        assertFalse(makeMockEngine(kuwoBytes, 3_345_983L, sliceBodyTruncateTo = 600).checkAudioUrlReachable("https://kw-er.kuwo.cn/eof1.mp3", 229_500L, 320_000))
        assertFalse(makeMockEngine(kuwoBytes, 3_345_983L, initialBodyOverride = ByteArray(1)).checkAudioUrlReachable("https://kw-er.kuwo.cn/eof2.mp3", 229_500L, 320_000))

        // Negative 10: Mismatched Content-Length (slice and initial probe)
        assertFalse(makeMockEngine(kuwoBytes, 3_345_983L, sliceContentLengthOverride = "1024").checkAudioUrlReachable("https://kw-er.kuwo.cn/cl1.mp3", 229_500L, 320_000))
        assertFalse(makeMockEngine(kuwoBytes, 3_345_983L, initialContentLengthOverride = "1").checkAudioUrlReachable("https://kw-er.kuwo.cn/cl2.mp3", 229_500L, 320_000))

        // Negative 11: Non-audio or non-MP3 slice Content-Type
        assertFalse(makeMockEngine(kuwoBytes, 3_345_983L, sliceContentType = "text/html").checkAudioUrlReachable("https://kw-er.kuwo.cn/ct1.mp3", 229_500L, 320_000))
        assertFalse(makeMockEngine(kuwoBytes, 3_345_983L, sliceContentType = "application/json").checkAudioUrlReachable("https://kw-er.kuwo.cn/ct2.mp3", 229_500L, 320_000))
        assertFalse(makeMockEngine(kuwoBytes, 3_345_983L, sliceContentType = "audio/flac").checkAudioUrlReachable("https://kw-er.kuwo.cn/ct3.mp3", 229_500L, 320_000))

        // Negative 12: Overflow and extreme boundary guards
        val maxFrames = buildSyntheticMp3(id3BodySize = 83, tag = "Info", frames = 0xFFFF_FFFFL, tagBytes = 3_345_762L)
        assertFalse(posEngine.mp3XingHeaderMatchesDuration(maxFrames, 0L, 3_345_983L, 229_500L, 93))
        assertFalse(posEngine.mp3XingHeaderMatchesDuration(kuwoBytes, 0L, 3_345_983L, Long.MAX_VALUE, 93))
        assertFalse(posEngine.mp3XingHeaderMatchesDuration(kuwoBytes, 0L, Long.MAX_VALUE, 229_500L, 93))
        assertFalse(posEngine.mp3XingHeaderMatchesDuration(kuwoBytes, -1L, 3_345_983L, 229_500L, 93))
    }

    @Test
    fun `rankCandidates tiers duration diffs at 3s and 10s prefers smaller diff within tier orders unknown safely and preserves index stability`() {
        val targetTitle = "学不会"
        val targetArtist = "林俊杰"
        val exp = 229_500L

        val d500 = MusicUnblockEngine.TrackCandidate(targetTitle, targetArtist, exp - 500L)
        val d2500 = MusicUnblockEngine.TrackCandidate(targetTitle, targetArtist, exp + 2_500L)
        val d3000 = MusicUnblockEngine.TrackCandidate(targetTitle, targetArtist, exp - 3_000L)
        val d3001 = MusicUnblockEngine.TrackCandidate(targetTitle, targetArtist, exp - 3_001L)
        val d4000 = MusicUnblockEngine.TrackCandidate(targetTitle, targetArtist, exp + 4_000L)
        val d9000 = MusicUnblockEngine.TrackCandidate(targetTitle, targetArtist, exp - 9_000L)
        val d10000 = MusicUnblockEngine.TrackCandidate(targetTitle, targetArtist, exp - 10_000L)
        val d10001 = MusicUnblockEngine.TrackCandidate(targetTitle, targetArtist, exp - 10_001L)
        val d12000 = MusicUnblockEngine.TrackCandidate(targetTitle, targetArtist, exp - 12_000L)
        val d20416 = MusicUnblockEngine.TrackCandidate(targetTitle, targetArtist, 209_084L) // real R17 kuwo diff (~8.9%)
        val d25000 = MusicUnblockEngine.TrackCandidate(targetTitle, targetArtist, exp - 25_000L)
        val unknown = MusicUnblockEngine.TrackCandidate(targetTitle, targetArtist, 0L)
        val ratio25 = MusicUnblockEngine.TrackCandidate(targetTitle, targetArtist, exp - 58_000L) // ~25.3% diff

        // Exact 3s and 10s boundaries
        val s3000 = MusicUnblockEngine.scoreCandidateMatch(targetTitle, targetArtist, exp, d3000.title, d3000.artists, d3000.durationMs)
        val s3001 = MusicUnblockEngine.scoreCandidateMatch(targetTitle, targetArtist, exp, d3001.title, d3001.artists, d3001.durationMs)
        val s10000 = MusicUnblockEngine.scoreCandidateMatch(targetTitle, targetArtist, exp, d10000.title, d10000.artists, d10000.durationMs)
        val s10001 = MusicUnblockEngine.scoreCandidateMatch(targetTitle, targetArtist, exp, d10001.title, d10001.artists, d10001.durationMs)
        val sUnknown = MusicUnblockEngine.scoreCandidateMatch(targetTitle, targetArtist, exp, unknown.title, unknown.artists, unknown.durationMs)
        val sRatio25 = MusicUnblockEngine.scoreCandidateMatch(targetTitle, targetArtist, exp, ratio25.title, ratio25.artists, ratio25.durationMs)

        assertEquals(135, s3000)
        assertEquals(128, s3001)
        assertEquals(128, s10000)
        assertEquals(118, s10001)
        assertEquals(110, sUnknown) // never treated as a perfect 135 match
        assertEquals(95, sRatio25)

        val ranked = MusicUnblockEngine.rankCandidates(
            items = listOf(ratio25, unknown, d25000, d20416, d12000, d10001, d10000, d9000, d4000, d3001, d3000, d2500, d500),
            targetTitle = targetTitle,
            targetArtists = targetArtist,
            expectedDurationMs = exp
        ) { it }
        assertEquals(
            listOf(d500, d2500, d3000, d3001, d4000, d9000, d10000, d10001, d12000, d20416, d25000, unknown, ratio25),
            ranked.map { it.item }
        )

        // Equal-score and equal-diff ties preserve original upstream index order
        val tieA = MusicUnblockEngine.TrackCandidate(targetTitle, targetArtist, exp - 2_000L)
        val tieB = MusicUnblockEngine.TrackCandidate(targetTitle, targetArtist, exp + 2_000L)
        val tiedRanked = MusicUnblockEngine.rankCandidates(listOf(tieA, tieB), targetTitle, targetArtist, exp) { it }
        assertEquals(listOf(0, 1), tiedRanked.map { it.index })
        val tiedUnknown = MusicUnblockEngine.rankCandidates(
            listOf(MusicUnblockEngine.TrackCandidate(targetTitle, targetArtist, 0L), MusicUnblockEngine.TrackCandidate(targetTitle, targetArtist, 0L)),
            targetTitle, targetArtist, exp
        ) { it }
        assertEquals(listOf(0, 1), tiedUnknown.map { it.index })

        // Single credible fallback (>10s within 20%, or unknown duration) remains usable
        val soloFallback = MusicUnblockEngine.rankCandidates(listOf(d20416), targetTitle, targetArtist, exp) { it }
        assertEquals(listOf(d20416), soloFallback.map { it.item })
        val soloUnknown = MusicUnblockEngine.rankCandidates(listOf(unknown), targetTitle, targetArtist, exp) { it }
        assertEquals(listOf(unknown), soloUnknown.map { it.item })
    }

    @Test
    fun `duration cannot override wrong artist trials or version mismatches and explicit live or accompaniment queries are protected`() {
        val exp = 229_500L
        val target = "推开世界的门"
        val artist = "杨乃文"

        val wrongArtistExact = MusicUnblockEngine.TrackCandidate(target, "陌生歌手", exp)
        val trial30s = MusicUnblockEngine.TrackCandidate(target, artist, 30_000L)
        val accompExact = MusicUnblockEngine.TrackCandidate("$target (伴奏)", artist, exp)
        val coverExact = MusicUnblockEngine.TrackCandidate("$target (翻唱)", artist, exp)
        val djExact = MusicUnblockEngine.TrackCandidate("$target (DJ)", artist, exp)
        val remixExact = MusicUnblockEngine.TrackCandidate("$target - Remix", artist, exp)
        val liveExact = MusicUnblockEngine.TrackCandidate("$target (Live)", artist, exp)
        val studioDiff20s = MusicUnblockEngine.TrackCandidate(target, artist, exp - 20_000L)
        val studioUnknown = MusicUnblockEngine.TrackCandidate(target, artist, 0L)

        for (bad in listOf(wrongArtistExact, trial30s, accompExact, coverExact, djExact, remixExact)) {
            assertTrue(
                "Expected ${bad.title}/${bad.artists}/${bad.durationMs} to be rejected",
                MusicUnblockEngine.scoreCandidateMatch(target, artist, exp, bad.title, bad.artists, bad.durationMs) <
                    MusicUnblockEngine.MIN_CANDIDATE_PASS_SCORE
            )
        }

        // Studio with 20s diff or unknown duration must still outrank Live with 0ms diff
        assertEquals(
            listOf(studioDiff20s, studioUnknown, liveExact),
            MusicUnblockEngine.rankCandidates(listOf(liveExact, studioUnknown, studioDiff20s), target, artist, exp) { it }.map { it.item }
        )

        // Explicit Live search ranks Live / 现场 above studio (preserving input order on tied score/diff) while keeping studio usable as solo fallback
        val liveQuery = "$target (Live)"
        val liveVersion = MusicUnblockEngine.TrackCandidate("$target (Live版)", artist, exp)
        val xianchang = MusicUnblockEngine.TrackCandidate("$target (现场)", artist, exp)
        val studioPlain = MusicUnblockEngine.TrackCandidate(target, artist, exp)
        val liveRanked = MusicUnblockEngine.rankCandidates(listOf(studioPlain, xianchang, liveVersion), liveQuery, artist, exp) { it }
        assertEquals(listOf(xianchang, liveVersion, studioPlain), liveRanked.map { it.item })
        assertTrue(liveRanked[0].score > liveRanked[2].score && liveRanked[1].score > liveRanked[2].score)
        assertEquals(listOf(studioPlain), MusicUnblockEngine.rankCandidates(listOf(studioPlain), liveQuery, artist, exp) { it }.map { it.item })

        // Explicit 伴奏 search ranks 伴奏 above studio
        val accompQuery = "$target (伴奏)"
        val accompRanked = MusicUnblockEngine.rankCandidates(listOf(studioPlain, accompExact), accompQuery, artist, exp) { it }
        assertEquals(listOf(accompExact, studioPlain), accompRanked.map { it.item })
        assertTrue(accompRanked[0].score > accompRanked[1].score)
    }

    @Test
    fun `matches opencc aliases feat artists punctuation and edition suffixes while rejecting shared ost brackets`() {
        val exp = 229_500L

        // OpenCC Trad/Simp title and artist
        assertEquals(
            135,
            MusicUnblockEngine.scoreCandidateMatch("学不会", "林俊杰", exp, "學不會", "林俊傑", exp)
        )

        // Title bracket alias positive match
        val aliasScore = MusicUnblockEngine.scoreCandidateMatch(
            "告白气球 (Love Confession)", "周杰伦", 215_000L, "Love Confession", "周杰伦", 215_000L
        )
        assertTrue("Expected bracket alias score >= 115, got $aliasScore", aliasScore >= 115)

        // Shared OST bracket must NOT cause unrelated songs to match
        assertEquals(
            MusicUnblockEngine.REJECT_CANDIDATE_SCORE,
            MusicUnblockEngine.scoreCandidateMatch(
                "我的少女时代 (电影《我的少女时代》主题曲)", "某歌手", 200_000L,
                "小幸运 (电影《我的少女时代》主题曲)", "某歌手", 200_000L
            )
        )

        // Unbracketed feat. / ft. and dash edition/album suffixes
        val featTitle = MusicUnblockEngine.scoreCandidateMatch(
            "See You Again feat. Charlie Puth", "Wiz Khalifa / Charlie Puth", 229_000L,
            "See You Again", "Wiz Khalifa feat. Charlie Puth", 229_000L
        )
        assertTrue("Expected feat title & artist match >= 120, got $featTitle", featTitle >= 120)

        val santaSingle = MusicUnblockEngine.scoreCandidateMatch(
            "Santa Tell Me", "Ariana Grande", 204_093L,
            "Santa Tell Me - Single", "Ariana Grande", 204_093L
        )
        val santaRemaster = MusicUnblockEngine.scoreCandidateMatch(
            "Santa Tell Me", "Ariana Grande", 204_093L,
            "Santa Tell Me - 2020 Remastered", "Ariana Grande", 204_093L
        )
        val albumSuffix = MusicUnblockEngine.scoreCandidateMatch(
            "晴天", "周杰伦", 269_000L,
            "晴天 - 专辑《叶惠美》", "周杰伦", 269_000L
        )
        assertEquals(125, santaSingle)
        assertEquals(125, santaRemaster)
        assertEquals(125, albumSuffix)

        // Artist punctuation × and bracket aliases
        assertEquals(
            135,
            MusicUnblockEngine.scoreCandidateMatch("千里之外", "周杰伦 / 费玉清", 256_000L, "千里之外", "周杰伦×费玉清", 256_000L)
        )
        assertEquals(
            135,
            MusicUnblockEngine.scoreCandidateMatch("给我一个理由忘记", "黄丽玲(A-Lin)", 285_000L, "给我一个理由忘记", "A-Lin", 285_000L)
        )
        assertEquals(
            135,
            MusicUnblockEngine.scoreCandidateMatch("七里香", "周杰伦(Jay Chou)", 299_000L, "七里香", "Jay Chou", 299_000L)
        )
        // Artist alias alone should still fail when unrelated artist is given
        assertEquals(
            MusicUnblockEngine.REJECT_CANDIDATE_SCORE,
            MusicUnblockEngine.scoreCandidateMatch("七里香", "周杰伦", 299_000L, "七里香", "Jay Chou", 299_000L)
        )
    }

    @Test
    fun `rejects shared bracket-only aliases stranger singers and generic word artist collisions`() {
        val exp = 229_500L

        // Shared album/series bracket must NOT match unrelated main titles even with same artist & duration
        assertEquals(
            MusicUnblockEngine.REJECT_CANDIDATE_SCORE,
            MusicUnblockEngine.scoreCandidateMatch(
                "星辰（蓝色日记）", "某歌手", exp,
                "远方（蓝色日记）", "某歌手", exp
            )
        )
        assertTrue(
            MusicUnblockEngine.rankCandidates(
                listOf(MusicUnblockEngine.TrackCandidate("远方（蓝色日记）", "某歌手", exp)),
                "星辰（蓝色日记）", "某歌手", exp
            ) { it }.isEmpty()
        )

        // Stranger singer with exact title + exact duration must hard-reject (never score 30 near threshold)
        assertEquals(
            MusicUnblockEngine.REJECT_CANDIDATE_SCORE,
            MusicUnblockEngine.scoreCandidateMatch("学不会", "林俊杰", exp, "学不会", "陌生歌手", exp)
        )
        // Stranger singer with valid title alias + 0ms duration must also hard-reject
        assertEquals(
            MusicUnblockEngine.REJECT_CANDIDATE_SCORE,
            MusicUnblockEngine.scoreCandidateMatch("告白气球 (Love Confession)", "周杰伦", 215_000L, "Love Confession", "翻唱乙", 215_000L)
        )

        // Generic words and accidental ASCII/CJK substrings must NOT match artists
        val artistCollisions = listOf(
            Triple("Starboy", "The Weeknd", "The Beatles"),
            Triple("Turn Down", "DJ Snake", "DJ Khaled"),
            Triple("Song", "JJ Lin", "Celine Dion"),
            Triple("Song", "Art", "Martin Garrix"),
            Triple("晴天", "周杰伦", "周杰")
        )
        for ((title, targetArtist, candArtist) in artistCollisions) {
            assertEquals(
                "Expected artist collision $targetArtist vs $candArtist to reject",
                MusicUnblockEngine.REJECT_CANDIDATE_SCORE,
                MusicUnblockEngine.scoreCandidateMatch(title, targetArtist, exp, title, candArtist, exp)
            )
        }

        // Valid glued CJK+ASCII artist, exact generic-stopword band, and alias still pass
        assertTrue(
            MusicUnblockEngine.scoreCandidateMatch("泡沫", "G.E.M.邓紫棋", 258_000L, "泡沫", "邓紫棋", 258_000L) >= 120
        )
        assertTrue(
            MusicUnblockEngine.scoreCandidateMatch("泡沫", "G.E.M.邓紫棋", 258_000L, "泡沫", "G.E.M. 邓紫棋", 258_000L) >= 120
        )
        assertEquals(
            135,
            MusicUnblockEngine.scoreCandidateMatch("Starboy", "The Weeknd", 230_000L, "Starboy", "The Weeknd", 230_000L)
        )
    }
}
