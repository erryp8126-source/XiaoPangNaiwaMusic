package com.xiaopang.naiwamusic.player

import androidx.media3.datasource.cache.Cache
import com.xiaopang.naiwamusic.config.AppPrefs
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.IOException
import java.nio.file.Files

class AudioCacheManagerTest {
    @Test
    fun completeCacheRequiresKnownLengthAndContinuousCoverage() {
        assertFalse(AudioCacheManager.hasCompleteCache(-1L, 9_000_000L))
        assertFalse(AudioCacheManager.hasCompleteCache(4_000_000L, 3_000_000L))
        assertTrue(AudioCacheManager.hasCompleteCache(4_000_000L, 4_000_000L))
    }

    @Test
    fun previewRatioAllowsOneRetryAndExcludesLocalAudio() {
        assertTrue(MusicPlaybackService.shouldTriggerShortAudioRecovery(52_000, 266_000, 0, true))
        assertFalse(MusicPlaybackService.shouldTriggerShortAudioRecovery(55_000, 100_000, 0, true))
        assertFalse(MusicPlaybackService.shouldTriggerShortAudioRecovery(52_000, 266_000, 1, true))
        assertFalse(MusicPlaybackService.shouldTriggerShortAudioRecovery(52_000, 266_000, 0, false))
    }

    @Test
    fun interruptedTrackKeepsItsPositionAndEvictsOnlyAfterResolvingFreshUrl() {
        val position = MusicPlaybackService.interruptedAudioResumePosition(196_000L, true, true)
        assertEquals(196_000L, position)
        assertNull(MusicPlaybackService.interruptedAudioResumePosition(196_000L, true, false))
        assertNull(MusicPlaybackService.interruptedAudioResumePosition(196_000L, false, true))
        val events = mutableListOf<String>()
        val url = MusicPlaybackService.resolveBeforeCacheEviction("song_1_higher", {
            events.add("evict $it")
            true
        }) {
            events.add("resolve")
            "https://example.invalid/fresh"
        }
        assertEquals(listOf("resolve", "evict song_1_higher"), events)
        assertEquals("https://example.invalid/fresh", url)
        assertNull(MusicPlaybackService.resolveBeforeCacheEviction("song_1_higher", { false }) {
            "https://example.invalid/fresh"
        })
        assertNull(MusicPlaybackService.resolveBeforeCacheEviction("song_1_higher", {
            error("Keep the partial cache when no replacement URL is available")
        }) { null })
    }

    @Test
    fun recoveryWaitsForConnectivityAndRearmsOnlyAfterPlaybackAdvances() = runBlocking {
        var waits = 0
        MusicPlaybackService.awaitOnline({ waits == 2 }) { waits++ }
        assertEquals(2, waits)
        assertFalse(MusicPlaybackService.isStableAfterRecovery(2_999L, 2_500L))
        assertFalse(MusicPlaybackService.isStableAfterRecovery(4_000L, 0L))
        assertTrue(MusicPlaybackService.isStableAfterRecovery(3_000L, 1_500L))
        assertTrue(MusicPlaybackService.requiresFrontendAudioResolution("bilibili"))
        assertFalse(MusicPlaybackService.requiresFrontendAudioResolution("netease"))
        assertTrue(MusicPlaybackService.isUsableNetworkCapabilities(hasInternet = true, hasCaptivePortal = false, isNotSuspended = true))
        assertFalse(MusicPlaybackService.isUsableNetworkCapabilities(hasInternet = true, hasCaptivePortal = true, isNotSuspended = true))
        assertFalse(MusicPlaybackService.isUsableNetworkCapabilities(hasInternet = true, hasCaptivePortal = false, isNotSuspended = false))
        assertFalse(MusicPlaybackService.isUsableNetworkCapabilities(hasInternet = false, hasCaptivePortal = false, isNotSuspended = true))
        assertFalse(MusicPlaybackService.hasExhaustedShortAudioRetries(0))
        assertTrue(MusicPlaybackService.hasExhaustedShortAudioRetries(1))
    }
    @Test
    fun exposesAllowedTiersAndDefault500MbLimit() {
        assertEquals(500, AppPrefs.DEFAULT_AUDIO_CACHE_MAX_MB)
        assertEquals(listOf(200, 500, 1024, 2048), AppPrefs.AUDIO_CACHE_MAX_MB_OPTIONS)
    }

    @Test
    fun acceptsValidTiersAndFallsBackToDefaultOnInvalidValues() {
        for (tier in listOf(200, 500, 1024, 2048)) {
            assertEquals(tier, AppPrefs.normalizeAudioCacheMaxMb(tier))
            assertEquals(tier, AudioCacheManager.normalizeMaxCacheMb(tier))
            assertEquals(tier.toLong() * 1024L * 1024L, AudioCacheManager.maxBytesForMb(tier))
        }

        val defaultBytes = 500L * 1024L * 1024L
        for (invalid in listOf(-1, 0, 100, 300, 4096, Int.MIN_VALUE, Int.MAX_VALUE)) {
            assertEquals(500, AppPrefs.normalizeAudioCacheMaxMb(invalid))
            assertEquals(500, AudioCacheManager.normalizeMaxCacheMb(invalid))
            assertEquals(defaultBytes, AudioCacheManager.maxBytesForMb(invalid))
        }
    }

    @Test
    fun determinesRestartRequirementWithoutReleasingActiveCache() {
        assertFalse(AudioCacheManager.resolveUpdateRequiresRestart(false, null, 1024))
        assertFalse(AudioCacheManager.resolveUpdateRequiresRestart(false, 500, 1024))
        assertFalse(AudioCacheManager.resolveUpdateRequiresRestart(true, null, 1024))
        assertFalse(AudioCacheManager.resolveUpdateRequiresRestart(true, 500, 500))
        assertTrue(AudioCacheManager.resolveUpdateRequiresRestart(true, 500, 1024))
        assertTrue(AudioCacheManager.resolveUpdateRequiresRestart(true, 2048, 200))
    }

    @Test
    fun requires800KbMinimumCachedBytesForValidTrack() {
        assertEquals(800L * 1024L, AudioCacheManager.MIN_VALID_CACHED_BYTES)
        assertFalse(AudioCacheManager.hasSufficientCachedBytes(0L))
        assertFalse(AudioCacheManager.hasSufficientCachedBytes(460_800L))
        assertFalse(AudioCacheManager.hasSufficientCachedBytes(800L * 1024L - 1L))
        assertTrue(AudioCacheManager.hasSufficientCachedBytes(800L * 1024L))
        assertTrue(AudioCacheManager.hasSufficientCachedBytes(3L * 1024L * 1024L))
    }

    @Test
    fun triggersShortAudioDirtyCacheRecoveryOnlyForUnexpectedShortRemoteStreamsWithRetryCap() {
        assertTrue(
            MusicPlaybackService.shouldTriggerShortAudioRecovery(
                actualDurationMs = 11_000L,
                expectedDurationMs = 210_000L,
                retryCountForTrack = 0,
                isRemoteHttpUrl = true
            )
        )
        assertTrue(
            MusicPlaybackService.shouldTriggerShortAudioRecovery(
                actualDurationMs = 25_000L,
                expectedDurationMs = 0L,
                retryCountForTrack = 0,
                isRemoteHttpUrl = true
            )
        )

        // 中等长度曲目仍沿用绝对阈值；未知实际时长和合法短曲不触发。
        assertFalse(
            MusicPlaybackService.shouldTriggerShortAudioRecovery(
                actualDurationMs = 25_001L,
                expectedDurationMs = 60_000L,
                retryCountForTrack = 0,
                isRemoteHttpUrl = true
            )
        )
        assertFalse(
            MusicPlaybackService.shouldTriggerShortAudioRecovery(
                actualDurationMs = 0L,
                expectedDurationMs = 210_000L,
                retryCountForTrack = 0,
                isRemoteHttpUrl = true
            )
        )
        assertFalse(
            MusicPlaybackService.shouldTriggerShortAudioRecovery(
                actualDurationMs = Long.MIN_VALUE + 1L,
                expectedDurationMs = 210_000L,
                retryCountForTrack = 0,
                isRemoteHttpUrl = true
            )
        )
        assertFalse(
            MusicPlaybackService.shouldTriggerShortAudioRecovery(
                actualDurationMs = 11_000L,
                expectedDurationMs = 15_000L,
                retryCountForTrack = 0,
                isRemoteHttpUrl = true
            )
        )

        // 单曲防死循环计数与本地文件排除
        assertFalse(
            MusicPlaybackService.shouldTriggerShortAudioRecovery(
                actualDurationMs = 11_000L,
                expectedDurationMs = 210_000L,
                retryCountForTrack = 1,
                isRemoteHttpUrl = true
            )
        )
        assertFalse(
            MusicPlaybackService.shouldTriggerShortAudioRecovery(
                actualDurationMs = 11_000L,
                expectedDurationMs = 210_000L,
                retryCountForTrack = 0,
                isRemoteHttpUrl = false
            )
        )
    }

    @Test
    fun wipesCorruptedCacheDirectoryAndRetriesOnceOnRecoverableInitFailure() {
        val tempDir = Files.createTempDirectory("naiwa-cache-heal-ok").toFile()
        try {
            val corruptedIndex = File(tempDir, "cached_content_index.exi").apply {
                writeText("corrupted_binary_header")
            }
            assertTrue(corruptedIndex.exists())

            var attempts = 0
            var resetInvoked = false
            val result = AudioCacheManager.initCacheWithSelfHeal(
                cacheDir = tempDir,
                initializer = { dir ->
                    attempts++
                    if (attempts == 1) {
                        throw Cache.CacheException("Corrupted SimpleCache index")
                    }
                    assertTrue(dir.exists())
                    assertFalse(File(dir, "cached_content_index.exi").exists())
                    "recovered-cache"
                },
                onReset = { _, err ->
                    resetInvoked = err is Cache.CacheException
                }
            )

            assertEquals("recovered-cache", result)
            assertEquals(2, attempts)
            assertTrue(resetInvoked)
            assertTrue(tempDir.exists())

            // IOException / IllegalStateException 同样触发自愈并在二次失败时安全返回 null
            var ioAttempts = 0
            val ioFallback = AudioCacheManager.initCacheWithSelfHeal<String>(
                cacheDir = tempDir,
                initializer = {
                    ioAttempts++
                    throw IOException("disk index corrupt")
                }
            )
            assertNull(ioFallback)
            assertEquals(2, ioAttempts)

            // 非缓存损坏类异常不得清空缓存目录
            val keepFile = File(tempDir, "keep_marker.dat").apply { writeText("ok") }
            var nonRecAttempts = 0
            val nonRecResult = AudioCacheManager.initCacheWithSelfHeal<String>(
                cacheDir = tempDir,
                initializer = {
                    nonRecAttempts++
                    throw IllegalArgumentException("bad config")
                }
            )
            assertNull(nonRecResult)
            assertEquals(1, nonRecAttempts)
            assertTrue(keepFile.exists())
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun resolvedUrlCacheRespects15MinTtlInvalidationAndLocalSkips() {
        var nowMs = 1_000_000L
        val cache = MusicPlaybackService.ResolvedUrlCache(clockMs = { nowMs })
        assertEquals(15L * 60L * 1000L, MusicPlaybackService.RESOLVED_URL_CACHE_TTL_MS)

        // 1. 远程 HTTP(S) URL 可命中缓存，local:/// 与 loopback 不写入
        cache.put("1001", "higher", "https://cdn.example.invalid/song-1001-higher.mp3")
        cache.put("1001", "lossless", "https://cdn.example.invalid/song-1001-flac.flac")
        cache.put("1002", "higher", "local:///storage/emulated/0/Music/a.mp3")
        cache.put("1003", "higher", "http://127.0.0.1:8888/proxy/a.mp3")
        cache.put("1004", "higher", "http://localhost:8888/proxy/b.mp3")
        val syntheticCacheUrl = "${MusicPlaybackService.LOCAL_CACHE_SYNTHETIC_URL_PREFIX}1005"
        cache.put("1005", "higher", syntheticCacheUrl)

        assertEquals("https://cdn.example.invalid/song-1001-higher.mp3", cache.get("1001", "higher"))
        assertEquals("https://cdn.example.invalid/song-1001-flac.flac", cache.get("1001", "lossless"))
        assertNull(cache.get("1002", "higher"))
        assertNull(cache.get("1003", "higher"))
        assertNull(cache.get("1004", "higher"))
        assertNull(cache.get("1005", "higher"))
        assertEquals("", MusicPlaybackService.sanitizeSyncUrl(syntheticCacheUrl))
        assertEquals(
            "https://cdn.example.invalid/song-1001-higher.mp3",
            MusicPlaybackService.sanitizeSyncUrl("https://cdn.example.invalid/song-1001-higher.mp3")
        )

        // 2. 15 分钟内仍有效，超过 15 分钟自动过期
        nowMs += MusicPlaybackService.RESOLVED_URL_CACHE_TTL_MS - 1L
        assertEquals("https://cdn.example.invalid/song-1001-higher.mp3", cache.get("1001", "higher"))
        nowMs += 1L
        assertNull(cache.get("1001", "higher"))

        // 3. invalidateSong 精准清除同曲目所有音质条目；403/404 触发失效
        cache.put("2001", "higher", "https://cdn.example.invalid/2001-hi.mp3")
        cache.put("2001", "exhigh", "https://cdn.example.invalid/2001-ex.mp3")
        cache.put("2002", "higher", "https://cdn.example.invalid/2002-hi.mp3")
        cache.invalidateSong("2001")
        assertNull(cache.get("2001", "higher"))
        assertNull(cache.get("2001", "exhigh"))
        assertEquals("https://cdn.example.invalid/2002-hi.mp3", cache.get("2002", "higher"))

        assertTrue(MusicPlaybackService.shouldInvalidateResolvedUrlOnResponseCode(403))
        assertTrue(MusicPlaybackService.shouldInvalidateResolvedUrlOnResponseCode(404))
        assertFalse(MusicPlaybackService.shouldInvalidateResolvedUrlOnResponseCode(200))
        assertFalse(MusicPlaybackService.shouldInvalidateResolvedUrlOnResponseCode(500))
        assertFalse(MusicPlaybackService.shouldInvalidateResolvedUrlOnResponseCode(503))
    }
}
