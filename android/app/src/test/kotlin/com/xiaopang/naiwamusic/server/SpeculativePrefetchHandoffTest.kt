package com.xiaopang.naiwamusic.server

import com.xiaopang.naiwamusic.server.MusicUnblockEngine.Companion.PREFETCH_HANDOFF_MAX_ENTRIES
import com.xiaopang.naiwamusic.server.MusicUnblockEngine.Companion.PREFETCH_HANDOFF_TTL_MS
import com.xiaopang.naiwamusic.server.MusicUnblockEngine.Companion.RequestDiagnostics
import com.xiaopang.naiwamusic.server.MusicUnblockEngine.Companion.SourceOutcomeCategory
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class SpeculativePrefetchHandoffTest {

    private val defaultMultiSources = listOf("pyncmd", "gdmusic", "migu", "kugou", "kuwo")

    private fun makeEngine(
        clockMs: () -> Long,
        runner: (String) -> MusicUnblockEngine.UnblockResult?
    ): MusicUnblockEngine = MusicUnblockEngine(
        clockMs = clockMs,
        customSourceRunner = runner
    )

    @Test
    fun multiSourceVerifiedMiguPrefetchIsConsumedOnceByAutoSingleSourceForeground() {
        val now = AtomicLong(1_700_000_000_000L)
        val runnerCalls = AtomicInteger(0)
        val engine = makeEngine(now::get) { src ->
            val n = runnerCalls.incrementAndGet()
            if (src == "migu") {
                MusicUnblockEngine.UnblockResult(
                    url = "https://cdn.example.org/migu_1334270252_$n.mp3",
                    br = 320_000,
                    size = 11_000_000L,
                    platform = "migu"
                )
            } else {
                null
            }
        }

        // 1. Native speculative prefetch (multi-source, skipProbe=false, artists joined with " / ")
        val epoch = engine.currentPrefetchHandoffEpoch()
        val prefetchRes = engine.unblock(
            songId = "1334270252",
            songName = "谢谢一辈子",
            artists = "歌手甲 / 歌手乙",
            enabledSources = defaultMultiSources,
            expectedDurationMs = 292_905L,
            skipProbe = false,
            originalSource = "netease",
            speculativePrefetchHandoffEpoch = epoch
        )
        assertNotNull(prefetchRes)
        assertTrue(prefetchRes!!.verified)
        assertFalse(prefetchRes.fromCache)
        val callsAfterPrefetch = runnerCalls.get()
        assertTrue(callsAfterPrefetch >= 1)

        // 2. 44ms later, foreground single-source auto request (skipProbe=true, artists joined with " ", originalSource=null)
        now.addAndGet(44L)
        var diag: RequestDiagnostics? = null
        val fgRes = engine.unblock(
            songId = "1334270252",
            songName = "谢谢一辈子",
            artists = "歌手甲 歌手乙",
            enabledSources = listOf("migu"),
            expectedDurationMs = 292_905L,
            skipProbe = true,
            forceRefresh = false,
            originalSource = null,
            allowPrefetchHandoff = true,
            onRequestDiagnostics = { diag = it }
        )
        assertNotNull(fgRes)
        assertEquals(prefetchRes.url, fgRes!!.url)
        assertEquals("migu", fgRes.platform)
        assertTrue(fgRes.fromCache)
        assertTrue(fgRes.verified)
        assertEquals("Handoff hit must execute zero extra source searches", callsAfterPrefetch, runnerCalls.get())
        assertEquals(1L, engine.getPrefetchHandoffHitCount())
        assertNotNull(diag)
        assertTrue(diag!!.fromCache)
        assertEquals("migu", diag!!.winnerSource)
        assertEquals(SourceOutcomeCategory.OK, diag!!.outcomes["migu"]?.category)
        assertEquals(0L, diag!!.outcomes["migu"]?.elapsedMs)
        assertFalse(diag!!.outcomes["migu"]!!.penalizedHealth)

        // 3. One-shot: 2nd identical single-source request MUST miss and invoke source runner again
        val secondFg = engine.unblock(
            songId = "1334270252",
            songName = "谢谢一辈子",
            artists = "歌手甲 歌手乙",
            enabledSources = listOf("migu"),
            expectedDurationMs = 292_905L,
            skipProbe = true,
            allowPrefetchHandoff = true
        )
        assertNotNull(secondFg)
        assertFalse(secondFg!!.fromCache)
        assertTrue("Second request must re-run executor after one-shot consumption", runnerCalls.get() > callsAfterPrefetch)
        assertEquals(1L, engine.getPrefetchHandoffHitCount())
    }

    @Test
    fun mismatchesExpiredUnverifiedCachedManualForceRefreshAndRejectedUrlNeverReuse() {
        val now = AtomicLong(1_700_000_000_000L)
        val runnerCalls = AtomicInteger(0)
        val mode = AtomicInteger(0) // 0=migu ok, 1=pyncmd ok
        val engine = makeEngine(now::get) { src ->
            val n = runnerCalls.incrementAndGet()
            when {
                mode.get() == 0 && src == "migu" ->
                    MusicUnblockEngine.UnblockResult("https://cdn.example.org/m_$n.mp3", 320_000, 9_000_000L, "migu")
                mode.get() == 1 && src == "pyncmd" ->
                    MusicUnblockEngine.UnblockResult("https://cdn.example.org/p_$n.mp3", 320_000, 9_000_000L, "pyncmd")
                else -> null
            }
        }

        fun seedMigu(id: String = "1001", name: String = "歌名", artists: String = "歌手", dt: Long = 200_000L, origin: String = "netease", skipProbe: Boolean = false): MusicUnblockEngine.UnblockResult? {
            return engine.unblock(
                songId = id,
                songName = name,
                artists = artists,
                enabledSources = defaultMultiSources,
                expectedDurationMs = dt,
                skipProbe = skipProbe,
                originalSource = origin,
                speculativePrefetchHandoffEpoch = engine.currentPrefetchHandoffEpoch()
            )
        }

        // Seed fresh verified migu result
        val seeded = seedMigu()
        assertNotNull(seeded)
        val baseCalls = runnerCalls.get()

        // Mismatch: wrong songId, wrong title, wrong artist, wrong duration, wrong platform, wrong origin
        val mismatchCases = listOf(
            arrayOf<Any>("1002", "歌名", "歌手", 200_000L, "migu", "netease"),
            arrayOf<Any>("1001", "另一首歌", "歌手", 200_000L, "migu", "netease"),
            arrayOf<Any>("1001", "歌名", "别的歌手", 200_000L, "migu", "netease"),
            arrayOf<Any>("1001", "歌名", "歌手", 180_000L, "migu", "netease"),
            arrayOf<Any>("1001", "歌名", "歌手", 200_000L, "kuwo", "netease"),
            arrayOf<Any>("1001", "歌名", "歌手", 200_000L, "migu", "external")
        )
        for (c in mismatchCases) {
            val before = runnerCalls.get()
            engine.unblock(
                songId = c[0] as String,
                songName = c[1] as String,
                artists = c[2] as String,
                enabledSources = listOf(c[4] as String),
                expectedDurationMs = c[3] as Long,
                skipProbe = true,
                originalSource = c[5] as String,
                allowPrefetchHandoff = true
            )
            assertTrue("Mismatch case must not consume handoff", runnerCalls.get() > before)
        }
        assertEquals(0L, engine.getPrefetchHandoffHitCount())

        // Manual caller (allowPrefetchHandoff=false) must NOT consume handoff
        val beforeManual = runnerCalls.get()
        engine.unblock("1001", "歌名", "歌手", listOf("migu"), 200_000L, skipProbe = true, allowPrefetchHandoff = false)
        assertTrue(runnerCalls.get() > beforeManual)
        assertEquals(0L, engine.getPrefetchHandoffHitCount())

        // Original seeded entry is STILL available until TTL expires; advance by TTL -> must miss!
        now.addAndGet(PREFETCH_HANDOFF_TTL_MS)
        val beforeExp = runnerCalls.get()
        val afterExp = engine.unblock("1001", "歌名", "歌手", listOf("migu"), 200_000L, skipProbe = true, allowPrefetchHandoff = true)
        assertNotNull(afterExp)
        assertFalse(afterExp!!.fromCache)
        assertTrue(runnerCalls.get() > beforeExp)
        assertEquals(0L, engine.getPrefetchHandoffHitCount())

        // Re-seed via hit from 15-min verifiedUrlCache (fromCache=true) must NOT populate handoff
        val from15m = seedMigu()
        assertNotNull(from15m)
        assertTrue("Second prefetch hits 15-min verifiedUrlCache", from15m!!.fromCache)
        val beforeFromCacheCheck = runnerCalls.get()
        val missFrom15m = engine.unblock("1001", "歌名", "歌手", listOf("migu"), 200_000L, skipProbe = true, allowPrefetchHandoff = true)
        assertNotNull(missFrom15m)
        assertFalse("Foreground skipProbe must never read 15-min cache or handoff seeded by old cache", missFrom15m!!.fromCache)
        assertTrue(runnerCalls.get() > beforeFromCacheCheck)

        // Unverified skipProbe=true prefetch must NOT populate handoff
        assertNotNull(seedMigu(id = "1003", skipProbe = true))
        val beforeUnverified = runnerCalls.get()
        val missUnverified = engine.unblock("1003", "歌名", "歌手", listOf("migu"), 200_000L, skipProbe = true, allowPrefetchHandoff = true)
        assertNotNull(missUnverified)
        assertFalse(missUnverified!!.fromCache)
        assertTrue(runnerCalls.get() > beforeUnverified)

        // Non-eligible platform (pyncmd) must NOT populate handoff
        mode.set(1)
        engine.healthTracker.recordSuccess("gd-transport")
        engine.healthTracker.recordSuccess("pyncmd")
        assertNotNull(seedMigu(id = "1004"))
        val beforePyncmd = runnerCalls.get()
        engine.unblock("1004", "歌名", "歌手", listOf("pyncmd"), 200_000L, skipProbe = true, allowPrefetchHandoff = true)
        assertTrue(runnerCalls.get() > beforePyncmd)

        // forceRefresh=true invalidates and does not consume handoff
        mode.set(0)
        assertNotNull(seedMigu(id = "1005"))
        val beforeForce = runnerCalls.get()
        val forced = engine.unblock("1005", "歌名", "歌手", listOf("migu"), 200_000L, skipProbe = true, forceRefresh = true, allowPrefetchHandoff = true)
        assertNotNull(forced)
        assertFalse(forced!!.fromCache)
        assertTrue(runnerCalls.get() > beforeForce)

        // rejectedUrl invalidates handoff
        val seededRej = seedMigu(id = "1006")
        assertNotNull(seededRej)
        val beforeRej = runnerCalls.get()
        engine.unblock("1006", "歌名", "歌手", listOf("migu"), 200_000L, skipProbe = true, rejectedUrl = seededRej!!.url, allowPrefetchHandoff = true)
        assertTrue(runnerCalls.get() > beforeRej)

        assertEquals(0L, engine.getPrefetchHandoffHitCount())
        assertTrue(baseCalls > 0)
    }

    @Test
    fun multiSourceVerifiedKuwoPrefetchIsConsumedOnceByAutoSingleSourceForeground() {
        val kwNow = AtomicLong(1_700_000_000_000L)
        val kwRunnerCalls = AtomicInteger(0)
        val kwEngine = makeEngine(kwNow::get) { src ->
            val n = kwRunnerCalls.incrementAndGet()
            if (src == "kuwo") {
                MusicUnblockEngine.UnblockResult("https://cdn.example.org/k_$n.mp3", 320_000, 9_000_000L, "kuwo")
            } else {
                null
            }
        }

        val seededKw = kwEngine.unblock(
            songId = "1007",
            songName = "歌名",
            artists = "歌手",
            enabledSources = defaultMultiSources,
            expectedDurationMs = 200_000L,
            skipProbe = false,
            originalSource = "netease",
            speculativePrefetchHandoffEpoch = kwEngine.currentPrefetchHandoffEpoch()
        )
        assertNotNull(seededKw)
        assertTrue(seededKw!!.verified)
        assertFalse(seededKw.fromCache)
        assertEquals("kuwo", seededKw.platform)

        val callsBeforeKwHit = kwRunnerCalls.get()
        val kwHit = kwEngine.unblock(
            songId = "1007",
            songName = "歌名",
            artists = "歌手",
            enabledSources = listOf("kuwo"),
            expectedDurationMs = 200_000L,
            skipProbe = true,
            allowPrefetchHandoff = true
        )
        assertNotNull(kwHit)
        assertTrue(kwHit!!.fromCache)
        assertTrue(kwHit.verified)
        assertEquals("kuwo", kwHit.platform)
        assertEquals(callsBeforeKwHit, kwRunnerCalls.get())
        assertEquals(1L, kwEngine.getPrefetchHandoffHitCount())
    }

    @Test
    fun cancelledAndLatePrefetchAfterInvalidationCannotResurrectAndCapacityIsBounded() {
        val now = AtomicLong(1_700_000_000_000L)
        val runnerCalls = AtomicInteger(0)
        val cancelFlag = AtomicBoolean(false)
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val blockNext = AtomicBoolean(false)

        val engine = makeEngine(now::get) { src ->
            val n = runnerCalls.incrementAndGet()
            if (blockNext.getAndSet(false)) {
                entered.countDown()
                release.await(5, TimeUnit.SECONDS)
            }
            if (src == "migu") {
                MusicUnblockEngine.UnblockResult("https://cdn.example.org/lat_$n.mp3", 320_000, 9_000_000L, "migu")
            } else {
                null
            }
        }

        // 1. Late-finishing prefetch after invalidateSpeculativePrefetchHandoff() must NOT resurrect
        blockNext.set(true)
        val staleEpoch = engine.currentPrefetchHandoffEpoch()
        val pool = Executors.newSingleThreadExecutor()
        try {
            val future = pool.submit<MusicUnblockEngine.UnblockResult?> {
                engine.unblock(
                    songId = "2001",
                    songName = "迟到曲",
                    artists = "歌手",
                    enabledSources = defaultMultiSources,
                    expectedDurationMs = 200_000L,
                    skipProbe = false,
                    speculativePrefetchHandoffEpoch = staleEpoch
                )
            }
            assertTrue(entered.await(3, TimeUnit.SECONDS))
            engine.clearVerifiedCache() // bumps handoff epoch (account/quality/source/cache invalidation)
            release.countDown()
            assertNotNull(future.get(5, TimeUnit.SECONDS))
        } finally {
            pool.shutdownNow()
        }

        val beforeAfterInvalidate = runnerCalls.get()
        val resAfterInvalidate = engine.unblock(
            songId = "2001",
            songName = "迟到曲",
            artists = "歌手",
            enabledSources = listOf("migu"),
            expectedDurationMs = 200_000L,
            skipProbe = true,
            allowPrefetchHandoff = true
        )
        assertNotNull(resAfterInvalidate)
        assertFalse("Late prefetch across clear/context epoch must not resurrect", resAfterInvalidate!!.fromCache)
        assertTrue(runnerCalls.get() > beforeAfterInvalidate)

        // 2. Cancelled prefetch must NOT populate handoff
        cancelFlag.set(true)
        assertNull(
            engine.unblock(
                songId = "2002",
                songName = "取消曲",
                artists = "歌手",
                enabledSources = defaultMultiSources,
                expectedDurationMs = 200_000L,
                isCancelled = { cancelFlag.get() },
                skipProbe = false,
                speculativePrefetchHandoffEpoch = engine.currentPrefetchHandoffEpoch()
            )
        )
        val beforeCancelCheck = runnerCalls.get()
        val afterCancel = engine.unblock("2002", "取消曲", "歌手", listOf("migu"), 200_000L, skipProbe = true, allowPrefetchHandoff = true)
        assertNotNull(afterCancel)
        assertFalse(afterCancel!!.fromCache)
        assertTrue(runnerCalls.get() > beforeCancelCheck)

        // 3. Bounded capacity evicts eldest entry when inserting > PREFETCH_HANDOFF_MAX_ENTRIES
        val totalToSeed = PREFETCH_HANDOFF_MAX_ENTRIES + 4
        for (i in 1..totalToSeed) {
            assertNotNull(
                engine.unblock(
                    songId = (3000 + i).toString(),
                    songName = "容量曲$i",
                    artists = "歌手",
                    enabledSources = defaultMultiSources,
                    expectedDurationMs = 200_000L,
                    skipProbe = false,
                    speculativePrefetchHandoffEpoch = engine.currentPrefetchHandoffEpoch()
                )
            )
        }
        val beforeEldest = runnerCalls.get()
        val eldestRes = engine.unblock("3001", "容量曲1", "歌手", listOf("migu"), 200_000L, skipProbe = true, allowPrefetchHandoff = true)
        assertNotNull(eldestRes)
        assertFalse("Eldest entry must have been evicted", eldestRes!!.fromCache)
        assertTrue(runnerCalls.get() > beforeEldest)

        val beforeNewest = runnerCalls.get()
        val newestRes = engine.unblock(
            songId = (3000 + totalToSeed).toString(),
            songName = "容量曲$totalToSeed",
            artists = "歌手",
            enabledSources = listOf("migu"),
            expectedDurationMs = 200_000L,
            skipProbe = true,
            allowPrefetchHandoff = true
        )
        assertNotNull(newestRes)
        assertTrue("Newest entry must remain cached", newestRes!!.fromCache)
        assertEquals(beforeNewest, runnerCalls.get())
    }

    @Test
    fun inFlightPrefetchCannotWriteBackAfterForceRefreshOrRejectedUrlWhileUnrelatedEntrySurvives() {
        val now = AtomicLong(1_700_000_000_000L)
        val runnerCalls = AtomicInteger(0)
        val blockSongId = java.util.concurrent.atomic.AtomicReference<String?>(null)
        val entered = java.util.concurrent.atomic.AtomicReference(CountDownLatch(1))
        val release = java.util.concurrent.atomic.AtomicReference(CountDownLatch(1))

        val engine = makeEngine(now::get) { src ->
            val n = runnerCalls.incrementAndGet()
            if (src == "migu") {
                val targetBlock = blockSongId.get()
                if (targetBlock != null && blockSongId.compareAndSet(targetBlock, null)) {
                    entered.get().countDown()
                    release.get().await(5, TimeUnit.SECONDS)
                }
                MusicUnblockEngine.UnblockResult("https://cdn.example.org/r67_${n}.mp3", 320_000, 9_000_000L, "migu")
            } else {
                null
            }
        }

        // 1. Seed unrelated song 4000 that must survive targeted forceRefresh / rejectedUrl
        val unrelated = engine.unblock(
            songId = "4000",
            songName = "无关曲",
            artists = "歌手",
            enabledSources = defaultMultiSources,
            expectedDurationMs = 200_000L,
            skipProbe = false,
            speculativePrefetchHandoffEpoch = engine.currentPrefetchHandoffEpoch()
        )
        assertNotNull(unrelated)

        // 2. Late prefetch on 4001 racing against forceRefresh on 4001
        val latchIn1 = CountDownLatch(1)
        val latchRel1 = CountDownLatch(1)
        entered.set(latchIn1)
        release.set(latchRel1)
        blockSongId.set("4001")
        val oldEpoch1 = engine.currentPrefetchHandoffEpoch()
        val pool = Executors.newSingleThreadExecutor()
        try {
            val latePrefetch1 = pool.submit<MusicUnblockEngine.UnblockResult?> {
                engine.unblock(
                    songId = "4001",
                    songName = "强刷竞态",
                    artists = "歌手",
                    enabledSources = defaultMultiSources,
                    expectedDurationMs = 200_000L,
                    skipProbe = false,
                    speculativePrefetchHandoffEpoch = oldEpoch1
                )
            }
            assertTrue(latchIn1.await(3, TimeUnit.SECONDS))

            // Force refresh (even mis-passing oldEpoch1 must NOT seed handoff and MUST bump epoch)
            val forced = engine.unblock(
                songId = "4001",
                songName = "强刷竞态",
                artists = "歌手",
                enabledSources = listOf("migu"),
                expectedDurationMs = 200_000L,
                skipProbe = false,
                forceRefresh = true,
                speculativePrefetchHandoffEpoch = oldEpoch1
            )
            assertNotNull(forced)
            assertTrue(engine.currentPrefetchHandoffEpoch() > oldEpoch1)

            // Let old prefetch complete late -> must NOT write back
            latchRel1.countDown()
            assertNotNull(latePrefetch1.get(5, TimeUnit.SECONDS))

            val beforeCheck4001 = runnerCalls.get()
            val miss4001 = engine.unblock("4001", "强刷竞态", "歌手", listOf("migu"), 200_000L, skipProbe = true, allowPrefetchHandoff = true)
            assertNotNull(miss4001)
            assertFalse("Late prefetch before forceRefresh must not write back", miss4001!!.fromCache)
            assertTrue(runnerCalls.get() > beforeCheck4001)

            // Unrelated 4000 MUST still be reusable!
            val before4000 = runnerCalls.get()
            val hit4000 = engine.unblock("4000", "无关曲", "歌手", listOf("migu"), 200_000L, skipProbe = true, allowPrefetchHandoff = true)
            assertNotNull(hit4000)
            assertTrue("Unrelated pre-stored handoff entry must remain usable", hit4000!!.fromCache)
            assertEquals(before4000, runnerCalls.get())

            // Fresh prefetch AFTER forceRefresh captures new epoch and DOES hit
            val fresh4001 = engine.unblock(
                songId = "4001",
                songName = "强刷竞态新",
                artists = "歌手",
                enabledSources = defaultMultiSources,
                expectedDurationMs = 200_000L,
                skipProbe = false,
                speculativePrefetchHandoffEpoch = engine.currentPrefetchHandoffEpoch()
            )
            assertNotNull(fresh4001)
            val beforeFreshHit = runnerCalls.get()
            val hitFresh4001 = engine.unblock("4001", "强刷竞态新", "歌手", listOf("migu"), 200_000L, skipProbe = true, allowPrefetchHandoff = true)
            assertNotNull(hitFresh4001)
            assertTrue(hitFresh4001!!.fromCache)
            assertEquals(beforeFreshHit, runnerCalls.get())

            // 3. Late prefetch on 4002 racing against rejectedUrl (even mis-passing epoch)
            val latchIn2 = CountDownLatch(1)
            val latchRel2 = CountDownLatch(1)
            entered.set(latchIn2)
            release.set(latchRel2)
            blockSongId.set("4002")
            val oldEpoch2 = engine.currentPrefetchHandoffEpoch()
            val latePrefetch2 = pool.submit<MusicUnblockEngine.UnblockResult?> {
                engine.unblock(
                    songId = "4002",
                    songName = "拒绝竞态",
                    artists = "歌手",
                    enabledSources = defaultMultiSources,
                    expectedDurationMs = 200_000L,
                    skipProbe = false,
                    speculativePrefetchHandoffEpoch = oldEpoch2
                )
            }
            assertTrue(latchIn2.await(3, TimeUnit.SECONDS))

            val rejectedRes = engine.unblock(
                songId = "4002",
                songName = "拒绝竞态",
                artists = "歌手",
                enabledSources = listOf("migu"),
                expectedDurationMs = 200_000L,
                skipProbe = false,
                rejectedUrl = "https://cdn.example.org/bad.mp3",
                speculativePrefetchHandoffEpoch = oldEpoch2
            )
            assertNotNull(rejectedRes)
            assertTrue(engine.currentPrefetchHandoffEpoch() > oldEpoch2)

            latchRel2.countDown()
            assertNotNull(latePrefetch2.get(5, TimeUnit.SECONDS))

            val beforeCheck4002 = runnerCalls.get()
            val miss4002 = engine.unblock("4002", "拒绝竞态", "歌手", listOf("migu"), 200_000L, skipProbe = true, allowPrefetchHandoff = true)
            assertNotNull(miss4002)
            assertFalse("Late prefetch before rejectedUrl must not write back", miss4002!!.fromCache)
            assertTrue(runnerCalls.get() > beforeCheck4002)

            // Fresh prefetch after rejectedUrl works normally
            val fresh4002 = engine.unblock(
                songId = "4002",
                songName = "拒绝竞态新",
                artists = "歌手",
                enabledSources = defaultMultiSources,
                expectedDurationMs = 200_000L,
                skipProbe = false,
                speculativePrefetchHandoffEpoch = engine.currentPrefetchHandoffEpoch()
            )
            assertNotNull(fresh4002)
            val beforeFresh4002 = runnerCalls.get()
            val hitFresh4002 = engine.unblock("4002", "拒绝竞态新", "歌手", listOf("migu"), 200_000L, skipProbe = true, allowPrefetchHandoff = true)
            assertNotNull(hitFresh4002)
            assertTrue(hitFresh4002!!.fromCache)
            assertEquals(beforeFresh4002, runnerCalls.get())
        } finally {
            pool.shutdownNow()
        }
    }

    @Test
    fun exactDurationNonEmptyMetadataAndClockRollbackAreEnforced() {
        val now = AtomicLong(1_700_000_000_000L)
        val runnerCalls = AtomicInteger(0)
        val engine = makeEngine(now::get) { src ->
            val n = runnerCalls.incrementAndGet()
            if (src == "migu") {
                MusicUnblockEngine.UnblockResult("https://cdn.example.org/b_$n.mp3", 320_000, 9_000_000L, "migu")
            } else {
                null
            }
        }

        // 1. Same 2s durationBucket (89_500ms vs 90_000ms both -> bucket 45) MUST NOT hit!
        assertEquals(
            TrackIdentity.durationBucket(89_500L),
            TrackIdentity.durationBucket(90_000L)
        )
        assertNotNull(
            engine.unblock(
                songId = "4010",
                songName = "边界曲",
                artists = "歌手",
                enabledSources = defaultMultiSources,
                expectedDurationMs = 89_500L,
                skipProbe = false,
                speculativePrefetchHandoffEpoch = engine.currentPrefetchHandoffEpoch()
            )
        )
        val before90k = runnerCalls.get()
        val miss90k = engine.unblock("4010", "边界曲", "歌手", listOf("migu"), 90_000L, skipProbe = true, allowPrefetchHandoff = true)
        assertNotNull(miss90k)
        assertFalse("Different raw durationMs in same 2s bucket must not reuse", miss90k!!.fromCache)
        assertTrue(runnerCalls.get() > before90k)

        // 2. Non-positive duration, blank title, blank artists, placeholder artist must NOT seed or hit
        assertNull(MusicUnblockEngine.buildPrefetchHandoffKey("netease", "4012", "曲名", "歌手", 0L, "migu"))
        assertNull(MusicUnblockEngine.buildPrefetchHandoffKey("netease", "4012", "曲名", "歌手", -1L, "migu"))
        assertNull(MusicUnblockEngine.buildPrefetchHandoffKey("netease", "4012", "   ", "歌手", 200_000L, "migu"))
        assertNull(MusicUnblockEngine.buildPrefetchHandoffKey("netease", "4012", "曲名", "", 200_000L, "migu"))
        assertNull(MusicUnblockEngine.buildPrefetchHandoffKey("netease", "4012", "曲名", "未知歌手", 200_000L, "migu"))
        assertNotNull(
            engine.unblock(
                songId = "4012",
                songName = "无时长曲",
                artists = "未知歌手",
                enabledSources = defaultMultiSources,
                expectedDurationMs = 0L,
                skipProbe = false,
                speculativePrefetchHandoffEpoch = engine.currentPrefetchHandoffEpoch()
            )
        )
        val beforeMetaMiss = runnerCalls.get()
        val metaMiss = engine.unblock("4012", "无时长曲", "未知歌手", listOf("migu"), 0L, skipProbe = true, allowPrefetchHandoff = true)
        assertNotNull(metaMiss)
        assertFalse(metaMiss!!.fromCache)
        assertTrue(runnerCalls.get() > beforeMetaMiss)

        // 3. Wall-clock rollback must invalidate handoff immediately (never stay alive > 10s)
        assertNotNull(
            engine.unblock(
                songId = "4011",
                songName = "回拨曲",
                artists = "歌手",
                enabledSources = defaultMultiSources,
                expectedDurationMs = 200_000L,
                skipProbe = false,
                speculativePrefetchHandoffEpoch = engine.currentPrefetchHandoffEpoch()
            )
        )
        now.addAndGet(-5_000L)
        val beforeRollback = runnerCalls.get()
        val missRollback = engine.unblock("4011", "回拨曲", "歌手", listOf("migu"), 200_000L, skipProbe = true, allowPrefetchHandoff = true)
        assertNotNull(missRollback)
        assertFalse("Clock rollback must reject handoff immediately", missRollback!!.fromCache)
        assertTrue(runnerCalls.get() > beforeRollback)
    }

    @Test
    fun r102IsolatedExhaustedPyncmdHandoffMatches108134AndStaysInvisibleToR66() {
        val now = AtomicLong(1_797_952_996_130L)
        val runnerCalls = AtomicInteger(0)
        val engine = makeEngine(now::get) { src ->
            val n = runnerCalls.incrementAndGet()
            if (src == "pyncmd") {
                MusicUnblockEngine.UnblockResult(
                    url = "https://cdn.example.org/pyncmd_108134_$n.mp3",
                    br = 320_000,
                    size = 9_100_000L,
                    platform = "pyncmd"
                )
            } else {
                null
            }
        }

        // 1. Speculative prefetch (+600ms) verifies pyncmd (skipProbe=false, netease, artists " / ")
        now.addAndGet(600L)
        val epoch = engine.currentPrefetchHandoffEpoch()
        val prefetchRes = engine.unblock(
            songId = "108134",
            songName = "测试曲目",
            artists = "歌手甲 / 歌手乙",
            enabledSources = defaultMultiSources,
            expectedDurationMs = 229_500L,
            skipProbe = false,
            originalSource = "netease",
            speculativePrefetchHandoffEpoch = epoch
        )
        assertNotNull(prefetchRes)
        assertTrue(prefetchRes!!.verified)
        assertFalse(prefetchRes.fromCache)
        assertEquals("pyncmd", prefetchRes.platform)
        assertEquals(1L, engine.getExhaustedPyncmdHandoffPublishCount())
        val callsAfterPrefetch = runnerCalls.get()

        // 2. R66 allowPrefetchHandoff=true MUST NOT consume pyncmd (R66 remains migu/kuwo only)
        val r66Attempt = engine.unblock(
            songId = "108134",
            songName = "测试曲目",
            artists = "歌手甲 歌手乙",
            enabledSources = listOf("pyncmd"),
            expectedDurationMs = 229_500L,
            skipProbe = true,
            allowPrefetchHandoff = true
        )
        assertNotNull(r66Attempt)
        assertFalse("R66 must never consume pyncmd", r66Attempt!!.fromCache)
        assertEquals(0L, engine.getPrefetchHandoffHitCount())
        assertTrue(runnerCalls.get() > callsAfterPrefetch)

        // 3. Exhausted local-only lookup at +3844ms consumes it ONCE with zero extra source calls
        val callsBeforeConsume = runnerCalls.get()
        now.addAndGet(3_244L)
        val hit = engine.consumeExhaustedPyncmdPrefetchHandoff(
            originalSource = null,
            songId = "108134",
            songName = "测试曲目",
            artists = "歌手甲 歌手乙",
            expectedDurationMs = 229_500L,
            platform = "pyncmd"
        )
        assertNotNull(hit)
        assertEquals(prefetchRes.url, hit!!.url)
        assertEquals("pyncmd", hit.platform)
        assertTrue(hit.verified)
        assertTrue(hit.fromCache)
        assertEquals(callsBeforeConsume, runnerCalls.get())
        assertEquals(1L, engine.getExhaustedPyncmdHandoffHitCount())

        // 4. One-shot: 2nd consume MUST return null and execute zero network calls
        val second = engine.consumeExhaustedPyncmdPrefetchHandoff(
            originalSource = "netease",
            songId = "108134",
            songName = "测试曲目",
            artists = "歌手甲 歌手乙",
            expectedDurationMs = 229_500L,
            platform = "pyncmd"
        )
        assertNull(second)
        assertEquals(callsBeforeConsume, runnerCalls.get())
        assertEquals(1L, engine.getExhaustedPyncmdHandoffHitCount())
    }

    @Test
    fun r102ExhaustedPyncmdEnforcesStrictMatchingDualClockTtlBoundsAndInvalidation() {
        val now = AtomicLong(1_700_000_000_000L)
        val runnerCalls = AtomicInteger(0)
        val engine = makeEngine(now::get) { src ->
            val n = runnerCalls.incrementAndGet()
            if (src == "pyncmd") {
                MusicUnblockEngine.UnblockResult("https://cdn.example.org/py_$n.mp3", 320_000, 8_000_000L, "pyncmd")
            } else {
                null
            }
        }

        fun seed(
            id: String = "2001",
            name: String = "曲名",
            artists: String = "歌手",
            dt: Long = 200_000L,
            origin: String = "netease",
            skipProbe: Boolean = false,
            sources: List<String> = defaultMultiSources,
            epoch: Long = engine.currentPrefetchHandoffEpoch(),
            cancelled: () -> Boolean = { false }
        ): MusicUnblockEngine.UnblockResult? = engine.unblock(
            songId = id,
            songName = name,
            artists = artists,
            enabledSources = sources,
            expectedDurationMs = dt,
            skipProbe = skipProbe,
            originalSource = origin,
            speculativePrefetchHandoffEpoch = epoch,
            isCancelled = cancelled
        )

        // Key rejects non-numeric, wrong platform, external origin, dt<=0, blank title/artist
        assertNull(MusicUnblockEngine.buildExhaustedPyncmdHandoffKey("netease", "ext_qq_abc", "曲名", "歌手", 200_000L, "pyncmd"))
        assertNull(MusicUnblockEngine.buildExhaustedPyncmdHandoffKey("netease", "2001", "曲名", "歌手", 200_000L, "migu"))
        assertNull(MusicUnblockEngine.buildExhaustedPyncmdHandoffKey("external", "2001", "曲名", "歌手", 200_000L, "pyncmd"))
        assertNull(MusicUnblockEngine.buildExhaustedPyncmdHandoffKey("netease", "2001", "曲名", "歌手", 0L, "pyncmd"))
        assertNull(MusicUnblockEngine.buildExhaustedPyncmdHandoffKey("netease", "2001", " ", "歌手", 200_000L, "pyncmd"))
        assertNull(MusicUnblockEngine.buildExhaustedPyncmdHandoffKey("netease", "2001", "曲名", "", 200_000L, "pyncmd"))

        // skipProbe=true, pyncmd not enabled, cancelled prefetch never publish
        assertNotNull(seed(id = "2002", skipProbe = true))
        assertNull(engine.consumeExhaustedPyncmdPrefetchHandoff("netease", "2002", "曲名", "歌手", 200_000L))
        assertEquals(0L, engine.getExhaustedPyncmdHandoffPublishCount())

        // fromCache=true hit from 15-min verifiedUrlCache MUST NOT publish
        val fresh = seed(id = "2003")
        assertNotNull(fresh)
        assertFalse(fresh!!.fromCache)
        assertEquals(1L, engine.getExhaustedPyncmdHandoffPublishCount())
        // Consume first, then trigger a 15-min cache hit -> must NOT re-publish
        assertNotNull(engine.consumeExhaustedPyncmdPrefetchHandoff("netease", "2003", "曲名", "歌手", 200_000L))
        val cachedHit = seed(id = "2003")
        assertNotNull(cachedHit)
        assertTrue(cachedHit!!.fromCache)
        assertNull(engine.consumeExhaustedPyncmdPrefetchHandoff("netease", "2003", "曲名", "歌手", 200_000L))
        assertEquals(1L, engine.getExhaustedPyncmdHandoffPublishCount())

        // Strict matching checks (wrong songId/title/artist/exact dt/platform/origin leave entry untouched)
        assertNotNull(seed(id = "2004"))
        assertNull(engine.consumeExhaustedPyncmdPrefetchHandoff("netease", "2005", "曲名", "歌手", 200_000L))
        assertNull(engine.consumeExhaustedPyncmdPrefetchHandoff("netease", "2004", "别的曲", "歌手", 200_000L))
        assertNull(engine.consumeExhaustedPyncmdPrefetchHandoff("netease", "2004", "曲名", "别的歌手", 200_000L))
        assertNull(engine.consumeExhaustedPyncmdPrefetchHandoff("netease", "2004", "曲名", "歌手", 200_001L))
        assertNull(engine.consumeExhaustedPyncmdPrefetchHandoff("netease", "2004", "曲名", "歌手", 200_000L, "kuwo"))
        assertNull(engine.consumeExhaustedPyncmdPrefetchHandoff("external", "2004", "曲名", "歌手", 200_000L))
        // Cancelled consumer returns null
        assertNull(engine.consumeExhaustedPyncmdPrefetchHandoff("netease", "2004", "曲名", "歌手", 200_000L, isCancelled = { true }))
        // TTL expiry (>= 8000ms) discards entry
        now.addAndGet(MusicUnblockEngine.EXHAUSTED_PYNCMD_HANDOFF_TTL_MS)
        assertNull(engine.consumeExhaustedPyncmdPrefetchHandoff("netease", "2004", "曲名", "歌手", 200_000L))

        // Wall-clock rollback invalidates entry immediately
        assertNotNull(seed(id = "2006"))
        now.addAndGet(-1_000L)
        assertNull(engine.consumeExhaustedPyncmdPrefetchHandoff("netease", "2006", "曲名", "歌手", 200_000L))

        // clearVerifiedCache, invalidateSpeculativePrefetchHandoff, invalidateExhaustedPyncmdHandoffForSong, forceRefresh, rejectedUrl
        assertNotNull(seed(id = "2007"))
        engine.clearVerifiedCache()
        assertNull(engine.consumeExhaustedPyncmdPrefetchHandoff("netease", "2007", "曲名", "歌手", 200_000L))

        assertNotNull(seed(id = "2008"))
        engine.invalidateSpeculativePrefetchHandoff()
        assertNull(engine.consumeExhaustedPyncmdPrefetchHandoff("netease", "2008", "曲名", "歌手", 200_000L))

        assertNotNull(seed(id = "2009"))
        engine.invalidateExhaustedPyncmdHandoffForSong("2009")
        assertNull(engine.consumeExhaustedPyncmdPrefetchHandoff("netease", "2009", "曲名", "歌手", 200_000L))

        assertNotNull(seed(id = "2010"))
        engine.unblock("2010", "曲名", "歌手", listOf("pyncmd"), 200_000L, skipProbe = true, forceRefresh = true)
        assertNull(engine.consumeExhaustedPyncmdPrefetchHandoff("netease", "2010", "曲名", "歌手", 200_000L))

        val seededRej = seed(id = "2011")
        assertNotNull(seededRej)
        engine.unblock("2011", "曲名", "歌手", listOf("pyncmd"), 200_000L, skipProbe = true, rejectedUrl = seededRej!!.url)
        assertNull(engine.consumeExhaustedPyncmdPrefetchHandoff("netease", "2011", "曲名", "歌手", 200_000L))

        // Late callback with stale epoch cannot resurrect
        val staleEpoch = engine.currentPrefetchHandoffEpoch()
        engine.invalidateSpeculativePrefetchHandoff()
        assertNotNull(seed(id = "2012", epoch = staleEpoch))
        assertNull(engine.consumeExhaustedPyncmdPrefetchHandoff("netease", "2012", "曲名", "歌手", 200_000L))

        // Bounded capacity (max 16 entries evicts eldest)
        val total = MusicUnblockEngine.EXHAUSTED_PYNCMD_HANDOFF_MAX_ENTRIES + 2
        for (i in 0 until total) {
            assertNotNull(seed(id = "${3000 + i}"))
        }
        assertNull(engine.consumeExhaustedPyncmdPrefetchHandoff("netease", "3000", "曲名", "歌手", 200_000L))
        assertNull(engine.consumeExhaustedPyncmdPrefetchHandoff("netease", "3001", "曲名", "歌手", 200_000L))
        assertNotNull(engine.consumeExhaustedPyncmdPrefetchHandoff("netease", "${3000 + total - 1}", "曲名", "歌手", 200_000L))
    }
}
