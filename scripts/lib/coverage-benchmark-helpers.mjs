/**
 * 离线曲库基准统计、受控时限解析与脱敏追踪纯工具（仅本地离线测试/诊断使用）
 */

export const CACHE_REPEAT_WINDOW_LIMIT = 15;
export const MAX_TRACE_ATTEMPTS = 16;

export const ALLOWED_TRACE_SOURCES = new Set([
  'official',
  'pyncmd',
  'gdmusic',
  'migu',
  'kugou',
  'kuwo',
  'cache',
  'unknown'
]);

export const ALLOWED_RESOLVE_OUTCOMES = new Set([
  'not_started',
  'hit',
  'empty',
  'timeout',
  'cancelled',
  'error'
]);

export const ALLOWED_FIRST_CHUNK_OUTCOMES = new Set([
  'not_attempted',
  'ok',
  'timeout',
  'cancelled',
  'empty',
  'no_reader',
  'non_audio',
  'http_error',
  'error'
]);

export const BENCHMARK_METHODOLOGY_NOTES = Object.freeze({
  firstChunkSimulation:
    '本基准通过 bufferInitialAudioChunk（GET Range: bytes=0-32767）读取首个非空音频数据块作为成功判据，属于首块数据模拟，不等同于真机解码出声。',
  rangeProbeBytes:
    '可达性探针使用 GET Range: bytes=0-1（2 字节范围请求，而非 1 字节）校验状态码、音频 Content-Type 与完整字节大小。',
  sourceSetDifference:
    '改动前（串行基线）仅包含 official + 旧版 pyncmd + gdmusic(joox/netease)；改动后（2 路竞速）包含 official + pyncmd + gdmusic + migu + kugou + kuwo。前后候选来源集合不同，对比结果受来源差异影响，不能归因于单一调度改动。',
  cacheWindowNote:
    '短 TTL 缓存复测仅对样本列表最后最多 15 首曲目执行二次点击，报告同时列出尝试分母与命中且首块成功数。'
});

export function percentile(sortedAsc, p) {
  if (!Array.isArray(sortedAsc) || !sortedAsc.length) return 0;
  const idx = (sortedAsc.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return Math.round(sortedAsc[lo]);
  return Math.round(sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * (idx - lo));
}

export function pct(num, den) {
  if (!den) return '0.0%';
  return `${((num / den) * 100).toFixed(1)}%`;
}

export function createAbortError(message = 'Aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

export function createTimeoutError(message = 'Resolve timeout') {
  const err = new Error(message);
  err.name = 'TimeoutError';
  err.code = 'ETIMEDOUT';
  return err;
}

export function isAbortLikeError(err) {
  if (err == null) return false;
  const name = typeof err.name === 'string' ? err.name : '';
  const code = typeof err.code === 'string' ? err.code : '';
  return (
    Boolean(err.isCancelled) ||
    name === 'AbortError' ||
    name === 'PlaybackCancelledError' ||
    name === 'CanceledError' ||
    code === 'ABORT_ERR' ||
    code === 'ERR_CANCELED'
  );
}

export function isTimeoutLikeError(err) {
  if (err == null || isAbortLikeError(err)) return false;
  const name = typeof err.name === 'string' ? err.name : '';
  const code = typeof err.code === 'string' ? err.code : '';
  if (
    name === 'TimeoutError' ||
    /^(?:ETIMEDOUT|ECONNABORTED|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)$/i.test(
      code
    )
  ) {
    return true;
  }
  const msg = typeof err.message === 'string' ? err.message : String(err);
  return /timeout|timed out|ETIMEDOUT|ECONNABORTED/i.test(msg);
}

/**
 * 可取消的退避等待：父 signal 触发时立即清理定时器并以 AbortError 拒绝，不残留悬空 timer。
 */
export function sleepWithSignal(ms, signal) {
  const delay = Math.max(0, Number(ms) || 0);
  if (signal?.aborted) {
    return Promise.reject(createAbortError('Sleep aborted'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(createAbortError('Sleep aborted'));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, delay);
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export function normalizeTraceSource(source) {
  const key = String(source || '').trim().toLowerCase();
  return ALLOWED_TRACE_SOURCES.has(key) ? key : 'unknown';
}

export function classifyFirstChunkError(err, parentAborted = false) {
  if (parentAborted || isAbortLikeError(err)) return 'cancelled';
  if (isTimeoutLikeError(err)) return 'timeout';
  const code = typeof err?.code === 'string' ? err.code : '';
  if (code === 'ERR_NO_READER') return 'no_reader';
  if (code === 'ERR_EMPTY_STREAM') return 'empty';
  if (code === 'ERR_NON_AUDIO') return 'non_audio';
  if (code === 'ERR_HTTP_STATUS') return 'http_error';
  const msg = typeof err?.message === 'string' ? err.message : '';
  if (/Missing audio stream reader/i.test(msg)) return 'no_reader';
  if (/Empty audio stream/i.test(msg)) return 'empty';
  if (/Non-audio content-type/i.test(msg)) return 'non_audio';
  if (/Audio HTTP \d+/i.test(msg)) return 'http_error';
  return 'error';
}

/**
 * 读取音频流首个非空数据块（首块数据模拟，非真机解码出声）。
 * 严格要求存在 body.getReader() 且至少读到一个非空字节块；正确区分超时与取消，绝不泄漏定时器。
 */
export async function bufferInitialAudioChunk(
  url,
  signal,
  timeoutMs = 4500,
  { fetchImpl = globalThis.fetch, defaultUa = '' } = {}
) {
  if (signal?.aborted) {
    throw createAbortError('Audio chunk aborted before start');
  }
  const effectiveTimeoutMs = Math.max(1, Number(timeoutMs) || 4500);
  const localCtrl = new AbortController();
  let localTimedOut = false;
  let timer = null;
  let rejectOnAbort = null;

  const abortPromise = new Promise((_, reject) => {
    rejectOnAbort = reject;
  });
  abortPromise.catch(() => {});

  const onParentAbort = () => {
    if (!localCtrl.signal.aborted) {
      localCtrl.abort(createAbortError('Audio chunk cancelled by parent'));
    }
    rejectOnAbort?.(createAbortError('Audio chunk cancelled by parent'));
  };

  if (signal) {
    signal.addEventListener('abort', onParentAbort, { once: true });
  }

  timer = setTimeout(() => {
    localTimedOut = true;
    if (!localCtrl.signal.aborted) {
      localCtrl.abort(createTimeoutError('Audio chunk timeout'));
    }
    rejectOnAbort?.(createTimeoutError('Audio chunk timeout'));
  }, effectiveTimeoutMs);

  let resp = null;
  let reader = null;
  try {
    const fetchPromise = Promise.resolve().then(() =>
      fetchImpl(url, {
        method: 'GET',
        headers: {
          ...(defaultUa ? { 'User-Agent': defaultUa } : {}),
          Range: 'bytes=0-32767'
        },
        signal: localCtrl.signal,
        redirect: 'follow'
      })
    );
    // 防止不配合取消的晚到 fetch 拒绝触发 unhandledRejection，并顺手取消晚到响应体
    fetchPromise
      .then((lateResp) => {
        if (localCtrl.signal.aborted && lateResp !== resp) {
          lateResp?.body?.cancel?.().catch(() => {});
        }
      })
      .catch(() => {});

    resp = await Promise.race([fetchPromise, abortPromise]);

    if (signal?.aborted) {
      throw createAbortError('Audio chunk cancelled');
    }
    if (localTimedOut) {
      throw createTimeoutError('Audio chunk timeout');
    }

    if (resp.status !== 200 && resp.status !== 206) {
      const err = new Error(`Audio HTTP ${resp.status}`);
      err.code = 'ERR_HTTP_STATUS';
      err.status = resp.status;
      throw err;
    }

    const ct = (resp.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
    if (ct.startsWith('text/') || ct === 'application/json') {
      const err = new Error(`Non-audio content-type: ${ct}`);
      err.code = 'ERR_NON_AUDIO';
      throw err;
    }

    reader = resp.body?.getReader?.() || null;
    if (!reader || typeof reader.read !== 'function') {
      const err = new Error('Missing audio stream reader');
      err.code = 'ERR_NO_READER';
      throw err;
    }

    // 读取直到拿到首个非空块或流结束（最多 8 个空块保护，防止恶意的 0 字节死循环）
    let gotNonEmptyChunk = false;
    for (let reads = 0; reads < 8; reads++) {
      const readPromise = Promise.resolve().then(() => reader.read());
      readPromise.catch(() => {});
      const chunk = await Promise.race([readPromise, abortPromise]);
      if (signal?.aborted) {
        throw createAbortError('Audio chunk cancelled');
      }
      if (localTimedOut) {
        throw createTimeoutError('Audio chunk timeout');
      }
      if (chunk?.value && chunk.value.byteLength > 0) {
        gotNonEmptyChunk = true;
        break;
      }
      if (chunk?.done) {
        break;
      }
    }

    if (!gotNonEmptyChunk) {
      const err = new Error('Empty audio stream');
      err.code = 'ERR_EMPTY_STREAM';
      throw err;
    }
  } catch (err) {
    if (signal?.aborted) {
      throw createAbortError('Audio chunk cancelled');
    }
    if (localTimedOut) {
      throw createTimeoutError('Audio chunk timeout');
    }
    throw err;
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    signal?.removeEventListener?.('abort', onParentAbort);
    if (reader) {
      await reader.cancel?.().catch(() => {});
    }
    await resp?.body?.cancel?.().catch(() => {});
  }
}

/**
 * 为单次 provider.resolve 施加受控且可取消的槽时限（与父 signal 合并），
 * 正确处理不配合取消的晚到数据/晚到异常，并严格释放 timer 与事件监听。
 */
export async function runBoundedProviderResolve({
  source,
  timeoutMs,
  parentSignal,
  run,
  t0 = 0,
  clockMs = () => performance.now(),
  onComplete
}) {
  const safeSource = normalizeTraceSource(source);
  const startRelMs = Math.max(0, Math.round(clockMs() - t0));
  const boundedTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.max(1, Math.round(timeoutMs))
      : null;

  let emitted = false;
  const emit = (resolveOutcome) => {
    if (emitted) return;
    emitted = true;
    const endRelMs = Math.max(startRelMs, Math.round(clockMs() - t0));
    onComplete?.({
      source: safeSource,
      startRelMs,
      endRelMs,
      timeoutMs: boundedTimeoutMs,
      resolveOutcome
    });
  };

  if (parentSignal?.aborted) {
    emit('cancelled');
    throw createAbortError('Provider resolve cancelled before start');
  }

  const localCtrl = new AbortController();
  let localTimedOut = false;
  let timer = null;
  let rejectOnControl = null;

  const controlPromise = new Promise((_, reject) => {
    rejectOnControl = reject;
  });
  controlPromise.catch(() => {});

  const onParentAbort = () => {
    if (!localCtrl.signal.aborted) {
      localCtrl.abort(createAbortError('Provider resolve cancelled'));
    }
    emit('cancelled');
    rejectOnControl?.(createAbortError('Provider resolve cancelled'));
  };

  if (parentSignal) {
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }

  if (boundedTimeoutMs !== null) {
    timer = setTimeout(() => {
      localTimedOut = true;
      if (!localCtrl.signal.aborted) {
        localCtrl.abort(createTimeoutError(`Provider resolve timed out (${safeSource})`));
      }
      emit('timeout');
      rejectOnControl?.(createTimeoutError(`Provider resolve timed out (${safeSource})`));
    }, boundedTimeoutMs);
  }

  try {
    const rawPromise = Promise.resolve().then(() => run(localCtrl.signal, boundedTimeoutMs));
    // 防止不配合取消的晚到失败触发 unhandledRejection
    rawPromise.catch(() => {});

    const candidate = await Promise.race([rawPromise, controlPromise]);

    if (parentSignal?.aborted) {
      emit('cancelled');
      throw createAbortError('Provider resolve cancelled');
    }
    if (localTimedOut) {
      emit('timeout');
      throw createTimeoutError(`Provider resolve timed out (${safeSource})`);
    }
    if (candidate && typeof candidate === 'object' && candidate.url) {
      emit('hit');
      return candidate;
    }
    emit('empty');
    return null;
  } catch (err) {
    if (parentSignal?.aborted) {
      emit('cancelled');
      throw isAbortLikeError(err) ? err : createAbortError('Provider resolve cancelled');
    }
    if (localTimedOut) {
      emit('timeout');
      throw isTimeoutLikeError(err) ? err : createTimeoutError(`Provider resolve timed out (${safeSource})`);
    }
    if (isAbortLikeError(err)) {
      emit('cancelled');
      throw err;
    }
    if (isTimeoutLikeError(err)) {
      emit('timeout');
      throw err;
    }
    emit('error');
    throw err;
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    parentSignal?.removeEventListener?.('abort', onParentAbort);
  }
}

/**
 * 单曲最小有界脱敏追踪器：
 * - 仅保存来源枚举、相对起止毫秒、分配时限、resolve 结果枚举、首块结果枚举
 * - 绝不包含任何 URL、歌曲/平台 ID、响应正文、Cookie 或原始错误文本
 * - 自动为未启动的配置来源补齐 `not_started`，保证可清晰区分「未启动」与「超时」
 */
export function createSongRaceTracer({
  configuredSources = [],
  t0 = 0,
  clockMs = () => performance.now(),
  maxAttempts = MAX_TRACE_ATTEMPTS
} = {}) {
  const safeConfigured = [];
  for (const s of configuredSources) {
    const norm = normalizeTraceSource(s);
    if (!safeConfigured.includes(norm)) safeConfigured.push(norm);
  }
  const attempts = [];
  const startedSources = new Set();
  let truncated = false;

  const pushEntry = (entry) => {
    if (attempts.length >= maxAttempts) {
      truncated = true;
      return -1;
    }
    attempts.push(entry);
    return attempts.length - 1;
  };

  return {
    recordResolveAttempt({ source, startRelMs, endRelMs, timeoutMs, resolveOutcome }) {
      const safeSource = normalizeTraceSource(source);
      const safeOutcome = ALLOWED_RESOLVE_OUTCOMES.has(resolveOutcome) ? resolveOutcome : 'error';
      startedSources.add(safeSource);
      const safeStart = Math.max(0, Math.round(Number(startRelMs) || 0));
      const safeEnd = Math.max(safeStart, Math.round(Number(endRelMs) || safeStart));
      const safeTimeout =
        typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
          ? Math.round(timeoutMs)
          : null;
      return pushEntry({
        source: safeSource,
        started: true,
        startRelMs: safeStart,
        endRelMs: safeEnd,
        timeoutMs: safeTimeout,
        resolveOutcome: safeOutcome,
        firstChunk: 'not_attempted',
        firstChunkMs: null
      });
    },

    recordFirstChunk({ attemptIndex, source, fromCache = false, firstChunk, firstChunkMs }) {
      const safeFirstChunk = ALLOWED_FIRST_CHUNK_OUTCOMES.has(firstChunk) ? firstChunk : 'error';
      const safeChunkMs =
        typeof firstChunkMs === 'number' && Number.isFinite(firstChunkMs) && firstChunkMs >= 0
          ? Math.round(firstChunkMs)
          : null;
      if (
        typeof attemptIndex === 'number' &&
        attemptIndex >= 0 &&
        attemptIndex < attempts.length
      ) {
        attempts[attemptIndex].firstChunk = safeFirstChunk;
        attempts[attemptIndex].firstChunkMs = safeChunkMs;
        return attemptIndex;
      }
      const nowRel = Math.max(0, Math.round(clockMs() - t0));
      const startRel = safeChunkMs !== null ? Math.max(0, nowRel - safeChunkMs) : nowRel;
      return pushEntry({
        source: fromCache ? 'cache' : normalizeTraceSource(source),
        started: true,
        startRelMs: startRel,
        endRelMs: nowRel,
        timeoutMs: null,
        resolveOutcome: fromCache ? 'hit' : 'hit',
        firstChunk: safeFirstChunk,
        firstChunkMs: safeChunkMs
      });
    },

    finalize({ outcome = 'no-source', fromCache = false } = {}) {
      const allowedOutcomes = new Set(['playing', 'timeout', 'no-source', 'cancelled']);
      const safeOutcome = allowedOutcomes.has(outcome) ? outcome : 'no-source';
      for (const src of safeConfigured) {
        if (!startedSources.has(src)) {
          pushEntry({
            source: src,
            started: false,
            startRelMs: null,
            endRelMs: null,
            timeoutMs: null,
            resolveOutcome: 'not_started',
            firstChunk: 'not_attempted',
            firstChunkMs: null
          });
        }
      }
      return {
        outcome: safeOutcome,
        fromCache: Boolean(fromCache),
        truncated,
        attempts: attempts.map((a) => ({ ...a }))
      };
    }
  };
}

// ==================== Pure Statistical Aggregation & Strict Pairing ====================

export function summarizeLatencySeries(rows) {
  if (!Array.isArray(rows)) {
    const err = new Error('Latency series must be an array');
    err.code = 'ERR_BENCHMARK_INVALID_INPUT';
    throw err;
  }
  const totalCount = rows.length;
  const playableRows = rows.filter((r) => Boolean(r?.playable));
  const firstChunkSuccessCount = playableRows.length;
  const unplayableCount = totalCount - firstChunkSuccessCount;
  const within3sCount = playableRows.filter((r) => Number(r.ms) <= 3000).length;
  const within5sCount = playableRows.filter((r) => Number(r.ms) <= 5000).length;

  const playableSorted = playableRows.map((r) => Number(r.ms) || 0).sort((a, b) => a - b);
  const allSorted = rows.map((r) => Number(r.ms) || 0).sort((a, b) => a - b);

  return {
    totalCount,
    firstChunkSuccessCount,
    firstChunkSuccessRate: totalCount ? firstChunkSuccessCount / totalCount : 0,
    unplayableCount,
    unplayableRate: totalCount ? unplayableCount / totalCount : 0,
    within3sCount,
    within3sRate: totalCount ? within3sCount / totalCount : 0,
    within5sCount,
    within5sRate: totalCount ? within5sCount / totalCount : 0,
    playableP50Ms: percentile(playableSorted, 0.5),
    playableP90Ms: percentile(playableSorted, 0.9),
    allP50Ms: percentile(allSorted, 0.5),
    allP90Ms: percentile(allSorted, 0.9)
  };
}

/**
 * 按曲目严格配对汇总：长度不一致、曲目名缺失、顺序不一致或存在重复曲目键时立即抛错，绝不静默错配。
 */
export function summarizePairedComparison(beforeLatencies, afterLatencies) {
  if (!Array.isArray(beforeLatencies) || !Array.isArray(afterLatencies)) {
    const err = new Error('Paired inputs must be arrays');
    err.code = 'ERR_BENCHMARK_PAIRING_MISMATCH';
    throw err;
  }
  if (beforeLatencies.length !== afterLatencies.length) {
    const err = new Error(
      `Paired sample length mismatch: before=${beforeLatencies.length}, after=${afterLatencies.length}`
    );
    err.code = 'ERR_BENCHMARK_PAIRING_MISMATCH';
    throw err;
  }

  const seenSongs = new Set();
  let bothSuccessCount = 0;
  let beforeOnlySuccessCount = 0;
  let afterOnlySuccessCount = 0;
  let bothFailedCount = 0;
  let bothSuccessBeforeSumMs = 0;
  let bothSuccessAfterSumMs = 0;

  for (let i = 0; i < beforeLatencies.length; i++) {
    const b = beforeLatencies[i];
    const a = afterLatencies[i];
    const bSong = typeof b?.song === 'string' ? b.song.trim() : '';
    const aSong = typeof a?.song === 'string' ? a.song.trim() : '';
    if (!bSong || !aSong) {
      const err = new Error(`Missing song key at index ${i}`);
      err.code = 'ERR_BENCHMARK_PAIRING_MISMATCH';
      throw err;
    }
    if (bSong !== aSong) {
      const err = new Error(`Song order or set mismatch at index ${i}`);
      err.code = 'ERR_BENCHMARK_PAIRING_MISMATCH';
      throw err;
    }
    if (seenSongs.has(bSong)) {
      const err = new Error(`Duplicate song key detected at index ${i}`);
      err.code = 'ERR_BENCHMARK_PAIRING_MISMATCH';
      throw err;
    }
    seenSongs.add(bSong);

    const bOk = Boolean(b.playable);
    const aOk = Boolean(a.playable);
    if (bOk && aOk) {
      bothSuccessCount++;
      bothSuccessBeforeSumMs += Number(b.ms) || 0;
      bothSuccessAfterSumMs += Number(a.ms) || 0;
    } else if (bOk && !aOk) {
      beforeOnlySuccessCount++;
    } else if (!bOk && aOk) {
      afterOnlySuccessCount++;
    } else {
      bothFailedCount++;
    }
  }

  const totalPaired = beforeLatencies.length;
  const bothSuccessBeforeMeanMs = bothSuccessCount
    ? Math.round(bothSuccessBeforeSumMs / bothSuccessCount)
    : null;
  const bothSuccessAfterMeanMs = bothSuccessCount
    ? Math.round(bothSuccessAfterSumMs / bothSuccessCount)
    : null;
  const bothSuccessDeltaMeanMs =
    bothSuccessBeforeMeanMs !== null && bothSuccessAfterMeanMs !== null
      ? bothSuccessAfterMeanMs - bothSuccessBeforeMeanMs
      : null;

  return {
    totalPaired,
    bothSuccessCount,
    bothSuccessRate: totalPaired ? bothSuccessCount / totalPaired : 0,
    bothSuccessBeforeMeanMs,
    bothSuccessAfterMeanMs,
    bothSuccessDeltaMeanMs,
    beforeOnlySuccessCount,
    beforeOnlySuccessRate: totalPaired ? beforeOnlySuccessCount / totalPaired : 0,
    afterOnlySuccessCount,
    afterOnlySuccessRate: totalPaired ? afterOnlySuccessCount / totalPaired : 0,
    bothFailedCount,
    bothFailedRate: totalPaired ? bothFailedCount / totalPaired : 0
  };
}

export function summarizeCacheRepeats(repeatResults, totalSongCount = 0) {
  const list = Array.isArray(repeatResults) ? repeatResults : [];
  const expectedWindow = Math.min(CACHE_REPEAT_WINDOW_LIMIT, Math.max(0, Number(totalSongCount) || 0));
  const attemptedCount = list.length > 0 ? Math.min(CACHE_REPEAT_WINDOW_LIMIT, list.length) : expectedWindow;
  const bounded = list.slice(0, CACHE_REPEAT_WINDOW_LIMIT);
  const hits = bounded.filter((r) => Boolean(r?.playable) && Boolean(r?.fromCache));
  const hitLatencies = hits.map((r) => Number(r.ms) || 0).sort((a, b) => a - b);

  return {
    windowMaxSongs: CACHE_REPEAT_WINDOW_LIMIT,
    attemptedCount,
    hitSuccessCount: hits.length,
    hitSuccessRate: attemptedCount ? hits.length / attemptedCount : 0,
    p50Ms: percentile(hitLatencies, 0.5),
    p90Ms: percentile(hitLatencies, 0.9)
  };
}

/**
 * 生成完整的前后对比统计摘要（兼容已有 JSON 字段，补充口径、全量 3s/5s、配对、缓存分母）。
 */
export function summarizeBenchmarkComparison({
  beforeLatencies,
  afterLatencies,
  repeatCacheResults = null,
  legacyCacheStats = null
}) {
  const pairedSummary = summarizePairedComparison(beforeLatencies, afterLatencies);
  const beforeStats = summarizeLatencySeries(beforeLatencies);
  const afterStats = summarizeLatencySeries(afterLatencies);
  const songCount = pairedSummary.totalPaired;

  let cacheSummary;
  if (Array.isArray(repeatCacheResults)) {
    cacheSummary = summarizeCacheRepeats(repeatCacheResults, songCount);
  } else {
    const attemptedCount = Math.min(CACHE_REPEAT_WINDOW_LIMIT, songCount);
    cacheSummary = {
      windowMaxSongs: CACHE_REPEAT_WINDOW_LIMIT,
      attemptedCount,
      hitSuccessCount:
        typeof legacyCacheStats?.hitSuccessCount === 'number'
          ? legacyCacheStats.hitSuccessCount
          : null,
      hitSuccessRate:
        typeof legacyCacheStats?.hitSuccessCount === 'number' && attemptedCount > 0
          ? legacyCacheStats.hitSuccessCount / attemptedCount
          : null,
      p50Ms: Number(legacyCacheStats?.cacheHitP50Ms) || 0,
      p90Ms: Number(legacyCacheStats?.cacheHitP90Ms) || 0
    };
  }

  return {
    songCount,
    methodology: { ...BENCHMARK_METHODOLOGY_NOTES },
    beforeSummary: {
      // Existing compatible fields
      playableP50Ms: beforeStats.playableP50Ms,
      playableP90Ms: beforeStats.playableP90Ms,
      allP50Ms: beforeStats.allP50Ms,
      allP90Ms: beforeStats.allP90Ms,
      unplayableCount: beforeStats.unplayableCount,
      unplayableRate: beforeStats.unplayableRate,
      // New explicit fields
      firstChunkSuccessCount: beforeStats.firstChunkSuccessCount,
      firstChunkSuccessRate: beforeStats.firstChunkSuccessRate,
      within3sCount: beforeStats.within3sCount,
      within3sRate: beforeStats.within3sRate,
      within5sCount: beforeStats.within5sCount,
      within5sRate: beforeStats.within5sRate
    },
    afterSummary: {
      // Existing compatible fields
      playableP50Ms: afterStats.playableP50Ms,
      playableP90Ms: afterStats.playableP90Ms,
      allP50Ms: afterStats.allP50Ms,
      allP90Ms: afterStats.allP90Ms,
      unplayableCount: afterStats.unplayableCount,
      unplayableRate: afterStats.unplayableRate,
      cacheHitP50Ms: cacheSummary.p50Ms,
      cacheHitP90Ms: cacheSummary.p90Ms,
      // New explicit fields
      firstChunkSuccessCount: afterStats.firstChunkSuccessCount,
      firstChunkSuccessRate: afterStats.firstChunkSuccessRate,
      within3sCount: afterStats.within3sCount,
      within3sRate: afterStats.within3sRate,
      within5sCount: afterStats.within5sCount,
      within5sRate: afterStats.within5sRate,
      cacheAttemptedCount: cacheSummary.attemptedCount,
      cacheHitSuccessCount: cacheSummary.hitSuccessCount,
      cacheHitSuccessRate: cacheSummary.hitSuccessRate
    },
    pairedSummary,
    cacheSummary
  };
}

export function buildComparisonMarkdownLines(summary) {
  const { songCount, beforeSummary: b, afterSummary: a, pairedSummary: p, cacheSummary: c } = summary;
  const lines = [];
  lines.push(`## 四、同一批 ${songCount} 首歌「首块数据模拟」前后对比`);
  lines.push('');
  lines.push(`> **口径与可比性说明**：`);
  lines.push(`> - ${BENCHMARK_METHODOLOGY_NOTES.firstChunkSimulation}`);
  lines.push(`> - ${BENCHMARK_METHODOLOGY_NOTES.rangeProbeBytes}`);
  lines.push(`> - ${BENCHMARK_METHODOLOGY_NOTES.sourceSetDifference}`);
  lines.push(`> - ${BENCHMARK_METHODOLOGY_NOTES.cacheWindowNote}`);
  lines.push('');
  lines.push('| 指标 | 改动前 (串行基线: official+旧pyncmd/gdmusic) | 改动后 (2路竞速: official+pyncmd/gdmusic/migu/kugou/kuwo + 2字节Range探针) | 变化 |');
  lines.push('| :--- | :---: | :---: | :---: |');
  lines.push(
    `| 首块数据成功数 (全样本分母) | ${b.firstChunkSuccessCount}/${songCount} (${pct(b.firstChunkSuccessCount, songCount)}) | **${a.firstChunkSuccessCount}/${songCount} (${pct(a.firstChunkSuccessCount, songCount)})** | ${a.firstChunkSuccessCount - b.firstChunkSuccessCount >= 0 ? '+' : ''}${a.firstChunkSuccessCount - b.firstChunkSuccessCount} 首 |`
  );
  lines.push(
    `| 3s 内首块成功 (全样本分母) | ${b.within3sCount}/${songCount} (${pct(b.within3sCount, songCount)}) | **${a.within3sCount}/${songCount} (${pct(a.within3sCount, songCount)})** | ${a.within3sCount - b.within3sCount >= 0 ? '+' : ''}${a.within3sCount - b.within3sCount} 首 |`
  );
  lines.push(
    `| 5s 内首块成功 (全样本分母) | ${b.within5sCount}/${songCount} (${pct(b.within5sCount, songCount)}) | **${a.within5sCount}/${songCount} (${pct(a.within5sCount, songCount)})** | ${a.within5sCount - b.within5sCount >= 0 ? '+' : ''}${a.within5sCount - b.within5sCount} 首 |`
  );
  lines.push(
    `| 首块成功样本中位数 (P50) | ${b.playableP50Ms} ms | **${a.playableP50Ms} ms** | ${a.playableP50Ms - b.playableP50Ms} ms |`
  );
  lines.push(
    `| 首块成功样本 P90 耗时 | ${b.playableP90Ms} ms | **${a.playableP90Ms} ms** | ${a.playableP90Ms - b.playableP90Ms} ms |`
  );
  lines.push(
    `| 全量 ${songCount} 首含失败中位数 (P50) | ${b.allP50Ms} ms | **${a.allP50Ms} ms** | ${a.allP50Ms - b.allP50Ms} ms |`
  );
  lines.push(
    `| 全量 ${songCount} 首含失败 P90 耗时 | ${b.allP90Ms} ms | **${a.allP90Ms} ms** | ${a.allP90Ms - b.allP90Ms} ms |`
  );
  lines.push(
    `| **未取得首块比例 (失败率)** | **${b.unplayableCount}/${songCount} (${pct(b.unplayableCount, songCount)})** | **${a.unplayableCount}/${songCount} (${pct(a.unplayableCount, songCount)})** | **${(((a.unplayableCount - b.unplayableCount) / Math.max(1, songCount)) * 100).toFixed(1)} 个百分点** |`
  );
  if (c.attemptedCount > 0) {
    const hitCountText =
      c.hitSuccessCount !== null
        ? `${c.hitSuccessCount}/${c.attemptedCount} (${pct(c.hitSuccessCount, c.attemptedCount)})`
        : `未记录命中数 / 分母 ${c.attemptedCount}`;
    lines.push(
      `| 4 分钟短 TTL 缓存复测（最后最多 ${c.windowMaxSongs} 首） | — | 命中首块成功 ${hitCountText}；P50 ${c.p50Ms} ms / P90 ${c.p90Ms} ms | 仅测尾部窗口 |`
    );
  }
  lines.push('');
  lines.push('### 按曲目配对明细');
  lines.push('');
  lines.push('| 配对分类 | 曲目数 | 占全样本比例 | 备注 |');
  lines.push('| :--- | :---: | :---: | :--- |');
  const meanText =
    p.bothSuccessCount > 0
      ? `旧均值 ${p.bothSuccessBeforeMeanMs} ms → 新均值 ${p.bothSuccessAfterMeanMs} ms（变化 ${p.bothSuccessDeltaMeanMs >= 0 ? '+' : ''}${p.bothSuccessDeltaMeanMs} ms）`
      : '无均成功样本';
  lines.push(`| 均成功 | ${p.bothSuccessCount}/${p.totalPaired} | ${pct(p.bothSuccessCount, p.totalPaired)} | ${meanText} |`);
  lines.push(`| 仅旧成功 | ${p.beforeOnlySuccessCount}/${p.totalPaired} | ${pct(p.beforeOnlySuccessCount, p.totalPaired)} | 旧策略首块成功、新策略未成功 |`);
  lines.push(`| 仅新成功 | ${p.afterOnlySuccessCount}/${p.totalPaired} | ${pct(p.afterOnlySuccessCount, p.totalPaired)} | 新策略首块成功、旧策略未成功（含新增来源差异） |`);
  lines.push(`| 共同失败 | ${p.bothFailedCount}/${p.totalPaired} | ${pct(p.bothFailedCount, p.totalPaired)} | 两种策略均未取得首块数据 |`);
  lines.push('');
  return lines;
}
