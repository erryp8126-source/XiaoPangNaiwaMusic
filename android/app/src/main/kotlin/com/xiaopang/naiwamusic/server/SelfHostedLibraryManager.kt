package com.xiaopang.naiwamusic.server

import android.content.Context
import android.content.SharedPreferences
import android.util.Base64
import com.google.gson.Gson
import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.xiaopang.naiwamusic.config.SecureCredentialStore
import okhttp3.Dns
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.ResponseBody
import org.w3c.dom.Element
import org.xml.sax.EntityResolver
import org.xml.sax.InputSource
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.FilterInputStream
import java.io.IOException
import java.io.InputStream
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketAddress
import java.net.URI
import java.net.URLEncoder
import java.net.UnknownHostException
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Locale
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.SocketFactory
import javax.xml.XMLConstants
import javax.xml.parsers.DocumentBuilderFactory

/**
 * 个人自托管曲库管理器（OpenSubsonic / Navidrome + WebDAV）
 * 安全边界：
 * 1. 服务器密码 / API 口令仅存入 Android Keystore 加密存储（SecureCredentialStore），绝不回显给前端、不进日志、不进流 URL
 * 2. 默认强制公网 HTTPS + 公网 IP 校验；仅当用户显式开启 allowLanHttp 时，放行 RFC1918 局域网（10/8、172.16/12、192.168/16）HTTP
 * 3. 永远拒绝回环（127/8、::1）、0.0.0.0/8、链路本地与云元数据（169.254/16、fe80::/10）、组播及 URL 内嵌 userinfo
 * 4. 禁止自动重定向，拒绝跨主机重定向，XML 解析严格禁用 DOCTYPE / 外部实体（防 XXE）
 */
class SelfHostedLibraryManager internal constructor(
    private val configStore: ConfigStore,
    private val secretStore: SecretStore,
    private val httpExecutor: ((Request, Boolean) -> Response)? = null,
    private val dnsResolver: (String) -> List<InetAddress> = { InetAddress.getAllByName(it).toList() },
    private val saltGenerator: () -> String = { defaultRandomSalt() }
) {
    constructor(context: Context) : this(
        configStore = PrefsConfigStore(context.applicationContext),
        secretStore = KeystoreSecretStore(
            SecureCredentialStore(context.applicationContext, SELFHOSTED_SECRETS_PREFS_NAME)
        )
    )

    internal interface ConfigStore {
        fun loadServers(): List<SelfHostedServerConfig>
        fun saveServers(servers: List<SelfHostedServerConfig>)
    }

    internal interface SecretStore {
        fun setSecret(key: String, value: String): Boolean
        fun getSecret(key: String): String
        fun removeSecret(key: String): Boolean
    }

    private class PrefsConfigStore(context: Context) : ConfigStore {
        private val prefs: SharedPreferences =
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        private val gson = Gson()

        override fun loadServers(): List<SelfHostedServerConfig> {
            val raw = prefs.getString(KEY_SERVERS, null) ?: return emptyList()
            val arr = runCatching { JsonParser.parseString(raw).asJsonArray }.getOrNull() ?: return emptyList()
            val list = ArrayList<SelfHostedServerConfig>(arr.size())
            for (el in arr) {
                val obj = runCatching { el.asJsonObject }.getOrNull() ?: continue
                val id = obj.get("id")?.takeIf { !it.isJsonNull }?.asString?.trim().orEmpty()
                val name = obj.get("name")?.takeIf { !it.isJsonNull }?.asString?.trim().orEmpty()
                val type = obj.get("type")?.takeIf { !it.isJsonNull }?.asString?.trim()?.lowercase(Locale.ROOT).orEmpty()
                val baseUrl = obj.get("baseUrl")?.takeIf { !it.isJsonNull }?.asString?.trim().orEmpty()
                val username = obj.get("username")?.takeIf { !it.isJsonNull }?.asString?.trim().orEmpty()
                val rootPath = obj.get("rootPath")?.takeIf { !it.isJsonNull }?.asString?.trim().orEmpty().ifEmpty { "/" }
                val allowLanHttp = obj.get("allowLanHttp")?.takeIf { !it.isJsonNull }?.asBoolean == true
                if (SERVER_ID_REGEX.matches(id) && (type == TYPE_SUBSONIC || type == TYPE_WEBDAV) && baseUrl.isNotEmpty()) {
                    list.add(
                        SelfHostedServerConfig(
                            id = id,
                            name = name.ifEmpty { if (type == TYPE_SUBSONIC) "Navidrome" else "WebDAV" },
                            type = type,
                            baseUrl = baseUrl.trimEnd('/'),
                            username = username,
                            rootPath = normalizeWebDavPath(rootPath),
                            allowLanHttp = allowLanHttp
                        )
                    )
                }
            }
            return list.take(MAX_SERVERS)
        }

        override fun saveServers(servers: List<SelfHostedServerConfig>) {
            prefs.edit().putString(KEY_SERVERS, gson.toJson(servers.take(MAX_SERVERS))).apply()
        }
    }

    private class KeystoreSecretStore(private val store: SecureCredentialStore) : SecretStore {
        override fun setSecret(key: String, value: String): Boolean = store.setSecret(key, value)
        override fun getSecret(key: String): String = store.getSecret(key)
        override fun removeSecret(key: String): Boolean = store.removeSecret(key)
    }

    data class SelfHostedServerConfig(
        val id: String,
        val name: String,
        val type: String,
        val baseUrl: String,
        val username: String,
        val rootPath: String = "/",
        val allowLanHttp: Boolean = false
    )

    data class SelfHostedFolder(
        val name: String,
        val path: String
    )

    data class SelfHostedPlaylist(
        val id: String,
        val name: String,
        val songCount: Int,
        val coverId: String = ""
    )

    data class SelfHostedAlbum(
        val id: String,
        val name: String,
        val artist: String,
        val songCount: Int,
        val year: Int = 0,
        val coverId: String = ""
    )

    data class SelfHostedArtist(
        val id: String,
        val name: String,
        val albumCount: Int,
        val coverId: String = ""
    )

    data class SelfHostedTrack(
        val itemId: String,
        val title: String,
        val artist: String,
        val album: String,
        val durationMs: Long,
        val sizeBytes: Long,
        val suffix: String,
        val bitRateKbps: Int,
        val coverId: String
    )

    data class WebDavBrowseResult(
        val currentPath: String,
        val parentPath: String?,
        val folders: List<SelfHostedFolder>,
        val tracks: List<SelfHostedTrack>
    )

    data class ProxiedStream(
        val statusCode: Int,
        val contentType: String,
        val contentLength: Long,
        val contentRange: String?,
        val acceptRanges: String?,
        val stream: InputStream,
        val onClose: () -> Unit
    )

    companion object {
        private const val PREFS_NAME = "alger_selfhosted_library_v1"
        private const val SELFHOSTED_SECRETS_PREFS_NAME = "alger_selfhosted_secure_secrets"
        private const val KEY_SERVERS = "servers_json"
        private const val SECRET_KEY_PREFIX = "sh_lib_secret_"
        const val TYPE_SUBSONIC = "subsonic"
        const val TYPE_WEBDAV = "webdav"
        const val MAX_SERVERS = 4
        private const val MAX_COVER_BYTES = 2 * 1024 * 1024
        private const val MAX_TEXT_BODY_BYTES = 4 * 1024 * 1024
        private const val SUBSONIC_API_VERSION = "1.16.1"
        private const val SUBSONIC_CLIENT_NAME = "XiaoPangNaiwaMusic"
        private const val PROPFIND_BODY =
            """<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:displayname/><d:resourcetype/><d:getcontentlength/><d:getcontenttype/></d:prop></d:propfind>"""

        private val SERVER_ID_REGEX = Regex("^[a-z0-9_-]{4,24}$")
        private val AUTHORITY_USERINFO_REGEX = Regex("""^[a-zA-Z][a-zA-Z0-9+.-]*://[^/?#]*@""")
        private val CANONICAL_IPV4_REGEX = Regex("""^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$""")
        private val NUMERIC_OR_HEX_LABEL_REGEX = Regex("""^(?:\d+|0[xX][0-9a-fA-F]+)$""")
        private val SINGLE_BYTE_RANGE_REGEX = Regex("""^bytes=(?:\d+-\d*|\d*-\d+)$""")
        private val XML_DOCTYPE_OR_ENTITY_REGEX = Regex("""<!(?:DOCTYPE|ENTITY)\b""", RegexOption.IGNORE_CASE)
        private val BLOCKED_HOSTNAMES = setOf("localhost", "localhost.localdomain")
        private val BLOCKED_HOST_SUFFIXES = setOf(".local", ".internal", ".localhost")
        private val AUDIO_EXTS = setOf("mp3", "flac", "m4a", "aac", "ogg", "oga", "opus", "wav")
        private val ALLOWED_COVER_MIMES = setOf("image/jpeg", "image/jpg", "image/png", "image/webp", "image/gif")
        private val LEADING_TRACK_NUM_REGEX = Regex("""^\s*(?:\d{1,3}\s*[-._、)\]]\s*)+""")

        private fun JsonObject.objOrNull(key: String): JsonObject? =
            get(key)?.takeIf { !it.isJsonNull && it.isJsonObject }?.asJsonObject

        private fun JsonObject.arrOrNull(key: String): JsonArray? =
            get(key)?.takeIf { !it.isJsonNull && it.isJsonArray }?.asJsonArray

        private fun JsonObject.strOrEmpty(key: String): String =
            get(key)?.takeIf { !it.isJsonNull && it.isJsonPrimitive }?.asString?.trim().orEmpty()

        private fun JsonObject.intOrZero(key: String): Int =
            get(key)?.takeIf { !it.isJsonNull && it.isJsonPrimitive }?.asString?.trim()?.toDoubleOrNull()?.toInt() ?: 0

        private fun JsonObject.longOrZero(key: String): Long =
            get(key)?.takeIf { !it.isJsonNull && it.isJsonPrimitive }?.asString?.trim()?.toDoubleOrNull()?.toLong() ?: 0L

        internal fun readBoundedBytes(body: ResponseBody, maxBytes: Int): ByteArray? {
            val declared = body.contentLength()
            if (declared > maxBytes.toLong()) return null
            val out = ByteArrayOutputStream(minOf(if (declared > 0) declared.toInt() else 8192, maxBytes))
            val buf = ByteArray(8192)
            var total = 0
            body.byteStream().use { input ->
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    total += n
                    if (total > maxBytes) return null
                    out.write(buf, 0, n)
                }
            }
            return out.toByteArray()
        }

        internal fun readBoundedString(body: ResponseBody, maxBytes: Int = MAX_TEXT_BODY_BYTES): String? {
            val bytes = readBoundedBytes(body, maxBytes) ?: return null
            return String(bytes, Charsets.UTF_8)
        }

        internal fun decodeUriPathPercent(raw: String): String {
            if (!raw.contains('%')) return raw
            val out = ByteArrayOutputStream(raw.length)
            var i = 0
            while (i < raw.length) {
                val ch = raw[i]
                if (ch == '%' && i + 2 < raw.length) {
                    val hi = Character.digit(raw[i + 1], 16)
                    val lo = Character.digit(raw[i + 2], 16)
                    if (hi >= 0 && lo >= 0) {
                        out.write((hi shl 4) or lo)
                        i += 3
                        continue
                    }
                }
                val encodedChar = ch.toString().toByteArray(Charsets.UTF_8)
                out.write(encodedChar)
                i++
            }
            return String(out.toByteArray(), Charsets.UTF_8)
        }

        internal fun sameServerOrigin(a: URI, b: URI): Boolean {
            val schemeA = a.scheme?.lowercase(Locale.ROOT).orEmpty()
            val schemeB = b.scheme?.lowercase(Locale.ROOT).orEmpty()
            val hostA = a.host?.lowercase(Locale.ROOT)?.trim()?.trimEnd('.').orEmpty()
            val hostB = b.host?.lowercase(Locale.ROOT)?.trim()?.trimEnd('.').orEmpty()
            val portA = if (a.port > 0) a.port else if (schemeA == "https") 443 else 80
            val portB = if (b.port > 0) b.port else if (schemeB == "https") 443 else 80
            return schemeA.isNotEmpty() && schemeA == schemeB && hostA == hostB && portA == portB
        }

        internal fun secretKeyFor(serverId: String): String = "$SECRET_KEY_PREFIX$serverId"

        internal fun defaultRandomSalt(): String {
            val chars = "abcdefghijklmnopqrstuvwxyz0123456789"
            val rnd = SecureRandom()
            return buildString(12) {
                repeat(12) { append(chars[rnd.nextInt(chars.length)]) }
            }
        }

        internal fun md5Hex(input: String): String {
            val digest = MessageDigest.getInstance("MD5").digest(input.toByteArray(Charsets.UTF_8))
            return digest.joinToString("") { "%02x".format(it) }
        }

        internal fun isPrivateRfc1918Ipv4(addr: InetAddress): Boolean {
            if (addr !is Inet4Address) return false
            val b = addr.address
            if (b.size != 4) return false
            val b0 = b[0].toInt() and 0xFF
            val b1 = b[1].toInt() and 0xFF
            // 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
            return b0 == 10 || (b0 == 172 && b1 in 16..31) || (b0 == 192 && b1 == 168)
        }

        internal fun isAllowedTargetAddress(addr: InetAddress, allowLanHttp: Boolean): Boolean {
            // 永远阻止回环、未指定地址、链路本地（含 169.254.169.254）、组播及 IPv6 ULA/link-local
            if (addr.isLoopbackAddress ||
                addr.isAnyLocalAddress ||
                addr.isLinkLocalAddress ||
                addr.isMulticastAddress
            ) {
                return false
            }
            if (SafeHttpGuard.isPublicAddress(addr)) return true
            if (allowLanHttp && isPrivateRfc1918Ipv4(addr)) return true
            return false
        }

        private fun parseCanonicalIpv4OrNull(host: String): InetAddress? {
            if (!CANONICAL_IPV4_REGEX.matches(host)) return null
            val parts = host.split('.')
            if (parts.size != 4) return null
            val bytes = ByteArray(4)
            for (i in 0 until 4) {
                val n = parts[i].toIntOrNull() ?: return null
                if (n !in 0..255) return null
                bytes[i] = n.toByte()
            }
            return runCatching { InetAddress.getByAddress(bytes) }.getOrNull()
        }

        internal fun validateServerUrlSyntax(rawUrl: String, allowLanHttp: Boolean): URI? {
            val trimmed = rawUrl.trim()
            if (trimmed.isEmpty() || trimmed.length > 512) return null
            if (AUTHORITY_USERINFO_REGEX.containsMatchIn(trimmed)) return null
            val httpUrl = trimmed.toHttpUrlOrNull() ?: return null
            if (httpUrl.username.isNotEmpty() || httpUrl.password.isNotEmpty()) return null
            if (httpUrl.encodedQuery != null || httpUrl.encodedFragment != null) return null
            val parsed = runCatching { URI(trimmed) }.getOrNull() ?: return null
            if (parsed.rawUserInfo != null || parsed.rawQuery != null || parsed.rawFragment != null) return null
            val scheme = httpUrl.scheme.lowercase(Locale.ROOT)
            if (scheme != "https" && !(allowLanHttp && scheme == "http")) return null
            val rawHost = (parsed.host ?: httpUrl.host).lowercase(Locale.ROOT).trim().trimEnd('.')
            if (rawHost.isEmpty()) return null
            if (rawHost in BLOCKED_HOSTNAMES || BLOCKED_HOST_SUFFIXES.any { rawHost.endsWith(it) }) return null

            val cleanLiteral = rawHost.removePrefix("[").removeSuffix("]")
            val isIpv6Literal = cleanLiteral.contains(':')
            val canonicalIpv4 = parseCanonicalIpv4OrNull(cleanLiteral)
            val labels = cleanLiteral.split('.').filter { it.isNotEmpty() }

            if (isIpv6Literal) {
                val addrs = runCatching { InetAddress.getAllByName(cleanLiteral) }.getOrNull() ?: return null
                if (addrs.isEmpty()) return null
                if (scheme == "http") return null
                if (addrs.any { !isAllowedTargetAddress(it, allowLanHttp) }) return null
            } else if (canonicalIpv4 != null) {
                if (scheme == "http") {
                    if (!allowLanHttp || !isPrivateRfc1918Ipv4(canonicalIpv4)) return null
                } else {
                    if (!isAllowedTargetAddress(canonicalIpv4, allowLanHttp)) return null
                }
            } else {
                // 公网或域名地址强制要求 HTTPS；明文 HTTP 仅允许已显式放行的 RFC1918 规范 IPv4 字面量
                if (scheme == "http") return null
                // 拒绝一切非规范数字/八进制/十六进制 IPv4 字面量（如 2130706433、0177.0.0.1、0x7f.0.0.1）
                if (labels.isEmpty() || labels.all { NUMERIC_OR_HEX_LABEL_REGEX.matches(it) }) {
                    return null
                }
                // 域名必须至少包含两段且顶级域含字母，防止纯数字伪造或 OkHttp RouteSelector 跳过 DNS 校验
                val tld = labels.last()
                if (labels.size < 2 || !tld.any { it in 'a'..'z' }) {
                    return null
                }
                // 同时检查 OkHttp 归一化后的 host 与原始 host 一致
                val okHost = httpUrl.host.lowercase(Locale.ROOT).trimEnd('.')
                if (okHost != cleanLiteral) return null
            }
            return parsed
        }

        internal fun normalizeWebDavPathOrNull(rawPath: String?): String? {
            if (rawPath == null) return "/"
            val s = rawPath.trim()
            if (s.isEmpty() || s == "/") return "/"
            if (s.contains('\\') || s.any { it.code < 0x20 }) return null
            val segments = s.split('/').filter { it.isNotEmpty() }
            if (segments.any { it == "." || it == ".." }) {
                return null
            }
            return "/" + segments.joinToString("/")
        }

        internal fun normalizeWebDavPath(rawPath: String?): String =
            normalizeWebDavPathOrNull(rawPath) ?: "/"

        internal fun parentWebDavPath(currentPath: String, rootPath: String): String? {
            val normCur = normalizeWebDavPathOrNull(currentPath) ?: return null
            val normRoot = normalizeWebDavPath(rootPath)
            if (normCur == normRoot || normCur == "/") return null
            if (normRoot != "/" && !normCur.startsWith("$normRoot/")) return null
            val lastSlash = normCur.lastIndexOf('/')
            val parent = if (lastSlash <= 0) "/" else normCur.substring(0, lastSlash)
            return if (normRoot != "/" && parent.length < normRoot.length) normRoot else parent
        }

        internal fun isWithinWebDavRoot(path: String, rootPath: String): Boolean {
            val normPath = normalizeWebDavPathOrNull(path) ?: return false
            val normRoot = normalizeWebDavPath(rootPath)
            if (normRoot == "/") return true
            return normPath == normRoot || normPath.startsWith("$normRoot/")
        }

        internal fun buildSubsonicAuthQuery(
            username: String,
            password: String,
            salt: String
        ): String {
            val token = md5Hex(password + salt)
            return "u=${enc(username)}&t=${enc(token)}&s=${enc(salt)}&v=$SUBSONIC_API_VERSION&c=$SUBSONIC_CLIENT_NAME&f=json"
        }

        internal fun buildBasicAuthHeader(username: String, password: String): String {
            val raw = "$username:$password".toByteArray(Charsets.UTF_8)
            val encoded = runCatching {
                Base64.encodeToString(raw, Base64.NO_WRAP)
            }.getOrElse {
                java.util.Base64.getEncoder().encodeToString(raw)
            }
            return "Basic $encoded"
        }

        internal fun parseAudioFilenameMeta(filename: String): Pair<String, String> {
            val dotIdx = filename.lastIndexOf('.')
            val base = if (dotIdx > 0) filename.substring(0, dotIdx) else filename
            val stripped = LEADING_TRACK_NUM_REGEX.replace(base, "").trim().ifEmpty { base.trim() }
            val dashIdx = stripped.indexOf(" - ")
            if (dashIdx > 0 && dashIdx + 3 < stripped.length) {
                val left = stripped.substring(0, dashIdx).trim()
                val right = stripped.substring(dashIdx + 3).trim()
                if (left.isNotEmpty() && right.isNotEmpty()) {
                    return right to left
                }
            }
            return stripped to ""
        }

        internal fun parseSubsonicError(rawJson: String): Pair<Int, String>? {
            val root = runCatching { JsonParser.parseString(rawJson) }
                .getOrNull()?.takeIf { it.isJsonObject }?.asJsonObject ?: return null
            val sub = root.objOrNull("subsonic-response") ?: return null
            if (sub.strOrEmpty("status") == "ok") return null
            val errObj = sub.objOrNull("error")
            val code = errObj?.intOrZero("code") ?: 0
            val msg = errObj?.strOrEmpty("message").orEmpty().ifEmpty { "服务返回失败状态" }
            return code to msg
        }

        internal fun isValidSubsonicOkEnvelope(rawJson: String): Boolean {
            val root = runCatching { JsonParser.parseString(rawJson) }
                .getOrNull()?.takeIf { it.isJsonObject }?.asJsonObject ?: return false
            val sub = root.objOrNull("subsonic-response") ?: return false
            return sub.strOrEmpty("status") == "ok"
        }

        internal fun isSubsonicAuthErrorCode(code: Int): Boolean =
            code in setOf(40, 41, 42, 43, 44, 50)

        internal fun parseSubsonicTrackList(rawJson: String): List<SelfHostedTrack> {
            val root = runCatching { JsonParser.parseString(rawJson) }
                .getOrNull()?.takeIf { it.isJsonObject }?.asJsonObject ?: return emptyList()
            val sub = root.objOrNull("subsonic-response") ?: return emptyList()
            if (sub.strOrEmpty("status") != "ok") return emptyList()

            val songArray = sub.objOrNull("randomSongs")?.arrOrNull("song")
                ?: sub.objOrNull("searchResult3")?.arrOrNull("song")
                ?: sub.objOrNull("playlist")?.arrOrNull("entry")
                ?: sub.objOrNull("album")?.arrOrNull("song")
                ?: return emptyList()

            val out = ArrayList<SelfHostedTrack>(songArray.size())
            for (el in songArray) {
                val o = el?.takeIf { it.isJsonObject }?.asJsonObject ?: continue
                val id = o.strOrEmpty("id")
                val title = o.strOrEmpty("title")
                if (id.isEmpty() || title.isEmpty()) continue
                val artist = o.strOrEmpty("artist")
                val album = o.strOrEmpty("album")
                val durationSec = o.longOrZero("duration")
                val size = o.longOrZero("size")
                val suffix = o.strOrEmpty("suffix").lowercase(Locale.ROOT)
                val bitRate = o.intOrZero("bitRate")
                val coverId = o.strOrEmpty("coverArt")
                out.add(
                    SelfHostedTrack(
                        itemId = id,
                        title = title,
                        artist = artist.ifEmpty { "未知歌手" },
                        album = album,
                        durationMs = (durationSec * 1000L).coerceAtLeast(0L),
                        sizeBytes = size.coerceAtLeast(0L),
                        suffix = suffix,
                        bitRateKbps = bitRate.coerceAtLeast(0),
                        coverId = coverId
                    )
                )
            }
            return out
        }

        internal fun parseSubsonicPlaylists(rawJson: String): List<SelfHostedPlaylist> {
            val root = runCatching { JsonParser.parseString(rawJson) }
                .getOrNull()?.takeIf { it.isJsonObject }?.asJsonObject ?: return emptyList()
            val sub = root.objOrNull("subsonic-response") ?: return emptyList()
            if (sub.strOrEmpty("status") != "ok") return emptyList()
            val arr = sub.objOrNull("playlists")?.arrOrNull("playlist") ?: return emptyList()
            val out = ArrayList<SelfHostedPlaylist>(arr.size())
            for (el in arr) {
                val o = el?.takeIf { it.isJsonObject }?.asJsonObject ?: continue
                val id = o.strOrEmpty("id")
                val name = o.strOrEmpty("name")
                if (id.isEmpty() || name.isEmpty()) continue
                val count = o.intOrZero("songCount")
                val coverId = o.strOrEmpty("coverArt")
                out.add(SelfHostedPlaylist(id = id, name = name, songCount = count.coerceAtLeast(0), coverId = coverId))
            }
            return out
        }

        internal fun parseSubsonicAlbumList(rawJson: String): List<SelfHostedAlbum> {
            val root = runCatching { JsonParser.parseString(rawJson) }
                .getOrNull()?.takeIf { it.isJsonObject }?.asJsonObject ?: return emptyList()
            val sub = root.objOrNull("subsonic-response") ?: return emptyList()
            if (sub.strOrEmpty("status") != "ok") return emptyList()
            val arr = sub.objOrNull("albumList2")?.arrOrNull("album")
                ?: sub.objOrNull("artist")?.arrOrNull("album")
                ?: sub.objOrNull("searchResult3")?.arrOrNull("album")
                ?: return emptyList()
            val out = ArrayList<SelfHostedAlbum>(arr.size())
            for (el in arr) {
                val o = el?.takeIf { it.isJsonObject }?.asJsonObject ?: continue
                val id = o.strOrEmpty("id")
                val name = o.strOrEmpty("name").ifEmpty { o.strOrEmpty("title") }
                if (id.isEmpty() || name.isEmpty()) continue
                val artist = o.strOrEmpty("artist")
                val count = o.intOrZero("songCount")
                val year = o.intOrZero("year")
                val coverId = o.strOrEmpty("coverArt")
                out.add(
                    SelfHostedAlbum(
                        id = id,
                        name = name,
                        artist = artist.ifEmpty { "未知歌手" },
                        songCount = count.coerceAtLeast(0),
                        year = year.coerceAtLeast(0),
                        coverId = coverId
                    )
                )
            }
            return out
        }

        internal fun parseSubsonicArtists(rawJson: String): List<SelfHostedArtist> {
            val root = runCatching { JsonParser.parseString(rawJson) }
                .getOrNull()?.takeIf { it.isJsonObject }?.asJsonObject ?: return emptyList()
            val sub = root.objOrNull("subsonic-response") ?: return emptyList()
            if (sub.strOrEmpty("status") != "ok") return emptyList()
            val indexArr = sub.objOrNull("artists")?.arrOrNull("index") ?: return emptyList()
            val out = ArrayList<SelfHostedArtist>()
            for (idxEl in indexArr) {
                val idxObj = idxEl?.takeIf { it.isJsonObject }?.asJsonObject ?: continue
                val artistArr = idxObj.arrOrNull("artist") ?: continue
                for (aEl in artistArr) {
                    val o = aEl?.takeIf { it.isJsonObject }?.asJsonObject ?: continue
                    val id = o.strOrEmpty("id")
                    val name = o.strOrEmpty("name")
                    if (id.isEmpty() || name.isEmpty()) continue
                    val albumCount = o.intOrZero("albumCount")
                    val coverId = o.strOrEmpty("coverArt")
                    out.add(
                        SelfHostedArtist(
                            id = id,
                            name = name,
                            albumCount = albumCount.coerceAtLeast(0),
                            coverId = coverId
                        )
                    )
                }
            }
            return out.take(200)
        }

        internal fun formatLrcTimestampMs(ms: Long): String {
            val clamped = ms.coerceAtLeast(0L)
            val totalSeconds = clamped / 1000L
            val minutes = totalSeconds / 60L
            val seconds = totalSeconds % 60L
            val centis = (clamped % 1000L) / 10L
            return String.format(Locale.ROOT, "[%02d:%02d.%02d]", minutes, seconds, centis)
        }

        internal fun parseSubsonicStructuredLyrics(rawJson: String): String {
            val root = runCatching { JsonParser.parseString(rawJson) }
                .getOrNull()?.takeIf { it.isJsonObject }?.asJsonObject ?: return ""
            val sub = root.objOrNull("subsonic-response") ?: return ""
            if (sub.strOrEmpty("status") != "ok") return ""
            val list = sub.objOrNull("lyricsList")?.arrOrNull("structuredLyrics") ?: return ""
            if (list.size() == 0) return ""

            // 优先选择带时间戳的 synced 歌词，否则回退纯文本歌词
            val candidates = list.mapNotNull { it?.takeIf { el -> el.isJsonObject }?.asJsonObject }
            val chosen = candidates.firstOrNull {
                it.get("synced")?.takeIf { s -> !s.isJsonNull && s.isJsonPrimitive }?.asBoolean == true
            } ?: candidates.firstOrNull() ?: return ""

            val synced = chosen.get("synced")?.takeIf { !it.isJsonNull && it.isJsonPrimitive }?.asBoolean == true
            val offsetMs = chosen.longOrZero("offset")
            val lines = chosen.arrOrNull("line") ?: return ""
            val sb = StringBuilder()
            for (lineEl in lines) {
                val lo = lineEl?.takeIf { it.isJsonObject }?.asJsonObject ?: continue
                val value = lo.strOrEmpty("value")
                if (value.isEmpty()) continue
                val startMs = lo.get("start")?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                    ?.asString?.trim()?.toDoubleOrNull()?.toLong()
                if (sb.isNotEmpty()) sb.append('\n')
                if (synced && startMs != null) {
                    sb.append(formatLrcTimestampMs((startMs + offsetMs).coerceAtLeast(0L))).append(value)
                } else {
                    sb.append(value)
                }
            }
            return sb.toString().trim()
        }

        internal fun parseSubsonicLegacyLyrics(rawJson: String): String {
            val root = runCatching { JsonParser.parseString(rawJson) }
                .getOrNull()?.takeIf { it.isJsonObject }?.asJsonObject ?: return ""
            val sub = root.objOrNull("subsonic-response") ?: return ""
            if (sub.strOrEmpty("status") != "ok") return ""
            val lyricsEl = sub.get("lyrics")?.takeIf { !it.isJsonNull } ?: return ""
            return when {
                lyricsEl.isJsonPrimitive -> lyricsEl.asString.trim()
                lyricsEl.isJsonObject -> {
                    val obj = lyricsEl.asJsonObject
                    obj.strOrEmpty("value").ifEmpty { obj.strOrEmpty("content") }
                }
                else -> ""
            }
        }

        internal fun parseWebDavPropfindXml(
            xml: String,
            baseUrl: String,
            currentPath: String,
            rootPath: String = "/",
            factoryProvider: () -> DocumentBuilderFactory = { DocumentBuilderFactory.newInstance() }
        ): WebDavBrowseResult {
            val normCurrent = normalizeWebDavPath(currentPath)
            val normRoot = normalizeWebDavPath(rootPath)
            val rawBasePath = runCatching { URI(baseUrl).rawPath.orEmpty() }.getOrDefault("")
            val decodedBasePath = decodeUriPathPercent(rawBasePath).trimEnd('/')
            val fullCurrentComparable = (decodedBasePath + if (normCurrent == "/") "" else normCurrent).trimEnd('/').ifEmpty { "/" }

            if (XML_DOCTYPE_OR_ENTITY_REGEX.containsMatchIn(xml)) {
                return WebDavBrowseResult(
                    currentPath = normCurrent,
                    parentPath = parentWebDavPath(normCurrent, normRoot),
                    folders = emptyList(),
                    tracks = emptyList()
                )
            }

            // Android Harmony DocumentBuilderFactoryImpl 在 setXIncludeAware(false) 会抛 UnsupportedOperationException，
            // 必须逐项 runCatching 容错，同时由前置正则 + 抛错 EntityResolver 兜底阻断一切 DOCTYPE/XXE。
            val dbf = factoryProvider().apply {
                isNamespaceAware = true
                runCatching { setFeature(XMLConstants.FEATURE_SECURE_PROCESSING, true) }
                runCatching { setFeature("http://apache.org/xml/features/disallow-doctype-decl", true) }
                runCatching { setFeature("http://xml.org/sax/features/external-general-entities", false) }
                runCatching { setFeature("http://xml.org/sax/features/external-parameter-entities", false) }
                runCatching { setFeature("http://apache.org/xml/features/nonvalidating/load-external-dtd", false) }
                runCatching { isXIncludeAware = false }
                runCatching { isExpandEntityReferences = false }
            }

            val doc = runCatching {
                val builder = dbf.newDocumentBuilder()
                builder.setEntityResolver(EntityResolver { _, _ ->
                    throw SecurityException("External XML entities are forbidden")
                })
                builder.parse(InputSource(ByteArrayInputStream(xml.toByteArray(Charsets.UTF_8))))
            }.getOrNull() ?: return WebDavBrowseResult(
                currentPath = normCurrent,
                parentPath = parentWebDavPath(normCurrent, normRoot),
                folders = emptyList(),
                tracks = emptyList()
            )

            val responses = doc.getElementsByTagNameNS("*", "response")
            val folders = ArrayList<SelfHostedFolder>()
            val tracks = ArrayList<SelfHostedTrack>()

            for (i in 0 until responses.length) {
                val respEl = responses.item(i) as? Element ?: continue
                val rawHref = firstChildText(respEl, "href").trim()
                if (rawHref.isEmpty()) continue

                val hrefPathRaw = if (rawHref.startsWith("http://", true) || rawHref.startsWith("https://", true)) {
                    runCatching { URI(rawHref).rawPath.orEmpty() }.getOrDefault("")
                } else {
                    rawHref.substringBefore('?')
                }
                val decodedFullPath = decodeUriPathPercent(hrefPathRaw)
                    .trimEnd('/')
                    .ifEmpty { "/" }

                if (decodedFullPath.equals(fullCurrentComparable, ignoreCase = false)) {
                    continue
                }

                val relPathRaw = if (decodedBasePath.isNotEmpty()) {
                    when {
                        decodedFullPath == decodedBasePath -> "/"
                        decodedFullPath.startsWith("$decodedBasePath/") -> decodedFullPath.removePrefix(decodedBasePath)
                        else -> continue
                    }
                } else {
                    decodedFullPath
                }
                val normItemPath = normalizeWebDavPathOrNull(relPathRaw) ?: continue
                if (normItemPath == normCurrent || normItemPath == "/") continue
                if (!isWithinWebDavRoot(normItemPath, normRoot)) continue

                val isCollection = respEl.getElementsByTagNameNS("*", "collection").length > 0 || rawHref.endsWith("/")
                val hrefLeafName = normItemPath.substringAfterLast('/')
                val displayName = firstChildText(respEl, "displayname").trim()
                val leafName = displayName.ifEmpty { hrefLeafName }.trim()
                if (leafName.isEmpty() || leafName.startsWith(".") || hrefLeafName.startsWith(".")) continue

                if (isCollection) {
                    folders.add(SelfHostedFolder(name = leafName, path = normItemPath))
                } else {
                    // 优先从 href 真实文件名提取扩展名，避免 Nextcloud/NAS displayname 省略扩展名导致误过滤
                    val hrefExt = hrefLeafName.substringAfterLast('.', "").lowercase(Locale.ROOT)
                    val dispExt = leafName.substringAfterLast('.', "").lowercase(Locale.ROOT)
                    val ext = if (hrefExt in AUDIO_EXTS) hrefExt else dispExt
                    if (ext !in AUDIO_EXTS) continue
                    val sizeBytes = firstChildText(respEl, "getcontentlength").trim().toLongOrNull() ?: 0L
                    val metaSource = if (displayName.isNotEmpty()) displayName else hrefLeafName
                    val (title, artist) = parseAudioFilenameMeta(metaSource)
                    val album = normCurrent.substringAfterLast('/').takeIf { it.isNotBlank() }.orEmpty()
                    tracks.add(
                        SelfHostedTrack(
                            itemId = normItemPath,
                            title = title.ifEmpty { leafName },
                            artist = artist.ifEmpty { "WebDAV 曲库" },
                            album = album,
                            durationMs = 0L,
                            sizeBytes = sizeBytes.coerceAtLeast(0L),
                            suffix = ext,
                            bitRateKbps = 0,
                            coverId = ""
                        )
                    )
                }
            }

            return WebDavBrowseResult(
                currentPath = normCurrent,
                parentPath = parentWebDavPath(normCurrent, normRoot),
                folders = folders.sortedBy { it.name.lowercase(Locale.ROOT) },
                tracks = tracks.sortedBy { it.title.lowercase(Locale.ROOT) }
            )
        }

        private fun firstChildText(parent: Element, localName: String): String {
            val nodes = parent.getElementsByTagNameNS("*", localName)
            if (nodes.length == 0) return ""
            return nodes.item(0)?.textContent?.trim().orEmpty()
        }

        internal fun encodeWebDavRelativeUrl(
            baseUrl: String,
            relPath: String,
            trailingSlash: Boolean = false
        ): String {
            val cleanBase = baseUrl.trimEnd('/')
            val normPath = normalizeWebDavPath(relPath)
            if (normPath == "/") return "$cleanBase/"
            val encodedSegments = normPath.trimStart('/')
                .split('/')
                .filter { it.isNotEmpty() }
                .joinToString("/") { seg ->
                    URLEncoder.encode(seg, "UTF-8").replace("+", "%20")
                }
            return if (trailingSlash) "$cleanBase/$encodedSegments/" else "$cleanBase/$encodedSegments"
        }

        internal fun guessAudioMimeForSuffix(suffix: String): String = when (suffix.lowercase(Locale.ROOT)) {
            "flac" -> "audio/flac"
            "wav" -> "audio/wav"
            "ogg", "oga" -> "audio/ogg"
            "m4a", "aac" -> "audio/mp4"
            "opus" -> "audio/opus"
            else -> "audio/mpeg"
        }

        private fun enc(value: String): String = URLEncoder.encode(value, "UTF-8")
    }

    private val gson = Gson()
    private val lock = Any()

    // 复用单个共享 ConnectionPool 与 Dispatcher，避免高频封面/浏览请求重复建池泄露线程
    private val baseHttpClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .followRedirects(false)
        .followSslRedirects(false)
        .build()

    private class SafeValidatingSocketFactory(
        private val delegate: SocketFactory,
        private val scheme: String,
        private val allowLanHttp: Boolean
    ) : SocketFactory() {
        private fun checkAddress(addr: InetAddress) {
            val valid = if (scheme == "http") {
                allowLanHttp && isPrivateRfc1918Ipv4(addr)
            } else {
                isAllowedTargetAddress(addr, allowLanHttp)
            }
            if (!valid) {
                throw IOException("Blocked disallowed destination IP address")
            }
        }

        override fun createSocket(): Socket = object : Socket() {
            override fun connect(endpoint: SocketAddress?) {
                val inet = (endpoint as? InetSocketAddress)?.address
                    ?: throw IOException("Blocked unresolved self-hosted socket endpoint")
                checkAddress(inet)
                super.connect(endpoint)
            }

            override fun connect(endpoint: SocketAddress?, timeout: Int) {
                val inet = (endpoint as? InetSocketAddress)?.address
                    ?: throw IOException("Blocked unresolved self-hosted socket endpoint")
                checkAddress(inet)
                super.connect(endpoint, timeout)
            }
        }

        override fun createSocket(host: String, port: Int): Socket {
            val addr = InetAddress.getByName(host)
            checkAddress(addr)
            return delegate.createSocket(addr, port)
        }

        override fun createSocket(host: String, port: Int, localHost: InetAddress, localPort: Int): Socket {
            val addr = InetAddress.getByName(host)
            checkAddress(addr)
            return delegate.createSocket(addr, port, localHost, localPort)
        }

        override fun createSocket(host: InetAddress, port: Int): Socket {
            checkAddress(host)
            return delegate.createSocket(host, port)
        }

        override fun createSocket(address: InetAddress, port: Int, localAddress: InetAddress, localPort: Int): Socket {
            checkAddress(address)
            return delegate.createSocket(address, port, localAddress, localPort)
        }
    }

    private fun buildClient(serverUri: URI, allowLanHttp: Boolean, readTimeoutSec: Long = 20L): OkHttpClient {
        val expectedHost = serverUri.host.lowercase(Locale.ROOT).trimEnd('.')
        val scheme = serverUri.scheme.lowercase(Locale.ROOT)
        val safeDns = object : Dns {
            override fun lookup(hostname: String): List<InetAddress> {
                val clean = hostname.lowercase(Locale.ROOT).trim().trimEnd('.')
                if (clean != expectedHost) {
                    throw UnknownHostException("Blocked unexpected self-hosted target host: $hostname")
                }
                val resolved = dnsResolver(clean)
                if (resolved.isEmpty()) {
                    throw UnknownHostException("Empty DNS result for self-hosted host: $hostname")
                }
                val valid = if (scheme == "http") {
                    allowLanHttp && resolved.all { isPrivateRfc1918Ipv4(it) }
                } else {
                    resolved.all { isAllowedTargetAddress(it, allowLanHttp) }
                }
                if (!valid) {
                    throw UnknownHostException("Blocked disallowed IP address for self-hosted host: $hostname")
                }
                return resolved
            }
        }
        return baseHttpClient.newBuilder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(readTimeoutSec, TimeUnit.SECONDS)
            .dns(safeDns)
            .socketFactory(SafeValidatingSocketFactory(SocketFactory.getDefault(), scheme, allowLanHttp))
            .followRedirects(false)
            .followSslRedirects(false)
            .build()
    }

    private fun executeRequest(req: Request, serverUri: URI, allowLanHttp: Boolean, readTimeoutSec: Long = 20L): Response {
        val custom = httpExecutor
        if (custom != null) return custom(req, allowLanHttp)
        return buildClient(serverUri, allowLanHttp, readTimeoutSec).newCall(req).execute()
    }

    fun listServersJson(): String {
        val servers = synchronized(lock) { configStore.loadServers() }
        val items = servers.map { s ->
            mapOf(
                "id" to s.id,
                "name" to s.name,
                "type" to s.type,
                "baseUrl" to s.baseUrl,
                "username" to s.username,
                "rootPath" to s.rootPath,
                "allowLanHttp" to s.allowLanHttp,
                "hasSecret" to secretStore.getSecret(secretKeyFor(s.id)).isNotEmpty()
            )
        }
        return gson.toJson(mapOf("code" to 200, "servers" to items))
    }

    fun saveServer(params: Map<String, String>): Pair<Int, String> {
        val type = params["type"]?.trim()?.lowercase(Locale.ROOT).orEmpty()
        if (type != TYPE_SUBSONIC && type != TYPE_WEBDAV) {
            return 400 to gson.toJson(mapOf("code" to 400, "message" to "不支持的曲库类型，仅支持 Navidrome (subsonic) 与 WebDAV"))
        }
        val allowLanHttp = params["allowLanHttp"].let { it == "1" || it.equals("true", ignoreCase = true) }
        val rawUrl = params["baseUrl"]?.trim().orEmpty()
        val parsedUri = validateServerUrlSyntax(rawUrl, allowLanHttp)
            ?: return 400 to gson.toJson(
                mapOf(
                    "code" to 400,
                    "message" to if (allowLanHttp) {
                        "服务器地址无效：公网地址仅支持 HTTPS，HTTP 仅允许 10.x / 172.16-31.x / 192.168.x 局域网地址"
                    } else {
                        "服务器地址无效：请填写 HTTPS 地址（如需连接局域网 HTTP NAS，请勾选「允许局域网 HTTP」）"
                    }
                )
            )
        val cleanUrl = rawUrl.trimEnd('/')
        val username = params["username"]?.trim()?.take(120).orEmpty()
        val password = params["password"].orEmpty()
        val name = params["name"]?.trim()?.take(40).orEmpty()
            .ifEmpty { parsedUri.host ?: if (type == TYPE_SUBSONIC) "Navidrome" else "WebDAV" }
        val rootPath = if (type == TYPE_WEBDAV) normalizeWebDavPath(params["rootPath"]) else "/"

        if (type == TYPE_SUBSONIC && username.isEmpty()) {
            return 400 to gson.toJson(mapOf("code" to 400, "message" to "Navidrome / OpenSubsonic 必须填写用户名"))
        }

        return synchronized(lock) {
            val current = configStore.loadServers().toMutableList()
            val requestedId = params["id"]?.trim()?.lowercase(Locale.ROOT).orEmpty()
            val existingIdx = if (requestedId.isNotEmpty()) current.indexOfFirst { it.id == requestedId } else -1
            if (existingIdx < 0 && current.size >= MAX_SERVERS) {
                return@synchronized 400 to gson.toJson(mapOf("code" to 400, "message" to "最多保存 $MAX_SERVERS 个自托管曲库服务器"))
            }
            val existingCfg = if (existingIdx >= 0) current[existingIdx] else null
            val serverId = existingCfg?.id ?: "sh_${defaultRandomSalt().take(8)}"
            val existingUri = existingCfg?.let { validateServerUrlSyntax(it.baseUrl, it.allowLanHttp) }
            val originAndTypeUnchanged = existingCfg != null &&
                existingCfg.type == type &&
                existingUri != null &&
                sameServerOrigin(existingUri, parsedUri)
            val existingSecret = if (originAndTypeUnchanged) {
                secretStore.getSecret(secretKeyFor(serverId))
            } else {
                ""
            }
            if (type == TYPE_SUBSONIC && password.isEmpty() && existingSecret.isEmpty()) {
                val msg = if (existingCfg != null && !originAndTypeUnchanged) {
                    "修改服务器地址或类型后请重新输入登录密码"
                } else {
                    "请填写 Navidrome 登录密码或口令"
                }
                return@synchronized 400 to gson.toJson(mapOf("code" to 400, "message" to msg))
            }
            if (password.isNotEmpty()) {
                val saved = secretStore.setSecret(secretKeyFor(serverId), password)
                if (!saved) {
                    return@synchronized 500 to gson.toJson(mapOf("code" to 500, "message" to "系统安全存储写入密码失败"))
                }
            } else if (existingCfg != null && !originAndTypeUnchanged) {
                // 更改目标源或协议类型且未提供新密码时，清除旧密码防止凭据串发到新主机
                secretStore.removeSecret(secretKeyFor(serverId))
            }
            val cfg = SelfHostedServerConfig(
                id = serverId,
                name = name,
                type = type,
                baseUrl = cleanUrl,
                username = username,
                rootPath = rootPath,
                allowLanHttp = allowLanHttp
            )
            if (existingIdx >= 0) current[existingIdx] = cfg else current.add(cfg)
            configStore.saveServers(current)
            200 to gson.toJson(
                mapOf(
                    "code" to 200,
                    "message" to "保存成功",
                    "server" to mapOf(
                        "id" to cfg.id,
                        "name" to cfg.name,
                        "type" to cfg.type,
                        "baseUrl" to cfg.baseUrl,
                        "username" to cfg.username,
                        "rootPath" to cfg.rootPath,
                        "allowLanHttp" to cfg.allowLanHttp,
                        "hasSecret" to secretStore.getSecret(secretKeyFor(cfg.id)).isNotEmpty()
                    )
                )
            )
        }
    }

    fun deleteServer(params: Map<String, String>): Pair<Int, String> {
        val id = params["id"]?.trim()?.lowercase(Locale.ROOT).orEmpty()
        if (!SERVER_ID_REGEX.matches(id)) {
            return 400 to gson.toJson(mapOf("code" to 400, "message" to "无效的服务器 ID"))
        }
        synchronized(lock) {
            val current = configStore.loadServers().filterNot { it.id == id }
            configStore.saveServers(current)
            secretStore.removeSecret(secretKeyFor(id))
        }
        return 200 to gson.toJson(mapOf("code" to 200, "message" to "已删除自托管服务器"))
    }

    fun testConnection(params: Map<String, String>): Pair<Int, String> {
        val savedId = params["id"]?.trim()?.lowercase(Locale.ROOT).orEmpty()
        val savedServer = if (savedId.isNotEmpty()) {
            synchronized(lock) { configStore.loadServers().firstOrNull { it.id == savedId } }
        } else {
            null
        }
        val type = params["type"]?.trim()?.lowercase(Locale.ROOT)?.takeIf { it.isNotEmpty() }
            ?: savedServer?.type
            ?: return 400 to gson.toJson(mapOf("code" to 400, "ok" to false, "message" to "缺少曲库类型"))
        val allowLanHttp = if (params.containsKey("allowLanHttp")) {
            params["allowLanHttp"].let { it == "1" || it.equals("true", ignoreCase = true) }
        } else {
            savedServer?.allowLanHttp ?: false
        }
        val baseUrl = (params["baseUrl"]?.trim()?.takeIf { it.isNotEmpty() } ?: savedServer?.baseUrl.orEmpty()).trimEnd('/')
        val serverUri = validateServerUrlSyntax(baseUrl, allowLanHttp)
            ?: return 400 to gson.toJson(mapOf("code" to 400, "ok" to false, "message" to "服务器地址不符合安全要求"))
        val savedUri = savedServer?.let { validateServerUrlSyntax(it.baseUrl, it.allowLanHttp) }
        val canReuseSavedSecret = savedServer != null &&
            savedServer.type == type &&
            savedUri != null &&
            sameServerOrigin(savedUri, serverUri)
        val username = params["username"]?.trim()?.takeIf { it.isNotEmpty() } ?: savedServer?.username.orEmpty()
        val suppliedPassword = params["password"].orEmpty()
        if (suppliedPassword.isEmpty() && savedServer != null && !canReuseSavedSecret && type == TYPE_SUBSONIC) {
            return 400 to gson.toJson(mapOf("code" to 400, "ok" to false, "message" to "修改服务器地址或类型后请重新输入密码再测试"))
        }
        val password = suppliedPassword.takeIf { it.isNotEmpty() }
            ?: if (canReuseSavedSecret) secretStore.getSecret(secretKeyFor(savedServer!!.id)) else ""
        val rootPath = if (type == TYPE_WEBDAV) {
            normalizeWebDavPath(params["rootPath"]?.takeIf { it.isNotBlank() } ?: savedServer?.rootPath)
        } else "/"

        return try {
            if (type == TYPE_SUBSONIC) {
                val salt = saltGenerator()
                val pingUrl = "$baseUrl/rest/ping.view?${buildSubsonicAuthQuery(username, password, salt)}"
                val req = Request.Builder().url(pingUrl).get().build()
                executeRequest(req, serverUri, allowLanHttp, 10L).use { resp ->
                    if (!resp.isSuccessful) {
                        return 200 to gson.toJson(mapOf("code" to 200, "ok" to false, "message" to "连接失败（HTTP ${resp.code}）"))
                    }
                    val body = resp.body?.let { readBoundedString(it) }.orEmpty()
                    val rootObj = runCatching { JsonParser.parseString(body) }
                        .getOrNull()?.takeIf { it.isJsonObject }?.asJsonObject
                    val sub = rootObj?.objOrNull("subsonic-response")
                    if (sub?.strOrEmpty("status") == "ok") {
                        val ver = sub.strOrEmpty("serverVersion").ifEmpty { sub.strOrEmpty("version") }
                        val serverType = sub.strOrEmpty("type").ifEmpty { "OpenSubsonic" }
                        200 to gson.toJson(
                            mapOf(
                                "code" to 200,
                                "ok" to true,
                                "message" to "连接成功（$serverType ${ver.ifBlank { "" }}）".trim()
                            )
                        )
                    } else if (sub != null) {
                        val errMsg = sub.objOrNull("error")?.strOrEmpty("message").orEmpty().ifEmpty { "账号或口令校验未通过" }
                        200 to gson.toJson(mapOf("code" to 200, "ok" to false, "message" to "认证失败：$errMsg"))
                    } else {
                        200 to gson.toJson(mapOf("code" to 200, "ok" to false, "message" to "目标地址返回的不是有效的 OpenSubsonic 接口响应"))
                    }
                }
            } else {
                val targetUrl = encodeWebDavRelativeUrl(baseUrl, rootPath, trailingSlash = true)
                val reqBuilder = Request.Builder()
                    .url(targetUrl)
                    .method("PROPFIND", PROPFIND_BODY.toRequestBody("application/xml; charset=utf-8".toMediaType()))
                    .header("Depth", "1")
                if (username.isNotEmpty() || password.isNotEmpty()) {
                    reqBuilder.header("Authorization", buildBasicAuthHeader(username, password))
                }
                executeRequest(reqBuilder.build(), serverUri, allowLanHttp, 10L).use { resp ->
                    if (resp.code == 207 || resp.isSuccessful) {
                        val xml = resp.body?.let { readBoundedString(it) }.orEmpty()
                        val parsed = parseWebDavPropfindXml(xml, baseUrl, rootPath, rootPath)
                        200 to gson.toJson(
                            mapOf(
                                "code" to 200,
                                "ok" to true,
                                "message" to "连接成功（发现 ${parsed.folders.size} 个目录、${parsed.tracks.size} 首音频）"
                            )
                        )
                    } else if (resp.code == 401 || resp.code == 403) {
                        200 to gson.toJson(mapOf("code" to 200, "ok" to false, "message" to "WebDAV 鉴权失败（HTTP ${resp.code}），请检查用户名与密码"))
                    } else {
                        200 to gson.toJson(mapOf("code" to 200, "ok" to false, "message" to "WebDAV 连接失败（HTTP ${resp.code}）"))
                    }
                }
            }
        } catch (e: Exception) {
            200 to gson.toJson(
                mapOf(
                    "code" to 200,
                    "ok" to false,
                    "message" to "无法连接到服务器，请检查地址、端口及网络环境"
                )
            )
        }
    }

    fun browse(params: Map<String, String>): Pair<Int, String> {
        val serverId = params["serverId"]?.trim()?.lowercase(Locale.ROOT).orEmpty()
        val server = synchronized(lock) { configStore.loadServers().firstOrNull { it.id == serverId } }
            ?: return 404 to gson.toJson(mapOf("code" to 404, "message" to "未找到对应的自托管服务器"))
        val serverUri = validateServerUrlSyntax(server.baseUrl, server.allowLanHttp)
            ?: return 400 to gson.toJson(mapOf("code" to 400, "message" to "服务器配置地址无效"))
        val secret = secretStore.getSecret(secretKeyFor(server.id))

        return try {
            if (server.type == TYPE_SUBSONIC) {
                browseSubsonic(server, serverUri, secret, params)
            } else {
                browseWebDav(server, serverUri, secret, params)
            }
        } catch (_: Exception) {
            502 to gson.toJson(mapOf("code" to 502, "message" to "读取自托管曲库失败，请检查服务器连接"))
        }
    }

    private fun browseSubsonic(
        server: SelfHostedServerConfig,
        serverUri: URI,
        secret: String,
        params: Map<String, String>
    ): Pair<Int, String> {
        val query = params["query"]?.trim()?.take(80).orEmpty()
        val playlistId = params["playlistId"]?.trim()?.take(80).orEmpty()
        val albumId = params["albumId"]?.trim()?.take(80).orEmpty()
        val artistId = params["artistId"]?.trim()?.take(80).orEmpty()
        val view = params["view"]?.trim()?.lowercase(Locale.ROOT).orEmpty().ifEmpty { "random" }
        val authQuery = buildSubsonicAuthQuery(server.username, secret, saltGenerator())

        val fetchJson: (String) -> Pair<Int, String>? = { url ->
            executeRequest(Request.Builder().url(url).get().build(), serverUri, server.allowLanHttp).use { r ->
                if (!r.isSuccessful) {
                    return@use 502 to gson.toJson(mapOf("code" to 502, "message" to "Navidrome 返回异常（HTTP ${r.code}）"))
                }
                val bodyStr = r.body?.let { readBoundedString(it) }
                    ?: return@use 502 to gson.toJson(mapOf("code" to 502, "message" to "Navidrome 响应内容过大或无法读取"))
                val subErr = parseSubsonicError(bodyStr)
                if (subErr != null) {
                    val (errCode, errMsg) = subErr
                    if (isSubsonicAuthErrorCode(errCode)) {
                        return@use 401 to gson.toJson(
                            mapOf(
                                "code" to 401,
                                "authError" to true,
                                "message" to "Navidrome 认证失败（$errMsg），请检查用户名或密码"
                            )
                        )
                    }
                    return@use 502 to gson.toJson(mapOf("code" to 502, "message" to "Navidrome 返回错误：$errMsg"))
                }
                if (!isValidSubsonicOkEnvelope(bodyStr)) {
                    return@use 502 to gson.toJson(mapOf("code" to 502, "message" to "服务器返回的不是有效的 OpenSubsonic 响应"))
                }
                200 to bodyStr
            }
        }

        val playlists = if (query.isEmpty() && playlistId.isEmpty() && albumId.isEmpty() && artistId.isEmpty() && view == "random") {
            val plUrl = "${server.baseUrl}/rest/getPlaylists.view?$authQuery"
            runCatching {
                executeRequest(Request.Builder().url(plUrl).get().build(), serverUri, server.allowLanHttp).use { r ->
                    if (r.isSuccessful) {
                        r.body?.let { readBoundedString(it) }?.let { parseSubsonicPlaylists(it) } ?: emptyList()
                    } else emptyList()
                }
            }.getOrDefault(emptyList())
        } else {
            emptyList()
        }

        var tracks: List<SelfHostedTrack> = emptyList()
        var albums: List<SelfHostedAlbum> = emptyList()
        var artists: List<SelfHostedArtist> = emptyList()

        when {
            query.isNotEmpty() -> {
                val url = "${server.baseUrl}/rest/search3.view?$authQuery&query=${enc(query)}&songCount=60&albumCount=10&artistCount=0"
                val (code, body) = fetchJson(url) ?: return 502 to gson.toJson(mapOf("code" to 502, "message" to "搜索失败"))
                if (code != 200) return code to body
                tracks = parseSubsonicTrackList(body)
                albums = parseSubsonicAlbumList(body)
            }
            playlistId.isNotEmpty() -> {
                val url = "${server.baseUrl}/rest/getPlaylist.view?$authQuery&id=${enc(playlistId)}"
                val (code, body) = fetchJson(url) ?: return 502 to gson.toJson(mapOf("code" to 502, "message" to "加载歌单失败"))
                if (code != 200) return code to body
                tracks = parseSubsonicTrackList(body)
            }
            albumId.isNotEmpty() -> {
                val url = "${server.baseUrl}/rest/getAlbum.view?$authQuery&id=${enc(albumId)}"
                val (code, body) = fetchJson(url) ?: return 502 to gson.toJson(mapOf("code" to 502, "message" to "加载专辑失败"))
                if (code != 200) return code to body
                tracks = parseSubsonicTrackList(body)
            }
            artistId.isNotEmpty() -> {
                val url = "${server.baseUrl}/rest/getArtist.view?$authQuery&id=${enc(artistId)}"
                val (code, body) = fetchJson(url) ?: return 502 to gson.toJson(mapOf("code" to 502, "message" to "加载歌手专辑失败"))
                if (code != 200) return code to body
                albums = parseSubsonicAlbumList(body)
            }
            view == "newest" -> {
                val url = "${server.baseUrl}/rest/getAlbumList2.view?$authQuery&type=newest&size=24"
                val (code, body) = fetchJson(url) ?: return 502 to gson.toJson(mapOf("code" to 502, "message" to "加载最近添加失败"))
                if (code != 200) return code to body
                albums = parseSubsonicAlbumList(body)
            }
            view == "albums" -> {
                val url = "${server.baseUrl}/rest/getAlbumList2.view?$authQuery&type=alphabeticalByName&size=40"
                val (code, body) = fetchJson(url) ?: return 502 to gson.toJson(mapOf("code" to 502, "message" to "加载专辑列表失败"))
                if (code != 200) return code to body
                albums = parseSubsonicAlbumList(body)
            }
            view == "artists" -> {
                val url = "${server.baseUrl}/rest/getArtists.view?$authQuery"
                val (code, body) = fetchJson(url) ?: return 502 to gson.toJson(mapOf("code" to 502, "message" to "加载歌手列表失败"))
                if (code != 200) return code to body
                artists = parseSubsonicArtists(body)
            }
            else -> {
                val url = "${server.baseUrl}/rest/getRandomSongs.view?$authQuery&size=60"
                val (code, body) = fetchJson(url) ?: return 502 to gson.toJson(mapOf("code" to 502, "message" to "加载随机推荐失败"))
                if (code != 200) return code to body
                tracks = parseSubsonicTrackList(body)
            }
        }

        return 200 to gson.toJson(
            mapOf(
                "code" to 200,
                "serverId" to server.id,
                "serverType" to server.type,
                "currentPath" to "/",
                "parentPath" to null,
                "folders" to emptyList<Any>(),
                "playlists" to playlists,
                "albums" to albums,
                "artists" to artists,
                "tracks" to tracks
            )
        )
    }

    private fun browseWebDav(
        server: SelfHostedServerConfig,
        serverUri: URI,
        secret: String,
        params: Map<String, String>
    ): Pair<Int, String> {
        val requestedPath = params["path"]?.takeIf { it.isNotBlank() } ?: server.rootPath
        val normPath = normalizeWebDavPathOrNull(requestedPath)
            ?: return 400 to gson.toJson(mapOf("code" to 400, "message" to "无效的 WebDAV 目录路径"))
        val effectivePath = if (!isWithinWebDavRoot(normPath, server.rootPath)) {
            server.rootPath
        } else {
            normPath
        }
        val targetUrl = encodeWebDavRelativeUrl(server.baseUrl, effectivePath, trailingSlash = true)
        val reqBuilder = Request.Builder()
            .url(targetUrl)
            .method("PROPFIND", PROPFIND_BODY.toRequestBody("application/xml; charset=utf-8".toMediaType()))
            .header("Depth", "1")
        if (server.username.isNotEmpty() || secret.isNotEmpty()) {
            reqBuilder.header("Authorization", buildBasicAuthHeader(server.username, secret))
        }
        val result = executeRequest(reqBuilder.build(), serverUri, server.allowLanHttp).use { r ->
            if (r.code == 401 || r.code == 403) {
                return 401 to gson.toJson(
                    mapOf(
                        "code" to 401,
                        "authError" to true,
                        "message" to "WebDAV 认证失败（HTTP ${r.code}），请到「服务器管理」更新密码"
                    )
                )
            }
            if (r.code != 207 && !r.isSuccessful) {
                return 502 to gson.toJson(mapOf("code" to 502, "message" to "WebDAV 目录读取失败（HTTP ${r.code}）"))
            }
            val xml = r.body?.let { readBoundedString(it) }
                ?: return 502 to gson.toJson(mapOf("code" to 502, "message" to "WebDAV 目录响应过大"))
            parseWebDavPropfindXml(xml, server.baseUrl, effectivePath, server.rootPath)
        }
        val query = params["query"]?.trim()?.lowercase(Locale.ROOT).orEmpty()
        val filteredTracks = if (query.isEmpty()) {
            result.tracks
        } else {
            result.tracks.filter {
                it.title.lowercase(Locale.ROOT).contains(query) ||
                    it.artist.lowercase(Locale.ROOT).contains(query)
            }
        }
        return 200 to gson.toJson(
            mapOf(
                "code" to 200,
                "serverId" to server.id,
                "serverType" to server.type,
                "currentPath" to result.currentPath,
                "parentPath" to result.parentPath,
                "folders" to result.folders,
                "playlists" to emptyList<Any>(),
                "albums" to emptyList<Any>(),
                "artists" to emptyList<Any>(),
                "tracks" to filteredTracks
            )
        )
    }

    fun openStream(serverId: String, item: String, rangeHeader: String?): ProxiedStream? {
        val cleanId = serverId.trim().lowercase(Locale.ROOT)
        val cleanItem = item.trim()
        if (!SERVER_ID_REGEX.matches(cleanId) || cleanItem.isEmpty()) return null
        val server = synchronized(lock) { configStore.loadServers().firstOrNull { it.id == cleanId } } ?: return null
        val serverUri = validateServerUrlSyntax(server.baseUrl, server.allowLanHttp) ?: return null
        val secret = secretStore.getSecret(secretKeyFor(server.id))

        val reqBuilder = Request.Builder().get().header("Accept-Encoding", "identity")
        val cleanRange = rangeHeader?.trim().orEmpty()
        if (cleanRange.isNotEmpty() && SINGLE_BYTE_RANGE_REGEX.matches(cleanRange)) {
            reqBuilder.header("Range", cleanRange)
        }
        val targetUrl = if (server.type == TYPE_SUBSONIC) {
            val authQuery = buildSubsonicAuthQuery(server.username, secret, saltGenerator())
            "${server.baseUrl}/rest/stream.view?$authQuery&id=${enc(cleanItem)}"
        } else {
            val normPath = normalizeWebDavPathOrNull(cleanItem) ?: return null
            if (normPath == "/" || !isWithinWebDavRoot(normPath, server.rootPath)) return null
            if (server.username.isNotEmpty() || secret.isNotEmpty()) {
                reqBuilder.header("Authorization", buildBasicAuthHeader(server.username, secret))
            }
            encodeWebDavRelativeUrl(server.baseUrl, normPath)
        }

        val resp = runCatching {
            executeRequest(reqBuilder.url(targetUrl).build(), serverUri, server.allowLanHttp, 30L)
        }.getOrNull() ?: return null

        val body = resp.body
        if ((resp.code != 200 && resp.code != 206) || body == null) {
            runCatching { resp.close() }
            return null
        }

        val suffix = cleanItem.substringAfterLast('.', "")
        val rawMime = (resp.header("Content-Type")
            ?: body.contentType()?.let { "${it.type}/${it.subtype}" })
            ?.substringBefore(';')
            ?.trim()
            ?.lowercase(Locale.ROOT)
            .orEmpty()
        // 拒绝 Subsonic HTTP 200 JSON 报错体、代理 HTML 页或 multipart 响应伪装为音频流
        if (rawMime.isNotEmpty() && !rawMime.startsWith("audio/") && rawMime != "application/octet-stream") {
            runCatching { resp.close() }
            return null
        }
        val contentType = rawMime.takeIf { it.isNotEmpty() } ?: guessAudioMimeForSuffix(suffix)

        val closed = AtomicBoolean(false)
        val closeResponseOnce = {
            if (closed.compareAndSet(false, true)) {
                runCatching { resp.close() }
            }
        }
        val wrappedStream = object : FilterInputStream(body.byteStream()) {
            override fun close() {
                try {
                    super.close()
                } finally {
                    closeResponseOnce()
                }
            }
        }

        return ProxiedStream(
            statusCode = resp.code,
            contentType = contentType,
            contentLength = body.contentLength(),
            contentRange = resp.header("Content-Range"),
            acceptRanges = resp.header("Accept-Ranges") ?: "bytes",
            stream = wrappedStream,
            onClose = closeResponseOnce
        )
    }

    fun fetchCover(serverId: String, coverId: String): Pair<String, ByteArray>? {
        val cleanId = serverId.trim().lowercase(Locale.ROOT)
        val cleanCover = coverId.trim()
        if (!SERVER_ID_REGEX.matches(cleanId) || cleanCover.isEmpty()) return null
        val server = synchronized(lock) { configStore.loadServers().firstOrNull { it.id == cleanId } } ?: return null
        if (server.type != TYPE_SUBSONIC) return null
        val serverUri = validateServerUrlSyntax(server.baseUrl, server.allowLanHttp) ?: return null
        val secret = secretStore.getSecret(secretKeyFor(server.id))
        val authQuery = buildSubsonicAuthQuery(server.username, secret, saltGenerator())
        val coverUrl = "${server.baseUrl}/rest/getCoverArt.view?$authQuery&id=${enc(cleanCover)}&size=300"

        return runCatching {
            executeRequest(Request.Builder().url(coverUrl).get().build(), serverUri, server.allowLanHttp, 10L).use { resp ->
                if (!resp.isSuccessful) return@use null
                val body = resp.body ?: return@use null
                val rawMime = resp.header("Content-Type")
                    ?: body.contentType()?.let { "${it.type}/${it.subtype}" }
                val mime = rawMime?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT).orEmpty()
                if (mime !in ALLOWED_COVER_MIMES) return@use null
                val bytes = readBoundedBytes(body, MAX_COVER_BYTES) ?: return@use null
                if (bytes.isEmpty()) return@use null
                mime to bytes
            }
        }.getOrNull()
    }

    /**
     * 优先从 OpenSubsonic / Navidrome 读取内嵌或服务器托管歌词（getLyricsBySongId -> getLyrics）。
     * WebDAV 或服务器无歌词时返回空字符串，由上层按歌名+歌手回退在线歌词匹配。
     */
    fun fetchLyric(serverId: String, itemId: String, title: String, artist: String): String {
        val cleanId = serverId.trim().lowercase(Locale.ROOT)
        if (!SERVER_ID_REGEX.matches(cleanId)) return ""
        val server = synchronized(lock) { configStore.loadServers().firstOrNull { it.id == cleanId } } ?: return ""
        if (server.type != TYPE_SUBSONIC) return ""
        val serverUri = validateServerUrlSyntax(server.baseUrl, server.allowLanHttp) ?: return ""
        val secret = secretStore.getSecret(secretKeyFor(server.id))
        val authQuery = buildSubsonicAuthQuery(server.username, secret, saltGenerator())

        val cleanItem = itemId.trim()
        if (cleanItem.isNotEmpty()) {
            val byIdUrl = "${server.baseUrl}/rest/getLyricsBySongId.view?$authQuery&id=${enc(cleanItem)}"
            val structured = runCatching {
                executeRequest(Request.Builder().url(byIdUrl).get().build(), serverUri, server.allowLanHttp, 8L).use { r ->
                    if (r.isSuccessful) {
                        r.body?.let { readBoundedString(it) }?.let { parseSubsonicStructuredLyrics(it) }.orEmpty()
                    } else ""
                }
            }.getOrDefault("")
            if (structured.isNotEmpty()) return structured
        }

        val cleanTitle = title.trim().take(80)
        val cleanArtist = artist.trim().take(80)
        if (cleanTitle.isNotEmpty()) {
            val legacyUrl = "${server.baseUrl}/rest/getLyrics.view?$authQuery&artist=${enc(cleanArtist)}&title=${enc(cleanTitle)}"
            val legacy = runCatching {
                executeRequest(Request.Builder().url(legacyUrl).get().build(), serverUri, server.allowLanHttp, 8L).use { r ->
                    if (r.isSuccessful) {
                        r.body?.let { readBoundedString(it) }?.let { parseSubsonicLegacyLyrics(it) }.orEmpty()
                    } else ""
                }
            }.getOrDefault("")
            if (legacy.isNotEmpty()) return legacy
        }
        return ""
    }
}
