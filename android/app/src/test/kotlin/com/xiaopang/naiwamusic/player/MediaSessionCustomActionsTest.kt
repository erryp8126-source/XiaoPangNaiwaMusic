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
    fun pendingFavoriteQueueCoalescesDoubleTapAndPreventsStaleOverwrite() {
        MusicPlaybackService.clearPendingFavoriteActionsForTest()
        assertFalse(MusicPlaybackService.hasPendingFavoriteAction())
        assertEquals("[]", MusicPlaybackService.consumePendingFavoriteActionsJson())

        // Rapid double-tap on same song keeps latest target state, while preserving insertion order across songs
        MusicPlaybackService.enqueuePendingFavoriteAction("ext_qq_abc", true)
        MusicPlaybackService.enqueuePendingFavoriteAction("186016", true)
        MusicPlaybackService.enqueuePendingFavoriteAction("ext_qq_abc", false)
        MusicPlaybackService.enqueuePendingFavoriteAction("   ", true) // blank ID ignored

        assertTrue(MusicPlaybackService.hasPendingFavoriteAction())
        assertTrue(MusicPlaybackService.hasPendingFavoriteAction("186016"))
        assertTrue(MusicPlaybackService.hasPendingFavoriteAction("ext_qq_abc"))
        assertTrue(MusicPlaybackService.shouldIgnoreStaleFavoriteSync("ext_qq_abc"))
        assertFalse(MusicPlaybackService.shouldIgnoreStaleFavoriteSync("other_song"))

        val json = MusicPlaybackService.consumePendingFavoriteActionsJson()
        assertEquals(
            """[{"songId":"186016","isFavorite":true},{"songId":"ext_qq_abc","isFavorite":false}]""",
            json
        )

        // Atomic drain clears pending state and stops blocking subsequent normal syncs
        assertFalse(MusicPlaybackService.hasPendingFavoriteAction())
        assertFalse(MusicPlaybackService.shouldIgnoreStaleFavoriteSync("ext_qq_abc"))
        assertEquals("[]", MusicPlaybackService.consumePendingFavoriteActionsJson())
    }
}
