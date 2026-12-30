package com.xiaopang.naiwamusic.server

import java.io.InterruptedIOException
import java.text.Normalizer
import java.util.Locale
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean

internal typealias CatalogSong = Map<String, Any?>
internal data class CatalogPage(val songs: List<CatalogSong>, val full: Boolean)

internal class ExternalCatalogSearch(
    private val now: () -> Long = System::currentTimeMillis,
    private val pause: (Long) -> Unit = Thread::sleep,
    private val partialWaitMs: Long = 3_500,
    private val totalWaitMs: Long = 9_000
) {
    private data class Key(val provider: String, val query: String, val page: Int, val limit: Int, val account: String)
    private data class Cached(val value: CatalogPage, val expires: Long)
    private data class Result(val provider: String, val status: String, val songs: List<CatalogSong>, val next: Int)
    private val cache = LinkedHashMap<Key, Cached>()

    fun search(query: String, page: Int, limit: Int, pages: Map<String, Int>?, account: String,
        loaders: Map<String, (Int) -> CatalogPage>): Map<String, Any> {
        val started = System.nanoTime()
        val closed = AtomicBoolean()
        val useful = CompletableFuture<Unit>()
        val jobs = listOf("qq", "joox", "migu").mapNotNull { provider ->
            val loader = loaders[provider] ?: return@mapNotNull null
            val current = if (pages == null) page else pages[provider] ?: 0
            if (current !in 1..10) return@mapNotNull null
            val key = Key(provider, query, current, limit, if (provider == "qq") account else "")
            val cached = synchronized(cache) { cache[key]?.takeIf { it.expires > now() } }
            val timeout = Result(provider, "timeout", emptyList(), current)
            val job = CompletableFuture.supplyAsync {
                try {
                    if (closed.get()) return@supplyAsync timeout
                    val result = cached?.value ?: try {
                        loader(current)
                    } catch (e: Exception) {
                        if (e is InterruptedException || closed.get()) return@supplyAsync timeout
                        pause(450)
                        if (closed.get()) return@supplyAsync timeout
                        loader(current)
                    }
                    Result(provider, "ok", result.songs, if (result.full && current < 10) current + 1 else 0)
                } catch (e: Exception) {
                    val timedOut = e is InterruptedIOException ||
                        e.cause is InterruptedIOException ||
                        e.message.orEmpty().contains("timeout", true) ||
                        e.cause?.message.orEmpty().contains("timeout", true)
                    Result(provider, if (timedOut) "timeout" else "error", emptyList(), current)
                }
            }
            job.thenAccept { if (it.songs.isNotEmpty()) useful.complete(Unit) }
            Triple(key, cached == null, job)
        }
        // A single stalled catalog must not hide ready songs. Empty pages alone
        // do not shorten the waiting period for the first usable result.
        val all = CompletableFuture.allOf(*jobs.map { it.third }.toTypedArray())
        fun awaitUntil(future: CompletableFuture<*>, budgetMs: Long) {
            val left = TimeUnit.MILLISECONDS.toNanos(budgetMs) - (System.nanoTime() - started)
            if (left > 0) try {
                future.get(left, TimeUnit.NANOSECONDS)
            } catch (_: TimeoutException) {
                // Incomplete providers keep their own cursors below.
            }
        }
        try {
            awaitUntil(all, minOf(partialWaitMs, totalWaitMs))
            if (!all.isDone && !useful.isDone) awaitUntil(CompletableFuture.anyOf(all, useful), totalWaitMs)
        } finally {
            closed.set(true)
        }
        val results = jobs.map { (key, fresh, job) ->
            val result = job.getNow(Result(key.provider, "timeout", emptyList(), key.page))
            // Publish only results included in this response, never a late completion.
            if (fresh && result.status == "ok") synchronized(cache) {
                cache.remove(key)
                cache[key] = Cached(CatalogPage(result.songs, result.next > 0), now() + 300_000)
                if (cache.size > 256) cache.remove(cache.keys.first())
            }
            result
        }
        return mapOf(
            "songs" to rank(results.flatMap { it.songs }, query),
            "providers" to results.associate { it.provider to it.status },
            "nextPages" to results.associate { it.provider to it.next },
            "hasMore" to results.any { it.status == "ok" && it.next > 0 }
        )
    }

    companion object {
        private val feature = Regex("(?<![a-z])(?:featuring|feat|ft)(?![a-z])\\.?\\s*")
        private val featured = Regex("(?:\\(feat ([^)]*)\\)| feat (.+))$")
        private val artistSeparator = Regex("\\s*(?:,|&|、|/|\\band\\b)\\s*")
        private val variant = Regex("(?<![a-z])(live|cover|karaoke|instrumental|dj|ktv|feat|remix)(?![a-z])|合唱|翻唱|伴奏|现场|現場|混音")
        private fun normalize(text: String) = MusicUnblockEngine.foldTraditionalChinese(
            Normalizer.normalize(text, Normalizer.Form.NFKC)
        ).replace(Regex("[【〔「\\[]"), "(").replace(Regex("[】〕」\\]]"), ")")
            .lowercase(Locale.ROOT).replace(feature, "feat ").replace(Regex("\\s*([()])\\s*"), "$1")
            .replace(Regex("\\s+"), " ").trim()
        private fun artists(song: CatalogSong) = (song["artists"] as? List<*>).orEmpty()
            .mapNotNull { ((it as? Map<*, *>)?.get("name") as? String)?.let(::normalize) }
        private fun identity(song: CatalogSong): Pair<String, List<String>> {
            val people = artists(song).toMutableList()
            val name = normalize(song["name"] as? String ?: "").replace(featured) { match ->
                people += (match.groupValues[1].ifEmpty { match.groupValues[2] }).split(artistSeparator).map(::normalize)
                ""
            }
            return name to people.filter(String::isNotBlank).distinct().sorted()
        }
        fun jooxCover(id: String) = if (id.matches(Regex("[a-fA-F0-9]{8,40}")))
            "https://image.joox.com/JOOXcover/0/$id/500" else ""
        fun rank(songs: List<CatalogSong>, query: String): List<CatalogSong> {
            fun direct(song: CatalogSong) = song["provider"] == "joox" || song["provider"] == "qq"
            fun album(song: CatalogSong) = normalize(song["album"] as? String ?: "")
            fun duration(song: CatalogSong) = (song["dt"] as? Number)?.toLong() ?: 0L
            fun trackId(song: CatalogSong) = song["trackId"] as? String ?: ""
            fun compatible(a: CatalogSong, b: CatalogSong): Boolean {
                val aAlbum = album(a)
                val bAlbum = album(b)
                val aDuration = duration(a)
                val bDuration = duration(b)
                return (a["provider"] != b["provider"] || trackId(a).isEmpty() || trackId(b).isEmpty() || trackId(a) == trackId(b)) &&
                    (aAlbum.isEmpty() || bAlbum.isEmpty() || aAlbum == bAlbum) &&
                    (aDuration <= 0 || bDuration <= 0 || kotlin.math.abs(aDuration - bDuration) <= 2000)
            }
            val tracks = mutableSetOf<Pair<Any?, String>>()
            val byTitle = mutableMapOf<Pair<String, List<String>>, MutableList<MutableList<CatalogSong>>>()
            val groups = mutableListOf<MutableList<CatalogSong>>()
            for (song in songs) {
                val id = trackId(song)
                if (id.isNotEmpty() && !tracks.add(song["provider"] to id)) continue
                val candidates = byTitle.getOrPut(identity(song)) { mutableListOf() }
                val matching = candidates.filter { group -> group.all { compatible(song, it) } }.singleOrNull()
                val group = matching ?: mutableListOf<CatalogSong>().also {
                    candidates.add(it)
                    groups.add(it)
                }
                group.add(song)
            }
            val unique = groups.map { group ->
                val song = group.firstOrNull(::direct) ?: group.first()
                val cover = group.firstNotNullOfOrNull {
                    (it["picUrl"] as? String)?.takeIf { url -> it["provider"] == "migu" && url.isNotEmpty() }
                }
                if (song["provider"] == "joox") song + ("picUrl" to
                    (cover ?: jooxCover(song["picId"] as? String ?: ""))) else song
            }
            val word = normalize(query)
            val artistQuery = songs.any { word in artists(it) }
            return unique.sortedByDescending { song ->
                val title = normalize(song["name"] as? String ?: "")
                val names = artists(song)
                (if (artistQuery && names.firstOrNull() == word) 8 else 0) +
                    (if (names.size <= 1 && !variant.containsMatchIn(title)) 4 else 0) +
                    (if (title == word) 3 else if (title.startsWith(word)) 2 else if (title.contains(word)) 1 else 0)
            }
        }
    }
}
