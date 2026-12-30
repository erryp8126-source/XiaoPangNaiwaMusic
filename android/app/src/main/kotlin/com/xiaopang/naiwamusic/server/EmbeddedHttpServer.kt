package com.xiaopang.naiwamusic.server

import android.content.ContentUris
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Environment
import android.util.Log
import com.xiaopang.naiwamusic.BuildConfig
import com.xiaopang.naiwamusic.local.LocalAudioRegistry
import com.google.gson.Gson
import com.google.gson.JsonParser
import fi.iki.elonen.NanoHTTPD
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.net.URLDecoder
import java.security.MessageDigest
import java.util.Collections
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadFactory
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * 手机内置回环 HTTP 服务器 (127.0.0.1:30488)
 * 安全边界：
 * 1. 强制校验每次启动随机生成的会话鉴权 Token（Header `X-Alger-Token` 或 Query `token`），阻断同机其他网页/应用越权访问
 * 2. CORS 严格白名单（仅允许本 App WebViewAssetLoader 与本机回环同源），不再反射任意 Origin
 * 3. `/local-file` 与 `/local-cover` 严格校验音频扩展名与规范化目录边界，阻断任意文件读取
 */
class EmbeddedHttpServer(
    private val context: Context,
    port: Int,
    private val authToken: String,
    private val ncmClient: NeteaseApiClient,
    private val unblockEngine: MusicUnblockEngine
) : NanoHTTPD("127.0.0.1", port) {

    companion object {
        internal fun isSingleNetworkFailure(
            categories: Collection<MusicUnblockEngine.Companion.SourceOutcomeCategory>
        ): Boolean = categories.singleOrNull() == MusicUnblockEngine.Companion.SourceOutcomeCategory.NETWORK_ERROR

        private const val TAG = "EmbeddedHttpServer"
        private const val ALLOWED_WEBVIEW_ORIGIN = "https://appassets.androidplatform.net"
        internal const val MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024
        internal const val MAX_CONCURRENT_CONNECTIONS = 32
        private val ALLOWED_AUDIO_EXTS = setOf(
            ".mp3", ".flac", ".wav", ".ogg", ".oga", ".m4a", ".aac", ".opus", ".wma"
        )
        private val CONTENT_AUDIO_MEDIA_REGEX = Regex("^content://media/external/audio/media/\\d+$")
        private val CONTENT_ALBUM_ART_REGEX = Regex("^content://media/external/audio/albumart(?:/\\d+)?$")
        private val DIAGNOSTIC_SOURCES = listOf("pyncmd", "gdmusic", "kuwo", "migu", "kugou")

        internal class PayloadTooLargeException(message: String) : RuntimeException(message)
        internal class BadRequestBodyException(message: String) : RuntimeException(message)
        internal class UnsupportedTransferEncodingException(message: String) : RuntimeException(message)

        internal fun validateContentLengthHeader(
            rawHeader: String?,
            maxBytes: Int = MAX_REQUEST_BODY_BYTES
        ): Int {
            val trimmed = rawHeader?.trim().orEmpty()
            if (trimmed.isEmpty()) return 0
            val parsed = trimmed.toLongOrNull()
                ?: throw BadRequestBodyException("Invalid Content-Length")
            if (parsed < 0L) throw BadRequestBodyException("Invalid Content-Length")
            if (parsed > maxBytes.toLong()) throw PayloadTooLargeException("Payload Too Large")
            return parsed.toInt()
        }

        internal fun buildPlaybackDiagnosticsJson(
            unblockEngine: MusicUnblockEngine,
            gson: Gson = Gson()
        ): String {
            val sources = LinkedHashMap<String, Map<String, Any>>()
            for (source in DIAGNOSTIC_SOURCES) {
                sources[source] = mapOf(
                    "coolingDown" to unblockEngine.healthTracker.isCoolingDown(source)
                )
            }
            val sourceOutcomes = LinkedHashMap<String, Long>()
            for ((k, v) in unblockEngine.getSourceOutcomeSummary().entries.sortedBy { it.key }) {
                if (v > 0L) sourceOutcomes[k] = v
            }
            val counters = linkedMapOf(
                "kuwoHardRejectExtension" to unblockEngine.getKuwoHardRejectExtensionCount(),
                "kuwoCooledTailSearchExpand" to unblockEngine.getKuwoCooledTailSearchExpandCount(),
                "kuwoCooledTailProbe" to unblockEngine.getKuwoCooledTailProbeCount(),
                "kuwoCooledTailWin" to unblockEngine.getKuwoCooledTailWinCount(),
                "prefetchHandoffHit" to unblockEngine.getPrefetchHandoffHitCount(),
                "exhaustedPyncmdPublish" to unblockEngine.getExhaustedPyncmdHandoffPublishCount(),
                "exhaustedPyncmdHit" to unblockEngine.getExhaustedPyncmdHandoffHitCount(),
                "prefetchForegroundYield" to unblockEngine.getPrefetchForegroundYieldCount(),
                "kugouPrefetchYieldSkip" to unblockEngine.getKugouPrefetchYieldSkipCount()
            )
            return gson.toJson(
                linkedMapOf(
                    "code" to 200,
                    "sources" to sources,
                    "sourceOutcomes" to sourceOutcomes,
                    "counters" to counters
                )
            )
        }

        internal fun resolveUnblockOriginalSource(params: Map<String, String>): String? {
            return params["source"]?.trim()?.takeIf { it.isNotEmpty() }
                ?: params["externalSource"]?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
        }

        internal fun resolveHttpStatus(statusCode: Int): Response.IStatus {
            val safeCode = if (statusCode in 100..599) statusCode else 500
            Response.Status.lookup(safeCode)?.let { return it }
            val reason = when (safeCode) {
                422 -> "Unprocessable Entity"
                429 -> "Too Many Requests"
                502 -> "Bad Gateway"
                503 -> "Service Unavailable"
                504 -> "Gateway Timeout"
                else -> "Status $safeCode"
            }
            return object : Response.IStatus {
                override fun getRequestStatus(): Int = safeCode
                override fun getDescription(): String = "$safeCode $reason"
            }
        }

        internal fun extractRawLocalPath(params: Map<String, String>): String? = params["path"]

        internal fun createPlatformAuthProxy(unblockEngine: MusicUnblockEngine): PlatformAuthProxy =
            PlatformAuthProxy.createForProduction(unblockEngine)

        internal fun parseKuwoAutoExtend(params: Map<String, String>): Boolean =
            params["kuwoAutoExtend"]?.let { it == "1" || it.equals("true", ignoreCase = true) } ?: false

        internal fun parseAutoMultiSourceGdYield(params: Map<String, String>): Boolean =
            params["gdAutoYield"]?.let { it == "1" || it.equals("true", ignoreCase = true) } ?: false

        internal fun parseAutoPrefetchHandoff(params: Map<String, String>): Boolean =
            params["autoPrefetchReuse"]?.let { it == "1" || it.equals("true", ignoreCase = true) } ?: false

        internal fun parseKugouAutoStdFallback(params: Map<String, String>): Boolean =
            params["kugouAutoStdFallback"]?.let { it == "1" || it.equals("true", ignoreCase = true) } ?: false

        internal fun isKugouAutoStdFallbackAllowed(
            params: Map<String, String>,
            sources: List<String>,
            songId: String,
            forceRefresh: Boolean
        ): Boolean {
            if (!parseKugouAutoStdFallback(params) || forceRefresh) return false
            if (sources.size != 1 ||
                MusicUnblockEngine.Companion.SourceHealthTracker.normalizeSourceKey(sources[0]) != "kugou"
            ) {
                return false
            }
            val cleanSongId = songId.trim()
            if (cleanSongId.isEmpty() || !cleanSongId.all { it.isDigit() }) return false
            val externalSource = params["externalSource"]?.trim()?.lowercase().orEmpty()
            val externalId = params["externalId"]?.trim().orEmpty()
            if (externalSource.isNotEmpty() || externalId.isNotEmpty()) return false
            val origin = resolveUnblockOriginalSource(params)?.lowercase()
            return origin == null || origin == "netease"
        }

        internal fun parseExhaustedPrefetchCacheOnly(params: Map<String, String>): Boolean =
            params["exhaustedPrefetchCacheOnly"]?.let { it == "1" || it.equals("true", ignoreCase = true) } ?: false

        internal fun resolveExhaustedPrefetchCacheOnlyJson(
            unblockEngine: MusicUnblockEngine,
            params: Map<String, String>,
            gson: Gson = Gson()
        ): String {
            val songId = params["id"]?.trim().orEmpty()
            val externalSource = params["externalSource"]?.trim()?.lowercase().orEmpty()
            val externalId = params["externalId"]?.trim().orEmpty()
            val songName = params["name"].orEmpty()
            val artists = params["artist"].orEmpty()
            val durationMs = params["dt"]?.toLongOrNull() ?: params["duration"]?.toLongOrNull() ?: 0L
            val sources = params["sources"]?.split(",")?.map { it.trim() }?.filter { it.isNotEmpty() }.orEmpty()
            val forceRefresh = params["refresh"].let { it == "1" || it.equals("true", ignoreCase = true) }
            val isNumericSongId = songId.isNotEmpty() && songId.all { it.isDigit() }
            val originalSource = resolveUnblockOriginalSource(params)
            val eligible = !forceRefresh &&
                externalSource.isEmpty() &&
                externalId.isEmpty() &&
                sources.size == 1 &&
                MusicUnblockEngine.Companion.SourceHealthTracker.normalizeSourceKey(sources[0]) == "pyncmd" &&
                isNumericSongId &&
                songName.isNotBlank() &&
                artists.isNotBlank() &&
                durationMs > 0L
            val hit = if (eligible) {
                unblockEngine.consumeExhaustedPyncmdPrefetchHandoff(
                    originalSource = originalSource,
                    songId = songId,
                    songName = songName,
                    artists = artists,
                    expectedDurationMs = durationMs,
                    platform = "pyncmd"
                )
            } else {
                null
            }
            return if (hit != null) {
                gson.toJson(
                    mapOf(
                        "code" to 200,
                        "message" to "success",
                        "data" to mapOf(
                            "url" to hit.url,
                            "br" to hit.br,
                            "size" to hit.size,
                            "platform" to hit.platform,
                            "source" to hit.platform,
                            "verified" to true,
                            "fromCache" to true,
                            "gain" to 0
                        )
                    )
                )
            } else {
                gson.toJson(
                    mapOf(
                        "code" to 404,
                        "reason" to "prefetch_cache_miss",
                        "message" to "无可用已验证预取缓存"
                    )
                )
            }
        }

        internal fun readUtf8BodyBytes(
            input: InputStream,
            contentLength: Int,
            maxBytes: Int = MAX_REQUEST_BODY_BYTES
        ): String? {
            if (contentLength <= 0 || contentLength > maxBytes) return null
            val buffer = ByteArray(minOf(contentLength, 8192))
            val out = ByteArrayOutputStream(contentLength)
            var remaining = contentLength
            while (remaining > 0) {
                val toRead = minOf(remaining, buffer.size)
                val n = input.read(buffer, 0, toRead)
                if (n <= 0) break
                out.write(buffer, 0, n)
                remaining -= n
            }
            return String(out.toByteArray(), Charsets.UTF_8)
        }
    }

    private class BoundedAsyncRunner(maxConcurrent: Int = MAX_CONCURRENT_CONNECTIONS) : AsyncRunner {
        private val threadSeq = AtomicInteger(1)
        private val running: MutableList<ClientHandler> = Collections.synchronizedList(ArrayList())
        private val executor = ThreadPoolExecutor(
            4,
            maxConcurrent,
            30L,
            TimeUnit.SECONDS,
            LinkedBlockingQueue(64),
            ThreadFactory { r ->
                Thread(r, "EmbeddedHttpServer-${threadSeq.getAndIncrement()}").apply {
                    isDaemon = true
                }
            }
        ).apply {
            allowCoreThreadTimeOut(true)
        }

        override fun closeAll() {
            val snapshot = synchronized(running) { ArrayList(running) }
            for (handler in snapshot) {
                runCatching { handler.close() }
            }
            executor.shutdownNow()
        }

        override fun closed(clientHandler: ClientHandler) {
            running.remove(clientHandler)
        }

        override fun exec(code: ClientHandler) {
            running.add(code)
            try {
                executor.execute(code)
            } catch (_: RejectedExecutionException) {
                running.remove(code)
                runCatching { code.close() }
            }
        }
    }

    private val boundedRunner = BoundedAsyncRunner(MAX_CONCURRENT_CONNECTIONS)

    init {
        setAsyncRunner(boundedRunner)
    }

    override fun stop() {
        super.stop()
        runCatching { boundedRunner.closeAll() }
    }

    private val gson = Gson()
    private val platformAuthProxy = createPlatformAuthProxy(unblockEngine)
    private val externalPlaylistParser = ExternalPlaylistParser(ncmClient)
    private val selfHostedLibrary = SelfHostedLibraryManager(context)

    override fun serve(session: IHTTPSession): Response {
        val origin = session.headers["origin"]
        if (origin != null && !isTrustedOrigin(origin)) {
            val forbidden = gson.toJson(mapOf("code" to 403, "msg" to "Forbidden Origin"))
            return newFixedLengthResponse(Response.Status.FORBIDDEN, "application/json; charset=utf-8", forbidden)
        }

        // 处理可信来源的 CORS OPTIONS 预检请求
        if (session.method == Method.OPTIONS) {
            return addCorsHeaders(newFixedLengthResponse(Response.Status.OK, "text/plain", ""), origin)
        }

        // 校验每进程随机鉴权令牌（支持 X-Alger-Token 请求头或图片/媒体流 ?token= 参数）
        if (!isAuthorized(session)) {
            val unauth = gson.toJson(mapOf("code" to 401, "msg" to "Unauthorized"))
            return addCorsHeaders(
                newFixedLengthResponse(Response.Status.UNAUTHORIZED, "application/json; charset=utf-8", unauth),
                origin
            )
        }

        val uri = session.uri ?: "/"

        return try {
            val response = when {
                uri == "/__alger_health" -> handleHealth()
                uri == "/diagnostics/playback" -> handlePlaybackDiagnostics()
                uri == "/local-file" -> return handleLocalFile(session) // 本地音频流不开放 CORS
                uri == "/local-cover" -> handleLocalCover(session)
                uri == "/music/probe" -> handleMusicProbe(session)
                uri == "/music" || uri == "/unblock" || uri == "/music/unblock" -> handleMusicUnblock(session)
                uri == "/search/external" -> handleExternalSearch(session)
                uri == "/external/lyric" -> handleExternalLyric(session)
                uri == "/playlist/import/external" -> handleExternalPlaylistImport(session)
                uri == "/selfhosted/servers" -> handleSelfHostedServers()
                uri == "/selfhosted/servers/save" -> handleSelfHostedSave(session)
                uri == "/selfhosted/servers/delete" -> handleSelfHostedDelete(session)
                uri == "/selfhosted/test" -> handleSelfHostedTest(session)
                uri == "/selfhosted/browse" -> handleSelfHostedBrowse(session)
                uri == "/selfhosted/stream" -> return handleSelfHostedStream(session) // 私有曲库音频流不开放 CORS
                uri == "/selfhosted/cover" -> handleSelfHostedCover(session)
                uri == "/selfhosted/lyric" -> handleSelfHostedLyric(session)
                uri.startsWith("/bind/") -> handlePlatformBind(session, uri)
                else -> handleNeteaseApi(session, uri)
            }
            addCorsHeaders(response, origin)
        } catch (e: PayloadTooLargeException) {
            val errJson = gson.toJson(mapOf("code" to 413, "msg" to (e.message ?: "Payload Too Large")))
            addCorsHeaders(
                newFixedLengthResponse(resolveHttpStatus(413), "application/json; charset=utf-8", errJson),
                origin
            )
        } catch (e: BadRequestBodyException) {
            val errJson = gson.toJson(mapOf("code" to 400, "msg" to (e.message ?: "Bad Request")))
            addCorsHeaders(
                newFixedLengthResponse(Response.Status.BAD_REQUEST, "application/json; charset=utf-8", errJson),
                origin
            )
        } catch (e: UnsupportedTransferEncodingException) {
            val errJson = gson.toJson(mapOf("code" to 501, "msg" to (e.message ?: "Transfer-Encoding Not Supported")))
            addCorsHeaders(
                newFixedLengthResponse(resolveHttpStatus(501), "application/json; charset=utf-8", errJson),
                origin
            )
        } catch (e: Exception) {
            Log.e(TAG, "Error handling $uri: ${e.message}", e)
            val errJson = gson.toJson(mapOf("code" to 500, "msg" to (e.message ?: "Internal Server Error")))
            addCorsHeaders(
                newFixedLengthResponse(Response.Status.INTERNAL_ERROR, "application/json; charset=utf-8", errJson),
                origin
            )
        }
    }

    private fun isTrustedOrigin(origin: String): Boolean {
        val normalized = origin.trim().trimEnd('/').lowercase()
        return normalized == ALLOWED_WEBVIEW_ORIGIN ||
            normalized == "http://127.0.0.1:$listeningPort" ||
            normalized == "http://localhost:$listeningPort"
    }

    private fun isAuthorized(session: IHTTPSession): Boolean {
        if (authToken.isBlank()) return false
        val headerToken = session.headers["x-alger-token"]?.trim()
        val queryToken = session.parameters?.get("token")?.firstOrNull()?.trim()
        val candidate = headerToken ?: queryToken ?: return false
        return MessageDigest.isEqual(
            candidate.toByteArray(Charsets.UTF_8),
            authToken.toByteArray(Charsets.UTF_8)
        )
    }

    private fun isAllowedContentAudioUri(uriStr: String, allowAlbumArt: Boolean = false): Boolean {
        if (CONTENT_AUDIO_MEDIA_REGEX.matches(uriStr)) return true
        if (allowAlbumArt && CONTENT_ALBUM_ART_REGEX.matches(uriStr)) return true
        return false
    }

    private fun isAllowedAudioFile(file: File): Boolean {
        if (!file.exists() || !file.isFile) return false
        val lowerName = file.name.lowercase()
        if (ALLOWED_AUDIO_EXTS.none { lowerName.endsWith(it) }) return false

        val canonical = runCatching { file.canonicalPath }.getOrNull() ?: return false
        // 严禁读取 App 私有内部存储目录（shared_prefs / databases / files 等）
        val forbiddenRoots = listOfNotNull(
            runCatching { context.filesDir.canonicalPath }.getOrNull(),
            runCatching { context.cacheDir.canonicalPath }.getOrNull(),
            runCatching { context.dataDir.canonicalPath }.getOrNull()
        )
        if (forbiddenRoots.any { root -> canonical == root || canonical.startsWith("$root${File.separator}") }) {
            return false
        }

        // 仅允许应用专属外部音乐/下载目录，或经 LocalMusicScanner 扫描登记的白名单音频路径
        val allowedRoots = listOfNotNull(
            runCatching { context.getExternalFilesDir(Environment.DIRECTORY_MUSIC)?.canonicalPath }.getOrNull(),
            runCatching { context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)?.canonicalPath }.getOrNull()
        )
        if (allowedRoots.any { root -> canonical.startsWith("$root${File.separator}") }) {
            return true
        }
        return LocalAudioRegistry.isRegistered(canonical)
    }

    private fun handleHealth(): Response {
        val json = gson.toJson(
            mapOf(
                "status" to "ok",
                "port" to listeningPort,
                "hasAnonToken" to ncmClient.hasAnonymousToken(),
                "version" to "${BuildConfig.VERSION_NAME}-android"
            )
        )
        return newFixedLengthResponse(Response.Status.OK, "application/json; charset=utf-8", json)
    }

    private fun handlePlaybackDiagnostics(): Response {
        val json = buildPlaybackDiagnosticsJson(unblockEngine, gson)
        return newFixedLengthResponse(Response.Status.OK, "application/json; charset=utf-8", json)
    }

    private fun handlePlatformBind(session: IHTTPSession, uri: String): Response {
        val params = collectParams(session)
        params.remove("token")
        val (statusCode, body) = platformAuthProxy.handle(uri, params)
        val status = resolveHttpStatus(statusCode)
        return newFixedLengthResponse(status, "application/json; charset=utf-8", body)
    }

    private fun handleExternalPlaylistImport(session: IHTTPSession): Response {
        val params = collectParams(session)
        params.remove("token")
        val (statusCode, body) = externalPlaylistParser.handle(params)
        val status = resolveHttpStatus(statusCode)
        return newFixedLengthResponse(status, "application/json; charset=utf-8", body)
    }

    private fun handleSelfHostedServers(): Response {
        val body = selfHostedLibrary.listServersJson()
        return newFixedLengthResponse(Response.Status.OK, "application/json; charset=utf-8", body)
    }

    private fun handleSelfHostedSave(session: IHTTPSession): Response {
        if (session.method != Method.POST) {
            val err = gson.toJson(mapOf("code" to 405, "message" to "请使用 POST 提交服务器配置"))
            return newFixedLengthResponse(Response.Status.METHOD_NOT_ALLOWED, "application/json; charset=utf-8", err)
        }
        val params = collectParams(session)
        params.remove("token")
        val (statusCode, body) = selfHostedLibrary.saveServer(params)
        return newFixedLengthResponse(resolveHttpStatus(statusCode), "application/json; charset=utf-8", body)
    }

    private fun handleSelfHostedDelete(session: IHTTPSession): Response {
        if (session.method != Method.POST) {
            val err = gson.toJson(mapOf("code" to 405, "message" to "请使用 POST 删除服务器"))
            return newFixedLengthResponse(Response.Status.METHOD_NOT_ALLOWED, "application/json; charset=utf-8", err)
        }
        val params = collectParams(session)
        params.remove("token")
        val (statusCode, body) = selfHostedLibrary.deleteServer(params)
        return newFixedLengthResponse(resolveHttpStatus(statusCode), "application/json; charset=utf-8", body)
    }

    private fun handleSelfHostedTest(session: IHTTPSession): Response {
        if (session.method != Method.POST) {
            val err = gson.toJson(mapOf("code" to 405, "message" to "请使用 POST 测试服务器连接"))
            return newFixedLengthResponse(Response.Status.METHOD_NOT_ALLOWED, "application/json; charset=utf-8", err)
        }
        val params = collectParams(session)
        params.remove("token")
        val (statusCode, body) = selfHostedLibrary.testConnection(params)
        return newFixedLengthResponse(resolveHttpStatus(statusCode), "application/json; charset=utf-8", body)
    }

    private fun handleSelfHostedBrowse(session: IHTTPSession): Response {
        val params = collectParams(session)
        params.remove("token")
        val (statusCode, body) = selfHostedLibrary.browse(params)
        return newFixedLengthResponse(resolveHttpStatus(statusCode), "application/json; charset=utf-8", body)
    }

    private fun handleSelfHostedStream(session: IHTTPSession): Response {
        val params = collectParams(session)
        val serverId = params["serverId"]?.trim().orEmpty()
        val item = params["item"]?.trim().orEmpty()
        if (serverId.isEmpty() || item.isEmpty()) {
            return newFixedLengthResponse(Response.Status.BAD_REQUEST, "text/plain", "Missing stream params")
        }
        val proxied = selfHostedLibrary.openStream(serverId, item, session.headers["range"])
            ?: return newFixedLengthResponse(Response.Status.NOT_FOUND, "text/plain", "Stream unavailable")
        val status = if (proxied.statusCode == 206) Response.Status.PARTIAL_CONTENT else Response.Status.OK
        val resp = if (proxied.contentLength >= 0L) {
            newFixedLengthResponse(status, proxied.contentType, proxied.stream, proxied.contentLength)
        } else {
            newChunkedResponse(status, proxied.contentType, proxied.stream)
        }
        resp.addHeader("Accept-Ranges", proxied.acceptRanges ?: "bytes")
        if (proxied.statusCode == 206) {
            proxied.contentRange?.takeIf { it.isNotBlank() }?.let { resp.addHeader("Content-Range", it) }
        }
        resp.addHeader("Cache-Control", "no-store")
        return resp
    }

    private fun handleSelfHostedCover(session: IHTTPSession): Response {
        val params = collectParams(session)
        val serverId = params["serverId"]?.trim().orEmpty()
        val coverId = params["coverId"]?.trim().orEmpty()
        if (serverId.isEmpty() || coverId.isEmpty()) {
            return newFixedLengthResponse(Response.Status.BAD_REQUEST, "text/plain", "Missing cover params")
        }
        val result = selfHostedLibrary.fetchCover(serverId, coverId)
            ?: return newFixedLengthResponse(Response.Status.NOT_FOUND, "text/plain", "No cover")
        val (mime, bytes) = result
        val resp = newFixedLengthResponse(
            Response.Status.OK,
            mime,
            ByteArrayInputStream(bytes),
            bytes.size.toLong()
        )
        resp.addHeader("X-Content-Type-Options", "nosniff")
        return resp
    }

    private fun handleSelfHostedLyric(session: IHTTPSession): Response {
        val params = collectParams(session)
        val serverId = params["serverId"]?.trim().orEmpty()
        val itemId = params["itemId"]?.trim()?.take(240).orEmpty()
        val title = params["title"]?.trim()?.take(80).orEmpty()
        val artist = params["artist"]?.trim()?.take(80).orEmpty()

        var lyric = ""
        var tlyric = ""
        var source = "none"
        if (serverId.isNotEmpty()) {
            val nativeLrc = runCatching {
                selfHostedLibrary.fetchLyric(serverId, itemId, title, artist)
            }.getOrDefault("")
            if (nativeLrc.isNotBlank()) {
                lyric = nativeLrc
                source = "subsonic"
            }
        }
        if (lyric.isBlank() && title.isNotBlank()) {
            val (extLrc, extTlrc) = runCatching {
                unblockEngine.fetchExternalLyric("selfhosted", "", title, artist)
            }.getOrDefault("" to "")
            if (extLrc.isNotBlank()) {
                lyric = extLrc
                tlyric = extTlrc
                source = "external"
            }
        }
        val json = gson.toJson(
            mapOf(
                "code" to 200,
                "source" to source,
                "lrc" to mapOf("lyric" to lyric),
                "tlyric" to mapOf("lyric" to tlyric)
            )
        )
        return newFixedLengthResponse(Response.Status.OK, "application/json; charset=utf-8", json)
    }

    private val externalCatalog = ExternalCatalogSearch()

    private fun handleExternalSearch(session: IHTTPSession): Response {
        val params = collectParams(session)
        val keywords = params["keywords"]?.trim()?.take(80).orEmpty()
        if (keywords.isEmpty()) {
            val err = gson.toJson(mapOf("code" to 400, "msg" to "Missing keywords", "result" to mapOf("songs" to emptyList<Any>(), "hasMore" to false)))
            return newFixedLengthResponse(Response.Status.BAD_REQUEST, "application/json; charset=utf-8", err)
        }
        val page = (params["page"]?.toIntOrNull() ?: 1).coerceIn(1, 10)
        val limit = (params["limit"]?.toIntOrNull() ?: 30).coerceIn(1, 50)
        val qqCookie = if (session.method == Method.POST) params["qqCookie"]?.trim().orEmpty() else ""

        val pages = params["providerPages"]?.let { raw ->
            runCatching {
                JsonParser.parseString(raw).asJsonObject.entrySet().mapNotNull { (provider, value) ->
                    val next = value.toString().toIntOrNull()
                    if (next != null && next in 0..10) provider to next else null
                }.toMap()
            }.getOrNull()
        }
        val account = if (qqCookie.isEmpty()) "" else MessageDigest.getInstance("SHA-256")
            .digest(qqCookie.toByteArray()).joinToString("") { "%02x".format(it) }
        val loaders = buildMap<String, (Int) -> CatalogPage> {
            if (qqCookie.isNotEmpty()) put("qq") { platformAuthProxy.searchQqCatalogPage(keywords, it, limit, qqCookie) }
            put("migu") { unblockEngine.searchMiguCatalogPage(keywords, it, limit) }
            put("joox") { unblockEngine.searchJooxCatalogPage(keywords, it, limit) }
        }
        val result = externalCatalog.search(keywords, page, limit, pages, account, loaders)
        return newFixedLengthResponse(Response.Status.OK, "application/json; charset=utf-8",
            gson.toJson(mapOf("code" to 200, "result" to result)))
    }

    private fun handleExternalLyric(session: IHTTPSession): Response {
        val params = collectParams(session)
        val provider = params["provider"]?.trim()?.lowercase().orEmpty().ifEmpty { "joox" }
        val lyricId = params["id"]?.trim()?.take(160).orEmpty()
        val name = params["name"]?.trim()?.take(80).orEmpty()
        val artist = params["artist"]?.trim()?.take(80).orEmpty()
        val (lyric, tlyric) = unblockEngine.fetchExternalLyric(provider, lyricId, name, artist)
        val json = gson.toJson(
            mapOf(
                "code" to 200,
                "lrc" to mapOf("lyric" to lyric),
                "tlyric" to mapOf("lyric" to tlyric)
            )
        )
        return newFixedLengthResponse(Response.Status.OK, "application/json; charset=utf-8", json)
    }

    private fun handleNeteaseApi(session: IHTTPSession, uri: String): Response {
        val params = collectParams(session)
        params.remove("token")
        val headerCookie = session.headers["x-netease-cookie"]?.takeIf { it.isNotBlank() }
            ?: session.headers["cookie"]
        if (params["cookie"].isNullOrBlank() && !headerCookie.isNullOrBlank() && params["noCookie"] != "true") {
            params["cookie"] = headerCookie
        }

        val apiRes = ncmClient.dispatch(uri, params)
        val status = resolveHttpStatus(apiRes.status)
        val resp = newFixedLengthResponse(status, "application/json; charset=utf-8", apiRes.body)
        if (apiRes.cookies.isNotEmpty()) {
            apiRes.cookies.forEach { c -> resp.addHeader("Set-Cookie", c) }
        }
        return resp
    }

    private fun handleExhaustedPrefetchCacheOnly(params: Map<String, String>): Response {
        val json = resolveExhaustedPrefetchCacheOnlyJson(unblockEngine, params, gson)
        return newFixedLengthResponse(Response.Status.OK, "application/json; charset=utf-8", json)
    }

    private fun handleMusicUnblock(session: IHTTPSession): Response {
        val params = collectParams(session)
        if (parseExhaustedPrefetchCacheOnly(params)) {
            return handleExhaustedPrefetchCacheOnly(params)
        }
        var songId = params["id"] ?: ""
        val externalSource = params["externalSource"]?.trim()?.lowercase().orEmpty()
        val externalId = params["externalId"]?.trim()?.take(160).orEmpty()
        var songName = params["name"] ?: ""
        var artists = params["artist"] ?: ""
        var durationMs = params["dt"]?.toLongOrNull() ?: params["duration"]?.toLongOrNull() ?: 0L
        val isNumericSongId = songId.isNotBlank() && songId.all { it.isDigit() }

        if ((songName.isBlank() || durationMs <= 0L) && isNumericSongId) {
            val detailRes = ncmClient.dispatch("/song/detail", mapOf("ids" to songId))
            runCatching {
                val root = JsonParser.parseString(detailRes.body).asJsonObject
                val songs = root.getAsJsonArray("songs")
                if (songs != null && songs.size() > 0) {
                    val s = songs[0].asJsonObject
                    if (songName.isBlank()) {
                        songName = s.get("name")?.takeIf { !it.isJsonNull }?.asString ?: ""
                    }
                    if (artists.isBlank()) {
                        val arArr = s.getAsJsonArray("ar")
                        if (arArr != null) {
                            artists = arArr.mapNotNull { it.asJsonObject.get("name")?.takeIf { n -> !n.isJsonNull }?.asString }.joinToString(" ")
                        }
                    }
                    if (durationMs <= 0L) {
                        durationMs = s.get("dt")?.takeIf { !it.isJsonNull }?.asLong ?: 0L
                    }
                }
            }
        }

        val sources = params["sources"]?.split(",")?.map { it.trim() }?.filter { it.isNotEmpty() }
            ?: listOf("pyncmd", "gdmusic", "migu", "kugou", "kuwo")

        if (externalSource == "joox" && externalId.isNotBlank() && MusicUnblockEngine.decodeExternalTrackId(songId) == null) {
            val encoded = java.util.Base64.getUrlEncoder().withoutPadding()
                .encodeToString(externalId.toByteArray(Charsets.UTF_8))
            songId = "ext_joox_$encoded"
        }

        val skipProbe = params["skipProbe"].let { it == "1" || it.equals("true", ignoreCase = true) }
        val forceRefresh = params["refresh"].let { it == "1" || it.equals("true", ignoreCase = true) }
        val allowHardRejectExtension = parseKuwoAutoExtend(params)
        val yieldCooledSharedGd = parseAutoMultiSourceGdYield(params)
        val allowPrefetchHandoff = parseAutoPrefetchHandoff(params) &&
            !forceRefresh &&
            sources.size == 1 &&
            MusicUnblockEngine.Companion.SourceHealthTracker.normalizeSourceKey(sources[0]) in setOf("migu", "kuwo")
        val allowKugouStdHashDowngrade = isKugouAutoStdFallbackAllowed(
            params = params,
            sources = sources,
            songId = songId,
            forceRefresh = forceRefresh
        )
        var cooledSkipped = false
        var networkFailed = false

        val timeoutSeen = AtomicBoolean()
        val originalSource = resolveUnblockOriginalSource(params)
        val result = unblockEngine.unblock(
            songId = songId,
            songName = songName,
            artists = artists,
            enabledSources = sources,
            expectedDurationMs = durationMs,
            skipProbe = skipProbe,
            forceRefresh = forceRefresh,
            timeoutSeen = timeoutSeen,
            originalSource = originalSource,
            allowHardRejectExtension = allowHardRejectExtension,
            yieldCooledSharedGd = yieldCooledSharedGd,
            allowPrefetchHandoff = allowPrefetchHandoff,
            allowKugouStdHashDowngrade = allowKugouStdHashDowngrade,
            onRequestDiagnostics = { diag ->
                networkFailed = sources.size == 1 && diag.winnerSource == null &&
                    isSingleNetworkFailure(diag.outcomes.values.map { it.category })
                cooledSkipped = diag.winnerSource == null &&
                    diag.outcomes.isNotEmpty() &&
                    diag.outcomes.values.all {
                        it.category == MusicUnblockEngine.Companion.SourceOutcomeCategory.COOLED_SKIPPED
                    }
            }
        )
        return if (result != null) {
            val json = gson.toJson(
                mapOf(
                    "code" to 200,
                    "message" to "success",
                    "data" to mapOf(
                        "url" to result.url,
                        "br" to result.br,
                        "size" to result.size,
                        "platform" to result.platform,
                        "source" to result.platform,
                        "verified" to result.verified,
                        "fromCache" to result.fromCache,
                        "gain" to 0
                    )
                )
            )
            newFixedLengthResponse(Response.Status.OK, "application/json; charset=utf-8", json)
        } else {
            val json = if (timeoutSeen.get()) {
                gson.toJson(mapOf("code" to 504, "reason" to "timeout", "message" to "音源响应超时"))
            } else if (cooledSkipped) {
                gson.toJson(mapOf("code" to 404, "reason" to "cooled_skipped", "message" to "共享音源冷却跳过"))
            } else if (networkFailed) {
                gson.toJson(mapOf("code" to 503, "reason" to "network_error", "message" to "音源连接失败"))
            } else {
                gson.toJson(mapOf("code" to 404, "message" to "未能解析到可用音源"))
            }
            newFixedLengthResponse(Response.Status.OK, "application/json; charset=utf-8", json)
        }
    }

    private fun handleMusicProbe(session: IHTTPSession): Response {
        val params = collectParams(session)
        val rawUrl = params["url"]?.trim().orEmpty()
        if (SafeHttpGuard.validateStrictProbeUrlSyntax(rawUrl) == null) {
            val json = gson.toJson(mapOf("code" to 200, "ok" to false, "reason" to "invalid-url"))
            return newFixedLengthResponse(Response.Status.OK, "application/json; charset=utf-8", json)
        }
        val durationMs = params["dt"]?.toLongOrNull() ?: params["duration"]?.toLongOrNull() ?: 0L
        val bitrateBps = params["br"]?.toIntOrNull() ?: 0
        val timeoutSeen = AtomicBoolean()
        val ok = unblockEngine.checkPlaybackProbe(rawUrl, durationMs, bitrateBps, timeoutSeen)
        val json = gson.toJson(buildMap<String, Any> {
            put("code", 200)
            put("ok", ok)
            if (!ok && timeoutSeen.get()) put("reason", "timeout")
        })
        return newFixedLengthResponse(Response.Status.OK, "application/json; charset=utf-8", json)
    }

    private fun handleLocalCover(session: IHTTPSession): Response {
        val params = collectParams(session)
        val albumIdStr = params["albumId"]
        val pathStr = params["path"]

        // 1. 优先从 MediaStore Album Art 加载
        if (!albumIdStr.isNullOrBlank()) {
            val albumId = albumIdStr.toLongOrNull()
            if (albumId != null && albumId > 0) {
                val artUri = ContentUris.withAppendedId(
                    Uri.parse("content://media/external/audio/albumart"),
                    albumId
                )
                runCatching {
                    context.contentResolver.openInputStream(artUri)?.use { input ->
                        val bytes = input.readBytes()
                        if (bytes.isNotEmpty()) {
                            return newFixedLengthResponse(
                                Response.Status.OK,
                                "image/jpeg",
                                ByteArrayInputStream(bytes),
                                bytes.size.toLong()
                            )
                        }
                    }
                }
            }
        }

        // 2. 仅允许从合法音频文件或 MediaStore 音频 URI 提取内嵌封面
        if (!pathStr.isNullOrBlank()) {
            val decoded = pathStr
            val retriever = MediaMetadataRetriever()
            try {
                if (decoded.startsWith("content://")) {
                    if (!isAllowedContentAudioUri(decoded, allowAlbumArt = true)) {
                        return newFixedLengthResponse(Response.Status.FORBIDDEN, "text/plain", "Forbidden path")
                    }
                    retriever.setDataSource(context, Uri.parse(decoded))
                } else {
                    val file = File(decoded)
                    if (!isAllowedAudioFile(file)) {
                        return newFixedLengthResponse(Response.Status.FORBIDDEN, "text/plain", "Forbidden path")
                    }
                    retriever.setDataSource(file.canonicalPath)
                }
                val pic = retriever.embeddedPicture
                if (pic != null && pic.isNotEmpty()) {
                    val bmp = BitmapFactory.decodeByteArray(pic, 0, pic.size)
                    val out = ByteArrayOutputStream()
                    if (bmp != null) {
                        bmp.compress(Bitmap.CompressFormat.JPEG, 82, out)
                        bmp.recycle()
                        val compressed = out.toByteArray()
                        return newFixedLengthResponse(
                            Response.Status.OK,
                            "image/jpeg",
                            ByteArrayInputStream(compressed),
                            compressed.size.toLong()
                        )
                    }
                }
            } catch (_: Exception) {
                // ignore
            } finally {
                runCatching { retriever.release() }
            }
        }

        return newFixedLengthResponse(Response.Status.NOT_FOUND, "text/plain", "No cover")
    }

    private fun handleLocalFile(session: IHTTPSession): Response {
        val params = collectParams(session)
        val decoded = extractRawLocalPath(params)
            ?: return newFixedLengthResponse(Response.Status.BAD_REQUEST, "text/plain", "Missing path")

        val mime = guessAudioMime(decoded)
        val rangeHeader = session.headers["range"]

        if (decoded.startsWith("content://")) {
            if (!isAllowedContentAudioUri(decoded)) {
                return newFixedLengthResponse(Response.Status.FORBIDDEN, "text/plain", "Forbidden URI")
            }
            val uri = Uri.parse(decoded)
            val pfd = context.contentResolver.openAssetFileDescriptor(uri, "r")
                ?: return newFixedLengthResponse(Response.Status.NOT_FOUND, "text/plain", "Not found")
            val totalLength = pfd.length
            val stream = pfd.createInputStream()
            return if (totalLength > 0) {
                serveStreamWithRange(stream, totalLength, mime, rangeHeader)
            } else {
                newChunkedResponse(Response.Status.OK, mime, stream)
            }
        }

        val file = File(decoded)
        if (!isAllowedAudioFile(file)) {
            return newFixedLengthResponse(Response.Status.FORBIDDEN, "text/plain", "Forbidden file")
        }
        val canonicalFile = file.canonicalFile
        return serveStreamWithRange(FileInputStream(canonicalFile), canonicalFile.length(), mime, rangeHeader)
    }

    private fun serveStreamWithRange(
        input: InputStream,
        totalLen: Long,
        mime: String,
        rangeHeader: String?
    ): Response {
        if (rangeHeader != null && rangeHeader.startsWith("bytes=")) {
            val rangeSpec = rangeHeader.removePrefix("bytes=").split(",")[0].trim()
            val parts = rangeSpec.split("-")
            val start = parts.getOrNull(0)?.toLongOrNull() ?: 0L
            val end = parts.getOrNull(1)?.toLongOrNull()?.coerceAtMost(totalLen - 1) ?: (totalLen - 1)
            if (start in 0..end && end < totalLen) {
                val len = end - start + 1
                var skipped = 0L
                while (skipped < start) {
                    val s = input.skip(start - skipped)
                    if (s <= 0) break
                    skipped += s
                }
                val resp = newFixedLengthResponse(Response.Status.PARTIAL_CONTENT, mime, input, len)
                resp.addHeader("Accept-Ranges", "bytes")
                resp.addHeader("Content-Range", "bytes $start-$end/$totalLen")
                return resp
            }
        }
        val resp = newFixedLengthResponse(Response.Status.OK, mime, input, totalLen)
        resp.addHeader("Accept-Ranges", "bytes")
        return resp
    }

    private fun collectParams(session: IHTTPSession): MutableMap<String, String> {
        val result = LinkedHashMap<String, String>()
        session.parameters?.forEach { (k, list) ->
            if (!list.isNullOrEmpty()) result[k] = list[0]
        }

        if (session.method == Method.POST || session.method == Method.PUT) {
            val transferEncoding = session.headers["transfer-encoding"]?.trim().orEmpty()
            if (transferEncoding.isNotEmpty()) {
                throw UnsupportedTransferEncodingException("Transfer-Encoding Not Supported")
            }
            val contentType = session.headers["content-type"].orEmpty().lowercase()
            val contentLength = validateContentLengthHeader(session.headers["content-length"], MAX_REQUEST_BODY_BYTES)
            var postData: String? = null
            if (!contentType.startsWith("multipart/")) {
                if (contentLength > 0) {
                    postData = readUtf8BodyBytes(session.inputStream, contentLength, MAX_REQUEST_BODY_BYTES)
                        ?: throw PayloadTooLargeException("Payload Too Large")
                }
            } else if (contentLength > 0) {
                val bodyMap = HashMap<String, String>()
                runCatching { session.parseBody(bodyMap) }
                postData = bodyMap["postData"]
            }
            if (!postData.isNullOrBlank()) {
                val trimmed = postData.trim()
                if (trimmed.startsWith("{")) {
                    runCatching {
                        val obj = JsonParser.parseString(trimmed).asJsonObject
                        obj.entrySet().forEach { (k, v) ->
                            if (!v.isJsonNull) {
                                result[k] = if (v.isJsonPrimitive) v.asString else gson.toJson(v)
                            }
                        }
                    }
                } else {
                    trimmed.split("&").forEach { pair ->
                        val idx = pair.indexOf('=')
                        if (idx > 0) {
                            val k = runCatching { URLDecoder.decode(pair.substring(0, idx), "UTF-8") }.getOrDefault("")
                            val v = runCatching { URLDecoder.decode(pair.substring(idx + 1), "UTF-8") }.getOrDefault("")
                            if (k.isNotEmpty()) result[k] = v
                        }
                    }
                }
            }
            session.parameters?.forEach { (k, list) ->
                if (!list.isNullOrEmpty() && !result.containsKey(k)) {
                    result[k] = list[0]
                }
            }
        }
        return result
    }

    private fun addCorsHeaders(resp: Response, origin: String?): Response {
        if (origin != null && isTrustedOrigin(origin)) {
            resp.addHeader("Access-Control-Allow-Origin", origin)
            resp.addHeader("Access-Control-Allow-Credentials", "true")
            resp.addHeader("Vary", "Origin")
        }
        resp.addHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
        resp.addHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With, Cookie, X-Netease-Cookie, X-Alger-Token")
        resp.addHeader("Cache-Control", "no-store")
        return resp
    }

    private fun guessAudioMime(path: String): String {
        val lower = path.lowercase()
        return when {
            lower.endsWith(".flac") -> "audio/flac"
            lower.endsWith(".wav") -> "audio/wav"
            lower.endsWith(".ogg") || lower.endsWith(".oga") -> "audio/ogg"
            lower.endsWith(".m4a") || lower.endsWith(".aac") -> "audio/mp4"
            lower.endsWith(".opus") -> "audio/opus"
            else -> "audio/mpeg"
        }
    }
}
