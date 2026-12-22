package com.xiaopang.naiwamusic.player

import org.junit.Assert.*
import org.junit.Test

class PendingLoadCancelTest {

    @Test
    fun r76Track11To12CancelAfter1529msRevokesTicketDespite600msWindowUnchanged() {
        val pendingLoads = MusicPlaybackService.PendingLoads()
        val preparation = BufferingRecovery.Preparation()
        val startMs = 1_000L

        val ticket11 = pendingLoads.begin("3396891269", 29)
        val prepTicket = preparation.begin(29, 0L)
        val preparedStart = MusicPlaybackService.PreparedStart(instance = 29, song = "3396891269", startedAt = startMs)

        // Existing 600ms handoff window MUST remain unchanged (1529ms > 600ms -> false)
        assertFalse(preparedStart.supersededBy("1060914", 29, "3396891269", startMs + 1_529L))

        // At +1529ms cancel arrives for #11 (inst=29)
        assertTrue(pendingLoads.isCurrent(ticket11))
        val revoked = pendingLoads.cancel(29, "3396891269")
        assertSame(ticket11, revoked)
        assertFalse(pendingLoads.isCurrent(ticket11))

        // Main-thread decision still cancels #11 even if delayed by +3090ms
        assertTrue(
            MusicPlaybackService.shouldCancelPendingLoad(
                activeTicket = ticket11,
                cancelTicket = revoked!!,
                activeInstance = 29,
                activeSong = "3396891269",
                hasNotifiedLoaded = false,
                userPaused = false,
                isNativeManagedTrack = false
            )
        )

        // Clearing preparation prevents delayed cache-check finish() from starting playback
        preparation.cancel()
        assertNull(preparation.finish(prepTicket, 29, paused = false))

        // Duplicate cancel is ignored
        assertNull(pendingLoads.cancel(29, "3396891269"))
    }

    @Test
    fun cancelBeforeMainThreadMarksTicketInactiveAndPreventsLoad() {
        val pendingLoads = MusicPlaybackService.PendingLoads()
        val t = pendingLoads.begin("3396891269", 29)
        assertTrue(pendingLoads.isCurrent(t))

        val revoked = pendingLoads.cancel(29, "3396891269")
        assertSame(t, revoked)
        assertFalse(pendingLoads.isCurrent(t))
        assertNull(pendingLoads.cancel(29, "3396891269"))
    }

    @Test
    fun sameSongDifferentInstanceAndABACannotCancelNewTicket() {
        val pendingLoads = MusicPlaybackService.PendingLoads()

        // Same song, different instance (inst=29 -> inst=30)
        val t29 = pendingLoads.begin("3396891269", 29)
        val t30 = pendingLoads.begin("3396891269", 30)
        assertFalse(pendingLoads.isCurrent(t29))
        assertTrue(pendingLoads.isCurrent(t30))
        assertNull(pendingLoads.cancel(29, "3396891269"))
        assertFalse(
            MusicPlaybackService.shouldCancelPendingLoad(
                activeTicket = t30,
                cancelTicket = t29,
                activeInstance = 30,
                activeSong = "3396891269",
                hasNotifiedLoaded = false,
                userPaused = false,
                isNativeManagedTrack = false
            )
        )

        // A -> B -> A and WebView rebuild reusing (instanceId=1, song="3396891269")
        val a1 = pendingLoads.begin("3396891269", 1)
        val b = pendingLoads.begin("1060914", 2)
        val a2 = pendingLoads.begin("3396891269", 1)
        assertFalse(pendingLoads.isCurrent(a1))
        assertFalse(pendingLoads.isCurrent(b))
        assertTrue(pendingLoads.isCurrent(a2))

        // Pre-posted stale ticket a1 MUST NOT cancel new ticket a2 despite identical instanceId & songId
        assertFalse(
            MusicPlaybackService.shouldCancelPendingLoad(
                activeTicket = a2,
                cancelTicket = a1,
                activeInstance = 1,
                activeSong = "3396891269",
                hasNotifiedLoaded = false,
                userPaused = false,
                isNativeManagedTrack = false
            )
        )
        // Fresh cancel matches only the current ticket a2
        val revokedA2 = pendingLoads.cancel(1, "3396891269")
        assertSame(a2, revokedA2)
        assertTrue(
            MusicPlaybackService.shouldCancelPendingLoad(
                activeTicket = a2,
                cancelTicket = revokedA2!!,
                activeInstance = 1,
                activeSong = "3396891269",
                hasNotifiedLoaded = false,
                userPaused = false,
                isNativeManagedTrack = false
            )
        )
    }

    @Test
    fun supersedeBeforeCancelStillAllowsSingleCancellationOfBufferingTrack() {
        val pendingLoads = MusicPlaybackService.PendingLoads()
        val t11 = pendingLoads.begin("3396891269", 29)

        pendingLoads.supersede("1060914")
        assertFalse(pendingLoads.isCurrent(t11))

        // Cancel arriving after supersede but before B begins still revokes t11 once so ExoPlayer stops
        val revoked = pendingLoads.cancel(29, "3396891269")
        assertSame(t11, revoked)
        assertNull(pendingLoads.cancel(29, "3396891269"))

        // Once B begins, late cancel for #11 cannot touch B
        val t12 = pendingLoads.begin("1060914", 30)
        assertNull(pendingLoads.cancel(29, "3396891269"))
        assertTrue(pendingLoads.isCurrent(t12))
    }

    @Test
    fun protectsDeliveredPausedNativeManagedAndInvalidArgs() {
        val pendingLoads = MusicPlaybackService.PendingLoads()
        val ticket = pendingLoads.begin("3396891269", 29)

        // Invalid args rejected
        assertNull(pendingLoads.cancel(0, "3396891269"))
        assertNull(pendingLoads.cancel(-2, "3396891269"))
        assertNull(pendingLoads.cancel(29, ""))
        assertNull(pendingLoads.cancel(29, "   "))
        assertTrue(pendingLoads.isCurrent(ticket))

        // Delivered / paused / native-managed / mismatched states all refused
        assertFalse(
            MusicPlaybackService.shouldCancelPendingLoad(
                ticket, ticket, 29, "3396891269",
                hasNotifiedLoaded = true, userPaused = false, isNativeManagedTrack = false
            )
        )
        assertFalse(
            MusicPlaybackService.shouldCancelPendingLoad(
                ticket, ticket, 29, "3396891269",
                hasNotifiedLoaded = false, userPaused = true, isNativeManagedTrack = false
            )
        )
        assertFalse(
            MusicPlaybackService.shouldCancelPendingLoad(
                ticket, ticket, 29, "3396891269",
                hasNotifiedLoaded = false, userPaused = false, isNativeManagedTrack = true
            )
        )
        assertFalse(
            MusicPlaybackService.shouldCancelPendingLoad(
                null, ticket, 29, "3396891269",
                hasNotifiedLoaded = false, userPaused = false, isNativeManagedTrack = false
            )
        )
        assertFalse(
            MusicPlaybackService.shouldCancelPendingLoad(
                ticket, ticket, 29, "1060914",
                hasNotifiedLoaded = false, userPaused = false, isNativeManagedTrack = false
            )
        )
        assertFalse(
            MusicPlaybackService.shouldCancelPendingLoad(
                ticket, MusicPlaybackService.PendingLoads.Ticket("3396891269", 0), 0, "3396891269",
                hasNotifiedLoaded = false, userPaused = false, isNativeManagedTrack = false
            )
        )
        assertFalse(
            MusicPlaybackService.shouldCancelPendingLoad(
                ticket, MusicPlaybackService.PendingLoads.Ticket("3396891269", -2), -2, "3396891269",
                hasNotifiedLoaded = false, userPaused = false, isNativeManagedTrack = false
            )
        )
    }

    @Test
    fun supersedeWithSameSongOrBlankTargetDoesNotDropCurrentTicket() {
        val pendingLoads = MusicPlaybackService.PendingLoads()
        val t = pendingLoads.begin("3396891269", 29)
        pendingLoads.supersede("")
        pendingLoads.supersede("3396891269")
        assertTrue(pendingLoads.isCurrent(t))
    }

    @Test
    fun r90RevokeCurrentIsAtomicIdentitySafeAndPreservesPerInstanceCancel() {
        val pendingLoads = MusicPlaybackService.PendingLoads()

        // Empty stop returns null
        assertNull(pendingLoads.revokeCurrent())

        // Cold-start begin(A) -> revokeCurrent() -> isCurrent(A)==false; duplicate revoke returns null
        val a = pendingLoads.begin("songA", 10)
        assertTrue(pendingLoads.isCurrent(a))
        assertSame(a, pendingLoads.revokeCurrent())
        assertFalse(pendingLoads.isCurrent(a))
        assertNull(pendingLoads.revokeCurrent())

        // cancel() after revokeCurrent() returns null
        assertNull(pendingLoads.cancel(10, "songA"))

        // revokeCurrent() after begin(A) does not affect subsequent begin(B)
        val b = pendingLoads.begin("songB", 11)
        assertTrue(pendingLoads.isCurrent(b))
        assertFalse(pendingLoads.isCurrent(a))
        // Per-instance cancel on non-stopped load B still works unchanged
        assertSame(b, pendingLoads.cancel(11, "songB"))
        assertFalse(pendingLoads.isCurrent(b))
        assertNull(pendingLoads.revokeCurrent())

        // A -> B -> A identity revocation across identical (song, instanceId)
        val a1 = pendingLoads.begin("3396891269", 1)
        val mid = pendingLoads.begin("1060914", 2)
        val a2 = pendingLoads.begin("3396891269", 1)
        assertFalse(pendingLoads.isCurrent(a1))
        assertFalse(pendingLoads.isCurrent(mid))
        assertTrue(pendingLoads.isCurrent(a2))
        assertSame(a2, pendingLoads.revokeCurrent())
        assertFalse(pendingLoads.isCurrent(a2))
        val a3 = pendingLoads.begin("3396891269", 1)
        assertFalse(pendingLoads.isCurrent(a2))
        assertTrue(pendingLoads.isCurrent(a3))
    }
}
