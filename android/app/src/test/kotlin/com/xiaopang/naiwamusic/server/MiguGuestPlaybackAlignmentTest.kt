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

class MiguGuestPlaybackAlignmentTest {

    private fun jsonResp(req: Request, code: Int, body: String): Response =
        Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(code)
            .message(if (code in 200..299) "OK" else "ERR")
            .body(body.toResponseBody("application/json; charset=utf-8".toMediaType()))
            .build()

    private fun audioRangeResp(req: Request, totalBytes: Long, contentType: String = "audio/mpeg"): Response =
        Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(206)
            .message("Partial Content")
            .header("Content-Type", contentType)
            .header("Content-Range", "bytes 0-1/$totalBytes")
            .header("Content-Length", "2")
            .body(byteArrayOf(0xFF.toByte(), 0xFB.toByte()).toResponseBody(contentType.toMediaType()))
            .build()

    private fun guestResourceJson(
        copyrightId: String = "60054701999",
        contentId: String = "60090200000999",
        length: String = "00:04:27",
        pqSize: Long = 4_301_430L,
        hqSize: Long = 10_753_257L,
        extraFields: String = "",
        newRateFormatsJson: String? = null,
        rateFormatsJson: String? = null,
        topCode: String = "000000"
    ): String {
        val nrf = newRateFormatsJson
            ?: """[{"formatType":"PQ","fileType":"mp3","size":"$pqSize"},{"formatType":"HQ","fileType":"mp3","size":"$hqSize"}]"""
        val rf = rateFormatsJson
            ?: """[{"formatType":"LQ","fileType":"mp3","size":"2150901"},{"formatType":"PQ","fileType":"mp3","size":"$pqSize"},{"formatType":"HQ","fileType":"mp3","size":"$hqSize"}]"""
        val extra = if (extraFields.isNotBlank()) "$extraFields," else ""
        return """
            {
              "code": "$topCode",
              "info": "成功",
              "resource": [{
                "copyrightId": "$copyrightId",
                "contentId": "$contentId",
                "songName": "江南",
                "singer": "林俊杰",
                "length": "$length",
                "vipType": "",
                "auditionsType": "00",
                "chargeAuditions": "0",
                "isInDAlbum": "0",
                "preSale": "0",
                "isInSalesPeriod": "0",
                "validStatus": true,
                "materialValidStatus": true,
                "toneControl": "111111",
                $extra
                "newRateFormats": $nrf,
                "rateFormats": $rf
              }]
            }
        """.trimIndent()
    }

    private fun makeEngine(
        store: CrossPlatformTrackIdStore? = null,
        clockMs: () -> Long = { 1_700_000_000_000L },
        textHttpExecutor: (Request) -> Response,
        probeExecutor: (Request) -> Response
    ): MusicUnblockEngine =
        MusicUnblockEngine(clockMs = clockMs, customProbeExecutor = probeExecutor).also { engine ->
            if (store != null) engine.setCrossPlatformTrackIdStore(store)
            engine.configureSourceDiagnosticsTesting(textHttpExecutor = textHttpExecutor, gdRetryDelayMs = 0L)
        }

    @Test
    fun catalogDistinguishesGuestRestrictionFromMissingDuration() {
        val rows = listOf(
            """{"copyrightId":"60054701923","contentId":"901","name":"曲目一","vipType":"1","chargeAuditions":"1"}""",
            """{"copyrightId":"60054701924","contentId":"902","name":"曲目二","vipType":"0"}""",
            """{"copyrightId":"60054701925","contentId":"903","name":"曲目三","vipType":{}}"""
        ).joinToString(",")
        val root = com.google.gson.JsonParser.parseString("""{"songResultData":{"result":[$rows]}}""").asJsonObject
        val songs = MusicUnblockEngine().parseMiguCatalogPage(root, 20).songs
        assertEquals(listOf(true, false, false), songs.map { it["guestRestricted"] })
        assertTrue(songs.all { it["dt"] == 0L })
    }

    @Test
    fun wrongShowOrDuetCannotConsumeTheDetailLookupBeforeTheSameRecording() {
        val lookedUp = CopyOnWriteArrayList<String>()
        fun entry(id: String, name: String, artist: String = "林俊杰") =
            """{"copyrightId":"$id","contentId":"60090200000999","name":"$name","singer":"$artist"}"""
        val rows = listOf(entry("991", "江南（国庆特辑）"), entry("992", "江南 (电台)"),
            entry("993", "江南", "林俊杰 / 特邀歌手"), entry("60054701999", "江南 (电视剧主题曲)")).joinToString(",")
        val engine = makeEngine(textHttpExecutor = { req ->
            when {
                req.url.encodedPath.endsWith("search_all.do") ->
                    jsonResp(req, 200, """{"code":"000000","songResultData":{"result":[$rows]}}""")
                req.url.encodedPath.endsWith("resourceinfo.do") -> {
                    lookedUp.add(req.url.queryParameter("copyrightId").orEmpty())
                    jsonResp(req, 200, guestResourceJson())
                }
                else -> jsonResp(req, 404, "{}")
            }
        }, probeExecutor = { req -> audioRangeResp(req, 4_301_430L) })
        assertNotNull(engine.unblock("108493", "江南", "林俊杰", listOf("migu"), 267_946L))
        assertEquals(listOf("60054701999"), lookedUp.toList())
    }

    @Test
    fun guestPlaybackHitsWithoutUserIdMapsPqAndHqBitratesAndBridgesSkipProbeWithoutExtraRequests() {
        val now = AtomicLong(1_700_000_000_000L)
        val httpUrls = CopyOnWriteArrayList<String>()
        val probeUrls = CopyOnWriteArrayList<String>()
        var servedBytes = 4_301_430L

        val engine = makeEngine(
            clockMs = now::get,
            textHttpExecutor = { req ->
                httpUrls.add(req.url.toString())
                when {
                    req.url.toString().contains("search_all.do") -> jsonResp(
                        req,
                        200,
                        """{"code":"000000","songResultData":{"result":[{"copyrightId":"60054701999","contentId":"60090200000999","name":"江南","singers":[{"name":"林俊杰"}],"vipType":""}]}}"""
                    )
                    req.url.toString().contains("resourceinfo.do") -> jsonResp(req, 200, guestResourceJson())
                    else -> jsonResp(req, 404, "{}")
                }
            },
            probeExecutor = { req ->
                probeUrls.add(req.url.toString())
                audioRangeResp(req, servedBytes)
            }
        )

        // 1. skipProbe=true still forces strict Range probe on Migu guest URL, maps PQ size -> 128_000 br, and bridges follow-up checkPlaybackProbe in 0 extra probes
        val skipHit = engine.unblock(
            songId = "108493",
            songName = "江南",
            artists = "林俊杰",
            enabledSources = listOf("migu"),
            expectedDurationMs = 267_946L,
            skipProbe = true
        )
        assertNotNull(skipHit)
        assertEquals("migu", skipHit!!.platform)
        assertFalse("listenSong.do must never carry userId", skipHit.url.contains("userId", ignoreCase = true))
        assertTrue(skipHit.url.contains("copyrightId=60054701999"))
        assertTrue(skipHit.url.contains("contentId=60090200000999"))
        assertEquals(128_000, skipHit.br)
        assertEquals(4_301_430L, skipHit.size)
        assertEquals("Exactly 1 search + 1 resourceinfo HTTP call", 2, httpUrls.size)
        assertEquals("Exactly 1 Range probe during skipProbe=true resolution", 1, probeUrls.size)

        // Immediate playback probe with the returned 128_000 br reuses the single-shot 3s bridge (0 extra probe calls)
        assertTrue(engine.checkPlaybackProbe(skipHit.url, 267_946L, skipHit.br, AtomicBoolean()))
        assertEquals("Single-shot strict probe bridge must avoid duplicate Range probe", 1, probeUrls.size)
        // Second checkPlaybackProbe is not bridged (must hit probeExecutor -> 2)
        assertTrue(engine.checkPlaybackProbe(skipHit.url, 267_946L, skipHit.br, AtomicBoolean()))
        assertEquals(2, probeUrls.size)

        // 2. When probed bytes match HQ size, returns 320_000; when unmapped, returns 0 (never guesses 320k from toneFlag=HQ)
        servedBytes = 10_753_257L
        val hqHit = engine.unblock(
            songId = "108493",
            songName = "江南",
            artists = "林俊杰",
            enabledSources = listOf("migu"),
            expectedDurationMs = 267_946L,
            skipProbe = false,
            forceRefresh = true
        )
        assertNotNull(hqHit)
        assertEquals(320_000, hqHit!!.br)
        assertEquals(10_753_257L, hqHit.size)

        servedBytes = 6_500_000L
        val unmappedHit = engine.unblock(
            songId = "108493",
            songName = "江南",
            artists = "林俊杰",
            enabledSources = listOf("migu"),
            expectedDurationMs = 267_946L,
            skipProbe = false,
            forceRefresh = true
        )
        assertNotNull(unmappedHit)
        assertEquals("Unmapped guest stream must not guess 320k from toneFlag=HQ", 0, unmappedHit!!.br)
        assertEquals(6_500_000L, unmappedHit.size)
    }

    @Test
    fun emptyNewRateFormatsStillUsesRateFormatsInlineLinkAndSkipProbeRejectsJsonOrShortNotice() {
        val probeUrls = CopyOnWriteArrayList<String>()
        val engine = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("search_all.do") -> jsonResp(
                        req,
                        200,
                        """{"code":"000000","songResultData":{"result":[{"copyrightId":"CP_FMT","contentId":"CNT_FMT","name":"背对背拥抱","singers":[{"name":"林俊杰"}]}]}}"""
                    )
                    u.contains("resourceinfo.do") -> jsonResp(
                        req,
                        200,
                        guestResourceJson(
                            copyrightId = "CP_FMT",
                            contentId = "CNT_FMT",
                            length = "00:03:59",
                            pqSize = 3_759_335L,
                            hqSize = 9_398_023L,
                            newRateFormatsJson = "[]",
                            rateFormatsJson = """[
                                {"formatType":"PQ","fileType":"mp3","size":"3759335","androidUrl":"ftp://218.200.160.29:21/public/beiduibei_pq.mp3"},
                                {"formatType":"HQ","fileType":"mp3","size":"9398023","url":"ftp://218.200.160.29:21/public/beiduibei_hq_json.mp3"}
                            ]"""
                        )
                    )
                    else -> jsonResp(req, 404, "{}")
                }
            },
            probeExecutor = { req ->
                val u = req.url.toString()
                probeUrls.add(u)
                if (u.contains("beiduibei_hq_json.mp3")) {
                    // Simulate high-risk Migu CDN returning HTTP 200 JSON instead of audio under skipProbe=true
                    jsonResp(req, 200, """{"code":"200002","info":"restricted"}""")
                } else {
                    audioRangeResp(req, 3_759_335L)
                }
            }
        )

        val res = engine.unblock(
            songId = "108242",
            songName = "背对背拥抱",
            artists = "林俊杰",
            enabledSources = listOf("migu"),
            expectedDurationMs = 237_000L,
            skipProbe = true
        )
        assertNotNull(res)
        assertEquals("https://freetyst.nf.migu.cn/public/beiduibei_pq.mp3", res!!.url)
        assertEquals(128_000, res.br)
        assertEquals(
            listOf(
                "https://freetyst.nf.migu.cn/public/beiduibei_hq_json.mp3",
                "https://freetyst.nf.migu.cn/public/beiduibei_pq.mp3"
            ),
            probeUrls.toList()
        )
        assertFalse("Should not fall through to listenSong.do once valid format URL passes", probeUrls.any { it.contains("listenSong.do") })
    }

    @Test
    fun restrictionsConflictsFailedOrEmptyResourcesAreBlockedWithoutProbingGuestUrlAndNextValidSameVersionWins() {
        data class BadResourceCase(val label: String, val httpCode: Int = 200, val body: String)

        val badCases = listOf(
            BadResourceCase("http_500", httpCode = 500, body = "{}"),
            BadResourceCase("error_code", body = guestResourceJson(topCode = "999999")),
            BadResourceCase("empty_resource_array", body = """{"code":"000000","resource":[]}"""),
            BadResourceCase("empty_resource_obj", body = """{"code":"000000","resource":[{}]}"""),
            BadResourceCase("empty_both_formats", body = guestResourceJson(newRateFormatsJson = "[]", rateFormatsJson = "[]")),
            BadResourceCase("invalid_url_only", body = guestResourceJson(newRateFormatsJson = """[{"url":"invalid:"}]""", rateFormatsJson = "[]")),
            BadResourceCase("vipFlag", body = guestResourceJson(extraFields = """"vipFlag":"1"""")),
            BadResourceCase("loginListenFlag", body = guestResourceJson(extraFields = """"loginListenFlag":"1"""")),
            BadResourceCase("auditionsOnly", body = guestResourceJson(extraFields = """"auditionsFlag":"11","auditionsLength":60""")),
            BadResourceCase("digitalAlbum", body = guestResourceJson(extraFields = """"isInDAlbum":"1"""")),
            BadResourceCase("preSale", body = guestResourceJson(extraFields = """"preSale":"1"""")),
            BadResourceCase("disabledValidStatus", body = guestResourceJson(extraFields = """"validStatus":false""")),
            BadResourceCase("disabledToneControl", body = guestResourceJson(extraFields = """"toneControl":"000000"""")),
            BadResourceCase("copyrightId_conflict", body = guestResourceJson(copyrightId = "OTHER_CID")),
            BadResourceCase("contentId_conflict", body = guestResourceJson(contentId = "OTHER_CNT")),
            BadResourceCase("negative_length", body = guestResourceJson(length = "-120")),
            BadResourceCase("negative_format_size", body = guestResourceJson(newRateFormatsJson = """[{"formatType":"PQ","size":"-50"}]""", rateFormatsJson = "[]"))
        )

        for (c in badCases) {
            val probes = CopyOnWriteArrayList<String>()
            val engine = makeEngine(
                textHttpExecutor = { req ->
                    when {
                        req.url.toString().contains("search_all.do") -> jsonResp(
                            req,
                            200,
                            """{"code":"000000","songResultData":{"result":[{"copyrightId":"60054701999","contentId":"60090200000999","name":"江南","singers":[{"name":"林俊杰"}]}]}}"""
                        )
                        req.url.toString().contains("resourceinfo.do") -> jsonResp(req, c.httpCode, c.body)
                        else -> jsonResp(req, 404, "{}")
                    }
                },
                probeExecutor = { req ->
                    probes.add(req.url.toString())
                    audioRangeResp(req, 4_301_430L)
                }
            )
            val res = engine.unblock("108493", "江南", "林俊杰", listOf("migu"), 268_000L, skipProbe = true)
            assertNull("Case ${c.label} must not succeed", res)
            assertTrue("Case ${c.label} must never probe listenSong.do or audio", probes.isEmpty())
        }

        // Search-vs-resource duration conflict when expectedDurationMs == 0L must also be blocked without probing
        val zeroTargetConflictProbes = CopyOnWriteArrayList<String>()
        val zeroTargetEngine = makeEngine(
            textHttpExecutor = { req ->
                when {
                    req.url.toString().contains("search_all.do") -> jsonResp(
                        req,
                        200,
                        """{"code":"000000","songResultData":{"result":[{"copyrightId":"60054701999","contentId":"60090200000999","name":"江南","singers":[{"name":"林俊杰"}],"duration":268}]}}"""
                    )
                    req.url.toString().contains("resourceinfo.do") -> jsonResp(
                        req,
                        200,
                        guestResourceJson(length = "00:01:00")
                    )
                    else -> jsonResp(req, 404, "{}")
                }
            },
            probeExecutor = { req ->
                zeroTargetConflictProbes.add(req.url.toString())
                audioRangeResp(req, 4_301_430L)
            }
        )
        assertNull(zeroTargetEngine.unblock("ext_generic_dGVzdA", "江南", "林俊杰", listOf("migu"), 0L, skipProbe = true))
        assertTrue(zeroTargetConflictProbes.isEmpty())
        assertEquals(
            SourceOutcomeCategory.AUDIO_REJECTED_DURATION,
            zeroTargetEngine.getLastRequestDiagnostics()?.outcomes?.get("migu")?.category
        )

        // Multi-candidate same-version fallback:
        // #1 restricted in search (vipType="1") -> 0 resourceinfo calls;
        // #2 restricted in resource (loginListenFlag="1") -> 1 resourceinfo call, 0 audio probes;
        // #3 guest listenSong returns HTTP 200 JSON error under skipProbe=true -> rejected;
        // #4 valid free guest same-version candidate -> wins (since #1 didn't consume a resourceinfo probe slot!)
        val resourceQueriedCids = CopyOnWriteArrayList<String>()
        val probedUrls = CopyOnWriteArrayList<String>()
        val fallbackEngine = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("search_all.do") -> jsonResp(
                        req,
                        200,
                        """{"code":"000000","songResultData":{"result":[
                            {"copyrightId":"CID_SEARCH_VIP","contentId":"CNT_1","name":"倔强","singers":[{"name":"五月天"}],"vipType":"1","duration":262},
                            {"copyrightId":"CID_RES_LOGIN","contentId":"CNT_2","name":"倔强","singers":[{"name":"五月天"}],"vipType":"","duration":262},
                            {"copyrightId":"CID_JSON_200","contentId":"CNT_3","name":"倔强","singers":[{"name":"五月天"}],"vipType":"","duration":261},
                            {"copyrightId":"CID_FREE_OK","contentId":"CNT_4","name":"倔强","singers":[{"name":"五月天"}],"vipType":"","duration":261}
                        ]}}"""
                    )
                    u.contains("resourceinfo.do") -> {
                        val cid = req.url.queryParameter("copyrightId").orEmpty()
                        resourceQueriedCids.add(cid)
                        when (cid) {
                            "CID_RES_LOGIN" -> jsonResp(
                                req,
                                200,
                                guestResourceJson(copyrightId = cid, contentId = "CNT_2", length = "00:04:22", pqSize = 4_183_147L, extraFields = """"loginListenFlag":"1"""")
                            )
                            "CID_JSON_200" -> jsonResp(
                                req,
                                200,
                                guestResourceJson(copyrightId = cid, contentId = "CNT_3", length = "00:04:21", pqSize = 4_183_147L)
                            )
                            "CID_FREE_OK" -> jsonResp(
                                req,
                                200,
                                guestResourceJson(copyrightId = cid, contentId = "CNT_4", length = "00:04:21", pqSize = 4_183_147L)
                            )
                            else -> jsonResp(req, 404, "{}")
                        }
                    }
                    else -> jsonResp(req, 404, "{}")
                }
            },
            probeExecutor = { req ->
                val u = req.url.toString()
                probedUrls.add(u)
                if (u.contains("CID_JSON_200")) {
                    jsonResp(req, 200, """{"code":"200002","info":"need login"}""")
                } else {
                    audioRangeResp(req, 4_183_147L)
                }
            }
        )

        val win = fallbackEngine.unblock("38001", "倔强", "五月天", listOf("migu"), 262_000L, skipProbe = true)
        assertNotNull(win)
        assertTrue(win!!.url.contains("copyrightId=CID_FREE_OK"))
        assertFalse(win.url.contains("userId", ignoreCase = true))
        assertEquals(128_000, win.br)
        assertEquals(listOf("CID_RES_LOGIN", "CID_JSON_200", "CID_FREE_OK"), resourceQueriedCids.toList())
        assertEquals("Only CID_JSON_200 and CID_FREE_OK may hit audio probe", 2, probedUrls.size)
        assertFalse(probedUrls.any { it.contains("CID_SEARCH_VIP") || it.contains("CID_RES_LOGIN") })
    }

    @Test
    fun rememberedMiguTrackIdMustStillPassResourceCheckAndEvictsWhenTurnedVipOrEmpty() {
        val expected = 205_000L
        val identity = TrackIdentity.from("netease", "23001", "十年", "陈奕迅", expected)!!
        val rememberedId = MiguTrackId("CID_REMEMBERED", "CNT_REMEMBERED")

        fun newSeededStore(): CrossPlatformTrackIdStore {
            val s = CrossPlatformTrackIdStore(storageFile = null)
            val seedUrl = MiguGuestPlanner.buildGuestListenUrl(rememberedId)
            s.recordPendingCandidate(seedUrl, identity, rememberedId, expected, s.currentGeneration())
            assertEquals(
                TargetPlatform.MIGU,
                s.confirmPendingCandidate(seedUrl, identity, expected, expected, s.currentGeneration())
            )
            return s
        }

        // 1. Remembered ID later becomes VIP/audition-only -> must NOT probe listenSong.do for CID_REMEMBERED, must evict & fall back to keyword search
        val storeVip = newSeededStore()
        val probesVip = CopyOnWriteArrayList<String>()
        val searchCountVip = AtomicInteger(0)
        val engineVip = makeEngine(
            store = storeVip,
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("resourceinfo.do") && u.contains("CID_REMEMBERED") -> jsonResp(
                        req,
                        200,
                        guestResourceJson(
                            copyrightId = "CID_REMEMBERED",
                            contentId = "CNT_REMEMBERED",
                            length = "00:03:25",
                            pqSize = 3_287_878L,
                            extraFields = """"vipType":"1","vipFlag":"1","auditionsFlag":"11","auditionsLength":60"""
                        )
                    )
                    u.contains("search_all.do") -> {
                        searchCountVip.incrementAndGet()
                        jsonResp(
                            req,
                            200,
                            """{"code":"000000","songResultData":{"result":[{"copyrightId":"CID_FRESH_FREE","contentId":"CNT_FRESH_FREE","name":"十年","singers":[{"name":"陈奕迅"}],"duration":205}]}}"""
                        )
                    }
                    u.contains("resourceinfo.do") && u.contains("CID_FRESH_FREE") -> jsonResp(
                        req,
                        200,
                        guestResourceJson(
                            copyrightId = "CID_FRESH_FREE",
                            contentId = "CNT_FRESH_FREE",
                            length = "00:03:25",
                            pqSize = 3_287_878L
                        )
                    )
                    else -> jsonResp(req, 404, "{}")
                }
            },
            probeExecutor = { req ->
                probesVip.add(req.url.toString())
                audioRangeResp(req, 3_287_878L)
            }
        )

        val recovered = engineVip.unblock("23001", "十年", "陈奕迅", listOf("migu"), expected, originalSource = "netease", skipProbe = true)
        assertNotNull(recovered)
        assertTrue(recovered!!.url.contains("copyrightId=CID_FRESH_FREE"))
        assertFalse(recovered.url.contains("userId", ignoreCase = true))
        assertEquals(128_000, recovered.br)
        assertEquals(1, searchCountVip.get())
        assertEquals("Must never probe remembered VIP ID audio", 1, probesVip.size)
        assertFalse(probesVip.any { it.contains("CID_REMEMBERED") })
        assertEquals(1L, engineVip.getIdMappingStats()["migu_evicted"])

        // 2. Remembered ID fails resourceinfo.do (HTTP 500) and keyword search is empty -> 0 audio probes
        val storeErr = newSeededStore()
        val probesErr = CopyOnWriteArrayList<String>()
        val engineErr = makeEngine(
            store = storeErr,
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("resourceinfo.do") -> jsonResp(req, 500, "{}")
                    u.contains("search_all.do") -> jsonResp(req, 200, """{"code":"000000","songResultData":{"result":[]}}""")
                    else -> jsonResp(req, 404, "{}")
                }
            },
            probeExecutor = { req ->
                probesErr.add(req.url.toString())
                audioRangeResp(req, 3_287_878L)
            }
        )
        assertNull(engineErr.unblock("23001", "十年", "陈奕迅", listOf("migu"), expected, originalSource = "netease", skipProbe = true))
        assertTrue("HTTP 500 on remembered ID resourceinfo.do must never blindly probe listenSong.do", probesErr.isEmpty())
    }

    @Test
    fun headerlessJsonExternalCdnInlineLinkAndDuplicateUrlsAreStrictlyProbedAndDedupedUnderSkipProbe() {
        val probeUrls = CopyOnWriteArrayList<String>()
        val paddedHeaderlessJson = ("{\"code\":\"200002\",\"pad\":\"" + "x".repeat(900_000) + "\"}").toByteArray(Charsets.UTF_8)
        val engine = makeEngine(
            textHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("search_all.do") -> jsonResp(
                        req,
                        200,
                        """{"code":"000000","songResultData":{"result":[
                            {"copyrightId":"CP_EXT_1","contentId":"CNT_EXT_1","name":"曹操","singers":[{"name":"林俊杰"}],"duration":242},
                            {"copyrightId":"CP_EXT_2","contentId":"CNT_EXT_2","name":"曹操","singers":[{"name":"林俊杰"}],"duration":242}
                        ]}}"""
                    )
                    u.contains("resourceinfo.do") && u.contains("CP_EXT_1") -> jsonResp(
                        req,
                        200,
                        guestResourceJson(
                            copyrightId = "CP_EXT_1",
                            contentId = "CNT_EXT_1",
                            length = "00:04:02",
                            pqSize = 3_872_000L,
                            hqSize = 9_680_000L,
                            newRateFormatsJson = """[{"formatType":"HQ","fileType":"mp3","size":"9680000","androidUrl":"https://thirdparty-cdn.example.net/migu/dup_headless_hq.mp3"}]""",
                            rateFormatsJson = """[{"formatType":"HQ","fileType":"mp3","size":"9680000","url":"https://thirdparty-cdn.example.net/migu/dup_headless_hq.mp3"}]"""
                        )
                    )
                    u.contains("resourceinfo.do") && u.contains("CP_EXT_2") -> jsonResp(
                        req,
                        200,
                        guestResourceJson(
                            copyrightId = "CP_EXT_2",
                            contentId = "CNT_EXT_2",
                            length = "00:04:02",
                            pqSize = 3_872_000L,
                            hqSize = 9_680_000L,
                            newRateFormatsJson = """[
                                {"formatType":"PQ","fileType":"mp3","size":"3872000","androidUrl":"https://thirdparty-cdn.example.net/migu/ext_pq_ok.mp3"},
                                {"formatType":"HQ","fileType":"mp3","size":"9680000","androidUrl":"https://thirdparty-cdn.example.net/migu/dup_headless_hq.mp3"}
                            ]""",
                            rateFormatsJson = "[]"
                        )
                    )
                    else -> jsonResp(req, 404, "{}")
                }
            },
            probeExecutor = { req ->
                val u = req.url.toString()
                probeUrls.add(u)
                when {
                    u.contains("dup_headless_hq.mp3") ->
                        // Headerless HTTP 200 JSON (null MediaType, no Content-Type / Content-Length headers, >800KB body) on external CDN .mp3 URL
                        Response.Builder()
                            .request(req)
                            .protocol(Protocol.HTTP_1_1)
                            .code(200)
                            .message("OK")
                            .body(paddedHeaderlessJson.toResponseBody(null))
                            .build()
                    u.contains("CP_EXT_1") ->
                        Response.Builder()
                            .request(req)
                            .protocol(Protocol.HTTP_1_1)
                            .code(200)
                            .message("OK")
                            .body("""{"code":"200002"}""".toByteArray(Charsets.UTF_8).toResponseBody(null))
                            .build()
                    else -> audioRangeResp(req, 3_872_000L)
                }
            }
        )

        val hit = engine.unblock(
            songId = "108200",
            songName = "曹操",
            artists = "林俊杰",
            enabledSources = listOf("migu"),
            expectedDurationMs = 242_000L,
            skipProbe = true
        )
        assertNotNull(hit)
        assertEquals("https://thirdparty-cdn.example.net/migu/ext_pq_ok.mp3", hit!!.url)
        assertEquals(128_000, hit.br)
        assertEquals("dup_headless_hq.mp3 must be probed only once across formats and candidates", 1, probeUrls.count { it.contains("dup_headless_hq.mp3") })
        assertEquals(3, probeUrls.size)
        // Re-keyed single-shot strict probe bridge avoids an extra request on external CDN PQ winner too
        assertTrue(engine.checkPlaybackProbe(hit.url, 242_000L, hit.br, AtomicBoolean()))
        assertEquals(3, probeUrls.size)
    }
}
