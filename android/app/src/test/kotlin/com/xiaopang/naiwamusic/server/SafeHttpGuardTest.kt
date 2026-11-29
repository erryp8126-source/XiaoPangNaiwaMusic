package com.xiaopang.naiwamusic.server

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.UnknownHostException

class SafeHttpGuardTest {
    @Test
    fun rejectsLoopbackPrivateMetadataAndUlaIps() {
        val blocked = listOf(
            "127.0.0.1",
            "10.0.0.1",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "224.0.0.1",
            "::1",
            "fc00::1",
            "fd12:3456:789a::1",
            "fe80::1",
            "::ffff:127.0.0.1"
        )
        val dns = SafeHttpGuard.createPublicIpOnlyDns()
        for (ip in blocked) {
            val addr = InetAddress.getByName(ip)
            assertFalse("Expected $ip to be rejected as non-public", SafeHttpGuard.isPublicAddress(addr))
            var threw = false
            try {
                dns.lookup(ip)
            } catch (_: UnknownHostException) {
                threw = true
            }
            assertTrue("Expected public-IP Dns to reject literal $ip", threw)
        }
    }

    @Test
    fun allowsPublicIpv4AndVpnFakeIpAddresses() {
        for (ip in listOf("8.8.8.8", "198.18.0.1", "198.18.10.20", "198.19.255.254", "::ffff:198.18.0.1")) {
            val addr = InetAddress.getByName(ip)
            assertTrue("Expected $ip to be allowed (public or VPN FakeIP)", SafeHttpGuard.isPublicAddress(addr))
        }
        val dns = SafeHttpGuard.createPublicIpOnlyDns()
        assertTrue(dns.lookup("8.8.8.8").isNotEmpty())
        assertTrue(dns.lookup("198.18.0.1").isNotEmpty())
    }

    @Test
    fun publicMediaUrlCheckBlocksPrivateAndNonHttpSchemes() {
        assertFalse(SafeHttpGuard.validatePublicHttpUrlAndResolve("http://127.0.0.1:8080/a.mp3"))
        assertFalse(SafeHttpGuard.validatePublicHttpUrlAndResolve("http://169.254.169.254/latest/meta-data"))
        assertFalse(SafeHttpGuard.validatePublicHttpUrlAndResolve("http://10.0.0.1/a.mp3"))
        assertFalse(SafeHttpGuard.validatePublicHttpUrlAndResolve("http://192.168.1.1/a.mp3"))
        assertFalse(SafeHttpGuard.validatePublicHttpUrlAndResolve("ftp://cdn.example.com/a.mp3"))
        assertTrue(SafeHttpGuard.validatePublicHttpUrlSyntax("https://thirdparty-cdn.example.com/stream.mp3") != null)
        assertTrue(SafeHttpGuard.validatePublicHttpUrlAndResolve("https://198.18.0.1/track.mp3"))
    }

    @Test
    fun customLxAllowsPublicThirdPartyDomainsWhileBlockingLocalPrivateAndSupabase() {
        assertTrue(
            SafeHttpGuard.validateCustomLxUrlSyntax("https://api.example-lx-source.com/music/url?id=123") != null
        )
        assertTrue(
            SafeHttpGuard.validateCustomLxUrlAndResolve("https://1.1.1.1/music/url")
        )
        assertTrue(
            SafeHttpGuard.validateCustomLxUrlAndResolve("http://198.18.0.1/music/url")
        )
        // 内置严格通道仍拒绝未列入白名单的任意第三方域名
        assertFalse(
            SafeHttpGuard.validateUrlAndResolve(
                "https://api.example-lx-source.com/music/url",
                SafeHttpGuard.AUDIO_AND_PROXY_ALLOWED_DOMAINS
            )
        )

        val blockedCustomLxUrls = listOf(
            "https://abc.supabase.co/rest/v1/sync_profiles",
            "https://supabase.co/",
            "http://localhost:30488/song/url",
            "http://sub.localhost/test",
            "http://device.local/api",
            "http://service.internal/api",
            "http://127.0.0.1:30488/song/url",
            "http://169.254.169.254/latest/meta-data/",
            "http://192.168.1.1/api",
            "http://10.0.0.1/api",
            "http://172.16.0.1/api",
            "http://100.64.0.1/api",
            "http://[::1]:30488/song/url",
            "http://[fe80::1]/api",
            "http://[fc00::1]/api",
            "file:///etc/passwd"
        )
        for (url in blockedCustomLxUrls) {
            assertFalse("Expected custom LX guard to block $url", SafeHttpGuard.validateCustomLxUrlAndResolve(url))
        }

        val lxDns = SafeHttpGuard.createCustomLxSafeDns()
        for (host in listOf("abc.supabase.co", "localhost", "127.0.0.1", "169.254.169.254", "192.168.1.1")) {
            var threw = false
            try {
                lxDns.lookup(host)
            } catch (_: UnknownHostException) {
                threw = true
            }
            assertTrue("Expected custom LX Dns to block $host", threw)
        }
    }

    @Test
    fun blocksIpv6TransitionAndEmbeddedIpv4SsrfRangesAndEnforcesRequireHttps() {
        val v4MappedLoopbackHex = InetAddress.getByAddress(
            byteArrayOf(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, -1, -1, 127, 0, 0, 1)
        )
        val v4MappedMetadataHex = InetAddress.getByAddress(
            byteArrayOf(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, -1, -1, -87, -2, -87, -2)
        )
        assertFalse("Expected ::ffff:7f00:1 to be blocked", SafeHttpGuard.isPublicAddress(v4MappedLoopbackHex))
        assertFalse("Expected ::ffff:a9fe:a9fe to be blocked", SafeHttpGuard.isPublicAddress(v4MappedMetadataHex))

        val blockedIpv6Literals = listOf(
            "::127.0.0.1",
            "::ffff:0:127.0.0.1",
            "64:ff9b::127.0.0.1",
            "64:ff9b:1::1",
            "2001::1",
            "2001:2::1",
            "2001:db8::1",
            "2002:7f00:1::",
            "fec0::1",
            "100::1",
            "0:0:0:0:0:0:0:1"
        )
        for (ip in blockedIpv6Literals) {
            val addr = InetAddress.getByName(ip)
            assertFalse("Expected transition/reserved IPv6 $ip to be blocked", SafeHttpGuard.isPublicAddress(addr))
        }

        val publicIpv6 = InetAddress.getByName("2606:4700:4700::1111")
        assertTrue("Expected public IPv6 2606:4700:4700::1111 to be allowed", SafeHttpGuard.isPublicAddress(publicIpv6))

        assertFalse(SafeHttpGuard.validateCustomLxUrlAndResolve("http://[64:ff9b::127.0.0.1]:30488/song/url"))
        assertFalse(SafeHttpGuard.validatePublicHttpUrlAndResolve("http://[::ffff:7f00:1]/song/url"))
        assertFalse(SafeHttpGuard.validateUrlAndResolve("http://ssl.ptlogin2.qq.com/ptqrlogin", SafeHttpGuard.QQ_AUTH_ALLOWED_DOMAINS, requireHttps = true))
        assertTrue(SafeHttpGuard.validateUrlSyntax("https://ssl.ptlogin2.qq.com/ptqrlogin", SafeHttpGuard.QQ_AUTH_ALLOWED_DOMAINS, requireHttps = true) != null)
    }

    @Test
    fun item6AllowsPersistedHttpsSyncHostsBlocksUnregisteredAndStripsCrossHostAuth() {
        val publicIp = listOf(InetAddress.getByName("93.184.216.34"))
        val privateIp = listOf(InetAddress.getByName("192.168.1.25"))
        val publicResolver: (String) -> List<InetAddress> = { publicIp }
        val privateResolver: (String) -> List<InetAddress> = { privateIp }

        assertTrue(SafeHttpGuard.extractRegistrableSyncHost("https://sync.my-nas.example/dav/file.json") == "sync.my-nas.example")
        assertTrue(SafeHttpGuard.extractRegistrableSyncHost("https://my-supabase.example:8443/rest/v1/rpc/ping_sync") == "my-supabase.example")
        assertTrue(SafeHttpGuard.extractRegistrableSyncHost("http://sync.my-nas.example/dav/") == null)
        assertTrue(SafeHttpGuard.extractRegistrableSyncHost("https://127.0.0.1/dav/") == null)
        assertTrue(SafeHttpGuard.extractRegistrableSyncHost("https://192.168.1.10/dav/") == null)
        assertTrue(SafeHttpGuard.extractRegistrableSyncHost("https://nas.local/dav/") == null)

        val savedHosts = setOf("sync.my-nas.example", "my-supabase.example")
        assertTrue(
            SafeHttpGuard.validateSyncUrlAndResolve(
                "https://sync.my-nas.example/dav/file.json",
                savedHosts,
                publicResolver
            )
        )
        assertFalse(
            SafeHttpGuard.validateSyncUrlAndResolve(
                "https://unlisted.public.example/dav/file.json",
                savedHosts,
                publicResolver
            )
        )
        assertFalse(
            SafeHttpGuard.validateSyncUrlAndResolve(
                "https://sub.sync.my-nas.example/dav/file.json",
                savedHosts,
                publicResolver
            )
        )
        assertFalse(
            SafeHttpGuard.validateSyncUrlAndResolve(
                "http://sync.my-nas.example/dav/file.json",
                savedHosts,
                publicResolver
            )
        )
        assertFalse(
            SafeHttpGuard.validateSyncUrlAndResolve(
                "https://sync.my-nas.example/dav/file.json",
                savedHosts,
                privateResolver
            )
        )
        assertFalse(
            SafeHttpGuard.validateSyncUrlAndResolve(
                "https://sync.my-nas.example/dav/file.json",
                emptySet(),
                publicResolver
            )
        )
        // Other proxy requests whitelist is NOT widened
        assertFalse(
            SafeHttpGuard.validateUrlSyntax(
                "https://sync.my-nas.example/dav/file.json",
                SafeHttpGuard.AUDIO_AND_PROXY_ALLOWED_DOMAINS
            ) != null
        )

        // Cross-host redirect between two persisted HTTPS hosts strips Authorization / Cookie / apikey
        val seenRequests = mutableListOf<okhttp3.Request>()
        val mockClient = okhttp3.OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .addInterceptor { chain ->
                val req = chain.request()
                seenRequests.add(req)
                if (req.url.host == "sync.my-nas.example") {
                    okhttp3.Response.Builder()
                        .request(req)
                        .protocol(okhttp3.Protocol.HTTP_1_1)
                        .code(302)
                        .message("Found")
                        .header("Location", "https://my-supabase.example/redirected")
                        .body(okhttp3.ResponseBody.create(null, ""))
                        .build()
                } else {
                    okhttp3.Response.Builder()
                        .request(req)
                        .protocol(okhttp3.Protocol.HTTP_1_1)
                        .code(200)
                        .message("OK")
                        .body(okhttp3.ResponseBody.create(null, """{"ok":true}"""))
                        .build()
                }
            }
            .build()

        val initialReq = okhttp3.Request.Builder()
            .url("https://sync.my-nas.example/dav/file.json")
            .header("Authorization", "Basic dXNlcjpwYXNz")
            .header("Cookie", "sid=secret")
            .header("apikey", "sb_publishable_secret")
            .build()
        SafeHttpGuard.executeSyncWithSafeRedirects(
            mockClient,
            initialReq,
            savedHosts,
            dnsResolver = publicResolver
        ).use { resp ->
            assertTrue(resp.code == 200)
        }
        assertTrue(seenRequests.size == 2)
        assertTrue(seenRequests[1].header("Authorization") == null)
        assertTrue(seenRequests[1].header("Cookie") == null)
        assertTrue(seenRequests[1].header("apikey") == null)

        // Redirect to unlisted host is blocked
        val evilRedirectClient = okhttp3.OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .addInterceptor { chain ->
                okhttp3.Response.Builder()
                    .request(chain.request())
                    .protocol(okhttp3.Protocol.HTTP_1_1)
                    .code(302)
                    .message("Found")
                    .header("Location", "https://evil.example/steal")
                    .body(okhttp3.ResponseBody.create(null, ""))
                    .build()
            }
            .build()
        var blockedUnlistedRedirect = false
        try {
            SafeHttpGuard.executeSyncWithSafeRedirects(
                evilRedirectClient,
                initialReq,
                savedHosts,
                dnsResolver = publicResolver
            ).close()
        } catch (_: SecurityException) {
            blockedUnlistedRedirect = true
        }
        assertTrue("Expected redirect to unlisted host to be blocked", blockedUnlistedRedirect)
    }

    @Test
    fun item6FollowUpPlanSyncHostRegistrationRequiresConfirmationForNewAndLegacyHosts() {
        val publicResolver: (String) -> List<InetAddress> = { listOf(InetAddress.getByName("93.184.216.34")) }

        // Built-in sync hosts (Supabase / Jianguoyun / GitHub) are allowed without requiring custom confirmation
        val builtinPlan = SafeHttpGuard.planSyncHostRegistration(
            rawUrls = listOf("https://pylqgtrhbrbabxrdtkyq.supabase.co", "https://dav.jianguoyun.com/dav/"),
            retainRawUrls = listOf("https://pylqgtrhbrbabxrdtkyq.supabase.co", "https://dav.jianguoyun.com/dav/"),
            existingConfirmedHosts = emptySet()
        )
        assertTrue(builtinPlan.pendingHosts.isEmpty())
        assertTrue(SafeHttpGuard.validateSyncUrlAndResolve("https://dav.jianguoyun.com/dav/", emptySet(), publicResolver))

        // New or upgraded custom host is placed in pendingHosts (NOT auto-confirmed into confirmedHosts)
        val newCustomPlan = SafeHttpGuard.planSyncHostRegistration(
            rawUrls = listOf("https://sync.my-nas.example/dav/"),
            retainRawUrls = listOf("https://sync.my-nas.example/dav/", "https://old-confirmed.example/dav/"),
            existingConfirmedHosts = setOf("old-confirmed.example", "removed-stale.example")
        )
        assertTrue(newCustomPlan.pendingHosts == listOf("sync.my-nas.example"))
        assertTrue("old-confirmed.example" in newCustomPlan.confirmedHosts)
        assertFalse("removed-stale.example" in newCustomPlan.confirmedHosts)
        assertFalse("sync.my-nas.example" in newCustomPlan.confirmedHosts)
    }
}
