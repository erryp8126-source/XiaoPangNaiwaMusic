package com.xiaopang.naiwamusic.player

import com.xiaopang.naiwamusic.server.MusicUnblockEngine
import com.xiaopang.naiwamusic.server.NeteaseApiClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Test

class BufferingRecoveryTest {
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
}
