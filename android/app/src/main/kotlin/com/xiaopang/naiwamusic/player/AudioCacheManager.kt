package com.xiaopang.naiwamusic.player

import android.content.Context
import android.database.sqlite.SQLiteException
import android.net.Uri
import android.util.Log
import androidx.annotation.OptIn
import androidx.media3.common.util.UnstableApi
import androidx.media3.database.StandaloneDatabaseProvider
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.FileDataSource
import androidx.media3.datasource.TransferListener
import androidx.media3.datasource.cache.Cache
import androidx.media3.datasource.cache.CacheDataSink
import androidx.media3.datasource.cache.CacheDataSource
import androidx.media3.datasource.cache.CacheWriter
import androidx.media3.datasource.cache.ContentMetadata
import androidx.media3.datasource.cache.LeastRecentlyUsedCacheEvictor
import androidx.media3.datasource.cache.SimpleCache
import com.xiaopang.naiwamusic.config.AppPrefs
import java.io.File
import java.io.IOException
import java.net.URI
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/**
 * 原生 ExoPlayer 边听边缓存管理器（支持配置 200 / 500 / 1024 / 2048 MB LRU 磁盘缓存，默认 500 MB）
 * - 仅对远端在线 HTTP(S) 音频流启用磁盘缓存，跳过本地文件与 127.0.0.1 回环流
 * - 开启 FLAG_IGNORE_CACHE_ON_ERROR，异常时自动透明回退网络播放，绝不中断听歌
 */
@OptIn(UnstableApi::class)
object AudioCacheManager {
    private const val TAG = "AudioCacheManager"
    private const val CACHE_DIR_NAME = "media_audio_cache"
    const val BYTES_PER_MB: Long = 1024L * 1024L
    const val MIN_VALID_CACHED_BYTES: Long = 800L * 1024L
    const val NEXT_TRACK_PRECACHE_BYTES: Long = 768L * 1024L
    const val MIN_PRECACHE_READY_BYTES: Long = 128L * 1024L
    internal const val PRECACHE_PREFIX_TTL_MS: Long = 5L * 60L * 1000L
    internal const val TEMP_DOWNGRADE_NOCACHE_PREFIX = "__tmp_downgrade_nocache__:"
    internal const val MANUAL_SOURCE_NOCACHE_PREFIX = "__manual_source_nocache__:"

    internal class PrecachedPrefixRegistry(
        private val ttlMs: Long = PRECACHE_PREFIX_TTL_MS,
        private val maxEntries: Int = 16,
        private val clockMs: () -> Long = { System.currentTimeMillis() }
    ) {
        private data class Entry(
            val url: String,
            val cachedBytes: Long,
            val updatedAtMs: Long
        )

        private val lock = Any()
        private val entries = LinkedHashMap<String, Entry>()

        fun record(cacheKey: String, url: String, cachedBytes: Long) {
            val cleanKey = cacheKey.trim()
            val cleanUrl = url.trim()
            if (cleanKey.isEmpty() || cleanUrl.isEmpty() || cachedBytes < MIN_PRECACHE_READY_BYTES) return
            synchronized(lock) {
                val now = clockMs()
                pruneExpiredLocked(now)
                entries.remove(cleanKey)
                entries[cleanKey] = Entry(cleanUrl, cachedBytes, now)
                while (entries.size > maxEntries) {
                    val oldest = entries.keys.firstOrNull() ?: break
                    entries.remove(oldest)
                }
            }
        }

        fun isValidPrefix(cacheKey: String?, expectedUrl: String? = null): Boolean {
            val cleanKey = cacheKey?.trim().orEmpty()
            if (cleanKey.isEmpty()) return false
            synchronized(lock) {
                val now = clockMs()
                val entry = entries[cleanKey] ?: return false
                if (now - entry.updatedAtMs >= ttlMs) {
                    entries.remove(cleanKey)
                    return false
                }
                if (expectedUrl != null && entry.url != expectedUrl.trim()) {
                    return false
                }
                return entry.cachedBytes >= MIN_PRECACHE_READY_BYTES
            }
        }

        fun hasMismatchedPrefix(cacheKey: String?, incomingUrl: String): Boolean {
            val cleanKey = cacheKey?.trim().orEmpty()
            val cleanIncoming = incomingUrl.trim()
            // A synthetic cache read is not a replacement stream. A prewarm may
            // have finished downloading the entire file before its prefix TTL expired.
            if (cleanKey.isEmpty() || cleanIncoming.isEmpty() || isCacheOnlyUrl(cleanIncoming)) return false
            synchronized(lock) {
                val now = clockMs()
                val entry = entries[cleanKey] ?: return false
                if (now - entry.updatedAtMs >= ttlMs) {
                    entries.remove(cleanKey)
                    return false
                }
                return entry.url != cleanIncoming
            }
        }

        fun invalidate(cacheKey: String?) {
            val cleanKey = cacheKey?.trim().orEmpty()
            if (cleanKey.isEmpty()) return
            synchronized(lock) { entries.remove(cleanKey) }
        }

        fun clear() {
            synchronized(lock) { entries.clear() }
        }

        private fun pruneExpiredLocked(now: Long) {
            val iter = entries.entries.iterator()
            while (iter.hasNext()) {
                if (now - iter.next().value.updatedAtMs >= ttlMs) {
                    iter.remove()
                }
            }
        }
    }

    internal val precachedPrefixes = PrecachedPrefixRegistry()
    private val precacheSuccessCount = AtomicLong(0L)
    private val precacheBytesTotal = AtomicLong(0L)

    internal class ActivePrecacheHandle(
        private val onCancelNetwork: () -> Unit
    ) {
        val cancelled = AtomicBoolean(false)
        val writerRef = AtomicReference<CacheWriter?>(null)

        fun cancel() {
            if (cancelled.compareAndSet(false, true)) {
                runCatching { writerRef.get()?.cancel() }
                runCatching { onCancelNetwork() }
            }
        }
    }

    private val activePrecaches = ConcurrentHashMap<String, ActivePrecacheHandle>()

    fun cancelActivePrecache(cacheKey: String?) {
        val clean = cacheKey?.trim().orEmpty()
        if (clean.isEmpty()) return
        activePrecaches.remove(clean)?.cancel()
    }

    fun cancelAllActivePrecaches() {
        val keys = activePrecaches.keys.toList()
        for (k in keys) {
            activePrecaches.remove(k)?.cancel()
        }
    }

    fun getPrecacheSuccessCount(): Long = precacheSuccessCount.get()
    fun getPrecacheBytesTotal(): Long = precacheBytesTotal.get()

    internal fun isCacheOnlyUrl(url: String): Boolean =
        url.startsWith(MusicPlaybackService.LOCAL_CACHE_SYNTHETIC_URL_PREFIX, ignoreCase = true)

    internal fun isRemoteCacheableHttpUrlString(rawUrl: String?): Boolean {
        val trimmed = rawUrl?.trim().orEmpty()
        if (trimmed.isEmpty() || isCacheOnlyUrl(trimmed)) return false
        val parsed = runCatching { URI(trimmed) }.getOrNull() ?: return false
        val scheme = parsed.scheme?.lowercase() ?: ""
        val host = parsed.host?.lowercase() ?: ""
        return (scheme == "http" || scheme == "https") &&
            host.isNotEmpty() &&
            host != "127.0.0.1" &&
            host != "localhost"
    }

    internal fun shouldStartNextTrackPrecache(
        allowsExtraPreload: Boolean,
        cacheKey: String?,
        rawUrl: String?,
        alreadyComplete: Boolean,
        alreadyCachedPrefixBytes: Long,
        targetBytes: Long = NEXT_TRACK_PRECACHE_BYTES
    ): Boolean {
        if (!allowsExtraPreload) return false
        val cleanKey = cacheKey?.trim().orEmpty()
        if (cleanKey.isEmpty() || isNoCacheKey(cleanKey)) return false
        if (!isRemoteCacheableHttpUrlString(rawUrl)) return false
        if (alreadyComplete) return false
        if (targetBytes <= 0L || alreadyCachedPrefixBytes >= targetBytes) return false
        return true
    }

    internal fun buildTemporaryDowngradeNoCacheKey(songId: String, effectiveQuality: String): String =
        "${TEMP_DOWNGRADE_NOCACHE_PREFIX}${songId.trim()}_${effectiveQuality.trim().ifBlank { "standard" }}"

    internal fun buildManualSourceNoCacheKey(songId: String, instanceId: Int): String =
        "${MANUAL_SOURCE_NOCACHE_PREFIX}${songId.trim()}_${instanceId}"

    internal fun isTemporaryNoCacheKey(cacheKey: String?): Boolean =
        !cacheKey.isNullOrBlank() && cacheKey.startsWith(TEMP_DOWNGRADE_NOCACHE_PREFIX)

    internal fun isManualSourceNoCacheKey(cacheKey: String?): Boolean =
        !cacheKey.isNullOrBlank() && cacheKey.startsWith(MANUAL_SOURCE_NOCACHE_PREFIX)

    internal fun isNoCacheKey(cacheKey: String?): Boolean =
        isTemporaryNoCacheKey(cacheKey) || isManualSourceNoCacheKey(cacheKey)

    internal fun shouldBypassDiskCacheForSpec(uri: Uri?, cacheKey: String?): Boolean {
        if (isNoCacheKey(cacheKey)) return true
        val scheme = uri?.scheme?.lowercase() ?: ""
        val host = uri?.host?.lowercase() ?: ""
        val isRemoteHttp = (scheme == "http" || scheme == "https") &&
            host != "127.0.0.1" && host != "localhost"
        return !isRemoteHttp
    }

    data class CacheLimitUpdateResult(
        val maxMb: Int,
        val activeMaxMb: Int,
        val requiresRestart: Boolean
    )

    @Volatile
    private var simpleCache: SimpleCache? = null
    @Volatile
    private var activeCacheMaxMb: Int? = null
    private val lock = Any()

    fun normalizeMaxCacheMb(mb: Int): Int = AppPrefs.normalizeAudioCacheMaxMb(mb)

    fun maxBytesForMb(mb: Int): Long = normalizeMaxCacheMb(mb).toLong() * BYTES_PER_MB

    internal fun resolveUpdateRequiresRestart(
        cacheInitialized: Boolean,
        activeMaxMb: Int?,
        newMaxMb: Int
    ): Boolean {
        return cacheInitialized && activeMaxMb != null && activeMaxMb != newMaxMb
    }

    internal fun hasSufficientCachedBytes(
        totalCachedBytes: Long,
        minBytes: Long = MIN_VALID_CACHED_BYTES
    ): Boolean = totalCachedBytes >= minBytes

    internal fun hasCompleteCache(contentLength: Long, contiguousBytes: Long): Boolean =
        contentLength > 0L && contiguousBytes >= contentLength && hasSufficientCachedBytes(contiguousBytes)

    private fun hasCompleteCache(cache: Cache, cacheKey: String): Boolean {
        val contentLength = ContentMetadata.getContentLength(cache.getContentMetadata(cacheKey))
        if (contentLength <= 0L) return false
        return hasCompleteCache(contentLength, cache.getCachedLength(cacheKey, 0L, contentLength))
    }

    fun getMaxCacheMb(context: Context): Int {
        return AppPrefs(context.applicationContext).audioCacheMaxMb
    }

    /**
     * 更新音频缓存上限配置：
     * - SimpleCache 尚未创建时直接生效（requiresRestart = false）
     * - SimpleCache 已被 ExoPlayer / CacheDataSource 持有时，严禁销毁正在使用的实例以防文件锁崩溃，
     *   保存新上限并返回 requiresRestart = true（重启应用后生效）
     */
    fun setMaxCacheMb(context: Context, requestedMb: Int): CacheLimitUpdateResult {
        val normalizedMb = normalizeMaxCacheMb(requestedMb)
        return synchronized(lock) {
            AppPrefs(context.applicationContext).audioCacheMaxMb = normalizedMb
            val initialized = simpleCache != null
            val currentActiveMb = if (initialized) (activeCacheMaxMb ?: normalizedMb) else normalizedMb
            val requiresRestart = resolveUpdateRequiresRestart(initialized, activeCacheMaxMb, normalizedMb)
            Log.i(
                TAG,
                "Audio cache max updated: configured=${normalizedMb}MB, active=${currentActiveMb}MB, requiresRestart=$requiresRestart"
            )
            CacheLimitUpdateResult(
                maxMb = normalizedMb,
                activeMaxMb = currentActiveMb,
                requiresRestart = requiresRestart
            )
        }
    }

    fun getCache(context: Context): SimpleCache? {
        simpleCache?.let { return it }
        synchronized(lock) {
            simpleCache?.let { return it }
            val appCtx = context.applicationContext
            val dir = File(appCtx.cacheDir, CACHE_DIR_NAME)
            val maxMb = getMaxCacheMb(appCtx)
            val maxBytes = maxBytesForMb(maxMb)
            return initCacheWithSelfHeal(
                cacheDir = dir,
                initializer = { targetDir ->
                    val evictor = LeastRecentlyUsedCacheEvictor(maxBytes)
                    val dbProvider = StandaloneDatabaseProvider(appCtx)
                    SimpleCache(targetDir, evictor, dbProvider)
                },
                onReset = { _, err ->
                    if (containsSqliteError(err)) {
                        runCatching { appCtx.deleteDatabase("exoplayer_internal.db") }
                    }
                    runCatching {
                        Log.w(
                            TAG,
                            "SimpleCache corrupted (${err.javaClass.simpleName}), wiped cache dir and reinitialized: ${err.message}"
                        )
                    }
                }
            )?.also { initialized ->
                simpleCache = initialized
                activeCacheMaxMb = maxMb
                runCatching {
                    Log.i(TAG, "SimpleCache initialized at ${dir.absolutePath}, max=${maxMb}MB")
                }
            }
        }
    }

    internal fun containsSqliteError(throwable: Throwable): Boolean {
        var cur: Throwable? = throwable
        var depth = 0
        while (cur != null && depth < 10) {
            if (cur is SQLiteException) return true
            cur = cur.cause
            depth++
        }
        return false
    }

    internal fun isRecoverableCacheInitError(throwable: Throwable): Boolean {
        var cur: Throwable? = throwable
        var depth = 0
        while (cur != null && depth < 10) {
            if (cur is Cache.CacheException ||
                cur is IllegalStateException ||
                cur is IOException ||
                cur is SQLiteException
            ) {
                return true
            }
            cur = cur.cause
            depth++
        }
        return false
    }

    /**
     * 缓存初始化自愈逻辑（无 Android 上下文依赖，可在 JVM 单测直接覆盖）：
     * 首次初始化若因索引/文件/数据库损坏抛错，立即递归清理目录后重试初始化一次；
     * 再次失败则返回 null，交由上层透明回退网络直连流，绝不因缓存损坏导致冷启动循环闪退。
     */
    internal fun <T> initCacheWithSelfHeal(
        cacheDir: File,
        initializer: (File) -> T,
        onReset: (File, Throwable) -> Unit = { _, _ -> }
    ): T? {
        runCatching { if (!cacheDir.exists()) cacheDir.mkdirs() }
        val firstError = try {
            return initializer(cacheDir)
        } catch (t: Throwable) {
            t
        }

        if (!isRecoverableCacheInitError(firstError)) {
            runCatching {
                Log.w(TAG, "SimpleCache init failed (non-recoverable): ${firstError.message}")
            }
            return null
        }

        runCatching {
            if (cacheDir.exists()) {
                cacheDir.deleteRecursively()
            }
            cacheDir.mkdirs()
        }
        runCatching { onReset(cacheDir, firstError) }

        return try {
            initializer(cacheDir)
        } catch (retryError: Throwable) {
            runCatching {
                Log.w(
                    TAG,
                    "SimpleCache init failed after self-heal, fallback to direct streaming: ${retryError.message}"
                )
            }
            null
        }
    }

    // The key may disappear between the completeness check and ExoPlayer's open().
    // Never send an internal playback URL (or its cached redirect) to a network source.
    internal fun cacheOnlySource(
        url: String,
        key: String?,
        factory: DataSource.Factory?
    ): DataSource? {
        if (!isCacheOnlyUrl(url)) return null
        if (factory == null || key.isNullOrBlank() || isNoCacheKey(key)) {
            throw IOException("Cached track is no longer available")
        }
        return factory.createDataSource()
    }

    fun buildDataSourceFactory(
        context: Context,
        httpFactory: DataSource.Factory,
        loopbackFactory: DataSource.Factory? = null,
        isLoopbackStreamUri: (Uri?) -> Boolean = { false }
    ): DataSource.Factory {
        val appCtx = context.applicationContext
        val directFactory = DefaultDataSource.Factory(appCtx, httpFactory)
        val cache = getCache(appCtx)
        if (cache == null) {
            return DataSource.Factory {
                SmartCacheDataSource(
                    cachedSource = directFactory.createDataSource(),
                    directSource = directFactory.createDataSource(),
                    loopbackSource = loopbackFactory?.createDataSource(),
                    isLoopbackStreamUri = isLoopbackStreamUri
                )
            }
        }

        // No upstream factory: Media3 can only read files from this cache.
        val readOnlyFactory = CacheDataSource.Factory().setCache(cache)
        val cacheSinkFactory = CacheDataSink.Factory()
            .setCache(cache)
            .setFragmentSize(CacheDataSink.DEFAULT_FRAGMENT_SIZE)

        val cacheFactory = CacheDataSource.Factory()
            .setCache(cache)
            .setUpstreamDataSourceFactory(httpFactory)
            .setCacheReadDataSourceFactory(FileDataSource.Factory())
            .setCacheWriteDataSinkFactory(cacheSinkFactory)
            .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)

        return DataSource.Factory {
            SmartCacheDataSource(
                cachedSource = cacheFactory.createDataSource(),
                directSource = directFactory.createDataSource(),
                readOnlyFactory = readOnlyFactory,
                loopbackSource = loopbackFactory?.createDataSource(),
                isLoopbackStreamUri = isLoopbackStreamUri
            )
        }
    }

    fun isCached(context: Context, cacheKey: String): Boolean {
        if (cacheKey.isBlank()) return false
        val cache = getCache(context) ?: return false
        return runCatching {
            hasCompleteCache(cache, cacheKey)
        }.getOrDefault(false)
    }

    fun hasPartialCache(context: Context, cacheKey: String, expectedUrl: String? = null): Boolean {
        if (cacheKey.isBlank()) return false
        if (expectedUrl != null) {
            if (precachedPrefixes.isValidPrefix(cacheKey, expectedUrl)) return false
        } else if (precachedPrefixes.isValidPrefix(cacheKey)) {
            return false
        }
        val cache = getCache(context) ?: return false
        return runCatching {
            cache.getCachedSpans(cacheKey).isNotEmpty() && !hasCompleteCache(cache, cacheKey)
        }.getOrDefault(false)
    }

    /**
     * 使用 Media3 CacheWriter 在后台静默预缓存下一首音频流的前缀分片（默认 768 KB），
     * 直接写入既有 SimpleCache（LRU 统一管理），切歌时无缝命中磁盘缓存减少首播缓冲。
     * 调用方需先确认处于未计费 Wi-Fi 且允许额外预加载的环境。
     */
    fun precacheSegment(
        context: Context,
        httpFactory: DataSource.Factory,
        url: String,
        cacheKey: String,
        maxBytes: Long = NEXT_TRACK_PRECACHE_BYTES,
        isCancelled: () -> Boolean = { false },
        onCancelNetwork: () -> Unit = {}
    ): Long {
        if (isCancelled() || Thread.currentThread().isInterrupted) return 0L
        val safeMaxBytes = maxBytes.coerceIn(MIN_PRECACHE_READY_BYTES, 2L * BYTES_PER_MB)
        val cache = getCache(context) ?: return 0L
        val complete = runCatching { hasCompleteCache(cache, cacheKey) }.getOrDefault(false)
        val existingPrefix = runCatching { cache.getCachedLength(cacheKey, 0L, safeMaxBytes) }.getOrDefault(0L)
        if (!shouldStartNextTrackPrecache(
                allowsExtraPreload = true,
                cacheKey = cacheKey,
                rawUrl = url,
                alreadyComplete = complete,
                alreadyCachedPrefixBytes = existingPrefix,
                targetBytes = safeMaxBytes
            )
        ) {
            // 仅当已知该前缀归属同一 URL 时才续期登记，绝不为来源未知的旧分片背书
            if (!complete && existingPrefix >= MIN_PRECACHE_READY_BYTES &&
                precachedPrefixes.isValidPrefix(cacheKey, url)
            ) {
                precachedPrefixes.record(cacheKey, url, existingPrefix)
                return existingPrefix
            }
            return 0L
        }

        val handle = ActivePrecacheHandle(onCancelNetwork)
        activePrecaches.put(cacheKey, handle)?.cancel()

        val cacheSinkFactory = CacheDataSink.Factory()
            .setCache(cache)
            .setFragmentSize(CacheDataSink.DEFAULT_FRAGMENT_SIZE)

        val cacheDataSource = CacheDataSource.Factory()
            .setCache(cache)
            .setUpstreamDataSourceFactory(httpFactory)
            .setCacheReadDataSourceFactory(FileDataSource.Factory())
            .setCacheWriteDataSinkFactory(cacheSinkFactory)
            .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
            .createDataSource()

        val dataSpec = DataSpec.Builder()
            .setUri(Uri.parse(url))
            .setPosition(0L)
            .setLength(safeMaxBytes)
            .setKey(cacheKey)
            .build()

        val effectiveCancelled = { handle.cancelled.get() || isCancelled() || Thread.currentThread().isInterrupted }
        val writer = CacheWriter(
            cacheDataSource,
            dataSpec,
            ByteArray(64 * 1024)
        ) { _, _, _ ->
            if (effectiveCancelled()) {
                handle.cancel()
            }
        }
        handle.writerRef.set(writer)

        return try {
            if (effectiveCancelled()) return 0L
            writer.cache()
            if (effectiveCancelled()) return 0L
            // 仅信任 SimpleCache 真实落盘的连续前缀字节数，防止锁冲突回退网络时误登记
            val finalPrefix = runCatching { cache.getCachedLength(cacheKey, 0L, safeMaxBytes) }.getOrDefault(0L)
            if (finalPrefix >= MIN_PRECACHE_READY_BYTES) {
                precachedPrefixes.record(cacheKey, url, finalPrefix)
                precacheSuccessCount.incrementAndGet()
                val added = (finalPrefix - existingPrefix).coerceAtLeast(0L)
                if (added > 0L) precacheBytesTotal.addAndGet(added)
            }
            finalPrefix
        } catch (_: Throwable) {
            if (!effectiveCancelled()) {
                val partial = runCatching { cache.getCachedLength(cacheKey, 0L, safeMaxBytes) }.getOrDefault(0L)
                if (partial > existingPrefix && partial >= MIN_PRECACHE_READY_BYTES) {
                    precachedPrefixes.record(cacheKey, url, partial)
                }
            }
            0L
        } finally {
            activePrecaches.remove(cacheKey, handle)
        }
    }

    fun evictCacheKey(context: Context, cacheKey: String, canEvict: () -> Boolean = { true }): Boolean {
        if (cacheKey.isBlank()) return false
        cancelActivePrecache(cacheKey)
        val cache = getCache(context) ?: return false
        return synchronized(lock) {
            runCatching {
                if (!canEvict()) return@synchronized false
                precachedPrefixes.invalidate(cacheKey)
                cache.removeResource(cacheKey)
                runCatching { Log.i(TAG, "Evicted dirty/short audio cache key: $cacheKey") }
                true
            }.onFailure {
                runCatching { Log.w(TAG, "Evict audio cache key failed ($cacheKey): ${it.message}") }
            }.getOrDefault(false)
        }
    }

    // Temporary recovery streams cannot be opened by the regular offline player.
    internal fun offlineSongId(key: String): String? {
        if (!key.startsWith("song_") || key.endsWith(BufferingRecovery.CACHE_SUFFIX)) return null
        val rest = key.removePrefix("song_")
        val separator = rest.lastIndexOf('_')
        if (separator <= 0 || separator == rest.lastIndex) return null
        return rest.substring(0, separator).takeIf { it.isNotBlank() }
    }

    fun getCachedSongIds(context: Context): Set<String> {
        val cache = getCache(context) ?: return emptySet()
        return runCatching {
            val ids = LinkedHashSet<String>()
            val keys = cache.keys.toList()
            for (key in keys) {
                val songId = offlineSongId(key) ?: continue
                if (hasCompleteCache(cache, key)) ids.add(songId)
            }
            ids
        }.getOrDefault(emptySet())
    }

    fun getCacheSizeBytes(context: Context): Long {
        val active = simpleCache
        if (active != null) {
            return runCatching { active.cacheSpace.coerceAtLeast(0L) }.getOrDefault(0L)
        }
        val dir = File(context.applicationContext.cacheDir, CACHE_DIR_NAME)
        if (!dir.exists()) return 0L
        return runCatching {
            dir.walkTopDown().filter { it.isFile }.sumOf { it.length() }
        }.getOrDefault(0L)
    }

    fun clearCache(context: Context): Boolean {
        cancelAllActivePrecaches()
        return synchronized(lock) {
            precachedPrefixes.clear()
            runCatching {
                val active = simpleCache
                if (active != null) {
                    val keys = active.keys.toList()
                    for (k in keys) {
                        runCatching { active.removeResource(k) }
                    }
                } else {
                    val dir = File(context.applicationContext.cacheDir, CACHE_DIR_NAME)
                    if (dir.exists()) {
                        dir.deleteRecursively()
                    }
                }
                true
            }.onFailure {
                Log.w(TAG, "Clear audio cache failed: ${it.message}")
            }.getOrDefault(false)
        }
    }

    private class SmartCacheDataSource(
        private val cachedSource: DataSource,
        private val directSource: DataSource,
        private val readOnlyFactory: DataSource.Factory? = null,
        private val loopbackSource: DataSource? = null,
        private val isLoopbackStreamUri: (Uri?) -> Boolean = { false }
    ) : DataSource {
        private var activeSource: DataSource? = null
        private val listeners = mutableListOf<TransferListener>()

        override fun addTransferListener(transferListener: TransferListener) {
            listeners.add(transferListener)
            cachedSource.addTransferListener(transferListener)
            directSource.addTransferListener(transferListener)
            loopbackSource?.addTransferListener(transferListener)
        }

        override fun open(dataSpec: DataSpec): Long {
            val diskOnly = cacheOnlySource(dataSpec.uri.toString(), dataSpec.key, readOnlyFactory)
            val chosen = if (diskOnly != null) {
                listeners.forEach(diskOnly::addTransferListener)
                diskOnly
            } else if (loopbackSource != null && isLoopbackStreamUri(dataSpec.uri)) {
                loopbackSource
            } else if (shouldBypassDiskCacheForSpec(dataSpec.uri, dataSpec.key)) {
                directSource
            } else {
                cachedSource
            }
            activeSource = chosen
            return chosen.open(dataSpec)
        }

        override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
            return activeSource?.read(buffer, offset, length) ?: -1
        }

        override fun getUri(): Uri? = activeSource?.uri

        override fun getResponseHeaders(): Map<String, List<String>> {
            return activeSource?.responseHeaders ?: emptyMap()
        }

        override fun close() {
            activeSource?.close()
            activeSource = null
        }
    }
}
