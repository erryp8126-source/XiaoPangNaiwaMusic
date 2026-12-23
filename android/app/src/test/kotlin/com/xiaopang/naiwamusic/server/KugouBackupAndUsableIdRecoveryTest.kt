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
        val res1 = engine1.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L, skipProbe = true)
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
        val res2 = engine2.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L)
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
        assertNull(engine3.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L))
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
        assertNull(cooledEngine.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L))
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
        assertNull(lowBudgetEngine.unblock("108134", "学不会", "林俊杰", listOf("kugou"), 229_500L))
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
}
