package com.xiaopang.naiwamusic.server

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
import java.net.URLDecoder
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class MiguDurationConsistencyTest {

    private fun jsonResp(req: Request, code: Int, body: String): Response =
        Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(code)
            .message(if (code in 200..299) "OK" else "ERR")
            .body(body.toResponseBody("application/json; charset=utf-8".toMediaType()))
            .build()

    private fun validAudioResp(req: Request): Response =
        Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(206)
            .message("Partial Content")
            .header("Content-Type", "audio/mpeg")
            .header("Content-Range", "bytes 0-1/13631488")
            .body(byteArrayOf(0x49, 0x44).toResponseBody("audio/mpeg".toMediaType()))
            .build()

    private fun emptyAudioResp(req: Request): Response =
        Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(404)
            .message("Not Found")
            .body(ByteArray(0).toResponseBody("text/plain".toMediaType()))
            .build()

    private fun miguSearchItem(
        copyrightId: String,
        contentId: String,
        name: String,
        artist: String,
        durationFieldJson: String = ""
    ): String =
        """{"name":"$name","singers":[{"name":"$artist"}],"copyrightId":"$copyrightId","contentId":"$contentId"$durationFieldJson}"""

    private fun miguSearchJson(items: List<String>): String =
        """{"songResultData":{"result":[${items.joinToString(",")}]}}"""

    private fun miguResourceJson(audioUrl: String?, lengthFieldJson: String = ""): String {
        val formats = if (audioUrl != null) {
            """[{"androidUrl":"$audioUrl"}]"""
        } else {
            "[]"
        }
        return """{"resource":[{$lengthFieldJson"newRateFormats":$formats}]}"""
    }

    private fun queryParam(req: Request, name: String): String {
        val raw = req.url.queryParameter(name) ?: return ""
        return runCatching { URLDecoder.decode(raw, "UTF-8") }.getOrDefault(raw)
    }

    private fun makeEngine(
        store: CrossPlatformTrackIdStore? = null,
        clockMs: () -> Long = { 1_700_000_000_000L },
        textHttpExecutor: (Request) -> Response,
        probeExecutor: ((Request) -> Response)? = { req -> validAudioResp(req) }
    ): MusicUnblockEngine {
        val engine = MusicUnblockEngine(
            clockMs = clockMs,
            customProbeExecutor = probeExecutor
        )
        if (store != null) {
            engine.setCrossPlatformTrackIdStore(store)
        }
        engine.configureSourceDiagnosticsTesting(
            textHttpExecutor = textHttpExecutor,
            gdRetryDelayMs = 0L
        )
        return engine
    }

    @Test
    fun firstLastOnlyAndAllMismatchesAreBlockedWithoutPendingOrHealthPenaltyAndKuwoWinsRace() {
        val expected = 130_973L

        // 1. First mismatch (+10027ms), second accurate (+27ms): skips first without probing its audio
        val probedAudioFirst = CopyOnWriteArrayList<String>()
        val storeFirst = CrossPlatformTrackIdStore(storageFile = null)
        val engineFirst = makeEngine(
            store = storeFirst,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("pd.musicapp.migu.cn") -> jsonResp(
                        req, 200,
                        miguSearchJson(
                            listOf(
                                miguSearchItem("6005753JDHR", "600929000002908388", "Jingle Bell Rock", "Bobby Helms"),
                                miguSearchItem("6005661SP0F", "600929000002908389", "Jingle Bell Rock", "Bobby Helms")
                            )
                        )
                    )
                    url.contains("6005753JDHR") -> jsonResp(
                        req, 200,
                        miguResourceJson("https://freetyst.nf.migu.cn/bad_141.mp3", """"length":"00:02:21",""")
                    )
                    url.contains("6005661SP0F") -> jsonResp(
                        req, 200,
                        miguResourceJson("https://freetyst.nf.migu.cn/ok_131.mp3", """"length":"00:02:11",""")
                    )
                    else -> jsonResp(req, 200, "{}")
                }
            },
            probeExecutor = { req ->
                probedAudioFirst.add(req.url.toString())
                validAudioResp(req)
            }
        )
        val firstWin = engineFirst.unblock("547223724", "Jingle Bell Rock", "Bobby Helms", listOf("migu"), expected, originalSource = "netease")
        assertNotNull(firstWin)
        assertEquals("https://freetyst.nf.migu.cn/ok_131.mp3", firstWin!!.url)
        assertEquals(listOf("https://freetyst.nf.migu.cn/ok_131.mp3"), probedAudioFirst.toList())
        assertEquals(1, storeFirst.pendingCount())
        val identity = TrackIdentity.from("netease", "547223724", "Jingle Bell Rock", "Bobby Helms", expected)!!
        assertNull(storeFirst.confirmPendingCandidate("https://freetyst.nf.migu.cn/bad_141.mp3", identity, expected, expected, storeFirst.currentGeneration()))
        assertEquals(TargetPlatform.MIGU, storeFirst.confirmPendingCandidate("https://freetyst.nf.migu.cn/ok_131.mp3", identity, expected, expected, storeFirst.currentGeneration()))

        // 2. Last mismatch: first accurate fails audio probe, last (+10027ms) must NOT win
        val probedAudioLast = CopyOnWriteArrayList<String>()
        val storeLast = CrossPlatformTrackIdStore(storageFile = null)
        val engineLast = makeEngine(
            store = storeLast,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("pd.musicapp.migu.cn") -> jsonResp(
                        req, 200,
                        miguSearchJson(
                            listOf(
                                miguSearchItem("C1", "N1", "Jingle Bell Rock", "Bobby Helms"),
                                miguSearchItem("C2", "N2", "Jingle Bell Rock", "Bobby Helms")
                            )
                        )
                    )
                    url.contains("copyrightId=C1") -> jsonResp(
                        req, 200,
                        miguResourceJson("https://freetyst.nf.migu.cn/dead_131.mp3", """"length":"00:02:11",""")
                    )
                    url.contains("copyrightId=C2") -> jsonResp(
                        req, 200,
                        miguResourceJson("https://freetyst.nf.migu.cn/bad_last_141.mp3", """"length":"00:02:21",""")
                    )
                    else -> jsonResp(req, 200, "{}")
                }
            },
            probeExecutor = { req ->
                val u = req.url.toString()
                probedAudioLast.add(u)
                if (u.contains("dead_131") || u.contains("copyrightId=C1")) emptyAudioResp(req) else validAudioResp(req)
            }
        )
        assertNull(engineLast.unblock("547223724", "Jingle Bell Rock", "Bobby Helms", listOf("migu"), expected, originalSource = "netease"))
        assertFalse("Must never probe mismatched last candidate audio", probedAudioLast.any { it.contains("bad_last_141") })
        assertFalse("Must never probe listenSong.do for mismatched last candidate", probedAudioLast.any { it.contains("listenSong.do") && it.contains("copyrightId=C2") })
        assertEquals(0, storeLast.pendingCount())
        val lastDiag = engineLast.getLastRequestDiagnostics()!!.outcomes["migu"]!!
        assertEquals(SourceOutcomeCategory.AUDIO_REJECTED_DURATION, lastDiag.category)
        assertFalse(lastDiag.penalizedHealth)

        // 3. Only mismatch: blocked, no audio probe, no listenSong.do, no pending, not penalized
        val probedAudioOnly = CopyOnWriteArrayList<String>()
        val storeOnly = CrossPlatformTrackIdStore(storageFile = null)
        val engineOnly = makeEngine(
            store = storeOnly,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("pd.musicapp.migu.cn") -> jsonResp(
                        req, 200,
                        miguSearchJson(listOf(miguSearchItem("ONLY1", "ONLYN1", "Jingle Bell Rock", "Bobby Helms")))
                    )
                    url.contains("copyrightId=ONLY1") -> jsonResp(
                        req, 200,
                        miguResourceJson("https://freetyst.nf.migu.cn/only_bad.mp3", """"length":"00:02:21",""")
                    )
                    else -> jsonResp(req, 200, "{}")
                }
            },
            probeExecutor = { req ->
                probedAudioOnly.add(req.url.toString())
                validAudioResp(req)
            }
        )
        assertNull(engineOnly.unblock("547223724", "Jingle Bell Rock", "Bobby Helms", listOf("migu"), expected, originalSource = "netease"))
        assertTrue(probedAudioOnly.isEmpty())
        assertEquals(0, storeOnly.pendingCount())
        val onlyDiag = engineOnly.getLastRequestDiagnostics()!!.outcomes["migu"]!!
        assertEquals(SourceOutcomeCategory.AUDIO_REJECTED_DURATION, onlyDiag.category)
        assertFalse(onlyDiag.penalizedHealth)

        // 4. All mismatches (5 items): respects MAX_PROBING_CANDIDATES = 3, zero cooldown after 3 repeats, Kuwo wins race
        val detailCalls = AtomicInteger(0)
        val allProbes = CopyOnWriteArrayList<String>()
        val now = AtomicLong(1_700_000_000_000L)
        val storeAll = CrossPlatformTrackIdStore(storageFile = null)
        val engineAll = makeEngine(
            store = storeAll,
            clockMs = now::get,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("pd.musicapp.migu.cn") -> {
                        val q = queryParam(req, "text")
                        if (q.contains("好歌")) {
                            jsonResp(req, 200, miguSearchJson(listOf(miguSearchItem("GOOD1", "GOODN1", "好歌", "测试歌手"))))
                        } else {
                            jsonResp(
                                req, 200,
                                miguSearchJson(
                                    (1..5).map { i -> miguSearchItem("M$i", "MN$i", "Jingle Bell Rock", "Bobby Helms") }
                                )
                            )
                        }
                    }
                    url.contains("copyrightId=GOOD1") -> jsonResp(
                        req, 200,
                        miguResourceJson("https://freetyst.nf.migu.cn/good_song.mp3", """"length":"00:03:40",""")
                    )
                    url.contains("c.musicapp.migu.cn") -> {
                        detailCalls.incrementAndGet()
                        jsonResp(
                            req, 200,
                            miguResourceJson("https://freetyst.nf.migu.cn/bad_all.mp3", """"length":"00:02:21",""")
                        )
                    }
                    url.contains("search.kuwo.cn") -> {
                        Thread.sleep(60L)
                        jsonResp(req, 200, """{"abslist":[{"MUSICRID":"MUSIC_901","SONGNAME":"Jingle Bell Rock","ARTIST":"Bobby Helms","DURATION":"131"}]}""")
                    }
                    url.contains("antiserver.kuwo.cn") ->
                        jsonResp(req, 200, """{"url":"https://cdn.example.org/kw_131.mp3"}""")
                    else -> jsonResp(req, 200, "{}")
                }
            },
            probeExecutor = { req ->
                allProbes.add(req.url.toString())
                validAudioResp(req)
            }
        )
        repeat(3) {
            detailCalls.set(0)
            allProbes.clear()
            assertNull(engineAll.unblock("547223724", "Jingle Bell Rock", "Bobby Helms", listOf("migu"), expected, originalSource = "netease"))
            assertEquals("Must respect MAX_PROBING_CANDIDATES = 3", 3, detailCalls.get())
            assertTrue(allProbes.isEmpty())
            assertEquals(0, storeAll.pendingCount())
            val d = engineAll.getLastRequestDiagnostics()!!.outcomes["migu"]!!
            assertEquals(SourceOutcomeCategory.AUDIO_REJECTED_DURATION, d.category)
            assertFalse(d.penalizedHealth)
            now.addAndGet(1_000L)
        }
        val afterRepeats = engineAll.unblock("888", "好歌", "测试歌手", listOf("migu"), 220_000L, originalSource = "netease")
        assertNotNull("Migu must not be cooled down by AUDIO_REJECTED_DURATION", afterRepeats)
        assertEquals("https://freetyst.nf.migu.cn/good_song.mp3", afterRepeats!!.url)

        val raceWinner = engineAll.unblock("547223724", "Jingle Bell Rock", "Bobby Helms", listOf("migu", "kuwo"), expected, originalSource = "netease")
        assertNotNull(raceWinner)
        assertEquals("kuwo", raceWinner!!.platform)
        assertEquals("https://cdn.example.org/kw_131.mp3", raceWinner.url)
    }

    @Test
    fun detailDurationOverridesSearchDurationInBothDirectionsAndBlocksFallback() {
        val expected = 229_500L

        // 1. Bad search duration (209s) corrected by resourceinfo.do (03:49 = 229s) -> accepted
        val correctedEngine = makeEngine(
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("pd.musicapp.migu.cn") -> jsonResp(
                        req, 200,
                        miguSearchJson(listOf(miguSearchItem("FIX1", "FIXN1", "学不会", "林俊杰", ""","duration":209""")))
                    )
                    url.contains("copyrightId=FIX1") -> jsonResp(
                        req, 200,
                        miguResourceJson("https://freetyst.nf.migu.cn/corrected_229.mp3", """"length":"03:49",""")
                    )
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        val corrected = correctedEngine.unblock("108134", "学不会", "林俊杰", listOf("migu"), expected, originalSource = "netease")
        assertNotNull(corrected)
        assertEquals("https://freetyst.nf.migu.cn/corrected_229.mp3", corrected!!.url)

        // 2. Good search duration (229s) contradicted by bad resourceinfo.do (03:29 = 209s) -> rejected without audio probe
        val audioProbesBadDetail = CopyOnWriteArrayList<String>()
        val storeBadDetail = CrossPlatformTrackIdStore(storageFile = null)
        val badDetailEngine = makeEngine(
            store = storeBadDetail,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("pd.musicapp.migu.cn") -> jsonResp(
                        req, 200,
                        miguSearchJson(listOf(miguSearchItem("BAD1", "BADN1", "学不会", "林俊杰", ""","duration":229""")))
                    )
                    url.contains("copyrightId=BAD1") -> jsonResp(
                        req, 200,
                        miguResourceJson("https://freetyst.nf.migu.cn/wrong_209.mp3", """"length":"03:29",""")
                    )
                    else -> jsonResp(req, 200, "{}")
                }
            },
            probeExecutor = { req ->
                audioProbesBadDetail.add(req.url.toString())
                validAudioResp(req)
            }
        )
        assertNull(badDetailEngine.unblock("108134", "学不会", "林俊杰", listOf("migu"), expected, originalSource = "netease"))
        assertTrue(audioProbesBadDetail.isEmpty())
        assertEquals(0, storeBadDetail.pendingCount())
        assertEquals(SourceOutcomeCategory.AUDIO_REJECTED_DURATION, badDetailEngine.getLastRequestDiagnostics()!!.outcomes["migu"]!!.category)

        // 3. Bad search duration (209s) with omitted resourceinfo.do duration -> rejected without audio probe
        val audioProbesOmitted = CopyOnWriteArrayList<String>()
        val storeOmitted = CrossPlatformTrackIdStore(storageFile = null)
        val omittedDetailEngine = makeEngine(
            store = storeOmitted,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("pd.musicapp.migu.cn") -> jsonResp(
                        req, 200,
                        miguSearchJson(listOf(miguSearchItem("OMIT1", "OMITN1", "学不会", "林俊杰", ""","duration":209""")))
                    )
                    url.contains("copyrightId=OMIT1") -> jsonResp(
                        req, 200,
                        miguResourceJson("https://freetyst.nf.migu.cn/omitted_bad.mp3")
                    )
                    else -> jsonResp(req, 200, "{}")
                }
            },
            probeExecutor = { req ->
                audioProbesOmitted.add(req.url.toString())
                validAudioResp(req)
            }
        )
        assertNull(omittedDetailEngine.unblock("108134", "学不会", "林俊杰", listOf("migu"), expected, originalSource = "netease"))
        assertTrue(audioProbesOmitted.isEmpty())
        assertEquals(0, storeOmitted.pendingCount())
        assertEquals(SourceOutcomeCategory.AUDIO_REJECTED_DURATION, omittedDetailEngine.getLastRequestDiagnostics()!!.outcomes["migu"]!!.category)

        // 4. Bad search duration (209s) with resourceinfo.do HTTP 500 -> listenSong.do fallback still blocked in searchMigu
        val storeHttpErr = CrossPlatformTrackIdStore(storageFile = null)
        val httpErrEngine = makeEngine(
            store = storeHttpErr,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("pd.musicapp.migu.cn") -> jsonResp(
                        req, 200,
                        miguSearchJson(listOf(miguSearchItem("ERR1", "ERRN1", "学不会", "林俊杰", ""","duration":209""")))
                    )
                    url.contains("copyrightId=ERR1") -> jsonResp(req, 500, "{}")
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        assertNull(httpErrEngine.unblock("108134", "学不会", "林俊杰", listOf("migu"), expected, originalSource = "netease"))
        assertEquals(0, storeHttpErr.pendingCount())
        assertEquals(SourceOutcomeCategory.AUDIO_REJECTED_DURATION, httpErrEngine.getLastRequestDiagnostics()!!.outcomes["migu"]!!.category)
    }

    @Test
    fun rememberedDirectLookupBlocksKnownMismatchEvictsAndFallsBackToKeywordSearch() {
        val expected = 130_973L
        val identity = TrackIdentity.from("netease", "547223724", "Jingle Bell Rock", "Bobby Helms", expected)!!
        val badTrackId = MiguTrackId("6005753JDHR", "600929000002908388")

        fun seedStore(): CrossPlatformTrackIdStore {
            val store = CrossPlatformTrackIdStore(storageFile = null)
            store.recordPendingCandidate("https://freetyst.nf.migu.cn/seed.mp3", identity, badTrackId, expected, store.currentGeneration())
            assertEquals(
                TargetPlatform.MIGU,
                store.confirmPendingCandidate("https://freetyst.nf.migu.cn/seed.mp3", identity, expected, expected, store.currentGeneration())
            )
            return store
        }

        // Case A: Remembered ID reveals 00:02:21 (+10027ms) -> blocked without probing audio, evicted, falls back to keyword search
        val storeA = seedStore()
        val probedA = CopyOnWriteArrayList<String>()
        val engineA = makeEngine(
            store = storeA,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("6005753JDHR") -> jsonResp(
                        req, 200,
                        miguResourceJson("https://freetyst.nf.migu.cn/stale_141.mp3", """"length":"00:02:21",""")
                    )
                    url.contains("pd.musicapp.migu.cn") -> jsonResp(
                        req, 200,
                        miguSearchJson(listOf(miguSearchItem("6005661SP0F", "600929000002908389", "Jingle Bell Rock", "Bobby Helms")))
                    )
                    url.contains("6005661SP0F") -> jsonResp(
                        req, 200,
                        miguResourceJson("https://freetyst.nf.migu.cn/fresh_131.mp3", """"length":"00:02:11",""")
                    )
                    else -> jsonResp(req, 200, "{}")
                }
            },
            probeExecutor = { req ->
                probedA.add(req.url.toString())
                validAudioResp(req)
            }
        )
        val resA = engineA.unblock("547223724", "Jingle Bell Rock", "Bobby Helms", listOf("migu"), expected, originalSource = "netease")
        assertNotNull(resA)
        assertEquals("https://freetyst.nf.migu.cn/fresh_131.mp3", resA!!.url)
        assertEquals(listOf("https://freetyst.nf.migu.cn/fresh_131.mp3"), probedA.toList())
        assertNull(storeA.lookup(identity, TargetPlatform.MIGU))
        val statsA = engineA.getIdMappingStats()
        assertEquals(1L, statsA["migu_evicted"])
        assertEquals(1L, statsA["migu_id_map_fallback"])
        assertEquals(1L, statsA["migu_keyword_search"])
        assertNull(statsA["migu_id_map_hit"])

        // Case B: Budget deadline exhausted when mismatch is revealed -> still evicts and falls back
        val storeB = seedStore()
        val nowB = AtomicLong(1_700_000_000_000L)
        val engineB = makeEngine(
            store = storeB,
            clockMs = nowB::get,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("6005753JDHR") -> {
                        nowB.addAndGet(15_000L)
                        jsonResp(req, 200, miguResourceJson("https://freetyst.nf.migu.cn/stale_141.mp3", """"length":"00:02:21","""))
                    }
                    url.contains("pd.musicapp.migu.cn") -> jsonResp(
                        req, 200,
                        miguSearchJson(listOf(miguSearchItem("6005661SP0F", "600929000002908389", "Jingle Bell Rock", "Bobby Helms")))
                    )
                    url.contains("6005661SP0F") -> jsonResp(
                        req, 200,
                        miguResourceJson("https://freetyst.nf.migu.cn/fresh_131.mp3", """"length":"00:02:11",""")
                    )
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        val resB = engineB.unblock("547223724", "Jingle Bell Rock", "Bobby Helms", listOf("migu"), expected, originalSource = "netease")
        assertNotNull(resB)
        assertEquals("https://freetyst.nf.migu.cn/fresh_131.mp3", resB!!.url)
        assertNull(storeB.lookup(identity, TargetPlatform.MIGU))
        assertEquals(1L, engineB.getIdMappingStats()["migu_evicted"])

        // Case C: Transient timeout with no duration does NOT evict remembered ID
        val storeC = seedStore()
        val nowC = AtomicLong(1_700_000_000_000L)
        val engineC = makeEngine(
            store = storeC,
            clockMs = nowC::get,
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("6005753JDHR") -> {
                        nowC.addAndGet(15_000L)
                        throw java.net.SocketTimeoutException("simulated timeout")
                    }
                    url.contains("pd.musicapp.migu.cn") -> jsonResp(req, 200, miguSearchJson(emptyList()))
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        assertNull(engineC.unblock("547223724", "Jingle Bell Rock", "Bobby Helms", listOf("migu"), expected, originalSource = "netease"))
        assertNotNull("Transient timeout must preserve remembered ID", storeC.lookup(identity, TargetPlatform.MIGU))
        assertNull(engineC.getIdMappingStats()["migu_evicted"])
        assertEquals(1L, engineC.getIdMappingStats()["migu_id_map_fallback"])

        // Case D: Matching or omitted duration still achieves ID_MAP_HIT
        for (lenField in listOf(""""length":"00:02:11",""", "")) {
            val storeD = seedStore()
            val engineD = makeEngine(
                store = storeD,
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("6005753JDHR") -> jsonResp(
                            req, 200,
                            miguResourceJson("https://freetyst.nf.migu.cn/hit_ok.mp3", lenField)
                        )
                        else -> jsonResp(req, 200, "{}")
                    }
                }
            )
            val resD = engineD.unblock("547223724", "Jingle Bell Rock", "Bobby Helms", listOf("migu"), expected, originalSource = "netease")
            assertNotNull(resD)
            assertEquals("https://freetyst.nf.migu.cn/hit_ok.mp3", resD!!.url)
            assertEquals(1L, engineD.getIdMappingStats()["migu_id_map_hit"])
        }
    }

    @Test
    fun boundariesMissingDurationShortTracksSecondarySearchAndGlobalRanking() {
        // Pure helper boundaries
        assertFalse(MusicUnblockEngine.isMiguKnownDurationMismatch(130_000L, 140_000L, 0L))
        assertFalse(MusicUnblockEngine.isMiguKnownDurationMismatch(130_000L, 120_000L, 0L))
        assertTrue(MusicUnblockEngine.isMiguKnownDurationMismatch(130_000L, 140_001L, 0L))
        assertTrue(MusicUnblockEngine.isMiguKnownDurationMismatch(130_973L, 141_000L, 0L))
        assertTrue(MusicUnblockEngine.isMiguKnownDurationMismatch(90_000L, 101_000L, 0L))
        assertFalse(MusicUnblockEngine.isMiguKnownDurationMismatch(89_999L, 78_000L, 0L))
        assertFalse(MusicUnblockEngine.isMiguKnownDurationMismatch(20_000L, 35_000L, 0L))
        assertFalse(MusicUnblockEngine.isMiguKnownDurationMismatch(0L, 141_000L, 0L))
        assertFalse(MusicUnblockEngine.isMiguKnownDurationMismatch(130_973L, 0L, 0L))
        assertFalse(MusicUnblockEngine.isMiguKnownDurationMismatch(229_500L, 229_000L, 209_000L))
        assertTrue(MusicUnblockEngine.isMiguKnownDurationMismatch(229_500L, 209_000L, 229_000L))
        assertTrue(MusicUnblockEngine.isMiguKnownDurationMismatch(229_500L, 0L, 209_000L))

        fun runSingle(expectedMs: Long, lengthFieldJson: String): MusicUnblockEngine.UnblockResult? {
            val engine = makeEngine(
                textHttpExecutor = { req ->
                    val url = req.url.toString()
                    when {
                        url.contains("pd.musicapp.migu.cn") -> jsonResp(
                            req, 200,
                            miguSearchJson(listOf(miguSearchItem("B1", "BN1", "边界测试", "测试歌手")))
                        )
                        url.contains("copyrightId=B1") -> jsonResp(
                            req, 200,
                            miguResourceJson("https://freetyst.nf.migu.cn/boundary.mp3", lengthFieldJson)
                        )
                        else -> jsonResp(req, 200, "{}")
                    }
                }
            )
            return engine.unblock("777", "边界测试", "测试歌手", listOf("migu"), expectedMs, originalSource = "netease")
        }

        // Exact 10s diff accepted; +10.027s rejected
        assertNotNull(runSingle(130_000L, """"length":"00:02:20","""))
        assertNotNull(runSingle(130_000L, """"length":"00:02:00","""))
        assertNull(runSingle(130_973L, """"length":"00:02:21","""))

        // 90s threshold: 90s vs 101s rejected; 89.999s vs 78s preserved
        assertNull(runSingle(90_000L, """"length":"00:01:41","""))
        assertNotNull(runSingle(89_999L, """"length":"00:01:18","""))

        // Short track, unknown expected, and missing candidate duration preserved
        assertNotNull(runSingle(20_000L, """"length":"00:00:35","""))
        assertNotNull(runSingle(0L, """"length":"00:02:21","""))
        assertNotNull(runSingle(130_973L, ""))

        // Secondary search strict behavior preserved for 30s < expected < 90s (60s vs 75s rejected)
        val secEngine = makeEngine(
            textHttpExecutor = { req ->
                val url = req.url.toString()
                when {
                    url.contains("pd.musicapp.migu.cn") -> {
                        if (queryParam(req, "pageSize") == "8") {
                            jsonResp(req, 200, miguSearchJson(emptyList()))
                        } else {
                            jsonResp(req, 200, miguSearchJson(listOf(miguSearchItem("SEC1", "SECN1", "Short Song", "Artist"))))
                        }
                    }
                    url.contains("copyrightId=SEC1") -> jsonResp(
                        req, 200,
                        miguResourceJson("https://freetyst.nf.migu.cn/sec_75.mp3", """"length":"00:01:15",""")
                    )
                    else -> jsonResp(req, 200, "{}")
                }
            }
        )
        assertNull(secEngine.unblock("909", "Short Song (Single)", "Artist", listOf("migu"), 60_000L, originalSource = "netease"))
        val secDiag = secEngine.getLastRequestDiagnostics()!!.outcomes["migu"]!!
        assertTrue(secDiag.secondarySearchAttempted)
        assertEquals(SourceOutcomeCategory.AUDIO_REJECTED_DURATION, secDiag.category)

        // Global scoring untouched
        val liveMedley = MusicUnblockEngine.TrackCandidate("We Together+学不会 (Live)", "林俊杰", 209_000L)
        val globalRanked = MusicUnblockEngine.rankCandidates(
            listOf(liveMedley), "学不会", "林俊杰", 229_500L
        ) { it }
        assertEquals(1, globalRanked.size)
        assertEquals(45, globalRanked[0].score)
    }
}
