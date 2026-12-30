package com.xiaopang.naiwamusic.server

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
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class KugouBackupAndUsableIdRecoveryTest {

    private fun jsonResp(req: Request, code: Int, body: String): Response =
        Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(code)
            .message(if (code in 200..299) "OK" else "ERR")
            .body(body.toResponseBody("application/json; charset=utf-8".toMediaType()))
            .build()

    private fun audioResp(req: Request, totalBytes: Long = 9_200_000L, code: Int = 206): Response =
        Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(code)
            .message(if (code == 206) "Partial Content" else "ERR")
            .header("Content-Type", "audio/mpeg")
            .header("Content-Range", "bytes 0-1/$totalBytes")
            .body(byteArrayOf(0x49, 0x44).toResponseBody("audio/mpeg".toMediaType()))
            .build()

    private fun htmlResp(req: Request, code: Int = 200): Response =
        Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(code)
            .message("OK")
            .header("Content-Type", "text/html; charset=utf-8")
            .body("<html>error</html>".toResponseBody("text/html".toMediaType()))
            .build()

    private fun makeEngine(
        textHttpExecutor: (Request) -> Response,
        probeExecutor: ((Request) -> Response)? = { req -> audioResp(req) },
        nowMs: AtomicLong = AtomicLong(40_000_000L),
        raceTimeoutMs: Long? = 6_000L
    ): MusicUnblockEngine {
        val engine = MusicUnblockEngine(customProbeExecutor = probeExecutor, clockMs = { nowMs.get() })
        engine.configureSourceDiagnosticsTesting(
            textHttpExecutor = textHttpExecutor,
            raceTimeoutMs = raceTimeoutMs,
            gdRetryDelayMs = 0L
        )
        return engine
    }

    @Test
    fun bandSuffixRequiresMatchingSongAndDurationAndRanksBehindExactCredits() {
        val title = "总有一天你会出现在我身边"
        val band = MusicUnblockEngine.TrackCandidate(title, "棱镜乐队", 270_000L)
        val exact = band.copy(artists = "棱镜")
        fun pick(rows: List<MusicUnblockEngine.TrackCandidate>, artist: String = "棱镜",
                 ms: Long = 266_031L, request: String = title) =
            MusicUnblockEngine.rankCandidatesWithDiagnostics(
                rows, request, artist, ms, requireSameRecording = true
            ) { it }.ranked.map { it.item }
        assertEquals(listOf(band), pick(listOf(band)))
        assertEquals(listOf(exact), pick(listOf(exact), band.artists))
        assertEquals(exact, pick(listOf(band.copy(durationMs = 266_031L), exact)).first())
        assertTrue(pick(listOf(band), ms = 0).isEmpty())
        assertEquals(listOf(band), pick(listOf(band), ms = 265_000L))
        assertTrue(pick(listOf(band), ms = 264_999L).isEmpty())
        val duet = "$title (feat. 阿甲)"
        assertTrue(pick(listOf(band.copy(title = duet)), request = duet).isEmpty())
        for (row in listOf(band.copy(durationMs = 0L), band.copy(title = "$title (Live)"),
            band.copy(title = "$title (伴奏)"), band.copy(title = "$title (feat. 阿甲)"),
            band.copy(artists = "棱镜乐队 / 阿乙"), band.copy(artists = "棱镜乐队翻唱"),
            band.copy(artists = "新棱镜乐队"), band.copy(artists = "棱镜乐团"))) {
            assertTrue(row.toString(), pick(listOf(row)).isEmpty())
        }
        for (name in listOf("群星", "未知歌手", "甲", "某人 / 乙")) {
            assertTrue(name, pick(listOf(band.copy(artists = name + "乐队")), name).isEmpty())
        }
        assertTrue(pick(listOf(band.copy(durationMs = 35_000L)), ms = 35_000L).isEmpty())
        val other = band.copy(title = "目击你刚刚完成这一跳", artists = "寸铁乐队", durationMs = 313_000L)
        assertEquals(listOf(other), pick(listOf(other), "寸铁", 313_846L, other.title))
    }

    @Test
    fun automaticSearchResolvesOnlyTheRequestedArrangementAcrossKugouAndGd() {
        for (source in listOf("kugou", "gdmusic")) {
            for ((title, expectedId) in listOf("学不会" to "103", "学不会（二胡）" to "101", "学不会（琵琶）" to null)) {
                val lookups = CopyOnWriteArrayList<String>()
                val engine = makeEngine(textHttpExecutor = { req ->
                    val url = req.url
                    when {
                        url.host == "mobilecdn.kugou.com" -> jsonResp(req, 200, """{"data":{"info":[
                            {"songname_original":"学不会","songname":"学不会（二胡）","singername":"林俊杰","duration":230,"hash":"101"},
                            {"songname":"学不会","singername":"林俊杰、另一位","duration":230,"hash":"102"},
                            {"songname":"学不会","singername":"林俊杰","duration":230,"hash":"103"}
                        ]}}""")
                        url.queryParameter("types") == "search" -> jsonResp(req, 200, """[
                            {"name":"学不会（二胡）","artist":["林俊杰"],"duration":230,"id":"101"},
                            {"name":"学不会","artist":["林俊杰","另一位"],"duration":230,"id":"102"},
                            {"name":"学不会","artist":[{"name":"林俊杰"}],"duration":230,"id":"103"}
                        ]""")
                        url.host == "wwwapi.kugou.com" -> {
                            lookups.add(url.queryParameter("hash").orEmpty())
                            jsonResp(req, 200, """{"status":1,"data":{"play_url":"https://cdn.example.org/kg.mp3","bitrate":320,"timelength":230000}}""")
                        }
                        url.queryParameter("types") == "url" -> {
                            lookups.add(url.queryParameter("id").orEmpty())
                            jsonResp(req, 200, """{"url":"https://cdn.example.org/gd.mp3","br":320}""")
                        }
                        else -> jsonResp(req, 404, "{}")
                    }
                })
                val hit = engine.unblock("108134", title, "林俊杰", listOf(source), 230_000L)
                assertEquals("$source $title", listOfNotNull(expectedId), lookups)
                assertEquals("$source $title", expectedId != null, hit != null)
            }
        }
    }

    @Test
    fun gdSkipsUnusableAndDuplicateIdsBeforeCountingThreeAttempts() {
        for ((ids, expected) in listOf(
            listOf(" ", "bad&x=1", "101", "101", "102") to listOf("101", "102"),
            listOf("101", "101", "103", "104", "102") to listOf("101", "103", "104")
        )) {
            val lookups = CopyOnWriteArrayList<String>()
            val rows = ids.joinToString(",", "[", "]") { id ->
                val fields = if (id == "102") """"url_id":"102","id":"999"""" else """"id":"$id""""
                """{"name":"演员","artist":["薛之谦"],"duration":261,$fields}"""
            }
            val engine = makeEngine(textHttpExecutor = { req ->
                val url = req.url
                if (url.queryParameter("types") == "search") {
                    jsonResp(req, 200, if (url.queryParameter("source") == "joox") rows else "[]")
                } else {
                    val id = url.queryParameter("id").orEmpty()
                    lookups.add(id)
                    jsonResp(req, 200, if (id == "102") """{"url":"https://cdn.example.org/test.mp3","br":256}""" else "{}")
                }
            })
            val hit = engine.unblock("108134", "演员", "薛之谦", listOf("gdmusic"), 261_000L)
            assertEquals(expected, lookups)
            assertEquals("102" in expected, hit != null)
        }
    }

    @Test
    fun automaticSelectionMatchesGuestCreditsAcrossFieldsWithoutLosingTheLead() {
        fun track(title: String, singers: String) =
            MusicUnblockEngine.TrackCandidate(title, singers, 218_000L)
        val solo = track("圣诞星", "周杰伦")
        val duet = track("圣诞星", "周杰伦 / 杨瑞代")
        val credited = track("圣诞星（feat. 杨瑞代）", "周杰伦")
        fun compare(a: MusicUnblockEngine.TrackCandidate, b: MusicUnblockEngine.TrackCandidate, expected: Boolean) {
            for ((target, candidate) in listOf(a to b, b to a)) {
                val result = MusicUnblockEngine.rankCandidatesWithDiagnostics(
                    listOf(candidate), target.title, target.artists, target.durationMs, requireSameRecording = true
                ) { it }
                assertEquals("$target -> $candidate", expected, result.ranked.isNotEmpty())
            }
        }
        compare(credited, duet, true)
        compare(credited, track(credited.title, duet.artists), true)
        compare(credited, track("圣诞星【FT.杨瑞代】", solo.artists), true)
        compare(credited, track("圣诞星 featuring 杨瑞代", solo.artists), true)
        compare(duet, track(duet.title, "周杰伦 feat. 杨瑞代"), true)
        compare(track("Star Crossing Night (feat. GALI)", "徐明浩"), track("Star Crossing Night", "徐明浩 / GALI"), true)
        compare(track("Song (feat. Bob)", "Amy (Ami)"), track("Song", "Ami"), false)
        compare(track("Song (feat. Bob)", "Amy"), track("Song", "Amy (Bob)"), false)
        compare(track("Song (feat. Bob)", "Amy"), track("Song feat. Bob (OST)", "Amy"), true)
        compare(credited, solo, false)
        compare(credited, track("圣诞星 (feat. 方文山)", solo.artists), false)
        compare(credited, track("圣诞星（现场版）", duet.artists), false)
        compare(credited, track("圣诞星 (ft. 杨瑞代) (二胡)", solo.artists), false)
        compare(credited, track("圣诞星", "杨瑞代"), false)
        compare(credited, track("圣诞星", "周杰伦 / 杨瑞代 / 方文山"), false)
        compare(track("星", "杨瑞代"), track("星 (feat. 杨瑞代)", ""), false)
        compare(track("The Feat", "Taylor Swift"), track("The", "Taylor Swift"), false)
        compare(track("Left", "Taylor Swift"), track("Left", "Taylor Swift"), true)
    }

    @Test
    fun kugouDoesNotDiscardDisplayedGuestWhenOriginalNameIsBare() {
        for (artist in listOf("周杰伦", "周杰伦 / 杨瑞代")) {
            val lookups = CopyOnWriteArrayList<String>()
            val engine = makeEngine(textHttpExecutor = { req ->
                if (req.url.host == "mobilecdn.kugou.com") jsonResp(req, 200, """{"data":{"info":[
                    {"songname_original":"圣诞星","songname":"圣诞星 (feat. 杨瑞代)","singername":"周杰伦","duration":218,"hash":"101"}
                ]}}""") else {
                    lookups.add(req.url.queryParameter("hash").orEmpty())
                    jsonResp(req, 200, """{"status":1,"data":{"play_url":"https://cdn.example.org/kg.mp3","bitrate":320,"timelength":218000}}""")
                }
            })
            val result = engine.unblock("108134", "圣诞星", artist, listOf("kugou"), 218_000L)
            assertEquals(artist, if (artist == "周杰伦") emptyList() else listOf("101"), lookups)
            assertEquals(artist.contains("/"), result != null)
        }
    }

    @Test
    fun automaticGdAndKugouRejectWrongDurationsBeforeLookup() {
        for (source in listOf("gdmusic", "kugou")) {
            val lookups = CopyOnWriteArrayList<String>()
            val engine = makeEngine(textHttpExecutor = { req ->
                val url = req.url
                when {
                    url.host == "mobilecdn.kugou.com" -> jsonResp(req, 200, """{"data":{"info":[
                        {"songname":"演员","singername":"薛之谦","duration":214,"hash":"214"},
                        {"songname":"演员","singername":"薛之谦","duration":316,"hash":"316"}
                    ]}}""")
                    url.queryParameter("types") == "search" -> jsonResp(req, 200, """[
                        {"name":"演员","artist":["薛之谦"],"duration":214,"id":"214"},
                        {"name":"演员","artist":["薛之谦"],"duration":316,"id":"316"}
                    ]""")
                    else -> {
                        lookups.add(url.queryParameter("hash") ?: url.queryParameter("id").orEmpty())
                        jsonResp(req, 200, "{}")
                    }
                }
            })
            assertNull(engine.unblock("108134", "演员", "薛之谦", listOf(source), 261_000L))
            assertEquals(source, emptyList<String>(), lookups)
        }
        fun accepted(expected: Long, duration: Long, automatic: Boolean = true): Boolean {
            val song = MusicUnblockEngine.TrackCandidate("演员", "薛之谦", duration)
            return MusicUnblockEngine.rankCandidatesWithDiagnostics(
                listOf(song), song.title, song.artists, expected, requireSameRecording = automatic
            ) { it }.ranked.isNotEmpty()
        }
        assertTrue(accepted(90_000L, 100_000L))
        assertFalse(accepted(90_000L, 100_001L))
        assertFalse(accepted(261_000L, 250_999L))
        assertTrue(accepted(261_000L, 0L))
        assertTrue(accepted(0L, 261_000L))
        assertTrue(accepted(22_000L, 22_000L))
        assertTrue(accepted(261_000L, 214_000L, automatic = false))
    }

    @Test
    fun kugouSecondarySearchDoesNotSilentlySwitchArrangements() {
        val searches = AtomicInteger()
        val lookups = CopyOnWriteArrayList<String>()
        val engine = makeEngine(textHttpExecutor = { req ->
            when (req.url.host) {
                "mobilecdn.kugou.com" -> if (searches.incrementAndGet() == 1) {
                    jsonResp(req, 200, """{"data":{"info":[]}}""")
                } else {
                    jsonResp(req, 200, """{"data":{"info":[
                        {"songname_original":"夜空中最亮的星","songname":"夜空中最亮的星（古筝）","singername":"逃跑计划","duration":252,"hash":"201"},
                        {"songname":"夜空中最亮的星","singername":"逃跑计划","duration":252,"hash":"202"}
                    ]}}""")
                }
                "wwwapi.kugou.com" -> {
                    lookups.add(req.url.queryParameter("hash").orEmpty())
                    jsonResp(req, 200, """{"status":1,"data":{"play_url":"https://cdn.example.org/star.mp3","bitrate":320,"timelength":252000}}""")
                }
                else -> jsonResp(req, 404, "{}")
            }
        })
        val hit = engine.unblock("108135", "夜空中最亮的星", "逃跑计划", listOf("kugou"), 252_000L)
        assertEquals(2, searches.get())
        assertEquals(listOf("202"), lookups)
        assertNotNull(hit)
    }

    @Test
    fun kugouBackupUrlRecoversWhenPrimaryDeadOrRejectedAndForcesRealProbeEvenWithSkipProbe() {
        // 1) Primary returns 404 -> string play_backup_url recovers and wins
        val probedUrls1 = CopyOnWriteArrayList<String>()
        val engine1 = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> jsonResp(
                        req, 200,
                        """{"data":{"info":[{"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_a","hash":"h128_a","album_id":"9001"}]}}"""
                    )
                    u.contains("wwwapi.kugou.com") -> jsonResp(
                        req, 200,
                        """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/kg_dead_404.mp3","play_backup_url":"https://cdn.example.org/kg_backup_ok.mp3","bitrate":320,"timelength":229500}}"""
                    )
                    else -> jsonResp(req, 200, "{}")
                }
            },
            probeExecutor = { req ->
                val u = req.url.toString()
                probedUrls1.add(u)
                if (u.contains("kg_dead_404")) jsonResp(req, 404, "not found")
                else audioResp(req, 9_180_000L)
            }
        )
        val res1 = engine1.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L)
        assertNotNull(res1)
        assertEquals("https://cdn.example.org/kg_backup_ok.mp3", res1!!.url)
        assertEquals(320_000, res1.br)
        assertEquals(
            listOf("https://cdn.example.org/kg_dead_404.mp3", "https://cdn.example.org/kg_backup_ok.mp3"),
            probedUrls1.toList()
        )

        // 2) Primary equals rejectedUrl + array play_backup_url with blanks/dups/malformed items:
        //    only tries first distinct valid backup (at most 1); if backup #1 fails, does NOT try backup #2
        val probedUrls2 = CopyOnWriteArrayList<String>()
        val engine2 = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> jsonResp(
                        req, 200,
                        """{"data":{"info":[{"songname":"学不会","singername":"林俊杰","duration":230,"hash":"h_arr_1","album_id":"9002"}]}}"""
                    )
                    u.contains("wwwapi.kugou.com") -> jsonResp(
                        req, 200,
                        """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/rej.mp3","play_backup_url":["",null,123,"https://cdn.example.org/rej.mp3","https://cdn.example.org/bk_fail.mp3","https://cdn.example.org/bk_second_untouched.mp3"],"bitrate":128}}"""
                    )
                    else -> jsonResp(req, 200, "{}")
                }
            },
            probeExecutor = { req ->
                probedUrls2.add(req.url.toString())
                htmlResp(req, 200) // backup #1 fails content check
            }
        )
        val res2 = engine2.unblock(
            songId = "108134",
            songName = "学不会",
            artists = "林俊杰",
            enabledSources = listOf("kugou"),
            expectedDurationMs = 229_500L,
            rejectedUrl = "https://cdn.example.org/rej.mp3"
        )
        assertNull(res2)
        assertEquals(listOf("https://cdn.example.org/bk_fail.mp3"), probedUrls2.toList())
        assertEquals(
            SourceOutcomeCategory.AUDIO_REJECTED_CONTENT,
            engine2.getLastRequestDiagnostics()?.outcomes?.get("kugou")?.category
        )

        // 3) skipProbe=true:
        //    a) normal primary play_url does NOT trigger extra probe
        //    b) missing primary play_url -> backup URL STILL forces real audio probe (rejects 181KB trial, accepts real audio)
        val probedSkipOk = CopyOnWriteArrayList<String>()
        val engineSkipPrimaryOk = makeEngine(
            textHttpExecutor = { req ->
                if (req.url.toString().contains("mobilecdn.kugou.com")) {
                    jsonResp(req, 200, """{"data":{"info":[{"songname":"学不会","singername":"林俊杰","duration":230,"hash":"h_skip_ok"}]}}""")
                } else {
                    jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/primary_ok.mp3","play_backup_url":"https://cdn.example.org/bk_unused.mp3","bitrate":320}}""")
                }
            },
            probeExecutor = { req ->
                probedSkipOk.add(req.url.toString())
                audioResp(req)
            }
        )
        val resSkipPrimary = engineSkipPrimaryOk.unblock(
            "108134", "学不会", "林俊杰", listOf("kugou"), 229_500L, skipProbe = true
        )
        assertNotNull(resSkipPrimary)
        assertEquals("https://cdn.example.org/primary_ok.mp3", resSkipPrimary!!.url)
        assertFalse(resSkipPrimary.verified)
        assertEquals("Normal primary must not trigger extra probe under skipProbe=true", 0, probedSkipOk.size)

        val probedSkipBackup = CopyOnWriteArrayList<String>()
        val engineSkipBackupTrial = makeEngine(
            textHttpExecutor = { req ->
                if (req.url.toString().contains("mobilecdn.kugou.com")) {
                    jsonResp(req, 200, """{"data":{"info":[{"songname":"学不会","singername":"林俊杰","duration":230,"hash":"h_skip_bk"}]}}""")
                } else {
                    jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"","play_backup_url":["https://cdn.example.org/bk_trial_181k.mp3"],"bitrate":320}}""")
                }
            },
            probeExecutor = { req ->
                probedSkipBackup.add(req.url.toString())
                audioResp(req, 181_521L) // short trial must be caught even under skipProbe=true!
            }
        )
        assertNull(engineSkipBackupTrial.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L, skipProbe = true))
        assertEquals(listOf("https://cdn.example.org/bk_trial_181k.mp3"), probedSkipBackup.toList())
        assertEquals(
            SourceOutcomeCategory.AUDIO_REJECTED_DURATION,
            engineSkipBackupTrial.getLastRequestDiagnostics()?.outcomes?.get("kugou")?.category
        )
    }

    @Test
    fun kugouBackupUrlBlocksTrialPaidForbidden429DurationVersionCancelAndSurvivesMalformedFields() {
        // 1) Explicit non-retryable cases on primary/metadata must NEVER probe play_backup_url
        data class GuardCase(
            val name: String,
            val playApiBody: String,
            val probeCode: Int = 206,
            val probeBytes: Long = 9_200_000L,
            val expectedCat: SourceOutcomeCategory
        )
        val cases = listOf(
            GuardCase(
                "is_free_part",
                """{"status":1,"err_code":0,"data":{"is_free_part":1,"play_url":"https://cdn.example.org/p.mp3","play_backup_url":"https://cdn.example.org/bk.mp3","bitrate":320}}""",
                expectedCat = SourceOutcomeCategory.AUDIO_REJECTED_DURATION
            ),
            GuardCase(
                "privilege_vip_10",
                """{"status":1,"err_code":0,"data":{"privilege":10,"play_url":"https://cdn.example.org/p.mp3","play_backup_url":"https://cdn.example.org/bk.mp3","bitrate":320}}""",
                expectedCat = SourceOutcomeCategory.UNAUTHORIZED_OR_NOT_FOUND
            ),
            GuardCase(
                "pay_type_3",
                """{"status":1,"err_code":0,"data":{"pay_type":3,"play_url":"https://cdn.example.org/p.mp3","play_backup_url":"https://cdn.example.org/bk.mp3","bitrate":320}}""",
                expectedCat = SourceOutcomeCategory.UNAUTHORIZED_OR_NOT_FOUND
            ),
            GuardCase(
                "primary_http_403",
                """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/p.mp3","play_backup_url":"https://cdn.example.org/bk.mp3","bitrate":320}}""",
                probeCode = 403,
                expectedCat = SourceOutcomeCategory.UNAUTHORIZED_OR_NOT_FOUND
            ),
            GuardCase(
                "primary_http_429",
                """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/p.mp3","play_backup_url":"https://cdn.example.org/bk.mp3","bitrate":320}}""",
                probeCode = 429,
                expectedCat = SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR
            ),
            GuardCase(
                "primary_trial_181kb",
                """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/p.mp3","play_backup_url":"https://cdn.example.org/bk.mp3","bitrate":320}}""",
                probeCode = 206,
                probeBytes = 181_521L,
                expectedCat = SourceOutcomeCategory.AUDIO_REJECTED_DURATION
            ),
            GuardCase(
                "duration_conflict",
                """{"status":1,"err_code":0,"data":{"timelength":60000,"play_url":"https://cdn.example.org/p.mp3","play_backup_url":"https://cdn.example.org/bk.mp3","bitrate":320}}""",
                expectedCat = SourceOutcomeCategory.AUDIO_REJECTED_DURATION
            ),
            GuardCase(
                "version_conflict_live",
                """{"status":1,"err_code":0,"data":{"song_name":"学不会 (Live)","author_name":"林俊杰","timelength":230000,"play_url":"https://cdn.example.org/p.mp3","play_backup_url":"https://cdn.example.org/bk.mp3","bitrate":320}}""",
                expectedCat = SourceOutcomeCategory.AUDIO_REJECTED_CONTENT
            )
        )
        for (c in cases) {
            val probed = CopyOnWriteArrayList<String>()
            val engine = makeEngine(
                textHttpExecutor = { req ->
                    if (req.url.toString().contains("mobilecdn.kugou.com")) {
                        jsonResp(req, 200, """{"data":{"info":[{"songname":"学不会","singername":"林俊杰","duration":230,"hash":"h_guard_${c.name}"}]}}""")
                    } else {
                        jsonResp(req, 200, c.playApiBody)
                    }
                },
                probeExecutor = { req ->
                    probed.add(req.url.toString())
                    if (c.probeCode == 206) audioResp(req, c.probeBytes) else jsonResp(req, c.probeCode, "err")
                }
            )
            val res = engine.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L)
            assertNull("Must reject case=${c.name}", res)
            assertFalse(
                "Backup URL must NEVER be probed for case=${c.name}, probed=$probed",
                probed.any { it.contains("bk.mp3") }
            )
            assertEquals(
                "Outcome mismatch for case=${c.name}",
                c.expectedCat,
                engine.getLastRequestDiagnostics()?.outcomes?.get("kugou")?.category
            )
        }

        // 2) External cancellation after primary probe failure aborts before backup probe
        val cancelled = AtomicBoolean(false)
        val probedOnCancel = CopyOnWriteArrayList<String>()
        val cancelEngine = makeEngine(
            textHttpExecutor = { req ->
                if (req.url.toString().contains("mobilecdn.kugou.com")) {
                    jsonResp(req, 200, """{"data":{"info":[{"songname":"学不会","singername":"林俊杰","duration":230,"hash":"h_cancel"}]}}""")
                } else {
                    jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/p_404.mp3","play_backup_url":"https://cdn.example.org/bk_should_not_probe.mp3","bitrate":320}}""")
                }
            },
            probeExecutor = { req ->
                probedOnCancel.add(req.url.toString())
                cancelled.set(true)
                jsonResp(req, 404, "missing")
            }
        )
        assertNull(
            cancelEngine.unblock(
                "108134", "学不会", "林俊杰", listOf("kugou"), 229_500L,
                isCancelled = { cancelled.get() }
            )
        )
        assertEquals(listOf("https://cdn.example.org/p_404.mp3"), probedOnCancel.toList())

        // 3) Malformed JSON fields on candidate #1 must NOT crash batch; candidate #2 still wins
        val malformedEngine = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> jsonResp(
                        req, 200,
                        """{"data":{"info":[
                            {"songname":"学不会","singername":"林俊杰","duration":230,"320hash":["bad_arr"],"hash":"h_malformed_1","album_id":{"bad":1}},
                            {"songname":"学不会","singername":"林俊杰","duration":230,"hash":"h_good_2","album_id":"9009"}
                        ]}}"""
                    )
                    u.contains("hash=h_malformed_1") -> jsonResp(
                        req, 200,
                        """{"status":"1","err_code":"0","data":{"play_url":{"nested":true},"play_backup_url":{"oops":1},"bitrate":"bad"}}"""
                    )
                    u.contains("hash=h_good_2") -> jsonResp(
                        req, 200,
                        """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/kg_cand2_ok.mp3","bitrate":320}}"""
                    )
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        val malformedRes = malformedEngine.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L)
        assertNotNull(malformedRes)
        assertEquals("https://cdn.example.org/kg_cand2_ok.mp3", malformedRes!!.url)
    }

    @Test
    fun kugouStandardHashFallbackWithinCapPrioritizesNormalCandidatesAndRespectsAllGuards() {
        // 1) Strict match, no permission restriction, 320hash returns explicit status=1/err_code=0 with empty links:
        //    reuses same entry's distinct standard hash once, forces real probe even with skipProbe=true, reports actual 128k bitrate!
        val playRequests1 = CopyOnWriteArrayList<String>()
        val probeUrls1 = CopyOnWriteArrayList<String>()
        val searchCount1 = AtomicInteger(0)
        val engine1 = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> {
                        searchCount1.incrementAndGet()
                        jsonResp(
                            req, 200,
                            """{"data":{"info":[{"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_empty","hash":"h128_valid","album_id":"7788","privilege":0,"pay_type":0}]}}"""
                        )
                    }
                    u.contains("wwwapi.kugou.com") -> {
                        val h = req.url.queryParameter("hash") ?: ""
                        playRequests1.add(h)
                        if (h == "h320_empty") {
                            jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"","play_backup_url":"","privilege":0,"pay_type":0,"timelength":229500}}""")
                        } else {
                            jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/kg_std_128.mp3","bitrate":128,"timelength":229500}}""")
                        }
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            },
            probeExecutor = { req ->
                probeUrls1.add(req.url.toString())
                audioResp(req, 3_672_000L) // ~128kbps * 229.5s
            }
        )
        val res1 = engine1.unblock(
            "108134", "学不会", "林俊杰", listOf("kugou"), 229_500L,
            skipProbe = true,
            allowKugouStdHashDowngrade = true
        )
        assertNotNull(res1)
        assertEquals("https://cdn.example.org/kg_std_128.mp3", res1!!.url)
        assertEquals(128_000, res1.br)
        assertFalse(res1.verified)
        assertEquals(1, searchCount1.get())
        assertEquals(listOf("h320_empty", "h128_valid"), playRequests1.toList())
        assertEquals(listOf("https://cdn.example.org/kg_std_128.mp3"), probeUrls1.toList())

        // 2) Normal candidate #2 wins BEFORE Phase 2 standard-hash fallback (does not displace normal candidates!)
        val playRequests2 = CopyOnWriteArrayList<String>()
        val engine2 = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> jsonResp(
                        req, 200,
                        """{"data":{"info":[
                            {"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_c1","hash":"h128_c1","album_id":"101"},
                            {"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_c2","hash":"h128_c2","album_id":"102"}
                        ]}}"""
                    )
                    u.contains("wwwapi.kugou.com") -> {
                        val h = req.url.queryParameter("hash") ?: ""
                        playRequests2.add(h)
                        if (h == "h320_c1") {
                            jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":""}}""")
                        } else {
                            jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/c2_320.mp3","bitrate":320}}""")
                        }
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        val res2 = engine2.unblock(
            "108134", "学不会", "林俊杰", listOf("kugou"), 229_500L,
            allowKugouStdHashDowngrade = true
        )
        assertNotNull(res2)
        assertEquals("https://cdn.example.org/c2_320.mp3", res2!!.url)
        assertEquals(listOf("h320_c1", "h320_c2"), playRequests2.toList())

        // 3) Total parse cap remains strictly <= 3 (3 primary candidates -> zero 4th std-hash request)
        val playRequests3 = CopyOnWriteArrayList<String>()
        val engine3 = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> jsonResp(
                        req, 200,
                        """{"data":{"info":[
                            {"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_1","hash":"h128_1"},
                            {"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_2","hash":"h128_2"},
                            {"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_3","hash":"h128_3"}
                        ]}}"""
                    )
                    u.contains("wwwapi.kugou.com") -> {
                        playRequests3.add(req.url.queryParameter("hash") ?: "")
                        jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":""}}""")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        assertNull(
            engine3.unblock(
                "108134", "学不会", "林俊杰", listOf("kugou"), 229_500L,
                allowKugouStdHashDowngrade = true
            )
        )
        assertEquals(listOf("h320_1", "h320_2", "h320_3"), playRequests3.toList())

        // 4) Blocked during cooldown, business error (err_code!=0), privilege!=0, duplicate hash, low budget, and param injection
        val playReqsCooldown = CopyOnWriteArrayList<String>()
        val cooledEngine = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> jsonResp(
                        req, 200,
                        """{"data":{"info":[{"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_cool","hash":"h128_cool"}]}}"""
                    )
                    u.contains("wwwapi.kugou.com") -> {
                        playReqsCooldown.add(req.url.queryParameter("hash") ?: "")
                        jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":""}}""")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        repeat(3) { cooledEngine.healthTracker.recordFailure("kugou") }
        assertTrue(cooledEngine.healthTracker.isCoolingDown("kugou"))
        assertNull(
            cooledEngine.unblock(
                "108134", "学不会", "林俊杰", listOf("kugou"), 229_500L,
                allowKugouStdHashDowngrade = true
            )
        )
        assertEquals(listOf("h320_cool"), playReqsCooldown.toList())

        // Low remaining budget (< MIN_KUGOU_STD_HASH_BUDGET_MS) blocks Phase 2
        val playReqsBudget = CopyOnWriteArrayList<String>()
        val lowBudgetEngine = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> jsonResp(
                        req, 200,
                        """{"data":{"info":[{"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_low","hash":"h128_low"}]}}"""
                    )
                    u.contains("wwwapi.kugou.com") -> {
                        playReqsBudget.add(req.url.queryParameter("hash") ?: "")
                        jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":""}}""")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            },
            raceTimeoutMs = 1_000L
        )
        assertNull(
            lowBudgetEngine.unblock(
                "108134", "学不会", "林俊杰", listOf("kugou"), 229_500L,
                allowKugouStdHashDowngrade = true
            )
        )
        assertEquals(listOf("h320_low"), playReqsBudget.toList())

        // Parameter injection via hash / album_id is strictly blocked
        val seenPlayUrls = CopyOnWriteArrayList<String>()
        val injectEngine = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> jsonResp(
                        req, 200,
                        """{"data":{"info":[
                            {"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"bad&mid=999","hash":"safe_hash_ok","album_id":"123&extra=injected"}
                        ]}}"""
                    )
                    u.contains("wwwapi.kugou.com") -> {
                        seenPlayUrls.add(u)
                        jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/kg_safe.mp3","bitrate":128}}""")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        val safeRes = injectEngine.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L)
        assertNotNull(safeRes)
        assertEquals(1, seenPlayUrls.size)
        assertTrue(seenPlayUrls[0].contains("hash=safe_hash_ok&album_id=&mid=1"))
        assertFalse(seenPlayUrls[0].contains("extra=injected"))
        assertFalse(seenPlayUrls[0].contains("mid=999"))
    }

    @Test
    fun round1FourthUsableIdHitsDirectlyWithoutSecondarySearchOnKuwoMiguAndKugou() {
        // 1) Kuwo: items #1..#3 match strictly but lack usable MUSICRID; item #4 has MUSIC_904 -> round 1 hit, 0 secondary search
        val kwSearchCount = AtomicInteger(0)
        val kwProbed = CopyOnWriteArrayList<String>()
        val kwEngine = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("search.kuwo.cn") -> {
                        kwSearchCount.incrementAndGet()
                        jsonResp(
                            req, 200,
                            """{"abslist":[
                                {"SONGNAME":"学不会","ARTIST":"林俊杰","DURATION":"230","MUSICRID":""},
                                {"SONGNAME":"学不会","ARTIST":"林俊杰","DURATION":"230","MUSICRID":"INVALID"},
                                {"SONGNAME":"学不会","ARTIST":"林俊杰","DURATION":"230"},
                                {"SONGNAME":"学不会","ARTIST":"林俊杰","DURATION":"230","MUSICRID":"MUSIC_904"}
                            ]}"""
                        )
                    }
                    u.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid") ?: ""
                        kwProbed.add(rid)
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                    }
                    else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                }
            }
        )
        val kwRes = kwEngine.unblock("108134", "學不會 (Bonus)", "林俊傑", listOf("kuwo"), 229_500L)
        assertNotNull(kwRes)
        assertEquals("https://cdn.example.org/kw_904.mp3", kwRes!!.url)
        assertEquals(1, kwSearchCount.get())
        assertEquals(listOf("904"), kwProbed.toList())
        assertFalse(kwEngine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.secondarySearchAttempted)

        // 2) Migu: items #1..#3 lack copyrightId/contentId; item #4 has valid C4/K4 -> round 1 hit, 0 secondary search
        val mgSearchCount = AtomicInteger(0)
        val mgProbed = CopyOnWriteArrayList<String>()
        val mgEngine = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("pd.musicapp.migu.cn") -> {
                        mgSearchCount.incrementAndGet()
                        jsonResp(
                            req, 200,
                            """{"songResultData":{"result":[
                                {"name":"学不会","singers":[{"name":"林俊杰"}],"duration":230,"copyrightId":"","contentId":""},
                                {"name":"学不会","singers":[{"name":"林俊杰"}],"duration":230,"copyrightId":"ONLY_C"},
                                {"name":"学不会","singers":[{"name":"林俊杰"}],"duration":230},
                                {"name":"学不会","singers":[{"name":"林俊杰"}],"duration":230,"copyrightId":"60054700004","contentId":"60054710004"}
                            ]}}"""
                        )
                    }
                    u.contains("c.musicapp.migu.cn") -> {
                        val cid = req.url.queryParameter("copyrightId") ?: ""
                        mgProbed.add(cid)
                        jsonResp(req, 200, """{"resource":[{"duration":"03:50","newRateFormats":[{"androidUrl":"https://freetyst.nf.migu.cn/mg_$cid.mp3"}]}]}""")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        val mgRes = mgEngine.unblock("108134", "學不會 (Bonus)", "林俊傑", listOf("migu"), 229_500L)
        assertNotNull(mgRes)
        assertEquals("https://freetyst.nf.migu.cn/mg_60054700004.mp3", mgRes!!.url)
        assertEquals(1, mgSearchCount.get())
        assertEquals(listOf("60054700004"), mgProbed.toList())
        assertFalse(mgEngine.getLastRequestDiagnostics()!!.outcomes["migu"]!!.secondarySearchAttempted)

        // 3) Kugou: items #1..#3 lack/have invalid hash; item #4 has valid hash h_valid_4 -> round 1 hit, 0 secondary search
        val kgSearchCount = AtomicInteger(0)
        val kgProbed = CopyOnWriteArrayList<String>()
        val kgEngine = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> {
                        kgSearchCount.incrementAndGet()
                        jsonResp(
                            req, 200,
                            """{"data":{"info":[
                                {"songname":"学不会","singername":"林俊杰","duration":230,"hash":""},
                                {"songname":"学不会","singername":"林俊杰","duration":230,"hash":"bad&inject=1"},
                                {"songname":"学不会","singername":"林俊杰","duration":230},
                                {"songname":"学不会","singername":"林俊杰","duration":230,"hash":"h_valid_4","album_id":"4004"}
                            ]}}"""
                        )
                    }
                    u.contains("wwwapi.kugou.com") -> {
                        val h = req.url.queryParameter("hash") ?: ""
                        kgProbed.add(h)
                        jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/kg_$h.mp3","bitrate":320}}""")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        val kgRes = kgEngine.unblock("108134", "學不會 (Bonus)", "林俊傑", listOf("kugou"), 229_500L)
        assertNotNull(kgRes)
        assertEquals("https://cdn.example.org/kg_h_valid_4.mp3", kgRes!!.url)
        assertEquals(1, kgSearchCount.get())
        assertEquals(listOf("h_valid_4"), kgProbed.toList())
        assertFalse(kgEngine.getLastRequestDiagnostics()!!.outcomes["kugou"]!!.secondarySearchAttempted)

        // 4) Negative check: #1..#3 lack ID and #4 is a filtered wrong-artist track -> NEVER allowed through!
        val negProbes = AtomicInteger(0)
        val negEngine = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> jsonResp(
                        req, 200,
                        """{"data":{"info":[
                            {"songname":"学不会","singername":"林俊杰","duration":230,"hash":""},
                            {"songname":"学不会","singername":"林俊杰","duration":230,"hash":""},
                            {"songname":"学不会","singername":"林俊杰","duration":230,"hash":""},
                            {"songname":"学不会","singername":"完全无关歌手","duration":230,"hash":"h_wrong_artist"}
                        ]}}"""
                    )
                    u.contains("wwwapi.kugou.com") -> {
                        negProbes.incrementAndGet()
                        jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/wrong.mp3","bitrate":320}}""")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        assertNull(negEngine.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L))
        assertEquals(0, negProbes.get())
    }

    @Test
    fun kugouStandardHashDowngradeRequiresExplicitAutoOptInAndIsolatesVerifiedCache() {
        // 1) Default (allowKugouStdHashDowngrade=false), skipProbe=true alone, forceRefresh=true,
        //    prefetch handoff epoch, and external tracks must NEVER trigger Phase 2 standard-hash downgrade.
        val reqHashes = CopyOnWriteArrayList<String>()
        val probeUrls = CopyOnWriteArrayList<String>()
        val engine = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> jsonResp(
                        req, 200,
                        """{"data":{"info":[{"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_opt","hash":"h128_opt","album_id":"7788","privilege":0,"pay_type":0}]}}"""
                    )
                    u.contains("wwwapi.kugou.com") -> {
                        val h = req.url.queryParameter("hash") ?: ""
                        reqHashes.add(h)
                        if (h == "h320_opt") {
                            jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"","play_backup_url":"","privilege":0,"pay_type":0,"timelength":229500}}""")
                        } else {
                            jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/kg_opt_128.mp3","bitrate":128,"timelength":229500}}""")
                        }
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            },
            probeExecutor = { req ->
                probeUrls.add(req.url.toString())
                audioResp(req, 3_672_000L)
            }
        )

        // Default false (skipProbe=false)
        assertNull(engine.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L))
        assertEquals(listOf("h320_opt"), reqHashes.toList())
        assertTrue(probeUrls.isEmpty())

        // skipProbe=true alone must NOT authorize downgrade
        reqHashes.clear()
        assertNull(engine.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L, skipProbe = true))
        assertEquals(listOf("h320_opt"), reqHashes.toList())

        // forceRefresh=true blocks downgrade even if flag passed
        reqHashes.clear()
        assertNull(
            engine.unblock(
                "108134", "学不会", "林俊杰", listOf("kugou"), 229_500L,
                forceRefresh = true,
                allowKugouStdHashDowngrade = true
            )
        )
        assertEquals(listOf("h320_opt"), reqHashes.toList())

        // Prefetch (speculativePrefetchHandoffEpoch != null) blocks downgrade even if flag passed
        reqHashes.clear()
        assertNull(
            engine.unblock(
                "108134", "学不会", "林俊杰", listOf("kugou"), 229_500L,
                speculativePrefetchHandoffEpoch = engine.currentPrefetchHandoffEpoch(),
                allowKugouStdHashDowngrade = true
            )
        )
        assertEquals(listOf("h320_opt"), reqHashes.toList())

        // External track (ext_joox_... or originalSource="joox") blocks downgrade even if flag passed
        reqHashes.clear()
        assertNull(
            engine.unblock(
                "ext_joox_MTIzNDU", "学不会", "林俊杰", listOf("kugou"), 229_500L,
                originalSource = "joox",
                allowKugouStdHashDowngrade = true
            )
        )
        assertEquals(listOf("h320_opt"), reqHashes.toList())

        // 2) Cache isolation: opt-in hit populates only the opt-in cache key;
        //    subsequent default/manual/download caller MUST NOT read the cached downgraded URL!
        reqHashes.clear()
        probeUrls.clear()
        val optInHit = engine.unblock(
            "108134", "学不会", "林俊杰", listOf("kugou"), 229_500L,
            skipProbe = false,
            allowKugouStdHashDowngrade = true
        )
        assertNotNull(optInHit)
        assertEquals("https://cdn.example.org/kg_opt_128.mp3", optInHit!!.url)
        assertEquals(128_000, optInHit.br)
        assertTrue(optInHit.verified)
        assertFalse(optInHit.fromCache)
        assertEquals(listOf("h320_opt", "h128_opt"), reqHashes.toList())

        // Immediately followed by non-opt-in (manual/download/default) request on the SAME engine & song:
        reqHashes.clear()
        val manualAfterOptIn = engine.unblock(
            "108134", "学不会", "林俊杰", listOf("kugou"), 229_500L,
            skipProbe = false,
            allowKugouStdHashDowngrade = false
        )
        assertNull("Non-opt-in caller must NEVER read downgraded result from verifiedUrlCache", manualAfterOptIn)
        assertEquals(listOf("h320_opt"), reqHashes.toList())

        // Another opt-in caller hits its own isolated cache cleanly
        reqHashes.clear()
        val optInCached = engine.unblock(
            "108134", "学不会", "林俊杰", listOf("kugou"), 229_500L,
            skipProbe = false,
            allowKugouStdHashDowngrade = true
        )
        assertNotNull(optInCached)
        assertTrue(optInCached!!.fromCache)
        assertEquals("https://cdn.example.org/kg_opt_128.mp3", optInCached.url)
        assertTrue(reqHashes.isEmpty())
        engine.onPlaybackRouteChanged()
        assertFalse("a new route must drop the old verified link", engine.unblock(
            "108134", "学不会", "林俊杰", listOf("kugou"), 229_500L,
            allowKugouStdHashDowngrade = true
        )!!.fromCache)
        assertEquals(listOf("h320_opt", "h128_opt"), reqHashes.toList())

        // forceRefresh invalidates BOTH base and downgraded cache partitions
        reqHashes.clear()
        assertNull(
            engine.unblock(
                "108134", "学不会", "林俊杰", listOf("kugou"), 229_500L,
                forceRefresh = true,
                allowKugouStdHashDowngrade = false
            )
        )
        reqHashes.clear()
        val afterRefresh = engine.unblock(
            "108134", "学不会", "林俊杰", listOf("kugou"), 229_500L,
            skipProbe = false,
            allowKugouStdHashDowngrade = true
        )
        assertNotNull(afterRefresh)
        assertFalse("Cache must have been cleared by forceRefresh", afterRefresh!!.fromCache)
        assertEquals(listOf("h320_opt", "h128_opt"), reqHashes.toList())

        // 3) Cache key helper explicitly partitions kugou downgrade opt-in while keeping non-kugou keys untouched
        val keyDefault = MusicUnblockEngine.buildVerifiedCacheKey("netease", "108134", "学不会", "林俊杰", 229_500L, listOf("kugou"), false)
        val keyOptIn = MusicUnblockEngine.buildVerifiedCacheKey("netease", "108134", "学不会", "林俊杰", 229_500L, listOf("kugou"), true)
        assertTrue(keyDefault != keyOptIn)
        val kuwoDefault = MusicUnblockEngine.buildVerifiedCacheKey("netease", "108134", "学不会", "林俊杰", 229_500L, listOf("kuwo"), false)
        val kuwoOptIn = MusicUnblockEngine.buildVerifiedCacheKey("netease", "108134", "学不会", "林俊杰", 229_500L, listOf("kuwo"), true)
        assertEquals(kuwoDefault, kuwoOptIn)
    }

    @Test
    fun kugouRateLimit429ImmediatelyAbortsRemainingCandidatesAndBackupsWithoutRetry() {
        val twoCandidatesSearch = """{"data":{"info":[
            {"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_c1","hash":"h128_c1","album_id":"101"},
            {"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_c2","hash":"h128_c2","album_id":"102"}
        ]}}"""

        // Case 1: play/getdata HTTP 429 on candidate #1 -> immediately aborts; candidate #2 is NEVER requested
        val playReqs1 = CopyOnWriteArrayList<String>()
        val engine1 = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> jsonResp(req, 200, twoCandidatesSearch)
                    u.contains("wwwapi.kugou.com") -> {
                        val h = req.url.queryParameter("hash") ?: ""
                        playReqs1.add(h)
                        if (h == "h320_c1") jsonResp(req, 429, "too many requests")
                        else jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/c2_should_not_run.mp3","bitrate":320}}""")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        assertNull(engine1.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L, allowKugouStdHashDowngrade = true))
        assertEquals(listOf("h320_c1"), playReqs1.toList())
        assertEquals(
            SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR,
            engine1.getLastRequestDiagnostics()?.outcomes?.get("kugou")?.category
        )

        // Case 2: play/getdata JSON err_code=429 on candidate #1 -> immediately aborts; candidate #2 is NEVER requested
        val playReqs2 = CopyOnWriteArrayList<String>()
        val engine2 = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> jsonResp(req, 200, twoCandidatesSearch)
                    u.contains("wwwapi.kugou.com") -> {
                        val h = req.url.queryParameter("hash") ?: ""
                        playReqs2.add(h)
                        if (h == "h320_c1") jsonResp(req, 200, """{"status":0,"err_code":429,"data":{}}""")
                        else jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/c2_should_not_run.mp3","bitrate":320}}""")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        assertNull(engine2.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L, allowKugouStdHashDowngrade = true))
        assertEquals(listOf("h320_c1"), playReqs2.toList())
        assertEquals(
            SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR,
            engine2.getLastRequestDiagnostics()?.outcomes?.get("kugou")?.category
        )

        // Case 3: primary audio probe HTTP 429 on candidate #1 -> neither backup URL nor candidate #2 is requested
        val playReqs3 = CopyOnWriteArrayList<String>()
        val probeUrls3 = CopyOnWriteArrayList<String>()
        val engine3 = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> jsonResp(req, 200, twoCandidatesSearch)
                    u.contains("wwwapi.kugou.com") -> {
                        val h = req.url.queryParameter("hash") ?: ""
                        playReqs3.add(h)
                        if (h == "h320_c1") {
                            jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/c1_429.mp3","play_backup_url":"https://cdn.example.org/c1_bk.mp3","bitrate":320}}""")
                        } else {
                            jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/c2_ok.mp3","bitrate":320}}""")
                        }
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            },
            probeExecutor = { req ->
                val u = req.url.toString()
                probeUrls3.add(u)
                if (u.contains("c1_429")) jsonResp(req, 429, "rate limit") else audioResp(req)
            }
        )
        assertNull(engine3.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L, allowKugouStdHashDowngrade = true))
        assertEquals(listOf("h320_c1"), playReqs3.toList())
        assertEquals(listOf("https://cdn.example.org/c1_429.mp3"), probeUrls3.toList())
        assertEquals(
            SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR,
            engine3.getLastRequestDiagnostics()?.outcomes?.get("kugou")?.category
        )

        // Case 4: backup audio probe HTTP 429 on candidate #1 -> immediately aborts; candidate #2 is NEVER requested
        val playReqs4 = CopyOnWriteArrayList<String>()
        val probeUrls4 = CopyOnWriteArrayList<String>()
        val engine4 = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> jsonResp(req, 200, twoCandidatesSearch)
                    u.contains("wwwapi.kugou.com") -> {
                        val h = req.url.queryParameter("hash") ?: ""
                        playReqs4.add(h)
                        if (h == "h320_c1") {
                            jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/c1_404.mp3","play_backup_url":"https://cdn.example.org/c1_bk_429.mp3","bitrate":320}}""")
                        } else {
                            jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/c2_ok.mp3","bitrate":320}}""")
                        }
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            },
            probeExecutor = { req ->
                val u = req.url.toString()
                probeUrls4.add(u)
                when {
                    u.contains("c1_404") -> jsonResp(req, 404, "not found")
                    u.contains("c1_bk_429") -> jsonResp(req, 429, "rate limit")
                    else -> audioResp(req)
                }
            }
        )
        assertNull(engine4.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L, allowKugouStdHashDowngrade = true))
        assertEquals(listOf("h320_c1"), playReqs4.toList())
        assertEquals(
            listOf("https://cdn.example.org/c1_404.mp3", "https://cdn.example.org/c1_bk_429.mp3"),
            probeUrls4.toList()
        )
        assertEquals(
            SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR,
            engine4.getLastRequestDiagnostics()?.outcomes?.get("kugou")?.category
        )

        // Case 5 (contrast): genuine audio content failure on candidate #1 is NOT confused with 429 -> candidate #2 still succeeds
        val playReqs5 = CopyOnWriteArrayList<String>()
        val engine5 = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> jsonResp(req, 200, twoCandidatesSearch)
                    u.contains("wwwapi.kugou.com") -> {
                        val h = req.url.queryParameter("hash") ?: ""
                        playReqs5.add(h)
                        if (h == "h320_c1") {
                            jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/c1_html.mp3","bitrate":320}}""")
                        } else {
                            jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/c2_ok.mp3","bitrate":320}}""")
                        }
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            },
            probeExecutor = { req ->
                if (req.url.toString().contains("c1_html")) htmlResp(req, 200) else audioResp(req)
            }
        )
        val res5 = engine5.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L)
        assertNotNull(res5)
        assertEquals("https://cdn.example.org/c2_ok.mp3", res5!!.url)
        assertEquals(listOf("h320_c1", "h320_c2"), playReqs5.toList())
    }

    @Test
    fun kugouStandardHashDowngradeRejectsMalformedNonEmptyLinksAndRestrictedMetadata() {
        data class RejectCase(
            val name: String,
            val searchItemJson: String,
            val playBody320: String
        )

        val baseSearchItem =
            """{"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_bad","hash":"h128_never","album_id":"7001"}"""
        val emptyOkPlayBody =
            """{"status":1,"err_code":0,"data":{"play_url":"","play_backup_url":"","privilege":0,"pay_type":0,"timelength":229500}}"""

        val cases = listOf(
            RejectCase(
                "malformed_object_play_url",
                baseSearchItem,
                """{"status":1,"err_code":0,"data":{"play_url":{"nested":true},"play_backup_url":"","privilege":0,"pay_type":0}}"""
            ),
            RejectCase(
                "non_http_non_empty_play_url",
                baseSearchItem,
                """{"status":1,"err_code":0,"data":{"play_url":"invalid_non_http_url","play_backup_url":"","privilege":0,"pay_type":0}}"""
            ),
            RejectCase(
                "numeric_play_url",
                baseSearchItem,
                """{"status":1,"err_code":0,"data":{"play_url":12345,"play_backup_url":"","privilege":0,"pay_type":0}}"""
            ),
            RejectCase(
                "malformed_backup_url_array_item",
                baseSearchItem,
                """{"status":1,"err_code":0,"data":{"play_url":"","play_backup_url":["ftp://bad.example/a.mp3"],"privilege":0,"pay_type":0}}"""
            ),
            RejectCase(
                "malformed_backup_url_object",
                baseSearchItem,
                """{"status":1,"err_code":0,"data":{"play_url":"","play_backup_url":{"oops":1},"privilege":0,"pay_type":0}}"""
            ),
            RejectCase(
                "malformed_privilege_string_in_data",
                baseSearchItem,
                """{"status":1,"err_code":0,"data":{"play_url":"","play_backup_url":"","privilege":"vip","pay_type":0}}"""
            ),
            RejectCase(
                "nonzero_fail_process_in_data",
                baseSearchItem,
                """{"status":1,"err_code":0,"data":{"play_url":"","play_backup_url":"","fail_process":4,"privilege":0,"pay_type":0}}"""
            ),
            RejectCase(
                "trans_param_pay_block_in_data",
                baseSearchItem,
                """{"status":1,"err_code":0,"data":{"play_url":"","play_backup_url":"","trans_param":{"pay_block_tpl":1}}}"""
            ),
            RejectCase(
                "has_privilege_false_in_data",
                baseSearchItem,
                """{"status":1,"err_code":0,"data":{"play_url":"","play_backup_url":"","has_privilege":false}}"""
            ),
            RejectCase(
                "search_item_pay_type_320_restricted",
                """{"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_bad","hash":"h128_never","album_id":"7001","pay_type_320":3}""",
                emptyOkPlayBody
            ),
            RejectCase(
                "search_item_fail_process_320_restricted",
                """{"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_bad","hash":"h128_never","album_id":"7001","fail_process_320":4}""",
                emptyOkPlayBody
            ),
            RejectCase(
                "search_item_malformed_privilege",
                """{"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_bad","hash":"h128_never","album_id":"7001","privilege":{"vip":true}}""",
                emptyOkPlayBody
            )
        )

        for (c in cases) {
            val reqHashes = CopyOnWriteArrayList<String>()
            val engine = makeEngine(
                textHttpExecutor = { req ->
                    val u = req.url.toString()
                    when {
                        u.contains("mobilecdn.kugou.com") -> jsonResp(req, 200, """{"data":{"info":[${c.searchItemJson}]}}""")
                        u.contains("wwwapi.kugou.com") -> {
                            val h = req.url.queryParameter("hash") ?: ""
                            reqHashes.add(h)
                            if (h == "h320_bad") jsonResp(req, 200, c.playBody320)
                            else jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/should_never_hit.mp3","bitrate":128}}""")
                        }
                        else -> jsonResp(req, 200, "{}")
                    }
                }
            )
            val res = engine.unblock(
                "108134", "学不会", "林俊杰", listOf("kugou"), 229_500L,
                allowKugouStdHashDowngrade = true
            )
            assertNull("Must NOT downgrade for case=${c.name}", res)
            assertEquals("Must NOT request h128_never for case=${c.name}", listOf("h320_bad"), reqHashes.toList())
        }
    }

    @Test
    fun kugouEndpointBusinessRejection30020AbortsRemainingCandidatesWithoutGlobalCooldownOrDowngrade() {
        val threeCandidatesSearch = """{"data":{"info":[
            {"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_c1","hash":"h128_c1","album_id":"101"},
            {"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_c2","hash":"h128_c2","album_id":"102"},
            {"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_c3","hash":"h128_c3","album_id":"103"}
        ]}}"""
        val proven30020Body =
            """{"status":0,"err_code":30020,"data":{"SSA-HMID":"1","is_publish":1,"privilege":0,"SSA-CODE":"placeholder_code"}}"""

        val playReqs = CopyOnWriteArrayList<String>()
        val engine = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> jsonResp(req, 200, threeCandidatesSearch)
                    u.contains("wwwapi.kugou.com") -> {
                        val h = req.url.queryParameter("hash") ?: ""
                        playReqs.add(h)
                        if (h == "h320_c1") jsonResp(req, 200, proven30020Body)
                        else jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/c2_should_not_run.mp3","bitrate":320}}""")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        // Repeat 3 foreground tracks to prove proven 30020+SSA-CODE+SSA-HMID aborts remaining candidates
        // in each attempt while NEVER triggering global source cooldown or Phase 2 downgrade
        for (idx in 1..3) {
            playReqs.clear()
            val res = engine.unblock(
                "10813$idx", "学不会", "林俊杰", listOf("kugou"), 229_500L,
                allowKugouStdHashDowngrade = true
            )
            assertNull("Must fail cleanly on proven 30020 rejection", res)
            assertEquals("Must abort after candidate #1 (no c2/c3, no Phase 2)", listOf("h320_c1"), playReqs.toList())
            val rec = engine.getLastRequestDiagnostics()?.outcomes?.get("kugou")
            assertNotNull(rec)
            assertEquals(SourceOutcomeCategory.UNAUTHORIZED_OR_NOT_FOUND, rec!!.category)
            assertFalse("Must NOT penalize health on 30020 rejection", rec.penalizedHealth)
            assertEquals(1, rec.failureDetailCounts[MusicUnblockEngine.Companion.KugouFailureDetail.API_BUSINESS_REJECTED.code])
            assertNull(rec.failureDetailCounts[MusicUnblockEngine.Companion.KugouFailureDetail.VALID_EMPTY_LINK.code])
            assertFalse("Must NOT cool down kugou globally on 30020 rejection", engine.healthTracker.isCoolingDown("kugou"))
        }
    }

    @Test
    fun kugouUnverifiedCodesAndPartialOrMalformedSsaDoNotAbortSubsequentValidCandidate() {
        val twoCandidatesSearch = """{"data":{"info":[
            {"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_n1","hash":"h128_n1","album_id":"101"},
            {"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_n2","hash":"h128_n2","album_id":"102"}
        ]}}"""

        val nonEndpointCases = listOf(
            "unverified_20010" to """{"status":0,"err_code":20010,"data":{}}""",
            "only_ssa_code" to """{"status":0,"err_code":30020,"data":{"SSA-CODE":"only_code"}}""",
            "only_ssa_hmid" to """{"status":0,"err_code":30020,"data":{"SSA-HMID":"1"}}""",
            "blank_ssa_code" to """{"status":0,"err_code":30020,"data":{"SSA-CODE":"   ","SSA-HMID":"1"}}""",
            "malformed_ssa_code_obj" to """{"status":0,"err_code":30020,"data":{"SSA-CODE":{"nested":true},"SSA-HMID":"1"}}""",
            "status_1_with_30020" to """{"status":1,"err_code":30020,"data":{"SSA-CODE":"abc","SSA-HMID":"1"}}""",
            "err_999_with_ssa_pair" to """{"status":0,"err_code":999,"data":{"SSA-CODE":"abc","SSA-HMID":"1"}}""",
            "numeric_ssa_hmid" to """{"status":0,"err_code":30020,"data":{"SSA-CODE":"abc","SSA-HMID":1}}""",
            "numeric_ssa_code" to """{"status":0,"err_code":30020,"data":{"SSA-CODE":12345,"SSA-HMID":"1"}}""",
            "float_status_0_5" to """{"status":0.5,"err_code":30020,"data":{"SSA-CODE":"abc","SSA-HMID":"1"}}""",
            "float_err_30020_9" to """{"status":0,"err_code":30020.9,"data":{"SSA-CODE":"abc","SSA-HMID":"1"}}""",
            "float_err_30020_0" to """{"status":0,"err_code":30020.0,"data":{"SSA-CODE":"abc","SSA-HMID":"1"}}""",
            "overflow_err_code" to """{"status":0,"err_code":4294997316,"data":{"SSA-CODE":"abc","SSA-HMID":"1"}}""",
            "string_status_and_err" to """{"status":"0","err_code":"30020","data":{"SSA-CODE":"abc","SSA-HMID":"1"}}"""
        )

        for ((label, cand1Body) in nonEndpointCases) {
            val playReqs = CopyOnWriteArrayList<String>()
            val engine = makeEngine(
                textHttpExecutor = { req ->
                    val u = req.url.toString()
                    when {
                        u.contains("mobilecdn.kugou.com") -> jsonResp(req, 200, twoCandidatesSearch)
                        u.contains("wwwapi.kugou.com") -> {
                            val h = req.url.queryParameter("hash") ?: ""
                            playReqs.add(h)
                            if (h == "h320_n1") jsonResp(req, 200, cand1Body)
                            else jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/n2_ok.mp3","bitrate":320}}""")
                        }
                        else -> jsonResp(req, 200, "{}")
                    }
                }
            )
            val res = engine.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L, allowKugouStdHashDowngrade = true)
            assertNotNull("Subsequent valid candidate #2 must still win for $label", res)
            assertEquals("https://cdn.example.org/n2_ok.mp3", res!!.url)
            assertEquals("Must probe candidate #2 after non-endpoint rejection for $label", listOf("h320_n1", "h320_n2"), playReqs.toList())
            assertFalse("Unverified/partial rejection must NOT activate prefetch yield for $label", engine.isKugouPrefetchYieldActive())
        }

        // 429 retains highest priority even if SSA markers appear in data
        val playReqs429 = CopyOnWriteArrayList<String>()
        val engine429 = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> jsonResp(req, 200, twoCandidatesSearch)
                    u.contains("wwwapi.kugou.com") -> {
                        val h = req.url.queryParameter("hash") ?: ""
                        playReqs429.add(h)
                        if (h == "h320_n1") jsonResp(req, 200, """{"status":0,"err_code":429,"data":{"SSA-CODE":"abc","SSA-HMID":"1"}}""")
                        else jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/n2_ok.mp3","bitrate":320}}""")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        assertNull(engine429.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L, allowKugouStdHashDowngrade = true))
        assertEquals(listOf("h320_n1"), playReqs429.toList())
        val rec429 = engine429.getLastRequestDiagnostics()?.outcomes?.get("kugou")!!
        assertEquals(SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR, rec429.category)
        assertEquals(1, rec429.failureDetailCounts[MusicUnblockEngine.Companion.KugouFailureDetail.RATE_LIMITED.code])
        assertFalse(engine429.isKugouPrefetchYieldActive())

        // Malformed fractional status=1.9 / err_code=0.1 must NEVER truncate to 1/0 or enter Phase 2 downgrade,
        // and err_code=429 still wins priority even when status is malformed (0.5).
        val floatDowngradeReqs = CopyOnWriteArrayList<String>()
        val floatEngine = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> jsonResp(
                        req, 200,
                        """{"data":{"info":[{"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_flt","hash":"h128_flt","album_id":"101"}]}}"""
                    )
                    u.contains("wwwapi.kugou.com") -> {
                        val h = req.url.queryParameter("hash") ?: ""
                        floatDowngradeReqs.add(h)
                        if (h == "h320_flt") jsonResp(req, 200, """{"status":1.9,"err_code":0.1,"data":{"play_url":"","play_backup_url":""}}""")
                        else jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/should_never_downgrade.mp3","bitrate":128}}""")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        assertNull(floatEngine.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L, allowKugouStdHashDowngrade = true))
        assertEquals(listOf("h320_flt"), floatDowngradeReqs.toList())
        assertEquals(
            1,
            floatEngine.getLastRequestDiagnostics()?.outcomes?.get("kugou")?.failureDetailCounts?.get(
                MusicUnblockEngine.Companion.KugouFailureDetail.MISSING_OR_MALFORMED_DATA.code
            )
        )

        val malformed429Engine = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> jsonResp(req, 200, twoCandidatesSearch)
                    u.contains("wwwapi.kugou.com") -> jsonResp(req, 200, """{"status":0.5,"err_code":429,"data":{"SSA-CODE":"abc","SSA-HMID":"1"}}""")
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        assertNull(malformed429Engine.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L))
        assertEquals(
            SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR,
            malformed429Engine.getLastRequestDiagnostics()?.outcomes?.get("kugou")?.category
        )
    }

    @Test
    fun kugouSpeculativePrefetchYieldReducesRequestsAfterTwoDistinct30020RejectsAndRespectsAllGuards() {
        val nowMs = AtomicLong(50_000_000L)
        val proven30020Body =
            """{"status":0,"err_code":30020,"data":{"SSA-HMID":"1","is_publish":1,"privilege":0,"SSA-CODE":"placeholder_code"}}"""
        val kugouOkMode = AtomicBoolean(false)
        val kugouHttpCount = AtomicInteger(0)
        val kuwoHttpCount = AtomicInteger(0)

        val engine = makeEngine(
            nowMs = nowMs,
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> {
                        kugouHttpCount.incrementAndGet()
                        jsonResp(
                            req, 200,
                            """{"data":{"info":[{"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_py","hash":"h128_py","album_id":"101"}]}}"""
                        )
                    }
                    u.contains("wwwapi.kugou.com") -> {
                        kugouHttpCount.incrementAndGet()
                        if (kugouOkMode.get()) {
                            jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/kg_recovered.mp3","bitrate":320}}""")
                        } else {
                            jsonResp(req, 200, proven30020Body)
                        }
                    }
                    u.contains("search.kuwo.cn") -> {
                        Thread.sleep(20L)
                        kuwoHttpCount.incrementAndGet()
                        jsonResp(req, 200, """{"abslist":[{"SONGNAME":"学不会","ARTIST":"林俊杰","DURATION":"230","MUSICRID":"MUSIC_777"}]}""")
                    }
                    u.contains("antiserver.kuwo.cn") -> {
                        kuwoHttpCount.incrementAndGet()
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_777.mp3"}""")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )

        val epoch = engine.currentPrefetchHandoffEpoch()

        // 1) Same track repeated twice does NOT trigger yield
        assertNull(engine.unblock("1001", "学不会", "林俊杰", listOf("kugou"), 229_500L))
        assertNull(engine.unblock("1001", "学不会", "林俊杰", listOf("kugou"), 229_500L))
        assertFalse("Same track repeated twice must NOT activate prefetch yield", engine.isKugouPrefetchYieldActive())

        // 2) Stale epoch prefetch on a different track does NOT accumulate toward yield
        assertNull(
            engine.unblock(
                "1002", "学不会", "林俊杰", listOf("kugou"), 229_500L,
                speculativePrefetchHandoffEpoch = epoch - 1L
            )
        )
        assertFalse("Stale epoch must NOT activate prefetch yield", engine.isKugouPrefetchYieldActive())

        // 3) Cancelled request on a different track does NOT accumulate toward yield
        assertNull(
            engine.unblock(
                "1003", "学不会", "林俊杰", listOf("kugou"), 229_500L,
                isCancelled = { true }
            )
        )
        assertFalse("Cancelled request must NOT activate prefetch yield", engine.isKugouPrefetchYieldActive())

        // 4) Second distinct track hitting proven 30020 triggers short-term prefetch yield
        assertNull(engine.unblock("1004", "学不会", "林俊杰", listOf("kugou"), 229_500L))
        assertTrue("Two distinct tracks with proven 30020 must activate prefetch yield", engine.isKugouPrefetchYieldActive())
        assertFalse("Global kugou cooldown must remain inactive", engine.healthTracker.isCoolingDown("kugou"))

        // 5) Speculative prefetch (valid epoch, multi-source kugou+kuwo): skips kugou neutrally (0 HTTP), kuwo wins cleanly!
        kugouHttpCount.set(0)
        kuwoHttpCount.set(0)
        val pfRes = engine.unblock(
            "1005", "学不会", "林俊杰", listOf("kugou", "kuwo"), 229_500L,
            speculativePrefetchHandoffEpoch = epoch
        )
        assertNotNull(pfRes)
        assertEquals("kuwo", pfRes!!.platform)
        assertEquals("Speculative prefetch must make ZERO kugou HTTP calls during yield", 0, kugouHttpCount.get())
        assertTrue(kuwoHttpCount.get() > 0)
        val pfKgRec = engine.getLastRequestDiagnostics()?.outcomes?.get("kugou")
        assertNotNull(pfKgRec)
        assertEquals(SourceOutcomeCategory.COOLED_SKIPPED, pfKgRec!!.category)
        assertFalse("Yield skip must NOT penalize health", pfKgRec.penalizedHealth)
        assertEquals(1, pfKgRec.failureDetailCounts[MusicUnblockEngine.Companion.KugouFailureDetail.PREFETCH_YIELDED.code])
        assertEquals(1L, engine.getKugouPrefetchYieldSkipCount())

        // 6) Speculative prefetch WITHOUT kugou in enabledSources -> no spurious kugou record, skipCount unchanged
        val pfNoKg = engine.unblock(
            "1006", "学不会", "林俊杰", listOf("kuwo"), 229_500L,
            speculativePrefetchHandoffEpoch = epoch
        )
        assertNotNull(pfNoKg)
        assertNull(engine.getLastRequestDiagnostics()?.outcomes?.get("kugou"))
        assertEquals(1L, engine.getKugouPrefetchYieldSkipCount())

        // 7) Sole remaining source in speculative prefetch (only kugou) -> MUST still attempt kugou
        kugouHttpCount.set(0)
        assertNull(
            engine.unblock(
                "1007", "学不会", "林俊杰", listOf("kugou"), 229_500L,
                speculativePrefetchHandoffEpoch = epoch
            )
        )
        assertTrue("Sole source speculative prefetch must still attempt kugou", kugouHttpCount.get() > 0)

        // 8) Foreground playback (no prefetch epoch), manual single-source, and forceRefresh -> MUST still attempt kugou!
        kugouHttpCount.set(0)
        val fgRes = engine.unblock("1008", "学不会", "林俊杰", listOf("kugou", "kuwo"), 229_500L)
        assertNotNull(fgRes)
        assertTrue("Foreground playback must NOT yield kugou", kugouHttpCount.get() > 0)

        kugouHttpCount.set(0)
        assertNull(
            engine.unblock(
                "1009", "学不会", "林俊杰", listOf("kugou"), 229_500L,
                forceRefresh = true
            )
        )
        assertTrue("Manual/forceRefresh foreground must still attempt kugou", kugouHttpCount.get() > 0)

        // 9) Expiry recovery after 30s -> yield automatically clears and speculative prefetch tries kugou again
        nowMs.addAndGet(MusicUnblockEngine.KUGOU_PREFETCH_YIELD_DURATION_MS)
        assertFalse("Yield must expire automatically after 30s", engine.isKugouPrefetchYieldActive())
        kugouHttpCount.set(0)
        kugouOkMode.set(true)
        val afterExpiry = engine.unblock(
            "1010", "学不会", "林俊杰", listOf("kugou", "kuwo"), 229_500L,
            speculativePrefetchHandoffEpoch = epoch
        )
        assertNotNull(afterExpiry)
        assertTrue("After expiry, speculative prefetch resumes calling kugou", kugouHttpCount.get() > 0)

        // 10) Success resets active yield immediately
        kugouOkMode.set(false)
        assertNull(engine.unblock("2001", "学不会", "林俊杰", listOf("kugou"), 229_500L))
        assertNull(engine.unblock("2002", "学不会", "林俊杰", listOf("kugou"), 229_500L))
        assertTrue(engine.isKugouPrefetchYieldActive())
        kugouOkMode.set(true)
        val kgWin = engine.unblock("2003", "学不会", "林俊杰", listOf("kugou"), 229_500L)
        assertNotNull(kgWin)
        assertEquals("kugou", kgWin!!.platform)
        assertFalse("Kugou success must immediately reset prefetch yield state", engine.isKugouPrefetchYieldActive())

        // 11) clearVerifiedCache resets active yield immediately
        kugouOkMode.set(false)
        assertNull(engine.unblock("3001", "学不会", "林俊杰", listOf("kugou"), 229_500L))
        assertNull(engine.unblock("3002", "学不会", "林俊杰", listOf("kugou"), 229_500L))
        assertTrue(engine.isKugouPrefetchYieldActive())
        engine.onPlaybackRouteChanged()
        assertTrue("switching routes must preserve backoff", engine.isKugouPrefetchYieldActive())
        engine.clearVerifiedCache()
        assertFalse("clearVerifiedCache must immediately reset prefetch yield state", engine.isKugouPrefetchYieldActive())

        // 12) Reproducible offline request-count comparison across a 5-track speculative prefetch batch:
        //     first 2 distinct tracks trigger 30020 (2*2=4 kugou HTTP calls), next 3 tracks skip kugou (0 HTTP calls)
        //     vs 5*2=10 without yield (60% reduction in wasted kugou requests; all 5 tracks still succeed via kuwo)
        val batchEngine = makeEngine(
            nowMs = AtomicLong(60_000_000L),
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> {
                        kugouHttpCount.incrementAndGet()
                        jsonResp(
                            req, 200,
                            """{"data":{"info":[
                                {"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_b1","hash":"h128_b1","album_id":"101"},
                                {"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_b2","hash":"h128_b2","album_id":"102"},
                                {"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_b3","hash":"h128_b3","album_id":"103"}
                            ]}}"""
                        )
                    }
                    u.contains("wwwapi.kugou.com") -> {
                        kugouHttpCount.incrementAndGet()
                        jsonResp(req, 200, proven30020Body)
                    }
                    u.contains("search.kuwo.cn") -> {
                        Thread.sleep(20L)
                        jsonResp(req, 200, """{"abslist":[{"SONGNAME":"学不会","ARTIST":"林俊杰","DURATION":"230","MUSICRID":"MUSIC_888"}]}""")
                    }
                    u.contains("antiserver.kuwo.cn") -> jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_888.mp3"}""")
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        kugouHttpCount.set(0)
        val batchEpoch = batchEngine.currentPrefetchHandoffEpoch()
        for (i in 1..5) {
            val r = batchEngine.unblock(
                "500$i", "学不会", "林俊杰", listOf("kugou", "kuwo"), 229_500L,
                speculativePrefetchHandoffEpoch = batchEpoch
            )
            assertNotNull("Track $i must still succeed via kuwo", r)
            assertEquals("kuwo", r!!.platform)
        }
        // Without R123 early-abort & R124 prefetch-yield: 5 tracks * (1 search + 3 play/getdata) = 20 kugou HTTP calls.
        // With R123 early-abort only: 5 tracks * (1 search + 1 play/getdata) = 10 kugou HTTP calls.
        // With R123 early-abort + R124 prefetch-yield: 2 tracks * 2 = 4 kugou HTTP calls (3 tracks skipped cleanly)!
        assertEquals(3L, batchEngine.getKugouPrefetchYieldSkipCount())
        assertEquals(4, kugouHttpCount.get())
    }

    @Test
    fun kugouPrefetchYieldChecksR70ForegroundInFlightSoSoleSchedulableKugouIsNotSkipped() {
        val nowMs = AtomicLong(70_000_000L)
        val proven30020Body =
            """{"status":0,"err_code":30020,"data":{"SSA-HMID":"1","is_publish":1,"privilege":0,"SSA-CODE":"placeholder_code"}}"""
        val fgKuwoEntered = CountDownLatch(1)
        val fgKuwoRelease = CountDownLatch(1)
        val fgMiguEntered = CountDownLatch(1)
        val fgMiguRelease = CountDownLatch(1)
        val kugouHttpCount = AtomicInteger(0)
        val kugouShouldSucceed = AtomicBoolean(false)

        val engine = makeEngine(
            nowMs = nowMs,
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> {
                        kugouHttpCount.incrementAndGet()
                        jsonResp(
                            req, 200,
                            """{"data":{"info":[{"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_r70","hash":"h128_r70","album_id":"101"}]}}"""
                        )
                    }
                    u.contains("wwwapi.kugou.com") -> {
                        kugouHttpCount.incrementAndGet()
                        if (kugouShouldSucceed.get()) {
                            jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/kg_sole_ok.mp3","bitrate":320}}""")
                        } else {
                            jsonResp(req, 200, proven30020Body)
                        }
                    }
                    u.contains("search.kuwo.cn") -> {
                        if (req.url.toString().contains("%E9%A2%84%E5%8F%96%E5%85%9C%E5%BA%95")) {
                            fgKuwoEntered.countDown()
                            fgKuwoRelease.await(3, TimeUnit.SECONDS)
                        }
                        jsonResp(req, 200, """{"abslist":[{"SONGNAME":"学不会","ARTIST":"林俊杰","DURATION":"230","MUSICRID":"MUSIC_701"},{"SONGNAME":"预取兜底","ARTIST":"林俊杰","DURATION":"230","MUSICRID":"MUSIC_702"}]}""")
                    }
                    u.contains("antiserver.kuwo.cn") -> jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_r70_ok.mp3"}""")
                    u.contains("pd.musicapp.migu.cn") -> {
                        fgMiguEntered.countDown()
                        fgMiguRelease.await(3, TimeUnit.SECONDS)
                        jsonResp(req, 200, """{"songResultData":{"result":[]}}""")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )

        // Trigger active R124 kugou prefetch yield via 2 distinct tracks
        assertNull(engine.unblock("8001", "学不会", "林俊杰", listOf("kugou"), 229_500L))
        assertNull(engine.unblock("8002", "学不会", "林俊杰", listOf("kugou"), 229_500L))
        assertTrue(engine.isKugouPrefetchYieldActive())

        val epoch = engine.currentPrefetchHandoffEpoch()

        // Case 1: Foreground is currently resolving "kuwo" for song 8003 ("预取兜底").
        // Speculative prefetch for 8003 has [kugou, kuwo]: kuwo will yield to R70, leaving kugou as the SOLE schedulable source.
        // Kugou MUST NOT be skipped by R124 prefetch yield, and R70 foreground yield count must increment exactly once!
        val fgKuwoThread = Thread {
            engine.unblock(
                songId = "8003",
                songName = "预取兜底",
                artists = "林俊杰",
                enabledSources = listOf("kuwo"),
                expectedDurationMs = 229_500L,
                originalSource = "netease",
                allowPrefetchHandoff = true
            )
        }
        fgKuwoThread.start()
        assertTrue("Foreground kuwo should start", fgKuwoEntered.await(2, TimeUnit.SECONDS))
        try {
            kugouHttpCount.set(0)
            val pfRes = engine.unblock(
                songId = "8003",
                songName = "预取兜底",
                artists = "林俊杰",
                enabledSources = listOf("kugou", "kuwo"),
                expectedDurationMs = 229_500L,
                originalSource = "netease",
                speculativePrefetchHandoffEpoch = epoch
            )
            assertNull(pfRes)
            assertTrue("Sole schedulable kugou must NOT be skipped when kuwo is R70 foreground-in-flight", kugouHttpCount.get() > 0)
            assertEquals("R124 prefetch yield skip count must stay 0", 0L, engine.getKugouPrefetchYieldSkipCount())
            assertEquals("R70 foreground yield count must increment exactly once without duplicate counting", 1L, engine.getPrefetchForegroundYieldCount())
            assertEquals(
                SourceOutcomeCategory.FOREGROUND_IN_FLIGHT_SKIPPED,
                engine.getLastRequestDiagnostics()?.outcomes?.get("kuwo")?.category
            )
        } finally {
            fgKuwoRelease.countDown()
            fgKuwoThread.join(3_000L)
        }

        // Case 2: Foreground is resolving "migu" for song 8004 ("学不会"), while speculative prefetch has [migu, kugou, kuwo].
        // "kuwo" IS genuinely schedulable -> R124 DOES yield kugou (0 kugou HTTP), R70 yields migu once, and kuwo succeeds!
        val fgMiguThread = Thread {
            engine.unblock(
                songId = "8004",
                songName = "学不会",
                artists = "林俊杰",
                enabledSources = listOf("migu"),
                expectedDurationMs = 229_500L,
                originalSource = "netease",
                allowPrefetchHandoff = true
            )
        }
        fgMiguThread.start()
        assertTrue("Foreground migu should start", fgMiguEntered.await(2, TimeUnit.SECONDS))
        try {
            kugouHttpCount.set(0)
            val pfRes2 = engine.unblock(
                songId = "8004",
                songName = "学不会",
                artists = "林俊杰",
                enabledSources = listOf("migu", "kugou", "kuwo"),
                expectedDurationMs = 229_500L,
                originalSource = "netease",
                speculativePrefetchHandoffEpoch = epoch
            )
            assertNotNull(pfRes2)
            assertEquals("kuwo", pfRes2!!.platform)
            assertEquals("Kugou must be yielded with 0 HTTP when kuwo is genuinely schedulable", 0, kugouHttpCount.get())
            assertEquals(1L, engine.getKugouPrefetchYieldSkipCount())
            assertEquals(2L, engine.getPrefetchForegroundYieldCount())
            val diag2 = engine.getLastRequestDiagnostics()!!
            assertEquals(SourceOutcomeCategory.COOLED_SKIPPED, diag2.outcomes["kugou"]?.category)
            assertEquals(1, diag2.outcomes["kugou"]?.failureDetailCounts?.get(MusicUnblockEngine.Companion.KugouFailureDetail.PREFETCH_YIELDED.code))
            assertEquals(SourceOutcomeCategory.FOREGROUND_IN_FLIGHT_SKIPPED, diag2.outcomes["migu"]?.category)
        } finally {
            fgMiguRelease.countDown()
            fgMiguThread.join(3_000L)
        }
    }

    @Test
    fun miguProductionParsingAndMatchingReplayRejectsUgcCoversAndOtherSingersWithoutFalsePositives() {
        fun parseJsonItems(raw: String): List<com.google.gson.JsonObject> =
            com.google.gson.JsonParser.parseString(raw).asJsonArray.map { it.asJsonObject }

        // 1) Replay observed Migu catalog items for 3467083068 ("该怎么写我" / "程响"):
        //    includes title-prefixed UGC cover "程响-该怎么写我LP" by "音乐人H" and other singers -> ALL rejected as ARTIST_MISMATCH
        val miguChengXiangSamples = parseJsonItems(
            """[
                {"name":"程响-该怎么写我LP","singers":[{"name":"音乐人H"}],"copyrightId":"C1","contentId":"K1"},
                {"name":"该怎么写我","singers":[{"name":"天空"}],"copyrightId":"C2","contentId":"K2"},
                {"name":"该怎么写我（烟嗓版）","singers":[{"name":"呆呆酱"}],"copyrightId":"C3","contentId":"K3"},
                {"name":"该怎么写我","singers":[{"name":"璟言"}],"copyrightId":"C4","contentId":"K4"}
            ]"""
        )
        for (obj in miguChengXiangSamples) {
            val parsed = MusicUnblockEngine.parseMiguTrackCandidate(obj)
            assertTrue("Singer must be parsed non-empty", parsed.artists.isNotBlank())
        }
        val cxRanked = MusicUnblockEngine.rankCandidatesWithDiagnostics(
            miguChengXiangSamples, "该怎么写我", "程响", 229_328L,
            extractor = MusicUnblockEngine::parseMiguTrackCandidate
        )
        assertTrue("Must reject third-party/UGC covers for 程响", cxRanked.ranked.isEmpty())
        assertEquals(4, cxRanked.rejectionCounts[CandidateRejectionReason.ARTIST_MISMATCH])

        // 2) Replay observed Migu catalog items for 108134 ("学不会" / "林俊杰"):
        //    different songs/covers by 潘玮柏/白鲨JAWS/香香 -> ALL rejected as ARTIST_MISMATCH
        val miguJjSamples = parseJsonItems(
            """[
                {"name":"学不会","singers":[{"name":"潘玮柏"}],"copyrightId":"C5","contentId":"K5"},
                {"name":"学不会","singers":[{"name":"白鲨JAWS"}],"copyrightId":"C6","contentId":"K6"},
                {"name":"学不会 (电视剧《楚乔传》插曲)","singers":[{"name":"香香"}],"copyrightId":"C7","contentId":"K7"}
            ]"""
        )
        val jjRanked = MusicUnblockEngine.rankCandidatesWithDiagnostics(
            miguJjSamples, "学不会", "林俊杰", 229_500L,
            extractor = MusicUnblockEngine::parseMiguTrackCandidate
        )
        assertTrue("Must reject other-artist same-title tracks for 林俊杰", jjRanked.ranked.isEmpty())
        assertEquals(3, jjRanked.rejectionCounts[CandidateRejectionReason.ARTIST_MISMATCH])

        // 3) Positive control: authentic singers array passes cleanly without loosening rules
        val authenticControl = parseJsonItems(
            """[{"name":"学不会","singers":[{"name":"林俊杰"}],"copyrightId":"C8","contentId":"K8"}]"""
        )
        val ctrlRanked = MusicUnblockEngine.rankCandidatesWithDiagnostics(
            authenticControl, "学不会", "林俊杰", 229_500L,
            extractor = MusicUnblockEngine::parseMiguTrackCandidate
        )
        assertEquals(1, ctrlRanked.ranked.size)
    }

    @Test
    fun kugouTrackLevelBusinessRejectionContinuesToNextValidCandidateAndNeverDowngrades() {
        val twoCandidatesSearch = """{"data":{"info":[
            {"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_t1","hash":"h128_t1","album_id":"101"},
            {"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_t2","hash":"h128_t2","album_id":"102"}
        ]}}"""

        // 1) Candidate #1 returns non-endpoint track business rejection (status=0, err_code=1001) -> candidate #2 still tried & wins
        val playReqsWin = CopyOnWriteArrayList<String>()
        val winEngine = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> jsonResp(req, 200, twoCandidatesSearch)
                    u.contains("wwwapi.kugou.com") -> {
                        val h = req.url.queryParameter("hash") ?: ""
                        playReqsWin.add(h)
                        if (h == "h320_t1") jsonResp(req, 200, """{"status":0,"err_code":1001,"data":{}}""")
                        else jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/t2_ok.mp3","bitrate":320}}""")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        val winRes = winEngine.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L, allowKugouStdHashDowngrade = true)
        assertNotNull(winRes)
        assertEquals("https://cdn.example.org/t2_ok.mp3", winRes!!.url)
        assertEquals(listOf("h320_t1", "h320_t2"), playReqsWin.toList())
        assertEquals(
            1,
            winEngine.getLastRequestDiagnostics()?.outcomes?.get("kugou")?.failureDetailCounts?.get(
                MusicUnblockEngine.Companion.KugouFailureDetail.BUSINESS_REJECTED.code
            )
        )

        // 2) Both candidates return track business rejection -> NO Phase 2 downgrade, UNAUTHORIZED_OR_NOT_FOUND, no cooldown
        val playReqsFail = CopyOnWriteArrayList<String>()
        val failEngine = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("mobilecdn.kugou.com") -> jsonResp(req, 200, twoCandidatesSearch)
                    u.contains("wwwapi.kugou.com") -> {
                        playReqsFail.add(req.url.queryParameter("hash") ?: "")
                        jsonResp(req, 200, """{"status":0,"err_code":1001,"data":{}}""")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        assertNull(failEngine.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L, allowKugouStdHashDowngrade = true))
        assertEquals(listOf("h320_t1", "h320_t2"), playReqsFail.toList())
        val rec = failEngine.getLastRequestDiagnostics()?.outcomes?.get("kugou")!!
        assertEquals(SourceOutcomeCategory.UNAUTHORIZED_OR_NOT_FOUND, rec.category)
        assertFalse(rec.penalizedHealth)
        assertEquals(2, rec.failureDetailCounts[MusicUnblockEngine.Companion.KugouFailureDetail.BUSINESS_REJECTED.code])
        assertFalse(failEngine.healthTracker.isCoolingDown("kugou"))
    }

    @Test
    fun kugouDiagnosticsPreciselyDistinguishesAllFailureCategoriesAndValidControlWins() {
        val singleSearch = """{"data":{"info":[{"songname":"学不会","singername":"林俊杰","duration":230,"320hash":"h320_d","hash":"h128_d","album_id":"101"}]}}"""

        fun runCase(
            searchBody: String = singleSearch,
            playBody: String = """{"status":1,"err_code":0,"data":{"play_url":"","play_backup_url":""}}""",
            allowDowngrade: Boolean = false
        ): Pair<MusicUnblockEngine.UnblockResult?, MusicUnblockEngine.Companion.SourceAttemptRecord?> {
            val engine = makeEngine(
                textHttpExecutor = { req ->
                    val u = req.url.toString()
                    when {
                        u.contains("mobilecdn.kugou.com") -> jsonResp(req, 200, searchBody)
                        u.contains("wwwapi.kugou.com") -> {
                            val h = req.url.queryParameter("hash") ?: ""
                            if (h == "h128_d") {
                                jsonResp(req, 200, """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/std_ok.mp3","bitrate":128}}""")
                            } else {
                                jsonResp(req, 200, playBody)
                            }
                        }
                        else -> jsonResp(req, 200, "{}")
                    }
                }
            )
            val res = engine.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L, allowKugouStdHashDowngrade = allowDowngrade)
            return res to engine.getLastRequestDiagnostics()?.outcomes?.get("kugou")
        }

        // 1) Valid empty link (opt-in=false) -> URL_EMPTY_OR_INVALID + valid_empty_link=1
        val (rEmpty, dEmpty) = runCase(allowDowngrade = false)
        assertNull(rEmpty)
        assertEquals(SourceOutcomeCategory.URL_EMPTY_OR_INVALID, dEmpty?.category)
        assertEquals(1, dEmpty?.failureDetailCounts?.get(MusicUnblockEngine.Companion.KugouFailureDetail.VALID_EMPTY_LINK.code))

        // 2) Missing data object -> URL_EMPTY_OR_INVALID + missing_or_malformed_data=1, never downgraded even with opt-in=true
        val (rNoData, dNoData) = runCase(playBody = """{"status":1,"err_code":0}""", allowDowngrade = true)
        assertNull(rNoData)
        assertEquals(SourceOutcomeCategory.URL_EMPTY_OR_INVALID, dNoData?.category)
        assertEquals(1, dNoData?.failureDetailCounts?.get(MusicUnblockEngine.Companion.KugouFailureDetail.MISSING_OR_MALFORMED_DATA.code))

        // 3) Malformed non-empty play_url -> missing_or_malformed_data=1, never valid_empty_link
        val (rMalUrl, dMalUrl) = runCase(playBody = """{"status":1,"err_code":0,"data":{"play_url":{"bad":1},"play_backup_url":""}}""", allowDowngrade = true)
        assertNull(rMalUrl)
        assertEquals(1, dMalUrl?.failureDetailCounts?.get(MusicUnblockEngine.Companion.KugouFailureDetail.MISSING_OR_MALFORMED_DATA.code))
        assertNull(dMalUrl?.failureDetailCounts?.get(MusicUnblockEngine.Companion.KugouFailureDetail.VALID_EMPTY_LINK.code))

        // 4) Invalid/missing hash identifier -> invalid_identifier=1
        val (rNoHash, dNoHash) = runCase(
            searchBody = """{"data":{"info":[{"songname":"学不会","singername":"林俊杰","duration":230,"hash":"bad&inject"}]}}"""
        )
        assertNull(rNoHash)
        assertEquals(SourceOutcomeCategory.URL_EMPTY_OR_INVALID, dNoHash?.category)
        assertEquals(1, dNoHash?.failureDetailCounts?.get(MusicUnblockEngine.Companion.KugouFailureDetail.INVALID_IDENTIFIER.code))

        // 5) Trial is_free_part -> AUDIO_REJECTED_DURATION + trial_or_duration_rejected=1
        val (rTrial, dTrial) = runCase(
            playBody = """{"status":1,"err_code":0,"data":{"is_free_part":1,"play_url":"https://cdn.example.org/t.mp3"}}"""
        )
        assertNull(rTrial)
        assertEquals(SourceOutcomeCategory.AUDIO_REJECTED_DURATION, dTrial?.category)
        assertEquals(1, dTrial?.failureDetailCounts?.get(MusicUnblockEngine.Companion.KugouFailureDetail.TRIAL_OR_DURATION_REJECTED.code))

        // 6) Permission restricted privilege=10 -> UNAUTHORIZED_OR_NOT_FOUND + permission_restricted=1
        val (rPriv, dPriv) = runCase(
            playBody = """{"status":1,"err_code":0,"data":{"privilege":10,"play_url":"https://cdn.example.org/p.mp3"}}"""
        )
        assertNull(rPriv)
        assertEquals(SourceOutcomeCategory.UNAUTHORIZED_OR_NOT_FOUND, dPriv?.category)
        assertEquals(1, dPriv?.failureDetailCounts?.get(MusicUnblockEngine.Companion.KugouFailureDetail.PERMISSION_RESTRICTED.code))

        // 7) Rate limit err_code=429 -> RATE_LIMITED_OR_SERVICE_ERROR + rate_limited=1
        val (r429, d429) = runCase(playBody = """{"status":0,"err_code":429,"data":{}}""")
        assertNull(r429)
        assertEquals(SourceOutcomeCategory.RATE_LIMITED_OR_SERVICE_ERROR, d429?.category)
        assertEquals(1, d429?.failureDetailCounts?.get(MusicUnblockEngine.Companion.KugouFailureDetail.RATE_LIMITED.code))

        // 8) Valid control track -> OK with empty failureDetailCounts
        val (rOk, dOk) = runCase(
            playBody = """{"status":1,"err_code":0,"data":{"play_url":"https://cdn.example.org/control_ok.mp3","bitrate":320}}"""
        )
        assertNotNull(rOk)
        assertEquals("https://cdn.example.org/control_ok.mp3", rOk!!.url)
        assertEquals(SourceOutcomeCategory.OK, dOk?.category)
        assertTrue(dOk?.failureDetailCounts?.isEmpty() == true)
    }
}
