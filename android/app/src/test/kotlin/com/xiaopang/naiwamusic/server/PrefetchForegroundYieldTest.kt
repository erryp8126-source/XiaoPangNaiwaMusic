package com.xiaopang.naiwamusic.server

import com.xiaopang.naiwamusic.player.BackgroundPrefetchFailureCache
import com.xiaopang.naiwamusic.server.MusicUnblockEngine.Companion.FOREGROUND_IN_FLIGHT_MAX_ENTRIES
import com.xiaopang.naiwamusic.server.MusicUnblockEngine.Companion.FOREGROUND_IN_FLIGHT_TTL_MS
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
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class PrefetchForegroundYieldTest {

    private fun makeEngine(
        clockMs: () -> Long,
        runner: (String) -> MusicUnblockEngine.UnblockResult?
    ): MusicUnblockEngine = MusicUnblockEngine(
        clockMs = clockMs,
        customSourceRunner = runner
    )

    private fun <T> runContended(
        engine: MusicUnblockEngine,
        waitingCall: () -> T,
        whileBlocked: () -> Unit
    ): T {
        // Pin the real monitor only in this JVM test. Do not rely on two calls
        // happening to enter in reverse order, or on a fixed scheduling delay.
        val lock = engine.javaClass.getDeclaredField("prefetchHandoffLock")
            .apply { isAccessible = true }.get(engine) ?: error("Missing handoff monitor")
        val waiting = FutureTask<T> { waitingCall() }
        val worker = Thread(waiting)
        try {
            synchronized(lock) {
                worker.start()
                val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
                while (worker.state != Thread.State.BLOCKED && !waiting.isDone && System.nanoTime() < deadline) {
                    Thread.sleep(1)
                }
                assertEquals(Thread.State.BLOCKED, worker.state)
                whileBlocked()
            }
            return waiting.get(3, TimeUnit.SECONDS)
        } finally {
            worker.join(3_000)
        }
    }

    @Test
    fun waitingRegistrationMustNotEvictTheRequestRegisteredAheadOfIt() {
        val now = AtomicLong(1_700_000_000_000L)
        val engine = makeEngine(now::get) { error("No source request expected") }
        val register = engine.javaClass.getDeclaredMethod("registerForegroundInFlight", String::class.java)
            .apply { isAccessible = true }
        runContended(engine, { register.invoke(engine, "kuwo") }) {
            now.incrementAndGet()
            register.invoke(engine, "migu")
        }
        assertEquals(2, engine.activeForegroundInFlightCount())
        engine.invalidateSpeculativePrefetchHandoff()
    }

    @Test
    fun foregroundMustNotConsumeAHandoffThatExpiredWhileWaitingForTheLock() {
        val now = AtomicLong(1_700_000_000_000L)
        val calls = AtomicInteger()
        val engine = makeEngine(now::get) { src ->
            MusicUnblockEngine.UnblockResult(
                "https://cdn.example.org/${calls.incrementAndGet()}.mp3", 320_000, 9_000_000L, src
            )
        }
        val prefetched = engine.unblock(
            "547223724", "等待曲", "歌手", listOf("migu"), 130_973L, skipProbe = false,
            speculativePrefetchHandoffEpoch = engine.currentPrefetchHandoffEpoch()
        )
        assertTrue(prefetched?.verified == true)
        val fresh = runContended(engine, {
            engine.unblock(
                "547223724", "等待曲", "歌手", listOf("migu"), 130_973L, skipProbe = true,
                allowPrefetchHandoff = true
            )
        }) { now.addAndGet(PREFETCH_HANDOFF_TTL_MS) }
        assertEquals("https://cdn.example.org/2.mp3", fresh?.url)
        assertEquals(0L, engine.getPrefetchHandoffHitCount())
    }

    @Test
    fun foregroundFirstMiguAndKuwoCauseSpeculativeBackgroundToYieldWhileOtherSourceWins() {
        val now = AtomicLong(1_700_000_000_000L)
        for (fgSrc in listOf("migu", "kuwo")) {
            val otherSrc = if (fgSrc == "migu") "kuwo" else "migu"
            val fgEntered = CountDownLatch(1)
            val fgRelease = CountDownLatch(1)
            val fgSrcCalls = AtomicInteger(0)
            val otherSrcCalls = AtomicInteger(0)
            val engine = makeEngine(now::get) { src ->
                when (src) {
                    fgSrc -> {
                        val n = fgSrcCalls.incrementAndGet()
                        if (n == 1) {
                            fgEntered.countDown()
                            assertTrue("Foreground latch must release", fgRelease.await(5, TimeUnit.SECONDS))
                        }
                        MusicUnblockEngine.UnblockResult("https://cdn.example.org/${fgSrc}_$n.mp3", 320_000, 9_000_000L, fgSrc)
                    }
                    otherSrc -> {
                        val n = otherSrcCalls.incrementAndGet()
                        MusicUnblockEngine.UnblockResult("https://cdn.example.org/${otherSrc}_$n.mp3", 320_000, 9_000_000L, otherSrc)
                    }
                    else -> null
                }
            }

            val pool = Executors.newSingleThreadExecutor()
            try {
                val fgFuture = pool.submit<MusicUnblockEngine.UnblockResult?> {
                    engine.unblock(
                        songId = "27682855",
                        songName = "月光",
                        artists = "歌手甲 / 歌手乙",
                        enabledSources = listOf(fgSrc),
                        expectedDurationMs = 331_720L,
                        skipProbe = true,
                        forceRefresh = false,
                        originalSource = null,
                        allowPrefetchHandoff = true
                    )
                }
                assertTrue("Foreground $fgSrc must start before speculative prefetch", fgEntered.await(3, TimeUnit.SECONDS))
                assertEquals(1, engine.activeForegroundInFlightCount())

                var bgDiag: RequestDiagnostics? = null
                val bgRes = engine.unblock(
                    songId = "27682855",
                    songName = "月光",
                    artists = "歌手甲 歌手乙",
                    enabledSources = listOf(fgSrc, otherSrc),
                    expectedDurationMs = 331_720L,
                    skipProbe = false,
                    originalSource = "netease",
                    speculativePrefetchHandoffEpoch = engine.currentPrefetchHandoffEpoch(),
                    onRequestDiagnostics = { bgDiag = it }
                )
                assertNotNull(bgRes)
                assertEquals(otherSrc, bgRes!!.platform)
                assertEquals("Speculative background must not duplicate in-flight $fgSrc", 1, fgSrcCalls.get())
                assertEquals(1, otherSrcCalls.get())
                assertEquals(1L, engine.getPrefetchForegroundYieldCount())
                assertNotNull(bgDiag)
                val skipRec = bgDiag!!.outcomes[fgSrc]
                assertNotNull(skipRec)
                assertEquals(SourceOutcomeCategory.FOREGROUND_IN_FLIGHT_SKIPPED, skipRec!!.category)
                assertEquals(0L, skipRec.elapsedMs)
                assertFalse(skipRec.penalizedHealth)
                assertFalse(engine.healthTracker.isCoolingDown(fgSrc))

                // Repeated yields beyond failure threshold must never cool down the yielded source
                repeat(2) {
                    val extraRes = engine.unblock(
                        songId = "27682855",
                        songName = "月光",
                        artists = "歌手甲 歌手乙",
                        enabledSources = listOf(fgSrc),
                        expectedDurationMs = 331_720L,
                        skipProbe = false,
                        originalSource = "netease",
                        speculativePrefetchHandoffEpoch = engine.currentPrefetchHandoffEpoch()
                    )
                    assertNull(extraRes)
                }
                assertEquals(3L, engine.getPrefetchForegroundYieldCount())
                assertEquals(1, fgSrcCalls.get())
                assertFalse(engine.healthTracker.isCoolingDown(fgSrc))

                fgRelease.countDown()
                val fgRes = fgFuture.get(5, TimeUnit.SECONDS)
                assertNotNull(fgRes)
                assertEquals(fgSrc, fgRes!!.platform)
                assertEquals(0, engine.activeForegroundInFlightCount())
            } finally {
                fgRelease.countDown()
                pool.shutdownNow()
            }
        }
    }

    @Test
    fun queuedBackgroundSourceYieldsWhenForegroundStartsBeforeDequeue() {
        val now = AtomicLong(1_700_000_000_000L)
        val firstTwoStarted = CountDownLatch(2)
        val releaseFirstTwo = CountDownLatch(1)
        val fgKuwoEntered = CountDownLatch(1)
        val fgKuwoRelease = CountDownLatch(1)
        val kuwoCalls = AtomicInteger(0)
        val miguCalls = AtomicInteger(0)

        val engine = makeEngine(now::get) { src ->
            when (src) {
                "kugou", "pyncmd" -> {
                    firstTwoStarted.countDown()
                    releaseFirstTwo.await(5, TimeUnit.SECONDS)
                    null
                }
                "kuwo" -> {
                    val n = kuwoCalls.incrementAndGet()
                    if (n == 1) {
                        fgKuwoEntered.countDown()
                        assertTrue(fgKuwoRelease.await(5, TimeUnit.SECONDS))
                    }
                    MusicUnblockEngine.UnblockResult("https://cdn.example.org/kw_$n.mp3", 320_000, 9_000_000L, "kuwo")
                }
                "migu" -> {
                    val n = miguCalls.incrementAndGet()
                    MusicUnblockEngine.UnblockResult("https://cdn.example.org/mg_$n.mp3", 320_000, 9_000_000L, "migu")
                }
                else -> null
            }
        }

        val pool = Executors.newFixedThreadPool(2)
        try {
            var bgDiag: RequestDiagnostics? = null
            // independentFirst orders primary sources before non-primary kuwo, so kuwo stays queued initially
            val bgFuture = pool.submit<MusicUnblockEngine.UnblockResult?> {
                engine.unblock(
                    songId = "29753938",
                    songName = "排队曲",
                    artists = "歌手",
                    enabledSources = listOf("kugou", "pyncmd", "kuwo", "migu"),
                    expectedDurationMs = 204_093L,
                    skipProbe = false,
                    speculativePrefetchHandoffEpoch = engine.currentPrefetchHandoffEpoch(),
                    onRequestDiagnostics = { bgDiag = it }
                )
            }
            assertTrue("Initial two workers must occupy concurrency slots", firstTwoStarted.await(3, TimeUnit.SECONDS))

            val fgFuture = pool.submit<MusicUnblockEngine.UnblockResult?> {
                engine.unblock(
                    songId = "29753938",
                    songName = "排队曲",
                    artists = "歌手",
                    enabledSources = listOf("kuwo"),
                    expectedDurationMs = 204_093L,
                    skipProbe = true,
                    allowPrefetchHandoff = true
                )
            }
            assertTrue("Foreground kuwo must register before kuwo dequeues", fgKuwoEntered.await(3, TimeUnit.SECONDS))

            releaseFirstTwo.countDown()
            val bgRes = bgFuture.get(5, TimeUnit.SECONDS)
            assertNotNull(bgRes)
            assertEquals("migu", bgRes!!.platform)
            assertEquals("Queued kuwo must yield with zero duplicate calls", 1, kuwoCalls.get())
            assertEquals(1, miguCalls.get())
            assertEquals(1L, engine.getPrefetchForegroundYieldCount())
            assertEquals(SourceOutcomeCategory.FOREGROUND_IN_FLIGHT_SKIPPED, bgDiag?.outcomes?.get("kuwo")?.category)

            fgKuwoRelease.countDown()
            assertNotNull(fgFuture.get(5, TimeUnit.SECONDS))
            assertEquals(0, engine.activeForegroundInFlightCount())
        } finally {
            releaseFirstTwo.countDown()
            fgKuwoRelease.countDown()
            pool.shutdownNow()
        }
    }

    @Test
    fun singleSourceAndAllSkippedBackgroundReturnNullWithoutExpandingOrRecordingFailureCache() {
        val now = AtomicLong(1_700_000_000_000L)
        val entered = CountDownLatch(2)
        val release = CountDownLatch(1)
        val calls = HashMap<String, AtomicInteger>()
        val engine = makeEngine(now::get) { src ->
            val cnt = synchronized(calls) { calls.getOrPut(src) { AtomicInteger(0) } }.incrementAndGet()
            if ((src == "migu" || src == "kuwo") && cnt == 1) {
                entered.countDown()
                release.await(5, TimeUnit.SECONDS)
            }
            MusicUnblockEngine.UnblockResult("https://cdn.example.org/${src}_$cnt.mp3", 320_000, 9_000_000L, src)
        }

        val failureCache = BackgroundPrefetchFailureCache(clockMs = now::get)
        val pool = Executors.newFixedThreadPool(2)
        try {
            val fgMigu = pool.submit<MusicUnblockEngine.UnblockResult?> {
                engine.unblock("547223724", "全跳过曲", "歌手", listOf("migu"), 130_973L, skipProbe = true, allowPrefetchHandoff = true)
            }
            val fgKuwo = pool.submit<MusicUnblockEngine.UnblockResult?> {
                engine.unblock("547223724", "全跳过曲", "歌手", listOf("kuwo"), 130_973L, skipProbe = true, allowPrefetchHandoff = true)
            }
            assertTrue(entered.await(3, TimeUnit.SECONDS))

            // 1. Single-source speculative background yields without falling back to default sources
            var singleDiag: RequestDiagnostics? = null
            val singleRes = engine.unblock(
                songId = "547223724",
                songName = "全跳过曲",
                artists = "歌手",
                enabledSources = listOf("migu"),
                expectedDurationMs = 130_973L,
                skipProbe = false,
                speculativePrefetchHandoffEpoch = engine.currentPrefetchHandoffEpoch(),
                onRequestDiagnostics = { singleDiag = it }
            )
            assertNull(singleRes)
            assertEquals(SourceOutcomeCategory.FOREGROUND_IN_FLIGHT_SKIPPED, singleDiag?.outcomes?.get("migu")?.category)
            assertFalse(singleDiag!!.outcomes["migu"]!!.penalizedHealth)

            // 2. All-skipped multi-source speculative background returns null without expanding to pyncmd/kugou/gdmusic
            var allDiag: RequestDiagnostics? = null
            val allRes = engine.unblock(
                songId = "547223724",
                songName = "全跳过曲",
                artists = "歌手",
                enabledSources = listOf("migu", "kuwo"),
                expectedDurationMs = 130_973L,
                skipProbe = false,
                speculativePrefetchHandoffEpoch = engine.currentPrefetchHandoffEpoch(),
                onRequestDiagnostics = { allDiag = it }
            )
            assertNull(allRes)
            assertEquals(setOf("migu", "kuwo"), allDiag?.outcomes?.keys)
            assertTrue(allDiag!!.outcomes.values.all { it.category == SourceOutcomeCategory.FOREGROUND_IN_FLIGHT_SKIPPED && !it.penalizedHealth })
            assertEquals(1, calls["migu"]?.get() ?: 0)
            assertEquals(1, calls["kuwo"]?.get() ?: 0)
            assertEquals(0, calls["pyncmd"]?.get() ?: 0)
            assertEquals(0, calls["kugou"]?.get() ?: 0)
            assertEquals(0, calls["gdmusic"]?.get() ?: 0)

            // Must NOT be recorded into BackgroundPrefetchFailureCache
            val pfKey = BackgroundPrefetchFailureCache.buildKey(
                songId = "547223724",
                source = "netease",
                quality = "higher",
                accountFingerprint = "guest",
                configuredSources = listOf("migu", "kuwo"),
                expectedDurationMs = 130_973L
            )!!
            assertFalse(
                failureCache.recordDefinitiveFailuresIfEpochMatches(
                    expectedEpoch = failureCache.currentEpoch(),
                    key = pfKey,
                    attemptedSources = listOf("migu", "kuwo"),
                    diagnostics = allDiag,
                    cancelled = false,
                    online = true
                )
            )
            assertEquals(0L, failureCache.getStats().recordedCount)

            release.countDown()
            assertNotNull(fgMigu.get(5, TimeUnit.SECONDS))
            assertNotNull(fgKuwo.get(5, TimeUnit.SECONDS))
            assertEquals(0, engine.activeForegroundInFlightCount())
        } finally {
            release.countDown()
            pool.shutdownNow()
        }
    }

    @Test
    fun backgroundStartedFirstIsNeverCancelledByForeground() {
        val now = AtomicLong(1_700_000_000_000L)
        val bgEntered = CountDownLatch(1)
        val bgRelease = CountDownLatch(1)
        val miguCalls = AtomicInteger(0)

        val engine = makeEngine(now::get) { src ->
            if (src == "migu") {
                val n = miguCalls.incrementAndGet()
                if (n == 1) {
                    bgEntered.countDown()
                    assertTrue(bgRelease.await(5, TimeUnit.SECONDS))
                }
                MusicUnblockEngine.UnblockResult("https://cdn.example.org/bg_first_$n.mp3", 320_000, 9_000_000L, "migu")
            } else {
                null
            }
        }

        val pool = Executors.newSingleThreadExecutor()
        try {
            val bgFuture = pool.submit<MusicUnblockEngine.UnblockResult?> {
                engine.unblock(
                    songId = "1334270252",
                    songName = "后台先发",
                    artists = "歌手",
                    enabledSources = listOf("migu"),
                    expectedDurationMs = 292_905L,
                    skipProbe = false,
                    speculativePrefetchHandoffEpoch = engine.currentPrefetchHandoffEpoch()
                )
            }
            assertTrue(bgEntered.await(3, TimeUnit.SECONDS))

            val fgRes = engine.unblock(
                songId = "1334270252",
                songName = "后台先发",
                artists = "歌手",
                enabledSources = listOf("migu"),
                expectedDurationMs = 292_905L,
                skipProbe = true,
                allowPrefetchHandoff = true
            )
            assertNotNull(fgRes)
            assertEquals("migu", fgRes!!.platform)
            assertEquals(0L, engine.getPrefetchForegroundYieldCount())

            bgRelease.countDown()
            val bgRes = bgFuture.get(5, TimeUnit.SECONDS)
            assertNotNull("Background started first must finish normally", bgRes)
            assertTrue(bgRes!!.verified)
            assertEquals(2, miguCalls.get())
            assertEquals(0, engine.activeForegroundInFlightCount())
        } finally {
            bgRelease.countDown()
            pool.shutdownNow()
        }
    }

    @Test
    fun concurrentForegroundOutOfOrderExceptionCancelAndTimeoutReleaseCleanly() {
        val now = AtomicLong(1_700_000_000_000L)
        val fg1Entered = CountDownLatch(1)
        val fg2Entered = CountDownLatch(1)
        val fg1Release = CountDownLatch(1)
        val fg2Release = CountDownLatch(1)
        val behavior = AtomicInteger(0) // 0=pair, 1=throw, 2=block-cancel, 3=block-timeout
        val miguCalls = AtomicInteger(0)
        val errEntered = CountDownLatch(1)
        val errRelease = CountDownLatch(1)

        val engine = makeEngine(now::get) { src ->
            if (src != "migu") return@makeEngine null
            val n = miguCalls.incrementAndGet()
            when (behavior.get()) {
                0 -> {
                    when (n) {
                        1 -> {
                            fg1Entered.countDown()
                            fg1Release.await(5, TimeUnit.SECONDS)
                        }
                        2 -> {
                            fg2Entered.countDown()
                            fg2Release.await(5, TimeUnit.SECONDS)
                        }
                    }
                    MusicUnblockEngine.UnblockResult("https://cdn.example.org/oo_$n.mp3", 320_000, 9_000_000L, "migu")
                }
                1 -> {
                    errEntered.countDown()
                    errRelease.await(5, TimeUnit.SECONDS)
                    throw RuntimeException("simulated upstream error")
                }
                2, 3 -> {
                    errEntered.countDown()
                    try {
                        Thread.sleep(5_000L)
                    } catch (_: InterruptedException) {
                        throw InterruptedException()
                    }
                    null
                }
                else -> MusicUnblockEngine.UnblockResult("https://cdn.example.org/ok_$n.mp3", 320_000, 9_000_000L, "migu")
            }
        }

        val pool = Executors.newFixedThreadPool(2)
        try {
            // 1. Two concurrent same-key foreground requests completing out-of-order (fg2 finishes first)
            val fg1 = pool.submit<MusicUnblockEngine.UnblockResult?> {
                engine.unblock("7001", "并发曲", "歌手", listOf("migu"), 200_000L, skipProbe = true, allowPrefetchHandoff = true)
            }
            assertTrue(fg1Entered.await(3, TimeUnit.SECONDS))
            val fg2 = pool.submit<MusicUnblockEngine.UnblockResult?> {
                engine.unblock("7001", "并发曲", "歌手", listOf("migu"), 200_000L, skipProbe = true, allowPrefetchHandoff = true)
            }
            assertTrue(fg2Entered.await(3, TimeUnit.SECONDS))
            assertEquals(2, engine.activeForegroundInFlightCount())

            // Release fg2 FIRST; fg1 is still active so background MUST still yield
            fg2Release.countDown()
            assertNotNull(fg2.get(5, TimeUnit.SECONDS))
            assertEquals(1, engine.activeForegroundInFlightCount())

            val bgWhileFg1 = engine.unblock(
                "7001", "并发曲", "歌手", listOf("migu"), 200_000L,
                skipProbe = false,
                speculativePrefetchHandoffEpoch = engine.currentPrefetchHandoffEpoch()
            )
            assertNull(bgWhileFg1)
            assertEquals(2, miguCalls.get())

            // Now release fg1 -> count drops to 0 and subsequent background runs normally
            fg1Release.countDown()
            assertNotNull(fg1.get(5, TimeUnit.SECONDS))
            assertEquals(0, engine.activeForegroundInFlightCount())

            val bgAfterBoth = engine.unblock(
                "7001", "并发曲", "歌手", listOf("migu"), 200_000L,
                skipProbe = false,
                speculativePrefetchHandoffEpoch = engine.currentPrefetchHandoffEpoch()
            )
            assertNotNull(bgAfterBoth)
            assertEquals(3, miguCalls.get())

            // 2. Exception release
            behavior.set(1)
            val exFuture = pool.submit<MusicUnblockEngine.UnblockResult?> {
                engine.unblock("7002", "异常曲", "歌手", listOf("migu"), 200_000L, skipProbe = true, allowPrefetchHandoff = true)
            }
            assertTrue(errEntered.await(3, TimeUnit.SECONDS))
            errRelease.countDown()
            assertNull(exFuture.get(5, TimeUnit.SECONDS))
            assertEquals(0, engine.activeForegroundInFlightCount())

            // 3. Cancellation release
            behavior.set(2)
            val cancelFlag = AtomicBoolean(false)
            val cancelFuture = pool.submit<MusicUnblockEngine.UnblockResult?> {
                engine.unblock(
                    "7003", "取消曲", "歌手", listOf("migu"), 200_000L,
                    isCancelled = { cancelFlag.get() },
                    skipProbe = true,
                    allowPrefetchHandoff = true
                )
            }
            Thread.sleep(60L)
            cancelFlag.set(true)
            assertNull(cancelFuture.get(5, TimeUnit.SECONDS))
            assertEquals(0, engine.activeForegroundInFlightCount())

            // 4. Timeout release
            behavior.set(3)
            engine.configureSourceDiagnosticsTesting(raceTimeoutMs = 150L)
            val timeoutRes = engine.unblock(
                "7004", "超时曲", "歌手", listOf("migu"), 200_000L,
                skipProbe = true,
                allowPrefetchHandoff = true
            )
            assertNull(timeoutRes)
            assertEquals(0, engine.activeForegroundInFlightCount())

            // After all failures/cancels/timeouts, subsequent background runs cleanly
            behavior.set(4)
            engine.configureSourceDiagnosticsTesting(raceTimeoutMs = null)
            assertNotNull(
                engine.unblock(
                    "7002", "异常曲", "歌手", listOf("migu"), 200_000L,
                    skipProbe = false,
                    speculativePrefetchHandoffEpoch = engine.currentPrefetchHandoffEpoch()
                )
            )
        } finally {
            fg1Release.countDown()
            fg2Release.countDown()
            errRelease.countDown()
            pool.shutdownNow()
        }
    }

    @Test
    fun mismatchesNonSpeculativeManualForceRefreshRejectedEpochTtlRollbackAndCapacityAreGuarded() {
        val now = AtomicLong(1_700_000_000_000L)
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val miguCalls = AtomicInteger(0)
        val blockFirst = AtomicBoolean(true)

        val engine = makeEngine(now::get) { src ->
            val n = miguCalls.incrementAndGet()
            if (src == "migu" && blockFirst.getAndSet(false)) {
                entered.countDown()
                release.await(5, TimeUnit.SECONDS)
            }
            MusicUnblockEngine.UnblockResult("https://cdn.example.org/${src}_$n.mp3", 320_000, 9_000_000L, src)
        }

        val pool = Executors.newSingleThreadExecutor()
        try {
            val staleEpoch = engine.currentPrefetchHandoffEpoch()
            val fg = pool.submit<MusicUnblockEngine.UnblockResult?> {
                engine.unblock(
                    songId = "8001",
                    songName = "原曲",
                    artists = "歌手A",
                    enabledSources = listOf("migu"),
                    expectedDurationMs = 89_500L,
                    skipProbe = true,
                    originalSource = "netease",
                    allowPrefetchHandoff = true
                )
            }
            assertTrue(entered.await(3, TimeUnit.SECONDS))
            assertEquals(1, engine.activeForegroundInFlightCount())

            // Mismatching songId, title, artists, raw duration (same 2s bucket!), originalSource, cross-source kuwo
            assertNotNull(engine.unblock("8002", "原曲", "歌手A", listOf("migu"), 89_500L, skipProbe = false, speculativePrefetchHandoffEpoch = staleEpoch))
            assertNotNull(engine.unblock("8001", "他曲", "歌手A", listOf("migu"), 89_500L, skipProbe = false, speculativePrefetchHandoffEpoch = staleEpoch))
            assertNotNull(engine.unblock("8001", "原曲", "歌手B", listOf("migu"), 89_500L, skipProbe = false, speculativePrefetchHandoffEpoch = staleEpoch))
            assertNotNull(engine.unblock("8001", "原曲", "歌手A", listOf("migu"), 90_000L, skipProbe = false, speculativePrefetchHandoffEpoch = staleEpoch))
            assertNotNull(engine.unblock("8001", "原曲", "歌手A", listOf("migu"), 89_500L, skipProbe = false, originalSource = "external", speculativePrefetchHandoffEpoch = staleEpoch))
            assertNotNull(engine.unblock("8001", "原曲", "歌手A", listOf("kuwo"), 89_500L, skipProbe = false, speculativePrefetchHandoffEpoch = staleEpoch))

            // Non-speculative (real next-track / explicit, epoch=null) MUST NOT yield even on exact match
            assertNotNull(engine.unblock("8001", "原曲", "歌手A", listOf("migu"), 89_500L, skipProbe = false, speculativePrefetchHandoffEpoch = null))
            assertEquals(0L, engine.getPrefetchForegroundYieldCount())

            // Manual foreground (allowPrefetchHandoff=false) even if caller mis-passes epoch MUST NOT yield
            assertNotNull(engine.unblock("8001", "原曲", "歌手A", listOf("migu"), 89_500L, skipProbe = true, allowPrefetchHandoff = true))
            assertNotNull(engine.unblock("8001", "原曲", "歌手A", listOf("migu"), 89_500L, skipProbe = false, forceRefresh = true, speculativePrefetchHandoffEpoch = staleEpoch))

            // forceRefresh bumped epoch -> staleEpoch no longer matches AND cleared in-flight for 8001
            assertTrue(engine.currentPrefetchHandoffEpoch() > staleEpoch)
            assertEquals(0, engine.activeForegroundInFlightCount())
            release.countDown()
            assertNotNull(fg.get(5, TimeUnit.SECONDS))

            // rejectedUrl does NOT register in-flight; TTL expiry and wall-clock rollback expire active entries
            val rejEntered = CountDownLatch(1)
            val rejRelease = CountDownLatch(1)
            val rejEngine = makeEngine(now::get) { src ->
                if (src == "migu") {
                    rejEntered.countDown()
                    rejRelease.await(5, TimeUnit.SECONDS)
                }
                MusicUnblockEngine.UnblockResult("https://cdn.example.org/rej.mp3", 320_000, 9_000_000L, src)
            }
            val rejFg = pool.submit<MusicUnblockEngine.UnblockResult?> {
                rejEngine.unblock("8010", "拒曲", "歌手", listOf("migu"), 200_000L, skipProbe = true, rejectedUrl = "https://cdn.example.org/bad.mp3", allowPrefetchHandoff = true)
            }
            assertTrue(rejEntered.await(3, TimeUnit.SECONDS))
            assertEquals(0, rejEngine.activeForegroundInFlightCount())
            rejRelease.countDown()
            assertNotNull(rejFg.get(5, TimeUnit.SECONDS))

            // TTL expiry + clock rollback + clearVerifiedCache()
            val ttlEntered = CountDownLatch(1)
            val ttlRelease = CountDownLatch(1)
            val ttlEngine = makeEngine(now::get) { src ->
                if (src == "migu" && ttlEntered.count > 0L) {
                    ttlEntered.countDown()
                    ttlRelease.await(5, TimeUnit.SECONDS)
                }
                MusicUnblockEngine.UnblockResult("https://cdn.example.org/ttl.mp3", 320_000, 9_000_000L, src)
            }
            val ttlFg = pool.submit<MusicUnblockEngine.UnblockResult?> {
                ttlEngine.unblock("8020", "过期曲", "歌手", listOf("migu"), 200_000L, skipProbe = true, allowPrefetchHandoff = true)
            }
            assertTrue(ttlEntered.await(3, TimeUnit.SECONDS))
            // Advance by TTL -> must NOT yield
            now.addAndGet(FOREGROUND_IN_FLIGHT_TTL_MS)
            assertNotNull(ttlEngine.unblock("8020", "过期曲", "歌手", listOf("migu"), 200_000L, skipProbe = false, speculativePrefetchHandoffEpoch = ttlEngine.currentPrefetchHandoffEpoch()))
            assertEquals(0L, ttlEngine.getPrefetchForegroundYieldCount())
            ttlRelease.countDown()
            assertNotNull(ttlFg.get(5, TimeUnit.SECONDS))
            assertEquals(0, ttlEngine.activeForegroundInFlightCount())

            // Clock rollback -> must NOT yield
            val rbEntered = CountDownLatch(1)
            val rbRelease = CountDownLatch(1)
            val rbEngine = makeEngine(now::get) { src ->
                if (src == "migu" && rbEntered.count > 0L) {
                    rbEntered.countDown()
                    rbRelease.await(5, TimeUnit.SECONDS)
                }
                MusicUnblockEngine.UnblockResult("https://cdn.example.org/rb.mp3", 320_000, 9_000_000L, src)
            }
            val rbFg = pool.submit<MusicUnblockEngine.UnblockResult?> {
                rbEngine.unblock("8030", "回拨曲", "歌手", listOf("migu"), 200_000L, skipProbe = true, allowPrefetchHandoff = true)
            }
            assertTrue(rbEntered.await(3, TimeUnit.SECONDS))
            now.addAndGet(-1_000L)
            assertNotNull(rbEngine.unblock("8030", "回拨曲", "歌手", listOf("migu"), 200_000L, skipProbe = false, speculativePrefetchHandoffEpoch = rbEngine.currentPrefetchHandoffEpoch()))
            assertEquals(0L, rbEngine.getPrefetchForegroundYieldCount())
            rbRelease.countDown()
            assertNotNull(rbFg.get(5, TimeUnit.SECONDS))
            assertEquals(0, rbEngine.activeForegroundInFlightCount())

            // clearVerifiedCache() clears active in-flight and bumps epoch
            val clEntered = CountDownLatch(1)
            val clRelease = CountDownLatch(1)
            val clEngine = makeEngine(now::get) { src ->
                if (src == "migu" && clEntered.count > 0L) {
                    clEntered.countDown()
                    clRelease.await(5, TimeUnit.SECONDS)
                }
                MusicUnblockEngine.UnblockResult("https://cdn.example.org/cl.mp3", 320_000, 9_000_000L, src)
            }
            val oldClEpoch = clEngine.currentPrefetchHandoffEpoch()
            val clFg = pool.submit<MusicUnblockEngine.UnblockResult?> {
                clEngine.unblock("8040", "清缓存曲", "歌手", listOf("migu"), 200_000L, skipProbe = true, allowPrefetchHandoff = true)
            }
            assertTrue(clEntered.await(3, TimeUnit.SECONDS))
            clEngine.clearVerifiedCache()
            assertEquals(0, clEngine.activeForegroundInFlightCount())
            assertTrue(clEngine.currentPrefetchHandoffEpoch() > oldClEpoch)
            assertNotNull(clEngine.unblock("8040", "清缓存曲", "歌手", listOf("migu"), 200_000L, skipProbe = false, speculativePrefetchHandoffEpoch = oldClEpoch))
            assertEquals(0L, clEngine.getPrefetchForegroundYieldCount())
            clRelease.countDown()
            assertNotNull(clFg.get(5, TimeUnit.SECONDS))

            // Bounded capacity test: spawning > FOREGROUND_IN_FLIGHT_MAX_ENTRIES concurrent foregrounds stays <= max
            val capCount = FOREGROUND_IN_FLIGHT_MAX_ENTRIES + 4
            val capEntered = CountDownLatch(capCount)
            val capRelease = CountDownLatch(1)
            val capEngine = makeEngine(now::get) {
                capEntered.countDown()
                capRelease.await(5, TimeUnit.SECONDS)
                MusicUnblockEngine.UnblockResult("https://cdn.example.org/cap.mp3", 320_000, 9_000_000L, "migu")
            }
            val capPool = Executors.newFixedThreadPool(capCount)
            try {
                val futs = (1..capCount).map { i ->
                    capPool.submit<MusicUnblockEngine.UnblockResult?> {
                        capEngine.unblock((9000 + i).toString(), "容量曲$i", "歌手", listOf("migu"), 200_000L, skipProbe = true, allowPrefetchHandoff = true)
                    }
                }
                assertTrue(capEntered.await(5, TimeUnit.SECONDS))
                assertTrue(
                    "Active in-flight map must stay bounded <= $FOREGROUND_IN_FLIGHT_MAX_ENTRIES",
                    capEngine.activeForegroundInFlightCount() <= FOREGROUND_IN_FLIGHT_MAX_ENTRIES
                )
                capRelease.countDown()
                futs.forEach { assertNotNull(it.get(5, TimeUnit.SECONDS)) }
                assertEquals(0, capEngine.activeForegroundInFlightCount())
            } finally {
                capRelease.countDown()
                capPool.shutdownNow()
            }
        } finally {
            release.countDown()
            pool.shutdownNow()
        }
    }
}
