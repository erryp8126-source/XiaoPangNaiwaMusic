package com.xiaopang.naiwamusic.server

import com.google.gson.JsonParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NeteaseApiClientTest {
    @Test
    fun completeTracksUseProbeCompatibleUrlsWithoutChangingSignedParameters() {
        val path = "/a%2Fb/track.mp3?token=ab%2Bcd%3D&part=1&part=2"
        val incoming = NeteaseApiClient.ApiResponse(
            status = 200,
            body = """{"data":[
                {"id":1386259535,"url":"http://m801.music.126.net$path","time":219350,"freeTrialInfo":null},
                {"id":1493083969,"url":"http://m701.music.126.net$path","time":236307},
                {"id":1372060183,"url":"http://m801.music.126.net$path","time":310470}
            ]}"""
        )
        val fixed = NeteaseApiClient.rejectRestrictedSongUrls(incoming, null, 0L)
        val entries = JsonParser.parseString(fixed.body).asJsonObject.getAsJsonArray("data")
        for ((index, host) in listOf("m801", "m701", "m801").withIndex()) {
            val url = entries[index].asJsonObject["url"].asString
            assertEquals("https://$host.music.126.net$path", url)
            assertTrue(SafeHttpGuard.validateStrictProbeUrlSyntax(url) != null)
        }
        assertEquals(fixed, NeteaseApiClient.rejectRestrictedSongUrls(fixed, null, 0L))
    }

    @Test
    fun urlUpgradeNeverRestoresTrialClipsOrMissingUrls() {
        val incoming = NeteaseApiClient.ApiResponse(
            status = 200,
            body = """{"data":[
                {"id":1,"url":"http://m801.music.126.net/a","time":52000},
                {"id":2,"url":"http://m701.music.126.net/b","freeTrialInfo":{}},
                {"id":3,"url":null}
            ]}"""
        )
        val filtered = NeteaseApiClient.rejectRestrictedSongUrls(incoming, 1L, 266_000L)
        val entries = JsonParser.parseString(filtered.body).asJsonObject.getAsJsonArray("data")
        assertTrue(entries.all { it.asJsonObject["url"].isJsonNull })
    }

    @Test
    fun doesNotUpgradeUnrelatedHostsCredentialsOrNonStandardPorts() {
        for (url in listOf(
            "http://m801.music.126.net.example.org/test",
            "http://notmusic.126.net/test",
            "http://m801.music.126.net@other.example/test",
            "http://guest@m801.music.126.net/test",
            "http://m801.music.126.net:8080/test",
            "http://127.0.0.1/test"
        )) {
            assertEquals(url, NeteaseApiClient.normalizePlaybackUrl(url))
            assertTrue(SafeHttpGuard.validateStrictProbeUrlSyntax(url) == null)
        }
    }

    @Test
    fun proxyDropsShortUrlWithoutTrialFlagOrDtOnlyForRequestedSong() {
        val incoming = NeteaseApiClient.ApiResponse(
            status = 200,
            body = """{"data":[{"id":1,"url":"https://example.invalid/preview","time":52000},{"id":2,"url":"https://example.invalid/short","time":52000}]}"""
        )
        val filtered = NeteaseApiClient.rejectRestrictedSongUrls(incoming, 1L, 266_000L)
        val songs = JsonParser.parseString(filtered.body).asJsonObject.getAsJsonArray("data")
        assertTrue(songs[0].asJsonObject.get("url").isJsonNull)
        assertEquals("https://example.invalid/short", songs[1].asJsonObject.get("url").asString)
        assertEquals(incoming, NeteaseApiClient.rejectRestrictedSongUrls(incoming, null, 266_000L))
    }
    @Test
    fun rejectsTrialFlagsAndShortDurationWithTrackMetadata() {
        fun preview(json: String, expectedMs: Long = 0L) =
            NeteaseApiClient.isRestrictedAudioPreview(JsonParser.parseString(json).asJsonObject, expectedMs)

        assertTrue(preview("""{"freeTrialInfo":{},"time":266000}"""))
        assertTrue(preview("""{"freeTrialInfo":null,"time":52000,"dt":266000}"""))
        assertTrue(preview("""{"time":52000}""", 266_000))
        assertFalse(preview("""{"time":55000}""", 100_000))
        assertFalse(preview("""{"freeTrialInfo":null,"time":0}""", 266_000))
    }
    @Test
    fun slicePlaylistTrackIdsClampsNegativeOffsetOverflowAndSkipsNullIds() {
        val trackIds = JsonParser.parseString(
            """
            [
              {"id": 101},
              {"id": null},
              {"id": "202"},
              {"id": "bad_id"},
              {"id": 303}
            ]
            """.trimIndent()
        ).asJsonArray

        val negativeOffsetSlice = NeteaseApiClient.slicePlaylistTrackIds(trackIds, rawOffset = -10, rawLimit = 2)
        assertEquals(listOf("{\"id\":101}"), negativeOffsetSlice)

        val overflowOffsetSlice = NeteaseApiClient.slicePlaylistTrackIds(trackIds, rawOffset = Int.MAX_VALUE, rawLimit = 10)
        assertTrue(overflowOffsetSlice.isEmpty())

        val overflowLimitSlice = NeteaseApiClient.slicePlaylistTrackIds(trackIds, rawOffset = 2, rawLimit = Int.MAX_VALUE)
        assertEquals(listOf("{\"id\":202}", "{\"id\":303}"), overflowLimitSlice)

        val negativeLimitSlice = NeteaseApiClient.slicePlaylistTrackIds(trackIds, rawOffset = 0, rawLimit = -5)
        assertTrue(negativeLimitSlice.isEmpty())
    }

    @Test
    fun normalizePlaylistParamFallsBackForNullEmptyAndWhitespace() {
        assertEquals("全部", NeteaseApiClient.normalizePlaylistParam(null, "全部"))
        assertEquals("全部", NeteaseApiClient.normalizePlaylistParam("", "全部"))
        assertEquals("全部", NeteaseApiClient.normalizePlaylistParam("   ", "全部"))
        assertEquals("hot", NeteaseApiClient.normalizePlaylistParam("  ", "hot"))
        assertEquals("华语", NeteaseApiClient.normalizePlaylistParam(" 华语 ", "全部"))
    }

    @Test
    fun applyDefaultCnRealIpHeadersUsesDomesticIpWhenOmittedAndRespectsExplicitOverride() {
        val headersDefault = LinkedHashMap<String, String>()
        NeteaseApiClient.applyDefaultCnRealIpHeaders(headersDefault, null)
        assertEquals(NeteaseApiClient.DEFAULT_CN_REAL_IP, headersDefault["X-Real-IP"])
        assertEquals(NeteaseApiClient.DEFAULT_CN_REAL_IP, headersDefault["X-Forwarded-For"])

        val headersBlank = LinkedHashMap<String, String>()
        NeteaseApiClient.applyDefaultCnRealIpHeaders(headersBlank, "   ")
        assertEquals(NeteaseApiClient.DEFAULT_CN_REAL_IP, headersBlank["X-Real-IP"])
        assertEquals(NeteaseApiClient.DEFAULT_CN_REAL_IP, headersBlank["X-Forwarded-For"])

        val headersExplicit = LinkedHashMap<String, String>()
        NeteaseApiClient.applyDefaultCnRealIpHeaders(headersExplicit, " 223.5.5.5 ")
        assertEquals("223.5.5.5", headersExplicit["X-Real-IP"])
        assertEquals("223.5.5.5", headersExplicit["X-Forwarded-For"])
    }

    @Test
    fun sanitizeNumericIdRejectsPathTraversalAndJsonInjectionPayloads() {
        assertEquals("123456", NeteaseApiClient.sanitizeNumericId(" 123456 "))
        for (bad in listOf(
            null,
            "",
            "   ",
            "../admin",
            "123/foo",
            "123?x=1",
            "1},{\"id\":2",
            "1234567890123456789012345",
            "-42",
            "abc"
        )) {
            assertEquals("Expected '$bad' to be rejected", null, NeteaseApiClient.sanitizeNumericId(bad))
        }
        assertEquals(
            listOf("101", "202"),
            NeteaseApiClient.sanitizeNumericIdList("101, bad, ../x, 202, 1},{\"id\":3")
        )
    }
}
