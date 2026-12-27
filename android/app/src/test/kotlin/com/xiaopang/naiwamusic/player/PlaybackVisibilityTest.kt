package com.xiaopang.naiwamusic.player

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PlaybackVisibilityTest {
    private val pending = ArrayList<Runnable>()
    private val events = ArrayList<String>()
    private var ready = true
    private var track = "A"
    private var playing = true
    private val visibility = PlaybackVisibility(
        post = { pending.add(it) },
        canSync = { ready },
        sync = { events.add("sync:$track:$playing") },
        enterBackground = { events.add("background") }
    )

    private fun drain() {
        pending.forEach { it.run() }
        pending.clear()
    }

    @Test fun serviceStartAndColdResumeDoNotConsumePendingTrack() {
        assertFalse(visibility.foreground)
        ready = false
        visibility.update(true)
        assertTrue(visibility.foreground)
        ready = true
        drain()
        assertTrue(events.isEmpty())
    }

    @Test fun sleepBeforeDispatchLeavesNativeInControlUntilRealResume() {
        visibility.update(true)
        visibility.update(false)
        assertFalse(visibility.foreground)
        track = "B"
        drain()
        assertEquals(listOf("background"), events)
        visibility.update(true)
        track = "C"
        playing = false
        drain()
        assertEquals(listOf("background", "sync:C:false"), events)
    }

    @Test fun resumePauseResumeDoesNotReplayOldSyncOrBackgroundPreparation() {
        visibility.update(true)
        visibility.update(false)
        visibility.update(true)
        drain()
        assertEquals(listOf("sync:A:true"), events)
    }

    @Test fun coldRecreationInvalidatesBothPendingCallbacks() {
        visibility.update(true)
        visibility.update(false)
        ready = false
        visibility.update(true)
        drain()
        assertTrue(events.isEmpty())
    }

    @Test fun destroyedWebViewCannotReceiveQueuedSync() {
        visibility.update(true)
        ready = false
        drain()
        assertTrue(events.isEmpty())
        visibility.update(false)
        drain()
        assertEquals(listOf("background"), events)
    }
}
