package com.xiaopang.naiwamusic.download

import android.content.ContentValues
import android.content.Context
import android.media.MediaMetadataRetriever
import android.media.MediaScannerConnection
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.util.Log
import com.xiaopang.naiwamusic.server.SafeHttpGuard
import com.google.gson.Gson
import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.StandardCopyOption
import java.util.concurrent.TimeUnit

/**
 * 原生音乐与歌词下载管理器
 * 兼容 AlgerMusicPlayer v5.1.0 DownloadPage.vue 与 useDownload.ts 的全部事件和数据结构
 */
class NativeDownloadManager(
    private val context: Context,
    private val eventEmitter: (String, String) -> Unit
) {
    companion object {
        private const val TAG = "NativeDownloadManager"
        private const val MAX_DOWNLOAD_BYTES = 200L * 1024L * 1024L // 单曲上限 200MB

        // 仅替换索引，写入失败时保留旧索引和所有媒体文件。
        internal fun replaceIndex(index: File, records: JsonArray) {
            val temp = File.createTempFile(".download-index-", ".tmp", index.parentFile)
            try {
                temp.writeText(records.toString(), Charsets.UTF_8)
                Files.move(temp.toPath(), index.toPath(),
                    StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
            } finally {
                temp.delete()
            }
        }

        internal fun uniqueTarget(file: File): File {
            var candidate = file
            var suffix = 2
            while (candidate.exists()) {
                candidate = File(file.parentFile, "${file.nameWithoutExtension} (${suffix++}).${file.extension}")
            }
            return candidate
        }

        internal fun acceptsResponse(code: Int, range: String?, mime: String?): Boolean =
            code == 200 && range == null && mime?.lowercase()?.let {
                !it.startsWith("text/") && !it.contains("json") && !it.contains("html")
            } != false

        internal fun acceptsAudio(hasAudio: Boolean, actualMs: Long, expectedMs: Long, podcast: Boolean): Boolean =
            hasAudio && actualMs > 0 && (podcast || expectedMs < 90_000L || actualMs.toDouble() / expectedMs >= 0.55)

        internal fun isTrustedSelfHostedDownloadUrl(rawUrl: String?, expectedPort: Int): Boolean {
            if (expectedPort !in 1..65535) return false
            val trimmed = rawUrl?.trim().orEmpty()
            if (trimmed.isEmpty()) return false
            val parsed = runCatching { java.net.URI(trimmed) }.getOrNull() ?: return false
            if (parsed.rawUserInfo != null ||
                !parsed.scheme.equals("http", ignoreCase = true) ||
                parsed.host != "127.0.0.1" ||
                parsed.port != expectedPort ||
                parsed.path != "/selfhosted/stream"
            ) {
                return false
            }
            val query = parsed.rawQuery.orEmpty()
            return query.contains("serverId=") && query.contains("item=")
        }

        internal fun hasValidAudioContainerHeader(file: File, ext: String): Boolean {
            if (!file.exists() || file.length() < 16L) return false
            val head = ByteArray(16)
            val n = runCatching { file.inputStream().use { it.read(head) } }.getOrDefault(0)
            if (n < 12) return false
            return when (ext.lowercase()) {
                "flac" -> head[0] == 'f'.code.toByte() && head[1] == 'L'.code.toByte() &&
                    head[2] == 'a'.code.toByte() && head[3] == 'C'.code.toByte()
                "ogg", "oga", "opus" -> head[0] == 'O'.code.toByte() && head[1] == 'g'.code.toByte() &&
                    head[2] == 'g'.code.toByte() && head[3] == 'S'.code.toByte()
                "wav" -> head[0] == 'R'.code.toByte() && head[1] == 'I'.code.toByte() &&
                    head[2] == 'F'.code.toByte() && head[3] == 'F'.code.toByte() &&
                    head[8] == 'W'.code.toByte() && head[9] == 'A'.code.toByte() &&
                    head[10] == 'V'.code.toByte() && head[11] == 'E'.code.toByte()
                else -> false
            }
        }

        internal fun resolveExtFromMime(mime: String?): String? {
            val clean = mime?.substringBefore(';')?.trim()?.lowercase().orEmpty()
            return when (clean) {
                "audio/flac", "audio/x-flac" -> "flac"
                "audio/wav", "audio/x-wav", "audio/wave" -> "wav"
                "audio/opus" -> "opus"
                "audio/ogg", "application/ogg" -> "ogg"
                "audio/mp4", "audio/x-m4a", "audio/aac" -> "m4a"
                "audio/mpeg", "audio/mp3" -> "mp3"
                else -> null
            }
        }

        internal fun buildDownloadRecord(
            safeName: String,
            targetFile: File,
            songInfo: JsonObject?
        ): JsonObject {
            return JsonObject().apply {
                addProperty("filename", safeName)
                addProperty("path", targetFile.absolutePath)
                addProperty("size", targetFile.length())
                val idPrim = songInfo?.get("id")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asJsonPrimitive
                if (idPrim != null) {
                    if (idPrim.isNumber) {
                        addProperty("id", idPrim.asLong)
                    } else {
                        val rawId = idPrim.asString.trim()
                        val numericId = rawId.toLongOrNull()
                        when {
                            numericId != null -> addProperty("id", numericId)
                            rawId.isNotEmpty() -> addProperty("id", rawId)
                            else -> addProperty("id", targetFile.absolutePath.hashCode().toLong())
                        }
                    }
                } else {
                    addProperty("id", targetFile.absolutePath.hashCode().toLong())
                }
                val nameVal = songInfo?.get("name")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asString
                    ?.takeIf { it.isNotBlank() }
                    ?: safeName
                val rawPicUrl = songInfo?.get("picUrl")
                    ?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asString
                    ?: ""
                val picUrlVal = if (rawPicUrl.startsWith("http://127.0.0.1:")) "" else rawPicUrl
                addProperty("name", nameVal)
                addProperty("picUrl", picUrlVal)
                songInfo?.get("source")?.takeIf { it.isJsonPrimitive }?.let { add("source", it) }
                if (idPrim?.asString.isNullOrBlank()) addProperty("source", "local")
                val arEl = songInfo?.get("ar")
                if (arEl != null && !arEl.isJsonNull) {
                    add("ar", arEl)
                }
                val alEl = songInfo?.get("al")?.takeIf { it.isJsonObject }?.asJsonObject
                if (alEl != null) {
                    val cleanAl = JsonObject()
                    alEl.get("id")?.takeIf { !it.isJsonNull }?.let { cleanAl.add("id", it) }
                    alEl.get("name")?.takeIf { !it.isJsonNull }?.let { cleanAl.add("name", it) }
                    val alPic = alEl.get("picUrl")?.takeIf { !it.isJsonNull && it.isJsonPrimitive }?.asString.orEmpty()
                    if (alPic.isNotEmpty() && !alPic.startsWith("http://127.0.0.1:")) {
                        cleanAl.addProperty("picUrl", alPic)
                    }
                    add("al", cleanAl)
                }
                val dtVal = songInfo?.get("dt")?.takeIf { !it.isJsonNull && it.isJsonPrimitive }?.asString?.toLongOrNull()
                if (dtVal != null && dtVal > 0L) {
                    addProperty("dt", dtVal)
                }
                val shEl = songInfo?.get("selfHostedTrack")?.takeIf { it.isJsonObject }?.asJsonObject
                if (shEl != null) {
                    add("selfHostedTrack", shEl)
                }
                addProperty("downloadTime", System.currentTimeMillis())
            }
        }
    }

    private val gson = Gson()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val indexLock = Any()

    private val client: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .followRedirects(false)
        .followSslRedirects(false)
        .dns(SafeHttpGuard.createSafeDns(SafeHttpGuard.AUDIO_AND_PROXY_ALLOWED_DOMAINS))
        .build()

    /** 仅用于从本机内置回环代理下载自托管私有曲库单曲（严格限定 127.0.0.1:<port>/selfhosted/stream，禁止重定向） */
    private val selfHostedLoopbackClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .followRedirects(false)
        .followSslRedirects(false)
        .build()

    fun getDownloadDir(): File {
        val dir = File(context.getExternalFilesDir(Environment.DIRECTORY_MUSIC), "AlgerMusicPlayer")
        if (!dir.exists()) dir.mkdirs()
        return dir
    }

    private fun isInsideDownloadDir(file: File): Boolean {
        val rootPath = runCatching { getDownloadDir().canonicalPath }.getOrNull() ?: return false
        val targetPath = runCatching { file.canonicalPath }.getOrNull() ?: return false
        return targetPath.startsWith("$rootPath${File.separator}")
    }

    private fun isSafePublicHttpUrl(rawUrl: String): Boolean {
        return SafeHttpGuard.validateUrlSyntax(rawUrl, SafeHttpGuard.AUDIO_AND_PROXY_ALLOWED_DOMAINS) != null
    }

    private fun getIndexFile(): File = File(getDownloadDir(), ".alger_downloads_index.json")

    fun enqueueDownload(payload: JsonObject): Boolean {
        val url = payload.get("url")?.takeIf { !it.isJsonNull && it.isJsonPrimitive }?.asString?.trim() ?: ""
        val rawFilename = payload.get("filename")?.takeIf { !it.isJsonNull && it.isJsonPrimitive }?.asString
            ?: "unknown_${System.currentTimeMillis()}"
        val songInfo = payload.get("songInfo")?.takeIf { it.isJsonObject }?.asJsonObject
        val typeHint = payload.get("type")?.takeIf { !it.isJsonNull && it.isJsonPrimitive }?.asString

        if (url.isBlank() || !isSafePublicHttpUrl(url)) {
            emitError(rawFilename, "无效或不安全的下载地址", songInfo)
            return false
        }

        // 推送入队事件
        eventEmitter(
            "music-download-queued",
            gson.toJson(mapOf("filename" to rawFilename, "songInfo" to songInfo))
        )

        scope.launch {
            runDownloadJob(
                rawFilename = rawFilename,
                url = url,
                typeHint = typeHint,
                songInfo = songInfo
            ) {
                val reqBuilder = Request.Builder()
                    .url(url)
                    .header(
                        "User-Agent",
                        "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36"
                    )
                if (url.contains("bilivideo") || url.contains("bilibili")) {
                    reqBuilder.header("Referer", "https://www.bilibili.com/")
                }
                SafeHttpGuard.executeWithSafeRedirects(
                    client,
                    reqBuilder.build(),
                    SafeHttpGuard.AUDIO_AND_PROXY_ALLOWED_DOMAINS
                )
            }
        }
        return true
    }

    /**
     * 离线下载个人自托管曲库（Navidrome / WebDAV）单曲到手机本地下载目录：
     * 仅放行本机内置回环代理 http://127.0.0.1:<localPort>/selfhosted/stream，通过 X-Alger-Token 鉴权，
     * 复用完全一致的 200MB 上限、音频真实性校验、原子落盘与「我的音乐 → 已下载」索引。
     */
    fun enqueueSelfHostedDownload(
        payload: JsonObject,
        localPort: Int,
        localAuthToken: String
    ): Boolean {
        val url = payload.get("url")?.takeIf { !it.isJsonNull && it.isJsonPrimitive }?.asString?.trim() ?: ""
        val rawFilename = payload.get("filename")?.takeIf { !it.isJsonNull && it.isJsonPrimitive }?.asString
            ?: "selfhosted_${System.currentTimeMillis()}"
        val songInfo = payload.get("songInfo")?.takeIf { it.isJsonObject }?.asJsonObject
        val typeHint = payload.get("type")?.takeIf { !it.isJsonNull && it.isJsonPrimitive }?.asString

        if (localAuthToken.isBlank() || !isTrustedSelfHostedDownloadUrl(url, localPort)) {
            emitError(rawFilename, "无效的自托管下载地址", songInfo)
            return false
        }

        eventEmitter(
            "music-download-queued",
            gson.toJson(mapOf("filename" to rawFilename, "songInfo" to songInfo))
        )

        scope.launch {
            runDownloadJob(
                rawFilename = rawFilename,
                url = url,
                typeHint = typeHint,
                songInfo = songInfo,
                allowContainerHeaderFallback = true
            ) {
                val req = Request.Builder()
                    .url(url)
                    .header("X-Alger-Token", localAuthToken)
                    .header("Accept-Encoding", "identity")
                    .get()
                    .build()
                selfHostedLoopbackClient.newCall(req).execute()
            }
        }
        return true
    }

    private fun runDownloadJob(
        rawFilename: String,
        url: String,
        typeHint: String?,
        songInfo: JsonObject?,
        allowContainerHeaderFallback: Boolean = false,
        openResponse: () -> okhttp3.Response
    ) {
        var partFile: File? = null
        try {
            val safeName = sanitizeFilename(rawFilename)
            val downloadDir = getDownloadDir()

            openResponse().use { resp ->
                if (!acceptsResponse(resp.code, resp.header("Content-Range"), resp.header("Content-Type"))) {
                    throw IllegalStateException("HTTP ${resp.code}")
                }
                val ext = resolveExt(url, typeHint, resp.header("Content-Type"))
                val requestedFile = File(downloadDir, "$safeName.$ext")
                val tempFile = File.createTempFile("music-", ".$ext.part", downloadDir)
                partFile = tempFile
                val body = resp.body ?: throw IllegalStateException("Empty response body")
                val totalBytes = body.contentLength()
                var downloaded = 0L
                var lastReportTime = 0L

                body.byteStream().use { input ->
                    FileOutputStream(tempFile).use { output ->
                        val buf = ByteArray(16 * 1024)
                        while (true) {
                            val read = input.read(buf)
                            if (read == -1) break
                            downloaded += read
                            if (downloaded > MAX_DOWNLOAD_BYTES) {
                                throw IllegalStateException("文件体积超过 200MB 安全上限")
                            }
                            output.write(buf, 0, read)

                            val now = System.currentTimeMillis()
                            if (now - lastReportTime >= 250) {
                                lastReportTime = now
                                val progress = if (totalBytes > 0) {
                                    ((downloaded * 100.0) / totalBytes).coerceIn(0.0, 99.5)
                                } else 50.0
                                eventEmitter(
                                    "music-download-progress",
                                    gson.toJson(
                                        mapOf(
                                            "filename" to rawFilename,
                                            "progress" to progress,
                                            "loaded" to downloaded,
                                            "total" to if (totalBytes > 0) totalBytes else downloaded,
                                            "path" to "",
                                            "status" to "downloading",
                                            "songInfo" to songInfo
                                        )
                                    )
                                )
                            }
                        }
                        output.flush()
                    }
                }

                if (downloaded <= 0L) {
                    throw IllegalStateException("下载内容为空")
                }
                if (totalBytes >= 0L && downloaded != totalBytes) {
                    throw IllegalStateException("下载流提前中断 ($downloaded/$totalBytes)")
                }

                var audioValid = false
                val metadata = MediaMetadataRetriever()
                try {
                    metadata.setDataSource(tempFile.absolutePath)
                    val hasAudio = metadata.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_AUDIO) == "yes"
                    val duration = metadata.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0L
                    val expected = songInfo?.get("dt")?.takeIf { it.isJsonPrimitive }?.asString?.toLongOrNull() ?: 0L
                    val podcast = songInfo?.get("isPodcast")?.takeIf { it.isJsonPrimitive }?.asBoolean == true
                    audioValid = acceptsAudio(hasAudio, duration, expected, podcast)
                } catch (_: Exception) {
                    audioValid = false
                } finally {
                    runCatching { metadata.release() }
                }
                if (!audioValid && allowContainerHeaderFallback && hasValidAudioContainerHeader(tempFile, ext)) {
                    audioValid = true
                }
                check(audioValid) { "下载的音频无效或为试听片段" }

                val targetFile = synchronized(indexLock) {
                    val destination = uniqueTarget(requestedFile)
                    // 先独占创建目标，原子替换只针对本次下载的空占位文件。
                    Files.createFile(destination.toPath())
                    try {
                        try {
                            Files.move(
                                tempFile.toPath(),
                                destination.toPath(),
                                StandardCopyOption.ATOMIC_MOVE,
                                StandardCopyOption.REPLACE_EXISTING
                            )
                        } catch (_: AtomicMoveNotSupportedException) {
                            Files.delete(destination.toPath())
                            Files.move(tempFile.toPath(), destination.toPath(), StandardCopyOption.REPLACE_EXISTING)
                        }
                    } catch (failure: Exception) {
                        if (destination.length() == 0L) destination.delete()
                        throw failure
                    }
                    saveRecord(buildDownloadRecord(destination.nameWithoutExtension, destination, songInfo))
                    destination
                }
                runCatching { exportCopyToPublicMusic(targetFile, ext) }

                eventEmitter(
                    "music-download-progress",
                    gson.toJson(
                        mapOf(
                            "filename" to rawFilename,
                            "progress" to 100.0,
                            "loaded" to targetFile.length(),
                            "total" to targetFile.length(),
                            "path" to targetFile.absolutePath,
                            "status" to "completed",
                            "songInfo" to songInfo
                        )
                    )
                )
                eventEmitter(
                    "music-download-complete",
                    gson.toJson(
                        mapOf(
                            "success" to true,
                            "filename" to rawFilename,
                            "path" to targetFile.absolutePath,
                            "size" to targetFile.length(),
                            "songInfo" to songInfo
                        )
                    )
                )
            }
        } catch (e: Exception) {
            Log.e(TAG, "Download failed for $rawFilename: ${e.message}")
            emitError(rawFilename, e.message ?: "下载失败", songInfo)
        } finally {
            runCatching { partFile?.takeIf { it.exists() }?.delete() }
        }
    }

    private fun exportCopyToPublicMusic(sourceFile: File, ext: String) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val mime = when (ext.lowercase()) {
                "flac" -> "audio/flac"
                "wav" -> "audio/wav"
                "m4a", "aac" -> "audio/mp4"
                "ogg", "oga" -> "audio/ogg"
                "opus" -> "audio/opus"
                else -> "audio/mpeg"
            }
            val values = ContentValues().apply {
                put(MediaStore.Audio.Media.DISPLAY_NAME, sourceFile.name)
                put(MediaStore.Audio.Media.MIME_TYPE, mime)
                put(MediaStore.Audio.Media.RELATIVE_PATH, "${Environment.DIRECTORY_MUSIC}/AlgerMusicPlayer")
                put(MediaStore.Audio.Media.IS_PENDING, 1)
            }
            val uri = context.contentResolver.insert(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, values) ?: return
            context.contentResolver.openOutputStream(uri)?.use { out ->
                sourceFile.inputStream().use { it.copyTo(out) }
            }
            values.clear()
            values.put(MediaStore.Audio.Media.IS_PENDING, 0)
            context.contentResolver.update(uri, values, null, null)
        } else {
            MediaScannerConnection.scanFile(context, arrayOf(sourceFile.absolutePath), null, null)
        }
    }

    fun saveLyricFile(filename: String, lrcContent: String): JsonObject {
        return try {
            val safe = sanitizeFilename(filename)
            val lrcFile = File(getDownloadDir(), "$safe.lrc")
            lrcFile.writeText(lrcContent, Charsets.UTF_8)
            JsonObject().apply {
                addProperty("success", true)
                addProperty("path", lrcFile.absolutePath)
            }
        } catch (e: Exception) {
            JsonObject().apply {
                addProperty("success", false)
                addProperty("error", e.message ?: "保存失败")
            }
        }
    }

    fun saveTextFile(filename: String, content: String): JsonObject {
        return try {
            val rawBase = filename.trim().ifEmpty { "xiaopang-music-backup.json" }
            val sanitized = sanitizeFilename(rawBase).trim('.').ifBlank { "xiaopang-music-backup.json" }
            val lower = sanitized.lowercase()
            val safe = if (lower.endsWith(".json") || lower.endsWith(".txt")) {
                sanitized
            } else {
                "$sanitized.json"
            }
            val backupDir = File(getDownloadDir(), "Backups").apply { mkdirs() }
            val outFile = File(backupDir, safe)
            outFile.writeText(content, Charsets.UTF_8)
            JsonObject().apply {
                addProperty("success", true)
                addProperty("path", outFile.absolutePath)
            }
        } catch (e: Exception) {
            JsonObject().apply {
                addProperty("success", false)
                addProperty("error", e.message ?: "保存失败")
            }
        }
    }

    /**
     * 将前端 Canvas 导出的 Base64 PNG 听歌报告图片保存至系统相册（Pictures/XiaoPangNaiwaMusic）
     */
    fun saveImageToGallery(filename: String, base64Data: String): JsonObject {
        return try {
            val pureBase64 = base64Data.substringAfter("base64,", base64Data).trim()
            if (pureBase64.isEmpty()) {
                return JsonObject().apply {
                    addProperty("success", false)
                    addProperty("error", "图片内容为空")
                }
            }
            val bytes = Base64.decode(pureBase64, Base64.DEFAULT)
            if (bytes.isEmpty() || bytes.size > 12 * 1024 * 1024) {
                return JsonObject().apply {
                    addProperty("success", false)
                    addProperty("error", "图片体积超出限制")
                }
            }
            val safeBase = sanitizeFilename(filename).removeSuffix(".png").ifBlank {
                "xiaopang-listening-report-${System.currentTimeMillis()}"
            }
            val finalName = "$safeBase.png"

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val values = ContentValues().apply {
                    put(MediaStore.Images.Media.DISPLAY_NAME, finalName)
                    put(MediaStore.Images.Media.MIME_TYPE, "image/png")
                    put(MediaStore.Images.Media.RELATIVE_PATH, "${Environment.DIRECTORY_PICTURES}/XiaoPangNaiwaMusic")
                    put(MediaStore.Images.Media.IS_PENDING, 1)
                }
                val resolver = context.contentResolver
                val uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)
                    ?: throw IllegalStateException("无法创建相册图片条目")
                resolver.openOutputStream(uri)?.use { out ->
                    out.write(bytes)
                } ?: throw IllegalStateException("无法写入相册图片流")
                values.clear()
                values.put(MediaStore.Images.Media.IS_PENDING, 0)
                resolver.update(uri, values, null, null)
                JsonObject().apply {
                    addProperty("success", true)
                    addProperty("path", "Pictures/XiaoPangNaiwaMusic/$finalName")
                    addProperty("uri", uri.toString())
                }
            } else {
                val picRoot = context.getExternalFilesDir(Environment.DIRECTORY_PICTURES) ?: getDownloadDir()
                val targetDir = File(picRoot, "XiaoPangNaiwaMusic").apply { if (!exists()) mkdirs() }
                val outFile = File(targetDir, finalName)
                outFile.writeBytes(bytes)
                MediaScannerConnection.scanFile(context, arrayOf(outFile.absolutePath), arrayOf("image/png"), null)
                JsonObject().apply {
                    addProperty("success", true)
                    addProperty("path", outFile.absolutePath)
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "saveImageToGallery failed: ${e.message}", e)
            JsonObject().apply {
                addProperty("success", false)
                addProperty("error", e.message ?: "保存图片失败")
            }
        }
    }

    fun getDownloadedSongIds(): Set<String> {
        val ids = LinkedHashSet<String>()
        val list = getDownloadedList()
        for (el in list) {
            val obj = el.asJsonObject
            val idEl = obj.get("id")
            if (idEl != null && !idEl.isJsonNull) {
                val raw = idEl.asString.trim()
                if (raw.isNotEmpty()) ids.add(raw)
            }
        }
        return ids
    }

    fun getDownloadedList(): JsonArray {
        synchronized(indexLock) {
            val raw = loadIndexArray()
            val valid = JsonArray()
            for (el in raw) {
                val obj = el.asJsonObject
                val p = obj.get("path")?.asString ?: continue
                if (File(p).exists()) {
                    valid.add(obj)
                }
            }
            return valid
        }
    }

    fun deleteDownloaded(path: String): Boolean {
        synchronized(indexLock) {
            val file = File(path)
            if (!isInsideDownloadDir(file)) {
                Log.w(TAG, "Blocked out-of-bounds delete attempt: $path")
                return false
            }
            val deleted = if (file.exists()) file.delete() else true
            val arr = loadIndexArray()
            val next = JsonArray()
            for (el in arr) {
                if (el.asJsonObject.get("path")?.asString != path) {
                    next.add(el)
                }
            }
            writeIndexArray(next)
            return deleted
        }
    }

    fun clearDownloaded(): Boolean = synchronized(indexLock) {
        runCatching { writeIndexArray(JsonArray()) }.isSuccess
    }

    private fun saveRecord(record: JsonObject) {
        synchronized(indexLock) {
            val arr = loadIndexArray()
            val path = record.get("path")?.asString
            val next = JsonArray()
            next.add(record)
            for (el in arr) {
                if (el.asJsonObject.get("path")?.asString != path) {
                    next.add(el)
                }
            }
            writeIndexArray(next)
        }
    }

    private fun loadIndexArray(): JsonArray {
        val f = getIndexFile()
        if (!f.exists()) return JsonArray()
        return JsonParser.parseString(f.readText(Charsets.UTF_8)).asJsonArray
    }

    private fun writeIndexArray(arr: JsonArray) {
        replaceIndex(getIndexFile(), arr)
    }

    private fun emitError(filename: String, errorMsg: String, songInfo: JsonObject? = null) {
        val map = LinkedHashMap<String, Any>()
        map["success"] = false
        map["filename"] = filename
        map["error"] = errorMsg
        if (songInfo != null) {
            map["songInfo"] = songInfo
        }
        val payload = gson.toJson(map)
        eventEmitter("music-download-complete", payload)
        eventEmitter("music-download-error", payload)
    }

    private fun sanitizeFilename(name: String): String {
        return name.replace(Regex("[\\\\/:*?\"<>|]"), "_").trim().take(120).ifEmpty { "song" }
    }

    internal fun resolveExt(url: String, hint: String?, responseMime: String? = null): String {
        val cleanHint = hint?.lowercase()?.removePrefix(".")
        if (cleanHint in listOf("mp3", "flac", "m4a", "aac", "ogg", "oga", "opus", "wav")) return cleanHint!!
        resolveExtFromMime(responseMime)?.let { return it }
        val lower = url.substringBefore("?").lowercase()
        return when {
            lower.endsWith(".flac") -> "flac"
            lower.endsWith(".m4a") -> "m4a"
            lower.endsWith(".aac") -> "aac"
            lower.endsWith(".ogg") -> "ogg"
            lower.endsWith(".oga") -> "oga"
            lower.endsWith(".opus") -> "opus"
            lower.endsWith(".wav") -> "wav"
            else -> "mp3"
        }
    }
}
