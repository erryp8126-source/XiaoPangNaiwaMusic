package com.xiaopang.naiwamusic.player

import com.xiaopang.naiwamusic.server.NeteaseApiClient
import com.xiaopang.naiwamusic.server.SafeHttpGuard

/** A speculative replacement must never interrupt an already recovering stream. */
internal object BufferingRecovery {
    const val PROBE_AFTER_MS = 2_500L
    const val CACHE_SUFFIX = "_economy"

    fun timeoutMs(loaded: Boolean, positionMs: Long, retried: Boolean, remote: Boolean): Long =
        if (loaded && positionMs > 0 && !retried && remote) 8_000L else 10_000L

    data class Candidate(val url: String, val bitrate: Int, val source: String)

    /** Read on the WebView bridge thread while Media3 changes songs on the main thread. */
    data class Progress(
        val instanceId: Int, val songId: String, val position: Double = 0.0,
        val duration: Double = 0.0, val playing: Boolean = false,
        val unconfirmedStartup: Boolean = false
    ) {
        val reportedPlaying: Boolean get() = playing && !unconfirmedStartup

        fun forTrack(instance: Int, id: String) =
            if (instance == instanceId && id == songId) this else Progress(instance, id)
    }

    /** Recheck after waiting for the cache lock. A brief outage must not be reported as a bad source. */
    class ReplacementCheck(private val online: () -> Boolean, private val current: () -> Boolean) {
        var lostNetwork = false
            private set

        fun canEvict(): Boolean {
            if (!current()) return false
            lostNetwork = !online()
            return !lostNetwork && current()
        }
    }

    /** Main-thread handoff while the IO dispatcher checks the cache for the selected song. */
    class Preparation {
        class Ticket(val instanceId: Int, var positionMs: Long)
        data class Start(val positionMs: Long, val autoplay: Boolean)
        private var pending: Ticket? = null

        fun begin(instanceId: Int, positionMs: Long = 0L) =
            Ticket(instanceId, positionMs.coerceAtLeast(0)).also { pending = it }

        fun position(instanceId: Int) = pending?.takeIf { it.instanceId == instanceId }?.positionMs
        fun seek(instanceId: Int, positionMs: Long): Boolean {
            val ticket = pending?.takeIf { it.instanceId == instanceId } ?: return false
            ticket.positionMs = positionMs.coerceAtLeast(0)
            return true
        }

        fun finish(ticket: Ticket, instanceId: Int, paused: Boolean): Start? {
            if (pending !== ticket || ticket.instanceId != instanceId) return null
            pending = null
            return Start(ticket.positionMs, !paused)
        }

        fun cancel() { pending = null }
    }

    fun needsNativeStartupRetry(nativeManaged: Boolean, loaded: Boolean, remote: Boolean,
                                playingRequested: Boolean, retried: Boolean): Boolean =
        nativeManaged && !loaded && remote && playingRequested && !retried

    /** Main-thread only. A second seek to the same time still supersedes the first. */
    class Seeks {
        class Request(val instanceId: Int, val targetMs: Long)
        private var latest: Request? = null
        fun begin(instanceId: Int, targetMs: Long) =
            Request(instanceId, targetMs.coerceAtLeast(0)).also { latest = it }

        fun position(instanceId: Int, playerMs: Long, lastKnownMs: Long = 0L): Long =
            latest?.takeIf { it.instanceId == instanceId }?.targetMs
                ?: playerMs.takeIf { it > 0L } ?: lastKnownMs.coerceAtLeast(0L)

        fun confirm(instanceId: Int, ready: Boolean, expected: Request? = null): Long? {
            val seek = latest ?: return null
            if (seek.instanceId != instanceId || !ready || (expected != null && expected !== seek)) return null
            latest = null
            return seek.targetMs
        }

        fun clear() { latest = null }
    }

    fun compressedBitrate(mime: String?, measured: Int, economy: Boolean): Int? {
        val compressed = when (mime) {
            "audio/mpeg", "audio/mp4a-latm", "audio/opus", "audio/vorbis" -> true
            else -> false
        }
        if (compressed && measured in 8_000..512_000) return measured
        return if (economy) 128_000 else null
    }

    enum class ControlAction { PAUSE, PLAY, OPEN_APP }

    /**
     * Unified play/pause display and toggle decision shared by notification, widget push/redraw,
     * floating lyric overlay, ACTION_PLAY_PAUSE, and media-button toggle.
     * Leaves isEffectivelyPlaying() semantics untouched for Bluetooth, lifecycle, and stats.
     */
    data class ControlState(
        val effectivelyPlaying: Boolean,
        val transitioning: Boolean,
        val userPaused: Boolean,
        val hasMediaItem: Boolean,
        val hasPendingRecovery: Boolean,
        val hasPendingPreparation: Boolean
    ) {
        val showsPause: Boolean
            get() = effectivelyPlaying ||
                (!userPaused && (transitioning || hasPendingRecovery || hasPendingPreparation))

        val hasControllableTrack: Boolean
            get() = hasMediaItem || hasPendingRecovery || hasPendingPreparation ||
                (!userPaused && transitioning)

        /** True when ExoPlayer is not effectively playing (e.g. STATE_IDLE recovery) yet toggle must cancel/pause. */
        val shouldInterceptMediaPlayPauseToggle: Boolean
            get() = showsPause && !effectivelyPlaying

        fun toggleAction(allowColdLaunch: Boolean = true): ControlAction = when {
            showsPause -> ControlAction.PAUSE
            hasControllableTrack || !allowColdLaunch -> ControlAction.PLAY
            else -> ControlAction.OPEN_APP
        }
    }

    /**
     * When the main thread receives a user cancel during waiting recovery/preparation, run inline
     * so an already-queued recovery-completion runnable cannot start playback ahead of the cancel.
     */
    fun shouldExecutePauseInline(
        onMainThread: Boolean,
        isTrackSwitchPause: Boolean,
        pendingRecoveryOrPrep: () -> Boolean
    ): Boolean = onMainThread && !isTrackSwitchPause && pendingRecoveryOrPrep()

    /** Main-thread gate ensuring cancelled, paused, or stale-track recovery results never auto-start. */
    fun resolveRecoveryApplyPosition(
        pending: Pending?,
        expectedInstanceId: Int,
        currentInstanceId: Int,
        expectedSongId: String,
        currentSongId: String,
        expectedGeneration: Int,
        currentGeneration: Int,
        userPaused: Boolean
    ): Long? {
        if (userPaused || expectedGeneration != currentGeneration) return null
        if (currentInstanceId != expectedInstanceId || currentSongId != expectedSongId) return null
        return pending?.forInstance(expectedInstanceId)?.resumePosMs
    }

    data class Pending(
        val instanceId: Int,
        val expectedDurationMs: Long,
        val resumePosMs: Long,
        val forceAlternate: Boolean,
        val rejectPrevious: Boolean = forceAlternate
    ) {
        fun forInstance(id: Int) = takeIf { instanceId == id }
        fun seek(positionMs: Long): Pending {
            val end = if (expectedDurationMs > 0) (expectedDurationMs - 250L).coerceAtLeast(0) else Long.MAX_VALUE
            return copy(resumePosMs = positionMs.coerceIn(0L, end))
        }
    }

    // A temporary downgrade, manual source switch, or reconnect on the old URL isn't a fresh resolution.
    fun shouldRefresh(reused: Boolean, cacheKey: String?, networkError: Boolean): Boolean =
        networkError && (reused || cacheKey?.endsWith(CACHE_SUFFIX) == true || AudioCacheManager.isNoCacheKey(cacheKey))

    // A stalled read alone does not invalidate the URL. Reopen the same stream at the
    // pending position if there is no replacement. The service keeps its retry marker
    // set until stable progress, so a second stall terminates instead of looping.
    fun resolveStall(
        fresh: String?, previous: String, key: String, resumeMs: Long,
        allowReopen: Boolean, replace: () -> String?
    ): String? {
        if (allowReopen && resumeMs > 0 && (fresh.isNullOrBlank() || fresh == previous) &&
            key.isNotBlank() && !key.endsWith(CACHE_SUFFIX) && !AudioCacheManager.isNoCacheKey(key) &&
            MusicPlaybackService.isRemoteCacheableHttpUrl(previous)
        ) return previous
        return replace()
    }

    fun recoveryKey(original: String, economy: Boolean, reuse: Boolean): String = when {
        reuse -> original
        AudioCacheManager.isNoCacheKey(original) -> ""
        economy -> original.removeSuffix(CACHE_SUFFIX) + CACHE_SUFFIX
        else -> original.removeSuffix(CACHE_SUFFIX)
    }

    fun canSwitch(
        playingRequested: Boolean, buffering: Boolean, loaded: Boolean, online: Boolean,
        alreadyRetried: Boolean, positionMs: Long, bufferedMs: Long, cacheKey: String?,
        podcast: Boolean, currentBitrate: Int
    ): Boolean = playingRequested && buffering && loaded && online && !alreadyRetried &&
        positionMs > 0 && bufferedMs < 1_000 && !cacheKey.isNullOrBlank() &&
        !cacheKey.endsWith(CACHE_SUFFIX) && !AudioCacheManager.isManualSourceNoCacheKey(cacheKey) &&
        !podcast && currentBitrate !in 1..150_000

    fun resolve(
        original: String, songId: String, durationMs: Long, miguEnabled: Boolean,
        standard: () -> Candidate?, verify: (Candidate) -> Boolean
    ): Candidate? {
        if (durationMs < 30_000) return null
        val uri = SafeHttpGuard.validateStrictProbeUrlSyntax(original) ?: return null
        val host = uri.host.lowercase()
        val candidate = when {
            miguEnabled && host == "app.pd.nf.migu.cn" &&
                uri.rawPath == "/MIGUM3.0/v1.0/content/sub/listenSong.do" -> {
                // Keep the exact recording and all other query parameters intact.
                val flags = uri.rawQuery?.split('&')?.filter { it.startsWith("toneFlag=") }
                if (flags != listOf("toneFlag=HQ")) return null
                val query = uri.rawQuery.split('&').joinToString("&") { if (it == "toneFlag=HQ") "toneFlag=PQ" else it }
                Candidate(original.substringBefore('?') + "?" + query, 128_000, "migu")
            }
            (host == "music.126.net" || host.endsWith(".music.126.net")) &&
                songId.toLongOrNull() != null -> standard() ?: return null
            else -> return null
        }
        if (candidate.url == original || candidate.bitrate !in 1..150_000 ||
            SafeHttpGuard.validateStrictProbeUrlSyntax(candidate.url) == null) return null
        return candidate.takeIf(verify)
    }

    fun standardTrack(response: NeteaseApiClient.ApiResponse, songId: String, durationMs: Long): Candidate? =
        runCatching {
            if (response.status != 200) return null
            val entry = com.google.gson.JsonParser.parseString(response.body).asJsonObject
                .getAsJsonArray("data")[0].asJsonObject
            if (entry["id"].asString != songId ||
                NeteaseApiClient.isRestrictedAudioPreview(entry, durationMs)) return null
            Candidate(entry["url"].asString, entry["br"].asInt, "official")
        }.getOrNull()
}
