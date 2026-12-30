package com.xiaopang.naiwamusic.player

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.media.audiofx.Equalizer
import android.media.audiofx.LoudnessEnhancer
import android.net.Uri
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import android.view.KeyEvent
import androidx.annotation.OptIn
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import androidx.media3.extractor.DefaultExtractorsFactory
import androidx.media3.session.CommandButton
import androidx.media3.session.MediaNotification
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import androidx.media3.session.MediaStyleNotificationHelper
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionResult
import com.xiaopang.naiwamusic.NaiwaApp
import com.xiaopang.naiwamusic.MainActivity
import com.xiaopang.naiwamusic.R
import com.xiaopang.naiwamusic.download.NativeDownloadManager
import com.xiaopang.naiwamusic.lyric.FloatingLyricManager
import com.xiaopang.naiwamusic.server.NeteaseApiClient
import com.xiaopang.naiwamusic.server.PlaybackConfirmationTracker
import com.xiaopang.naiwamusic.server.SafeHttpGuard
import com.xiaopang.naiwamusic.widget.MusicAppWidgetProvider
import com.google.gson.Gson
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.isActive
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import com.google.common.collect.ImmutableList
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.URLDecoder
import java.net.URLEncoder
import java.util.concurrent.TimeUnit
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.abs

/**
 * 原生后台音乐播放前台服务
 * 基于 AndroidX Media3 ExoPlayer + MediaSession + 通知栏/锁屏/蓝牙控制 + 硬件均衡器 (Equalizer)
 * 支持：
 * 1. CBR/VBR MP3 & ADTS 全流精准拖拽 Seek
 * 2. 熄屏/后台原生队列自动切歌 + 切歌过渡 WakeLock 保活（即使 WebView 被系统冻结也能连续播放下一首）
 * 3. 返回前台自动状态与曲目同步
 */
@OptIn(UnstableApi::class)
class MusicPlaybackService : MediaSessionService() {

    internal class ResolvedUrlCache(
        private val ttlMs: Long = RESOLVED_URL_CACHE_TTL_MS,
        private val maxEntries: Int = RESOLVED_URL_CACHE_MAX_ENTRIES,
        private val clockMs: () -> Long = { System.currentTimeMillis() }
    ) {
        private data class Entry(val url: String, val expiresAtMs: Long)

        private val lock = Any()
        private var epoch: Long = 0L
        private val entries = object : LinkedHashMap<String, Entry>(64, 0.75f, true) {
            override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Entry>?): Boolean {
                return size > maxEntries
            }
        }

        private fun normalizePart(raw: String, fallback: String, lower: Boolean = false): String {
            val trimmed = raw.trim().ifBlank { fallback }.replace('|', '_')
            return if (lower) trimmed.lowercase() else trimmed
        }

        private fun buildKey(
            songId: String,
            quality: String,
            source: String = "netease",
            accountKey: String = "guest"
        ): String =
            "${songId.trim().replace('|', '_')}|${normalizePart(source, "netease", lower = true)}|${normalizePart(quality, "higher")}|${normalizePart(accountKey, "guest")}"

        fun currentEpoch(): Long = synchronized(lock) { epoch }

        fun get(
            songId: String,
            quality: String,
            source: String = "netease",
            accountKey: String = "guest"
        ): String? {
            if (songId.isBlank()) return null
            val key = buildKey(songId, quality, source, accountKey)
            val now = clockMs()
            synchronized(lock) {
                val entry = entries[key] ?: return null
                if (now >= entry.expiresAtMs) {
                    entries.remove(key)
                    return null
                }
                return entry.url
            }
        }

        fun put(
            songId: String,
            quality: String,
            url: String,
            source: String = "netease",
            accountKey: String = "guest"
        ) {
            if (songId.isBlank() || !isRemoteCacheableHttpUrl(url)) return
            val key = buildKey(songId, quality, source, accountKey)
            val expiresAt = clockMs() + ttlMs
            synchronized(lock) {
                entries[key] = Entry(url.trim(), expiresAt)
            }
        }

        fun putIfEpochMatches(
            expectedEpoch: Long,
            songId: String,
            quality: String,
            url: String,
            source: String = "netease",
            accountKey: String = "guest"
        ): Boolean {
            if (songId.isBlank() || !isRemoteCacheableHttpUrl(url)) return false
            val key = buildKey(songId, quality, source, accountKey)
            val expiresAt = clockMs() + ttlMs
            synchronized(lock) {
                if (epoch != expectedEpoch) return false
                entries[key] = Entry(url.trim(), expiresAt)
                return true
            }
        }

        fun matchesStream(
            songId: String,
            quality: String,
            url: String,
            source: String = "netease",
            accountKey: String = "guest"
        ): Boolean = isRemoteCacheableHttpUrl(url) && get(songId, quality, source, accountKey) == url

        fun invalidate(
            songId: String,
            quality: String,
            source: String = "netease",
            accountKey: String = "guest"
        ) {
            if (songId.isBlank()) return
            val key = buildKey(songId, quality, source, accountKey)
            synchronized(lock) {
                entries.remove(key)
            }
        }

        fun invalidateSong(songId: String) {
            if (songId.isBlank()) return
            val prefix = "${songId.trim().replace('|', '_')}|"
            synchronized(lock) {
                val it = entries.keys.iterator()
                while (it.hasNext()) {
                    if (it.next().startsWith(prefix)) {
                        it.remove()
                    }
                }
            }
        }

        fun clear() {
            synchronized(lock) {
                epoch += 1L
                entries.clear()
            }
        }
    }

    internal data class PrefetchTrackMeta(
        val id: String,
        val source: String,
        val url: String,
        val isPodcast: Boolean = false
    )

    internal enum class PrefetchGateDecision { SKIP, DEFER, RUN }

    internal class NextTrackPrefetchGate {
        var hasDeferredRequest: Boolean = false
            private set
        var hasDeferredForceRefresh: Boolean = false
            private set

        fun reset() {
            hasDeferredRequest = false
            hasDeferredForceRefresh = false
        }

        fun request(
            forceRefresh: Boolean,
            hasCurrentMediaItem: Boolean,
            userPaused: Boolean,
            alreadyPrequeued: Boolean,
            playbackState: Int,
            playWhenReady: Boolean,
            isTransitioning: Boolean,
            localFastPath: Boolean
        ): Pair<PrefetchGateDecision, Boolean> {
            if (!hasCurrentMediaItem) {
                return PrefetchGateDecision.SKIP to false
            }
            val effectiveForce = forceRefresh || hasDeferredForceRefresh
            if (userPaused) {
                if (effectiveForce) {
                    hasDeferredRequest = true
                    hasDeferredForceRefresh = true
                }
                return PrefetchGateDecision.SKIP to false
            }
            if (!effectiveForce && alreadyPrequeued) {
                hasDeferredRequest = false
                hasDeferredForceRefresh = false
                return PrefetchGateDecision.SKIP to false
            }
            val currentReady = !isTransitioning && playWhenReady && playbackState == Player.STATE_READY
            if (!currentReady && !localFastPath) {
                hasDeferredRequest = true
                hasDeferredForceRefresh = effectiveForce
                return PrefetchGateDecision.DEFER to effectiveForce
            }
            hasDeferredRequest = false
            hasDeferredForceRefresh = false
            return PrefetchGateDecision.RUN to effectiveForce
        }
    }

    companion object {
        private const val TAG = "MusicPlaybackService"
        const val CHANNEL_ID = "alger_music_playback"
        const val NOTIFICATION_ID = 1001

        const val ACTION_PREV = "com.xiaopang.naiwamusic.ACTION_PREV"
        const val ACTION_PLAY_PAUSE = "com.xiaopang.naiwamusic.ACTION_PLAY_PAUSE"
        const val ACTION_NEXT = "com.xiaopang.naiwamusic.ACTION_NEXT"
        const val ACTION_TOGGLE_FAVORITE = "com.xiaopang.naiwamusic.ACTION_TOGGLE_FAVORITE"
        const val ACTION_TOGGLE_LYRIC = "com.xiaopang.naiwamusic.ACTION_TOGGLE_LYRIC"
        const val ACTION_UNLOCK_LYRIC = "com.xiaopang.naiwamusic.ACTION_UNLOCK_LYRIC"

        const val CUSTOM_CMD_TOGGLE_FAVORITE = "com.xiaopang.naiwamusic.TOGGLE_FAVORITE"
        const val CUSTOM_CMD_TOGGLE_LYRIC = "com.xiaopang.naiwamusic.TOGGLE_LYRIC"

        private const val MAX_NATIVE_SKIP_FAILS = 8
        internal const val SUSPICIOUS_SHORT_DURATION_MAX_MS = 25_000L
        internal const val SHORT_TRACK_EXPECTED_THRESHOLD_MS = 30_000L
        internal const val MAX_SHORT_AUDIO_RETRIES_PER_TRACK = 1
        internal const val RESOLVED_URL_CACHE_TTL_MS = 15L * 60L * 1000L
        internal const val RESOLVED_URL_CACHE_MAX_ENTRIES = 256
        internal const val SECOND_PREFETCH_MIN_REMAINING_MS = 12_000L
        internal const val LOCAL_CACHE_SYNTHETIC_URL_PREFIX = "https://cache-hit.naiwamusic.invalid/song/"
        internal const val START_BUFFER_MS = 700
        internal const val STALL_BUFFER_MS = 5_000
        internal const val SLOW_DOWNSTREAM_BANDWIDTH_KBPS = 500

        internal inline fun <T> ensureForegroundOnce(
            alreadyStarted: Boolean,
            build: () -> T,
            start: (T) -> Unit,
            onFailure: (Exception) -> Unit = {}
        ): Boolean {
            if (alreadyStarted) return true
            return try {
                start(build())
                true
            } catch (e: Exception) {
                onFailure(e)
                false
            }
        }

        internal data class NativeLoadCachePlan(
            val customCacheKey: String?,
            val writeResolvedUrlCache: Boolean,
            val allowPlayedStreamWrite: Boolean,
            val discardPartialHighQualityCache: Boolean,
            val temporaryDowngrade: Boolean,
            val effectiveQuality: String,
            val manualSourceNoCache: Boolean = false
        )

        internal fun resolveNativeLoadCachePlan(
            songId: String,
            url: String,
            requestedQuality: String,
            temporaryDowngrade: Boolean,
            effectiveQuality: String?,
            discardPartialRequested: Boolean,
            defaultCacheKey: String?,
            manualSourceNoCache: Boolean = false,
            instanceId: Int = 0
        ): NativeLoadCachePlan {
            val normRequested = requestedQuality.trim().ifBlank { "higher" }
            val normEffective = effectiveQuality?.trim().orEmpty()
            if (manualSourceNoCache && songId.isNotBlank() && isRemoteCacheableHttpUrl(url)) {
                return NativeLoadCachePlan(
                    customCacheKey = AudioCacheManager.buildManualSourceNoCacheKey(songId, instanceId),
                    writeResolvedUrlCache = false,
                    allowPlayedStreamWrite = false,
                    discardPartialHighQualityCache = false,
                    temporaryDowngrade = false,
                    effectiveQuality = normRequested,
                    manualSourceNoCache = true
                )
            }
            val validDowngrade = temporaryDowngrade &&
                normEffective.isNotBlank() &&
                !normEffective.equals(normRequested, ignoreCase = true) &&
                songId.isNotBlank() &&
                isRemoteCacheableHttpUrl(url)
            if (validDowngrade) {
                return NativeLoadCachePlan(
                    customCacheKey = AudioCacheManager.buildTemporaryDowngradeNoCacheKey(songId, normEffective),
                    writeResolvedUrlCache = false,
                    allowPlayedStreamWrite = false,
                    discardPartialHighQualityCache = false,
                    temporaryDowngrade = true,
                    effectiveQuality = normEffective,
                    manualSourceNoCache = false
                )
            }
            val cacheOnly = AudioCacheManager.isCacheOnlyUrl(url)
            return NativeLoadCachePlan(
                customCacheKey = defaultCacheKey,
                writeResolvedUrlCache = !cacheOnly,
                allowPlayedStreamWrite = !cacheOnly,
                discardPartialHighQualityCache = !cacheOnly && discardPartialRequested,
                temporaryDowngrade = false,
                effectiveQuality = normRequested,
                manualSourceNoCache = false
            )
        }

        internal fun fallbackBitrateForQuality(quality: String): Int? = when (quality.trim().lowercase()) {
            "standard" -> 128_000
            "higher" -> 192_000
            "exhigh" -> 320_000
            else -> null
        }

        internal fun buildStreamQualityPayload(
            songId: String,
            instanceId: Int,
            bitrate: Int?,
            economy: Boolean,
            host: String?,
            temporaryDowngrade: Boolean,
            effectiveQuality: String,
            requestedQuality: String
        ): Map<String, Any>? {
            if (temporaryDowngrade) {
                val effectiveBitrate = bitrate ?: fallbackBitrateForQuality(effectiveQuality) ?: 128_000
                return buildMap {
                    put("songId", songId)
                    put("instanceId", instanceId)
                    put("bitrate", effectiveBitrate)
                    put("source", "official")
                    put("temporaryDowngrade", true)
                    put("effectiveQuality", effectiveQuality)
                    put("requestedQuality", requestedQuality)
                }
            }
            val resolvedBitrate = bitrate ?: return null
            return buildMap {
                put("songId", songId)
                put("instanceId", instanceId)
                put("bitrate", resolvedBitrate)
                if (economy) put("source", if (host == "app.pd.nf.migu.cn") "migu" else "official")
            }
        }

        internal fun isExplicitSlowNetwork(downstreamBandwidthKbps: Int?): Boolean =
            downstreamBandwidthKbps != null && downstreamBandwidthKbps in 1 until SLOW_DOWNSTREAM_BANDWIDTH_KBPS

        internal data class PreloadEnvironment(
            val online: Boolean,
            val metered: Boolean,
            val restrictData: Boolean,
            val powerSaveMode: Boolean,
            val downstreamBandwidthKbps: Int? = null
        ) {
            fun allowsExtraPreload(): Boolean =
                preloadDurationUs(online, metered, restrictData, powerSaveMode, downstreamBandwidthKbps) > 0L
        }

        internal data class PreloadEnvironmentTransition(
            val shouldReconfigureBuffer: Boolean,
            val shouldCancelSecondPrefetchOnly: Boolean,
            val shouldRescheduleNextTrack: Boolean
        )

        internal fun readPreloadEnvironmentSafe(
            queryOnline: () -> Boolean,
            queryMetered: () -> Boolean,
            queryRestrictData: () -> Boolean,
            queryPowerSaveMode: () -> Boolean,
            queryDownstreamKbps: () -> Int?
        ): PreloadEnvironment {
            val online = runCatching { queryOnline() }.getOrDefault(false)
            val metered = runCatching { queryMetered() }.getOrDefault(true)
            val restrictData = runCatching { queryRestrictData() }.getOrDefault(false)
            val powerSave = runCatching { queryPowerSaveMode() }.getOrDefault(false)
            val downstream = runCatching { queryDownstreamKbps() }.getOrNull()
            return PreloadEnvironment(
                online = online,
                metered = metered,
                restrictData = restrictData,
                powerSaveMode = powerSave,
                downstreamBandwidthKbps = downstream
            )
        }

        internal fun evaluatePreloadEnvironmentTransition(
            previous: PreloadEnvironment?,
            current: PreloadEnvironment,
            hasCurrentMediaItem: Boolean,
            userPaused: Boolean,
            alreadyPrequeued: Boolean
        ): PreloadEnvironmentTransition {
            if (!hasCurrentMediaItem) {
                return PreloadEnvironmentTransition(
                    shouldReconfigureBuffer = false,
                    shouldCancelSecondPrefetchOnly = false,
                    shouldRescheduleNextTrack = false
                )
            }
            val prevAllows = previous?.allowsExtraPreload()
            val currAllows = current.allowsExtraPreload()
            val shouldReconfigure = previous == null || prevAllows != currAllows
            val shouldCancelSecond = !currAllows && prevAllows != false
            val recoveredConnectivity = previous == null || !previous.online || (prevAllows == false && currAllows)
            val shouldReschedule = !userPaused && current.online && !alreadyPrequeued && recoveredConnectivity
            return PreloadEnvironmentTransition(
                shouldReconfigureBuffer = shouldReconfigure,
                shouldCancelSecondPrefetchOnly = shouldCancelSecond,
                shouldRescheduleNextTrack = shouldReschedule
            )
        }

        internal fun preloadDurationUs(
            online: Boolean,
            metered: Boolean,
            restrictData: Boolean,
            powerSaveMode: Boolean = false,
            downstreamBandwidthKbps: Int? = null
        ): Long =
            if (online && !metered && !restrictData && !powerSaveMode &&
                !isExplicitSlowNetwork(downstreamBandwidthKbps)
            ) 3_000_000L else C.TIME_UNSET

        internal fun accountCacheFingerprint(cookie: String): String {
            val normalized = cookie.trim()
            if (normalized.isEmpty()) return "guest"
            val digest = java.security.MessageDigest.getInstance("SHA-256")
                .digest(normalized.toByteArray(Charsets.UTF_8))
            val sb = StringBuilder(12)
            for (i in 0 until 6) {
                val b = digest[i].toInt() and 0xFF
                if (b < 16) sb.append('0')
                sb.append(b.toString(16))
            }
            return sb.toString()
        }

        internal fun parseVerifiedOfficialUrl(
            body: String,
            expectedDurationMs: Long,
            rejectedUrl: String? = null
        ): String? = runCatching {
            val root = JsonParser.parseString(body).asJsonObject
            val arr = root.getAsJsonArray("data") ?: return@runCatching null
            if (arr.size() <= 0) return@runCatching null
            val first = arr[0].asJsonObject
            val url = first.get("url")?.takeIf { !it.isJsonNull }?.asString?.trim() ?: ""
            val hasTrial = NeteaseApiClient.isRestrictedAudioPreview(first, expectedDurationMs)
            if (url.startsWith("http") && !hasTrial && url != rejectedUrl) url else null
        }.getOrNull()

        internal fun selectSecondPrefetchTarget(
            queue: List<PrefetchTrackMeta>,
            currentIndex: Int,
            currentSongId: String,
            firstNextIndex: Int,
            firstNextSongId: String,
            playMode: Int,
            isFm: Boolean,
            stopAfterCurrent: Boolean,
            paused: Boolean,
            isPlaying: Boolean,
            isBuffering: Boolean,
            isTransitioning: Boolean,
            online: Boolean,
            metered: Boolean,
            restrictData: Boolean,
            durationMs: Long,
            positionMs: Long,
            hasUrlCache: (PrefetchTrackMeta) -> Boolean = { false },
            hasDiskOrPartialCache: (PrefetchTrackMeta) -> Boolean = { false },
            powerSaveMode: Boolean = false,
            downstreamBandwidthKbps: Int? = null
        ): PrefetchTrackMeta? {
            if (playMode != 0 || isFm || stopAfterCurrent) return null
            if (paused || !isPlaying || isBuffering || isTransitioning) return null
            if (!online || metered || restrictData || powerSaveMode ||
                isExplicitSlowNetwork(downstreamBandwidthKbps)
            ) return null
            if (durationMs > 0L && durationMs - positionMs <= SECOND_PREFETCH_MIN_REMAINING_MS) return null
            if (queue.size < 3 || currentIndex !in queue.indices) return null
            val expectedFirstIdx = (currentIndex + 1) % queue.size
            if (firstNextIndex != expectedFirstIdx) return null
            val secondIdx = (currentIndex + 2) % queue.size
            if (secondIdx == currentIndex || secondIdx == firstNextIndex) return null
            val candidate = queue[secondIdx]
            if (candidate.id.isBlank() ||
                candidate.id == currentSongId ||
                candidate.id == firstNextSongId) return null
            if (candidate.isPodcast || candidate.url.isNotBlank()) return null
            val normSource = candidate.source.trim().lowercase()
            if (normSource.isNotEmpty() && normSource != "netease") return null
            if (!candidate.id.all { it.isDigit() }) return null
            if (hasUrlCache(candidate) || hasDiskOrPartialCache(candidate)) return null
            return candidate
        }

        internal suspend fun runTwoStepSequentialPrefetch(
            prepareFirst: suspend () -> Boolean,
            waitBeforeSecond: suspend () -> Unit,
            stillEligibleForSecond: suspend () -> Boolean,
            resolveSecondOfficialOnly: suspend () -> Unit
        ): Boolean {
            if (!prepareFirst()) return false
            if (!stillEligibleForSecond()) return false
            waitBeforeSecond()
            if (!stillEligibleForSecond()) return false
            resolveSecondOfficialOnly()
            return true
        }

        internal fun needsNewPreparation(
            inProgress: Boolean, sameTarget: Boolean, force: Boolean
        ): Boolean = force || !inProgress || !sameTarget

        internal data class SyncQueueAlignment(
            val queueIndex: Int,
            val shouldReplaceQueue: Boolean,
            val incomingSelectedId: String?,
            val deferPrefetchForIncomingSelection: Boolean
        )

        internal fun alignSyncedQueue(
            incomingItemIds: List<String>,
            explicitIncomingIndex: Int?,
            previousIndex: Int,
            currentSongId: String,
            pendingNativeSync: Boolean
        ): SyncQueueAlignment {
            if (pendingNativeSync && currentSongId.isNotBlank()) {
                val idxInIncoming = incomingItemIds.indexOfFirst { it == currentSongId }
                return if (idxInIncoming != -1) {
                    SyncQueueAlignment(
                        queueIndex = idxInIncoming,
                        shouldReplaceQueue = true,
                        incomingSelectedId = null,
                        deferPrefetchForIncomingSelection = false
                    )
                } else {
                    SyncQueueAlignment(
                        queueIndex = previousIndex,
                        shouldReplaceQueue = false,
                        incomingSelectedId = null,
                        deferPrefetchForIncomingSelection = false
                    )
                }
            }

            val effectiveIncomingIndex = explicitIncomingIndex ?: previousIndex
            if (currentSongId.isNotBlank() && incomingItemIds.isNotEmpty()) {
                val safeIdx = effectiveIncomingIndex.coerceIn(0, incomingItemIds.size - 1)
                val alignedIdx = if (incomingItemIds[safeIdx] == currentSongId) {
                    safeIdx
                } else {
                    val matchedIdx = incomingItemIds.indexOfFirst { it == currentSongId }
                    if (matchedIdx != -1) matchedIdx else safeIdx
                }
                val explicitSelectedId = explicitIncomingIndex
                    ?.takeIf { it in incomingItemIds.indices }
                    ?.let { incomingItemIds[it].trim() }
                    ?.takeIf { it.isNotEmpty() }
                val deferForIncoming = explicitSelectedId != null && explicitSelectedId != currentSongId
                return SyncQueueAlignment(
                    queueIndex = alignedIdx,
                    shouldReplaceQueue = true,
                    incomingSelectedId = explicitSelectedId,
                    deferPrefetchForIncomingSelection = deferForIncoming
                )
            }

            return SyncQueueAlignment(
                queueIndex = effectiveIncomingIndex.coerceAtLeast(0),
                shouldReplaceQueue = true,
                incomingSelectedId = null,
                deferPrefetchForIncomingSelection = false
            )
        }

        internal data class SyncQueueReconcileResult<T>(
            val queue: List<T>,
            val queueIndex: Int,
            val queueChanged: Boolean,
            val nextId: String?,
            val incomingSelectedId: String?,
            val deferredScheduleForIncomingSelection: Boolean
        )

        internal fun <T> reconcileSyncedQueue(
            previousQueue: List<T>,
            previousIndex: Int,
            incomingItems: List<T>?,
            itemId: (T) -> String,
            explicitIncomingIndex: Int?,
            currentSongId: String,
            pendingNativeSync: Boolean,
            isFm: Boolean,
            sourceChanged: Boolean,
            settingsChanged: Boolean,
            preparedId: String,
            inFlightNextId: String,
            paused: Boolean,
            applyQueue: (List<T>, Int) -> Unit,
            onRevisionBump: () -> Unit,
            clearLinks: () -> Unit,
            discardNext: () -> Unit,
            schedule: (Boolean) -> Unit,
            hasActiveInFlightPreparation: Boolean = inFlightNextId.isNotBlank()
        ): SyncQueueReconcileResult<T> {
            var nextQueue = previousQueue
            var nextIndex = previousIndex
            var incomingSelectedId: String? = null
            var deferForIncoming = false

            if (incomingItems != null) {
                val alignment = alignSyncedQueue(
                    incomingItemIds = incomingItems.map(itemId),
                    explicitIncomingIndex = explicitIncomingIndex,
                    previousIndex = previousIndex,
                    currentSongId = currentSongId,
                    pendingNativeSync = pendingNativeSync
                )
                if (alignment.shouldReplaceQueue) {
                    nextQueue = incomingItems
                    nextIndex = alignment.queueIndex
                }
                incomingSelectedId = alignment.incomingSelectedId
                deferForIncoming = alignment.deferPrefetchForIncomingSelection
            }

            applyQueue(nextQueue, nextIndex)

            // 暂停期间也要移除已经失效的下一首，但等用户恢复播放再预取。
            val nextId = when {
                isFm -> null
                nextQueue.size <= 1 -> ""
                else -> itemId(nextQueue[(nextIndex.coerceIn(0, nextQueue.size - 1) + 1) % nextQueue.size])
            }
            val queueChanged = previousQueue != nextQueue || previousIndex != nextIndex
            if (sourceChanged || settingsChanged || queueChanged) {
                onRevisionBump()
            }
            reconcileNextTrack(
                sourceChanged = sourceChanged,
                settingsChanged = settingsChanged,
                preparedId = preparedId,
                nextId = nextId,
                paused = paused,
                clearLinks = clearLinks,
                discardNext = discardNext,
                schedule = schedule,
                deferScheduleForIncomingSelection = deferForIncoming,
                inFlightNextId = inFlightNextId,
                incomingSelectedId = incomingSelectedId,
                hasActiveInFlightPreparation = hasActiveInFlightPreparation
            )
            return SyncQueueReconcileResult(
                queue = nextQueue,
                queueIndex = nextIndex,
                queueChanged = queueChanged,
                nextId = nextId,
                incomingSelectedId = incomingSelectedId,
                deferredScheduleForIncomingSelection = deferForIncoming
            )
        }

        internal fun reconcileNextTrack(
            sourceChanged: Boolean,
            settingsChanged: Boolean,
            preparedId: String,
            nextId: String?,
            paused: Boolean,
            clearLinks: () -> Unit,
            discardNext: () -> Unit,
            schedule: (Boolean) -> Unit,
            deferScheduleForIncomingSelection: Boolean = false,
            inFlightNextId: String = "",
            incomingSelectedId: String? = null,
            hasActiveInFlightPreparation: Boolean = inFlightNextId.isNotBlank()
        ) {
            // FM has no fixed next ID. An empty non-FM queue does invalidate a prepared or in-flight item.
            val preparedTargetChanged = nextId != null && preparedId.isNotBlank() && nextId != preparedId
            val inFlightTargetChanged = nextId != null && inFlightNextId.isNotBlank() && nextId != inFlightNextId
            val incomingTarget = if (deferScheduleForIncomingSelection) {
                incomingSelectedId?.trim()?.takeIf { it.isNotEmpty() }
            } else {
                null
            }
            val preparedMismatchesIncoming =
                incomingTarget != null && preparedId.isNotBlank() && preparedId != incomingTarget
            val inFlightMismatchesIncoming =
                incomingTarget != null && hasActiveInFlightPreparation && inFlightNextId != incomingTarget
            val stale = sourceChanged ||
                settingsChanged ||
                preparedTargetChanged ||
                inFlightTargetChanged ||
                preparedMismatchesIncoming ||
                inFlightMismatchesIncoming
            if (stale) discardNext()
            if (sourceChanged) clearLinks()
            if (!paused && !deferScheduleForIncomingSelection) schedule(stale)
        }

        private val AUTHORITY_USERINFO_REGEX = Regex("""^[a-zA-Z][a-zA-Z0-9+.-]*://[^/?#]*@""")
        private val CANONICAL_IPV4_REGEX = Regex("""^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$""")
        private val NUMERIC_OR_HEX_LABEL_REGEX = Regex("""^(?:\d+|0[xX][0-9a-fA-F]+)$""")
        private val LOCAL_BLOCKED_HOSTNAMES = setOf("localhost", "localhost.localdomain")
        private val LOCAL_BLOCKED_HOST_SUFFIXES = setOf(".local", ".internal", ".localhost")

        private fun parseCanonicalIpv4BytesOrNull(host: String): ByteArray? {
            if (!CANONICAL_IPV4_REGEX.matches(host)) return null
            val parts = host.split('.')
            if (parts.size != 4) return null
            val bytes = ByteArray(4)
            for (i in 0 until 4) {
                val n = parts[i].toIntOrNull() ?: return null
                if (n !in 0..255) return null
                bytes[i] = n.toByte()
            }
            return bytes
        }

        internal fun isTrustedSelfHostedLoopbackStreamUrl(rawUrl: String?, expectedPort: Int): Boolean {
            if (expectedPort !in 1..65535) return false
            val trimmed = rawUrl?.trim().orEmpty()
            if (trimmed.isEmpty() || AUTHORITY_USERINFO_REGEX.containsMatchIn(trimmed)) return false
            val parsed = runCatching { java.net.URI(trimmed) }.getOrNull() ?: return false
            return parsed.rawUserInfo == null &&
                parsed.rawFragment == null &&
                parsed.scheme.equals("http", ignoreCase = true) &&
                parsed.host == "127.0.0.1" &&
                parsed.port == expectedPort &&
                parsed.path == "/selfhosted/stream"
        }

        internal fun extractTrustedSelfHostedServerId(rawUrl: String?, expectedPort: Int): String? {
            if (!isTrustedSelfHostedLoopbackStreamUrl(rawUrl, expectedPort)) return null
            val parsed = runCatching { java.net.URI(rawUrl!!.trim()) }.getOrNull() ?: return null
            val rawQuery = parsed.rawQuery?.takeIf { it.isNotBlank() } ?: return null
            var serverId = ""
            var itemId = ""
            for (pair in rawQuery.split('&')) {
                val eq = pair.indexOf('=')
                if (eq <= 0) continue
                val key = runCatching {
                    URLDecoder.decode(pair.substring(0, eq).replace("+", "%2B"), "UTF-8")
                }.getOrNull() ?: continue
                val value = runCatching {
                    URLDecoder.decode(pair.substring(eq + 1).replace("+", "%2B"), "UTF-8")
                }.getOrNull()?.trim().orEmpty()
                when (key) {
                    "serverId" -> if (serverId.isEmpty()) serverId = value
                    "item" -> if (itemId.isEmpty()) itemId = value
                }
            }
            return if (serverId.isNotEmpty() && itemId.isNotEmpty()) serverId else null
        }

        internal fun canSpeculativelyPrequeueSelfHostedStream(
            currentActivePlayUrl: String?,
            candidateStreamUrl: String?,
            expectedPort: Int
        ): Boolean {
            val currentServerId = extractTrustedSelfHostedServerId(currentActivePlayUrl, expectedPort) ?: return false
            val candidateServerId = extractTrustedSelfHostedServerId(candidateStreamUrl, expectedPort) ?: return false
            return currentServerId == candidateServerId
        }

        internal fun isSelfHostedQueueCandidate(item: NativeQueueItem): Boolean {
            if (item.source.trim().equals("selfhosted", ignoreCase = true)) return true
            if (item.id.trim().startsWith("sh_", ignoreCase = true)) return true
            val trimmedUrl = item.url.trim()
            if (trimmedUrl.isNotEmpty()) {
                val path = runCatching { java.net.URI(trimmedUrl).path }.getOrNull().orEmpty()
                if (path.equals("/selfhosted", ignoreCase = true) ||
                    path.startsWith("/selfhosted/", ignoreCase = true) ||
                    trimmedUrl.contains("/selfhosted/", ignoreCase = true)
                ) {
                    return true
                }
            }
            return false
        }

        internal fun isAllowedPublicHttpFallbackUrl(rawUrl: String?): Boolean {
            val trimmed = rawUrl?.trim().orEmpty()
            if (trimmed.isEmpty() || AUTHORITY_USERINFO_REGEX.containsMatchIn(trimmed)) return false
            if (AudioCacheManager.isCacheOnlyUrl(trimmed)) return false
            val parsed = runCatching { java.net.URI(trimmed) }.getOrNull() ?: return false
            if (parsed.rawUserInfo != null) return false
            val scheme = parsed.scheme?.lowercase() ?: return false
            if (scheme != "http" && scheme != "https") return false
            val path = parsed.path.orEmpty()
            if (path.equals("/selfhosted", ignoreCase = true) ||
                path.startsWith("/selfhosted/", ignoreCase = true) ||
                path.equals("/local-file", ignoreCase = true) ||
                path.equals("/local-cover", ignoreCase = true)
            ) {
                return false
            }
            val rawHost = parsed.host?.lowercase()?.trim()?.trimEnd('.') ?: return false
            if (rawHost.isEmpty()) return false
            if (rawHost in LOCAL_BLOCKED_HOSTNAMES ||
                LOCAL_BLOCKED_HOST_SUFFIXES.any { rawHost.endsWith(it) }
            ) {
                return false
            }
            val cleanLiteral = rawHost.removePrefix("[").removeSuffix("]")
            if (rawHost.startsWith("[") && rawHost.endsWith("]")) {
                val addr = runCatching { java.net.InetAddress.getByName(rawHost) }.getOrNull() ?: return false
                return SafeHttpGuard.isPublicAddress(addr)
            }
            if (cleanLiteral.contains(':')) return false
            val ipv4Bytes = parseCanonicalIpv4BytesOrNull(cleanLiteral)
            if (ipv4Bytes != null) {
                val addr = runCatching { java.net.InetAddress.getByAddress(ipv4Bytes) }.getOrNull() ?: return false
                return SafeHttpGuard.isPublicAddress(addr)
            }
            val labels = cleanLiteral.split('.').filter { it.isNotEmpty() }
            if (labels.isEmpty() || labels.all { NUMERIC_OR_HEX_LABEL_REGEX.matches(it) }) {
                return false
            }
            return true
        }

        internal fun isTrustedSelfHostedLoopbackCoverUrl(rawUrl: String?, expectedPort: Int): Boolean {
            if (expectedPort !in 1..65535) return false
            val trimmed = rawUrl?.trim().orEmpty()
            if (trimmed.isEmpty() || AUTHORITY_USERINFO_REGEX.containsMatchIn(trimmed)) return false
            val parsed = runCatching { java.net.URI(trimmed) }.getOrNull() ?: return false
            return parsed.rawUserInfo == null &&
                parsed.rawFragment == null &&
                parsed.scheme.equals("http", ignoreCase = true) &&
                parsed.host == "127.0.0.1" &&
                parsed.port == expectedPort &&
                parsed.path == "/selfhosted/cover"
        }

        internal data class SpeculativePrefetchResolution(
            val url: String? = null,
            val suppressedByFailureHint: Boolean = false,
            val stopSpeculativePrequeue: Boolean = false
        )

        internal data class SpeculativePrequeuePick<T>(
            val index: Int,
            val item: T,
            val url: String
        )

        internal data class QueueAdvancePick(
            val index: Int,
            val item: NativeQueueItem,
            val url: String
        )

        internal suspend fun <T> selectNormalQueueSpeculativePrequeue(
            queue: List<T>,
            currentIndex: Int,
            currentSongId: String,
            maxAttempts: Int,
            itemId: (T) -> String,
            isCancelled: () -> Boolean,
            resolveItem: suspend (T) -> SpeculativePrefetchResolution
        ): SpeculativePrequeuePick<T>? {
            if (queue.isEmpty() || maxAttempts <= 0) return null
            val size = queue.size
            val safeIdx = if (currentIndex < 0) -1 else currentIndex.coerceIn(0, size - 1)
            val startIdx = if (safeIdx < 0) 0 else (safeIdx + 1) % size
            val limit = minOf(maxAttempts, size)
            for (attempt in 0 until limit) {
                val idx = (startIdx + attempt) % size
                val item = queue[idx]
                if (size > 1 && itemId(item) == currentSongId) continue
                if (isCancelled()) return null
                val res = resolveItem(item)
                if (isCancelled()) return null
                if (!res.url.isNullOrBlank()) {
                    return SpeculativePrequeuePick(idx, item, res.url)
                }
                // 被失败提示抑制或混合队列遇到待实际切歌时再尝试的私有流时立即停止预排，绝不越序预装后续曲目
                if (res.suppressedByFailureHint || res.stopSpeculativePrequeue) {
                    return null
                }
            }
            return null
        }

        internal suspend fun selectNativeQueueAdvanceTarget(
            queue: List<NativeQueueItem>,
            currentIndex: Int,
            delta: Int,
            currentSongId: String,
            skipCurrentOnFailure: Boolean,
            maxAttemptsLimit: Int = MAX_NATIVE_SKIP_FAILS,
            prepareItem: (NativeQueueItem) -> NativeQueueItem,
            isAbortedBeforeResolve: () -> Boolean = { false },
            isAbortedAfterPrepare: () -> Boolean = isAbortedBeforeResolve,
            resolveUrl: suspend (NativeQueueItem) -> String?,
            onCandidateFailed: (NativeQueueItem, Int, Int) -> Unit = { _, _, _ -> }
        ): QueueAdvancePick? {
            if (queue.isEmpty() || maxAttemptsLimit <= 0) return null
            val size = queue.size
            val safeIdx = if (currentIndex < 0) -1 else currentIndex.coerceIn(0, size - 1)
            val startIdx = if (safeIdx < 0) 0 else ((safeIdx + delta) % size + size) % size
            val step = if (delta >= 0) 1 else -1
            val maxAttempts = minOf(maxAttemptsLimit, size)
            for (attempt in 0 until maxAttempts) {
                if (isAbortedBeforeResolve()) return null
                val idx = ((startIdx + attempt * step) % size + size) % size
                val selected = queue[idx]
                if (skipCurrentOnFailure && selected.id == currentSongId) continue
                val item = prepareItem(selected)
                if (isAbortedAfterPrepare()) return null
                val resolvedUrl = resolveUrl(item)
                if (!resolvedUrl.isNullOrBlank()) {
                    return QueueAdvancePick(idx, item, resolvedUrl)
                }
                onCandidateFailed(item, attempt, maxAttempts)
            }
            return null
        }

        internal fun resolveQueueItemUrlWithOutcome(
            item: NativeQueueItem,
            localServerPort: Int,
            speculativePrefetch: Boolean = false,
            currentActivePlayUrl: String? = null,
            ignoreCaches: Boolean = false,
            isCancelled: (() -> Boolean)? = null,
            isCompleteCached: (NativeQueueItem) -> Boolean = { false },
            lookupRememberedUrl: (NativeQueueItem) -> String? = { null },
            resolveCatalogSource: ((NativeQueueItem) -> SpeculativePrefetchResolution)? = null
        ): SpeculativePrefetchResolution {
            // 1. 本地音乐及已命中本机下载（local:///）直接放行
            if (item.url.startsWith("local:///")) {
                return SpeculativePrefetchResolution(url = item.url)
            }
            // 2. 自托管私有曲库条目（或携带 /selfhosted 路由的条目）：
            //    严格要求 source=selfhosted 且匹配当前进程端口的受信任回环流地址，绝不落入通用 HTTP 兜底。
            //    普通混合队列推测性预排遇到未命中本机下载的私有流时原地停止预排（不挂载、不探测、不越序跳到后续曲目），
            //    仅当前实际播放地址也是同一私有服务器有效回环流时保留连续预排；实际切歌/自然结束时正常返回回环 URI。
            if (isSelfHostedQueueCandidate(item)) {
                val trustedSelfHostedStream = item.source.trim().equals("selfhosted", ignoreCase = true) &&
                    isTrustedSelfHostedLoopbackStreamUrl(item.url, localServerPort)
                if (!trustedSelfHostedStream) {
                    return SpeculativePrefetchResolution(
                        url = null,
                        stopSpeculativePrequeue = speculativePrefetch
                    )
                }
                if (speculativePrefetch &&
                    !canSpeculativelyPrequeueSelfHostedStream(
                        currentActivePlayUrl = currentActivePlayUrl,
                        candidateStreamUrl = item.url,
                        expectedPort = localServerPort
                    )
                ) {
                    return SpeculativePrefetchResolution(
                        url = null,
                        stopSpeculativePrequeue = true
                    )
                }
                return SpeculativePrefetchResolution(url = item.url)
            }

            if (isCancelled?.invoke() == true) return SpeculativePrefetchResolution()

            // 3. 完整文件优先读取磁盘，避免旧 CDN 地址引发无效网络重试或错误的预加载分片清理。
            if (!ignoreCaches && item.id.isNotBlank()) {
                item.cachedPlaybackUrl(isCompleteCached(item)) {
                    lookupRememberedUrl(item)
                }?.let { return SpeculativePrefetchResolution(url = it) }
            }

            // 4. 网易云 / 全网曲库（external）在线解析
            val itemSource = item.source.ifBlank { "netease" }
            val isExternalSource = itemSource.equals("external", ignoreCase = true)
            if (itemSource.equals("netease", ignoreCase = true) || isExternalSource) {
                return resolveCatalogSource?.invoke(item) ?: SpeculativePrefetchResolution()
            }

            // 5. 其他普通公网 HTTP 来源（如 Bilibili 等）保持原有兜底，但严禁错误端口/回环/私网/带凭据 URL 混入
            if (isAllowedPublicHttpFallbackUrl(item.url)) {
                return SpeculativePrefetchResolution(url = item.url)
            }
            return SpeculativePrefetchResolution()
        }

        internal fun resolveMultiSourceWithPrefetchStopLoss(
            cache: BackgroundPrefetchFailureCache,
            speculativePrefetch: Boolean,
            songId: String,
            songName: String,
            artists: String,
            itemSource: String,
            quality: String,
            accountFingerprint: String,
            configuredSources: List<String>,
            expectedDurationMs: Long,
            fallbackExistingHttpUrl: String?,
            isOnline: () -> Boolean,
            isSourceCooled: (String) -> Boolean,
            stillSameContext: () -> Boolean,
            runUnblock: (
                enabledSources: List<String>,
                onDiagnostics: (com.xiaopang.naiwamusic.server.MusicUnblockEngine.Companion.RequestDiagnostics) -> Unit
            ) -> String?
        ): SpeculativePrefetchResolution {
            val validFallbackUrl = if (
                itemSource.trim().equals("selfhosted", ignoreCase = true) ||
                songId.trim().startsWith("sh_", ignoreCase = true)
            ) {
                null
            } else {
                fallbackExistingHttpUrl?.takeIf { isAllowedPublicHttpFallbackUrl(it) }
            }
            val snapshotEpoch = cache.currentEpoch()
            val failureKey = if (speculativePrefetch) {
                BackgroundPrefetchFailureCache.buildKey(
                    songId = songId,
                    source = itemSource,
                    quality = quality,
                    accountFingerprint = accountFingerprint,
                    configuredSources = configuredSources,
                    expectedDurationMs = expectedDurationMs
                )
            } else null

            val sourcesToQuery = if (speculativePrefetch && failureKey != null) {
                val onlineNow = isOnline()
                if (!onlineNow) {
                    return SpeculativePrefetchResolution(url = validFallbackUrl, suppressedByFailureHint = false)
                }
                val keyword = "$songName $artists".trim()
                val plan = cache.planSourcesForPrefetch(
                    key = failureKey,
                    configuredSources = configuredSources,
                    songId = songId,
                    keyword = keyword,
                    isSourceCooled = isSourceCooled
                )
                if (plan.fullySuppressed) {
                    return if (validFallbackUrl != null) {
                        SpeculativePrefetchResolution(url = validFallbackUrl, suppressedByFailureHint = false)
                    } else {
                        SpeculativePrefetchResolution(url = null, suppressedByFailureHint = true)
                    }
                }
                if (plan.remainingSources.isNotEmpty()) plan.remainingSources else configuredSources
            } else {
                configuredSources
            }

            var callDiag: com.xiaopang.naiwamusic.server.MusicUnblockEngine.Companion.RequestDiagnostics? = null
            val resolvedUrl = runUnblock(sourcesToQuery) { diag -> callDiag = diag }
            if (!stillSameContext()) {
                return SpeculativePrefetchResolution(url = null, suppressedByFailureHint = false)
            }
            if (!resolvedUrl.isNullOrBlank() && resolvedUrl.startsWith("http")) {
                cache.invalidateSong(songId)
                return SpeculativePrefetchResolution(url = resolvedUrl, suppressedByFailureHint = false)
            }
            if (speculativePrefetch && failureKey != null) {
                cache.recordDefinitiveFailuresIfEpochMatches(
                    expectedEpoch = snapshotEpoch,
                    key = failureKey,
                    attemptedSources = sourcesToQuery,
                    diagnostics = callDiag,
                    cancelled = !stillSameContext(),
                    online = isOnline()
                )
            }
            return SpeculativePrefetchResolution(url = validFallbackUrl, suppressedByFailureHint = false)
        }

        internal suspend fun resolveQueueTarget(
            localOrComplete: () -> Boolean, online: () -> Boolean, wait: suspend () -> Unit,
            resolve: () -> String?
        ): String? {
            // Keep a selected online track pending across signal loss, without skipping a cached track.
            if (localOrComplete()) return resolve()
            while (true) {
                awaitOnline(online, wait)
                val url = resolve()
                if (online()) return url
            }
        }

        // Cover full foreground weak-network retry budgets (~36s) before abandoning a torn-down WebView handoff.
        internal const val STARTUP_HANDOFF_TIMEOUT_MS = 40_000L

        internal fun sanitizeSyncUrl(rawUrl: String): String =
            if (AudioCacheManager.isCacheOnlyUrl(rawUrl)) "" else rawUrl

        internal fun isRemoteCacheableHttpUrl(rawUrl: String): Boolean {
            val trimmed = rawUrl.trim()
            if (trimmed.isBlank()) return false
            val lower = trimmed.lowercase()
            if (!lower.startsWith("http://") && !lower.startsWith("https://")) return false
            if (AudioCacheManager.isCacheOnlyUrl(lower)) return false
            val hostPart = lower.substringAfter("://").substringBefore('/').substringBefore('?').substringBefore(':')
            return hostPart.isNotBlank() &&
                hostPart != "127.0.0.1" &&
                hostPart != "localhost"
        }

        internal fun shouldInvalidateResolvedUrlOnResponseCode(responseCode: Int): Boolean =
            responseCode == 403 || responseCode == 404

        internal fun shouldInvalidateResolvedUrlOnError(error: Throwable?): Boolean {
            var cur: Throwable? = error
            var depth = 0
            while (cur != null && depth < 10) {
                if (cur is HttpDataSource.InvalidResponseCodeException &&
                    shouldInvalidateResolvedUrlOnResponseCode(cur.responseCode)
                ) {
                    return true
                }
                cur = cur.cause
                depth++
            }
            return false
        }

        private fun isExternalHttpMediaUrl(rawUrl: String?): Boolean {
            val trimmed = rawUrl?.trim().orEmpty()
            if (!isRemoteCacheableHttpUrl(trimmed)) return false
            val authority = trimmed.lowercase()
                .substringAfter("://")
                .substringBefore('/')
                .substringBefore('?')
                .substringBefore('#')
                .substringAfterLast('@')
            if (authority.startsWith("[")) {
                val ipv6Host = authority.substringAfter('[').substringBefore(']')
                return ipv6Host.isNotBlank() && ipv6Host != "::1" && ipv6Host != "0:0:0:0:0:0:0:1"
            }
            val host = authority.substringBefore(':')
            return host.isNotBlank() &&
                host != "127.0.0.1" &&
                host != "localhost" &&
                !host.startsWith("127.") &&
                host != "0.0.0.0"
        }

        internal fun shouldFailFastRejectedSingleFileAudioLoad(
            dataType: Int,
            trackType: Int,
            hasTrackFormat: Boolean,
            requestUrl: String?,
            redirectedUrl: String?,
            cacheKey: String?,
            exception: Throwable?
        ): Boolean {
            // Progressive single-file remote audio carries DATA_TYPE_MEDIA, TRACK_TYPE_UNKNOWN,
            // null trackFormat, and a non-blank cache key; segmented/HLS/manifest/DRM/local loads do not.
            if (dataType != C.DATA_TYPE_MEDIA) return false
            if (trackType != C.TRACK_TYPE_UNKNOWN || hasTrackFormat) return false
            if (cacheKey.isNullOrBlank()) return false
            if (!isExternalHttpMediaUrl(requestUrl)) return false
            if (!redirectedUrl.isNullOrBlank() && !isExternalHttpMediaUrl(redirectedUrl)) return false
            return shouldInvalidateResolvedUrlOnError(exception)
        }

        internal fun shouldTriggerShortAudioRecovery(
            actualDurationMs: Long,
            expectedDurationMs: Long,
            retryCountForTrack: Int,
            isRemoteHttpUrl: Boolean
        ): Boolean {
            if (!isRemoteHttpUrl) return false
            if (retryCountForTrack >= MAX_SHORT_AUDIO_RETRIES_PER_TRACK) return false
            if (NeteaseApiClient.isTruncatedAudioDuration(actualDurationMs, expectedDurationMs)) return true
            if (actualDurationMs <= 0L || actualDurationMs > SUSPICIOUS_SHORT_DURATION_MAX_MS) return false
            if (expectedDurationMs in 1L until SHORT_TRACK_EXPECTED_THRESHOLD_MS) return false
            return true
        }

        internal fun replacesRemoteStream(oldId: String, oldUrl: String, newId: String, newUrl: String): Boolean =
            oldId.isNotBlank() && oldId == newId && oldUrl != newUrl &&
                isRemoteCacheableHttpUrl(oldUrl) && isRemoteCacheableHttpUrl(newUrl)

        internal fun interruptedAudioResumePosition(
            positionMs: Long, hasCacheKey: Boolean, playingRequested: Boolean
        ): Long? = positionMs.takeIf { it >= 0L && hasCacheKey && playingRequested }

        internal fun resolveBeforeCacheEviction(
            cacheKey: String, evict: (String) -> Boolean, resolveFreshUrl: () -> String?
        ): String? {
            val url = resolveFreshUrl()?.takeIf { it.startsWith("https://") || it.startsWith("http://") }
                ?: return null
            if (cacheKey.isNotBlank() && !evict(cacheKey)) return null
            return url
        }

        internal fun pausedSelectionIndex(
            previousInstanceId: Int, currentInstanceId: Int, paused: Boolean,
            currentId: String, selectedId: String, queueIds: List<String>
        ): Int {
            if (!paused || previousInstanceId != currentInstanceId || selectedId.isBlank() ||
                currentId == selectedId) return -1
            return queueIds.indexOf(selectedId)
        }

        internal fun isStableAfterRecovery(elapsedPlayingMs: Long, advancedMs: Long): Boolean =
            elapsedPlayingMs >= 3_000L && advancedMs >= 1_000L

        internal fun requiresFrontendAudioResolution(source: String): Boolean =
            source.isNotBlank() &&
                !source.equals("netease", ignoreCase = true) &&
                !source.equals("external", ignoreCase = true)

        internal fun hasUsableTransport(isVpn: Boolean, hasUnderlyingInternet: () -> Boolean): Boolean =
            !isVpn || hasUnderlyingInternet()

        internal const val OFFLINE_POLL_INTERVAL_MS = 500L
        internal const val FAST_RECONNECT_STEP_MS = 150L
        internal const val FAST_RECONNECT_CHECKS = 3
        internal const val STABLE_COOLDOWN_STEP_MS = 250L
        internal const val STABLE_COOLDOWN_CHECKS = 4

        internal suspend fun awaitStableLink(
            online: () -> Boolean,
            networkGeneration: () -> Long = { 0L },
            wait: suspend (Long) -> Unit
        ) {
            var observedOffline = false
            var unstable = false
            var baselineGeneration = networkGeneration()
            var linkUp = online()
            while (true) {
                while (!linkUp) {
                    observedOffline = true
                    wait(OFFLINE_POLL_INTERVAL_MS)
                    baselineGeneration = networkGeneration()
                    linkUp = online()
                }
                val fastCheck = observedOffline && !unstable
                val stepMs = if (fastCheck) FAST_RECONNECT_STEP_MS else STABLE_COOLDOWN_STEP_MS
                val checks = if (fastCheck) FAST_RECONNECT_CHECKS else STABLE_COOLDOWN_CHECKS
                var stable = true
                for (i in 0 until checks) {
                    wait(stepMs)
                    linkUp = online()
                    val currentGeneration = if (linkUp) networkGeneration() else baselineGeneration
                    if (!linkUp || currentGeneration != baselineGeneration) {
                        baselineGeneration = currentGeneration
                        stable = false
                        unstable = true
                        break
                    }
                }
                if (stable) return
            }
        }

        internal fun isUsableNetworkCapabilities(
            hasInternet: Boolean,
            hasCaptivePortal: Boolean,
            isNotSuspended: Boolean = true
        ): Boolean = hasInternet && !hasCaptivePortal && isNotSuspended

        internal fun hasExhaustedShortAudioRetries(retryCountForTrack: Int): Boolean =
            retryCountForTrack >= MAX_SHORT_AUDIO_RETRIES_PER_TRACK

        internal fun matchesPreparedNext(
            current: String, expectedCurrent: String, prepared: String, expectedNext: String,
            queueNext: String?, sameInstance: Boolean
        ) = sameInstance && current.isNotBlank() && current == expectedCurrent &&
            prepared.isNotBlank() && prepared != current && prepared == expectedNext && prepared == queueNext

        internal fun shouldCancelPreparedStartOnFailedHandoff(
            pending: PreparedStart?,
            target: String,
            activeInstance: Int,
            activeSong: String,
            userPaused: Boolean,
            now: Long
        ): Boolean =
            pending != null && !userPaused && pending.supersededBy(target, activeInstance, activeSong, now)

        internal fun shouldCancelPendingLoad(
            activeTicket: PendingLoads.Ticket?,
            cancelTicket: PendingLoads.Ticket,
            activeInstance: Int,
            activeSong: String,
            hasNotifiedLoaded: Boolean,
            userPaused: Boolean,
            isNativeManagedTrack: Boolean
        ): Boolean =
            cancelTicket.instanceId > 0 &&
                cancelTicket.song.isNotBlank() &&
                activeTicket === cancelTicket &&
                activeInstance == cancelTicket.instanceId &&
                activeSong == cancelTicket.song &&
                !hasNotifiedLoaded &&
                !userPaused &&
                !isNativeManagedTrack

        internal suspend fun resolveAfterReconnect(
            online: () -> Boolean, wait: suspend (Long) -> Unit, resolve: suspend () -> String?
        ): String? {
            var interrupted = false
            while (true) {
                if (!online()) {
                    interrupted = true
                    awaitOnline(online) { wait(600L) }
                }
                val fresh = resolve()
                if (!online()) { interrupted = true; continue }
                if (!fresh.isNullOrBlank() || !interrupted) return fresh
                // A new network can report connectivity before DNS is ready.
                interrupted = false
                wait(800L)
            }
        }

        internal suspend fun awaitOnline(isOnline: () -> Boolean, wait: suspend () -> Unit) {
            while (!isOnline()) wait()
        }

        @Volatile
        var instance: MusicPlaybackService? = null
            private set

        @Volatile
        var eventEmitter: ((String, String) -> Unit)? = null

        private val visibility = PlaybackVisibility(
            post = { mainHandler.post(it) },
            canSync = { isWebViewReady && eventEmitter != null },
            sync = { instance?.syncStateToWebView() },
            enterBackground = { instance?.onEnteredBackground() }
        )
        private val isAppInForeground: Boolean get() = visibility.foreground

        @Volatile
        var latestSyncedQueue: JsonObject? = null

        internal fun stripUserCookieFromSyncedQueue(payload: JsonObject): JsonObject {
            val copy = payload.deepCopy()
            copy.addProperty("cookie", "")
            copy.getAsJsonArray("items")?.forEach { el ->
                if (el != null && el.isJsonObject) {
                    val itemObj = el.asJsonObject
                    val itemUrl = itemObj.get("url")
                        ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                        ?.asString
                        ?.trim()
                        ?: ""
                    if (itemUrl.isNotEmpty() && isRemoteCacheableHttpUrl(itemUrl)) {
                        itemObj.addProperty("url", "")
                    }
                }
            }
            return copy
        }

        internal fun clearCachedUserCookieFromSyncedQueue() {
            val snapshot = latestSyncedQueue ?: return
            latestSyncedQueue = stripUserCookieFromSyncedQueue(snapshot)
        }

        @Volatile
        var latestEqEnabled: Boolean = false

        val latestEqGainsDb = java.util.concurrent.ConcurrentHashMap<Int, Float>()

        @Volatile
        var latestCrossfadeMs: Long = 0L

        @Volatile
        var latestVolumeNormalization: Boolean = false

        @Volatile
        var latestFavoriteSongId: String = ""

        @Volatile
        var latestFavoriteState: Boolean = false

        @Volatile
        var isWebViewReady: Boolean = false

        private val pendingFavorites = PendingFavoriteQueue()

        internal fun initPendingFavorites(context: Context) {
            val prefs = context.applicationContext.getSharedPreferences("media_favorites", Context.MODE_PRIVATE)
            pendingFavorites.attach(
                { prefs.getString("pending", "[]") ?: "[]" },
                { prefs.edit().putString("pending", it).apply() }
            )
        }

        internal fun hasPendingFavoriteAction(songId: String? = null) = pendingFavorites.contains(songId)

        internal fun shouldIgnoreStaleFavoriteSync(songId: String) =
            songId.isNotBlank() && hasPendingFavoriteAction(songId)

        internal fun peekPendingFavoriteActionsJson() = pendingFavorites.json()

        internal fun acknowledgeFavoriteAction(songId: String, token: String) =
            pendingFavorites.acknowledge(songId, token)

        internal fun isSupportedCustomCommand(action: String): Boolean {
            return action == CUSTOM_CMD_TOGGLE_FAVORITE || action == CUSTOM_CMD_TOGGLE_LYRIC
        }

        internal fun resolveFavoriteIconRes(isFavorite: Boolean): Int {
            return if (isFavorite) R.drawable.ic_media_heart_filled else R.drawable.ic_media_heart_outline
        }

        internal fun resolveLyricIconRes(isEnabled: Boolean): Int {
            return if (isEnabled) R.drawable.ic_media_lyric_on else R.drawable.ic_media_lyric_off
        }

        internal fun appendCoverSizeParam(coverUrl: String, isLocalCover: Boolean): String {
            if (isLocalCover || !coverUrl.startsWith("http") || coverUrl.contains("param=")) {
                return coverUrl
            }
            val hashIdx = coverUrl.indexOf('#')
            val base = if (hashIdx >= 0) coverUrl.substring(0, hashIdx) else coverUrl
            val fragment = if (hashIdx >= 0) coverUrl.substring(hashIdx) else ""
            val separator = if (base.contains('?')) "&" else "?"
            return "${base}${separator}param=300y300$fragment"
        }

        private val pendingActions = mutableListOf<(MusicPlaybackService) -> Unit>()
        private val mainHandler by lazy { Handler(Looper.getMainLooper()) }

        fun ensureStarted(context: Context, onReady: (MusicPlaybackService) -> Unit) {
            mainHandler.post {
                val svc = instance
                if (svc != null) {
                    onReady(svc)
                } else {
                    pendingActions.add(onReady)
                    val intent = Intent(context.applicationContext, MusicPlaybackService::class.java)
                    try {
                        ContextCompat.startForegroundService(context.applicationContext, intent)
                    } catch (e: Exception) {
                        Log.w(TAG, "startForegroundService fallback: ${e.message}")
                        context.applicationContext.startService(intent)
                    }
                }
            }
        }

        fun onAppForegroundChanged(inForeground: Boolean) {
            visibility.update(inForeground)
        }
    }

    internal data class NativeQueueItem(
        val id: String,
        val name: String,
        val artist: String,
        val album: String,
        val cover: String,
        val url: String,
        val source: String,
        val dt: Long,
        val isPodcast: Boolean = false,
        val preferDownloaded: Boolean = false
    ) {
        // Resolve only the target of a handoff, never the entire queue on the UI thread.
        // Keep this a copy so deletion or replacement is picked up on the next pass.
        fun forPlayback(lookup: (String) -> String?): NativeQueueItem {
            if (!preferDownloaded || isPodcast || url.startsWith("local://") ||
                source.equals("local", true) || source.equals("bilibili", true) ||
                !DOWNLOAD_ID.matches(id)
            ) return this
            val path = runCatching { lookup(id) }.getOrNull() ?: return this
            if (!path.startsWith("/") || path.startsWith("//") || path.length < 2) return this
            return copy(url = "local:///" + URLEncoder.encode(path, "UTF-8").replace("+", "%20"))
        }

        fun cachedPlaybackUrl(complete: Boolean, rememberedUrl: () -> String?): String? =
            if (complete) "${LOCAL_CACHE_SYNTHETIC_URL_PREFIX}$id" else rememberedUrl()

        companion object {
            private val DOWNLOAD_ID = Regex("""(?:[1-9]\d*|(?:ext|sh)_[^/\\\x00-\x1f]+)""")

            fun downloadChoiceChanged(
                targetId: String, previous: List<NativeQueueItem>, incoming: List<NativeQueueItem>?
            ): Boolean {
                if (targetId.isBlank() || incoming == null) return false
                val before = previous.firstOrNull { it.id == targetId } ?: return false
                val after = incoming.firstOrNull { it.id == targetId } ?: return false
                return before.preferDownloaded != after.preferDownloaded
            }
        }
    }

    private fun queuePlaybackItem(item: NativeQueueItem): NativeQueueItem =
        item.forPlayback { NativeDownloadManager.findQueuedSongPath(this, it) }

    private val gson = Gson()
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val uiHandler = Handler(Looper.getMainLooper())

    private lateinit var exoPlayer: ExoPlayer
    private lateinit var wrappedPlayer: ForwardingPlayer
    private lateinit var mediaSession: MediaSession
    private var transitionWakeLock: PowerManager.WakeLock? = null

    private var equalizer: Equalizer? = null
    private var eqEnabled: Boolean = false
    private val eqGainsDb = LinkedHashMap<Int, Float>()

    // 切歌淡入淡出与响度平滑
    private var loudnessEnhancer: LoudnessEnhancer? = null
    private var desiredUserVolume: Float = 1.0f
    private var crossfadeDurationMs: Long = 0L
    private var volumeNormalizationEnabled: Boolean = false
    private var volumeFadeJob: Job? = null
    private var pendingFadeInOnReady: Boolean = false

    @Volatile
    private var currentInstanceId: Int = 0
    private val audioOutputRetry = AudioOutputRetry()
    // A failed candidate is still owned by the foreground coordinator until it
    // starts its replacement or settles this exact pending load.
    private var startupHandoff: StartupHandoff? = null
    private val sessionErrors = SessionErrors()
    private val endAbandonedHandoff = Runnable {
        startupHandoff?.let { finishStartupHandoff(it.ticket) }
    }
    private var nativeInstanceSeq: Int = 0
    @Volatile
    private var progress = BufferingRecovery.Progress(0, "")
    private fun currentProgress() = progress.forTrack(currentInstanceId, currentSongId)
    private val cachedPositionSec get() = currentProgress().position
    private val cachedDurationSec get() = currentProgress().duration
    private val cachedIsPlaying get() = currentProgress().playing

    @Volatile
    private var currentSongId: String = ""
    @Volatile
    private var currentTitle: String = "小庞奶娃音乐"
    @Volatile
    private var currentArtist: String = ""
    @Volatile
    private var currentAlbum: String = ""
    @Volatile
    private var currentCoverUrl: String = ""
    @Volatile
    private var currentPlayUrl: String = ""
    @Volatile
    private var currentExpectedDurationMs: Long = 0L

    private var shortAudioRetryTrackKey: String = ""
    private var shortAudioRetryCount: Int = 0
    private var shortAudioRetryJob: Job? = null
    private var bufferingTimeout: Runnable? = null
    private var economyCheck: Runnable? = null
    private var economyJob: Job? = null
    @Volatile
    private var streamQuality: Map<String, Any>? = null
    @Volatile
    private var currentTrackTemporaryDowngrade: Boolean = false
    @Volatile
    private var currentTrackManualSourceNoCache: Boolean = false
    @Volatile
    private var currentTrackEffectiveQuality: String = ""
    private var interruptedRetryInstanceId: Int? = null
    private var pausedRecoveryState: BufferingRecovery.Pending? = null
    private var reusedStreamInstance: Int? = null
    private var recoveryPlayStartedAt: Long? = null
    private var recoveryPlayStartedPosition = 0L
    private val sourceResolutionRequests = ConcurrentHashMap<Int, CompletableDeferred<String?>>()
    @Volatile
    private var audioRecoveryGeneration = 0
    private var currentArtworkBitmap: Bitmap? = null
    private var currentArtworkBytes: ByteArray? = null
    @Volatile
    private var suppressDiscontinuitySeekEvent: Boolean = false
    private var hasNotifiedLoaded: Boolean = false
    private val startupConfirmationGate = StartupConfirmationGate()
    private var isForegroundStarted: Boolean = false
    private var isNativeManagedTrack: Boolean = false
    @Volatile
    private var isTransitioningTrack: Boolean = false
    private var userPaused: Boolean = false
    private var nativeConsecutiveFails: Int = 0

    // 原生后台播放队列缓存（由前端实时同步，供无缝预装下一首与息屏连播使用）
    private var nativeQueue: List<NativeQueueItem> = emptyList()
    @Volatile
    private var nativeQueueIndex: Int = 0
    @Volatile
    private var currentSource: String = "netease"
    private var nativePlayMode: Int = 0 // 0=顺序/列表循环, 1=单曲循环, 2=随机(已洗牌), 3=心动
    @Volatile
    private var nativeMusicQuality: String = "higher"
    private var nativeUnblockSources: List<String> = listOf("pyncmd", "gdmusic", "migu", "kugou", "kuwo")
    @Volatile
    private var nativeUserCookie: String = ""
    @Volatile
    private var queueRevision: Long = 0L
    @Volatile
    private var nativeIsFm: Boolean = false
    private var stopAfterCurrent: Boolean = false
    @Volatile
    private var currentIsFavorite: Boolean = false
    @Volatile
    private var currentLyricEnabled: Boolean = false

    private var pendingAutoNextRunnable: Runnable? = null
    private var nativeAdvanceJob: Job? = null
    @Volatile
    private var nativeAdvanceSeq: Int = 0
    private val resolvedUrlCache = ResolvedUrlCache()
    // Previously played streams only. A URL merely returned by a resolver is not proof
    // that the existing cached bytes belong to that recording.
    private val playedStreams = ResolvedUrlCache(ttlMs = 180_000L, maxEntries = 12)
    private val backgroundPrefetchFailureCache = BackgroundPrefetchFailureCache()

    internal fun getBackgroundPrefetchFailureStats(): BackgroundPrefetchFailureCache.Stats =
        backgroundPrefetchFailureCache.getStats()
    private var prebufferJob: Job? = null
    private data class Preparation(
        val instance: Int,
        val quality: String,
        val account: String,
        val revision: Long,
        val index: Int,
        val target: String?,
        val secondTarget: String?,
        val fm: Boolean
    )
    private var pendingPreparation: Preparation? = null
    private val prefetchGate = NextTrackPrefetchGate()
    /** One output retry per instance. A write failure is eligible only during an unconfirmed start. */
    internal class AudioOutputRetry {
        private var attemptedInstance: Int? = null

        fun tryPrepare(
            instanceId: Int,
            errorCode: Int,
            positionMs: Long,
            playRequested: Boolean,
            stillCurrent: () -> Boolean,
            prepare: () -> Unit
        ) = tryPrepare(instanceId, errorCode, positionMs, playRequested, false, stillCurrent, prepare)

        fun tryPrepare(
            instanceId: Int,
            errorCode: Int,
            positionMs: Long,
            playRequested: Boolean,
            unconfirmedStart: Boolean,
            stillCurrent: () -> Boolean,
            prepare: () -> Unit
        ): Boolean {
            val eligible = when (errorCode) {
                PlaybackException.ERROR_CODE_AUDIO_TRACK_INIT_FAILED -> positionMs == 0L
                PlaybackException.ERROR_CODE_AUDIO_TRACK_WRITE_FAILED ->
                    unconfirmedStart && positionMs in 0L..500L
                else -> false
            }
            if (!eligible || instanceId == 0 || attemptedInstance == instanceId ||
                !playRequested || !stillCurrent()
            ) return false
            attemptedInstance = instanceId
            return try {
                prepare()
                true
            } catch (_: IllegalStateException) {
                false
            }
        }
    }

    internal class StartupHandoff(val ticket: PendingLoads.Ticket, private val failure: Throwable) {
        fun matches(instanceId: Int, songId: String, error: Throwable?): Boolean =
            ticket.instanceId == instanceId && ticket.song == songId && error === failure
    }

    // stop() and setMediaItem() can still expose the previous exception until
    // prepare(). Only that exact exception is obsolete for the new selection.
    internal class SessionErrors {
        private var superseded: Throwable? = null
        fun supersede(error: Throwable?) { superseded = error }
        fun isSuperseded(error: Throwable?) = error != null && error === superseded
        fun onErrorChanged(error: Throwable?) {
            if (error !== superseded) superseded = null
        }
    }

    internal data class LoadErrorTarget(
        val requestUrl: String?,
        val redirectedUrl: String?,
        val cacheKey: String?
    )

    internal class RejectedSingleFileAudioLoadErrorHandlingPolicy(
        private val delegate: LoadErrorHandlingPolicy = DefaultLoadErrorHandlingPolicy(),
        private val extractTarget: (LoadErrorHandlingPolicy.LoadErrorInfo) -> LoadErrorTarget = { info ->
            LoadErrorTarget(
                requestUrl = info.loadEventInfo.dataSpec.uri.toString(),
                redirectedUrl = info.loadEventInfo.uri.toString(),
                cacheKey = info.loadEventInfo.dataSpec.key
            )
        }
    ) : LoadErrorHandlingPolicy by delegate {
        override fun getRetryDelayMsFor(loadErrorInfo: LoadErrorHandlingPolicy.LoadErrorInfo): Long {
            val target = extractTarget(loadErrorInfo)
            if (shouldFailFastRejectedSingleFileAudioLoad(
                    dataType = loadErrorInfo.mediaLoadData.dataType,
                    trackType = loadErrorInfo.mediaLoadData.trackType,
                    hasTrackFormat = loadErrorInfo.mediaLoadData.trackFormat != null,
                    requestUrl = target.requestUrl,
                    redirectedUrl = target.redirectedUrl,
                    cacheKey = target.cacheKey,
                    exception = loadErrorInfo.exception
                )
            ) {
                return C.TIME_UNSET
            }
            return delegate.getRetryDelayMsFor(loadErrorInfo)
        }
    }

    // An audioLoad can still be waiting for the service or main thread when
    // another song is selected. Use identity even for A → B → A.
    internal class PendingLoads {
        class Ticket(val song: String, val instanceId: Int = 0) {
            internal val active = java.util.concurrent.atomic.AtomicBoolean(true)
            internal val cancelDispatched = java.util.concurrent.atomic.AtomicBoolean(false)
        }
        private val latest = java.util.concurrent.atomic.AtomicReference<Ticket>()

        fun begin(song: String, instanceId: Int = 0): Ticket {
            val next = Ticket(song, instanceId)
            latest.getAndSet(next)?.active?.set(false)
            return next
        }

        fun isCurrent(ticket: Ticket): Boolean = latest.get() === ticket && ticket.active.get()

        fun supersede(target: String) {
            val ticket = latest.get() ?: return
            if (target.isNotBlank() && ticket.song != target) {
                ticket.active.set(false)
            }
        }

        fun cancel(instanceId: Int, song: String): Ticket? {
            if (instanceId <= 0 || song.isBlank()) return null
            val ticket = latest.get() ?: return null
            if (ticket.instanceId != instanceId || ticket.song != song) return null
            ticket.active.set(false)
            return if (ticket.cancelDispatched.compareAndSet(false, true)) ticket else null
        }

        fun revokeCurrent(): Ticket? {
            val ticket = latest.get() ?: return null
            val revokedNow = ticket.active.compareAndSet(true, false)
            latest.compareAndSet(ticket, null)
            return if (revokedNow) ticket else null
        }
    }

    internal data class PreparedStart(val instance: Int, val song: String, val startedAt: Long) {
        fun supersededBy(target: String, activeInstance: Int, activeSong: String, now: Long): Boolean =
            target.isNotBlank() && target != song && activeInstance == instance && activeSong == song &&
                now - startedAt in 0L..600L
    }

    @Volatile private var preparedStart: PreparedStart? = null
    @Volatile private var activePendingLoadTicket: PendingLoads.Ticket? = null
    private var prequeuedForInstanceId: Int = 0
    private var prequeuedNextSongId: String = ""
    private var pendingTrackSyncJson: String? = null
    private var seekConfirmRunnable: Runnable? = null
    private val seeks = BufferingRecovery.Seeks()
    private val preparing = BufferingRecovery.Preparation()

    private val bluetoothResumeGuard = BluetoothAutoResumeGuard()
    private val playbackConfirmationTracker = PlaybackConfirmationTracker()
    private var audioDeviceCallback: AudioDeviceCallback? = null
    private var pendingBluetoothResumeRunnable: Runnable? = null
    private val defaultNetworkGeneration = AtomicLong(0L)
    private var preloadNetworkCallback: ConnectivityManager.NetworkCallback? = null
    private var preloadPolicyReceiver: BroadcastReceiver? = null
    private var lastPreloadEnvironment: PreloadEnvironment? = null
    private val preloadEnvChangeRunnable = Runnable { applyPreloadEnvironmentChange() }

    private val httpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(12, TimeUnit.SECONDS)
            .readTimeout(25, TimeUnit.SECONDS)
            .dns(SafeHttpGuard.createPublicIpOnlyDns())
            .followRedirects(true)
            .followSslRedirects(true)
            .addInterceptor { chain ->
                val req = chain.request()
                val host = req.url.host.lowercase()
                val builder = req.newBuilder()
                    .header(
                        "User-Agent",
                        "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36"
                    )
                    // 禁用 gzip 透明压缩，确保 CDN 返回真实 Content-Length 以支持 HTTP Range 拖拽 Seek
                    .header("Accept-Encoding", "identity")
                if (host.contains("bilivideo") || host.contains("bilibili") || host.contains("akamaized")) {
                    builder.header("Referer", "https://www.bilibili.com/")
                } else if (host.contains("music.126.net")) {
                    builder.header("Referer", "https://music.163.com/")
                }
                chain.proceed(builder.build())
            }
            .build()
    }

    /** 仅用于读取本机内置回环服务的本地音频封面（禁止重定向） */
    private val localCoverClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(8, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
            .build()
    }

    /** 仅用于播放本机内置回环代理的自托管私有曲库音频流（严格限定 127.0.0.1:<port>/selfhosted/stream，禁止重定向） */
    private val localLoopbackStreamClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
            .addInterceptor { chain ->
                val req = chain.request().newBuilder()
                    .header("Accept-Encoding", "identity")
                    .build()
                chain.proceed(req)
            }
            .build()
    }

    private var widgetTickCounter: Int = 0

    private fun recordPlayedStreamIfEligible() {
        val source = exoPlayer.currentMediaItem?.localConfiguration
        if (!currentTrackTemporaryDowngrade &&
            !currentTrackManualSourceNoCache &&
            source != null && source.customCacheKey == "song_${currentSongId}_${nativeMusicQuality}" &&
            source.uri.toString() == currentPlayUrl && isRemoteCacheableHttpUrl(currentPlayUrl)
        ) {
            playedStreams.put(
                currentSongId, nativeMusicQuality, currentPlayUrl,
                currentSource, accountCacheFingerprint(nativeUserCookie)
            )
        }
    }

    private fun confirmPendingStartupPlayback() {
        hasNotifiedLoaded = true
        activePendingLoadTicket = null
        recordPlayedStreamIfEligible()
        emitAudioEvent("loaded")
        emitAudioEvent("play")
        syncStreamQuality()
        if (!userPaused) {
            scheduleGaplessNextTrack(forceRefresh = false)
        }
        updateNotification()
    }

    private fun releasePendingStartupOnUserPause() {
        if (startupConfirmationGate.releaseIfReadyOnUserPause(currentInstanceId, currentSongId, currentPlayUrl)) {
            hasNotifiedLoaded = true
            activePendingLoadTicket = null
            emitAudioEvent("loaded", startupPaused = true)
            emitAudioEvent("pause")
        }
    }

    private fun clearStartupHandoff() {
        startupHandoff = null
        uiHandler.removeCallbacks(endAbandonedHandoff)
    }

    private fun finishStartupHandoff(ticket: PendingLoads.Ticket) {
        val handoff = startupHandoff ?: return
        if (handoff.ticket !== ticket) return
        clearStartupHandoff()
        // Publish the real terminal error. Don't touch a later attempt, even for the same song.
        if (handoff.matches(currentInstanceId, currentSongId, exoPlayer.playerError) &&
            exoPlayer.playbackState == Player.STATE_IDLE && exoPlayer.playWhenReady
        ) {
            exoPlayer.pause()
            updateNotification()
        }
    }

    private fun awaitingStartupReplacement(): Boolean =
        startupHandoff?.matches(currentInstanceId, currentSongId, exoPlayer.playerError) == true

    private fun retryingFailedItem(): Boolean =
        !userPaused && exoPlayer.playWhenReady && exoPlayer.playbackState == Player.STATE_IDLE &&
            exoPlayer.playerError != null &&
            (awaitingStartupReplacement() || pausedRecoveryState?.instanceId == currentInstanceId)

    private val progressTicker = object : Runnable {
        override fun run() {
            if (::exoPlayer.isInitialized && exoPlayer.isPlaying) {
                val startedAt = recoveryPlayStartedAt
                if (startedAt != null &&
                    isStableAfterRecovery(
                        SystemClock.elapsedRealtime() - startedAt,
                        exoPlayer.currentPosition - recoveryPlayStartedPosition
                    )
                ) {
                    interruptedRetryInstanceId = null
                    reusedStreamInstance = null
                    recoveryPlayStartedAt = null
                    nativeConsecutiveFails = 0
                }
                snapshotPlayerState()
                val mediaItem = exoPlayer.currentMediaItem
                val posMs = exoPlayer.currentPosition
                if (startupConfirmationGate.onProgress(
                        instanceId = currentInstanceId,
                        songId = currentSongId,
                        playUrl = currentPlayUrl,
                        mediaId = mediaItem?.mediaId,
                        mediaUri = mediaItem?.localConfiguration?.uri?.toString(),
                        isPlaying = !userPaused && exoPlayer.isPlaying,
                        nowMs = SystemClock.elapsedRealtime(),
                        positionMs = posMs
                    )
                ) {
                    confirmPendingStartupPlayback()
                }
                if (mediaItem != null &&
                    mediaItem.mediaId == currentSongId &&
                    mediaItem.localConfiguration?.uri?.toString() == currentPlayUrl
                ) {
                    val expectedDt = currentExpectedDurationMs.takeIf { it > 0L }
                        ?: nativeQueue.firstOrNull { it.id == currentSongId }?.dt
                        ?: 0L
                    val isPodcast = mediaItem.mediaMetadata.extras?.getBoolean("isPodcast") == true
                    val actualDurMs = exoPlayer.duration
                    val snapshotInstance = currentInstanceId
                    val snapshotSongId = currentSongId
                    val snapshotSource = currentSource
                    val snapshotTitle = currentTitle
                    val snapshotArtist = currentArtist
                    val snapshotUrl = currentPlayUrl
                    if (playbackConfirmationTracker.onProgress(
                            instanceId = snapshotInstance,
                            songId = snapshotSongId,
                            playUrl = snapshotUrl,
                            isPlaying = true,
                            positionMs = posMs,
                            actualDurationMs = actualDurMs,
                            expectedDurationMs = expectedDt,
                            isPodcast = isPodcast
                        )
                    ) {
                        val engine = NaiwaApp.instance.unblockEngine
                        val snapshotGen = engine.crossPlatformClearGeneration()
                        serviceScope.launch(Dispatchers.IO) {
                            runCatching {
                                engine.confirmPlaybackForUrl(
                                    originalSource = snapshotSource,
                                    songId = snapshotSongId,
                                    songName = snapshotTitle,
                                    artists = snapshotArtist,
                                    expectedDurationMs = expectedDt,
                                    actualDurationMs = actualDurMs,
                                    playUrl = snapshotUrl,
                                    expectedGeneration = snapshotGen
                                )
                            }
                        }
                    }
                }
                ListeningStatsTracker.flushPeriodic(this@MusicPlaybackService)
                if (!startupConfirmationGate.isPendingFor(currentInstanceId, currentSongId, currentPlayUrl)) {
                    emitAudioEvent("timeupdate")
                }
                widgetTickCounter++
                if (widgetTickCounter >= 12) { // 约每 2.4 秒同步一次桌面小组件进度条与播放态，兼具流畅与省电
                    widgetTickCounter = 0
                    pushWidgetState()
                }
                uiHandler.postDelayed(this, 200)
            }
        }
    }

    override fun onCreate() {
        super.onCreate()
        initPendingFavorites(this)
        setMediaNotificationProvider(object : MediaNotification.Provider {
            override fun createNotification(
                mediaSession: MediaSession,
                customLayout: ImmutableList<CommandButton>,
                actionFactory: MediaNotification.ActionFactory,
                onNotificationChangedCallback: MediaNotification.Provider.Callback
            ): MediaNotification {
                return MediaNotification(NOTIFICATION_ID, buildNotification())
            }

            override fun handleCustomCommand(
                session: MediaSession,
                action: String,
                extras: Bundle
            ): Boolean {
                return when (action) {
                    CUSTOM_CMD_TOGGLE_FAVORITE -> {
                        handleToggleFavoriteFromMedia()
                        true
                    }
                    CUSTOM_CMD_TOGGLE_LYRIC -> {
                        handleToggleLyricFromMedia()
                        true
                    }
                    else -> false
                }
            }
        })
        initWakeLock()
        createNotificationChannel()
        initPlayerAndSession()
        registerBluetoothAudioDeviceCallback()
        registerPreloadEnvironmentObservers()
        instance = this

        latestSyncedQueue?.let { syncQueue(it) }

        val queued = ArrayList(pendingActions)
        pendingActions.clear()
        queued.forEach { action ->
            runCatching { action(this) }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        super.onStartCommand(intent, flags, startId)
        // 先确保前台通知已启动（避免 Android 8+ ForegroundServiceDidNotStartInTimeException）
        ensureForegroundNotification()
        when (intent?.action) {
            ACTION_PREV -> handleExternalTrackCommand("previoustrack", -1)
            ACTION_NEXT -> handleExternalTrackCommand("nexttrack", 1)
            ACTION_PLAY_PAUSE -> handlePlayPauseToggle(allowColdLaunch = true)
            ACTION_TOGGLE_FAVORITE -> handleToggleFavoriteFromMedia()
            ACTION_TOGGLE_LYRIC -> handleToggleLyricFromMedia()
            ACTION_UNLOCK_LYRIC -> {
                FloatingLyricManager.activeInstance?.setLocked(false)
            }
        }
        return START_STICKY
    }

    fun getCurrentPositionMs(): Long {
        preparing.position(currentInstanceId)?.let { return it }
        pausedRecoveryState?.forInstance(currentInstanceId)?.let { return it.resumePosMs }
        return if (::exoPlayer.isInitialized) exoPlayer.currentPosition.coerceAtLeast(0L)
        else (cachedPositionSec * 1000.0).toLong().coerceAtLeast(0L)
    }

    fun getCurrentDurationMs(): Long {
        if (preparing.position(currentInstanceId) != null) return currentExpectedDurationMs.coerceAtLeast(0L)
        if (::exoPlayer.isInitialized) {
            val dur = exoPlayer.duration
            if (dur > 0 && dur != C.TIME_UNSET) return dur
        }
        return (cachedDurationSec * 1000.0).toLong().coerceAtLeast(0L)
    }

    fun isEffectivelyPlaying(): Boolean {
        if (!::exoPlayer.isInitialized) return cachedIsPlaying
        val state = exoPlayer.playbackState
        return exoPlayer.isPlaying || (
            exoPlayer.playWhenReady &&
                !userPaused &&
                state != Player.STATE_ENDED &&
                state != Player.STATE_IDLE
            )
    }

    internal fun controlState(): BufferingRecovery.ControlState {
        val initialized = ::exoPlayer.isInitialized
        return BufferingRecovery.ControlState(
            effectivelyPlaying = isEffectivelyPlaying(),
            transitioning = isTransitioningTrack,
            userPaused = userPaused,
            hasMediaItem = initialized && exoPlayer.mediaItemCount > 0,
            hasPendingRecovery = pausedRecoveryState?.forInstance(currentInstanceId) != null ||
                awaitingStartupReplacement(),
            hasPendingPreparation = preparing.position(currentInstanceId) != null
        )
    }

    private fun handlePlayPauseToggle(allowColdLaunch: Boolean) {
        when (controlState().toggleAction(allowColdLaunch = allowColdLaunch)) {
            BufferingRecovery.ControlAction.PAUSE -> pause()
            BufferingRecovery.ControlAction.PLAY -> play()
            BufferingRecovery.ControlAction.OPEN_APP -> {
                // 服务冷启动尚无音轨时，拉起主界面并自动续播上次歌曲
                runCatching {
                    val launchIntent = Intent(this, MainActivity::class.java).apply {
                        action = "com.xiaopang.naiwamusic.WIDGET_AUTOPLAY"
                        putExtra("widget_autoplay", true)
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                    }
                    startActivity(launchIntent)
                }
            }
        }
    }

    fun hasActiveTrack(): Boolean {
        return ::exoPlayer.isInitialized &&
            (exoPlayer.mediaItemCount > 0 || (currentSongId.isNotBlank() && currentPlayUrl.isNotBlank()))
    }

    fun hasControllableTrack(): Boolean = ::exoPlayer.isInitialized && controlState().hasControllableTrack

    fun isCurrentlyPlaying(): Boolean = controlState().showsPause

    fun isActuallyPlaying(): Boolean = ::exoPlayer.isInitialized && exoPlayer.isPlaying

    fun getCurrentSongId(): String = currentSongId
    fun getCurrentSongTitle(): String = currentTitle
    fun getCurrentSongArtist(): String = currentArtist
    fun getCurrentArtworkBitmap(): Bitmap? = currentArtworkBitmap

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? {
        return if (::mediaSession.isInitialized) mediaSession else null
    }

    override fun onUpdateNotification(session: MediaSession, startInForegroundRequired: Boolean) {
        if (isForegroundStarted || isTransitioningTrack || hasActiveTrack()) {
            ensureForegroundNotification()
            updateNotification()
        }
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        if (!isEffectivelyPlaying() && !isTransitioningTrack) {
            stopSelf()
        }
    }

    override fun onDestroy() {
        clearStartupHandoff()
        pushWidgetState(forcePaused = true)
        ListeningStatsTracker.onPlayStateChanged(
            this,
            false,
            currentSongId,
            currentTitle,
            currentArtist,
            currentCoverUrl
        )
        cancelNativeAutoAdvance()
        cancelVolumeFade()
        pendingBluetoothResumeRunnable?.let { uiHandler.removeCallbacks(it) }
        pendingBluetoothResumeRunnable = null
        unregisterBluetoothAudioDeviceCallback()
        unregisterPreloadEnvironmentObservers()
        seekConfirmRunnable?.let { uiHandler.removeCallbacks(it) }
        uiHandler.removeCallbacks(progressTicker)
        releaseTransitionWakeLock()
        releaseEqualizer()
        releaseLoudnessEnhancer()
        if (::mediaSession.isInitialized) {
            runCatching { removeSession(mediaSession) }
            mediaSession.release()
        }
        if (::exoPlayer.isInitialized) {
            exoPlayer.release()
        }
        if (!isAppInForeground) {
            FloatingLyricManager.activeInstance?.let { mgr ->
                if (mgr.hasAttachedActivity()) {
                    mgr.suspendForServiceStop()
                } else {
                    mgr.release()
                }
            }
        }
        serviceScope.cancel()
        instance = null
        super.onDestroy()
    }

    private fun initWakeLock() {
        runCatching {
            val pm = getSystemService(PowerManager::class.java)
            transitionWakeLock = pm.newWakeLock(
                PowerManager.PARTIAL_WAKE_LOCK,
                "XiaoPangNaiwaMusic:TrackTransition"
            ).apply {
                setReferenceCounted(false)
            }
        }
    }

    @SuppressLint("WakelockTimeout")
    private fun acquireTransitionWakeLock(timeoutMs: Long = 30_000L) {
        runCatching {
            transitionWakeLock?.let { wl ->
                if (!wl.isHeld) {
                    wl.acquire(timeoutMs)
                }
            }
        }
    }

    private fun releaseTransitionWakeLock() {
        runCatching {
            transitionWakeLock?.let { wl ->
                if (wl.isHeld) wl.release()
            }
        }
    }

    private fun snapshotPlayerState() {
        if (!::exoPlayer.isInitialized) return
        val pendingStartup = startupConfirmationGate.isPendingFor(
            currentInstanceId, currentSongId, currentPlayUrl
        ) || awaitingStartupReplacement()
        preparing.position(currentInstanceId)?.let {
            progress = BufferingRecovery.Progress(
                currentInstanceId, currentSongId,
                it / 1000.0, currentExpectedDurationMs.coerceAtLeast(0L) / 1000.0,
                playing = false,
                unconfirmedStartup = pendingStartup
            )
            return
        }
        // stop() can synchronously emit callbacks for the item we just replaced.
        if (exoPlayer.currentMediaItem?.mediaId != currentSongId) return
        val pending = pausedRecoveryState?.forInstance(currentInstanceId)
        val posMs = pending?.resumePosMs ?: exoPlayer.currentPosition.coerceAtLeast(0L)
        val durMs = pending?.expectedDurationMs?.takeIf { it > 0 } ?: exoPlayer.duration
        progress = BufferingRecovery.Progress(
            currentInstanceId, currentSongId, posMs / 1000.0,
            if (durMs > 0 && durMs != C.TIME_UNSET) durMs / 1000.0 else 0.0,
            exoPlayer.isPlaying,
            unconfirmedStartup = pendingStartup
        )
    }

    private fun captureStreamQuality(): Map<String, Any>? {
        val config = exoPlayer.currentMediaItem?.localConfiguration ?: return null
        if (!isRemoteCacheableHttpUrl(currentPlayUrl)) return null
        val economy = config.customCacheKey?.endsWith(BufferingRecovery.CACHE_SUFFIX) == true
        val format = exoPlayer.audioFormat
        val bitrate = BufferingRecovery.compressedBitrate(
            format?.sampleMimeType, format?.averageBitrate ?: 0, economy
        )
        return buildStreamQualityPayload(
            songId = currentSongId,
            instanceId = currentInstanceId,
            bitrate = bitrate,
            economy = economy,
            host = config.uri.host,
            temporaryDowngrade = currentTrackTemporaryDowngrade,
            effectiveQuality = currentTrackEffectiveQuality,
            requestedQuality = nativeMusicQuality
        )
    }

    private fun syncStreamQuality() {
        streamQuality?.takeIf { it["instanceId"] == currentInstanceId && it["songId"] == currentSongId }
            ?.let { eventEmitter?.invoke("audio-quality-changed", gson.toJson(it)) }
    }

    private fun initPlayerAndSession() {
        val okHttpDataSourceFactory = OkHttpDataSource.Factory(httpClient)
        val localLoopbackFactory = OkHttpDataSource.Factory(localLoopbackStreamClient)
        val dataSourceFactory = AudioCacheManager.buildDataSourceFactory(
            context = this,
            httpFactory = okHttpDataSourceFactory,
            loopbackFactory = localLoopbackFactory,
            isLoopbackStreamUri = { uri ->
                isTrustedSelfHostedLoopbackStreamUrl(uri?.toString(), NaiwaApp.instance.localServerPort)
            }
        )
        // 强制启用 CBR/MP3/ADTS 拖拽索引估算，解决部分在线音源进度条无法拖动/拖后无声跳回的问题
        val extractorsFactory = DefaultExtractorsFactory()
            .setConstantBitrateSeekingEnabled(true)
            .setConstantBitrateSeekingAlwaysEnabled(true)
        val mediaSourceFactory = DefaultMediaSourceFactory(dataSourceFactory, extractorsFactory)
            .setLoadErrorHandlingPolicy(RejectedSingleFileAudioLoadErrorHandlingPolicy())

        val audioAttributes = AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
            .build()

        // Reduce tap-to-sound latency while retaining a larger buffer after an actual underrun.
        val loadControl = DefaultLoadControl.Builder()
            .setBufferDurationsMs(30_000, 55_000, START_BUFFER_MS, STALL_BUFFER_MS)
            .build()
        exoPlayer = ExoPlayer.Builder(this)
            .setLoadControl(loadControl)
            .setMediaSourceFactory(mediaSourceFactory)
            .setAudioAttributes(audioAttributes, true)
            .setHandleAudioBecomingNoisy(true)
            .setWakeMode(C.WAKE_MODE_NETWORK)
            .build()

        exoPlayer.addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(playbackState: Int) {
                snapshotPlayerState()
                cancelBufferingTimeout()
                when (playbackState) {
                    Player.STATE_BUFFERING -> {
                        if (!userPaused && exoPlayer.playWhenReady) {
                            emitAudioEvent("buffering")
                            armBufferingTimeout()
                        }
                    }
                    Player.STATE_READY -> {
                        if (!hasNotifiedLoaded && maybeRecoverShortPlaceholderAudio()) {
                            return
                        }
                        confirmSeekIfReady()
                        isTransitioningTrack = false
                        releaseTransitionWakeLock()
                        if (!hasNotifiedLoaded) {
                            val readyDecision = startupConfirmationGate.onReady(
                                instanceId = currentInstanceId,
                                songId = currentSongId,
                                playUrl = currentPlayUrl,
                                userPaused = userPaused
                            )
                            val shouldInitHardware = readyDecision != StartupConfirmationGate.ReadyDecision.HOLD_SUBSEQUENT_READY
                            if (shouldInitHardware) {
                                initHardwareEqualizer(exoPlayer.audioSessionId)
                                initLoudnessEnhancer(exoPlayer.audioSessionId)
                                if (pendingFadeInOnReady && !userPaused) {
                                    pendingFadeInOnReady = false
                                    val fadeMs = crossfadeDurationMs.coerceIn(0L, 3000L)
                                    if (fadeMs > 0L) {
                                        animateVolumeTo(effectiveTargetVolume(), fadeMs, fromVolume = 0.02f)
                                    } else {
                                        exoPlayer.volume = effectiveTargetVolume()
                                    }
                                } else if (readyDecision == StartupConfirmationGate.ReadyDecision.RELEASE_PAUSED_LOAD) {
                                    pendingFadeInOnReady = false
                                    exoPlayer.volume = effectiveTargetVolume()
                                }
                            }
                            when (readyDecision) {
                                StartupConfirmationGate.ReadyDecision.PASS_THROUGH -> {
                                    hasNotifiedLoaded = true
                                    activePendingLoadTicket = null
                                    emitAudioEvent("loaded")
                                }
                                StartupConfirmationGate.ReadyDecision.RELEASE_PAUSED_LOAD -> {
                                    hasNotifiedLoaded = true
                                    activePendingLoadTicket = null
                                    emitAudioEvent("loaded", startupPaused = true)
                                    emitAudioEvent("pause")
                                }
                                StartupConfirmationGate.ReadyDecision.HOLD_FIRST_READY,
                                StartupConfirmationGate.ReadyDecision.HOLD_SUBSEQUENT_READY -> {
                                    // AudioTrack/EQ/fade-in started immediately; defer JS "loaded" until real playback advances.
                                }
                            }
                        } else {
                            // Seek 后缓冲完成，立即同步真实位置给前端歌词和进度条
                            emitAudioEvent("timeupdate")
                        }
                        // 在当前歌曲正常播放且网络畅通时，立即提前解析并把下一首直接预装进 ExoPlayer 原生播放列表！
                        // 这样当前曲目播完时 ExoPlayer 内部无缝自动切歌，绝不触发 STATE_ENDED 也不受息屏断网/冻结影响
                        if (!userPaused && hasNotifiedLoaded) {
                            scheduleGaplessNextTrack(forceRefresh = false)
                        }
                        updateNotification()
                    }
                    Player.STATE_ENDED -> {
                        uiHandler.removeCallbacks(progressTicker)
                        if (startupConfirmationGate.consumePendingFailure(
                                currentInstanceId, currentSongId, currentPlayUrl
                            )
                        ) {
                            activePendingLoadTicket = null
                            isTransitioningTrack = false
                            releaseTransitionWakeLock()
                            emitAudioEvent("loaderror", "Audio ended before startup confirmation")
                            updateNotification()
                            return
                        }
                        handleTrackEnded()
                        updateNotification()
                    }
                    else -> {}
                }
            }

            override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
                when (reason) {
                    Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT -> {
                        snapshotPlayerState()
                        emitAudioEvent("replayed")
                        updateNotification()
                    }
                    Player.MEDIA_ITEM_TRANSITION_REASON_AUTO -> {
                        val extras = mediaItem?.mediaMetadata?.extras
                        if (extras != null && extras.containsKey("songId")) {
                            handleGaplessAutoTransition(extras)
                        }
                    }
                }
            }

            override fun onPositionDiscontinuity(
                oldPosition: Player.PositionInfo,
                newPosition: Player.PositionInfo,
                reason: Int
            ) {
                if (reason == Player.DISCONTINUITY_REASON_SEEK) {
                    startupConfirmationGate.onDiscontinuity(
                        instanceId = currentInstanceId,
                        songId = currentSongId,
                        playUrl = currentPlayUrl,
                        isPlaying = !userPaused && exoPlayer.isPlaying,
                        nowMs = SystemClock.elapsedRealtime(),
                        newPositionMs = newPosition.positionMs
                    )
                }
                if (reason == Player.DISCONTINUITY_REASON_SEEK &&
                    exoPlayer.playbackState == Player.STATE_BUFFERING && !userPaused && exoPlayer.playWhenReady) {
                    armBufferingTimeout()
                }
                if (reason == Player.DISCONTINUITY_REASON_SEEK && !suppressDiscontinuitySeekEvent) {
                    snapshotPlayerState()
                    emitAudioEvent("seek")
                    pushWidgetState()
                    FloatingLyricManager.activeInstance?.onNativePositionChanged()
                }
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) {
                snapshotPlayerState()
                FloatingLyricManager.activeInstance?.onNativePlayStateChanged(
                    showPause = controlState().showsPause,
                    advancing = isPlaying
                )
                ListeningStatsTracker.onPlayStateChanged(
                    this@MusicPlaybackService,
                    isPlaying,
                    currentSongId,
                    currentTitle,
                    currentArtist,
                    currentCoverUrl
                )
                if (isPlaying) {
                    val holdForStartupConfirm = startupConfirmationGate.onPlayingStarted(
                        instanceId = currentInstanceId,
                        songId = currentSongId,
                        playUrl = currentPlayUrl,
                        nowMs = SystemClock.elapsedRealtime(),
                        positionMs = exoPlayer.currentPosition
                    )
                    recoveryPlayStartedAt = SystemClock.elapsedRealtime()
                    recoveryPlayStartedPosition = exoPlayer.currentPosition
                    uiHandler.removeCallbacks(progressTicker)
                    uiHandler.post(progressTicker)
                    streamQuality = captureStreamQuality()
                    if (!holdForStartupConfirm) {
                        recordPlayedStreamIfEligible()
                        emitAudioEvent("play")
                        syncStreamQuality()
                        if (!userPaused) {
                            scheduleGaplessNextTrack(forceRefresh = false)
                        }
                    }
                } else {
                    val startupHeld = startupConfirmationGate.isPendingFor(
                        currentInstanceId, currentSongId, currentPlayUrl
                    )
                    startupConfirmationGate.onPlayingStopped()
                    recoveryPlayStartedAt = null
                    uiHandler.removeCallbacks(progressTicker)
                    if (!startupHeld &&
                        (exoPlayer.playbackState != Player.STATE_BUFFERING || !exoPlayer.playWhenReady) &&
                        exoPlayer.playbackState != Player.STATE_ENDED &&
                        exoPlayer.playbackState != Player.STATE_IDLE
                    ) {
                        emitAudioEvent("pause")
                    }
                }
                updateNotification()
            }

            override fun onAudioSessionIdChanged(audioSessionId: Int) {
                if (audioSessionId != C.AUDIO_SESSION_ID_UNSET) {
                    initHardwareEqualizer(audioSessionId)
                    initLoudnessEnhancer(audioSessionId)
                }
            }

            override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
                if (!playWhenReady) {
                    cancelBufferingTimeout()
                    if (awaitingStartupReplacement()) {
                        // The user cancelled the retry. Exhaustion clears the handoff before pause().
                        sessionErrors.supersede(exoPlayer.playerError)
                        clearStartupHandoff()
                        emitAudioEvent("pause")
                    }
                    // While waiting for data, isPlaying was already false. ExoPlayer
                    // will not produce another isPlaying change on a lock-screen pause.
                    if (userPaused && (exoPlayer.playbackState == Player.STATE_BUFFERING ||
                            pausedRecoveryState?.instanceId == currentInstanceId)) {
                        emitAudioEvent("pause")
                    }
                } else if (!userPaused && exoPlayer.playbackState == Player.STATE_BUFFERING && bufferingTimeout == null) {
                    emitAudioEvent("buffering")
                    armBufferingTimeout()
                } else if (!userPaused && exoPlayer.playbackState == Player.STATE_READY) {
                    // MediaSession resume may not trigger a new STATE_READY callback.
                    scheduleGaplessNextTrack()
                }
                val nowMs = SystemClock.elapsedRealtime()
                if (playWhenReady) {
                    bluetoothResumeGuard.onPlaybackStarted(nowMs)
                } else {
                    bluetoothResumeGuard.onPlaybackPaused(
                        nowMs = nowMs,
                        byAudioFocusLoss = (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS),
                        byBecomingNoisy = (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_BECOMING_NOISY)
                    )
                }
            }

            override fun onPlaybackSuppressionReasonChanged(playbackSuppressionReason: Int) {
                bluetoothResumeGuard.isAudioFocusSuppressed =
                    playbackSuppressionReason != Player.PLAYBACK_SUPPRESSION_REASON_NONE
            }

            override fun onPlayerErrorChanged(error: PlaybackException?) {
                sessionErrors.onErrorChanged(error)
            }

            override fun onPlayerError(error: PlaybackException) {
                cancelBufferingTimeout()
                Log.e(TAG, "ExoPlayer error: ${error.errorCodeName} - ${error.message}")
                val resumePositionMs = seeks.position(
                    currentInstanceId, exoPlayer.currentPosition, (cachedPositionSec * 1000).toLong()
                )
                // Reprepare the same item synchronously. Never force play, clear its URL or restart a paused song.
                if (audioOutputRetry.tryPrepare(
                        instanceId = currentInstanceId,
                        errorCode = error.errorCode,
                        positionMs = resumePositionMs,
                        playRequested = !userPaused && exoPlayer.playWhenReady,
                        unconfirmedStart = startupConfirmationGate.isPendingFor(
                            currentInstanceId, currentSongId, currentPlayUrl
                        ) && activePendingLoadTicket?.active?.get() == true,
                        stillCurrent = {
                            exoPlayer.playerError === error && exoPlayer.playbackState == Player.STATE_IDLE &&
                                interruptedRetryInstanceId != currentInstanceId && currentPlayUrl.isNotBlank() &&
                                exoPlayer.currentMediaItem?.localConfiguration?.uri?.toString() == currentPlayUrl
                        },
                        prepare = { exoPlayer.prepare() }
                    )
                ) {
                    Log.i(TAG, "Retrying AudioTrack output once on the current item")
                    return
                }
                playedStreams.invalidateSong(currentSongId)
                val rejected = shouldInvalidateResolvedUrlOnError(error)
                if (rejected) {
                    resolvedUrlCache.invalidateSong(currentSongId)
                    runCatching { NaiwaApp.instance.unblockEngine.invalidateExhaustedPyncmdHandoffForSong(currentSongId) }
                }
                snapshotPlayerState()
                uiHandler.removeCallbacks(progressTicker)
                val lostTransport = !hasOnlineNetwork()
                val connectionFailure = error.errorCode == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED ||
                    error.errorCode == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT
                if (!userPaused && error.errorCode in 2000..2999 && isRemoteCacheableHttpUrl(currentPlayUrl) &&
                    (lostTransport || (connectionFailure && interruptedRetryInstanceId != currentInstanceId))) {
                    // Retain both the selected song and the seek target while the transport reconnects.
                    recoverRemoteAudio(currentExpectedDurationMs, resumePositionMs.coerceAtLeast(0L),
                        forceAlternate = false, reconnect = true, rejectPrevious = rejected)
                    return
                }
                if (userPaused) return
                if (interruptedRetryInstanceId == currentInstanceId) {
                    if (!hasOnlineNetwork()) {
                        recoverRemoteAudio(currentExpectedDurationMs, resumePositionMs, forceAlternate = false)
                    } else {
                        if (!refreshTemporaryStream(resumePositionMs, error.errorCode in 2000..2999, rejected)) {
                            failAudioRecovery("音频恢复失败", allowAdvance = false)
                        }
                    }
                    return
                }
                if (error.errorCode in 2000..2999 && recoverInterruptedAudio(resumePositionMs, rejected)) return
                if (startupConfirmationGate.consumePendingFailure(currentInstanceId, currentSongId, currentPlayUrl)) {
                    val ticket = activePendingLoadTicket
                    activePendingLoadTicket = null
                    if (ticket != null && ticket.active.get() && isAppInForeground && !isNativeManagedTrack &&
                        isWebViewReady && eventEmitter != null && exoPlayer.playWhenReady &&
                        exoPlayer.playerError === error && exoPlayer.currentMediaItem?.mediaId == currentSongId &&
                        exoPlayer.currentMediaItem?.localConfiguration?.uri?.toString() == currentPlayUrl
                    ) {
                        startupHandoff = StartupHandoff(ticket, error)
                        // A torn-down WebView may never send a terminal response.
                        uiHandler.postDelayed(endAbandonedHandoff, STARTUP_HANDOFF_TIMEOUT_MS)
                    }
                }
                clearPendingSeek()
                emitAudioEvent(if (hasNotifiedLoaded) "playerror" else "loaderror", error.message)
                updateNotification()

                // 只要用户没有主动暂停，后台/原生接管期间单曲播放报错时自动跳过并播放下一首，绝不静音断播
                if (!userPaused && (!isAppInForeground || isNativeManagedTrack) &&
                    nativeConsecutiveFails < MAX_NATIVE_SKIP_FAILS
                ) {
                    nativeConsecutiveFails++
                    acquireTransitionWakeLock(45_000L)
                    isTransitioningTrack = true
                    Log.w(TAG, "Track playback failed ($nativeConsecutiveFails/$MAX_NATIVE_SKIP_FAILS), auto skipping to next...")
                    advanceNativeQueue(delta = 1, fromEnded = false)
                } else {
                    isTransitioningTrack = false
                    releaseTransitionWakeLock()
                }
            }
        })

        // 包装 ForwardingPlayer，确保系统通知栏/锁屏/蓝牙始终显示并响应「上一首 / 下一首」
        wrappedPlayer = object : ForwardingPlayer(exoPlayer) {
            // Legacy MediaSession prioritizes playerError over STATE_BUFFERING.
            // Never attribute the old item's exception to its replacement. New errors
            // still reach the coordinator and terminal errors remain visible.
            override fun getPlayerError(): PlaybackException? =
                super.getPlayerError()?.takeUnless { sessionErrors.isSuperseded(it) || retryingFailedItem() }

            override fun getPlaybackState(): Int {
                val state = super.getPlaybackState()
                val replacing = state == Player.STATE_IDLE && !userPaused &&
                    activePendingLoadTicket?.active?.get() == true &&
                    sessionErrors.isSuperseded(super.getPlayerError())
                return if (replacing || retryingFailedItem()) Player.STATE_BUFFERING else state
            }

            override fun getAvailableCommands(): Player.Commands {
                return super.getAvailableCommands().buildUpon()
                    .add(Player.COMMAND_SEEK_TO_NEXT)
                    .add(Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
                    .add(Player.COMMAND_SEEK_TO_PREVIOUS)
                    .add(Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM)
                    .build()
            }

            override fun isCommandAvailable(command: Int): Boolean {
                if (command == Player.COMMAND_SEEK_TO_NEXT ||
                    command == Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM ||
                    command == Player.COMMAND_SEEK_TO_PREVIOUS ||
                    command == Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM
                ) {
                    return true
                }
                return super.isCommandAvailable(command)
            }

            override fun hasNextMediaItem(): Boolean = true
            override fun hasPreviousMediaItem(): Boolean = true

            override fun play() {
                userPaused = false
                if (resumePendingRecovery()) return
                if (currentPlayUrl.isBlank() && !isTransitioningTrack && nativeQueue.isNotEmpty()) {
                    advanceNativeQueue(delta = 0, fromEnded = false)
                    return
                }
                if (exoPlayer.playbackState == Player.STATE_ENDED) {
                    exoPlayer.seekTo(0L)
                } else if (exoPlayer.playbackState == Player.STATE_IDLE &&
                    exoPlayer.mediaItemCount > 0 &&
                    currentPlayUrl.isNotBlank()
                ) {
                    exoPlayer.prepare()
                }
                if (currentPlayUrl.isNotBlank() || !isTransitioningTrack) {
                    super.play()
                }
            }

            override fun pause() {
                Log.i(TAG, "MediaSession [pause]")
                userPaused = true
                isTransitioningTrack = false
                if (pausedRecoveryState?.instanceId == currentInstanceId) {
                    interruptedRetryInstanceId = null
                }
                cancelNativeAutoAdvance(keepPreparation = true)
                releaseTransitionWakeLock()
                super.pause()
                releasePendingStartupOnUserPause()
                snapshotPlayerState()
                updateNotification()
            }

            override fun setPlayWhenReady(playWhenReady: Boolean) {
                if (playWhenReady) {
                    userPaused = false
                    if (resumePendingRecovery()) return
                    if (currentPlayUrl.isBlank() && !isTransitioningTrack && nativeQueue.isNotEmpty()) {
                        advanceNativeQueue(delta = 0, fromEnded = false)
                        return
                    }
                } else {
                    Log.i(TAG, "MediaSession [setPlayWhenReady=false]")
                    userPaused = true
                    isTransitioningTrack = false
                    if (pausedRecoveryState?.instanceId == currentInstanceId) {
                        interruptedRetryInstanceId = null
                    }
                    cancelNativeAutoAdvance(keepPreparation = true)
                    releaseTransitionWakeLock()
                }
                super.setPlayWhenReady(playWhenReady)
                if (!playWhenReady) {
                    releasePendingStartupOnUserPause()
                    snapshotPlayerState()
                    updateNotification()
                }
            }

            override fun seekTo(positionMs: Long) {
                if (seekDuringRecovery(positionMs)) return
                beginSeek(positionMs)
                super.seekTo(positionMs)
            }

            override fun seekTo(mediaItemIndex: Int, positionMs: Long) {
                if (mediaItemIndex == exoPlayer.currentMediaItemIndex) {
                    if (seekDuringRecovery(positionMs)) return
                    beginSeek(positionMs)
                }
                super.seekTo(mediaItemIndex, positionMs)
            }

            override fun seekToNext() {
                handleExternalTrackCommand("nexttrack", 1)
            }

            override fun seekToNextMediaItem() {
                handleExternalTrackCommand("nexttrack", 1)
            }

            override fun seekToPrevious() {
                handleExternalTrackCommand("previoustrack", -1)
            }

            override fun seekToPreviousMediaItem() {
                handleExternalTrackCommand("previoustrack", -1)
            }
        }

        val sessionActivityIntent = Intent(this, MainActivity::class.java).apply {
            action = Intent.ACTION_MAIN
            addCategory(Intent.CATEGORY_LAUNCHER)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
        val sessionActivityPendingIntent = PendingIntent.getActivity(
            this,
            0,
            sessionActivityIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        currentLyricEnabled = FloatingLyricManager.activeInstance?.isEnabled() == true ||
            (NaiwaApp.instance.prefs.floatingLyricEnabled && Settings.canDrawOverlays(this))
        if (currentSongId.isNotBlank() && latestFavoriteSongId == currentSongId) {
            currentIsFavorite = latestFavoriteState
        }

        val initialButtons = buildCustomMediaButtons()
        mediaSession = MediaSession.Builder(this, wrappedPlayer)
            .setId("alger_music_session")
            .setSessionActivity(sessionActivityPendingIntent)
            .setCustomLayout(initialButtons)
            .setMediaButtonPreferences(initialButtons)
            .setCallback(object : MediaSession.Callback {
                override fun onConnect(
                    session: MediaSession,
                    controller: MediaSession.ControllerInfo
                ): MediaSession.ConnectionResult {
                    val sessionCommands = MediaSession.ConnectionResult.DEFAULT_SESSION_COMMANDS
                        .buildUpon()
                        .add(SessionCommand(CUSTOM_CMD_TOGGLE_FAVORITE, Bundle.EMPTY))
                        .add(SessionCommand(CUSTOM_CMD_TOGGLE_LYRIC, Bundle.EMPTY))
                        .build()
                    val playerCommands = MediaSession.ConnectionResult.DEFAULT_PLAYER_COMMANDS
                        .buildUpon()
                        .remove(Player.COMMAND_SEEK_BACK)
                        .remove(Player.COMMAND_SEEK_FORWARD)
                        .build()
                    val buttons = buildCustomMediaButtons()
                    return MediaSession.ConnectionResult.AcceptedResultBuilder(session)
                        .setAvailableSessionCommands(sessionCommands)
                        .setAvailablePlayerCommands(playerCommands)
                        .setCustomLayout(buttons)
                        .setMediaButtonPreferences(buttons)
                        .build()
                }

                override fun onMediaButtonEvent(
                    session: MediaSession,
                    controllerInfo: MediaSession.ControllerInfo,
                    intent: Intent
                ): Boolean {
                    if (intent.action != Intent.ACTION_MEDIA_BUTTON) {
                        return super.onMediaButtonEvent(session, controllerInfo, intent)
                    }
                    val keyEvent = runCatching {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                            intent.getParcelableExtra(Intent.EXTRA_KEY_EVENT, KeyEvent::class.java)
                        } else {
                            @Suppress("DEPRECATION")
                            intent.getParcelableExtra<android.os.Parcelable>(Intent.EXTRA_KEY_EVENT) as? KeyEvent
                        }
                    }.getOrNull() ?: return super.onMediaButtonEvent(session, controllerInfo, intent)

                    val isInitialDown = keyEvent.action == KeyEvent.ACTION_DOWN && keyEvent.repeatCount == 0
                    when (keyEvent.keyCode) {
                        KeyEvent.KEYCODE_MEDIA_PAUSE -> {
                            if (isInitialDown) Log.i(TAG, "External [pause] media-button down")
                        }
                        KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> {
                            if (controlState().shouldInterceptMediaPlayPauseToggle) {
                                if (isInitialDown) {
                                    Log.i(TAG, "External [playpause] media-button down (intercept-cancel)")
                                    pause()
                                }
                                return true
                            }
                            if (isInitialDown) Log.i(TAG, "External [playpause] media-button down")
                        }
                    }
                    return super.onMediaButtonEvent(session, controllerInfo, intent)
                }

                override fun onCustomCommand(
                    session: MediaSession,
                    controller: MediaSession.ControllerInfo,
                    customCommand: SessionCommand,
                    args: Bundle
                ): ListenableFuture<SessionResult> {
                    return when (customCommand.customAction) {
                        CUSTOM_CMD_TOGGLE_FAVORITE -> {
                            handleToggleFavoriteFromMedia()
                            Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
                        }
                        CUSTOM_CMD_TOGGLE_LYRIC -> {
                            handleToggleLyricFromMedia()
                            Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
                        }
                        else -> super.onCustomCommand(session, controller, customCommand, args)
                    }
                }
            })
            .build()
        addSession(mediaSession)
        mediaSession.setCustomLayout(initialButtons)
        mediaSession.setMediaButtonPreferences(initialButtons)
    }

    private fun buildCustomMediaButtons(): List<CommandButton> {
        val favBtn = CommandButton.Builder(
            if (currentIsFavorite) CommandButton.ICON_HEART_FILLED else CommandButton.ICON_HEART_UNFILLED
        )
            .setCustomIconResId(resolveFavoriteIconRes(currentIsFavorite))
            .setDisplayName(if (currentIsFavorite) "取消喜欢" else "喜欢")
            .setSessionCommand(SessionCommand(CUSTOM_CMD_TOGGLE_FAVORITE, Bundle.EMPTY))
            .setEnabled(true)
            .build()

        val lyricBtn = CommandButton.Builder(
            if (currentLyricEnabled) CommandButton.ICON_SUBTITLES else CommandButton.ICON_SUBTITLES_OFF
        )
            .setCustomIconResId(resolveLyricIconRes(currentLyricEnabled))
            .setDisplayName(if (currentLyricEnabled) "关闭桌面歌词" else "开启桌面歌词")
            .setSessionCommand(SessionCommand(CUSTOM_CMD_TOGGLE_LYRIC, Bundle.EMPTY))
            .setEnabled(true)
            .build()

        return listOf(favBtn, lyricBtn)
    }

    private fun updateMediaSessionCustomLayoutOnly() {
        if (::mediaSession.isInitialized) {
            val buttons = buildCustomMediaButtons()
            runCatching {
                mediaSession.setCustomLayout(buttons)
                mediaSession.setMediaButtonPreferences(buttons)
                mediaSession.mediaNotificationControllerInfo?.let { notifController ->
                    mediaSession.setCustomLayout(notifController, buttons)
                    mediaSession.setMediaButtonPreferences(notifController, buttons)
                }
            }.onFailure {
                Log.w(TAG, "setCustomLayout failed: ${it.message}")
            }
        }
    }

    private fun refreshMediaSessionCustomLayout() {
        updateMediaSessionCustomLayoutOnly()
        if (isForegroundStarted) {
            updateNotification()
        }
    }

    private fun syncFavoriteStateForTrack(explicitFavorite: Boolean? = null) {
        currentIsFavorite = when {
            explicitFavorite != null -> {
                if (currentSongId.isNotBlank()) {
                    latestFavoriteSongId = currentSongId
                    latestFavoriteState = explicitFavorite
                }
                explicitFavorite
            }
            currentSongId.isNotBlank() && latestFavoriteSongId == currentSongId -> latestFavoriteState
            else -> false
        }
        updateMediaSessionCustomLayoutOnly()
    }

    fun setMediaFavoriteState(songId: String, isFavorite: Boolean) {
        if (shouldIgnoreStaleFavoriteSync(songId)) {
            return
        }
        if (songId.isNotBlank()) {
            latestFavoriteSongId = songId
            latestFavoriteState = isFavorite
        }
        uiHandler.post {
            if (shouldIgnoreStaleFavoriteSync(songId)) {
                return@post
            }
            if (songId.isBlank() || currentSongId.isBlank() || currentSongId == songId) {
                currentIsFavorite = isFavorite
                refreshMediaSessionCustomLayout()
            }
        }
    }

    fun flushPendingFavoriteActionsToWebView() {
        if (isWebViewReady && hasPendingFavoriteAction()) {
            eventEmitter?.invoke("media-favorite-pending", "{}")
        }
    }

    fun onFloatingLyricStateChanged(enabled: Boolean) {
        uiHandler.post {
            if (currentLyricEnabled != enabled) {
                currentLyricEnabled = enabled
                refreshMediaSessionCustomLayout()
            }
        }
    }

    private fun handleToggleFavoriteFromMedia() {
        val actionBlock = {
            if (currentSongId.isNotBlank()) {
                val toggledSongId = currentSongId
                val nextState = !currentIsFavorite
                currentIsFavorite = nextState
                latestFavoriteSongId = toggledSongId
                latestFavoriteState = nextState
                pendingFavorites.enqueue(toggledSongId, nextState)
                refreshMediaSessionCustomLayout()
                if (isWebViewReady) {
                    val emitter = eventEmitter
                    if (emitter != null) {
                        emitter.invoke("media-favorite-pending", "{}")
                    } else {
                        eventEmitter?.invoke("media-control", "toggle_favorite")
                    }
                }
            }
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            actionBlock()
        } else {
            uiHandler.post { actionBlock() }
        }
    }

    private fun handleToggleLyricFromMedia() {
        val actionBlock = {
            runCatching {
                val mgr = FloatingLyricManager.activeInstance
                if (mgr == null) {
                    currentLyricEnabled = false
                    refreshMediaSessionCustomLayout()
                    eventEmitter?.invoke(
                        "floating-lyric-state-changed",
                        gson.toJson(mapOf("enabled" to false, "permissionDenied" to false))
                    )
                } else {
                    val targetEnabled = !mgr.isEnabled()
                    val actualEnabled = mgr.setEnabled(targetEnabled, openSettingsOnDenied = false)
                    val permissionDenied = targetEnabled && !actualEnabled
                    currentLyricEnabled = actualEnabled
                    refreshMediaSessionCustomLayout()
                    eventEmitter?.invoke(
                        "floating-lyric-state-changed",
                        gson.toJson(mapOf("enabled" to actualEnabled, "permissionDenied" to permissionDenied))
                    )
                    if (!actualEnabled && !permissionDenied) {
                        eventEmitter?.invoke("floating-lyric-closed", "{}")
                    }
                }
            }.onFailure {
                Log.w(TAG, "handleToggleLyricFromMedia failed: ${it.message}")
            }
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            actionBlock()
        } else {
            uiHandler.post { actionBlock() }
        }
    }

    // ==================== 后台原生无缝预装 & 自动切歌引擎 ====================

    private fun cancelNativeAutoAdvance(keepPreparation: Boolean = false) {
        if (!keepPreparation) preparing.cancel()
        pendingAutoNextRunnable?.let { uiHandler.removeCallbacks(it) }
        pendingAutoNextRunnable = null
        nativeAdvanceSeq++
        nativeAdvanceJob?.cancel()
        nativeAdvanceJob = null
        prebufferJob?.cancel()
        prebufferJob = null
        shortAudioRetryJob?.cancel()
        shortAudioRetryJob = null
        audioRecoveryGeneration++
        cancelBufferingTimeout()
    }

    private fun resetShortAudioRetryIfTrackChanged(
        songId: String,
        title: String,
        artist: String,
        expectedDurationMs: Long
    ) {
        currentExpectedDurationMs = expectedDurationMs.coerceAtLeast(0L)
        val key = songId.ifBlank { "$title|$artist" }
        if (key != shortAudioRetryTrackKey) {
            shortAudioRetryTrackKey = key
            shortAudioRetryCount = 0
        }
    }

    /**
     * 检测到远端 HTTP 音频的实际时长异常短（(0, 25_000ms] 且原曲并非 <30s 短曲，例如 11s 酷我提示音）时，
     * 立即停播并清除该曲在 SimpleCache 中的脏缓存（cacheKey），同时发起单次换源重试（单曲防死循环）。
     */
    private fun maybeRecoverShortPlaceholderAudio(): Boolean {
        if (!::exoPlayer.isInitialized) return false
        if (exoPlayer.currentMediaItem?.mediaMetadata?.extras?.getBoolean("isPodcast") == true) return false
        val actualDurationMs = exoPlayer.duration
        val expectedDurationMs = currentExpectedDurationMs.takeIf { it > 0L }
            ?: exoPlayer.currentMediaItem?.mediaMetadata?.extras?.getLong("dt", 0L)?.takeIf { it > 0L }
            ?: nativeQueue.firstOrNull { it.id == currentSongId }?.dt
            ?: 0L
        val playableUri = resolvePlayableUri(currentPlayUrl)
        val scheme = playableUri.scheme?.lowercase() ?: ""
        val host = playableUri.host?.lowercase() ?: ""
        val isRemoteHttp = (scheme == "http" || scheme == "https") &&
            host != "127.0.0.1" && host != "localhost"

        if (!shouldTriggerShortAudioRecovery(
                actualDurationMs = actualDurationMs,
                expectedDurationMs = expectedDurationMs,
                retryCountForTrack = 0,
                isRemoteHttpUrl = isRemoteHttp
            )
        ) {
            return false
        }

        if (hasExhaustedShortAudioRetries(shortAudioRetryCount)) {
            val rejectedKey = exoPlayer.currentMediaItem?.localConfiguration?.customCacheKey
            exoPlayer.stop()
            if (rejectedKey != null && hasOnlineNetwork()) serviceScope.launch {
                AudioCacheManager.evictCacheKey(this@MusicPlaybackService, rejectedKey)
            }
            failAudioRecovery("备用音源也只返回了试听片段")
            return true
        }

        shortAudioRetryCount += 1
        resolvedUrlCache.invalidateSong(currentSongId)
        runCatching { NaiwaApp.instance.unblockEngine.invalidateExhaustedPyncmdHandoffForSong(currentSongId) }
        playedStreams.invalidateSong(currentSongId)
        recoverRemoteAudio(expectedDurationMs, resumePosMs = 0L, forceAlternate = true)
        return true
    }

    private fun cancelBufferingTimeout() {
        economyCheck?.let { uiHandler.removeCallbacks(it) }
        economyCheck = null
        economyJob?.cancel()
        economyJob = null
        bufferingTimeout?.let { uiHandler.removeCallbacks(it) }
        bufferingTimeout = null
    }

    private fun armBufferingTimeout() {
        cancelBufferingTimeout()
        val instanceId = currentInstanceId
        val timeout = Runnable {
            if (currentInstanceId != instanceId || userPaused || !exoPlayer.playWhenReady ||
                exoPlayer.playbackState != Player.STATE_BUFFERING) return@Runnable
            val resumeMs = seeks.position(instanceId, exoPlayer.currentPosition)
            if (!hasOnlineNetwork() && isRemoteCacheableHttpUrl(currentPlayUrl)) {
                recoverRemoteAudio(currentExpectedDurationMs, resumeMs, forceAlternate = false)
                return@Runnable
            }
            if (interruptedRetryInstanceId == instanceId) {
                if (!hasOnlineNetwork()) {
                    recoverRemoteAudio(currentExpectedDurationMs, resumeMs, forceAlternate = false)
                } else if (!refreshTemporaryStream(resumeMs, networkError = true)) {
                    failAudioRecovery("音频恢复超时", allowAdvance = false)
                }
            } else if (BufferingRecovery.needsNativeStartupRetry(
                    isNativeManagedTrack, hasNotifiedLoaded, isRemoteCacheableHttpUrl(currentPlayUrl),
                    !userPaused && exoPlayer.playWhenReady, interruptedRetryInstanceId == instanceId
                )) {
                // Only the foreground renderer has its own bounded cold-start retry.
                recoverRemoteAudio(currentExpectedDurationMs, resumeMs, forceAlternate = false)
            } else {
                recoverInterruptedAudio(resumeMs, bufferTimedOut = true)
            }
        }
        bufferingTimeout = timeout
        uiHandler.postDelayed(timeout, BufferingRecovery.timeoutMs(
            hasNotifiedLoaded, exoPlayer.currentPosition, interruptedRetryInstanceId == instanceId,
            isRemoteCacheableHttpUrl(currentPlayUrl)
        ))
        if (hasNotifiedLoaded && interruptedRetryInstanceId != instanceId) {
            val check = Runnable { tryEconomyStream(timeout) }
            economyCheck = check
            uiHandler.postDelayed(check, BufferingRecovery.PROBE_AFTER_MS)
        }
    }

    // Keep the original request alive. Only switch if this exact stall persists after probing.
    private fun tryEconomyStream(timeout: Runnable) {
        val instanceId = currentInstanceId
        val songId = currentSongId
        val original = currentPlayUrl
        fun stillStalled(): Boolean {
            if (bufferingTimeout !== timeout || currentInstanceId != instanceId ||
                currentSongId != songId || currentPlayUrl != original) return false
            val item = exoPlayer.currentMediaItem ?: return false
            return BufferingRecovery.canSwitch(
                playingRequested = !userPaused && exoPlayer.playWhenReady,
                buffering = exoPlayer.playbackState == Player.STATE_BUFFERING,
                loaded = hasNotifiedLoaded, online = hasOnlineNetwork(),
                alreadyRetried = interruptedRetryInstanceId == instanceId,
                positionMs = exoPlayer.currentPosition, bufferedMs = exoPlayer.totalBufferedDuration,
                cacheKey = item.localConfiguration?.customCacheKey,
                podcast = item.mediaMetadata.extras?.getBoolean("isPodcast") == true,
                currentBitrate = exoPlayer.audioFormat?.averageBitrate ?: 0
            )
        }
        if (!stillStalled()) return
        val stalledPosition = seeks.position(instanceId, exoPlayer.currentPosition)
        val durationMs = currentExpectedDurationMs.takeIf { it > 0 } ?: exoPlayer.duration
        val cookie = nativeUserCookie
        val miguEnabled = "migu" in nativeUnblockSources
        economyJob = serviceScope.launch {
            val candidate = runCatching {
                BufferingRecovery.resolve(original, songId, durationMs, miguEnabled, standard = {
                    val params = mutableMapOf("id" to songId, "level" to "standard",
                        "expectedDurationMs" to durationMs.toString())
                    if (cookie.isNotBlank()) params["cookie"] = cookie
                    val response = NaiwaApp.instance.ncmClient.dispatch("/song/url/v1", params)
                    BufferingRecovery.standardTrack(response, songId, durationMs)
                }, verify = {
                    isActive && NaiwaApp.instance.unblockEngine.checkAudioUrlReachable(
                        it.url, durationMs, it.bitrate, strictProbeEndpoint = true, economyPositionMs = stalledPosition
                    )
                })
            }.getOrNull() ?: return@launch
            if (!isActive) return@launch
            uiHandler.post {
                if (!stillStalled() || cookie != nativeUserCookie ||
                    (candidate.source == "migu" && "migu" !in nativeUnblockSources)) return@post
                playedStreams.invalidateSong(songId)
                resolvedUrlCache.invalidateSong(songId)
                runCatching { NaiwaApp.instance.unblockEngine.invalidateExhaustedPyncmdHandoffForSong(songId) }
                recoverRemoteAudio(durationMs, stalledPosition, false, reconnect = false, prepared = candidate)
            }
        }
    }

    private fun refreshTemporaryStream(positionMs: Long, networkError: Boolean, rejected: Boolean = false): Boolean {
        val key = exoPlayer.currentMediaItem?.localConfiguration?.customCacheKey
        if (!BufferingRecovery.shouldRefresh(reusedStreamInstance == currentInstanceId, key, networkError)) {
            return false
        }
        reusedStreamInstance = null
        recoverRemoteAudio(currentExpectedDurationMs, positionMs.coerceAtLeast(0L), false, reconnect = false, rejectPrevious = rejected)
        return true
    }

    private fun recoverInterruptedAudio(
        positionMs: Long = exoPlayer.currentPosition, rejected: Boolean = false,
        bufferTimedOut: Boolean = false
    ): Boolean {
        val config = exoPlayer.currentMediaItem?.localConfiguration
        val position = interruptedAudioResumePosition(
            positionMs,
            !config?.customCacheKey.isNullOrBlank() && (hasNotifiedLoaded || (rejected && isNativeManagedTrack)),
            !userPaused
        ) ?: return false
        interruptedRetryInstanceId = currentInstanceId
        recoverRemoteAudio(currentExpectedDurationMs, position, forceAlternate = false,
            rejectPrevious = rejected, bufferTimedOut = bufferTimedOut)
        return true
    }

    private fun failAudioRecovery(reason: String, allowAdvance: Boolean = true) {
        audioRecoveryGeneration++
        startupConfirmationGate.reset()
        shortAudioRetryJob?.cancel()
        shortAudioRetryJob = null
        pausedRecoveryState = null
        interruptedRetryInstanceId = null
        clearPendingSeek()
        cancelBufferingTimeout()
        if (allowAdvance && !userPaused && hasOnlineNetwork() &&
            nativeQueue.any { it.id != currentSongId } && nativeConsecutiveFails < MAX_NATIVE_SKIP_FAILS
        ) {
            nativeConsecutiveFails++
            isTransitioningTrack = true
            exoPlayer.stop()
            acquireTransitionWakeLock(45_000L)
            advanceNativeQueue(delta = 1, fromEnded = false, recoveryFailure = reason)
            return
        }
        userPaused = true
        isTransitioningTrack = false
        releaseTransitionWakeLock()
        exoPlayer.pause()
        exoPlayer.stop()
        emitAudioEvent("recovery-failed", reason)
        updateNotification()
    }

    private fun hasOnlineNetwork(): Boolean {
        val online = runCatching {
            val manager = getSystemService(ConnectivityManager::class.java) ?: return@runCatching false
            val network = manager.activeNetwork ?: return@runCatching false
            val capabilities = manager.getNetworkCapabilities(network) ?: return@runCatching false
            // Some VPNs keep their virtual interface and INTERNET capability after Wi-Fi goes away.
            // Check for an actual carrier without depending on Google's validation servers.
            if (!hasUsableTransport(capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) {
                    @Suppress("DEPRECATION")
                    runCatching { manager.allNetworks }.getOrDefault(emptyArray()).any { candidate ->
                        val caps = manager.getNetworkCapabilities(candidate) ?: return@any false
                        !caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) &&
                            isUsableNetworkCapabilities(
                                caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET),
                                caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_CAPTIVE_PORTAL),
                                Build.VERSION.SDK_INT < Build.VERSION_CODES.P ||
                                    caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_SUSPENDED)
                            )
                    }
                }) return@runCatching false
            isUsableNetworkCapabilities(
                hasInternet = capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET),
                hasCaptivePortal = capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_CAPTIVE_PORTAL),
                isNotSuspended = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_SUSPENDED)
                } else {
                    true
                }
            )
        }.getOrDefault(false)
        backgroundPrefetchFailureCache.observeOnlineState(online)
        return online
    }

    private fun readDownstreamBandwidthKbps(manager: ConnectivityManager?): Int? = runCatching {
        val cm = manager ?: return@runCatching null
        val active = cm.activeNetwork ?: return@runCatching null
        val capabilities = cm.getNetworkCapabilities(active) ?: return@runCatching null
        val kbps = if (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) {
            @Suppress("DEPRECATION")
            val underlying = runCatching { cm.allNetworks }.getOrDefault(emptyArray())
                .mapNotNull { candidate -> runCatching { cm.getNetworkCapabilities(candidate) }.getOrNull() }
                .firstOrNull { caps ->
                    !caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) &&
                        isUsableNetworkCapabilities(
                            hasInternet = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET),
                            hasCaptivePortal = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_CAPTIVE_PORTAL),
                            isNotSuspended = Build.VERSION.SDK_INT < Build.VERSION_CODES.P ||
                                caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_SUSPENDED)
                        )
                }
            underlying?.linkDownstreamBandwidthKbps ?: capabilities.linkDownstreamBandwidthKbps
        } else {
            capabilities.linkDownstreamBandwidthKbps
        }
        kbps.takeIf { it > 0 }
    }.getOrNull()

    private fun readPreloadEnvironment(): PreloadEnvironment {
        val cm = runCatching { getSystemService(ConnectivityManager::class.java) }.getOrNull()
        val pm = runCatching { getSystemService(PowerManager::class.java) }.getOrNull()
        return readPreloadEnvironmentSafe(
            queryOnline = ::hasOnlineNetwork,
            queryMetered = { cm?.isActiveNetworkMetered ?: true },
            queryRestrictData = {
                cm?.restrictBackgroundStatus == ConnectivityManager.RESTRICT_BACKGROUND_STATUS_ENABLED
            },
            queryPowerSaveMode = { pm?.isPowerSaveMode == true },
            queryDownstreamKbps = { readDownstreamBandwidthKbps(cm) }
        )
    }

    private fun registerPreloadEnvironmentObservers() {
        runCatching {
            val cm = getSystemService(ConnectivityManager::class.java) ?: return@runCatching
            val callback = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    runCatching { NaiwaApp.instance.refreshPlaybackRoute() }
                    defaultNetworkGeneration.incrementAndGet()
                    schedulePreloadEnvironmentCheck()
                }

                override fun onLost(network: Network) {
                    defaultNetworkGeneration.incrementAndGet()
                    schedulePreloadEnvironmentCheck()
                }

                override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
                    runCatching { NaiwaApp.instance.refreshPlaybackRoute() }
                    schedulePreloadEnvironmentCheck()
                }
                override fun onLinkPropertiesChanged(network: Network, linkProperties: android.net.LinkProperties) {
                    runCatching { NaiwaApp.instance.refreshPlaybackRoute() }
                }
            }
            cm.registerDefaultNetworkCallback(callback)
            preloadNetworkCallback = callback
        }
        runCatching {
            val receiver = object : BroadcastReceiver() {
                override fun onReceive(context: Context?, intent: Intent?) {
                    schedulePreloadEnvironmentCheck()
                }
            }
            val filter = IntentFilter().apply {
                addAction(PowerManager.ACTION_POWER_SAVE_MODE_CHANGED)
                addAction(ConnectivityManager.ACTION_RESTRICT_BACKGROUND_CHANGED)
            }
            ContextCompat.registerReceiver(this, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
            preloadPolicyReceiver = receiver
        }
    }

    private fun unregisterPreloadEnvironmentObservers() {
        uiHandler.removeCallbacks(preloadEnvChangeRunnable)
        preloadNetworkCallback?.let { cb ->
            runCatching { getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(cb) }
        }
        preloadNetworkCallback = null
        preloadPolicyReceiver?.let { receiver ->
            runCatching { unregisterReceiver(receiver) }
        }
        preloadPolicyReceiver = null
    }

    private fun schedulePreloadEnvironmentCheck() {
        uiHandler.removeCallbacks(preloadEnvChangeRunnable)
        uiHandler.postDelayed(preloadEnvChangeRunnable, 150L)
    }

    private fun applyPreloadEnvironmentChange() {
        if (!::exoPlayer.isInitialized) return
        val current = readPreloadEnvironment()
        val curIdx = exoPlayer.currentMediaItemIndex
        val alreadyPrequeued = prequeuedForInstanceId == currentInstanceId &&
            curIdx >= 0 &&
            exoPlayer.mediaItemCount > curIdx + 1
        val transition = evaluatePreloadEnvironmentTransition(
            previous = lastPreloadEnvironment,
            current = current,
            hasCurrentMediaItem = exoPlayer.currentMediaItem != null,
            userPaused = userPaused,
            alreadyPrequeued = alreadyPrequeued
        )
        lastPreloadEnvironment = current
        if (transition.shouldReconfigureBuffer) {
            configureNextAudioBuffer(current)
        }
        if (transition.shouldCancelSecondPrefetchOnly && alreadyPrequeued && prebufferJob?.isActive == true) {
            prebufferJob?.cancel()
            prebufferJob = null
            pendingPreparation = null
        }
        if (transition.shouldRescheduleNextTrack) {
            scheduleGaplessNextTrack(forceRefresh = false)
        }
    }

    private suspend fun requestFreshFrontendUrl(requestId: Int, songId: String): String? {
        val pending = CompletableDeferred<String?>()
        sourceResolutionRequests[requestId] = pending
        try {
            eventEmitter?.invoke("audio-recovery-request", gson.toJson(
                mapOf("requestId" to requestId, "songId" to songId)
            ))
            return withTimeoutOrNull(15_000L) { pending.await() }
        } finally {
            sourceResolutionRequests.remove(requestId, pending)
        }
    }

    fun completeAudioRecovery(requestId: Int, url: String?) {
        sourceResolutionRequests[requestId]?.complete(
            url?.takeIf { it.startsWith("https://") || it.startsWith("http://") }
        )
    }

    private fun recoverRemoteAudio(
        expectedDurationMs: Long, resumePosMs: Long, forceAlternate: Boolean,
        reconnect: Boolean = !forceAlternate && !hasOnlineNetwork(),
        prepared: BufferingRecovery.Candidate? = null,
        rejectPrevious: Boolean = forceAlternate,
        bufferTimedOut: Boolean = false
    ) {
        val previousUrl = currentPlayUrl
        val snapshotInstanceId = currentInstanceId
        val snapshotSongId = currentSongId
        val snapshotTitle = currentTitle
        val snapshotArtist = currentArtist
        val snapshotAlbum = currentAlbum
        val snapshotCover = currentCoverUrl
        val snapshotExpectedDt = expectedDurationMs
        val snapshotPlayWhenReady = !userPaused
        val snapshotIsNative = isNativeManagedTrack
        val coldQueueRejection = snapshotIsNative && rejectPrevious && !hasNotifiedLoaded && resumePosMs == 0L
        val snapshotQueueIndex = nativeQueueIndex
        val snapshotIsFm = nativeIsFm
        val snapshotSources = nativeUnblockSources.toList()
        val queueItem = nativeQueue.firstOrNull { it.id == snapshotSongId }
        val isPodcast = exoPlayer.currentMediaItem?.mediaMetadata?.extras?.getBoolean("isPodcast") == true
        val retryItem = NativeQueueItem(
            snapshotSongId, snapshotTitle, snapshotArtist, snapshotAlbum, snapshotCover, "",
            queueItem?.source ?: exoPlayer.currentMediaItem?.mediaMetadata?.extras?.getString("source")
                ?: "netease", snapshotExpectedDt, isPodcast
        )
        val originalCacheKey = exoPlayer.currentMediaItem?.localConfiguration?.customCacheKey
            ?.takeIf { it.isNotBlank() }
            ?: if (snapshotSongId.isNotBlank()) "song_${snapshotSongId}_${nativeMusicQuality}" else ""
        val rejectedUrl = previousUrl.takeIf { rejectPrevious && it.isNotBlank() }
        val reuseStream = reconnect && rejectedUrl == null && isRemoteCacheableHttpUrl(previousUrl)
        val cacheKey = BufferingRecovery.recoveryKey(originalCacheKey, prepared != null, reuseStream)
        if (!reuseStream && prepared == null && AudioCacheManager.isNoCacheKey(originalCacheKey)) {
            currentTrackTemporaryDowngrade = false
            currentTrackManualSourceNoCache = false
            currentTrackEffectiveQuality = ""
        }

        Log.w(
            TAG,
            "Recovering audio for $snapshotSongId at ${resumePosMs}ms"
        )

        interruptedRetryInstanceId = snapshotInstanceId
        pausedRecoveryState = BufferingRecovery.Pending(snapshotInstanceId, expectedDurationMs, resumePosMs, forceAlternate, rejectPrevious)
        prebufferJob?.cancel()
        prebufferJob = null
        isTransitioningTrack = !userPaused
        // 释放播放器占用的分片，保留缓存直到新地址解析成功。
        exoPlayer.stop()
        hasNotifiedLoaded = false
        startupConfirmationGate.reset()
        uiHandler.removeCallbacks(progressTicker)
        if (!userPaused) {
            emitAudioEvent("recovering")
        }
        ensureForegroundNotification()
        updateNotification()

        shortAudioRetryJob?.cancel()
        val recoveryGeneration = ++audioRecoveryGeneration
        shortAudioRetryJob = serviceScope.launch {
            val retrySources = snapshotSources
                .filterNot { it.equals("kuwo", ignoreCase = true) }
                .ifEmpty { listOf("pyncmd", "gdmusic", "migu", "kugou") }
            if (reconnect) awaitStableLink(::hasOnlineNetwork, defaultNetworkGeneration::get) { delay(it) }
            // Transport loss alone does not invalidate a signed URL or the cached prefix.
            val freshUrl = prepared?.url ?: if (reuseStream) previousUrl else resolveAfterReconnect(::hasOnlineNetwork, { delay(it) }) {
                if (requiresFrontendAudioResolution(retryItem.source)) {
                    requestFreshFrontendUrl(recoveryGeneration, snapshotSongId)?.takeUnless { it == rejectedUrl }
                } else runCatching {
                    val stale = { recoveryGeneration != audioRecoveryGeneration || !isActive }
                    if (!forceAlternate) resolveItemUrlNatively(retryItem, ignoreCaches = true,
                        cancelled = stale, rejectedUrl = rejectedUrl)
                    else NaiwaApp.instance.unblockEngine.unblock(
                        snapshotSongId, snapshotTitle, snapshotArtist, retrySources, snapshotExpectedDt,
                        isCancelled = stale, forceRefresh = true, rejectedUrl = rejectedUrl,
                        originalSource = retryItem.source
                    )?.url
                }.getOrNull()
            }

            val current = {
                isActive && recoveryGeneration == audioRecoveryGeneration &&
                    currentInstanceId == snapshotInstanceId && currentSongId == snapshotSongId
            }
            if (!current()) return@launch
            val replacement = BufferingRecovery.ReplacementCheck(::hasOnlineNetwork, current)
            // 在 IO 协程中完成残缺缓存驱逐，避免主线程竞争 SimpleCache 锁。
            val retryUrl = if (reuseStream) freshUrl else BufferingRecovery.resolveStall(
                freshUrl, previousUrl, originalCacheKey, resumePosMs,
                bufferTimedOut && !rejectPrevious && !forceAlternate && prepared == null
            ) {
                resolveBeforeCacheEviction(
                    cacheKey,
                    { AudioCacheManager.evictCacheKey(this@MusicPlaybackService, it, replacement::canEvict) },
                    { freshUrl }
                )
            }

            uiHandler.post {
                if (!::exoPlayer.isInitialized) return@post
                val latestPosition = BufferingRecovery.resolveRecoveryApplyPosition(
                    pending = pausedRecoveryState,
                    expectedInstanceId = snapshotInstanceId,
                    currentInstanceId = currentInstanceId,
                    expectedSongId = snapshotSongId,
                    currentSongId = currentSongId,
                    expectedGeneration = recoveryGeneration,
                    currentGeneration = audioRecoveryGeneration,
                    userPaused = userPaused
                ) ?: return@post
                if (replacement.lostNetwork || !hasOnlineNetwork()) {
                    recoverRemoteAudio(expectedDurationMs, latestPosition, forceAlternate, rejectPrevious = rejectPrevious)
                    return@post
                }
                if (retryUrl != null) {
                    pausedRecoveryState = null
                    reusedStreamInstance = if (reuseStream) currentInstanceId else null
                    playbackConfirmationTracker.reset()
                    currentPlayUrl = retryUrl
                    streamQuality = null
                    hasNotifiedLoaded = false
                    isTransitioningTrack = snapshotPlayWhenReady
                    val mediaItem = buildMediaItemWithMeta(
                        retryItem, retryUrl, snapshotQueueIndex, snapshotIsFm,
                        customCacheKey = cacheKey.takeIf { it.isNotBlank() }
                    )
                    exoPlayer.setMediaItem(mediaItem, latestPosition)
                    syncExoPlayerRepeatMode()
                    exoPlayer.playWhenReady = snapshotPlayWhenReady
                    exoPlayer.prepare()
                    snapshotPlayerState()
                    ensureForegroundNotification()
                    updateNotification()
                    if (snapshotIsNative) {
                        val syncPayload = gson.toJson(
                            mapOf(
                                "type" to "native-track-changed",
                                "instanceId" to currentInstanceId,
                                "index" to snapshotQueueIndex,
                                "songId" to snapshotSongId,
                                "url" to retryUrl,
                                "title" to snapshotTitle,
                                "artist" to snapshotArtist,
                                "album" to snapshotAlbum,
                                "cover" to snapshotCover,
                                "duration" to (snapshotExpectedDt / 1000.0),
                                "position" to (latestPosition / 1000.0),
                                "playing" to false,
                                "isFm" to snapshotIsFm
                            )
                        )
                        pendingTrackSyncJson = syncPayload
                        eventEmitter?.invoke("audio-event", syncPayload)
                    }
                    Log.i(TAG, "Prepared recovery for $snapshotSongId at ${latestPosition}ms")
                } else {
                    failAudioRecovery("没有可用的完整音源", allowAdvance = forceAlternate || coldQueueRejection)
                }
            }
        }
    }

    private fun defaultRemoteCacheKey(songId: String, url: String): String? {
        val playableUri = resolvePlayableUri(url)
        val scheme = playableUri.scheme?.lowercase() ?: ""
        val host = playableUri.host?.lowercase() ?: ""
        return if ((scheme == "http" || scheme == "https") &&
            host != "127.0.0.1" && host != "localhost" && songId.isNotBlank()
        ) {
            "song_${songId}_${nativeMusicQuality}"
        } else {
            null
        }
    }

    private fun prepareCacheKeyOffMainThread(
        songId: String,
        url: String,
        discardPartialCache: Boolean,
        allowRecentStream: Boolean = false,
        rejectedCacheKey: String? = null,
        source: String = "netease",
        accountKey: String = accountCacheFingerprint(nativeUserCookie)
    ): String? {
        val cacheKey = defaultRemoteCacheKey(songId, url) ?: return null
        if (AudioCacheManager.isCacheOnlyUrl(url)) return cacheKey
        AudioCacheManager.cancelActivePrecache(cacheKey)
        val precacheMismatch = AudioCacheManager.precachedPrefixes.hasMismatchedPrefix(cacheKey, url)
        val replacePartial = cacheKey == rejectedCacheKey ||
            precacheMismatch ||
            (discardPartialCache && AudioCacheManager.hasPartialCache(this, cacheKey, url))
        if (!precacheMismatch && allowRecentStream &&
            playedStreams.matchesStream(songId, nativeMusicQuality, url, source, accountKey)
        ) {
            if (replacePartial) Log.i(TAG, "Reusing verified prefix for recent queue item")
            return cacheKey
        }
        playedStreams.invalidate(songId, nativeMusicQuality, source, accountKey)
        return if (!replacePartial || AudioCacheManager.evictCacheKey(this, cacheKey, ::hasOnlineNetwork)) {
            cacheKey
        } else {
            null
        }
    }

    private fun buildMediaItemWithMeta(
        item: NativeQueueItem,
        url: String,
        queueIndex: Int,
        isFm: Boolean,
        customCacheKey: String? = defaultRemoteCacheKey(item.id, url),
        artworkBytes: ByteArray? = null
    ): MediaItem {
        val extras = Bundle().apply {
            putString("songId", item.id)
            putInt("queueIndex", queueIndex)
            putString("title", item.name.ifBlank { "未知歌曲" })
            putString("artist", item.artist)
            putString("album", item.album)
            putString("cover", item.cover)
            putString("url", url)
            putString("source", item.source)
            putLong("dt", item.dt)
            putBoolean("isPodcast", item.isPodcast)
            putBoolean("isFm", isFm)
        }
        val metaBuilder = MediaMetadata.Builder()
            .setTitle(item.name.ifBlank { "未知歌曲" })
            .setArtist(item.artist)
            .setAlbumTitle(item.album)
            .setExtras(extras)
        if (artworkBytes != null && artworkBytes.isNotEmpty()) {
            metaBuilder.setArtworkData(artworkBytes, MediaMetadata.PICTURE_TYPE_FRONT_COVER)
        }
        val metadata = metaBuilder.build()
        val playableUri = resolvePlayableUri(url)
        val builder = MediaItem.Builder()
            .setMediaId(item.id)
            .setUri(playableUri)
            .setMediaMetadata(metadata)
        if (!customCacheKey.isNullOrBlank()) {
            builder.setCustomCacheKey(customCacheKey)
        }
        return builder.build()
    }

    private fun clearPrequeuedMediaItems() {
        if (!::exoPlayer.isInitialized) return
        val cur = exoPlayer.currentMediaItemIndex
        val count = exoPlayer.mediaItemCount
        if (cur >= 0 && count > cur + 1) {
            exoPlayer.removeMediaItems(cur + 1, count)
        }
        prequeuedForInstanceId = 0
        prequeuedNextSongId = ""
    }

    private fun syncExoPlayerRepeatMode() {
        if (!::exoPlayer.isInitialized) return
        if (nativePlayMode == 1 && !stopAfterCurrent) {
            exoPlayer.repeatMode = Player.REPEAT_MODE_ONE
            clearPrequeuedMediaItems()
        } else {
            exoPlayer.repeatMode = Player.REPEAT_MODE_OFF
        }
    }

    /**
     * 在当前曲目正在播放、网络畅通时提前解析下一首并直接 append 到 ExoPlayer 原生播放列表，
     * 使 ExoPlayer 在曲目结束时 0ms 无缝自动切换，彻底绕开息屏后系统限制后台联网或冻结 WebView 的问题！
     */
    private fun configureNextAudioBuffer(env: PreloadEnvironment = readPreloadEnvironment()) {
        lastPreloadEnvironment = env
        val duration = preloadDurationUs(
            env.online,
            env.metered,
            env.restrictData,
            env.powerSaveMode,
            env.downstreamBandwidthKbps
        )
        if (::exoPlayer.isInitialized && exoPlayer.preloadConfiguration.targetPreloadDurationUs != duration) {
            exoPlayer.setPreloadConfiguration(ExoPlayer.PreloadConfiguration(duration))
        }
    }

    private fun scheduleGaplessNextTrack(forceRefresh: Boolean = false) {
        if (!::exoPlayer.isInitialized || exoPlayer.currentMediaItem == null) return
        if (userPaused) return

        syncExoPlayerRepeatMode()
        if (stopAfterCurrent || nativePlayMode == 1) {
            prefetchGate.reset()
            prebufferJob?.cancel()
            prebufferJob = null
            pendingPreparation = null
            clearPrequeuedMediaItems()
            return
        }

        val curIdx = exoPlayer.currentMediaItemIndex
        val alreadyPrequeued = prequeuedForInstanceId == currentInstanceId &&
            curIdx >= 0 &&
            exoPlayer.mediaItemCount > curIdx + 1
        val localFastPath = !nativeIsFm &&
            nativeQueue.size > 1 &&
            nativeQueueIndex in nativeQueue.indices &&
            nativeQueue[(nativeQueueIndex + 1) % nativeQueue.size].url.startsWith("local:///")
        val (decision, effectiveForce) = prefetchGate.request(
            forceRefresh = forceRefresh,
            hasCurrentMediaItem = true,
            userPaused = userPaused,
            alreadyPrequeued = alreadyPrequeued,
            playbackState = exoPlayer.playbackState,
            playWhenReady = exoPlayer.playWhenReady,
            isTransitioning = isTransitioningTrack,
            localFastPath = localFastPath
        )
        if (decision == PrefetchGateDecision.SKIP) {
            return
        }
        if (decision == PrefetchGateDecision.DEFER) {
            prebufferJob?.cancel()
            prebufferJob = null
            pendingPreparation = null
            return
        }

        configureNextAudioBuffer()

        val tokenInstanceId = currentInstanceId
        val snapshotIsFm = nativeIsFm
        val snapshotQueue = nativeQueue
        val snapshotIndex = nativeQueueIndex
        val snapshotSongId = currentSongId
        val snapshotPlayUrl = currentPlayUrl
        val snapshotLocalPort = NaiwaApp.instance.localServerPort
        val snapshotQuality = nativeMusicQuality
        val snapshotCookie = nativeUserCookie
        val snapshotAccount = accountCacheFingerprint(snapshotCookie)
        val snapshotRevision = queueRevision
        val snapshotPlayMode = nativePlayMode
        val snapshotStopAfter = stopAfterCurrent
        val snapshotEpoch = resolvedUrlCache.currentEpoch()

        val nextId = if (snapshotQueue.size > 1 && snapshotIndex in snapshotQueue.indices)
            snapshotQueue[(snapshotIndex + 1) % snapshotQueue.size].id else null
        val secondId = if (!snapshotIsFm && snapshotPlayMode == 0 && !snapshotStopAfter &&
            snapshotQueue.size >= 3 && snapshotIndex in snapshotQueue.indices)
            snapshotQueue[(snapshotIndex + 2) % snapshotQueue.size].id else null
        val target = Preparation(
            tokenInstanceId, snapshotQuality, snapshotAccount, snapshotRevision,
            snapshotIndex, nextId, secondId, snapshotIsFm
        )
        if (!needsNewPreparation(prebufferJob?.isActive == true, pendingPreparation == target, effectiveForce)) return
        pendingPreparation = target
        prebufferJob?.cancel()
        prebufferJob = serviceScope.launch {
            val owner = currentCoroutineContext()[Job]
            fun stale() = owner !== prebufferJob || userPaused || currentInstanceId != tokenInstanceId ||
                queueRevision != snapshotRevision ||
                NaiwaApp.instance.localServerPort != snapshotLocalPort ||
                nativeMusicQuality != snapshotQuality ||
                accountCacheFingerprint(nativeUserCookie) != snapshotAccount ||
                !::exoPlayer.isInitialized || nativePlayMode == 1 || stopAfterCurrent
            val cancelCheck: () -> Boolean = { !isActive || stale() }
            if (snapshotIsFm) {
                val fmItems = fetchNativeFmSongs(snapshotSongId).ifEmpty {
                    fetchNativeRecommendedSongs(snapshotSongId)
                }
                for (item in fmItems.take(MAX_NATIVE_SKIP_FAILS)) {
                    if (cancelCheck()) return@launch
                    val resolvedUrl = resolveItemUrlNatively(item, cancelled = cancelCheck)
                    if (cancelCheck()) return@launch
                    if (!resolvedUrl.isNullOrBlank()) {
                        val prequeueCacheKey = prepareCacheKeyOffMainThread(
                            item.id, resolvedUrl, discardPartialCache = item.id != snapshotSongId,
                            allowRecentStream = true, source = item.source, accountKey = snapshotAccount
                        )
                        val fmEnqueued = CompletableDeferred<Boolean>()
                        val postedFm = uiHandler.post {
                            if (stale()) {
                                fmEnqueued.complete(false)
                                return@post
                            }
                            clearPrequeuedMediaItems()
                            exoPlayer.addMediaItem(
                                buildMediaItemWithMeta(item, resolvedUrl, 0, true, customCacheKey = prequeueCacheKey)
                            )
                            prequeuedForInstanceId = tokenInstanceId
                            prequeuedNextSongId = item.id
                            Log.i(TAG, "Gapless pre-queued FM track: [${item.name}]")
                            fmEnqueued.complete(true)
                        }
                        if (postedFm && fmEnqueued.await() && !cancelCheck() && !prequeueCacheKey.isNullOrBlank()) {
                            precacheNextTrackPrefixIfAllowed(
                                item = item,
                                resolvedUrl = resolvedUrl,
                                cacheKey = prequeueCacheKey,
                                quality = snapshotQuality,
                                accountKey = snapshotAccount,
                                cancelCheck = cancelCheck
                            )
                        }
                        return@launch
                    }
                }
                return@launch
            }

            var workingQueue = snapshotQueue
            var workingIndex = snapshotIndex
            if (workingQueue.size <= 1) {
                val existingIds = workingQueue.map { it.id }.toSet()
                val recommended = fetchNativeRecommendedSongs(snapshotSongId)
                    .filter { it.id !in existingIds }
                if (recommended.isNotEmpty()) {
                    workingQueue = workingQueue + recommended
                    if (workingQueue.size == recommended.size) {
                        workingIndex = -1
                    }
                    val updatedQueue = workingQueue
                    uiHandler.post {
                        if (!stale()) {
                            nativeQueue = updatedQueue
                        }
                    }
                }
            }

            if (workingQueue.isEmpty()) return@launch

            val picked = selectNormalQueueSpeculativePrequeue(
                queue = workingQueue,
                currentIndex = workingIndex,
                currentSongId = snapshotSongId,
                maxAttempts = MAX_NATIVE_SKIP_FAILS,
                itemId = { it.id },
                isCancelled = cancelCheck,
                resolveItem = { item ->
                    resolveItemUrlNativelyWithOutcome(
                        item = queuePlaybackItem(item),
                        cancelled = cancelCheck,
                        speculativePrefetch = true,
                        currentActivePlayUrl = snapshotPlayUrl,
                        localServerPort = snapshotLocalPort
                    )
                }
            ) ?: return@launch
            val idx = picked.index
            val item = picked.item
            val resolvedUrl = picked.url
            val prequeueCacheKey = prepareCacheKeyOffMainThread(
                item.id, resolvedUrl, discardPartialCache = item.id != snapshotSongId,
                allowRecentStream = true, source = item.source, accountKey = snapshotAccount
            )
            val enqueued = CompletableDeferred<Boolean>()
            val posted = uiHandler.post {
                if (stale()) {
                    enqueued.complete(false)
                    return@post
                }
                clearPrequeuedMediaItems()
                exoPlayer.addMediaItem(
                    buildMediaItemWithMeta(item, resolvedUrl, idx, false, customCacheKey = prequeueCacheKey)
                )
                prequeuedForInstanceId = tokenInstanceId
                prequeuedNextSongId = item.id
                Log.i(TAG, "Gapless pre-queued next track: [${item.name}] (idx=$idx)")
                enqueued.complete(true)
            }
            if (!posted) return@launch
            val firstQueued = enqueued.await()
            if (firstQueued && !cancelCheck() && !prequeueCacheKey.isNullOrBlank()) {
                precacheNextTrackPrefixIfAllowed(
                    item = item,
                    resolvedUrl = resolvedUrl,
                    cacheKey = prequeueCacheKey,
                    quality = snapshotQuality,
                    accountKey = snapshotAccount,
                    cancelCheck = cancelCheck
                )
            }
            if (firstQueued && !cancelCheck()) {
                val secondCandidate = evaluateSecondPrefetchOnMain(
                    workingQueue, workingIndex, snapshotSongId, idx, item.id,
                    snapshotPlayMode, snapshotIsFm, snapshotStopAfter, ::stale
                )
                if (secondCandidate != null && !secondCandidate.preferDownloaded) {
                    runTwoStepSequentialPrefetch(
                        prepareFirst = { true },
                        waitBeforeSecond = { delay(300L) },
                        stillEligibleForSecond = {
                            !cancelCheck() &&
                                evaluateSecondPrefetchOnMain(
                                    workingQueue, workingIndex, snapshotSongId, idx, item.id,
                                    snapshotPlayMode, snapshotIsFm, snapshotStopAfter, ::stale
                                )?.id == secondCandidate.id &&
                                resolvedUrlCache.get(
                                    secondCandidate.id, snapshotQuality,
                                    secondCandidate.source, snapshotAccount
                                ) == null &&
                                !AudioCacheManager.isCached(
                                    this@MusicPlaybackService,
                                    "song_${secondCandidate.id}_${snapshotQuality}"
                                ) &&
                                !AudioCacheManager.hasPartialCache(
                                    this@MusicPlaybackService,
                                    "song_${secondCandidate.id}_${snapshotQuality}"
                                )
                        },
                        resolveSecondOfficialOnly = {
                            val secondUrl = resolveOfficialUrlOnlyForPrefetch(
                                secondCandidate, snapshotQuality, snapshotCookie,
                                snapshotAccount, snapshotEpoch, cancelled = cancelCheck
                            )
                            if (!secondUrl.isNullOrBlank() && !cancelCheck()) {
                                Log.i(TAG, "Prefetched 2nd track official URL only: [${secondCandidate.name}]")
                            }
                        }
                    )
                }
            }
            return@launch
        }
    }

    private suspend fun hasEnoughRemainingTimeForPrecache(): Boolean {
        val deferred = CompletableDeferred<Boolean>()
        val posted = uiHandler.post {
            if (!::exoPlayer.isInitialized) {
                deferred.complete(false)
                return@post
            }
            val dur = exoPlayer.duration
            val pos = exoPlayer.currentPosition.coerceAtLeast(0L)
            // 临近切歌（剩余不足 15 秒）时避让，防止与 ExoPlayer 无缝切歌读取同一 cacheKey 发生锁竞争
            val ok = dur == C.TIME_UNSET || dur <= 0L || (dur - pos) >= 15_000L
            deferred.complete(ok)
        }
        return if (posted) deferred.await() else false
    }

    private suspend fun precacheNextTrackPrefixIfAllowed(
        item: NativeQueueItem,
        resolvedUrl: String,
        cacheKey: String,
        quality: String,
        accountKey: String,
        cancelCheck: () -> Boolean
    ) {
        if (!readPreloadEnvironment().allowsExtraPreload()) return
        delay(1_000L)
        if (cancelCheck() || !readPreloadEnvironment().allowsExtraPreload()) return
        if (!hasEnoughRemainingTimeForPrecache()) return
        val activeCallRef = java.util.concurrent.atomic.AtomicReference<okhttp3.Call?>(null)
        val trackingCallFactory = okhttp3.Call.Factory { request ->
            val call = httpClient.newCall(request)
            activeCallRef.set(call)
            call
        }
        val parentJob = kotlin.coroutines.coroutineContext[kotlinx.coroutines.Job]
        val cancelHandle = parentJob?.invokeOnCompletion {
            AudioCacheManager.cancelActivePrecache(cacheKey)
            runCatching { activeCallRef.get()?.cancel() }
        }
        val bytes = try {
            withContext(Dispatchers.IO) {
                AudioCacheManager.precacheSegment(
                    context = this@MusicPlaybackService,
                    httpFactory = OkHttpDataSource.Factory(trackingCallFactory),
                    url = resolvedUrl,
                    cacheKey = cacheKey,
                    isCancelled = { cancelCheck() || !readPreloadEnvironment().allowsExtraPreload() },
                    onCancelNetwork = { runCatching { activeCallRef.get()?.cancel() } }
                )
            }
        } finally {
            cancelHandle?.dispose()
        }
        if (bytes >= AudioCacheManager.MIN_PRECACHE_READY_BYTES && !cancelCheck()) {
            playedStreams.put(item.id, quality, resolvedUrl, item.source, accountKey)
            Log.i(TAG, "Pre-cached next track prefix: [${item.name}] (${bytes / 1024}KB)")
        }
    }

    private suspend fun evaluateSecondPrefetchOnMain(
        queue: List<NativeQueueItem>,
        currentIndex: Int,
        currentSongId: String,
        firstNextIndex: Int,
        firstNextSongId: String,
        playMode: Int,
        isFm: Boolean,
        stopAfter: Boolean,
        stale: () -> Boolean
    ): NativeQueueItem? {
        val deferred = CompletableDeferred<NativeQueueItem?>()
        val posted = uiHandler.post {
            if (stale() || !::exoPlayer.isInitialized) {
                deferred.complete(null)
                return@post
            }
            val env = readPreloadEnvironment()
            val durationRaw = exoPlayer.duration
            val durationMs = if (durationRaw == C.TIME_UNSET || durationRaw < 0L) 0L else durationRaw
            val positionMs = exoPlayer.currentPosition.coerceAtLeast(0L)
            val isBufferingNow = exoPlayer.playbackState == Player.STATE_BUFFERING
            val metaList = queue.map { PrefetchTrackMeta(it.id, it.source, it.url, it.isPodcast) }
            val picked = selectSecondPrefetchTarget(
                queue = metaList,
                currentIndex = currentIndex,
                currentSongId = currentSongId,
                firstNextIndex = firstNextIndex,
                firstNextSongId = firstNextSongId,
                playMode = playMode,
                isFm = isFm,
                stopAfterCurrent = stopAfter,
                paused = userPaused,
                isPlaying = exoPlayer.isPlaying,
                isBuffering = isBufferingNow,
                isTransitioning = isTransitioningTrack,
                online = env.online,
                metered = env.metered,
                restrictData = env.restrictData,
                durationMs = durationMs,
                positionMs = positionMs,
                powerSaveMode = env.powerSaveMode,
                downstreamBandwidthKbps = env.downstreamBandwidthKbps
            )
            deferred.complete(
                picked?.let { p -> queue.getOrNull((currentIndex + 2) % queue.size)?.takeIf { it.id == p.id } }
            )
        }
        if (!posted) return null
        return deferred.await()
    }

    /**
     * ExoPlayer 原生无缝切到下一首时回调：无需停播/重连，直接更新元数据、通知栏并通知前端同步歌词和 UI，
     * 同时立即继续预装下下首曲目。
     */
    private fun handleGaplessAutoTransition(extras: Bundle) {
        val songId = extras.getString("songId") ?: ""
        val queueIndex = extras.getInt("queueIndex", nativeQueueIndex)
        val title = extras.getString("title")?.ifBlank { "未知歌曲" } ?: "未知歌曲"
        val artist = extras.getString("artist") ?: ""
        val album = extras.getString("album") ?: ""
        val cover = extras.getString("cover") ?: ""
        val url = extras.getString("url") ?: ""
        val dt = extras.getLong("dt", 0L)
        val isFm = extras.getBoolean("isFm", nativeIsFm)
        val source = extras.getString("source")?.ifBlank { "netease" } ?: "netease"

        nativeInstanceSeq -= 1
        queueRevision += 1L
        currentInstanceId = nativeInstanceSeq
        preparedStart = null
        activePendingLoadTicket = null
        currentSongId = songId
        currentSource = source
        currentTitle = title
        currentArtist = artist
        currentAlbum = album
        currentCoverUrl = cover
        currentArtworkBitmap = null
        currentArtworkBytes = null
        playbackConfirmationTracker.reset()
        startupConfirmationGate.reset()
        currentTrackTemporaryDowngrade = false
        currentTrackManualSourceNoCache = false
        currentTrackEffectiveQuality = ""
        currentPlayUrl = url
        nativeQueueIndex = queueIndex
        isNativeManagedTrack = true
        isTransitioningTrack = false
        releaseTransitionWakeLock()
        userPaused = false
        hasNotifiedLoaded = exoPlayer.playbackState == Player.STATE_READY
        prequeuedForInstanceId = 0
        prequeuedNextSongId = ""
        resetShortAudioRetryIfTrackChanged(songId, title, artist, dt)

        if (isFm && songId.isNotBlank()) {
            nativeQueue = listOf(
                NativeQueueItem(songId, title, artist, album, cover, url, "netease", dt)
            )
        }

        // 清理已播放完毕的历史 MediaItem，保持当前曲目始终在索引 0
        val curItemIdx = exoPlayer.currentMediaItemIndex
        if (curItemIdx > 0) {
            exoPlayer.removeMediaItems(0, curItemIdx)
        }
        if (hasNotifiedLoaded && maybeRecoverShortPlaceholderAudio()) {
            return
        }
        if (exoPlayer.playWhenReady && exoPlayer.playbackState == Player.STATE_BUFFERING) {
            armBufferingTimeout()
        }

        syncFavoriteStateForTrack()
        snapshotPlayerState()
        FloatingLyricManager.activeInstance?.onNativeTrackChanged(currentSongId, currentTitle, currentArtist)
        FloatingLyricManager.activeInstance?.onNativePlayStateChanged(
            showPause = controlState().showsPause,
            advancing = isActuallyPlaying()
        )
        ListeningStatsTracker.onTrackChanged(
            this,
            currentSongId,
            currentTitle,
            currentArtist,
            currentCoverUrl,
            true
        )
        ensureForegroundNotification()
        updateNotification()
        fetchCoverArtworkAsync(currentCoverUrl, currentInstanceId)

        val durSec = if (cachedDurationSec > 0.0) cachedDurationSec else (dt / 1000.0)
        val syncPayload = gson.toJson(
            mapOf(
                "type" to "native-track-changed",
                "instanceId" to currentInstanceId,
                "index" to queueIndex,
                "songId" to songId,
                "url" to sanitizeSyncUrl(url),
                "title" to currentTitle,
                "artist" to currentArtist,
                "album" to currentAlbum,
                "cover" to currentCoverUrl,
                "duration" to durSec,
                "position" to cachedPositionSec,
                "playing" to true,
                "isFm" to isFm
            )
        )
        pendingTrackSyncJson = syncPayload
        eventEmitter?.invoke("audio-event", syncPayload)

        Log.i(TAG, "Gapless auto-transitioned to: [$currentTitle] (idx=$queueIndex, id=$songId)")

        // 立刻继续预装下下一首
        scheduleGaplessNextTrack(forceRefresh = true)
    }

    private fun onEnteredBackground() {
        // 刚切入后台时确保已预装好下一首，避免息屏后才去请求网络
        if (!userPaused && ::exoPlayer.isInitialized && exoPlayer.currentMediaItem != null) {
            scheduleGaplessNextTrack(forceRefresh = false)
        }
        if (!userPaused && isTransitioningTrack && pendingAutoNextRunnable != null &&
            ::exoPlayer.isInitialized && !exoPlayer.isPlaying
        ) {
            pendingAutoNextRunnable?.let { uiHandler.removeCallbacks(it) }
            val tokenId = currentInstanceId
            val fastTakeover = Runnable {
                if (!userPaused && currentInstanceId == tokenId &&
                    ::exoPlayer.isInitialized && !exoPlayer.isPlaying
                ) {
                    Log.i(TAG, "Entered background during track transition: taking over natively")
                    advanceNativeQueue(delta = 1, fromEnded = true)
                }
            }
            pendingAutoNextRunnable = fastTakeover
            uiHandler.postDelayed(fastTakeover, 300L)
        }
    }

    private fun handleTrackEnded() {
        // 若用户主动暂停或定时关闭（最后一首）生效，则自然停止并通知前端收尾
        if (userPaused || stopAfterCurrent) {
            isTransitioningTrack = false
            releaseTransitionWakeLock()
            if (stopAfterCurrent) {
                emitAudioEvent("end")
            }
            return
        }

        // 立刻申请过渡期 WakeLock，防止 ExoPlayer 在 STATE_ENDED 释放锁后 CPU 立刻休眠
        acquireTransitionWakeLock(45_000L)
        isTransitioningTrack = true

        // 1. 单曲循环：直接在原生层瞬时重播
        if (nativePlayMode == 1 && ::exoPlayer.isInitialized && exoPlayer.currentMediaItem != null) {
            Log.i(TAG, "Single-track loop active: replaying natively")
            exoPlayer.seekTo(0L)
            exoPlayer.playWhenReady = true
            exoPlayer.play()
            isTransitioningTrack = false
            snapshotPlayerState()
            emitAudioEvent("replayed")
            return
        }

        // 2. 若预装尚未完成导致走到 STATE_ENDED（例如刚起播就拖到末尾）：
        //    无论前后台统一由原生引擎立即拉起下一首并回传 native-track-changed 同步前端，彻底杜绝停播！
        Log.i(TAG, "STATE_ENDED fallback reached (fg=$isAppInForeground, fm=$nativeIsFm, queue=${nativeQueue.size}): advancing natively immediately")
        cancelNativeAutoAdvance()
        advanceNativeQueue(delta = 1, fromEnded = true)
    }

    fun togglePlayPauseFromOverlay() {
        uiHandler.post {
            if (!::exoPlayer.isInitialized) return@post
            handlePlayPauseToggle(allowColdLaunch = false)
        }
    }

    fun handleExternalTrackCommand(command: String, delta: Int) {
        userPaused = false
        acquireTransitionWakeLock(35_000L)
        isTransitioningTrack = true
        cancelNativeAutoAdvance()
        Log.i(TAG, "External [$command] (fg=$isAppInForeground): advancing natively immediately")
        advanceNativeQueue(delta = delta, fromEnded = false)
    }

    private fun fetchNativeRecommendedSongs(excludeId: String): List<NativeQueueItem> {
        val params = mutableMapOf("limit" to "20")
        if (nativeUserCookie.isNotBlank()) {
            params["cookie"] = nativeUserCookie
        }
        return runCatching {
            val res = NaiwaApp.instance.ncmClient.dispatch("/personalized/newsong", params)
            val root = JsonParser.parseString(res.body).asJsonObject
            val arr = root.getAsJsonArray("result") ?: return@runCatching emptyList()
            val list = ArrayList<NativeQueueItem>(arr.size())
            arr.forEach { el ->
                if (!el.isJsonObject) return@forEach
                val o = el.asJsonObject
                val id = o.get("id")?.takeIf { !it.isJsonNull }?.asString ?: return@forEach
                if (id.isBlank() || id == excludeId) return@forEach
                val name = o.get("name")?.takeIf { !it.isJsonNull }?.asString ?: ""
                val songObj = o.getAsJsonObject("song")
                val albumObj = songObj?.getAsJsonObject("album")
                val artistsArr = songObj?.getAsJsonArray("artists")
                val artistStr = artistsArr?.mapNotNull { a ->
                    a.takeIf { it.isJsonObject }?.asJsonObject?.get("name")?.takeIf { !it.isJsonNull }?.asString
                }?.joinToString(" / ") ?: ""
                val cover = o.get("picUrl")?.takeIf { !it.isJsonNull }?.asString
                    ?: albumObj?.get("picUrl")?.takeIf { !it.isJsonNull }?.asString
                    ?: ""
                val albumName = albumObj?.get("name")?.takeIf { !it.isJsonNull }?.asString ?: ""
                val dt = songObj?.get("duration")?.takeIf { !it.isJsonNull }?.asLong ?: 0L
                list.add(
                    NativeQueueItem(
                        id = id,
                        name = name,
                        artist = artistStr,
                        album = albumName,
                        cover = cover,
                        url = "",
                        source = "netease",
                        dt = dt
                    )
                )
            }
            list
        }.getOrElse { emptyList() }
    }

    private fun fetchNativeFmSongs(excludeId: String): List<NativeQueueItem> {
        val params = mutableMapOf<String, String>()
        if (nativeUserCookie.isNotBlank()) {
            params["cookie"] = nativeUserCookie
        }
        return runCatching {
            val res = NaiwaApp.instance.ncmClient.dispatch("/personal_fm", params)
            val root = JsonParser.parseString(res.body).asJsonObject
            val arr = root.getAsJsonArray("data") ?: return@runCatching emptyList()
            val list = ArrayList<NativeQueueItem>(arr.size())
            arr.forEach { el ->
                if (!el.isJsonObject) return@forEach
                val o = el.asJsonObject
                val id = o.get("id")?.takeIf { !it.isJsonNull }?.asString ?: return@forEach
                if (id.isBlank() || id == excludeId) return@forEach
                val name = o.get("name")?.takeIf { !it.isJsonNull }?.asString ?: ""
                val albumObj = o.getAsJsonObject("album") ?: o.getAsJsonObject("al")
                val artistsArr = o.getAsJsonArray("artists") ?: o.getAsJsonArray("ar")
                val artistStr = artistsArr?.mapNotNull { a ->
                    a.takeIf { it.isJsonObject }?.asJsonObject?.get("name")?.takeIf { !it.isJsonNull }?.asString
                }?.joinToString(" / ") ?: ""
                val cover = albumObj?.get("picUrl")?.takeIf { !it.isJsonNull }?.asString ?: ""
                val albumName = albumObj?.get("name")?.takeIf { !it.isJsonNull }?.asString ?: ""
                val dt = o.get("duration")?.takeIf { !it.isJsonNull }?.asLong
                    ?: o.get("dt")?.takeIf { !it.isJsonNull }?.asLong ?: 0L
                list.add(
                    NativeQueueItem(
                        id = id,
                        name = name,
                        artist = artistStr,
                        album = albumName,
                        cover = cover,
                        url = "",
                        source = "netease",
                        dt = dt
                    )
                )
            }
            list
        }.getOrElse { emptyList() }
    }

    // Synchronous WebView bridge. Only accept an already prepared, exact queue match.
    // If the main thread is busy, withdraw the request before the JS fallback starts.
    fun tryPreparedAdjacent(from: String, target: String, previous: Boolean): Boolean {
        fun attempt(): Boolean {
            val accepted = run {
                if (!::exoPlayer.isInitialized || userPaused || nativeIsFm || stopAfterCurrent ||
                    nativePlayMode == 1 || isTransitioningTrack || nativeQueue.size < 2 ||
                    nativeQueueIndex !in nativeQueue.indices || !exoPlayer.isPlaying) return@run false
                if (previous) {
                    val prev = (nativeQueueIndex + nativeQueue.size - 1) % nativeQueue.size
                    val prevItem = nativeQueue[prev]
                    val accountKey = accountCacheFingerprint(nativeUserCookie)
                    val url = resolvedUrlCache.get(target, nativeMusicQuality, prevItem.source, accountKey) ?: return@run false
                    if (from != currentSongId || from == target || prevItem.id != target ||
                        !playedStreams.matchesStream(target, nativeMusicQuality, url, prevItem.source, accountKey)) return@run false
                    advanceNativeQueue(-1, false)
                    return@run true
                }
                val next = (nativeQueueIndex + 1) % nativeQueue.size
                if (!matchesPreparedNext(currentSongId, from, prequeuedNextSongId, target,
                        nativeQueue[next].id, prequeuedForInstanceId == currentInstanceId)) return@run false
                val idx = exoPlayer.currentMediaItemIndex + 1
                if (idx !in 1 until exoPlayer.mediaItemCount) return@run false
                val extras = exoPlayer.getMediaItemAt(idx).mediaMetadata.extras ?: return@run false
                if (extras.getString("songId") != target || extras.getInt("queueIndex", -1) != next) return@run false
                advanceNativeQueue(1, false)
                if (currentSongId == target) {
                    preparedStart = PreparedStart(currentInstanceId, target, SystemClock.elapsedRealtime())
                    activePendingLoadTicket = null
                }
                return@run true
            }
            if (!accepted) {
                stopPlaybackOnMainThread(supersededBy = target)
            }
            return accepted
        }
        if (Looper.myLooper() == Looper.getMainLooper()) return attempt()
        val pending = java.util.concurrent.atomic.AtomicBoolean(true)
        val result = java.util.concurrent.CompletableFuture<Boolean>()
        if (!uiHandler.post {
                if (pending.compareAndSet(true, false)) {
                    result.complete(runCatching { attempt() }.getOrDefault(false))
                }
            }) return false
        return try {
            result.get(80, java.util.concurrent.TimeUnit.MILLISECONDS)
        } catch (_: Exception) {
            if (pending.compareAndSet(true, false)) false else result.join()
        }
    }

    // 切歌找源期间被暂停时，只展示已选的队列项。系统播放键会从该项重新解析。
    fun selectPausedTrack(previousInstanceId: Int, songId: String) {
        uiHandler.post {
            if (!::exoPlayer.isInitialized || nativeIsFm) return@post
            val index = pausedSelectionIndex(previousInstanceId, currentInstanceId, userPaused,
                currentSongId, songId, nativeQueue.map { it.id })
            if (index < 0) return@post
            cancelNativeAutoAdvance()
            cancelVolumeFade()
            clearPendingSeek()
            pendingTrackSyncJson = null
            exoPlayer.pause()
            exoPlayer.volume = effectiveTargetVolume()
            showQueueSelection(nativeQueue[index], index, autoplay = false)
        }
    }

    private fun showQueueSelection(candidate: NativeQueueItem, index: Int, autoplay: Boolean) {
        nativeInstanceSeq -= 1
        currentInstanceId = nativeInstanceSeq
        preparedStart = null
        activePendingLoadTicket = null
        nativeQueueIndex = index
        currentSongId = candidate.id
        isNativeManagedTrack = true
        isTransitioningTrack = autoplay
        userPaused = !autoplay
        hasNotifiedLoaded = false
        startupConfirmationGate.reset()
        prebufferJob?.cancel()
        prebufferJob = null
        pendingPreparation = null
        prefetchGate.reset()
        prequeuedForInstanceId = 0
        prequeuedNextSongId = ""
        currentTitle = candidate.name.ifBlank { "未知歌曲" }
        currentArtist = candidate.artist
        currentAlbum = candidate.album
        currentCoverUrl = candidate.cover
        currentArtworkBitmap = null
        currentArtworkBytes = null
        currentPlayUrl = ""
        currentTrackTemporaryDowngrade = false
        currentTrackManualSourceNoCache = false
        currentTrackEffectiveQuality = ""
        progress = BufferingRecovery.Progress(currentInstanceId, currentSongId)
        shortAudioRetryJob?.cancel()
        shortAudioRetryJob = null
        pausedRecoveryState = null
        interruptedRetryInstanceId = null
        resetShortAudioRetryIfTrackChanged(candidate.id, currentTitle, currentArtist, candidate.dt)

        if (::exoPlayer.isInitialized) {
            exoPlayer.stop()
            exoPlayer.setMediaItem(
                buildMediaItemWithMeta(candidate, "", index, nativeIsFm, customCacheKey = null),
                0L
            )
            syncExoPlayerRepeatMode()
            exoPlayer.playWhenReady = autoplay
        }

        syncFavoriteStateForTrack()
        FloatingLyricManager.activeInstance?.onNativeTrackChanged(currentSongId, currentTitle, currentArtist)
        FloatingLyricManager.activeInstance?.onNativePlayStateChanged(
            showPause = controlState().showsPause,
            advancing = isActuallyPlaying()
        )
        if (autoplay) ensureForegroundNotification()
        updateNotification()
        fetchCoverArtworkAsync(currentCoverUrl, currentInstanceId)
    }

    private fun advanceNativeQueue(delta: Int, fromEnded: Boolean, recoveryFailure: String? = null) {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            uiHandler.post { advanceNativeQueue(delta, fromEnded, recoveryFailure) }
            return
        }

        val advanceSeq = ++nativeAdvanceSeq
        nativeAdvanceJob?.cancel()
        nativeAdvanceJob = null

        val snapshotIsFm = nativeIsFm
        val snapshotQueue = nativeQueue
        val snapshotIndex = nativeQueueIndex
        val snapshotSongId = currentSongId

        // 0. 若下一首已在 ExoPlayer 中预装且本次为手动「下一首」，直接无缝跳过去，零网络探测秒切
        if (delta == 1 && !fromEnded && !snapshotIsFm && recoveryFailure == null && ::exoPlayer.isInitialized) {
            val curExoIdx = exoPlayer.currentMediaItemIndex
            if (curExoIdx >= 0 && exoPlayer.mediaItemCount > curExoIdx + 1) {
                val nextMedia = exoPlayer.getMediaItemAt(curExoIdx + 1)
                val nextExtras = nextMedia.mediaMetadata.extras
                val nextSongId = nextExtras?.getString("songId") ?: ""
                if (nextExtras != null &&
                    nextSongId.isNotBlank() &&
                    nextSongId == prequeuedNextSongId &&
                    prequeuedForInstanceId == currentInstanceId
                ) {
                    Log.i(TAG, "Fast-switching to pre-queued next track: [$nextSongId]")
                    suppressDiscontinuitySeekEvent = true
                    try {
                        exoPlayer.seekToNextMediaItem()
                    } finally {
                        suppressDiscontinuitySeekEvent = false
                    }
                    exoPlayer.playWhenReady = true
                    exoPlayer.play()
                    handleGaplessAutoTransition(nextExtras)
                    return
                }
            }
        }

        var optimisticItem: NativeQueueItem? = null
        var optimisticIdx = -1
        var optimisticApplied = false
        if (!snapshotIsFm && recoveryFailure == null &&
            ((snapshotQueue.size > 1) || (delta == 0 && snapshotQueue.isNotEmpty()))
        ) {
            val size = snapshotQueue.size
            val safeIdx = if (snapshotIndex < 0) -1 else snapshotIndex.coerceIn(0, size - 1)
            optimisticIdx = if (safeIdx < 0) 0 else ((safeIdx + delta) % size + size) % size
            val candidate = snapshotQueue[optimisticIdx]
            optimisticItem = candidate
            optimisticApplied = true

            showQueueSelection(candidate, optimisticIdx, autoplay = true)
        }

        val requestToken = currentInstanceId

        nativeAdvanceJob = serviceScope.launch {
            if (advanceSeq != nativeAdvanceSeq) return@launch

            // 1. 私人漫游 FM 后台原生续播
            if (snapshotIsFm) {
                val fmItems = fetchNativeFmSongs(snapshotSongId).ifEmpty {
                    fetchNativeRecommendedSongs(snapshotSongId)
                }
                for (item in fmItems.take(MAX_NATIVE_SKIP_FAILS)) {
                    if (advanceSeq != nativeAdvanceSeq) return@launch
                    val resolvedUrl = resolveItemUrlNatively(item, expectedAdvanceSeq = advanceSeq)
                    if (!resolvedUrl.isNullOrBlank()) {
                        uiHandler.post {
                            if (userPaused || currentInstanceId != requestToken || advanceSeq != nativeAdvanceSeq) return@post
                            nativeQueue = listOf(item)
                            playNativeQueueItem(0, item, resolvedUrl)
                        }
                        return@launch
                    }
                }
            }

            // 2. 普通队列：只要用户未点暂停，永不在队列末尾停止（顺序/列表循环/随机均无缝循环；
            //    若队列为空或仅有 1 首歌，自动拉取推荐新歌追加到队列继续播放！）
            var workingQueue = snapshotQueue
            var workingIndex = snapshotIndex
            if (workingQueue.size <= 1) {
                val existingIds = workingQueue.map { it.id }.toSet()
                val recommended = fetchNativeRecommendedSongs(snapshotSongId)
                    .filter { it.id !in existingIds }
                if (recommended.isNotEmpty()) {
                    workingQueue = workingQueue + recommended
                    if (workingQueue.size == recommended.size) {
                        workingIndex = -1
                    }
                    val updatedQueue = workingQueue
                    uiHandler.post {
                        if (!userPaused && currentInstanceId == requestToken && advanceSeq == nativeAdvanceSeq) {
                            nativeQueue = updatedQueue
                        }
                    }
                }
            }

            if (workingQueue.isEmpty()) {
                uiHandler.post {
                    if (advanceSeq != nativeAdvanceSeq) return@post
                    // 彻底无网且队列为空：尝试原地重播当前曲目而不静默卡死
                    if (!userPaused && currentInstanceId == requestToken &&
                        ::exoPlayer.isInitialized && exoPlayer.currentMediaItem != null &&
                        currentPlayUrl.isNotBlank()
                    ) {
                        exoPlayer.seekTo(0L)
                        exoPlayer.playWhenReady = true
                        exoPlayer.play()
                        isTransitioningTrack = false
                        emitAudioEvent("replayed")
                    } else {
                        isTransitioningTrack = false
                        releaseTransitionWakeLock()
                    }
                }
                return@launch
            }

            val size = workingQueue.size

            for (round in 0 until 2) {
                if (round > 0) delay(1800L)
                val picked = selectNativeQueueAdvanceTarget(
                    queue = workingQueue,
                    currentIndex = workingIndex,
                    delta = delta,
                    currentSongId = snapshotSongId,
                    skipCurrentOnFailure = recoveryFailure != null,
                    maxAttemptsLimit = MAX_NATIVE_SKIP_FAILS,
                    prepareItem = ::queuePlaybackItem,
                    isAbortedBeforeResolve = { advanceSeq != nativeAdvanceSeq },
                    isAbortedAfterPrepare = { advanceSeq != nativeAdvanceSeq || userPaused },
                    resolveUrl = { item ->
                        resolveQueueTarget(
                            localOrComplete = {
                                item.url.startsWith("local:///") ||
                                    (!hasOnlineNetwork() && AudioCacheManager.isCached(
                                        this@MusicPlaybackService, "song_${item.id}_${nativeMusicQuality}"))
                            },
                            online = ::hasOnlineNetwork,
                            wait = { delay(500L) },
                            resolve = { resolveItemUrlNatively(item, expectedAdvanceSeq = advanceSeq) }
                        )
                    },
                    onCandidateFailed = { item, attempt, maxAttempts ->
                        Log.w(TAG, "Native resolve failed for [${item.name}], trying next ($attempt/$maxAttempts, round=$round)")
                    }
                )
                if (advanceSeq != nativeAdvanceSeq || userPaused) return@launch
                if (picked != null) {
                    uiHandler.post {
                        if (userPaused || currentInstanceId != requestToken || advanceSeq != nativeAdvanceSeq) {
                            return@post
                        }
                        val canReuseOptimistic = optimisticApplied &&
                            picked.index == optimisticIdx &&
                            picked.item.id == optimisticItem?.id
                        playNativeQueueItem(
                            picked.index,
                            picked.item,
                            picked.url,
                            reuseOptimisticState = canReuseOptimistic
                        )
                    }
                    return@launch
                }
            }

            // 全部候选解析失败（如断网且仅 1 首已缓存）：尝试原地重播当前已加载媒体，避免断播
            uiHandler.post {
                if (advanceSeq != nativeAdvanceSeq) return@post
                if (recoveryFailure != null && !userPaused && currentInstanceId == requestToken) {
                    if (!hasOnlineNetwork()) {
                        recoverRemoteAudio(currentExpectedDurationMs, exoPlayer.currentPosition, forceAlternate = false)
                    } else {
                        failAudioRecovery(recoveryFailure, allowAdvance = false)
                    }
                    return@post
                }
                if (!userPaused && currentInstanceId == requestToken &&
                    size == 1 && ::exoPlayer.isInitialized && exoPlayer.currentMediaItem != null &&
                    currentPlayUrl.isNotBlank()
                ) {
                    exoPlayer.seekTo(0L)
                    exoPlayer.playWhenReady = true
                    exoPlayer.play()
                    isTransitioningTrack = false
                    emitAudioEvent("replayed")
                } else {
                    isTransitioningTrack = false
                    releaseTransitionWakeLock()
                }
            }
        }
    }

    private fun fetchOfficialUrlOnly(
        item: NativeQueueItem,
        quality: String,
        cookie: String,
        rejectedUrl: String? = null
    ): String? {
        if (item.id.isBlank() || !item.id.all { it.isDigit() }) return null
        val params = mutableMapOf(
            "id" to item.id,
            "level" to quality,
            "expectedDurationMs" to if (item.isPodcast) "0" else item.dt.toString()
        )
        if (cookie.isNotBlank()) {
            params["cookie"] = cookie
        }
        return runCatching {
            val res = NaiwaApp.instance.ncmClient.dispatch("/song/url/v1", params)
            parseVerifiedOfficialUrl(res.body, item.dt, rejectedUrl)
        }.getOrNull()
    }

    private fun resolveOfficialUrlOnlyForPrefetch(
        item: NativeQueueItem,
        quality: String,
        cookie: String,
        accountKey: String,
        expectedEpoch: Long,
        cancelled: () -> Boolean
    ): String? {
        if (cancelled()) return null
        val itemSource = item.source.ifBlank { "netease" }
        if (item.isPodcast || item.url.isNotBlank()) return null
        if (!itemSource.equals("netease", ignoreCase = true) || !item.id.all { it.isDigit() }) return null
        if (resolvedUrlCache.get(item.id, quality, itemSource, accountKey) != null) return null
        val cacheKey = "song_${item.id}_${quality}"
        if (AudioCacheManager.isCached(this, cacheKey) || AudioCacheManager.hasPartialCache(this, cacheKey)) {
            return null
        }
        val ncmUrl = fetchOfficialUrlOnly(item, quality, cookie) ?: return null
        if (cancelled() ||
            nativeMusicQuality != quality ||
            accountCacheFingerprint(nativeUserCookie) != accountKey) return null
        val stored = resolvedUrlCache.putIfEpochMatches(
            expectedEpoch, item.id, quality, ncmUrl, itemSource, accountKey
        )
        return if (stored) ncmUrl else null
    }

    private fun resolveItemUrlNatively(
        item: NativeQueueItem,
        ignoreCaches: Boolean = false,
        expectedAdvanceSeq: Int? = null,
        cancelled: (() -> Boolean)? = null,
        rejectedUrl: String? = null
    ): String? = resolveItemUrlNativelyWithOutcome(
        item = item,
        ignoreCaches = ignoreCaches,
        expectedAdvanceSeq = expectedAdvanceSeq,
        cancelled = cancelled,
        rejectedUrl = rejectedUrl,
        speculativePrefetch = false
    ).url

    private fun resolveItemUrlNativelyWithOutcome(
        item: NativeQueueItem,
        ignoreCaches: Boolean = false,
        expectedAdvanceSeq: Int? = null,
        cancelled: (() -> Boolean)? = null,
        rejectedUrl: String? = null,
        speculativePrefetch: Boolean = false,
        currentActivePlayUrl: String? = null,
        localServerPort: Int = NaiwaApp.instance.localServerPort
    ): SpeculativePrefetchResolution {
        val cancelCheck: (() -> Boolean)? = cancelled ?: if (expectedAdvanceSeq != null) {
            { expectedAdvanceSeq != nativeAdvanceSeq || userPaused }
        } else null
        val snapshotQuality = nativeMusicQuality
        val snapshotCookie = nativeUserCookie
        val snapshotAccount = accountCacheFingerprint(snapshotCookie)
        val snapshotSources = nativeUnblockSources.toList()
        val snapshotEpoch = resolvedUrlCache.currentEpoch()
        val itemSource = item.source.ifBlank { "netease" }

        return resolveQueueItemUrlWithOutcome(
            item = item,
            localServerPort = localServerPort,
            speculativePrefetch = speculativePrefetch,
            currentActivePlayUrl = currentActivePlayUrl,
            ignoreCaches = ignoreCaches,
            isCancelled = cancelCheck,
            isCompleteCached = { candidate ->
                val completeCacheKey = "song_${candidate.id}_${snapshotQuality}"
                AudioCacheManager.isCached(this, completeCacheKey)
            },
            lookupRememberedUrl = { candidate ->
                resolvedUrlCache.get(candidate.id, snapshotQuality, itemSource, snapshotAccount)
            },
            resolveCatalogSource = resolveCatalog@{ candidate ->
                val engine = NaiwaApp.instance.unblockEngine
                val isSpeculative = speculativePrefetch && !ignoreCaches && rejectedUrl == null
                val handoffEpoch = if (isSpeculative) engine.currentPrefetchHandoffEpoch() else null
                val isExternalSource = itemSource.equals("external", ignoreCase = true)
                fun stillSameContext(): Boolean =
                    cancelCheck?.invoke() != true &&
                        nativeMusicQuality == snapshotQuality &&
                        accountCacheFingerprint(nativeUserCookie) == snapshotAccount &&
                        resolvedUrlCache.currentEpoch() == snapshotEpoch &&
                        (handoffEpoch == null || engine.currentPrefetchHandoffEpoch() == handoffEpoch) &&
                        (!speculativePrefetch || nativeUnblockSources == snapshotSources)

                if (!isExternalSource && candidate.id.isNotBlank() && candidate.id.all { it.isDigit() }) {
                    val ncmUrl = fetchOfficialUrlOnly(candidate, snapshotQuality, snapshotCookie, rejectedUrl)
                    if (!stillSameContext()) return@resolveCatalog SpeculativePrefetchResolution()
                    if (!ncmUrl.isNullOrBlank()) {
                        backgroundPrefetchFailureCache.invalidateSong(candidate.id)
                        resolvedUrlCache.putIfEpochMatches(
                            snapshotEpoch, candidate.id, snapshotQuality, ncmUrl, itemSource, snapshotAccount
                        )
                        return@resolveCatalog SpeculativePrefetchResolution(ncmUrl)
                    }
                    if (candidate.isPodcast) return@resolveCatalog SpeculativePrefetchResolution()
                }

                // 回退内置多平台解锁引擎（仅普通队列推测性预取启用短 TTL 确定失败止损）
                val outcome = resolveMultiSourceWithPrefetchStopLoss(
                    cache = backgroundPrefetchFailureCache,
                    speculativePrefetch = isSpeculative,
                    songId = candidate.id,
                    songName = candidate.name,
                    artists = candidate.artist,
                    itemSource = itemSource,
                    quality = snapshotQuality,
                    accountFingerprint = snapshotAccount,
                    configuredSources = snapshotSources,
                    expectedDurationMs = candidate.dt,
                    fallbackExistingHttpUrl = candidate.url,
                    isOnline = ::hasOnlineNetwork,
                    isSourceCooled = { src -> engine.healthTracker.isCoolingDown(src) },
                    stillSameContext = ::stillSameContext,
                    runUnblock = { enabledSources, onDiagnostics ->
                        runCatching {
                            engine.unblock(
                                candidate.id,
                                candidate.name,
                                candidate.artist,
                                enabledSources,
                                candidate.dt,
                                { !stillSameContext() },
                                forceRefresh = ignoreCaches,
                                rejectedUrl = rejectedUrl,
                                originalSource = itemSource,
                                speculativePrefetchHandoffEpoch = handoffEpoch,
                                onRequestDiagnostics = onDiagnostics
                            )?.url
                        }.getOrNull()
                    }
                )
                if (!stillSameContext()) return@resolveCatalog SpeculativePrefetchResolution()
                if (!outcome.url.isNullOrBlank() && outcome.url.startsWith("http") && outcome.url != candidate.url) {
                    resolvedUrlCache.putIfEpochMatches(
                        snapshotEpoch, candidate.id, snapshotQuality, outcome.url, itemSource, snapshotAccount
                    )
                }
                outcome
            }
        )
    }

    private fun playNativeQueueItem(
        index: Int,
        item: NativeQueueItem,
        url: String,
        reuseOptimisticState: Boolean = false
    ) {
        if (!reuseOptimisticState) {
            nativeInstanceSeq -= 1
            currentInstanceId = nativeInstanceSeq
            currentArtworkBitmap = null
            currentArtworkBytes = null
        }
        preparedStart = null
        activePendingLoadTicket = null
        val preservedArtworkBytes = if (reuseOptimisticState) currentArtworkBytes else null
        queueRevision += 1L
        nativeQueueIndex = index
        currentSongId = item.id
        currentSource = item.source.ifBlank { "netease" }
        playbackConfirmationTracker.reset()
        startupConfirmationGate.reset()
        currentTrackTemporaryDowngrade = false
        currentTrackManualSourceNoCache = false
        currentTrackEffectiveQuality = ""
        isNativeManagedTrack = true
        isTransitioningTrack = true
        userPaused = false
        hasNotifiedLoaded = false
        prebufferJob?.cancel()
        prebufferJob = null
        pendingPreparation = null
        prefetchGate.reset()
        prequeuedForInstanceId = 0
        prequeuedNextSongId = ""
        currentTitle = item.name.ifBlank { "未知歌曲" }
        currentArtist = item.artist
        currentAlbum = item.album
        currentCoverUrl = item.cover
        currentPlayUrl = url
        shortAudioRetryJob?.cancel()
        shortAudioRetryJob = null
        pausedRecoveryState = null
        interruptedRetryInstanceId = null
        resetShortAudioRetryIfTrackChanged(item.id, currentTitle, currentArtist, item.dt)

        val ticket = preparing.begin(currentInstanceId)
        exoPlayer.stop()
        exoPlayer.clearMediaItems()
        audioRecoveryGeneration++
        val snapshotAccount = accountCacheFingerprint(nativeUserCookie)
        serviceScope.launch {
            val resolvedCacheKey = prepareCacheKeyOffMainThread(
                item.id, url, discardPartialCache = true, allowRecentStream = true,
                source = item.source, accountKey = snapshotAccount
            )
            uiHandler.post {
                val start = preparing.finish(ticket, currentInstanceId, userPaused) ?: return@post
                val mediaItem = buildMediaItemWithMeta(
                    item,
                    url,
                    index,
                    nativeIsFm,
                    customCacheKey = resolvedCacheKey,
                    artworkBytes = preservedArtworkBytes ?: currentArtworkBytes
                )
                exoPlayer.setMediaItem(mediaItem, start.positionMs)
                syncExoPlayerRepeatMode()
                exoPlayer.playWhenReady = start.autoplay
                exoPlayer.prepare()
                snapshotPlayerState()
                updateNotification()
            }
        }

        syncFavoriteStateForTrack()
        snapshotPlayerState()
        if (!reuseOptimisticState) {
            FloatingLyricManager.activeInstance?.onNativeTrackChanged(currentSongId, currentTitle, currentArtist)
            FloatingLyricManager.activeInstance?.onNativePlayStateChanged(
                showPause = controlState().showsPause,
                advancing = isActuallyPlaying()
            )
        }
        ListeningStatsTracker.onTrackChanged(
            this,
            currentSongId,
            currentTitle,
            currentArtist,
            currentCoverUrl,
            true
        )
        ensureForegroundNotification()
        updateNotification()
        if (!reuseOptimisticState || (currentArtworkBitmap == null && currentCoverUrl.isNotBlank())) {
            fetchCoverArtworkAsync(currentCoverUrl, currentInstanceId)
        }

        val syncPayload = gson.toJson(
            mapOf(
                "type" to "native-track-changed",
                "instanceId" to currentInstanceId,
                "index" to index,
                "songId" to item.id,
                "url" to sanitizeSyncUrl(url),
                "title" to currentTitle,
                "artist" to currentArtist,
                "album" to currentAlbum,
                "cover" to currentCoverUrl,
                "duration" to (item.dt / 1000.0),
                "position" to 0.0,
                "playing" to true,
                "isFm" to nativeIsFm
            )
        )
        pendingTrackSyncJson = syncPayload
        eventEmitter?.invoke("audio-event", syncPayload)
    }

    private fun discardPreparedNext() {
        queueRevision += 1L
        prebufferJob?.cancel()
        prebufferJob = null
        pendingPreparation = null
        clearPrequeuedMediaItems()
    }

    private fun invalidateEnginePrefetchHandoff() {
        runCatching { NaiwaApp.instance.unblockEngine.invalidateSpeculativePrefetchHandoff() }
    }

    fun clearNativeUserCookie() {
        clearCachedUserCookieFromSyncedQueue()
        uiHandler.post {
            nativeUserCookie = ""
            queueRevision += 1L
            discardPreparedNext()
            resolvedUrlCache.clear()
            invalidateEnginePrefetchHandoff()
            playedStreams.clear()
            backgroundPrefetchFailureCache.clear()
            currentTrackTemporaryDowngrade = false
            currentTrackManualSourceNoCache = false
            currentTrackEffectiveQuality = ""
        }
    }

    fun syncQueue(payload: JsonObject) {
        uiHandler.post {
            runCatching {
                val prevQuality = nativeMusicQuality
                val prevMode = nativePlayMode
                val prevStopAfter = stopAfterCurrent
                val prevNextId = prequeuedNextSongId
                val previousSources = nativeUnblockSources
                val previousAccount = nativeUserCookie
                val previousFm = nativeIsFm
                val previousQueue = nativeQueue
                val previousIndex = nativeQueueIndex
                nativePlayMode = payload.get("playMode")?.asInt ?: nativePlayMode
                val explicitIncomingIndex = payload.get("currentIndex")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.let { el -> runCatching { el.asInt }.getOrNull() }
                nativeMusicQuality = payload.get("musicQuality")?.asString?.ifBlank { "higher" } ?: "higher"
                nativeIsFm = payload.get("isFm")?.asBoolean ?: false
                stopAfterCurrent = payload.get("stopAfterCurrent")?.asBoolean ?: false
                payload.get("cookie")?.takeIf { !it.isJsonNull }?.asString?.let { incomingCookie ->
                    if (incomingCookie != nativeUserCookie) {
                        nativeUserCookie = incomingCookie
                        resolvedUrlCache.clear()
                        invalidateEnginePrefetchHandoff()
                        backgroundPrefetchFailureCache.clear()
                    }
                }
                payload.getAsJsonArray("unblockSources")?.let { arr ->
                    val srcs = arr.mapNotNull { el -> el.takeIf { !it.isJsonNull }?.asString?.trim() }
                        .filter { it.isNotEmpty() }
                    if (srcs.isNotEmpty()) nativeUnblockSources = srcs
                }
                val parsedItems = payload.getAsJsonArray("items")?.let { arr ->
                    val parsed = ArrayList<NativeQueueItem>(arr.size())
                    arr.forEach { el ->
                        if (el.isJsonObject) {
                            val o = el.asJsonObject
                            parsed.add(
                                NativeQueueItem(
                                    id = o.get("id")?.takeIf { !it.isJsonNull }?.asString ?: "",
                                    name = o.get("name")?.takeIf { !it.isJsonNull }?.asString ?: "",
                                    artist = o.get("artist")?.takeIf { !it.isJsonNull }?.asString ?: "",
                                    album = o.get("album")?.takeIf { !it.isJsonNull }?.asString ?: "",
                                    cover = o.get("cover")?.takeIf { !it.isJsonNull }?.asString ?: "",
                                    url = o.get("url")?.takeIf { !it.isJsonNull }?.asString ?: "",
                                    source = o.get("source")?.takeIf { !it.isJsonNull }?.asString ?: "netease",
                                    dt = o.get("dt")?.takeIf { !it.isJsonNull }?.asLong ?: 0L,
                                    isPodcast = o.get("isPodcast")?.asBoolean == true,
                                    preferDownloaded = o.get("preferDownloaded")?.let {
                                        it.isJsonPrimitive && it.asJsonPrimitive.isBoolean && it.asBoolean
                                    } == true
                                )
                            )
                        }
                    }
                    parsed
                }

                val sourceChanged = previousAccount != nativeUserCookie || previousSources != nativeUnblockSources
                val settingsChanged = previousFm != nativeIsFm || prevQuality != nativeMusicQuality ||
                    prevMode != nativePlayMode || prevStopAfter != stopAfterCurrent
                if (prevQuality != nativeMusicQuality) {
                    backgroundPrefetchFailureCache.clear()
                    invalidateEnginePrefetchHandoff()
                }
                val hasActiveInFlightPreparation = prebufferJob?.isActive == true
                val inFlightNextId = if (hasActiveInFlightPreparation) pendingPreparation?.target.orEmpty() else ""
                val downloadChanged = NativeQueueItem.downloadChoiceChanged(
                    prevNextId.ifBlank { inFlightNextId }, previousQueue, parsedItems
                )
                val pendingNativeSync = pendingTrackSyncJson != null && isNativeManagedTrack && currentSongId.isNotBlank()
                reconcileSyncedQueue(
                    previousQueue = previousQueue,
                    previousIndex = previousIndex,
                    incomingItems = parsedItems,
                    itemId = { it.id },
                    explicitIncomingIndex = explicitIncomingIndex,
                    currentSongId = currentSongId,
                    pendingNativeSync = pendingNativeSync,
                    isFm = nativeIsFm,
                    sourceChanged = sourceChanged,
                    settingsChanged = settingsChanged || downloadChanged,
                    preparedId = prevNextId,
                    inFlightNextId = inFlightNextId,
                    paused = userPaused,
                    applyQueue = { updatedQueue, updatedIndex ->
                        nativeQueue = updatedQueue
                        nativeQueueIndex = updatedIndex
                    },
                    onRevisionBump = { queueRevision += 1L },
                    clearLinks = {
                        resolvedUrlCache.clear()
                        invalidateEnginePrefetchHandoff()
                        playedStreams.clear()
                        backgroundPrefetchFailureCache.clear()
                    },
                    discardNext = ::discardPreparedNext,
                    schedule = { force ->
                        scheduleGaplessNextTrack(forceRefresh = force)
                    },
                    hasActiveInFlightPreparation = hasActiveInFlightPreparation
                )
            }.onFailure {
                Log.w(TAG, "syncQueue parse error: ${it.message}")
            }
        }
    }

    /**
     * 当 App 从后台回到前台时调用：将后台期间原生自动切换的曲目和最新进度同步给 WebView
     */
    private fun syncStateToWebView() {
        if (!::exoPlayer.isInitialized) return
        snapshotPlayerState()
        pendingTrackSyncJson?.let { json ->
            pendingTrackSyncJson = null
            // 用当前真实的播放位置与播放状态刷新 payload
            runCatching {
                val obj = JsonParser.parseString(json).asJsonObject
                obj.addProperty("position", cachedPositionSec)
                if (cachedDurationSec > 0) obj.addProperty("duration", cachedDurationSec)
                obj.addProperty("playing", cachedIsPlaying)
                eventEmitter?.invoke("audio-event", gson.toJson(obj))
            }.onFailure {
                eventEmitter?.invoke("audio-event", json)
            }
        }
        emitAudioEvent("sync-state")
        syncStreamQuality()
        flushPendingFavoriteActionsToWebView()
    }

    // ==================== 播放控制接口 ====================

    internal fun loadAndPrepare(
        payload: JsonObject,
        loadTicket: PendingLoads.Ticket? = null,
        stillSelected: () -> Boolean
    ) {
        uiHandler.post {
            if (!stillSelected()) return@post
            runCatching {
                clearStartupHandoff()
                clearPendingSeek()
                cancelNativeAutoAdvance()
                pausedRecoveryState = null
                interruptedRetryInstanceId = null
                pendingTrackSyncJson = null
                isNativeManagedTrack = false
                nativeConsecutiveFails = 0

                val url = payload.get("url")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asString
                    ?.trim()
                    ?: ""
                if (url.isBlank()) {
                    emitAudioEvent("loaderror", "Empty URL")
                    return@post
                }

                sessionErrors.supersede(exoPlayer.playerError)
                currentInstanceId = payload.get("instanceId")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asInt
                    ?: (currentInstanceId + 1)
                val previousSongId = currentSongId
                currentSongId = payload.get("songId")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asString
                    ?: ""
                currentTitle = payload.get("title")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asString
                    ?.ifBlank { "未知歌曲" }
                    ?: "未知歌曲"
                currentArtist = payload.get("artist")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asString
                    ?: ""
                currentAlbum = payload.get("album")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asString
                    ?: ""
                currentCoverUrl = payload.get("cover")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asString
                    ?: ""
                currentArtworkBitmap = null
                currentArtworkBytes = null
                val replacingStream = replacesRemoteStream(previousSongId, currentPlayUrl, currentSongId, url)
                val payloadSource = payload.get("source")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asString
                    ?.ifBlank { "netease" }
                    ?: "netease"
                val payloadTemporaryDowngrade = payload.get("temporaryDowngrade")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asBoolean == true
                val payloadEffectiveQuality = payload.get("effectiveQuality")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asString
                    ?.trim()
                val payloadDiscardPartial = payload.get("discardPartialAudioCache")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asBoolean == true
                val payloadManualSourceNoCache = payload.get("manualSourceNoCache")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asBoolean == true
                val payloadConfirmStartup = payload.get("confirmStartup")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asBoolean == true
                val cachePlan = resolveNativeLoadCachePlan(
                    songId = currentSongId,
                    url = url,
                    requestedQuality = nativeMusicQuality,
                    temporaryDowngrade = payloadTemporaryDowngrade,
                    effectiveQuality = payloadEffectiveQuality,
                    discardPartialRequested = replacingStream || payloadDiscardPartial,
                    defaultCacheKey = defaultRemoteCacheKey(currentSongId, url),
                    manualSourceNoCache = payloadManualSourceNoCache,
                    instanceId = currentInstanceId
                )
                queueRevision += 1L
                currentSource = payloadSource
                playbackConfirmationTracker.reset()
                currentTrackTemporaryDowngrade = cachePlan.temporaryDowngrade
                currentTrackManualSourceNoCache = cachePlan.manualSourceNoCache
                currentTrackEffectiveQuality = if (cachePlan.temporaryDowngrade) cachePlan.effectiveQuality else ""
                currentPlayUrl = url
                if (currentSongId.isNotBlank()) {
                    backgroundPrefetchFailureCache.invalidateSong(currentSongId)
                    if (cachePlan.writeResolvedUrlCache) {
                        resolvedUrlCache.put(
                            currentSongId, nativeMusicQuality, url,
                            source = currentSource,
                            accountKey = accountCacheFingerprint(nativeUserCookie)
                        )
                    }
                }
                val payloadFav = payload.get("isFavorite")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asBoolean
                syncFavoriteStateForTrack(payloadFav)
                FloatingLyricManager.activeInstance?.onNativeTrackChanged(currentSongId, currentTitle, currentArtist)
                ListeningStatsTracker.onTrackChanged(
                    this,
                    currentSongId,
                    currentTitle,
                    currentArtist,
                    currentCoverUrl,
                    false
                )
                prebufferJob?.cancel()
                prebufferJob = null
                pendingPreparation = null
                prefetchGate.reset()
                prequeuedForInstanceId = 0
                prequeuedNextSongId = ""
                val autoplay = payload.get("autoplay")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asBoolean
                    ?: false
                preparedStart = if (autoplay) {
                    PreparedStart(currentInstanceId, currentSongId, SystemClock.elapsedRealtime())
                } else null
                activePendingLoadTicket = if (autoplay) loadTicket else null
                userPaused = !autoplay
                isTransitioningTrack = autoplay
                if (autoplay) {
                    acquireTransitionWakeLock(30_000L)
                }
                if (currentSongId.isNotBlank() && nativeQueue.isNotEmpty()) {
                    val matchedIdx = nativeQueue.indexOfFirst { it.id == currentSongId }
                    if (matchedIdx != -1) {
                        nativeQueueIndex = matchedIdx
                    }
                }
                val volume = payload.get("volume")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asFloat
                    ?: desiredUserVolume
                val rate = payload.get("rate")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asFloat
                    ?: 1.0f
                val initialSeekSec = payload.get("seekTime")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asDouble
                    ?: 0.0
                val expectedDurSec = payload.get("durationSec")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asDouble
                    ?: 0.0
                payload.get("crossfadeMs")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asLong
                    ?.let { latestCrossfadeMs = it.coerceIn(0L, 3000L) }
                payload.get("volumeNormalization")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asBoolean
                    ?.let { latestVolumeNormalization = it }
                crossfadeDurationMs = latestCrossfadeMs
                volumeNormalizationEnabled = latestVolumeNormalization
                desiredUserVolume = volume.coerceIn(0f, 1f)
                applyLoudnessNormalization()

                hasNotifiedLoaded = false
                cancelVolumeFade()
                resetShortAudioRetryIfTrackChanged(
                    currentSongId,
                    currentTitle,
                    currentArtist,
                    Math.round(expectedDurSec * 1000.0)
                )

                val sourceStr = payload.get("source")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asString
                    ?: "netease"
                val isPodcastFlag = payload.get("isPodcast")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asBoolean == true
                // A frontend retry can arrive before native recovery evicts the old response.
                // Keep complete tracks, except when the active item itself is a short notice.
                val rejectedKey = if (!cachePlan.temporaryDowngrade && !cachePlan.manualSourceNoCache && replacingStream && !isPodcastFlag &&
                    shouldTriggerShortAudioRecovery(exoPlayer.duration, currentExpectedDurationMs, 0, true)
                ) exoPlayer.currentMediaItem?.localConfiguration?.customCacheKey else null
                val precacheUrlMismatch = !cachePlan.temporaryDowngrade &&
                    !cachePlan.manualSourceNoCache &&
                    AudioCacheManager.precachedPrefixes.hasMismatchedPrefix(cachePlan.customCacheKey, url)
                val discardPartial = !cachePlan.temporaryDowngrade &&
                    !cachePlan.manualSourceNoCache &&
                    (cachePlan.discardPartialHighQualityCache || precacheUrlMismatch)
                val currentItem = NativeQueueItem(
                    id = currentSongId,
                    name = currentTitle,
                    artist = currentArtist,
                    album = currentAlbum,
                    cover = currentCoverUrl,
                    url = url,
                    source = sourceStr,
                    dt = (expectedDurSec * 1000.0).toLong(),
                    isPodcast = isPodcastFlag
                )
                val initialMs = (initialSeekSec * 1000.0).toLong().coerceAtLeast(0L)
                startupConfirmationGate.arm(
                    instanceId = currentInstanceId,
                    songId = currentSongId,
                    playUrl = url,
                    enabled = StartupConfirmationGate.shouldEnable(
                        requested = payloadConfirmStartup,
                        autoplay = autoplay,
                        initialPositionMs = initialMs,
                        isPodcast = isPodcastFlag,
                        manualSourceNoCache = cachePlan.manualSourceNoCache,
                        instanceId = currentInstanceId,
                        songId = currentSongId,
                        isRemoteHttpUrl = isRemoteCacheableHttpUrl(url)
                    )
                )
                val ticket = preparing.begin(currentInstanceId, initialMs)
                snapshotPlayerState()
                exoPlayer.stop()
                val applyPreparedMediaItem = apply@{ mediaItem: MediaItem, positionMs: Long ->
                    if (!stillSelected() || currentInstanceId != ticket.instanceId) return@apply
                    exoPlayer.setMediaItem(mediaItem, positionMs)
                    syncExoPlayerRepeatMode()
                    val shouldPlay = !userPaused
                    if (shouldPlay && crossfadeDurationMs > 0L) {
                        pendingFadeInOnReady = true
                        exoPlayer.volume = 0.02f
                    } else {
                        pendingFadeInOnReady = false
                        exoPlayer.volume = effectiveTargetVolume()
                    }
                    exoPlayer.playbackParameters = PlaybackParameters(rate.coerceIn(0.25f, 4f))
                    exoPlayer.playWhenReady = shouldPlay
                    exoPlayer.prepare()
                    snapshotPlayerState()
                    updateNotification()
                }
                if (!discardPartial) {
                    val start = preparing.finish(ticket, currentInstanceId, userPaused) ?: return@post
                    applyPreparedMediaItem(
                        buildMediaItemWithMeta(
                            currentItem, url, nativeQueueIndex, nativeIsFm,
                            customCacheKey = cachePlan.customCacheKey
                        ),
                        start.positionMs
                    )
                } else {
                    exoPlayer.clearMediaItems()
                    audioRecoveryGeneration++
                    val snapshotAccount = accountCacheFingerprint(nativeUserCookie)
                    serviceScope.launch {
                        val resolvedCacheKey = prepareCacheKeyOffMainThread(
                            currentItem.id, url, discardPartialCache = true, rejectedCacheKey = rejectedKey,
                            source = currentItem.source, accountKey = snapshotAccount
                        )
                        uiHandler.post {
                            val start = preparing.finish(ticket, currentInstanceId, userPaused) ?: return@post
                            applyPreparedMediaItem(
                                buildMediaItemWithMeta(
                                    currentItem, url, nativeQueueIndex, nativeIsFm,
                                    customCacheKey = resolvedCacheKey
                                ), start.positionMs
                            )
                        }
                    }
                }

                snapshotPlayerState()
                ensureForegroundNotification()
                updateNotification()
                fetchCoverArtworkAsync(currentCoverUrl, currentInstanceId)
            }.onFailure { err ->
                Log.e(TAG, "loadAndPrepare failed: ${err.message}", err)
                if (activePendingLoadTicket === loadTicket) {
                    activePendingLoadTicket = null
                }
                startupConfirmationGate.reset()
                isTransitioningTrack = false
                releaseTransitionWakeLock()
                emitAudioEvent("loaderror", err.message ?: "Invalid track payload")
            }
        }
    }

    private fun resumePendingRecovery(): Boolean {
        if (preparing.position(currentInstanceId) != null) {
            isTransitioningTrack = true
            emitAudioEvent("buffering")
            ensureForegroundNotification()
            updateNotification()
            return true
        }
        val pending = pausedRecoveryState?.forInstance(currentInstanceId) ?: return false
        if (shortAudioRetryJob?.isActive == true) return true
        isTransitioningTrack = true
        recoverRemoteAudio(pending.expectedDurationMs, pending.resumePosMs, pending.forceAlternate,
            rejectPrevious = pending.rejectPrevious)
        return true
    }

    private fun seekDuringRecovery(positionMs: Long): Boolean {
        if (preparing.seek(currentInstanceId, positionMs)) {
            clearPendingSeek()
            seeks.begin(currentInstanceId, positionMs)
            emitAudioEvent("seek")
            pushWidgetState()
            FloatingLyricManager.activeInstance?.onNativePositionChanged()
            return true
        }
        val pending = pausedRecoveryState?.forInstance(currentInstanceId) ?: return false
        val updated = pending.seek(positionMs)
        pausedRecoveryState = updated
        clearPendingSeek()
        seeks.begin(currentInstanceId, updated.resumePosMs)
        emitAudioEvent("seek")
        pushWidgetState()
        FloatingLyricManager.activeInstance?.onNativePositionChanged()
        return true
    }

    fun play() {
        uiHandler.post {
            userPaused = false
            cancelVolumeFade()
            if (resumePendingRecovery()) return@post
            if (::exoPlayer.isInitialized) {
                if (currentPlayUrl.isBlank() && nativeQueue.isNotEmpty()) {
                    advanceNativeQueue(delta = 0, fromEnded = false)
                    return@post
                }
                if (exoPlayer.playbackState == Player.STATE_ENDED) {
                    exoPlayer.seekTo(0L)
                } else if (exoPlayer.playbackState == Player.STATE_IDLE &&
                    exoPlayer.mediaItemCount > 0 &&
                    currentPlayUrl.isNotBlank()
                ) {
                    exoPlayer.prepare()
                }
                val targetVol = effectiveTargetVolume()
                if (crossfadeDurationMs > 0L) {
                    exoPlayer.volume = 0.05f
                    exoPlayer.play()
                    animateVolumeTo(targetVol, minOf(crossfadeDurationMs, 360L), fromVolume = 0.05f)
                } else {
                    exoPlayer.volume = targetVol
                    exoPlayer.play()
                }
                scheduleGaplessNextTrack(forceRefresh = false)
                snapshotPlayerState()
                ensureForegroundNotification()
                updateNotification()
            }
        }
    }

    internal data class SwitchPause(val instanceId: Int, val songId: String, val targetId: String) {
        fun appliesTo(activeInstance: Int, activeSong: String, foreground: Boolean, paused: Boolean): Boolean =
            foreground && !paused && instanceId != 0 && instanceId == activeInstance &&
                songId.isNotBlank() && songId == activeSong && targetId.isNotBlank() && targetId != songId
    }

    fun pause() = pause(null)

    internal fun pause(trackSwitch: SwitchPause?) {
        val inline = BufferingRecovery.shouldExecutePauseInline(
            onMainThread = Looper.myLooper() === Looper.getMainLooper(),
            isTrackSwitchPause = trackSwitch != null
        ) { controlState().shouldInterceptMediaPlayPauseToggle }
        if (inline) {
            pauseOnMainThread(null)
        } else {
            uiHandler.post { pauseOnMainThread(trackSwitch) }
        }
    }

    private fun pauseOnMainThread(trackSwitch: SwitchPause?) {
        // Recheck after dispatch. A queued pause from A must not stop B, or a new instance of A.
        if (trackSwitch != null && (!::exoPlayer.isInitialized ||
                !trackSwitch.appliesTo(currentInstanceId, currentSongId, isAppInForeground, userPaused))) {
            return
        }
        pendingBluetoothResumeRunnable?.let { uiHandler.removeCallbacks(it) }
        pendingBluetoothResumeRunnable = null
        preparedStart = null
        activePendingLoadTicket = null
        userPaused = true
        isTransitioningTrack = false
        pendingFadeInOnReady = false
        if (pausedRecoveryState?.instanceId == currentInstanceId) {
            interruptedRetryInstanceId = null
        }
        cancelNativeAutoAdvance(keepPreparation = true)
        cancelVolumeFade()
        if (trackSwitch == null) releaseTransitionWakeLock()
        if (::exoPlayer.isInitialized) {
            val targetVol = effectiveTargetVolume()
            val pendingStartup = startupConfirmationGate.isPendingFor(
                currentInstanceId, currentSongId, currentPlayUrl
            )
            if (trackSwitch == null && !pendingStartup && crossfadeDurationMs > 0L && exoPlayer.isPlaying) {
                animateVolumeTo(0.02f, 220L) {
                    if (userPaused && ::exoPlayer.isInitialized) {
                        exoPlayer.pause()
                        exoPlayer.volume = effectiveTargetVolume()
                        snapshotPlayerState()
                        updateNotification()
                    }
                }
            } else {
                exoPlayer.pause()
                if (trackSwitch == null) {
                    releasePendingStartupOnUserPause()
                }
                exoPlayer.volume = targetVol
                snapshotPlayerState()
                updateNotification()
            }
        }
    }

    private fun stopPlaybackOnMainThread(supersededBy: String? = null): Boolean {
        if (supersededBy != null) {
            val pending = preparedStart
            // Never stop a later load or an already paused track.
            if (!shouldCancelPreparedStartOnFailedHandoff(
                    pending, supersededBy, currentInstanceId, currentSongId, userPaused, SystemClock.elapsedRealtime()
                )
            ) return false
            pendingTrackSyncJson = null
        }
        clearStartupHandoff()
        preparedStart = null
        activePendingLoadTicket = null
        pendingBluetoothResumeRunnable?.let { uiHandler.removeCallbacks(it) }
        pendingBluetoothResumeRunnable = null
        bluetoothResumeGuard.onPlaybackStopped()
        playbackConfirmationTracker.reset()
        startupConfirmationGate.reset()
        currentTrackTemporaryDowngrade = false
        currentTrackManualSourceNoCache = false
        currentTrackEffectiveQuality = ""
        clearPendingSeek()
        pausedRecoveryState = null
        interruptedRetryInstanceId = null
        userPaused = true
        isTransitioningTrack = false
        pendingFadeInOnReady = false
        cancelNativeAutoAdvance()
        cancelVolumeFade()
        uiHandler.removeCallbacks(progressTicker)
        releaseTransitionWakeLock()
        if (::exoPlayer.isInitialized) {
            exoPlayer.stop()
            exoPlayer.volume = effectiveTargetVolume()
            snapshotPlayerState()
        }
        updateNotification()
        return true
    }

    fun stopPlayback(supersededBy: String? = null) {
        val pending = preparedStart
        if (supersededBy != null && pending == null) return
        uiHandler.post {
            if (supersededBy != null && pending !== preparedStart) return@post
            stopPlaybackOnMainThread(supersededBy)
        }
    }

    private fun cancelPendingLoadOnMainThread(ticket: PendingLoads.Ticket): Boolean {
        if (!shouldCancelPendingLoad(
                activeTicket = activePendingLoadTicket,
                cancelTicket = ticket,
                activeInstance = currentInstanceId,
                activeSong = currentSongId,
                hasNotifiedLoaded = hasNotifiedLoaded,
                userPaused = userPaused,
                isNativeManagedTrack = isNativeManagedTrack
            )
        ) return false
        activePendingLoadTicket = null
        preparedStart = null
        preparing.cancel()
        audioRecoveryGeneration++
        shortAudioRetryJob?.cancel()
        shortAudioRetryJob = null
        pausedRecoveryState = null
        interruptedRetryInstanceId = null
        cancelBufferingTimeout()
        pendingBluetoothResumeRunnable?.let { uiHandler.removeCallbacks(it) }
        pendingBluetoothResumeRunnable = null
        bluetoothResumeGuard.onPlaybackStopped()
        playbackConfirmationTracker.reset()
        startupConfirmationGate.reset()
        currentTrackTemporaryDowngrade = false
        currentTrackManualSourceNoCache = false
        currentTrackEffectiveQuality = ""
        clearPendingSeek()
        pendingTrackSyncJson = null
        isTransitioningTrack = false
        pendingFadeInOnReady = false
        cancelNativeAutoAdvance()
        cancelVolumeFade()
        uiHandler.removeCallbacks(progressTicker)
        releaseTransitionWakeLock()
        if (::exoPlayer.isInitialized) {
            exoPlayer.stop()
            exoPlayer.clearMediaItems()
            exoPlayer.playWhenReady = false
            exoPlayer.volume = effectiveTargetVolume()
            snapshotPlayerState()
        }
        userPaused = true
        progress = BufferingRecovery.Progress(currentInstanceId, currentSongId)
        updateNotification()
        return true
    }

    internal fun cancelPendingLoad(ticket: PendingLoads.Ticket) {
        uiHandler.post {
            finishStartupHandoff(ticket)
            cancelPendingLoadOnMainThread(ticket)
        }
    }

    internal fun onPlaybackRouteChanged() {
        resolvedUrlCache.clear()
        backgroundPrefetchFailureCache.clear()
        httpClient.connectionPool.evictAll()
    }

    fun onPlaybackCacheCleared() {
        resolvedUrlCache.clear()
        invalidateEnginePrefetchHandoff()
        backgroundPrefetchFailureCache.clear()
        uiHandler.post {
            playbackConfirmationTracker.reset()
        }
    }

    private fun clearPendingSeek() {
        seekConfirmRunnable?.let { uiHandler.removeCallbacks(it) }
        seekConfirmRunnable = null
        seeks.clear()
    }

    private fun beginSeek(targetMs: Long) {
        clearPendingSeek()
        val request = seeks.begin(currentInstanceId, targetMs)
        // A fully buffered seek can stay READY without any playback state callback.
        val confirm = Runnable { confirmSeekIfReady(request) }
        seekConfirmRunnable = confirm
        uiHandler.postDelayed(confirm, 180L)
    }

    private fun confirmSeekIfReady(expected: BufferingRecovery.Seeks.Request? = null) {
        val targetMs = seeks.confirm(currentInstanceId,
            exoPlayer.playbackState == Player.STATE_READY, expected) ?: return
        clearPendingSeek()
        emitAudioEvent("seek-ready", seekTarget = targetMs / 1000.0)
    }

    fun seekTo(seconds: Double) {
        if (!seconds.isFinite()) return
        val requestedInstance = currentInstanceId
        uiHandler.post {
            if (!::exoPlayer.isInitialized || requestedInstance != currentInstanceId) return@post
            val durMs = exoPlayer.duration
            val rawTargetMs = (seconds * 1000.0).toLong().coerceAtLeast(0L)
            val targetMs = if (durMs > 0 && durMs != C.TIME_UNSET) {
                rawTargetMs.coerceAtMost(maxOf(0L, durMs - 250L))
            } else {
                rawTargetMs
            }

            if (seekDuringRecovery(rawTargetMs)) return@post
            if (exoPlayer.playbackState == Player.STATE_IDLE && exoPlayer.currentMediaItem != null) {
                exoPlayer.prepare()
            }

            val wasEnded = exoPlayer.playbackState == Player.STATE_ENDED
            beginSeek(targetMs)
            exoPlayer.seekTo(targetMs)
            if (wasEnded) {
                exoPlayer.playWhenReady = true
            }

            snapshotPlayerState()
            emitAudioEvent("seek")

        }
    }

    fun setVolume(volume: Float) {
        uiHandler.post {
            desiredUserVolume = volume.coerceIn(0f, 1f)
            cancelVolumeFade()
            if (::exoPlayer.isInitialized) {
                exoPlayer.volume = effectiveTargetVolume()
            }
        }
    }

    fun setAudioEnhancement(crossfadeMs: Long, volumeNormalization: Boolean) {
        val clampedFade = crossfadeMs.coerceIn(0L, 3000L)
        latestCrossfadeMs = clampedFade
        latestVolumeNormalization = volumeNormalization
        uiHandler.post {
            crossfadeDurationMs = clampedFade
            volumeNormalizationEnabled = volumeNormalization
            applyLoudnessNormalization()
            if (::exoPlayer.isInitialized && volumeFadeJob?.isActive != true) {
                exoPlayer.volume = effectiveTargetVolume()
            }
        }
    }

    private fun effectiveTargetVolume(): Float {
        // 开启响度平滑时留出约 1.3dB 软余量，配合温和 LoudnessEnhancer 防止不同音源忽大忽小或削波破音
        val normFactor = if (volumeNormalizationEnabled) 0.86f else 1.0f
        return (desiredUserVolume * normFactor).coerceIn(0f, 1f)
    }

    private fun cancelVolumeFade() {
        volumeFadeJob?.cancel()
        volumeFadeJob = null
    }

    private fun animateVolumeTo(
        target: Float,
        durationMs: Long,
        fromVolume: Float? = null,
        onComplete: (() -> Unit)? = null
    ) {
        cancelVolumeFade()
        if (!::exoPlayer.isInitialized) {
            onComplete?.invoke()
            return
        }
        val clampedTarget = target.coerceIn(0f, 1f)
        if (durationMs <= 20L) {
            exoPlayer.volume = clampedTarget
            onComplete?.invoke()
            return
        }
        val startVol = (fromVolume ?: exoPlayer.volume).coerceIn(0f, 1f)
        val steps = (durationMs / 25L).coerceIn(4L, 120L).toInt()
        val stepDelayMs = (durationMs / steps).coerceAtLeast(16L)
        volumeFadeJob = serviceScope.launch(Dispatchers.Main) {
            try {
                for (i in 1..steps) {
                    delay(stepDelayMs)
                    if (!::exoPlayer.isInitialized) return@launch
                    val t = i.toFloat() / steps.toFloat()
                    // 平滑缓动曲线 (smoothstep)，听感更自然无突兀阶梯
                    val eased = t * t * (3f - 2f * t)
                    exoPlayer.volume = (startVol + (clampedTarget - startVol) * eased).coerceIn(0f, 1f)
                }
                if (::exoPlayer.isInitialized) {
                    exoPlayer.volume = clampedTarget
                }
                onComplete?.invoke()
            } catch (_: kotlinx.coroutines.CancellationException) {
                // 被新切歌/新播放意图打断时安静退出
            }
        }
    }

    fun setPlaybackRate(rate: Float) {
        uiHandler.post {
            if (::exoPlayer.isInitialized) {
                exoPlayer.playbackParameters = PlaybackParameters(rate.coerceIn(0.25f, 4f))
            }
        }
    }

    fun getStateJson(): String {
        val state = currentProgress()
        return gson.toJson(
            mapOf(
                "instanceId" to state.instanceId,
                "position" to state.position,
                "duration" to state.duration,
                "playing" to state.reportedPlaying
            )
        )
    }

    /**
     * 供前端冷启动/从通知栏重建 Activity 时查询当前原生服务是否已有活跃曲目，
     * 避免前端初始化逻辑误覆盖/暂停或跳转正在后台播放的歌曲。
     */
    fun getActiveTrackJson(): String {
        val state = currentProgress()
        val hasTrack = state.songId.isNotBlank() && (currentPlayUrl.isNotBlank() || isTransitioningTrack) && state.instanceId != 0
        if (!hasTrack) {
            return """{"hasActiveTrack":false}"""
        }
        return gson.toJson(
            mapOf(
                "hasActiveTrack" to true,
                "streamQuality" to streamQuality?.takeIf {
                    it["instanceId"] == state.instanceId && it["songId"] == state.songId
                },
                "instanceId" to state.instanceId,
                "index" to nativeQueueIndex,
                "songId" to state.songId,
                "url" to sanitizeSyncUrl(currentPlayUrl),
                "title" to currentTitle,
                "artist" to currentArtist,
                "album" to currentAlbum,
                "cover" to currentCoverUrl,
                "position" to state.position,
                "duration" to state.duration,
                "playing" to (state.playing || isTransitioningTrack),
                "isFm" to nativeIsFm
            )
        )
    }

    // ==================== 硬件均衡器 (Equalizer) ====================

    fun setEqEnabled(enabled: Boolean) {
        latestEqEnabled = enabled
        uiHandler.post {
            eqEnabled = enabled
            if (::exoPlayer.isInitialized && equalizer == null && exoPlayer.audioSessionId != C.AUDIO_SESSION_ID_UNSET) {
                initHardwareEqualizer(exoPlayer.audioSessionId)
            }
            runCatching {
                equalizer?.enabled = enabled
                if (enabled) applyAllEqBands()
            }
        }
    }

    fun setEqBandGain(freqHz: Int, gainDb: Float) {
        val clamped = gainDb.coerceIn(-12f, 12f)
        latestEqGainsDb[freqHz] = clamped
        uiHandler.post {
            eqGainsDb[freqHz] = clamped
            if (eqEnabled) applyAllEqBands()
        }
    }

    fun resetEq() {
        latestEqGainsDb.clear()
        uiHandler.post {
            eqGainsDb.clear()
            runCatching {
                val eq = equalizer ?: return@post
                for (band in 0 until eq.numberOfBands) {
                    eq.setBandLevel(band.toShort(), 0)
                }
            }
        }
    }

    private fun initHardwareEqualizer(audioSessionId: Int) {
        if (audioSessionId == C.AUDIO_SESSION_ID_UNSET || audioSessionId == 0) return
        // 启动前由 JS 预写入的 EQ 状态同步进来，防止首次播放丢设置
        eqEnabled = latestEqEnabled
        if (latestEqGainsDb.isNotEmpty()) {
            eqGainsDb.clear()
            eqGainsDb.putAll(latestEqGainsDb)
        }
        releaseEqualizer()
        runCatching {
            val eq = Equalizer(0, audioSessionId)
            eq.enabled = eqEnabled
            equalizer = eq
            if (eqEnabled) applyAllEqBands()
        }.onFailure {
            Log.w(TAG, "Hardware Equalizer init failed: ${it.message}")
        }
    }

    private fun applyAllEqBands() {
        val eq = equalizer ?: return
        runCatching {
            val minLevel = eq.bandLevelRange[0].toInt()
            val maxLevel = eq.bandLevelRange[1].toInt()
            for (band in 0 until eq.numberOfBands) {
                val centerHz = eq.getCenterFreq(band.toShort()) / 1000 // milliHz -> Hz
                val closest = eqGainsDb.entries.minByOrNull { abs(it.key - centerHz) }
                val gainDb = closest?.value ?: 0f
                val targetMilliBel = (gainDb * 100f).toInt().coerceIn(minLevel, maxLevel)
                eq.setBandLevel(band.toShort(), targetMilliBel.toShort())
            }
        }
    }

    private fun releaseEqualizer() {
        runCatching { equalizer?.release() }
        equalizer = null
    }

    private fun initLoudnessEnhancer(audioSessionId: Int) {
        if (audioSessionId == C.AUDIO_SESSION_ID_UNSET || audioSessionId == 0) return
        volumeNormalizationEnabled = latestVolumeNormalization
        releaseLoudnessEnhancer()
        runCatching {
            val enhancer = LoudnessEnhancer(audioSessionId)
            loudnessEnhancer = enhancer
            applyLoudnessNormalization()
        }.onFailure {
            Log.w(TAG, "LoudnessEnhancer init failed (using soft headroom fallback): ${it.message}")
        }
    }

    private fun applyLoudnessNormalization() {
        val enhancer = loudnessEnhancer ?: return
        runCatching {
            if (volumeNormalizationEnabled) {
                // 温和 +220mB（+2.2dB）自动补益配合 0.86 软增益上限，提升偏小音源同时避免破音
                enhancer.setTargetGain(220)
                enhancer.enabled = true
            } else {
                enhancer.setTargetGain(0)
                enhancer.enabled = false
            }
        }.onFailure {
            Log.w(TAG, "applyLoudnessNormalization failed: ${it.message}")
        }
    }

    private fun releaseLoudnessEnhancer() {
        runCatching { loudnessEnhancer?.release() }
        loudnessEnhancer = null
    }

    // ==================== URI 解析、封面加载与前台通知 ====================

    private fun resolvePlayableUri(rawUrl: String): Uri {
        if (rawUrl.startsWith("local:///")) {
            val rawPath = rawUrl.removePrefix("local:///")
            val decoded = runCatching { URLDecoder.decode(rawPath, "UTF-8") }.getOrDefault(rawPath)
            return if (decoded.startsWith("content://")) {
                Uri.parse(decoded)
            } else {
                val file = File(decoded)
                if (file.exists()) Uri.fromFile(file) else Uri.parse(decoded)
            }
        }
        return Uri.parse(rawUrl)
    }

    private fun fetchCoverArtworkAsync(coverUrl: String, instanceId: Int) {
        if (coverUrl.isBlank() || coverUrl.startsWith("/images/")) {
            currentArtworkBitmap = null
            currentArtworkBytes = null
            return
        }
        serviceScope.launch {
            val bmp = runCatching {
                val port = NaiwaApp.instance.localServerPort
                val localCoverPrefix = "http://127.0.0.1:${port}/local-cover"
                val isLocalCover = coverUrl.startsWith(localCoverPrefix) ||
                    isTrustedSelfHostedLoopbackCoverUrl(coverUrl, port)
                val reqUrl = appendCoverSizeParam(coverUrl, isLocalCover)
                val req = Request.Builder().url(reqUrl).get().build()
                val client = if (isLocalCover) localCoverClient else httpClient
                client.newCall(req).execute().use { resp ->
                    if (!resp.isSuccessful) return@use null
                    val bytes = resp.body?.bytes() ?: return@use null
                    BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
                }
            }.getOrNull()

            if (bmp != null && instanceId == currentInstanceId) {
                val artBytes = ByteArrayOutputStream().use { baos ->
                    bmp.compress(Bitmap.CompressFormat.JPEG, 85, baos)
                    baos.toByteArray()
                }
                uiHandler.post {
                    if (instanceId != currentInstanceId) return@post
                    currentArtworkBitmap = bmp
                    currentArtworkBytes = artBytes
                    if (::exoPlayer.isInitialized && exoPlayer.currentMediaItem != null) {
                        val currentItem = exoPlayer.currentMediaItem!!
                        val updatedMeta = currentItem.mediaMetadata.buildUpon()
                            .setTitle(currentTitle)
                            .setArtist(currentArtist)
                            .setAlbumTitle(currentAlbum)
                            .setArtworkData(artBytes, MediaMetadata.PICTURE_TYPE_FRONT_COVER)
                            .build()
                        exoPlayer.replaceMediaItem(
                            exoPlayer.currentMediaItemIndex,
                            currentItem.buildUpon().setMediaMetadata(updatedMeta).build()
                        )
                    }
                    updateNotification()
                }
            }
        }
    }

    private fun createNotificationChannel() {
        val nm = getSystemService(NotificationManager::class.java)
        val channel = NotificationChannel(
            CHANNEL_ID,
            "音乐播放控制",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "用于后台持续播放音乐和通知栏控制"
            setShowBadge(false)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }
        nm.createNotificationChannel(channel)
    }

    private val notificationContentPendingIntent: PendingIntent by lazy {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            action = Intent.ACTION_MAIN
            addCategory(Intent.CATEGORY_LAUNCHER)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
        PendingIntent.getActivity(
            this,
            10,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
    }

    private fun serviceActionPendingIntent(requestCode: Int, action: String): PendingIntent =
        PendingIntent.getService(
            this,
            requestCode,
            Intent(this, MusicPlaybackService::class.java).setAction(action),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

    private val notificationPrevPendingIntent: PendingIntent by lazy {
        serviceActionPendingIntent(11, ACTION_PREV)
    }
    private val notificationPlayPausePendingIntent: PendingIntent by lazy {
        serviceActionPendingIntent(12, ACTION_PLAY_PAUSE)
    }
    private val notificationNextPendingIntent: PendingIntent by lazy {
        serviceActionPendingIntent(13, ACTION_NEXT)
    }
    private val notificationFavPendingIntent: PendingIntent by lazy {
        serviceActionPendingIntent(14, ACTION_TOGGLE_FAVORITE)
    }
    private val notificationLyricPendingIntent: PendingIntent by lazy {
        serviceActionPendingIntent(15, ACTION_TOGGLE_LYRIC)
    }

    private fun buildNotification(): Notification {
        val isPlaying = controlState().showsPause
        val playPauseIcon = if (isPlaying) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play
        val playPauseLabel = if (isPlaying) "暂停" else "播放"

        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_music_note)
            .setContentTitle(currentTitle)
            .setContentText(currentArtist.ifBlank { "小庞奶娃音乐" })
            .setSubText(currentAlbum.takeIf { it.isNotBlank() })
            .setContentIntent(notificationContentPendingIntent)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(isPlaying || isTransitioningTrack)
            .setOnlyAlertOnce(true)
            .addAction(android.R.drawable.ic_media_previous, "上一首", notificationPrevPendingIntent)
            .addAction(playPauseIcon, playPauseLabel, notificationPlayPausePendingIntent)
            .addAction(android.R.drawable.ic_media_next, "下一首", notificationNextPendingIntent)
            .addAction(
                resolveFavoriteIconRes(currentIsFavorite),
                if (currentIsFavorite) "取消喜欢" else "喜欢",
                notificationFavPendingIntent
            )
            .addAction(
                resolveLyricIconRes(currentLyricEnabled),
                if (currentLyricEnabled) "关闭桌面歌词" else "开启桌面歌词",
                notificationLyricPendingIntent
            )

        currentArtworkBitmap?.let { builder.setLargeIcon(it) }

        if (::mediaSession.isInitialized) {
            builder.setStyle(
                MediaStyleNotificationHelper.MediaStyle(mediaSession)
                    .setShowActionsInCompactView(0, 1, 2)
            )
        }
        return builder.build()
    }

    private fun ensureForegroundNotification() {
        isForegroundStarted = ensureForegroundOnce(
            alreadyStarted = isForegroundStarted,
            build = ::buildNotification,
            start = { notification ->
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    startForeground(
                        NOTIFICATION_ID,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                    )
                } else {
                    startForeground(NOTIFICATION_ID, notification)
                }
            },
            onFailure = { e -> Log.e(TAG, "startForeground failed: ${e.message}") }
        )
    }

    private fun updateNotification() {
        val nm = getSystemService(NotificationManager::class.java)
        nm.notify(NOTIFICATION_ID, buildNotification())
        widgetTickCounter = 0
        pushWidgetState()
        FloatingLyricManager.activeInstance?.onNativePlayStateChanged(
            showPause = controlState().showsPause,
            advancing = isActuallyPlaying()
        )
    }

    private fun pushWidgetState(forcePaused: Boolean = false) {
        val state = controlState()
        val playing = if (forcePaused) false else state.showsPause
        val active = if (forcePaused) false else state.hasControllableTrack
        MusicAppWidgetProvider.updateAllWidgets(
            context = this,
            title = currentTitle,
            artist = currentArtist,
            isPlaying = playing,
            artwork = currentArtworkBitmap,
            positionMs = getCurrentPositionMs(),
            durationMs = getCurrentDurationMs(),
            hasActiveTrack = active
        )
    }

    // ==================== 事件回传至 WebView ====================

    private fun emitAudioEvent(
        type: String,
        errorMsg: String? = null,
        seekTarget: Double? = null,
        startupPaused: Boolean = false
    ) {
        snapshotPlayerState()
        val map = LinkedHashMap<String, Any>()
        map["type"] = type
        map["instanceId"] = currentInstanceId
        map["position"] = cachedPositionSec
        map["duration"] = cachedDurationSec
        map["playing"] = if (startupPaused) false else cachedIsPlaying
        if (startupPaused) map["startupPaused"] = true
        if (type == "loaderror" && awaitingStartupReplacement()) map["awaitingReplacement"] = true
        if (type == "sync-state") {
            val pendingStartup = startupConfirmationGate.isPendingFor(
                currentInstanceId, currentSongId, currentPlayUrl
            ) || awaitingStartupReplacement()
            if (pendingStartup) {
                map["playing"] = false
                map["buffering"] = !userPaused
            } else {
                map["buffering"] = !userPaused && !cachedIsPlaying &&
                    (pausedRecoveryState?.instanceId == currentInstanceId || preparing.position(currentInstanceId) != null ||
                        (exoPlayer.playWhenReady && exoPlayer.playbackState == Player.STATE_BUFFERING))
            }
        }
        if (errorMsg != null) map["error"] = errorMsg
        if (seekTarget != null) map["seekTarget"] = seekTarget

        eventEmitter?.invoke("audio-event", gson.toJson(map))
    }

    private fun emitMediaControl(command: String) {
        val json = gson.toJson(mapOf("type" to command))
        eventEmitter?.invoke("audio-event", json)
    }

    private fun isInCallOrCommunicationMode(): Boolean {
        return runCatching {
            val am = getSystemService(AudioManager::class.java) ?: return false
            val mode = am.mode
            mode == AudioManager.MODE_IN_CALL ||
                mode == AudioManager.MODE_IN_COMMUNICATION ||
                mode == AudioManager.MODE_RINGTONE ||
                (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && mode == AudioManager.MODE_CALL_SCREENING)
        }.getOrDefault(false)
    }

    private fun toDeviceSnapshots(devices: Array<out AudioDeviceInfo>?): List<BluetoothDeviceSnapshot> {
        if (devices == null) return emptyList()
        return devices.map { device ->
            BluetoothDeviceSnapshot(
                id = device.id,
                type = device.type,
                isSink = device.isSink
            )
        }
    }

    private fun registerBluetoothAudioDeviceCallback() {
        val audioManager = runCatching { getSystemService(AudioManager::class.java) }.getOrNull() ?: return
        val existing = runCatching { audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS) }.getOrNull()
        bluetoothResumeGuard.onRegistered(SystemClock.elapsedRealtime(), toDeviceSnapshots(existing))

        val cb = object : AudioDeviceCallback() {
            override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>) {
                val removedBt = bluetoothResumeGuard.onAudioDevicesRemoved(
                    devices = toDeviceSnapshots(removedDevices),
                    nowMs = SystemClock.elapsedRealtime(),
                    hasActiveTrack = hasActiveTrack()
                )
                if (removedBt) {
                    pendingBluetoothResumeRunnable?.let { uiHandler.removeCallbacks(it) }
                    pendingBluetoothResumeRunnable = null
                }
            }

            override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>) {
                val isPausedReady = ::exoPlayer.isInitialized &&
                    exoPlayer.mediaItemCount > 0 &&
                    (exoPlayer.playbackState == Player.STATE_READY ||
                        exoPlayer.playbackState == Player.STATE_BUFFERING) &&
                    !isEffectivelyPlaying()
                val shouldResume = bluetoothResumeGuard.onAudioDevicesAdded(
                    devices = toDeviceSnapshots(addedDevices),
                    nowMs = SystemClock.elapsedRealtime(),
                    featureEnabled = NaiwaApp.instance.prefs.autoResumeOnBluetoothConnect,
                    hasActiveTrack = hasActiveTrack(),
                    isPlaying = isEffectivelyPlaying(),
                    isPausedReadyState = isPausedReady,
                    isInCallOrCommunication = isInCallOrCommunicationMode()
                )
                if (!shouldResume) return

                pendingBluetoothResumeRunnable?.let { uiHandler.removeCallbacks(it) }
                val resumeTask = Runnable {
                    pendingBluetoothResumeRunnable = null
                    val stillEligible = NaiwaApp.instance.prefs.autoResumeOnBluetoothConnect &&
                        hasActiveTrack() &&
                        !isEffectivelyPlaying() &&
                        !bluetoothResumeGuard.pausedByAudioFocusLoss &&
                        !bluetoothResumeGuard.isAudioFocusSuppressed &&
                        !isInCallOrCommunicationMode() &&
                        ::exoPlayer.isInitialized &&
                        exoPlayer.playbackState == Player.STATE_READY
                    if (stillEligible) {
                        Log.i(TAG, "Bluetooth audio reconnected within window, auto-resuming playback")
                        play()
                    }
                }
                pendingBluetoothResumeRunnable = resumeTask
                uiHandler.postDelayed(resumeTask, 350L)
            }
        }

        runCatching {
            audioManager.registerAudioDeviceCallback(cb, uiHandler)
            audioDeviceCallback = cb
        }.onFailure {
            Log.w(TAG, "registerAudioDeviceCallback failed: ${it.message}")
        }
    }

    private fun unregisterBluetoothAudioDeviceCallback() {
        val cb = audioDeviceCallback ?: return
        audioDeviceCallback = null
        runCatching {
            getSystemService(AudioManager::class.java)?.unregisterAudioDeviceCallback(cb)
        }
    }
}
