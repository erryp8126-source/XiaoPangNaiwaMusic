package com.xiaopang.naiwamusic.server

import com.google.gson.JsonParser
import com.xiaopang.naiwamusic.server.MusicUnblockEngine.Companion.SourceOutcomeCategory
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class EmbeddedHttpServerTest {
    @Test
    fun onlyAnUnambiguousNetworkErrorCanTriggerConnectionRecovery() {
        assertFalse(EmbeddedHttpServer.isSingleNetworkFailure(emptyList()))
        for (category in SourceOutcomeCategory.values()) {
            assertEquals(category == SourceOutcomeCategory.NETWORK_ERROR,
                EmbeddedHttpServer.isSingleNetworkFailure(listOf(category)))
            assertFalse(EmbeddedHttpServer.isSingleNetworkFailure(listOf(category, SourceOutcomeCategory.NETWORK_ERROR)))
        }
    }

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

    @Test
    fun buildPlaybackDiagnosticsJsonReportsCooldownsCountersAndNeverLeaksSensitiveData() {
        var now = 1_700_000_000_000L
        val secretUrl = "https://secret-cdn.example.invalid/private-track-token-xyz.mp3?token=supersecret"
        val secretSongId = "987654321"
        val secretSongName = "机密未公开测试曲目"
        val secretArtist = "内部测试歌手"

        val engine = MusicUnblockEngine(
            clockMs = { now },
            customSourceRunner = { src ->
                if (src == "pyncmd") {
                    MusicUnblockEngine.UnblockResult(secretUrl, 320_000, 8_000_000L, "pyncmd")
                } else {
                    null
                }
            }
        )

        // Seed and consume an exhausted pyncmd prefetch handoff so counters and sourceOutcomes become non-zero
        val seeded = engine.unblock(
            songId = secretSongId,
            songName = secretSongName,
            artists = secretArtist,
            enabledSources = listOf("pyncmd", "migu"),
            expectedDurationMs = 210_000L,
            skipProbe = false,
            originalSource = "netease",
            speculativePrefetchHandoffEpoch = engine.currentPrefetchHandoffEpoch()
        )
        assertTrue(seeded != null && seeded.verified)
        val hitJson = EmbeddedHttpServer.resolveExhaustedPrefetchCacheOnlyJson(
            engine,
            mapOf(
                "id" to secretSongId,
                "name" to secretSongName,
                "artist" to secretArtist,
                "dt" to "210000",
                "sources" to "pyncmd",
                "exhaustedPrefetchCacheOnly" to "1"
            )
        )
        assertTrue(hitJson.contains("\"code\":200"))

        // Trigger shared GD transport cooldown so both pyncmd and gdmusic report coolingDown=true
        repeat(4) { engine.healthTracker.recordGdConnection(false) }

        val diagJson = EmbeddedHttpServer.buildPlaybackDiagnosticsJson(engine)
        val root = JsonParser.parseString(diagJson).asJsonObject
        assertEquals(200, root.get("code").asInt)

        val sources = root.getAsJsonObject("sources")
        assertTrue(sources.getAsJsonObject("pyncmd").get("coolingDown").asBoolean)
        assertTrue(sources.getAsJsonObject("gdmusic").get("coolingDown").asBoolean)
        assertFalse(sources.getAsJsonObject("kuwo").get("coolingDown").asBoolean)
        assertFalse(sources.getAsJsonObject("migu").get("coolingDown").asBoolean)
        assertFalse(sources.getAsJsonObject("kugou").get("coolingDown").asBoolean)

        val counters = root.getAsJsonObject("counters")
        assertEquals(1L, counters.get("exhaustedPyncmdPublish").asLong)
        assertEquals(1L, counters.get("exhaustedPyncmdHit").asLong)
        assertEquals(0L, counters.get("kuwoHardRejectExtension").asLong)
        assertEquals(0L, counters.get("kuwoCooledTailSearchExpand").asLong)
        assertEquals(0L, counters.get("kuwoCooledTailProbe").asLong)
        assertEquals(0L, counters.get("kuwoCooledTailWin").asLong)
        assertEquals(0L, counters.get("prefetchHandoffHit").asLong)
        assertEquals(0L, counters.get("prefetchForegroundYield").asLong)
        assertEquals(0L, counters.get("kugouPrefetchYieldSkip").asLong)

        val outcomes = root.getAsJsonObject("sourceOutcomes")
        assertTrue(outcomes.size() >= 1)

        // Strictly anonymous: must never leak URLs, tokens, cookies, song IDs, titles, artists, or paths
        for (forbidden in listOf(
            "http://",
            "https://",
            "secret-cdn",
            "supersecret",
            secretSongId,
            secretSongName,
            secretArtist,
            "cookie",
            "token",
            "/storage/"
        )) {
            assertFalse("Diagnostics JSON leaked forbidden substring: $forbidden", diagJson.contains(forbidden, ignoreCase = true))
        }
    }

    @Test
    fun validateContentLengthHeaderEnforces2MbLimitAndRejectsMalformedValues() {
        assertEquals(0, EmbeddedHttpServer.validateContentLengthHeader(null))
        assertEquals(0, EmbeddedHttpServer.validateContentLengthHeader("  "))
        assertEquals(1024, EmbeddedHttpServer.validateContentLengthHeader("1024"))
        assertEquals(
            EmbeddedHttpServer.MAX_REQUEST_BODY_BYTES,
            EmbeddedHttpServer.validateContentLengthHeader(EmbeddedHttpServer.MAX_REQUEST_BODY_BYTES.toString())
        )

        var threwOversize = false
        try {
            EmbeddedHttpServer.validateContentLengthHeader((EmbeddedHttpServer.MAX_REQUEST_BODY_BYTES + 1).toString())
        } catch (_: EmbeddedHttpServer.Companion.PayloadTooLargeException) {
            threwOversize = true
        }
        assertTrue("Expected >2MB Content-Length to throw PayloadTooLargeException", threwOversize)

        for (bad in listOf("-1", "abc", "12.34", "999999999999999999999999")) {
            var threwBad = false
            try {
                EmbeddedHttpServer.validateContentLengthHeader(bad)
            } catch (_: EmbeddedHttpServer.Companion.BadRequestBodyException) {
                threwBad = true
            } catch (_: EmbeddedHttpServer.Companion.PayloadTooLargeException) {
                threwBad = true
            }
            assertTrue("Expected malformed Content-Length '$bad' to be rejected", threwBad)
        }
    }
}
