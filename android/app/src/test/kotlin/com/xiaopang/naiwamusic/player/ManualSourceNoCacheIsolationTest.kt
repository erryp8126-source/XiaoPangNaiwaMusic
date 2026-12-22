package com.xiaopang.naiwamusic.player

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ManualSourceNoCacheIsolationTest {

    @Test
    fun resolveNativeLoadCachePlanIsolatesManualSourcePerInstanceWithoutDowngradeFlag() {
        val firstSwitch = MusicPlaybackService.resolveNativeLoadCachePlan(
            songId = "123456",
            url = "https://cdn.example.com/manual-source-a.mp3",
            requestedQuality = "lossless",
            temporaryDowngrade = false,
            effectiveQuality = null,
            discardPartialRequested = true,
            defaultCacheKey = "song_123456_lossless",
            manualSourceNoCache = true,
            instanceId = 11
        )
        val secondSwitch = MusicPlaybackService.resolveNativeLoadCachePlan(
            songId = "123456",
            url = "https://cdn.example.com/manual-source-b.flac",
            requestedQuality = "lossless",
            temporaryDowngrade = true,
            effectiveQuality = "higher",
            discardPartialRequested = true,
            defaultCacheKey = "song_123456_lossless",
            manualSourceNoCache = true,
            instanceId = 12
        )

        assertTrue(firstSwitch.manualSourceNoCache)
        assertFalse(firstSwitch.temporaryDowngrade)
        assertEquals("lossless", firstSwitch.effectiveQuality)
        assertEquals("__manual_source_nocache__:123456_11", firstSwitch.customCacheKey)
        assertTrue(AudioCacheManager.isManualSourceNoCacheKey(firstSwitch.customCacheKey))
        assertTrue(AudioCacheManager.isNoCacheKey(firstSwitch.customCacheKey))
        assertFalse(AudioCacheManager.isTemporaryNoCacheKey(firstSwitch.customCacheKey))
        assertFalse(firstSwitch.writeResolvedUrlCache)
        assertFalse(firstSwitch.allowPlayedStreamWrite)
        assertFalse(firstSwitch.discardPartialHighQualityCache)

        assertTrue(secondSwitch.manualSourceNoCache)
        assertFalse(secondSwitch.temporaryDowngrade)
        assertEquals("__manual_source_nocache__:123456_12", secondSwitch.customCacheKey)
        assertNotEquals(firstSwitch.customCacheKey, secondSwitch.customCacheKey)
        assertFalse(secondSwitch.writeResolvedUrlCache)
        assertFalse(secondSwitch.allowPlayedStreamWrite)
        assertFalse(secondSwitch.discardPartialHighQualityCache)

        val localUrl = MusicPlaybackService.resolveNativeLoadCachePlan(
            songId = "123456",
            url = "http://127.0.0.1:30488/local/audio?id=1",
            requestedQuality = "lossless",
            temporaryDowngrade = false,
            effectiveQuality = null,
            discardPartialRequested = false,
            defaultCacheKey = null,
            manualSourceNoCache = true,
            instanceId = 13
        )
        assertFalse(localUrl.manualSourceNoCache)
        assertFalse(localUrl.temporaryDowngrade)
        assertNull(localUrl.customCacheKey)

        val normalLoad = MusicPlaybackService.resolveNativeLoadCachePlan(
            songId = "123456",
            url = "https://m8.music.126.net/hq.flac",
            requestedQuality = "lossless",
            temporaryDowngrade = false,
            effectiveQuality = null,
            discardPartialRequested = false,
            defaultCacheKey = "song_123456_lossless",
            manualSourceNoCache = false,
            instanceId = 14
        )
        assertFalse(normalLoad.manualSourceNoCache)
        assertFalse(normalLoad.temporaryDowngrade)
        assertEquals("song_123456_lossless", normalLoad.customCacheKey)
        assertTrue(normalLoad.writeResolvedUrlCache)
        assertTrue(normalLoad.allowPlayedStreamWrite)
    }

    @Test
    fun manualNoCacheKeyBypassesOfflineIndexAndPreventsAutoRecoveryEvictionOrSwitch() {
        val manualKey = AudioCacheManager.buildManualSourceNoCacheKey("98765", 42)
        assertTrue(AudioCacheManager.isManualSourceNoCacheKey(manualKey))
        assertTrue(AudioCacheManager.isNoCacheKey(manualKey))
        assertFalse(AudioCacheManager.isTemporaryNoCacheKey(manualKey))
        assertFalse(AudioCacheManager.isManualSourceNoCacheKey("song_98765_lossless"))
        assertFalse(AudioCacheManager.isManualSourceNoCacheKey("__tmp_downgrade_nocache__:98765_higher"))
        assertNull(AudioCacheManager.offlineSongId(manualKey))

        assertTrue(BufferingRecovery.shouldRefresh(reused = false, cacheKey = manualKey, networkError = true))
        assertFalse(BufferingRecovery.shouldRefresh(reused = false, cacheKey = manualKey, networkError = false))
        assertEquals(manualKey, BufferingRecovery.recoveryKey(manualKey, economy = false, reuse = true))
        assertEquals("", BufferingRecovery.recoveryKey(manualKey, economy = false, reuse = false))
        assertEquals("", BufferingRecovery.recoveryKey(manualKey, economy = true, reuse = false))

        assertFalse(
            BufferingRecovery.canSwitch(
                playingRequested = true,
                buffering = true,
                loaded = true,
                online = true,
                alreadyRetried = false,
                positionMs = 15_000L,
                bufferedMs = 100L,
                cacheKey = manualKey,
                podcast = false,
                currentBitrate = 320_000
            )
        )
        assertTrue(
            BufferingRecovery.canSwitch(
                playingRequested = true,
                buffering = true,
                loaded = true,
                online = true,
                alreadyRetried = false,
                positionMs = 15_000L,
                bufferedMs = 100L,
                cacheKey = "song_98765_lossless",
                podcast = false,
                currentBitrate = 320_000
            )
        )
    }

    @Test
    fun streamQualityPayloadDoesNotLabelManualSourceAsTemporaryDowngrade() {
        val payload = MusicPlaybackService.buildStreamQualityPayload(
            songId = "555",
            instanceId = 21,
            bitrate = 320_000,
            economy = false,
            host = "cdn.example.com",
            temporaryDowngrade = false,
            effectiveQuality = "",
            requestedQuality = "lossless"
        )
        assertNotNull(payload)
        assertEquals(320_000, payload!!["bitrate"])
        assertNull(payload["temporaryDowngrade"])
        assertNull(payload["effectiveQuality"])
        assertNull(payload["requestedQuality"])
    }

    @Test
    fun resolvedUrlAndPlayedStreamCachesStayUntouchedWhenManualSourceSkipsWrites() {
        val urlCache = MusicPlaybackService.ResolvedUrlCache(ttlMs = 60_000L)
        val playedCache = MusicPlaybackService.ResolvedUrlCache(ttlMs = 60_000L)
        val autoUrl = "https://m8.music.126.net/auto-hq.flac"
        val manualUrl = "https://alt.example.com/manual-switch.mp3"

        urlCache.put("1001", "lossless", autoUrl, "netease", "guest")
        playedCache.put("1001", "lossless", autoUrl, "netease", "guest")

        val plan = MusicPlaybackService.resolveNativeLoadCachePlan(
            songId = "1001",
            url = manualUrl,
            requestedQuality = "lossless",
            temporaryDowngrade = false,
            effectiveQuality = null,
            discardPartialRequested = true,
            defaultCacheKey = "song_1001_lossless",
            manualSourceNoCache = true,
            instanceId = 31
        )
        if (plan.writeResolvedUrlCache) {
            urlCache.put("1001", "lossless", manualUrl, "netease", "guest")
        }
        if (plan.allowPlayedStreamWrite) {
            playedCache.put("1001", "lossless", manualUrl, "netease", "guest")
        }

        assertEquals(autoUrl, urlCache.get("1001", "lossless", "netease", "guest"))
        assertTrue(playedCache.matchesStream("1001", "lossless", autoUrl, "netease", "guest"))
        assertFalse(playedCache.matchesStream("1001", "lossless", manualUrl, "netease", "guest"))
    }
}
