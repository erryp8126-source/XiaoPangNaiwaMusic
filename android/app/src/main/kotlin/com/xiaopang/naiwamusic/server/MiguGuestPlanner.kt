package com.xiaopang.naiwamusic.server

import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.xiaopang.naiwamusic.server.MusicUnblockEngine.Companion.SourceOutcomeCategory
import java.net.URLEncoder
import java.util.Locale
import kotlin.math.abs
import kotlin.math.roundToLong

/**
 * Pure Kotlin planner for anonymous Migu guest playback eligibility and candidate URLs.
 * Aligned with R148 live field evidence and `netlify/lib/migu-guest.mts` (470eb81):
 * - Never emits a fixed `userId` or user credentials.
 * - Enforces restriction, validity, ID-consistency, duration-consistency, and format-presence
 *   checks across both `search_all.do` and `resourceinfo.do` payloads before allowing format
 *   links or anonymous `listenSong.do`.
 * - Keeps the strict 320 kbps Range size probe floor and maps returned `br` only when probed
 *   total bytes (or an explicit format entry) unambiguously match `PQ` / `HQ`.
 */
internal object MiguGuestPlanner {
    const val MIGU_PROBE_BITRATE_FLOOR_BPS = 320_000
    const val MIGU_PQ_BITRATE_BPS = 128_000
    const val MIGU_HQ_BITRATE_BPS = 320_000

    private val SAFE_ID_REGEX = Regex("^(?!0+$)(?!null$)(?!undefined$)[A-Za-z0-9][A-Za-z0-9_-]{0,63}$", RegexOption.IGNORE_CASE)
    private val ALL_ZEROS_REGEX = Regex("^0+$")
    private val NEGATIVE_NUMBER_HEAD_REGEX = Regex("^-\\d")
    private val CLOCK_DURATION_REGEX = Regex("^(\\d+):([0-5]?\\d)(?::([0-5]?\\d))?(?:\\.\\d+)?$")

    private val POSITIVE_RESTRICTION_KEYS = listOf(
        "vipType",
        "isVip",
        "vipFlag",
        "loginListenFlag",
        "auditionsFlag",
        "auditionsType",
        "chargeAuditions",
        "isInDAlbum",
        "preSale",
        "isInSalesPeriod"
    )

    private val ENABLED_STATUS_KEYS = listOf(
        "validStatus",
        "materialValidStatus",
        "listenFlag",
        "hasFullSong"
    )

    private val DURATION_KEYS = listOf(
        "duration",
        "length",
        "songTime",
        "timeLength",
        "playTime"
    )

    enum class CandidateKind {
        FORMAT,
        GUEST_LISTEN
    }

    data class CandidateUrl(
        val url: String,
        val kind: CandidateKind,
        val declaredFormatType: String,
        val expectedSize: Long
    )

    data class PlaybackPlan(
        val trackId: MiguTrackId,
        val resolvedDurationMs: Long,
        val pqSize: Long,
        val hqSize: Long,
        val candidates: List<CandidateUrl>
    )

    sealed class SearchItemCheck {
        data class Ok(val trackId: MiguTrackId) : SearchItemCheck()
        object Restricted : SearchItemCheck()
        object Invalid : SearchItemCheck()
    }

    sealed class ResourcePlanResult {
        data class Ok(val plan: PlaybackPlan) : ResourcePlanResult()
        data class Rejected(
            val category: SourceOutcomeCategory,
            val resolvedDurationMs: Long = 0L
        ) : ResourcePlanResult()
    }

    private enum class FlagState {
        CLEAR,
        RESTRICTED,
        INVALID
    }

    fun normalizeMiguId(raw: String?): String? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty() || !SAFE_ID_REGEX.matches(trimmed)) return null
        return trimmed
    }

    fun normalizeMiguId(el: JsonElement?): String? {
        if (el == null || el.isJsonNull || !el.isJsonPrimitive) return null
        val prim = el.asJsonPrimitive
        if (prim.isBoolean) return null
        if (prim.isNumber) {
            val d = runCatching { prim.asDouble }.getOrNull() ?: return null
            if (!d.isFinite() || d <= 0.0 || d != d.toLong().toDouble()) return null
            return normalizeMiguId(d.toLong().toString())
        }
        return normalizeMiguId(runCatching { prim.asString }.getOrNull())
    }

    fun normalizeTrackId(trackId: MiguTrackId): MiguTrackId? {
        val cid = normalizeMiguId(trackId.copyrightId) ?: return null
        val cnt = normalizeMiguId(trackId.contentId) ?: return null
        return MiguTrackId.parse(cid, cnt)
    }

    fun parseValidTrackId(obj: JsonObject): MiguTrackId? {
        val cid = normalizeMiguId(obj.get("copyrightId")) ?: return null
        val cnt = normalizeMiguId(obj.get("contentId")) ?: return null
        return MiguTrackId.parse(cid, cnt)
    }

    fun isSuccessResponse(root: JsonObject): Boolean {
        val successEl = root.get("success")
        if (successEl != null && !successEl.isJsonNull) {
            if (!successEl.isJsonPrimitive) return false
            val p = successEl.asJsonPrimitive
            if (p.isBoolean && !p.asBoolean) return false
            if (p.isString && p.asString.trim().equals("false", ignoreCase = true)) return false
        }
        val errEl = root.get("error")
        if (errEl != null && !errEl.isJsonNull) {
            if (!errEl.isJsonPrimitive) return false
            val p = errEl.asJsonPrimitive
            if (p.isBoolean && p.asBoolean) return false
            if (p.isString && p.asString.trim().isNotEmpty() && !p.asString.trim().equals("false", ignoreCase = true)) {
                return false
            }
        }
        for (codeKey in listOf("code", "returnCode", "resultCode")) {
            val el = root.get(codeKey) ?: continue
            if (el.isJsonNull) continue
            if (!el.isJsonPrimitive) return false
            val trimmed = el.asJsonPrimitive.asString.trim()
            if (trimmed.isNotEmpty() && !ALL_ZEROS_REGEX.matches(trimmed) && trimmed != "200") {
                return false
            }
        }
        return true
    }

    private fun checkPositiveRestrictionElement(el: JsonElement?): FlagState {
        if (el == null || el.isJsonNull) return FlagState.CLEAR
        if (!el.isJsonPrimitive) return FlagState.INVALID
        val p = el.asJsonPrimitive
        if (p.isBoolean) return if (p.asBoolean) FlagState.RESTRICTED else FlagState.CLEAR
        if (p.isNumber) {
            val d = runCatching { p.asDouble }.getOrNull() ?: return FlagState.INVALID
            if (!d.isFinite() || d < 0.0) return FlagState.INVALID
            return if (d > 0.0) FlagState.RESTRICTED else FlagState.CLEAR
        }
        val s = p.asString.trim()
        if (s.isEmpty() || ALL_ZEROS_REGEX.matches(s) || s.equals("false", ignoreCase = true)) {
            return FlagState.CLEAR
        }
        if (NEGATIVE_NUMBER_HEAD_REGEX.containsMatchIn(s)) return FlagState.INVALID
        return FlagState.RESTRICTED
    }

    private fun checkEnabledStatusElement(el: JsonElement?): FlagState {
        if (el == null || el.isJsonNull) return FlagState.CLEAR
        if (!el.isJsonPrimitive) return FlagState.INVALID
        val p = el.asJsonPrimitive
        if (p.isBoolean) return if (p.asBoolean) FlagState.CLEAR else FlagState.RESTRICTED
        if (p.isNumber) {
            val d = runCatching { p.asDouble }.getOrNull() ?: return FlagState.INVALID
            if (!d.isFinite() || d < 0.0) return FlagState.INVALID
            return if (d == 0.0) FlagState.RESTRICTED else FlagState.CLEAR
        }
        val s = p.asString.trim()
        if (s.isEmpty()) return FlagState.CLEAR
        if (ALL_ZEROS_REGEX.matches(s) || s.equals("false", ignoreCase = true)) {
            return FlagState.RESTRICTED
        }
        if (NEGATIVE_NUMBER_HEAD_REGEX.containsMatchIn(s)) return FlagState.INVALID
        return FlagState.CLEAR
    }

    private fun parseNonNegativeNumberField(el: JsonElement?): Pair<Boolean, Double?> {
        if (el == null || el.isJsonNull) return true to null
        if (!el.isJsonPrimitive) return false to null
        val p = el.asJsonPrimitive
        if (p.isBoolean) return false to null
        if (p.isNumber) {
            val d = runCatching { p.asDouble }.getOrNull() ?: return false to null
            if (!d.isFinite() || d < 0.0) return false to null
            return true to d
        }
        val s = p.asString.trim()
        if (s.isEmpty()) return true to null
        val d = s.toDoubleOrNull() ?: return false to null
        if (!d.isFinite() || d < 0.0) return false to null
        return true to d
    }

    private fun inspectObjectFlags(obj: JsonObject): FlagState {
        for (key in POSITIVE_RESTRICTION_KEYS) {
            when (checkPositiveRestrictionElement(obj.get(key))) {
                FlagState.INVALID -> return FlagState.INVALID
                FlagState.RESTRICTED -> return FlagState.RESTRICTED
                FlagState.CLEAR -> Unit
            }
        }

        val (audLenValid, audLen) = parseNonNegativeNumberField(obj.get("auditionsLength"))
        if (!audLenValid) return FlagState.INVALID
        if (audLen != null && audLen > 0.0) return FlagState.RESTRICTED

        val (audStartValid, _) = parseNonNegativeNumberField(obj.get("auditionsStartTime"))
        if (!audStartValid) return FlagState.INVALID

        for (key in ENABLED_STATUS_KEYS) {
            when (checkEnabledStatusElement(obj.get(key))) {
                FlagState.INVALID -> return FlagState.INVALID
                FlagState.RESTRICTED -> return FlagState.RESTRICTED
                FlagState.CLEAR -> Unit
            }
        }

        val toneEl = obj.get("toneControl")
        if (toneEl != null && !toneEl.isJsonNull) {
            if (!toneEl.isJsonPrimitive || !toneEl.asJsonPrimitive.isString) return FlagState.INVALID
            val tone = toneEl.asString.trim()
            if (tone.isNotEmpty() && ALL_ZEROS_REGEX.matches(tone)) return FlagState.RESTRICTED
        }

        return FlagState.CLEAR
    }

    private fun hasInvalidDurationField(obj: JsonObject): Boolean {
        for (key in DURATION_KEYS) {
            val el = obj.get(key) ?: continue
            if (el.isJsonNull) continue
            if (!el.isJsonPrimitive) return true
            val p = el.asJsonPrimitive
            if (p.isBoolean) return true
            if (p.isNumber) {
                val d = runCatching { p.asDouble }.getOrNull() ?: return true
                if (!d.isFinite() || d < 0.0) return true
                continue
            }
            val s = p.asString.trim()
            if (s.isEmpty()) continue
            if (s.startsWith("-")) return true
            if (CLOCK_DURATION_REGEX.matches(s)) continue
            val d = s.toDoubleOrNull() ?: return true
            if (!d.isFinite() || d < 0.0) return true
        }
        return false
    }

    fun inspectSearchItem(searchObj: JsonObject): SearchItemCheck {
        val trackId = parseValidTrackId(searchObj) ?: return SearchItemCheck.Invalid
        if (hasInvalidDurationField(searchObj)) return SearchItemCheck.Invalid
        return when (inspectObjectFlags(searchObj)) {
            FlagState.RESTRICTED -> SearchItemCheck.Restricted
            FlagState.INVALID -> SearchItemCheck.Invalid
            FlagState.CLEAR -> SearchItemCheck.Ok(trackId)
        }
    }

    fun buildGuestListenUrl(trackId: MiguTrackId): String {
        val encCid = URLEncoder.encode(trackId.copyrightId, "UTF-8")
        val encCnt = URLEncoder.encode(trackId.contentId, "UTF-8")
        return "https://app.pd.nf.migu.cn/MIGUM3.0/v1.0/content/sub/listenSong.do?channel=mx&copyrightId=$encCid&contentId=$encCnt&toneFlag=HQ&resourceType=2&netType=00"
    }

    fun planResourcePlayback(
        trackId: MiguTrackId,
        searchObj: JsonObject?,
        infoRoot: JsonObject,
        expectedDurationMs: Long,
        searchDurationMs: Long
    ): ResourcePlanResult {
        val validId = normalizeTrackId(trackId)
            ?: return ResourcePlanResult.Rejected(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
        if (expectedDurationMs < 0L) {
            return ResourcePlanResult.Rejected(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
        }

        if (searchObj != null) {
            when (val sc = inspectSearchItem(searchObj)) {
                is SearchItemCheck.Restricted ->
                    return ResourcePlanResult.Rejected(SourceOutcomeCategory.UNAUTHORIZED_OR_NOT_FOUND)
                is SearchItemCheck.Invalid ->
                    return ResourcePlanResult.Rejected(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
                is SearchItemCheck.Ok -> {
                    if (sc.trackId != validId) {
                        return ResourcePlanResult.Rejected(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
                    }
                }
            }
        }

        if (!isSuccessResponse(infoRoot)) {
            return ResourcePlanResult.Rejected(SourceOutcomeCategory.UNAUTHORIZED_OR_NOT_FOUND)
        }

        val resEl = infoRoot.get("resource")
        if (resEl == null || !resEl.isJsonArray) {
            return ResourcePlanResult.Rejected(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
        }
        val resArr = resEl.asJsonArray
        if (resArr.size() == 0 || !resArr[0].isJsonObject) {
            return ResourcePlanResult.Rejected(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
        }
        val resObj = resArr[0].asJsonObject
        if (resObj.entrySet().isEmpty()) {
            return ResourcePlanResult.Rejected(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
        }

        val rawResCid = resObj.get("copyrightId")
        if (rawResCid != null && !rawResCid.isJsonNull &&
            !(rawResCid.isJsonPrimitive && rawResCid.asString.trim().isEmpty())
        ) {
            val resCid = normalizeMiguId(rawResCid)
            if (resCid == null || resCid != validId.copyrightId) {
                return ResourcePlanResult.Rejected(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
            }
        }
        val rawResCnt = resObj.get("contentId")
        if (rawResCnt != null && !rawResCnt.isJsonNull &&
            !(rawResCnt.isJsonPrimitive && rawResCnt.asString.trim().isEmpty())
        ) {
            val resCnt = normalizeMiguId(rawResCnt)
            if (resCnt == null || resCnt != validId.contentId) {
                return ResourcePlanResult.Rejected(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
            }
        }

        if (hasInvalidDurationField(resObj)) {
            return ResourcePlanResult.Rejected(SourceOutcomeCategory.URL_EMPTY_OR_INVALID)
        }
        val resDurMs = MusicUnblockEngine.parseDurationFromJson(
            resObj,
            "duration",
            "length",
            "songTime",
            "timeLength",
            "playTime"
        )

        when (inspectObjectFlags(resObj)) {
            FlagState.RESTRICTED ->
                return ResourcePlanResult.Rejected(SourceOutcomeCategory.UNAUTHORIZED_OR_NOT_FOUND, resDurMs)
            FlagState.INVALID ->
                return ResourcePlanResult.Rejected(SourceOutcomeCategory.URL_EMPTY_OR_INVALID, resDurMs)
            FlagState.CLEAR -> Unit
        }

        val searchResourceConflictWithoutTarget =
            expectedDurationMs == 0L &&
                searchDurationMs > 0L &&
                resDurMs > 0L &&
                abs(resDurMs - searchDurationMs) > MusicUnblockEngine.MIGU_MAX_DURATION_DIFF_MS
        if (MusicUnblockEngine.isMiguKnownDurationMismatch(expectedDurationMs, resDurMs, searchDurationMs) ||
            searchResourceConflictWithoutTarget
        ) {
            return ResourcePlanResult.Rejected(SourceOutcomeCategory.AUDIO_REJECTED_DURATION, resDurMs)
        }

        fun extractFormatsArray(key: String): Pair<Boolean, JsonArray?> {
            val el = resObj.get(key) ?: return true to null
            if (el.isJsonNull) return true to null
            if (!el.isJsonArray) return false to null
            return true to el.asJsonArray
        }

        val (newValid, newFormats) = extractFormatsArray("newRateFormats")
        val (oldValid, oldFormats) = extractFormatsArray("rateFormats")
        if (!newValid || !oldValid) {
            return ResourcePlanResult.Rejected(SourceOutcomeCategory.URL_EMPTY_OR_INVALID, resDurMs)
        }

        var pqSize = 0L
        var hqSize = 0L
        var validFormatEntryCount = 0
        val formatCandidates = ArrayList<CandidateUrl>()
        val seenUrls = LinkedHashSet<String>()

        for (arr in listOfNotNull(newFormats, oldFormats)) {
            for (i in arr.size() - 1 downTo 0) {
                val itemEl = arr[i]
                if (itemEl == null || !itemEl.isJsonObject) {
                    return ResourcePlanResult.Rejected(SourceOutcomeCategory.URL_EMPTY_OR_INVALID, resDurMs)
                }
                val f = itemEl.asJsonObject
                val fmtType = f.get("formatType")?.takeIf { it.isJsonPrimitive }?.asString?.trim()
                    ?.uppercase(Locale.ROOT).orEmpty()
                val fileType = (
                    f.get("fileType")?.takeIf { it.isJsonPrimitive }?.asString?.trim()?.takeIf { it.isNotEmpty() }
                        ?: f.get("androidFileType")?.takeIf { it.isJsonPrimitive }?.asString?.trim()?.takeIf { it.isNotEmpty() }
                        ?: f.get("format")?.takeIf { it.isJsonPrimitive }?.asString?.trim()
                    ).orEmpty()

                var parsedSize = 0L
                for (sizeKey in listOf("androidSize", "size", "iosSize")) {
                    val (sizeOk, sizeVal) = parseNonNegativeNumberField(f.get(sizeKey))
                    if (!sizeOk) {
                        return ResourcePlanResult.Rejected(SourceOutcomeCategory.URL_EMPTY_OR_INVALID, resDurMs)
                    }
                    if (sizeVal != null && sizeVal > 0.0 && parsedSize == 0L) {
                        parsedSize = sizeVal.roundToLong()
                    }
                }
                if (fmtType == "PQ" && parsedSize > 0L && pqSize == 0L) pqSize = parsedSize
                if (fmtType == "HQ" && parsedSize > 0L && hqSize == 0L) hqSize = parsedSize

                val rawPath = (
                    f.get("androidUrl")?.takeIf { it.isJsonPrimitive }?.asString?.trim()?.takeIf { it.isNotEmpty() }
                        ?: f.get("url")?.takeIf { it.isJsonPrimitive }?.asString?.trim()
                    ).orEmpty()

                if (rawPath.isNotEmpty() || fmtType.isNotEmpty() || fileType.isNotEmpty() || parsedSize > 0L) {
                    validFormatEntryCount++
                }

                if (rawPath.isEmpty()) continue
                val finalUrl = rawPath.replace(Regex("^ftp://[^/]+", RegexOption.IGNORE_CASE), "https://freetyst.nf.migu.cn")
                if (!finalUrl.startsWith("http://", ignoreCase = true) &&
                    !finalUrl.startsWith("https://", ignoreCase = true)
                ) {
                    continue
                }
                if (seenUrls.add(finalUrl)) {
                    formatCandidates.add(
                        CandidateUrl(
                            url = finalUrl,
                            kind = CandidateKind.FORMAT,
                            declaredFormatType = fmtType,
                            expectedSize = parsedSize
                        )
                    )
                }
            }
        }

        if (validFormatEntryCount == 0) {
            return ResourcePlanResult.Rejected(SourceOutcomeCategory.URL_EMPTY_OR_INVALID, resDurMs)
        }

        val guestUrl = buildGuestListenUrl(validId)
        val allCandidates = ArrayList<CandidateUrl>(formatCandidates.size + 1)
        allCandidates.addAll(formatCandidates)
        if (seenUrls.add(guestUrl)) {
            allCandidates.add(
                CandidateUrl(
                    url = guestUrl,
                    kind = CandidateKind.GUEST_LISTEN,
                    declaredFormatType = "PQ",
                    expectedSize = pqSize
                )
            )
        }

        return ResourcePlanResult.Ok(
            PlaybackPlan(
                trackId = validId,
                resolvedDurationMs = if (resDurMs > 0L) resDurMs else searchDurationMs,
                pqSize = pqSize,
                hqSize = hqSize,
                candidates = allCandidates
            )
        )
    }

    fun resolveMappedBitrateBps(
        probedTotalBytes: Long?,
        pqSize: Long,
        hqSize: Long,
        candidate: CandidateUrl
    ): Int {
        if (probedTotalBytes != null && probedTotalBytes > 0L) {
            if (hqSize > 0L && abs(probedTotalBytes - hqSize) <= maxOf(4096L, hqSize * 3L / 100L)) {
                return MIGU_HQ_BITRATE_BPS
            }
            if (pqSize > 0L && abs(probedTotalBytes - pqSize) <= maxOf(4096L, pqSize * 3L / 100L)) {
                return MIGU_PQ_BITRATE_BPS
            }
        }
        if (candidate.kind == CandidateKind.FORMAT) {
            return when (candidate.declaredFormatType) {
                "PQ" -> MIGU_PQ_BITRATE_BPS
                "HQ" -> MIGU_HQ_BITRATE_BPS
                "SQ", "ZQ", "ZQ24", "Z3D" -> 999_000
                "LQ" -> 64_000
                else -> 0
            }
        }
        return 0
    }
}
