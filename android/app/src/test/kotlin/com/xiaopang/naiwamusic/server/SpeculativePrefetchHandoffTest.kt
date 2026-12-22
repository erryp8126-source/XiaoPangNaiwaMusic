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
        val mode = AtomicInteger(0) // 0=migu ok, 1=pyncmd ok, 2=kuwo ok
        val engine = makeEngine(now::get) { src ->
            val n = runnerCalls.incrementAndGet()
            when {
                mode.get() == 0 && src == "migu" ->
                    MusicUnblockEngine.UnblockResult("https://cdn.example.org/m_$n.mp3", 320_000, 9_000_000L, "migu")
                mode.get() == 1 && src == "pyncmd" ->
                    MusicUnblockEngine.UnblockResult("https://cdn.example.org/p_$n.mp3", 320_000, 9_000_000L, "pyncmd")
                mode.get() == 2 && src == "kuwo" ->
                    MusicUnblockEngine.UnblockResult("https://cdn.example.org/k_$n.mp3", 320_000, 9_000_000L, "kuwo")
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

        // Kuwo eligible platform DOES hit cleanly too
        mode.set(2)
        val seededKw = seedMigu(id = "1007")
        assertNotNull(seededKw)
        val callsBeforeKwHit = runnerCalls.get()
        val kwHit = engine.unblock("1007", "歌名", "歌手", listOf("kuwo"), 200_000L, skipProbe = true, allowPrefetchHandoff = true)
        assertNotNull(kwHit)
        assertTrue(kwHit!!.fromCache)
        assertTrue(kwHit.verified)
        assertEquals("kuwo", kwHit.platform)
        assertEquals(callsBeforeKwHit, runnerCalls.get())
        assertEquals(1L, engine.getPrefetchHandoffHitCount())
        assertTrue(baseCalls > 0)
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
}
