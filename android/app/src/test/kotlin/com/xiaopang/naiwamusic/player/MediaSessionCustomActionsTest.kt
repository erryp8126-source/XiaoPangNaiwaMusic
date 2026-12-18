package com.xiaopang.naiwamusic.player

import com.xiaopang.naiwamusic.R
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MediaSessionCustomActionsTest {
    @Test
    fun recognizesSupportedCustomCommandsAndRejectsUnknown() {
        assertTrue(
            MusicPlaybackService.isSupportedCustomCommand(
                MusicPlaybackService.CUSTOM_CMD_TOGGLE_FAVORITE
            )
        )
        assertTrue(
            MusicPlaybackService.isSupportedCustomCommand(
                MusicPlaybackService.CUSTOM_CMD_TOGGLE_LYRIC
            )
        )
        assertFalse(
            MusicPlaybackService.isSupportedCustomCommand(
                "com.xiaopang.naiwamusic.UNKNOWN_ACTION"
            )
        )
        assertFalse(MusicPlaybackService.isSupportedCustomCommand(""))
    }

    @Test
    fun resolvesMonochromeVectorIconsForFavoriteAndLyricStates() {
        assertEquals(
            R.drawable.ic_media_heart_filled,
            MusicPlaybackService.resolveFavoriteIconRes(true)
        )
        assertEquals(
            R.drawable.ic_media_heart_outline,
            MusicPlaybackService.resolveFavoriteIconRes(false)
        )
        assertEquals(
            R.drawable.ic_media_lyric_on,
            MusicPlaybackService.resolveLyricIconRes(true)
        )
        assertEquals(
            R.drawable.ic_media_lyric_off,
            MusicPlaybackService.resolveLyricIconRes(false)
        )
    }

    @Test
    fun appendCoverSizeParamRespectsExistingQueryParamsAndLocalCovers() {
        assertEquals(
            "https://p1.music.126.net/cover.jpg?param=300y300",
            MusicPlaybackService.appendCoverSizeParam(
                "https://p1.music.126.net/cover.jpg",
                isLocalCover = false
            )
        )
        assertEquals(
            "https://p1.music.126.net/cover.jpg?imageView=1&param=300y300",
            MusicPlaybackService.appendCoverSizeParam(
                "https://p1.music.126.net/cover.jpg?imageView=1",
                isLocalCover = false
            )
        )
        assertEquals(
            "https://p1.music.126.net/cover.jpg?param=500y500",
            MusicPlaybackService.appendCoverSizeParam(
                "https://p1.music.126.net/cover.jpg?param=500y500",
                isLocalCover = false
            )
        )
        assertEquals(
            "http://127.0.0.1:30488/local-cover?path=abc",
            MusicPlaybackService.appendCoverSizeParam(
                "http://127.0.0.1:30488/local-cover?path=abc",
                isLocalCover = true
            )
        )
    }

    @Test
    fun pendingFavoriteQueueCoalescesAndSurvivesRestartUntilAcknowledged() {
        var storage = "[]"
        fun open() = PendingFavoriteQueue().apply { attach({ storage }, { storage = it }) }
        val first = open()
        first.enqueue("ext_qq_abc", true)
        first.enqueue("186016", true)
        first.enqueue("ext_qq_abc", false)
        first.enqueue("   ", true)
        val json = first.json()
        assertEquals(json, first.json())
        val queue = open()
        assertEquals(json, queue.json())
        val pending = com.google.gson.JsonParser.parseString(json).asJsonArray
        assertEquals(2, pending.size())
        assertEquals("186016", pending[0].asJsonObject.get("songId").asString)
        val external = pending[1].asJsonObject
        assertEquals("ext_qq_abc", external.get("songId").asString)
        assertFalse(external.get("isFavorite").asBoolean)
        assertTrue(queue.acknowledge("186016", pending[0].asJsonObject.get("token").asString))
        assertFalse(open().contains("186016"))
        assertTrue(open().contains("ext_qq_abc"))
        queue.enqueue("ext_qq_abc", true)
        assertFalse(queue.acknowledge("ext_qq_abc", external.get("token").asString))
        val latest = com.google.gson.JsonParser.parseString(queue.json()).asJsonArray[0].asJsonObject
        assertTrue(latest.get("isFavorite").asBoolean)
        assertTrue(queue.acknowledge("ext_qq_abc", latest.get("token").asString))
        assertEquals("[]", open().json())
    }
}
