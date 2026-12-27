#!/usr/bin/env node
/**
 * 离线曲库覆盖量化与「首块数据模拟」前后对比基准脚本（仅本地/离线诊断使用，不进用户端、不部署）
 *
 * 说明：本脚本通过读取音频首个非空数据块模拟起播耗时，不代表真机解码出声。
 *
 * 用法：
 *   node scripts/offline-coverage-benchmark.mjs [--out <report.md>] [--json <report.json>] [--limit 60]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

import {
  BENCHMARK_METHODOLOGY_NOTES,
  CACHE_REPEAT_WINDOW_LIMIT,
  bufferInitialAudioChunk as bufferInitialAudioChunkCore,
  buildComparisonMarkdownLines,
  classifyFirstChunkError,
  createAbortError,
  createSongRaceTracer,
  createTimeoutError,
  isAbortLikeError,
  isTimeoutLikeError,
  normalizeTraceSource,
  pct,
  percentile,
  runBoundedProviderResolve,
  sleepWithSignal,
  summarizeBenchmarkComparison,
  summarizeCacheRepeats,
  summarizeLatencySeries,
  summarizePairedComparison
} from './lib/coverage-benchmark-helpers.mjs';

export {
  BENCHMARK_METHODOLOGY_NOTES,
  CACHE_REPEAT_WINDOW_LIMIT,
  buildComparisonMarkdownLines,
  classifyFirstChunkError,
  createAbortError,
  createSongRaceTracer,
  createTimeoutError,
  isAbortLikeError,
  isTimeoutLikeError,
  normalizeTraceSource,
  pct,
  percentile,
  runBoundedProviderResolve,
  sleepWithSignal,
  summarizeBenchmarkComparison,
  summarizeCacheRepeats,
  summarizeLatencySeries,
  summarizePairedComparison
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const ncmApi = require('netease-cloud-music-api-alger');

const musicApiMod = await import(
  pathToFileURL(path.join(repoRoot, 'netlify/functions/music-api.mts')).href
);
const miguGuestMod = await import(
  pathToFileURL(path.join(repoRoot, 'netlify/lib/migu-guest.mts')).href
);
const coordinatorMod = await import(
  pathToFileURL(path.join(repoRoot, 'upstream/src/renderer/services/playbackSourceCoordinator.ts')).href
);
const previewMod = await import(
  pathToFileURL(path.join(repoRoot, 'upstream/src/renderer/utils/audioPreview.ts')).href
);

const {
  checkAudioUrlReachable,
  rankCandidates,
  rankAutoUnblockCandidates,
  kuwoCatalogSize,
  selectKuwoPlaybackCandidates,
  resolveKuwoBitrateBps,
  validateStrictProbeUrlSyntax,
  parseDurationToMs,
  isSuspiciousKuwoPlaceholderUrl,
  PROBE_HTTP_TIMEOUT_MS
} = musicApiMod;
const {
  buildMiguGuestPlaybackPlan,
  precheckMiguSearchCandidate,
  extractMiguCandidateArtists,
  resolveMeasuredMiguBitrateBps
} = miguGuestMod;
const { PlaybackSourceCoordinator, TOTAL_PLAYBACK_BUDGET_MS } = coordinatorMod;
const { isRestrictedAudioPreview } = previewMod;

const DEFAULT_CN_IP = '116.25.146.177';
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const GDSTUDIO_HEADERS = {
  'User-Agent': DEFAULT_UA,
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9',
  Referer: 'https://music.gdstudio.xyz/',
  Origin: 'https://music.gdstudio.xyz'
};

function parseArgs(argv) {
  const opts = {
    playlistPath: path.join(__dirname, 'fixtures/coverage-test-60-songs.json'),
    outMd: '',
    outJson: '',
    limit: 60
  };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out' && argv[i + 1]) opts.outMd = argv[++i];
    else if (arg === '--json' && argv[i + 1]) opts.outJson = argv[++i];
    else if (arg === '--playlist' && argv[i + 1]) opts.playlistPath = argv[++i];
    else if (arg === '--limit' && argv[i + 1]) opts.limit = Math.max(1, Number(argv[++i]) || 60);
  }
  return opts;
}

function boundTimeout(defaultMs, overrideMs) {
  if (typeof overrideMs === 'number' && Number.isFinite(overrideMs) && overrideMs > 0) {
    return Math.max(1, Math.min(defaultMs, Math.round(overrideMs)));
  }
  return defaultMs;
}

function parseJsonLenient(text) {
  if (!text || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function convertSingleQuotedJson(raw) {
  let out = '';
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inDouble) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (escaped) {
        out += ch === "'" ? "'" : `\\${ch}`;
        escaped = false;
      } else if (ch === '\\') escaped = true;
      else if (ch === '"') out += '\\"';
      else if (ch === "'") {
        let j = i + 1;
        while (j < raw.length && /\s/.test(raw[j])) j++;
        const next = j < raw.length ? raw[j] : null;
        if (next === null || next === ',' || next === ':' || next === '}' || next === ']') {
          inSingle = false;
          out += '"';
        } else {
          out += "'";
        }
      } else out += ch;
    } else if (ch === '"') {
      inDouble = true;
      out += ch;
    } else if (ch === "'") {
      inSingle = true;
      out += '"';
    } else out += ch;
  }
  return out;
}

async function fetchTextWithTimeout(url, headers = {}, timeoutMs = 4000, signal, fetchImpl = globalThis.fetch) {
  if (signal?.aborted) {
    throw createAbortError('Request aborted before start');
  }
  const effectiveTimeoutMs = Math.max(1, Number(timeoutMs) || 4000);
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
      localCtrl.abort(createAbortError('Request aborted'));
    }
    rejectOnControl?.(createAbortError('Request aborted'));
  };

  if (signal) {
    signal.addEventListener('abort', onParentAbort, { once: true });
  }

  timer = setTimeout(() => {
    localTimedOut = true;
    if (!localCtrl.signal.aborted) {
      localCtrl.abort(createTimeoutError('Request timeout'));
    }
    rejectOnControl?.(createTimeoutError('Request timeout'));
  }, effectiveTimeoutMs);

  let resp = null;
  try {
    const fetchPromise = Promise.resolve().then(() =>
      fetchImpl(url, {
        headers: { 'User-Agent': DEFAULT_UA, ...headers },
        signal: localCtrl.signal,
        redirect: 'follow'
      })
    );
    fetchPromise
      .then((lateResp) => {
        if (localCtrl.signal.aborted && lateResp !== resp) {
          lateResp?.body?.cancel?.().catch(() => {});
        }
      })
      .catch(() => {});

    resp = await Promise.race([fetchPromise, controlPromise]);
    if (!resp.ok) {
      await resp.body?.cancel?.().catch(() => {});
      const err = new Error(`HTTP_${resp.status}`);
      err.status = resp.status;
      throw err;
    }
    const textPromise = Promise.resolve().then(() => resp.text());
    textPromise.catch(() => {});
    return await Promise.race([textPromise, controlPromise]);
  } catch (err) {
    if (signal?.aborted) throw createAbortError('Request aborted');
    if (localTimedOut) throw createTimeoutError('Request timeout');
    throw err;
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    signal?.removeEventListener?.('abort', onParentAbort);
  }
}

export async function fetchGdJsonWithRetry(
  url,
  timeoutMs = 4200,
  signal,
  { fetchImpl = globalThis.fetch, sleepFn = sleepWithSignal } = {}
) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (signal?.aborted) throw createAbortError('ABORTED');
    try {
      const text = await fetchTextWithTimeout(url, GDSTUDIO_HEADERS, timeoutMs, signal, fetchImpl);
      const parsed = parseJsonLenient(text);
      if (parsed !== null) return parsed;
      throw new Error('INVALID_JSON');
    } catch (e) {
      lastErr = e;
      if (signal?.aborted || isAbortLikeError(e)) throw e;
      if (attempt < 2 && (e?.status === 503 || e?.status === 429 || isTimeoutLikeError(e))) {
        await sleepFn(attempt === 0 ? 550 : 950, signal);
        continue;
      }
      throw e;
    }
  }
  throw lastErr || new Error('GD_FAILED');
}

let anonCookie = '';
async function getNeteaseAnonCookie() {
  if (anonCookie) return anonCookie;
  try {
    const res = await ncmApi.register_anonimous({ realIP: DEFAULT_CN_IP });
    if (Array.isArray(res?.cookie)) {
      anonCookie = res.cookie.map((c) => c.split(';')[0]).join('; ');
    }
  } catch {
    anonCookie = '';
  }
  return anonCookie;
}

async function hydrateSongFromNetease(entry) {
  const cookie = await getNeteaseAnonCookie();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await ncmApi.cloudsearch({
        keywords: `${entry.title} ${entry.artist}`,
        type: 1,
        limit: 8,
        cookie,
        realIP: DEFAULT_CN_IP
      });
      const songs = Array.isArray(res?.body?.result?.songs) ? res.body.result.songs : [];
      const ranked = rankCandidates(
        songs,
        (s) => ({
          title: String(s?.name || ''),
          artists: Array.isArray(s?.ar) ? s.ar.map((a) => a?.name || '').join(' ') : '',
          durationMs: Number(s?.dt || 0)
        }),
        { targetTitle: entry.title, targetArtists: entry.artist, expectedDurationMs: 0 }
      );
      const matched = ranked[0]?.item;
      if (matched) {
        return {
          ...entry,
          neteaseId: String(matched.id),
          durationMs: Number(matched.dt || 0) || 0,
          neteaseMatched: true
        };
      }
      break;
    } catch (e) {
      if (attempt === 0 && (e?.status === 405 || e?.body?.code === 405 || e?.body?.code === -460)) {
        await new Promise((r) => setTimeout(r, 600));
        continue;
      }
    }
  }
  // Fallback catalog hydration via GDStudio netease search if direct anonymous cloudsearch was throttled
  try {
    const list = await fetchGdJsonWithRetry(
      `https://music-api.gdstudio.xyz/api.php?types=search&source=netease&name=${encodeURIComponent(`${entry.title} ${entry.artist}`)}&count=8&pages=1`,
      4200
    );
    if (Array.isArray(list) && list.length > 0) {
      const ranked = rankCandidates(
        list,
        (m) => ({
          title: String(m?.name || ''),
          artists: Array.isArray(m?.artist)
            ? m.artist.map((a) => (typeof a === 'string' ? a : a?.name || '')).filter(Boolean).join(' ')
            : String(m?.artist || ''),
          durationMs: parseDurationToMs(m?.duration ?? m?.dt ?? m?.time)
        }),
        { targetTitle: entry.title, targetArtists: entry.artist, expectedDurationMs: 0 }
      );
      const best = ranked[0]?.item;
      const candId = String(best?.id || best?.url_id || '').trim();
      if (/^\d+$/.test(candId)) {
        return {
          ...entry,
          neteaseId: candId,
          durationMs: parseDurationToMs(best?.duration ?? best?.dt ?? best?.time) || 0,
          neteaseMatched: true
        };
      }
    }
  } catch {
    // ignore catalog fallback error
  }
  return {
    ...entry,
    neteaseId: '',
    durationMs: 0,
    neteaseMatched: false
  };
}

// ==================== Source Evaluators ====================

async function evalNeteaseOfficial(song, { skipProbe = false, signal } = {}) {
  const t0 = performance.now();
  if (!song.neteaseMatched || !song.neteaseId) {
    return { searched: false, gotUrl: false, verified: false, url: '', br: 0, error: null, ms: performance.now() - t0 };
  }
  try {
    const cookie = await getNeteaseAnonCookie();
    const res = await ncmApi.song_url_v1({
      id: song.neteaseId,
      level: 'higher',
      encodeType: 'flac',
      cookie,
      realIP: DEFAULT_CN_IP
    });
    if (signal?.aborted) throw createAbortError('ABORTED');
    const detail = res?.body?.data?.[0];
    const rawUrl = String(detail?.url || '').replace(/^http:\/\/([^/]*\.126\.net\/)/i, 'https://$1').trim();
    const isTrial = isRestrictedAudioPreview(detail, song.durationMs);
    if (!rawUrl || isTrial) {
      return {
        searched: true,
        gotUrl: false,
        verified: false,
        url: '',
        br: 0,
        error: isTrial ? 'vip-trial' : 'no-url',
        ms: performance.now() - t0
      };
    }
    const br = Number(detail?.br) || 320_000;
    if (skipProbe) {
      return { searched: true, gotUrl: true, verified: false, url: rawUrl, br, error: null, ms: performance.now() - t0 };
    }
    const ok = await checkAudioUrlReachable(rawUrl, {
      expectedDurationMs: song.durationMs,
      bitrateBps: br,
      timeoutMs: PROBE_HTTP_TIMEOUT_MS,
      signal
    });
    return { searched: true, gotUrl: true, verified: ok, url: ok ? rawUrl : '', br, error: ok ? null : 'probe-failed', ms: performance.now() - t0 };
  } catch (e) {
    return { searched: true, gotUrl: false, verified: false, url: '', br: 0, error: String(e?.message || e), rawError: e, ms: performance.now() - t0 };
  }
}

async function evalPyncmd(song, { skipProbe = false, signal, timeoutMs } = {}) {
  const t0 = performance.now();
  if (!song.neteaseId) {
    return { searched: false, gotUrl: false, verified: false, url: '', br: 0, error: 'no-netease-id', ms: performance.now() - t0 };
  }
  const reqTimeout = boundTimeout(3800, timeoutMs);
  try {
    let gotAnyUrl = false;
    for (const br of ['999', '320']) {
      if (signal?.aborted) throw createAbortError('ABORTED');
      const json = await fetchGdJsonWithRetry(
        `https://music-api.gdstudio.xyz/api.php?types=url&source=netease&id=${encodeURIComponent(song.neteaseId)}&br=${br}`,
        reqTimeout,
        signal
      ).catch((err) => {
        if (signal?.aborted || isAbortLikeError(err)) throw err;
        return null;
      });
      const rawUrl = String(json?.url || '').replace(/\\/g, '').replace(/^http:\/\/([^/]*\.126\.net\/)/i, 'https://$1').trim();
      if (!rawUrl || !rawUrl.startsWith('http')) continue;
      gotAnyUrl = true;
      const resolvedBr = (Number(json?.br) || Number(br) || 320) * 1000;
      if (skipProbe) {
        return { searched: true, gotUrl: true, verified: false, url: rawUrl, br: resolvedBr, error: null, ms: performance.now() - t0 };
      }
      const ok = await checkAudioUrlReachable(rawUrl, {
        expectedDurationMs: song.durationMs,
        bitrateBps: resolvedBr,
        timeoutMs: PROBE_HTTP_TIMEOUT_MS,
        signal
      });
      if (ok) {
        return { searched: true, gotUrl: true, verified: true, url: rawUrl, br: resolvedBr, error: null, ms: performance.now() - t0 };
      }
    }
    return { searched: true, gotUrl: gotAnyUrl, verified: false, url: '', br: 0, error: gotAnyUrl ? 'probe-failed' : 'empty-url', ms: performance.now() - t0 };
  } catch (e) {
    return { searched: true, gotUrl: false, verified: false, url: '', br: 0, error: String(e?.message || e), rawError: e, ms: performance.now() - t0 };
  }
}

async function evalGdStudioSource(song, sourceName, { skipProbe = false, signal, timeoutMs } = {}) {
  const t0 = performance.now();
  const keyword = `${song.title} ${song.artist}`.trim();
  const subSources = sourceName === 'gdmusic' ? ['joox', 'netease'] : [sourceName];
  const reqTimeout = boundTimeout(4200, timeoutMs);
  let searched = false;
  let gotAnyUrl = false;
  let lastError = null;
  let lastRawError = null;

  for (const src of subSources) {
    if (signal?.aborted) break;
    try {
      const list = await fetchGdJsonWithRetry(
        `https://music-api.gdstudio.xyz/api.php?types=search&source=${encodeURIComponent(src)}&name=${encodeURIComponent(keyword)}&count=8&pages=1`,
        reqTimeout,
        signal
      );
      if (!Array.isArray(list) || list.length === 0) continue;
      const ranked = rankCandidates(
        list,
        (m) => ({
          title: String(m?.name || ''),
          artists: Array.isArray(m?.artist)
            ? m.artist.map((a) => (typeof a === 'string' ? a : a?.name || '')).filter(Boolean).join(' ')
            : String(m?.artist || ''),
          durationMs: parseDurationToMs(m?.duration ?? m?.dt ?? m?.time)
        }),
        { targetTitle: song.title, targetArtists: song.artist, expectedDurationMs: song.durationMs }
      );
      if (ranked.length === 0) continue;
      searched = true;

      for (const { item } of ranked.slice(0, 3)) {
        if (signal?.aborted) break;
        const trackId = item?.url_id || item?.id;
        if (!trackId) continue;
        const brParam = src === 'joox' ? '320' : '999';
        const urlJson = await fetchGdJsonWithRetry(
          `https://music-api.gdstudio.xyz/api.php?types=url&source=${encodeURIComponent(src)}&id=${encodeURIComponent(String(trackId))}&br=${brParam}`,
          reqTimeout,
          signal
        );
        const rawUrl = String(urlJson?.url || '').replace(/\\/g, '').trim();
        if (!rawUrl || !rawUrl.startsWith('http')) continue;
        gotAnyUrl = true;
        const resolvedBr = (Number(urlJson?.br) || 320) * 1000;
        if (skipProbe) {
          return { searched: true, gotUrl: true, verified: false, url: rawUrl, br: resolvedBr, error: null, ms: performance.now() - t0 };
        }
        const ok = await checkAudioUrlReachable(rawUrl, {
          expectedDurationMs: song.durationMs,
          bitrateBps: resolvedBr,
          timeoutMs: PROBE_HTTP_TIMEOUT_MS,
          signal
        });
        if (ok) {
          return { searched: true, gotUrl: true, verified: true, url: rawUrl, br: resolvedBr, error: null, ms: performance.now() - t0 };
        }
      }
    } catch (e) {
      lastError = String(e?.message || e);
      lastRawError = e;
    }
  }
  return {
    searched,
    gotUrl: gotAnyUrl,
    verified: false,
    url: '',
    br: 0,
    error: lastError || (gotAnyUrl ? 'probe-failed' : searched ? 'empty-url' : 'not-found'),
    rawError: lastRawError,
    ms: performance.now() - t0
  };
}

export async function evalMigu(
  song,
  { skipProbe = false, signal, timeoutMs, fetchImpl, dnsLookup } = {}
) {
  const t0 = performance.now();
  const keyword = `${song.title} ${song.artist}`.trim();
  const searchTimeout = boundTimeout(3800, timeoutMs);
  const infoTimeout = boundTimeout(3500, timeoutMs);
  try {
    const searchText = await fetchTextWithTimeout(
      `https://pd.musicapp.migu.cn/MIGUM3.0/v1.0/content/search_all.do?text=${encodeURIComponent(keyword)}&pageNo=1&pageSize=8&searchSwitch=%7B%22song%22%3A1%7D`,
      { Referer: 'https://m.music.migu.cn/', channel: '0140210' },
      searchTimeout,
      signal,
      fetchImpl
    );
    const root = parseJsonLenient(searchText);
    if (
      !root ||
      root.success === false ||
      (root.code !== undefined &&
        root.code !== null &&
        String(root.code).trim() !== '' &&
        !/^(?:0+|200)$/.test(String(root.code).trim()))
    ) {
      return { searched: false, gotUrl: false, verified: false, url: '', br: 0, error: 'error-response', ms: performance.now() - t0 };
    }
    const list = Array.isArray(root?.songResultData?.result) ? root.songResultData.result : [];
    const ranked = rankAutoUnblockCandidates(
      list,
      (obj) => ({
        title: String(obj?.name || obj?.songName || ''),
        artists: extractMiguCandidateArtists(obj),
        durationMs: parseDurationToMs(obj?.duration ?? obj?.length ?? obj?.songTime ?? obj?.timeLength ?? obj?.playTime)
      }),
      { targetTitle: song.title, targetArtists: song.artist, expectedDurationMs: song.durationMs }
    );
    if (ranked.length === 0) {
      return { searched: false, gotUrl: false, verified: false, url: '', br: 0, error: 'not-found', ms: performance.now() - t0 };
    }
    let gotAnyUrl = false;
    const probedMiguIds = new Set();
    const probedUrls = new Set();
    for (const { item: obj } of ranked) {
      if (signal?.aborted) break;
      const pre = precheckMiguSearchCandidate(obj, song.durationMs || 0);
      if (!pre.ok) continue;
      const idPairKey = `${pre.copyrightId}|${pre.contentId}`;
      if (probedMiguIds.has(idPairKey)) continue;
      if (probedMiguIds.size >= 3) break;
      probedMiguIds.add(idPairKey);

      const infoText = await fetchTextWithTimeout(
        `https://c.musicapp.migu.cn/MIGUM2.0/v1.0/content/resourceinfo.do?copyrightId=${encodeURIComponent(pre.copyrightId)}&resourceType=2`,
        {},
        infoTimeout,
        signal,
        fetchImpl
      ).catch((err) => {
        if (signal?.aborted || isAbortLikeError(err)) throw err;
        return null;
      });
      if (signal?.aborted) break;
      const infoRoot = infoText ? parseJsonLenient(infoText) : null;
      const plan = buildMiguGuestPlaybackPlan({
        searchItem: obj,
        infoRoot,
        expectedDurationMs: song.durationMs || 0
      });
      if (!plan.ok) continue;

      for (const candSpec of plan.candidates) {
        if (signal?.aborted) break;
        if (probedUrls.has(candSpec.url)) continue;
        probedUrls.add(candSpec.url);
        gotAnyUrl = true;
        // High-risk service: always run Range verification even when skipProbe=true
        let observedTotalBytes = null;
        const ok = await checkAudioUrlReachable(candSpec.url, {
          expectedDurationMs: song.durationMs,
          bitrateBps: candSpec.probeBitrateBps,
          timeoutMs: PROBE_HTTP_TIMEOUT_MS,
          signal,
          fetchImpl,
          dnsLookup,
          requireTrusted200: true,
          strictProbeEndpoint: Boolean(skipProbe && validateStrictProbeUrlSyntax(candSpec.url)),
          onProbeResult: (info) => {
            observedTotalBytes = info.totalBytes;
          }
        });
        if (ok && !signal?.aborted) {
          const actualBr = resolveMeasuredMiguBitrateBps({
            totalBytes: observedTotalBytes,
            durationMs: plan.resolvedDurationMs || song.durationMs || 0,
            pqSize: plan.pqSize,
            hqSize: plan.hqSize,
            fallbackBitrateBps: candSpec.reportedBitrateBps
          });
          return {
            searched: true,
            gotUrl: true,
            verified: true,
            url: candSpec.url,
            br: actualBr,
            size: observedTotalBytes && observedTotalBytes > 0 ? observedTotalBytes : candSpec.expectedSize,
            skippedProbeRequested: Boolean(skipProbe),
            error: null,
            ms: performance.now() - t0
          };
        }
      }
    }
    return { searched: true, gotUrl: gotAnyUrl, verified: false, url: '', br: 0, error: gotAnyUrl ? 'probe-failed' : 'empty-url', ms: performance.now() - t0 };
  } catch (e) {
    return { searched: false, gotUrl: false, verified: false, url: '', br: 0, error: String(e?.message || e), rawError: e, ms: performance.now() - t0 };
  }
}

async function evalKugou(song, { skipProbe = false, signal, timeoutMs } = {}) {
  const t0 = performance.now();
  const keyword = `${song.title} ${song.artist}`.trim();
  const searchTimeout = boundTimeout(3800, timeoutMs);
  const playTimeout = boundTimeout(3500, timeoutMs);
  try {
    const searchText = await fetchTextWithTimeout(
      `http://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=${encodeURIComponent(keyword)}&page=1&pagesize=8&showtype=1`,
      {},
      searchTimeout,
      signal
    );
    const root = parseJsonLenient(searchText);
    const list = Array.isArray(root?.data?.info) ? root.data.info : [];
    const ranked = rankCandidates(
      list,
      (obj) => ({
        title: String(obj?.songname_original || obj?.songname || obj?.filename || ''),
        artists: String(obj?.singername || ''),
        durationMs: parseDurationToMs(obj?.duration ?? obj?.timelength)
      }),
      { targetTitle: song.title, targetArtists: song.artist, expectedDurationMs: song.durationMs }
    );
    if (ranked.length === 0) {
      return { searched: false, gotUrl: false, verified: false, url: '', br: 0, error: 'not-found', ms: performance.now() - t0 };
    }
    let gotAnyUrl = false;
    for (const { item: obj } of ranked.slice(0, 3)) {
      if (signal?.aborted) break;
      const hash = String(obj?.['320hash'] || obj?.hash || '').trim();
      if (!hash) continue;
      const albumId = String(obj?.album_id ?? '').trim();
      const playText = await fetchTextWithTimeout(
        `https://wwwapi.kugou.com/yy/index.php?r=play/getdata&hash=${encodeURIComponent(hash)}&album_id=${encodeURIComponent(albumId)}&mid=1`,
        { Cookie: 'kg_mid=2333; kg_dfid=2333' },
        playTimeout,
        signal
      ).catch((err) => {
        if (signal?.aborted || isAbortLikeError(err)) throw err;
        return null;
      });
      const pData = playText ? parseJsonLenient(playText)?.data : null;
      const chosen = String(pData?.play_url || pData?.play_backup_url || '').trim();
      if (!chosen || !chosen.startsWith('http')) continue;
      gotAnyUrl = true;
      const br = (Number(pData?.bitrate) || 320) * 1000;
      if (skipProbe) {
        return { searched: true, gotUrl: true, verified: false, url: chosen, br, error: null, ms: performance.now() - t0 };
      }
      const ok = await checkAudioUrlReachable(chosen, {
        expectedDurationMs: song.durationMs,
        bitrateBps: br,
        timeoutMs: PROBE_HTTP_TIMEOUT_MS,
        signal
      });
      if (ok) {
        return { searched: true, gotUrl: true, verified: true, url: chosen, br, error: null, ms: performance.now() - t0 };
      }
    }
    return { searched: true, gotUrl: gotAnyUrl, verified: false, url: '', br: 0, error: gotAnyUrl ? 'probe-failed' : 'empty-url', ms: performance.now() - t0 };
  } catch (e) {
    return { searched: false, gotUrl: false, verified: false, url: '', br: 0, error: String(e?.message || e), rawError: e, ms: performance.now() - t0 };
  }
}

export async function evalKuwo(song, { skipProbe = false, signal, timeoutMs, fetchImpl, dnsLookup } = {}) {
  const t0 = performance.now();
  const keyword = `${song.title} ${song.artist}`.trim();
  const searchTimeout = boundTimeout(3800, timeoutMs);
  const urlTimeout = boundTimeout(3500, timeoutMs);
  const target = { targetTitle: song.title, targetArtists: song.artist, expectedDurationMs: song.durationMs || 0 };
  try {
    const searchText = await fetchTextWithTimeout(
      `https://search.kuwo.cn/r.s?all=${encodeURIComponent(keyword)}&ft=music&rformat=json&encoding=utf8&pcjson=1&vipver=1&pn=0&rn=${kuwoCatalogSize(target)}`,
      {},
      searchTimeout,
      signal,
      fetchImpl
    );
    const root = parseJsonLenient(searchText) || parseJsonLenient(convertSingleQuotedJson(searchText));
    const list = Array.isArray(root?.abslist) ? root.abslist : [];
    const rids = selectKuwoPlaybackCandidates(list, target);
    if (rids.length === 0) {
      return { searched: false, gotUrl: false, verified: false, url: '', br: 0, error: 'not-found', ms: performance.now() - t0 };
    }
    let gotAnyUrl = false;
    const probed = new Set();
    for (const rid of rids) {
      if (signal?.aborted) break;
      for (const candidateReq of [
        {
          url: `https://antiserver.kuwo.cn/anti.s?type=convert_url3&rid=${encodeURIComponent(rid)}&format=mp3`,
          headers: {},
          pick: (j) => j?.url
        },
        {
          url: `https://www.kuwo.cn/api/v1/www/music/playUrl?mid=${encodeURIComponent(rid)}&type=music&httpsStatus=1&br=320kmp3`,
          headers: { Referer: 'https://www.kuwo.cn/' },
          pick: (j) => j?.data?.url
        }
      ]) {
        const txt = await fetchTextWithTimeout(candidateReq.url, candidateReq.headers, urlTimeout, signal, fetchImpl).catch((err) => {
          if (signal?.aborted || isAbortLikeError(err)) throw err;
          return null;
        });
        const parsed = txt ? parseJsonLenient(txt) : null;
        const playUrl = String(candidateReq.pick(parsed) || '').trim();
        if (!playUrl || !playUrl.startsWith('http')) continue;
        gotAnyUrl = true;
        if (isSuspiciousKuwoPlaceholderUrl(playUrl) || probed.has(playUrl)) continue;
        probed.add(playUrl);
        let size = 0;
        const ok = await checkAudioUrlReachable(playUrl, {
          expectedDurationMs: song.durationMs,
          bitrateBps: 320_000,
          timeoutMs: PROBE_HTTP_TIMEOUT_MS,
          signal, fetchImpl, dnsLookup,
          strictProbeEndpoint: Boolean(skipProbe && validateStrictProbeUrlSyntax(playUrl)),
          onProbeResult: (info) => { size = info.totalBytes || 0; }
        });
        if (ok && !signal?.aborted) {
          const br = resolveKuwoBitrateBps(size, song.durationMs);
          return { searched: true, gotUrl: true, verified: true, url: playUrl, br, size, error: null, ms: performance.now() - t0 };
        }
      }
    }
    return { searched: true, gotUrl: gotAnyUrl, verified: false, url: '', br: 0, error: gotAnyUrl ? 'probe-failed' : 'empty-url', ms: performance.now() - t0 };
  } catch (e) {
    return { searched: false, gotUrl: false, verified: false, url: '', br: 0, error: String(e?.message || e), rawError: e, ms: performance.now() - t0 };
  }
}

// ==================== First-Chunk Simulation ====================

export async function bufferInitialAudioChunk(url, signal, timeoutMs = 4500, options = {}) {
  return bufferInitialAudioChunkCore(url, signal, timeoutMs, {
    defaultUa: DEFAULT_UA,
    ...options
  });
}

/** Pre-change v1.1.3 probe: HEAD (5s) -> fallback Range GET (5s) */
async function legacyTwoStepAudioProbe(rawUrl, expectedDurationMs) {
  if (isSuspiciousKuwoPlaceholderUrl(rawUrl)) return false;
  const minBytes = expectedDurationMs > 0 && expectedDurationMs < 30_000 ? 80 * 1024 : 800 * 1024;
  try {
    const headResp = await fetch(rawUrl, {
      method: 'HEAD',
      headers: { 'User-Agent': DEFAULT_UA },
      signal: AbortSignal.timeout(5000),
      redirect: 'follow'
    });
    await headResp.body?.cancel?.().catch(() => {});
    const headCt = (headResp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (headCt.startsWith('text/') || headCt === 'application/json') return false;

    let fallback = false;
    if (headResp.ok) {
      const cl = Number(headResp.headers.get('content-length') || '');
      if (Number.isFinite(cl) && cl > 0) return cl >= minBytes;
      fallback = true;
    } else if ([400, 403, 405, 501].includes(headResp.status)) {
      fallback = true;
    } else {
      return false;
    }
    if (!fallback) return false;

    const rangeResp = await fetch(rawUrl, {
      method: 'GET',
      headers: { 'User-Agent': DEFAULT_UA, Range: 'bytes=0-1' },
      signal: AbortSignal.timeout(5000),
      redirect: 'follow'
    });
    await rangeResp.body?.cancel?.().catch(() => {});
    if (rangeResp.status !== 200 && rangeResp.status !== 206) return false;
    const rCt = (rangeResp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (rCt.startsWith('text/') || rCt === 'application/json') return false;
    if (rangeResp.status === 206) {
      const m = /bytes\s+\d+-\d+\/(\d+)/i.exec(rangeResp.headers.get('content-range') || '');
      if (m) return Number(m[1]) >= minBytes;
    } else {
      const cl = Number(rangeResp.headers.get('content-length') || '');
      if (Number.isFinite(cl) && cl > 0) return cl >= minBytes;
    }
    return true;
  } catch {
    return false;
  }
}

/** Pre-change v1.1.3 click-to-sound pipeline (sequential + two-step blocking probe + 6s unblock ceiling & 8s click-to-sound budget) */
async function measureBeforeClickToSound(song) {
  const t0 = performance.now();
  const LEGACY_UNBLOCK_TIMEOUT_MS = 6000;
  const budgetAbort = AbortSignal.timeout(TOTAL_PLAYBACK_BUDGET_MS);

  // 1. Official NetEase
  const official = await evalNeteaseOfficial(song, { skipProbe: true, signal: budgetAbort });
  if (official.gotUrl && official.url && !budgetAbort.aborted) {
    try {
      await bufferInitialAudioChunk(official.url, budgetAbort);
      const elapsed = performance.now() - t0;
      return { playable: elapsed <= TOTAL_PLAYBACK_BUDGET_MS, ms: elapsed, source: 'official' };
    } catch {
      // fall through to legacy unblock
    }
  }

  // 2. Legacy v1.1.3 sequential handleMusicUnblock (6s unblock budget, pyncmd 999 -> pyncmd 320 -> joox -> netease)
  const unblockDeadlineSig = AbortSignal.any([budgetAbort, AbortSignal.timeout(LEGACY_UNBLOCK_TIMEOUT_MS)]);
  const tryLegacyGd = async (source, trackId, br = '320') => {
    if (unblockDeadlineSig.aborted) return null;
    const json = await fetchGdJsonWithRetry(
      `https://music-api.gdstudio.xyz/api.php?types=url&source=${encodeURIComponent(source)}&id=${encodeURIComponent(String(trackId))}&br=${br}`,
      5000,
      unblockDeadlineSig
    ).catch(() => null);
    const rawUrl = String(json?.url || '').replace(/\\/g, '').replace(/^http:\/\/([^/]*\.126\.net\/)/i, 'https://$1').trim();
    const resolvedBr = (Number(json?.br) || Number(br) || 320) * 1000;
    if (rawUrl && rawUrl.startsWith('http') && !unblockDeadlineSig.aborted) {
      if (await legacyTwoStepAudioProbe(rawUrl, song.durationMs)) {
        return { url: rawUrl, br: resolvedBr };
      }
    }
    return null;
  };

  let resolvedHit = null;
  let resolvedSource = '';

  if (song.neteaseId && !unblockDeadlineSig.aborted) {
    resolvedHit = (await tryLegacyGd('netease', song.neteaseId, '999')) || (await tryLegacyGd('netease', song.neteaseId, '320'));
    if (resolvedHit) resolvedSource = 'pyncmd';
  }

  if (!resolvedHit && !unblockDeadlineSig.aborted) {
    const keyword = `${song.title} ${song.artist}`.trim();
    for (const src of ['joox', 'netease']) {
      if (unblockDeadlineSig.aborted) break;
      const list = await fetchGdJsonWithRetry(
        `https://music-api.gdstudio.xyz/api.php?types=search&source=${src}&name=${encodeURIComponent(keyword)}&count=8&pages=1`,
        5000,
        unblockDeadlineSig
      ).catch(() => null);
      if (!Array.isArray(list) || !list.length) continue;
      const ranked = rankCandidates(
        list,
        (m) => ({
          title: String(m?.name || ''),
          artists: Array.isArray(m?.artist)
            ? m.artist.map((a) => (typeof a === 'string' ? a : a?.name || '')).filter(Boolean).join(' ')
            : String(m?.artist || ''),
          durationMs: parseDurationToMs(m?.duration ?? m?.dt ?? m?.time)
        }),
        { targetTitle: song.title, targetArtists: song.artist, expectedDurationMs: song.durationMs }
      );
      for (const { item } of ranked.slice(0, 3)) {
        if (unblockDeadlineSig.aborted) break;
        const trackId = item?.url_id || item?.id;
        if (!trackId) continue;
        const u = await tryLegacyGd(src, trackId, '320');
        if (u) {
          resolvedHit = u;
          resolvedSource = `gdmusic-${src}`;
          break;
        }
      }
      if (resolvedHit) break;
    }
  }

  if (!resolvedHit || budgetAbort.aborted) {
    return { playable: false, ms: Math.min(TOTAL_PLAYBACK_BUDGET_MS, performance.now() - t0), source: 'none' };
  }

  try {
    await bufferInitialAudioChunk(resolvedHit.url, budgetAbort);
    const elapsed = performance.now() - t0;
    if (elapsed > TOTAL_PLAYBACK_BUDGET_MS) {
      return { playable: false, ms: elapsed, source: 'timeout' };
    }
    // Ground-truth check: did legacy v1.1.3 accidentally let a 30s VIP trial clip slip through?
    const isFullAudio = await checkAudioUrlReachable(resolvedHit.url, {
      expectedDurationMs: song.durationMs,
      bitrateBps: resolvedHit.br,
      timeoutMs: PROBE_HTTP_TIMEOUT_MS
    });
    if (!isFullAudio) {
      return { playable: false, ms: elapsed, source: 'short-trial-leaked' };
    }
    return { playable: true, ms: elapsed, source: resolvedSource };
  } catch {
    return { playable: false, ms: Math.min(TOTAL_PLAYBACK_BUDGET_MS, performance.now() - t0), source: 'buffer-failed' };
  }
}

/** Post-change simulated first-chunk pipeline (official skip-probe + max-2 concurrent race + play-then-verify + 8s budget) */
export async function measureAfterClickToSound(song, coordinatorInstance, overrides = {}) {
  const clockMs = overrides.clockMs || (() => performance.now());
  const budgetMs = overrides.budgetMs ?? TOTAL_PLAYBACK_BUDGET_MS;
  const t0 = clockMs();
  const cacheKey = `${song.neteaseId || `${song.title}_${song.artist}`}|higher|default`;

  const officialEval = overrides.evalOfficial ?? (song.neteaseId ? evalNeteaseOfficial : null);
  const fallbackSpecs = overrides.fallbackSpecs ?? [
    ...(song.neteaseId ? [{ key: 'pyncmd', evalFn: evalPyncmd }] : []),
    { key: 'gdmusic', evalFn: (s, o) => evalGdStudioSource(s, 'gdmusic', o) },
    { key: 'migu', evalFn: evalMigu },
    { key: 'kugou', evalFn: evalKugou },
    { key: 'kuwo', evalFn: evalKuwo }
  ];
  const probeUrlFn =
    overrides.probeUrl ??
    ((url, opts) =>
      checkAudioUrlReachable(url, {
        expectedDurationMs: opts?.expectedDurationMs ?? song.durationMs,
        bitrateBps: opts?.bitrateBps,
        timeoutMs: PROBE_HTTP_TIMEOUT_MS,
        signal: opts?.signal
      }));
  const bufferChunkFn = overrides.bufferChunk ?? bufferInitialAudioChunk;

  const configuredSources = [
    ...(officialEval ? ['official'] : []),
    ...fallbackSpecs.map((spec) => spec.key)
  ];
  const tracer = createSongRaceTracer({ configuredSources, t0, clockMs });
  const candidateAttemptMap = new WeakMap();
  const attemptByCandidateKey = new Map();

  const wrapEvalProvider = (key, evalFn, { isOfficial = false } = {}) => ({
    key,
    ...(isOfficial ? { isOfficial: true } : {}),
    resolve: async ({ signal, skipProbe, timeoutMs }) => {
      let attemptIndex = -1;
      const cand = await runBoundedProviderResolve({
        source: key,
        timeoutMs,
        parentSignal: signal,
        t0,
        clockMs,
        onComplete: (rec) => {
          attemptIndex = tracer.recordResolveAttempt(rec);
        },
        run: async (resolveSignal, effectiveTimeoutMs) => {
          const res = await evalFn(song, {
            skipProbe: isOfficial ? true : skipProbe,
            signal: resolveSignal,
            timeoutMs: effectiveTimeoutMs
          });
          if (resolveSignal.aborted) {
            throw signal?.aborted ? createAbortError('ABORTED') : createTimeoutError('TIMEOUT');
          }
          if (!res || !res.gotUrl || !res.url) {
            if (res?.rawError) {
              if (isAbortLikeError(res.rawError) || isTimeoutLikeError(res.rawError)) {
                throw res.rawError;
              }
              if (/HTTP_|ECONN|ENOTFOUND|network|fetch/i.test(String(res.error || ''))) {
                throw res.rawError;
              }
            }
            return null;
          }
          return isOfficial
            ? { url: res.url, source: 'official', br: res.br, fromOfficial: true }
            : {
                url: res.url,
                source: key,
                br: res.br || 320_000,
                verified: Boolean(res.verified)
              };
        }
      });
      if (cand && attemptIndex >= 0) {
        candidateAttemptMap.set(cand, attemptIndex);
        attemptByCandidateKey.set(`${normalizeTraceSource(cand.source)}::${cand.url}`, attemptIndex);
      }
      return cand;
    }
  });

  const res = await coordinatorInstance.playWithVerificationAndFallback({
    cacheKey,
    expectedDurationMs: song.durationMs,
    budgetMs,
    externalSignal: overrides.externalSignal,
    officialProvider: officialEval ? wrapEvalProvider('official', officialEval, { isOfficial: true }) : null,
    fallbackProviders: fallbackSpecs.map((spec) => wrapEvalProvider(spec.key, spec.evalFn)),
    probeUrl: probeUrlFn,
    startPlayer: async (cand, _seekSec, signal) => {
      const lookupKey = `${normalizeTraceSource(cand?.source)}::${cand?.url || ''}`;
      const attemptIndex = candidateAttemptMap.get(cand) ?? attemptByCandidateKey.get(lookupKey);
      const fromCache = attemptIndex === undefined;
      const chunkStart = clockMs();
      try {
        await bufferChunkFn(cand.url, signal);
        tracer.recordFirstChunk({
          attemptIndex,
          source: cand.source,
          fromCache,
          firstChunk: 'ok',
          firstChunkMs: clockMs() - chunkStart
        });
      } catch (err) {
        tracer.recordFirstChunk({
          attemptIndex,
          source: cand.source,
          fromCache,
          firstChunk: classifyFirstChunkError(err, Boolean(signal?.aborted)),
          firstChunkMs: clockMs() - chunkStart
        });
        throw err;
      }
    }
  });

  const trace = tracer.finalize({
    outcome: res.outcome,
    fromCache: res.fromCache
  });

  return {
    playable: res.outcome === 'playing',
    ms: clockMs() - t0,
    source: res.winner?.source || res.outcome,
    fromCache: Boolean(res.fromCache),
    trace
  };
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIdx < items.length) {
      const i = nextIdx++;
      results[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return results;
}

// ==================== Main Execution (CLI-Only) ====================

function summarizeSourceRows(rows, key, isExtra = false) {
  const total = rows.length;
  let searched = 0;
  let gotUrl = 0;
  let verified = 0;
  let networkErrors = 0;
  const okLatencies = [];

  for (const r of rows) {
    const cell = isExtra ? r.extra[key] : r.existing[key];
    if (cell.searched) searched++;
    if (cell.gotUrl) gotUrl++;
    if (cell.verified) {
      verified++;
      okLatencies.push(cell.ms);
    }
    if (cell.error && /HTTP_|timeout|abort|fetch/i.test(cell.error)) {
      networkErrors++;
    }
  }
  okLatencies.sort((a, b) => a - b);
  return {
    total,
    searched,
    gotUrl,
    verified,
    networkErrors,
    p50Ms: percentile(okLatencies, 0.5),
    p90Ms: percentile(okLatencies, 0.9)
  };
}

function summarizeUnion(rows) {
  const total = rows.length;
  let searched = 0;
  let gotUrl = 0;
  let verified = 0;
  for (const r of rows) {
    const vals = Object.values(r.existing);
    if (vals.some((v) => v.searched)) searched++;
    if (vals.some((v) => v.gotUrl)) gotUrl++;
    if (vals.some((v) => v.verified)) verified++;
  }
  return { total, searched, gotUrl, verified };
}

export async function main(argv = process.argv) {
  const opts = parseArgs(argv);
  const rawPlaylist = JSON.parse(fs.readFileSync(opts.playlistPath, 'utf-8')).slice(0, opts.limit);

  console.error(`[1/4] Hydrating ${rawPlaylist.length} test songs via NetEase catalog...`);
  const songs = await mapWithConcurrency(rawPlaylist, 2, async (entry) => {
    await new Promise((r) => setTimeout(r, 220));
    return hydrateSongFromNetease(entry);
  });

  const EXISTING_SOURCES = [
    { key: 'netease', label: '网易云官方 (netease)', fn: evalNeteaseOfficial },
    { key: 'pyncmd', label: '精准无损解灰 (pyncmd)', fn: evalPyncmd },
    { key: 'gdmusic', label: 'GD音乐台 (joox/netease)', fn: (s) => evalGdStudioSource(s, 'gdmusic') },
    { key: 'migu', label: '咪咕音乐 (migu)', fn: evalMigu },
    { key: 'kugou', label: '酷狗音乐 (kugou)', fn: evalKugou },
    { key: 'kuwo', label: '酷我音乐 (kuwo)', fn: evalKuwo }
  ];

  const EXTRA_GD_SOURCES = [
    { key: 'qobuz', label: 'GDStudio Qobuz (未启用)', fn: (s) => evalGdStudioSource(s, 'qobuz') },
    { key: 'apple', label: 'GDStudio Apple (未启用)', fn: (s) => evalGdStudioSource(s, 'apple') },
    { key: 'tencent', label: 'GDStudio Tencent (未启用)', fn: (s) => evalGdStudioSource(s, 'tencent') }
  ];

  console.error(`[2/4] Evaluating existing sources (${EXISTING_SOURCES.map((s) => s.key).join(', ')})...`);
  const coverageMatrix = await mapWithConcurrency(songs, 3, async (song, idx) => {
    const existing = {};
    for (const src of EXISTING_SOURCES) {
      existing[src.key] = await src.fn(song);
    }
    const extra = {};
    for (const src of EXTRA_GD_SOURCES) {
      extra[src.key] = await src.fn(song);
    }
    if ((idx + 1) % 10 === 0 || idx + 1 === songs.length) {
      console.error(`  -> Coverage progress: ${idx + 1}/${songs.length}`);
    }
    return { song, existing, extra };
  });

  console.error(`[3/4] Measuring Before vs After First-Chunk Simulation latency on ${songs.length} songs...`);
  const freshCoordinator = new PlaybackSourceCoordinator();
  const beforeLatencies = [];
  const afterLatencies = [];

  for (let i = 0; i < songs.length; i++) {
    const song = songs[i];
    let beforeRes;
    let afterRes;
    if (i % 2 === 0) {
      beforeRes = await measureBeforeClickToSound(song);
      await new Promise((r) => setTimeout(r, 350));
      afterRes = await measureAfterClickToSound(song, freshCoordinator);
    } else {
      afterRes = await measureAfterClickToSound(song, freshCoordinator);
      await new Promise((r) => setTimeout(r, 350));
      beforeRes = await measureBeforeClickToSound(song);
    }
    await new Promise((r) => setTimeout(r, 150));
    beforeLatencies.push({ song: `${song.title} - ${song.artist}`, ...beforeRes });
    afterLatencies.push({ song: `${song.title} - ${song.artist}`, ...afterRes });
    if ((i + 1) % 10 === 0 || i + 1 === songs.length) {
      console.error(`  -> First-chunk simulation progress: ${i + 1}/${songs.length}`);
    }
  }

  console.error(`[4/4] Measuring Verified Short-TTL Cache repeat-click latency (last up to ${CACHE_REPEAT_WINDOW_LIMIT} songs)...`);
  const repeatCacheResults = [];
  for (const song of songs.slice(-CACHE_REPEAT_WINDOW_LIMIT)) {
    const r = await measureAfterClickToSound(song, freshCoordinator);
    repeatCacheResults.push({ playable: r.playable, fromCache: r.fromCache, ms: r.ms });
  }

  const comparison = summarizeBenchmarkComparison({
    beforeLatencies,
    afterLatencies,
    repeatCacheResults
  });

  const groupsOrder = ['周杰伦', '林俊杰', '邓紫棋', '陈奕迅', 'Taylor Swift', '其他热门', '冷门独立'];
  const lines = [];
  lines.push(`# 全网曲库覆盖量化与「首块数据模拟」性能验收报告（${songs.length} 首样本）`);
  lines.push('');
  lines.push(`- 生成时间：\`${new Date().toISOString()}\``);
  lines.push(`- 探针方式：\`GET Range: bytes=0-1\`（2 字节范围请求，超时 \`${PROBE_HTTP_TIMEOUT_MS}ms\`，校验状态码 \`200/206\`、音频 \`Content-Type\`、\`Content-Range\`/字节大小与防短试听阈值）`);
  lines.push(`- 首块模拟：\`bufferInitialAudioChunk\`（\`GET Range: bytes=0-32767\` 读取首个非空块，不等同于真机解码出声）`);
  lines.push('');

  lines.push('## 一、现有启用来源覆盖统计（按来源）');
  lines.push('');
  lines.push('| 来源 | 搜得到 | 取得到地址 | 验证通过 | 接口报错/超时 | 成功样本 P50 | 成功样本 P90 |');
  lines.push('| :--- | :---: | :---: | :---: | :---: | :---: | :---: |');
  for (const src of EXISTING_SOURCES) {
    const st = summarizeSourceRows(coverageMatrix, src.key, false);
    lines.push(
      `| ${src.label} | ${st.searched}/${st.total} (${pct(st.searched, st.total)}) | ${st.gotUrl}/${st.total} (${pct(st.gotUrl, st.total)}) | **${st.verified}/${st.total} (${pct(st.verified, st.total)})** | ${st.networkErrors}/${st.total} (${pct(st.networkErrors, st.total)}) | ${st.p50Ms} ms | ${st.p90Ms} ms |`
    );
  }
  const totalUnion = summarizeUnion(coverageMatrix);
  lines.push(
    `| **现有来源合并总覆盖** | **${totalUnion.searched}/${totalUnion.total} (${pct(totalUnion.searched, totalUnion.total)})** | **${totalUnion.gotUrl}/${totalUnion.total} (${pct(totalUnion.gotUrl, totalUnion.total)})** | **${totalUnion.verified}/${totalUnion.total} (${pct(totalUnion.verified, totalUnion.total)})** | — | — | — |`
  );
  lines.push('');

  lines.push('## 二、现有启用来源覆盖统计（按歌手分组）');
  lines.push('');
  lines.push(
    '| 歌手/分组 | 首数 | 搜得到(合并) | 取得到地址(合并) | 验证通过(合并) | 网易云官方 | pyncmd | gdmusic | migu | kugou | kuwo |'
  );
  lines.push('| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |');
  for (const grp of groupsOrder) {
    const grpRows = coverageMatrix.filter((r) => r.song.group === grp);
    if (!grpRows.length) continue;
    const u = summarizeUnion(grpRows);
    const perSrc = EXISTING_SOURCES.map((s) => {
      const st = summarizeSourceRows(grpRows, s.key, false);
      return `${st.verified}/${st.total} (${pct(st.verified, st.total)})`;
    });
    lines.push(
      `| ${grp} | ${grpRows.length} | ${u.searched}/${u.total} (${pct(u.searched, u.total)}) | ${u.gotUrl}/${u.total} (${pct(u.gotUrl, u.total)}) | **${u.verified}/${u.total} (${pct(u.verified, u.total)})** | ${perSrc.join(' | ')} |`
    );
  }
  const allPerSrc = EXISTING_SOURCES.map((s) => {
    const st = summarizeSourceRows(coverageMatrix, s.key, false);
    return `**${st.verified}/${st.total} (${pct(st.verified, st.total)})**`;
  });
  lines.push(
    `| **合计** | **${songs.length}** | **${totalUnion.searched}/${songs.length} (${pct(totalUnion.searched, songs.length)})** | **${totalUnion.gotUrl}/${songs.length} (${pct(totalUnion.gotUrl, songs.length)})** | **${totalUnion.verified}/${songs.length} (${pct(totalUnion.verified, songs.length)})** | ${allPerSrc.join(' | ')} |`
  );
  lines.push('');

  lines.push('## 三、GDStudio 支持但未默认启用的来源评估（只报告，不默认开启）');
  lines.push('');
  lines.push('| 候选来源 | 搜得到 | 取得到地址 | 验证通过 | 接口报错/限流/超时 | 成功样本 P50 | 成功样本 P90 |');
  lines.push('| :--- | :---: | :---: | :---: | :---: | :---: | :---: |');
  for (const src of EXTRA_GD_SOURCES) {
    const st = summarizeSourceRows(coverageMatrix, src.key, true);
    lines.push(
      `| ${src.label} | ${st.searched}/${st.total} (${pct(st.searched, st.total)}) | ${st.gotUrl}/${st.total} (${pct(st.gotUrl, st.total)}) | **${st.verified}/${st.total} (${pct(st.verified, st.total)})** | ${st.networkErrors}/${st.total} (${pct(st.networkErrors, st.total)}) | ${st.p50Ms} ms | ${st.p90Ms} ms |`
    );
  }
  lines.push('');

  lines.push(...buildComparisonMarkdownLines(comparison));

  const reportMd = lines.join('\n');
  if (opts.outMd) {
    fs.mkdirSync(path.dirname(path.resolve(opts.outMd)), { recursive: true });
    fs.writeFileSync(opts.outMd, reportMd, 'utf-8');
  }
  if (opts.outJson) {
    fs.mkdirSync(path.dirname(path.resolve(opts.outJson)), { recursive: true });
    fs.writeFileSync(
      opts.outJson,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          songCount: comparison.songCount,
          methodology: comparison.methodology,
          beforeSummary: comparison.beforeSummary,
          afterSummary: comparison.afterSummary,
          pairedSummary: comparison.pairedSummary,
          cacheSummary: comparison.cacheSummary,
          beforeLatencies,
          afterLatencies
        },
        null,
        2
      ),
      'utf-8'
    );
  }

  console.log(reportMd);
}

function isDirectCliEntry() {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  } catch {
    return false;
  }
}

if (isDirectCliEntry()) {
  await main(process.argv);
}
