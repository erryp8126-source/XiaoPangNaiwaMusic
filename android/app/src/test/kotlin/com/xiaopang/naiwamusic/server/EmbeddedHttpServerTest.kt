package com.xiaopang.naiwamusic.server

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class EmbeddedHttpServerTest {
    @Test
    fun resolveHttpStatusPreserves5xxAndCustomCodesWithoutDowngradingTo200() {
        val status502 = EmbeddedHttpServer.resolveHttpStatus(502)
        assertEquals(502, status502.requestStatus)
        assertTrue(status502.description.contains("502"))

        val status504 = EmbeddedHttpServer.resolveHttpStatus(504)
        assertEquals(504, status504.requestStatus)
        assertTrue(status504.description.contains("504"))

        val status422 = EmbeddedHttpServer.resolveHttpStatus(422)
        assertEquals(422, status422.requestStatus)
        assertTrue(status422.description.contains("422"))

        val status429 = EmbeddedHttpServer.resolveHttpStatus(429)
        assertEquals(429, status429.requestStatus)

        assertEquals(200, EmbeddedHttpServer.resolveHttpStatus(200).requestStatus)
        assertEquals(404, EmbeddedHttpServer.resolveHttpStatus(404).requestStatus)
        assertEquals(500, EmbeddedHttpServer.resolveHttpStatus(-1).requestStatus)
        assertEquals(500, EmbeddedHttpServer.resolveHttpStatus(999).requestStatus)
    }

    @Test
    fun extractRawLocalPathPreservesPlusAndPercentWithoutDoubleDecoding() {
        val path = "/storage/emulated/0/Music/A+B %20 Remix.flac"
        val extracted = EmbeddedHttpServer.extractRawLocalPath(mapOf("path" to path))
        assertEquals(path, extracted)
    }

    @Test
    fun readUtf8BodyBytesPreservesChineseJsonWithoutAsciiCorruption() {
        val json = """{"keywords":"周杰伦","page":1,"limit":30}"""
        val bytes = json.toByteArray(Charsets.UTF_8)
        val decoded = EmbeddedHttpServer.readUtf8BodyBytes(java.io.ByteArrayInputStream(bytes), bytes.size)
        assertEquals(json, decoded)
    }

    @Test
    fun createPlatformAuthProxyWiresProductionMediaProbe() {
        val engine = MusicUnblockEngine()
        val proxy = EmbeddedHttpServer.createPlatformAuthProxy(engine)
        assertTrue(proxy.hasMediaProbeChecker())
    }

    @Test
    fun parseKuwoAutoExtendIsStrictOptIn() {
        assertTrue(EmbeddedHttpServer.parseKuwoAutoExtend(mapOf("kuwoAutoExtend" to "1")))
        assertTrue(EmbeddedHttpServer.parseKuwoAutoExtend(mapOf("kuwoAutoExtend" to "TRUE")))
        assertTrue(!EmbeddedHttpServer.parseKuwoAutoExtend(emptyMap()))
        assertTrue(!EmbeddedHttpServer.parseKuwoAutoExtend(mapOf("kuwoAutoExtend" to "0")))
        assertTrue(!EmbeddedHttpServer.parseKuwoAutoExtend(mapOf("kuwoAutoExtend" to "false")))
    }

    @Test
    fun parseAutoMultiSourceGdYieldIsStrictOptIn() {
        assertTrue(EmbeddedHttpServer.parseAutoMultiSourceGdYield(mapOf("gdAutoYield" to "1")))
        assertTrue(EmbeddedHttpServer.parseAutoMultiSourceGdYield(mapOf("gdAutoYield" to "TRUE")))
        assertTrue(!EmbeddedHttpServer.parseAutoMultiSourceGdYield(emptyMap()))
        assertTrue(!EmbeddedHttpServer.parseAutoMultiSourceGdYield(mapOf("gdAutoYield" to "0")))
        assertTrue(!EmbeddedHttpServer.parseAutoMultiSourceGdYield(mapOf("gdAutoYield" to "false")))
    }

    @Test
    fun parseAutoPrefetchHandoffIsStrictOptIn() {
        assertTrue(EmbeddedHttpServer.parseAutoPrefetchHandoff(mapOf("autoPrefetchReuse" to "1")))
        assertTrue(EmbeddedHttpServer.parseAutoPrefetchHandoff(mapOf("autoPrefetchReuse" to "TRUE")))
        assertTrue(!EmbeddedHttpServer.parseAutoPrefetchHandoff(emptyMap()))
        assertTrue(!EmbeddedHttpServer.parseAutoPrefetchHandoff(mapOf("autoPrefetchReuse" to "0")))
        assertTrue(!EmbeddedHttpServer.parseAutoPrefetchHandoff(mapOf("autoPrefetchReuse" to "false")))
        assertTrue(!EmbeddedHttpServer.parseAutoPrefetchHandoff(mapOf("gdAutoYield" to "1")))
    }

    @Test
    fun parseAndGateKugouAutoStdFallbackIsStrictOptIn() {
        assertTrue(EmbeddedHttpServer.parseKugouAutoStdFallback(mapOf("kugouAutoStdFallback" to "1")))
        assertTrue(EmbeddedHttpServer.parseKugouAutoStdFallback(mapOf("kugouAutoStdFallback" to "TRUE")))
        assertTrue(!EmbeddedHttpServer.parseKugouAutoStdFallback(emptyMap()))
        assertTrue(!EmbeddedHttpServer.parseKugouAutoStdFallback(mapOf("kugouAutoStdFallback" to "0")))
        assertTrue(!EmbeddedHttpServer.parseKugouAutoStdFallback(mapOf("kugouAutoStdFallback" to "false")))
        assertTrue(!EmbeddedHttpServer.parseKugouAutoStdFallback(mapOf("skipProbe" to "1")))

        val validParams = mapOf("kugouAutoStdFallback" to "1", "sources" to "kugou")
        assertTrue(
            EmbeddedHttpServer.isKugouAutoStdFallbackAllowed(
                params = validParams,
                sources = listOf("kugou"),
                songId = "108134",
                forceRefresh = false
            )
        )
        assertTrue(
            EmbeddedHttpServer.isKugouAutoStdFallbackAllowed(
                params = validParams + ("source" to "netease"),
                sources = listOf("kugou"),
                songId = "108134",
                forceRefresh = false
            )
        )

        // Denied when missing flag, skipProbe alone, forceRefresh, non-kugou/multi-source, external track, or non-numeric id
        assertTrue(
            !EmbeddedHttpServer.isKugouAutoStdFallbackAllowed(
                params = mapOf("skipProbe" to "1"),
                sources = listOf("kugou"),
                songId = "108134",
                forceRefresh = false
            )
        )
        assertTrue(
            !EmbeddedHttpServer.isKugouAutoStdFallbackAllowed(
                params = validParams,
                sources = listOf("kugou"),
                songId = "108134",
                forceRefresh = true
            )
        )
        assertTrue(
            !EmbeddedHttpServer.isKugouAutoStdFallbackAllowed(
                params = validParams,
                sources = listOf("kugou", "kuwo"),
                songId = "108134",
                forceRefresh = false
            )
        )
        assertTrue(
            !EmbeddedHttpServer.isKugouAutoStdFallbackAllowed(
                params = validParams,
                sources = listOf("kuwo"),
                songId = "108134",
                forceRefresh = false
            )
        )
        assertTrue(
            !EmbeddedHttpServer.isKugouAutoStdFallbackAllowed(
                params = validParams,
                sources = listOf("kugou"),
                songId = "ext_joox_abc",
                forceRefresh = false
            )
        )
        assertTrue(
            !EmbeddedHttpServer.isKugouAutoStdFallbackAllowed(
                params = validParams + ("externalSource" to "joox"),
                sources = listOf("kugou"),
                songId = "108134",
                forceRefresh = false
            )
        )
        assertTrue(
            !EmbeddedHttpServer.isKugouAutoStdFallbackAllowed(
                params = validParams + ("source" to "joox"),
                sources = listOf("kugou"),
                songId = "108134",
                forceRefresh = false
            )
        )
    }

    @Test
    fun parseExhaustedPrefetchCacheOnlyIsStrictOptIn() {
        assertTrue(EmbeddedHttpServer.parseExhaustedPrefetchCacheOnly(mapOf("exhaustedPrefetchCacheOnly" to "1")))
        assertTrue(EmbeddedHttpServer.parseExhaustedPrefetchCacheOnly(mapOf("exhaustedPrefetchCacheOnly" to "TRUE")))
        assertTrue(!EmbeddedHttpServer.parseExhaustedPrefetchCacheOnly(emptyMap()))
        assertTrue(!EmbeddedHttpServer.parseExhaustedPrefetchCacheOnly(mapOf("exhaustedPrefetchCacheOnly" to "0")))
        assertTrue(!EmbeddedHttpServer.parseExhaustedPrefetchCacheOnly(mapOf("exhaustedPrefetchCacheOnly" to "false")))
        assertTrue(!EmbeddedHttpServer.parseExhaustedPrefetchCacheOnly(mapOf("autoPrefetchReuse" to "1")))
    }

    @Test
    fun resolveExhaustedPrefetchCacheOnlyJsonHitsOnceAndNeverCallsUpstreamOnMissOrIneligible() {
        val calls = java.util.concurrent.atomic.AtomicInteger(0)
        val engine = MusicUnblockEngine(customSourceRunner = { src ->
            calls.incrementAndGet()
            if (src == "pyncmd") {
                MusicUnblockEngine.UnblockResult("https://cdn.example.org/py_http.mp3", 320_000, 8_000_000L, "pyncmd")
            } else {
                null
            }
        })
        val seeded = engine.unblock(
            songId = "108134",
            songName = "测试歌",
            artists = "甲 / 乙",
            enabledSources = listOf("pyncmd", "migu"),
            expectedDurationMs = 229_500L,
            skipProbe = false,
            originalSource = "netease",
            speculativePrefetchHandoffEpoch = engine.currentPrefetchHandoffEpoch()
        )
        assertTrue(seeded != null && seeded.verified)
        val callsAfterSeed = calls.get()

        val baseParams = mapOf(
            "id" to "108134",
            "name" to "测试歌",
            "artist" to "甲 乙",
            "dt" to "229500",
            "sources" to "pyncmd",
            "exhaustedPrefetchCacheOnly" to "1"
        )
        // Ineligible callers miss cleanly without touching runner or consuming entry
        for (bad in listOf(
            baseParams + ("refresh" to "1"),
            baseParams + ("sources" to "migu"),
            baseParams + ("sources" to "pyncmd,migu"),
            baseParams + ("externalSource" to "joox"),
            baseParams - "dt",
            baseParams - "artist"
        )) {
            val json = EmbeddedHttpServer.resolveExhaustedPrefetchCacheOnlyJson(engine, bad)
            assertTrue(json, json.contains("\"code\":404"))
            assertTrue(json, json.contains("\"prefetch_cache_miss\""))
            assertEquals(callsAfterSeed, calls.get())
        }

        // Valid request hits once
        val hitJson = EmbeddedHttpServer.resolveExhaustedPrefetchCacheOnlyJson(engine, baseParams)
        assertTrue(hitJson, hitJson.contains("\"code\":200"))
        assertTrue(hitJson, hitJson.contains("\"verified\":true"))
        assertTrue(hitJson, hitJson.contains("\"fromCache\":true"))
        assertTrue(hitJson, hitJson.contains("\"platform\":\"pyncmd\""))
        assertEquals(callsAfterSeed, calls.get())

        // Second request misses cleanly with zero upstream calls
        val missJson = EmbeddedHttpServer.resolveExhaustedPrefetchCacheOnlyJson(engine, baseParams)
        assertTrue(missJson, missJson.contains("\"code\":404"))
        assertTrue(missJson, missJson.contains("\"prefetch_cache_miss\""))
        assertEquals(callsAfterSeed, calls.get())
    }
}
