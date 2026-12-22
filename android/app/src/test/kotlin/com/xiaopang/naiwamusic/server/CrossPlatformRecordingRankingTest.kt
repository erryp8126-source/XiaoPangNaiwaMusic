package com.xiaopang.naiwamusic.server

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class CrossPlatformRecordingRankingTest {

    private data class CandidateItem(
        val id: String,
        val title: String,
        val artists: String,
        val durationMs: Long = 0L,
        val album: String = ""
    )

    private fun rankIds(
        items: List<CandidateItem>,
        title: String,
        artists: String,
        expectedDurationMs: Long,
        targetAlbum: String = ""
    ): List<String> = MusicUnblockEngine.rankCandidates(
        items = items,
        targetTitle = title,
        targetArtists = artists,
        expectedDurationMs = expectedDurationMs,
        targetAlbum = targetAlbum
    ) { c ->
        MusicUnblockEngine.TrackCandidate(
            title = c.title,
            artists = c.artists,
            durationMs = c.durationMs,
            album = c.album
        )
    }.map { it.item.id }

    @Test
    fun trustedDurationWithin5sOutranks6817msMismatchEvenWhenBareTitleScoresHigher() {
        // Old behavior ranked bare_6817 (score 128) above bracketed_83 (score 125).
        // New behavior treats <=5000ms as trusted tier 3 vs 6817ms as tier 2.
        val exp = 204_093L
        val bare6817 = CandidateItem("bare_6817", "星晴", "周杰伦", exp - 6_817L)
        val bracket83 = CandidateItem("bracket_83", "星晴 (Remaster)", "周杰伦", exp - 83L)
        val scoreBare = MusicUnblockEngine.scoreCandidateMatch("星晴", "周杰伦", exp, bare6817.title, bare6817.artists, bare6817.durationMs)
        val scoreBracket = MusicUnblockEngine.scoreCandidateMatch("星晴", "周杰伦", exp, bracket83.title, bracket83.artists, bracket83.durationMs)
        assertTrue("Expected bare title score ($scoreBare) > bracketed score ($scoreBracket)", scoreBare > scoreBracket)
        assertEquals(listOf("bracket_83", "bare_6817"), rankIds(listOf(bare6817, bracket83), "星晴", "周杰伦", exp))

        // Within <=5s trusted tier, higher score wins then smaller duration diff
        val diff83 = CandidateItem("diff_83", "星晴", "周杰伦", exp - 83L)
        val diff2000 = CandidateItem("diff_2000", "星晴", "周杰伦", exp - 2_000L)
        val diff4200 = CandidateItem("diff_4200", "星晴", "周杰伦", exp - 4_200L)
        assertEquals(
            listOf("diff_83", "diff_2000", "diff_4200", "bare_6817"),
            rankIds(listOf(bare6817, diff4200, diff2000, diff83), "星晴", "周杰伦", exp)
        )

        // Single slightly deviated candidate (6817ms) remains playable as solo fallback
        assertEquals(listOf("bare_6817"), rankIds(listOf(bare6817), "星晴", "周杰伦", exp))
    }

    @Test
    fun completeArtistSetBeatsPartialDuetAndExtraGuestAndPreservesAliases() {
        val exp = 232_000L

        // Duet: complete duet (diff=1500ms) MUST beat partial single artist (diff=200ms)
        val partial = CandidateItem("partial", "珊瑚海", "周杰伦", exp - 200L)
        val complete = CandidateItem("complete", "珊瑚海", "周杰伦 / 梁心颐", exp - 1_500L)
        assertEquals(
            listOf("complete", "partial"),
            rankIds(listOf(partial, complete), "珊瑚海", "周杰伦 / 梁心颐", exp)
        )

        // Solo: exact solo (idx 1) MUST beat solo with extra guest (idx 0) within same trusted duration tier
        val withGuest = CandidateItem("guest", "晴天", "周杰伦 / 嘉宾甲", exp - 100L)
        val exactSolo = CandidateItem("solo", "晴天", "周杰伦", exp - 1_000L)
        assertEquals(
            listOf("solo", "guest"),
            rankIds(listOf(withGuest, exactSolo), "晴天", "周杰伦", exp)
        )

        // Artist alias: 黄丽玲(A-Lin) vs A-Lin keeps exact artist tier 3
        val aliasCand = CandidateItem("alias_exact", "给我一个理由忘记", "A-Lin", 285_000L)
        val aliasGuest = CandidateItem("alias_guest", "给我一个理由忘记", "A-Lin / 嘉宾乙", 285_000L)
        assertEquals(
            listOf("alias_exact", "alias_guest"),
            rankIds(listOf(aliasGuest, aliasCand), "给我一个理由忘记", "黄丽玲(A-Lin)", 285_000L)
        )
    }

    @Test
    fun protectsAgainstWrongArtistUnknownArtistWeakTitleAndVersionMismatch() {
        val exp = 229_500L
        val studio6817 = CandidateItem("studio_6817", "推开世界的门", "杨乃文", exp - 6_817L)
        val studio20s = CandidateItem("studio_20s", "推开世界的门", "杨乃文", exp - 20_000L)
        val studioUnknown = CandidateItem("studio_unknown", "推开世界的门", "杨乃文", 0L)
        val wrongArtistExact = CandidateItem("wrong_artist", "推开世界的门", "陌生歌手", exp)
        val missingArtistExact = CandidateItem("missing_artist", "推开世界的门", "", exp)
        val unknownArtistExact = CandidateItem("unknown_artist", "推开世界的门", "未知歌手", exp)
        val weakTitleExact = CandidateItem("weak_title", "推开世界的门前奏版精选", "杨乃文", exp)
        val liveExact = CandidateItem("live_exact", "推开世界的门 (Live)", "杨乃文", exp)
        val remixExact = CandidateItem("remix_exact", "推开世界的门 (Remix)", "杨乃文", exp)
        val coverExact = CandidateItem("cover_exact", "推开世界的门 (翻唱)", "杨乃文", exp)
        val accompExact = CandidateItem("accomp_exact", "推开世界的门 (伴奏)", "杨乃文", exp)

        // Wrong artist, unknown artist placeholder ("未知歌手"), and severe versions are all rejected;
        // weak title (substring+artist=107) and missing artist (95) rank strictly behind reliable studio; live ranks last.
        assertEquals(
            listOf("studio_6817", "studio_20s", "studio_unknown", "weak_title", "missing_artist", "live_exact"),
            rankIds(
                listOf(liveExact, remixExact, coverExact, accompExact, wrongArtistExact, unknownArtistExact, missingArtistExact, weakTitleExact, studioUnknown, studio20s, studio6817),
                "推开世界的门", "杨乃文", exp
            )
        )

        // Explicit Live query prefers Live version over studio
        val liveQueryStudio = CandidateItem("studio", "推开世界的门", "杨乃文", exp)
        val liveQueryMatch = CandidateItem("live", "推开世界的门 (Live)", "杨乃文", exp - 1_500L)
        assertEquals(
            listOf("live", "studio"),
            rankIds(listOf(liveQueryStudio, liveQueryMatch), "推开世界的门 (Live)", "杨乃文", exp)
        )
    }

    @Test
    fun handlesUnknownDurationShortTracksAlbumTieBreakAndPermutationInvariance() {
        val exp = 210_000L

        // Unknown duration never overtakes trusted or tolerated duration match
        val trusted = CandidateItem("trusted", "稻香", "周杰伦", exp - 2_000L)
        val tolerated = CandidateItem("tolerated", "稻香", "周杰伦", exp - 8_000L)
        val ratio20 = CandidateItem("ratio20", "稻香", "周杰伦", exp - 20_000L)
        val unknown = CandidateItem("unknown", "稻香", "周杰伦", 0L)
        assertEquals(
            listOf("trusted", "tolerated", "ratio20", "unknown"),
            rankIds(listOf(unknown, ratio20, tolerated, trusted), "稻香", "周杰伦", exp)
        )

        // Short tracks (<=30s) and missing expected duration (0) are not over-penalized
        val shortA = CandidateItem("short_a", "Intro", "周杰伦", 18_000L)
        val shortB = CandidateItem("short_b", "Intro", "周杰伦", 24_000L)
        assertEquals(listOf("short_a", "short_b"), rankIds(listOf(shortA, shortB), "Intro", "周杰伦", 20_000L))
        assertEquals(listOf("short_a", "short_b"), rankIds(listOf(shortA, shortB), "Intro", "周杰伦", 0L))

        // Reliable album breaks equal-tier ties; absent album preserves input order
        val otherAlb = CandidateItem("other_alb", "稻香", "周杰伦", exp - 1_000L, album = "合辑精选")
        val matchAlb = CandidateItem("match_alb", "稻香", "周杰伦", exp - 2_000L, album = "魔杰座")
        assertEquals(
            listOf("match_alb", "other_alb"),
            rankIds(listOf(otherAlb, matchAlb), "稻香", "周杰伦", exp, targetAlbum = "魔杰座")
        )
        assertEquals(
            listOf("other_alb", "match_alb"),
            rankIds(listOf(otherAlb, matchAlb), "稻香", "周杰伦", exp, targetAlbum = "")
        )

        // Permutation invariance across a mixed pool (proves transitive strict weak ordering)
        val pool = listOf(
            CandidateItem("p_trusted_exact_alb", "稻香", "周杰伦", exp - 400L, album = "魔杰座"),
            CandidateItem("p_trusted_exact_noalb", "稻香", "周杰伦", exp - 500L, album = "合辑"),
            CandidateItem("p_trusted_guest", "稻香", "周杰伦 / 嘉宾", exp - 200L),
            CandidateItem("p_tolerated", "稻香", "周杰伦", exp - 7_000L),
            CandidateItem("p_ratio20", "稻香", "周杰伦", exp - 18_000L),
            CandidateItem("p_unknown", "稻香", "周杰伦", 0L),
            CandidateItem("p_weak_title", "稻香特别加长版", "周杰伦", exp),
            CandidateItem("p_missing_artist", "稻香", "", exp),
            CandidateItem("p_live", "稻香 (Live)", "周杰伦", exp),
            CandidateItem("p_wrong_artist", "稻香", "陌生歌手", exp)
        )
        val expected = listOf(
            "p_trusted_exact_alb",
            "p_trusted_exact_noalb",
            "p_trusted_guest",
            "p_tolerated",
            "p_ratio20",
            "p_unknown",
            "p_weak_title",
            "p_missing_artist",
            "p_live"
        )
        assertEquals(expected, rankIds(pool, "稻香", "周杰伦", exp, targetAlbum = "魔杰座"))
        assertEquals(expected, rankIds(pool.reversed(), "稻香", "周杰伦", exp, targetAlbum = "魔杰座"))
        val rotated = pool.drop(4) + pool.take(4)
        assertEquals(expected, rankIds(rotated, "稻香", "周杰伦", exp, targetAlbum = "魔杰座"))
        val interleaved = listOf(pool[8], pool[2], pool[5], pool[0], pool[9], pool[4], pool[7], pool[1], pool[6], pool[3])
        assertEquals(expected, rankIds(interleaved, "稻香", "周杰伦", exp, targetAlbum = "魔杰座"))
    }
}
