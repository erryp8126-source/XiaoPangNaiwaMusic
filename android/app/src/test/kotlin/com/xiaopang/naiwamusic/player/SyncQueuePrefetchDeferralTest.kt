package com.xiaopang.naiwamusic.player

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SyncQueuePrefetchDeferralTest {

    private fun q(vararg ids: String): List<String> = ids.toList()

    @Test
    fun foregroundSwitchAToBDefersDuplicatePrefetchAndPreservesPlayingIndexA() {
        var appliedQueue = q("A", "B", "C")
        var appliedIndex = 0
        var revisionBumps = 0
        var clearLinksCount = 0
        var discardCount = 0
        val scheduleCalls = mutableListOf<Boolean>()

        val result = MusicPlaybackService.reconcileSyncedQueue(
            previousQueue = appliedQueue,
            previousIndex = appliedIndex,
            incomingItems = q("A", "B", "C"),
            itemId = { it },
            explicitIncomingIndex = 1,
            currentSongId = "A",
            pendingNativeSync = false,
            isFm = false,
            sourceChanged = false,
            settingsChanged = false,
            preparedId = "",
            inFlightNextId = "",
            paused = false,
            applyQueue = { nq, ni -> appliedQueue = nq; appliedIndex = ni },
            onRevisionBump = { revisionBumps++ },
            clearLinks = { clearLinksCount++ },
            discardNext = { discardCount++ },
            schedule = { scheduleCalls.add(it) }
        )

        // Playing index stays aligned to A so hardware next / skip semantics are untouched
        assertEquals(0, result.queueIndex)
        assertEquals(0, appliedIndex)
        assertEquals("B", result.incomingSelectedId)
        assertEquals("B", result.nextId)
        assertTrue(result.deferredScheduleForIncomingSelection)
        assertFalse(result.queueChanged)
        assertEquals(0, revisionBumps)
        assertEquals(0, clearLinksCount)
        assertEquals(0, discardCount)
        assertEquals(0, scheduleCalls.size)
    }

    @Test
    fun foregroundSwitchAToBPreservesAlreadyPreparedMatchingBForFastConsume() {
        var discardCount = 0
        val scheduleCalls = mutableListOf<Boolean>()
        var preparedSongId = "B"

        val result = MusicPlaybackService.reconcileSyncedQueue(
            previousQueue = q("A", "B", "C"),
            previousIndex = 0,
            incomingItems = q("A", "B", "C"),
            itemId = { it },
            explicitIncomingIndex = 1,
            currentSongId = "A",
            pendingNativeSync = false,
            isFm = false,
            sourceChanged = false,
            settingsChanged = false,
            preparedId = preparedSongId,
            inFlightNextId = "",
            paused = false,
            applyQueue = { _, _ -> },
            onRevisionBump = {},
            clearLinks = {},
            discardNext = {
                discardCount++
                preparedSongId = ""
            },
            schedule = { scheduleCalls.add(it) }
        )

        assertEquals(0, result.queueIndex)
        assertTrue(result.deferredScheduleForIncomingSelection)
        assertEquals(0, discardCount)
        assertEquals(0, scheduleCalls.size)
        assertEquals("B", preparedSongId)
        // Fast-consume contract remains intact for tryPreparedAdjacent("A" -> "B")
        assertTrue(
            MusicPlaybackService.matchesPreparedNext(
                current = "A",
                expectedCurrent = "A",
                prepared = preparedSongId,
                expectedNext = "B",
                queueNext = result.nextId ?: "",
                sameInstance = true
            )
        )
    }

    @Test
    fun foregroundSwitchAToBPreservesAlreadyInFlightSameTrackBWithoutStartingSecondLookup() {
        var revisionBumps = 0
        var discardCount = 0
        val scheduleCalls = mutableListOf<Boolean>()

        val result = MusicPlaybackService.reconcileSyncedQueue(
            previousQueue = q("A", "B", "C"),
            previousIndex = 0,
            incomingItems = q("A", "B", "C"),
            itemId = { it },
            explicitIncomingIndex = 1,
            currentSongId = "A",
            pendingNativeSync = false,
            isFm = false,
            sourceChanged = false,
            settingsChanged = false,
            preparedId = "",
            inFlightNextId = "B",
            paused = false,
            applyQueue = { _, _ -> },
            onRevisionBump = { revisionBumps++ },
            clearLinks = {},
            discardNext = { discardCount++ },
            schedule = { scheduleCalls.add(it) }
        )

        assertTrue(result.deferredScheduleForIncomingSelection)
        assertEquals(0, revisionBumps)
        assertEquals(0, discardCount)
        assertEquals(0, scheduleCalls.size)
    }

    @Test
    fun foregroundSwitchToNewListInvalidatesStalePreparedOrInFlightXWithoutPrefetchingDuringBResolve() {
        var revisionBumps = 0
        var discardCount = 0
        val scheduleCalls = mutableListOf<Boolean>()

        // Case A: stale prepared track X is invalidated when switching to [A, B, C] picking B
        val resPrepared = MusicPlaybackService.reconcileSyncedQueue(
            previousQueue = q("A", "X", "Y"),
            previousIndex = 0,
            incomingItems = q("A", "B", "C"),
            itemId = { it },
            explicitIncomingIndex = 1,
            currentSongId = "A",
            pendingNativeSync = false,
            isFm = false,
            sourceChanged = false,
            settingsChanged = false,
            preparedId = "X",
            inFlightNextId = "",
            paused = false,
            applyQueue = { _, _ -> },
            onRevisionBump = { revisionBumps++ },
            clearLinks = {},
            discardNext = { discardCount++ },
            schedule = { scheduleCalls.add(it) }
        )
        assertEquals(0, resPrepared.queueIndex)
        assertTrue(resPrepared.deferredScheduleForIncomingSelection)
        assertEquals(1, revisionBumps)
        assertEquals(1, discardCount)
        assertEquals(0, scheduleCalls.size)

        // Case B: stale in-flight track X is cancelled when switching to completely different list [B, C] picking B
        // Must NOT start prefetching C while B is still resolving
        val resJumpNewList = MusicPlaybackService.reconcileSyncedQueue(
            previousQueue = q("A", "X"),
            previousIndex = 0,
            incomingItems = q("B", "C"),
            itemId = { it },
            explicitIncomingIndex = 0,
            currentSongId = "A",
            pendingNativeSync = false,
            isFm = false,
            sourceChanged = false,
            settingsChanged = false,
            preparedId = "",
            inFlightNextId = "X",
            paused = false,
            applyQueue = { _, _ -> },
            onRevisionBump = { revisionBumps++ },
            clearLinks = {},
            discardNext = { discardCount++ },
            schedule = { scheduleCalls.add(it) }
        )
        assertEquals(0, resJumpNewList.queueIndex)
        assertEquals("C", resJumpNewList.nextId)
        assertEquals("B", resJumpNewList.incomingSelectedId)
        assertTrue(resJumpNewList.deferredScheduleForIncomingSelection)
        assertEquals(2, revisionBumps)
        assertEquals(2, discardCount)
        assertEquals(0, scheduleCalls.size)
    }

    @Test
    fun sourceOrSettingsChangeDuringIncomingSwitchStillDiscardsAndClearsLinksWithoutScheduling() {
        var clearLinksCount = 0
        var discardCount = 0
        val scheduleCalls = mutableListOf<Boolean>()

        val res = MusicPlaybackService.reconcileSyncedQueue(
            previousQueue = q("A", "B", "C"),
            previousIndex = 0,
            incomingItems = q("A", "B", "C"),
            itemId = { it },
            explicitIncomingIndex = 1,
            currentSongId = "A",
            pendingNativeSync = false,
            isFm = false,
            sourceChanged = true,
            settingsChanged = true,
            preparedId = "B",
            inFlightNextId = "B",
            paused = false,
            applyQueue = { _, _ -> },
            onRevisionBump = {},
            clearLinks = { clearLinksCount++ },
            discardNext = { discardCount++ },
            schedule = { scheduleCalls.add(it) }
        )

        assertTrue(res.deferredScheduleForIncomingSelection)
        assertEquals(1, discardCount)
        assertEquals(1, clearLinksCount)
        assertEquals(0, scheduleCalls.size)
    }

    @Test
    fun pendingNativeAutoTransitionSyncProtectionStillSchedulesNextTrackWithUpdatedQueueState() {
        val events = mutableListOf<String>()
        var liveQueue = q("A", "B", "C")
        var liveIndex = 1
        var seenQueueAtSchedule: List<String>? = null
        var seenIndexAtSchedule = -1

        // Native already moved to B (pendingTrackSyncJson != null); delayed old WebView sync says index=0 (A)
        val res = MusicPlaybackService.reconcileSyncedQueue(
            previousQueue = liveQueue,
            previousIndex = liveIndex,
            incomingItems = q("A", "B", "D"),
            itemId = { it },
            explicitIncomingIndex = 0,
            currentSongId = "B",
            pendingNativeSync = true,
            isFm = false,
            sourceChanged = false,
            settingsChanged = false,
            preparedId = "C",
            inFlightNextId = "",
            paused = false,
            applyQueue = { nq, ni ->
                liveQueue = nq
                liveIndex = ni
                events.add("apply")
            },
            onRevisionBump = { events.add("rev") },
            clearLinks = { events.add("clear") },
            discardNext = { events.add("discard") },
            schedule = { force ->
                seenQueueAtSchedule = liveQueue
                seenIndexAtSchedule = liveIndex
                events.add("schedule:$force")
            }
        )

        assertEquals(1, res.queueIndex)
        assertEquals("D", res.nextId)
        assertFalse(res.deferredScheduleForIncomingSelection)
        // Side-effect ordering: queue/index MUST be applied before discard & schedule run
        assertEquals(listOf("apply", "rev", "discard", "schedule:true"), events)
        assertEquals(q("A", "B", "D"), seenQueueAtSchedule)
        assertEquals(1, seenIndexAtSchedule)
    }

    @Test
    fun missingOutOfBoundsBlankOrEmptyQueueNeverLocksPrefetchAndCleansStalePrepared() {
        val scheduleCalls = mutableListOf<Boolean>()
        var discardCount = 0

        // Missing currentIndex -> normal schedule
        val resMissing = MusicPlaybackService.reconcileSyncedQueue(
            previousQueue = q("A", "B", "C"),
            previousIndex = 0,
            incomingItems = q("A", "B", "C"),
            itemId = { it },
            explicitIncomingIndex = null,
            currentSongId = "A",
            pendingNativeSync = false,
            isFm = false,
            sourceChanged = false,
            settingsChanged = false,
            preparedId = "",
            inFlightNextId = "",
            paused = false,
            applyQueue = { _, _ -> },
            onRevisionBump = {},
            clearLinks = {},
            discardNext = { discardCount++ },
            schedule = { scheduleCalls.add(it) }
        )
        assertFalse(resMissing.deferredScheduleForIncomingSelection)
        assertEquals(1, scheduleCalls.size)

        // Out-of-bounds currentIndex -> normal schedule
        val resOob = MusicPlaybackService.reconcileSyncedQueue(
            previousQueue = q("A", "B"),
            previousIndex = 0,
            incomingItems = q("A", "B"),
            itemId = { it },
            explicitIncomingIndex = 99,
            currentSongId = "A",
            pendingNativeSync = false,
            isFm = false,
            sourceChanged = false,
            settingsChanged = false,
            preparedId = "",
            inFlightNextId = "",
            paused = false,
            applyQueue = { _, _ -> },
            onRevisionBump = {},
            clearLinks = {},
            discardNext = { discardCount++ },
            schedule = { scheduleCalls.add(it) }
        )
        assertFalse(resOob.deferredScheduleForIncomingSelection)
        assertNull(resOob.incomingSelectedId)
        assertEquals(2, scheduleCalls.size)

        // Blank ID at incomingIndex -> not treated as explicit selection
        val resBlank = MusicPlaybackService.reconcileSyncedQueue(
            previousQueue = q("A", "B"),
            previousIndex = 0,
            incomingItems = q("A", "   "),
            itemId = { it },
            explicitIncomingIndex = 1,
            currentSongId = "A",
            pendingNativeSync = false,
            isFm = false,
            sourceChanged = false,
            settingsChanged = false,
            preparedId = "B",
            inFlightNextId = "",
            paused = false,
            applyQueue = { _, _ -> },
            onRevisionBump = {},
            clearLinks = {},
            discardNext = { discardCount++ },
            schedule = { scheduleCalls.add(it) }
        )
        assertFalse(resBlank.deferredScheduleForIncomingSelection)
        assertNull(resBlank.incomingSelectedId)
        assertEquals(1, discardCount)
        assertEquals(3, scheduleCalls.size)

        // Empty queue -> invalidates old prepared item and does not set defer flag
        val resEmpty = MusicPlaybackService.reconcileSyncedQueue(
            previousQueue = q("A", "B"),
            previousIndex = 0,
            incomingItems = emptyList(),
            itemId = { it },
            explicitIncomingIndex = 0,
            currentSongId = "A",
            pendingNativeSync = false,
            isFm = false,
            sourceChanged = false,
            settingsChanged = false,
            preparedId = "B",
            inFlightNextId = "",
            paused = false,
            applyQueue = { _, _ -> },
            onRevisionBump = {},
            clearLinks = {},
            discardNext = { discardCount++ },
            schedule = { scheduleCalls.add(it) }
        )
        assertEquals("", resEmpty.nextId)
        assertFalse(resEmpty.deferredScheduleForIncomingSelection)
        assertEquals(2, discardCount)
        assertEquals(4, scheduleCalls.size)
    }

    @Test
    fun fastSwitchAToBToCAndRecoveryAfterCLoadsPrefetchesDWithoutPermanentLock() {
        val scheduleCalls = mutableListOf<Boolean>()
        var discardCount = 0

        // Step 1: A playing, user fast-switches A -> B
        val stepB = MusicPlaybackService.reconcileSyncedQueue(
            previousQueue = q("A", "B", "C", "D"),
            previousIndex = 0,
            incomingItems = q("A", "B", "C", "D"),
            itemId = { it },
            explicitIncomingIndex = 1,
            currentSongId = "A",
            pendingNativeSync = false,
            isFm = false,
            sourceChanged = false,
            settingsChanged = false,
            preparedId = "",
            inFlightNextId = "",
            paused = false,
            applyQueue = { _, _ -> },
            onRevisionBump = {},
            clearLinks = {},
            discardNext = { discardCount++ },
            schedule = { scheduleCalls.add(it) }
        )
        assertTrue(stepB.deferredScheduleForIncomingSelection)
        assertEquals(0, scheduleCalls.size)

        // Step 2: Before B loads, user fast-switches B -> C
        val stepC = MusicPlaybackService.reconcileSyncedQueue(
            previousQueue = stepB.queue,
            previousIndex = stepB.queueIndex,
            incomingItems = q("A", "B", "C", "D"),
            itemId = { it },
            explicitIncomingIndex = 2,
            currentSongId = "A",
            pendingNativeSync = false,
            isFm = false,
            sourceChanged = false,
            settingsChanged = false,
            preparedId = "",
            inFlightNextId = "",
            paused = false,
            applyQueue = { _, _ -> },
            onRevisionBump = {},
            clearLinks = {},
            discardNext = { discardCount++ },
            schedule = { scheduleCalls.add(it) }
        )
        assertTrue(stepC.deferredScheduleForIncomingSelection)
        assertEquals(0, scheduleCalls.size)

        // Step 3: C loads via loadAndPrepare -> currentSongId is now C, syncQueue aligns to C -> schedules D normally
        val stepLoadedC = MusicPlaybackService.reconcileSyncedQueue(
            previousQueue = stepC.queue,
            previousIndex = 2,
            incomingItems = q("A", "B", "C", "D"),
            itemId = { it },
            explicitIncomingIndex = 2,
            currentSongId = "C",
            pendingNativeSync = false,
            isFm = false,
            sourceChanged = false,
            settingsChanged = false,
            preparedId = "",
            inFlightNextId = "",
            paused = false,
            applyQueue = { _, _ -> },
            onRevisionBump = {},
            clearLinks = {},
            discardNext = { discardCount++ },
            schedule = { scheduleCalls.add(it) }
        )
        assertEquals(2, stepLoadedC.queueIndex)
        assertEquals("D", stepLoadedC.nextId)
        assertFalse(stepLoadedC.deferredScheduleForIncomingSelection)
        assertEquals(0, discardCount)
        assertEquals(listOf(false), scheduleCalls)
    }

    @Test
    fun pausedAndFmAndQueueEditOnCurrentTrackBehaveSafely() {
        var discardCount = 0
        val scheduleCalls = mutableListOf<Boolean>()

        // Paused + stale prepared item: still discards stale item, never schedules
        val resPaused = MusicPlaybackService.reconcileSyncedQueue(
            previousQueue = q("A", "X"),
            previousIndex = 0,
            incomingItems = q("A", "B"),
            itemId = { it },
            explicitIncomingIndex = 1,
            currentSongId = "A",
            pendingNativeSync = false,
            isFm = false,
            sourceChanged = false,
            settingsChanged = false,
            preparedId = "X",
            inFlightNextId = "",
            paused = true,
            applyQueue = { _, _ -> },
            onRevisionBump = {},
            clearLinks = {},
            discardNext = { discardCount++ },
            schedule = { scheduleCalls.add(it) }
        )
        assertEquals(1, discardCount)
        assertEquals(0, scheduleCalls.size)
        assertTrue(resPaused.deferredScheduleForIncomingSelection)

        // FM mode with incoming different FM track B while A is still playing -> defers FM prefetch
        val resFm = MusicPlaybackService.reconcileSyncedQueue(
            previousQueue = q("A", "B"),
            previousIndex = 0,
            incomingItems = q("A", "B"),
            itemId = { it },
            explicitIncomingIndex = 1,
            currentSongId = "A",
            pendingNativeSync = false,
            isFm = true,
            sourceChanged = false,
            settingsChanged = false,
            preparedId = "",
            inFlightNextId = "",
            paused = false,
            applyQueue = { _, _ -> },
            onRevisionBump = {},
            clearLinks = {},
            discardNext = { discardCount++ },
            schedule = { scheduleCalls.add(it) }
        )
        assertNull(resFm.nextId)
        assertTrue(resFm.deferredScheduleForIncomingSelection)
        assertEquals(0, scheduleCalls.size)

        // Same track A with queue edit [A, B, C] -> [A, D, C] while playing -> discards B and schedules D
        var liveQueue = q("A", "B", "C")
        var liveIndex = 0
        var nextTargetAtSchedule = ""
        val resSameTrackEdit = MusicPlaybackService.reconcileSyncedQueue(
            previousQueue = liveQueue,
            previousIndex = liveIndex,
            incomingItems = q("A", "D", "C"),
            itemId = { it },
            explicitIncomingIndex = 0,
            currentSongId = "A",
            pendingNativeSync = false,
            isFm = false,
            sourceChanged = false,
            settingsChanged = false,
            preparedId = "B",
            inFlightNextId = "",
            paused = false,
            applyQueue = { nq, ni -> liveQueue = nq; liveIndex = ni },
            onRevisionBump = {},
            clearLinks = {},
            discardNext = { discardCount++ },
            schedule = { force ->
                nextTargetAtSchedule = liveQueue[(liveIndex + 1) % liveQueue.size]
                scheduleCalls.add(force)
            }
        )
        assertEquals("D", resSameTrackEdit.nextId)
        assertEquals("D", nextTargetAtSchedule)
        assertFalse(resSameTrackEdit.deferredScheduleForIncomingSelection)
        assertEquals(2, discardCount)
        assertEquals(listOf(true), scheduleCalls)
    }

    @Test
    fun r130InFlightBWhenUserFastSwitchesToCCancelsStaleBAndPreventsLateStatePollution() {
        // Production callback model mirroring syncQueue + discardPreparedNext + scheduleGaplessNextTrack stale()
        var nativeQueue = q("A", "B", "C", "D")
        var nativeQueueIndex = 0
        val currentSongId = "A"
        var playingAStopped = false
        var queueRevision = 10L
        var prebufferJobActive = true
        var pendingPreparationTarget: String? = "B"
        val inFlightSnapshotRevision = queueRevision
        var prequeuedNextSongId = ""
        var discardCount = 0
        var clearLinksCount = 0
        val scheduleCalls = mutableListOf<Boolean>()

        // Step 1: User taps B while B is already in-flight -> keep in-flight B, no discard, no second lookup
        val stepSelectB = MusicPlaybackService.reconcileSyncedQueue(
            previousQueue = nativeQueue,
            previousIndex = nativeQueueIndex,
            incomingItems = q("A", "B", "C", "D"),
            itemId = { it },
            explicitIncomingIndex = 1,
            currentSongId = currentSongId,
            pendingNativeSync = false,
            isFm = false,
            sourceChanged = false,
            settingsChanged = false,
            preparedId = prequeuedNextSongId,
            inFlightNextId = if (prebufferJobActive) pendingPreparationTarget.orEmpty() else "",
            paused = false,
            applyQueue = { nq, ni -> nativeQueue = nq; nativeQueueIndex = ni },
            onRevisionBump = { queueRevision += 1L },
            clearLinks = { clearLinksCount++ },
            discardNext = {
                discardCount++
                queueRevision += 1L
                prebufferJobActive = false
                pendingPreparationTarget = null
                prequeuedNextSongId = ""
            },
            schedule = { scheduleCalls.add(it) },
            hasActiveInFlightPreparation = prebufferJobActive
        )
        assertEquals(0, stepSelectB.queueIndex)
        assertEquals("B", stepSelectB.incomingSelectedId)
        assertTrue(stepSelectB.deferredScheduleForIncomingSelection)
        assertEquals(0, discardCount)
        assertTrue(prebufferJobActive)
        assertEquals("B", pendingPreparationTarget)
        assertEquals(10L, queueRevision)
        assertEquals(0, scheduleCalls.size)

        // Step 2: Before B loads, user fast-switches to C (index 2) while A is still playing
        val stepSelectC = MusicPlaybackService.reconcileSyncedQueue(
            previousQueue = nativeQueue,
            previousIndex = nativeQueueIndex,
            incomingItems = q("A", "B", "C", "D"),
            itemId = { it },
            explicitIncomingIndex = 2,
            currentSongId = currentSongId,
            pendingNativeSync = false,
            isFm = false,
            sourceChanged = false,
            settingsChanged = false,
            preparedId = prequeuedNextSongId,
            inFlightNextId = if (prebufferJobActive) pendingPreparationTarget.orEmpty() else "",
            paused = false,
            applyQueue = { nq, ni -> nativeQueue = nq; nativeQueueIndex = ni },
            onRevisionBump = { queueRevision += 1L },
            clearLinks = { clearLinksCount++ },
            discardNext = {
                discardCount++
                queueRevision += 1L
                prebufferJobActive = false
                pendingPreparationTarget = null
                prequeuedNextSongId = ""
            },
            schedule = { scheduleCalls.add(it) },
            hasActiveInFlightPreparation = prebufferJobActive
        )
        assertEquals(0, stepSelectC.queueIndex)
        assertEquals("C", stepSelectC.incomingSelectedId)
        assertTrue(stepSelectC.deferredScheduleForIncomingSelection)
        assertEquals(1, discardCount)
        assertEquals(0, clearLinksCount)
        assertFalse(prebufferJobActive)
        assertNull(pendingPreparationTarget)
        assertEquals(11L, queueRevision)
        assertEquals(0, scheduleCalls.size)
        assertFalse(playingAStopped)

        // Late in-flight B callback checks stale() (revision mismatch + cancelled job) and cannot pollute prequeued state
        val lateBIsStale = !prebufferJobActive || queueRevision != inFlightSnapshotRevision
        assertTrue(lateBIsStale)
        if (!lateBIsStale) {
            prequeuedNextSongId = "B"
        }
        assertEquals("", prequeuedNextSongId)

        // Step 3: C loads and starts playing -> syncQueue aligned to C (index 2) schedules prefetch for D
        var scheduledTarget = ""
        val stepLoadedC = MusicPlaybackService.reconcileSyncedQueue(
            previousQueue = nativeQueue,
            previousIndex = 2,
            incomingItems = q("A", "B", "C", "D"),
            itemId = { it },
            explicitIncomingIndex = 2,
            currentSongId = "C",
            pendingNativeSync = false,
            isFm = false,
            sourceChanged = false,
            settingsChanged = false,
            preparedId = prequeuedNextSongId,
            inFlightNextId = "",
            paused = false,
            applyQueue = { nq, ni -> nativeQueue = nq; nativeQueueIndex = ni },
            onRevisionBump = { queueRevision += 1L },
            clearLinks = { clearLinksCount++ },
            discardNext = { discardCount++ },
            schedule = { force ->
                scheduledTarget = nativeQueue[(nativeQueueIndex + 1) % nativeQueue.size]
                scheduleCalls.add(force)
            },
            hasActiveInFlightPreparation = false
        )
        assertEquals(2, stepLoadedC.queueIndex)
        assertEquals("D", stepLoadedC.nextId)
        assertEquals("D", scheduledTarget)
        assertFalse(stepLoadedC.deferredScheduleForIncomingSelection)
        assertEquals(listOf(false), scheduleCalls)
    }

    @Test
    fun r130PreparedBWhenUserSelectsCDiscardsStalePreparedBWithoutStoppingAOrScheduling() {
        var nativeQueue = q("A", "B", "C", "D")
        var nativeQueueIndex = 0
        var queueRevision = 5L
        var prequeuedNextSongId = "B"
        var prequeuedForInstanceId = 42
        val currentInstanceId = 42
        var discardCount = 0
        var clearLinksCount = 0
        val scheduleCalls = mutableListOf<Boolean>()

        val result = MusicPlaybackService.reconcileSyncedQueue(
            previousQueue = nativeQueue,
            previousIndex = nativeQueueIndex,
            incomingItems = q("A", "B", "C", "D"),
            itemId = { it },
            explicitIncomingIndex = 2,
            currentSongId = "A",
            pendingNativeSync = false,
            isFm = false,
            sourceChanged = false,
            settingsChanged = false,
            preparedId = prequeuedNextSongId,
            inFlightNextId = "",
            paused = false,
            applyQueue = { nq, ni -> nativeQueue = nq; nativeQueueIndex = ni },
            onRevisionBump = { queueRevision += 1L },
            clearLinks = { clearLinksCount++ },
            discardNext = {
                discardCount++
                queueRevision += 1L
                prequeuedNextSongId = ""
                prequeuedForInstanceId = 0
            },
            schedule = { scheduleCalls.add(it) },
            hasActiveInFlightPreparation = false
        )

        assertEquals(0, result.queueIndex)
        assertEquals("C", result.incomingSelectedId)
        assertTrue(result.deferredScheduleForIncomingSelection)
        assertEquals(1, discardCount)
        assertEquals(0, clearLinksCount)
        assertEquals(6L, queueRevision)
        assertEquals("", prequeuedNextSongId)
        assertEquals(0, prequeuedForInstanceId)
        assertEquals(0, scheduleCalls.size)
        assertFalse(
            MusicPlaybackService.matchesPreparedNext(
                current = "A",
                expectedCurrent = "A",
                prepared = prequeuedNextSongId,
                expectedNext = "B",
                queueNext = "B",
                sameInstance = prequeuedForInstanceId == currentInstanceId
            )
        )
    }

    @Test
    fun r130FmActiveInFlightAndPausedFastSwitchStillDiscardStaleBackgroundPrefetch() {
        var discardCount = 0
        val scheduleCalls = mutableListOf<Boolean>()

        // FM mode: prebufferJob is active with null/empty target while user explicitly picks a new FM track C
        val resFmActive = MusicPlaybackService.reconcileSyncedQueue(
            previousQueue = q("A", "B", "C"),
            previousIndex = 0,
            incomingItems = q("A", "B", "C"),
            itemId = { it },
            explicitIncomingIndex = 2,
            currentSongId = "A",
            pendingNativeSync = false,
            isFm = true,
            sourceChanged = false,
            settingsChanged = false,
            preparedId = "",
            inFlightNextId = "",
            paused = false,
            applyQueue = { _, _ -> },
            onRevisionBump = {},
            clearLinks = {},
            discardNext = { discardCount++ },
            schedule = { scheduleCalls.add(it) },
            hasActiveInFlightPreparation = true
        )
        assertTrue(resFmActive.deferredScheduleForIncomingSelection)
        assertEquals(1, discardCount)
        assertEquals(0, scheduleCalls.size)

        // Paused: prepared B is still discarded when user switches selection to C, without scheduling
        val resPausedSwitch = MusicPlaybackService.reconcileSyncedQueue(
            previousQueue = q("A", "B", "C"),
            previousIndex = 0,
            incomingItems = q("A", "B", "C"),
            itemId = { it },
            explicitIncomingIndex = 2,
            currentSongId = "A",
            pendingNativeSync = false,
            isFm = false,
            sourceChanged = false,
            settingsChanged = false,
            preparedId = "B",
            inFlightNextId = "",
            paused = true,
            applyQueue = { _, _ -> },
            onRevisionBump = {},
            clearLinks = {},
            discardNext = { discardCount++ },
            schedule = { scheduleCalls.add(it) },
            hasActiveInFlightPreparation = false
        )
        assertTrue(resPausedSwitch.deferredScheduleForIncomingSelection)
        assertEquals(2, discardCount)
        assertEquals(0, scheduleCalls.size)
    }
}
