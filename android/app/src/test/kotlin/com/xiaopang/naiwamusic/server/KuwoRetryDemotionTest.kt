package com.xiaopang.naiwamusic.server

import com.xiaopang.naiwamusic.server.MusicUnblockEngine.Companion.KUWO_HARD_REJECT_DEMOTION_TTL_MS
import com.xiaopang.naiwamusic.server.MusicUnblockEngine.Companion.SourceOutcomeCategory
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
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class KuwoRetryDemotionTest {

    private fun jsonResp(req: Request, code: Int, body: String): Response =
        Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(code)
            .message(if (code in 200..299) "OK" else "ERR")
            .body(body.toResponseBody("application/json; charset=utf-8".toMediaType()))
            .build()

    private fun audioResp(req: Request, totalBytes: Long): Response =
        Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(206)
            .message("Partial Content")
            .header("Content-Type", "audio/mpeg")
            .header("Content-Range", "bytes 0-1/$totalBytes")
            .body(byteArrayOf(0x49, 0x44).toResponseBody("audio/mpeg".toMediaType()))
            .build()

    private fun kuwoItem(rid: String, name: String, artist: String, durationSec: Int): String =
        """{"MUSICRID":"MUSIC_$rid","SONGNAME":"$name","ARTIST":"$artist","DURATION":"$durationSec"}"""

    private fun kuwoSearchJson(items: List<String>): String =
        """{"abslist":[${items.joinToString(",")}]}"""

    private fun makeEngine(
        nowMs: AtomicLong,
        textHttpExecutor: (Request) -> Response,
        probeExecutor: (Request) -> Response
    ): MusicUnblockEngine {
        val engine = MusicUnblockEngine(
            clockMs = { nowMs.get() },
            customProbeExecutor = probeExecutor
        )
        engine.configureSourceDiagnosticsTesting(
            textHttpExecutor = textHttpExecutor,
            gdRetryDelayMs = 0L
        )
        return engine
    }

    @Test
    fun forceRefreshPromotesStrictRank4AfterHardShortRejectsWithoutIncreasingBudget() {
        val now = AtomicLong(1_000_000L)
        val searchCount = AtomicInteger(0)
        val probedRids = CopyOnWriteArrayList<String>()
        val items = listOf(
            kuwoItem("101", "月光奏鸣曲", "Noble Music Project", 316),
            kuwoItem("102", "月光奏鸣曲", "Noble Music Project", 316),
            kuwoItem("103", "月光奏鸣曲", "Noble Music Project", 316),
            kuwoItem("104", "月光奏鸣曲", "Noble Music Project", 316)
        )
        val engine = makeEngine(
            nowMs = now,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> {
                        searchCount.incrementAndGet()
                        jsonResp(req, 200, kuwoSearchJson(items))
                    }
                    url.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid") ?: ""
                        probedRids.add(rid)
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                    }
                    url.contains("www.kuwo.cn/api/v1/www/music/playUrl") ->
                        jsonResp(req, 200, """{"data":{"url":""}}""")
                    else -> jsonResp(req, 200, "{}")
                }
            },
            probeExecutor = { req ->
                if (req.url.toString().contains("kw_104.mp3")) audioResp(req, 13_631_488L)
                else audioResp(req, 181_521L)
            }
        )

        // Calling forceRefresh=true WITHOUT prior hard rejects must NOT skip #1-#3
        val blindRefreshEngine = makeEngine(
            nowMs = AtomicLong(5_000_000L),
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(items))
                    url.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid") ?: ""
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/blind_$rid.mp3"}""")
                    }
                    else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                }
            },
            probeExecutor = { req -> audioResp(req, 181_521L) }
        )
        assertNull(blindRefreshEngine.unblock("1442253642", "月光奏鸣曲", "Noble Music Project", listOf("kuwo"), 316_160L, forceRefresh = true))
        assertFalse(blindRefreshEngine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.retryDemotionApplied)

        // Round 1 (forceRefresh=false): probes 101, 102, 103 and records hard rejects
        assertNull(engine.unblock("1442253642", "月光奏鸣曲", "Noble Music Project", listOf("kuwo"), 316_160L, forceRefresh = false))
        assertEquals(listOf("101", "102", "103"), probedRids.toList())
        assertEquals(SourceOutcomeCategory.AUDIO_REJECTED_DURATION, engine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.category)
        assertFalse(engine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.retryDemotionApplied)
        assertEquals(1, searchCount.get())

        // Fresh non-refresh click (forceRefresh=false) must keep original order 101,102,103
        probedRids.clear()
        assertNull(engine.unblock("1442253642", "月光奏鸣曲", "Noble Music Project", listOf("kuwo"), 316_160L, forceRefresh = false))
        assertEquals(listOf("101", "102", "103"), probedRids.toList())
        assertFalse(engine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.retryDemotionApplied)

        // Round 2 (forceRefresh=true within 30s): promotes strict rank #4 FIRST, single search, 1 probe, succeeds!
        probedRids.clear()
        searchCount.set(0)
        val winner = engine.unblock("1442253642", "月光奏鸣曲", "Noble Music Project", listOf("kuwo"), 316_160L, forceRefresh = true)
        assertNotNull(winner)
        assertEquals("https://cdn.example.org/kw_104.mp3", winner!!.url)
        assertEquals(listOf("104"), probedRids.toList())
        assertEquals(1, searchCount.get())
        assertTrue(engine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.retryDemotionApplied)

        // After success, demotion entry for that track is cleared
        engine.clearVerifiedCache()
        probedRids.clear()
        // Re-verify: cache clear also clears demotions so next forceRefresh starts from 101
        val itemsAllShort = items
        val engine2 = makeEngine(
            nowMs = now,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(itemsAllShort))
                    url.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid") ?: ""
                        probedRids.add(rid)
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                    }
                    else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                }
            },
            probeExecutor = { req -> audioResp(req, 181_521L) }
        )
        assertNull(engine2.unblock("1442253642", "月光奏鸣曲", "Noble Music Project", listOf("kuwo"), 316_160L, forceRefresh = false))
        engine2.clearVerifiedCache()
        probedRids.clear()
        assertNull(engine2.unblock("1442253642", "月光奏鸣曲", "Noble Music Project", listOf("kuwo"), 316_160L, forceRefresh = true))
        assertEquals(listOf("101", "102", "103"), probedRids.toList())
        assertFalse(engine2.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.retryDemotionApplied)
    }

    @Test
    fun strictGuardNeverPromotesLiveBlankArtistWrongArtistOrDurationDriftRank4() {
        val badCandidates = listOf(
            kuwoItem("204", "Fairytale Of New York (Live)", "The Pogues", 275),
            kuwoItem("204", "Fairytale Of New York", "", 275),
            kuwoItem("204", "Fairytale Of New York", "未知歌手", 275),
            kuwoItem("204", "Fairytale Of New York", "Unknown Artist", 275),
            kuwoItem("204", "Fairytale Of New York", "Different Band", 275),
            kuwoItem("204", "Fairytale Of New York", "The Pogues", 305)
        )
        for ((idx, bad4) in badCandidates.withIndex()) {
            val now = AtomicLong(2_000_000L)
            val probedRids = CopyOnWriteArrayList<String>()
            val items = listOf(
                kuwoItem("201", "Fairytale Of New York", "The Pogues", 275),
                kuwoItem("202", "Fairytale Of New York", "The Pogues", 275),
                kuwoItem("203", "Fairytale Of New York", "The Pogues", 275),
                bad4
            )
            val engine = makeEngine(
                nowMs = now,
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(items))
                        url.contains("antiserver.kuwo.cn") -> {
                            val rid = req.url.queryParameter("rid") ?: ""
                            probedRids.add(rid)
                            jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                        }
                        else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                    }
                },
                probeExecutor = { req ->
                    if (req.url.toString().contains("kw_204.mp3")) audioResp(req, 13_631_488L)
                    else audioResp(req, 181_521L)
                }
            )

            assertNull("case=$idx r1", engine.unblock("21924988", "Fairytale Of New York", "The Pogues", listOf("kuwo"), 275_896L))
            probedRids.clear()
            assertNull("case=$idx r2 must not promote bad #4", engine.unblock("21924988", "Fairytale Of New York", "The Pogues", listOf("kuwo"), 275_896L, forceRefresh = true))
            assertEquals("case=$idx probed order", listOf("201", "202", "203"), probedRids.toList())
            assertFalse("case=$idx demotion flag", engine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.retryDemotionApplied)
        }
    }

    @Test
    fun noStrictAlternativeRetainsOriginalCandidatesAsFallback() {
        val now = AtomicLong(3_000_000L)
        val round = AtomicInteger(1)
        val probedRids = CopyOnWriteArrayList<String>()
        val items = listOf(
            kuwoItem("301", "Canon in D", "Johann Pachelbel", 245),
            kuwoItem("302", "Canon in D", "Johann Pachelbel", 245),
            kuwoItem("303", "Canon in D", "Johann Pachelbel", 245)
        )
        val engine = makeEngine(
            nowMs = now,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(items))
                    url.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid") ?: ""
                        probedRids.add(rid)
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                    }
                    else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                }
            },
            probeExecutor = { req ->
                if (round.get() == 2 && req.url.toString().contains("kw_302.mp3")) audioResp(req, 13_631_488L)
                else audioResp(req, 181_521L)
            }
        )

        assertNull(engine.unblock("560780790", "Canon in D", "Johann Pachelbel", listOf("kuwo"), 245_000L))
        round.set(2)
        probedRids.clear()
        val winner = engine.unblock("560780790", "Canon in D", "Johann Pachelbel", listOf("kuwo"), 245_000L, forceRefresh = true)
        assertNotNull(winner)
        assertEquals("https://cdn.example.org/kw_302.mp3", winner!!.url)
        assertEquals(listOf("301", "302"), probedRids.toList())
        assertFalse(engine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.retryDemotionApplied)
    }

    @Test
    fun transientErrors429CancelAndMixedOutcomeNeverTriggerDemotion() {
        val items = listOf(
            kuwoItem("401", "测试曲", "歌手甲", 240),
            kuwoItem("402", "测试曲", "歌手甲", 240),
            kuwoItem("403", "测试曲", "歌手甲", 240),
            kuwoItem("404", "测试曲", "歌手甲", 240)
        )
        val modes = listOf("timeout", "network", "429", "403", "empty_only", "short_then_429")
        for (mode in modes) {
            val now = AtomicLong(4_000_000L)
            val round = AtomicInteger(1)
            val probedRids = CopyOnWriteArrayList<String>()
            val engine = makeEngine(
                nowMs = now,
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(items))
                        url.contains("antiserver.kuwo.cn") -> {
                            val rid = req.url.queryParameter("rid") ?: ""
                            probedRids.add(rid)
                            if (round.get() == 1 && mode == "empty_only") jsonResp(req, 200, """{"url":""}""")
                            else jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                        }
                        url.contains("playUrl") -> {
                            if (round.get() == 1 && mode == "short_then_429") jsonResp(req, 429, """{"msg":"rate limit"}""")
                            else jsonResp(req, 200, """{"data":{"url":""}}""")
                        }
                        else -> jsonResp(req, 200, "{}")
                    }
                },
                probeExecutor = { req ->
                    if (round.get() == 1) {
                        when (mode) {
                            "timeout" -> throw SocketTimeoutException("read timeout")
                            "network" -> throw ConnectException("offline")
                            "429" -> jsonResp(req, 429, "too many")
                            "403" -> jsonResp(req, 403, "forbidden")
                            else -> audioResp(req, 181_521L)
                        }
                    } else {
                        audioResp(req, 181_521L)
                    }
                }
            )
            assertNull("mode=$mode r1", engine.unblock("90001", "测试曲", "歌手甲", listOf("kuwo"), 240_000L))
            round.set(2)
            probedRids.clear()
            assertNull("mode=$mode r2", engine.unblock("90001", "测试曲", "歌手甲", listOf("kuwo"), 240_000L, forceRefresh = true))
            assertEquals("mode=$mode must keep 401..403", listOf("401", "402", "403"), probedRids.toList())
            assertFalse("mode=$mode must not demote", engine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.retryDemotionApplied)
        }

        // Cancelled round after candidate #1 hard-reject must NOT record demotion
        val cancelFlag = AtomicBoolean(false)
        val cancelProbes = CopyOnWriteArrayList<String>()
        val cancelEngine = makeEngine(
            nowMs = AtomicLong(4_500_000L),
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(items))
                    url.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid") ?: ""
                        cancelProbes.add(rid)
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                    }
                    else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                }
            },
            probeExecutor = { req ->
                if (req.url.toString().contains("kw_401.mp3")) cancelFlag.set(true)
                audioResp(req, 181_521L)
            }
        )
        assertNull(
            cancelEngine.unblock(
                "90002", "测试曲", "歌手甲", listOf("kuwo"), 240_000L,
                isCancelled = { cancelFlag.get() }
            )
        )
        cancelFlag.set(false)
        cancelProbes.clear()
        assertNull(cancelEngine.unblock("90002", "测试曲", "歌手甲", listOf("kuwo"), 240_000L, forceRefresh = true))
        assertEquals(listOf("401", "402", "403"), cancelProbes.toList())
        assertFalse(cancelEngine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.retryDemotionApplied)
    }

    @Test
    fun crossSongIsolationTtlExpiryAndClearGenerationBlockStaleWriteback() {
        val now = AtomicLong(10_000_000L)
        val probedRids = CopyOnWriteArrayList<String>()
        val itemsA = listOf(
            kuwoItem("501", "Song Alpha", "Artist One", 240),
            kuwoItem("502", "Song Alpha", "Artist One", 240),
            kuwoItem("503", "Song Alpha", "Artist One", 240),
            kuwoItem("504", "Song Alpha", "Artist One", 240)
        )
        val itemsB = listOf(
            kuwoItem("501", "Song Beta", "Artist Two", 240),
            kuwoItem("502", "Song Beta", "Artist Two", 240),
            kuwoItem("503", "Song Beta", "Artist Two", 240),
            kuwoItem("504", "Song Beta", "Artist Two", 240)
        )
        val engine = makeEngine(
            nowMs = now,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> {
                        val isBeta = url.contains("Beta")
                        jsonResp(req, 200, kuwoSearchJson(if (isBeta) itemsB else itemsA))
                    }
                    url.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid") ?: ""
                        probedRids.add(rid)
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                    }
                    else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                }
            },
            probeExecutor = { req -> audioResp(req, 181_521L) }
        )

        // Track A hard-rejects 501-503
        assertNull(engine.unblock("1001", "Song Alpha", "Artist One", listOf("kuwo"), 240_000L))
        // Track B (same RIDs, different track identity) is NOT affected
        probedRids.clear()
        assertNull(engine.unblock("1002", "Song Beta", "Artist Two", listOf("kuwo"), 240_000L, forceRefresh = true))
        assertEquals(listOf("501", "502", "503"), probedRids.toList())
        assertFalse(engine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.retryDemotionApplied)

        // Advance past 30s TTL: Track A expires and probes 501 again
        now.addAndGet(KUWO_HARD_REJECT_DEMOTION_TTL_MS + 1L)
        probedRids.clear()
        assertNull(engine.unblock("1001", "Song Alpha", "Artist One", listOf("kuwo"), 240_000L, forceRefresh = true))
        assertEquals(listOf("501", "502", "503"), probedRids.toList())
        assertFalse(engine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.retryDemotionApplied)

        // In-flight clear race: clearCrossPlatformTrackMappings during Round 1 blocks stale demotion writeback
        val probeEntered = CountDownLatch(1)
        val allowFinish = CountDownLatch(1)
        val clearedOnce = AtomicBoolean(false)
        val raceProbes = CopyOnWriteArrayList<String>()
        val raceEngine = makeEngine(
            nowMs = AtomicLong(20_000_000L),
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(itemsA))
                    url.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid") ?: ""
                        raceProbes.add(rid)
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                    }
                    else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                }
            },
            probeExecutor = { req ->
                if (clearedOnce.compareAndSet(false, true)) {
                    probeEntered.countDown()
                    allowFinish.await(3, TimeUnit.SECONDS)
                }
                audioResp(req, 181_521L)
            }
        )
        val t = Thread {
            raceEngine.unblock("1001", "Song Alpha", "Artist One", listOf("kuwo"), 240_000L)
        }
        t.start()
        assertTrue(probeEntered.await(3, TimeUnit.SECONDS))
        raceEngine.clearCrossPlatformTrackMappings()
        allowFinish.countDown()
        t.join(3_000L)

        raceProbes.clear()
        assertNull(raceEngine.unblock("1001", "Song Alpha", "Artist One", listOf("kuwo"), 240_000L, forceRefresh = true))
        assertEquals(listOf("501", "502", "503"), raceProbes.toList())
        assertFalse(raceEngine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.retryDemotionApplied)
    }

    @Test
    fun deduplicatesDuplicateIdsOnKuwoKugouCaseVariantAndMiguWithinProbeCap() {
        // Kuwo duplicate MUSIC_601 in round 1: must probe 601 once and reach 604 within cap 3
        val kwProbed = CopyOnWriteArrayList<String>()
        val kwEngine = makeEngine(
            nowMs = AtomicLong(30_000_000L),
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(listOf(
                        kuwoItem("601", "Dup Track", "Singer", 200),
                        kuwoItem("601", "Dup Track", "Singer", 200),
                        kuwoItem("602", "Dup Track", "Singer", 200),
                        kuwoItem("604", "Dup Track", "Singer", 200)
                    )))
                    url.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid") ?: ""
                        kwProbed.add(rid)
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                    }
                    else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                }
            },
            probeExecutor = { req ->
                if (req.url.toString().contains("kw_604.mp3")) audioResp(req, 13_631_488L)
                else audioResp(req, 181_521L)
            }
        )
        val kwRes = kwEngine.unblock("6000", "Dup Track", "Singer", listOf("kuwo"), 200_000L)
        assertNotNull(kwRes)
        assertEquals(listOf("601", "602", "604"), kwProbed.toList())

        // Kugou case-variant duplicate hash between round 1 and round 2 must be deduped
        val kgQueries = AtomicInteger(0)
        val kgProbed = CopyOnWriteArrayList<String>()
        val kgEngine = makeEngine(
            nowMs = AtomicLong(31_000_000L),
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("mobilecdn.kugou.com") -> {
                        if (kgQueries.incrementAndGet() == 1) {
                            jsonResp(req, 200, """{"data":{"info":[{"songname":"Other","singername":"Other","duration":200,"hash":"AABBCC"}]}}""")
                        } else {
                            jsonResp(req, 200, """{"data":{"info":[{"songname":"学不会","singername":"林俊杰","duration":230,"hash":"aabbcc"}]}}""")
                        }
                    }
                    url.contains("wwwapi.kugou.com") -> {
                        kgProbed.add(req.url.queryParameter("hash") ?: "")
                        jsonResp(req, 200, """{"data":{"play_url":"https://cdn.example.org/kg.mp3","bitrate":320}}""")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            },
            probeExecutor = { req -> audioResp(req, 13_631_488L) }
        )
        assertNull(kgEngine.unblock("6001", "学不会", "林俊杰", listOf("kugou"), 230_000L))
        assertEquals(0, kgProbed.size)

        // Migu duplicate copyrightId|contentId within round 1 must only be probed once
        val mgProbed = CopyOnWriteArrayList<String>()
        val mgEngine = makeEngine(
            nowMs = AtomicLong(32_000_000L),
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("pd.musicapp.migu.cn") -> jsonResp(req, 200, """{"songResultData":{"result":[
                        {"name":"Dup Migu","singers":[{"name":"Singer"}],"copyrightId":"C1","contentId":"K1"},
                        {"name":"Dup Migu","singers":[{"name":"Singer"}],"copyrightId":"C1","contentId":"K1"},
                        {"name":"Dup Migu","singers":[{"name":"Singer"}],"copyrightId":"C2","contentId":"K2"},
                        {"name":"Dup Migu","singers":[{"name":"Singer"}],"copyrightId":"C3","contentId":"K3"}
                    ]}}""")
                    url.contains("c.musicapp.migu.cn") -> {
                        val cid = req.url.queryParameter("copyrightId") ?: ""
                        mgProbed.add(cid)
                        jsonResp(req, 200, """{"resource":[{"newRateFormats":[{"androidUrl":"https://freetyst.nf.migu.cn/$cid.mp3"}]}]}""")
                    }
                    else -> jsonResp(req, 200, "{}")
                }
            },
            probeExecutor = { req ->
                if (req.url.toString().contains("C3.mp3")) audioResp(req, 13_631_488L)
                else audioResp(req, 181_521L)
            }
        )
        val mgRes = mgEngine.unblock("6002", "Dup Migu", "Singer", listOf("migu"), 200_000L)
        assertNotNull(mgRes)
        assertEquals(listOf("C1", "C2", "C3"), mgProbed.toList())
    }

    @Test
    fun r44OptInExtensionRecoversStrictRank4InSameRoundWithoutResearchOrDuplicateRids() {
        val now = AtomicLong(40_000_000L)
        val searchCount = AtomicInteger(0)
        val probedRids = CopyOnWriteArrayList<String>()
        val items = listOf(
            kuwoItem("701", "月光奏鸣曲", "Noble Music Project", 316),
            kuwoItem("702", "月光奏鸣曲", "Noble Music Project", 316),
            kuwoItem("703", "月光奏鸣曲", "Noble Music Project", 316),
            kuwoItem("704", "月光奏鸣曲", "Noble Music Project", 316),
            kuwoItem("705", "月光奏鸣曲", "Noble Music Project", 316)
        )
        val engine = makeEngine(
            nowMs = now,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> {
                        searchCount.incrementAndGet()
                        jsonResp(req, 200, kuwoSearchJson(items))
                    }
                    url.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid") ?: ""
                        probedRids.add(rid)
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                    }
                    else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                }
            },
            probeExecutor = { req ->
                if (req.url.toString().contains("kw_704.mp3")) audioResp(req, 13_631_488L)
                else audioResp(req, 181_521L)
            }
        )

        // Default opt-out stops strictly at 3 probes
        assertNull(engine.unblock("1442253642", "月光奏鸣曲", "Noble Music Project", listOf("kuwo"), 316_160L))
        assertEquals(listOf("701", "702", "703"), probedRids.toList())
        assertEquals(0, engine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.hardRejectExtensionProbes)
        assertEquals(0L, engine.getKuwoHardRejectExtensionCount())

        // Opt-in round 1 recovers strict rank #4 in the same request with ZERO re-search
        probedRids.clear()
        searchCount.set(0)
        val winner = engine.unblock(
            "1442253642", "月光奏鸣曲", "Noble Music Project", listOf("kuwo"), 316_160L,
            allowHardRejectExtension = true
        )
        assertNotNull(winner)
        assertEquals("https://cdn.example.org/kw_704.mp3", winner!!.url)
        assertEquals(1, searchCount.get())
        assertEquals(listOf("701", "702", "703", "704"), probedRids.toList())
        assertEquals(1, engine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.hardRejectExtensionProbes)
        assertEquals(1L, engine.getKuwoHardRejectExtensionCount())
    }

    @Test
    fun r44ExtensionSkipsNonStrictVariantsAndCapsTotalProbesAtFiveWithoutStackingWithForceRefresh() {
        // Non-strict rank 4-8 candidates MUST NOT be probed
        val badTail = listOf(
            kuwoItem("804", "Fairytale Of New York (Live)", "The Pogues", 275),
            kuwoItem("805", "Fairytale Of New York (伴奏)", "The Pogues", 275),
            kuwoItem("806", "Fairytale Of New York", "", 275),
            kuwoItem("807", "Fairytale Of New York", "Different Band", 275),
            kuwoItem("808", "Fairytale Of New York", "The Pogues", 305)
        )
        val badItems = listOf(
            kuwoItem("801", "Fairytale Of New York", "The Pogues", 275),
            kuwoItem("802", "Fairytale Of New York", "The Pogues", 275),
            kuwoItem("803", "Fairytale Of New York", "The Pogues", 275)
        ) + badTail
        val badProbed = CopyOnWriteArrayList<String>()
        val badEngine = makeEngine(
            nowMs = AtomicLong(41_000_000L),
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(badItems))
                    url.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid") ?: ""
                        badProbed.add(rid)
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                    }
                    else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                }
            },
            probeExecutor = { req ->
                if (req.url.toString().contains("kw_804.mp3")) audioResp(req, 13_631_488L)
                else audioResp(req, 181_521L)
            }
        )
        assertNull(
            badEngine.unblock(
                "21924988", "Fairytale Of New York", "The Pogues", listOf("kuwo"), 275_896L,
                allowHardRejectExtension = true
            )
        )
        assertEquals(listOf("801", "802", "803"), badProbed.toList())
        assertEquals(0, badEngine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.hardRejectExtensionProbes)
        assertEquals(0L, badEngine.getKuwoHardRejectExtensionCount())

        // All 8 strict candidates + duplicate RID -> hard cap strictly 5 unique probes (3 + 2), 1 search, no stacking with forceRefresh
        val searchCount = AtomicInteger(0)
        val capProbed = CopyOnWriteArrayList<String>()
        val allStrictItems = listOf(
            kuwoItem("901", "星河", "歌手乙", 240),
            kuwoItem("901", "星河", "歌手乙", 240),
            kuwoItem("902", "星河", "歌手乙", 240),
            kuwoItem("903", "星河", "歌手乙", 240),
            kuwoItem("904", "星河", "歌手乙", 240),
            kuwoItem("904", "星河", "歌手乙", 240),
            kuwoItem("905", "星河", "歌手乙", 240),
            kuwoItem("906", "星河", "歌手乙", 240)
        )
        val capEngine = makeEngine(
            nowMs = AtomicLong(42_000_000L),
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> {
                        searchCount.incrementAndGet()
                        jsonResp(req, 200, kuwoSearchJson(allStrictItems))
                    }
                    url.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid") ?: ""
                        capProbed.add(rid)
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                    }
                    else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                }
            },
            probeExecutor = { req -> audioResp(req, 181_521L) }
        )
        assertNull(
            capEngine.unblock(
                "9000", "星河", "歌手乙", listOf("kuwo"), 240_000L,
                allowHardRejectExtension = true
            )
        )
        assertEquals(1, searchCount.get())
        assertEquals(listOf("901", "902", "903", "904", "905"), capProbed.toList())
        assertEquals(capProbed.size, capProbed.toSet().size)
        assertEquals(2, capEngine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.hardRejectExtensionProbes)
        assertEquals(2L, capEngine.getKuwoHardRejectExtensionCount())

        // Subsequent forceRefresh=true with allowHardRejectExtension=true must NOT stack beyond 3 probes
        capProbed.clear()
        searchCount.set(0)
        assertNull(
            capEngine.unblock(
                "9000", "星河", "歌手乙", listOf("kuwo"), 240_000L,
                forceRefresh = true,
                allowHardRejectExtension = true
            )
        )
        assertEquals(1, searchCount.get())
        assertEquals(3, capProbed.size)
        assertEquals(0, capEngine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.hardRejectExtensionProbes)
        assertEquals(2L, capEngine.getKuwoHardRejectExtensionCount())
    }

    @Test
    fun r44ExtensionStopsOnTransientErrorsLowDeadlineCancelAndStage1Success() {
        val items = listOf(
            kuwoItem("951", "测试曲", "歌手甲", 240),
            kuwoItem("952", "测试曲", "歌手甲", 240),
            kuwoItem("953", "测试曲", "歌手甲", 240),
            kuwoItem("954", "测试曲", "歌手甲", 240),
            kuwoItem("955", "测试曲", "歌手甲", 240)
        )

        // 1. Transient errors / 429 / 403 / empty-url in stage 1 disable extension completely
        for (mode in listOf("timeout", "network", "429", "403", "empty_only")) {
            val probed = CopyOnWriteArrayList<String>()
            val engine = makeEngine(
                nowMs = AtomicLong(43_000_000L),
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(items))
                        url.contains("antiserver.kuwo.cn") -> {
                            val rid = req.url.queryParameter("rid") ?: ""
                            probed.add(rid)
                            if (rid == "952") {
                                when (mode) {
                                    "timeout" -> throw SocketTimeoutException("fake timeout")
                                    "network" -> throw ConnectException("fake connect fail")
                                    "429" -> jsonResp(req, 429, "{}")
                                    "403" -> jsonResp(req, 403, "{}")
                                    else -> jsonResp(req, 200, """{"url":""}""")
                                }
                            } else {
                                jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                            }
                        }
                        else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                    }
                },
                probeExecutor = { req ->
                    if (req.url.toString().contains("kw_954.mp3")) audioResp(req, 13_631_488L)
                    else audioResp(req, 181_521L)
                }
            )
            assertNull("mode=$mode", engine.unblock("9500", "测试曲", "歌手甲", listOf("kuwo"), 240_000L, allowHardRejectExtension = true))
            assertTrue("mode=$mode probed=$probed", probed.size <= 3 && !probed.contains("954"))
            assertEquals("mode=$mode", 0, engine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.hardRejectExtensionProbes)
        }

        // 2. Remaining deadline below MIN_KUWO_EXTENSION_BUDGET_MS skips rank 4; partial deadline stops after rank 4 before rank 5
        val budgetNow = AtomicLong(44_000_000L)
        val budgetProbed = CopyOnWriteArrayList<String>()
        val budgetEngine = makeEngine(
            nowMs = budgetNow,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(items))
                    url.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid") ?: ""
                        budgetProbed.add(rid)
                        if (rid == "953") {
                            budgetNow.addAndGet(MusicUnblockEngine.TOTAL_UNBLOCK_TIMEOUT_MS - MusicUnblockEngine.MIN_KUWO_EXTENSION_BUDGET_MS + 50L)
                        }
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                    }
                    else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                }
            },
            probeExecutor = { req -> audioResp(req, 181_521L) }
        )
        assertNull(budgetEngine.unblock("9501", "测试曲", "歌手甲", listOf("kuwo"), 240_000L, allowHardRejectExtension = true))
        assertEquals(listOf("951", "952", "953"), budgetProbed.toList())
        assertEquals(0L, budgetEngine.getKuwoHardRejectExtensionCount())

        // Partial budget: enough for rank 4, exhausted before rank 5
        val partialNow = AtomicLong(45_000_000L)
        val partialProbed = CopyOnWriteArrayList<String>()
        val partialEngine = makeEngine(
            nowMs = partialNow,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(items))
                    url.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid") ?: ""
                        partialProbed.add(rid)
                        if (rid == "954") {
                            partialNow.addAndGet(MusicUnblockEngine.TOTAL_UNBLOCK_TIMEOUT_MS - MusicUnblockEngine.MIN_KUWO_EXTENSION_BUDGET_MS + 50L)
                        }
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                    }
                    else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                }
            },
            probeExecutor = { req -> audioResp(req, 181_521L) }
        )
        assertNull(partialEngine.unblock("9502", "测试曲", "歌手甲", listOf("kuwo"), 240_000L, allowHardRejectExtension = true))
        assertEquals(listOf("951", "952", "953", "954"), partialProbed.toList())
        assertEquals(1L, partialEngine.getKuwoHardRejectExtensionCount())

        // 3. External cancel after rank 3 prevents extension
        val cancelled = AtomicBoolean(false)
        val cancelProbed = CopyOnWriteArrayList<String>()
        val cancelEngine = makeEngine(
            nowMs = AtomicLong(46_000_000L),
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(items))
                    url.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid") ?: ""
                        cancelProbed.add(rid)
                        if (rid == "953") cancelled.set(true)
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                    }
                    else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                }
            },
            probeExecutor = { req -> audioResp(req, 181_521L) }
        )
        assertNull(
            cancelEngine.unblock(
                "9503", "测试曲", "歌手甲", listOf("kuwo"), 240_000L,
                isCancelled = { cancelled.get() },
                allowHardRejectExtension = true
            )
        )
        assertEquals(listOf("951", "952", "953"), cancelProbed.toList())
        assertEquals(0L, cancelEngine.getKuwoHardRejectExtensionCount())

        // 4. Stage-1 success at rank 2 never triggers extension
        val winProbed = CopyOnWriteArrayList<String>()
        val winEngine = makeEngine(
            nowMs = AtomicLong(47_000_000L),
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("search.kuwo.cn") -> jsonResp(req, 200, kuwoSearchJson(items))
                    url.contains("antiserver.kuwo.cn") -> {
                        val rid = req.url.queryParameter("rid") ?: ""
                        winProbed.add(rid)
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_$rid.mp3"}""")
                    }
                    else -> jsonResp(req, 200, """{"data":{"url":""}}""")
                }
            },
            probeExecutor = { req ->
                if (req.url.toString().contains("kw_952.mp3")) audioResp(req, 13_631_488L)
                else audioResp(req, 181_521L)
            }
        )
        assertNotNull(winEngine.unblock("9504", "测试曲", "歌手甲", listOf("kuwo"), 240_000L, allowHardRejectExtension = true))
        assertEquals(listOf("951", "952"), winProbed.toList())
        assertEquals(0, winEngine.getLastRequestDiagnostics()!!.outcomes["kuwo"]!!.hardRejectExtensionProbes)
        assertEquals(0L, winEngine.getKuwoHardRejectExtensionCount())
    }
}
