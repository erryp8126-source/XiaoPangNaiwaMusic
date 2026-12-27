package com.xiaopang.naiwamusic.player

import com.xiaopang.naiwamusic.player.MusicPlaybackService.NativeQueueItem
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.net.URLDecoder

class QueueDownloadPlaybackTest {
    private val original = NativeQueueItem(
        "123", "song", "artist", "album", "", "https://audio.example/old.mp3", "netease", 180_000L,
        preferDownloaded = true
    )

    @Test
    fun offlineHandoffResolvesOneIdAndDoesNotWaitForConnectivityOrChangeTheQueue() = runBlocking {
        val path = "/storage/Music/示例 #+ %25.mp3"
        for (id in listOf("123", "ext_qq_23", "sh_abc_19")) {
            val queued = original.copy(id = id)
            val requested = mutableListOf<String>()
            val selected = queued.forPlayback { requested.add(it); path }
            assertEquals(listOf(id), requested)
            assertEquals(id, selected.id)
            val playback = MusicPlaybackService.resolveQueueTarget(
                localOrComplete = { selected.url.startsWith("local:///") },
                online = { false },
                wait = { error("Downloaded songs must not wait for a network") },
                resolve = { selected.url }
            )
            assertTrue(playback!!.startsWith("local:///"))
            assertEquals(path, URLDecoder.decode(playback.removePrefix("local:///"), "UTF-8"))
            assertEquals(original.url, queued.url)
            assertSame(queued, queued.forPlayback { null })
        }
    }

    @Test
    fun invalidOrUnavailableDownloadKeepsOriginalAndFallsBackToNetworkAfterReconnection() = runBlocking {
        for (bad in listOf(null, "", "relative.mp3", "//host/file.mp3", "https://example.com/song.mp3")) {
            assertSame(original, original.forPlayback { bad })
        }
        val missing = original.forPlayback { throw IOException("unmounted") }
        assertSame(original, missing)
        var connected = false
        var waits = 0
        val url = MusicPlaybackService.resolveQueueTarget(
            localOrComplete = { missing.url.startsWith("local:///") },
            online = { connected },
            wait = { waits++; connected = true },
            resolve = { missing.url }
        )
        assertEquals(1, waits)
        assertEquals(original.url, url)
    }

    @Test
    fun onlyEligibleSongIdsReachTheDownloadIndex() {
        var calls = 0
        for (item in listOf(
            original.copy(preferDownloaded = false), original.copy(isPodcast = true),
            original.copy(source = "bilibili"), original.copy(source = "local"),
            original.copy(url = "local:///%2Fa.mp3"), original.copy(id = "0"),
            original.copy(id = "ext_../x"), original.copy(id = "local_123"), original.copy(id = "BV123")
        )) {
            assertSame(item, item.forPlayback { calls++; "/storage/a.mp3" })
        }
        assertEquals(0, calls)
    }

    @Test
    fun downloadOrRemovalInvalidatesOnlyTheAffectedPreparedTrack() {
        val remote = original.copy(preferDownloaded = false)
        val before = listOf(remote, original.copy(id = "456"))
        val after = listOf(original, original.copy(id = "456"))
        assertTrue(NativeQueueItem.downloadChoiceChanged("123", before, after))
        assertTrue(NativeQueueItem.downloadChoiceChanged("123", after, before))
        assertFalse(NativeQueueItem.downloadChoiceChanged("456", before, after))
        assertFalse(NativeQueueItem.downloadChoiceChanged("123", before, null))
        assertFalse(NativeQueueItem.downloadChoiceChanged("", before, after))
    }

    @Test
    fun completeCacheWinsOverRememberedLinkWithoutLookingItUp() {
        val url = original.cachedPlaybackUrl(true) { error("No CDN URL needed") }
        assertEquals(MusicPlaybackService.LOCAL_CACHE_SYNTHETIC_URL_PREFIX + original.id, url)
        assertEquals(original.url, original.cachedPlaybackUrl(false) { original.url })
        assertNull(original.cachedPlaybackUrl(false) { null })
    }
}
