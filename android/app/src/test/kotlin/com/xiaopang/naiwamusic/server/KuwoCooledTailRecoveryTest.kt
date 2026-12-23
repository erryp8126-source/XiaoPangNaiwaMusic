package com.xiaopang.naiwamusic.server

import com.xiaopang.naiwamusic.server.MusicUnblockEngine.Companion.SourceOutcomeCategory
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class KuwoCooledTailRecoveryTest {

    private fun jsonResp(req: Request, code: Int, body: String): Response =
        Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(code)
            .message(if (code in 200..299) "OK" else "ERR")
            .body(body.toResponseBody("application/json; charset=utf-8".toMediaType()))
            .build()

    private fun audioResp(req: Request, totalBytes: Long): Response =
        Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(206)
            .message("Partial Content")
            .header("Content-Type", "audio/mpeg")
            .header("Content-Range", "bytes 0-1/$totalBytes")
            .body(byteArrayOf(0x49, 0x44).toResponseBody("audio/mpeg".toMediaType()))
            .build()

    private fun htmlResp(req: Request, body: String = "<html>notice</html>"): Response =
        Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(200)
            .message("OK")
            .header("Content-Type", "text/html")
            .body(body.toResponseBody("text/html; charset=utf-8".toMediaType()))
            .build()

    private fun kuwoItem(rid: String, name: String, artist: String, durationSec: Int?): String =
        if (durationSec == null) {
            """{"MUSICRID":"MUSIC_$rid","SONGNAME":"$name","ARTIST":"$artist"}"""
        } else {
            """{"MUSICRID":"MUSIC_$rid","SONGNAME":"$name","ARTIST":"$artist","DURATION":"$durationSec"}"""
        }

    private fun kuwoSearchJson(items: List<String>): String =
        """{"abslist":[${items.joinToString(",")}]}"""

    private fun makeEngine(
        nowMs: AtomicLong,
        raceTimeoutMs: Long? = null,
        textHttpExecutor: (Request) -> Response,
        probeExecutor: (Request) -> Response
    ): MusicUnblockEngine {
        val engine = MusicUnblockEngine(
            clockMs = { nowMs.get() },
            customProbeExecutor = probeExecutor
        )
        engine.configureSourceDiagnosticsTesting(
            textHttpExecutor = textHttpExecutor,
            raceTimeoutMs = raceTimeoutMs,
            gdRetryDelayMs = 0L
        )
        return engine
    }

    private fun coolSharedGdTransport(engine: MusicUnblockEngine) {
        engine.healthTracker.recordGdConnection(false)
        engine.healthTracker.recordGdConnection(false)
        assertTrue(engine.healthTracker.isCoolingDown("pyncmd"))
        assertTrue(engine.healthTracker.isCoolingDown("gdmusic"))
    }

    private fun coolPyncmdAndGdIndividually(engine: MusicUnblockEngine) {
        engine.healthTracker.recordFailure("pyncmd")
        engine.healthTracker.recordFailure("pyncmd")
        engine.healthTracker.recordFailure("gdmusic")
        engine.healthTracker.recordFailure("gdmusic")
        assertTrue(engine.healthTracker.isCoolingDown("pyncmd"))
        assertTrue(engine.healthTracker.isCoolingDown("gdmusic"))
    }

    private fun noiseItems(prefix: String, count: Int): List<String> =
        (1..count).map { idx -> kuwoItem("${prefix}$idx", "无关歌曲$idx", "无关歌手$idx", 210) }

    @Test
    fun sameInputContrastRecoversStrictTailOnlyWhenSharedGdCoolingDown() {
        // Shape inspired by R110 560780790 (Canon in D / Johann Pachelbel): 1 head hard-reject + noise, valid match at #12.
        // Note: offline mock hit only proves coordinator/engine logic, NOT live-device gain.
        val items = listOf(kuwoItem("101", "Canon in D", "Johann Pachelbel", 245)) +
            noiseItems("2", 10) +
            listOf(kuwoItem("112", "Canon in D", "Johann Pachelbel", 245))
        assertEquals(12, items.size)

        // 1) Shared GD NOT cooled -> rn=8, fails, expand=0, tailProbe=0, tailWin=0
        run {
            val rnSeen = CopyOnWriteArrayList<String>()
            val probed = CopyOnWriteArrayList<String>()
            val engine = makeEngine(
                nowMs = AtomicLong(1_000_000L),
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("search.kuwo.cn") -> {
                            rnSeen.add(req.url.queryParameter("rn").orEmpty())
                            jsonResp(req, 200, kuwoSearchJson(items))
                        }
                        url.contains("antiserver.kuwo.cn") -> {
                            val rid = req.url.queryParameter("rid").orEmpty()
                            probed.add(rid)
                            jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                        }
                        else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                    }
                },
                probeExecutor = { req ->
                    if (req.url.toString().contains("kw_112.mp3")) audioResp(req, 10_240_000L)
                    else audioResp(req, 181_521L)
                }
            )
            assertNull(
                engine.unblock(
                    "560780790", "Canon in D", "Johann Pachelbel", listOf("kuwo"), 245_000L,
                    allowHardRejectExtension = true
                )
            )
            assertEquals(listOf("8"), rnSeen.toList())
            assertEquals(listOf("101"), probed.toList())
            assertEquals(0L, engine.getKuwoCooledTailSearchExpandCount())
            assertEquals(0L, engine.getKuwoCooledTailProbeCount())
            assertEquals(0L, engine.getKuwoCooledTailWinCount())
        }

        // 2) Both shared-transport cooldown AND individual pyncmd+gdmusic cooldown recover #12 in ONE rn=20 search
        for (mode in listOf("shared_transport", "individual")) {
            val rnSeen = CopyOnWriteArrayList<String>()
            val probed = CopyOnWriteArrayList<String>()
            val gdCalls = AtomicInteger(0)
            val engine = makeEngine(
                nowMs = AtomicLong(2_000_000L),
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("search.kuwo.cn") -> {
                            rnSeen.add(req.url.queryParameter("rn").orEmpty())
                            jsonResp(req, 200, kuwoSearchJson(items))
                        }
                        url.contains("antiserver.kuwo.cn") -> {
                            val rid = req.url.queryParameter("rid").orEmpty()
                            probed.add(rid)
                            jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                        }
                        url.contains("gdmusic") || url.contains("pyncmd") -> {
                            gdCalls.incrementAndGet()
                            jsonResp(req, 429, "{}")
                        }
                        else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                    }
                },
                probeExecutor = { req ->
                    if (req.url.toString().contains("kw_112.mp3")) audioResp(req, 10_240_000L)
                    else audioResp(req, 181_521L)
                }
            )
            if (mode == "shared_transport") coolSharedGdTransport(engine) else coolPyncmdAndGdIndividually(engine)

            val res = engine.unblock(
                "560780790", "Canon in D", "Johann Pachelbel", listOf("pyncmd", "gdmusic", "kuwo"), 245_000L,
                allowHardRejectExtension = true
            )
            assertNotNull("mode=$mode", res)
            assertEquals("mode=$mode", "https://cdn.example.org/kw_112.mp3", res!!.url)
            assertEquals("mode=$mode", listOf("20"), rnSeen.toList())
            assertEquals("mode=$mode", listOf("101", "112"), probed.toList())
            assertEquals("mode=$mode", 0, gdCalls.get())
            assertTrue("mode=$mode pyncmd stays cooled", engine.healthTracker.isCoolingDown("pyncmd"))
            assertTrue("mode=$mode gdmusic stays cooled", engine.healthTracker.isCoolingDown("gdmusic"))
            assertEquals("mode=$mode", 1L, engine.getKuwoCooledTailSearchExpandCount())
            assertEquals("mode=$mode", 1L, engine.getKuwoCooledTailProbeCount())
            assertEquals("mode=$mode", 1L, engine.getKuwoCooledTailWinCount())
            assertEquals("mode=$mode", 0, engine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.hardRejectExtensionProbes)
        }
    }

    @Test
    fun headEightAndHeadRankFourAlwaysBeatTailCandidatesAndCappedAtFiveProbes() {
        // 1) Head #1 succeeds -> tail never probed
        run {
            val items = listOf(kuwoItem("201", "Canon in D", "Johann Pachelbel", 245)) +
                noiseItems("3", 8) +
                listOf(kuwoItem("210", "Canon in D", "Johann Pachelbel", 245))
            val probed = CopyOnWriteArrayList<String>()
            val engine = makeEngine(
                nowMs = AtomicLong(3_000_000L),
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(items))
                        url.contains("antiserver.kuwo.cn") -> {
                            val rid = req.url.queryParameter("rid").orEmpty()
                            probed.add(rid)
                            jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                        }
                        else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                    }
                },
                probeExecutor = { req -> audioResp(req, 10_240_000L) }
            )
            coolSharedGdTransport(engine)
            val res = engine.unblock("560780790", "Canon in D", "Johann Pachelbel", listOf("kuwo"), 245_000L, allowHardRejectExtension = true)
            assertEquals("https://cdn.example.org/kw_201.mp3", res?.url)
            assertEquals(listOf("201"), probed.toList())
            assertEquals(0L, engine.getKuwoCooledTailProbeCount())
            assertEquals(0L, engine.getKuwoCooledTailWinCount())
        }

        // 2) Head has 3 hard-rejects + strict head #4 + strict tail #11 -> head #4 wins BEFORE tail #11
        run {
            val items = listOf(
                kuwoItem("301", "Canon in D", "Johann Pachelbel", 245),
                kuwoItem("302", "Canon in D", "Johann Pachelbel", 245),
                kuwoItem("303", "Canon in D", "Johann Pachelbel", 245),
                kuwoItem("304", "Canon in D", "Johann Pachelbel", 245)
            ) + noiseItems("4", 6) + listOf(kuwoItem("311", "Canon in D", "Johann Pachelbel", 245))
            val probed = CopyOnWriteArrayList<String>()
            val engine = makeEngine(
                nowMs = AtomicLong(3_100_000L),
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(items))
                        url.contains("antiserver.kuwo.cn") -> {
                            val rid = req.url.queryParameter("rid").orEmpty()
                            probed.add(rid)
                            jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                        }
                        else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                    }
                },
                probeExecutor = { req ->
                    val u = req.url.toString()
                    if (u.contains("kw_304.mp3") || u.contains("kw_311.mp3")) audioResp(req, 10_240_000L)
                    else audioResp(req, 181_521L)
                }
            )
            coolSharedGdTransport(engine)
            val res = engine.unblock("560780790", "Canon in D", "Johann Pachelbel", listOf("kuwo"), 245_000L, allowHardRejectExtension = true)
            assertEquals("https://cdn.example.org/kw_304.mp3", res?.url)
            assertEquals(listOf("301", "302", "303", "304"), probed.toList())
            assertEquals(0L, engine.getKuwoCooledTailProbeCount())
            assertEquals(0L, engine.getKuwoCooledTailWinCount())
        }

        // 3) Head has 3 hard-rejects + NO valid head 4..8 + strict tail #12 -> extension picks tail #12 (probe #4)
        run {
            val items = listOf(
                kuwoItem("351", "Canon in D", "Johann Pachelbel", 245),
                kuwoItem("352", "Canon in D", "Johann Pachelbel", 245),
                kuwoItem("353", "Canon in D", "Johann Pachelbel", 245)
            ) + noiseItems("5", 8) + listOf(kuwoItem("362", "Canon in D", "Johann Pachelbel", 245))
            val probed = CopyOnWriteArrayList<String>()
            val engine = makeEngine(
                nowMs = AtomicLong(3_200_000L),
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(items))
                        url.contains("antiserver.kuwo.cn") -> {
                            val rid = req.url.queryParameter("rid").orEmpty()
                            probed.add(rid)
                            jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                        }
                        else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                    }
                },
                probeExecutor = { req ->
                    if (req.url.toString().contains("kw_362.mp3")) audioResp(req, 10_240_000L)
                    else audioResp(req, 181_521L)
                }
            )
            coolSharedGdTransport(engine)
            val res = engine.unblock("560780790", "Canon in D", "Johann Pachelbel", listOf("kuwo"), 245_000L, allowHardRejectExtension = true)
            assertEquals("https://cdn.example.org/kw_362.mp3", res?.url)
            assertEquals(listOf("351", "352", "353", "362"), probed.toList())
            assertEquals(1L, engine.getKuwoCooledTailProbeCount())
            assertEquals(1L, engine.getKuwoCooledTailWinCount())
            assertEquals(1, engine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.hardRejectExtensionProbes)
        }

        // 4) Hard cap strictly 3 + 2 = 5 unique probes even with 12 strict tail items
        for (headCount in listOf(1, 3)) {
            val head = (1..headCount).map { kuwoItem("40$it", "Canon in D", "Johann Pachelbel", 245) }
            val pad = noiseItems("6", 8 - headCount)
            val tail = (1..12).map { kuwoItem("5${it.toString().padStart(2, '0')}", "Canon in D", "Johann Pachelbel", 245) }
            val items = head + pad + tail
            val searchCount = AtomicInteger(0)
            val probed = CopyOnWriteArrayList<String>()
            val engine = makeEngine(
                nowMs = AtomicLong(3_300_000L + headCount * 1000L),
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("search.kuwo.cn") -> {
                            searchCount.incrementAndGet()
                            jsonResp(req, 200, kuwoSearchJson(items))
                        }
                        url.contains("antiserver.kuwo.cn") -> {
                            val rid = req.url.queryParameter("rid").orEmpty()
                            probed.add(rid)
                            jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                        }
                        else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                    }
                },
                probeExecutor = { req -> audioResp(req, 181_521L) }
            )
            coolSharedGdTransport(engine)
            assertNull(engine.unblock("560780790", "Canon in D", "Johann Pachelbel", listOf("kuwo"), 245_000L, allowHardRejectExtension = true))
            assertEquals("headCount=$headCount", 1, searchCount.get())
            assertEquals("headCount=$headCount", 5, probed.size)
            assertEquals("headCount=$headCount", 5, probed.toSet().size)
            assertEquals("headCount=$headCount", 2, engine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.hardRejectExtensionProbes)
            assertEquals("headCount=$headCount", (5 - headCount).toLong(), engine.getKuwoCooledTailProbeCount())
            assertEquals("headCount=$headCount", 0L, engine.getKuwoCooledTailWinCount())
        }
    }

    @Test
    fun headZeroUsablePreservesSecondarySearchWithoutSeenKeysSwallowingTailRid() {
        // Head 1..8 has zero matching items; item #11 in round-1 rn=20 shares RID 611 with secondary search winner.
        val round1 = noiseItems("7", 10) + listOf(kuwoItem("611", "Canon in D", "Johann Pachelbel", 245))
        val round2 = listOf(kuwoItem("611", "Canon in D", "Johann Pachelbel", 245))
        val searchUrls = CopyOnWriteArrayList<String>()
        val probed = CopyOnWriteArrayList<String>()
        val engine = makeEngine(
            nowMs = AtomicLong(4_000_000L),
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> {
                        searchUrls.add(url)
                        if (searchUrls.size == 1) jsonResp(req, 200, kuwoSearchJson(round1))
                        else jsonResp(req, 200, kuwoSearchJson(round2))
                    }
                    url.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid").orEmpty()
                        probed.add(rid)
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                    }
                    else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                }
            },
            probeExecutor = { req -> audioResp(req, 10_240_000L) }
        )
        coolSharedGdTransport(engine)
        val res = engine.unblock("560780790", "Canon in D", "Johann Pachelbel", listOf("kuwo"), 245_000L, allowHardRejectExtension = true)
        assertNotNull(res)
        assertEquals("https://cdn.example.org/kw_611.mp3", res!!.url)
        assertEquals(2, searchUrls.size)
        assertTrue(searchUrls[0].contains("rn=20"))
        assertEquals(listOf("611"), probed.toList())
        assertTrue(engine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.secondarySearchAttempted)
        assertEquals(0L, engine.getKuwoCooledTailProbeCount())
    }

    @Test
    fun tailRejectsDupRidWrongVersionMovementMismatchWrongArtistMissingDurationTrialNoticeAndRejectedUrl() {
        val badTailCandidates = listOf(
            "dup_head_rid" to kuwoItem("701", "月光奏鸣曲 第一乐章", "Noble Music Project", 316),
            "live" to kuwoItem("711", "月光奏鸣曲 第一乐章 (Live)", "Noble Music Project", 316),
            "accompaniment" to kuwoItem("712", "月光奏鸣曲 第一乐章 (伴奏)", "Noble Music Project", 316),
            "movement_mismatch" to kuwoItem("713", "月光奏鸣曲 第二乐章", "Noble Music Project", 316),
            "wrong_artist" to kuwoItem("714", "月光奏鸣曲 第一乐章", "Other Pianist", 316),
            "blank_artist" to kuwoItem("715", "月光奏鸣曲 第一乐章", "", 316),
            "unknown_artist" to kuwoItem("716", "月光奏鸣曲 第一乐章", "未知歌手", 316),
            "duration_drift" to kuwoItem("717", "月光奏鸣曲 第一乐章", "Noble Music Project", 345),
            "duration_zero" to kuwoItem("718", "月光奏鸣曲 第一乐章", "Noble Music Project", 0),
            "duration_missing" to kuwoItem("719", "月光奏鸣曲 第一乐章", "Noble Music Project", null)
        )
        val items = listOf(kuwoItem("701", "月光奏鸣曲 第一乐章", "Noble Music Project", 316)) +
            noiseItems("8", 7) +
            badTailCandidates.map { it.second }
        val probed = CopyOnWriteArrayList<String>()
        val engine = makeEngine(
            nowMs = AtomicLong(5_000_000L),
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(items))
                    url.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid").orEmpty()
                        probed.add(rid)
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                    }
                    else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                }
            },
            probeExecutor = { req ->
                if (req.url.toString().contains("kw_701.mp3")) audioResp(req, 181_521L)
                else audioResp(req, 13_631_488L)
            }
        )
        coolSharedGdTransport(engine)
        assertNull(
            engine.unblock("1442253642", "月光奏鸣曲 第一乐章", "Noble Music Project", listOf("kuwo"), 316_160L, allowHardRejectExtension = true)
        )
        assertEquals(listOf("701"), probed.toList())
        assertEquals(0L, engine.getKuwoCooledTailProbeCount())

        // Tail item with notice (text/html) or trial (181KB) or rejectedUrl must NOT win
        val rejectedUrl = "https://cdn.example.org/kw_792.mp3"
        val audioGuardItems = listOf(kuwoItem("791", "Canon in D", "Johann Pachelbel", 245)) +
            noiseItems("9", 7) +
            listOf(
                kuwoItem("792", "Canon in D", "Johann Pachelbel", 245),
                kuwoItem("793", "Canon in D", "Johann Pachelbel", 245),
                kuwoItem("794", "Canon in D", "Johann Pachelbel", 245)
            )
        val audioProbed = CopyOnWriteArrayList<String>()
        val audioEngine = makeEngine(
            nowMs = AtomicLong(5_200_000L),
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(audioGuardItems))
                    url.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid").orEmpty()
                        audioProbed.add(rid)
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                    }
                    else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                }
            },
            probeExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("kw_793.mp3") -> htmlResp(req)
                    else -> audioResp(req, 181_521L)
                }
            }
        )
        coolSharedGdTransport(audioEngine)
        assertNull(
            audioEngine.unblock(
                "560780790", "Canon in D", "Johann Pachelbel", listOf("kuwo"), 245_000L,
                rejectedUrl = rejectedUrl,
                allowHardRejectExtension = true
            )
        )
        assertTrue("792 rejectedUrl skipped", audioProbed.contains("792"))
        assertEquals(0L, audioEngine.getKuwoCooledTailWinCount())
    }

    @Test
    fun gatesBlockExpansionOnPartialCooldownManualForceRefreshBgSkipProbeBadMetaAndLowBudget() {
        val items = listOf(kuwoItem("801", "Canon in D", "Johann Pachelbel", 245)) +
            noiseItems("1", 7) +
            listOf(kuwoItem("809", "Canon in D", "Johann Pachelbel", 245))
        data class Case(
            val name: String,
            val songName: String = "Canon in D",
            val artists: String = "Johann Pachelbel",
            val expectedDurationMs: Long = 245_000L,
            val allowExt: Boolean = true,
            val forceRefresh: Boolean = false,
            val skipProbe: Boolean = false,
            val handoffEpoch: Long? = null,
            val coolMode: String = "both",
            val raceTimeoutMs: Long? = null
        )
        val cases = listOf(
            Case("only_pyncmd_cooled", coolMode = "pyncmd"),
            Case("only_gdmusic_cooled", coolMode = "gdmusic"),
            Case("manual_no_ext", allowExt = false),
            Case("force_refresh", forceRefresh = true),
            Case("bg_preload", handoffEpoch = 99L),
            Case("skip_probe", skipProbe = true),
            Case("blank_title", songName = ""),
            Case("blank_artist", artists = ""),
            Case("unknown_artist", artists = "Unknown Artist"),
            Case("no_duration", expectedDurationMs = 0L),
            Case("short_duration", expectedDurationMs = 45_000L),
            Case("low_budget", raceTimeoutMs = MusicUnblockEngine.MIN_KUWO_COOLED_TAIL_SEARCH_BUDGET_MS - 1L)
        )
        for (c in cases) {
            val candArtist = if (c.name == "unknown_artist") "Unknown Artist" else "Johann Pachelbel"
            val candDurSec = if (c.name == "short_duration") 45 else 245
            val caseItems = listOf(kuwoItem("801", "Canon in D", candArtist, candDurSec)) +
                noiseItems("1", 7) +
                listOf(kuwoItem("809", "Canon in D", candArtist, candDurSec))
            val rnSeen = CopyOnWriteArrayList<String>()
            val engine = makeEngine(
                nowMs = AtomicLong(6_000_000L),
                raceTimeoutMs = c.raceTimeoutMs,
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("search.kuwo.cn") -> {
                            rnSeen.add(req.url.queryParameter("rn").orEmpty())
                            jsonResp(req, 200, kuwoSearchJson(caseItems))
                        }
                        url.contains("antiserver.kuwo.cn") -> {
                            val rid = req.url.queryParameter("rid").orEmpty()
                            jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                        }
                        else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                    }
                },
                probeExecutor = { req -> audioResp(req, 10_000L) }
            )
            when (c.coolMode) {
                "both" -> coolSharedGdTransport(engine)
                "pyncmd" -> { engine.healthTracker.recordFailure("pyncmd"); engine.healthTracker.recordFailure("pyncmd") }
                "gdmusic" -> { engine.healthTracker.recordFailure("gdmusic"); engine.healthTracker.recordFailure("gdmusic") }
            }
            engine.unblock(
                songId = "560780790",
                songName = c.songName,
                artists = c.artists,
                enabledSources = listOf("kuwo"),
                expectedDurationMs = c.expectedDurationMs,
                skipProbe = c.skipProbe,
                forceRefresh = c.forceRefresh,
                allowHardRejectExtension = c.allowExt,
                speculativePrefetchHandoffEpoch = c.handoffEpoch
            )
            assertEquals("case=${c.name} rn=$rnSeen", listOf("8"), rnSeen.toList())
            assertEquals("case=${c.name} expand", 0L, engine.getKuwoCooledTailSearchExpandCount())
            assertEquals("case=${c.name} tailProbe", 0L, engine.getKuwoCooledTailProbeCount())
        }
    }

    @Test
    fun transientErrorsCancelAndPostHeadLowBudgetStopTailProbingAndKeepConcurrencyAndCooldown() {
        val items = listOf(kuwoItem("901", "Canon in D", "Johann Pachelbel", 245)) +
            noiseItems("2", 7) +
            listOf(
                kuwoItem("909", "Canon in D", "Johann Pachelbel", 245),
                kuwoItem("910", "Canon in D", "Johann Pachelbel", 245)
            )

        // 1) Transient errors on head (#901) prevent tail probing completely
        for (mode in listOf("timeout", "network", "429", "403", "empty")) {
            val probed = CopyOnWriteArrayList<String>()
            val engine = makeEngine(
                nowMs = AtomicLong(7_000_000L),
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(items))
                        url.contains("antiserver.kuwo.cn") -> {
                            val rid = req.url.queryParameter("rid").orEmpty()
                            probed.add(rid)
                            when (mode) {
                                "timeout" -> throw SocketTimeoutException("fake timeout")
                                "network" -> throw ConnectException("fake connect fail")
                                "429" -> jsonResp(req, 429, "{}")
                                "403" -> jsonResp(req, 403, "{}")
                                else -> jsonResp(req, 200, """{"url":""}""")
                            }
                        }
                        else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                    }
                },
                probeExecutor = { req -> audioResp(req, 10_240_000L) }
            )
            coolSharedGdTransport(engine)
            assertNull("mode=$mode", engine.unblock("560780790", "Canon in D", "Johann Pachelbel", listOf("kuwo"), 245_000L, allowHardRejectExtension = true))
            assertEquals("mode=$mode", listOf("901"), probed.toList())
            assertEquals("mode=$mode", 0L, engine.getKuwoCooledTailProbeCount())
        }

        // 2) First tail probe returns 429 -> stops immediately before #910
        run {
            val probed = CopyOnWriteArrayList<String>()
            val engine = makeEngine(
                nowMs = AtomicLong(7_100_000L),
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(items))
                        url.contains("antiserver.kuwo.cn") -> {
                            val rid = req.url.queryParameter("rid").orEmpty()
                            probed.add(rid)
                            if (rid == "909") jsonResp(req, 429, "{}")
                            else jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                        }
                        else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                    }
                },
                probeExecutor = { req ->
                    if (req.url.toString().contains("kw_910.mp3")) audioResp(req, 10_240_000L)
                    else audioResp(req, 181_521L)
                }
            )
            coolSharedGdTransport(engine)
            assertNull(engine.unblock("560780790", "Canon in D", "Johann Pachelbel", listOf("kuwo"), 245_000L, allowHardRejectExtension = true))
            assertEquals(listOf("901", "909"), probed.toList())
            assertEquals(1L, engine.getKuwoCooledTailProbeCount())
            assertEquals(0L, engine.getKuwoCooledTailWinCount())
        }

        // 3) Budget drops below MIN_KUWO_EXTENSION_BUDGET_MS after head #901 -> skips tail
        run {
            val now = AtomicLong(7_200_000L)
            val probed = CopyOnWriteArrayList<String>()
            val engine = makeEngine(
                nowMs = now,
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(items))
                        url.contains("antiserver.kuwo.cn") -> {
                            val rid = req.url.queryParameter("rid").orEmpty()
                            probed.add(rid)
                            if (rid == "901") {
                                now.addAndGet(MusicUnblockEngine.TOTAL_UNBLOCK_TIMEOUT_MS - MusicUnblockEngine.MIN_KUWO_EXTENSION_BUDGET_MS + 50L)
                            }
                            jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                        }
                        else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                    }
                },
                probeExecutor = { req -> audioResp(req, 181_521L) }
            )
            coolSharedGdTransport(engine)
            assertNull(engine.unblock("560780790", "Canon in D", "Johann Pachelbel", listOf("kuwo"), 245_000L, allowHardRejectExtension = true))
            assertEquals(listOf("901"), probed.toList())
            assertEquals(0L, engine.getKuwoCooledTailProbeCount())
        }

        // 4) Cancel after head #901 -> no tail probe
        run {
            val cancelled = AtomicBoolean(false)
            val probed = CopyOnWriteArrayList<String>()
            val engine = makeEngine(
                nowMs = AtomicLong(7_300_000L),
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(items))
                        url.contains("antiserver.kuwo.cn") -> {
                            val rid = req.url.queryParameter("rid").orEmpty()
                            probed.add(rid)
                            if (rid == "901") cancelled.set(true)
                            jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                        }
                        else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                    }
                },
                probeExecutor = { req -> audioResp(req, 181_521L) }
            )
            coolSharedGdTransport(engine)
            assertNull(
                engine.unblock(
                    "560780790", "Canon in D", "Johann Pachelbel", listOf("kuwo"), 245_000L,
                    isCancelled = { cancelled.get() },
                    allowHardRejectExtension = true
                )
            )
            assertEquals(listOf("901"), probed.toList())
            assertEquals(0L, engine.getKuwoCooledTailProbeCount())
        }

        // 5) Concurrency stays <= MAX_CONCURRENT_SOURCES (2) with pyncmd/gdmusic cooled & skipped
        run {
            val activeWorkers = AtomicInteger(0)
            val maxWorkers = AtomicInteger(0)
            val engine = makeEngine(
                nowMs = AtomicLong(7_400_000L),
                textHttpExecutor = { req ->
                    val cur = activeWorkers.incrementAndGet()
                    maxWorkers.accumulateAndGet(cur, ::maxOf)
                    try {
                        val url = req.url.toString()
                        when {
                            url.contains("search.kuwo.cn") -> {
                                Thread.sleep(20L)
                                jsonResp(req, 200, kuwoSearchJson(items))
                            }
                            url.contains("antiserver.kuwo.cn") -> {
                                val rid = req.url.queryParameter("rid").orEmpty()
                                jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                            }
                            url.contains("migu.cn") -> {
                                Thread.sleep(30L)
                                jsonResp(req, 200, """{"songResultData":{"result":[]}}""")
                            }
                            else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                        }
                    } finally {
                        activeWorkers.decrementAndGet()
                    }
                },
                probeExecutor = { req ->
                    if (req.url.toString().contains("kw_909.mp3")) audioResp(req, 10_240_000L)
                    else audioResp(req, 181_521L)
                }
            )
            coolSharedGdTransport(engine)
            val res = engine.unblock(
                "560780790", "Canon in D", "Johann Pachelbel",
                listOf("pyncmd", "gdmusic", "kuwo", "migu"), 245_000L,
                allowHardRejectExtension = true
            )
            assertNotNull(res)
            assertEquals("kuwo", res!!.platform)
            assertTrue("maxWorkers=${maxWorkers.get()}", maxWorkers.get() <= MusicUnblockEngine.MAX_CONCURRENT_SOURCES)
            val outcomes = engine.getLastRequestDiagnostics()!!.outcomes
            assertEquals(SourceOutcomeCategory.COOLED_SKIPPED, outcomes["pyncmd"]?.category)
            assertEquals(SourceOutcomeCategory.COOLED_SKIPPED, outcomes["gdmusic"]?.category)
            assertTrue(engine.healthTracker.isCoolingDown("pyncmd"))
            assertTrue(engine.healthTracker.isCoolingDown("gdmusic"))
            assertEquals(1L, engine.getKuwoCooledTailWinCount())
        }
    }

    @Test
    fun r114ProductionRound1SkipProbeComboRecoversStrictRank9AndPreservesUnverifiedNoCacheSemantics() {
        val items = listOf(kuwoItem("1001", "Canon in D", "Johann Pachelbel", 245)) +
            noiseItems("3", 7) +
            listOf(kuwoItem("1009", "Canon in D", "Johann Pachelbel", 245))
        assertEquals(9, items.size)

        // Contrast: skipProbe=true WITHOUT allowPrefetchHandoff must stay rn=8 and fail
        run {
            val rnSeen = CopyOnWriteArrayList<String>()
            val engine = makeEngine(
                nowMs = AtomicLong(8_000_000L),
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("search.kuwo.cn") -> {
                            rnSeen.add(req.url.queryParameter("rn").orEmpty())
                            jsonResp(req, 200, kuwoSearchJson(items))
                        }
                        url.contains("antiserver.kuwo.cn") -> {
                            val rid = req.url.queryParameter("rid").orEmpty()
                            jsonResp(req, 200, """{"url":"https://sycdn.kuwo.cn/kw_$rid.mp3"}""")
                        }
                        else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                    }
                },
                probeExecutor = { req ->
                    if (req.url.toString().contains("kw_1009.mp3")) audioResp(req, 10_240_000L)
                    else audioResp(req, 181_521L)
                }
            )
            coolSharedGdTransport(engine)
            assertNull(
                engine.unblock(
                    songId = "560780790",
                    songName = "Canon in D",
                    artists = "Johann Pachelbel",
                    enabledSources = listOf("kuwo"),
                    expectedDurationMs = 245_000L,
                    skipProbe = true,
                    forceRefresh = false,
                    originalSource = "netease",
                    allowHardRejectExtension = true,
                    allowPrefetchHandoff = false
                )
            )
            assertEquals(listOf("8"), rnSeen.toList())
            assertEquals(0L, engine.getKuwoCooledTailSearchExpandCount())
            assertEquals(0L, engine.getKuwoCooledTailProbeCount())
        }

        // Exact production round-1 combo: sources=kuwo, kuwoAutoExtend=1, autoPrefetchReuse=1, skipProbe=1, refresh=0
        run {
            val rnSeen = CopyOnWriteArrayList<String>()
            val probedRids = CopyOnWriteArrayList<String>()
            val probedUrls = CopyOnWriteArrayList<String>()
            val engine = makeEngine(
                nowMs = AtomicLong(8_100_000L),
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("search.kuwo.cn") -> {
                            rnSeen.add(req.url.queryParameter("rn").orEmpty())
                            jsonResp(req, 200, kuwoSearchJson(items))
                        }
                        url.contains("antiserver.kuwo.cn") -> {
                            val rid = req.url.queryParameter("rid").orEmpty()
                            probedRids.add(rid)
                            jsonResp(req, 200, """{"url":"https://sycdn.kuwo.cn/kw_$rid.mp3"}""")
                        }
                        else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                    }
                },
                probeExecutor = { req ->
                    probedUrls.add(req.url.toString())
                    if (req.url.toString().contains("kw_1009.mp3")) audioResp(req, 10_240_000L)
                    else audioResp(req, 181_521L)
                }
            )
            coolSharedGdTransport(engine)
            val res = engine.unblock(
                songId = "560780790",
                songName = "Canon in D",
                artists = "Johann Pachelbel",
                enabledSources = listOf("kuwo"),
                expectedDurationMs = 245_000L,
                skipProbe = true,
                forceRefresh = false,
                originalSource = "netease",
                allowHardRejectExtension = true,
                allowPrefetchHandoff = true
            )
            assertNotNull(res)
            assertEquals("https://sycdn.kuwo.cn/kw_1009.mp3", res!!.url)
            assertEquals("skipProbe result must stay unverified for frontend post-probe", false, res.verified)
            assertEquals(listOf("20"), rnSeen.toList())
            assertEquals(listOf("1001", "1009"), probedRids.toList())
            assertTrue(probedUrls.any { it.contains("kw_1009.mp3") })
            assertEquals(1L, engine.getKuwoCooledTailSearchExpandCount())
            assertEquals(1L, engine.getKuwoCooledTailProbeCount())
            assertEquals(1L, engine.getKuwoCooledTailWinCount())

            // Must NOT have populated verifiedUrlCache during skipProbe=true
            val searchesBefore = rnSeen.size
            val second = engine.unblock(
                songId = "560780790",
                songName = "Canon in D",
                artists = "Johann Pachelbel",
                enabledSources = listOf("kuwo"),
                expectedDurationMs = 245_000L,
                skipProbe = false,
                forceRefresh = false,
                originalSource = "netease",
                allowHardRejectExtension = true,
                allowPrefetchHandoff = true
            )
            assertNotNull(second)
            assertTrue("Expected cache miss after skipProbe=true", rnSeen.size > searchesBefore)
        }
    }

    @Test
    fun r114TailAlwaysForcesRealAudioProbeOnNonTypicalCdnForPrimaryAndBackupEndpoints() {
        val items = listOf(kuwoItem("1101", "Canon in D", "Johann Pachelbel", 245)) +
            noiseItems("4", 7) +
            listOf(kuwoItem("1109", "Canon in D", "Johann Pachelbel", 245))

        // A) Primary non-typical CDN short 181KB AND backup non-typical CDN text/html -> BOTH actively probed & rejected
        run {
            val probedUrls = CopyOnWriteArrayList<String>()
            val engine = makeEngine(
                nowMs = AtomicLong(8_200_000L),
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(items))
                        url.contains("antiserver.kuwo.cn") -> {
                            val rid = req.url.queryParameter("rid").orEmpty()
                            if (rid == "1101") jsonResp(req, 200, """{"url":"https://sycdn.kuwo.cn/head_1101.mp3"}""")
                            else jsonResp(req, 200, """{"url":"https://other-cdn.example.net/kw_bad_short.mp3"}""")
                        }
                        url.contains("playUrl") -> {
                            val mid = req.url.queryParameter("mid").orEmpty()
                            if (mid == "1109") jsonResp(req, 200, """{"data":{"url":"https://other-cdn.example.net/kw_bad_html.mp3"}}""")
                            else jsonResp(req, 200, """{"data":{"url":""}}""")
                        }
                        else -> jsonResp(req, 200, "{}")
                    }
                },
                probeExecutor = { req ->
                    val u = req.url.toString()
                    probedUrls.add(u)
                    when {
                        u.contains("kw_bad_html.mp3") -> htmlResp(req)
                        else -> audioResp(req, 181_521L)
                    }
                }
            )
            coolSharedGdTransport(engine)
            assertNull(
                engine.unblock(
                    songId = "560780790", songName = "Canon in D", artists = "Johann Pachelbel",
                    enabledSources = listOf("kuwo"), expectedDurationMs = 245_000L,
                    skipProbe = true, originalSource = "netease",
                    allowHardRejectExtension = true, allowPrefetchHandoff = true
                )
            )
            assertTrue("primary non-typical CDN must be probed", probedUrls.any { it.contains("kw_bad_short.mp3") })
            assertTrue("backup non-typical CDN must be probed", probedUrls.any { it.contains("kw_bad_html.mp3") })
            assertEquals(1L, engine.getKuwoCooledTailProbeCount())
            assertEquals(0L, engine.getKuwoCooledTailWinCount())
        }

        // B) Primary non-typical CDN invalid (181KB), backup non-typical CDN valid (10MB) -> backup wins with verified=false
        run {
            val probedUrls = CopyOnWriteArrayList<String>()
            val engine = makeEngine(
                nowMs = AtomicLong(8_300_000L),
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(items))
                        url.contains("antiserver.kuwo.cn") -> {
                            val rid = req.url.queryParameter("rid").orEmpty()
                            if (rid == "1101") jsonResp(req, 200, """{"url":"https://sycdn.kuwo.cn/head_1101.mp3"}""")
                            else jsonResp(req, 200, """{"url":"https://other-cdn.example.net/kw_bad_short.mp3"}""")
                        }
                        url.contains("playUrl") -> {
                            val mid = req.url.queryParameter("mid").orEmpty()
                            if (mid == "1109") jsonResp(req, 200, """{"data":{"url":"https://other-cdn.example.net/kw_good_alt.mp3"}}""")
                            else jsonResp(req, 200, """{"data":{"url":""}}""")
                        }
                        else -> jsonResp(req, 200, "{}")
                    }
                },
                probeExecutor = { req ->
                    val u = req.url.toString()
                    probedUrls.add(u)
                    if (u.contains("kw_good_alt.mp3")) audioResp(req, 10_240_000L)
                    else audioResp(req, 181_521L)
                }
            )
            coolSharedGdTransport(engine)
            val res = engine.unblock(
                songId = "560780790", songName = "Canon in D", artists = "Johann Pachelbel",
                enabledSources = listOf("kuwo"), expectedDurationMs = 245_000L,
                skipProbe = true, originalSource = "netease",
                allowHardRejectExtension = true, allowPrefetchHandoff = true
            )
            assertNotNull(res)
            assertEquals("https://other-cdn.example.net/kw_good_alt.mp3", res!!.url)
            assertEquals(false, res.verified)
            assertTrue(probedUrls.any { it.contains("kw_bad_short.mp3") })
            assertTrue(probedUrls.any { it.contains("kw_good_alt.mp3") })
            assertEquals(1L, engine.getKuwoCooledTailWinCount())
        }

        // C) Suspicious Kuwo notice/audition URL on #9 primary with empty backup -> rejected
        run {
            val engine = makeEngine(
                nowMs = AtomicLong(8_400_000L),
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(items))
                        url.contains("antiserver.kuwo.cn") -> {
                            val rid = req.url.queryParameter("rid").orEmpty()
                            if (rid == "1101") jsonResp(req, 200, """{"url":"https://sycdn.kuwo.cn/head_1101.mp3"}""")
                            else jsonResp(req, 200, """{"url":"https://sycdn.kuwo.cn/audition/notice.mp3"}""")
                        }
                        else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                    }
                },
                probeExecutor = { req -> audioResp(req, 181_521L) }
            )
            coolSharedGdTransport(engine)
            assertNull(
                engine.unblock(
                    songId = "560780790", songName = "Canon in D", artists = "Johann Pachelbel",
                    enabledSources = listOf("kuwo"), expectedDurationMs = 245_000L,
                    skipProbe = true, originalSource = "netease",
                    allowHardRejectExtension = true, allowPrefetchHandoff = true
                )
            )
            assertEquals(0L, engine.getKuwoCooledTailWinCount())
        }

        // D) skipProbe=false with rejectedUrl matching BOTH #9 primary and backup -> rejected
        run {
            val badUrl = "https://other-cdn.example.net/kw_rejected.mp3"
            val engine = makeEngine(
                nowMs = AtomicLong(8_500_000L),
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(items))
                        url.contains("antiserver.kuwo.cn") -> {
                            val rid = req.url.queryParameter("rid").orEmpty()
                            if (rid == "1101") jsonResp(req, 200, """{"url":"https://sycdn.kuwo.cn/head_1101.mp3"}""")
                            else jsonResp(req, 200, """{"url":"$badUrl"}""")
                        }
                        url.contains("playUrl") -> jsonResp(req, 200, """{"data":{"url":"$badUrl"}}""")
                        else -> jsonResp(req, 200, "{}")
                    }
                },
                probeExecutor = { req ->
                    if (req.url.toString().contains("kw_rejected.mp3")) audioResp(req, 10_240_000L)
                    else audioResp(req, 181_521L)
                }
            )
            coolSharedGdTransport(engine)
            assertNull(
                engine.unblock(
                    songId = "560780790", songName = "Canon in D", artists = "Johann Pachelbel",
                    enabledSources = listOf("kuwo"), expectedDurationMs = 245_000L,
                    skipProbe = false, rejectedUrl = badUrl, originalSource = "netease",
                    allowHardRejectExtension = true, allowPrefetchHandoff = true
                )
            )
            assertEquals(0L, engine.getKuwoCooledTailWinCount())
        }
    }

    @Test
    fun r114SkipProbeComboNegativeControlsAndCancelIsolation() {
        val items = listOf(kuwoItem("1201", "Canon in D", "Johann Pachelbel", 245)) +
            noiseItems("5", 7) +
            listOf(kuwoItem("1209", "Canon in D", "Johann Pachelbel", 245))
        data class NegCase(
            val name: String,
            val songId: String = "560780790",
            val sources: List<String> = listOf("kuwo"),
            val originalSource: String = "netease",
            val forceRefresh: Boolean = false,
            val handoffEpoch: Long? = null,
            val rejectedUrl: String? = null,
            val allowExt: Boolean = true
        )
        val cases = listOf(
            NegCase("multi_source", sources = listOf("kuwo", "migu")),
            NegCase("force_refresh", forceRefresh = true),
            NegCase("speculative_epoch", handoffEpoch = 42L),
            NegCase("rejected_url", rejectedUrl = "https://other-cdn.example.net/old.mp3"),
            NegCase("external_origin", originalSource = "external"),
            NegCase("non_numeric_id", songId = "ext_qq_abc"),
            NegCase("no_allow_ext", allowExt = false)
        )
        for (c in cases) {
            val kuwoRns = CopyOnWriteArrayList<String>()
            val engine = makeEngine(
                nowMs = AtomicLong(9_000_000L),
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("search.kuwo.cn") -> {
                            kuwoRns.add(req.url.queryParameter("rn").orEmpty())
                            jsonResp(req, 200, kuwoSearchJson(items))
                        }
                        url.contains("antiserver.kuwo.cn") -> {
                            val rid = req.url.queryParameter("rid").orEmpty()
                            jsonResp(req, 200, """{"url":"https://sycdn.kuwo.cn/kw_$rid.mp3"}""")
                        }
                        url.contains("migu.cn") -> jsonResp(req, 200, """{"songResultData":{"result":[]}}""")
                        else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                    }
                },
                probeExecutor = { req -> audioResp(req, 181_521L) }
            )
            coolSharedGdTransport(engine)
            engine.unblock(
                songId = c.songId,
                songName = "Canon in D",
                artists = "Johann Pachelbel",
                enabledSources = c.sources,
                expectedDurationMs = 245_000L,
                skipProbe = true,
                forceRefresh = c.forceRefresh,
                rejectedUrl = c.rejectedUrl,
                originalSource = c.originalSource,
                allowHardRejectExtension = c.allowExt,
                speculativePrefetchHandoffEpoch = c.handoffEpoch,
                allowPrefetchHandoff = true
            )
            assertEquals("case=${c.name} rn=$kuwoRns", listOf("8"), kuwoRns.toList())
            assertEquals("case=${c.name} expand", 0L, engine.getKuwoCooledTailSearchExpandCount())
            assertEquals("case=${c.name} tailProbe", 0L, engine.getKuwoCooledTailProbeCount())
        }

        // External cancel after head #1201 under skipProbe=true + allowPrefetchHandoff=true stops before tail
        val cancelled = AtomicBoolean(false)
        val probed = CopyOnWriteArrayList<String>()
        val cancelEngine = makeEngine(
            nowMs = AtomicLong(9_100_000L),
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(items))
                    url.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid").orEmpty()
                        probed.add(rid)
                        if (rid == "1201") cancelled.set(true)
                        jsonResp(req, 200, """{"url":"https://sycdn.kuwo.cn/kw_$rid.mp3"}""")
                    }
                    else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                }
            },
            probeExecutor = { req -> audioResp(req, 181_521L) }
        )
        coolSharedGdTransport(cancelEngine)
        assertNull(
            cancelEngine.unblock(
                songId = "560780790", songName = "Canon in D", artists = "Johann Pachelbel",
                enabledSources = listOf("kuwo"), expectedDurationMs = 245_000L,
                skipProbe = true, isCancelled = { cancelled.get() },
                originalSource = "netease",
                allowHardRejectExtension = true, allowPrefetchHandoff = true
            )
        )
        assertEquals(listOf("1201"), probed.toList())
        assertEquals(0L, cancelEngine.getKuwoCooledTailProbeCount())
    }
}
