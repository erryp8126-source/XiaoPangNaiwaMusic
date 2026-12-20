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
}
