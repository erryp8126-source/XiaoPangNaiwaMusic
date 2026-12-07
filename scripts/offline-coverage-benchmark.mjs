#!/usr/bin/env node
/**
 * 离线曲库覆盖量化与「点击到出声」前后对比基准脚本（仅本地/离线诊断使用，不进用户端、不部署）
 *
 * 用法：
 *   node scripts/offline-coverage-benchmark.mjs [--out <report.md>] [--json <report.json>] [--limit 60]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const ncmApi = require('netease-cloud-music-api-alger');

const musicApiMod = await import(
  pathToFileURL(path.join(repoRoot, 'netlify/functions/music-api.mts')).href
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
  parseDurationToMs,
  isSuspiciousKuwoPlaceholderUrl,
  PROBE_HTTP_TIMEOUT_MS
} = musicApiMod;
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

function percentile(sortedAsc, p) {
  if (!sortedAsc.length) return 0;
  const idx = (sortedAsc.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return Math.round(sortedAsc[lo]);
  return Math.round(sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * (idx - lo));
}

function pct(num, den) {
  if (!den) return '0.0%';
  return `${((num / den) * 100).toFixed(1)}%`;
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

async function fetchTextWithTimeout(url, headers = {}, timeoutMs = 4000, signal) {
  const tSig = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([tSig, signal]) : tSig;
  const resp = await fetch(url, {
    headers: { 'User-Agent': DEFAULT_UA, ...headers },
    signal: combined,
    redirect: 'follow'
  });
  if (!resp.ok) {
    await resp.body?.cancel?.().catch(() => {});
    const err = new Error(`HTTP_${resp.status}`);
    err.status = resp.status;
    throw err;
  }
  return await resp.text();
}

async function fetchGdJsonWithRetry(url, timeoutMs = 4200, signal) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (signal?.aborted) throw new Error('ABORTED');
    try {
      const text = await fetchTextWithTimeout(url, GDSTUDIO_HEADERS, timeoutMs, signal);
      const parsed = parseJsonLenient(text);
      if (parsed !== null) return parsed;
      throw new Error('INVALID_JSON');
    } catch (e) {
      lastErr = e;
      if (signal?.aborted) throw e;
      if (attempt < 2 && (e?.status === 503 || e?.status === 429 || /timeout|abort/i.test(String(e)))) {
        await new Promise((r) => setTimeout(r, attempt === 0 ? 550 : 950));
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
    if (signal?.aborted) throw new Error('ABORTED');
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
    return { searched: true, gotUrl: false, verified: false, url: '', br: 0, error: String(e?.message || e), ms: performance.now() - t0 };
  }
}

async function evalPyncmd(song, { skipProbe = false, signal } = {}) {
  const t0 = performance.now();
  if (!song.neteaseId) {
    return { searched: false, gotUrl: false, verified: false, url: '', br: 0, error: 'no-netease-id', ms: performance.now() - t0 };
  }
  try {
    let gotAnyUrl = false;
    for (const br of ['999', '320']) {
      if (signal?.aborted) throw new Error('ABORTED');
      const json = await fetchGdJsonWithRetry(
        `https://music-api.gdstudio.xyz/api.php?types=url&source=netease&id=${encodeURIComponent(song.neteaseId)}&br=${br}`,
        3800,
        signal
      ).catch(() => null);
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
    return { searched: true, gotUrl: false, verified: false, url: '', br: 0, error: String(e?.message || e), ms: performance.now() - t0 };
  }
}

async function evalGdStudioSource(song, sourceName, { skipProbe = false, signal } = {}) {
  const t0 = performance.now();
  const keyword = `${song.title} ${song.artist}`.trim();
  const subSources = sourceName === 'gdmusic' ? ['joox', 'netease'] : [sourceName];
  let searched = false;
  let gotAnyUrl = false;
  let lastError = null;

  for (const src of subSources) {
    if (signal?.aborted) break;
    try {
      const list = await fetchGdJsonWithRetry(
        `https://music-api.gdstudio.xyz/api.php?types=search&source=${encodeURIComponent(src)}&name=${encodeURIComponent(keyword)}&count=8&pages=1`,
        4200,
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
          4200,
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
    }
  }
  return {
    searched,
    gotUrl: gotAnyUrl,
    verified: false,
    url: '',
    br: 0,
    error: lastError || (gotAnyUrl ? 'probe-failed' : searched ? 'empty-url' : 'not-found'),
    ms: performance.now() - t0
  };
}

async function evalMigu(song, { skipProbe = false, signal } = {}) {
  const t0 = performance.now();
  const keyword = `${song.title} ${song.artist}`.trim();
  try {
    const searchText = await fetchTextWithTimeout(
      `https://pd.musicapp.migu.cn/MIGUM3.0/v1.0/content/search_all.do?text=${encodeURIComponent(keyword)}&pageNo=1&pageSize=8&searchSwitch=%7B%22song%22%3A1%7D`,
      { Referer: 'https://m.music.migu.cn/', channel: '0140210' },
      3800,
      signal
    );
    const root = parseJsonLenient(searchText);
    const list = Array.isArray(root?.songResultData?.result) ? root.songResultData.result : [];
    const ranked = rankCandidates(
      list,
      (obj) => ({
        title: String(obj?.name || obj?.songName || ''),
        artists: Array.isArray(obj?.singers)
          ? obj.singers.map((s) => s?.name || '').filter(Boolean).join(' ')
          : String(obj?.singer || ''),
        durationMs: parseDurationToMs(obj?.duration ?? obj?.length ?? obj?.songTime)
      }),
      { targetTitle: song.title, targetArtists: song.artist, expectedDurationMs: song.durationMs }
    );
    if (ranked.length === 0) {
      return { searched: false, gotUrl: false, verified: false, url: '', br: 0, error: 'not-found', ms: performance.now() - t0 };
    }
    let gotAnyUrl = false;
    for (const { item: obj } of ranked.slice(0, 3)) {
      if (signal?.aborted) break;
      const contentId = String(obj?.contentId || '').trim();
      const copyrightId = String(obj?.copyrightId || '').trim();
      if (!contentId || !copyrightId) continue;
      const infoText = await fetchTextWithTimeout(
        `https://c.musicapp.migu.cn/MIGUM2.0/v1.0/content/resourceinfo.do?copyrightId=${encodeURIComponent(copyrightId)}&resourceType=2`,
        {},
        3500,
        signal
      ).catch(() => null);
      const infoRoot = infoText ? parseJsonLenient(infoText) : null;
      const resObj = Array.isArray(infoRoot?.resource) ? infoRoot.resource[0] : null;
      const formats = resObj?.newRateFormats || resObj?.rateFormats || [];
      for (let i = formats.length - 1; i >= 0; i--) {
        const rawPath = String(formats[i]?.androidUrl || formats[i]?.url || '').trim();
        if (!rawPath) continue;
        const finalUrl = rawPath.replace(/^ftp:\/\/[^/]+/i, 'https://freetyst.nf.migu.cn');
        if (!finalUrl.startsWith('http')) continue;
        gotAnyUrl = true;
        if (skipProbe) {
          return { searched: true, gotUrl: true, verified: false, url: finalUrl, br: 320_000, error: null, ms: performance.now() - t0 };
        }
        const ok = await checkAudioUrlReachable(finalUrl, {
          expectedDurationMs: song.durationMs,
          bitrateBps: 320_000,
          timeoutMs: PROBE_HTTP_TIMEOUT_MS,
          signal
        });
        if (ok) {
          return { searched: true, gotUrl: true, verified: true, url: finalUrl, br: 320_000, error: null, ms: performance.now() - t0 };
        }
      }
      const direct = `https://app.pd.nf.migu.cn/MIGUM3.0/v1.0/content/sub/listenSong.do?channel=mx&copyrightId=${encodeURIComponent(copyrightId)}&contentId=${encodeURIComponent(contentId)}&toneFlag=HQ&resourceType=2&userId=15548614588710179085069&netType=00`;
      gotAnyUrl = true;
      if (skipProbe) {
        return { searched: true, gotUrl: true, verified: false, url: direct, br: 320_000, error: null, ms: performance.now() - t0 };
      }
      const okDirect = await checkAudioUrlReachable(direct, {
        expectedDurationMs: song.durationMs,
        bitrateBps: 320_000,
        timeoutMs: PROBE_HTTP_TIMEOUT_MS,
        signal
      });
      if (okDirect) {
        return { searched: true, gotUrl: true, verified: true, url: direct, br: 320_000, error: null, ms: performance.now() - t0 };
      }
    }
    return { searched: true, gotUrl: gotAnyUrl, verified: false, url: '', br: 0, error: gotAnyUrl ? 'probe-failed' : 'empty-url', ms: performance.now() - t0 };
  } catch (e) {
    return { searched: false, gotUrl: false, verified: false, url: '', br: 0, error: String(e?.message || e), ms: performance.now() - t0 };
  }
}

async function evalKugou(song, { skipProbe = false, signal } = {}) {
  const t0 = performance.now();
  const keyword = `${song.title} ${song.artist}`.trim();
  try {
    const searchText = await fetchTextWithTimeout(
      `http://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=${encodeURIComponent(keyword)}&page=1&pagesize=8&showtype=1`,
      {},
      3800,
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
        3500,
        signal
      ).catch(() => null);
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
    return { searched: false, gotUrl: false, verified: false, url: '', br: 0, error: String(e?.message || e), ms: performance.now() - t0 };
  }
}

async function evalKuwo(song, { skipProbe = false, signal } = {}) {
  const t0 = performance.now();
  const keyword = `${song.title} ${song.artist}`.trim();
  try {
    const searchText = await fetchTextWithTimeout(
      `http://search.kuwo.cn/r.s?all=${encodeURIComponent(keyword)}&ft=music&rformat=json&encoding=utf8&pcjson=1&vipver=1&pn=0&rn=8`,
      {},
      3800,
      signal
    );
    const root = parseJsonLenient(searchText) || parseJsonLenient(convertSingleQuotedJson(searchText));
    const list = Array.isArray(root?.abslist) ? root.abslist : [];
    const ranked = rankCandidates(
      list,
      (obj) => ({
        title: String(obj?.SONGNAME || obj?.NAME || ''),
        artists: String(obj?.ARTIST || ''),
        durationMs: parseDurationToMs(obj?.DURATION ?? obj?.duration)
      }),
      { targetTitle: song.title, targetArtists: song.artist, expectedDurationMs: song.durationMs }
    );
    if (ranked.length === 0) {
      return { searched: false, gotUrl: false, verified: false, url: '', br: 0, error: 'not-found', ms: performance.now() - t0 };
    }
    let gotAnyUrl = false;
    for (const { item: obj } of ranked.slice(0, 3)) {
      if (signal?.aborted) break;
      const rid = String(obj?.MUSICRID || '').trim().replace(/^MUSIC_/i, '');
      if (!rid) continue;
      for (const candidateReq of [
        {
          url: `https://antiserver.kuwo.cn/anti.s?type=convert_url3&rid=${encodeURIComponent(rid)}&format=mp3`,
          headers: {},
          pick: (j) => j?.url
        },
        {
          url: `http://www.kuwo.cn/api/v1/www/music/playUrl?mid=${encodeURIComponent(rid)}&type=music&httpsStatus=1&br=320kmp3`,
          headers: { Referer: 'http://www.kuwo.cn/' },
          pick: (j) => j?.data?.url
        }
      ]) {
        const txt = await fetchTextWithTimeout(candidateReq.url, candidateReq.headers, 3500, signal).catch(() => null);
        const parsed = txt ? parseJsonLenient(txt) : null;
        const playUrl = String(candidateReq.pick(parsed) || '').trim();
        if (!playUrl || !playUrl.startsWith('http')) continue;
        gotAnyUrl = true;
        if (isSuspiciousKuwoPlaceholderUrl(playUrl)) continue;
        if (skipProbe) {
          return { searched: true, gotUrl: true, verified: false, url: playUrl, br: 320_000, error: null, ms: performance.now() - t0 };
        }
        const ok = await checkAudioUrlReachable(playUrl, {
          expectedDurationMs: song.durationMs,
          bitrateBps: 320_000,
          timeoutMs: PROBE_HTTP_TIMEOUT_MS,
          signal
        });
        if (ok) {
          return { searched: true, gotUrl: true, verified: true, url: playUrl, br: 320_000, error: null, ms: performance.now() - t0 };
        }
      }
    }
    return { searched: true, gotUrl: gotAnyUrl, verified: false, url: '', br: 0, error: gotAnyUrl ? 'probe-failed' : 'empty-url', ms: performance.now() - t0 };
  } catch (e) {
    return { searched: false, gotUrl: false, verified: false, url: '', br: 0, error: String(e?.message || e), ms: performance.now() - t0 };
  }
}

// ==================== Click-to-Sound Simulation ====================

async function bufferInitialAudioChunk(url, signal, timeoutMs = 4500) {
  const tSig = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([tSig, signal]) : tSig;
  const resp = await fetch(url, {
    method: 'GET',
    headers: {
      'User-Agent': DEFAULT_UA,
      Range: 'bytes=0-32767'
    },
    signal: combined,
    redirect: 'follow'
  });
  try {
    if (resp.status !== 200 && resp.status !== 206) {
      throw new Error(`Audio HTTP ${resp.status}`);
    }
    const ct = (resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (ct.startsWith('text/') || ct === 'application/json') {
      throw new Error(`Non-audio content-type: ${ct}`);
    }
    const reader = resp.body?.getReader?.();
    if (reader) {
      const first = await reader.read();
      await reader.cancel().catch(() => {});
      if (!first?.value || first.value.byteLength === 0) {
        throw new Error('Empty audio stream');
      }
    }
  } finally {
    await resp.body?.cancel?.().catch(() => {});
  }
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

/** Post-change click-to-sound pipeline (official skip-probe + max-2 concurrent race + play-then-verify + 8s budget) */
async function measureAfterClickToSound(song, coordinatorInstance) {
  const t0 = performance.now();
  const cacheKey = `${song.neteaseId || `${song.title}_${song.artist}`}|higher|default`;

  const makeProvider = (key, evalFn) => ({
    key,
    resolve: async ({ signal, skipProbe }) => {
      const res = await evalFn(song, { skipProbe, signal });
      if (!res.gotUrl || !res.url) return null;
      return {
        url: res.url,
        source: key,
        br: res.br || 320_000,
        verified: Boolean(!skipProbe && res.verified)
      };
    }
  });

  const res = await coordinatorInstance.playWithVerificationAndFallback({
    cacheKey,
    expectedDurationMs: song.durationMs,
    budgetMs: TOTAL_PLAYBACK_BUDGET_MS,
    officialProvider: song.neteaseId
      ? {
          key: 'official',
          isOfficial: true,
          resolve: async ({ signal }) => {
            const r = await evalNeteaseOfficial(song, { skipProbe: true, signal });
            return r.gotUrl && r.url ? { url: r.url, source: 'official', br: r.br, fromOfficial: true } : null;
          }
        }
      : null,
    fallbackProviders: [
      ...(song.neteaseId ? [makeProvider('pyncmd', evalPyncmd)] : []),
      makeProvider('gdmusic', (s, o) => evalGdStudioSource(s, 'gdmusic', o)),
      makeProvider('migu', evalMigu),
      makeProvider('kugou', evalKugou),
      makeProvider('kuwo', evalKuwo)
    ],
    probeUrl: (url, opts) =>
      checkAudioUrlReachable(url, {
        expectedDurationMs: opts?.expectedDurationMs ?? song.durationMs,
        bitrateBps: opts?.bitrateBps,
        timeoutMs: PROBE_HTTP_TIMEOUT_MS,
        signal: opts?.signal
      }),
    startPlayer: async (cand, _seekSec, signal) => {
      await bufferInitialAudioChunk(cand.url, signal);
    }
  });

  return {
    playable: res.outcome === 'playing',
    ms: performance.now() - t0,
    source: res.winner?.source || res.outcome,
    fromCache: res.fromCache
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

// ==================== Main Execution ====================

const opts = parseArgs(process.argv);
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

console.error(`[3/4] Measuring Before vs After Click-to-Sound latency on ${songs.length} songs...`);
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
    console.error(`  -> Click-to-sound progress: ${i + 1}/${songs.length}`);
  }
}

console.error(`[4/4] Measuring Verified Short-TTL Cache repeat-click latency...`);
const repeatCacheLatencies = [];
for (const song of songs.slice(-15)) {
  const r = await measureAfterClickToSound(song, freshCoordinator);
  if (r.playable && r.fromCache) {
    repeatCacheLatencies.push(r.ms);
  }
}

// ==================== Aggregations & Markdown Tables ====================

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

const groupsOrder = ['周杰伦', '林俊杰', '邓紫棋', '陈奕迅', 'Taylor Swift', '其他热门', '冷门独立'];

const beforePlayable = beforeLatencies.filter((x) => x.playable);
const afterPlayable = afterLatencies.filter((x) => x.playable);

const beforeAllSorted = beforeLatencies.map((x) => x.ms).sort((a, b) => a - b);
const afterAllSorted = afterLatencies.map((x) => x.ms).sort((a, b) => a - b);
const beforePlayableSorted = beforePlayable.map((x) => x.ms).sort((a, b) => a - b);
const afterPlayableSorted = afterPlayable.map((x) => x.ms).sort((a, b) => a - b);
repeatCacheLatencies.sort((a, b) => a - b);

const beforeUnplayableCount = songs.length - beforePlayable.length;
const afterUnplayableCount = songs.length - afterPlayable.length;

const lines = [];
lines.push(`# 全网曲库覆盖量化与「点击到出声」性能验收报告（${songs.length} 首样本）`);
lines.push('');
lines.push(`- 生成时间：\`${new Date().toISOString()}\``);
lines.push(`- 验证方式：\`GET Range: bytes=0-1\`（超时 \`${PROBE_HTTP_TIMEOUT_MS}ms\`，校验状态码 \`200/206\`、音频 \`Content-Type\`、\`Content-Range\`/字节大小与防短试听阈值）`);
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

lines.push('## 四、验收标准第 9 条：同一批 60 首歌「点击到出声」前后对比');
lines.push('');
lines.push('| 指标 | 改动前 (v1.1.3 基线) | 改动后 (2路竞速 + 先放再验 + 1字节Range验证) | 变化 |');
lines.push('| :--- | :---: | :---: | :---: |');
lines.push(
  `| 可出声样本中位数 (P50) | ${percentile(beforePlayableSorted, 0.5)} ms | **${percentile(afterPlayableSorted, 0.5)} ms** | ${percentile(afterPlayableSorted, 0.5) - percentile(beforePlayableSorted, 0.5)} ms |`
);
lines.push(
  `| 可出声样本 P90 耗时 | ${percentile(beforePlayableSorted, 0.9)} ms | **${percentile(afterPlayableSorted, 0.9)} ms** | ${percentile(afterPlayableSorted, 0.9) - percentile(beforePlayableSorted, 0.9)} ms |`
);
lines.push(
  `| 全量 60 首含失败中位数 (P50) | ${percentile(beforeAllSorted, 0.5)} ms | **${percentile(afterAllSorted, 0.5)} ms** | ${percentile(afterAllSorted, 0.5) - percentile(beforeAllSorted, 0.5)} ms |`
);
lines.push(
  `| 全量 60 首含失败 P90 耗时 | ${percentile(beforeAllSorted, 0.9)} ms | **${percentile(afterAllSorted, 0.9)} ms** | ${percentile(afterAllSorted, 0.9) - percentile(beforeAllSorted, 0.9)} ms |`
);
lines.push(
  `| **放不出来的比例 (失败率)** | **${beforeUnplayableCount}/${songs.length} (${pct(beforeUnplayableCount, songs.length)})** | **${afterUnplayableCount}/${songs.length} (${pct(afterUnplayableCount, songs.length)})** | **${((afterUnplayableCount - beforeUnplayableCount) / songs.length * 100).toFixed(1)} 个百分点** |`
);
if (repeatCacheLatencies.length > 0) {
  lines.push(
    `| 4 分钟短 TTL 缓存命中再点出声 (P50 / P90) | — | **${percentile(repeatCacheLatencies, 0.5)} ms / ${percentile(repeatCacheLatencies, 0.9)} ms** | 同曲再点秒开 |`
  );
}
lines.push('');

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
        songCount: songs.length,
        beforeSummary: {
          playableP50Ms: percentile(beforePlayableSorted, 0.5),
          playableP90Ms: percentile(beforePlayableSorted, 0.9),
          allP50Ms: percentile(beforeAllSorted, 0.5),
          allP90Ms: percentile(beforeAllSorted, 0.9),
          unplayableCount: beforeUnplayableCount,
          unplayableRate: beforeUnplayableCount / songs.length
        },
        afterSummary: {
          playableP50Ms: percentile(afterPlayableSorted, 0.5),
          playableP90Ms: percentile(afterPlayableSorted, 0.9),
          allP50Ms: percentile(afterAllSorted, 0.5),
          allP90Ms: percentile(afterAllSorted, 0.9),
          unplayableCount: afterUnplayableCount,
          unplayableRate: afterUnplayableCount / songs.length,
          cacheHitP50Ms: percentile(repeatCacheLatencies, 0.5),
          cacheHitP90Ms: percentile(repeatCacheLatencies, 0.9)
        },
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
