package com.xiaopang.naiwamusic.server

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ExternalPlaylistParserTest {

    @Test
    fun `allowlist accepts all 5 platforms and rejects arbitrary or internal hosts`() {
        val allowed = listOf(
            "https://qishui.douyin.com/s/abcdefg/",
            "https://music.douyin.com/qishui/share/playlist?id=123",
            "https://y.qq.com/n/ryqq/playlist/9087654321",
            "https://i.y.qq.com/n2/m/share/details/taoge.html?id=123456",
            "https://t1.kugou.com/song.html?id=abc",
            "https://m.kuwo.cn/newh5app/playlist_detail/55667788",
            "https://music.163.com/playlist?id=12345678",
            "https://163cn.tv/xyz123"
        )
        for (url in allowed) {
            assertNotNull("Expected allowlisted URL to pass: $url", ExternalPlaylistParser.isAllowedUrl(url))
        }

        val blocked = listOf(
            "https://evil.example.com/playlist?id=1",
            "https://evil-kuwo.cn/playlist/1",
            "http://127.0.0.1:8080/admin",
            "http://169.254.169.254/latest/meta-data/",
            "http://192.168.1.1/router",
            "http://localhost:30488/__alger_health",
            "file:///etc/passwd"
        )
        for (url in blocked) {
            assertNull("Expected blocked/SSRF URL to fail: $url", ExternalPlaylistParser.isAllowedUrl(url))
        }
    }

    @Test
    fun `handle rejects disallowed and SSRF URLs with 403 before making network calls`() {
        val parser = ExternalPlaylistParser()
        for (blockedUrl in listOf(
            "http://127.0.0.1/secret",
            "http://169.254.169.254/latest/meta-data/",
            "https://evil.example.com/share"
        )) {
            val (status, body) = parser.handle(mapOf("url" to blockedUrl))
            assertEquals("Expected 403 for $blockedUrl", 403, status)
            assertTrue(body.contains("\"blocked\":true"))
        }
    }

    @Test
    fun `sanitizePlainText strips XSS payloads and decodes safe HTML entities`() {
        val dirty = "<script>alert(1)</script>晴天 &amp; <b>七里香</b> &lt;img src=x onerror=alert(1)&gt;"
        val cleaned = ExternalPlaylistParser.sanitizePlainText(dirty)
        assertFalse(cleaned.contains("<script", ignoreCase = true))
        assertFalse(cleaned.contains("<img", ignoreCase = true))
        assertFalse(cleaned.contains("<b>", ignoreCase = true))
        assertTrue(cleaned.contains("晴天 & 七里香"))
    }

    @Test
    fun `extractTracksFromHtmlJson parses embedded track lists and deduplicates`() {
        val html = """
            <html>
              <body>
                <script>
                  window.__INITIAL_STATE__ = {
                    "dissname": "深夜单曲<b>循环</b>",
                    "songlist": [
                      {"songname": "晴天", "singer": [{"name": "周杰伦"}]},
                      {"songname": "晴天", "singer": [{"name": "周杰伦"}]},
                      {"songname": "江南", "singer": [{"name": "林俊杰"}]}
                    ]
                  };
                </script>
              </body>
            </html>
        """.trimIndent()
        val result = ExternalPlaylistParser.extractTracksFromHtmlJson(html)
        assertEquals("深夜单曲 循环", result.playlistName)
        assertEquals(2, result.tracks.size)
        assertEquals("晴天", result.tracks[0].title)
        assertEquals("周杰伦", result.tracks[0].artist)
        assertEquals("江南", result.tracks[1].title)
        assertEquals("林俊杰", result.tracks[1].artist)
    }

    @Test
    fun `qq playlist parser survives null and string interval fields without truncating remaining tracks`() {
        val shareUrl = "https://i.y.qq.com/n2/m/share/details/taoge.html?tid=9087654321"
        val apiJson = """
            {
              "cdlist": [{
                "dissname": "周末听歌",
                "songlist": [
                  {"name": "晴天", "singer": [{"name": "周杰伦"}], "interval": null},
                  {"name": "稻香", "singer": [{"name": "周杰伦"}], "interval": "223"},
                  {"name": "七里香", "singer": [{"name": "周杰伦"}], "interval": 299}
                ]
              }]
            }
        """.trimIndent()
        val parser = ExternalPlaylistParser(
            customFetcher = { url, _ ->
                if (url.contains("fcg_ucc_getcdinfo_byids_cp.fcg")) {
                    assertTrue(url.contains("disstid=9087654321"))
                    url to apiJson
                } else {
                    shareUrl to "<html><title>QQ音乐</title></html>"
                }
            }
        )
        val (status, body) = parser.handle(mapOf("url" to shareUrl))
        assertEquals(200, status)
        assertTrue(body.contains("\"ok\":true"))
        assertTrue(body.contains("\"title\":\"晴天\""))
        assertTrue(body.contains("\"title\":\"稻香\""))
        assertTrue(body.contains("\"durationMs\":223000"))
        assertTrue(body.contains("\"title\":\"七里香\""))
        assertTrue(body.contains("\"durationMs\":299000"))
    }

    @Test
    fun `qq html fallback extracts firstPageData tracks with durationMs when api returns empty`() {
        val shareUrl = "https://y.qq.com/n/ryqq/playlist/12345678"
        val mobileHtml = """
            <html>
              <body>
                <script>
                  window.firstPageData = {
                    "dissname": "移动端公开歌单",
                    "songlist": [
                      {"songname": "夜曲", "singer": [{"name": "周杰伦"}], "interval": 226},
                      {"songname": "红豆", "singer": [{"name": "王菲"}], "interval": "255"}
                    ]
                  };
                </script>
              </body>
            </html>
        """.trimIndent()
        val parser = ExternalPlaylistParser(
            customFetcher = { url, _ ->
                if (url.contains("fcg_ucc_getcdinfo_byids_cp.fcg")) url to "{}"
                else shareUrl to mobileHtml
            }
        )
        val (status, body) = parser.handle(mapOf("url" to shareUrl))
        assertEquals(200, status)
        assertTrue(body.contains("\"ok\":true"))
        assertTrue(body.contains("\"playlistName\":\"移动端公开歌单\""))
        assertTrue(body.contains("\"title\":\"夜曲\""))
        assertTrue(body.contains("\"durationMs\":226000"))
        assertTrue(body.contains("\"title\":\"红豆\""))
        assertTrue(body.contains("\"durationMs\":255000"))
    }

    @Test
    fun `kuwo and kugou parsers tolerate null or blank duration fields without losing later tracks`() {
        val kuwoUrl = "https://m.kuwo.cn/newh5app/playlist_detail/55667788"
        val kuwoParser = ExternalPlaylistParser(
            customFetcher = { url, _ ->
                if (url.contains("nplserver.kuwo.cn")) {
                    url to """{"title":"酷我合集","musiclist":[
                        {"name":"轨迹","artist":"周杰伦","duration":null},
                        {"name":"一路向北","artist":"周杰伦","duration":"295"}
                    ]}"""
                } else {
                    kuwoUrl to "<html></html>"
                }
            }
        )
        val (kwStatus, kwBody) = kuwoParser.handle(mapOf("url" to kuwoUrl))
        assertEquals(200, kwStatus)
        assertTrue(kwBody.contains("\"title\":\"轨迹\""))
        assertTrue(kwBody.contains("\"title\":\"一路向北\""))
        assertTrue(kwBody.contains("\"durationMs\":295000"))

        val kugouUrl = "https://m.kugou.com/plist/list/887766?specialid=887766"
        val kugouParser = ExternalPlaylistParser(
            customFetcher = { url, _ ->
                if (url.contains("json=true")) {
                    url to """{"info":{"list":{"specialname":"酷狗合集"}},"list":{"list":{"info":[
                        {"filename":"林俊杰 - 江南","duration":null},
                        {"filename":"林俊杰 - 曹操","duration":242}
                    ]}}}"""
                } else {
                    kugouUrl to "<html></html>"
                }
            }
        )
        val (kgStatus, kgBody) = kugouParser.handle(mapOf("url" to kugouUrl))
        assertEquals(200, kgStatus)
        assertTrue(kgBody.contains("\"title\":\"江南\""))
        assertTrue(kgBody.contains("\"title\":\"曹操\""))
        assertTrue(kgBody.contains("\"durationMs\":242000"))
    }
}
