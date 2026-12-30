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
    fun strictPageSkipsMalformedRowsAndFindsRecordingBeyondEight() {
        val base = com.google.gson.JsonParser.parseString(
            """{"mid":"001CorrectQQAA","name":"泡沫","singer":[{"name":"邓紫棋"}],"interval":259}"""
        ).asJsonObject
        val rows = com.google.gson.JsonArray()
        for (field in listOf("mid", "name", "subtitle", "singer", "interval", "pay")) {
            rows.add(base.deepCopy().apply { add(field, com.google.gson.JsonPrimitive(false)) })
        }
        rows.add(base.deepCopy().apply { addProperty("interval", "oops") })
        rows.add(base.deepCopy().apply { addProperty("subtitle", "G.E.M.重生版") })
        rows.add(base.deepCopy().apply { addProperty("name", "泡沫 (Live)") })
        rows.add(base.deepCopy().apply { addProperty("interval", 52) })
        rows.add(base.deepCopy().apply { addProperty("interval", 280) })
        rows.add(base.deepCopy().apply { addProperty("interval", "9999999999999999999") })
        rows.add(base.deepCopy().apply { add("pay", com.google.gson.JsonParser.parseString("""{"payplay":[]}""")) })
        fun select() = PlatformAuthProxy.selectQqBoundCandidates(rows, "泡沫", "邓紫棋", 258866L, true)
        assertTrue(select().isEmpty())
        while (rows.size() < 19) rows.add(com.google.gson.JsonNull.INSTANCE)
        rows.add(base.deepCopy().apply { addProperty("name", ""); addProperty("title", "泡沫"); addProperty("interval", "259") })
        rows.add(base)
        assertEquals(listOf(19), select().map { row -> (0 until rows.size()).first { rows[it] === row } })
    }

    @Test
    fun missingTargetDurationDoesNotAdmitShortClipsOrOtherRecordings() {
        val rows = com.google.gson.JsonParser.parseString("""
          [
            {"mid":"short","name":"晴天","singer":[{"name":"周杰伦"}],"interval":30},
            {"mid":"wrong","name":"晴天","singer":[{"name":"其他人"}],"interval":269},
            {"mid":"live","name":"晴天","subtitle":"Live","singer":[{"name":"周杰伦"}],"interval":269},
            {"mid":"same","name":"晴天","singer":[{"name":"周杰伦"}],"interval":269}
          ]
        """).asJsonArray
        assertEquals(listOf("same"), PlatformAuthProxy.selectQqBoundCandidates(
            rows, "晴天", "周杰伦", 0L, true
        ).map { it.get("mid").asString })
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
                        val request = com.google.gson.JsonParser.parseString(body).asJsonObject
                        assertEquals(20, request.getAsJsonObject("req_0").getAsJsonObject("param").get("num_per_page").asInt)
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

    @Test
    fun parseQqPtuiCbDistinguishesErrorsUnsupportedSecurityAndParsesComplexArgsSafely() {
        // 1. Standard states including expired (65) and user cancelled (68)
        val exp = PlatformAuthProxy.parseQqPtuiCB("  ptuiCB('65','0','','0','二维码已失效。','') ; ")
        assertEquals("expired", exp.status)
        assertEquals("qr_expired", exp.reason)

        val cancelled = PlatformAuthProxy.parseQqPtuiCB("ptuiCB('68','0','','0','本次登录已被拒绝','');")
        assertEquals("rejected", cancelled.status)
        assertEquals("user_cancelled", cancelled.reason)

        // 2. Args containing parentheses, escaped quotes, spaces, and trailing semicolon
        val complexConfirmed = PlatformAuthProxy.parseQqPtuiCB(
            "  ptuiCB('0', '0', 'https://ssl.ptlogin2.qq.com/check_sig?pttype=1&tag=(ok)', '0', '登录成功(已确认)', 'O\\'Tester (QA)') ; "
        )
        assertEquals("confirmed", complexConfirmed.status)
        assertEquals("confirmed", complexConfirmed.reason)
        assertEquals("https://ssl.ptlogin2.qq.com/check_sig?pttype=1&tag=(ok)", complexConfirmed.redirectUrl)
        assertEquals("O'Tester (QA)", complexConfirmed.nickname)

        // 3. Rejects arbitrary HTML/script wrapping a fake ptuiCB('0',...) success
        val embeddedScript = PlatformAuthProxy.parseQqPtuiCB(
            "<html><body><script>ptuiCB('0','0','https://ssl.ptlogin2.qq.com/check_sig?ok=1','0','ok','x')</script></body></html>"
        )
        assertEquals("error", embeddedScript.status)
        assertEquals("unexpected_html", embeddedScript.reason)
        assertFalse(embeddedScript.message.contains("Cookie"))

        // 4. Rejects code=0 with missing or untrusted/HTTP redirect URL
        val badHttpRedirect = PlatformAuthProxy.parseQqPtuiCB(
            "ptuiCB('0','0','http://ssl.ptlogin2.qq.com/check_sig?ok=1','0','ok','x')"
        )
        assertEquals("error", badHttpRedirect.status)
        assertEquals("invalid_callback", badHttpRedirect.reason)

        val evilRedirect = PlatformAuthProxy.parseQqPtuiCB(
            "ptuiCB('0','0','https://evil.example.com/check_sig?ok=1','0','ok','x')"
        )
        assertEquals("error", evilRedirect.status)
        assertEquals("invalid_callback", evilRedirect.reason)

        // 5. Network/service HTTP 429 and 5xx are NOT misclassified as risk_control
        val r429 = PlatformAuthProxy.parseQqPtuiCB("Too Many Requests", httpStatus = 429)
        assertEquals("error", r429.status)
        assertEquals("rate_limited", r429.reason)
        assertFalse(r429.message.contains("Cookie"))

        val r503 = PlatformAuthProxy.parseQqPtuiCB("<html>503 Service Unavailable</html>", httpStatus = 503)
        assertEquals("error", r503.status)
        assertEquals("service_unavailable", r503.reason)
        assertFalse(r503.message.contains("Cookie"))

        // 6. Empty body, unexpected HTML, malformed callback, unsupported/download, unknown code -> NOT false risk_control
        val emptyRes = PlatformAuthProxy.parseQqPtuiCB("   ")
        assertEquals("error", emptyRes.status)
        assertEquals("empty_response", emptyRes.reason)

        val genericHtml = PlatformAuthProxy.parseQqPtuiCB("<!DOCTYPE html><html><body>Temporary Error</body></html>")
        assertEquals("error", genericHtml.status)
        assertEquals("unexpected_html", genericHtml.reason)

        val unsupportedHtml = PlatformAuthProxy.parseQqPtuiCB("<html><body>当前登录方式暂不支持，请下载QQ音乐客户端</body></html>")
        assertEquals("error", unsupportedHtml.status)
        assertEquals("qr_unsupported_or_download_required", unsupportedHtml.reason)
        assertFalse(unsupportedHtml.message.contains("Cookie"))

        val unsupportedCode = PlatformAuthProxy.parseQqPtuiCB("ptuiCB('10005','0','','0','暂不支持扫码，请下载QQ音乐','u')")
        assertEquals("error", unsupportedCode.status)
        assertEquals("qr_unsupported_or_download_required", unsupportedCode.reason)

        // 7. Unknown code must NOT echo raw message, account, URL, ticket, or prompt Cookie paste
        val unknown = PlatformAuthProxy.parseQqPtuiCB(
            "ptuiCB('999','0','https://ssl.ptlogin2.qq.com/secret?ticket=SECRET_TKT','0','RAW_INTERNAL_DETAIL_999','user_secret')"
        )
        assertEquals("error", unknown.status)
        assertEquals("unknown_pt_code", unknown.reason)
        assertFalse(unknown.message.contains("RAW_INTERNAL_DETAIL"))
        assertFalse(unknown.message.contains("SECRET_TKT"))
        assertFalse(unknown.message.contains("user_secret"))
        assertFalse(unknown.message.contains("Cookie"))

        // 8. Explicit security rejection still maps to risk_control without Cookie prompt or raw echo
        val accessDenied = PlatformAuthProxy.parseQqPtuiCB("<html>Access Denied: SECRET_ERR_403</html>")
        assertEquals("risk_control", accessDenied.status)
        assertEquals("security_rejected", accessDenied.reason)
        assertFalse(accessDenied.message.contains("SECRET_ERR_403"))
        assertFalse(accessDenied.message.contains("Cookie"))
    }

    @Test
    fun generateQqQrValidatesHttpStatusAndImageContentRejectingHtmlAndNetworkFaults() {
        val validPng = byteArrayOf(
            0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A
        ) + ByteArray(64) { 0x11 }

        // 1. Valid PNG + valid qrsig succeeds
        val okProxy = PlatformAuthProxy(qqHttpExecutor = {
            PlatformAuthProxy.QqHttpResponse(
                statusCode = 200,
                contentType = "image/png",
                bodyBytes = validPng,
                setCookies = listOf("qrsig=synth_qrsig_token_123; Path=/; HttpOnly")
            )
        })
        val (okHttp, okJson) = parseBody(okProxy.handle("/bind/qq/qr/generate", emptyMap()))
        assertEquals(200, okHttp)
        assertEquals(200, okJson.get("code").asInt)
        assertEquals("synth_qrsig_token_123", okJson.getAsJsonObject("data").get("qrsig").asString)
        assertTrue(okJson.getAsJsonObject("data").get("qrImg").asString.startsWith("data:image/png;base64,"))

        // 2. HTML error page disguised as QR with qrsig MUST be rejected (never base64-wrapped as PNG)
        val htmlProxy = PlatformAuthProxy(qqHttpExecutor = {
            PlatformAuthProxy.QqHttpResponse(
                statusCode = 200,
                contentType = "text/html; charset=utf-8",
                bodyBytes = "<html><body>Access Denied SECRET_HTML</body></html>".toByteArray(Charsets.UTF_8),
                setCookies = listOf("qrsig=synth_qrsig_html; Path=/")
            )
        })
        val (_, htmlJson) = parseBody(htmlProxy.handle("/bind/qq/qr/generate", emptyMap()))
        assertEquals(502, htmlJson.get("code").asInt)
        assertEquals("invalid_qr_image", htmlJson.get("reason").asString)
        assertFalse(htmlJson.toString().contains("SECRET_HTML"))
        assertFalse(htmlJson.toString().contains("Cookie"))

        // 3. HTTP 429 & 503 & IOException return clean retryable error without Cookie prompt
        val r429Proxy = PlatformAuthProxy(qqHttpExecutor = {
            PlatformAuthProxy.QqHttpResponse(statusCode = 429, contentType = "text/plain", bodyBytes = "rate".toByteArray())
        })
        val (_, r429Json) = parseBody(r429Proxy.handle("/bind/qq/qr/generate", emptyMap()))
        assertEquals("rate_limited", r429Json.get("reason").asString)
        assertTrue(r429Json.get("retryable").asBoolean)
        assertFalse(r429Json.toString().contains("Cookie"))

        val ioProxy = PlatformAuthProxy(qqHttpExecutor = { throw java.io.IOException("SYNTH_NET_DOWN") })
        val (_, ioJson) = parseBody(ioProxy.handle("/bind/qq/qr/generate", emptyMap()))
        assertEquals("network_error", ioJson.get("reason").asString)
        assertTrue(ioJson.get("retryable").asBoolean)
        assertFalse(ioJson.toString().contains("SYNTH_NET_DOWN"))
        assertFalse(ioJson.toString().contains("Cookie"))
    }

    @Test
    fun handleQqProfileAndPollQqQrShareStrictAuthVerificationAndPreventFakeSuccess() {
        val synthCookie = "uin=o987654321; qm_keyst=SYNTH_KEY_SECRET_XYZ"

        // --- Part A: /bind/qq/profile strict checks ---
        // 1. Network failure -> 503 retryable, NOT fake 200, NOT 401, no secret leak
        val netFailProxy = PlatformAuthProxy(qqHttpExecutor = { throw java.io.IOException("RAW_SOCKET_ERR") })
        val (netStatus, netJson) = parseBody(netFailProxy.handle("/bind/qq/profile", mapOf("cookie" to synthCookie)))
        assertEquals(503, netStatus)
        assertEquals("network_error", netJson.get("reason").asString)
        assertTrue(netJson.get("retryable").asBoolean)
        assertFalse(netJson.get("verified").asBoolean)
        assertFalse(netJson.toString().contains("RAW_SOCKET_ERR"))
        assertFalse(netJson.toString().contains("SYNTH_KEY_SECRET_XYZ"))

        // 2. Malformed/HTML body -> 502 retryable invalid_response, NOT fake 200
        val badJsonProxy = PlatformAuthProxy(qqHttpExecutor = {
            PlatformAuthProxy.QqHttpResponse(200, "text/html", "<html>not json</html>".toByteArray(Charsets.UTF_8))
        })
        val (badStatus, badJson) = parseBody(badJsonProxy.handle("/bind/qq/profile", mapOf("cookie" to synthCookie)))
        assertEquals(502, badStatus)
        assertEquals("invalid_response", badJson.get("reason").asString)
        assertTrue(badJson.get("retryable").asBoolean)
        assertFalse(badJson.get("verified").asBoolean)

        // 3. Unknown non-zero code -> 502 retryable unknown_verify_code, NOT fake 200 and NOT 401
        val unkCodeProxy = PlatformAuthProxy(qqHttpExecutor = {
            PlatformAuthProxy.QqHttpResponse(200, "application/json", """{"code":7777,"data":{}}""".toByteArray())
        })
        val (unkStatus, unkJson) = parseBody(unkCodeProxy.handle("/bind/qq/profile", mapOf("cookie" to synthCookie)))
        assertEquals(502, unkStatus)
        assertEquals("unknown_verify_code", unkJson.get("reason").asString)
        assertTrue(unkJson.get("retryable").asBoolean)
        assertFalse(unkJson.get("verified").asBoolean)

        // 4. code=0 missing required disslist structure (even if public nickname endpoint would work) -> NOT fake 200
        val missingStructProxy = PlatformAuthProxy(qqHttpExecutor = { req ->
            if (req.url.toString().contains("fcg_user_created_diss")) {
                PlatformAuthProxy.QqHttpResponse(200, "application/json", """{"code":0,"data":{}}""".toByteArray())
            } else {
                PlatformAuthProxy.QqHttpResponse(200, "application/json", """{"data":{"creator":{"nick":"PublicNick"}}}""".toByteArray())
            }
        })
        val (msStatus, msJson) = parseBody(missingStructProxy.handle("/bind/qq/profile", mapOf("cookie" to synthCookie)))
        assertEquals(502, msStatus)
        assertEquals("invalid_response", msJson.get("reason").asString)
        assertFalse(msJson.get("verified").asBoolean)

        // 5. Identity mismatch (data.uin != cookie uid) -> NOT fake 200
        val mismatchProxy = PlatformAuthProxy(qqHttpExecutor = {
            PlatformAuthProxy.QqHttpResponse(
                200,
                "application/json",
                """{"code":0,"subcode":0,"data":{"uin":"111222333","disslist":[]}}""".toByteArray()
            )
        })
        val (mmStatus, mmJson) = parseBody(mismatchProxy.handle("/bind/qq/profile", mapOf("cookie" to synthCookie)))
        assertEquals(502, mmStatus)
        assertEquals("identity_mismatch", mmJson.get("reason").asString)
        assertFalse(mmJson.get("verified").asBoolean)

        // 6. Explicit auth expired (code=1000 / code=400001 / guest uin=0 / HTTP 401) -> 401 authExpired=true
        for (expiredResp in listOf(
            PlatformAuthProxy.QqHttpResponse(200, "application/json", """{"code":1000}""".toByteArray()),
            PlatformAuthProxy.QqHttpResponse(200, "application/json", """{"code":400001}""".toByteArray()),
            PlatformAuthProxy.QqHttpResponse(200, "application/json", """{"code":0,"data":{"uin":"0","disslist":[]}}""".toByteArray()),
            PlatformAuthProxy.QqHttpResponse(401, "application/json", """{"code":401}""".toByteArray())
        )) {
            val expProxy = PlatformAuthProxy(qqHttpExecutor = { expiredResp })
            val (es, ej) = parseBody(expProxy.handle("/bind/qq/profile", mapOf("cookie" to synthCookie)))
            assertEquals(401, es)
            assertEquals("auth_expired", ej.get("reason").asString)
            assertTrue(ej.get("authExpired").asBoolean)
            assertFalse(ej.get("verified").asBoolean)
        }

        // 7. Valid verified response -> 200 verified=true with compatible profile & cookie fields
        val verifiedProxy = PlatformAuthProxy(qqHttpExecutor = { req ->
            if (req.url.toString().contains("fcg_user_created_diss")) {
                PlatformAuthProxy.QqHttpResponse(
                    200,
                    "application/json",
                    """{"code":0,"subcode":0,"data":{"uin":"987654321","disslist":[]}}""".toByteArray()
                )
            } else {
                PlatformAuthProxy.QqHttpResponse(
                    200,
                    "application/json",
                    """{"data":{"creator":{"nick":"SynthUser","headpic":"https://q1.qlogo.cn/g?b=qq&nk=987654321&s=140"}}}""".toByteArray()
                )
            }
        })
        val (okStatus, okJson) = parseBody(verifiedProxy.handle("/bind/qq/profile", mapOf("cookie" to synthCookie)))
        assertEquals(200, okStatus)
        assertEquals(200, okJson.get("code").asInt)
        assertTrue(okJson.get("verified").asBoolean)
        assertEquals("verified", okJson.get("reason").asString)
        assertEquals("987654321", okJson.getAsJsonObject("profile").get("uid").asString)
        assertEquals("SynthUser", okJson.getAsJsonObject("profile").get("nickname").asString)

        // --- Part B: /bind/qq/qr/poll uses the SAME strict auth verification ---
        // 8. QR confirmed + check_sig cookies + valid verify -> status=confirmed, verified=true
        val pollOkProxy = PlatformAuthProxy(qqHttpExecutor = { req ->
            val u = req.url.toString()
            when {
                u.contains("/ptqrlogin") -> PlatformAuthProxy.QqHttpResponse(
                    200,
                    "application/javascript",
                    "ptuiCB('0','0','https://ssl.ptlogin2.qq.com/check_sig?ok=1','0','登录成功','SynthQrNick');".toByteArray(Charsets.UTF_8)
                )
                u.contains("/check_sig") -> PlatformAuthProxy.QqHttpResponse(
                    200,
                    "text/html",
                    ByteArray(0),
                    setCookies = listOf("uin=o987654321; Path=/", "qm_keyst=SYNTH_QR_KEY_OK; Path=/")
                )
                u.contains("fcg_user_created_diss") -> PlatformAuthProxy.QqHttpResponse(
                    200,
                    "application/json",
                    """{"code":0,"subcode":0,"data":{"uin":"987654321","disslist":[]}}""".toByteArray()
                )
                else -> PlatformAuthProxy.QqHttpResponse(200, "application/json", "{}".toByteArray())
            }
        })
        val (pOkHttp, pOkJson) = parseBody(pollOkProxy.handle("/bind/qq/qr/poll", mapOf("qrsig" to "valid_sig_1")))
        assertEquals(200, pOkHttp)
        assertEquals("confirmed", pOkJson.get("status").asString)
        assertEquals("verified", pOkJson.get("reason").asString)
        assertTrue(pOkJson.get("verified").asBoolean)
        assertEquals("987654321", pOkJson.getAsJsonObject("profile").get("uid").asString)
        assertTrue(pOkJson.get("cookie").asString.contains("qm_keyst=SYNTH_QR_KEY_OK"))

        // 9. QR confirmed + check_sig returns cookies, BUT verify returns code=1000 -> NOT confirmed, NO cookie leaked
        val pollExpProxy = PlatformAuthProxy(qqHttpExecutor = { req ->
            val u = req.url.toString()
            when {
                u.contains("/ptqrlogin") -> PlatformAuthProxy.QqHttpResponse(
                    200,
                    "application/javascript",
                    "ptuiCB('0','0','https://ssl.ptlogin2.qq.com/check_sig?ok=1','0','登录成功','SynthQrNick')".toByteArray(Charsets.UTF_8)
                )
                u.contains("/check_sig") -> PlatformAuthProxy.QqHttpResponse(
                    200,
                    "text/html",
                    ByteArray(0),
                    setCookies = listOf("uin=o987654321; Path=/", "qm_keyst=SYNTH_QR_KEY_EXPIRED; Path=/")
                )
                else -> PlatformAuthProxy.QqHttpResponse(200, "application/json", """{"code":1000}""".toByteArray())
            }
        })
        val (_, pExpJson) = parseBody(pollExpProxy.handle("/bind/qq/qr/poll", mapOf("qrsig" to "valid_sig_2")))
        assertEquals("error", pExpJson.get("status").asString)
        assertEquals("auth_expired", pExpJson.get("reason").asString)
        assertTrue(pExpJson.get("authExpired").asBoolean)
        assertFalse(pExpJson.get("verified").asBoolean)
        assertFalse(pExpJson.has("cookie"))
        assertFalse(pExpJson.toString().contains("SYNTH_QR_KEY_EXPIRED"))

        // 10. QR confirmed + missing auth cookies -> error/missing_auth_cookies (NOT risk_control, no Cookie prompt)
        val pollNoCookieProxy = PlatformAuthProxy(qqHttpExecutor = { req ->
            if (req.url.toString().contains("/ptqrlogin")) {
                PlatformAuthProxy.QqHttpResponse(
                    200,
                    "application/javascript",
                    "ptuiCB('0','0','https://ssl.ptlogin2.qq.com/check_sig?ok=1','0','登录成功','SynthQrNick')".toByteArray(Charsets.UTF_8)
                )
            } else {
                PlatformAuthProxy.QqHttpResponse(200, "text/html", ByteArray(0), setCookies = emptyList())
            }
        })
        val (_, pNcJson) = parseBody(pollNoCookieProxy.handle("/bind/qq/qr/poll", mapOf("qrsig" to "valid_sig_3")))
        assertEquals("error", pNcJson.get("status").asString)
        assertEquals("missing_auth_cookies", pNcJson.get("reason").asString)
        assertFalse(pNcJson.get("verified").asBoolean)
        assertFalse(pNcJson.toString().contains("Cookie"))

        // 11. Poll receives network error -> status=error, reason=network_error, retryable=true (NOT risk_control)
        val pollNetProxy = PlatformAuthProxy(qqHttpExecutor = { throw java.io.IOException("SYNTH_POLL_TIMEOUT") })
        val (_, pNetJson) = parseBody(pollNetProxy.handle("/bind/qq/qr/poll", mapOf("qrsig" to "valid_sig_4")))
        assertEquals("error", pNetJson.get("status").asString)
        assertEquals("network_error", pNetJson.get("reason").asString)
        assertTrue(pNetJson.get("retryable").asBoolean)
        assertFalse(pNetJson.toString().contains("SYNTH_POLL_TIMEOUT"))
        assertFalse(pNetJson.toString().contains("Cookie"))
    }

    @Test
    fun verifyQqAuthSessionRequiresPositiveSessionIdentityAndRejectsPublicEchoesInvalidTypesAndConflicts() {
        val synthCookie = "uin=o987654321; qm_keyst=SYNTH_R136B_KEY"

        // 1. Only disslist (missing data.uin) -> unverified_identity (502 retryable, NOT verified, NOT 401)
        val dissOnlyProxy = PlatformAuthProxy(qqHttpExecutor = {
            PlatformAuthProxy.QqHttpResponse(
                200,
                "application/json",
                """{"code":0,"subcode":0,"data":{"disslist":[]}}""".toByteArray()
            )
        })
        val (dStatus, dJson) = parseBody(dissOnlyProxy.handle("/bind/qq/profile", mapOf("cookie" to synthCookie)))
        assertEquals(502, dStatus)
        assertEquals("unverified_identity", dJson.get("reason").asString)
        assertTrue(dJson.get("retryable").asBoolean)
        assertFalse(dJson.get("verified").asBoolean)

        // 2. Only hostuin / creator.uin / nickname (public query echo) -> unverified_identity (NEVER fake success!)
        for (publicBody in listOf(
            """{"code":0,"subcode":0,"data":{"hostuin":"987654321","disslist":[]}}""",
            """{"code":0,"subcode":0,"data":{"creator":{"uin":"987654321","nick":"PublicNick"},"disslist":[]}}"""
        )) {
            val pubProxy = PlatformAuthProxy(qqHttpExecutor = {
                PlatformAuthProxy.QqHttpResponse(200, "application/json", publicBody.toByteArray())
            })
            val (ps, pj) = parseBody(pubProxy.handle("/bind/qq/profile", mapOf("cookie" to synthCookie)))
            assertEquals(502, ps)
            assertEquals("unverified_identity", pj.get("reason").asString)
            assertTrue(pj.get("retryable").asBoolean)
            assertFalse(pj.get("verified").asBoolean)
        }

        // 3. Invalid data.uin (non-numeric, empty, object, boolean) -> invalid_response (502 retryable, NOT 401)
        for (badUinBody in listOf(
            """{"code":0,"data":{"uin":"not_a_uin","disslist":[]}}""",
            """{"code":0,"data":{"uin":"","disslist":[]}}""",
            """{"code":0,"data":{"uin":"123","disslist":[]}}""",
            """{"code":0,"data":{"uin":{},"disslist":[]}}""",
            """{"code":0,"data":{"uin":true,"disslist":[]}}"""
        )) {
            val badProxy = PlatformAuthProxy(qqHttpExecutor = {
                PlatformAuthProxy.QqHttpResponse(200, "application/json", badUinBody.toByteArray())
            })
            val (bs, bj) = parseBody(badProxy.handle("/bind/qq/profile", mapOf("cookie" to synthCookie)))
            assertEquals(502, bs)
            assertEquals("invalid_response", bj.get("reason").asString)
            assertTrue(bj.get("retryable").asBoolean)
            assertFalse(bj.get("verified").asBoolean)
        }

        // 4. Account conflict: data.uin != cookie uid OR data.uin matches but hostuin conflicts -> identity_mismatch (502)
        for (conflictBody in listOf(
            """{"code":0,"data":{"uin":"555666777","disslist":[]}}""",
            """{"code":0,"data":{"uin":"987654321","hostuin":"555666777","disslist":[]}}""",
            """{"code":0,"data":{"uin":"987654321","creator":{"uin":"555666777"},"disslist":[]}}"""
        )) {
            val conflictProxy = PlatformAuthProxy(qqHttpExecutor = {
                PlatformAuthProxy.QqHttpResponse(200, "application/json", conflictBody.toByteArray())
            })
            val (cs, cj) = parseBody(conflictProxy.handle("/bind/qq/profile", mapOf("cookie" to synthCookie)))
            assertEquals(502, cs)
            assertEquals("identity_mismatch", cj.get("reason").asString)
            assertTrue(cj.get("retryable").asBoolean)
            assertFalse(cj.get("verified").asBoolean)
        }

        // 5. Wrong JSON types (string "0" code, float code, non-int subcode, array data, object disslist) -> invalid_response
        for (wrongTypeBody in listOf(
            """{"code":"0","data":{"uin":"987654321","disslist":[]}}""",
            """{"code":0.5,"data":{"uin":"987654321","disslist":[]}}""",
            """{"code":true,"data":{"uin":"987654321","disslist":[]}}""",
            """{"code":0,"subcode":"0","data":{"uin":"987654321","disslist":[]}}""",
            """{"code":0,"data":[{"uin":"987654321"}]}""",
            """{"code":0,"data":{"uin":"987654321","disslist":{}}}"""
        )) {
            val wtProxy = PlatformAuthProxy(qqHttpExecutor = {
                PlatformAuthProxy.QqHttpResponse(200, "application/json", wrongTypeBody.toByteArray())
            })
            val (ws, wj) = parseBody(wtProxy.handle("/bind/qq/profile", mapOf("cookie" to synthCookie)))
            assertEquals(502, ws)
            assertEquals("invalid_response", wj.get("reason").asString)
            assertTrue(wj.get("retryable").asBoolean)
            assertFalse(wj.get("verified").asBoolean)
        }

        // 6. Explicit success: valid integer code=0 + numeric/string data.uin matching cookie uid + empty disslist -> 200 verified=true
        for (validBody in listOf(
            """{"code":0,"subcode":0,"data":{"uin":987654321,"disslist":[]}}""",
            """{"code":0,"subcode":0,"data":{"uin":"o0987654321","hostuin":"987654321","disslist":[]}}"""
        )) {
            val okProxy = PlatformAuthProxy(qqHttpExecutor = { req ->
                if (req.url.toString().contains("fcg_user_created_diss")) {
                    PlatformAuthProxy.QqHttpResponse(200, "application/json", validBody.toByteArray())
                } else {
                    PlatformAuthProxy.QqHttpResponse(200, "application/json", """{"data":{"creator":{"nick":"VerifiedUser"}}}""".toByteArray())
                }
            })
            val (os, oj) = parseBody(okProxy.handle("/bind/qq/profile", mapOf("cookie" to synthCookie)))
            assertEquals(200, os)
            assertTrue(oj.get("verified").asBoolean)
            assertEquals("verified", oj.get("reason").asString)
            assertEquals("987654321", oj.getAsJsonObject("profile").get("uid").asString)
        }
    }

    @Test
    fun qrPollDistinguishesPollCallbackAndVerifyStagesPreservesUpstreamStatusAndNeverLeaksSecrets() {
        val secretTicket = "SYNTH_SIG_TICKET_SECRET_999"
        val secretCookieKey = "SYNTH_QR_KEY_R139A_ALPHA"
        val secretUid = "987654321"
        val callbackUrl = "https://ssl.ptlogin2.qq.com/check_sig?ptsigx=$secretTicket&u1=https://y.qq.com"

        // 1. Poll stage HTTP 403 -> stage=poll, upstreamStatus=403 (NOT 502), reason=http_error, no leaks
        val poll403Proxy = PlatformAuthProxy(qqHttpExecutor = {
            PlatformAuthProxy.QqHttpResponse(
                403,
                "text/plain",
                "RAW_POLL_BODY_$secretTicket".toByteArray(Charsets.UTF_8)
            )
        })
        val (pHttp, pJson) = parseBody(poll403Proxy.handle("/bind/qq/qr/poll", mapOf("qrsig" to "sig_poll_403")))
        assertEquals(200, pHttp)
        assertEquals("error", pJson.get("status").asString)
        assertEquals("poll", pJson.get("stage").asString)
        assertEquals("http_error", pJson.get("reason").asString)
        assertEquals(403, pJson.get("upstreamStatus").asInt)
        assertFalse("stage=poll HTTP 403 must return retryable=false", pJson.get("retryable").asBoolean)
        assertFalse(pJson.get("verified").asBoolean)
        assertFalse(pJson.toString().contains(secretTicket))

        // 2. Callback stage HTTP 403 -> stage=callback, upstreamStatus=403, reason=http_error (NOT missing_auth_cookies, NOT confirmed)
        val cb403Proxy = PlatformAuthProxy(qqHttpExecutor = { req ->
            if (req.url.toString().contains("/ptqrlogin")) {
                PlatformAuthProxy.QqHttpResponse(
                    200,
                    "application/javascript",
                    "ptuiCB('0','0','$callbackUrl','0','登录成功','Nick')".toByteArray(Charsets.UTF_8)
                )
            } else {
                PlatformAuthProxy.QqHttpResponse(
                    403,
                    "text/html",
                    "<html>CB_BODY_$secretTicket</html>".toByteArray(Charsets.UTF_8),
                    setCookies = listOf("uin=o$secretUid; Path=/", "qm_keyst=$secretCookieKey; Path=/")
                )
            }
        })
        val (cbHttp, cbJson) = parseBody(cb403Proxy.handle("/bind/qq/qr/poll", mapOf("qrsig" to "sig_cb_403")))
        assertEquals(200, cbHttp)
        assertEquals("error", cbJson.get("status").asString)
        assertEquals("callback", cbJson.get("stage").asString)
        assertEquals("http_error", cbJson.get("reason").asString)
        assertEquals(403, cbJson.get("upstreamStatus").asInt)
        assertFalse(cbJson.get("verified").asBoolean)
        assertFalse(cbJson.has("cookie"))
        assertFalse(cbJson.toString().contains(secretTicket))
        assertFalse(cbJson.toString().contains(secretCookieKey))
        assertFalse(cbJson.toString().contains(secretUid))
        assertFalse(cbJson.toString().contains("check_sig"))

        // 3. Verify stage HTTP 403 -> stage=verify, upstreamStatus=403 (original code, NOT 502), reason=http_error, NO retry
        var verify403Calls = 0
        var pollCallsFor403 = 0
        var callbackCallsFor403 = 0
        val verify403Proxy = PlatformAuthProxy(
            qqHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("/ptqrlogin") -> {
                        pollCallsFor403++
                        PlatformAuthProxy.QqHttpResponse(
                            200,
                            "application/javascript",
                            "ptuiCB('0','0','$callbackUrl','0','登录成功','Nick')".toByteArray(Charsets.UTF_8)
                        )
                    }
                    u.contains("/check_sig") -> {
                        callbackCallsFor403++
                        PlatformAuthProxy.QqHttpResponse(
                            200,
                            "text/html",
                            ByteArray(0),
                            setCookies = listOf("uin=o$secretUid; Path=/", "qm_keyst=$secretCookieKey; Path=/")
                        )
                    }
                    u.contains("fcg_user_created_diss") -> {
                        verify403Calls++
                        PlatformAuthProxy.QqHttpResponse(
                            403,
                            "text/plain",
                            "VERIFY_BODY_$secretCookieKey".toByteArray(Charsets.UTF_8)
                        )
                    }
                    else -> PlatformAuthProxy.QqHttpResponse(200, "application/json", "{}".toByteArray())
                }
            },
            sleepMs = {}
        )
        val (vHttp, vJson) = parseBody(verify403Proxy.handle("/bind/qq/qr/poll", mapOf("qrsig" to "sig_verify_403")))
        assertEquals(200, vHttp)
        assertEquals("error", vJson.get("status").asString)
        assertEquals("verify", vJson.get("stage").asString)
        assertEquals("http_error", vJson.get("reason").asString)
        assertEquals(403, vJson.get("upstreamStatus").asInt)
        assertFalse(vJson.get("verified").asBoolean)
        assertEquals(1, pollCallsFor403)
        assertEquals(1, callbackCallsFor403)
        assertEquals("HTTP 403 on verify must NOT retry", 1, verify403Calls)
        assertFalse(vJson.has("cookie"))
        assertFalse(vJson.toString().contains(secretTicket))
        assertFalse(vJson.toString().contains(secretCookieKey))
        assertFalse(vJson.toString().contains(secretUid))
        assertFalse(vJson.toString().contains("check_sig"))
    }

    @Test
    fun qrPollVerifyRetriesOnceOnTransientFaultWithoutReconsumingPollOrCallbackAndSkipsRetryOnRejectOrBudgetExhausted() {
        val secretUid = "987654321"
        val secretKey = "SYNTH_R139A_RETRY_KEY"
        val callbackUrl = "https://ssl.ptlogin2.qq.com/check_sig?ptsigx=SYNTH_TICKET_RETRY"

        // 1. Transient verify failures (IOException, HTTP 408, HTTP 503) retry ONCE in memory and succeed; poll & check_sig called ONCE
        val transientFailures: List<Pair<String, () -> PlatformAuthProxy.QqHttpResponse>> = listOf(
            "io_error" to { throw java.io.IOException("transient reset") },
            "http_408" to { PlatformAuthProxy.QqHttpResponse(408, "text/plain", ByteArray(0)) },
            "http_503" to { PlatformAuthProxy.QqHttpResponse(503, "text/plain", ByteArray(0)) }
        )
        for ((label, firstFailure) in transientFailures) {
            var pollCalls = 0
            var callbackCalls = 0
            var verifyCalls = 0
            val sleeps = mutableListOf<Long>()
            val proxy = PlatformAuthProxy(
                clockMs = { 1_000_000L },
                qqHttpExecutor = { req ->
                    val u = req.url.toString()
                    when {
                        u.contains("/ptqrlogin") -> {
                            pollCalls++
                            PlatformAuthProxy.QqHttpResponse(
                                200,
                                "application/javascript",
                                "ptuiCB('0','0','$callbackUrl','0','登录成功','RetryUser')".toByteArray(Charsets.UTF_8)
                            )
                        }
                        u.contains("/check_sig") -> {
                            callbackCalls++
                            PlatformAuthProxy.QqHttpResponse(
                                200,
                                "text/html",
                                ByteArray(0),
                                setCookies = listOf("uin=o$secretUid; Path=/", "qm_keyst=$secretKey; Path=/")
                            )
                        }
                        u.contains("fcg_user_created_diss") -> {
                            verifyCalls++
                            if (verifyCalls == 1) {
                                firstFailure()
                            } else {
                                PlatformAuthProxy.QqHttpResponse(
                                    200,
                                    "application/json",
                                    """{"code":0,"subcode":0,"data":{"uin":"$secretUid","disslist":[]}}""".toByteArray()
                                )
                            }
                        }
                        else -> PlatformAuthProxy.QqHttpResponse(
                            200,
                            "application/json",
                            """{"data":{"creator":{"nick":"RetryUser"}}}""".toByteArray()
                        )
                    }
                },
                sleepMs = { sleeps += it }
            )
            val (httpStatus, json) = parseBody(proxy.handle("/bind/qq/qr/poll", mapOf("qrsig" to "sig_$label")))
            assertEquals("$label: local status 200", 200, httpStatus)
            assertEquals("$label: should confirm after 1 verify retry", "confirmed", json.get("status").asString)
            assertTrue("$label: verified=true", json.get("verified").asBoolean)
            assertEquals("$label: poll must be called once", 1, pollCalls)
            assertEquals("$label: check_sig must NOT be re-consumed", 1, callbackCalls)
            assertEquals("$label: verify should run twice", 2, verifyCalls)
            assertEquals("$label: single short backoff", listOf(PlatformAuthProxy.QQ_VERIFY_RETRY_BACKOFF_MS), sleeps)
        }

        // 2. Persistent 503 caps at 2 attempts total (max 1 retry) and reports stage=verify + upstreamStatus=503
        var persistentVerifyCalls = 0
        val persistent503Proxy = PlatformAuthProxy(
            clockMs = { 2_000_000L },
            qqHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("/ptqrlogin") -> PlatformAuthProxy.QqHttpResponse(
                        200,
                        "application/javascript",
                        "ptuiCB('0','0','$callbackUrl','0','登录成功','Nick')".toByteArray(Charsets.UTF_8)
                    )
                    u.contains("/check_sig") -> PlatformAuthProxy.QqHttpResponse(
                        200,
                        "text/html",
                        ByteArray(0),
                        setCookies = listOf("uin=o$secretUid; Path=/", "qm_keyst=$secretKey; Path=/")
                    )
                    else -> {
                        persistentVerifyCalls++
                        PlatformAuthProxy.QqHttpResponse(503, "text/plain", ByteArray(0))
                    }
                }
            },
            sleepMs = {}
        )
        val (_, p503Json) = parseBody(persistent503Proxy.handle("/bind/qq/qr/poll", mapOf("qrsig" to "sig_503_cap")))
        assertEquals("error", p503Json.get("status").asString)
        assertEquals("verify", p503Json.get("stage").asString)
        assertEquals("service_unavailable", p503Json.get("reason").asString)
        assertEquals(503, p503Json.get("upstreamStatus").asInt)
        assertEquals("persistent 503 must cap at 2 verify attempts", 2, persistentVerifyCalls)

        // 3. Non-retryable verify outcomes (401, 403, 404, 429, unverified_identity, identity_mismatch, SecurityException) NEVER retry
        val noRetryCases: List<Pair<String, () -> PlatformAuthProxy.QqHttpResponse>> = listOf(
            "401" to { PlatformAuthProxy.QqHttpResponse(401, "text/plain", ByteArray(0)) },
            "403" to { PlatformAuthProxy.QqHttpResponse(403, "text/plain", ByteArray(0)) },
            "404" to { PlatformAuthProxy.QqHttpResponse(404, "text/plain", ByteArray(0)) },
            "429" to { PlatformAuthProxy.QqHttpResponse(429, "text/plain", ByteArray(0)) },
            "unverified_identity" to {
                PlatformAuthProxy.QqHttpResponse(
                    200,
                    "application/json",
                    """{"code":0,"subcode":0,"data":{"disslist":[]}}""".toByteArray()
                )
            },
            "identity_mismatch" to {
                PlatformAuthProxy.QqHttpResponse(
                    200,
                    "application/json",
                    """{"code":0,"subcode":0,"data":{"uin":"111222333","disslist":[]}}""".toByteArray()
                )
            }
        )
        for ((label, respFn) in noRetryCases) {
            var calls = 0
            val proxy = PlatformAuthProxy(
                clockMs = { 3_000_000L },
                qqHttpExecutor = { req ->
                    val u = req.url.toString()
                    when {
                        u.contains("/ptqrlogin") -> PlatformAuthProxy.QqHttpResponse(
                            200,
                            "application/javascript",
                            "ptuiCB('0','0','$callbackUrl','0','登录成功','Nick')".toByteArray(Charsets.UTF_8)
                        )
                        u.contains("/check_sig") -> PlatformAuthProxy.QqHttpResponse(
                            200,
                            "text/html",
                            ByteArray(0),
                            setCookies = listOf("uin=o$secretUid; Path=/", "qm_keyst=$secretKey; Path=/")
                        )
                        else -> {
                            calls++
                            respFn()
                        }
                    }
                },
                sleepMs = { throw AssertionError("$label must NOT sleep/retry") }
            )
            val (_, json) = parseBody(proxy.handle("/bind/qq/qr/poll", mapOf("qrsig" to "sig_nr_$label")))
            assertEquals("$label: must stay error", "error", json.get("status").asString)
            assertEquals("$label: stage=verify", "verify", json.get("stage").asString)
            assertEquals("$label: must NOT retry", 1, calls)
            assertFalse("$label: no secret key leaked", json.toString().contains(secretKey))
        }

        // 4. Budget exhausted -> skips retry even on 503 so frontend timeout is not breached
        var nowMs = 5_000_000L
        var budgetVerifyCalls = 0
        val budgetProxy = PlatformAuthProxy(
            clockMs = { nowMs },
            qqHttpExecutor = { req ->
                val u = req.url.toString()
                when {
                    u.contains("/ptqrlogin") -> PlatformAuthProxy.QqHttpResponse(
                        200,
                        "application/javascript",
                        "ptuiCB('0','0','$callbackUrl','0','登录成功','Nick')".toByteArray(Charsets.UTF_8)
                    )
                    u.contains("/check_sig") -> PlatformAuthProxy.QqHttpResponse(
                        200,
                        "text/html",
                        ByteArray(0),
                        setCookies = listOf("uin=o$secretUid; Path=/", "qm_keyst=$secretKey; Path=/")
                    )
                    else -> {
                        budgetVerifyCalls++
                        nowMs += PlatformAuthProxy.MAX_QQ_POLL_VERIFY_BUDGET_MS - 1_000L
                        PlatformAuthProxy.QqHttpResponse(503, "text/plain", ByteArray(0))
                    }
                }
            },
            sleepMs = { throw AssertionError("budget exhausted must NOT retry") }
        )
        val (_, bJson) = parseBody(budgetProxy.handle("/bind/qq/qr/poll", mapOf("qrsig" to "sig_budget")))
        assertEquals("error", bJson.get("status").asString)
        assertEquals("verify", bJson.get("stage").asString)
        assertEquals(503, bJson.get("upstreamStatus").asInt)
        assertEquals(1, budgetVerifyCalls)
    }

    @Test
    fun verifyQqAuthSessionUsesParameterlessSelfHomepageWhenRealDissOmitsUinAndRejectsExpiredCookie() {
        val synthCookie = "uin=o987654321; qm_keyst=SYNTH_REAL_VIP_KEY; p_skey=SYNTH_PSKEY"
        val seenUrls = mutableListOf<String>()

        // 1. Real Tencent fcg_user_created_diss returns encrypt_uin + disslist without data.uin,
        //    then parameterless fcg_get_profile_homepage returns code=0 + creator + mydiss -> VERIFIED with real nick
        val okProxy = PlatformAuthProxy(qqHttpExecutor = { req ->
            val u = req.url.toString()
            seenUrls.add(u)
            if (u.contains("fcg_user_created_diss")) {
                PlatformAuthProxy.QqHttpResponse(
                    200,
                    "application/json",
                    """{"code":0,"subcode":0,"message":"ok","data":{"encrypt_uin":"oKnzoe6*","hostname":"RealNick","disslist":[]}}""".toByteArray()
                )
            } else {
                assertTrue("must call fcg_get_profile_homepage", u.contains("fcg_get_profile_homepage.fcg"))
                assertFalse("must NOT pass userid query param on self-profile verify", u.contains("userid="))
                PlatformAuthProxy.QqHttpResponse(
                    200,
                    "application/json",
                    """{"code":0,"subcode":0,"data":{"creator":{"encrypt_uin":"oKnzoe6*","nick":"真实VIP用户","headpic":"https://q1.qlogo.cn/g?b=qq&nk=987654321&s=140"},"mydiss":{"num":3},"mymusic":[]}}""".toByteArray()
                )
            }
        })
        val (okStatus, okJson) = parseBody(okProxy.handle("/bind/qq/profile", mapOf("cookie" to synthCookie)))
        assertEquals(200, okStatus)
        assertTrue(okJson.get("verified").asBoolean)
        assertEquals("987654321", okJson.getAsJsonObject("profile").get("uid").asString)
        assertEquals("真实VIP用户", okJson.getAsJsonObject("profile").get("nickname").asString)
        assertEquals(2, seenUrls.size)

        // 2. Fake/expired cookie: fcg_user_created_diss still returns public code=0,
        //    but parameterless fcg_get_profile_homepage returns code=1000 -> 401 auth_expired (NEVER fake success!)
        val expiredProxy = PlatformAuthProxy(qqHttpExecutor = { req ->
            if (req.url.toString().contains("fcg_user_created_diss")) {
                PlatformAuthProxy.QqHttpResponse(
                    200,
                    "application/json",
                    """{"code":0,"subcode":0,"data":{"encrypt_uin":"oKnzoe6*","disslist":[]}}""".toByteArray()
                )
            } else {
                PlatformAuthProxy.QqHttpResponse(
                    200,
                    "application/json",
                    """{"code":1000,"subcode":1000,"msg":"","data":{}}""".toByteArray()
                )
            }
        })
        val (expStatus, expJson) = parseBody(expiredProxy.handle("/bind/qq/profile", mapOf("cookie" to synthCookie)))
        assertEquals(401, expStatus)
        assertEquals("auth_expired", expJson.get("reason").asString)
        assertTrue(expJson.get("authExpired").asBoolean)
        assertFalse(expJson.get("verified").asBoolean)

        // 3. Conflicting creator.uin on self-profile -> 502 identity_mismatch
        val mismatchProxy = PlatformAuthProxy(qqHttpExecutor = { req ->
            if (req.url.toString().contains("fcg_user_created_diss")) {
                PlatformAuthProxy.QqHttpResponse(
                    200,
                    "application/json",
                    """{"code":0,"subcode":0,"data":{"encrypt_uin":"oKnzoe6*","disslist":[]}}""".toByteArray()
                )
            } else {
                PlatformAuthProxy.QqHttpResponse(
                    200,
                    "application/json",
                    """{"code":0,"subcode":0,"data":{"creator":{"uin":"111222333","nick":"Other"},"mydiss":{"num":1}}}""".toByteArray()
                )
            }
        })
        val (mmStatus, mmJson) = parseBody(mismatchProxy.handle("/bind/qq/profile", mapOf("cookie" to synthCookie)))
        assertEquals(502, mmStatus)
        assertEquals("identity_mismatch", mmJson.get("reason").asString)
        assertFalse(mmJson.get("verified").asBoolean)

        // 4. Placeholder '?' nickname from homepage CGI falls back to clean UTF-8 hostname from diss endpoint
        assertEquals("", PlatformAuthProxy.sanitizeQqNickname("?"))
        assertEquals("", PlatformAuthProxy.sanitizeQqNickname("???"))
        assertEquals("聆风吟", PlatformAuthProxy.sanitizeQqNickname(" 聆风吟 "))

        val garbledNickProxy = PlatformAuthProxy(qqHttpExecutor = { req ->
            val u = req.url.toString()
            if (u.contains("fcg_user_created_diss")) {
                PlatformAuthProxy.QqHttpResponse(
                    200,
                    "application/json",
                    """{"code":0,"subcode":0,"data":{"encrypt_uin":"oKnzoe6*","hostname":"聆风吟","disslist":[]}}""".toByteArray(Charsets.UTF_8)
                )
            } else {
                assertTrue("must request utf8=1 on homepage CGI", u.contains("utf8=1"))
                PlatformAuthProxy.QqHttpResponse(
                    200,
                    "application/json",
                    """{"code":0,"subcode":0,"data":{"creator":{"encrypt_uin":"oKnzoe6*","nick":"?","headpic":"https://q1.qlogo.cn/g?b=qq&nk=987654321&s=140"},"mydiss":{"num":1}}}""".toByteArray(Charsets.UTF_8)
                )
            }
        })
        val (gnStatus, gnJson) = parseBody(garbledNickProxy.handle("/bind/qq/profile", mapOf("cookie" to synthCookie)))
        assertEquals(200, gnStatus)
        assertTrue(gnJson.get("verified").asBoolean)
        assertEquals("聆风吟", gnJson.getAsJsonObject("profile").get("nickname").asString)
    }
}
