import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

// 1. 导入原基准脚本不得触发任何网络请求（CLI 入口隔离验证）
let benchmarkMod;
let networkCallsDuringImport = 0;
{
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    networkCallsDuringImport++;
    throw new Error(`Unexpected network call during module import: ${String(args[0])}`);
  };
  try {
    benchmarkMod = await import(
      pathToFileURL(path.join(repoRoot, 'scripts/offline-coverage-benchmark.mjs')).href
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const coordinatorMod = await import(
  pathToFileURL(path.join(repoRoot, 'upstream/src/renderer/services/playbackSourceCoordinator.ts')).href
);
const { PlaybackSourceCoordinator } = coordinatorMod;

const {
  BENCHMARK_METHODOLOGY_NOTES,
  CACHE_REPEAT_WINDOW_LIMIT,
  bufferInitialAudioChunk,
  buildComparisonMarkdownLines,
  classifyFirstChunkError,
  createSongRaceTracer,
  fetchGdJsonWithRetry,
  isAbortLikeError,
  isTimeoutLikeError,
  measureAfterClickToSound,
  runBoundedProviderResolve,
  sleepWithSignal,
  summarizeBenchmarkComparison,
  summarizePairedComparison
} = benchmarkMod;

function makeReadableBody(chunks) {
  let idx = 0;
  let cancelled = false;
  return {
    get cancelled() {
      return cancelled;
    },
    async cancel() {
      cancelled = true;
    },
    getReader() {
      return {
        async read() {
          if (idx >= chunks.length) {
            return { done: true, value: undefined };
          }
          const value = chunks[idx++];
          return { done: false, value };
        },
        async cancel() {
          cancelled = true;
        }
      };
    }
  };
}

test('importing scripts/offline-coverage-benchmark.mjs performs zero network calls', () => {
  assert.equal(networkCallsDuringImport, 0);
  assert.equal(typeof measureAfterClickToSound, 'function');
  assert.equal(typeof summarizeBenchmarkComparison, 'function');
  assert.equal(typeof bufferInitialAudioChunk, 'function');
});

test('summarizeBenchmarkComparison computes exact first-chunk, 3s/5s all-sample, paired, and cache metrics while preserving legacy fields', () => {
  const beforeLatencies = [
    { song: 'Song A - Artist 1', playable: true, ms: 1200, source: 'official' },
    { song: 'Song B - Artist 2', playable: true, ms: 4200, source: 'pyncmd' },
    { song: 'Song C - Artist 3', playable: true, ms: 6200, source: 'gdmusic-joox' },
    { song: 'Song D - Artist 4', playable: false, ms: 8000, source: 'none' },
    { song: 'Song E - Artist 5', playable: false, ms: 8000, source: 'none' }
  ];
  const afterLatencies = [
    { song: 'Song A - Artist 1', playable: true, ms: 900, source: 'official' },
    { song: 'Song B - Artist 2', playable: true, ms: 2800, source: 'pyncmd' },
    { song: 'Song C - Artist 3', playable: false, ms: 8000, source: 'timeout' },
    { song: 'Song D - Artist 4', playable: true, ms: 4600, source: 'migu' },
    { song: 'Song E - Artist 5', playable: false, ms: 8000, source: 'no-source' }
  ];
  const repeatCacheResults = [
    { playable: true, fromCache: true, ms: 120 },
    { playable: true, fromCache: true, ms: 260 },
    { playable: true, fromCache: false, ms: 1500 },
    { playable: false, fromCache: true, ms: 8000 },
    { playable: false, fromCache: false, ms: 8000 }
  ];

  const summary = summarizeBenchmarkComparison({
    beforeLatencies,
    afterLatencies,
    repeatCacheResults
  });

  assert.equal(summary.songCount, 5);

  // Legacy fields preserved
  assert.equal(summary.beforeSummary.playableP50Ms, 4200);
  assert.equal(summary.beforeSummary.unplayableCount, 2);
  assert.equal(summary.beforeSummary.unplayableRate, 0.4);
  assert.equal(summary.afterSummary.playableP50Ms, 2800);
  assert.equal(summary.afterSummary.unplayableCount, 2);
  assert.equal(summary.afterSummary.unplayableRate, 0.4);
  assert.equal(summary.afterSummary.cacheHitP50Ms, 190);

  // Explicit first-chunk & all-sample 3s/5s metrics
  assert.equal(summary.beforeSummary.firstChunkSuccessCount, 3);
  assert.equal(summary.beforeSummary.firstChunkSuccessRate, 0.6);
  assert.equal(summary.beforeSummary.within3sCount, 1);
  assert.equal(summary.beforeSummary.within3sRate, 0.2);
  assert.equal(summary.beforeSummary.within5sCount, 2);
  assert.equal(summary.beforeSummary.within5sRate, 0.4);

  assert.equal(summary.afterSummary.firstChunkSuccessCount, 3);
  assert.equal(summary.afterSummary.within3sCount, 2);
  assert.equal(summary.afterSummary.within3sRate, 0.4);
  assert.equal(summary.afterSummary.within5sCount, 3);
  assert.equal(summary.afterSummary.within5sRate, 0.6);

  // Paired comparison
  assert.equal(summary.pairedSummary.totalPaired, 5);
  assert.equal(summary.pairedSummary.bothSuccessCount, 2);
  assert.equal(summary.pairedSummary.bothSuccessBeforeMeanMs, 2700);
  assert.equal(summary.pairedSummary.bothSuccessAfterMeanMs, 1850);
  assert.equal(summary.pairedSummary.bothSuccessDeltaMeanMs, -850);
  assert.equal(summary.pairedSummary.beforeOnlySuccessCount, 1);
  assert.equal(summary.pairedSummary.afterOnlySuccessCount, 1);
  assert.equal(summary.pairedSummary.bothFailedCount, 1);

  // Cache denominator & hit-success count (only playable && fromCache counts)
  assert.equal(summary.cacheSummary.windowMaxSongs, CACHE_REPEAT_WINDOW_LIMIT);
  assert.equal(summary.cacheSummary.attemptedCount, 5);
  assert.equal(summary.cacheSummary.hitSuccessCount, 2);
  assert.equal(summary.cacheSummary.hitSuccessRate, 0.4);
  assert.equal(summary.afterSummary.cacheAttemptedCount, 5);
  assert.equal(summary.afterSummary.cacheHitSuccessCount, 2);

  // Markdown report reflects corrected methodology (no real-device playback claim, 2-byte Range, source-set difference)
  const md = buildComparisonMarkdownLines(summary).join('\n');
  assert.match(md, /首块数据模拟/);
  assert.match(md, /不等同于真机解码出声/);
  assert.match(md, /bytes=0-1（2 字节/);
  assert.match(md, /前后候选来源集合不同/);
  assert.match(md, /3s 内首块成功/);
  assert.match(md, /5s 内首块成功/);
  assert.match(md, /仅旧成功/);
  assert.match(md, /仅新成功/);
  assert.match(md, /共同失败/);
  assert.match(md, /均成功/);
  assert.match(md, /命中首块成功 2\/5/);
  assert.equal(typeof BENCHMARK_METHODOLOGY_NOTES.firstChunkSimulation, 'string');
});

test('summarizePairedComparison rejects mismatched order, different songs, mismatched length, missing key, or duplicate keys', () => {
  // Swapped order must throw
  assert.throws(
    () =>
      summarizePairedComparison(
        [
          { song: 'Song A - X', playable: true, ms: 1000 },
          { song: 'Song B - Y', playable: true, ms: 2000 }
        ],
        [
          { song: 'Song B - Y', playable: true, ms: 2000 },
          { song: 'Song A - X', playable: true, ms: 1000 }
        ]
      ),
    (err) => err?.code === 'ERR_BENCHMARK_PAIRING_MISMATCH'
  );

  // Different song set must throw
  assert.throws(
    () =>
      summarizePairedComparison(
        [{ song: 'Song A - X', playable: true, ms: 1000 }],
        [{ song: 'Song Z - W', playable: true, ms: 1000 }]
      ),
    (err) => err?.code === 'ERR_BENCHMARK_PAIRING_MISMATCH'
  );

  // Length mismatch must throw
  assert.throws(
    () =>
      summarizePairedComparison(
        [
          { song: 'Song A - X', playable: true, ms: 1000 },
          { song: 'Song B - Y', playable: true, ms: 2000 }
        ],
        [{ song: 'Song A - X', playable: true, ms: 1000 }]
      ),
    (err) => err?.code === 'ERR_BENCHMARK_PAIRING_MISMATCH'
  );

  // Missing song key must throw
  assert.throws(
    () =>
      summarizePairedComparison(
        [{ song: '', playable: true, ms: 1000 }],
        [{ song: '', playable: true, ms: 1000 }]
      ),
    (err) => err?.code === 'ERR_BENCHMARK_PAIRING_MISMATCH'
  );

  // Duplicate song key must throw
  assert.throws(
    () =>
      summarizePairedComparison(
        [
          { song: 'Song A - X', playable: true, ms: 1000 },
          { song: 'Song A - X', playable: false, ms: 8000 }
        ],
        [
          { song: 'Song A - X', playable: true, ms: 900 },
          { song: 'Song A - X', playable: true, ms: 1100 }
        ]
      ),
    (err) => err?.code === 'ERR_BENCHMARK_PAIRING_MISMATCH'
  );
});

test('bufferInitialAudioChunk rejects missing body, missing getReader, empty streams, non-audio, HTTP errors, timeout, and abort', async () => {
  // 1. Missing body
  await assert.rejects(
    () =>
      bufferInitialAudioChunk('https://example.invalid/a.mp3', undefined, 500, {
        fetchImpl: async () => ({
          status: 206,
          headers: new Headers({ 'content-type': 'audio/mpeg' }),
          body: null
        })
      }),
    (err) => err?.code === 'ERR_NO_READER' && classifyFirstChunkError(err) === 'no_reader'
  );

  // 2. Body without getReader
  await assert.rejects(
    () =>
      bufferInitialAudioChunk('https://example.invalid/b.mp3', undefined, 500, {
        fetchImpl: async () => ({
          status: 200,
          headers: new Headers({ 'content-type': 'audio/mpeg' }),
          body: { cancel: async () => {} }
        })
      }),
    (err) => err?.code === 'ERR_NO_READER' && classifyFirstChunkError(err) === 'no_reader'
  );

  // 3. Empty stream (immediate done: true)
  await assert.rejects(
    () =>
      bufferInitialAudioChunk('https://example.invalid/empty1.mp3', undefined, 500, {
        fetchImpl: async () => ({
          status: 206,
          headers: new Headers({ 'content-type': 'audio/mpeg' }),
          body: makeReadableBody([])
        })
      }),
    (err) => err?.code === 'ERR_EMPTY_STREAM' && classifyFirstChunkError(err) === 'empty'
  );

  // 4. Empty stream (only zero-byte chunks then done)
  await assert.rejects(
    () =>
      bufferInitialAudioChunk('https://example.invalid/empty2.mp3', undefined, 500, {
        fetchImpl: async () => ({
          status: 206,
          headers: new Headers({ 'content-type': 'audio/mpeg' }),
          body: makeReadableBody([new Uint8Array(0), new Uint8Array(0)])
        })
      }),
    (err) => err?.code === 'ERR_EMPTY_STREAM' && classifyFirstChunkError(err) === 'empty'
  );

  // 5. Non-audio content-type
  await assert.rejects(
    () =>
      bufferInitialAudioChunk('https://example.invalid/html.mp3', undefined, 500, {
        fetchImpl: async () => ({
          status: 200,
          headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
          body: makeReadableBody([new Uint8Array([1, 2, 3])])
        })
      }),
    (err) => err?.code === 'ERR_NON_AUDIO' && classifyFirstChunkError(err) === 'non_audio'
  );

  // 6. HTTP 403 error
  await assert.rejects(
    () =>
      bufferInitialAudioChunk('https://example.invalid/403.mp3', undefined, 500, {
        fetchImpl: async () => ({
          status: 403,
          headers: new Headers({ 'content-type': 'audio/mpeg' }),
          body: makeReadableBody([new Uint8Array([1, 2, 3])])
        })
      }),
    (err) => err?.code === 'ERR_HTTP_STATUS' && classifyFirstChunkError(err) === 'http_error'
  );

  // 7. Valid non-empty chunk succeeds and cancels body/reader cleanly
  const validBody = makeReadableBody([new Uint8Array(0), new Uint8Array([0xff, 0xfb, 0x90, 0x00])]);
  await bufferInitialAudioChunk('https://example.invalid/ok.mp3', undefined, 500, {
    fetchImpl: async () => ({
      status: 206,
      headers: new Headers({ 'content-type': 'audio/mpeg' }),
      body: validBody
    })
  });
  assert.equal(validBody.cancelled, true);

  // 8. Uncooperative hanging stream times out promptly with TimeoutError
  const t0 = performance.now();
  await assert.rejects(
    () =>
      bufferInitialAudioChunk('https://example.invalid/hang.mp3', undefined, 60, {
        fetchImpl: async () => ({
          status: 206,
          headers: new Headers({ 'content-type': 'audio/mpeg' }),
          body: {
            cancel: async () => {},
            getReader: () => ({
              read: () => new Promise(() => {}),
              cancel: async () => {}
            })
          }
        })
      }),
    (err) => isTimeoutLikeError(err) && classifyFirstChunkError(err) === 'timeout'
  );
  assert.ok(performance.now() - t0 < 500, 'timeout should trigger promptly');

  // 9. Parent AbortController cancels promptly with AbortError
  const parentCtrl = new AbortController();
  setTimeout(() => parentCtrl.abort(), 30);
  await assert.rejects(
    () =>
      bufferInitialAudioChunk('https://example.invalid/cancel.mp3', parentCtrl.signal, 2000, {
        fetchImpl: () => new Promise(() => {})
      }),
    (err) => isAbortLikeError(err) && classifyFirstChunkError(err, true) === 'cancelled'
  );
});

test('sleepWithSignal and fetchGdJsonWithRetry respond immediately to cancellation during backoff without extra requests', async () => {
  const ctrl = new AbortController();
  const start = performance.now();
  setTimeout(() => ctrl.abort(), 25);
  await assert.rejects(
    () => sleepWithSignal(5000, ctrl.signal),
    (err) => isAbortLikeError(err)
  );
  assert.ok(performance.now() - start < 400, 'sleepWithSignal should abort immediately');

  // fetchGdJsonWithRetry receives HTTP 503 then gets cancelled during backoff -> must stop at 1 fetch call
  let calls = 0;
  const retryCtrl = new AbortController();
  const retryStart = performance.now();
  await assert.rejects(
    () =>
      fetchGdJsonWithRetry('https://example.invalid/api', 500, retryCtrl.signal, {
        fetchImpl: async () => {
          calls++;
          setTimeout(() => retryCtrl.abort(), 20);
          return {
            ok: false,
            status: 503,
            body: { cancel: async () => {} },
            text: async () => ''
          };
        }
      }),
    (err) => isAbortLikeError(err)
  );
  assert.equal(calls, 1, 'cancelled backoff must not issue retry requests');
  assert.ok(performance.now() - retryStart < 400, 'backoff cancellation must not wait full delay');
});

test('runBoundedProviderResolve enforces slot timeout, preserves TimeoutError vs AbortError, and ignores uncooperative late data/rejections', async () => {
  const events = [];
  let lateTimer = null;

  // Uncooperative provider ignores signal and resolves late with a URL
  await assert.rejects(
    () =>
      runBoundedProviderResolve({
        source: 'gdmusic',
        timeoutMs: 50,
        parentSignal: undefined,
        onComplete: (ev) => events.push(ev),
        run: () =>
          new Promise((resolve) => {
            lateTimer = setTimeout(() => {
              resolve({ url: 'https://secret.example.invalid/late.mp3?token=abc', source: 'gdmusic' });
            }, 140);
          })
      }),
    (err) => err?.name === 'TimeoutError' && err?.code === 'ETIMEDOUT' && isTimeoutLikeError(err)
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].resolveOutcome, 'timeout');
  assert.equal(events[0].timeoutMs, 50);

  // Wait past the late resolution to verify zero late callback / zero unhandled error
  await new Promise((r) => setTimeout(r, 170));
  if (lateTimer) clearTimeout(lateTimer);
  assert.equal(events.length, 1, 'late resolution must not emit duplicate trace events');

  // Uncooperative provider rejects late after parent abort -> must emit cancelled and never trigger unhandledRejection
  const abortCtrl = new AbortController();
  const abortEvents = [];
  setTimeout(() => abortCtrl.abort(), 25);
  await assert.rejects(
    () =>
      runBoundedProviderResolve({
        source: 'migu',
        timeoutMs: 2000,
        parentSignal: abortCtrl.signal,
        onComplete: (ev) => abortEvents.push(ev),
        run: () =>
          new Promise((_, reject) => {
            setTimeout(() => reject(new Error('LATE_FAILURE_WITH_SENSITIVE_DATA')), 80);
          })
      }),
    (err) => err?.name === 'AbortError' && err?.code === 'ABORT_ERR' && isAbortLikeError(err)
  );
  await new Promise((r) => setTimeout(r, 110));
  assert.equal(abortEvents.length, 1);
  assert.equal(abortEvents[0].resolveOutcome, 'cancelled');
});

test('measureAfterClickToSound enforces full-slot timeoutMs, ignores uncooperative late data, frees slot for next provider, and sanitizes trace', async () => {
  const song = {
    title: 'Sensitive Song Title',
    artist: 'Sensitive Artist',
    neteaseId: '9876543210',
    durationMs: 210_000
  };

  // Part A: Controlled coordinator exercising exact full-slot timeoutMs (no parent abort on slot 1):
  // pyncmd hangs uncooperatively past timeoutMs=60 -> runBoundedProviderResolve throws TimeoutError/ETIMEDOUT,
  // freeing the slot so gdmusic runs and wins, while kuwo remains not_started and late data is ignored.
  let lateTimer = null;
  const fullSlotCoordinator = {
    async playWithVerificationAndFallback(opts) {
      const masterCtrl = new AbortController();
      let pyncmdErr = null;
      const pyncmdProvider = opts.fallbackProviders.find((p) => p.key === 'pyncmd');
      const gdmusicProvider = opts.fallbackProviders.find((p) => p.key === 'gdmusic');

      try {
        await pyncmdProvider.resolve({
          signal: masterCtrl.signal,
          skipProbe: true,
          timeoutMs: 60
        });
      } catch (err) {
        pyncmdErr = err;
      }

      assert.ok(pyncmdErr, 'uncooperative full-slot provider must time out');
      assert.equal(pyncmdErr.name, 'TimeoutError');
      assert.equal(pyncmdErr.code, 'ETIMEDOUT');

      const winner = await gdmusicProvider.resolve({
        signal: masterCtrl.signal,
        skipProbe: true,
        timeoutMs: 500
      });
      await opts.startPlayer(winner, 0, masterCtrl.signal, false);
      return { outcome: 'playing', winner, fromCache: false };
    }
  };

  const observedTimeouts = new Map();
  let kuwoInvoked = false;
  const fullSlotRes = await measureAfterClickToSound(song, fullSlotCoordinator, {
    budgetMs: 8000,
    evalOfficial: async () => ({ searched: true, gotUrl: false, url: '' }),
    fallbackSpecs: [
      {
        key: 'pyncmd',
        evalFn: async (_s, opts) => {
          observedTimeouts.set('pyncmd', opts.timeoutMs);
          return await new Promise((resolve) => {
            lateTimer = setTimeout(() => {
              resolve({
                searched: true,
                gotUrl: true,
                url: 'https://private-cdn.invalid/pyncmd-late/9876543210.mp3?cookie=secret_cookie_value'
              });
            }, 180);
          });
        }
      },
      {
        key: 'gdmusic',
        evalFn: async (_s, opts) => {
          observedTimeouts.set('gdmusic', opts.timeoutMs);
          return {
            searched: true,
            gotUrl: true,
            url: 'https://private-cdn.invalid/gdmusic-win/track-9876543210.mp3?token=topsecret123',
            br: 320_000
          };
        }
      },
      {
        key: 'kuwo',
        evalFn: async () => {
          kuwoInvoked = true;
          return { searched: true, gotUrl: false, url: '' };
        }
      }
    ],
    probeUrl: async () => true,
    bufferChunk: async () => {}
  });

  // Wait past late resolution to verify zero unhandled errors or trace corruption
  await new Promise((r) => setTimeout(r, 200));
  if (lateTimer) clearTimeout(lateTimer);

  assert.equal(observedTimeouts.get('pyncmd'), 60);
  assert.equal(observedTimeouts.get('gdmusic'), 500);
  assert.equal(fullSlotRes.playable, true);
  assert.equal(fullSlotRes.source, 'gdmusic');
  assert.equal(kuwoInvoked, false);

  const fullSlotBySource = new Map(fullSlotRes.trace.attempts.map((a) => [a.source, a]));
  assert.equal(fullSlotBySource.get('pyncmd')?.resolveOutcome, 'timeout');
  assert.equal(fullSlotBySource.get('pyncmd')?.started, true);
  assert.equal(fullSlotBySource.get('pyncmd')?.timeoutMs, 60);
  assert.equal(fullSlotBySource.get('pyncmd')?.firstChunk, 'not_attempted');
  assert.equal(fullSlotBySource.get('gdmusic')?.resolveOutcome, 'hit');
  assert.equal(fullSlotBySource.get('gdmusic')?.firstChunk, 'ok');
  assert.equal(fullSlotBySource.get('kuwo')?.resolveOutcome, 'not_started');
  assert.equal(fullSlotBySource.get('kuwo')?.started, false);
  assert.equal(fullSlotBySource.get('kuwo')?.startRelMs, null);

  // Strict privacy / sanitization check on serialized trace
  const serializedTrace = JSON.stringify(fullSlotRes.trace);
  assert.doesNotMatch(serializedTrace, /https?:\/\//i);
  assert.doesNotMatch(serializedTrace, /9876543210/);
  assert.doesNotMatch(serializedTrace, /topsecret123|secret_cookie_value/i);
  assert.doesNotMatch(serializedTrace, /Sensitive Song Title|Sensitive Artist/i);

  // Part B: Real PlaybackSourceCoordinator integration (timeoutMs forwarding, empty/hit/cancelled/not_started, cache repeat)
  const realCoordinator = new PlaybackSourceCoordinator();
  const realObservedTimeouts = new Map();
  let realKuwoInvoked = false;
  const realRes = await measureAfterClickToSound(song, realCoordinator, {
    budgetMs: 8000,
    evalOfficial: async (_s, opts) => {
      realObservedTimeouts.set('official', opts.timeoutMs);
      return { searched: true, gotUrl: false, url: '' };
    },
    fallbackSpecs: [
      {
        key: 'pyncmd',
        evalFn: async (_s, opts) => {
          realObservedTimeouts.set('pyncmd', opts.timeoutMs);
          return {
            searched: true,
            gotUrl: true,
            url: 'https://private-cdn.invalid/pyncmd-fast/9876543210.mp3?sig=hidden',
            br: 320_000
          };
        }
      },
      {
        key: 'migu',
        evalFn: async (_s, opts) => {
          realObservedTimeouts.set('migu', opts.timeoutMs);
          await new Promise((resolve) => {
            const t = setTimeout(resolve, 2000);
            t.unref?.();
            opts.signal?.addEventListener('abort', () => {
              clearTimeout(t);
              resolve();
            });
          });
          return { searched: true, gotUrl: false, url: '' };
        }
      },
      {
        key: 'kuwo',
        evalFn: async () => {
          realKuwoInvoked = true;
          return { searched: true, gotUrl: false, url: '' };
        }
      }
    ],
    probeUrl: async () => true,
    bufferChunk: async () => {}
  });

  assert.ok(realObservedTimeouts.get('pyncmd') > 0 && realObservedTimeouts.get('pyncmd') < 8000);
  assert.ok(realObservedTimeouts.get('migu') > 0 && realObservedTimeouts.get('migu') < 8000);
  assert.equal(realRes.playable, true);
  assert.equal(realRes.source, 'pyncmd');
  assert.equal(realKuwoInvoked, false);

  const realBySource = new Map(realRes.trace.attempts.map((a) => [a.source, a]));
  assert.equal(realBySource.get('official')?.resolveOutcome, 'empty');
  assert.equal(realBySource.get('pyncmd')?.resolveOutcome, 'hit');
  assert.equal(realBySource.get('pyncmd')?.firstChunk, 'ok');
  assert.equal(realBySource.get('migu')?.resolveOutcome, 'cancelled');
  assert.equal(realBySource.get('kuwo')?.resolveOutcome, 'not_started');
  assert.doesNotMatch(JSON.stringify(realRes.trace), /https?:\/\/|9876543210|hidden/);

  // Part C: Repeat click hits real PlaybackSourceCoordinator short-TTL cache and records cache trace cleanly
  const cachedResult = await measureAfterClickToSound(song, realCoordinator, {
    budgetMs: 2000,
    evalOfficial: async () => {
      throw new Error('should not call official on cache hit');
    },
    fallbackSpecs: [
      {
        key: 'migu',
        evalFn: async () => {
          throw new Error('should not call fallback on cache hit');
        }
      }
    ],
    probeUrl: async () => true,
    bufferChunk: async () => {}
  });
  assert.equal(cachedResult.playable, true);
  assert.equal(cachedResult.fromCache, true);
  assert.equal(cachedResult.trace.fromCache, true);
  assert.ok(
    cachedResult.trace.attempts.some((a) => a.source === 'cache' && a.firstChunk === 'ok'),
    'cache hit must be recorded in trace'
  );
  assert.ok(
    cachedResult.trace.attempts.some((a) => a.source === 'migu' && a.resolveOutcome === 'not_started'),
    'unstarted providers on cache hit must be marked not_started'
  );
});

test('measureAfterClickToSound rejects empty first-chunk stream and honours external cancellation', async () => {
  const coordinator = new PlaybackSourceCoordinator();
  const song = { title: 'Test', artist: 'Singer', neteaseId: '111', durationMs: 180_000 };

  // 1. Empty first-chunk stream must NOT be marked playable
  const emptyRes = await measureAfterClickToSound(song, coordinator, {
    budgetMs: 1500,
    evalOfficial: async () => ({
      searched: true,
      gotUrl: true,
      url: 'https://example.invalid/empty.mp3'
    }),
    fallbackSpecs: [],
    probeUrl: async () => true,
    bufferChunk: async (url, signal) =>
      bufferInitialAudioChunk(url, signal, 500, {
        fetchImpl: async () => ({
          status: 206,
          headers: new Headers({ 'content-type': 'audio/mpeg' }),
          body: makeReadableBody([])
        })
      })
  });
  assert.equal(emptyRes.playable, false);
  const officialAttempt = emptyRes.trace.attempts.find((a) => a.source === 'official');
  assert.equal(officialAttempt?.resolveOutcome, 'hit');
  assert.equal(officialAttempt?.firstChunk, 'empty');

  // 2. External abort cancels cleanly
  const extCtrl = new AbortController();
  setTimeout(() => extCtrl.abort(), 40);
  const cancelRes = await measureAfterClickToSound(
    { ...song, neteaseId: '222' },
    coordinator,
    {
      budgetMs: 4000,
      externalSignal: extCtrl.signal,
      evalOfficial: async () => ({ searched: true, gotUrl: false, url: '' }),
      fallbackSpecs: [
        {
          key: 'kugou',
          evalFn: async (_s, opts) => {
            await new Promise((resolve) => {
              const t = setTimeout(resolve, 2000);
              t.unref?.();
              opts.signal?.addEventListener('abort', () => {
                clearTimeout(t);
                resolve();
              });
            });
            return { searched: true, gotUrl: false, url: '' };
          }
        }
      ],
      probeUrl: async () => true,
      bufferChunk: async () => {}
    }
  );
  assert.equal(cancelRes.playable, false);
  assert.equal(cancelRes.source, 'cancelled');
  assert.equal(cancelRes.trace.outcome, 'cancelled');
  const kugouAttempt = cancelRes.trace.attempts.find((a) => a.source === 'kugou');
  assert.equal(kugouAttempt?.resolveOutcome, 'cancelled');
});

test('createSongRaceTracer enforces maxAttempts bound and sanitizes unknown sources/outcomes', () => {
  const tracer = createSongRaceTracer({
    configuredSources: ['official', 'https://evil.url/id=123'],
    t0: 0,
    maxAttempts: 3
  });
  tracer.recordResolveAttempt({
    source: 'https://evil.url/id=123',
    startRelMs: 0,
    endRelMs: 10,
    timeoutMs: 100,
    resolveOutcome: 'raw_error_secret_text'
  });
  tracer.recordResolveAttempt({
    source: 'migu',
    startRelMs: 10,
    endRelMs: 20,
    timeoutMs: 100,
    resolveOutcome: 'hit'
  });
  tracer.recordResolveAttempt({
    source: 'kugou',
    startRelMs: 20,
    endRelMs: 30,
    timeoutMs: 100,
    resolveOutcome: 'empty'
  });
  // Exceeds cap -> truncated
  tracer.recordResolveAttempt({
    source: 'kuwo',
    startRelMs: 30,
    endRelMs: 40,
    timeoutMs: 100,
    resolveOutcome: 'timeout'
  });
  const finalized = tracer.finalize({ outcome: 'playing' });
  assert.equal(finalized.truncated, true);
  assert.equal(finalized.attempts.length, 3);
  assert.equal(finalized.attempts[0].source, 'unknown');
  assert.equal(finalized.attempts[0].resolveOutcome, 'error');
  assert.doesNotMatch(JSON.stringify(finalized), /evil\.url|secret_text/);
});
