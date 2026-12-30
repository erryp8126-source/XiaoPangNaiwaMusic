package com.xiaopang.naiwamusic.player

import androidx.media3.common.PlaybackException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class StartupConfirmationGateTest {
    @Test
    fun staleErrorIsIgnoredOnlyBetweenSelectionAndTheNextPlayerErrorChange() {
        val errors = MusicPlaybackService.SessionErrors()
        val previous = IllegalStateException("decoder")
        val fresh = IllegalStateException("decoder")
        assertFalse(errors.isSuperseded(previous)) // terminal failure, no new selection
        errors.supersede(previous)
        assertTrue(errors.isSuperseded(previous)) // stop() still reports the old item
        assertFalse(errors.isSuperseded(null))
        assertFalse(errors.isSuperseded(fresh))
        errors.onErrorChanged(null) // prepare() cleared the error
        assertFalse(errors.isSuperseded(previous))
        errors.supersede(previous)
        errors.onErrorChanged(fresh)
        assertFalse(errors.isSuperseded(fresh))
        assertFalse(errors.isSuperseded(previous))
    }

    @Test
    fun handoffIsScopedToOnlyTheOriginalErrorAndSelection() {
        val error = IllegalStateException("first decoder")
        val ticket = MusicPlaybackService.PendingLoads.Ticket("1607", 7)
        val handoff = MusicPlaybackService.StartupHandoff(ticket, error)
        assertTrue(handoff.matches(7, "1607", error))
        assertFalse(handoff.matches(7, "1607", null))
        assertFalse(handoff.matches(7, "1607", IllegalStateException("second decoder")))
        assertFalse(handoff.matches(8, "1607", error))
        assertFalse(handoff.matches(7, "another", error))
    }

    @Test
    fun earlyOutputWriteCanReprepareOnceWithoutRestartingAPausedOrReplacedItem() {
        val retry = MusicPlaybackService.AudioOutputRetry()
        val write = PlaybackException.ERROR_CODE_AUDIO_TRACK_WRITE_FAILED
        var attempts = 0
        fun tryWrite(position: Long, play: Boolean = true, pending: Boolean = true, same: Boolean = true) =
            retry.tryPrepare(7, write, position, play, pending, { same }, { attempts++ })
        assertFalse(tryWrite(85, play = false))
        assertFalse(tryWrite(85, pending = false))
        assertFalse(tryWrite(85, same = false))
        assertFalse(tryWrite(501))
        assertFalse(tryWrite(-1))
        assertTrue(tryWrite(85))
        assertFalse(tryWrite(85))
        assertFalse(retry.tryPrepare(7, PlaybackException.ERROR_CODE_AUDIO_TRACK_INIT_FAILED,
            0, true, true, { true }, { attempts++ }))
        assertEquals(1, attempts)
    }

    private val remoteUrlA = "https://synthetic-cdn-a.invalid/track-a.mp3"
    private val remoteUrlB = "https://synthetic-cdn-b.invalid/track-b.mp3"

    @Test
    fun eligibilityGuardOnlyEnablesCoordinatorAutoplayRemoteHttpFromZero() {
        assertTrue(
            StartupConfirmationGate.shouldEnable(
                requested = true,
                autoplay = true,
                initialPositionMs = 0L,
                isPodcast = false,
                manualSourceNoCache = false,
                instanceId = 12,
                songId = "10001",
                isRemoteHttpUrl = MusicPlaybackService.isRemoteCacheableHttpUrl(remoteUrlA)
            )
        )

        // Legacy / unrequested, paused, non-zero seek, podcast, manual no-cache, invalid ids
        assertFalse(
            StartupConfirmationGate.shouldEnable(
                requested = false, autoplay = true, initialPositionMs = 0L,
                isPodcast = false, manualSourceNoCache = false, instanceId = 12,
                songId = "10001", isRemoteHttpUrl = true
            )
        )
        assertFalse(
            StartupConfirmationGate.shouldEnable(
                requested = true, autoplay = false, initialPositionMs = 0L,
                isPodcast = false, manualSourceNoCache = false, instanceId = 12,
                songId = "10001", isRemoteHttpUrl = true
            )
        )
        assertFalse(
            StartupConfirmationGate.shouldEnable(
                requested = true, autoplay = true, initialPositionMs = 1_500L,
                isPodcast = false, manualSourceNoCache = false, instanceId = 12,
                songId = "10001", isRemoteHttpUrl = true
            )
        )
        assertFalse(
            StartupConfirmationGate.shouldEnable(
                requested = true, autoplay = true, initialPositionMs = 0L,
                isPodcast = true, manualSourceNoCache = false, instanceId = 12,
                songId = "10001", isRemoteHttpUrl = true
            )
        )
        assertFalse(
            StartupConfirmationGate.shouldEnable(
                requested = true, autoplay = true, initialPositionMs = 0L,
                isPodcast = false, manualSourceNoCache = true, instanceId = 12,
                songId = "10001", isRemoteHttpUrl = true
            )
        )
        assertFalse(
            StartupConfirmationGate.shouldEnable(
                requested = true, autoplay = true, initialPositionMs = 0L,
                isPodcast = false, manualSourceNoCache = false, instanceId = 0,
                songId = "10001", isRemoteHttpUrl = true
            )
        )
        assertFalse(
            StartupConfirmationGate.shouldEnable(
                requested = true, autoplay = true, initialPositionMs = 0L,
                isPodcast = false, manualSourceNoCache = false, instanceId = -1,
                songId = "10001", isRemoteHttpUrl = true
            )
        )
        assertFalse(
            StartupConfirmationGate.shouldEnable(
                requested = true, autoplay = true, initialPositionMs = 0L,
                isPodcast = false, manualSourceNoCache = false, instanceId = 12,
                songId = "  ", isRemoteHttpUrl = true
            )
        )

        // Local, loopback, download, and cache-only synthetic URLs stay outside startup gate
        val nonRemoteUrls = listOf(
            "local://downloads/track.mp3",
            "file:///storage/emulated/0/Music/track.mp3",
            "content://media/external/audio/media/42",
            "http://127.0.0.1:30488/selfhosted/stream?item=1",
            "http://localhost:30488/stream",
            "${MusicPlaybackService.LOCAL_CACHE_SYNTHETIC_URL_PREFIX}10001"
        )
        for (url in nonRemoteUrls) {
            assertFalse(
                "Expected non-remote URL to be excluded: $url",
                StartupConfirmationGate.shouldEnable(
                    requested = true,
                    autoplay = true,
                    initialPositionMs = 0L,
                    isPodcast = false,
                    manualSourceNoCache = false,
                    instanceId = 12,
                    songId = "10001",
                    isRemoteHttpUrl = MusicPlaybackService.isRemoteCacheableHttpUrl(url)
                )
            )
        }
    }

    @Test
    fun brief85msRealStartThenFailureNeverConfirmsAndConsumesPendingFailure() {
        val gate = StartupConfirmationGate()
        gate.arm(instanceId = 7, songId = "1607", playUrl = remoteUrlA, enabled = true)

        assertTrue(gate.isPendingFor(7, "1607", remoteUrlA))
        assertEquals(
            StartupConfirmationGate.ReadyDecision.HOLD_FIRST_READY,
            gate.onReady(7, "1607", remoteUrlA, userPaused = false)
        )
        assertTrue(gate.onPlayingStarted(7, "1607", remoteUrlA, nowMs = 5_242L, positionMs = 0L))

        // Immediate tick at 0ms and brief 85ms real start must NOT confirm
        assertFalse(
            gate.onProgress(7, "1607", remoteUrlA, "1607", remoteUrlA, true, nowMs = 5_242L, positionMs = 0L)
        )
        assertFalse(
            gate.onProgress(7, "1607", remoteUrlA, "1607", remoteUrlA, true, nowMs = 5_327L, positionMs = 85L)
        )
        assertTrue(gate.isPendingFor(7, "1607", remoteUrlA))

        // AudioTrack stops and onPlayerError / premature STATE_ENDED fires
        gate.onPlayingStopped()
        assertTrue(gate.consumePendingFailure(7, "1607", remoteUrlA))
        assertFalse(gate.isPendingFor(7, "1607", remoteUrlA))
        assertFalse(gate.consumePendingFailure(7, "1607", remoteUrlA))
    }

    @Test
    fun normalProgressionConfirmsExactlyOnceAndThenPassesThrough() {
        val gate = StartupConfirmationGate()
        gate.arm(instanceId = 8, songId = "1615", playUrl = remoteUrlA, enabled = true)

        assertEquals(
            StartupConfirmationGate.ReadyDecision.HOLD_FIRST_READY,
            gate.onReady(8, "1615", remoteUrlA, userPaused = false)
        )
        assertTrue(gate.onPlayingStarted(8, "1615", remoteUrlA, nowMs = 1_000L, positionMs = 0L))

        // Too early in wall time (120ms < 150ms)
        assertFalse(
            gate.onProgress(8, "1615", remoteUrlA, "1615", remoteUrlA, true, nowMs = 1_120L, positionMs = 120L)
        )
        // Elapsed time alone is insufficient without a matching position advance.
        val stalledGate = StartupConfirmationGate()
        stalledGate.arm(instanceId = 9, songId = "1615", playUrl = remoteUrlA, enabled = true)
        assertEquals(
            StartupConfirmationGate.ReadyDecision.HOLD_FIRST_READY,
            stalledGate.onReady(9, "1615", remoteUrlA, userPaused = false)
        )
        assertTrue(stalledGate.onPlayingStarted(9, "1615", remoteUrlA, nowMs = 1_000L, positionMs = 0L))
        assertFalse(
            stalledGate.onProgress(9, "1615", remoteUrlA, "1615", remoteUrlA, true, nowMs = 1_200L, positionMs = 50L)
        )
        assertTrue(
            stalledGate.onProgress(9, "1615", remoteUrlA, "1615", remoteUrlA, true, nowMs = 1_400L, positionMs = 180L)
        )

        // First qualifying 200ms tick confirms exactly once
        assertTrue(
            gate.onProgress(8, "1615", remoteUrlA, "1615", remoteUrlA, true, nowMs = 1_200L, positionMs = 200L)
        )
        assertFalse(gate.isPendingFor(8, "1615", remoteUrlA))

        // Subsequent ticks, resume, or ready events never double-confirm
        assertFalse(
            gate.onProgress(8, "1615", remoteUrlA, "1615", remoteUrlA, true, nowMs = 1_400L, positionMs = 400L)
        )
        assertEquals(
            StartupConfirmationGate.ReadyDecision.PASS_THROUGH,
            gate.onReady(8, "1615", remoteUrlA, userPaused = false)
        )
        assertFalse(gate.onPlayingStarted(8, "1615", remoteUrlA, nowMs = 1_500L, positionMs = 500L))
        assertFalse(gate.releaseIfReadyOnUserPause(8, "1615", remoteUrlA))
    }

    @Test
    fun seekJumpAndDiscontinuityReanchorInsteadOfFakingConfirmation() {
        val gate = StartupConfirmationGate()
        gate.arm(instanceId = 10, songId = "2001", playUrl = remoteUrlA, enabled = true)
        assertEquals(
            StartupConfirmationGate.ReadyDecision.HOLD_FIRST_READY,
            gate.onReady(10, "2001", remoteUrlA, userPaused = false)
        )
        assertTrue(gate.onPlayingStarted(10, "2001", remoteUrlA, nowMs = 1_000L, positionMs = 0L))

        // Seek discontinuity moves position forward to 5000ms -> must re-anchor
        gate.onDiscontinuity(10, "2001", remoteUrlA, isPlaying = true, nowMs = 1_050L, newPositionMs = 5_000L)
        assertFalse(
            gate.onProgress(10, "2001", remoteUrlA, "2001", remoteUrlA, true, nowMs = 1_180L, positionMs = 5_130L)
        )
        assertTrue(
            gate.onProgress(10, "2001", remoteUrlA, "2001", remoteUrlA, true, nowMs = 1_210L, positionMs = 5_160L)
        )

        // Unannounced large position jump (> MAX_STEP_JUMP_MS) also re-anchors
        val jumpGate = StartupConfirmationGate()
        jumpGate.arm(instanceId = 11, songId = "2002", playUrl = remoteUrlA, enabled = true)
        jumpGate.onReady(11, "2002", remoteUrlA, userPaused = false)
        jumpGate.onPlayingStarted(11, "2002", remoteUrlA, nowMs = 2_000L, positionMs = 0L)
        assertFalse(
            jumpGate.onProgress(11, "2002", remoteUrlA, "2002", remoteUrlA, true, nowMs = 2_200L, positionMs = 4_000L)
        )
        assertTrue(jumpGate.isPendingFor(11, "2002", remoteUrlA))
        assertTrue(
            jumpGate.onProgress(11, "2002", remoteUrlA, "2002", remoteUrlA, true, nowMs = 2_400L, positionMs = 4_200L)
        )
    }

    @Test
    fun mismatchedInstanceTrackOrMediaCannotConfirmAndRearmIsolatesNewSong() {
        val gate = StartupConfirmationGate()
        gate.arm(instanceId = 20, songId = "songA", playUrl = remoteUrlA, enabled = true)
        gate.onReady(20, "songA", remoteUrlA, userPaused = false)
        gate.onPlayingStarted(20, "songA", remoteUrlA, nowMs = 1_000L, positionMs = 0L)

        // Mismatched instanceId / songId / playUrl / mediaId / mediaUri / isPlaying=false all rejected
        assertFalse(gate.onProgress(21, "songA", remoteUrlA, "songA", remoteUrlA, true, 1_300L, 300L))
        assertFalse(gate.onProgress(20, "songB", remoteUrlA, "songA", remoteUrlA, true, 1_300L, 300L))
        assertFalse(gate.onProgress(20, "songA", remoteUrlB, "songA", remoteUrlA, true, 1_300L, 300L))
        assertFalse(gate.onProgress(20, "songA", remoteUrlA, "songB", remoteUrlA, true, 1_300L, 300L))
        assertFalse(gate.onProgress(20, "songA", remoteUrlA, "songA", remoteUrlB, true, 1_300L, 300L))
        assertFalse(gate.onProgress(20, "songA", remoteUrlA, "songA", remoteUrlA, false, 1_300L, 300L))
        assertTrue(gate.isPendingFor(20, "songA", remoteUrlA))

        // Track switch re-arms for songB; stale ticks for songA cannot affect songB
        gate.arm(instanceId = 21, songId = "songB", playUrl = remoteUrlB, enabled = true)
        assertFalse(gate.isPendingFor(20, "songA", remoteUrlA))
        assertTrue(gate.isPendingFor(21, "songB", remoteUrlB))
        assertFalse(gate.consumePendingFailure(20, "songA", remoteUrlA))
        assertTrue(gate.isPendingFor(21, "songB", remoteUrlB))
    }

    @Test
    fun cancelDuringUnconfirmedWindowWorksAndCannotStopNextTrack() {
        val pendingLoads = MusicPlaybackService.PendingLoads()
        val gate = StartupConfirmationGate()

        val ticketA = pendingLoads.begin("songA", 31)
        gate.arm(instanceId = 31, songId = "songA", playUrl = remoteUrlA, enabled = true)
        assertEquals(
            StartupConfirmationGate.ReadyDecision.HOLD_FIRST_READY,
            gate.onReady(31, "songA", remoteUrlA, userPaused = false)
        )
        assertTrue(gate.onPlayingStarted(31, "songA", remoteUrlA, nowMs = 1_000L, positionMs = 0L))

        // At 85ms (unconfirmed), hasNotifiedLoaded is still false -> cancelPendingLoad revokes cleanly
        val revokedA = pendingLoads.cancel(31, "songA")
        assertSame(ticketA, revokedA)
        assertTrue(
            MusicPlaybackService.shouldCancelPendingLoad(
                activeTicket = ticketA,
                cancelTicket = revokedA!!,
                activeInstance = 31,
                activeSong = "songA",
                hasNotifiedLoaded = false,
                userPaused = false,
                isNativeManagedTrack = false
            )
        )
        gate.reset()

        // New track B starts; stale cancel ticket for A must never stop B
        val ticketB = pendingLoads.begin("songB", 32)
        gate.arm(instanceId = 32, songId = "songB", playUrl = remoteUrlB, enabled = true)
        assertFalse(
            MusicPlaybackService.shouldCancelPendingLoad(
                activeTicket = ticketB,
                cancelTicket = revokedA,
                activeInstance = 32,
                activeSong = "songB",
                hasNotifiedLoaded = false,
                userPaused = false,
                isNativeManagedTrack = false
            )
        )
        assertTrue(gate.isPendingFor(32, "songB", remoteUrlB))
    }

    @Test
    fun userPauseBeforeAndAfterReadyAndRebufferRecoverCleanly() {
        // Case A: Pause after READY (e.g. lockscreen pause at 50ms) releases loaded+pause without playedStreams
        val gateAfterReady = StartupConfirmationGate()
        gateAfterReady.arm(40, "songPause", remoteUrlA, enabled = true)
        assertEquals(
            StartupConfirmationGate.ReadyDecision.HOLD_FIRST_READY,
            gateAfterReady.onReady(40, "songPause", remoteUrlA, userPaused = false)
        )
        assertTrue(gateAfterReady.onPlayingStarted(40, "songPause", remoteUrlA, 1_000L, 0L))
        gateAfterReady.onPlayingStopped()
        assertTrue(gateAfterReady.releaseIfReadyOnUserPause(40, "songPause", remoteUrlA))
        assertFalse(gateAfterReady.isPendingFor(40, "songPause", remoteUrlA))
        // Resuming later passes through normally without duplicate loaded
        assertFalse(gateAfterReady.onPlayingStarted(40, "songPause", remoteUrlA, 5_000L, 50L))

        // Case B: Pause before READY -> once READY arrives while paused, settle as RELEASE_PAUSED_LOAD
        val gateBeforeReady = StartupConfirmationGate()
        gateBeforeReady.arm(41, "songPause2", remoteUrlA, enabled = true)
        assertFalse(gateBeforeReady.releaseIfReadyOnUserPause(41, "songPause2", remoteUrlA))
        assertEquals(
            StartupConfirmationGate.ReadyDecision.RELEASE_PAUSED_LOAD,
            gateBeforeReady.onReady(41, "songPause2", remoteUrlA, userPaused = true)
        )
        assertFalse(gateBeforeReady.isPendingFor(41, "songPause2", remoteUrlA))

        // Case C: Transient rebuffer before confirmation resets elapsed anchor and still confirms once
        val gateRebuffer = StartupConfirmationGate()
        gateRebuffer.arm(42, "songRebuf", remoteUrlA, enabled = true)
        assertEquals(
            StartupConfirmationGate.ReadyDecision.HOLD_FIRST_READY,
            gateRebuffer.onReady(42, "songRebuf", remoteUrlA, userPaused = false)
        )
        assertTrue(gateRebuffer.onPlayingStarted(42, "songRebuf", remoteUrlA, 1_000L, 0L))
        assertFalse(gateRebuffer.onProgress(42, "songRebuf", remoteUrlA, "songRebuf", remoteUrlA, true, 1_080L, 80L))
        gateRebuffer.onPlayingStopped()
        assertEquals(
            StartupConfirmationGate.ReadyDecision.HOLD_SUBSEQUENT_READY,
            gateRebuffer.onReady(42, "songRebuf", remoteUrlA, userPaused = false)
        )
        assertTrue(gateRebuffer.onPlayingStarted(42, "songRebuf", remoteUrlA, 2_000L, 80L))
        assertFalse(gateRebuffer.onProgress(42, "songRebuf", remoteUrlA, "songRebuf", remoteUrlA, true, 2_100L, 180L))
        assertTrue(gateRebuffer.onProgress(42, "songRebuf", remoteUrlA, "songRebuf", remoteUrlA, true, 2_200L, 280L))
    }

    @Test
    fun unconfirmedStartupMasksReportedPlayingForGetStateJsonAndHandoffCoversWeakNetBudget() {
        val unconfirmedZero = BufferingRecovery.Progress(
            instanceId = 51,
            songId = "songZero",
            position = 0.0,
            duration = 240.0,
            playing = true,
            unconfirmedStartup = true
        )
        assertTrue(unconfirmedZero.playing)
        assertFalse(unconfirmedZero.reportedPlaying)

        val confirmedPlaying = unconfirmedZero.copy(position = 0.25, unconfirmedStartup = false)
        assertTrue(confirmedPlaying.reportedPlaying)

        assertTrue(
            "Startup handoff timeout (${MusicPlaybackService.STARTUP_HANDOFF_TIMEOUT_MS}ms) must cover full weak-network retry budget",
            MusicPlaybackService.STARTUP_HANDOFF_TIMEOUT_MS >= 36_000L
        )
    }
}
