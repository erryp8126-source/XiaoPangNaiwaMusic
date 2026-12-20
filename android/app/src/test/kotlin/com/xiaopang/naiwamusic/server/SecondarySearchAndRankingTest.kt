package com.xiaopang.naiwamusic.server

import com.google.gson.JsonParser
import com.xiaopang.naiwamusic.server.MusicUnblockEngine.Companion.SourceOutcomeCategory
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.URLDecoder
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger

class SecondarySearchAndRankingTest {

    private fun jsonResp(req: Request, code: Int, body: String): Response =
        Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(code)
            .message(if (code in 200..299) "OK" else "ERR")
            .body(body.toResponseBody("application/json; charset=utf-8".toMediaType()))
            .build()

    private fun validAudioResp(req: Request): Response =
        Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(206)
            .message("Partial Content")
            .header("Content-Type", "audio/mpeg")
            .header("Content-Range", "bytes 0-1/13631488")
            .body(byteArrayOf(0x49, 0x44).toResponseBody("audio/mpeg".toMediaType()))
            .build()

    private fun makeEngine(
        textHttpExecutor: (Request) -> Response,
        probeExecutor: ((Request) -> Response)? = { req -> validAudioResp(req) },
        raceTimeoutMs: Long? = null
    ): MusicUnblockEngine {
        val engine = MusicUnblockEngine(customProbeExecutor = probeExecutor)
        engine.configureSourceDiagnosticsTesting(
            textHttpExecutor = textHttpExecutor,
            raceTimeoutMs = raceTimeoutMs,
            gdRetryDelayMs = 0L
        )
        return engine
    }

    private fun queryParam(req: Request, name: String): String {
        val raw = req.url.queryParameter(name) ?: return ""
        return runCatching { URLDecoder.decode(raw, "UTF-8") }.getOrDefault(raw)
    }

    @Test
    fun secondarySearchRecoversRank12OnMiguWithinCapsAndSkipsWhenRound1Hits() {
        val miguQueries = CopyOnWriteArrayList<Pair<String, String>>()
        val miguProbes = AtomicInteger(0)

        val engine = makeEngine(
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("pd.musicapp.migu.cn") -> {
                        val text = queryParam(req, "text")
                        val pageSize = queryParam(req, "pageSize")
                        miguQueries.add(text to pageSize)
                        if (miguQueries.size == 1) {
                            // Round 1 returns 1 duplicate/unmatched item (0 ranked)
                            jsonResp(req, 200, """{"songResultData":{"result":[{"name":"Unrelated","singers":[{"name":"Other"}],"duration":180,"copyrightId":"60000000001","contentId":"60000000002"}]}}""")
                        } else {
                            // Round 2 returns 12 items; match is at index 11 (rank #12, beyond old top-8 cap!)
                            val items = (1..11).joinToString(",") { i ->
                                """{"name":"Noise $i","singers":[{"name":"Stranger"}],"duration":180,"copyrightId":"6000000010$i","contentId":"6000000020$i"}"""
                            } + """,{"name":"月光奏鸣曲 第一乐章","singers":[{"name":"Noble Music Project"}],"duration":316,"copyrightId":"60054709999","contentId":"60054708888"}"""
                            jsonResp(req, 200, """{"songResultData":{"result":[$items]}}""")
                        }
                    }
                    url.contains("c.musicapp.migu.cn") -> {
                        miguProbes.incrementAndGet()
                        jsonResp(req, 200, """{"resource":[{"duration":"05:16","newRateFormats":[{"androidUrl":"https://freetyst.nf.migu.cn/moonlight.mp3"}]}]}""")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )

        val res = engine.unblock(
            songId = "1442253642",
            songName = "贝多芬: 《月光奏鸣曲》第一乐章, 作品27-2",
            artists = "Noble Music Project",
            enabledSources = listOf("migu"),
            expectedDurationMs = 316_160L
        )
        assertNotNull(res)
        assertEquals("migu", res!!.platform)
        assertEquals(2, miguQueries.size)
        assertEquals("8", miguQueries[0].second)
        assertEquals("20", miguQueries[1].second)
        assertTrue("Secondary query must keep movement marker: ${miguQueries[1].first}", miguQueries[1].first.contains("第一乐章"))
        assertFalse("Secondary query must strip opus suffix: ${miguQueries[1].first}", miguQueries[1].first.contains("27-2"))
        assertEquals(1, miguProbes.get())
        val diag = engine.getLastRequestDiagnostics()!!.outcomes["migu"]!!
        assertTrue(diag.secondarySearchAttempted)
        assertEquals(13, diag.rawCandidateCount)
        assertTrue((diag.rejectionReasons["title_mismatch"] ?: 0) >= 1)

        // Round 1 hit must NOT trigger secondary search (exactly 1 HTTP search)
        val round1Queries = AtomicInteger(0)
        val hitEngine = makeEngine(
            textHttpExecutor = { req ->
                val url = req.url.toString()
                if (url.contains("pd.musicapp.migu.cn")) {
                    round1Queries.incrementAndGet()
                    jsonResp(req, 200, """{"songResultData":{"result":[{"name":"谢谢一辈子","singers":[{"name":"成龙"}],"duration":293,"copyrightId":"60054701111","contentId":"60054702222"}]}}""")
                } else {
                    jsonResp(req, 200, """{"resource":[{"newRateFormats":[{"androidUrl":"https://freetyst.nf.migu.cn/hit1.mp3"}]}]}""")
                }
            }
        )
        assertNotNull(hitEngine.unblock("1334270252", "谢谢一辈子", "成龙", listOf("migu"), 292_905L))
        assertEquals(1, round1Queries.get())
        assertFalse(hitEngine.getLastRequestDiagnostics()!!.outcomes["migu"]!!.secondarySearchAttempted)
    }

    @Test
    fun secondarySearchWorksOnKugouAndKuwoAndRespectsProbeCapOf3() {
        val kgQueries = CopyOnWriteArrayList<Pair<String, String>>()
        val kgProbes = AtomicInteger(0)
        val kgEngine = makeEngine(
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("mobilecdn.kugou.com") -> {
                        kgQueries.add(queryParam(req, "keyword") to queryParam(req, "pagesize"))
                        if (kgQueries.size == 1) {
                            jsonResp(req, 200, """{"data":{"info":[]}}""")
                        } else {
                            val noise = (1..9).joinToString(",") { i ->
                                """{"songname":"Other $i","singername":"Nobody","duration":200,"hash":"H00$i"}"""
                            }
                            jsonResp(req, 200, """{"data":{"info":[$noise,{"songname":"学不会","singername":"林俊杰","duration":230,"hash":"H_TARGET"}]}}""")
                        }
                    }
                    url.contains("wwwapi.kugou.com") -> {
                        kgProbes.incrementAndGet()
                        jsonResp(req, 200, """{"data":{"play_url":"https://cdn.example.org/kg.mp3","bitrate":320}}""")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        val kgRes = kgEngine.unblock("100", "學不會 (Bonus)", "林俊傑", listOf("kugou"), 229_500L)
        assertNotNull(kgRes)
        assertEquals("kugou", kgRes!!.platform)
        assertEquals(2, kgQueries.size)
        assertEquals("20", kgQueries[1].second)
        assertEquals(1, kgProbes.get())

        val kwQueries = CopyOnWriteArrayList<Pair<String, String>>()
        val kwProbes = AtomicInteger(0)
        val kwEngine = makeEngine(
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> {
                        kwQueries.add(queryParam(req, "all") to queryParam(req, "rn"))
                        if (kwQueries.size == 1) {
                            jsonResp(req, 200, """{"abslist":[]}""")
                        } else {
                            val matches = (1..5).joinToString(",") { i ->
                                """{"SONGNAME":"学不会","ARTIST":"林俊杰","DURATION":"230","MUSICRID":"MUSIC_77$i"}"""
                            }
                            jsonResp(req, 200, """{"abslist":[$matches]}""")
                        }
                    }
                    url.contains("antiserver.kuwo.cn") -> {
                        kwProbes.incrementAndGet()
                        jsonResp(req, 200, """{"url":""}""")
                    }
                    url.contains("www.kuwo.cn/api/v1") -> jsonResp(req, 200, """{"data":{"url":""}}""")
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        assertNull(kwEngine.unblock("101", "學不會 (Bonus)", "林俊傑", listOf("kuwo"), 229_500L))
        assertEquals(2, kwQueries.size)
        assertEquals("20", kwQueries[1].second)
        assertEquals("Per-source probe cap must remain 3", 3, kwProbes.get())
        assertTrue(kwEngine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.secondarySearchAttempted)
    }

    @Test
    fun queryBuilderCoversTradSimpPunctuationCollabClassicalJapaneseAliasesAndShortGuard() {
        // Trad -> Simp & suffix removal
        assertEquals(
            "学不会 林俊杰",
            TrackSearchStrategy.buildSecondarySearchQuery("學不會 (Bonus) 林俊傑", "學不會 (Bonus)", "林俊傑")
        )
        // Collaboration -> lead artist
        assertEquals(
            "千里之外 周杰伦",
            TrackSearchStrategy.buildSecondarySearchQuery("千里之外 周杰伦 / 费玉清", "千里之外", "周杰伦 / 费玉清")
        )
        // Classical movement preserved while opus suffix stripped
        val classical = TrackSearchStrategy.buildSecondarySearchQuery(
            "贝多芬: 《月光奏鸣曲》第一乐章, 作品27-2 Noble Music Project",
            "贝多芬: 《月光奏鸣曲》第一乐章, 作品27-2",
            "Noble Music Project"
        )
        assertNotNull(classical)
        assertTrue(classical!!.contains("第一乐章"))
        assertFalse(classical.contains("27-2"))
        // Classical composer surname fallback when title+full composer already matches primary
        assertEquals(
            "canon in d pachelbel",
            TrackSearchStrategy.buildSecondarySearchQuery("Canon in D Johann Pachelbel", "Canon in D", "Johann Pachelbel")
        )
        // Japanese Hiragana/Katakana standalone fallback allowed (>=3 chars)
        assertEquals(
            "ぱわーオブらぶ",
            TrackSearchStrategy.buildSecondarySearchQuery("ぱわーオブらぶ FRUITS ZIPPER", "ぱわーオブらぶ", "FRUITS ZIPPER")
        )
        assertEquals(
            "とてと",
            TrackSearchStrategy.buildSecondarySearchQuery("とてと パペットスンスン", "とてと", "パペットスンスン")
        )
        // Generic / short standalone title blocked (no bare "ignite" query!)
        assertNull(TrackSearchStrategy.buildSecondarySearchQuery("IGNITE JO1", "IGNITE", "JO1"))
        assertNull(TrackSearchStrategy.buildSecondarySearchQuery("Love A", "Love", "A"))
        // Title bracket alias used when primary already normalized
        assertEquals(
            "love confession 周杰伦",
            TrackSearchStrategy.buildSecondarySearchQuery("告白气球 周杰伦", "告白气球 (Love Confession)", "周杰伦")
        )
        // Artist bracket alias
        assertEquals(
            "给我一个理由忘记 a-lin",
            TrackSearchStrategy.buildSecondarySearchQuery("给我一个理由忘记 黄丽玲", "给我一个理由忘记", "黄丽玲(A-Lin)")
        )
    }

    @Test
    fun strictAntiMismatchStillRejectsWrongArtistMovementCoverLiveAndDurationAfterSecondarySearch() {
        // Movement mismatch hard rejection
        assertTrue(TrackSearchStrategy.hasMovementMismatch("月光奏鸣曲 第二乐章", "月光奏鸣曲 第一乐章"))
        assertTrue(TrackSearchStrategy.hasMovementMismatch("moonlight sonata movement 2", "moonlight sonata 1st movement"))
        assertFalse(TrackSearchStrategy.hasMovementMismatch("月光奏鸣曲 第一乐章", "月光奏鸣曲 mov. i"))

        val engine = makeEngine(
            textHttpExecutor = { req ->
                val url = req.url.toString()
                if (url.contains("pd.musicapp.migu.cn")) {
                    val pageSize = queryParam(req, "pageSize")
                    if (pageSize == "8") {
                        jsonResp(req, 200, """{"songResultData":{"result":[]}}""")
                    } else {
                        jsonResp(
                            req, 200,
                            """{"songResultData":{"result":[
                              {"name":"","singers":[{"name":"Noble Music Project"}],"duration":316,"copyrightId":"600001","contentId":"600002"},
                              {"name":"月光奏鸣曲 第二乐章","singers":[{"name":"Noble Music Project"}],"duration":316,"copyrightId":"600003","contentId":"600004"},
                              {"name":"月光奏鸣曲 第一乐章","singers":[{"name":"Stranger Pianist"}],"duration":316,"copyrightId":"600005","contentId":"600006"},
                              {"name":"月光奏鸣曲 第一乐章 (翻唱)","singers":[{"name":"Noble Music Project"}],"duration":316,"copyrightId":"600007","contentId":"600008"},
                              {"name":"月光奏鸣曲 第一乐章 (Live)","singers":[{"name":"Noble Music Project"}],"duration":316,"copyrightId":"600009","contentId":"600010"},
                              {"name":"月光奏鸣曲 第一乐章","singers":[{"name":"Noble Music Project"}],"duration":90,"copyrightId":"600011","contentId":"600012"}
                            ]}}"""
                        )
                    }
                } else jsonResp(req, 200, "{}")
            }
        )

        val res = engine.unblock(
            songId = "1442253642",
            songName = "贝多芬: 《月光奏鸣曲》第一乐章, 作品27-2",
            artists = "Noble Music Project",
            enabledSources = listOf("migu"),
            expectedDurationMs = 316_160L
        )
        assertNull(res)
        val diag = engine.getLastRequestDiagnostics()!!.outcomes["migu"]!!
        assertEquals(SourceOutcomeCategory.CANDIDATES_FILTERED, diag.category)
        assertTrue(diag.secondarySearchAttempted)
        assertEquals(1, diag.rejectionReasons["blank_title"])
        assertEquals(1, diag.rejectionReasons["movement_mismatch"])
        assertEquals(1, diag.rejectionReasons["artist_mismatch"])
        assertEquals(2, diag.rejectionReasons["version_mismatch"])
        assertEquals(1, diag.rejectionReasons["duration_mismatch"])
        val rawStr = diag.toString()
        assertFalse(rawStr.contains("http://"))
        assertFalse(rawStr.contains("https://"))
        assertFalse(rawStr.contains("月光"))
    }

    @Test
    fun track56PrefersAccurateDurationOverMinus10265msInRankAndResourceInfo() {
        val exp = 204_093L
        val shortVersion = MusicUnblockEngine.TrackCandidate("Santa Tell Me", "Ariana Grande", 193_828L) // -10265ms
        val accurateSingle = MusicUnblockEngine.TrackCandidate("Santa Tell Me - Single", "Ariana Grande", 204_093L)
        val ranked = MusicUnblockEngine.rankCandidates(
            listOf(shortVersion, accurateSingle), "Santa Tell Me", "Ariana Grande", exp
        ) { it }
        assertEquals(listOf(accurateSingle, shortVersion), ranked.map { it.item })

        // When search items omit duration, resourceinfo.do returning 03:13 (-10.265s) defers candidate #1
        // so accurate candidate #2 (03:24) wins within the 3-probe cap!
        val engine = makeEngine(
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("pd.musicapp.migu.cn") -> jsonResp(
                        req, 200,
                        """{"songResultData":{"result":[
                          {"name":"Santa Tell Me","singers":[{"name":"Ariana Grande"}],"copyrightId":"60056000001","contentId":"60056000002"},
                          {"name":"Santa Tell Me","singers":[{"name":"Ariana Grande"}],"copyrightId":"60056000003","contentId":"60056000004"}
                        ]}}"""
                    )
                    url.contains("60056000001") -> jsonResp(
                        req, 200,
                        """{"resource":[{"duration":"03:13","newRateFormats":[{"androidUrl":"https://freetyst.nf.migu.cn/short193.mp3"}]}]}"""
                    )
                    url.contains("60056000003") -> jsonResp(
                        req, 200,
                        """{"resource":[{"duration":"03:24","newRateFormats":[{"androidUrl":"https://freetyst.nf.migu.cn/full204.mp3"}]}]}"""
                    )
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        val res = engine.unblock("29753938", "Santa Tell Me", "Ariana Grande", listOf("migu"), exp)
        assertNotNull(res)
        assertTrue("Expected full 204s version to win over -10.265s version", res!!.url.endsWith("full204.mp3"))
    }

    @Test
    fun faultCancelAndInsufficientBudgetBlockSecondarySearch() {
        val faultModes = listOf("429", "503", "404", "timeout", "net", "badjson")
        for (mode in faultModes) {
            val hits = AtomicInteger(0)
            val engine = makeEngine(
                textHttpExecutor = { req ->
                    hits.incrementAndGet()
                    when (mode) {
                        "429" -> jsonResp(req, 429, "{}")
                        "503" -> jsonResp(req, 503, "{}")
                        "404" -> jsonResp(req, 404, "{}")
                        "timeout" -> throw SocketTimeoutException("timeout")
                        "net" -> throw ConnectException("refused")
                        else -> jsonResp(req, 200, "{bad-json")
                    }
                }
            )
            assertNull("mode=$mode", engine.unblock("1", "学不会 (Bonus)", "林俊杰", listOf("migu"), 229_500L))
            assertEquals("mode=$mode must not fire secondary search", 1, hits.get())
            assertFalse(engine.getLastRequestDiagnostics()!!.outcomes["migu"]!!.secondarySearchAttempted)
        }

        // Cancelled before start -> 0 searches
        val cancelHits = AtomicInteger(0)
        val cancelEngine = makeEngine(textHttpExecutor = { req -> cancelHits.incrementAndGet(); jsonResp(req, 200, """{"songResultData":{"result":[]}}""") })
        assertNull(cancelEngine.unblock("2", "学不会 (Bonus)", "林俊杰", listOf("migu"), 229_500L, isCancelled = { true }))
        assertEquals(0, cancelHits.get())

        // Insufficient remaining budget -> only Round 1 search, no secondary search
        val budgetHits = AtomicInteger(0)
        val budgetEngine = makeEngine(
            textHttpExecutor = { req ->
                budgetHits.incrementAndGet()
                jsonResp(req, 200, """{"songResultData":{"result":[]}}""")
            },
            raceTimeoutMs = MusicUnblockEngine.MIN_SECONDARY_SEARCH_BUDGET_MS - 500L
        )
        assertNull(budgetEngine.unblock("3", "学不会 (Bonus)", "林俊杰", listOf("migu"), 229_500L))
        assertEquals(1, budgetHits.get())
        assertFalse(budgetEngine.getLastRequestDiagnostics()!!.outcomes["migu"]!!.secondarySearchAttempted)
    }

    @Test
    fun parseMiguTrackCandidateHandlesAllMetadataVariantsAndFractionalClock() {
        val obj1 = JsonParser.parseString(
            """{"name":"Song A","singers":[{"name":"Lead"},{"name":null},{"name":"Guest"}],"duration":"03:13.8"}"""
        ).asJsonObject
        val c1 = MusicUnblockEngine.parseMiguTrackCandidate(obj1)
        assertEquals("Song A", c1.title)
        assertEquals("Lead / Guest", c1.artists)
        assertEquals(193_000L, c1.durationMs)

        val obj2 = JsonParser.parseString(
            """{"songName":"Song B","artists":[{"name":"Art B"}],"timeLength":204093}"""
        ).asJsonObject
        val c2 = MusicUnblockEngine.parseMiguTrackCandidate(obj2)
        assertEquals("Song B", c2.title)
        assertEquals("Art B", c2.artists)
        assertEquals(204_093L, c2.durationMs)

        val obj3 = JsonParser.parseString(
            """{"name":"Song C","singers":null,"singerName":"Solo","playTime":"245"}"""
        ).asJsonObject
        val c3 = MusicUnblockEngine.parseMiguTrackCandidate(obj3)
        assertEquals("Song C", c3.title)
        assertEquals("Solo", c3.artists)
        assertEquals(245_000L, c3.durationMs)
    }

    @Test
    fun strictSecondaryRejectsBlankOrUnknownArtistOver10sDurationAndWeakMissingDurationTitle() {
        val exp = 204_093L
        // 1. Blank / placeholder artists must be rejected in strict secondary mode when target has artist
        for (badArtist in listOf("", "   ", "未知歌手", "Unknown", "Unknown Artist", "群星", "Various Artists")) {
            val ev = MusicUnblockEngine.evaluateCandidateMatch(
                targetTitle = "Santa Tell Me",
                targetArtists = "Ariana Grande",
                expectedDurationMs = exp,
                candidateTitle = "Santa Tell Me",
                candidateArtists = badArtist,
                candidateDurationMs = exp,
                allowVersionFallback = false,
                strictSecondaryMatch = true
            )
            assertEquals("artist='$badArtist' must reject", MusicUnblockEngine.REJECT_CANDIDATE_SCORE, ev.score)
            assertEquals("artist='$badArtist' reason", CandidateRejectionReason.ARTIST_MISMATCH, ev.rejectionReason)
        }

        // 2. Credible duration mismatch >10s (even within 20%) must be rejected in strict secondary mode
        val mismatchEv = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "Santa Tell Me",
            targetArtists = "Ariana Grande",
            expectedDurationMs = exp,
            candidateTitle = "Santa Tell Me",
            candidateArtists = "Ariana Grande",
            candidateDurationMs = 193_828L, // -10265ms (R33 #56)
            allowVersionFallback = false,
            strictSecondaryMatch = true
        )
        assertEquals(MusicUnblockEngine.REJECT_CANDIDATE_SCORE, mismatchEv.score)
        assertEquals(CandidateRejectionReason.DURATION_MISMATCH, mismatchEv.rejectionReason)

        // 3. Missing duration in strict secondary mode rejects loose substring title match (titleScore < 52)
        val looseNoDur = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "月光奏鸣曲 第一乐章",
            targetArtists = "Noble Music Project",
            expectedDurationMs = 316_160L,
            candidateTitle = "月光奏鸣曲 第一乐章 合集精选",
            candidateArtists = "Noble Music Project",
            candidateDurationMs = 0L,
            allowVersionFallback = false,
            strictSecondaryMatch = true
        )
        assertEquals(MusicUnblockEngine.REJECT_CANDIDATE_SCORE, looseNoDur.score)
        assertEquals(CandidateRejectionReason.TITLE_MISMATCH, looseNoDur.rejectionReason)

        // 4. Positive cross-language / alias / Trad-Simp matches still pass strict secondary mode (even with missing duration)
        val aliasOk = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "告白气球 (Love Confession)",
            targetArtists = "周杰伦",
            expectedDurationMs = 215_000L,
            candidateTitle = "Love Confession",
            candidateArtists = "周杰伦",
            candidateDurationMs = 0L,
            allowVersionFallback = false,
            strictSecondaryMatch = true
        )
        assertTrue("Expected alias exact match >= 52+40", aliasOk.score >= 90)
        val artistAliasOk = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "给我一个理由忘记",
            targetArtists = "黄丽玲(A-Lin)",
            expectedDurationMs = 285_000L,
            candidateTitle = "给我一个理由忘记",
            candidateArtists = "A-Lin",
            candidateDurationMs = 285_000L,
            allowVersionFallback = false,
            strictSecondaryMatch = true
        )
        assertTrue("Expected artist alias match >= 120", artistAliasOk.score >= 120)
        val tradSimpOk = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "學不會",
            targetArtists = "林俊傑",
            expectedDurationMs = 229_500L,
            candidateTitle = "学不会",
            candidateArtists = "林俊杰",
            candidateDurationMs = 229_500L,
            allowVersionFallback = false,
            strictSecondaryMatch = true
        )
        assertEquals(135, tradSimpOk.score)

        // 5. In searchMigu secondary search, resourceinfo.do revealing -10.265s must NOT fall back via deferredMismatch
        val miguEngine = makeEngine(
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("pd.musicapp.migu.cn") -> {
                        if (queryParam(req, "pageSize") == "8") {
                            jsonResp(req, 200, """{"songResultData":{"result":[]}}""")
                        } else {
                            jsonResp(
                                req, 200,
                                """{"songResultData":{"result":[
                                  {"name":"Santa Tell Me","singers":[{"name":"Ariana Grande"}],"copyrightId":"60056009001","contentId":"60056009002"}
                                ]}}"""
                            )
                        }
                    }
                    url.contains("60056009001") -> jsonResp(
                        req, 200,
                        """{"resource":[{"duration":"03:13","newRateFormats":[{"androidUrl":"https://freetyst.nf.migu.cn/short193.mp3"}]}]}"""
                    )
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        assertNull(miguEngine.unblock("29753938", "Santa Tell Me (Single)", "Ariana Grande", listOf("migu"), exp))
        val miguDiag = miguEngine.getLastRequestDiagnostics()!!.outcomes["migu"]!!
        assertTrue(miguDiag.secondarySearchAttempted)
        assertEquals(SourceOutcomeCategory.AUDIO_REJECTED_DURATION, miguDiag.category)

        // 6. Round 1 missing-duration / >10s single-candidate fallback remains untouched
        val round1Ok = MusicUnblockEngine.evaluateCandidateMatch(
            targetTitle = "学不会",
            targetArtists = "林俊杰",
            expectedDurationMs = 229_500L,
            candidateTitle = "学不会",
            candidateArtists = "",
            candidateDurationMs = 0L,
            allowVersionFallback = true,
            strictSecondaryMatch = false
        )
        assertTrue("Round 1 fallback contract preserved", round1Ok.score >= MusicUnblockEngine.MIN_CANDIDATE_PASS_SCORE)
    }
}
