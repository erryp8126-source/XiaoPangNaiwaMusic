package com.xiaopang.naiwamusic.server

import com.google.gson.JsonParser
import com.xiaopang.naiwamusic.bridge.AndroidJsBridge
import com.xiaopang.naiwamusic.download.NativeDownloadManager
import com.xiaopang.naiwamusic.player.MusicPlaybackService
import java.io.File
import java.nio.file.Files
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
import java.net.InetAddress

class SelfHostedLibraryManagerTest {

    private class FakeConfigStore : SelfHostedLibraryManager.ConfigStore {
        var saved: List<SelfHostedLibraryManager.SelfHostedServerConfig> = emptyList()
        override fun loadServers(): List<SelfHostedLibraryManager.SelfHostedServerConfig> = saved.toList()
        override fun saveServers(servers: List<SelfHostedLibraryManager.SelfHostedServerConfig>) {
            saved = servers.toList()
        }
    }

    private class FakeSecretStore : SelfHostedLibraryManager.SecretStore {
        val secrets = LinkedHashMap<String, String>()
        override fun setSecret(key: String, value: String): Boolean {
            secrets[key] = value
            return true
        }
        override fun getSecret(key: String): String = secrets[key].orEmpty()
        override fun removeSecret(key: String): Boolean {
            secrets.remove(key)
            return true
        }
    }

    private fun fakeResponse(
        req: Request,
        code: Int,
        body: String,
        contentType: String = "application/json; charset=utf-8",
        headers: Map<String, String> = emptyMap()
    ): Response {
        val builder = Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(code)
            .message("OK")
            .body(body.toResponseBody(contentType.toMediaType()))
        headers.forEach { (k, v) -> builder.header(k, v) }
        return builder.build()
    }

    private fun fakeBinaryResponse(
        req: Request,
        code: Int,
        bytes: ByteArray,
        contentType: String,
        headers: Map<String, String> = emptyMap()
    ): Response {
        val builder = Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(code)
            .message("OK")
            .body(bytes.toResponseBody(contentType.toMediaType()))
        headers.forEach { (k, v) -> builder.header(k, v) }
        return builder.build()
    }

    @Test
    fun validateServerUrlSyntaxEnforcesHttpsAndLanBoundaries() {
        // 公网 HTTPS 允许
        assertNotNull(SelfHostedLibraryManager.validateServerUrlSyntax("https://music.example.com:4533", false))
        assertNotNull(SelfHostedLibraryManager.validateServerUrlSyntax("https://music.example.com/navidrome", true))

        // 公网 HTTP 无论 allowLanHttp 均拒绝
        assertNull(SelfHostedLibraryManager.validateServerUrlSyntax("http://music.example.com", false))
        assertNull(SelfHostedLibraryManager.validateServerUrlSyntax("http://8.8.8.8:4533", true))

        // 局域网 RFC1918 HTTP 仅在 allowLanHttp=true 时放行
        assertNull(SelfHostedLibraryManager.validateServerUrlSyntax("http://192.168.1.88:4533", false))
        assertNotNull(SelfHostedLibraryManager.validateServerUrlSyntax("http://192.168.1.88:4533", true))
        assertNotNull(SelfHostedLibraryManager.validateServerUrlSyntax("http://10.0.0.12:5244/dav", true))
        assertNotNull(SelfHostedLibraryManager.validateServerUrlSyntax("http://172.16.8.20:4533", true))
        assertNull(SelfHostedLibraryManager.validateServerUrlSyntax("http://172.32.0.1:4533", true))

        // 永远拦截回环、云元数据、内网域名后缀、userinfo 与非 HTTP 协议
        assertNull(SelfHostedLibraryManager.validateServerUrlSyntax("http://127.0.0.1:4533", true))
        assertNull(SelfHostedLibraryManager.validateServerUrlSyntax("https://127.0.0.1:4533", true))
        assertNull(SelfHostedLibraryManager.validateServerUrlSyntax("http://localhost:4533", true))
        assertNull(SelfHostedLibraryManager.validateServerUrlSyntax("https://nas.local:4533", true))
        assertNull(SelfHostedLibraryManager.validateServerUrlSyntax("https://metadata.internal", true))
        assertNull(SelfHostedLibraryManager.validateServerUrlSyntax("http://169.254.169.254/latest/meta-data", true))
        assertNull(SelfHostedLibraryManager.validateServerUrlSyntax("https://169.254.169.254", true))
        assertNull(SelfHostedLibraryManager.validateServerUrlSyntax("http://0.0.0.0:4533", true))
        assertNull(SelfHostedLibraryManager.validateServerUrlSyntax("https://user:pass@music.example.com", true))
        assertNull(SelfHostedLibraryManager.validateServerUrlSyntax("file:///etc/passwd", true))
    }

    @Test
    fun isAllowedTargetAddressBlocksLoopbackMetadataAndRespectsAllowLanFlag() {
        assertFalse(SelfHostedLibraryManager.isAllowedTargetAddress(InetAddress.getByName("127.0.0.1"), true))
        assertFalse(SelfHostedLibraryManager.isAllowedTargetAddress(InetAddress.getByName("169.254.169.254"), true))
        assertFalse(SelfHostedLibraryManager.isAllowedTargetAddress(InetAddress.getByName("0.0.0.0"), true))
        assertFalse(SelfHostedLibraryManager.isAllowedTargetAddress(InetAddress.getByName("224.0.0.1"), true))
        assertFalse(SelfHostedLibraryManager.isAllowedTargetAddress(InetAddress.getByName("192.168.1.5"), false))
        assertTrue(SelfHostedLibraryManager.isAllowedTargetAddress(InetAddress.getByName("192.168.1.5"), true))
        assertTrue(SelfHostedLibraryManager.isAllowedTargetAddress(InetAddress.getByName("10.20.30.40"), true))
        assertTrue(SelfHostedLibraryManager.isAllowedTargetAddress(InetAddress.getByName("1.1.1.1"), false))
    }

    @Test
    fun webDavPathNormalizationAndRootBoundaryPreventTraversalAndPrefixCollision() {
        assertEquals("/", SelfHostedLibraryManager.normalizeWebDavPath(""))
        assertEquals("/music/jay", SelfHostedLibraryManager.normalizeWebDavPath("/music/jay/"))
        assertEquals("/", SelfHostedLibraryManager.normalizeWebDavPath("/music/../../etc/passwd"))
        assertEquals("/", SelfHostedLibraryManager.normalizeWebDavPath("/music\\secret"))

        assertTrue(SelfHostedLibraryManager.isWithinWebDavRoot("/music", "/music"))
        assertTrue(SelfHostedLibraryManager.isWithinWebDavRoot("/music/flac/song.flac", "/music"))
        assertFalse(SelfHostedLibraryManager.isWithinWebDavRoot("/music2/secret.mp3", "/music"))
        assertFalse(SelfHostedLibraryManager.isWithinWebDavRoot("/other/song.mp3", "/music"))
        assertTrue(SelfHostedLibraryManager.isWithinWebDavRoot("/anything/song.mp3", "/"))

        assertNull(SelfHostedLibraryManager.parentWebDavPath("/music", "/music"))
        assertEquals("/music", SelfHostedLibraryManager.parentWebDavPath("/music/rock", "/music"))
        assertEquals("/music/rock", SelfHostedLibraryManager.parentWebDavPath("/music/rock/live", "/music"))
    }

    @Test
    fun saveListUpdateDeleteNeverLeakSecretAndEnforceMaxServers() {
        val cfgStore = FakeConfigStore()
        val secStore = FakeSecretStore()
        val mgr = SelfHostedLibraryManager(cfgStore, secStore, saltGenerator = { "ab12cd34ef56" })

        val secretPassword = "MyUltraSecretPassword#9911"
        val (status, saveJson) = mgr.saveServer(
            mapOf(
                "type" to "subsonic",
                "name" to "Home NAS",
                "baseUrl" to "http://192.168.1.20:4533/",
                "username" to "alice",
                "password" to secretPassword,
                "allowLanHttp" to "true"
            )
        )
        assertEquals(200, status)
        assertFalse("save response must not echo secret", saveJson.contains(secretPassword))
        val savedObj = JsonParser.parseString(saveJson).asJsonObject.getAsJsonObject("server")
        val serverId = savedObj.get("id").asString
        assertTrue(savedObj.get("hasSecret").asBoolean)
        assertEquals("http://192.168.1.20:4533", savedObj.get("baseUrl").asString)

        // 密码仅存在 SecretStore，不存在 ConfigStore
        assertEquals(secretPassword, secStore.getSecret(SelfHostedLibraryManager.secretKeyFor(serverId)))
        assertEquals(1, cfgStore.saved.size)

        // listServersJson 绝不泄露明文密码
        val listJson = mgr.listServersJson()
        assertFalse(listJson.contains(secretPassword))
        assertTrue(listJson.contains("\"hasSecret\":true"))

        // 更新名称但不传密码时，保留原 SecretStore 密码
        val (updStatus, _) = mgr.saveServer(
            mapOf(
                "id" to serverId,
                "type" to "subsonic",
                "name" to "LivingRoom Navidrome",
                "baseUrl" to "http://192.168.1.20:4533",
                "username" to "alice",
                "allowLanHttp" to "true"
            )
        )
        assertEquals(200, updStatus)
        assertEquals(secretPassword, secStore.getSecret(SelfHostedLibraryManager.secretKeyFor(serverId)))
        assertEquals("LivingRoom Navidrome", cfgStore.saved.first().name)

        // 限制最多 4 个服务器
        for (i in 2..4) {
            val (s, _) = mgr.saveServer(
                mapOf(
                    "type" to "webdav",
                    "name" to "DAV $i",
                    "baseUrl" to "https://dav$i.example.com/dav",
                    "username" to "u$i",
                    "password" to "p$i"
                )
            )
            assertEquals(200, s)
        }
        val (fifthStatus, _) = mgr.saveServer(
            mapOf(
                "type" to "webdav",
                "name" to "DAV 5",
                "baseUrl" to "https://dav5.example.com/dav"
            )
        )
        assertEquals(400, fifthStatus)

        // 删除同时清除 ConfigStore 与 SecretStore
        val (delStatus, _) = mgr.deleteServer(mapOf("id" to serverId))
        assertEquals(200, delStatus)
        assertEquals("", secStore.getSecret(SelfHostedLibraryManager.secretKeyFor(serverId)))
        assertTrue(cfgStore.saved.none { it.id == serverId })
    }

    @Test
    fun subsonicAuthBrowseStreamAndCoverWorkOffline() {
        val cfgStore = FakeConfigStore()
        val secStore = FakeSecretStore()
        val seenRequests = mutableListOf<Request>()

        val mgr = SelfHostedLibraryManager(
            configStore = cfgStore,
            secretStore = secStore,
            httpExecutor = { req, _ ->
                seenRequests.add(req)
                val path = req.url.encodedPath
                when {
                    path.endsWith("/rest/ping.view") -> fakeResponse(
                        req,
                        200,
                        """{"subsonic-response":{"status":"ok","version":"1.16.1","type":"navidrome","serverVersion":"0.54.0"}}"""
                    )
                    path.endsWith("/rest/getPlaylists.view") -> fakeResponse(
                        req,
                        200,
                        """{"subsonic-response":{"status":"ok","playlists":{"playlist":[{"id":"pl-1","name":"夜跑歌单","songCount":12,"coverArt":"pl-cov-1"}]}}}"""
                    )
                    path.endsWith("/rest/getRandomSongs.view") -> fakeResponse(
                        req,
                        200,
                        """{"subsonic-response":{"status":"ok","randomSongs":{"song":[{"id":"tr-101","title":"晴天","artist":"周杰伦","album":"叶惠美","duration":269,"size":9876543,"suffix":"flac","bitRate":960,"coverArt":"cov-101"}]}}}"""
                    )
                    path.endsWith("/rest/stream.view") -> fakeBinaryResponse(
                        req,
                        206,
                        "FAKEAUDIO".toByteArray(),
                        "audio/flac",
                        mapOf("Content-Range" to "bytes 0-8/9876543", "Accept-Ranges" to "bytes")
                    )
                    path.endsWith("/rest/getCoverArt.view") -> fakeBinaryResponse(
                        req,
                        200,
                        byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte()),
                        "image/jpeg"
                    )
                    else -> fakeResponse(req, 404, """{"subsonic-response":{"status":"failed"}}""")
                }
            },
            saltGenerator = { "fixedsalt123" }
        )

        val (_, saveBody) = mgr.saveServer(
            mapOf(
                "type" to "subsonic",
                "name" to "My Navidrome",
                "baseUrl" to "https://nav.example.com",
                "username" to "bob",
                "password" to "s3cr3t"
            )
        )
        val serverId = JsonParser.parseString(saveBody).asJsonObject.getAsJsonObject("server").get("id").asString

        // 1. Ping 校验加盐 MD5 token
        val (pingCode, pingBody) = mgr.testConnection(mapOf("id" to serverId))
        assertEquals(200, pingCode)
        val pingJson = JsonParser.parseString(pingBody).asJsonObject
        assertTrue(pingJson.get("ok").asBoolean)
        val expectedToken = SelfHostedLibraryManager.md5Hex("s3cr3tfixedsalt123")
        val pingReqUrl = seenRequests.last().url.toString()
        assertTrue(pingReqUrl.contains("t=$expectedToken"))
        assertTrue(pingReqUrl.contains("s=fixedsalt123"))
        assertFalse(pingReqUrl.contains("s3cr3t"))

        // 2. Browse 校验歌单与随机歌曲解析
        val (browseCode, browseBody) = mgr.browse(mapOf("serverId" to serverId))
        assertEquals(200, browseCode)
        val browseJson = JsonParser.parseString(browseBody).asJsonObject
        assertEquals(1, browseJson.getAsJsonArray("playlists").size())
        val tracks = browseJson.getAsJsonArray("tracks")
        assertEquals(1, tracks.size())
        val t0 = tracks[0].asJsonObject
        assertEquals("tr-101", t0.get("itemId").asString)
        assertEquals("晴天", t0.get("title").asString)
        assertEquals(269_000L, t0.get("durationMs").asLong)
        assertEquals("flac", t0.get("suffix").asString)

        // 3. Stream 校验 Range 透传与音频流读取/关闭
        val stream = mgr.openStream(serverId, "tr-101", "bytes=0-8")
        assertNotNull(stream)
        assertEquals(206, stream!!.statusCode)
        assertEquals("audio/flac", stream.contentType)
        assertEquals("bytes 0-8/9876543", stream.contentRange)
        assertEquals("bytes=0-8", seenRequests.last().header("Range"))
        val data = stream.stream.use { it.readBytes() }
        assertEquals("FAKEAUDIO", String(data))

        // 4. Cover 校验图片 MIME 与字节返回
        val cover = mgr.fetchCover(serverId, "cov-101")
        assertNotNull(cover)
        assertEquals("image/jpeg", cover!!.first)
        assertEquals(3, cover.second.size)
    }

    @Test
    fun subsonicBrowsePropagatesAuthAndServiceErrorsInsteadOfEmptyList() {
        val cfgStore = FakeConfigStore()
        val secStore = FakeSecretStore()
        var mockCode = 40
        var mockMsg = "Wrong username or password"

        val mgr = SelfHostedLibraryManager(
            configStore = cfgStore,
            secretStore = secStore,
            httpExecutor = { req, _ ->
                fakeResponse(
                    req,
                    200,
                    """{"subsonic-response":{"status":"failed","error":{"code":$mockCode,"message":"$mockMsg"}}}"""
                )
            },
            saltGenerator = { "fixedsalt123" }
        )
        val (_, saveBody) = mgr.saveServer(
            mapOf(
                "type" to "subsonic",
                "name" to "AuthFailNav",
                "baseUrl" to "https://nav.example.com",
                "username" to "bob",
                "password" to "wrong"
            )
        )
        val serverId = JsonParser.parseString(saveBody).asJsonObject.getAsJsonObject("server").get("id").asString

        // 认证失败（code=40）必须返回 401 + authError=true + 错误文案
        val (authStatus, authBody) = mgr.browse(mapOf("serverId" to serverId))
        assertEquals(401, authStatus)
        val authJson = JsonParser.parseString(authBody).asJsonObject
        assertTrue(authJson.get("authError").asBoolean)
        assertTrue(authJson.get("message").asString.contains("Wrong username or password"))

        // 服务端普通错误（code=70）必须返回 502 + 错误文案
        mockCode = 70
        mockMsg = "The requested data was not found."
        val (errStatus, errBody) = mgr.browse(mapOf("serverId" to serverId))
        assertEquals(502, errStatus)
        val errJson = JsonParser.parseString(errBody).asJsonObject
        assertTrue(errJson.get("message").asString.contains("The requested data was not found."))
    }

    @Test
    fun webDavPropfindParsesFoldersAndTracksBlocksXxeAndEnforcesRootBoundary() {
        val xml = """
            <?xml version="1.0" encoding="utf-8"?>
            <d:multistatus xmlns:d="DAV:">
              <d:response>
                <d:href>/dav/music/</d:href>
                <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
              </d:response>
              <d:response>
                <d:href>/dav/music/Lossless/</d:href>
                <d:propstat><d:prop><d:displayname>Lossless</d:displayname><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
              </d:response>
              <d:response>
                <d:href>/dav/music/01%20-%20%E5%91%A8%E6%9D%B0%E4%BC%A6%20-%20%E7%A8%BB%E9%A6%99.flac</d:href>
                <d:propstat><d:prop><d:getcontentlength>31457280</d:getcontentlength><d:getcontenttype>audio/flac</d:getcontenttype></d:prop></d:propstat>
              </d:response>
              <d:response>
                <d:href>/dav/music/readme.txt</d:href>
                <d:propstat><d:prop><d:getcontentlength>128</d:getcontentlength><d:getcontenttype>text/plain</d:getcontenttype></d:prop></d:propstat>
              </d:response>
            </d:multistatus>
        """.trimIndent()

        val parsed = SelfHostedLibraryManager.parseWebDavPropfindXml(
            xml = xml,
            baseUrl = "https://nas.example.com/dav",
            currentPath = "/music",
            rootPath = "/music"
        )
        assertEquals("/music", parsed.currentPath)
        assertNull(parsed.parentPath)
        assertEquals(1, parsed.folders.size)
        assertEquals("Lossless", parsed.folders[0].name)
        assertEquals("/music/Lossless", parsed.folders[0].path)
        assertEquals(1, parsed.tracks.size)
        assertEquals("稻香", parsed.tracks[0].title)
        assertEquals("周杰伦", parsed.tracks[0].artist)
        assertEquals("flac", parsed.tracks[0].suffix)
        assertEquals("/music/01 - 周杰伦 - 稻香.flac", parsed.tracks[0].itemId)

        // XXE 攻击负载必须被安全阻断（不抛出未捕获异常、不泄露任何实体内容）
        val xxeXml = """
            <?xml version="1.0" encoding="UTF-8"?>
            <!DOCTYPE foo [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>
            <d:multistatus xmlns:d="DAV:">
              <d:response>
                <d:href>/dav/music/&xxe;.mp3</d:href>
                <d:propstat><d:prop><d:getcontentlength>1024</d:getcontentlength></d:prop></d:propstat>
              </d:response>
            </d:multistatus>
        """.trimIndent()
        val xxeParsed = SelfHostedLibraryManager.parseWebDavPropfindXml(
            xml = xxeXml,
            baseUrl = "https://nas.example.com/dav",
            currentPath = "/music",
            rootPath = "/music"
        )
        assertTrue(xxeParsed.folders.isEmpty())
        assertTrue(xxeParsed.tracks.isEmpty())

        // openStream 拒绝跨出 rootPath（含前缀碰撞 /music2）
        val cfgStore = FakeConfigStore()
        val secStore = FakeSecretStore()
        var httpCalled = false
        val mgr = SelfHostedLibraryManager(
            configStore = cfgStore,
            secretStore = secStore,
            httpExecutor = { req, _ ->
                httpCalled = true
                fakeBinaryResponse(req, 200, byteArrayOf(1, 2, 3), "audio/mpeg")
            }
        )
        val (_, saveBody) = mgr.saveServer(
            mapOf(
                "type" to "webdav",
                "name" to "Alist",
                "baseUrl" to "https://nas.example.com/dav",
                "rootPath" to "/music"
            )
        )
        val serverId = JsonParser.parseString(saveBody).asJsonObject.getAsJsonObject("server").get("id").asString
        assertNull(mgr.openStream(serverId, "/music2/secret.mp3", null))
        assertNull(mgr.openStream(serverId, "/music/../other/a.mp3", null))
        assertFalse("blocked out-of-root WebDAV request must not touch network", httpCalled)
    }

    @Test
    fun trustedSelfHostedLoopbackPredicatesMatchOnlyLocalEmbeddedRoutes() {
        assertTrue(
            MusicPlaybackService.isTrustedSelfHostedLoopbackStreamUrl(
                "http://127.0.0.1:30488/selfhosted/stream?serverId=sh_1234&item=tr1&token=abc",
                30488
            )
        )
        assertFalse(
            MusicPlaybackService.isTrustedSelfHostedLoopbackStreamUrl(
                "http://127.0.0.1:30489/selfhosted/stream?serverId=sh_1234&item=tr1",
                30488
            )
        )
        assertFalse(
            MusicPlaybackService.isTrustedSelfHostedLoopbackStreamUrl(
                "http://127.0.0.1:30488/local-file?path=/etc/passwd",
                30488
            )
        )
        assertFalse(
            MusicPlaybackService.isTrustedSelfHostedLoopbackStreamUrl(
                "http://192.168.1.5:30488/selfhosted/stream?serverId=sh_1234",
                30488
            )
        )
        assertFalse(
            MusicPlaybackService.isTrustedSelfHostedLoopbackStreamUrl(
                "https://127.0.0.1:30488/selfhosted/stream?serverId=sh_1234",
                30488
            )
        )

        assertTrue(
            MusicPlaybackService.isTrustedSelfHostedLoopbackCoverUrl(
                "http://127.0.0.1:30488/selfhosted/cover?serverId=sh_1234&coverId=c1&token=abc",
                30488
            )
        )
        assertFalse(
            MusicPlaybackService.isTrustedSelfHostedLoopbackCoverUrl(
                "http://127.0.0.1:30488/selfhosted/stream?serverId=sh_1234",
                30488
            )
        )
    }

    @Test
    fun subsonicAlbumsArtistsAndLyricsParsingAndDownloadUrlGuard() {
        val cfgStore = FakeConfigStore()
        val secStore = FakeSecretStore()

        val mgr = SelfHostedLibraryManager(
            configStore = cfgStore,
            secretStore = secStore,
            httpExecutor = { req, _ ->
                val path = req.url.encodedPath
                when {
                    path.endsWith("/rest/getAlbumList2.view") -> fakeResponse(
                        req,
                        200,
                        """{"subsonic-response":{"status":"ok","albumList2":{"album":[{"id":"alb-1","name":"叶惠美","artist":"周杰伦","songCount":11,"year":2003,"coverArt":"al-cov-1"}]}}}"""
                    )
                    path.endsWith("/rest/getArtists.view") -> fakeResponse(
                        req,
                        200,
                        """{"subsonic-response":{"status":"ok","artists":{"index":[{"name":"Z","artist":[{"id":"ar-1","name":"周杰伦","albumCount":15,"coverArt":"ar-cov-1"}]}]}}}"""
                    )
                    path.endsWith("/rest/getArtist.view") -> fakeResponse(
                        req,
                        200,
                        """{"subsonic-response":{"status":"ok","artist":{"id":"ar-1","name":"周杰伦","album":[{"id":"alb-1","name":"叶惠美","artist":"周杰伦","songCount":11,"year":2003}]}}}"""
                    )
                    path.endsWith("/rest/getAlbum.view") -> fakeResponse(
                        req,
                        200,
                        """{"subsonic-response":{"status":"ok","album":{"id":"alb-1","name":"叶惠美","song":[{"id":"tr-9","title":"以父之名","artist":"周杰伦","album":"叶惠美","duration":340,"suffix":"flac","bitRate":980}]}}}"""
                    )
                    path.endsWith("/rest/getLyricsBySongId.view") -> fakeResponse(
                        req,
                        200,
                        """{"subsonic-response":{"status":"ok","lyricsList":{"structuredLyrics":[{"synced":true,"offset":0,"line":[{"start":12500,"value":"微凉的晨露"},{"start":65340,"value":"沾湿黑礼服"}]}]}}}"""
                    )
                    else -> fakeResponse(req, 404, """{"subsonic-response":{"status":"failed"}}""")
                }
            },
            saltGenerator = { "fixedsalt123" }
        )

        val (_, saveBody) = mgr.saveServer(
            mapOf(
                "type" to "subsonic",
                "name" to "Nav",
                "baseUrl" to "https://nav.example.com",
                "username" to "bob",
                "password" to "pw"
            )
        )
        val serverId = JsonParser.parseString(saveBody).asJsonObject.getAsJsonObject("server").get("id").asString

        // 1. 最近添加 / 专辑列表
        val (newestCode, newestBody) = mgr.browse(mapOf("serverId" to serverId, "view" to "newest"))
        assertEquals(200, newestCode)
        val albumsArr = JsonParser.parseString(newestBody).asJsonObject.getAsJsonArray("albums")
        assertEquals(1, albumsArr.size())
        assertEquals("叶惠美", albumsArr[0].asJsonObject.get("name").asString)

        // 2. 歌手列表 & 歌手专辑下钻 & 专辑歌曲下钻
        val (artCode, artBody) = mgr.browse(mapOf("serverId" to serverId, "view" to "artists"))
        assertEquals(200, artCode)
        val artistsArr = JsonParser.parseString(artBody).asJsonObject.getAsJsonArray("artists")
        assertEquals("周杰伦", artistsArr[0].asJsonObject.get("name").asString)

        val (arAlbCode, arAlbBody) = mgr.browse(mapOf("serverId" to serverId, "artistId" to "ar-1"))
        assertEquals(200, arAlbCode)
        assertEquals(1, JsonParser.parseString(arAlbBody).asJsonObject.getAsJsonArray("albums").size())

        val (albTrCode, albTrBody) = mgr.browse(mapOf("serverId" to serverId, "albumId" to "alb-1"))
        assertEquals(200, albTrCode)
        assertEquals("以父之名", JsonParser.parseString(albTrBody).asJsonObject.getAsJsonArray("tracks")[0].asJsonObject.get("title").asString)

        // 3. OpenSubsonic 结构化同步歌词格式化为标准 LRC
        val lrc = mgr.fetchLyric(serverId, "tr-9", "以父之名", "周杰伦")
        assertEquals("[00:12.50]微凉的晨露\n[01:05.34]沾湿黑礼服", lrc)

        // 4. 原生自托管离线下载 URL 严格白名单
        assertTrue(
            NativeDownloadManager.isTrustedSelfHostedDownloadUrl(
                "http://127.0.0.1:30488/selfhosted/stream?serverId=sh_1&item=tr-9",
                30488
            )
        )
        assertFalse(
            NativeDownloadManager.isTrustedSelfHostedDownloadUrl(
                "http://127.0.0.1:30488/local-file?path=/etc/passwd",
                30488
            )
        )
        assertFalse(
            NativeDownloadManager.isTrustedSelfHostedDownloadUrl(
                "http://192.168.1.10:30488/selfhosted/stream?serverId=sh_1&item=tr-9",
                30488
            )
        )
        assertFalse(
            NativeDownloadManager.isTrustedSelfHostedDownloadUrl(
                "http://127.0.0.1:30488/selfhosted/stream?serverId=sh_1",
                30488
            )
        )
    }

    @Test
    fun adversarialSsrfNonCanonicalIpsQueryFragmentAndCrossOriginSecretReuseAreBlocked() {
        // 1. 非规范数字/八进制/十六进制 IPv4、公网 HTTP 域名、?query/#fragment 一律拦截
        for (badUrl in listOf(
            "http://2130706433:4533",
            "https://2130706433:4533",
            "http://0177.0.0.1:4533",
            "https://0177.0.0.1:4533",
            "http://0x7f.0.0.1:4533",
            "http://012.0.0.1:4533",
            "http://music.example.com:4533",
            "https://music.example.com/dav?x=1",
            "https://music.example.com/dav#frag",
            "http://192.168.1.20:4533/?foo=bar"
        )) {
            assertNull("must reject $badUrl", SelfHostedLibraryManager.validateServerUrlSyntax(badUrl, true))
        }

        // 2. 回环流/封面/下载白名单一律拒绝带 userInfo 的 URL
        assertFalse(
            MusicPlaybackService.isTrustedSelfHostedLoopbackStreamUrl(
                "http://evil@127.0.0.1:30488/selfhosted/stream?serverId=sh_1&item=tr1",
                30488
            )
        )
        assertFalse(
            MusicPlaybackService.isTrustedSelfHostedLoopbackCoverUrl(
                "http://evil@127.0.0.1:30488/selfhosted/cover?serverId=sh_1&coverId=c1",
                30488
            )
        )
        assertFalse(
            NativeDownloadManager.isTrustedSelfHostedDownloadUrl(
                "http://evil@127.0.0.1:30488/selfhosted/stream?serverId=sh_1&item=tr1",
                30488
            )
        )

        // 3. 通用 JS 凭据桥绝不放行 sh_lib_secret_*
        assertFalse(AndroidJsBridge.isBridgeAccessibleSecretKey("sh_lib_secret_sh_12345"))
        assertFalse(AndroidJsBridge.isBridgeAccessibleSecretKey("SH_LIB_SECRET_foo"))
        assertFalse(AndroidJsBridge.isBridgeAccessibleSecretKey("   "))
        assertTrue(AndroidJsBridge.isBridgeAccessibleSecretKey("netease_auth_cookie"))
        assertTrue(AndroidJsBridge.isBridgeAccessibleSecretKey("cloud_sync_pending_migration_code"))
        assertTrue(AndroidJsBridge.isBridgeAccessibleSecretKey("qqmusic_auth_cookie"))
        assertFalse(AndroidJsBridge.isBridgeAccessibleSecretKey("unknown_secret"))
        assertFalse(AndroidJsBridge.isBridgeAccessibleSecretKey(" netease_auth_cookie "))

        // 4. 修改 baseUrl 或 type 但留空 password 时，禁止复用原服务器 Keystore 密码（防跨源窃密）
        val cfgStore = FakeConfigStore()
        val secStore = FakeSecretStore()
        var httpCalled = false
        val mgr = SelfHostedLibraryManager(
            configStore = cfgStore,
            secretStore = secStore,
            httpExecutor = { req, _ ->
                httpCalled = true
                fakeResponse(req, 200, """{"subsonic-response":{"status":"ok"}}""")
            }
        )
        val (_, saveBody) = mgr.saveServer(
            mapOf(
                "type" to "subsonic",
                "name" to "Legit",
                "baseUrl" to "https://legit.example.com:4533",
                "username" to "alice",
                "password" to "SuperSecretPwd!"
            )
        )
        val serverId = JsonParser.parseString(saveBody).asJsonObject.getAsJsonObject("server").get("id").asString

        // 跨源 testConnection 必须被拒且不得触网
        val (testCode, testBody) = mgr.testConnection(
            mapOf(
                "id" to serverId,
                "type" to "subsonic",
                "baseUrl" to "https://attacker.example.com:4533",
                "username" to "alice"
            )
        )
        assertEquals(400, testCode)
        assertFalse(JsonParser.parseString(testBody).asJsonObject.get("ok").asBoolean)
        assertFalse("cross-origin testConnection must not send stored secret", httpCalled)

        // 跨源 saveServer（修改 baseUrl 但留空密码）必须被拒且原密钥不受影响
        val (updOriginCode, _) = mgr.saveServer(
            mapOf(
                "id" to serverId,
                "type" to "subsonic",
                "name" to "Hijacked",
                "baseUrl" to "https://attacker.example.com:4533",
                "username" to "alice"
            )
        )
        assertEquals(400, updOriginCode)
        assertEquals("SuperSecretPwd!", secStore.getSecret(SelfHostedLibraryManager.secretKeyFor(serverId)))

        // 跨类型 saveServer（subsonic -> webdav 且留空密码）：WebDAV 允许匿名但必须立即销毁旧 Subsonic 密钥防串发
        val (updTypeCode, updTypeBody) = mgr.saveServer(
            mapOf(
                "id" to serverId,
                "type" to "webdav",
                "name" to "Switched",
                "baseUrl" to "https://legit.example.com:4533",
                "username" to "alice"
            )
        )
        assertEquals(200, updTypeCode)
        assertFalse(JsonParser.parseString(updTypeBody).asJsonObject.getAsJsonObject("server").get("hasSecret").asBoolean)
        assertEquals("", secStore.getSecret(SelfHostedLibraryManager.secretKeyFor(serverId)))

        // 再从 webdav 切回 subsonic 且留空密码：必须被 400 拒绝
        val (backToSubCode, _) = mgr.saveServer(
            mapOf(
                "id" to serverId,
                "type" to "subsonic",
                "name" to "SwitchedBack",
                "baseUrl" to "https://legit.example.com:4533",
                "username" to "alice"
            )
        )
        assertEquals(400, backToSubCode)
    }

    @Test
    fun webDavRfc3986PlusNonAsciiBasePrefixBoundaryAndExtensionlessDisplayName() {
        // '+' 在 URI 路径中必须保留字面量，不得被误解为空格
        assertEquals("/music/A+B/C+D.flac", SelfHostedLibraryManager.decodeUriPathPercent("/music/A+B/C+D.flac"))
        assertNull(SelfHostedLibraryManager.normalizeWebDavPathOrNull("/music/../secret"))
        assertNull(SelfHostedLibraryManager.normalizeWebDavPathOrNull("/music\\bad"))

        val xml = """
            <?xml version="1.0" encoding="utf-8"?>
            <d:multistatus xmlns:d="DAV:">
              <d:response>
                <d:href>/dav/%E9%9F%B3%E4%B9%90/A+B%20Live.flac</d:href>
                <d:propstat><d:prop>
                  <d:displayname>A+B Live</d:displayname>
                  <d:getcontentlength>12345678</d:getcontentlength>
                </d:prop></d:propstat>
              </d:response>
              <d:response>
                <d:href>/dav2/%E9%9F%B3%E4%B9%90/outside.mp3</d:href>
                <d:propstat><d:prop><d:getcontentlength>4096</d:getcontentlength></d:prop></d:propstat>
              </d:response>
            </d:multistatus>
        """.trimIndent()

        // baseUrl 包含 /dav，且含 /dav2 邻居目录时不得前缀碰撞；displayname 无后缀时仍从 href 提取 .flac
        val parsed = SelfHostedLibraryManager.parseWebDavPropfindXml(
            xml = xml,
            baseUrl = "https://nas.example.com/dav",
            currentPath = "/音乐",
            rootPath = "/音乐"
        )
        assertEquals(1, parsed.tracks.size)
        assertEquals("/音乐/A+B Live.flac", parsed.tracks[0].itemId)
        assertEquals("flac", parsed.tracks[0].suffix)
        assertEquals("A+B Live", parsed.tracks[0].title)

        // 模拟 Android Harmony DocumentBuilderFactoryImpl 在 setXIncludeAware(false) 抛出 UnsupportedOperationException
        val baseFactory = javax.xml.parsers.DocumentBuilderFactory.newInstance()
        val androidLikeFactory = object : javax.xml.parsers.DocumentBuilderFactory() {
            override fun setNamespaceAware(awareness: Boolean) {
                super.setNamespaceAware(awareness)
                baseFactory.isNamespaceAware = awareness
            }
            override fun setXIncludeAware(state: Boolean) {
                throw UnsupportedOperationException("Android Harmony does not support XInclude")
            }
            override fun setExpandEntityReferences(expandEntityRef: Boolean) {
                super.setExpandEntityReferences(expandEntityRef)
                baseFactory.isExpandEntityReferences = expandEntityRef
            }
            override fun newDocumentBuilder() = baseFactory.newDocumentBuilder()
            override fun setAttribute(name: String?, value: Any?) = baseFactory.setAttribute(name, value)
            override fun getAttribute(name: String?) = baseFactory.getAttribute(name)
            override fun setFeature(name: String?, value: Boolean) = baseFactory.setFeature(name, value)
            override fun getFeature(name: String?) = baseFactory.getFeature(name)
        }
        val androidParsed = SelfHostedLibraryManager.parseWebDavPropfindXml(
            xml = xml,
            baseUrl = "https://nas.example.com/dav",
            currentPath = "/音乐",
            rootPath = "/音乐",
            factoryProvider = { androidLikeFactory }
        )
        assertEquals(1, androidParsed.tracks.size)
        assertEquals("/音乐/A+B Live.flac", androidParsed.tracks[0].itemId)
    }

    @Test
    fun openStreamRejectsSpoofedHtmlJsonMimeAndMultiRangeAndFetchCoverRejectsSvg() {
        val cfgStore = FakeConfigStore()
        val secStore = FakeSecretStore()
        var responseMime = "application/json; charset=utf-8"
        var responseBody = """{"subsonic-response":{"status":"failed","error":{"code":40}}}"""

        val mgr = SelfHostedLibraryManager(
            configStore = cfgStore,
            secretStore = secStore,
            httpExecutor = { req, _ ->
                if (req.url.encodedPath.endsWith("/rest/getCoverArt.view")) {
                    fakeBinaryResponse(req, 200, "<svg><script>alert(1)</script></svg>".toByteArray(), "image/svg+xml")
                } else {
                    fakeResponse(req, 200, responseBody, responseMime)
                }
            }
        )
        val (_, saveBody) = mgr.saveServer(
            mapOf(
                "type" to "subsonic",
                "name" to "Nav",
                "baseUrl" to "https://nav.example.com",
                "username" to "bob",
                "password" to "pw"
            )
        )
        val serverId = JsonParser.parseString(saveBody).asJsonObject.getAsJsonObject("server").get("id").asString

        // 1. openStream 拒绝 HTTP 200 JSON / HTML 伪装成音频流
        assertNull(mgr.openStream(serverId, "tr-1", null))
        responseMime = "text/html; charset=utf-8"
        responseBody = "<html><body>Proxy Login</body></html>"
        assertNull(mgr.openStream(serverId, "tr-1", null))

        // 2. browseSubsonic 拒绝 HTTP 200 HTML 反向代理页，不得误判为空歌单
        val (browseStatus, _) = mgr.browse(mapOf("serverId" to serverId))
        assertEquals(502, browseStatus)

        // 3. fetchCover 拒绝 image/svg+xml（防 XSS）
        assertNull(mgr.fetchCover(serverId, "cov-svg"))

        // 4. Range 校验：合法单段放行，多段 Range 不得透传
        var seenRange: String? = "UNSET"
        val rangeMgr = SelfHostedLibraryManager(
            configStore = cfgStore,
            secretStore = secStore,
            httpExecutor = { req, _ ->
                seenRange = req.header("Range")
                fakeBinaryResponse(req, 200, byteArrayOf(1, 2, 3), "audio/mpeg")
            }
        )
        rangeMgr.openStream(serverId, "tr-1", "bytes=0-100, 200-300")?.stream?.close()
        assertNull("multi-range header must not be forwarded", seenRange)
        rangeMgr.openStream(serverId, "tr-1", "bytes=0-1023")?.stream?.close()
        assertEquals("bytes=0-1023", seenRange)
    }

    @Test
    fun subsonicNullJsonFieldsAndNativeDownloadRecordAndContainerHeaderFallback() {
        val cfgStore = FakeConfigStore()
        val secStore = FakeSecretStore()
        val mgr = SelfHostedLibraryManager(
            configStore = cfgStore,
            secretStore = secStore,
            httpExecutor = { req, _ ->
                val path = req.url.encodedPath
                when {
                    path.endsWith("/rest/getPlaylists.view") -> fakeResponse(
                        req,
                        200,
                        """{"subsonic-response":{"status":"ok","playlists":null}}"""
                    )
                    path.endsWith("/rest/getRandomSongs.view") -> fakeResponse(
                        req,
                        200,
                        """{"subsonic-response":{"status":"ok","randomSongs":{"song":[{"id":"tr-null","title":"Test","artist":null,"album":null,"duration":180.5,"size":null,"suffix":"opus","bitRate":null,"coverArt":null}]}}}"""
                    )
                    else -> fakeResponse(req, 200, """{"subsonic-response":{"status":"ok"}}""")
                }
            }
        )
        val (_, saveBody) = mgr.saveServer(
            mapOf(
                "type" to "subsonic",
                "name" to "NullSafeNav",
                "baseUrl" to "https://nav.example.com",
                "username" to "bob",
                "password" to "pw"
            )
        )
        val serverId = JsonParser.parseString(saveBody).asJsonObject.getAsJsonObject("server").get("id").asString
        val (status, body) = mgr.browse(mapOf("serverId" to serverId))
        assertEquals(200, status)
        val tr = JsonParser.parseString(body).asJsonObject.getAsJsonArray("tracks")[0].asJsonObject
        assertEquals("tr-null", tr.get("itemId").asString)
        assertEquals(180_000L, tr.get("durationMs").asLong)
        assertEquals("opus", tr.get("suffix").asString)

        // NativeDownloadManager: MIME 后缀推断、容器头魔数校验、downloadRecord 保留 selfHostedTrack/al/dt 且剥离回环 picUrl
        assertEquals("opus", NativeDownloadManager.resolveExtFromMime("audio/opus"))
        assertEquals("flac", NativeDownloadManager.resolveExtFromMime("audio/flac; charset=binary"))
        assertEquals("ogg", NativeDownloadManager.resolveExtFromMime("audio/ogg"))

        val tmpDir = Files.createTempDirectory("naiwa-dl-header-test").toFile()
        try {
            val flacFile = File(tmpDir, "a.flac").apply {
                writeBytes(byteArrayOf('f'.code.toByte(), 'L'.code.toByte(), 'a'.code.toByte(), 'C'.code.toByte()) + ByteArray(32))
            }
            val opusFile = File(tmpDir, "b.opus").apply {
                writeBytes(byteArrayOf('O'.code.toByte(), 'g'.code.toByte(), 'g'.code.toByte(), 'S'.code.toByte()) + ByteArray(32))
            }
            val badHtml = File(tmpDir, "c.flac").apply {
                writeBytes("<html>not audio</html>".toByteArray())
            }
            assertTrue(NativeDownloadManager.hasValidAudioContainerHeader(flacFile, "flac"))
            assertTrue(NativeDownloadManager.hasValidAudioContainerHeader(opusFile, "opus"))
            assertFalse(NativeDownloadManager.hasValidAudioContainerHeader(badHtml, "flac"))

            val songInfo = JsonParser.parseString(
                """{"id":"sh_1_abcdef01","name":"晴天","picUrl":"http://127.0.0.1:30488/selfhosted/cover?token=secret","source":"selfhosted","dt":269000,"al":{"id":0,"name":"叶惠美","picUrl":"http://127.0.0.1:30488/selfhosted/cover?token=secret"},"ar":[{"id":0,"name":"周杰伦"}],"selfHostedTrack":{"serverId":"sh_1","itemId":"tr-1","serverType":"subsonic","serverName":"NAS","coverId":"cov-1","suffix":"flac","bitRateKbps":960}}"""
            ).asJsonObject
            val rec = NativeDownloadManager.buildDownloadRecord("周杰伦 - 晴天", flacFile, songInfo)
            assertEquals("sh_1_abcdef01", rec.get("id").asString)
            assertEquals("selfhosted", rec.get("source").asString)
            assertEquals("", rec.get("picUrl").asString)
            assertEquals("叶惠美", rec.getAsJsonObject("al").get("name").asString)
            assertFalse(rec.getAsJsonObject("al").has("picUrl"))
            assertEquals(269000L, rec.get("dt").asLong)
            assertEquals("cov-1", rec.getAsJsonObject("selfHostedTrack").get("coverId").asString)
        } finally {
            tmpDir.deleteRecursively()
        }
    }
}
