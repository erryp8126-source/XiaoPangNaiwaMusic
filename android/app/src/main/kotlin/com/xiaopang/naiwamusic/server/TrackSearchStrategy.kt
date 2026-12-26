package com.xiaopang.naiwamusic.server

/**
 * Pure search-query normalization, classical movement guard, and finite
 * candidate-rejection reasons used by MusicUnblockEngine.
 */
internal enum class CandidateRejectionReason(val code: String) {
    BLANK_TITLE("blank_title"),
    TITLE_MISMATCH("title_mismatch"),
    ARTIST_MISMATCH("artist_mismatch"),
    MOVEMENT_MISMATCH("movement_mismatch"),
    VERSION_MISMATCH("version_mismatch"),
    DURATION_MISMATCH("duration_mismatch"),
    LOW_SCORE("low_score")
}

internal object TrackSearchStrategy {

    private val CN_MOVEMENT_REGEX = Regex("""第\s*([一二三四五六七八九十百\d]{1,3})\s*乐章""")
    private val EN_MOVEMENT_REGEX = Regex("""\b(?:mov\.?|movement)\s*(1[0-2]|[1-9]|i{1,3}|iv|vi{0,3}|v|ix|x)\b""", RegexOption.IGNORE_CASE)
    private val ORDINAL_MOVEMENT_REGEX = Regex("""\b(1st|2nd|3rd|[4-9]th|1[0-2]th)\s+movement\b""", RegexOption.IGNORE_CASE)
    private val OPUS_REGEX = Regex(
        """(?:作品|(?<![a-z])op\.?)\s*(\d{1,4})(?:\s*(?:[-/]|[,，]?\s*(?:no\.?|第))\s*(\d{1,3}))?""",
        RegexOption.IGNORE_CASE
    )
    private val CATALOG_OPUS_REGEX = Regex(
        """(?<![a-z])(bwv|kv|k\.|rv|woo)\s*(\d{1,4})(?:\s*[-/]\s*(\d{1,3}))?""",
        RegexOption.IGNORE_CASE
    )
    private val TRAILING_OPUS_REGEX = Regex(
        """[\s,，;；\-–—]+(?:作品|op\.?|bwv|k\.?|l\.?|woo|rv)\s*[a-z0-9.\-–—/]*\s*$""",
        RegexOption.IGNORE_CASE
    )
    private val PUNCT_TO_SPACE_REGEX = Regex("""[:：;；,，。、《》“”"'「」【】]+""")
    private val COLLAB_ARTIST_SPLIT_REGEX = Regex("""\s*(?:/|、|&|\+|×|,|，|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b)\s*""", RegexOption.IGNORE_CASE)
    private val LEADING_THE_REGEX = Regex("""^the\s+""", RegexOption.IGNORE_CASE)
    private val WHITESPACE_REGEX = Regex("""\s+""")

    private val GENERIC_STANDALONE_TITLES = setOf(
        "ignite", "love", "hello", "music", "intro", "remix", "night", "dream", "time",
        "home", "song", "world", "heart", "sorry", "alone", "again", "magic", "smile",
        "light", "angel", "crazy", "happy", "party", "dance", "summer", "winter", "spring",
        "autumn", "forever", "memory", "memories", "tonight", "believe", "paradise",
        "butterfly", "sunshine", "rainbow", "whisper", "silence", "shadow", "shadows",
        "destiny", "miracle"
    )

    private val ROMAN_MAP = mapOf(
        "i" to 1, "ii" to 2, "iii" to 3, "iv" to 4, "v" to 5,
        "vi" to 6, "vii" to 7, "viii" to 8, "ix" to 9, "x" to 10
    )

    private fun parseMovementToken(raw: String): Int? {
        val t = raw.trim().lowercase()
        t.toIntOrNull()?.takeIf { it in 1..12 }?.let { return it }
        ROMAN_MAP[t]?.let { return it }
        return when (t) {
            "一", "1st" -> 1
            "二", "2nd" -> 2
            "三", "3rd" -> 3
            "四", "4th" -> 4
            "五", "5th" -> 5
            "六", "6th" -> 6
            "七", "7th" -> 7
            "八", "8th" -> 8
            "九", "9th" -> 9
            "十", "10th" -> 10
            "十一", "11th" -> 11
            "十二", "12th" -> 12
            else -> null
        }
    }

    internal fun extractMovementNumber(normalizedLower: String): Int? {
        if (normalizedLower.isBlank()) return null
        CN_MOVEMENT_REGEX.find(normalizedLower)?.let { m ->
            parseMovementToken(m.groupValues[1])?.let { return it }
        }
        EN_MOVEMENT_REGEX.find(normalizedLower)?.let { m ->
            parseMovementToken(m.groupValues[1])?.let { return it }
        }
        ORDINAL_MOVEMENT_REGEX.find(normalizedLower)?.let { m ->
            parseMovementToken(m.groupValues[1])?.let { return it }
        }
        return null
    }

    internal fun hasMovementMismatch(candNorm: String, targetNorm: String): Boolean {
        val targetMov = extractMovementNumber(targetNorm) ?: return false
        val candMov = extractMovementNumber(candNorm) ?: return false
        return targetMov != candMov
    }

    internal fun extractOpusSignature(normalizedLower: String): Pair<String, String>? {
        if (normalizedLower.isBlank()) return null
        OPUS_REGEX.find(normalizedLower)?.let { m ->
            val major = m.groupValues[1].trimStart('0').ifEmpty { "0" }
            val minorRaw = m.groupValues[2]
            val minor = if (minorRaw.isNotEmpty()) minorRaw.trimStart('0').ifEmpty { "0" } else ""
            val value = if (minor.isNotEmpty()) "$major-$minor" else major
            return "op" to value
        }
        CATALOG_OPUS_REGEX.find(normalizedLower)?.let { m ->
            val rawScheme = m.groupValues[1].lowercase()
            val scheme = if (rawScheme == "kv" || rawScheme == "k.") "k" else rawScheme
            val major = m.groupValues[2].trimStart('0').ifEmpty { "0" }
            val minorRaw = m.groupValues[3]
            val minor = if (minorRaw.isNotEmpty()) minorRaw.trimStart('0').ifEmpty { "0" } else ""
            val value = if (minor.isNotEmpty()) "$major-$minor" else major
            return scheme to value
        }
        return null
    }

    internal fun hasOpusMismatch(candNorm: String, targetNorm: String): Boolean {
        val targetOpus = extractOpusSignature(targetNorm) ?: return false
        val candOpus = extractOpusSignature(candNorm) ?: return false
        if (targetOpus.first != candOpus.first) return true
        val tParts = targetOpus.second.split('-')
        val cParts = candOpus.second.split('-')
        if (tParts[0] != cParts[0]) return true
        if (tParts.size > 1 && cParts.size > 1 && tParts[1] != cParts[1]) return true
        return false
    }

    internal fun canonicalizeClassicalTitleForCompare(normalizedLower: String): String {
        if (normalizedLower.isBlank()) return ""
        var result = normalizedLower
        result = CN_MOVEMENT_REGEX.replace(result) { m ->
            val n = parseMovementToken(m.groupValues[1])
            if (n != null) " mov$n " else m.value
        }
        result = EN_MOVEMENT_REGEX.replace(result) { m ->
            val n = parseMovementToken(m.groupValues[1])
            if (n != null) " mov$n " else m.value
        }
        result = ORDINAL_MOVEMENT_REGEX.replace(result) { m ->
            val n = parseMovementToken(m.groupValues[1])
            if (n != null) " mov$n " else m.value
        }
        result = OPUS_REGEX.replace(result) { m ->
            val major = m.groupValues[1].trimStart('0').ifEmpty { "0" }
            val minorRaw = m.groupValues[2]
            if (minorRaw.isNotEmpty()) {
                val minor = minorRaw.trimStart('0').ifEmpty { "0" }
                " op${major}no${minor} "
            } else {
                " op${major} "
            }
        }
        result = CATALOG_OPUS_REGEX.replace(result) { m ->
            val rawScheme = m.groupValues[1].lowercase()
            val scheme = if (rawScheme == "kv" || rawScheme == "k.") "k" else rawScheme
            val major = m.groupValues[2].trimStart('0').ifEmpty { "0" }
            val minorRaw = m.groupValues[3]
            if (minorRaw.isNotEmpty()) {
                val minor = minorRaw.trimStart('0').ifEmpty { "0" }
                " ${scheme}${major}no${minor} "
            } else {
                " ${scheme}${major} "
            }
        }
        return result.replace(WHITESPACE_REGEX, " ").trim()
    }

    /** Compare a full work title to a catalog entry that omits the composer or trailing opus.
     *  Do not drop two different composer prefixes or accept a missing/different movement. */
    internal fun sameMovementTitle(target: String, candidate: String): Boolean {
        val a = MusicUnblockEngine.normalizeTrackText(target)
        val b = MusicUnblockEngine.normalizeTrackText(candidate)
        val movement = extractMovementNumber(a) ?: return false
        if (extractMovementNumber(b) != movement || hasOpusMismatch(b, a)) return false
        fun key(text: String): String = MusicUnblockEngine.compactTrackText(
            canonicalizeClassicalTitleForCompare(cleanTitleForQuery(text))
        )
        val left = key(a)
        val right = key(b)
        if (left.isEmpty() || right.isEmpty()) return false
        if (left == right) return true
        if (a.contains(':') == b.contains(':')) return false
        return if (a.contains(':')) key(a.substringAfter(':')) == right else key(b.substringAfter(':')) == left
    }

    internal fun hasExplicitCollaboration(artists: String): Boolean =
        COLLAB_ARTIST_SPLIT_REGEX.containsMatchIn(MusicUnblockEngine.normalizeTrackText(artists))

    private fun cleanTitleForQuery(songName: String): String {
        val norm = MusicUnblockEngine.normalizeTrackText(songName)
        if (norm.isBlank()) return ""
        val stripped = MusicUnblockEngine.stripBracketSuffixes(norm)
        var cleaned = stripped
            .replace(TRAILING_OPUS_REGEX, " ")
            .replace(PUNCT_TO_SPACE_REGEX, " ")
            .replace(WHITESPACE_REGEX, " ")
            .trim()
        if (MusicUnblockEngine.compactTrackText(cleaned).length < 2) {
            cleaned = stripped
                .replace(PUNCT_TO_SPACE_REGEX, " ")
                .replace(WHITESPACE_REGEX, " ")
                .trim()
        }
        return cleaned
    }

    private fun cleanPrimaryArtist(artists: String): String {
        val norm = MusicUnblockEngine.normalizeTrackText(artists)
        if (norm.isBlank()) return ""
        val noBrackets = MusicUnblockEngine.stripBracketSuffixes(norm)
        val firstPart = noBrackets.split(COLLAB_ARTIST_SPLIT_REGEX)
            .map { it.trim() }
            .firstOrNull { it.isNotEmpty() }
            .orEmpty()
        val cleaned = firstPart.replace(PUNCT_TO_SPACE_REGEX, " ").replace(WHITESPACE_REGEX, " ").trim()
        val withoutThe = cleaned.replace(LEADING_THE_REGEX, "").trim()
        return if (withoutThe.length >= 2) withoutThe else cleaned
    }

    private fun extractComposerSurname(rawArtists: String, primaryArtist: String): String? {
        if (primaryArtist.isBlank()) return null
        if (primaryArtist.any { it.code > 0x7F }) return null
        val words = primaryArtist.split(WHITESPACE_REGEX).filter { it.isNotBlank() }
        if (words.size < 2) return null
        // Avoid treating ALL-CAPS band/group names (e.g. "FRUITS ZIPPER") as "First Last" composers
        val rawFirstPart = MusicUnblockEngine.stripBracketSuffixes(rawArtists.trim())
            .split(COLLAB_ARTIST_SPLIT_REGEX)
            .firstOrNull { it.isNotBlank() }
            .orEmpty()
        val rawLetters = rawFirstPart.filter { it in 'a'..'z' || it in 'A'..'Z' }
        if (rawLetters.isNotEmpty() && rawLetters.all { it in 'A'..'Z' }) return null
        val surname = words.last()
        return if (surname.length >= 4 && surname.all { it in 'a'..'z' }) surname else null
    }

    private val EXPLICIT_VERSION_MARKERS = listOf(
        "live", "现场", "dj", "remix", "cover", "翻唱", "伴奏", "instrumental",
        "karaoke", "ktv", "纯音乐", "slowed", "sped up", "speed up", "串烧"
    )

    private fun dropsExplicitVersionMarker(rawSongNorm: String, candidateQuery: String): Boolean {
        for (marker in EXPLICIT_VERSION_MARKERS) {
            val presentInTarget = if (marker.all { it.code < 0x80 }) {
                MusicUnblockEngine.containsAsciiWord(rawSongNorm, marker)
            } else {
                rawSongNorm.contains(marker)
            }
            if (!presentInTarget) continue
            val presentInCand = if (marker.all { it.code < 0x80 }) {
                MusicUnblockEngine.containsAsciiWord(candidateQuery, marker)
            } else {
                candidateQuery.contains(marker)
            }
            if (!presentInCand) return true
        }
        return false
    }

    private fun hasCjkOrJapanese(text: String): Boolean = text.any { ch ->
        ch in '\u3040'..'\u30FF' || ch in '\u4E00'..'\u9FFF' || ch in '\u3400'..'\u4DBF'
    }

    internal fun isSafeStandaloneTitle(cleanedTitle: String): Boolean {
        val norm = MusicUnblockEngine.normalizeTrackText(cleanedTitle)
        if (norm.isBlank()) return false
        val compact = MusicUnblockEngine.compactTrackText(norm)
        if (compact.isEmpty()) return false
        if (hasCjkOrJapanese(norm)) {
            return compact.length >= 3
        }
        val words = norm.split(WHITESPACE_REGEX).filter { it.isNotBlank() }
        if (words.size >= 2) {
            return compact.length >= 6
        }
        return compact.length >= 7 && compact !in GENERIC_STANDALONE_TITLES
    }

    /**
     * Build at most one distinct, normalized secondary search query from the original
     * song metadata. Returns null when no safe, non-duplicate query is available.
     */
    internal fun buildSecondarySearchQuery(
        primaryKeyword: String,
        songName: String,
        artists: String
    ): String? {
        val primaryCompact = MusicUnblockEngine.compactTrackText(
            MusicUnblockEngine.normalizeTrackText(primaryKeyword)
        )
        val rawSongNorm = MusicUnblockEngine.normalizeTrackText(songName)
        val cleanedTitle = cleanTitleForQuery(songName)
        val primaryArtist = cleanPrimaryArtist(artists)
        val titleAliases = MusicUnblockEngine.extractTitleAliasesForSearch(songName)
        val artistAliases = MusicUnblockEngine.extractArtistBracketAliases(artists)
        val surname = extractComposerSurname(artists, primaryArtist)

        val candidates = ArrayList<String>(6)
        if (cleanedTitle.isNotEmpty() && primaryArtist.isNotEmpty()) {
            candidates.add("$cleanedTitle $primaryArtist")
        }
        for (alias in titleAliases) {
            if (primaryArtist.isNotEmpty()) {
                candidates.add("$alias $primaryArtist")
            }
        }
        for (aAlias in artistAliases) {
            if (cleanedTitle.isNotEmpty()) {
                candidates.add("$cleanedTitle $aAlias")
            }
        }
        if (cleanedTitle.isNotEmpty() && surname != null) {
            candidates.add("$cleanedTitle $surname")
        }
        if (isSafeStandaloneTitle(cleanedTitle)) {
            candidates.add(cleanedTitle)
        }

        for (raw in candidates) {
            val normalized = raw.replace(WHITESPACE_REGEX, " ").trim()
            if (normalized.isEmpty()) continue
            if (dropsExplicitVersionMarker(rawSongNorm, normalized)) continue
            val compact = MusicUnblockEngine.compactTrackText(normalized)
            if (compact.length >= 2 && compact != primaryCompact) {
                return normalized
            }
        }
        return null
    }
}
