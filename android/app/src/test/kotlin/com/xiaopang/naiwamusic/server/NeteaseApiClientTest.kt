package com.xiaopang.naiwamusic.server

import com.google.gson.JsonParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NeteaseApiClientTest {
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
}
