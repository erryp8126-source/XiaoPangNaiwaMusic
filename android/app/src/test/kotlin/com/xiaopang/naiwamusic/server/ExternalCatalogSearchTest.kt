package com.xiaopang.naiwamusic.server

import java.net.SocketTimeoutException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ExternalCatalogSearchTest {
    @Test
    fun partialFailuresRetryAndKeepIndependentCursors() {
        var time = 0L
        val delays = java.util.Collections.synchronizedList(mutableListOf<Long>())
        val engine = ExternalCatalogSearch({ time }, { delays.add(it) })
        val qqPages = mutableListOf<Int>()
        val jooxPages = mutableListOf<Int>()
        val miguPages = mutableListOf<Int>()
        val loaders = mapOf<String, (Int) -> CatalogPage>(
            "qq" to { page -> qqPages += page; CatalogPage(emptyList(), false) },
            "joox" to { page -> jooxPages += page; throw SocketTimeoutException() },
            "migu" to { page ->
                miguPages += page
                if (miguPages.size == 1) error("HTTP 502")
                CatalogPage(emptyList(), true)
            }
        )
        val first = engine.search("Ada", 1, 20, null, "account", loaders)
        assertEquals(mapOf("qq" to "ok", "joox" to "timeout", "migu" to "ok"), first["providers"])
        val next = mapOf("qq" to 0, "joox" to 1, "migu" to 2)
        assertEquals(next, first["nextPages"])
        assertEquals(true, first["hasMore"])
        assertEquals(listOf(250L, 250L), delays)
        engine.search("Ada", 2, 20, next, "account", loaders)
        assertEquals(listOf(1), qqPages)
        assertEquals(listOf(1, 1, 2), miguPages)
        assertEquals(listOf(1, 1, 1, 1), jooxPages)
        time = 300_000L
        engine.search("Ada", 1, 20, null, "account", loaders)
        assertEquals(listOf(1, 1), qqPages)

        val failed = engine.search("missing", 1, 20, null, "", mapOf("migu" to { error("HTTP 502") }))
        assertEquals(mapOf("migu" to "error"), failed["providers"])
        assertEquals(false, failed["hasMore"])
    }

    @Test
    fun ranksOriginalsAndDeduplicatesFeaturedArtistsWithCoverFallback() {
        fun song(source: String, title: String, artists: List<String>, cover: String = "") = mapOf(
            "provider" to source, "name" to title, "artists" to artists.map { mapOf("name" to it) },
            "picId" to "invalid", "picUrl" to cover
        )
        val ranked = ExternalCatalogSearch.rank(listOf(
            song("joox", "Moon (Live)", listOf("Ada")),
            song("migu", "Moon （Ft. Bob）", listOf("Ada"), "https://migu.cn/art.jpg"),
            song("joox", "Moon", listOf("Bob", "Ada")),
            song("joox", "Moon", listOf("Ada")),
            song("joox", "Ada Sunrise", listOf("Ada"))
        ), "Ada")
        assertEquals(listOf("Ada Sunrise", "Moon", "Moon (Live)", "Moon"), ranked.map { it["name"] })
        assertEquals("joox", ranked.last()["provider"])
        assertEquals("https://migu.cn/art.jpg", ranked.last()["picUrl"])
        assertEquals("", ExternalCatalogSearch.jooxCover("bad/path"))
        assertTrue(ExternalCatalogSearch.jooxCover("abcdef1234").endsWith("/abcdef1234/500"))
    }
}
