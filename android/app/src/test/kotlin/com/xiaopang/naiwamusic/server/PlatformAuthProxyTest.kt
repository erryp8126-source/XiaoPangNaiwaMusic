package com.xiaopang.naiwamusic.server

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PlatformAuthProxyTest {
    @Test
    fun computesStandardHash33PtqrToken() {
        assertEquals(0, PlatformAuthProxy.computeQqPtqrToken(""))
        val token = PlatformAuthProxy.computeQqPtqrToken("test_qrsig_value")
        assertTrue(token > 0)
    }

    @Test
    fun parsesQqPtuiCbStatesIncludingRiskControlFallback() {
        val waiting = PlatformAuthProxy.parseQqPtuiCB("ptuiCB('66','0','','0','二维码未失效。', '')")
        assertEquals("waiting", waiting.status)

        val scanned = PlatformAuthProxy.parseQqPtuiCB("ptuiCB('67','0','','0','二维码认证中。', '小庞')")
        assertEquals("scanned", scanned.status)

        val confirmed = PlatformAuthProxy.parseQqPtuiCB("ptuiCB('0','0','https://ssl.ptlogin2.qq.com/check_sig?ok=1','0','登录成功！', '小庞')")
        assertEquals("confirmed", confirmed.status)
        assertEquals("小庞", confirmed.nickname)

        val blocked = PlatformAuthProxy.parseQqPtuiCB("<html>Access Denied</html>")
        assertEquals("risk_control", blocked.status)
    }

    @Test
    fun extractsWhitelistedBilibiliCookiesAndValidatesSafeDomainAllowlist() {
        val map = PlatformAuthProxy.extractBilibiliCookieMap(
            listOf(
                "SESSDATA=bili_sess_123; Path=/; HttpOnly",
                "bili_jct=csrf_456; Path=/",
                "DedeUserID=987654; Path=/",
                "OTHER_TRACKING=ignored"
            ),
            null
        )
        assertEquals("bili_sess_123", map["SESSDATA"])
        assertEquals("csrf_456", map["bili_jct"])
        assertEquals("987654", map["DedeUserID"])
        assertFalse(map.containsKey("OTHER_TRACKING"))

        assertTrue(SafeHttpGuard.isAllowedDomain("passport.bilibili.com", SafeHttpGuard.PLATFORM_AUTH_ALLOWED_DOMAINS))
        assertTrue(SafeHttpGuard.isAllowedDomain("api.bilibili.com", SafeHttpGuard.PLATFORM_AUTH_ALLOWED_DOMAINS))
        assertTrue(SafeHttpGuard.isAllowedDomain("ssl.ptlogin2.qq.com", SafeHttpGuard.PLATFORM_AUTH_ALLOWED_DOMAINS))
        assertTrue(SafeHttpGuard.isAllowedDomain("u.y.qq.com", SafeHttpGuard.PLATFORM_AUTH_ALLOWED_DOMAINS))
        assertTrue(SafeHttpGuard.isAllowedDomain("c.y.qq.com", SafeHttpGuard.PLATFORM_AUTH_ALLOWED_DOMAINS))
        assertFalse(SafeHttpGuard.isAllowedDomain("127.0.0.1", SafeHttpGuard.PLATFORM_AUTH_ALLOWED_DOMAINS))
        assertFalse(SafeHttpGuard.isAllowedDomain("passport.bilibili.com.evil.com", SafeHttpGuard.PLATFORM_AUTH_ALLOWED_DOMAINS))
    }

    @Test
    fun isolatesBilibiliAndQqAuthAllowlistsEnforcesHttpsAndRejectsInjectedQrsig() {
        assertTrue(SafeHttpGuard.isAllowedDomain("passport.bilibili.com", SafeHttpGuard.BILIBILI_AUTH_ALLOWED_DOMAINS))
        assertFalse(SafeHttpGuard.isAllowedDomain("passport.bilibili.com", SafeHttpGuard.QQ_AUTH_ALLOWED_DOMAINS))
        assertTrue(SafeHttpGuard.isAllowedDomain("ssl.ptlogin2.qq.com", SafeHttpGuard.QQ_AUTH_ALLOWED_DOMAINS))
        assertFalse(SafeHttpGuard.isAllowedDomain("ssl.ptlogin2.qq.com", SafeHttpGuard.BILIBILI_AUTH_ALLOWED_DOMAINS))

        assertTrue(
            SafeHttpGuard.validateUrlSyntax(
                "http://ssl.ptlogin2.qq.com/check_sig?ok=1",
                SafeHttpGuard.QQ_AUTH_ALLOWED_DOMAINS,
                requireHttps = true
            ) == null
        )
        assertTrue(
            SafeHttpGuard.validateUrlSyntax(
                "https://ssl.ptlogin2.qq.com/check_sig?ok=1",
                SafeHttpGuard.QQ_AUTH_ALLOWED_DOMAINS,
                requireHttps = true
            ) != null
        )

        val (status, body) = PlatformAuthProxy().handle("/bind/qq/qr/poll", mapOf("qrsig" to "abc; evil=1"))
        assertEquals(200, status)
        assertTrue(body.contains("\"status\":\"error\""))
    }

    @Test
    fun ranksQqBoundCandidatesByDurationAndFiltersInvalidVersionsWhileInferringBitrate() {
        val listJson = """
            [
              {"mid":"wrongArtist","name":"学不会","singer":[{"name":"翻唱甲"}],"interval":229},
              {"mid":"accomp","name":"学不会 (伴奏)","singer":[{"name":"林俊杰"}],"interval":229},
              {"mid":"trial","name":"学不会","singer":[{"name":"林俊杰"}],"interval":30},
              {"mid":"live","name":"学不会 (Live)","singer":[{"name":"林俊杰"}],"interval":229},
              {"mid":"fallback20s","name":"學不會","singer":[{"name":"林俊傑"}],"interval":209},
              {"mid":"near10s","name":"学不会","singer":[{"name":"林俊杰"}],"interval":222},
              {"mid":"exact","name":"学不会","singer":[{"name":"林俊杰"}],"interval":230}
            ]
        """.trimIndent()
        val songList = com.google.gson.JsonParser.parseString(listJson).asJsonArray
        val ranked = PlatformAuthProxy.selectQqBoundCandidates(songList, "学不会", "林俊杰", 229_500L)
        assertEquals(
            listOf("exact", "near10s", "fallback20s", "live"),
            ranked.map { it.get("mid").asString }
        )

        // Single credible fallback remains available
        val soloJson = """[{"mid":"onlyFallback","name":"學不會","singer":[{"name":"林俊傑"}],"interval":209}]"""
        val solo = PlatformAuthProxy.selectQqBoundCandidates(
            com.google.gson.JsonParser.parseString(soloJson).asJsonArray,
            "学不会", "林俊杰", 229_500L
        )
        assertEquals(listOf("onlyFallback"), solo.map { it.get("mid").asString })

        // Bitrate inference from QQ purl filename prefixes/extensions
        assertEquals(128_000, PlatformAuthProxy.inferQqBitrateFromPurl("C400001abc.m4a?guid=1&vkey=x"))
        assertEquals(128_000, PlatformAuthProxy.inferQqBitrateFromPurl("M500001abc.mp3?guid=1"))
        assertEquals(320_000, PlatformAuthProxy.inferQqBitrateFromPurl("M800001abc.mp3?guid=1"))
        assertEquals(999_000, PlatformAuthProxy.inferQqBitrateFromPurl("F000001abc.flac?guid=1"))
        assertEquals(320_000, PlatformAuthProxy.inferQqBitrateFromPurl("unknown.bin?guid=1"))

        // R20 anti-mixup regression: shared bracket-only alias, stranger singer, and generic artist stopword
        val mixupJson = """
            [
              {"mid":"albumMix","name":"远方（蓝色日记）","singer":[{"name":"某歌手"}],"interval":229},
              {"mid":"genericWord","name":"星辰（蓝色日记）","singer":[{"name":"The Beatles"}],"interval":229},
              {"mid":"aliasOk","name":"蓝色日记","singer":[{"name":"某歌手"}],"interval":229}
            ]
        """.trimIndent()
        val mixupRanked = PlatformAuthProxy.selectQqBoundCandidates(
            com.google.gson.JsonParser.parseString(mixupJson).asJsonArray,
            "星辰（蓝色日记）", "The Weeknd", 229_000L
        )
        assertTrue(mixupRanked.isEmpty())

        val validAliasRanked = PlatformAuthProxy.selectQqBoundCandidates(
            com.google.gson.JsonParser.parseString(mixupJson).asJsonArray,
            "星辰（蓝色日记）", "某歌手", 229_000L
        )
        assertEquals(listOf("aliasOk"), validAliasRanked.map { it.get("mid").asString })
    }

    private fun parseBody(pair: Pair<Int, String>) =
        pair.first to com.google.gson.JsonParser.parseString(pair.second).asJsonObject

    private fun extractMethod(payload: String): String {
        val root = com.google.gson.JsonParser.parseString(payload).asJsonObject
        return when {
            root.has("req_vkey") -> "CgiGetVkey"
            root.has("req_0") -> "DoSearchForQQMusicDesktop"
            else -> "unknown"
        }
    }

    private fun extractRequestedMid(payload: String): String {
        val root = com.google.gson.JsonParser.parseString(payload).asJsonObject
        return root.getAsJsonObject("req_vkey")
            ?.getAsJsonObject("param")
            ?.getAsJsonArray("songmid")
            ?.firstOrNull()?.asString.orEmpty()
    }

    private fun vkeyOkJson(
        mid: String,
        purl: String,
        sip: String = "https://ws.stream.qqmusic.qq.com/",
        result: Int = 0,
        retcode: Int = 0,
        reqCode: Int = 0,
        topCode: Int = 0,
        echoedMid: String = mid
    ): String = """
        {
          "code": $topCode,
          "req_vkey": {
            "code": $reqCode,
            "data": {
              "retcode": $retcode,
              "sip": ["$sip"],
              "midurlinfo": [{"songmid":"$echoedMid","purl":"$purl","result":$result,"subcode":0}]
            }
          }
        }
    """.trimIndent()

    @Test
    fun exactQqMidResolvesDirectlyWithoutSearchAndRejectsInvalidMid() {
        assertTrue(PlatformAuthProxy.isValidQqSongMid("0039MnYb0qxYhV"))
        assertFalse(PlatformAuthProxy.isValidQqSongMid("1234567890")) // pure numeric NetEase ID
        assertFalse(PlatformAuthProxy.isValidQqSongMid("h_1234abcd")) // underscore hash
        assertFalse(PlatformAuthProxy.isValidQqSongMid("abc")) // too short
        assertFalse(PlatformAuthProxy.isValidQqSongMid("0039MnYb;evil=1"))

        val fakeCookie = "uin=o12345678; qm_keyst=fake_key_alpha"
        var searchCalls = 0
        var vkeyCalls = 0
        val requestedMids = mutableListOf<String>()
        val proxy = PlatformAuthProxy(
            qqPostExecutor = { _, body, _ ->
                when (extractMethod(body)) {
                    "DoSearchForQQMusicDesktop" -> {
                        searchCalls++
                        """{"code":0,"req_0":{"code":0,"data":{"body":{"song":{"list":[]}}}}}"""
                    }
                    "CgiGetVkey" -> {
                        vkeyCalls++
                        val m = extractRequestedMid(body)
                        requestedMids.add(m)
                        vkeyOkJson(m, "M800${m}.mp3?guid=8912432100&vkey=SYNTH_OK")
                    }
                    else -> "{}"
                }
            },
            mediaProbeChecker = { url, _, br -> url.startsWith("https://ws.stream.qqmusic.qq.com/") && br == 320_000 }
        )

        val (status, json) = parseBody(
            proxy.handle(
                "/bind/qq/unblock",
                mapOf(
                    "mid" to "0039MnYb0qxYhV",
                    "name" to "测试歌曲",
                    "artist" to "测试歌手",
                    "dt" to "210000",
                    "cookie" to fakeCookie
                )
            )
        )
        assertEquals(200, status)
        assertEquals(0, searchCalls)
        assertEquals(1, vkeyCalls)
        assertEquals(listOf("0039MnYb0qxYhV"), requestedMids)
        val data = json.getAsJsonObject("data")
        assertEquals("exact_mid", data.get("matchedBy").asString)
        assertEquals("0039MnYb0qxYhV", data.get("mid").asString)
        assertFalse(json.toString().contains("fake_key_alpha"))

        // Pure numeric NetEase ID must NOT be sent as QQ mid
        val (badStatus, _) = parseBody(
            proxy.handle(
                "/bind/qq/unblock",
                mapOf("mid" to "3467083068", "name" to "", "artist" to "测试歌手", "cookie" to fakeCookie)
            )
        )
        assertEquals(404, badStatus)
        assertEquals(1, vkeyCalls)
    }

    @Test
    fun failedExactMidFallsBackToStrictSearchDedupsAndCapsVkeyAtThree() {
        val fakeCookie = "uin=o12345678; qm_keyst=fake_key_beta"
        var searchCalls = 0
        val vkeyMids = mutableListOf<String>()
        val proxy = PlatformAuthProxy(
            qqPostExecutor = { _, body, _ ->
                when (extractMethod(body)) {
                    "DoSearchForQQMusicDesktop" -> {
                        searchCalls++
                        """
                        {
                          "code": 0,
                          "req_0": {
                            "code": 0,
                            "data": {
                              "body": {
                                "song": {
                                  "list": [
                                    {"mid":"001ExactFailAA","name":"晴空","singer":[{"name":"甲歌手"}],"interval":210},
                                    {"mid":"001SubAccompBB","name":"晴空","subtitle":"伴奏","singer":[{"name":"甲歌手"}],"interval":210},
                                    {"mid":"001NoSingerCCC","name":"晴空","singer":[],"interval":210},
                                    {"mid":"001WrongDurDDD","name":"晴空","singer":[{"name":"甲歌手"}],"interval":245},
                                    {"mid":"001LiveVerEEEE","name":"晴空 (Live)","singer":[{"name":"甲歌手"}],"interval":210},
                                    {"mid":"001SearchTwoFF","name":"晴空","singer":[{"name":"甲歌手"}],"interval":211},
                                    {"mid":"001SearchThrGG","name":"晴空","singer":[{"name":"甲歌手"}],"interval":212},
                                    {"mid":"001SearchFouHH","name":"晴空","singer":[{"name":"甲歌手"}],"interval":213}
                                  ]
                                }
                              }
                            }
                          }
                        }
                        """.trimIndent()
                    }
                    "CgiGetVkey" -> {
                        val m = extractRequestedMid(body)
                        vkeyMids.add(m)
                        if (m == "001ExactFailAA") {
                            vkeyOkJson(m, "", result = 104003)
                        } else if (m == "001SearchTwoFF") {
                            vkeyOkJson(m, "")
                        } else {
                            vkeyOkJson(m, "M500${m}.mp3?vkey=SYNTH_FALLBACK")
                        }
                    }
                    else -> "{}"
                }
            }
        )

        val (status, json) = parseBody(
            proxy.handle(
                "/bind/qq/unblock",
                mapOf(
                    "mid" to "001ExactFailAA",
                    "name" to "晴空",
                    "artist" to "甲歌手",
                    "dt" to "210000",
                    "cookie" to fakeCookie
                )
            )
        )
        assertEquals(200, status)
        assertEquals(1, searchCalls)
        assertEquals(listOf("001ExactFailAA", "001SearchTwoFF", "001SearchThrGG"), vkeyMids)
        assertEquals(3, vkeyMids.size)
        val data = json.getAsJsonObject("data")
        assertEquals("search", data.get("matchedBy").asString)
        assertEquals("001SearchThrGG", data.get("mid").asString)
    }

    @Test
    fun rejectsExpiredAuthUnsafeMediaTrialPurlMismatchAndSupportsInterrupt() {
        val fakeCookie = "uin=o12345678; qm_keyst=fake_key_gamma"

        // Missing auth key -> immediate 401
        val (noAuthStatus, noAuthJson) = parseBody(
            PlatformAuthProxy().handle("/bind/qq/unblock", mapOf("mid" to "0039MnYb0qxYhV", "cookie" to "uin=o12345678"))
        )
        assertEquals(401, noAuthStatus)
        assertTrue(noAuthJson.get("authExpired").asBoolean)

        // Upstream code=1000 -> immediate 401, NO search fallback
        var searchAfterExpired = 0
        val expiredProxy = PlatformAuthProxy(qqPostExecutor = { _, body, _ ->
            if (extractMethod(body) == "DoSearchForQQMusicDesktop") searchAfterExpired++
            """{"code":0,"req_vkey":{"code":1000,"data":{}}}"""
        })
        val (expStatus, expJson) = parseBody(
            expiredProxy.handle(
                "/bind/qq/unblock",
                mapOf("mid" to "0039MnYb0qxYhV", "name" to "晴空", "artist" to "甲歌手", "cookie" to fakeCookie)
            )
        )
        assertEquals(401, expStatus)
        assertTrue(expJson.get("authExpired").asBoolean)
        assertEquals(0, searchAfterExpired)

        // Unsafe / foreign / trial / mismatched URLs & probe rejection
        assertEquals(null, PlatformAuthProxy.validateSafeQqMediaUrl("https://evil.example.com/", "M800abc.mp3?v=1"))
        assertEquals(null, PlatformAuthProxy.validateSafeQqMediaUrl("http://127.0.0.1/", "M800abc.mp3?v=1"))
        assertEquals(null, PlatformAuthProxy.validateSafeQqMediaUrl("https://user:pass@ws.stream.qqmusic.qq.com/", "M800abc.mp3?v=1"))
        assertEquals(null, PlatformAuthProxy.validateSafeQqMediaUrl("https://ws.stream.qqmusic.qq.com/", "RS0200abc.mp3?v=1"))
        assertEquals(null, PlatformAuthProxy.validateSafeQqMediaUrl("https://ws.stream.qqmusic.qq.com/", "M500abc.mp3?preview=1"))
        assertEquals(null, PlatformAuthProxy.validateSafeQqMediaUrl("https://ws.stream.qqmusic.qq.com/", "https://evil.example.com/x.mp3"))
        assertEquals(
            "https://ws.stream.qqmusic.qq.com/M800abc.mp3?vkey=1",
            PlatformAuthProxy.validateSafeQqMediaUrl("http://ws.stream.qqmusic.qq.com/", "M800abc.mp3?vkey=1")
        )

        val mismatchProxy = PlatformAuthProxy(
            qqPostExecutor = { _, body, _ ->
                if (extractMethod(body) == "CgiGetVkey") {
                    vkeyOkJson("0039MnYb0qxYhV", "M800abc.mp3?vkey=1", echoedMid = "009OtherSongXX")
                } else {
                    """{"code":0,"req_0":{"code":0,"data":{"body":{"song":{"list":[]}}}}}"""
                }
            }
        )
        assertEquals(
            404,
            mismatchProxy.handle(
                "/bind/qq/unblock",
                mapOf("mid" to "0039MnYb0qxYhV", "allowSearchFallback" to "false", "cookie" to fakeCookie)
            ).first
        )

        val probeRejectProxy = PlatformAuthProxy(
            qqPostExecutor = { _, body, _ -> vkeyOkJson(extractRequestedMid(body), "M800abc.mp3?vkey=1") },
            mediaProbeChecker = { _, _, _ -> false }
        )
        assertEquals(
            404,
            probeRejectProxy.handle(
                "/bind/qq/unblock",
                mapOf("mid" to "0039MnYb0qxYhV", "allowSearchFallback" to "false", "cookie" to fakeCookie)
            ).first
        )

        // Interrupted thread cancels cleanly without invoking upstream
        var calledOnInterrupt = 0
        val interruptProxy = PlatformAuthProxy(qqPostExecutor = { _, _, _ ->
            calledOnInterrupt++
            vkeyOkJson("0039MnYb0qxYhV", "M800abc.mp3?vkey=1")
        })
        Thread.currentThread().interrupt()
        try {
            val (intStatus, intJson) = parseBody(
                interruptProxy.handle(
                    "/bind/qq/unblock",
                    mapOf("mid" to "0039MnYb0qxYhV", "cookie" to fakeCookie)
                )
            )
            assertEquals(499, intStatus)
            assertTrue(intJson.get("cancelled").asBoolean)
            assertEquals(0, calledOnInterrupt)
        } finally {
            Thread.interrupted()
        }
    }

    @Test
    fun productionFactoryWiresStrictProbeWithoutCookieRejectsShortAudioCapsBudgetAndEnforcesCaseSensitiveMid() {
        val fakeCookie = "uin=o12345678; qm_keyst=fake_key_prod"
        val probeCookies = mutableListOf<String?>()
        val probeUrls = mutableListOf<String>()
        var now = 1_000_000L
        var searchCalls = 0
        val vkeyCalls = mutableListOf<String>()
        val qqPostCookies = mutableListOf<String?>()

        val engine = MusicUnblockEngine(
            clockMs = { now },
            customProbeExecutor = { req ->
                probeCookies.add(req.header("Cookie"))
                val url = req.url.toString()
                probeUrls.add(url)
                when {
                    url.contains("short_trial") -> okhttp3.Response.Builder()
                        .request(req)
                        .protocol(okhttp3.Protocol.HTTP_1_1)
                        .code(206)
                        .message("Partial Content")
                        .header("Content-Type", "audio/mpeg")
                        .header("Content-Range", "bytes 0-1/181521")
                        .body(okhttp3.ResponseBody.create(null, byteArrayOf(0x49, 0x44)))
                        .build()
                    url.contains("html_fake") -> okhttp3.Response.Builder()
                        .request(req)
                        .protocol(okhttp3.Protocol.HTTP_1_1)
                        .code(200)
                        .message("OK")
                        .header("Content-Type", "text/html; charset=utf-8")
                        .body(okhttp3.ResponseBody.create(null, "<html>error</html>".toByteArray(Charsets.UTF_8)))
                        .build()
                    else -> okhttp3.Response.Builder()
                        .request(req)
                        .protocol(okhttp3.Protocol.HTTP_1_1)
                        .code(206)
                        .message("Partial Content")
                        .header("Content-Type", "audio/mpeg")
                        .header("Content-Range", "bytes 0-1/4200000")
                        .body(okhttp3.ResponseBody.create(null, byteArrayOf(0x49, 0x44)))
                        .build()
                }
            }
        )

        val proxy = PlatformAuthProxy.createForProduction(
            unblockEngine = engine,
            qqPostExecutor = { _, body, headers ->
                qqPostCookies.add(headers["Cookie"])
                when (extractMethod(body)) {
                    "CgiGetVkey" -> {
                        val reqMid = extractRequestedMid(body)
                        vkeyCalls.add(reqMid)
                        when (reqMid) {
                            "001ExactShortA" -> vkeyOkJson(reqMid, "M800short_trial.mp3?vkey=1")
                            "002SearchHtmlB" -> vkeyOkJson(reqMid, "M800html_fake.mp3?vkey=2")
                            else -> vkeyOkJson(reqMid, "M800full_valid.mp3?vkey=3")
                        }
                    }
                    "DoSearchForQQMusicDesktop" -> {
                        searchCalls++
                        """{"code":0,"req_0":{"code":0,"data":{"body":{"song":{"list":[
                            {"mid":"002SearchHtmlB","name":"晴空","singer":[{"name":"甲歌手"}],"interval":210},
                            {"mid":"003SearchGoodC","name":"晴空","singer":[{"name":"甲歌手"}],"interval":210}
                        ]}}}}}"""
                    }
                    else -> "{}"
                }
            },
            clockMs = { now }
        )
        assertTrue(proxy.hasMediaProbeChecker())

        // 1. Short trial audio + HTML response rejected via real MusicUnblockEngine probe, advances to candidate #3 with ZERO Cookie on probe
        val (status, json) = parseBody(
            proxy.handle(
                "/bind/qq/unblock",
                mapOf(
                    "mid" to "001ExactShortA",
                    "name" to "晴空",
                    "artist" to "甲歌手",
                    "dt" to "210000",
                    "cookie" to fakeCookie
                )
            )
        )
        assertEquals(200, status)
        assertEquals(1, searchCalls)
        assertEquals(listOf("001ExactShortA", "002SearchHtmlB", "003SearchGoodC"), vkeyCalls)
        assertEquals(3, probeUrls.size)
        assertTrue(probeCookies.all { it == null })
        assertTrue(qqPostCookies.all { !it.isNullOrBlank() && it.contains("qm_keyst=") })
        val winnerData = json.getAsJsonObject("data")
        assertEquals("003SearchGoodC", winnerData.get("mid").asString)
        assertTrue(winnerData.get("verified").asBoolean)

        // Single-use 3s bridge cache avoids duplicate Range probing immediately after QQ production check
        val winnerUrl = winnerData.get("url").asString
        assertTrue(
            engine.checkPlaybackProbe(winnerUrl, 210_000L, 320_000, java.util.concurrent.atomic.AtomicBoolean())
        )
        assertEquals("bridge cache must reuse immediate check once", 3, probeUrls.size)

        // 2. Case-sensitive songmid check: lowercase echo for mixed-case mid MUST be rejected
        val caseProxy = PlatformAuthProxy.createForProduction(
            unblockEngine = engine,
            qqPostExecutor = { _, body, _ ->
                if (extractMethod(body) == "CgiGetVkey") {
                    vkeyOkJson("0039MnYb0qxYhV", "M800full_valid.mp3?vkey=9", echoedMid = "0039mnyb0qxyhv")
                } else {
                    "{}"
                }
            },
            clockMs = { now }
        )
        val probeCountBeforeCase = probeUrls.size
        val (caseStatus, _) = caseProxy.handle(
            "/bind/qq/unblock",
            mapOf("mid" to "0039MnYb0qxYhV", "allowSearchFallback" to "false", "cookie" to fakeCookie)
        )
        assertEquals(404, caseStatus)
        assertEquals(probeCountBeforeCase, probeUrls.size)

        // 3. Total deadline budget cap stops search/subsequent vkey attempts after MAX_QQ_UNBLOCK_TOTAL_MS
        var budgetNow = 2_000_000L
        var budgetSearchCalls = 0
        var budgetVkeyCalls = 0
        val budgetProxy = PlatformAuthProxy.createForProduction(
            unblockEngine = engine,
            qqPostExecutor = { _, body, _ ->
                if (extractMethod(body) == "DoSearchForQQMusicDesktop") {
                    budgetSearchCalls++
                    """{"code":0,"req_0":{"code":0,"data":{"body":{"song":{"list":[
                        {"mid":"002SearchGoodB","name":"晴空","singer":[{"name":"甲歌手"}],"interval":210}
                    ]}}}}}"""
                } else {
                    budgetVkeyCalls++
                    budgetNow += PlatformAuthProxy.MAX_QQ_UNBLOCK_TOTAL_MS + 10L
                    vkeyOkJson(extractRequestedMid(body), "M800full_valid.mp3?vkey=1")
                }
            },
            clockMs = { budgetNow }
        )
        val (budgetStatus, _) = budgetProxy.handle(
            "/bind/qq/unblock",
            mapOf(
                "mid" to "001ExactSlowAA",
                "name" to "晴空",
                "artist" to "甲歌手",
                "dt" to "210000",
                "cookie" to fakeCookie
            )
        )
        assertEquals(404, budgetStatus)
        assertEquals(1, budgetVkeyCalls)
        assertEquals(0, budgetSearchCalls)
    }
}
