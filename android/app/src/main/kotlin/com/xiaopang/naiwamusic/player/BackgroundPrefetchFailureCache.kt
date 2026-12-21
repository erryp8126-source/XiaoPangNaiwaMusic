package com.xiaopang.naiwamusic.player

import com.xiaopang.naiwamusic.server.MusicUnblockEngine
import com.xiaopang.naiwamusic.server.MusicUnblockEngine.Companion.RequestDiagnostics
import com.xiaopang.naiwamusic.server.MusicUnblockEngine.Companion.SourceHealthTracker
import com.xiaopang.naiwamusic.server.MusicUnblockEngine.Companion.SourceOutcomeCategory
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * 仅限 Android 后台推测性普通队列预取使用的短 TTL、有界 LRU、纯内存失败提示缓存。
 * - 不存储原始 Cookie、音频 URL、歌名或歌手等敏感/展示字段
 * - 仅记录单次独立请求诊断已确认的确定性曲目级失败（无结果/过滤/无效地址/短文件/提示音/内容硬拒）
 * - 严格按曲目身份、来源、音质、账号指纹、音源配置及秒级时长桶隔离
 * - 网络恢复、清缓存、账号/配置切换及曲目成功后立即失效并递增 epoch 阻断并发旧回写
 */
internal class BackgroundPrefetchFailureCache(
    private val ttlMs: Long = DEFAULT_TTL_MS,
    private val maxEntries: Int = DEFAULT_MAX_ENTRIES,
    private val clockMs: () -> Long = { System.currentTimeMillis() }
) {
    internal companion object {
        const val DEFAULT_TTL_MS = 180_000L // 3 分钟
        const val DEFAULT_MAX_ENTRIES = 64

        val DEFINITIVE_TRACK_FAILURE_CATEGORIES: Set<SourceOutcomeCategory> = setOf(
            SourceOutcomeCategory.SEARCH_EMPTY,
            SourceOutcomeCategory.CANDIDATES_FILTERED,
            SourceOutcomeCategory.URL_EMPTY_OR_INVALID,
            SourceOutcomeCategory.AUDIO_REJECTED_NOTICE,
            SourceOutcomeCategory.AUDIO_REJECTED_DURATION,
            SourceOutcomeCategory.AUDIO_REJECTED_CONTENT
        )

        private fun normalizePart(raw: String, fallback: String, lower: Boolean = false): String {
            val clean = raw.trim().ifBlank { fallback }.replace('|', '_')
            return if (lower) clean.lowercase() else clean
        }

        private fun canonicalSources(sources: List<String>): List<String> {
            val out = ArrayList<String>(sources.size)
            val seen = LinkedHashSet<String>()
            for (raw in sources) {
                val norm = SourceHealthTracker.normalizeSourceKey(raw)
                if (norm.isNotEmpty() && seen.add(norm)) {
                    out.add(norm)
                }
            }
            return out
        }

        fun buildKey(
            songId: String,
            source: String,
            quality: String,
            accountFingerprint: String,
            configuredSources: List<String>,
            expectedDurationMs: Long
        ): Key? {
            val cleanId = songId.trim().replace('|', '_')
            if (cleanId.isEmpty()) return null
            val sig = canonicalSources(configuredSources).joinToString(",")
            return Key(
                songId = cleanId,
                source = normalizePart(source, "netease", lower = true),
                quality = normalizePart(quality, "higher"),
                accountFingerprint = normalizePart(accountFingerprint, "guest"),
                sourcesSignature = sig,
                durationBucketSec = (expectedDurationMs / 1000L).coerceAtLeast(0L)
            )
        }
    }

    internal data class Key(
        val songId: String,
        val source: String,
        val quality: String,
        val accountFingerprint: String,
        val sourcesSignature: String,
        val durationBucketSec: Long
    )

    internal data class Plan(
        val remainingSources: List<String>,
        val suppressedSources: List<String>,
        val cooledRemainingSources: List<String>,
        val fullySuppressed: Boolean
    )

    data class Stats(
        val suppressedCount: Long,
        val partialFilteredCount: Long,
        val recordedCount: Long,
        val staleWriteBlockedCount: Long,
        val invalidationCount: Long,
        val activeTrackEntries: Int
    )

    @Volatile
    var observer: ((event: String, songId: String, suppressedCount: Int, remainingCount: Int) -> Unit)? = null

    private val lock = Any()
    private var epoch: Long = 0L
    private val lastObservedOnline = AtomicBoolean(true)
    private val suppressedCounter = AtomicLong(0L)
    private val partialFilteredCounter = AtomicLong(0L)
    private val recordedCounter = AtomicLong(0L)
    private val staleWriteBlockedCounter = AtomicLong(0L)
    private val invalidationCounter = AtomicLong(0L)

    private val entries = object : LinkedHashMap<Key, LinkedHashMap<String, Long>>(maxEntries, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<Key, LinkedHashMap<String, Long>>?): Boolean =
            size > maxEntries
    }

    fun currentEpoch(): Long = synchronized(lock) { epoch }

    fun getStats(): Stats = synchronized(lock) {
        Stats(
            suppressedCount = suppressedCounter.get(),
            partialFilteredCount = partialFilteredCounter.get(),
            recordedCount = recordedCounter.get(),
            staleWriteBlockedCount = staleWriteBlockedCounter.get(),
            invalidationCount = invalidationCounter.get(),
            activeTrackEntries = entries.size
        )
    }

    fun observeOnlineState(online: Boolean): Boolean {
        val wasOnline = lastObservedOnline.getAndSet(online)
        if (!wasOnline && online) {
            clear()
            return true
        }
        return false
    }

    fun clear() {
        synchronized(lock) {
            epoch += 1L
            entries.clear()
            invalidationCounter.incrementAndGet()
        }
        observer?.let { cb -> runCatching { cb.invoke("cleared", "", 0, 0) } }
    }

    fun invalidateSong(songId: String) {
        val cleanId = songId.trim().replace('|', '_')
        if (cleanId.isEmpty()) return
        var removed = false
        synchronized(lock) {
            epoch += 1L
            val it = entries.entries.iterator()
            while (it.hasNext()) {
                if (it.next().key.songId == cleanId) {
                    it.remove()
                    removed = true
                }
            }
            if (removed) {
                invalidationCounter.incrementAndGet()
            }
        }
        if (removed) {
            observer?.let { cb -> runCatching { cb.invoke("invalidated_song", cleanId, 0, 0) } }
        }
    }

    fun planSourcesForPrefetch(
        key: Key,
        configuredSources: List<String>,
        songId: String,
        keyword: String,
        isSourceCooled: (String) -> Boolean = { false }
    ): Plan {
        val applicable = canonicalSources(configuredSources)
            .filter { MusicUnblockEngine.isSourceApplicable(it, songId, keyword) }
        if (applicable.isEmpty()) {
            return Plan(emptyList(), emptyList(), emptyList(), fullySuppressed = false)
        }
        val now = clockMs()
        val suppressed = ArrayList<String>()
        val unSuppressed = ArrayList<String>()
        synchronized(lock) {
            val map = entries[key]
            if (map != null) {
                val it = map.entries.iterator()
                while (it.hasNext()) {
                    if (now >= it.next().value) it.remove()
                }
                if (map.isEmpty()) entries.remove(key)
            }
            for (src in applicable) {
                if (map != null && map.containsKey(src)) {
                    suppressed.add(src)
                } else {
                    unSuppressed.add(src)
                }
            }
        }
        val cooledRemaining = unSuppressed.filter(isSourceCooled)
        val runnableRemaining = unSuppressed.filterNot(isSourceCooled)
        if (suppressed.isNotEmpty() && runnableRemaining.isEmpty()) {
            suppressedCounter.incrementAndGet()
            observer?.let { cb ->
                runCatching { cb.invoke("suppressed", key.songId, suppressed.size, 0) }
            }
            return Plan(emptyList(), suppressed, cooledRemaining, fullySuppressed = true)
        }
        if (suppressed.isNotEmpty()) {
            partialFilteredCounter.incrementAndGet()
            observer?.let { cb ->
                runCatching { cb.invoke("partial_filtered", key.songId, suppressed.size, runnableRemaining.size) }
            }
            return Plan(runnableRemaining, suppressed, cooledRemaining, fullySuppressed = false)
        }
        return Plan(applicable, emptyList(), cooledRemaining, fullySuppressed = false)
    }

    fun recordDefinitiveFailuresIfEpochMatches(
        expectedEpoch: Long,
        key: Key,
        attemptedSources: List<String>,
        diagnostics: RequestDiagnostics?,
        cancelled: Boolean,
        online: Boolean
    ): Boolean {
        if (cancelled || !online || diagnostics == null || diagnostics.winnerSource != null ||
            diagnostics.outcomes.isEmpty() || key.songId.isBlank()
        ) {
            return false
        }
        if (diagnostics.outcomes.values.any { it.category == SourceOutcomeCategory.CANCELLED }) {
            return false
        }
        val definitive = canonicalSources(attemptedSources).filter { src ->
            diagnostics.outcomes[src]?.category in DEFINITIVE_TRACK_FAILURE_CATEGORIES
        }
        if (definitive.isEmpty()) return false
        val expiresAt = clockMs() + ttlMs
        synchronized(lock) {
            if (epoch != expectedEpoch) {
                staleWriteBlockedCounter.incrementAndGet()
                return false
            }
            val now = clockMs()
            val map = entries.getOrPut(key) { LinkedHashMap() }
            val it = map.entries.iterator()
            while (it.hasNext()) {
                if (now >= it.next().value) it.remove()
            }
            for (src in definitive) {
                map[src] = expiresAt
            }
            recordedCounter.incrementAndGet()
        }
        observer?.let { cb ->
            runCatching { cb.invoke("recorded", key.songId, definitive.size, 0) }
        }
        return true
    }
}
