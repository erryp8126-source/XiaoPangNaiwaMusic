package com.xiaopang.naiwamusic.player

import androidx.media3.common.PlaybackException
import com.xiaopang.naiwamusic.server.MusicUnblockEngine
import com.xiaopang.naiwamusic.server.NeteaseApiClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Test

class BufferingRecoveryTest {
    @Test fun shortenOnlyFirstMidstreamRemoteStall() {
        assertEquals(8_000L, BufferingRecovery.timeoutMs(true, 3000, false, true))
        assertEquals(10_000L, BufferingRecovery.timeoutMs(false, 3000, false, true))
        assertEquals(10_000L, BufferingRecovery.timeoutMs(true, 0, false, true))
        assertEquals(10_000L, BufferingRecovery.timeoutMs(true, 3000, true, true))
        assertEquals(10_000L, BufferingRecovery.timeoutMs(true, 3000, false, false))
    }

    @Test fun timedOutReadReopensOriginalOnceWithoutDiscardingPrefix() {
        val url = "https://cdn.example.org/file.wav"
        val key = "song_42_higher"
        for (fresh in listOf(null, "", url)) {
            assertEquals(url, BufferingRecovery.resolveStall(fresh, url, key, 3000, true) {
                error("must keep the existing cache")
            })
        }
        assertFalse(BufferingRecovery.shouldRefresh(false, key, true))
        var evictions = 0
        val replacement = url + "?fresh=1"
        fun replace(evictionOk: Boolean) = BufferingRecovery.resolveStall(replacement, url, key, 3000, true) {
            MusicPlaybackService.resolveBeforeCacheEviction(key, { evictions++; evictionOk }) { replacement }
        }
        assertEquals(replacement, replace(true))
        assertNull(replace(false))
        assertEquals(2, evictions)
    }

    @Test fun stallFallbackExcludesRejectedStartupAndSpecialCacheCases() {
        fun attempt(allowed: Boolean = true, pos: Long = 3000L, key: String = "song_42_higher",
                    url: String = "https://cdn.example.org/file.wav") =
            BufferingRecovery.resolveStall(null, url, key, pos, allowed) { null }
        assertNull(attempt(allowed = false))
        assertNull(attempt(pos = 0))
        assertNull(attempt(key = ""))
        assertNull(attempt(key = "song_42_higher_economy"))
        assertNull(attempt(key = AudioCacheManager.buildTemporaryDowngradeNoCacheKey("42", "standard")))
        assertNull(attempt(url = "file:///music.wav"))
        assertNull(attempt(url = "http://127.0.0.1/audio.wav"))
    }

    @Test fun audioOutputRetriesOnlyTheFirstInitializationFailureOfEachPlay() {
        val retry = MusicPlaybackService.AudioOutputRetry()
        val attempts = mutableListOf<Int>()
        fun start(instance: Int) = retry.tryPrepare(
            instance, PlaybackException.ERROR_CODE_AUDIO_TRACK_INIT_FAILED,
            0L, true, { true }, { attempts.add(instance) }
        )
        assertFalse(start(0))
        assertTrue(start(5))
        assertFalse(start(5))
        assertTrue(start(-6))
        assertFalse(start(-6))
        assertEquals(listOf(5, -6), attempts)
    }

    @Test fun audioOutputRetrySkipsPauseSupersessionAndAlreadyStartedPlayback() {
        val retry = MusicPlaybackService.AudioOutputRetry()
        val init = PlaybackException.ERROR_CODE_AUDIO_TRACK_INIT_FAILED
        assertFalse(retry.tryPrepare(7, init, 0, false, { error("paused") }, { fail() }))
        assertFalse(retry.tryPrepare(7, init, 0, true, { false }, { fail() }))
        assertFalse(retry.tryPrepare(7, init, 6500, true, { error("mid-track") }, { fail() }))
        assertTrue(retry.tryPrepare(7, init, 0, true, { true }, {}))
    }

    @Test fun audioOutputRetryDoesNotMaskNetworkDecodeOrOutputWriteErrors() {
        val retry = MusicPlaybackService.AudioOutputRetry()
        for (code in listOf(
            PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS,
            PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT,
            PlaybackException.ERROR_CODE_DECODING_FAILED,
            PlaybackException.ERROR_CODE_AUDIO_TRACK_WRITE_FAILED
        )) {
            assertFalse(retry.tryPrepare(5, code, 0, true, { error("unrelated failure") }, { fail() }))
        }
    }

    @Test fun audioOutputRetryIsBoundedEvenIfPreparationThrowsOrReenters() {
        val retry = MusicPlaybackService.AudioOutputRetry()
        val init = PlaybackException.ERROR_CODE_AUDIO_TRACK_INIT_FAILED
        assertFalse(retry.tryPrepare(9, init, 0, true, { true }) {
            assertFalse(retry.tryPrepare(9, init, 0, true, { true }, { fail() }))
            throw IllegalStateException("released")
        })
        assertFalse(retry.tryPrepare(9, init, 0, true, { true }, { fail() }))
    }

    @Test fun switchPauseMatchesOnlyTheOutgoingInstanceWhileForegrounded() {
        val pending = MusicPlaybackService.SwitchPause(7, "A", "B")
        assertTrue(pending.appliesTo(7, "A", foreground = true, paused = false))
        assertTrue(pending.copy(instanceId = -12).appliesTo(-12, "A", true, false))
        assertFalse(pending.appliesTo(8, "B", true, false))
        assertFalse(pending.appliesTo(9, "A", true, false))
        assertFalse(pending.appliesTo(7, "B", true, false))
        assertFalse(pending.appliesTo(7, "A", false, false))
        assertFalse(pending.appliesTo(7, "A", true, true))
        assertFalse(pending.copy(instanceId = 0).appliesTo(0, "A", true, false))
        assertFalse(pending.copy(songId = "").appliesTo(7, "", true, false))
        assertFalse(pending.copy(targetId = "A").appliesTo(7, "A", true, false))
        assertFalse(pending.copy(targetId = "  ").appliesTo(7, "A", true, false))
    }

    @Test fun bridgeDoesNotAttachTheOldPositionToANewSongOrReplay() {
        val first = BufferingRecovery.Progress(7, "old", 1.369, 170.04, true)
        assertSame(first, first.forTrack(7, "old"))
        assertEquals(BufferingRecovery.Progress(8, "new"), first.forTrack(8, "new"))
        assertEquals(0.0, first.forTrack(8, "old").position, 0.0)
        assertEquals(0.0, first.forTrack(7, "new").duration, 0.0)
        assertFalse(first.forTrack(8, "old").playing)
    }

    @Test fun pauseWhileResolvingSelectsOnlyTheNewSongInTheSameSession() {
        val queue = listOf("old", "new", "third")
        fun select(song: String, instance: Int = 7, paused: Boolean = true) =
            MusicPlaybackService.pausedSelectionIndex(7, instance, paused, "old", song, queue)
        assertEquals(1, select("new"))
        assertEquals(-1, select("new", instance = 8))
        assertEquals(-1, select("new", paused = false))
        assertEquals(-1, select("old"))
        assertEquals(-1, select("removed"))
        assertEquals(-1, select(""))
    }

    private val migu = "https://app.pd.nf.migu.cn/MIGUM3.0/v1.0/content/sub/listenSong.do" +
        "?copyrightId=abc&contentId=456&toneFlag=HQ&resourceType=2"
    private val original = "https://m7.music.126.net/original.mp3"

    @Test fun pauseDuringCacheCheckKeepsSelectionAndLastSeekWithoutStartingPlayback() {
        val state = BufferingRecovery.Preparation()
        val selection = state.begin(7, 12000)
        assertTrue(state.seek(7, 179000))
        assertTrue(state.seek(7, 61000))
        assertFalse(state.seek(6, 0))
        assertEquals(61000L, state.position(7))
        val result = requireNotNull(state.finish(selection, 7, paused = true))
        assertEquals(61000L, result.positionMs)
        assertFalse(result.autoplay)
        assertNull(state.finish(selection, 7, paused = false))
        assertNull(state.position(7))
    }

    @Test fun delayedCacheCheckCannotSupersedeNewSelectionOrStop() {
        val state = BufferingRecovery.Preparation()
        val old = state.begin(4)
        val replay = state.begin(4, 5000)
        assertNull(state.finish(old, 4, paused = false))
        val current = state.begin(-2, 9000)
        assertNull(state.finish(replay, -2, paused = false))
        assertTrue(requireNotNull(state.finish(current, -2, paused = false)).autoplay)
        val stopped = state.begin(10)
        state.cancel()
        assertNull(state.finish(stopped, 10, paused = false))
    }

    @Test fun nativeStartupGetsOneRetryWithoutDuplicatingRendererStartup() {
        fun retry(native: Boolean = true, loaded: Boolean = false, remote: Boolean = true,
                  playing: Boolean = true, retried: Boolean = false) =
            BufferingRecovery.needsNativeStartupRetry(native, loaded, remote, playing, retried)
        assertTrue(retry())
        assertFalse(retry(native = false))
        assertFalse(retry(loaded = true))
        assertFalse(retry(remote = false))
        assertFalse(retry(playing = false))
        assertFalse(retry(retried = true))
    }

    @Test fun errorBeforeSeekReadyRestoresRequestedTimeIncludingZero() {
        val seeks = BufferingRecovery.Seeks()
        val old = seeks.begin(8, 179000)
        assertNull(seeks.confirm(8, false, old))
        assertEquals(179000L, seeks.position(8, 0, 23000))
        val start = seeks.begin(8, 0)
        assertNull(seeks.confirm(8, true, old))
        val pos = seeks.position(8, 179000, 180000)
        assertEquals(0L, MusicPlaybackService.interruptedAudioResumePosition(pos, true, true))
        assertNull(MusicPlaybackService.interruptedAudioResumePosition(pos, false, true))
        assertNull(MusicPlaybackService.interruptedAudioResumePosition(pos, true, false))
        assertEquals(0L, seeks.confirm(8, true, start))
        assertNull(seeks.confirm(8, true))
        assertEquals(2000L, seeks.position(8, 2000))
    }

    @Test fun delayedSeekCannotAcknowledgeAnotherSongOrRepeatedGesture() {
        val seeks = BufferingRecovery.Seeks()
        val first = seeks.begin(-1, 5000)
        val second = seeks.begin(-1, 5000)
        assertNull(seeks.confirm(-1, true, first))
        assertNull(seeks.confirm(-2, true, second))
        assertEquals(320L, seeks.position(-2, 320))
        val newest = seeks.begin(-2, 97000)
        assertNull(seeks.confirm(-2, true, second))
        assertEquals(97000L, seeks.confirm(-2, true, newest))
        val stopped = seeks.begin(-2, 33000)
        seeks.clear()
        assertNull(seeks.confirm(-2, true, stopped))
    }

    @Test fun reportOnlyKnownCompressedBitratesOrVerifiedEconomy() {
        assertEquals(320000, BufferingRecovery.compressedBitrate("audio/mpeg", 320000, false))
        assertEquals(192000, BufferingRecovery.compressedBitrate("audio/mp4a-latm", 192000, false))
        assertEquals(128000, BufferingRecovery.compressedBitrate(null, -1, true))
        assertNull(BufferingRecovery.compressedBitrate("audio/mpeg", -1, false))
        assertNull(BufferingRecovery.compressedBitrate("audio/flac", 320000, false))
    }

    @Test fun seekStallOnlyWhilePlayingSameRemoteAudio() {
        fun eligible(play: Boolean = true, stall: Boolean = true, loaded: Boolean = true,
                     online: Boolean = true, tried: Boolean = false, pos: Long = 179000,
                     buffer: Long = 0, key: String? = "song_233882_high", podcast: Boolean = false,
                     bitrate: Int = 320000) =
            BufferingRecovery.canSwitch(play, stall, loaded, online, tried, pos, buffer, key, podcast, bitrate)
        assertTrue(eligible())
        assertFalse(eligible(play = false))
        assertFalse(eligible(stall = false))
        assertFalse(eligible(loaded = false))
        assertFalse(eligible(online = false))
        assertFalse(eligible(tried = true))
        assertFalse(eligible(pos = 0))
        assertFalse(eligible(buffer = 2000))
        assertFalse(eligible(key = null))
        assertFalse(eligible(key = "song_233882_high_economy"))
        assertFalse(eligible(podcast = true))
        assertFalse(eligible(bitrate = 128000))
    }

    @Test fun onlyMatchingRecordingAfterSuccessfulProbe() {
        fun resolve(url: String, enabled: Boolean = true, success: Boolean = true) =
            BufferingRecovery.resolve(url, "233882", 266547, enabled, { error("wrong provider") }) { success }
        val track = requireNotNull(resolve(migu))
        assertEquals(migu.replace("toneFlag=HQ", "toneFlag=PQ"), track.url)
        assertEquals(128000, track.bitrate)
        assertNull(resolve(track.url))
        assertNull(resolve(migu, enabled = false))
        assertNull(resolve(migu, success = false))
        assertNull(resolve(migu + "&toneFlag=HQ"))
        assertNull(resolve(migu.replace("migu.cn", "migu.cn.example.org")))
        assertNull(resolve(migu.replace("https:", "http:")))
    }

    @Test fun rejectTrialWrongSongAndFakeQuality() {
        fun resolve(id: Int = 233882, time: Int = 266547, trial: String = "null",
                    br: Int = 128000, url: String = "https://m7.music.126.net/standard.mp3") =
            BufferingRecovery.resolve(original, "233882", 266547, false, {
                val body = """{"data":[{"id":$id,"url":"$url","time":$time,"br":$br,"freeTrialInfo":$trial}]}"""
                BufferingRecovery.standardTrack(NeteaseApiClient.ApiResponse(200, body), "233882", 266547)
            }) { true }
        assertNotNull(resolve())
        assertNull(resolve(id = 999))
        assertNull(resolve(time = 52000))
        assertNull(resolve(trial = "{}"))
        assertNull(resolve(br = 320000))
        assertNull(resolve(url = original))
        assertNull(resolve(url = "file:///tmp/song.mp3"))
    }

    @Test fun requireSeekableFullLengthLowBitrateResponse() {
        fun verify(total: String, status: Int = 206, range: String = "2864000-2872191", size: Int = 8192): Boolean {
            val engine = MusicUnblockEngine(customProbeExecutor = { req ->
                assertEquals("bytes=2864000-2872191", req.header("Range"))
                Response.Builder().request(req).protocol(Protocol.HTTP_1_1).code(status).message("test")
                    .header("Content-Type", "audio/mpeg").header("Content-Range", "bytes $range/$total")
                    .body(ByteArray(size).toResponseBody()).build()
            })
            return engine.checkAudioUrlReachable(original, 266547, 128000,
                strictProbeEndpoint = true, economyPositionMs = 179000)
        }
        assertTrue(verify("4265902"))
        assertFalse(verify("4265902", 200))
        assertFalse(verify("4265902", range = "0-8191"))
        assertFalse(verify("4265902", size = 128))
        assertFalse(verify("10664439"))
        assertFalse(verify("832000"))
        assertFalse(verify("*"))
    }

    @Test fun temporaryStreamGetsOnlyOneFreshResolution() {
        val key = "song_ext_migu_456_higher"
        val lower = BufferingRecovery.recoveryKey(key, economy = true, reuse = false)
        assertEquals(lower, BufferingRecovery.recoveryKey(lower, economy = false, reuse = true))
        assertTrue(BufferingRecovery.shouldRefresh(false, lower, true))
        assertTrue(BufferingRecovery.shouldRefresh(true, key, true))
        assertFalse(BufferingRecovery.shouldRefresh(false, lower, false))
        val normal = BufferingRecovery.recoveryKey(lower, economy = false, reuse = false)
        assertEquals(key, normal)
        assertFalse(BufferingRecovery.shouldRefresh(false, normal, true))
        assertNull(AudioCacheManager.offlineSongId(lower))
        assertEquals("ext_migu_456", AudioCacheManager.offlineSongId(normal))
        assertEquals("233882", AudioCacheManager.offlineSongId("song_233882_higher"))
        assertNull(AudioCacheManager.offlineSongId("song_"))
    }

    @Test fun latestSeekSurvivesPauseAndCannotAffectAnotherInstance() {
        val pending = BufferingRecovery.Pending(42, 266547, 179000, false)
        val updated = pending.seek(90000).seek(123456)
        assertEquals(123456L, updated.forInstance(42)?.resumePosMs)
        assertNull(updated.forInstance(43))
        assertEquals(0L, pending.seek(-1).resumePosMs)
        assertEquals(266297L, pending.seek(300000).resumePosMs)
        assertEquals(179000L, pending.resumePosMs)
    }

    @Test fun failedRefreshDoesNotResurrectStaleVerifiedLink() {
        val calls = java.util.concurrent.atomic.AtomicInteger()
        val engine = MusicUnblockEngine(customSourceRunner = {
            val n = calls.incrementAndGet()
            if (n == 2) null else MusicUnblockEngine.UnblockResult("$original?attempt=$n", platform = it)
        })
        fun get(force: Boolean = false) = engine.unblock("233882", "下一个天亮", "郭静", listOf("migu"),
            expectedDurationMs = 266547, forceRefresh = force)
        assertEquals("$original?attempt=1", get()?.url)
        assertTrue(get()?.fromCache == true)
        assertNull(get(true))
        assertEquals("$original?attempt=3", get()?.url)
    }

    @Test fun resolvedUrlCacheIsolatesSourceQualityAccountAndBlocksStaleEpochWrites() {
        var now = 1_000L
        val cache = MusicPlaybackService.ResolvedUrlCache(ttlMs = 60_000L, maxEntries = 8, clockMs = { now })
        val accA = MusicPlaybackService.accountCacheFingerprint("MUSIC_U=alpha;")
        val accB = MusicPlaybackService.accountCacheFingerprint("MUSIC_U=beta;")
        val guest = MusicPlaybackService.accountCacheFingerprint("   ")
        assertEquals("guest", guest)
        assertEquals(12, accA.length)
        assertNotEquals(accA, accB)

        val epoch0 = cache.currentEpoch()
        assertTrue(cache.putIfEpochMatches(epoch0, "1001", "higher", "https://m7.music.126.net/a.mp3", "netease", accA))
        assertEquals("https://m7.music.126.net/a.mp3", cache.get("1001", "higher", "netease", accA))
        assertNull(cache.get("1001", "higher", "external", accA))
        assertNull(cache.get("1001", "lossless", "netease", accA))
        assertNull(cache.get("1001", "higher", "netease", accB))
        assertNull(cache.get("1001", "higher", "netease", guest))

        // invalidateSong("1001") must remove all 1001|* entries without touching "10010|*"
        assertTrue(cache.putIfEpochMatches(epoch0, "10010", "higher", "https://m7.music.126.net/other.mp3", "netease", accA))
        assertTrue(cache.putIfEpochMatches(epoch0, "1001", "lossless", "https://m7.music.126.net/fl.mp3", "external", accB))
        cache.invalidateSong("1001")
        assertNull(cache.get("1001", "higher", "netease", accA))
        assertNull(cache.get("1001", "lossless", "external", accB))
        assertEquals("https://m7.music.126.net/other.mp3", cache.get("10010", "higher", "netease", accA))

        // clear() bumps epoch and rejects delayed writes from prior account/quality/queue snapshot
        cache.clear()
        assertNotEquals(epoch0, cache.currentEpoch())
        assertFalse(cache.putIfEpochMatches(epoch0, "1001", "higher", "https://m7.music.126.net/stale.mp3", "netease", accA))
        assertNull(cache.get("1001", "higher", "netease", accA))
        assertTrue(cache.putIfEpochMatches(cache.currentEpoch(), "1001", "higher", "https://m7.music.126.net/fresh.mp3", "netease", accB))
        assertEquals("https://m7.music.126.net/fresh.mp3", cache.get("1001", "higher", "netease", accB))

        // TTL expiry
        now += 60_000L
        assertNull(cache.get("1001", "higher", "netease", accB))
    }

    @Test fun secondPrefetchGuardsRejectAllUnsafeOrRedundantCases() {
        val a = MusicPlaybackService.PrefetchTrackMeta("1001", "netease", "")
        val b = MusicPlaybackService.PrefetchTrackMeta("1002", "netease", "")
        val c = MusicPlaybackService.PrefetchTrackMeta("1003", "netease", "")
        val queue = listOf(a, b, c)

        fun pick(
            q: List<MusicPlaybackService.PrefetchTrackMeta> = queue,
            curIdx: Int = 0,
            curId: String = "1001",
            firstIdx: Int = 1,
            firstId: String = "1002",
            mode: Int = 0,
            fm: Boolean = false,
            stopAfter: Boolean = false,
            paused: Boolean = false,
            playing: Boolean = true,
            buffering: Boolean = false,
            transitioning: Boolean = false,
            online: Boolean = true,
            metered: Boolean = false,
            restrictData: Boolean = false,
            durMs: Long = 200_000L,
            posMs: Long = 10_000L,
            hasUrl: Boolean = false,
            hasDisk: Boolean = false
        ) = MusicPlaybackService.selectSecondPrefetchTarget(
            q, curIdx, curId, firstIdx, firstId, mode, fm, stopAfter,
            paused, playing, buffering, transitioning, online, metered, restrictData,
            durMs, posMs, { hasUrl }, { hasDisk }
        )

        assertEquals(c, pick())
        assertEquals(c, pick(durMs = 0L, posMs = 50_000L)) // unknown duration allowed
        assertEquals(c, pick(durMs = 112_001L, posMs = 100_000L)) // >12s remaining
        assertNull(pick(durMs = 112_000L, posMs = 100_000L)) // exact 12s remaining skipped
        assertNull(pick(q = listOf(a, b))) // queue size < 3
        assertNull(pick(q = listOf(a, b, a))) // duplicate of current
        assertNull(pick(q = listOf(a, b, b))) // duplicate of first next
        assertNull(pick(firstIdx = 2, firstId = "1003")) // B skipped forward
        assertNull(pick(mode = 1)) // single loop
        assertNull(pick(mode = 2)) // shuffle
        assertNull(pick(mode = 3)) // intelligence
        assertNull(pick(fm = true))
        assertNull(pick(stopAfter = true))
        assertNull(pick(paused = true))
        assertNull(pick(playing = false))
        assertNull(pick(buffering = true))
        assertNull(pick(transitioning = true))
        assertNull(pick(online = false))
        assertNull(pick(metered = true))
        assertNull(pick(restrictData = true))
        assertNull(pick(hasUrl = true))
        assertNull(pick(hasDisk = true))
        assertNull(pick(q = listOf(a, b, c.copy(isPodcast = true))))
        assertNull(pick(q = listOf(a, b, c.copy(url = "https://cdn.example.net/pre.mp3"))))
        assertNull(pick(q = listOf(a, b, c.copy(source = "external"))))
        assertNull(pick(q = listOf(a, b, c.copy(source = "bilibili"))))
        assertNull(pick(q = listOf(a, b, c.copy(id = "ext_migu_1003"))))
    }

    @Test fun serialTwoStepPrefetchCachesSecondOnlyAfterFirstAndDropsStaleOrTrialResults() = kotlinx.coroutines.runBlocking {
        val events = mutableListOf<String>()
        val cache = MusicPlaybackService.ResolvedUrlCache(ttlMs = 60_000L)
        val epoch = cache.currentEpoch()
        val acc = MusicPlaybackService.accountCacheFingerprint("MUSIC_U=user1;")

        // Happy path: A -> B queued -> delay -> C official-only cached -> B -> C hits cache
        val ok = MusicPlaybackService.runTwoStepSequentialPrefetch(
            prepareFirst = { events.add("queue-B"); true },
            waitBeforeSecond = { events.add("delay-300ms") },
            stillEligibleForSecond = { true },
            resolveSecondOfficialOnly = {
                events.add("resolve-C-official")
                val url = MusicPlaybackService.parseVerifiedOfficialUrl(
                    """{"data":[{"url":"https://m8.music.126.net/full-c.mp3","time":210000,"freeTrialInfo":null}]}""",
                    210_000L
                )
                assertNotNull(url)
                assertTrue(cache.putIfEpochMatches(epoch, "1003", "higher", url!!, "netease", acc))
            }
        )
        assertTrue(ok)
        assertEquals(listOf("queue-B", "delay-300ms", "resolve-C-official"), events)
        assertEquals("https://m8.music.126.net/full-c.mp3", cache.get("1003", "higher", "netease", acc))

        // Trial response for C is rejected and never cached
        assertNull(
            MusicPlaybackService.parseVerifiedOfficialUrl(
                """{"data":[{"url":"https://m8.music.126.net/trial.mp3","time":30000,"freeTrialInfo":{"start":0,"end":30}}]}""",
                210_000L
            )
        )
        assertNull(
            MusicPlaybackService.parseVerifiedOfficialUrl(
                """{"data":[{"url":"https://m8.music.126.net/short.mp3","time":45000}]}""",
                210_000L
            )
        )

        // Rapid switch / cancel during wait prevents second resolution completely
        events.clear()
        var checks = 0
        val aborted = MusicPlaybackService.runTwoStepSequentialPrefetch(
            prepareFirst = { events.add("queue-B"); true },
            waitBeforeSecond = { events.add("delay-300ms") },
            stillEligibleForSecond = { ++checks == 1 },
            resolveSecondOfficialOnly = { events.add("MUST_NOT_RUN") }
        )
        assertFalse(aborted)
        assertEquals(listOf("queue-B", "delay-300ms"), events)

        // Failed B preparation skips C completely
        events.clear()
        val firstFailed = MusicPlaybackService.runTwoStepSequentialPrefetch(
            prepareFirst = { events.add("queue-B-fail"); false },
            waitBeforeSecond = { events.add("MUST_NOT_WAIT") },
            stillEligibleForSecond = { true },
            resolveSecondOfficialOnly = { events.add("MUST_NOT_RUN") }
        )
        assertFalse(firstFailed)
        assertEquals(listOf("queue-B-fail"), events)
    }

    @Test fun nextTrackPrefetchGateDefersWhileStartingAndPreservesForceRefreshWithoutDuplicates() {
        val gate = MusicPlaybackService.NextTrackPrefetchGate()
        val READY = androidx.media3.common.Player.STATE_READY
        val BUFFERING = androidx.media3.common.Player.STATE_BUFFERING
        val IDLE = androidx.media3.common.Player.STATE_IDLE

        // 1) Defers while BUFFERING / IDLE / transitioning / !playWhenReady
        val d1 = gate.request(false, true, false, false, BUFFERING, true, false, false)
        assertEquals(MusicPlaybackService.PrefetchGateDecision.DEFER to false, d1)
        assertTrue(gate.hasDeferredRequest)
        assertFalse(gate.hasDeferredForceRefresh)

        val d2 = gate.request(false, true, false, false, IDLE, true, false, false)
        assertEquals(MusicPlaybackService.PrefetchGateDecision.DEFER to false, d2)

        // 2) Stale forceRefresh=true arrives during transition & survives pause until READY
        val d3 = gate.request(true, true, false, true, READY, true, true, false)
        assertEquals(MusicPlaybackService.PrefetchGateDecision.DEFER to true, d3)
        assertTrue(gate.hasDeferredForceRefresh)

        val dPaused = gate.request(false, true, true, true, READY, false, false, false)
        assertEquals(MusicPlaybackService.PrefetchGateDecision.SKIP to false, dPaused)
        assertTrue(gate.hasDeferredForceRefresh)

        val dWaitPlay = gate.request(false, true, false, true, READY, false, false, false)
        assertEquals(MusicPlaybackService.PrefetchGateDecision.DEFER to true, dWaitPlay)

        // 3) First READY + playWhenReady + !transitioning consumes deferred forceRefresh once
        val run1 = gate.request(false, true, false, true, READY, true, false, false)
        assertEquals(MusicPlaybackService.PrefetchGateDecision.RUN to true, run1)
        assertFalse(gate.hasDeferredRequest)
        assertFalse(gate.hasDeferredForceRefresh)

        // Consecutive onIsPlayingChanged(true) / STATE_READY cannot duplicate request
        val run2 = gate.request(false, true, false, true, READY, true, false, false)
        assertEquals(MusicPlaybackService.PrefetchGateDecision.SKIP to false, run2)
        assertFalse(MusicPlaybackService.needsNewPreparation(inProgress = true, sameTarget = true, force = run2.second))

        // 4) Preserves already pre-queued non-stale next track even during temporary buffering
        val keepPrequeued = gate.request(false, true, false, true, BUFFERING, true, false, false)
        assertEquals(MusicPlaybackService.PrefetchGateDecision.SKIP to false, keepPrequeued)

        // 5) Local fast path (local:///) runs immediately without waiting for network readiness
        val localRun = gate.request(false, true, false, false, BUFFERING, true, true, true)
        assertEquals(MusicPlaybackService.PrefetchGateDecision.RUN to false, localRun)

        // 6) reset() clears deferred flags on track switch or repeat-one/stopAfterCurrent
        gate.request(true, true, false, false, BUFFERING, true, true, false)
        assertTrue(gate.hasDeferredForceRefresh)
        gate.reset()
        assertFalse(gate.hasDeferredRequest)
        assertFalse(gate.hasDeferredForceRefresh)

        // 7) Integration with reconcileNextTrack: stale edit during buffering discards old item, defers force=true, runs once on READY
        val events = mutableListOf<String>()
        MusicPlaybackService.reconcileNextTrack(
            sourceChanged = true, settingsChanged = false, preparedId = "b", nextId = "c", paused = false,
            clearLinks = { events.add("clear") },
            discardNext = { events.add("discard") },
            schedule = { force ->
                val (dec, effForce) = gate.request(force, true, false, false, BUFFERING, true, true, false)
                events.add("schedule:$dec:$effForce")
            }
        )
        assertEquals(listOf("discard", "clear", "schedule:DEFER:true"), events)
        val afterReady = gate.request(false, true, false, false, READY, true, false, false)
        assertEquals(MusicPlaybackService.PrefetchGateDecision.RUN to true, afterReady)
    }

    @Test fun disconnectedRecoveryDisplayAndToggleCancelInsteadOfCallingPlay() {
        // Reproduces recoverRemoteAudio(): exoPlayer.stop() -> STATE_IDLE (effectivelyPlaying=false),
        // isTransitioningTrack=true, userPaused=false, pausedRecoveryState != null.
        for (hasItem in listOf(true, false)) {
            val recoveringIdle = BufferingRecovery.ControlState(
                effectivelyPlaying = false,
                transitioning = true,
                userPaused = false,
                hasMediaItem = hasItem,
                hasPendingRecovery = true,
                hasPendingPreparation = false
            )
            assertTrue(recoveringIdle.showsPause)
            assertTrue(recoveringIdle.hasControllableTrack)
            assertTrue(recoveringIdle.shouldInterceptMediaPlayPauseToggle)
            assertEquals(BufferingRecovery.ControlAction.PAUSE, recoveringIdle.toggleAction(allowColdLaunch = true))
            assertEquals(BufferingRecovery.ControlAction.PAUSE, recoveringIdle.toggleAction(allowColdLaunch = false))
        }
    }

    @Test fun preparingWithoutMediaItemDistinguishesCancelResumeFromColdStart() {
        // During loadAndPrepare(discardPartial=true), exoPlayer.clearMediaItems() leaves hasMediaItem=false
        // while BufferingRecovery.Preparation holds the active ticket.
        val preparingActive = BufferingRecovery.ControlState(
            effectivelyPlaying = false,
            transitioning = true,
            userPaused = false,
            hasMediaItem = false,
            hasPendingRecovery = false,
            hasPendingPreparation = true
        )
        assertTrue(preparingActive.showsPause)
        assertTrue(preparingActive.hasControllableTrack)
        assertTrue(preparingActive.shouldInterceptMediaPlayPauseToggle)
        assertEquals(BufferingRecovery.ControlAction.PAUSE, preparingActive.toggleAction(allowColdLaunch = true))

        // After pausing during preparation (still no MediaItem), toggle must PLAY rather than cold-launch App.
        val preparingPaused = preparingActive.copy(transitioning = false, userPaused = true)
        assertFalse(preparingPaused.showsPause)
        assertTrue(preparingPaused.hasControllableTrack)
        assertFalse(preparingPaused.shouldInterceptMediaPlayPauseToggle)
        assertEquals(BufferingRecovery.ControlAction.PLAY, preparingPaused.toggleAction(allowColdLaunch = true))
    }

    @Test fun cancelledUnreadyLoadWithClearedMediaItemsFallsBackToOpenAppInsteadOfNoopPlay() {
        // cancelPendingLoadOnMainThread() clears media items, preparation, and recovery while retaining
        // historical currentSongId/currentPlayUrl metadata. Toggle must open the app instead of no-op play().
        val cancelledUnready = BufferingRecovery.ControlState(
            effectivelyPlaying = false,
            transitioning = false,
            userPaused = true,
            hasMediaItem = false,
            hasPendingRecovery = false,
            hasPendingPreparation = false
        )
        assertFalse(cancelledUnready.showsPause)
        assertFalse(cancelledUnready.hasControllableTrack)
        assertFalse(cancelledUnready.shouldInterceptMediaPlayPauseToggle)
        assertEquals(BufferingRecovery.ControlAction.OPEN_APP, cancelledUnready.toggleAction(allowColdLaunch = true))
        assertEquals(BufferingRecovery.ControlAction.PLAY, cancelledUnready.toggleAction(allowColdLaunch = false))
    }

    @Test fun normalPlayingPausedAndColdStartPreserveOriginalSemantics() {
        val playing = BufferingRecovery.ControlState(
            effectivelyPlaying = true,
            transitioning = false,
            userPaused = false,
            hasMediaItem = true,
            hasPendingRecovery = false,
            hasPendingPreparation = false
        )
        assertTrue(playing.showsPause)
        assertTrue(playing.hasControllableTrack)
        assertFalse(playing.shouldInterceptMediaPlayPauseToggle)
        assertEquals(BufferingRecovery.ControlAction.PAUSE, playing.toggleAction(allowColdLaunch = true))

        val paused = playing.copy(effectivelyPlaying = false, userPaused = true)
        assertFalse(paused.showsPause)
        assertTrue(paused.hasControllableTrack)
        assertFalse(paused.shouldInterceptMediaPlayPauseToggle)
        assertEquals(BufferingRecovery.ControlAction.PLAY, paused.toggleAction(allowColdLaunch = true))

        val coldStart = BufferingRecovery.ControlState(
            effectivelyPlaying = false,
            transitioning = false,
            userPaused = false,
            hasMediaItem = false,
            hasPendingRecovery = false,
            hasPendingPreparation = false
        )
        assertFalse(coldStart.showsPause)
        assertFalse(coldStart.hasControllableTrack)
        assertFalse(coldStart.shouldInterceptMediaPlayPauseToggle)
        assertEquals(BufferingRecovery.ControlAction.OPEN_APP, coldStart.toggleAction(allowColdLaunch = true))
        assertEquals(BufferingRecovery.ControlAction.PLAY, coldStart.toggleAction(allowColdLaunch = false))
    }

    @Test fun mainThreadCancelDuringWaitingRecoveryPreemptsQueuedRecoveryCompletion() {
        // Simulate main-looper FIFO queue where a recovery completion runnable is already queued
        // ahead of a main-thread cancel (ACTION_PLAY_PAUSE / KEYCODE_MEDIA_PLAY_PAUSE / overlay toggle).
        val pending = BufferingRecovery.Pending(
            instanceId = 21,
            expectedDurationMs = 180_000L,
            resumePosMs = 64_000L,
            forceAlternate = false,
            rejectPrevious = false
        )
        var userPaused = false
        var generation = 7
        var startedByRecovery = false
        val mainQueue = ArrayDeque<() -> Unit>()

        // Recovery coroutine posts completion runnable onto main queue first.
        val snapshotGen = generation
        mainQueue.addLast {
            val applyPos = BufferingRecovery.resolveRecoveryApplyPosition(
                pending = pending,
                expectedInstanceId = 21,
                currentInstanceId = 21,
                expectedSongId = "song_21",
                currentSongId = "song_21",
                expectedGeneration = snapshotGen,
                currentGeneration = generation,
                userPaused = userPaused
            )
            if (applyPos != null) {
                startedByRecovery = true
            }
        }

        // Main thread receives cancel while waiting in IDLE recovery.
        val waitingState = BufferingRecovery.ControlState(
            effectivelyPlaying = false,
            transitioning = true,
            userPaused = false,
            hasMediaItem = false,
            hasPendingRecovery = true,
            hasPendingPreparation = false
        )
        // Non-main-thread and cross-track SwitchPause must NEVER invoke the ExoPlayer state accessor.
        assertFalse(
            BufferingRecovery.shouldExecutePauseInline(
                onMainThread = false,
                isTrackSwitchPause = false
            ) { error("must not read ExoPlayer off main thread") }
        )
        assertFalse(
            BufferingRecovery.shouldExecutePauseInline(
                onMainThread = true,
                isTrackSwitchPause = true
            ) { error("must not read ExoPlayer for queued SwitchPause") }
        )
        assertFalse(
            BufferingRecovery.shouldExecutePauseInline(
                onMainThread = false,
                isTrackSwitchPause = true
            ) { error("must not read ExoPlayer off main thread for SwitchPause") }
        )

        // Main-thread user pause evaluates accessor at most once.
        var normalChecks = 0
        assertFalse(
            BufferingRecovery.shouldExecutePauseInline(
                onMainThread = true,
                isTrackSwitchPause = false
            ) {
                normalChecks++
                false
            }
        )
        assertEquals(1, normalChecks)

        var waitingChecks = 0
        assertTrue(
            BufferingRecovery.shouldExecutePauseInline(
                onMainThread = true,
                isTrackSwitchPause = false
            ) {
                waitingChecks++
                waitingState.shouldInterceptMediaPlayPauseToggle
            }
        )
        assertEquals(1, waitingChecks)

        // Inline cancel executes before the queued recovery completion drains.
        userPaused = true
        generation++
        while (mainQueue.isNotEmpty()) {
            mainQueue.removeFirst().invoke()
        }
        assertFalse("Queued recovery completion must not start playback after main-thread cancel", startedByRecovery)
    }

    @Test fun pausedRecoverySeekResumePreservesPositionAndSourceConstraintsWhileBlockingStaleGeneration() {
        // 1) Disconnected recovery starts with generation=3 and source constraints (forceAlternate=true, rejectPrevious=true).
        val initialPending = BufferingRecovery.Pending(
            instanceId = 19,
            expectedDurationMs = 240_000L,
            resumePosMs = 45_000L,
            forceAlternate = true,
            rejectPrevious = true
        )
        val recoveringState = BufferingRecovery.ControlState(
            effectivelyPlaying = false,
            transitioning = true,
            userPaused = false,
            hasMediaItem = false,
            hasPendingRecovery = true,
            hasPendingPreparation = false
        )
        assertEquals(BufferingRecovery.ControlAction.PAUSE, recoveringState.toggleAction())

        // 2) User presses pause -> userPaused=true, generation bumped to 4; old gen=3 result arrives late and MUST NOT apply.
        val pausedGeneration = 4
        assertNull(
            BufferingRecovery.resolveRecoveryApplyPosition(
                pending = initialPending,
                expectedInstanceId = 19,
                currentInstanceId = 19,
                expectedSongId = "song_19",
                currentSongId = "song_19",
                expectedGeneration = 3,
                currentGeneration = pausedGeneration,
                userPaused = true
            )
        )
        // Even if generation matched before cancellation took effect, userPaused=true blocks auto-start.
        assertNull(
            BufferingRecovery.resolveRecoveryApplyPosition(
                pending = initialPending,
                expectedInstanceId = 19,
                currentInstanceId = 19,
                expectedSongId = "song_19",
                currentSongId = "song_19",
                expectedGeneration = 3,
                currentGeneration = 3,
                userPaused = true
            )
        )

        // 3) While paused, user drags seekbar -> pending updates resumePosMs while keeping forceAlternate & rejectPrevious.
        val draggedPending = initialPending.seek(118_500L)
        assertEquals(118_500L, draggedPending.resumePosMs)
        assertTrue(draggedPending.forceAlternate)
        assertTrue(draggedPending.rejectPrevious)
        val pausedState = recoveringState.copy(transitioning = false, userPaused = true)
        assertFalse(pausedState.showsPause)
        assertTrue(pausedState.hasControllableTrack)
        assertEquals(BufferingRecovery.ControlAction.PLAY, pausedState.toggleAction(allowColdLaunch = true))

        // 4) User explicitly resumes -> new generation=5 applies latest dragged position; old track/instance still rejected.
        assertEquals(
            118_500L,
            BufferingRecovery.resolveRecoveryApplyPosition(
                pending = draggedPending,
                expectedInstanceId = 19,
                currentInstanceId = 19,
                expectedSongId = "song_19",
                currentSongId = "song_19",
                expectedGeneration = 5,
                currentGeneration = 5,
                userPaused = false
            )
        )
        // Stale generation from pre-pause recovery still rejected after resume.
        assertNull(
            BufferingRecovery.resolveRecoveryApplyPosition(
                pending = draggedPending,
                expectedInstanceId = 19,
                currentInstanceId = 19,
                expectedSongId = "song_19",
                currentSongId = "song_19",
                expectedGeneration = 3,
                currentGeneration = 5,
                userPaused = false
            )
        )
        // Old track/instance rejected after switching tracks.
        assertNull(
            BufferingRecovery.resolveRecoveryApplyPosition(
                pending = draggedPending,
                expectedInstanceId = 19,
                currentInstanceId = 20,
                expectedSongId = "song_19",
                currentSongId = "song_20",
                expectedGeneration = 5,
                currentGeneration = 5,
                userPaused = false
            )
        )
        assertNull(
            BufferingRecovery.resolveRecoveryApplyPosition(
                pending = draggedPending,
                expectedInstanceId = 19,
                currentInstanceId = 19,
                expectedSongId = "song_19",
                currentSongId = "song_other",
                expectedGeneration = 5,
                currentGeneration = 5,
                userPaused = false
            )
        )
    }

    @Test fun ensureForegroundOnceSkipsRedundantBuildWhenStartedAndRetriesAfterFailure() {
        var buildCount = 0
        var startCount = 0
        var failureCount = 0
        var foregroundStarted = false

        // First startForeground throws -> stays false so next call can retry.
        foregroundStarted = MusicPlaybackService.ensureForegroundOnce(
            alreadyStarted = foregroundStarted,
            build = { ++buildCount },
            start = {
                startCount++
                throw IllegalStateException("transient startForeground denial")
            },
            onFailure = { failureCount++ }
        )
        assertFalse(foregroundStarted)
        assertEquals(1, buildCount)
        assertEquals(1, startCount)
        assertEquals(1, failureCount)

        // Retry succeeds -> builds once and starts foreground once.
        foregroundStarted = MusicPlaybackService.ensureForegroundOnce(
            alreadyStarted = foregroundStarted,
            build = { ++buildCount },
            start = { startCount++ },
            onFailure = { failureCount++ }
        )
        assertTrue(foregroundStarted)
        assertEquals(2, buildCount)
        assertEquals(2, startCount)
        assertEquals(1, failureCount)

        // Subsequent track switches / recoveries / updateNotification pairs must NOT build a discarded notification.
        repeat(5) {
            foregroundStarted = MusicPlaybackService.ensureForegroundOnce(
                alreadyStarted = foregroundStarted,
                build = { ++buildCount },
                start = { startCount++ },
                onFailure = { failureCount++ }
            )
            assertTrue(foregroundStarted)
        }
        assertEquals(2, buildCount)
        assertEquals(2, startCount)
    }
}
