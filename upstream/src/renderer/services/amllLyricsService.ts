import type { ILyric, SongResult } from '@/types/music';
import { isExternalSong, isExternalTrackId } from '@/utils/externalTrack';
import { alignExistingLyricTranslations, selectBestLyric } from '@/utils/lyricQuality';
import { parseTtmlLyrics, TTML_MAX_BYTES } from '@/utils/ttmlParser';

export const AMLL_TTML_BASE_URL =
  'https://raw.githubusercontent.com/amll-dev/amll-ttml-db/main/ncm-lyrics';
export const AMLL_FETCH_TIMEOUT_MS = 4500;
export const AMLL_MAX_BYTES = TTML_MAX_BYTES;
export const AMLL_CACHE_MAX_ENTRIES = 64;
export const AMLL_CACHE_SUCCESS_TTL_MS = 10 * 60 * 1000;
export const AMLL_CACHE_FAILURE_TTL_MS = 2 * 60 * 1000;

export type ActiveLyricSource = 'default' | 'amll' | 'local-ttml';

export type AmllFetchResult =
  | { ok: true; raw: string; fromCache: boolean }
  | { ok: false; reason: string; fromCache: boolean };

export interface AmllUpgradeResult {
  upgraded: boolean;
  lyric: ILyric | null;
  reason?: string;
}

export interface AmllServiceOptions {
  fetchImpl?: typeof fetch;
  nowFn?: () => number;
  timeoutMs?: number;
  maxBytes?: number;
  cacheMaxEntries?: number;
  successTtlMs?: number;
  failureTtlMs?: number;
  domParserFactory?: () => DOMParser;
}

const POSITIVE_INT_ID_RE = /^[1-9]\d{0,15}$/;

export function parsePositiveNeteaseSongId(id: string | number | null | undefined): string | null {
  if (id === null || id === undefined) return null;
  const trimmed = String(id).trim();
  if (!POSITIVE_INT_ID_RE.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  return trimmed;
}

export function isAmllEligibleSong(
  song: SongResult | null | undefined,
  options: { isPrewarm?: boolean } = {}
): string | null {
  if (options.isPrewarm || !song) return null;
  if (song.isPodcast || song.isDownloadedTrack) return null;
  const src = String(song.source || 'netease').trim().toLowerCase();
  if (src === 'local' || src === 'bilibili' || src === 'external') return null;
  if ((song as any).bvid || isExternalSong(song) || isExternalTrackId(song.id)) return null;
  return parsePositiveNeteaseSongId(song.id);
}

export function buildAmllTtmlUrl(neteaseId: string | number | null | undefined): string | null {
  const validId = parsePositiveNeteaseSongId(neteaseId);
  if (!validId) return null;
  return `${AMLL_TTML_BASE_URL}/${validId}.ttml`;
}

function getUtf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  return unescape(encodeURIComponent(text)).length;
}

function concatChunks(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function readResponseTextWithByteLimit(
  resp: Response,
  maxBytes: number,
  signal?: AbortSignal
): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  const rawLength = resp.headers?.get?.('content-length');
  if (rawLength) {
    const declared = Number(rawLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await resp.body?.cancel?.();
      } catch {
        // ignore cancel errors
      }
      return { ok: false, reason: 'size-limit-exceeded' };
    }
  }

  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => {});
          return { ok: false, reason: 'aborted' };
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, reason: 'size-limit-exceeded' };
        }
        chunks.push(value);
      }
      const merged = concatChunks(chunks, totalBytes);
      const decoder = new TextDecoder('utf-8', { fatal: false });
      return { ok: true, text: decoder.decode(merged) };
    } catch {
      await reader.cancel().catch(() => {});
      return { ok: false, reason: signal?.aborted ? 'aborted' : 'stream-read-error' };
    }
  }

  try {
    const text = await resp.text();
    if (getUtf8ByteLength(text) > maxBytes) {
      return { ok: false, reason: 'size-limit-exceeded' };
    }
    return { ok: true, text };
  } catch {
    return { ok: false, reason: signal?.aborted ? 'aborted' : 'read-error' };
  }
}

export function evaluateAmllLyricUpgrade(
  rawTtml: string,
  baseLyric: ILyric | null | undefined,
  options: { songDurationMs?: number; domParserFactory?: () => DOMParser } = {}
): AmllUpgradeResult {
  const parsed = parseTtmlLyrics(rawTtml, { domParserFactory: options.domParserFactory });
  if (!parsed.success) {
    return { upgraded: false, lyric: null, reason: parsed.reason };
  }

  const selected = selectBestLyric(
    [{ format: 'ttml', preParsed: parsed.lyric }],
    {
      songDurationMs: options.songDurationMs,
      existingLyric: baseLyric ?? undefined,
      domParserFactory: options.domParserFactory
    }
  );

  if (selected.selectedFormat !== 'ttml' || !selected.report.usable) {
    return { upgraded: false, lyric: null, reason: 'quality-not-improved' };
  }

  const mergedLyrics =
    baseLyric && Array.isArray(baseLyric.lrcArray) && baseLyric.lrcArray.length > 0
      ? alignExistingLyricTranslations(
          selected.lyric.lrcArray,
          selected.lyric.lrcTimeArray,
          baseLyric.lrcArray,
          baseLyric.lrcTimeArray
        )
      : selected.lyric.lrcArray;

  return {
    upgraded: true,
    lyric: {
      lrcTimeArray: selected.lyric.lrcTimeArray,
      lrcArray: mergedLyrics,
      hasWordByWord: Boolean(selected.lyric.hasWordByWord)
    }
  };
}

interface CacheEntry {
  result: AmllFetchResult;
  expiresAt: number;
}

interface InFlightEntry {
  promise: Promise<AmllFetchResult>;
  controller: AbortController;
  subscribers: number;
}

export class AmllLyricsService {
  private readonly fetchImpl?: typeof fetch;
  private readonly nowFn: () => number;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly cacheMaxEntries: number;
  private readonly successTtlMs: number;
  private readonly failureTtlMs: number;
  private readonly domParserFactory?: () => DOMParser;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, InFlightEntry>();

  constructor(options: AmllServiceOptions = {}) {
    this.fetchImpl = options.fetchImpl;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.timeoutMs = options.timeoutMs ?? AMLL_FETCH_TIMEOUT_MS;
    this.maxBytes = options.maxBytes ?? AMLL_MAX_BYTES;
    this.cacheMaxEntries = options.cacheMaxEntries ?? AMLL_CACHE_MAX_ENTRIES;
    this.successTtlMs = options.successTtlMs ?? AMLL_CACHE_SUCCESS_TTL_MS;
    this.failureTtlMs = options.failureTtlMs ?? AMLL_CACHE_FAILURE_TTL_MS;
    this.domParserFactory = options.domParserFactory;
  }

  private getCached(songId: string): AmllFetchResult | null {
    const entry = this.cache.get(songId);
    if (!entry) return null;
    if (this.nowFn() >= entry.expiresAt) {
      this.cache.delete(songId);
      return null;
    }
    // LRU touch
    this.cache.delete(songId);
    this.cache.set(songId, entry);
    return { ...entry.result, fromCache: true };
  }

  private setCached(songId: string, result: AmllFetchResult): void {
    const ttl = result.ok ? this.successTtlMs : this.failureTtlMs;
    if (ttl <= 0 || this.cacheMaxEntries <= 0) return;
    if (this.cache.has(songId)) {
      this.cache.delete(songId);
    }
    this.cache.set(songId, {
      result: { ...result, fromCache: false },
      expiresAt: this.nowFn() + ttl
    });
    while (this.cache.size > this.cacheMaxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
  }

  public async fetchTtml(
    songId: string | number,
    options: { signal?: AbortSignal } = {}
  ): Promise<AmllFetchResult> {
    const validId = parsePositiveNeteaseSongId(songId);
    const url = validId ? buildAmllTtmlUrl(validId) : null;
    if (!validId || !url) {
      return { ok: false, reason: 'invalid-song-id', fromCache: false };
    }
    if (options.signal?.aborted) {
      return { ok: false, reason: 'aborted', fromCache: false };
    }

    const cached = this.getCached(validId);
    if (cached) return cached;

    const fetcher =
      this.fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
    if (!fetcher) {
      return { ok: false, reason: 'fetch-unavailable', fromCache: false };
    }

    let entry = this.inFlight.get(validId);
    if (!entry) {
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.timeoutMs);
      (timer as any).unref?.();

      const promise = (async (): Promise<AmllFetchResult> => {
        try {
          const resp = await fetcher(url, {
            method: 'GET',
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            redirect: 'error',
            cache: 'no-store',
            signal: controller.signal
          });
          if (resp.redirected) {
            const fail: AmllFetchResult = { ok: false, reason: 'redirect-blocked', fromCache: false };
            this.setCached(validId, fail);
            return fail;
          }
          if (!resp.ok) {
            const fail: AmllFetchResult = { ok: false, reason: `http-${resp.status}`, fromCache: false };
            this.setCached(validId, fail);
            return fail;
          }
          const bodyRes = await readResponseTextWithByteLimit(resp, this.maxBytes, controller.signal);
          if (!bodyRes.ok) {
            if (bodyRes.reason === 'aborted' && !timedOut) {
              return { ok: false, reason: 'aborted', fromCache: false };
            }
            const fail: AmllFetchResult = {
              ok: false,
              reason: timedOut ? 'timeout' : bodyRes.reason,
              fromCache: false
            };
            this.setCached(validId, fail);
            return fail;
          }
          const okRes: AmllFetchResult = { ok: true, raw: bodyRes.text, fromCache: false };
          this.setCached(validId, okRes);
          return okRes;
        } catch (err: any) {
          if (timedOut) {
            const fail: AmllFetchResult = { ok: false, reason: 'timeout', fromCache: false };
            this.setCached(validId, fail);
            return fail;
          }
          if (controller.signal.aborted || err?.name === 'AbortError') {
            return { ok: false, reason: 'aborted', fromCache: false };
          }
          const fail: AmllFetchResult = { ok: false, reason: 'network-error', fromCache: false };
          this.setCached(validId, fail);
          return fail;
        } finally {
          clearTimeout(timer);
          if (this.inFlight.get(validId)?.controller === controller) {
            this.inFlight.delete(validId);
          }
        }
      })();

      entry = { promise, controller, subscribers: 0 };
      this.inFlight.set(validId, entry);
    }

    const activeEntry = entry;
    activeEntry.subscribers += 1;
    let released = false;
    const onCallerAbort = () => {
      if (released) return;
      released = true;
      activeEntry.subscribers -= 1;
      if (activeEntry.subscribers <= 0) {
        activeEntry.controller.abort();
      }
    };
    options.signal?.addEventListener('abort', onCallerAbort, { once: true });

    try {
      const result = await activeEntry.promise;
      if (options.signal?.aborted) {
        return { ok: false, reason: 'aborted', fromCache: false };
      }
      return result;
    } finally {
      options.signal?.removeEventListener('abort', onCallerAbort);
      if (!released) {
        released = true;
        activeEntry.subscribers = Math.max(0, activeEntry.subscribers - 1);
      }
    }
  }

  public cancelAllAndClear(): void {
    for (const entry of this.inFlight.values()) {
      try {
        entry.controller.abort();
      } catch {
        // ignore
      }
    }
    this.inFlight.clear();
    this.cache.clear();
  }

  public async resolveForActiveTrack(params: {
    enabled: boolean;
    song: SongResult | null | undefined;
    baseLyric: ILyric | null | undefined;
    isOffline: boolean;
    isWeakOrDataSaver: boolean;
    signal?: AbortSignal;
  }): Promise<{ upgraded: boolean; lyric: ILyric | null; source: ActiveLyricSource; reason?: string }> {
    if (!params.enabled) {
      return { upgraded: false, lyric: null, source: 'default', reason: 'disabled' };
    }
    const eligibleId = isAmllEligibleSong(params.song);
    if (!eligibleId) {
      return { upgraded: false, lyric: null, source: 'default', reason: 'ineligible' };
    }
    if (params.isOffline || params.isWeakOrDataSaver) {
      return { upgraded: false, lyric: null, source: 'default', reason: 'network-restricted' };
    }
    const fetched = await this.fetchTtml(eligibleId, { signal: params.signal });
    if (!fetched.ok) {
      return { upgraded: false, lyric: null, source: 'default', reason: fetched.reason };
    }
    if (params.signal?.aborted) {
      return { upgraded: false, lyric: null, source: 'default', reason: 'aborted' };
    }
    const songDurationMs = Number(
      params.song?.dt || params.song?.duration || params.song?.song?.duration || 0
    );
    const upgrade = evaluateAmllLyricUpgrade(fetched.raw, params.baseLyric, {
      songDurationMs,
      domParserFactory: this.domParserFactory
    });
    if (!upgrade.upgraded || !upgrade.lyric) {
      return { upgraded: false, lyric: null, source: 'default', reason: upgrade.reason };
    }
    return { upgraded: true, lyric: upgrade.lyric, source: 'amll' };
  }
}

export const amllLyricsService = new AmllLyricsService();
