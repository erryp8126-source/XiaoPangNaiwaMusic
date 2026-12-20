package com.xiaopang.naiwamusic.server

import com.sun.net.httpserver.HttpServer
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.InterruptedIOException
import java.net.InetSocketAddress
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class CrossPlatformTrackIdMappingTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private lateinit var server: HttpServer
    private lateinit var baseUrl: String
    private lateinit var mappingFile: File

    private val probeHits = CopyOnWriteArrayList<String>()
    private val localClient = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .build()

    @Before
    fun setUp() {
        probeHits.clear()
        mappingFile = File(tempFolder.root, "cross_platform_track_ids.json")
        server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)

        val validPaths = listOf(
            "/kuwo-v1.mp3",
            "/kuwo-v2.mp3",
            "/kuwo-v3.mp3",
            "/kuwo-alt.mp3",
            "/kuwo-fallback.mp3",
            "/migu-v1.mp3",
            "/migu-v2.mp3",
            "/migu-fallback.mp3"
        )
        for (path in validPaths) {
            server.createContext(path) { ex ->
                probeHits.add(path)
                val payload = byteArrayOf(0x49, 0x44)
                ex.responseHeaders.add("Content-Type", "audio/mpeg")
                ex.responseHeaders.add("Content-Range", "bytes 0-1/13631488")
                ex.sendResponseHeaders(206, payload.size.toLong())
                ex.responseBody.write(payload)
                ex.close()
            }
        }

        server.createContext("/trial-450kb.mp3") { ex ->
            probeHits.add("/trial-450kb.mp3")
            val payload = byteArrayOf(0x49, 0x44)
            ex.responseHeaders.add("Content-Type", "audio/mpeg")
            ex.responseHeaders.add("Content-Range", "bytes 0-1/460800")
            ex.sendResponseHeaders(206, payload.size.toLong())
            ex.responseBody.write(payload)
            ex.close()
        }

        server.createContext("/missing-404.mp3") { ex ->
            probeHits.add("/missing-404.mp3")
            ex.sendResponseHeaders(404, -1)
            ex.close()
        }

        server.createContext("/html-error.mp3") { ex ->
            probeHits.add("/html-error.mp3")
            val payload = "<html>blocked</html>".toByteArray(Charsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "text/html; charset=utf-8")
            ex.sendResponseHeaders(200, payload.size.toLong())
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

    private fun kuwoSearchJson(rid: String, title: String = "夜曲", artist: String = "周杰伦", durationSec: Int = 226): String =
        """{"abslist":[{"MUSICRID":"MUSIC_$rid","SONGNAME":"$title","ARTIST":"$artist","DURATION":"$durationSec"}]}"""

    private fun miguSearchJson(
        copyrightId: String,
        contentId: String,
        title: String = "晴天",
        artist: String = "周杰伦",
        durationSec: Int = 269
    ): String =
        """{"songResultData":{"result":[{"name":"$title","copyrightId":"$copyrightId","contentId":"$contentId","singers":[{"name":"$artist"}],"duration":"$durationSec"}]}}"""

    private fun miguResourceInfoJson(audioUrl: String): String =
        """{"resource":[{"newRateFormats":[{"androidUrl":"$audioUrl"}]}]}"""

    private fun newEngine(
        clock: () -> Long,
        store: CrossPlatformTrackIdStore,
        events: MutableList<IdMappingEvent>? = null,
        httpHandler: (String, Map<String, String>) -> String?
    ): MusicUnblockEngine = MusicUnblockEngine(
        clockMs = clock,
        customProbeExecutor = { req -> localClient.newCall(req).execute() }
    ).apply {
        configureCrossPlatformTesting(
            store = store,
            httpTextExecutor = httpHandler,
            observer = events?.let { list -> { ev -> list.add(ev) } }
        )
    }

    @Test
    fun `kuwo keyword search learns only after real playback and new instance reuses rid without searching`() {
        val now = AtomicLong(1_700_000_000_000L)
        val searchCalls = AtomicInteger(0)
        val idCalls = AtomicInteger(0)
        val events1 = CopyOnWriteArrayList<IdMappingEvent>()
        val store1 = CrossPlatformTrackIdStore(mappingFile, clockMs = now::get)
        val url1 = "$baseUrl/kuwo-v1.mp3"
        val url2 = "$baseUrl/kuwo-v2.mp3"

        val engine1 = newEngine(now::get, store1, events1) { url, _ ->
            when {
                url.startsWith("http://search.kuwo.cn/") -> {
                    searchCalls.incrementAndGet()
                    kuwoSearchJson("12345678")
                }
                url.contains("convert_url3") && url.contains("rid=12345678") -> {
                    idCalls.incrementAndGet()
                    """{"url":"$url1"}"""
                }
                else -> null
            }
        }

        val first = engine1.unblock(
            songId = "186016",
            songName = "夜曲",
            artists = "周杰伦",
            enabledSources = listOf("kuwo"),
            expectedDurationMs = 226_000L,
            originalSource = "netease"
        )
        assertNotNull(first)
        assertEquals(url1, first!!.url)
        assertEquals("kuwo", first.platform)
        assertEquals(1, searchCalls.get())
        assertEquals(1, idCalls.get())
        // Unconfirmed playback must NOT persist mapping to disk.
        assertEquals(0, store1.persistedCount())
        assertFalse(mappingFile.exists())
        assertEquals(1, store1.pendingCount())
        assertTrue(events1.any { it.platform == "kuwo" && it.hitType == IdMappingHitType.KEYWORD_SEARCH })

        // Confirm real playback progression.
        assertTrue(
            engine1.confirmPlaybackForUrl(
                originalSource = "netease",
                songId = "186016",
                songName = "夜曲",
                artists = "周杰伦",
                expectedDurationMs = 226_000L,
                actualDurationMs = 226_500L,
                playUrl = url1
            )
        )
        assertEquals(1, store1.persistedCount())
        assertEquals(0, store1.pendingCount())
        assertTrue(mappingFile.exists())

        // Verify zero plaintext URL, title, or artist is persisted.
        val persistedText = mappingFile.readText(Charsets.UTF_8)
        assertFalse(persistedText.contains(url1))
        assertFalse(persistedText.contains("http"))
        assertFalse(persistedText.contains("夜曲"))
        assertFalse(persistedText.contains("周杰伦"))
        assertTrue(persistedText.contains("12345678"))

        // Simulate cold start with brand-new store and engine instance returning fresh URL.
        val searchCalls2 = AtomicInteger(0)
        val idCalls2 = AtomicInteger(0)
        val events2 = CopyOnWriteArrayList<IdMappingEvent>()
        val store2 = CrossPlatformTrackIdStore(mappingFile, clockMs = now::get)
        val engine2 = newEngine(now::get, store2, events2) { url, _ ->
            when {
                url.startsWith("http://search.kuwo.cn/") -> {
                    searchCalls2.incrementAndGet()
                    kuwoSearchJson("99999999")
                }
                url.contains("convert_url3") && url.contains("rid=12345678") -> {
                    idCalls2.incrementAndGet()
                    """{"url":"$url2"}"""
                }
                else -> null
            }
        }

        val second = engine2.unblock(
            songId = "186016",
            songName = "夜曲",
            artists = "周杰伦",
            enabledSources = listOf("kuwo"),
            expectedDurationMs = 226_000L,
            originalSource = "netease"
        )
        assertNotNull(second)
        assertEquals(url2, second!!.url)
        assertNotEquals(url1, second.url)
        assertEquals(0, searchCalls2.get())
        assertEquals(1, idCalls2.get())
        assertTrue(probeHits.contains("/kuwo-v2.mp3"))
        assertTrue(events2.any { it.platform == "kuwo" && it.hitType == IdMappingHitType.ID_MAP_HIT })
    }

    @Test
    fun `migu keyword search learns and new instance reuses copyrightId and contentId plus listenSong fallback`() {
        val now = AtomicLong(1_700_000_000_000L)
        val searchCalls = AtomicInteger(0)
        val store1 = CrossPlatformTrackIdStore(mappingFile, clockMs = now::get)
        val url1 = "$baseUrl/migu-v1.mp3"
        val url2 = "$baseUrl/migu-v2.mp3"

        val engine1 = newEngine(now::get, store1) { url, _ ->
            when {
                url.contains("search_all.do") -> {
                    searchCalls.incrementAndGet()
                    miguSearchJson("CP_001_ABC", "CNT_002_XYZ")
                }
                url.contains("resourceinfo.do") && url.contains("copyrightId=CP_001_ABC") ->
                    miguResourceInfoJson(url1)
                else -> null
            }
        }

        val first = engine1.unblock(
            songId = "186017",
            songName = "晴天",
            artists = "周杰伦",
            enabledSources = listOf("migu"),
            expectedDurationMs = 269_000L,
            originalSource = "netease"
        )
        assertEquals(url1, first?.url)
        assertEquals(1, searchCalls.get())
        assertTrue(
            engine1.confirmPlaybackForUrl("netease", "186017", "晴天", "周杰伦", 269_000L, 268_000L, url1)
        )

        val searchCalls2 = AtomicInteger(0)
        val resourceCalls2 = AtomicInteger(0)
        val events2 = CopyOnWriteArrayList<IdMappingEvent>()
        val store2 = CrossPlatformTrackIdStore(mappingFile, clockMs = now::get)
        val engine2 = newEngine(now::get, store2, events2) { url, _ ->
            when {
                url.contains("search_all.do") -> {
                    searchCalls2.incrementAndGet()
                    null
                }
                url.contains("resourceinfo.do") && url.contains("copyrightId=CP_001_ABC") -> {
                    resourceCalls2.incrementAndGet()
                    miguResourceInfoJson(url2)
                }
                else -> null
            }
        }

        val second = engine2.unblock(
            songId = "186017",
            songName = "晴天",
            artists = "周杰伦",
            enabledSources = listOf("migu"),
            expectedDurationMs = 269_000L,
            originalSource = "netease"
        )
        assertEquals(url2, second?.url)
        assertEquals(0, searchCalls2.get())
        assertEquals(1, resourceCalls2.get())
        assertTrue(events2.any { it.platform == "migu" && it.hitType == IdMappingHitType.ID_MAP_HIT })

        // Verify resolveMiguById falls back to the fixed listenSong.do endpoint with encoded IDs.
        val capturedProbeUrls = CopyOnWriteArrayList<String>()
        val directEngine = MusicUnblockEngine(
            clockMs = now::get,
            customProbeExecutor = { req ->
                capturedProbeUrls.add(req.url.toString())
                localClient.newCall(
                    req.newBuilder().url("$baseUrl/migu-fallback.mp3").build()
                ).execute()
            }
        ).apply {
            configureCrossPlatformTesting(
                store = store2,
                httpTextExecutor = { _, _ -> """{"resource":[]}""" }
            )
        }
        val directFallback = directEngine.resolveMiguById(
            MiguTrackId(copyrightId = "CP_001_ABC", contentId = "CNT_002_XYZ"),
            expectedDurationMs = 269_000L
        )
        assertNotNull(directFallback)
        assertTrue(directFallback!!.url.startsWith("https://app.pd.nf.migu.cn/MIGUM3.0/v1.0/content/sub/listenSong.do"))
        assertTrue(directFallback.url.contains("copyrightId=CP_001_ABC"))
        assertTrue(directFallback.url.contains("contentId=CNT_002_XYZ"))
        assertEquals(1, capturedProbeUrls.size)
    }

    @Test
    fun `invalid stale or trial remembered ids are evicted and fall back to keyword search`() {
        val now = AtomicLong(1_700_000_000_000L)
        val store = CrossPlatformTrackIdStore(mappingFile, clockMs = now::get)
        val events = CopyOnWriteArrayList<IdMappingEvent>()
        val searchCalls = AtomicInteger(0)
        val seedUrl = "$baseUrl/kuwo-v1.mp3"
        val fallbackUrl = "$baseUrl/kuwo-fallback.mp3"

        // Seed stale Kuwo mapping (11111).
        val seeder = newEngine(now::get, store) { url, _ ->
            when {
                url.startsWith("http://search.kuwo.cn/") -> kuwoSearchJson("11111")
                url.contains("rid=11111") -> """{"url":"$seedUrl"}"""
                else -> null
            }
        }
        assertEquals(seedUrl, seeder.unblock("100", "夜曲", "周杰伦", listOf("kuwo"), 226_000L, originalSource = "netease")?.url)
        assertTrue(seeder.confirmPlaybackForUrl("netease", "100", "夜曲", "周杰伦", 226_000L, 226_000L, seedUrl))

        // Next lookup: 11111 returns 450KB trial on convert_url3 and 404 on alt playUrl -> must evict & fall back to search (22222).
        val engine = newEngine(now::get, store, events) { url, _ ->
            when {
                url.contains("convert_url3") && url.contains("rid=11111") -> """{"url":"$baseUrl/trial-450kb.mp3"}"""
                url.contains("playUrl") && url.contains("mid=11111") -> """{"data":{"url":"$baseUrl/missing-404.mp3"}}"""
                url.startsWith("http://search.kuwo.cn/") -> {
                    searchCalls.incrementAndGet()
                    kuwoSearchJson("22222")
                }
                url.contains("convert_url3") && url.contains("rid=22222") -> """{"url":"$fallbackUrl"}"""
                else -> null
            }
        }
        val res = engine.unblock("100", "夜曲", "周杰伦", listOf("kuwo"), 226_000L, originalSource = "netease")
        assertEquals(fallbackUrl, res?.url)
        assertEquals(1, searchCalls.get())
        assertTrue(events.any { it.platform == "kuwo" && it.hitType == IdMappingHitType.EVICTED })
        assertTrue(events.any { it.platform == "kuwo" && it.hitType == IdMappingHitType.ID_MAP_FALLBACK })
        assertTrue(events.any { it.platform == "kuwo" && it.hitType == IdMappingHitType.KEYWORD_SEARCH })
        // Stale mapping was removed until the new candidate is confirmed.
        assertEquals(0, store.persistedCount())
        assertEquals(1, store.pendingCount())
    }

    @Test
    fun `rejectedUrl is never repeat probed and discards pending candidate`() {
        val now = AtomicLong(1_700_000_000_000L)
        val store = CrossPlatformTrackIdStore(mappingFile, clockMs = now::get)
        val badUrl = "$baseUrl/kuwo-v1.mp3"
        val goodUrl = "$baseUrl/kuwo-v2.mp3"
        val searchCalls = AtomicInteger(0)

        val engine = newEngine(now::get, store) { url, _ ->
            when {
                url.startsWith("http://search.kuwo.cn/") -> {
                    searchCalls.incrementAndGet()
                    if (searchCalls.get() == 1) kuwoSearchJson("111") else kuwoSearchJson("222")
                }
                url.contains("rid=111") -> """{"url":"$badUrl"}"""
                url.contains("rid=222") -> """{"url":"$goodUrl"}"""
                else -> null
            }
        }

        // First search produces badUrl as pending candidate.
        assertEquals(badUrl, engine.unblock("101", "夜曲", "周杰伦", listOf("kuwo"), 226_000L, originalSource = "netease")?.url)
        assertEquals(1, store.pendingCount())

        // Reject badUrl -> pending candidate must be discarded and NOT learnable.
        probeHits.clear()
        val retry = engine.unblock(
            songId = "101",
            songName = "夜曲",
            artists = "周杰伦",
            enabledSources = listOf("kuwo"),
            expectedDurationMs = 226_000L,
            rejectedUrl = badUrl,
            originalSource = "netease"
        )
        assertEquals(goodUrl, retry?.url)
        assertFalse(probeHits.contains("/kuwo-v1.mp3"))
        assertFalse(engine.confirmPlaybackForUrl("netease", "101", "夜曲", "周杰伦", 226_000L, 226_000L, badUrl))

        // Confirm goodUrl (rid 222), then reject goodUrl on a future retry -> must not probe goodUrl again.
        assertTrue(engine.confirmPlaybackForUrl("netease", "101", "夜曲", "周杰伦", 226_000L, 226_000L, goodUrl))
        probeHits.clear()
        val altUrl = "$baseUrl/kuwo-alt.mp3"
        val engine2 = newEngine(now::get, store) { url, _ ->
            when {
                url.contains("convert_url3") && url.contains("rid=222") -> """{"url":"$goodUrl"}"""
                url.contains("playUrl") && url.contains("mid=222") -> """{"data":{"url":"$altUrl"}}"""
                else -> null
            }
        }
        val retried = engine2.unblock(
            songId = "101",
            songName = "夜曲",
            artists = "周杰伦",
            enabledSources = listOf("kuwo"),
            expectedDurationMs = 226_000L,
            rejectedUrl = goodUrl,
            originalSource = "netease"
        )
        assertEquals(altUrl, retried?.url)
        assertFalse(probeHits.contains("/kuwo-v2.mp3"))
        assertTrue(probeHits.contains("/kuwo-alt.mp3"))
    }

    @Test
    fun `version source disabled platform and cross platform type isolation are enforced`() {
        val now = AtomicLong(1_700_000_000_000L)
        val store = CrossPlatformTrackIdStore(mappingFile, clockMs = now::get)
        val kuwoUrl = "$baseUrl/kuwo-v1.mp3"
        val miguUrl = "$baseUrl/migu-v1.mp3"
        val kuwoSearchCalls = AtomicInteger(0)
        val kuwoIdCalls = AtomicInteger(0)

        val engine = newEngine(now::get, store) { url, _ ->
            when {
                url.startsWith("http://search.kuwo.cn/") -> {
                    val call = kuwoSearchCalls.incrementAndGet()
                    if (call == 1) kuwoSearchJson("55555") else """{"abslist":[]}"""
                }
                url.contains("rid=55555") -> {
                    kuwoIdCalls.incrementAndGet()
                    """{"url":"$kuwoUrl"}"""
                }
                url.contains("search_all.do") -> miguSearchJson("CP555", "CNT555", title = "夜曲", artist = "周杰伦", durationSec = 226)
                url.contains("resourceinfo.do") -> miguResourceInfoJson(miguUrl)
                else -> null
            }
        }

        // Learn netease + 夜曲 + 周杰伦 + 226s on Kuwo.
        assertEquals(kuwoUrl, engine.unblock("200", "夜曲", "周杰伦", listOf("kuwo"), 226_000L, originalSource = "netease")?.url)
        assertTrue(engine.confirmPlaybackForUrl("netease", "200", "夜曲", "周杰伦", 226_000L, 226_000L, kuwoUrl))

        val idBefore = kuwoIdCalls.get()
        // Version change (Live) must NOT reuse original mapping.
        engine.unblock("200", "夜曲 (Live)", "周杰伦", listOf("kuwo"), 226_000L, forceRefresh = true, originalSource = "netease")
        // Original source change (bilibili) with same songId must NOT reuse netease mapping.
        engine.unblock("200", "夜曲", "周杰伦", listOf("kuwo"), 226_000L, forceRefresh = true, originalSource = "bilibili")
        // Duration change (>2s bucket) must NOT reuse.
        engine.unblock("200", "夜曲", "周杰伦", listOf("kuwo"), 240_000L, forceRefresh = true, originalSource = "netease")
        assertEquals(4, kuwoSearchCalls.get())
        assertEquals(idBefore, kuwoIdCalls.get())

        // Disabled/manual selection (only migu enabled) must NEVER touch Kuwo or reuse Kuwo rid as Migu id.
        val miguRes = engine.unblock("200", "夜曲", "周杰伦", listOf("migu"), 226_000L, originalSource = "netease")
        assertEquals("migu", miguRes?.platform)
        assertEquals(idBefore, kuwoIdCalls.get())
        assertEquals(4, kuwoSearchCalls.get())
        val baseIdentity = TrackIdentity.from("netease", "200", "夜曲", "周杰伦", 226_000L)!!
        assertTrue(store.lookup(baseIdentity, TargetPlatform.KUWO) is KuwoTrackId)
        assertNull(store.lookup(baseIdentity, TargetPlatform.MIGU))
    }

    @Test
    fun `persisted and pending TTL expiration drop stale bindings`() {
        val now = AtomicLong(1_700_000_000_000L)
        val store = CrossPlatformTrackIdStore(
            storageFile = mappingFile,
            clockMs = now::get,
            ttlMs = 1_000L,
            pendingTtlMs = 500L
        )
        val url1 = "$baseUrl/kuwo-v1.mp3"
        val searchCalls = AtomicInteger(0)
        val engine = newEngine(now::get, store) { url, _ ->
            when {
                url.startsWith("http://search.kuwo.cn/") -> {
                    searchCalls.incrementAndGet()
                    kuwoSearchJson("777")
                }
                url.contains("rid=777") -> """{"url":"$url1"}"""
                else -> null
            }
        }

        // Pending TTL expiry.
        assertNotNull(engine.unblock("300", "夜曲", "周杰伦", listOf("kuwo"), 226_000L, forceRefresh = true, originalSource = "netease"))
        now.addAndGet(600L)
        assertFalse(engine.confirmPlaybackForUrl("netease", "300", "夜曲", "周杰伦", 226_000L, 226_000L, url1))
        assertEquals(0, store.persistedCount())

        // Learn within pending TTL, then expire persisted TTL.
        assertNotNull(engine.unblock("300", "夜曲", "周杰伦", listOf("kuwo"), 226_000L, forceRefresh = true, originalSource = "netease"))
        assertTrue(engine.confirmPlaybackForUrl("netease", "300", "夜曲", "周杰伦", 226_000L, 226_000L, url1))
        assertEquals(1, store.persistedCount())

        now.addAndGet(1_500L)
        val callsBefore = searchCalls.get()
        assertNotNull(engine.unblock("300", "夜曲", "周杰伦", listOf("kuwo"), 226_000L, forceRefresh = true, originalSource = "netease"))
        assertEquals(callsBefore + 1, searchCalls.get())
        assertEquals(0, store.persistedCount())
    }

    @Test
    fun `corrupt oversized and injected storage entries recover cleanly without crash`() {
        val now = 1_700_000_000_000L
        // 1. Malformed JSON
        mappingFile.writeText("{not-json", Charsets.UTF_8)
        val storeBadJson = CrossPlatformTrackIdStore(mappingFile, clockMs = { now })
        assertEquals(0, storeBadJson.persistedCount())

        // 2. Oversized file
        mappingFile.writeText("x".repeat(CrossPlatformTrackIdStore.MAX_STORAGE_FILE_BYTES.toInt() + 64), Charsets.UTF_8)
        val storeHuge = CrossPlatformTrackIdStore(mappingFile, clockMs = { now })
        assertEquals(0, storeHuge.persistedCount())

        // 3. Mixed valid and poisoned entries (query injection, URL, invalid key, expired)
        val validIdentity = TrackIdentity.from("netease", "400", "夜曲", "周杰伦", 226_000L)!!
        val future = now + 60_000L
        val past = now - 1_000L
        mappingFile.writeText(
            """
            {"v":1,"entries":[
              {"k":"${validIdentity.storageKey}","p":"kuwo","rid":"123456","u":$now,"e":$future},
              {"k":"${"a".repeat(32)}","p":"kuwo","rid":"123&evil=1","u":$now,"e":$future},
              {"k":"${"b".repeat(32)}","p":"migu","cid":"https://evil.test","cnt":"ok","u":$now,"e":$future},
              {"k":"${"c".repeat(32)}","p":"qq","rid":"123","u":$now,"e":$future},
              {"k":"${"d".repeat(32)}","p":"kuwo","rid":"789","u":$now,"e":$past}
            ]}
            """.trimIndent(),
            Charsets.UTF_8
        )
        val storeMixed = CrossPlatformTrackIdStore(mappingFile, clockMs = { now })
        assertEquals(1, storeMixed.persistedCount())
        assertEquals(KuwoTrackId("123456"), storeMixed.lookup(validIdentity, TargetPlatform.KUWO))

        // Direct validation rejects injection strings.
        assertNull(KuwoTrackId.parse("1234&format=flac"))
        assertNull(KuwoTrackId.parse("https://evil.test/1.mp3"))
        assertNull(MiguTrackId.parse("CP/../admin", "CNT1"))
        assertNull(MiguTrackId.parse("CP1", "CNT?x=1"))
    }

    @Test
    fun `cancellation timeout and cache clear generation guard protect store integrity`() {
        val now = AtomicLong(1_700_000_000_000L)
        val store = CrossPlatformTrackIdStore(mappingFile, clockMs = now::get)
        val url1 = "$baseUrl/kuwo-v1.mp3"
        val seedEngine = newEngine(now::get, store) { url, _ ->
            when {
                url.startsWith("http://search.kuwo.cn/") -> kuwoSearchJson("888")
                url.contains("rid=888") -> """{"url":"$url1"}"""
                else -> null
            }
        }
        assertNotNull(seedEngine.unblock("500", "夜曲", "周杰伦", listOf("kuwo"), 226_000L, originalSource = "netease"))
        assertTrue(seedEngine.confirmPlaybackForUrl("netease", "500", "夜曲", "周杰伦", 226_000L, 226_000L, url1))
        assertEquals(1, store.persistedCount())

        // Cancelled lookup must NOT evict the valid mapping.
        val cancelFlag = AtomicBoolean(false)
        val cancelEngine = newEngine(now::get, store) { url, _ ->
            if (url.contains("rid=888")) {
                cancelFlag.set(true)
                throw InterruptedException("track switched")
            }
            null
        }
        assertNull(
            cancelEngine.unblock(
                songId = "500",
                songName = "夜曲",
                artists = "周杰伦",
                enabledSources = listOf("kuwo"),
                expectedDurationMs = 226_000L,
                isCancelled = cancelFlag::get,
                forceRefresh = true,
                originalSource = "netease"
            )
        )
        assertEquals(1, store.persistedCount())

        // Transient timeout on remembered ID must NOT evict valid mapping.
        val timeoutSeen = AtomicBoolean(false)
        val timeoutEngine = newEngine(now::get, store) { url, _ ->
            if (url.contains("rid=888")) {
                throw InterruptedIOException("timeout")
            }
            null
        }
        assertNull(
            timeoutEngine.unblock(
                songId = "500",
                songName = "夜曲",
                artists = "周杰伦",
                enabledSources = listOf("kuwo"),
                expectedDurationMs = 226_000L,
                forceRefresh = true,
                timeoutSeen = timeoutSeen,
                originalSource = "netease"
            )
        )
        assertEquals(1, store.persistedCount())

        // Normal track switch (PlaybackConfirmationTracker.reset) does NOT clear persisted mapping.
        val tracker = PlaybackConfirmationTracker()
        tracker.reset()
        assertEquals(1, store.persistedCount())

        // Explicit clear wipes storage and rejects stale-generation confirm/write.
        val staleGen = seedEngine.crossPlatformClearGeneration()
        val url2 = "$baseUrl/kuwo-v2.mp3"
        val pendingEngine = newEngine(now::get, store) { url, _ ->
            when {
                url.startsWith("http://search.kuwo.cn/") -> kuwoSearchJson("889", title = "七里香", durationSec = 299)
                url.contains("rid=889") -> """{"url":"$url2"}"""
                else -> null
            }
        }
        assertNotNull(pendingEngine.unblock("501", "七里香", "周杰伦", listOf("kuwo"), 299_000L, originalSource = "netease"))
        pendingEngine.clearCrossPlatformTrackMappings()
        assertEquals(0, store.persistedCount())
        assertEquals(0, store.pendingCount())
        assertFalse(mappingFile.exists())
        assertFalse(
            pendingEngine.confirmPlaybackForUrl(
                "netease", "501", "七里香", "周杰伦", 299_000L, 299_000L, url2, expectedGeneration = staleGen
            )
        )
        assertEquals(0, store.persistedCount())
    }

    @Test
    fun `playback confirmation enforces duration trial podcast local url continuous advance and once semantics`() {
        val tracker = PlaybackConfirmationTracker()
        val remoteUrl = "https://cdn.example.com/song.mp3"

        // Reject local, loopback, and podcast streams.
        assertFalse(tracker.onProgress(1, "1", "file:///sdcard/a.mp3", true, 0L, 200_000L, 200_000L, false))
        assertFalse(tracker.onProgress(1, "1", "content://media/audio/1", true, 0L, 200_000L, 200_000L, false))
        assertFalse(tracker.onProgress(1, "1", "http://127.0.0.1:30488/local.mp3", true, 0L, 200_000L, 200_000L, false))
        assertFalse(tracker.onProgress(1, "1", remoteUrl, true, 0L, 200_000L, 200_000L, isPodcast = true))

        // Reject trial/truncated audio (30s vs 240s) and duration diff > 10s (+11s).
        tracker.reset()
        assertFalse(tracker.onProgress(2, "2", remoteUrl, true, 0L, 30_000L, 240_000L, false))
        assertFalse(tracker.onProgress(2, "2", remoteUrl, true, 1_000L, 30_000L, 240_000L, false))
        assertFalse(tracker.onProgress(2, "2", remoteUrl, true, 2_000L, 30_000L, 240_000L, false))
        tracker.reset()
        assertFalse(tracker.onProgress(3, "3", remoteUrl, true, 0L, 211_000L, 200_000L, false))
        assertFalse(tracker.onProgress(3, "3", remoteUrl, true, 1_000L, 211_000L, 200_000L, false))
        assertFalse(tracker.onProgress(3, "3", remoteUrl, true, 2_000L, 211_000L, 200_000L, false))

        // Seek jump resets confirmation window.
        tracker.reset()
        assertFalse(tracker.onProgress(4, "4", remoteUrl, true, 0L, 200_000L, 200_000L, false))
        assertFalse(tracker.onProgress(4, "4", remoteUrl, true, 10_000L, 200_000L, 200_000L, false))

        // Valid continuous forward progress confirms ONCE only.
        assertFalse(tracker.onProgress(4, "4", remoteUrl, true, 11_000L, 205_000L, 200_000L, false))
        assertTrue(tracker.onProgress(4, "4", remoteUrl, true, 12_000L, 205_000L, 200_000L, false))
        assertFalse(tracker.onProgress(4, "4", remoteUrl, true, 13_000L, 205_000L, 200_000L, false))
    }

    @Test
    fun `forceRefresh bypasses verified cache and fetches fresh url via remembered id`() {
        val now = AtomicLong(1_700_000_000_000L)
        val store = CrossPlatformTrackIdStore(mappingFile, clockMs = now::get)
        val urlCounter = AtomicInteger(0)
        val searchCalls = AtomicInteger(0)
        val engine = newEngine(now::get, store) { url, _ ->
            when {
                url.startsWith("http://search.kuwo.cn/") -> {
                    searchCalls.incrementAndGet()
                    kuwoSearchJson("90909")
                }
                url.contains("rid=90909") -> {
                    val idx = urlCounter.incrementAndGet()
                    """{"url":"$baseUrl/kuwo-v$idx.mp3"}"""
                }
                else -> null
            }
        }

        val first = engine.unblock("600", "夜曲", "周杰伦", listOf("kuwo"), 226_000L, originalSource = "netease")
        assertEquals("$baseUrl/kuwo-v1.mp3", first?.url)
        assertTrue(engine.confirmPlaybackForUrl("netease", "600", "夜曲", "周杰伦", 226_000L, 226_000L, first!!.url))

        // Regular call hits 4-min verified cache.
        val cached = engine.unblock("600", "夜曲", "周杰伦", listOf("kuwo"), 226_000L, originalSource = "netease")
        assertTrue(cached?.fromCache == true)
        assertEquals(1, urlCounter.get())

        // forceRefresh bypasses verified cache, reuses remembered rid, and fetches fresh URL without searching.
        val refreshed = engine.unblock(
            songId = "600",
            songName = "夜曲",
            artists = "周杰伦",
            enabledSources = listOf("kuwo"),
            expectedDurationMs = 226_000L,
            forceRefresh = true,
            originalSource = "netease"
        )
        assertEquals("$baseUrl/kuwo-v2.mp3", refreshed?.url)
        assertFalse(refreshed?.fromCache == true)
        assertEquals(1, searchCalls.get())
        assertEquals(2, urlCounter.get())
    }
}
