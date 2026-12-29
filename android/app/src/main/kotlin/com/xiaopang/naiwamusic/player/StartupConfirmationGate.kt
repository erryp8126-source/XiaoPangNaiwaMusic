package com.xiaopang.naiwamusic.player

/**
 * Gates the first frontend "loaded"/"play" notification and playedStreams cache write for
 * coordinator-managed Android foreground autoplay of plain remote HTTP(S) tracks starting at 0ms.
 *
 * ExoPlayer prepare/play, AudioTrack setup, audio focus, EQ and fade-in still run immediately on
 * STATE_READY; only the JS confirmation events and playedStreams cache write wait until real
 * playback has elapsed continuously and advanced forward on the same bound instance/media item.
 */
internal class StartupConfirmationGate {
    companion object {
        const val MIN_PLAY_ELAPSED_MS = 150L
        const val MIN_POSITION_ADVANCE_MS = 80L
        const val MAX_STEP_JUMP_MS = 2_000L

        fun shouldEnable(
            requested: Boolean,
            autoplay: Boolean,
            initialPositionMs: Long,
            isPodcast: Boolean,
            manualSourceNoCache: Boolean,
            instanceId: Int,
            songId: String,
            isRemoteHttpUrl: Boolean
        ): Boolean =
            requested &&
                autoplay &&
                initialPositionMs == 0L &&
                !isPodcast &&
                !manualSourceNoCache &&
                instanceId > 0 &&
                songId.isNotBlank() &&
                isRemoteHttpUrl
    }

    enum class ReadyDecision {
        /** Gate is inactive or already released: emit loaded immediately as usual. */
        PASS_THROUGH,
        /** First STATE_READY held pending real playback confirmation; init hardware/fade-in now. */
        HOLD_FIRST_READY,
        /** Subsequent STATE_READY while still unconfirmed (e.g., transient rebuffer); stay held. */
        HOLD_SUBSEQUENT_READY,
        /** User explicitly paused before/at READY: release as loaded-paused without playedStreams. */
        RELEASE_PAUSED_LOAD
    }

    private var active: Boolean = false
    private var confirmed: Boolean = false
    private var instanceId: Int = 0
    private var songId: String = ""
    private var playUrl: String = ""
    private var readySeen: Boolean = false
    private var playAnchorRealtimeMs: Long? = null
    private var playAnchorPositionMs: Long = 0L
    private var lastObservedPositionMs: Long = 0L

    fun reset() {
        active = false
        confirmed = false
        instanceId = 0
        songId = ""
        playUrl = ""
        readySeen = false
        playAnchorRealtimeMs = null
        playAnchorPositionMs = 0L
        lastObservedPositionMs = 0L
    }

    fun arm(instanceId: Int, songId: String, playUrl: String, enabled: Boolean) {
        reset()
        if (!enabled) return
        if (instanceId <= 0 || songId.isBlank() || playUrl.isBlank()) return
        active = true
        this.instanceId = instanceId
        this.songId = songId
        this.playUrl = playUrl
    }

    fun isPendingFor(instanceId: Int, songId: String, playUrl: String): Boolean =
        active && !confirmed &&
            this.instanceId == instanceId &&
            this.songId == songId &&
            this.playUrl == playUrl

    fun onReady(
        instanceId: Int,
        songId: String,
        playUrl: String,
        userPaused: Boolean
    ): ReadyDecision {
        if (!isPendingFor(instanceId, songId, playUrl)) {
            return ReadyDecision.PASS_THROUGH
        }
        val firstReady = !readySeen
        readySeen = true
        if (userPaused) {
            // User explicitly paused while loading; settle as loaded-paused so UI never hangs
            // in loading until timeout, without marking the stream as confirmed/played.
            active = false
            playAnchorRealtimeMs = null
            return ReadyDecision.RELEASE_PAUSED_LOAD
        }
        return if (firstReady) ReadyDecision.HOLD_FIRST_READY else ReadyDecision.HOLD_SUBSEQUENT_READY
    }

    /**
     * Called when ExoPlayer transitions to isPlaying=true.
     * Returns true when the gate holds the immediate "play" / playedStreams.put until confirmed.
     */
    fun onPlayingStarted(
        instanceId: Int,
        songId: String,
        playUrl: String,
        nowMs: Long,
        positionMs: Long
    ): Boolean {
        if (!isPendingFor(instanceId, songId, playUrl)) {
            return false
        }
        val safePos = positionMs.coerceAtLeast(0L)
        playAnchorRealtimeMs = nowMs
        playAnchorPositionMs = safePos
        lastObservedPositionMs = safePos
        return true
    }

    fun onPlayingStopped() {
        if (active && !confirmed) {
            playAnchorRealtimeMs = null
        }
    }

    fun onDiscontinuity(
        instanceId: Int,
        songId: String,
        playUrl: String,
        isPlaying: Boolean,
        nowMs: Long,
        newPositionMs: Long
    ) {
        if (!isPendingFor(instanceId, songId, playUrl)) return
        val safePos = newPositionMs.coerceAtLeast(0L)
        playAnchorPositionMs = safePos
        lastObservedPositionMs = safePos
        playAnchorRealtimeMs = if (isPlaying) nowMs else null
    }

    /**
     * Called on explicit user pause (lockscreen/notification/UI pause, not track-switch pause).
     * If STATE_READY was already seen for this pending load, releases the gate so the service
     * can emit loaded+pause (without playedStreams) and avoid permanent loading / false timeout.
     */
    fun releaseIfReadyOnUserPause(instanceId: Int, songId: String, playUrl: String): Boolean {
        if (!isPendingFor(instanceId, songId, playUrl)) return false
        playAnchorRealtimeMs = null
        if (!readySeen) return false
        active = false
        return true
    }

    /**
     * Called on periodic playback progress ticks (e.g., 200ms progressTicker).
     * Returns true at most once per armed instance when real playback elapsed >= MIN_PLAY_ELAPSED_MS
     * and positive position advance >= MIN_POSITION_ADVANCE_MS on the exact bound media item.
     */
    fun onProgress(
        instanceId: Int,
        songId: String,
        playUrl: String,
        mediaId: String?,
        mediaUri: String?,
        isPlaying: Boolean,
        nowMs: Long,
        positionMs: Long
    ): Boolean {
        if (!isPendingFor(instanceId, songId, playUrl)) return false
        if (!readySeen || !isPlaying || positionMs < 0L) return false
        if (mediaId != songId || mediaUri != playUrl) return false

        val anchorTime = playAnchorRealtimeMs
        if (anchorTime == null) {
            playAnchorRealtimeMs = nowMs
            playAnchorPositionMs = positionMs
            lastObservedPositionMs = positionMs
            return false
        }

        if (nowMs < anchorTime) {
            playAnchorRealtimeMs = nowMs
            playAnchorPositionMs = positionMs
            lastObservedPositionMs = positionMs
            return false
        }

        // Reject backward jumps or abnormal seek jumps so they never satisfy confirmation.
        if (positionMs < lastObservedPositionMs || positionMs - lastObservedPositionMs > MAX_STEP_JUMP_MS) {
            playAnchorRealtimeMs = nowMs
            playAnchorPositionMs = positionMs
            lastObservedPositionMs = positionMs
            return false
        }

        lastObservedPositionMs = positionMs
        val elapsedMs = nowMs - anchorTime
        val advancedMs = positionMs - playAnchorPositionMs
        if (elapsedMs < MIN_PLAY_ELAPSED_MS || advancedMs < MIN_POSITION_ADVANCE_MS) {
            return false
        }

        confirmed = true
        active = false
        return true
    }

    /**
     * Consumes a pending gate on premature failure / premature STATE_ENDED before confirmation.
     * Returns true if the gate was pending for this exact bound instance.
     */
    fun consumePendingFailure(instanceId: Int, songId: String, playUrl: String): Boolean {
        if (!isPendingFor(instanceId, songId, playUrl)) return false
        reset()
        return true
    }
}
