package com.xiaopang.naiwamusic.bridge

import com.google.gson.JsonParser
import com.xiaopang.naiwamusic.player.MusicPlaybackService
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test

class AndroidJsBridgeCookieRestoreTest {
    @Test
    fun picksFirstCookieContainingUserSession() {
        val picked = AndroidJsBridge.pickNeteaseUserCookie(
            listOf(
                null,
                "   ",
                "NMTID=abc123; MUSIC_A=anon_only",
                "__csrf=xyz; MUSIC_U=real_user_cookie_value; Max-Age=1296000"
            )
        )
        assertEquals("__csrf=xyz; MUSIC_U=real_user_cookie_value; Max-Age=1296000", picked)
    }

    @Test
    fun returnsEmptyWhenOnlyAnonymousOrEmptyCookiesExist() {
        val picked = AndroidJsBridge.pickNeteaseUserCookie(
            listOf(
                "",
                "NMTID=111; MUSIC_A=anon",
                "MUSIC_U=; __csrf=none"
            )
        )
        assertEquals("", picked)
    }

    @Test
    fun clearCachedUserCookieFromSyncedQueueScrubsMusicUAndRemoteSignedUrls() {
        val original = JsonParser.parseString(
            """
            {
              "playMode": 1,
              "currentIndex": 0,
              "musicQuality": "lossless",
              "cookie": "__csrf=abc; MUSIC_U=secret_vip_token_12345",
              "items": [
                {"id": "101", "name": "VIP Track", "url": "https://m801.music.126.net/signed/vip.flac"},
                {"id": "102", "name": "Local Track", "url": "local://downloads/local.mp3"},
                {"id": "103", "name": "SelfHosted Track", "url": "http://127.0.0.1:30488/selfhosted/stream?item=3"}
              ]
            }
            """.trimIndent()
        ).asJsonObject

        val previous = MusicPlaybackService.latestSyncedQueue
        try {
            MusicPlaybackService.latestSyncedQueue = original
            MusicPlaybackService.clearCachedUserCookieFromSyncedQueue()

            val scrubbed = MusicPlaybackService.latestSyncedQueue
            assertNotNull(scrubbed)
            assertEquals("", scrubbed!!.get("cookie").asString)
            assertEquals(1, scrubbed.get("playMode").asInt)

            val items = scrubbed.getAsJsonArray("items")
            assertEquals("", items[0].asJsonObject.get("url").asString)
            assertEquals("local://downloads/local.mp3", items[1].asJsonObject.get("url").asString)
            assertEquals(
                "http://127.0.0.1:30488/selfhosted/stream?item=3",
                items[2].asJsonObject.get("url").asString
            )
            // Original object passed in was not mutated in place.
            assertEquals("__csrf=abc; MUSIC_U=secret_vip_token_12345", original.get("cookie").asString)
        } finally {
            MusicPlaybackService.latestSyncedQueue = previous
        }
    }
}
