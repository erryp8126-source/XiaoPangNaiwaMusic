package com.xiaopang.naiwamusic.player

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TemporaryQualityDowngradeIsolationTest {

    @Test
    fun resolveNativeLoadCachePlanIsolatesTemporaryDowngradeWithoutEvictingHighQuality() {
        val downgraded = MusicPlaybackService.resolveNativeLoadCachePlan(
            songId = "123456",
            url = "https://m8.music.126.net/downgraded.mp3",
            requestedQuality = "lossless",
            temporaryDowngrade = true,
            effectiveQuality = "higher",
            discardPartialRequested = true,
            defaultCacheKey = "song_123456_lossless"
        )
        assertTrue(downgraded.temporaryDowngrade)
        assertEquals("higher", downgraded.effectiveQuality)
        assertEquals("__tmp_downgrade_nocache__:123456_higher", downgraded.customCacheKey)
        assertTrue(AudioCacheManager.isTemporaryNoCacheKey(downgraded.customCacheKey))
        assertFalse(downgraded.writeResolvedUrlCache)
        assertFalse(downgraded.allowPlayedStreamWrite)
        assertFalse(downgraded.discardPartialHighQualityCache)

        val higherToStandard = MusicPlaybackService.resolveNativeLoadCachePlan(
            songId = "123456",
            url = "https://m8.music.126.net/std.mp3",
            requestedQuality = "higher",
            temporaryDowngrade = true,
            effectiveQuality = "standard",
            discardPartialRequested = false,
            defaultCacheKey = "song_123456_higher"
        )
        assertTrue(higherToStandard.temporaryDowngrade)
        assertEquals("__tmp_downgrade_nocache__:123456_standard", higherToStandard.customCacheKey)
        assertFalse(higherToStandard.writeResolvedUrlCache)
        assertFalse(higherToStandard.allowPlayedStreamWrite)

        // Same quality or temporaryDowngrade=false or local URL stays on normal path
        val sameQuality = MusicPlaybackService.resolveNativeLoadCachePlan(
            songId = "123456",
            url = "https://m8.music.126.net/hq.flac",
            requestedQuality = "lossless",
            temporaryDowngrade = true,
            effectiveQuality = "lossless",
            discardPartialRequested = true,
            defaultCacheKey = "song_123456_lossless"
        )
        assertFalse(sameQuality.temporaryDowngrade)
        assertEquals("song_123456_lossless", sameQuality.customCacheKey)
        assertTrue(sameQuality.writeResolvedUrlCache)
        assertTrue(sameQuality.allowPlayedStreamWrite)
        assertTrue(sameQuality.discardPartialHighQualityCache)

        val normalLoad = MusicPlaybackService.resolveNativeLoadCachePlan(
            songId = "123456",
            url = "https://m8.music.126.net/hq.flac",
            requestedQuality = "lossless",
            temporaryDowngrade = false,
            effectiveQuality = null,
            discardPartialRequested = false,
            defaultCacheKey = "song_123456_lossless"
        )
        assertFalse(normalLoad.temporaryDowngrade)
        assertEquals("song_123456_lossless", normalLoad.customCacheKey)
        assertTrue(normalLoad.writeResolvedUrlCache)
        assertTrue(normalLoad.allowPlayedStreamWrite)

        val localUrl = MusicPlaybackService.resolveNativeLoadCachePlan(
            songId = "123456",
            url = "http://127.0.0.1:30488/local/audio?id=1",
            requestedQuality = "lossless",
            temporaryDowngrade = true,
            effectiveQuality = "standard",
            discardPartialRequested = false,
            defaultCacheKey = null
        )
        assertFalse(localUrl.temporaryDowngrade)
        assertNull(localUrl.customCacheKey)
    }

    @Test
    fun offlineSongIdAndRecoveryKeyNeverPolluteOrEvictHighQualityCache() {
        val tempKey = AudioCacheManager.buildTemporaryDowngradeNoCacheKey("98765", "standard")
        assertTrue(AudioCacheManager.isTemporaryNoCacheKey(tempKey))
        assertFalse(AudioCacheManager.isTemporaryNoCacheKey("song_98765_lossless"))
        assertNull(AudioCacheManager.offlineSongId(tempKey))
        assertEquals("98765", AudioCacheManager.offlineSongId("song_98765_lossless"))

        assertTrue(BufferingRecovery.shouldRefresh(reused = false, cacheKey = tempKey, networkError = true))
        assertFalse(BufferingRecovery.shouldRefresh(reused = false, cacheKey = tempKey, networkError = false))
        assertFalse(BufferingRecovery.shouldRefresh(reused = false, cacheKey = "song_98765_lossless", networkError = true))

        // On brief reconnect (reuse=true), keep the no-cache key so SimpleCache remains bypassed
        assertEquals(tempKey, BufferingRecovery.recoveryKey(tempKey, economy = false, reuse = true))
        // On fresh recovery (reuse=false), return empty key so high-quality cache is never evicted
        assertEquals("", BufferingRecovery.recoveryKey(tempKey, economy = false, reuse = false))
        assertEquals("", BufferingRecovery.recoveryKey(tempKey, economy = true, reuse = false))
    }

    @Test
    fun streamQualityPayloadReportsTemporaryDowngradeMetadataAccurately() {
        val downgraded = MusicPlaybackService.buildStreamQualityPayload(
            songId = "555",
            instanceId = 7,
            bitrate = null,
            economy = false,
            host = "m8.music.126.net",
            temporaryDowngrade = true,
            effectiveQuality = "higher",
            requestedQuality = "lossless"
        )
        assertNotNull(downgraded)
        assertEquals("555", downgraded!!["songId"])
        assertEquals(7, downgraded["instanceId"])
        assertEquals(192_000, downgraded["bitrate"])
        assertEquals("official", downgraded["source"])
        assertEquals(true, downgraded["temporaryDowngrade"])
        assertEquals("higher", downgraded["effectiveQuality"])
        assertEquals("lossless", downgraded["requestedQuality"])

        val downgradedMeasured = MusicPlaybackService.buildStreamQualityPayload(
            songId = "555",
            instanceId = 7,
            bitrate = 128_000,
            economy = false,
            host = "m8.music.126.net",
            temporaryDowngrade = true,
            effectiveQuality = "standard",
            requestedQuality = "higher"
        )
        assertEquals(128_000, downgradedMeasured!!["bitrate"])
        assertEquals("standard", downgradedMeasured["effectiveQuality"])

        assertNull(
            MusicPlaybackService.buildStreamQualityPayload(
                songId = "555",
                instanceId = 8,
                bitrate = null,
                economy = false,
                host = "m8.music.126.net",
                temporaryDowngrade = false,
                effectiveQuality = "",
                requestedQuality = "lossless"
            )
        )
        val normal = MusicPlaybackService.buildStreamQualityPayload(
            songId = "555",
            instanceId = 8,
            bitrate = 320_000,
            economy = false,
            host = "m8.music.126.net",
            temporaryDowngrade = false,
            effectiveQuality = "",
            requestedQuality = "exhigh"
        )
        assertEquals(320_000, normal!!["bitrate"])
        assertNull(normal["temporaryDowngrade"])
    }

    @Test
    fun resolvedUrlCacheKeepsHighQualityEntryWhenDowngradedLoadSkipsCacheWrite() {
        val urlCache = MusicPlaybackService.ResolvedUrlCache(ttlMs = 60_000L)
        val playedCache = MusicPlaybackService.ResolvedUrlCache(ttlMs = 60_000L)
        val hqUrl = "https://m8.music.126.net/high-quality.flac"
        val lowUrl = "https://m8.music.126.net/downgraded-standard.mp3"

        urlCache.put("1001", "lossless", hqUrl, "netease", "guest")
        playedCache.put("1001", "lossless", hqUrl, "netease", "guest")

        val plan = MusicPlaybackService.resolveNativeLoadCachePlan(
            songId = "1001",
            url = lowUrl,
            requestedQuality = "lossless",
            temporaryDowngrade = true,
            effectiveQuality = "higher",
            discardPartialRequested = true,
            defaultCacheKey = "song_1001_lossless"
        )
        if (plan.writeResolvedUrlCache) {
            urlCache.put("1001", "lossless", lowUrl, "netease", "guest")
        }
        if (plan.allowPlayedStreamWrite) {
            playedCache.put("1001", "lossless", lowUrl, "netease", "guest")
        }

        // High-quality entries remain untouched
        assertEquals(hqUrl, urlCache.get("1001", "lossless", "netease", "guest"))
        assertNull(urlCache.get("1001", "higher", "netease", "guest"))
        assertTrue(playedCache.matchesStream("1001", "lossless", hqUrl, "netease", "guest"))
    }
}
