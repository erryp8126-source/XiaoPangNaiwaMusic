package com.xiaopang.naiwamusic.player

import com.xiaopang.naiwamusic.player.MusicPlaybackService.Companion.PreloadEnvironment
import com.xiaopang.naiwamusic.player.MusicPlaybackService.Companion.PreloadEnvironmentTransition
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SmartPreloadPolicyTest {

    private fun track(
        id: String,
        source: String = "netease",
        url: String = "",
        isPodcast: Boolean = false
    ) = MusicPlaybackService.PrefetchTrackMeta(id, source, url, isPodcast)

    private fun pickSecond(
        online: Boolean = true,
        metered: Boolean = false,
        restrictData: Boolean = false,
        powerSaveMode: Boolean = false,
        downstreamBandwidthKbps: Int? = 10_000
    ): MusicPlaybackService.PrefetchTrackMeta? {
        val a = track("1001")
        val b = track("1002")
        val c = track("1003")
        return MusicPlaybackService.selectSecondPrefetchTarget(
            queue = listOf(a, b, c),
            currentIndex = 0,
            currentSongId = "1001",
            firstNextIndex = 1,
            firstNextSongId = "1002",
            playMode = 0,
            isFm = false,
            stopAfterCurrent = false,
            paused = false,
            isPlaying = true,
            isBuffering = false,
            isTransitioning = false,
            online = online,
            metered = metered,
            restrictData = restrictData,
            durationMs = 200_000L,
            positionMs = 15_000L,
            powerSaveMode = powerSaveMode,
            downstreamBandwidthKbps = downstreamBandwidthKbps
        )
    }

    @Test
    fun explicitSlowNetworkTreatsUnknownBandwidthAsNonSlow() {
        assertFalse(MusicPlaybackService.isExplicitSlowNetwork(null))
        assertFalse(MusicPlaybackService.isExplicitSlowNetwork(0))
        assertFalse(MusicPlaybackService.isExplicitSlowNetwork(-1))
        assertTrue(MusicPlaybackService.isExplicitSlowNetwork(1))
        assertTrue(MusicPlaybackService.isExplicitSlowNetwork(250))
        assertTrue(MusicPlaybackService.isExplicitSlowNetwork(499))
        assertFalse(MusicPlaybackService.isExplicitSlowNetwork(500))
        assertFalse(MusicPlaybackService.isExplicitSlowNetwork(2_000))
        assertFalse(MusicPlaybackService.isExplicitSlowNetwork(Int.MAX_VALUE))
    }

    @Test
    fun preloadDurationRespectsPowerSaveSlowOfflineMeteredAndRecovery() {
        assertEquals(3_000_000L, MusicPlaybackService.preloadDurationUs(true, false, false, false, 5_000))
        assertEquals(3_000_000L, MusicPlaybackService.preloadDurationUs(true, false, false, false, null))
        assertEquals(3_000_000L, MusicPlaybackService.preloadDurationUs(true, false, false, false, 0))
        assertTrue(MusicPlaybackService.preloadDurationUs(false, false, false, false, 5_000) < 0L)
        assertTrue(MusicPlaybackService.preloadDurationUs(true, true, false, false, 5_000) < 0L)
        assertTrue(MusicPlaybackService.preloadDurationUs(true, false, true, false, 5_000) < 0L)
        assertTrue(MusicPlaybackService.preloadDurationUs(true, false, false, true, 5_000) < 0L)
        assertTrue(MusicPlaybackService.preloadDurationUs(true, false, false, false, 300) < 0L)
        // Recovery back to unmetered good network restores 3s buffer
        assertEquals(3_000_000L, MusicPlaybackService.preloadDurationUs(true, false, false, false, 1_200))
    }

    @Test
    fun secondTrackPrefetchRespectsPowerSaveSlowAndRecoversCleanly() {
        assertEquals("1003", pickSecond(downstreamBandwidthKbps = 5_000)?.id)
        assertEquals("1003", pickSecond(downstreamBandwidthKbps = null)?.id)
        assertNull(pickSecond(powerSaveMode = true))
        assertNull(pickSecond(downstreamBandwidthKbps = 400))
        assertNull(pickSecond(metered = true))
        assertNull(pickSecond(restrictData = true))
        assertNull(pickSecond(online = false))
        assertNotNull(pickSecond(online = true, metered = false, restrictData = false, powerSaveMode = false, downstreamBandwidthKbps = 500))
    }

    @Test
    fun environmentTransitionsCancelSpeculativeSecondPrefetchAndRecoverWithoutChurn() = runBlocking {
        val good = PreloadEnvironment(true, false, false, false, 2_000)
        val goodJitter = PreloadEnvironment(true, false, false, false, 5_000)
        val powerSave = PreloadEnvironment(true, false, false, true, 2_000)
        val slow = PreloadEnvironment(true, false, false, false, 250)
        val metered = PreloadEnvironment(true, true, false, false, 2_000)
        val offline = PreloadEnvironment(false, false, false, false, null)

        // Initial observation with no media item does nothing
        assertEquals(
            PreloadEnvironmentTransition(false, false, false),
            MusicPlaybackService.evaluatePreloadEnvironmentTransition(null, good, false, false, false)
        )

        // Good -> bandwidth jitter triggers zero churn
        assertEquals(
            PreloadEnvironmentTransition(false, false, false),
            MusicPlaybackService.evaluatePreloadEnvironmentTransition(good, goodJitter, true, false, true)
        )

        // Good -> degraded disables extra buffer and cancels speculative 2nd-track prefetch
        for (degraded in listOf(powerSave, slow, metered, offline)) {
            val tx = MusicPlaybackService.evaluatePreloadEnvironmentTransition(good, degraded, true, false, true)
            assertTrue(tx.shouldReconfigureBuffer)
            assertTrue(tx.shouldCancelSecondPrefetchOnly)
            assertFalse(tx.shouldRescheduleNextTrack)
        }

        // Offline -> good (not prequeued) re-enables buffer and reschedules next track
        val recoveredFromOffline = MusicPlaybackService.evaluatePreloadEnvironmentTransition(offline, good, true, false, false)
        assertTrue(recoveredFromOffline.shouldReconfigureBuffer)
        assertFalse(recoveredFromOffline.shouldCancelSecondPrefetchOnly)
        assertTrue(recoveredFromOffline.shouldRescheduleNextTrack)

        // Power save / slow / metered -> good (1st track already prequeued) restores 3s buffer without duplicate resolve
        for (degraded in listOf(powerSave, slow, metered)) {
            val tx = MusicPlaybackService.evaluatePreloadEnvironmentTransition(degraded, good, true, false, true)
            assertTrue(tx.shouldReconfigureBuffer)
            assertFalse(tx.shouldCancelSecondPrefetchOnly)
            assertFalse(tx.shouldRescheduleNextTrack)
        }

        // Paused never triggers reschedule on recovery
        val pausedRecover = MusicPlaybackService.evaluatePreloadEnvironmentTransition(offline, good, true, true, false)
        assertTrue(pausedRecover.shouldReconfigureBuffer)
        assertFalse(pausedRecover.shouldRescheduleNextTrack)

        // Two-step sequential prefetch stops before 2nd resolve if environment degrades during wait
        var currentEnv = good
        var resolvedSecond = false
        val ran = MusicPlaybackService.runTwoStepSequentialPrefetch(
            prepareFirst = { true },
            waitBeforeSecond = { currentEnv = powerSave },
            stillEligibleForSecond = {
                pickSecond(
                    online = currentEnv.online,
                    metered = currentEnv.metered,
                    restrictData = currentEnv.restrictData,
                    powerSaveMode = currentEnv.powerSaveMode,
                    downstreamBandwidthKbps = currentEnv.downstreamBandwidthKbps
                ) != null
            },
            resolveSecondOfficialOnly = { resolvedSecond = true }
        )
        assertFalse(ran)
        assertFalse(resolvedSecond)
    }

    @Test
    fun readPreloadEnvironmentSafeHandlesPermissionAndRuntimeExceptions() {
        val fallback = MusicPlaybackService.readPreloadEnvironmentSafe(
            queryOnline = { throw SecurityException("denied") },
            queryMetered = { throw SecurityException("denied") },
            queryRestrictData = { throw RuntimeException("boom") },
            queryPowerSaveMode = { throw SecurityException("denied") },
            queryDownstreamKbps = { throw RuntimeException("boom") }
        )
        assertFalse(fallback.online)
        assertTrue(fallback.metered)
        assertFalse(fallback.restrictData)
        assertFalse(fallback.powerSaveMode)
        assertNull(fallback.downstreamBandwidthKbps)
        assertFalse(fallback.allowsExtraPreload())

        val partial = MusicPlaybackService.readPreloadEnvironmentSafe(
            queryOnline = { true },
            queryMetered = { false },
            queryRestrictData = { false },
            queryPowerSaveMode = { throw RuntimeException("unavailable") },
            queryDownstreamKbps = { throw SecurityException("no capability") }
        )
        assertTrue(partial.online)
        assertFalse(partial.metered)
        assertFalse(partial.powerSaveMode)
        assertNull(partial.downstreamBandwidthKbps)
        assertTrue(partial.allowsExtraPreload())
    }
}
