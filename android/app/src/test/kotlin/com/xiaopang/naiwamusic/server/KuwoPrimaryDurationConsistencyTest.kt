package com.xiaopang.naiwamusic.server

import com.xiaopang.naiwamusic.server.MusicUnblockEngine.Companion.SourceOutcomeCategory
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.URLDecoder
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class KuwoPrimaryDurationConsistencyTest {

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

    private fun kuwoItem(
        rid: String,
        name: String,
        artist: String,
        duration: String? = null
    ): String {
        val durField = if (duration != null) ""","DURATION":"$duration"""" else ""
        return """{"MUSICRID":"MUSIC_$rid","SONGNAME":"$name","ARTIST":"$artist"$durField}"""
    }

    private fun kuwoSearchJson(items: List<String>): String =
        """{"abslist":[${items.joinToString(",")}]}"""

    private fun queryParam(req: Request, name: String): String {
        val raw = req.url.queryParameter(name) ?: return ""
        return runCatching { URLDecoder.decode(raw, "UTF-8") }.getOrDefault(raw)
    }

    private fun makeEngine(
        store: CrossPlatformTrackIdStore? = null,
        clockMs: () -> Long = { 1_700_000_000_000L },
        textHttpExecutor: (Request) -> Response,
        probeExecutor: ((Request) -> Response)? = { req -> validAudioResp(req) }
    ): MusicUnblockEngine {
        val engine = MusicUnblockEngine(
            clockMs = clockMs,
            customProbeExecutor = probeExecutor
        )
        if (store != null) {
            engine.setCrossPlatformTrackIdStore(store)
        }
        engine.configureSourceDiagnosticsTesting(
            textHttpExecutor = textHttpExecutor,
            gdRetryDelayMs = 0L
        )
        return engine
    }

    @Test
    fun unknownDurationDoesNotPickAConflictingRecordingAfterAnExactPreview() {
        fun attempts(duration: String, expectedMs: Long = 0L, previewArtist: String = "周杰伦"): List<String> {
            val tried = CopyOnWriteArrayList<String>()
            val preview = kuwoItem("31", "青花瓷", previewArtist, "239").dropLast(1) +
                ""","payInfo":{"play":1111,"listen_fragment":1}}"""
            val engine = makeEngine(textHttpExecutor = { req ->
                when (req.url.host) {
                    "search.kuwo.cn" -> jsonResp(req, 200, kuwoSearchJson(listOf(
                        preview, kuwoItem("32", "青花瓷", "周杰伦", duration)
                    )))
                    "antiserver.kuwo.cn" -> {
                        tried.add(queryParam(req, "rid"))
                        jsonResp(req, 200, """{"url":"https://sycdn.kuwo.cn/full/track.mp3"}""")
                    }
                    else -> error("Unexpected host")
                }
            })
            engine.unblock("123", "青花瓷", "周杰伦", listOf("kuwo"), expectedMs)
            return tried.toList()
        }
        assertEquals(emptyList<String>(), attempts("270"))
        assertEquals(listOf("32"), attempts("240"))
        assertEquals(listOf("32"), attempts("270", expectedMs = 270_000L))
        assertEquals(listOf("32"), attempts("270", previewArtist = "其他歌手"))
    }

    @Test
    fun verifiedBitrateFollowsMediaSizeAndReusesTheStrictProbeOnlyOnce() {
        fun runCase(total: Long, expectedRate: Int, useBackup: Boolean) {
            val media = "https://sycdn.kuwo.cn/full/example.mp3"
            val probes = AtomicInteger()
            val engine = makeEngine(
                textHttpExecutor = { req ->
                    assertTrue(req.url.isHttps)
                    val body = when (req.url.host) {
                        "search.kuwo.cn" -> kuwoSearchJson(listOf(kuwoItem("17", "倔强", "五月天", "262")))
                        "antiserver.kuwo.cn" -> if (useBackup) "{}" else """{"url":"$media"}"""
                        "www.kuwo.cn" -> """{"data":{"url":"$media"}}"""
                        else -> error("Unexpected host")
                    }
                    jsonResp(req, 200, body)
                },
                probeExecutor = { req ->
                    probes.incrementAndGet()
                    validAudioResp(req).newBuilder().header("Content-Range", "bytes 0-1/$total").build()
                }
            )
            val result = requireNotNull(engine.unblock("17", "倔强", "五月天", listOf("kuwo"), 262_000L,
                skipProbe = true, originalSource = "netease"))
            assertEquals(expectedRate, result.br)
            assertEquals(total, result.size)
            assertEquals(1, probes.get())
            assertTrue(engine.checkPlaybackProbe(media, 262_000L, result.br, AtomicBoolean()))
            assertEquals(1, probes.get())
            assertTrue(engine.checkPlaybackProbe(media, 262_000L, result.br, AtomicBoolean()))
            assertEquals(2, probes.get())
        }
        runCase(4_183_147L, 128_000, false)
        runCase(6_288_000L, 192_000, true)
        runCase(10_480_000L, 320_000, false)
    }

    @Test
    fun automaticRecordingChecksVersionsPerformersAndUnknownDurationWithoutChangingNormalSearch() {
        fun matches(candidate: String, artist: String = "王菲", target: String = "红豆", ms: Long = 256_000L,
                    dt: Long = 256_000L): Boolean {
            val item = MusicUnblockEngine.TrackCandidate(candidate, artist, ms)
            return MusicUnblockEngine.rankCandidatesWithDiagnostics(
                listOf(item), target, "王菲", dt, playbackSource = TargetPlatform.KUWO, extractor = { it }
            ).ranked.isNotEmpty()
        }
        for (tag in listOf("2023世界巡回演唱会", "精彩音乐汇", "治愈版", "3D环绕版", "电台", "Piano",
            "清唱版", "钢琴演奏版", "1989 Mix", "自白版", "重录", "国庆特辑", "嘉宾专属", "国语", "粤语版",
            "Taylor’s Version", "Voice Memo", "Acoustic", "mp3.2", "翻自歌手", "演唱会现场版")) {
            assertFalse(tag, matches("红豆（$tag）"))
            assertFalse(tag, matches("红豆", target = "红豆（$tag）"))
        }
        assertFalse(matches("红豆 - Live"))
        assertFalse(matches("红豆糕"))
        assertFalse(matches("红豆", artist = "王菲&其他歌手"))
        assertFalse(matches("红豆", artist = "其他歌手 / 王菲"))
        assertFalse(matches("红豆", dt = 0L, ms = 22_000L))
        assertTrue(matches("红豆", dt = 22_000L, ms = 22_000L))
        assertTrue(matches("红豆（演唱会现场版）", target = "红豆 (Live)"))
        assertTrue(matches("红豆（清唱版）", target = "红豆 (清唱版)"))
        assertTrue(matches("红豆 (国语)", target = "红豆（普通话版）"))
        assertTrue(matches("红豆 (电视剧片尾曲)"))
        assertTrue(matches("红豆 (Single Version)"))
        for (title in listOf("电台情歌", "Live Forever", "Alive", "Mix Tape")) assertTrue(matches(title, target = title))
        val cover = MusicUnblockEngine.TrackCandidate("红豆（清唱版）", "王菲", 256_000L)
        assertEquals(1, MusicUnblockEngine.rankCandidates(listOf(cover), "红豆", "王菲", 256_000L) { it }.size)
    }

    @Test
    fun automaticPlaybackSeparatesArrangementsOfTheSameLengthWithoutHidingSearchResults() {
        fun track(title: String) = MusicUnblockEngine.TrackCandidate(title, "周杰伦", 239_000L)
        fun picks(platform: TargetPlatform, target: String, vararg names: String) =
            MusicUnblockEngine.rankCandidatesWithDiagnostics(
                names.map(::track), target, "周杰伦", 239_000L, playbackSource = platform, extractor = { it }
            ).ranked.map { it.item.title }

        for (source in listOf(TargetPlatform.MIGU, TargetPlatform.KUWO)) {
            for (tag in listOf("二胡", "变音版", "尤克里里弹唱版", "加速挑战版", "3女版", "交谊舞版",
                "欢快律动版", "浪漫教堂版", "氛围版", "0.8X版", "合唱版", "古筝演奏版", "变调版", "变速版", "枪声版", "PopMix")) {
                val edit = "青花瓷（$tag）"
                assertEquals(tag, listOf("青花瓷"), picks(source, "青花瓷", edit, "青花瓷"))
                assertEquals(tag, listOf(edit), picks(source, "青花瓷 ($tag)", "青花瓷", edit))
            }
            assertTrue(picks(source, "青花瓷 (二胡)", "青花瓷 (古筝)").isEmpty())
            assertTrue(picks(source, "青花瓷 (吉他弹唱版)", "青花瓷 (尤克里里弹唱版)").isEmpty())
            for (tag in listOf("正式版", "原版", "完整版", "Single Version", "电影《二胡》主题曲")) {
                assertTrue(tag, picks(source, "青花瓷", "青花瓷 ($tag)").isNotEmpty())
            }
        }
        val edit = track("青花瓷（二胡）")
        assertEquals(1, MusicUnblockEngine.rankCandidates(listOf(edit), "青花瓷", "周杰伦", 239_000L) { it }.size)
    }

    @Test
    fun abbreviatedClassicalTitlesRetainComposerMovementOpusAndArtistGuards() {
        val target = "贝多芬: 《月光奏鸣曲》第一乐章, 作品27-2"
        fun allowed(name: String, singer: String = "演奏者", ms: Long = 316_000L): Boolean =
            MusicUnblockEngine.rankCandidatesWithDiagnostics(
                listOf(MusicUnblockEngine.TrackCandidate(name, singer, ms)),
                target, "演奏者", 316_160L, playbackSource = TargetPlatform.MIGU, extractor = { it }
            ).ranked.isNotEmpty()
        assertTrue(allowed("月光奏鸣曲 第一乐章"))
        assertFalse(allowed("月光奏鸣曲 第二乐章"))
        assertFalse(allowed("月光奏鸣曲 第一乐章, 作品27-1"))
        assertFalse(allowed("月光奏鸣曲 第一乐章", "其他演奏者", 0))
        assertFalse(allowed("月光奏鸣曲 第一乐章", ms = 300_000L))
        assertFalse(TrackSearchStrategy.sameMovementTitle(target, "其他作曲家: 月光奏鸣曲 第一乐章"))
    }

    @Test
    fun previewFlagsAndWrongVersionsNeverConsumeProbesAndValidHeadWins() {
        fun item(id: Int, title: String = "夜曲", dur: String = "226") = kuwoItem("$id", title, "周杰伦", dur)
        val restricted = (1..3).map {
            item(it).dropLast(1) + ""","payInfo":{"play":1111,"listen_fragment":"1"}}"""
        }
        val rows = restricted + listOf(item(1), item(4, "夜曲 (钢琴演奏版)"), item(5, dur = "0:99"),
            """{"MUSICRID":{},"DURATION":[],"SONGNAME":"夜曲","ARTIST":"周杰伦"}""",
            item(6).dropLast(1) + ""","payInfo":{"play":"1111","listen_fragment":0}}""")
        val attempted = CopyOnWriteArrayList<String>()
        val engine = makeEngine(textHttpExecutor = { req ->
            when (req.url.host) {
                "search.kuwo.cn" -> jsonResp(req, 200, kuwoSearchJson(rows))
                "antiserver.kuwo.cn" -> {
                    attempted.add(queryParam(req, "rid"))
                    jsonResp(req, 200, """{"url":"https://cdn.example.org/verified.mp3"}""")
                }
                else -> jsonResp(req, 404, "{}")
            }
        })
        assertNotNull(engine.unblock("123", "夜曲", "周杰伦", listOf("kuwo"), 226_000L))
        assertEquals(listOf("6"), attempted.toList())
    }

    @Test
    fun foregroundHandoffFindsVerifiedSameRecordingBeyondPreviewOnlyHeadInOneCatalogRequest() {
        val pages = CopyOnWriteArrayList<String>()
        val attempted = CopyOnWriteArrayList<String>()
        val probes = AtomicInteger()
        fun item(id: Int, title: String = "富士山下", dur: String? = "259") = kuwoItem("$id", title, "陈奕迅", dur)
        val rows = (1..8).map {
            item(it).dropLast(1) + ""","payInfo":{"play":"1111","listen_fragment":1}}"""
        } + listOf(item(1), item(9, dur = "265"), item(10, dur = null), item(11, "富士山下（清唱版）"),
            item(12, "富士山下 (Live)"), item(13, dur = "264"))
        val engine = makeEngine(textHttpExecutor = { req ->
            when (req.url.host) {
                "search.kuwo.cn" -> {
                    pages.add(req.url.scheme + "/" + queryParam(req, "rn"))
                    jsonResp(req, 200, kuwoSearchJson(rows))
                }
                "antiserver.kuwo.cn" -> {
                    attempted.add(queryParam(req, "rid"))
                    jsonResp(req, 200, """{"url":"https://cdn.example.org/verified.mp3"}""")
                }
                else -> jsonResp(req, 404, "{}")
            }
        }, probeExecutor = { req -> probes.incrementAndGet(); validAudioResp(req) })
        val result = engine.unblock("456", "富士山下", "陈奕迅", listOf("kuwo"), 259_000L,
            skipProbe = true, originalSource = "netease", allowHardRejectExtension = true, allowPrefetchHandoff = true)
        assertNotNull(result)
        assertEquals(listOf("https/20"), pages.toList())
        assertEquals(listOf("13"), attempted.toList())
        assertEquals(1, probes.get())
    }

    @Test
    fun track63ShapeSkipsPlayable209sLiveMedleyDoesNotPenalizeKuwoAndLetsPyncmdWin() {
        val probedRids = CopyOnWriteArrayList<String>()
        val store = CrossPlatformTrackIdStore(storageFile = null)
        val kuwoItems = listOf(
            kuwoItem("1120909", "学不会", "林俊杰", "229"),
            kuwoItem("246854639", "学不会 (纯音乐)", "林俊杰", "205"),
            kuwoItem("346780587", "学不会 (26秒什么-涛1.2X版片段)", "林俊杰", "26"),
            kuwoItem("529979096", "学不会 (DJ LayE版)", "林俊杰", "189"),
            kuwoItem("388268931", "修炼爱情+学不会 (2013百变大咖秀第四季现场)", "林俊杰", "131"),
            kuwoItem("162182470", "We Together+学不会 (Live)", "林俊杰", "209"),
            kuwoItem("513863949", "学不会 (消音伴奏)", "林俊杰", "139"),
            kuwoItem("331732479", "Energy Drink + 学不会 (16秒片段)", "Virtual Riot", "16")
        )

        val kuwoOnly = makeEngine(
            store = store,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(kuwoItems))
                    url.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid") ?: ""
                        probedRids.add(rid)
                        if (rid == "162182470") {
                            jsonResp(req, 200, """{"url":"https://cdn.example.org/wrong_209.mp3"}""")
                        } else {
                            jsonResp(req, 200, """{"url":""}""")
                        }
                    }
                    url.contains("www.kuwo.cn/api/v1/www/music/playUrl") ->
                        jsonResp(req, 200, """{"data":{"url":""}}""")
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )

        val res = kuwoOnly.unblock(
            songId = "108134",
            songName = "学不会",
            artists = "林俊杰",
            enabledSources = listOf("kuwo"),
            expectedDurationMs = 229_500L,
            originalSource = "netease"
        )
        assertNull(res)
        assertEquals(listOf("1120909"), probedRids.toList())
        assertFalse("Must never probe 209s Live medley", probedRids.contains("162182470"))
        assertEquals(0, store.pendingCount())
        val kuwoDiag = kuwoOnly.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!
        assertEquals(1, kuwoDiag.rejectionReasons["duration_mismatch"])
        assertEquals(1, kuwoDiag.rejectionReasons["artist_mismatch"])
        assertEquals(5, kuwoDiag.rejectionReasons["version_mismatch"])
        assertFalse(kuwoDiag.penalizedHealth)

        // Race with slower pyncmd: accurate pyncmd wins instead of being cancelled by 209s Kuwo
        val raceEngine = makeEngine(
            store = CrossPlatformTrackIdStore(storageFile = null),
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(kuwoItems))
                    url.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid") ?: ""
                        if (rid == "162182470") {
                            jsonResp(req, 200, """{"url":"https://cdn.example.org/wrong_209.mp3"}""")
                        } else {
                            jsonResp(req, 200, """{"url":""}""")
                        }
                    }
                    url.contains("www.kuwo.cn/api/v1/www/music/playUrl") ->
                        jsonResp(req, 200, """{"data":{"url":""}}""")
                    url.contains("music-api.gdstudio.xyz") -> {
                        Thread.sleep(80L)
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/pyncmd_229.mp3","br":320}""")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        val raceWinner = raceEngine.unblock(
            songId = "108134",
            songName = "学不会",
            artists = "林俊杰",
            enabledSources = listOf("kuwo", "pyncmd"),
            expectedDurationMs = 229_500L,
            originalSource = "netease"
        )
        assertNotNull(raceWinner)
        assertEquals("pyncmd", raceWinner!!.platform)
        assertTrue(raceWinner.url.endsWith("pyncmd_229.mp3"))
    }

    @Test
    fun playableOver10sMismatchArrivingFirstIsSkippedForAccurateRound1Match() {
        val probedRids = CopyOnWriteArrayList<String>()
        val store = CrossPlatformTrackIdStore(storageFile = null)
        val items = listOf(
            kuwoItem("201", "学不会", "林俊杰", "209"),
            kuwoItem("202", "学不会", "林俊杰", "229")
        )
        val engine = makeEngine(
            store = store,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(items))
                    url.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid") ?: ""
                        probedRids.add(rid)
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        val res = engine.unblock(
            songId = "108134",
            songName = "学不会",
            artists = "林俊杰",
            enabledSources = listOf("kuwo"),
            expectedDurationMs = 229_500L,
            originalSource = "netease"
        )
        assertNotNull(res)
        assertEquals("https://cdn.example.org/kw_202.mp3", res!!.url)
        assertEquals(listOf("202"), probedRids.toList())
        assertEquals(1, engine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.rejectionReasons["duration_mismatch"])
        assertEquals(1, store.pendingCount())
        val identity = TrackIdentity.from("netease", "108134", "学不会", "林俊杰", 229_500L)!!
        assertNull(
            store.confirmPendingCandidate(
                "https://cdn.example.org/kw_201.mp3",
                identity,
                229_500L,
                229_500L,
                store.currentGeneration()
            )
        )
        assertEquals(
            TargetPlatform.KUWO,
            store.confirmPendingCandidate(
                "https://cdn.example.org/kw_202.mp3",
                identity,
                229_500L,
                229_500L,
                store.currentGeneration()
            )
        )
    }

    @Test
    fun allRound1MismatchesTriggerStrictSecondaryWithDedupProbeCapAndNoCooldown() {
        // Case A1: Secondary recovers accurate RID while deduping Round 1 mismatch and rejecting secondary mismatch
        val queriesA = CopyOnWriteArrayList<Pair<String, String>>()
        val probedA = CopyOnWriteArrayList<String>()
        val engineA = makeEngine(
            store = CrossPlatformTrackIdStore(storageFile = null),
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> {
                        val q = queryParam(req, "all") to queryParam(req, "rn")
                        queriesA.add(q)
                        if (queriesA.size == 1) {
                            jsonResp(req, 200, kuwoSearchJson(listOf(kuwoItem("301", "学不会", "林俊杰", "209"))))
                        } else {
                            jsonResp(
                                req, 200,
                                kuwoSearchJson(
                                    listOf(
                                        kuwoItem("301", "学不会", "林俊杰", "209"),
                                        kuwoItem("303", "学不会", "林俊杰", "209"),
                                        kuwoItem("302", "学不会", "林俊杰", "229")
                                    )
                                )
                            )
                        }
                    }
                    url.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid") ?: ""
                        probedA.add(rid)
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        val resA = engineA.unblock("108134", "學不會 (Bonus)", "林俊傑", listOf("kuwo"), 229_500L, originalSource = "netease")
        assertNotNull(resA)
        assertEquals("https://cdn.example.org/kw_302.mp3", resA!!.url)
        assertEquals(2, queriesA.size)
        assertEquals("20", queriesA[1].second)
        assertEquals(listOf("302"), probedA.toList())
        val diagA = engineA.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!
        assertTrue(diagA.secondarySearchAttempted)
        assertEquals(2, diagA.rejectionReasons["duration_mismatch"])

        // Case A2: Secondary respects MAX_PROBING_CANDIDATES = 3
        val probedCap = CopyOnWriteArrayList<String>()
        val queriesCap = AtomicInteger(0)
        val engineCap = makeEngine(
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> {
                        if (queriesCap.incrementAndGet() == 1) {
                            jsonResp(req, 200, kuwoSearchJson(listOf(kuwoItem("401", "学不会", "林俊杰", "209"))))
                        } else {
                            jsonResp(
                                req, 200,
                                kuwoSearchJson(
                                    listOf(
                                        kuwoItem("401", "学不会", "林俊杰", "209"),
                                        kuwoItem("402", "学不会", "林俊杰", "209"),
                                        kuwoItem("403", "学不会", "林俊杰", "229"),
                                        kuwoItem("404", "学不会", "林俊杰", "229"),
                                        kuwoItem("405", "学不会", "林俊杰", "229"),
                                        kuwoItem("406", "学不会", "林俊杰", "229")
                                    )
                                )
                            )
                        }
                    }
                    url.contains("antiserver.kuwo.cn") -> {
                        probedCap.add(req.url.queryParameter("rid") ?: "")
                        jsonResp(req, 200, """{"url":""}""")
                    }
                    url.contains("www.kuwo.cn/api/v1/www/music/playUrl") ->
                        jsonResp(req, 200, """{"data":{"url":""}}""")
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        assertNull(engineCap.unblock("108134", "學不會 (Bonus)", "林俊傑", listOf("kuwo"), 229_500L))
        assertEquals(listOf("403", "404", "405"), probedCap.toList())

        // Case B: No secondary available -> CANDIDATES_FILTERED, no global cooldown after 3 repeats, migu wins when raced
        val now = AtomicLong(1_700_000_000_000L)
        val engineB = makeEngine(
            clockMs = now::get,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> {
                        val q = queryParam(req, "all")
                        if (q.contains("好歌")) {
                            jsonResp(req, 200, kuwoSearchJson(listOf(kuwoItem("502", "好歌", "歌手", "220"))))
                        } else {
                            jsonResp(req, 200, kuwoSearchJson(listOf(kuwoItem("501", "学不会", "林俊杰", "209"))))
                        }
                    }
                    url.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid") ?: ""
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                    }
                    url.contains("pd.musicapp.migu.cn") ->
                        jsonResp(req, 200, """{"songResultData":{"result":[{"name":"学不会","singers":[{"name":"林俊杰"}],"duration":229,"copyrightId":"6001","contentId":"6002"}]}}""")
                    url.contains("c.musicapp.migu.cn") ->
                        jsonResp(req, 200, """{"resource":[{"duration":"03:49","newRateFormats":[{"androidUrl":"https://freetyst.nf.migu.cn/ok229.mp3"}]}]}""")
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        repeat(3) {
            assertNull(engineB.unblock("108134", "学不会", "林俊杰", listOf("kuwo"), 229_500L))
            val d = engineB.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!
            assertEquals(SourceOutcomeCategory.CANDIDATES_FILTERED, d.category)
            assertFalse(d.penalizedHealth)
            assertEquals(1, d.rejectionReasons["duration_mismatch"])
            now.addAndGet(1_000L)
        }
        val afterThree = engineB.unblock("999", "好歌", "歌手", listOf("kuwo"), 220_000L)
        assertNotNull("Kuwo must not be cooled down by duration_mismatch", afterThree)
        assertEquals("https://cdn.example.org/kw_502.mp3", afterThree!!.url)

        val fallbackToMigu = engineB.unblock("108134", "学不会", "林俊杰", listOf("kuwo", "migu"), 229_500L)
        assertNotNull(fallbackToMigu)
        assertEquals("migu", fallbackToMigu!!.platform)
    }

    @Test
    fun boundariesMissingDurationShortTracksAndUnknownExpectedPreserveOriginalBehavior() {
        // Pure helper boundaries
        assertFalse(MusicUnblockEngine.isKuwoPrimaryDurationMismatch(229_000L, 219_000L))
        assertFalse(MusicUnblockEngine.isKuwoPrimaryDurationMismatch(229_000L, 239_000L))
        assertTrue(MusicUnblockEngine.isKuwoPrimaryDurationMismatch(229_000L, 218_999L))
        assertTrue(MusicUnblockEngine.isKuwoPrimaryDurationMismatch(90_000L, 101_000L))
        assertFalse(MusicUnblockEngine.isKuwoPrimaryDurationMismatch(89_999L, 78_000L))
        assertFalse(MusicUnblockEngine.isKuwoPrimaryDurationMismatch(229_500L, 0L))
        assertFalse(MusicUnblockEngine.isKuwoPrimaryDurationMismatch(0L, 209_000L))
        assertFalse(MusicUnblockEngine.isKuwoPrimaryDurationMismatch(20_000L, 35_000L))

        fun runRound1(expectedMs: Long, candDur: String?): MusicUnblockEngine.UnblockResult? {
            val engine = makeEngine(
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("search.kuwo.cn") ->
                            jsonResp(req, 200, kuwoSearchJson(listOf(kuwoItem("601", "边界测试", "测试歌手", candDur))))
                        url.contains("antiserver.kuwo.cn") ->
                            jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_601.mp3"}""")
                        else -> jsonResp(req, 200, "{}")
                    }
                }
            )
            return engine.unblock("777", "边界测试", "测试歌手", listOf("kuwo"), expectedMs)
        }

        // Exact 10s diff (219s / 239s vs 229s) accepted; 10.5s diff (219s vs 229.5s) rejected
        assertNotNull(runRound1(229_000L, "219"))
        assertNotNull(runRound1(229_000L, "239"))
        assertNull(runRound1(229_500L, "219"))

        // 90s threshold: 90s vs 101s rejected; 89.999s vs 78s (ratio 13.3% <= 20%) accepted
        assertNull(runRound1(90_000L, "101"))
        assertNotNull(runRound1(89_999L, "78"))

        // Missing or zero candidate duration preserved
        assertNotNull(runRound1(229_500L, null))
        assertNotNull(runRound1(229_500L, "0"))

        // Short track (<90s / <30s) and unknown expected (0) preserved
        assertNotNull(runRound1(20_000L, "35"))
        assertNotNull(runRound1(0L, "209"))
    }

    @Test
    fun trackIdStoreRejects20416msAndSeparatesDurationBucketsWhileGlobalRankingIsUnchanged() {
        val store = CrossPlatformTrackIdStore(storageFile = null)
        val idWithDuration = TrackIdentity.from("netease", "108134", "学不会", "林俊杰", 229_500L)!!
        val idZeroDuration = TrackIdentity.from("netease", "108134", "学不会", "林俊杰", 0L)!!
        assertNotEquals(idZeroDuration.storageKey, idWithDuration.storageKey)

        store.recordPendingCandidate(
            url = "https://cdn.example.org/live_209.mp3",
            identity = idWithDuration,
            targetId = KuwoTrackId("162182470"),
            expectedDurationMs = 229_500L,
            expectedGeneration = store.currentGeneration()
        )
        assertNull(
            store.confirmPendingCandidate(
                url = "https://cdn.example.org/live_209.mp3",
                identity = idWithDuration,
                actualDurationMs = 209_084L,
                expectedDurationMs = 229_500L,
                expectedGeneration = store.currentGeneration()
            )
        )
        assertEquals(0, store.persistedCount())

        // Global (non-Kuwo) rankCandidates retains diff>10s && ratio<=20% scoring behavior
        val liveMedley = MusicUnblockEngine.TrackCandidate("We Together+学不会 (Live)", "林俊杰", 209_000L)
        val globalRanked = MusicUnblockEngine.rankCandidates(
            listOf(liveMedley), "学不会", "林俊杰", 229_500L
        ) { it }
        assertEquals(1, globalRanked.size)
        assertEquals(45, globalRanked[0].score)
    }
}
