package com.xiaopang.naiwamusic.player

import com.xiaopang.naiwamusic.player.MusicPlaybackService.Companion.SpeculativePrefetchResolution
import com.xiaopang.naiwamusic.player.MusicPlaybackService.NativeQueueItem
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.net.URLDecoder

class QueueDownloadPlaybackTest {
    private val original = NativeQueueItem(
        "123", "song", "artist", "album", "", "https://audio.example/old.mp3", "netease", 180_000L,
        preferDownloaded = true
    )

    @Test
    fun offlineHandoffResolvesOneIdAndDoesNotWaitForConnectivityOrChangeTheQueue() = runBlocking {
        val path = "/storage/Music/示例 #+ %25.mp3"
        for (id in listOf("123", "ext_qq_23", "sh_abc_19")) {
            val queued = original.copy(id = id)
            val requested = mutableListOf<String>()
            val selected = queued.forPlayback { requested.add(it); path }
            assertEquals(listOf(id), requested)
            assertEquals(id, selected.id)
            val playback = MusicPlaybackService.resolveQueueTarget(
                localOrComplete = { selected.url.startsWith("local:///") },
                online = { false },
                wait = { error("Downloaded songs must not wait for a network") },
                resolve = { selected.url }
            )
            assertTrue(playback!!.startsWith("local:///"))
            assertEquals(path, URLDecoder.decode(playback.removePrefix("local:///"), "UTF-8"))
            assertEquals(original.url, queued.url)
            assertSame(queued, queued.forPlayback { null })
        }
    }

    @Test
    fun invalidOrUnavailableDownloadKeepsOriginalAndFallsBackToNetworkAfterReconnection() = runBlocking {
        for (bad in listOf(null, "", "relative.mp3", "//host/file.mp3", "https://example.com/song.mp3")) {
            assertSame(original, original.forPlayback { bad })
        }
        val missing = original.forPlayback { throw IOException("unmounted") }
        assertSame(original, missing)
        var connected = false
        var waits = 0
        val url = MusicPlaybackService.resolveQueueTarget(
            localOrComplete = { missing.url.startsWith("local:///") },
            online = { connected },
            wait = { waits++; connected = true },
            resolve = { missing.url }
        )
        assertEquals(1, waits)
        assertEquals(original.url, url)
    }

    @Test
    fun onlyEligibleSongIdsReachTheDownloadIndex() {
        var calls = 0
        for (item in listOf(
            original.copy(preferDownloaded = false), original.copy(isPodcast = true),
            original.copy(source = "bilibili"), original.copy(source = "local"),
            original.copy(url = "local:///%2Fa.mp3"), original.copy(id = "0"),
            original.copy(id = "ext_../x"), original.copy(id = "local_123"), original.copy(id = "BV123")
        )) {
            assertSame(item, item.forPlayback { calls++; "/storage/a.mp3" })
        }
        assertEquals(0, calls)
    }

    @Test
    fun downloadOrRemovalInvalidatesOnlyTheAffectedPreparedTrack() {
        val remote = original.copy(preferDownloaded = false)
        val before = listOf(remote, original.copy(id = "456"))
        val after = listOf(original, original.copy(id = "456"))
        assertTrue(NativeQueueItem.downloadChoiceChanged("123", before, after))
        assertTrue(NativeQueueItem.downloadChoiceChanged("123", after, before))
        assertFalse(NativeQueueItem.downloadChoiceChanged("456", before, after))
        assertFalse(NativeQueueItem.downloadChoiceChanged("123", before, null))
        assertFalse(NativeQueueItem.downloadChoiceChanged("", before, after))
    }

    @Test
    fun completeCacheWinsOverRememberedLinkWithoutLookingItUp() {
        val url = original.cachedPlaybackUrl(true) { error("No CDN URL needed") }
        assertEquals(MusicPlaybackService.LOCAL_CACHE_SYNTHETIC_URL_PREFIX + original.id, url)
        assertEquals(original.url, original.cachedPlaybackUrl(false) { original.url })
        assertNull(original.cachedPlaybackUrl(false) { null })
    }

    @Test
    fun resolveQueueItemUrlWithOutcomeUsesCompleteDiskCacheOrSkipsWhenIgnoreCachesTrue() {
        val target = original.copy(id = "789", preferDownloaded = false)
        val checkedCandidates = mutableListOf<NativeQueueItem>()
        val cachedHit = MusicPlaybackService.resolveQueueItemUrlWithOutcome(
            item = target,
            localServerPort = 30488,
            ignoreCaches = false,
            isCompleteCached = { candidate ->
                checkedCandidates.add(candidate)
                true
            },
            lookupRememberedUrl = { error("Must not lookup remembered URL when complete cache hits") },
            resolveCatalogSource = { error("Must not invoke remote catalog resolver when complete cache hits") }
        )
        assertEquals(listOf(target), checkedCandidates)
        assertEquals(MusicPlaybackService.LOCAL_CACHE_SYNTHETIC_URL_PREFIX + target.id, cachedHit.url)
        assertFalse(cachedHit.stopSpeculativePrequeue)

        var remoteCalls = 0
        val refreshed = MusicPlaybackService.resolveQueueItemUrlWithOutcome(
            item = target,
            localServerPort = 30488,
            ignoreCaches = true,
            isCompleteCached = { error("Must not query disk cache when ignoreCaches=true") },
            lookupRememberedUrl = { error("Must not lookup remembered URL when ignoreCaches=true") },
            resolveCatalogSource = { candidate ->
                remoteCalls++
                assertSame(target, candidate)
                SpeculativePrefetchResolution(url = "https://cdn.example/fresh-789.mp3")
            }
        )
        assertEquals(1, remoteCalls)
        assertEquals("https://cdn.example/fresh-789.mp3", refreshed.url)
    }

    @Test
    fun mixedQueueStopsSpeculativePrequeueAtUndownloadedSelfHostedWithoutProbingOrJumpingToNext() = runBlocking {
        val port = 30488
        val localA = NativeQueueItem(
            id = "local_a",
            name = "Local A",
            artist = "Artist A",
            album = "Album A",
            cover = "",
            url = "local:///%2Fstorage%2FMusic%2Fa.wav",
            source = "local",
            dt = 180_000L
        )
        val unavailablePrivateB = NativeQueueItem(
            id = "sh_srv1_b001",
            name = "WebDAV B",
            artist = "Artist B",
            album = "NAS",
            cover = "",
            url = "http://127.0.0.1:$port/selfhosted/stream?serverId=sh_srv1&item=%2Fmusic%2Fb.flac&token=t1",
            source = "selfhosted",
            dt = 210_000L,
            preferDownloaded = true
        )
        val normalC = NativeQueueItem(
            id = "3003",
            name = "Public C",
            artist = "Artist C",
            album = "Album C",
            cover = "",
            url = "",
            source = "netease",
            dt = 200_000L
        )

        for (activePlayUrl in listOf(
            // 本地文件 / 已下载本地文件（含当前条目 source 仍为 selfhosted 但实际播放地址为 local:/// 的场景）
            "local:///%2Fstorage%2FMusic%2Fa.wav",
            "local:///%2Fstorage%2FMusic%2Fdownloaded_selfhosted_a.flac",
            // 完整缓存合成地址
            "${MusicPlaybackService.LOCAL_CACHE_SYNTHETIC_URL_PREFIX}1001",
            // 普通公网歌曲
            "https://cdn.example.org/public-a.mp3",
            // 另一台私有服务器流
            "http://127.0.0.1:$port/selfhosted/stream?serverId=sh_other_srv&item=%2Fmusic%2Fa.flac&token=t1"
        )) {
            val lookupIds = mutableListOf<String>()
            var catalogResolveCalls = 0
            val currentItem = if (activePlayUrl.contains("downloaded_selfhosted_a")) {
                NativeQueueItem(
                    id = "sh_srv1_a000",
                    name = "Downloaded SelfHosted A",
                    artist = "Artist A",
                    album = "NAS",
                    cover = "",
                    url = activePlayUrl,
                    source = "selfhosted",
                    dt = 180_000L,
                    preferDownloaded = true
                )
            } else {
                localA
            }
            val mixedQueue = listOf(currentItem, unavailablePrivateB, normalC)

            val picked = MusicPlaybackService.selectNormalQueueSpeculativePrequeue(
                queue = mixedQueue,
                currentIndex = 0,
                currentSongId = currentItem.id,
                maxAttempts = 8,
                itemId = { it.id },
                isCancelled = { false },
                resolveItem = { candidate ->
                    val prepared = candidate.forPlayback { id ->
                        lookupIds.add(id)
                        null
                    }
                    MusicPlaybackService.resolveQueueItemUrlWithOutcome(
                        item = prepared,
                        localServerPort = port,
                        speculativePrefetch = true,
                        currentActivePlayUrl = activePlayUrl,
                        resolveCatalogSource = {
                            catalogResolveCalls++
                            SpeculativePrefetchResolution(url = "https://cdn.example.org/c.mp3")
                        }
                    )
                }
            )

            assertNull("Must stop speculative prequeue at B for activePlayUrl=$activePlayUrl", picked)
            assertEquals(listOf("sh_srv1_b001"), lookupIds)
            assertEquals("Must never jump past B to resolve C during speculative prequeue", 0, catalogResolveCalls)
        }
    }

    @Test
    fun downloadedSelfHostedAndSameServerPrivateContinuousPlaybackRemainPrequeueable() = runBlocking {
        val port = 30488
        val localA = NativeQueueItem(
            id = "local_a",
            name = "Local A",
            artist = "Artist A",
            album = "Album A",
            cover = "",
            url = "local:///%2Fstorage%2FMusic%2Fa.wav",
            source = "local",
            dt = 180_000L
        )
        val privateB = NativeQueueItem(
            id = "sh_srv1_b002",
            name = "Private B",
            artist = "Artist B",
            album = "NAS",
            cover = "",
            url = "http://127.0.0.1:$port/selfhosted/stream?serverId=sh_srv1&item=%2Fmusic%2FA%2BB.flac&token=t1",
            source = "selfhosted",
            dt = 215_000L,
            preferDownloaded = true
        )
        val normalC = NativeQueueItem(
            id = "3004",
            name = "Public C",
            artist = "Artist C",
            album = "Album C",
            cover = "",
            url = "https://cdn.example.org/c.mp3",
            source = "netease",
            dt = 200_000L
        )

        // 1. 混合队列中 B 命中可用本机下载时仍正常预排本地文件
        val downloadedPath = "/storage/emulated/0/Music/A+B.flac"
        val pickedDownloaded = MusicPlaybackService.selectNormalQueueSpeculativePrequeue(
            queue = listOf(localA, privateB, normalC),
            currentIndex = 0,
            currentSongId = localA.id,
            maxAttempts = 8,
            itemId = { it.id },
            isCancelled = { false },
            resolveItem = { candidate ->
                val prepared = candidate.forPlayback { id ->
                    if (id == privateB.id) downloadedPath else null
                }
                MusicPlaybackService.resolveQueueItemUrlWithOutcome(
                    item = prepared,
                    localServerPort = port,
                    speculativePrefetch = true,
                    currentActivePlayUrl = localA.url
                )
            }
        )
        assertNotNull(pickedDownloaded)
        assertEquals(1, pickedDownloaded!!.index)
        assertTrue(pickedDownloaded.url.startsWith("local:///"))
        assertEquals(downloadedPath, URLDecoder.decode(pickedDownloaded.url.removePrefix("local:///"), "UTF-8"))

        // 2. 同一私有服务器正在正常流式播放 A 时，同服务器下一首未下载私有曲目 B 保留连续预排
        val activePrivateAUrl = "http://127.0.0.1:$port/selfhosted/stream?serverId=sh_srv1&item=%2Fmusic%2Fa.flac&token=t1"
        val privateA = privateB.copy(id = "sh_srv1_a001", name = "Private A", url = activePrivateAUrl)
        val pickedSameServer = MusicPlaybackService.selectNormalQueueSpeculativePrequeue(
            queue = listOf(privateA, privateB, normalC),
            currentIndex = 0,
            currentSongId = privateA.id,
            maxAttempts = 8,
            itemId = { it.id },
            isCancelled = { false },
            resolveItem = { candidate ->
                val prepared = candidate.forPlayback { null }
                MusicPlaybackService.resolveQueueItemUrlWithOutcome(
                    item = prepared,
                    localServerPort = port,
                    speculativePrefetch = true,
                    currentActivePlayUrl = activePrivateAUrl
                )
            }
        )
        assertNotNull(pickedSameServer)
        assertEquals(1, pickedSameServer!!.index)
        assertEquals(privateB.url, pickedSameServer.url)
    }

    @Test
    fun realSelectionResolvesValidSelfHostedLoopbackUriInOrderAndPreservesPublicHttpBehavior() = runBlocking {
        val port = 30488
        val localA = NativeQueueItem(
            id = "local_a",
            name = "Local A",
            artist = "Artist A",
            album = "Album A",
            cover = "",
            url = "local:///%2Fstorage%2FMusic%2Fa.wav",
            source = "local",
            dt = 180_000L
        )
        val validLoopbackB = "http://127.0.0.1:$port/selfhosted/stream?serverId=sh_srv1&item=tr_99&token=sess_tok"
        val privateB = NativeQueueItem(
            id = "sh_srv1_b099",
            name = "Private B",
            artist = "Artist B",
            album = "NAS",
            cover = "",
            url = validLoopbackB,
            source = "selfhosted",
            dt = 210_000L,
            preferDownloaded = true
        )
        val publicHttpC = NativeQueueItem(
            id = "BV1xx411c7mD",
            name = "Public HTTP C",
            artist = "Uploader",
            album = "",
            cover = "",
            url = "https://cdn.example.org/video-audio.m4a",
            source = "bilibili",
            dt = 240_000L
        )
        val neteaseD = NativeQueueItem(
            id = "4004",
            name = "Netease D",
            artist = "Singer D",
            album = "",
            cover = "",
            url = "",
            source = "netease",
            dt = 195_000L
        )
        val queue = listOf(localA, privateB, publicHttpC, neteaseD)

        // 1. A 自然结束或手动切下一首（非推测预排）：按顺序真实选中有效 B 并取回当前端口回环 URI
        val selectedB = MusicPlaybackService.selectNativeQueueAdvanceTarget(
            queue = queue,
            currentIndex = 0,
            delta = 1,
            currentSongId = localA.id,
            skipCurrentOnFailure = false,
            prepareItem = { it.forPlayback { null } },
            resolveUrl = { item ->
                MusicPlaybackService.resolveQueueItemUrlWithOutcome(
                    item = item,
                    localServerPort = port,
                    speculativePrefetch = false,
                    resolveCatalogSource = { SpeculativePrefetchResolution(url = "https://cdn.example.org/d.mp3") }
                ).url
            }
        )
        assertNotNull(selectedB)
        assertEquals(1, selectedB!!.index)
        assertEquals(privateB.id, selectedB.item.id)
        assertEquals(validLoopbackB, selectedB.url)

        // 2. 普通公网 HTTP 来源（如 Bilibili / 普通在线歌曲）在推测预排与实际选中时均保持原行为
        val prequeuedPublicHttp = MusicPlaybackService.selectNormalQueueSpeculativePrequeue(
            queue = listOf(localA, publicHttpC, neteaseD),
            currentIndex = 0,
            currentSongId = localA.id,
            maxAttempts = 8,
            itemId = { it.id },
            isCancelled = { false },
            resolveItem = { item ->
                MusicPlaybackService.resolveQueueItemUrlWithOutcome(
                    item = item.forPlayback { null },
                    localServerPort = port,
                    speculativePrefetch = true,
                    currentActivePlayUrl = localA.url
                )
            }
        )
        assertNotNull(prequeuedPublicHttp)
        assertEquals(1, prequeuedPublicHttp!!.index)
        assertEquals(publicHttpC.url, prequeuedPublicHttp.url)

        // 普通在线曲目临时无结果（未被失败提示抑制）时仍可继续尝试下一首公网曲目
        val prequeuedAfterTransientNull = MusicPlaybackService.selectNormalQueueSpeculativePrequeue(
            queue = listOf(localA, neteaseD, publicHttpC),
            currentIndex = 0,
            currentSongId = localA.id,
            maxAttempts = 8,
            itemId = { it.id },
            isCancelled = { false },
            resolveItem = { item ->
                MusicPlaybackService.resolveQueueItemUrlWithOutcome(
                    item = item.forPlayback { null },
                    localServerPort = port,
                    speculativePrefetch = true,
                    currentActivePlayUrl = localA.url,
                    resolveCatalogSource = { SpeculativePrefetchResolution(url = null) }
                )
            }
        )
        assertNotNull(prequeuedAfterTransientNull)
        assertEquals(2, prequeuedAfterTransientNull!!.index)
        assertEquals(publicHttpC.url, prequeuedAfterTransientNull.url)
    }

    @Test
    fun stalePortsAndForgedPrivateOrCredentialedUrlsNeverFallBackToGenericHttp() = runBlocking {
        val activePort = 30488
        val stalePort = 29111
        val localA = NativeQueueItem(
            id = "local_a",
            name = "Local A",
            artist = "Artist A",
            album = "",
            cover = "",
            url = "local:///%2Fstorage%2FMusic%2Fa.wav",
            source = "local",
            dt = 180_000L
        )
        val validPublicC = NativeQueueItem(
            id = "BV1validPublic",
            name = "Valid Public C",
            artist = "Uploader",
            album = "",
            cover = "",
            url = "https://cdn.example.org/public-c.m4a",
            source = "bilibili",
            dt = 200_000L
        )

        val invalidCandidates = listOf(
            // 旧端口（进程重启后残留的已过期回环端口）
            NativeQueueItem(
                "sh_1_oldport", "Stale Port", "A", "", "",
                "http://127.0.0.1:$stalePort/selfhosted/stream?serverId=sh_1&item=tr1&token=t",
                "selfhosted", 180_000L
            ),
            // 非回环局域网/公网伪造私有地址
            NativeQueueItem(
                "sh_1_lan", "LAN Host", "A", "", "",
                "http://192.168.1.50:$activePort/selfhosted/stream?serverId=sh_1&item=tr1",
                "selfhosted", 180_000L
            ),
            NativeQueueItem(
                "sh_1_localhost", "Localhost Name", "A", "", "",
                "http://localhost:$activePort/selfhosted/stream?serverId=sh_1&item=tr1",
                "selfhosted", 180_000L
            ),
            NativeQueueItem(
                "sh_1_octal", "Octal IPv4", "A", "", "",
                "http://0177.0.0.1:$activePort/selfhosted/stream?serverId=sh_1&item=tr1",
                "selfhosted", 180_000L
            ),
            NativeQueueItem(
                "sh_1_remote", "Direct Remote Private", "A", "", "",
                "https://nas.example.com/webdav/song.flac",
                "selfhosted", 180_000L
            ),
            // 带凭据（userInfo）URL
            NativeQueueItem(
                "sh_1_cred", "Credentialed Loopback", "A", "", "",
                "http://admin:secret@127.0.0.1:$activePort/selfhosted/stream?serverId=sh_1&item=tr1",
                "selfhosted", 180_000L
            ),
            NativeQueueItem(
                "BV_cred", "Credentialed Public", "A", "", "",
                "https://admin:secret@cdn.example.org/song.m4a",
                "bilibili", 180_000L
            ),
            // 伪造非 selfhosted source 企图借通用 HTTP 兜底绕过回环/私网校验
            NativeQueueItem(
                "BV_forged_loopback", "Forged Loopback Source", "A", "", "",
                "http://127.0.0.1:$activePort/selfhosted/stream?serverId=sh_1&item=tr1",
                "bilibili", 180_000L
            ),
            NativeQueueItem(
                "BV_forged_stale_loopback", "Forged Stale Loopback", "A", "", "",
                "http://127.0.0.1:$stalePort/stream.mp3",
                "bilibili", 180_000L
            ),
            NativeQueueItem(
                "BV_forged_lan", "Forged LAN Stream", "A", "", "",
                "http://192.168.1.25:8096/audio.mp3",
                "bilibili", 180_000L
            ),
            NativeQueueItem(
                "BV_forged_ipv6_loopback", "Forged IPv6 Loopback", "A", "", "",
                "http://[::1]:$activePort/audio.mp3",
                "bilibili", 180_000L
            )
        )

        val cache = BackgroundPrefetchFailureCache()
        for (bad in invalidCandidates) {
            val specOutcome = MusicPlaybackService.resolveQueueItemUrlWithOutcome(
                item = bad,
                localServerPort = activePort,
                speculativePrefetch = true,
                currentActivePlayUrl = "http://127.0.0.1:$activePort/selfhosted/stream?serverId=sh_1&item=tr0&token=t"
            )
            assertNull("Speculative resolve must reject ${bad.id}: ${bad.url}", specOutcome.url)

            val realOutcome = MusicPlaybackService.resolveQueueItemUrlWithOutcome(
                item = bad,
                localServerPort = activePort,
                speculativePrefetch = false
            )
            assertNull("Real resolve must reject ${bad.id}: ${bad.url}", realOutcome.url)

            // 即使塞进多源解析的 fallbackExistingHttpUrl 也绝不可当作备用地址返回
            val unblockFallback = MusicPlaybackService.resolveMultiSourceWithPrefetchStopLoss(
                cache = cache,
                speculativePrefetch = false,
                songId = bad.id,
                songName = "Song",
                artists = "Artist",
                itemSource = bad.source,
                quality = "higher",
                accountFingerprint = "guest",
                configuredSources = listOf("kuwo"),
                expectedDurationMs = 180_000L,
                fallbackExistingHttpUrl = bad.url,
                isOnline = { true },
                isSourceCooled = { false },
                stillSameContext = { true },
                runUnblock = { _, _ -> null }
            )
            assertNull("Multi-source fallback must reject ${bad.id}: ${bad.url}", unblockFallback.url)

            // 实际切歌遇到旧端口/伪造私有地址时不会误播该地址，而是安全跳过并选中后续合法曲目 C
            val advanced = MusicPlaybackService.selectNativeQueueAdvanceTarget(
                queue = listOf(localA, bad, validPublicC),
                currentIndex = 0,
                delta = 1,
                currentSongId = localA.id,
                skipCurrentOnFailure = false,
                prepareItem = { it.forPlayback { null } },
                resolveUrl = { candidate ->
                    MusicPlaybackService.resolveQueueItemUrlWithOutcome(
                        item = candidate,
                        localServerPort = activePort,
                        speculativePrefetch = false
                    ).url
                }
            )
            assertNotNull("Advance must skip invalid ${bad.id} to valid C", advanced)
            assertEquals(2, advanced!!.index)
            assertEquals(validPublicC.url, advanced.url)
        }
    }
}
