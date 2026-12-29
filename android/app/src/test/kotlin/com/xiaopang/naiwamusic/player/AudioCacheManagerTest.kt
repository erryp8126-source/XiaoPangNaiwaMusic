package com.xiaopang.naiwamusic.player

import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.PlaceholderDataSource
import androidx.media3.datasource.cache.Cache
import androidx.media3.exoplayer.source.LoadEventInfo
import androidx.media3.exoplayer.source.MediaLoadData
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import com.xiaopang.naiwamusic.config.AppPrefs
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.IOException
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.nio.file.Files

class AudioCacheManagerTest {
    @Test
    fun queuedLoadsAreInvalidatedByAnotherTapEvenIfTheUserComesBack() {
        val loads = MusicPlaybackService.PendingLoads()
        val first = loads.begin("A")
        loads.supersede("A")
        assertTrue(loads.isCurrent(first))
        loads.supersede("B")
        assertFalse(loads.isCurrent(first))
        val b = loads.begin("B")
        val second = loads.begin("A")
        assertFalse(loads.isCurrent(b))
        assertFalse(loads.isCurrent(first))
        assertTrue(loads.isCurrent(second))
        val retry = loads.begin("A")
        assertFalse(loads.isCurrent(second))
        assertTrue(loads.isCurrent(retry))
    }

    @Test
    fun onlyRapidReplacementOfTheSamePreparedInstanceCanStopIt() {
        val start = MusicPlaybackService.PreparedStart(-12, "B", 1000L)
        assertTrue(start.supersededBy("C", -12, "B", 1188L))
        assertFalse(start.supersededBy("B", -12, "B", 1188L))
        assertFalse(start.supersededBy("C", -13, "B", 1188L))
        assertFalse(start.supersededBy("C", -12, "D", 1188L))
        assertFalse(start.supersededBy("C", -12, "B", 1601L))
        assertFalse(start.supersededBy("", -12, "B", 1188L))
    }

    @Test
    fun failedAdjacentHandoffCancelsOnlyStaleUnpausedPreparedStartWithinWindow() {
        val preparedB = MusicPlaybackService.PreparedStart(-20, "B", 1000L)
        // Rapid B -> C while B is still buffering within 600ms: must cancel B immediately
        assertTrue(
            MusicPlaybackService.shouldCancelPreparedStartOnFailedHandoff(
                preparedB, target = "C", activeInstance = -20, activeSong = "B", userPaused = false, now = 1194L
            )
        )
        // Normal playback past 600ms window must NOT be stopped
        assertFalse(
            MusicPlaybackService.shouldCancelPreparedStartOnFailedHandoff(
                preparedB, target = "C", activeInstance = -20, activeSong = "B", userPaused = false, now = 1601L
            )
        )
        // Paused same-track state must NOT be stopped
        assertFalse(
            MusicPlaybackService.shouldCancelPreparedStartOnFailedHandoff(
                preparedB, target = "C", activeInstance = -20, activeSong = "B", userPaused = true, now = 1180L
            )
        )
        // Same-track tap or newer instance or missing pending must NOT be stopped
        assertFalse(
            MusicPlaybackService.shouldCancelPreparedStartOnFailedHandoff(
                preparedB, target = "B", activeInstance = -20, activeSong = "B", userPaused = false, now = 1180L
            )
        )
        assertFalse(
            MusicPlaybackService.shouldCancelPreparedStartOnFailedHandoff(
                preparedB, target = "C", activeInstance = -21, activeSong = "B", userPaused = false, now = 1180L
            )
        )
        assertFalse(
            MusicPlaybackService.shouldCancelPreparedStartOnFailedHandoff(
                null, target = "C", activeInstance = -20, activeSong = "B", userPaused = false, now = 1180L
            )
        )
        // Rapid A -> B -> A: cancelling stale B for target A stops B, while a fresh A load remains current
        val loads = MusicPlaybackService.PendingLoads()
        val staleBLoad = loads.begin("B")
        loads.supersede("A")
        assertFalse(loads.isCurrent(staleBLoad))
        val freshALoad = loads.begin("A")
        assertTrue(
            MusicPlaybackService.shouldCancelPreparedStartOnFailedHandoff(
                preparedB, target = "A", activeInstance = -20, activeSong = "B", userPaused = false, now = 1180L
            )
        )
        // Once A establishes its own newer instance, stale cancellation targeting A cannot stop A
        assertFalse(
            MusicPlaybackService.shouldCancelPreparedStartOnFailedHandoff(
                MusicPlaybackService.PreparedStart(-21, "A", 1200L),
                target = "A", activeInstance = -21, activeSong = "A", userPaused = false, now = 1210L
            )
        )
        assertTrue(loads.isCurrent(freshALoad))
    }

    @Test
    fun onlyChangingRemoteSourceWithinOneTrackRequiresPrefixCheck() {
        val a = "https://a.example/song.mp3"
        val b = "https://b.example/song.mp3"
        assertTrue(MusicPlaybackService.replacesRemoteStream("42", a, "42", b))
        assertFalse(MusicPlaybackService.replacesRemoteStream("42", a, "42", a))
        assertFalse(MusicPlaybackService.replacesRemoteStream("42", a, "43", b))
        assertFalse(MusicPlaybackService.replacesRemoteStream("42", a, "42", "local:///music/a.mp3"))
        assertFalse(MusicPlaybackService.replacesRemoteStream("42", "http://localhost/a", "42", b))
    }

    @Test
    fun pausedQueueEditsDropStalePreloadsWithoutStartingNetworkWork() {
        fun update(next: String?, sourceChanged: Boolean = false, settingsChanged: Boolean = false,
                   paused: Boolean = true): List<String> {
            val events = mutableListOf<String>()
            MusicPlaybackService.reconcileNextTrack(
                sourceChanged, settingsChanged, "b", next, paused,
                { events.add("clear") }, { events.add("discard") }, { events.add("schedule:$it") }
            )
            return events
        }
        assertTrue(update("b").isEmpty())
        assertTrue(update(null).isEmpty())
        assertEquals(listOf("discard"), update("c"))
        assertEquals(listOf("discard"), update(""))
        assertEquals(listOf("discard"), update("b", settingsChanged = true))
        assertEquals(listOf("discard", "clear"), update("b", sourceChanged = true))
        assertEquals(listOf("discard", "schedule:true"), update("c", paused = false))
        assertEquals(listOf("schedule:false"), update("b", paused = false))
    }

    @Test
    fun replayPrefixRequiresExactRecentSignedUrlAndQuality() {
        var now = 1000L
        val played = MusicPlaybackService.ResolvedUrlCache(ttlMs = 500L, maxEntries = 2) { now }
        val url = "https://example.org/a?token=one"
        played.put("7", "high", url)
        assertTrue(played.matchesStream("7", "high", url))
        assertFalse(played.matchesStream("7", "low", url))
        assertFalse(played.matchesStream("8", "high", url))
        assertFalse(played.matchesStream("7", "high", url.replace("one", "two")))
        now += 500
        assertFalse(played.matchesStream("7", "high", url))
        played.put("7", "high", url)
        played.invalidateSong("7")
        assertFalse(played.matchesStream("7", "high", url))
    }

    @Test
    fun virtualInterfaceAloneCannotResumePlayback() {
        assertFalse(MusicPlaybackService.hasUsableTransport(true) { false })
        assertTrue(MusicPlaybackService.hasUsableTransport(true) { true })
        assertTrue(MusicPlaybackService.hasUsableTransport(false) { error("unnecessary query") })
    }

    @Test
    fun linkMustRemainUpBeforeResumingAfterSeek() = runBlocking {
        var nowMs = 0L
        val waits = mutableListOf<Long>()
        val samples = mutableListOf<Pair<Long, Boolean>>()
        // Offline -> brief 250ms reconnect -> drops again -> comes back online at 1250ms and stays up.
        val isOnlineAt: (Long) -> Boolean = { t -> (t in 500L until 750L) || t >= 1250L }

        MusicPlaybackService.awaitStableLink(
            online = {
                val up = isOnlineAt(nowMs)
                samples.add(nowMs to up)
                up
            },
            networkGeneration = { if (nowMs < 500L) 0L else if (nowMs < 750L) 1L else if (nowMs < 1250L) 2L else 3L }
        ) { ms ->
            waits.add(ms)
            nowMs += ms
        }

        // First reconnect at 500ms drops by 800ms; next online sample at 1300ms must stay continuously up >= 1000ms.
        val finalOnlineStart = samples.last { !it.second }.first + MusicPlaybackService.OFFLINE_POLL_INTERVAL_MS
        assertEquals(1300L, finalOnlineStart)
        assertTrue("Expected >= 1000ms stable hold after unstable reconnect, got ${nowMs - finalOnlineStart}ms",
            nowMs - finalOnlineStart >= 1000L)
        assertEquals(2300L, nowMs)
        assertTrue(samples.filter { it.first >= finalOnlineStart }.all { it.second })
        assertTrue(waits.any { it == 500L })
        assertTrue(waits.any { it == 150L })
    }

    @Test
    fun continuousOfflinePollsAt500msAndNeverResumes() = runBlocking {
        var nowMs = 0L
        val waits = mutableListOf<Long>()
        var onlineChecks = 0
        var resumed = false
        val fourPollsDone = CompletableDeferred<Unit>()
        val holdGate = CompletableDeferred<Unit>()

        val job = launch {
            MusicPlaybackService.awaitStableLink(
                online = {
                    onlineChecks++
                    false
                }
            ) { ms ->
                waits.add(ms)
                nowMs += ms
                if (waits.size == 4) {
                    fourPollsDone.complete(Unit)
                    holdGate.await()
                }
            }
            resumed = true
        }

        fourPollsDone.await()
        job.cancel()
        job.join()

        assertFalse(resumed)
        assertEquals(listOf(500L, 500L, 500L, 500L), waits)
        assertEquals(2000L, nowMs)
        assertEquals(4, onlineChecks)
    }

    @Test
    fun confirmedOfflineFirstReconnectConfirmsIn450ms() = runBlocking {
        var nowMs = 0L
        val waits = mutableListOf<Long>()
        val sampleTimes = mutableListOf<Long>()
        // Offline until 900ms; sampled offline at 0ms & 500ms, online at 1000ms and steady afterwards.
        MusicPlaybackService.awaitStableLink(
            online = {
                sampleTimes.add(nowMs)
                nowMs >= 900L
            },
            networkGeneration = { if (nowMs < 900L) 1L else 2L }
        ) { ms ->
            waits.add(ms)
            nowMs += ms
        }

        assertEquals(listOf(500L, 500L, 150L, 150L, 150L), waits)
        assertEquals(1450L, nowMs)
        assertEquals(listOf(0L, 500L, 1000L, 1150L, 1300L, 1450L), sampleTimes)
    }

    @Test
    fun initiallyOnlineKeepsFull1000msBackoff() = runBlocking {
        var nowMs = 0L
        val waits = mutableListOf<Long>()
        var onlineChecks = 0

        MusicPlaybackService.awaitStableLink(
            online = {
                onlineChecks++
                true
            },
            networkGeneration = { 7L }
        ) { ms ->
            waits.add(ms)
            nowMs += ms
        }

        assertEquals(1000L, nowMs)
        assertTrue("Expected segmented cooldown with few checks, got $onlineChecks", onlineChecks in 2..5)
        assertTrue(waits.all { it < 1000L })
        assertEquals(1000L, waits.sum())
    }

    @Test
    fun briefReconnectThenDropAndRepeatJitterRequireFresh1000msHold() = runBlocking {
        var nowMs = 0L
        val sampleLog = mutableListOf<Pair<Long, Boolean>>()
        // Offline [0,500), brief up [500,700), offline [700,1200), up [1200,1700), drops [1700,2100), stable >=2100.
        val isOnlineAt: (Long) -> Boolean = { t ->
            (t in 500L until 700L) || (t in 1200L until 1700L) || t >= 2100L
        }

        MusicPlaybackService.awaitStableLink(
            online = {
                val up = isOnlineAt(nowMs)
                sampleLog.add(nowMs to up)
                up
            }
        ) { ms ->
            nowMs += ms
        }

        // First drop caught at 800ms -> back online at 1300ms -> second drop caught at 1800ms -> back online at 2300ms.
        val lastOfflineSample = sampleLog.last { !it.second }.first
        assertEquals(1800L, lastOfflineSample)
        val finalReconnectDetectedAt = sampleLog.first { it.first > lastOfflineSample && it.second }.first
        assertEquals(2300L, finalReconnectDetectedAt)
        assertEquals(3300L, nowMs)
        assertTrue(nowMs - finalReconnectDetectedAt >= 1000L)
        assertTrue(sampleLog.filter { it.first >= finalReconnectDetectedAt }.all { it.second })
    }

    @Test
    fun networkGenerationChangeBetweenChecksResetsToFull1000msStability() = runBlocking {
        var nowMs = 0L
        val waits = mutableListOf<Long>()
        // Offline until 500ms (gen 1 -> 2), then stays online()=true while default network swaps at 720ms (gen 3)
        // and swaps again mid-cooldown at 1200ms (gen 4).
        val generationAt: (Long) -> Long = { t ->
            when {
                t < 500L -> 1L
                t < 720L -> 2L
                t < 1200L -> 3L
                else -> 4L
            }
        }

        MusicPlaybackService.awaitStableLink(
            online = { nowMs >= 500L },
            networkGeneration = { generationAt(nowMs) }
        ) { ms ->
            waits.add(ms)
            nowMs += ms
        }

        // 500ms offline -> 650 (gen2 ok) -> 800 (gen3 != 2 -> reset to 1000ms) -> 1050 (gen3 ok) ->
        // 1300 (gen4 != 3 -> reset to 1000ms) -> 1550, 1800, 2050, 2300 (gen4 steady for 1000ms).
        assertEquals(2300L, nowMs)
        assertEquals(listOf(500L, 150L, 150L, 250L, 250L, 250L, 250L, 250L, 250L), waits)
    }

    @Test
    fun cancellationDuringAwaitStableLinkPreventsSubsequentRequest() = runBlocking {
        // Case 1: cancelled while waiting offline.
        var offlineRequestIssued = false
        var offlineCancelled = false
        val enteredOfflineWait = CompletableDeferred<Unit>()
        val offlineGate = CompletableDeferred<Unit>()
        val offlineJob = launch {
            try {
                MusicPlaybackService.awaitStableLink(online = { false }) {
                    enteredOfflineWait.complete(Unit)
                    offlineGate.await()
                }
                offlineRequestIssued = true
            } catch (e: CancellationException) {
                offlineCancelled = true
                throw e
            }
        }
        enteredOfflineWait.await()
        offlineJob.cancel()
        offlineJob.join()
        assertTrue(offlineJob.isCancelled)
        assertTrue(offlineCancelled)
        assertFalse(offlineRequestIssued)

        // Case 2: cancelled mid-450ms fast-reconnect confirmation window.
        var nowMs = 0L
        var confirmRequestIssued = false
        var confirmCancelled = false
        val enteredConfirmCheck = CompletableDeferred<Unit>()
        val confirmGate = CompletableDeferred<Unit>()
        val confirmJob = launch {
            try {
                MusicPlaybackService.awaitStableLink(
                    online = { nowMs >= 500L },
                    networkGeneration = { if (nowMs < 500L) 1L else 2L }
                ) { ms ->
                    nowMs += ms
                    if (ms == 150L) {
                        enteredConfirmCheck.complete(Unit)
                        confirmGate.await()
                    }
                }
                confirmRequestIssued = true
            } catch (e: CancellationException) {
                confirmCancelled = true
                throw e
            }
        }
        enteredConfirmCheck.await()
        confirmJob.cancel()
        confirmJob.join()
        assertTrue(confirmJob.isCancelled)
        assertTrue(confirmCancelled)
        assertFalse(confirmRequestIssued)
    }

    @Suppress("UNCHECKED_CAST")
    private fun <T> uncheckedNull(): T = null as T

    @OptIn(UnstableApi::class)
    private fun httpStatusError(code: Int): HttpDataSource.InvalidResponseCodeException =
        HttpDataSource.InvalidResponseCodeException(
            code,
            "HTTP $code",
            null,
            emptyMap(),
            uncheckedNull(),
            ByteArray(0)
        )

    @OptIn(UnstableApi::class)
    private fun makeLoadErrorInfo(
        exception: IOException,
        dataType: Int = C.DATA_TYPE_MEDIA,
        trackType: Int = C.TRACK_TYPE_UNKNOWN,
        trackFormat: Format? = null,
        errorCount: Int = 1
    ): LoadErrorHandlingPolicy.LoadErrorInfo {
        val eventInfo = LoadEventInfo(1L, uncheckedNull(), uncheckedNull(), emptyMap(), 0L, 0L, 0L)
        val mediaLoadData = MediaLoadData(
            dataType,
            trackType,
            trackFormat,
            C.SELECTION_REASON_UNKNOWN,
            null,
            0L,
            64_000L
        )
        return LoadErrorHandlingPolicy.LoadErrorInfo(eventInfo, mediaLoadData, exception, errorCount)
    }

    @OptIn(UnstableApi::class)
    @Test
    fun rejectedSingleFileAudioPolicyFailsFastOnDirectAndWrapped403And404() {
        val defaultPolicy = DefaultLoadErrorHandlingPolicy()
        val target = MusicPlaybackService.LoadErrorTarget(
            requestUrl = "https://cdn.example.net/audio/track?sig=expired",
            redirectedUrl = "https://edge.example.net/audio/track?sig=expired",
            cacheKey = "song_42_higher"
        )
        val policy = MusicPlaybackService.RejectedSingleFileAudioLoadErrorHandlingPolicy(
            delegate = defaultPolicy,
            extractTarget = { target }
        )

        val direct403 = makeLoadErrorInfo(httpStatusError(403), errorCount = 1)
        val direct404 = makeLoadErrorInfo(httpStatusError(404), errorCount = 1)
        val wrapped403 = makeLoadErrorInfo(IOException("cache layer", httpStatusError(403)), errorCount = 1)
        val nested404 = makeLoadErrorInfo(IOException("outer", IOException("inner", httpStatusError(404))), errorCount = 2)

        assertTrue(defaultPolicy.getRetryDelayMsFor(direct403) >= 0L)
        assertEquals(C.TIME_UNSET, policy.getRetryDelayMsFor(direct403))
        assertEquals(C.TIME_UNSET, policy.getRetryDelayMsFor(direct404))
        assertEquals(C.TIME_UNSET, policy.getRetryDelayMsFor(wrapped403))
        assertEquals(C.TIME_UNSET, policy.getRetryDelayMsFor(nested404))
    }

    @OptIn(UnstableApi::class)
    @Test
    fun rejectedSingleFileAudioPolicyKeepsDefaultRetryForTransientAndNon403404Errors() {
        val defaultPolicy = DefaultLoadErrorHandlingPolicy()
        val target = MusicPlaybackService.LoadErrorTarget(
            requestUrl = "https://cdn.example.net/audio/track",
            redirectedUrl = "https://cdn.example.net/audio/track",
            cacheKey = "song_42_higher"
        )
        val policy = MusicPlaybackService.RejectedSingleFileAudioLoadErrorHandlingPolicy(
            delegate = defaultPolicy,
            extractTarget = { target }
        )

        val keepDefaultErrors = listOf(
            httpStatusError(429),
            httpStatusError(500),
            httpStatusError(503),
            httpStatusError(401),
            SocketTimeoutException("read timeout"),
            ConnectException("offline"),
            IOException("unexpected disconnect")
        )
        for (err in keepDefaultErrors) {
            val info = makeLoadErrorInfo(err, errorCount = 2)
            val expectedDelay = defaultPolicy.getRetryDelayMsFor(info)
            assertTrue("Default policy should retry $err", expectedDelay != C.TIME_UNSET)
            assertEquals(expectedDelay, policy.getRetryDelayMsFor(info))
        }
    }

    @OptIn(UnstableApi::class)
    @Test
    fun rejectedSingleFileAudioPolicyProtectsNonSingleFileAndLocalOrCacheUrls() {
        val defaultPolicy = DefaultLoadErrorHandlingPolicy()
        val err403 = httpStatusError(403)
        val err404 = httpStatusError(404)
        val audioFormat = Format.Builder().setSampleMimeType("audio/mp4").build()

        fun delayFor(
            target: MusicPlaybackService.LoadErrorTarget,
            error: IOException = err403,
            dataType: Int = C.DATA_TYPE_MEDIA,
            trackType: Int = C.TRACK_TYPE_UNKNOWN,
            trackFormat: Format? = null
        ): Pair<Long, Long> {
            val policy = MusicPlaybackService.RejectedSingleFileAudioLoadErrorHandlingPolicy(
                delegate = defaultPolicy,
                extractTarget = { target }
            )
            val info = makeLoadErrorInfo(error, dataType = dataType, trackType = trackType, trackFormat = trackFormat, errorCount = 2)
            return defaultPolicy.getRetryDelayMsFor(info) to policy.getRetryDelayMsFor(info)
        }

        val remoteTarget = MusicPlaybackService.LoadErrorTarget("https://cdn.example.net/stream", "https://cdn.example.net/stream", "song_42_higher")
        // Non-progressive data types: HLS playlist/manifest, DRM key, init segment, progressive live.
        for (dt in listOf(C.DATA_TYPE_MANIFEST, C.DATA_TYPE_DRM, C.DATA_TYPE_MEDIA_INITIALIZATION, C.DATA_TYPE_MEDIA_PROGRESSIVE_LIVE)) {
            val (expected, actual) = delayFor(remoteTarget, dataType = dt)
            assertEquals("dataType=$dt should stay on default policy", expected, actual)
        }
        // HLS / segmented media chunk (known trackType + non-null Format, no custom cache key).
        run {
            val segTarget = MusicPlaybackService.LoadErrorTarget("https://cdn.example.net/seg1.ts", "https://cdn.example.net/seg1.ts", null)
            val (expected, actual) = delayFor(segTarget, trackType = C.TRACK_TYPE_AUDIO, trackFormat = audioFormat)
            assertEquals(expected, actual)
        }
        // Unkeyed media load.
        run {
            val unkeyedTarget = MusicPlaybackService.LoadErrorTarget("https://cdn.example.net/raw", "https://cdn.example.net/raw", null)
            val (expected, actual) = delayFor(unkeyedTarget)
            assertEquals(expected, actual)
        }
        // Loopback self-hosted, local file/content, cache-only synthetic URL, and redirect to loopback.
        val protectedTargets = listOf(
            MusicPlaybackService.LoadErrorTarget("http://127.0.0.1:30488/stream", "http://127.0.0.1:30488/stream", "song_42_higher"),
            MusicPlaybackService.LoadErrorTarget("http://localhost:30488/stream", "http://localhost:30488/stream", "song_42_higher"),
            MusicPlaybackService.LoadErrorTarget("http://[::1]:30488/stream", "http://[::1]:30488/stream", "song_42_higher"),
            MusicPlaybackService.LoadErrorTarget("file:///storage/emulated/0/music/a.flac", "file:///storage/emulated/0/music/a.flac", "song_42_higher"),
            MusicPlaybackService.LoadErrorTarget("content://media/external/audio/media/9", "content://media/external/audio/media/9", "song_42_higher"),
            MusicPlaybackService.LoadErrorTarget(
                "${MusicPlaybackService.LOCAL_CACHE_SYNTHETIC_URL_PREFIX}song_42_higher",
                "${MusicPlaybackService.LOCAL_CACHE_SYNTHETIC_URL_PREFIX}song_42_higher",
                "song_42_higher"
            ),
            MusicPlaybackService.LoadErrorTarget("https://cdn.example.net/redirect", "http://127.0.0.1:30488/local", "song_42_higher")
        )
        for (t in protectedTargets) {
            val (expected, actual) = delayFor(t, error = err404)
            assertEquals("Protected target ${t.requestUrl} -> ${t.redirectedUrl} must stay on default policy", expected, actual)
        }
    }

    @OptIn(UnstableApi::class)
    @Test
    fun rejectedSingleFileAudioFailsFastOnceAndStopsAfterReplacementFails() {
        val target = MusicPlaybackService.LoadErrorTarget(
            requestUrl = "https://cdn.example.net/audio/track",
            redirectedUrl = "https://cdn.example.net/audio/track",
            cacheKey = "song_42_higher"
        )
        val policy = MusicPlaybackService.RejectedSingleFileAudioLoadErrorHandlingPolicy(extractTarget = { target })

        // First 403 on reused stream: fail fast without Media3 retry, then allow single refresh.
        val first403 = httpStatusError(403)
        assertEquals(C.TIME_UNSET, policy.getRetryDelayMsFor(makeLoadErrorInfo(first403, errorCount = 1)))
        assertTrue(MusicPlaybackService.shouldInvalidateResolvedUrlOnError(first403))
        var reused = true
        assertTrue(BufferingRecovery.shouldRefresh(reused = reused, cacheKey = target.cacheKey, networkError = true))
        reused = false

        // Replacement URL also returns 403: fail fast without Media3 retry, and do not refresh again.
        val replacement403 = httpStatusError(403)
        assertEquals(C.TIME_UNSET, policy.getRetryDelayMsFor(makeLoadErrorInfo(replacement403, errorCount = 1)))
        assertFalse(BufferingRecovery.shouldRefresh(reused = reused, cacheKey = target.cacheKey, networkError = true))
    }

    @Test
    fun startupAndPrefetchRespectCurrentStreamAndMobileData() {
        assertTrue(MusicPlaybackService.START_BUFFER_MS < 1000)
        assertTrue(MusicPlaybackService.STALL_BUFFER_MS >= 5000)
        assertEquals(3000000L, MusicPlaybackService.preloadDurationUs(true, false, false))
        assertTrue(MusicPlaybackService.preloadDurationUs(false, false, false) < 0)
        assertTrue(MusicPlaybackService.preloadDurationUs(true, true, false) < 0)
        assertTrue(MusicPlaybackService.preloadDurationUs(true, false, true) < 0)
        assertFalse(MusicPlaybackService.needsNewPreparation(true, true, false))
        assertTrue(MusicPlaybackService.needsNewPreparation(true, false, false))
        assertTrue(MusicPlaybackService.needsNewPreparation(true, true, true))
        assertTrue(MusicPlaybackService.needsNewPreparation(false, true, false))
    }

    @Test
    fun offlineSwitchKeepsTheRequestedTrackAndNeverWaitsForLocalFiles() = runBlocking {
        var connected = false
        var attempts = 0
        var waits = 0
        val url = MusicPlaybackService.resolveQueueTarget({ false }, { connected }, {
            waits++
            connected = true
        }) {
            if (++attempts == 1) { connected = false; null } else "fresh"
        }
        assertEquals("fresh", url)
        assertEquals(2, waits)
        assertEquals("local", MusicPlaybackService.resolveQueueTarget(
            { true }, { false }, { error("must not wait for network") }) { "local" })
    }

    @Test
    fun preparedNextRequiresExactCurrentInstanceAndQueue() {
        assertTrue(MusicPlaybackService.matchesPreparedNext("a", "a", "b", "b", "b", true))
        assertFalse(MusicPlaybackService.matchesPreparedNext("a", "a", "b", "b", "c", true))
        assertFalse(MusicPlaybackService.matchesPreparedNext("a", "a", "b", "b", "b", false))
        assertFalse(MusicPlaybackService.matchesPreparedNext("z", "a", "b", "b", "b", true))
        assertFalse(MusicPlaybackService.matchesPreparedNext("a", "a", "c", "b", "b", true))
    }

    @Test
    fun reconnectWaitsForNetworkAndRetriesOneTransientFailure() = runBlocking {
        val delays = mutableListOf<Long>()
        var tries = 0
        val fresh = MusicPlaybackService.resolveAfterReconnect({ delays.size >= 2 }, { delays.add(it) }) {
            if (++tries == 1) null else "fresh"
        }
        assertEquals("fresh", fresh)
        assertEquals(listOf(600L, 600L, 800L), delays)
        assertEquals(2, tries)
        tries = 0
        assertNull(MusicPlaybackService.resolveAfterReconnect({ true }, { error("unexpected retry") }) {
            tries++
            null
        })
        assertEquals(1, tries)
    }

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
    fun connectionLossAfterResolutionKeepsThePrefixAndLatestSeekUntilReconnect() = runBlocking {
        val key = "song_1_higher"
        val cached = mutableSetOf(key)
        var online = true
        val pending = BufferingRecovery.Pending(7, 252_000, 196_000, false, rejectPrevious = true)
        val fresh = "https://example.invalid/fresh"
        val check = BufferingRecovery.ReplacementCheck({ online }, { true })
        val first = MusicPlaybackService.resolveBeforeCacheEviction(key, {
            online = false // connection lost while waiting for the cache lock
            check.canEvict() && cached.remove(it)
        }) { fresh }
        assertNull(first)
        assertTrue(check.lostNetwork)
        assertTrue(key in cached)

        var latest = pending
        val retry = MusicPlaybackService.resolveAfterReconnect({ online }, {
            latest = latest.seek(226_000)
            online = true
        }) { fresh }
        val resumed = BufferingRecovery.ReplacementCheck({ online }, { true })
        assertEquals(fresh, MusicPlaybackService.resolveBeforeCacheEviction(key, {
            resumed.canEvict() && cached.remove(it)
        }) { retry })
        assertFalse(key in cached)
        assertEquals(226_000L, latest.forInstance(7)?.resumePosMs)
        assertTrue(latest.rejectPrevious)
    }

    @Test
    fun pauseOrTrackChangeDuringNetworkCheckDoesNotRemoveCachedAudio() {
        var generation = 7
        val check = BufferingRecovery.ReplacementCheck({ generation++; true }, { generation == 7 })
        assertFalse(check.canEvict())
        assertFalse(check.lostNetwork)
        assertFalse(check.canEvict())
        assertEquals(8, generation)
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
    fun syntheticPlaybackReadsOnlyDiskAndFailsClosedIfCacheDisappears() {
        val url = MusicPlaybackService.LOCAL_CACHE_SYNTHETIC_URL_PREFIX + "ext_qq_123"
        val key = "song_ext_qq_123_higher"
        var opens = 0
        val readOnly = DataSource.Factory {
            opens++
            PlaceholderDataSource.INSTANCE
        }
        assertNull(AudioCacheManager.cacheOnlySource("https://audio.example/song.mp3", key, readOnly))
        assertNull(AudioCacheManager.cacheOnlySource("local:///file.mp3", null, null))
        assertEquals(PlaceholderDataSource.INSTANCE, AudioCacheManager.cacheOnlySource(url, key, readOnly))
        for (invalid in listOf(null, "", AudioCacheManager.buildManualSourceNoCacheKey("123", 1))) {
            assertTrue(runCatching { AudioCacheManager.cacheOnlySource(url, invalid, readOnly) }.exceptionOrNull() is IOException)
        }
        assertTrue(runCatching { AudioCacheManager.cacheOnlySource(url, key, null) }.exceptionOrNull() is IOException)
        assertEquals(1, opens)
    }

    @Test
    fun cachedReplayDoesNotEvictACompletedPrewarmOrStartAnotherNetworkRequest() {
        val key = "song_120_higher"
        val url = MusicPlaybackService.LOCAL_CACHE_SYNTHETIC_URL_PREFIX + "120"
        val registry = AudioCacheManager.PrecachedPrefixRegistry(ttlMs = 60_000L, maxEntries = 2)
        registry.record(key, "https://cdn.example/audio.mp3", AudioCacheManager.NEXT_TRACK_PRECACHE_BYTES)
        assertFalse(registry.hasMismatchedPrefix(key, url))
        assertTrue(registry.hasMismatchedPrefix(key, "https://cdn.example/replacement.mp3"))
        assertFalse(AudioCacheManager.shouldStartNextTrackPrecache(true, key, url, false, 0L))
        assertEquals("", MusicPlaybackService.sanitizeSyncUrl(url))
        assertFalse(MusicPlaybackService.isRemoteCacheableHttpUrl(url))
        val plan = MusicPlaybackService.resolveNativeLoadCachePlan(
            songId = "120", url = url, requestedQuality = "higher", temporaryDowngrade = false,
            effectiveQuality = null, discardPartialRequested = true, defaultCacheKey = key
        )
        assertEquals(key, plan.customCacheKey)
        assertFalse(plan.discardPartialHighQualityCache)
        assertFalse(plan.writeResolvedUrlCache)
        assertFalse(plan.allowPlayedStreamWrite)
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

    @Test
    fun nextTrackPrecacheGateRespectsWifiNoCacheKeysAndExistingCoverage() {
        val remoteUrl = "https://cdn.example.invalid/track-next.mp3"
        assertTrue(
            AudioCacheManager.shouldStartNextTrackPrecache(
                allowsExtraPreload = true,
                cacheKey = "song_1001_higher",
                rawUrl = remoteUrl,
                alreadyComplete = false,
                alreadyCachedPrefixBytes = 0L
            )
        )
        // Metered / data-saver / power-save / slow-net (allowsExtraPreload=false) -> blocked
        assertFalse(
            AudioCacheManager.shouldStartNextTrackPrecache(
                allowsExtraPreload = false,
                cacheKey = "song_1001_higher",
                rawUrl = remoteUrl,
                alreadyComplete = false,
                alreadyCachedPrefixBytes = 0L
            )
        )
        // Local, loopback, or no-cache keys -> blocked
        for (badUrl in listOf(
            "http://127.0.0.1:30488/local-file?path=a.mp3",
            "http://localhost:30488/selfhosted/stream",
            "local:///storage/emulated/0/Music/a.mp3",
            "content://media/external/audio/media/1",
            ""
        )) {
            assertFalse(
                "must block $badUrl",
                AudioCacheManager.shouldStartNextTrackPrecache(
                    allowsExtraPreload = true,
                    cacheKey = "song_1001_higher",
                    rawUrl = badUrl,
                    alreadyComplete = false,
                    alreadyCachedPrefixBytes = 0L
                )
            )
        }
        assertFalse(
            AudioCacheManager.shouldStartNextTrackPrecache(
                allowsExtraPreload = true,
                cacheKey = AudioCacheManager.buildTemporaryDowngradeNoCacheKey("1001", "standard"),
                rawUrl = remoteUrl,
                alreadyComplete = false,
                alreadyCachedPrefixBytes = 0L
            )
        )
        assertFalse(
            AudioCacheManager.shouldStartNextTrackPrecache(
                allowsExtraPreload = true,
                cacheKey = AudioCacheManager.buildManualSourceNoCacheKey("1001", 7),
                rawUrl = remoteUrl,
                alreadyComplete = false,
                alreadyCachedPrefixBytes = 0L
            )
        )
        // Already complete or already >= targetBytes -> skip
        assertFalse(
            AudioCacheManager.shouldStartNextTrackPrecache(
                allowsExtraPreload = true,
                cacheKey = "song_1001_higher",
                rawUrl = remoteUrl,
                alreadyComplete = true,
                alreadyCachedPrefixBytes = 0L
            )
        )
        assertFalse(
            AudioCacheManager.shouldStartNextTrackPrecache(
                allowsExtraPreload = true,
                cacheKey = "song_1001_higher",
                rawUrl = remoteUrl,
                alreadyComplete = false,
                alreadyCachedPrefixBytes = AudioCacheManager.NEXT_TRACK_PRECACHE_BYTES
            )
        )
    }

    @Test
    fun precachedPrefixRegistryTracksExactUrlMatchesDetectsMismatchesAndRespectsTtl() {
        var nowMs = 5_000_000L
        val registry = AudioCacheManager.PrecachedPrefixRegistry(ttlMs = 300_000L, maxEntries = 2) { nowMs }
        val urlA = "https://cdn.example.invalid/song-a-320k.mp3"
        val urlB = "https://cdn.example.invalid/song-a-flac.flac"

        // Undersized writes below MIN_PRECACHE_READY_BYTES are ignored
        registry.record("song_1_higher", urlA, AudioCacheManager.MIN_PRECACHE_READY_BYTES - 1L)
        assertFalse(registry.isValidPrefix("song_1_higher"))

        // Valid write matches exact URL and flags mismatched URLs so different streams are never spliced
        registry.record("song_1_higher", urlA, AudioCacheManager.NEXT_TRACK_PRECACHE_BYTES)
        assertTrue(registry.isValidPrefix("song_1_higher"))
        assertTrue(registry.isValidPrefix("song_1_higher", urlA))
        assertFalse(registry.isValidPrefix("song_1_higher", urlB))
        assertFalse(registry.hasMismatchedPrefix("song_1_higher", urlA))
        assertTrue(registry.hasMismatchedPrefix("song_1_higher", urlB))

        // TTL expiration clears validity & mismatch
        nowMs += 300_000L
        assertFalse(registry.isValidPrefix("song_1_higher"))
        assertFalse(registry.hasMismatchedPrefix("song_1_higher", urlB))

        // Capacity bound evicts oldest entry
        registry.record("song_1_higher", urlA, AudioCacheManager.NEXT_TRACK_PRECACHE_BYTES)
        registry.record("song_2_higher", "https://cdn.example.invalid/2.mp3", AudioCacheManager.NEXT_TRACK_PRECACHE_BYTES)
        registry.record("song_3_higher", "https://cdn.example.invalid/3.mp3", AudioCacheManager.NEXT_TRACK_PRECACHE_BYTES)
        assertFalse(registry.isValidPrefix("song_1_higher"))
        assertTrue(registry.isValidPrefix("song_2_higher"))
        assertTrue(registry.isValidPrefix("song_3_higher"))

        registry.invalidate("song_2_higher")
        assertFalse(registry.isValidPrefix("song_2_higher"))
        registry.clear()
        assertFalse(registry.isValidPrefix("song_3_higher"))
    }

    @Test
    fun precacheRegistryAndActiveHandleCancelBehaviorPreventCrossUrlSplicing() {
        val registry = AudioCacheManager.PrecachedPrefixRegistry(ttlMs = 300_000L, maxEntries = 8)
        val urlOld = "https://cdn.example.invalid/old.mp3"
        val urlNew = "https://cdn.example.invalid/new.flac"

        registry.record("song_88_higher", urlOld, 512L * 1024L)
        assertTrue(registry.isValidPrefix("song_88_higher", urlOld))
        assertFalse(registry.isValidPrefix("song_88_higher", urlNew))
        assertTrue(registry.hasMismatchedPrefix("song_88_higher", urlNew))

        // 覆盖写入新 URL 后旧不匹配状态自动解除
        registry.record("song_88_higher", urlNew, 768L * 1024L)
        assertTrue(registry.isValidPrefix("song_88_higher", urlNew))
        assertFalse(registry.hasMismatchedPrefix("song_88_higher", urlNew))
        assertTrue(registry.hasMismatchedPrefix("song_88_higher", urlOld))

        // 活跃预缓存句柄取消时立即触发网络回调且幂等
        var cancelCalls = 0
        val handle = AudioCacheManager.ActivePrecacheHandle { cancelCalls++ }
        assertFalse(handle.cancelled.get())
        handle.cancel()
        handle.cancel()
        assertTrue(handle.cancelled.get())
        assertEquals(1, cancelCalls)
    }
}
