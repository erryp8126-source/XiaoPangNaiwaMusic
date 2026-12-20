package com.xiaopang.naiwamusic.server

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.abs

/**
 * 仅允许已支持的两条跨平台稳定曲目 ID 路径（酷我 / 咪咕），以密封类型隔离防止串平台混用。
 */
internal enum class TargetPlatform(val key: String) {
    KUWO("kuwo"),
    MIGU("migu");

    companion object {
        fun fromKey(raw: String?): TargetPlatform? = when (raw?.trim()?.lowercase(Locale.ROOT)) {
            "kuwo" -> KUWO
            "migu" -> MIGU
            else -> null
        }
    }
}

internal sealed class TargetTrackId {
    abstract val platform: TargetPlatform
}

internal data class KuwoTrackId(val rid: String) : TargetTrackId() {
    override val platform: TargetPlatform = TargetPlatform.KUWO

    companion object {
        private val RID_REGEX = Regex("""^[0-9]{1,24}$""")

        fun parse(raw: String?): KuwoTrackId? {
            val cleaned = raw?.trim()?.removePrefix("MUSIC_")?.trim().orEmpty()
            if (!RID_REGEX.matches(cleaned)) return null
            return KuwoTrackId(cleaned)
        }
    }
}

internal data class MiguTrackId(
    val copyrightId: String,
    val contentId: String
) : TargetTrackId() {
    override val platform: TargetPlatform = TargetPlatform.MIGU

    companion object {
        private val MIGU_ID_REGEX = Regex("""^[A-Za-z0-9_-]{1,64}$""")

        fun parse(copyrightId: String?, contentId: String?): MiguTrackId? {
            val cid = copyrightId?.trim().orEmpty()
            val cnt = contentId?.trim().orEmpty()
            if (!MIGU_ID_REGEX.matches(cid) || !MIGU_ID_REGEX.matches(cnt)) return null
            return MiguTrackId(copyrightId = cid, contentId = cnt)
        }
    }
}

internal enum class IdMappingHitType {
    ID_MAP_HIT,
    ID_MAP_FALLBACK,
    KEYWORD_SEARCH,
    LEARNED,
    EVICTED
}

internal data class IdMappingEvent(
    val platform: String,
    val hitType: IdMappingHitType
)

/**
 * 原曲最小不可逆身份指纹：只落盘 SHA-256 截断键，不持久化明文歌名、歌手、URL、Cookie 或账号信息。
 */
internal data class TrackIdentity(
    val storageKey: String,
    val originalSource: String,
    val expectedDurationMs: Long
) {
    companion object {
        private const val MAX_SONG_ID_LENGTH = 180
        private val SOURCE_REGEX = Regex("""^[a-z0-9_-]{1,24}$""")
        private val EXCLUDED_SOURCES = setOf("local", "podcast")
        private val ARTIST_KEY_SEPARATOR_REGEX = Regex("""[\s/,，、;；]+""")
        private val PLACEHOLDER_ARTISTS = setOf("未知歌手", "unknown artist")

        internal fun durationBucket(expectedDurationMs: Long): Long {
            if (expectedDurationMs <= 0L) return 0L
            return ((expectedDurationMs + 1_000L) / 2_000L).coerceAtLeast(1L)
        }

        internal fun normalizeArtistsForKey(artists: String): String {
            val norm = MusicUnblockEngine.normalizeTrackText(artists)
            if (norm.isEmpty() || norm in PLACEHOLDER_ARTISTS) return ""
            return norm.split(ARTIST_KEY_SEPARATOR_REGEX).filter { it.isNotEmpty() }.joinToString(" ")
        }

        fun normalizeOriginalSource(rawSource: String?, songId: String): String? {
            val cleanId = songId.trim()
            if (cleanId.isEmpty() || cleanId.length > MAX_SONG_ID_LENGTH) return null
            val explicit = rawSource?.trim()?.lowercase(Locale.ROOT).orEmpty()
            if (explicit in EXCLUDED_SOURCES) return null
            val decodedExt = MusicUnblockEngine.decodeExternalTrackId(cleanId)
            if (decodedExt != null) {
                val canonical = "ext_${decodedExt.first}"
                return if (explicit.isEmpty() || explicit == "external" ||
                    explicit == decodedExt.first || explicit == canonical
                ) {
                    canonical
                } else {
                    null
                }
            }
            if (explicit.isNotEmpty() && explicit != "external") {
                if (!SOURCE_REGEX.matches(explicit)) return null
                return explicit
            }
            if (explicit == "external") return "external"
            if (cleanId.all { it.isDigit() }) return "netease"
            return null
        }

        fun from(
            originalSource: String?,
            songId: String,
            songName: String,
            artists: String,
            expectedDurationMs: Long
        ): TrackIdentity? {
            val cleanId = songId.trim()
            if (cleanId.isEmpty() || cleanId.length > MAX_SONG_ID_LENGTH) return null
            val source = normalizeOriginalSource(originalSource, cleanId) ?: return null
            val normTitle = MusicUnblockEngine.normalizeTrackText(songName)
            if (normTitle.isEmpty()) return null
            val normArtists = normalizeArtistsForKey(artists)
            val safeDuration = expectedDurationMs.coerceAtLeast(0L)
            val bucket = durationBucket(safeDuration)
            val storageKey = sha256Hex("$source|$cleanId|$normTitle|$normArtists|$bucket").take(32)
            return TrackIdentity(
                storageKey = storageKey,
                originalSource = source,
                expectedDurationMs = safeDuration
            )
        }

        fun sha256Hex(raw: String): String {
            val digest = MessageDigest.getInstance("SHA-256").digest(raw.toByteArray(Charsets.UTF_8))
            val chars = CharArray(digest.size * 2)
            val hex = "0123456789abcdef"
            for (i in digest.indices) {
                val v = digest[i].toInt() and 0xFF
                chars[i * 2] = hex[v ushr 4]
                chars[i * 2 + 1] = hex[v and 0x0F]
            }
            return String(chars)
        }
    }
}

/**
 * 线程安全、有界容量、带 TTL、容错损坏的本机跨平台曲目 ID 映射存储。
 * - 构造时不读盘，首次同步访问时懒加载，避免主线程启动 IO。
 * - 未确认候选仅在内存以不可逆 URL 摘要 + 原曲身份短时关联；实际 playback URL 绝不落盘。
 */
class CrossPlatformTrackIdStore(
    private val storageFile: File?,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
    private val ttlMs: Long = DEFAULT_TTL_MS,
    private val pendingTtlMs: Long = DEFAULT_PENDING_TTL_MS,
    private val maxEntries: Int = MAX_PERSISTED_ENTRIES,
    private val maxPendingEntries: Int = MAX_PENDING_CANDIDATES
) {
    companion object {
        const val SCHEMA_VERSION = 1
        const val DEFAULT_TTL_MS: Long = 30L * 24L * 60L * 60L * 1000L
        const val DEFAULT_PENDING_TTL_MS: Long = 10L * 60L * 1000L
        const val MAX_PERSISTED_ENTRIES: Int = 500
        const val MAX_PENDING_CANDIDATES: Int = 64
        const val MAX_STORAGE_FILE_BYTES: Long = 256L * 1024L
        const val MAX_CONFIRM_DURATION_DIFF_MS: Long = 10_000L
        private val STORAGE_KEY_REGEX = Regex("""^[0-9a-f]{32}$""")
    }

    private data class MappingKey(val storageKey: String, val platform: TargetPlatform)

    private data class StoredEntry(
        val targetId: TargetTrackId,
        val updatedAtMs: Long,
        val expiresAtMs: Long
    )

    private data class PendingKey(val urlDigest: String, val storageKey: String)

    private data class PendingEntry(
        val targetId: TargetTrackId,
        val expectedDurationMs: Long,
        val createdAtMs: Long
    )

    private val lock = Any()
    private val generation = AtomicLong(0L)
    private var loaded = false
    private val entries = LinkedHashMap<MappingKey, StoredEntry>()
    private val pendingCandidates = LinkedHashMap<PendingKey, PendingEntry>()

    fun currentGeneration(): Long = generation.get()

    internal fun lookup(identity: TrackIdentity, platform: TargetPlatform): TargetTrackId? {
        val now = clockMs()
        synchronized(lock) {
            ensureLoadedLocked(now)
            val key = MappingKey(identity.storageKey, platform)
            val entry = entries[key] ?: return null
            if (entry.expiresAtMs <= now || entry.targetId.platform != platform) {
                entries.remove(key)
                saveLocked()
                return null
            }
            return entry.targetId
        }
    }

    internal fun recordPendingCandidate(
        url: String,
        identity: TrackIdentity,
        targetId: TargetTrackId,
        expectedDurationMs: Long,
        expectedGeneration: Long
    ) {
        val cleanUrl = url.trim()
        if (cleanUrl.isEmpty() || expectedGeneration != generation.get()) return
        val urlDigest = TrackIdentity.sha256Hex(cleanUrl)
        val now = clockMs()
        synchronized(lock) {
            if (expectedGeneration != generation.get()) return
            prunePendingLocked(now)
            val key = PendingKey(urlDigest, identity.storageKey)
            pendingCandidates.remove(key)
            pendingCandidates[key] = PendingEntry(
                targetId = targetId,
                expectedDurationMs = expectedDurationMs.coerceAtLeast(0L),
                createdAtMs = now
            )
            while (pendingCandidates.size > maxPendingEntries) {
                val oldestKey = pendingCandidates.keys.firstOrNull() ?: break
                pendingCandidates.remove(oldestKey)
            }
        }
    }

    internal fun discardPendingByUrl(url: String) {
        val cleanUrl = url.trim()
        if (cleanUrl.isEmpty()) return
        val urlDigest = TrackIdentity.sha256Hex(cleanUrl)
        synchronized(lock) {
            pendingCandidates.entries.removeAll { it.key.urlDigest == urlDigest }
        }
    }

    internal fun confirmPendingCandidate(
        url: String,
        identity: TrackIdentity,
        actualDurationMs: Long,
        expectedDurationMs: Long,
        expectedGeneration: Long
    ): TargetPlatform? {
        val cleanUrl = url.trim()
        if (cleanUrl.isEmpty() || expectedGeneration != generation.get()) return null
        if (actualDurationMs <= 0L || expectedDurationMs <= 0L) return null
        if (NeteaseApiClient.isTruncatedAudioDuration(actualDurationMs, expectedDurationMs)) return null
        if (abs(actualDurationMs - expectedDurationMs) > MAX_CONFIRM_DURATION_DIFF_MS) return null

        val urlDigest = TrackIdentity.sha256Hex(cleanUrl)
        val now = clockMs()
        synchronized(lock) {
            if (expectedGeneration != generation.get()) return null
            val pending = pendingCandidates.remove(PendingKey(urlDigest, identity.storageKey)) ?: return null
            if (now - pending.createdAtMs !in 0L..pendingTtlMs) return null
            if (pending.expectedDurationMs > 0L) {
                if (NeteaseApiClient.isTruncatedAudioDuration(actualDurationMs, pending.expectedDurationMs)) return null
                if (abs(actualDurationMs - pending.expectedDurationMs) > MAX_CONFIRM_DURATION_DIFF_MS) return null
            }

            ensureLoadedLocked(now)
            val key = MappingKey(identity.storageKey, pending.targetId.platform)
            entries.remove(key)
            entries[key] = StoredEntry(
                targetId = pending.targetId,
                updatedAtMs = now,
                expiresAtMs = now + ttlMs
            )
            trimEntriesLocked()
            saveLocked()
            return pending.targetId.platform
        }
    }

    internal fun evict(
        identity: TrackIdentity,
        platform: TargetPlatform,
        expectedGeneration: Long
    ): Boolean {
        if (expectedGeneration != generation.get()) return false
        val now = clockMs()
        synchronized(lock) {
            if (expectedGeneration != generation.get()) return false
            ensureLoadedLocked(now)
            val removed = entries.remove(MappingKey(identity.storageKey, platform)) != null
            if (removed) saveLocked()
            return removed
        }
    }

    fun clear() {
        synchronized(lock) {
            generation.incrementAndGet()
            pendingCandidates.clear()
            entries.clear()
            loaded = true
            storageFile?.let { file ->
                runCatching { if (file.exists()) file.delete() }
                runCatching {
                    val tmp = File(file.parentFile, "${file.name}.tmp")
                    if (tmp.exists()) tmp.delete()
                }
            }
        }
    }

    internal fun persistedCount(): Int {
        val now = clockMs()
        synchronized(lock) {
            ensureLoadedLocked(now)
            return entries.size
        }
    }

    internal fun pendingCount(): Int {
        val now = clockMs()
        synchronized(lock) {
            prunePendingLocked(now)
            return pendingCandidates.size
        }
    }

    private fun prunePendingLocked(now: Long) {
        pendingCandidates.entries.removeAll { now - it.value.createdAtMs !in 0L..pendingTtlMs }
    }

    private fun trimEntriesLocked() {
        if (entries.size <= maxEntries) return
        val ordered = entries.entries.sortedByDescending { it.value.updatedAtMs }.take(maxEntries)
        entries.clear()
        for ((k, v) in ordered) {
            entries[k] = v
        }
    }

    private fun ensureLoadedLocked(now: Long) {
        if (loaded) return
        loaded = true
        entries.clear()
        val file = storageFile ?: return
        if (!file.exists() || !file.isFile) return
        if (file.length() > MAX_STORAGE_FILE_BYTES) return

        val raw = runCatching { file.readText(Charsets.UTF_8) }.getOrNull() ?: return
        val root = runCatching { JsonParser.parseString(raw).asJsonObject }.getOrNull() ?: return
        val version = runCatching { root.get("v")?.takeIf { !it.isJsonNull }?.asInt }.getOrNull()
        if (version != SCHEMA_VERSION) return
        val arr = root.get("entries")?.takeIf { it.isJsonArray }?.asJsonArray ?: return

        val parsed = ArrayList<Pair<MappingKey, StoredEntry>>()
        for (el in arr) {
            val obj = runCatching { if (el.isJsonObject) el.asJsonObject else null }.getOrNull() ?: continue
            val k = obj.get("k")?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isString }?.asString ?: continue
            if (!STORAGE_KEY_REGEX.matches(k)) continue
            val p = TargetPlatform.fromKey(
                obj.get("p")?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isString }?.asString
            ) ?: continue
            val updatedAt = runCatching {
                obj.get("u")?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isNumber }?.asLong
            }.getOrNull() ?: continue
            val expiresAt = runCatching {
                obj.get("e")?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isNumber }?.asLong
            }.getOrNull() ?: continue
            if (updatedAt <= 0L || expiresAt <= now) continue

            val targetId: TargetTrackId = when (p) {
                TargetPlatform.KUWO -> {
                    val rid = obj.get("rid")?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isString }?.asString
                    KuwoTrackId.parse(rid) ?: continue
                }
                TargetPlatform.MIGU -> {
                    val cid = obj.get("cid")?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isString }?.asString
                    val cnt = obj.get("cnt")?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isString }?.asString
                    MiguTrackId.parse(cid, cnt) ?: continue
                }
            }
            parsed.add(MappingKey(k, p) to StoredEntry(targetId, updatedAt, expiresAt))
        }

        val bounded = parsed
            .sortedByDescending { it.second.updatedAtMs }
            .distinctBy { it.first }
            .take(maxEntries)
        for ((key, value) in bounded) {
            entries[key] = value
        }
    }

    private fun saveLocked() {
        val file = storageFile ?: return
        runCatching {
            val parent = file.parentFile
            if (parent != null && !parent.exists()) parent.mkdirs()
            val root = JsonObject().apply {
                addProperty("v", SCHEMA_VERSION)
                val arr = JsonArray()
                for ((key, value) in entries) {
                    val obj = JsonObject().apply {
                        addProperty("k", key.storageKey)
                        addProperty("p", key.platform.key)
                        when (val id = value.targetId) {
                            is KuwoTrackId -> addProperty("rid", id.rid)
                            is MiguTrackId -> {
                                addProperty("cid", id.copyrightId)
                                addProperty("cnt", id.contentId)
                            }
                        }
                        addProperty("u", value.updatedAtMs)
                        addProperty("e", value.expiresAtMs)
                    }
                    arr.add(obj)
                }
                add("entries", arr)
            }
            val tmp = File(file.parentFile, "${file.name}.tmp")
            tmp.writeText(root.toString(), Charsets.UTF_8)
            try {
                Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
            } catch (_: Exception) {
                try {
                    Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING)
                } catch (_: Exception) {
                    if (file.exists()) file.delete()
                    tmp.renameTo(file)
                }
            }
        }
    }
}

/**
 * 复用原生播放进度 tick 的纯状态机，确认同一播放实例真实持续推进且时长匹配后再触发一次性落盘。
 */
internal class PlaybackConfirmationTracker {
    companion object {
        const val MIN_ADVANCING_TICKS = 2
        const val MIN_ADVANCE_MS = 1_500L
        const val MAX_STEP_JUMP_MS = 5_000L
        const val MAX_DURATION_DIFF_MS = CrossPlatformTrackIdStore.MAX_CONFIRM_DURATION_DIFF_MS

        fun isEligibleRemoteUrl(url: String): Boolean {
            val trimmed = url.trim()
            if (!trimmed.startsWith("http://", ignoreCase = true) &&
                !trimmed.startsWith("https://", ignoreCase = true)
            ) {
                return false
            }
            val host = runCatching { java.net.URI(trimmed).host?.lowercase(Locale.ROOT)?.trimEnd('.') }
                .getOrNull()
                ?.takeIf { it.isNotBlank() }
                ?: return false
            if (host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "[::1]") return false
            return true
        }
    }

    private var trackedInstanceId: Int = 0
    private var trackedSongId: String = ""
    private var trackedUrlDigest: String = ""
    private var firstObservedPosMs: Long = 0L
    private var lastObservedPosMs: Long = 0L
    private var advancingTicks: Int = 0
    private var confirmed: Boolean = false

    fun reset() {
        trackedInstanceId = 0
        trackedSongId = ""
        trackedUrlDigest = ""
        firstObservedPosMs = 0L
        lastObservedPosMs = 0L
        advancingTicks = 0
        confirmed = false
    }

    fun onProgress(
        instanceId: Int,
        songId: String,
        playUrl: String,
        isPlaying: Boolean,
        positionMs: Long,
        actualDurationMs: Long,
        expectedDurationMs: Long,
        isPodcast: Boolean
    ): Boolean {
        if (!isPlaying || isPodcast || instanceId == 0 || songId.isBlank() || positionMs < 0L) {
            return false
        }
        if (!isEligibleRemoteUrl(playUrl)) {
            return false
        }
        val urlDigest = TrackIdentity.sha256Hex(playUrl.trim())
        if (trackedInstanceId != instanceId || trackedSongId != songId || trackedUrlDigest != urlDigest) {
            trackedInstanceId = instanceId
            trackedSongId = songId
            trackedUrlDigest = urlDigest
            firstObservedPosMs = positionMs
            lastObservedPosMs = positionMs
            advancingTicks = 0
            confirmed = false
            return false
        }
        if (confirmed) return false

        when {
            positionMs < lastObservedPosMs -> {
                firstObservedPosMs = positionMs
                lastObservedPosMs = positionMs
                advancingTicks = 0
                return false
            }
            positionMs > lastObservedPosMs -> {
                if (positionMs - lastObservedPosMs > MAX_STEP_JUMP_MS) {
                    firstObservedPosMs = positionMs
                    lastObservedPosMs = positionMs
                    advancingTicks = 0
                    return false
                }
                lastObservedPosMs = positionMs
                advancingTicks += 1
            }
            else -> return false
        }

        if (advancingTicks < MIN_ADVANCING_TICKS) return false
        if (lastObservedPosMs - firstObservedPosMs < MIN_ADVANCE_MS) return false
        if (actualDurationMs <= 0L || expectedDurationMs <= 0L) return false
        if (NeteaseApiClient.isTruncatedAudioDuration(actualDurationMs, expectedDurationMs)) return false
        if (abs(actualDurationMs - expectedDurationMs) > MAX_DURATION_DIFF_MS) return false

        confirmed = true
        return true
    }
}
