package com.xiaopang.naiwamusic.server

import okhttp3.Call
import okhttp3.Dns
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.URI
import java.net.UnknownHostException

/**
 * 统一外部 HTTP 安全守卫（防 SSRF + 域名白名单 + 手动 3 跳重定向校验 + DNS 重绑定防护）
 */
object SafeHttpGuard {
    const val MAX_REDIRECTS = 3

    val NETEASE_ALLOWED_DOMAINS: Set<String> = setOf(
        "163.com",
        "126.net"
    )

    val BILIBILI_AUTH_ALLOWED_DOMAINS: Set<String> = setOf(
        "passport.bilibili.com",
        "api.bilibili.com"
    )

    val QQ_AUTH_ALLOWED_DOMAINS: Set<String> = setOf(
        "ssl.ptlogin2.qq.com",
        "ptlogin2.qq.com",
        "u.y.qq.com",
        "c.y.qq.com",
        "y.qq.com",
        "graph.qq.com"
    )

    val QQ_MEDIA_ALLOWED_DOMAINS: Set<String> = setOf(
        "qqmusic.qq.com",
        "tc.qq.com",
        "y.qq.com"
    )

    val PLATFORM_AUTH_ALLOWED_DOMAINS: Set<String> =
        BILIBILI_AUTH_ALLOWED_DOMAINS + QQ_AUTH_ALLOWED_DOMAINS

    val EXTERNAL_PLAYLIST_ALLOWED_DOMAINS: Set<String> = setOf(
        "qishui.douyin.com",
        "music.douyin.com",
        "y.qq.com",
        "c.y.qq.com",
        "i.y.qq.com",
        "kugou.com",
        "kuwo.cn",
        "music.163.com",
        "163cn.tv"
    )

    val AUDIO_AND_PROXY_ALLOWED_DOMAINS: Set<String> = setOf(
        // 网易云与主流音乐解灰/音频 CDN 域名
        "163.com",
        "126.net",
        "gdstudio.xyz",
        "kuwo.cn",
        "kugou.com",
        "migu.cn",
        "qq.com",
        "gtimg.cn",
        "joox.com",
        "tidal.com",
        "bilibili.com",
        "bilivideo.com",
        "bilivideo.cn",
        "hdslb.com",
        // 云同步与官方服务域名
        "supabase.co",
        "github.com",
        "githubusercontent.com",
        "jianguoyun.com",
        "infini-cloud.net",
        "teracloud.jp",
        "netlify.app"
    )

    // 自定义 LX 音源屏蔽本地敏感主机、云同步域与平台托管域，放开第三方公网解析域名（仍全量强制公网 IP + 重定向 SSRF 防护）
    val CUSTOM_LX_BLOCKED_DOMAINS = setOf(
        "supabase.co",
        "github.com",
        "githubusercontent.com",
        "jianguoyun.com",
        "infini-cloud.net",
        "teracloud.jp",
        "netlify.app",
        "localhost",
        "local",
        "internal"
    )

    const val MAX_PROBE_URL_LENGTH = 2048
    private val AUTHORITY_USERINFO_REGEX = Regex("""^[a-zA-Z][a-zA-Z0-9+.-]*://[^/?#]*@""")

    private val REDIRECT_CODES = setOf(301, 302, 303, 307, 308)

    fun isAllowedDomain(host: String, allowedSuffixes: Set<String>): Boolean {
        val clean = host.lowercase().trim().trimEnd('.')
        if (clean.isEmpty()) return false
        return allowedSuffixes.any { suffix ->
            clean == suffix || clean.endsWith(".$suffix")
        }
    }

    fun isExactAllowedHost(host: String, exactHosts: Set<String>): Boolean {
        val clean = host.lowercase().trim().trimEnd('.')
        if (clean.isEmpty() || exactHosts.isEmpty()) return false
        return exactHosts.any { candidate ->
            val cleanCandidate = candidate.lowercase().trim().trimEnd('.')
            cleanCandidate.isNotEmpty() && clean == cleanCandidate
        }
    }

    fun isBlockedDomain(
        host: String,
        blockedSuffixes: Set<String> = CUSTOM_LX_BLOCKED_DOMAINS
    ): Boolean {
        return isAllowedDomain(host, blockedSuffixes)
    }

    private fun isIpLiteral(host: String): Boolean {
        val clean = host.trim().removePrefix("[").removeSuffix("]")
        if (clean.contains(':')) return true
        val ipv4Pattern = Regex("""^\d{1,3}(\.\d{1,3}){3}$""")
        return ipv4Pattern.matches(clean)
    }

    private val SYNC_LOCAL_BLOCKED_DOMAINS: Set<String> = setOf("localhost", "local", "internal")

    val BUILTIN_SYNC_ALLOWED_DOMAINS: Set<String> = setOf(
        "supabase.co",
        "github.com",
        "githubusercontent.com",
        "jianguoyun.com",
        "infini-cloud.net",
        "teracloud.jp"
    )

    data class SyncHostRegistrationPlan(
        val confirmedHosts: Set<String>,
        val pendingHosts: List<String>,
        val rejectedUrls: List<String>
    )

    fun isAllowedSyncHost(host: String, allowedSyncHosts: Set<String>): Boolean {
        val clean = host.lowercase().trim().trimEnd('.')
        if (clean.isEmpty() || isBlockedDomain(clean, SYNC_LOCAL_BLOCKED_DOMAINS)) return false
        return isAllowedDomain(clean, BUILTIN_SYNC_ALLOWED_DOMAINS) ||
            isExactAllowedHost(clean, allowedSyncHosts)
    }

    fun planSyncHostRegistration(
        rawUrls: Collection<String>,
        retainRawUrls: Collection<String>?,
        existingConfirmedHosts: Set<String>
    ): SyncHostRegistrationPlan {
        val retainedCustomHosts: Set<String>? = retainRawUrls?.mapNotNull { rawUrl ->
            val host = extractRegistrableSyncHost(rawUrl)
            if (host != null && !isAllowedDomain(host, BUILTIN_SYNC_ALLOWED_DOMAINS)) host else null
        }?.toSet()

        val confirmedHosts = existingConfirmedHosts.mapNotNull { raw ->
            val clean = raw.lowercase().trim().trimEnd('.')
            if (clean.isEmpty() ||
                isAllowedDomain(clean, BUILTIN_SYNC_ALLOWED_DOMAINS) ||
                extractRegistrableSyncHost("https://$clean") == null
            ) {
                null
            } else if (retainedCustomHosts != null && clean !in retainedCustomHosts) {
                null
            } else {
                clean
            }
        }.toMutableSet()

        val pendingHosts = mutableListOf<String>()
        val seenPending = HashSet<String>()
        val rejectedUrls = mutableListOf<String>()

        for (rawUrl in rawUrls) {
            val trimmed = rawUrl.trim()
            if (trimmed.isEmpty()) continue
            val host = extractRegistrableSyncHost(trimmed)
            if (host == null) {
                rejectedUrls.add(trimmed)
                continue
            }
            if (isAllowedDomain(host, BUILTIN_SYNC_ALLOWED_DOMAINS)) {
                continue
            }
            if (host !in confirmedHosts && seenPending.add(host)) {
                pendingHosts.add(host)
            }
        }
        return SyncHostRegistrationPlan(
            confirmedHosts = confirmedHosts,
            pendingHosts = pendingHosts,
            rejectedUrls = rejectedUrls
        )
    }

    /**
     * 从用户配置并保存的云同步地址中提取安全的 HTTPS 主机名：
     * 仅接受 HTTPS、禁止 localhost/.local/.internal、若为 IP 字面量则必须为公网/FakeIP 地址
     */
    fun extractRegistrableSyncHost(rawUrl: String): String? {
        val parsed = validatePublicHttpUrlSyntax(rawUrl, requireHttps = true) ?: return null
        val host = parsed.host?.lowercase()?.trim()?.trimEnd('.') ?: return null
        if (host.isEmpty()) return null
        if (isBlockedDomain(host, SYNC_LOCAL_BLOCKED_DOMAINS)) return null
        if (isIpLiteral(host)) {
            val addresses = runCatching { InetAddress.getAllByName(host) }.getOrNull() ?: return null
            if (addresses.isEmpty() || addresses.any { !isPublicAddress(it) }) return null
        }
        return host
    }

    fun validateSyncUrlSyntax(rawUrl: String, allowedSyncHosts: Set<String>): URI? {
        val parsed = validatePublicHttpUrlSyntax(rawUrl, requireHttps = true) ?: return null
        val host = parsed.host?.lowercase()?.trim()?.trimEnd('.') ?: return null
        if (!isAllowedSyncHost(host, allowedSyncHosts)) return null
        return parsed
    }

    fun validateSyncUrlAndResolve(
        rawUrl: String,
        allowedSyncHosts: Set<String>,
        dnsResolver: (String) -> List<InetAddress> = { InetAddress.getAllByName(it).toList() }
    ): Boolean {
        val parsed = validateSyncUrlSyntax(rawUrl, allowedSyncHosts) ?: return false
        val host = parsed.host?.lowercase()?.trim()?.trimEnd('.') ?: return false
        val resolved = runCatching { dnsResolver(host) }.getOrNull() ?: return false
        return resolved.isNotEmpty() && resolved.all { isPublicAddress(it) }
    }

    private fun isPublicIpv4Bytes(bytes: ByteArray): Boolean {
        if (bytes.size != 4) return false
        val b0 = bytes[0].toInt() and 0xFF
        val b1 = bytes[1].toInt() and 0xFF
        val b2 = bytes[2].toInt() and 0xFF
        // 0.0.0.0/8 (unspecified), 10.0.0.0/8 (private), 127.0.0.0/8 (loopback)
        if (b0 == 0 || b0 == 10 || b0 == 127) return false
        // 100.64.0.0/10 (CGNAT)
        if (b0 == 100 && b1 in 64..127) return false
        // 169.254.0.0/16 (link-local & cloud metadata 169.254.169.254)
        if (b0 == 169 && b1 == 254) return false
        // 172.16.0.0/12 (private)
        if (b0 == 172 && b1 in 16..31) return false
        // 192.0.0.0/24 (IETF protocol), 192.168.0.0/16 (private)
        if (b0 == 192 && b1 == 0 && b2 == 0) return false
        if (b0 == 192 && b1 == 168) return false
        // Note: 198.18.0.0/15 is intentionally allowed for VPN FakeIP / TUN virtual routing compatibility
        // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved/broadcast)
        if (b0 >= 224) return false
        return true
    }

    internal fun isPublicIpv6Bytes(bytes: ByteArray): Boolean {
        if (bytes.size != 16) return false
        val h0 = ((bytes[0].toInt() and 0xFF) shl 8) or (bytes[1].toInt() and 0xFF)
        val h1 = ((bytes[2].toInt() and 0xFF) shl 8) or (bytes[3].toInt() and 0xFF)
        val h2 = ((bytes[4].toInt() and 0xFF) shl 8) or (bytes[5].toInt() and 0xFF)
        val h3 = ((bytes[6].toInt() and 0xFF) shl 8) or (bytes[7].toInt() and 0xFF)
        val h4 = ((bytes[8].toInt() and 0xFF) shl 8) or (bytes[9].toInt() and 0xFF)
        val h5 = ((bytes[10].toInt() and 0xFF) shl 8) or (bytes[11].toInt() and 0xFF)
        val h6 = ((bytes[12].toInt() and 0xFF) shl 8) or (bytes[13].toInt() and 0xFF)
        val h7 = ((bytes[14].toInt() and 0xFF) shl 8) or (bytes[15].toInt() and 0xFF)

        // Unspecified ::/128 or loopback ::1/128
        if (h0 == 0 && h1 == 0 && h2 == 0 && h3 == 0 && h4 == 0 && h5 == 0 && h6 == 0 && (h7 == 0 || h7 == 1)) {
            return false
        }
        // IPv4-mapped IPv6 ::ffff:0:0/96
        if (h0 == 0 && h1 == 0 && h2 == 0 && h3 == 0 && h4 == 0 && h5 == 0xFFFF) {
            return isPublicIpv4Bytes(bytes.copyOfRange(12, 16))
        }
        // IPv4-compatible ::/96
        if (h0 == 0 && h1 == 0 && h2 == 0 && h3 == 0 && h4 == 0 && h5 == 0) return false
        // SIIT IPv4-translated ::ffff:0:0:0/96
        if (h0 == 0 && h1 == 0 && h2 == 0 && h3 == 0 && h4 == 0xFFFF && h5 == 0) return false
        // Discard-Only 100::/64
        if (h0 == 0x0100 && h1 == 0 && h2 == 0 && h3 == 0) return false
        // NAT64 well-known 64:ff9b::/96 & local-use 64:ff9b:1::/48
        if (h0 == 0x0064 && h1 == 0xFF9B && h2 == 0 && h3 == 0 && h4 == 0 && h5 == 0) return false
        if (h0 == 0x0064 && h1 == 0xFF9B && h2 == 0x0001) return false
        // Teredo 2001::/32, Benchmarking 2001:2::/48, Documentation 2001:db8::/32
        if (h0 == 0x2001 && h1 == 0x0000) return false
        if (h0 == 0x2001 && h1 == 0x0002 && h2 == 0x0000) return false
        if (h0 == 0x2001 && h1 == 0x0DB8) return false
        // 6to4 2002::/16
        if (h0 == 0x2002) return false
        // ULA fc00::/7
        if ((h0 and 0xFE00) == 0xFC00) return false
        // Link-local fe80::/10
        if ((h0 and 0xFFC0) == 0xFE80) return false
        // Site-local fec0::/10
        if ((h0 and 0xFFC0) == 0xFEC0) return false
        // Multicast ff00::/8
        if ((h0 and 0xFF00) == 0xFF00) return false
        return true
    }

    fun isPublicAddress(addr: InetAddress): Boolean {
        if (addr.isLoopbackAddress ||
            addr.isAnyLocalAddress ||
            addr.isLinkLocalAddress ||
            addr.isSiteLocalAddress ||
            addr.isMulticastAddress
        ) {
            return false
        }
        val bytes = addr.address
        return when (addr) {
            is Inet4Address -> isPublicIpv4Bytes(bytes)
            is Inet6Address -> isPublicIpv6Bytes(bytes)
            else -> false
        }
    }

    fun validatePublicHttpUrlSyntax(rawUrl: String, requireHttps: Boolean = false): URI? {
        val parsed = runCatching { URI(rawUrl.trim()) }.getOrNull() ?: return null
        val scheme = parsed.scheme?.lowercase() ?: return null
        if (requireHttps) {
            if (scheme != "https") return null
        } else {
            if (scheme != "http" && scheme != "https") return null
        }
        val host = parsed.host?.lowercase()?.trim() ?: return null
        if (host.isEmpty()) return null
        return parsed
    }

    fun validateUrlSyntax(
        rawUrl: String,
        allowedSuffixes: Set<String>,
        requireHttps: Boolean = false
    ): URI? {
        val parsed = validatePublicHttpUrlSyntax(rawUrl, requireHttps) ?: return null
        val host = parsed.host?.lowercase()?.trim() ?: return null
        if (!isAllowedDomain(host, allowedSuffixes)) return null
        return parsed
    }

    fun validateCustomLxUrlSyntax(
        rawUrl: String,
        blockedSuffixes: Set<String> = CUSTOM_LX_BLOCKED_DOMAINS
    ): URI? {
        val parsed = validatePublicHttpUrlSyntax(rawUrl) ?: return null
        val host = parsed.host?.lowercase()?.trim() ?: return null
        if (isBlockedDomain(host, blockedSuffixes)) return null
        return parsed
    }

    private fun validateResolvedPublicIps(host: String): Boolean {
        val addresses = runCatching { InetAddress.getAllByName(host) }.getOrNull()
        if (addresses.isNullOrEmpty()) return false
        return addresses.all { isPublicAddress(it) }
    }

    fun validateStrictProbeUrlSyntax(rawUrl: String): URI? {
        val trimmed = rawUrl.trim()
        if (trimmed.isEmpty() || trimmed.length > MAX_PROBE_URL_LENGTH) return null
        if (AUTHORITY_USERINFO_REGEX.containsMatchIn(trimmed)) return null
        val parsed = runCatching { URI(trimmed) }.getOrNull() ?: return null
        if (parsed.rawUserInfo != null) return null
        val scheme = parsed.scheme?.lowercase() ?: return null
        if (scheme != "https") return null
        if (parsed.port != -1 && parsed.port != 443) return null
        val host = parsed.host?.lowercase()?.trim()?.trimEnd('.') ?: return null
        if (host.isEmpty()) return null
        if (isIpLiteral(host)) {
            val addresses = runCatching { InetAddress.getAllByName(host) }.getOrNull() ?: return null
            if (addresses.isEmpty() || addresses.any { !isPublicAddress(it) }) return null
        }
        if (isBlockedDomain(host, CUSTOM_LX_BLOCKED_DOMAINS)) return null
        return parsed
    }

    fun validateStrictProbeUrlAndResolve(
        rawUrl: String,
        dnsResolver: (String) -> List<InetAddress> = { InetAddress.getAllByName(it).toList() }
    ): Boolean {
        val parsed = validateStrictProbeUrlSyntax(rawUrl) ?: return false
        val host = parsed.host?.lowercase()?.trim()?.trimEnd('.') ?: return false
        val resolved = runCatching { dnsResolver(host) }.getOrNull() ?: return false
        return resolved.isNotEmpty() && resolved.all { isPublicAddress(it) }
    }

    fun validatePublicHttpUrlAndResolve(rawUrl: String, requireHttps: Boolean = false): Boolean {
        val parsed = validatePublicHttpUrlSyntax(rawUrl, requireHttps) ?: return false
        val host = parsed.host ?: return false
        return validateResolvedPublicIps(host)
    }

    fun validateUrlAndResolve(
        rawUrl: String,
        allowedSuffixes: Set<String>,
        requireHttps: Boolean = false
    ): Boolean {
        val parsed = validateUrlSyntax(rawUrl, allowedSuffixes, requireHttps) ?: return false
        val host = parsed.host ?: return false
        return validateResolvedPublicIps(host)
    }

    fun validateCustomLxUrlAndResolve(
        rawUrl: String,
        blockedSuffixes: Set<String> = CUSTOM_LX_BLOCKED_DOMAINS
    ): Boolean {
        val parsed = validateCustomLxUrlSyntax(rawUrl, blockedSuffixes) ?: return false
        val host = parsed.host ?: return false
        return validateResolvedPublicIps(host)
    }

    /**
     * 仅校验公网 IP 的安全 Dns（不限制域名后缀，用于 ExoPlayer CDN 音频流重定向兼容），
     * 拒绝回环、私网、链路本地（含 169.254.169.254）、IPv6 ULA/link-local、组播及未指定地址。
     */
    fun createPublicIpOnlyDns(): Dns {
        return object : Dns {
            override fun lookup(hostname: String): List<InetAddress> {
                val resolved = InetAddress.getAllByName(hostname)
                if (resolved.isEmpty() || resolved.any { !isPublicAddress(it) }) {
                    throw UnknownHostException("Blocked non-public resolved IP for media host: $hostname")
                }
                return resolved.toList()
            }
        }
    }

    fun createSafeDns(allowedSuffixes: Set<String>): Dns {
        return object : Dns {
            override fun lookup(hostname: String): List<InetAddress> {
                if (!isAllowedDomain(hostname, allowedSuffixes)) {
                    throw UnknownHostException("Blocked non-allowlisted domain: $hostname")
                }
                val resolved = InetAddress.getAllByName(hostname)
                if (resolved.isEmpty() || resolved.any { !isPublicAddress(it) }) {
                    throw UnknownHostException("Blocked non-public resolved IP for host: $hostname")
                }
                return resolved.toList()
            }
        }
    }

    fun createSyncSafeDns(
        allowedSyncHosts: Set<String>,
        dnsResolver: (String) -> List<InetAddress> = { InetAddress.getAllByName(it).toList() }
    ): Dns {
        return object : Dns {
            override fun lookup(hostname: String): List<InetAddress> {
                if (!isAllowedSyncHost(hostname, allowedSyncHosts)) {
                    throw UnknownHostException("Blocked non-allowlisted sync host: $hostname")
                }
                val resolved = dnsResolver(hostname)
                if (resolved.isEmpty() || resolved.any { !isPublicAddress(it) }) {
                    throw UnknownHostException("Blocked non-public resolved IP for sync host: $hostname")
                }
                return resolved
            }
        }
    }

    fun createCustomLxSafeDns(
        blockedSuffixes: Set<String> = CUSTOM_LX_BLOCKED_DOMAINS
    ): Dns {
        return object : Dns {
            override fun lookup(hostname: String): List<InetAddress> {
                if (isBlockedDomain(hostname, blockedSuffixes)) {
                    throw UnknownHostException("Blocked restricted local/cloud domain for LX host: $hostname")
                }
                val resolved = InetAddress.getAllByName(hostname)
                if (resolved.isEmpty() || resolved.any { !isPublicAddress(it) }) {
                    throw UnknownHostException("Blocked non-public resolved IP for LX host: $hostname")
                }
                return resolved.toList()
            }
        }
    }

    /**
     * 执行带严格 SSRF 校验的 HTTP 请求：关闭自动重定向，手动跟随最多 maxRedirects 跳（301/302/307/308），
     * 每一跳先校验协议与域名白名单，再校验 InetAddress.getAllByName 解析出的全部 IP。
     */
    fun executeWithSafeRedirects(
        client: OkHttpClient,
        initialRequest: Request,
        allowedSuffixes: Set<String>,
        maxRedirects: Int = MAX_REDIRECTS,
        requireHttps: Boolean = false,
        onHopResponse: ((Response) -> Unit)? = null,
        onCallCreated: ((Call) -> Unit)? = null
    ): Response {
        return executeRedirectsInternal(
            client,
            initialRequest,
            allowedSuffixes,
            null,
            maxRedirects,
            requireHttps,
            onHopResponse,
            onCallCreated = onCallCreated
        )
    }

    /**
     * 用于用户启用的自定义 LX 音源请求：放开公网第三方域名，
     * 同时每一跳强制拦截内网/私网/回环/元数据 IP 与云同步域名（supabase.co）及 localhost。
     */
    fun executeCustomLxWithSafeRedirects(
        client: OkHttpClient,
        initialRequest: Request,
        blockedSuffixes: Set<String> = CUSTOM_LX_BLOCKED_DOMAINS,
        maxRedirects: Int = MAX_REDIRECTS
    ): Response {
        return executeRedirectsInternal(client, initialRequest, null, blockedSuffixes, maxRedirects, false, null)
    }

    /**
     * 用于用户保存的自建 HTTPS 云同步主机：仅放行已登记主机（精确匹配 + HTTPS），
     * 每一跳强制公网 IP 与 DNS 校验；跨主机重定向剥离 Authorization / Cookie / apikey。
     */
    fun executeSyncWithSafeRedirects(
        client: OkHttpClient,
        initialRequest: Request,
        allowedSyncHosts: Set<String>,
        maxRedirects: Int = MAX_REDIRECTS,
        dnsResolver: (String) -> List<InetAddress> = { InetAddress.getAllByName(it).toList() }
    ): Response {
        return executeRedirectsInternal(
            client = client,
            initialRequest = initialRequest,
            allowedSuffixes = null,
            blockedSuffixes = null,
            maxRedirects = maxRedirects,
            requireHttps = true,
            onHopResponse = null,
            exactSyncHosts = allowedSyncHosts,
            syncDnsResolver = dnsResolver
        )
    }

    /**
     * 用于已解灰音频流 CDN HEAD 可达性探测：不限制第三方 CDN 域名后缀，
     * 但每一跳严格要求 http/https 协议与全量公网 IP（防内网/回环/元数据 SSRF）。
     */
    fun executePublicMediaWithSafeRedirects(
        client: OkHttpClient,
        initialRequest: Request,
        maxRedirects: Int = MAX_REDIRECTS,
        strictProbe: Boolean = false,
        dnsResolver: ((String) -> List<InetAddress>)? = null,
        onCallCreated: ((Call) -> Unit)? = null
    ): Response {
        return executeRedirectsInternal(
            client = client,
            initialRequest = initialRequest,
            allowedSuffixes = null,
            blockedSuffixes = null,
            maxRedirects = maxRedirects,
            requireHttps = strictProbe,
            onHopResponse = null,
            strictProbeOnly = strictProbe,
            probeDnsResolver = dnsResolver,
            onCallCreated = onCallCreated
        )
    }

    private fun isUrlAllowedForRedirect(
        targetUrl: String,
        allowedSuffixes: Set<String>?,
        blockedSuffixes: Set<String>?,
        requireHttps: Boolean,
        exactSyncHosts: Set<String>? = null,
        syncDnsResolver: ((String) -> List<InetAddress>)? = null,
        strictProbeOnly: Boolean = false,
        probeDnsResolver: ((String) -> List<InetAddress>)? = null
    ): Boolean {
        return when {
            strictProbeOnly -> validateStrictProbeUrlAndResolve(
                targetUrl,
                probeDnsResolver ?: { InetAddress.getAllByName(it).toList() }
            )
            exactSyncHosts != null -> validateSyncUrlAndResolve(
                targetUrl,
                exactSyncHosts,
                syncDnsResolver ?: { InetAddress.getAllByName(it).toList() }
            )
            allowedSuffixes != null -> validateUrlAndResolve(targetUrl, allowedSuffixes, requireHttps)
            blockedSuffixes != null -> validateCustomLxUrlAndResolve(targetUrl, blockedSuffixes)
            else -> validatePublicHttpUrlAndResolve(targetUrl, requireHttps)
        }
    }

    private fun executeRedirectsInternal(
        client: OkHttpClient,
        initialRequest: Request,
        allowedSuffixes: Set<String>?,
        blockedSuffixes: Set<String>?,
        maxRedirects: Int,
        requireHttps: Boolean,
        onHopResponse: ((Response) -> Unit)?,
        exactSyncHosts: Set<String>? = null,
        syncDnsResolver: ((String) -> List<InetAddress>)? = null,
        strictProbeOnly: Boolean = false,
        probeDnsResolver: ((String) -> List<InetAddress>)? = null,
        onCallCreated: ((Call) -> Unit)? = null
    ): Response {
        var currentReq = initialRequest
        var hop = 0
        while (true) {
            val targetUrl = currentReq.url.toString()
            if (!isUrlAllowedForRedirect(targetUrl, allowedSuffixes, blockedSuffixes, requireHttps, exactSyncHosts, syncDnsResolver, strictProbeOnly, probeDnsResolver)) {
                throw SecurityException("Blocked unsafe or non-allowlisted URL: ${currentReq.url.host}")
            }

            val call = client.newCall(currentReq)
            onCallCreated?.invoke(call)
            val resp = call.execute()
            onHopResponse?.invoke(resp)
            val code = resp.code
            val location = resp.header("Location")?.trim()
            if (code !in REDIRECT_CODES || location.isNullOrEmpty()) {
                return resp
            }

            resp.close()
            if (hop >= maxRedirects) {
                throw SecurityException("Exceeded maximum safe redirect hops ($maxRedirects)")
            }

            val nextUrl = currentReq.url.resolve(location)
                ?: throw SecurityException("Malformed redirect target")
            if (!isUrlAllowedForRedirect(nextUrl.toString(), allowedSuffixes, blockedSuffixes, requireHttps, exactSyncHosts, syncDnsResolver, strictProbeOnly, probeDnsResolver)) {
                throw SecurityException("Blocked redirect to unsafe or non-allowlisted host: ${nextUrl.host}")
            }

            val nextBuilder = currentReq.newBuilder().url(nextUrl)
            val sameOrigin = currentReq.url.host.equals(nextUrl.host, ignoreCase = true) &&
                currentReq.url.scheme.equals(nextUrl.scheme, ignoreCase = true) &&
                currentReq.url.port == nextUrl.port
            if (!sameOrigin) {
                nextBuilder.removeHeader("Authorization")
                nextBuilder.removeHeader("Cookie")
                nextBuilder.removeHeader("apikey")
                nextBuilder.removeHeader("X-Alger-Token")
                nextBuilder.removeHeader("X-Netease-Cookie")
                nextBuilder.removeHeader("Proxy-Authorization")
            }
            if ((code == 301 || code == 302 || code == 303) &&
                currentReq.method != "GET" &&
                currentReq.method != "HEAD"
            ) {
                nextBuilder.method("GET", null)
            }
            currentReq = nextBuilder.build()
            hop += 1
        }
    }
}
