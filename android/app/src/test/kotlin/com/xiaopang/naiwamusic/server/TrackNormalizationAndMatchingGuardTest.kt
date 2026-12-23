package com.xiaopang.naiwamusic.server

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TrackNormalizationAndMatchingGuardTest {

    @Test
    fun japaneseHalfWidthKatakanaAndCombiningDiacriticsMatchEquivalentCanonicalTitlesAndArtists() {
        // Half-width katakana + voiced/semi-voiced marks fold conservatively to full-width NFC kana
        assertEquals("サマーゴー!!", MusicUnblockEngine.normalizeTrackText("ｻﾏｰｺﾞｰ！！"))
        assertEquals("パペットスンスン", MusicUnblockEngine.normalizeTrackText("ﾊﾟﾍﾟｯﾄｽﾝｽﾝ"))
        // NFD combining handakuten (\u309A) and dakuten (\u3099) compose cleanly into NFC kana
        assertEquals("ぱわーオブらぶ", MusicUnblockEngine.normalizeTrackText("は\u309Aわーオフ\u3099らふ\u3099"))

        // Positive matches via real evaluateCandidateMatch
        val summerEval = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "サマーゴー！！",
            targetArtists = "MORE STAR",
            expectedDurationMs = 213_281L,
            candidateTitle = "ｻﾏｰｺﾞｰ!!",
            candidateArtists = "MORE STAR",
            candidateDurationMs = 213_000L
        )
        assertNull("Half-width katakana equivalent must pass", summerEval.rejectionReason)
        assertTrue(summerEval.score >= 100)

        val puppetEval = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "とてと",
            targetArtists = "パペットスンスン",
            expectedDurationMs = 163_481L,
            candidateTitle = "とてと",
            candidateArtists = "ﾊﾟﾍﾟｯﾄｽﾝｽﾝ",
            candidateDurationMs = 163_500L
        )
        assertNull("Half-width katakana artist equivalent must pass", puppetEval.rejectionReason)

        val powerLoveEval = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "ぱわーオブらぶ",
            targetArtists = "FRUITS ZIPPER",
            expectedDurationMs = 241_853L,
            candidateTitle = "は\u309Aわーｵﾌﾞらふ\u3099",
            candidateArtists = "FRUITS ZIPPER",
            candidateDurationMs = 242_000L
        )
        assertNull("NFD combining dakuten/handakuten + half-width katakana must pass", powerLoveEval.rejectionReason)

        // Negative: voiced (ば) vs semi-voiced (ぱ) must NOT falsely merge
        val wrongVoiceEval = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "ぱわーオブらぶ",
            targetArtists = "FRUITS ZIPPER",
            expectedDurationMs = 241_853L,
            candidateTitle = "は\u3099わーオブらぶ",
            candidateArtists = "FRUITS ZIPPER",
            candidateDurationMs = 242_000L
        )
        assertEquals(CandidateRejectionReason.TITLE_MISMATCH, wrongVoiceEval.rejectionReason)
    }

    @Test
    fun noBroadNfkcPreservesSuperscriptsFractionsAndRomanNumerals() {
        // Superscripts, fractions, and Unicode Roman numerals must NOT be flattened by NFKC
        val normSuper = MusicUnblockEngine.normalizeTrackText("Symphony Ⅱ x² ½ ①")
        assertTrue("Unicode Roman numeral Ⅱ must lowercase to ⅱ rather than NFKC ASCII ii: $normSuper", normSuper.contains("\u2171"))
        assertFalse("Unicode Roman numeral Ⅱ must not flatten to ASCII ii: $normSuper", normSuper.contains("ii"))
        assertTrue("Superscript ² must not flatten to digit 2", normSuper.contains("²"))
        assertTrue("Fraction ½ must not flatten to 1/2", normSuper.contains("½"))
        assertTrue("Circled ① must not flatten to 1", normSuper.contains("①"))
    }

    @Test
    fun traditionalSimplifiedChineseAndEnglishTypographicPunctuationAndAliasesMatchConservatively() {
        // Traditional vs Simplified Chinese (existing OpenCC path regression)
        val tradEval = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "学不会",
            targetArtists = "林俊杰",
            expectedDurationMs = 229_500L,
            candidateTitle = "學不會",
            candidateArtists = "林俊傑",
            candidateDurationMs = 229_000L
        )
        assertNull("Traditional/Simplified equivalent must pass", tradEval.rejectionReason)

        val chengEval = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "该怎么写我",
            targetArtists = "程响",
            expectedDurationMs = 229_328L,
            candidateTitle = "該怎麼寫我",
            candidateArtists = "程響",
            candidateDurationMs = 229_500L
        )
        assertNull("Traditional/Simplified Chinese song + artist must pass", chengEval.rejectionReason)

        // English typographic apostrophes, quotes, and dashes
        assertEquals("don't stop - live", MusicUnblockEngine.normalizeTrackText("Don\u2019t Stop \u2014 Live"))
        val punctEval = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "Don't Stop Believin'",
            targetArtists = "Journey",
            expectedDurationMs = 250_000L,
            candidateTitle = "Don\u2019t Stop Believin&#x27;",
            candidateArtists = "Journey",
            candidateDurationMs = 250_500L
        )
        assertNull("Smart apostrophe and HTML apostrophe must match", punctEval.rejectionReason)

        // Bracket alias match
        val aliasEval = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "Canon in D",
            targetArtists = "Johann Pachelbel",
            expectedDurationMs = 245_000L,
            candidateTitle = "D大调卡农 (Canon in D)",
            candidateArtists = "Johann Pachelbel",
            candidateDurationMs = 245_000L
        )
        assertNull("Bracket alias exact match must pass", aliasEval.rejectionReason)
    }

    @Test
    fun classicalOpusAndMovementEquivalenceMatchesWhileRejectingDifferentMovementOrOpus() {
        // Equivalent movement numeral (第一乐章 <-> 第1乐章) + opus notation (作品27-2 <-> Op.27 No.2)
        val opusEq1 = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "贝多芬: 《月光奏鸣曲》第一乐章, 作品27-2",
            targetArtists = "Noble Music Project",
            expectedDurationMs = 316_160L,
            candidateTitle = "贝多芬: 月光奏鸣曲 第1乐章 Op.27 No.2",
            candidateArtists = "Noble Music Project",
            candidateDurationMs = 316_000L
        )
        assertNull("Equivalent movement numeral and Op.27 No.2 must pass", opusEq1.rejectionReason)

        val opusEq2 = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "月光奏鸣曲 第一乐章, 作品27-2",
            targetArtists = "Noble Music Project",
            expectedDurationMs = 316_160L,
            candidateTitle = "月光奏鸣曲 第1乐章 Op.27-2",
            candidateArtists = "Noble Music Project",
            candidateDurationMs = 316_000L
        )
        assertNull("Exact canonical classical equivalence (movement + Op.27-2) must pass", opusEq2.rejectionReason)

        // Strict negative: missing sub-opus number ("Sonata Op. 10 No. 1" vs "Sonata 作品10") MUST reject in both directions
        val missingSubOpus1 = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "Sonata Op. 10 No. 1",
            targetArtists = "Beethoven",
            expectedDurationMs = 300_000L,
            candidateTitle = "Sonata 作品10",
            candidateArtists = "Beethoven",
            candidateDurationMs = 300_000L
        )
        assertEquals(CandidateRejectionReason.TITLE_MISMATCH, missingSubOpus1.rejectionReason)

        val missingSubOpus2 = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "Sonata 作品10",
            targetArtists = "Beethoven",
            expectedDurationMs = 300_000L,
            candidateTitle = "Sonata Op. 10 No. 1",
            candidateArtists = "Beethoven",
            candidateDurationMs = 300_000L
        )
        assertEquals(CandidateRejectionReason.TITLE_MISMATCH, missingSubOpus2.rejectionReason)

        // Strict negative: classical canonicalization must NOT allow loose substring/token match when sub-opus is missing
        val missingSubOpusMoonlight = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "贝多芬: 《月光奏鸣曲》第一乐章, 作品27-2",
            targetArtists = "Noble Music Project",
            expectedDurationMs = 316_160L,
            candidateTitle = "月光奏鸣曲 第1乐章 Op.27",
            candidateArtists = "Noble Music Project",
            candidateDurationMs = 316_000L
        )
        assertEquals(CandidateRejectionReason.TITLE_MISMATCH, missingSubOpusMoonlight.rejectionReason)

        // Strict negative: different movement MUST reject as MOVEMENT_MISMATCH
        val wrongMovement = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "贝多芬: 《月光奏鸣曲》第一乐章, 作品27-2",
            targetArtists = "Noble Music Project",
            expectedDurationMs = 316_160L,
            candidateTitle = "贝多芬: 月光奏鸣曲 第三乐章 Op.27 No.2",
            candidateArtists = "Noble Music Project",
            candidateDurationMs = 316_000L
        )
        assertEquals(CandidateRejectionReason.MOVEMENT_MISMATCH, wrongMovement.rejectionReason)

        // Strict negative: different sub-opus number (Op.27 No.1 vs 作品27-2) MUST reject
        val wrongSubOpus = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "贝多芬: 《月光奏鸣曲》第一乐章, 作品27-2",
            targetArtists = "Noble Music Project",
            expectedDurationMs = 316_160L,
            candidateTitle = "贝多芬: 月光奏鸣曲 第一乐章 Op.27 No.1",
            candidateArtists = "Noble Music Project",
            candidateDurationMs = 316_000L
        )
        assertEquals(CandidateRejectionReason.TITLE_MISMATCH, wrongSubOpus.rejectionReason)

        // Strict negative: different major opus number (Op.13 vs 作品27-2) MUST reject
        val wrongMajorOpus = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "贝多芬: 《月光奏鸣曲》第一乐章, 作品27-2",
            targetArtists = "Noble Music Project",
            expectedDurationMs = 316_160L,
            candidateTitle = "贝多芬: 月光奏鸣曲 第一乐章 Op.13",
            candidateArtists = "Noble Music Project",
            candidateDurationMs = 316_000L
        )
        assertEquals(CandidateRejectionReason.TITLE_MISMATCH, wrongMajorOpus.rejectionReason)

        // Strict negative: different catalog scheme (BWV vs K.) MUST reject
        assertTrue(TrackSearchStrategy.hasOpusMismatch("sonata bwv 1007", "sonata k. 1007"))
        assertFalse(TrackSearchStrategy.hasOpusMismatch("sonata kv 525", "sonata k. 525"))
        // Regular English word containing "op" ("pop", "top") must NOT falsely parse as opus
        assertNull(TrackSearchStrategy.extractOpusSignature("pop 2024 top 10"))
    }

    @Test
    fun strictSafetyGuardsRejectDifferentArtistLiveCoverAndDurationMismatch() {
        // 1. Same title, different artist MUST reject as ARTIST_MISMATCH
        val diffArtist = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "学不会",
            targetArtists = "林俊杰",
            expectedDurationMs = 229_500L,
            candidateTitle = "学不会",
            candidateArtists = "翻唱路人甲",
            candidateDurationMs = 229_500L
        )
        assertEquals(CandidateRejectionReason.ARTIST_MISMATCH, diffArtist.rejectionReason)

        // 2. Typographic dash live/cover version MUST still trigger version guard
        val liveWithEmDash = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "IGNITE",
            targetArtists = "JO1",
            expectedDurationMs = 209_999L,
            candidateTitle = "IGNITE \u2014 Live",
            candidateArtists = "JO1",
            candidateDurationMs = 210_000L,
            allowVersionFallback = false
        )
        assertEquals(CandidateRejectionReason.VERSION_MISMATCH, liveWithEmDash.rejectionReason)

        val coverCandidate = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "该怎么写我",
            targetArtists = "程响",
            expectedDurationMs = 229_328L,
            candidateTitle = "该怎么写我 (翻唱版)",
            candidateArtists = "程响",
            candidateDurationMs = 229_000L,
            allowVersionFallback = false
        )
        assertEquals(CandidateRejectionReason.VERSION_MISMATCH, coverCandidate.rejectionReason)

        // 3. Duration mismatch (e.g., 60s trial/short clip vs 245s full track) MUST reject
        val durationMismatch = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "Canon in D",
            targetArtists = "Johann Pachelbel",
            expectedDurationMs = 245_000L,
            candidateTitle = "Canon in D",
            candidateArtists = "Johann Pachelbel",
            candidateDurationMs = 60_000L,
            strictSecondaryMatch = true
        )
        assertEquals(CandidateRejectionReason.DURATION_MISMATCH, durationMismatch.rejectionReason)

        // Even non-secondary severe duration mismatch must penalize and reject when ratio > 0.35
        val severeDurMismatch = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "Canon in D",
            targetArtists = "Johann Pachelbel",
            expectedDurationMs = 245_000L,
            candidateTitle = "Canon in D",
            candidateArtists = "Johann Pachelbel",
            candidateDurationMs = 55_000L,
            strictSecondaryMatch = false
        )
        assertFalse("Severe duration mismatch must not be marked within tolerance", severeDurMismatch.durationWithinTolerance)
        assertEquals(-1, severeDurMismatch.durationTrustTier)
    }
}
