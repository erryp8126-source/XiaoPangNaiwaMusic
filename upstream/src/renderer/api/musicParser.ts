import { cloneDeep } from 'lodash';

import { musicDB } from '@/hooks/musicDB';
import { fetchAndroidExhaustedPyncmdPrefetch } from '@/services/androidLocalPrefetch';
import {
  PLAYBACK_MAX_CONCURRENT_SOURCES,
  PLAYBACK_PROBE_TIMEOUT_MS,
  playbackSourceCoordinator,
  type ResolvedCandidateAudio,
  VERIFIED_PLAYBACK_URL_TTL_MS
} from '@/services/playbackSourceCoordinator';
import { SongSourceConfigManager } from '@/services/SongSourceConfigManager';
import { useSettingsStore } from '@/store';
import { usePlatformAccountsStore } from '@/store/modules/platformAccounts';
import { isRestrictedAudioPreview } from '@/utils/audioPreview';
import {
  decodeExternalTrackId,
  extractTrackDurationMs,
  extractVerifiedQqMidFromTrack,
  formatTrackArtistsForSearch,
  isExternalSong
} from '@/utils/externalTrack';
import type { SongResult } from '@/types/music';
import { isNative } from '@/utils';
import requestMusic from '@/utils/request_music';

import type { ParsedMusicResult } from './gdmusic';
import { parseFromGDMusic } from './gdmusic';
import { LxMusicStrategy } from './lxMusicStrategy';
import { parseFromCustomApi } from './parseFromCustomApi';
import { resolveQqBoundUnblockUrl } from './platformBind';

const { saveData, getData, deleteData } = musicDB;

/**
 * 音乐解析结果接口
 */
export interface MusicParseResult {
  data: {
    code: number;
    message: string;
    data?: {
      url: string;
      freeTrialInfo?: unknown;
      time?: number;
      dt?: number;
      [key: string]: any;
    };
  };
}

/**
 * 缓存配置
 */
const CACHE_CONFIG = {
  // 验证通过的音乐URL短TTL缓存：4分钟（3–5分钟窗口，防止CDN签名地址过期）
  MUSIC_URL_CACHE_TIME: VERIFIED_PLAYBACK_URL_TTL_MS,
  // 失败缓存时间：1分钟（减少到 1 分钟以便更快恢复）
  FAILED_CACHE_TIME: 1 * 60 * 1000,
  // 重试配置
  MAX_RETRY_COUNT: 1,
  RETRY_DELAY: 450
};

/**
 * 内存失败缓存（替代 IndexedDB，更轻量且应用重启后自动失效）
 */
const failedCacheMap = new Map<string, number>();

const QQ_BOUND_FAILED_PREFIX = 'qq-bound:g';

function isNonCacheableQqBoundResult(result: MusicParseResult | null | undefined): boolean {
  const payload = result?.data?.data;
  if (!payload || typeof payload !== 'object') return false;
  return (
    payload.platform === 'qq-bound' ||
    payload._strategy === 'qq-bound' ||
    payload.source === 'qq-bound'
  );
}

function readQqStoreGeneration(store: any): number {
  const raw = store?.qqBindGeneration;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (raw && typeof raw === 'object' && typeof raw.value === 'number' && Number.isFinite(raw.value)) {
    return raw.value;
  }
  return 0;
}

/**
 * 区分已绑定 QQ 解析的暂时性故障（超时/取消/401 失效/网络/429/5xx）与真实无源未命中。
 * 暂时性故障不得写入歌曲级负缓存，避免阻断同账号或切换账号后的正常重试。
 */
export function isTransientQqBoundFailure(errorOrResp: unknown): boolean {
  if (!errorOrResp || typeof errorOrResp !== 'object') return false;
  const obj = errorOrResp as any;
  const respData = obj.response?.data ?? obj.data;
  const status = Number(obj.response?.status ?? obj.status ?? 0);
  const dataCode = Number(respData?.code ?? 0);

  if (
    Boolean(obj.isCancelled) ||
    Boolean(respData?.cancelled) ||
    Boolean(respData?.authExpired) ||
    status === 401 ||
    status === 408 ||
    status === 429 ||
    status === 499 ||
    status >= 500 ||
    dataCode === 401 ||
    dataCode === 408 ||
    dataCode === 429 ||
    dataCode === 499 ||
    dataCode >= 500
  ) {
    return true;
  }

  const name = typeof obj.name === 'string' ? obj.name : '';
  const code = typeof obj.code === 'string' ? obj.code : '';
  if (
    name === 'AbortError' ||
    name === 'CanceledError' ||
    name === 'PlaybackCancelledError' ||
    name === 'TimeoutError' ||
    /^(?:ERR_CANCELED|ABORT_ERR|ETIMEDOUT|ECONNABORTED|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ERR_NETWORK|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)$/i.test(
      code
    )
  ) {
    return true;
  }

  const msg = typeof obj.message === 'string' ? obj.message : '';
  return /timeout|timed out|network error|aborted|canceled|cancelled|ECONN|ENOTFOUND|status code (401|408|429|5\d\d)/i.test(
    msg
  );
}

/**
 * 缓存管理器
 */
export class CacheManager {
  /**
   * 获取缓存的音乐URL
   */
  static async getCachedMusicUrl(
    id: number | string,
    musicSources?: string[]
  ): Promise<MusicParseResult | null> {
    if (typeof id === 'number' && !Number.isFinite(id)) return null;
    try {
      const cached = await getData('music_url_cache', id as any);
      if (isNonCacheableQqBoundResult(cached?.data)) {
        await deleteData('music_url_cache', id as any);
        return null;
      }
      if (
        cached?.createTime &&
        Date.now() - cached.createTime < CACHE_CONFIG.MUSIC_URL_CACHE_TIME
      ) {
        // 检查缓存的音源配置是否与当前配置一致（仅比较排序后的浅拷贝，不原地修改调用方的音源顺序）
        const cachedSources = Array.isArray(cached.musicSources) ? cached.musicSources : [];
        const currentSources = Array.isArray(musicSources) ? musicSources : [];

        // 如果音源配置不一致，清除缓存
        if (
          JSON.stringify([...cachedSources].sort()) !== JSON.stringify([...currentSources].sort())
        ) {
          console.log(`音源配置已变更，清除歌曲 ${id} 的缓存`);
          await deleteData('music_url_cache', id);
          return null;
        }

        console.log(`使用缓存的音乐URL: ${id}`);
        return cached.data;
      }
      // 清理过期缓存
      if (cached) {
        await deleteData('music_url_cache', id);
      }
    } catch (error) {
      console.warn('获取缓存失败:', error);
    }
    return null;
  }

  /**
   * 缓存音乐URL
   */
  static async setCachedMusicUrl(
    id: number | string,
    result: MusicParseResult,
    musicSources?: string[]
  ): Promise<void> {
    if (typeof id === 'number' && !Number.isFinite(id)) return;
    // 私有绑定账号解析地址严禁持久化写入 IndexedDB，防止解绑/换号后跨账号串用或 URL 泄露
    if (isNonCacheableQqBoundResult(result)) return;
    try {
      // 深度克隆数据，确保可以被 IndexedDB 存储
      await saveData('music_url_cache', {
        id: id as any,
        data: cloneDeep(result),
        musicSources: cloneDeep(musicSources || []),
        createTime: Date.now()
      });
      console.log(`缓存音乐URL成功: ${id}`);
    } catch (error) {
      console.error('缓存音乐URL失败:', error);
    }
  }

  /**
   * 检查是否在失败缓存期内（使用内存缓存）
   */
  static isInFailedCache(id: number | string, strategyName: string): boolean {
    const cacheKey = `${id}_${strategyName}`;
    const cachedTime = failedCacheMap.get(cacheKey);
    if (cachedTime && Date.now() - cachedTime < CACHE_CONFIG.FAILED_CACHE_TIME) {
      console.log(`策略 ${strategyName} 在失败缓存期内，跳过`);
      return true;
    }
    // 清理过期缓存
    if (cachedTime) {
      failedCacheMap.delete(cacheKey);
    }
    return false;
  }

  /**
   * 添加失败缓存（使用内存缓存）
   */
  static addFailedCache(id: number | string, strategyName: string): void {
    const cacheKey = `${id}_${strategyName}`;
    failedCacheMap.set(cacheKey, Date.now());
    console.log(
      `添加失败缓存成功: ${strategyName} (缓存时间: ${CACHE_CONFIG.FAILED_CACHE_TIME / 1000}秒)`
    );
  }

  /**
   * 清理过期绑定代次的 qq-bound 内存失败缓存（仅含数字代次键，不含凭据/账号/URL）
   */
  static pruneStaleQqBoundFailedCache(activeStrategyKey: string): void {
    const activeSuffix = `_${activeStrategyKey}`;
    const keysToDelete: string[] = [];
    failedCacheMap.forEach((_, key) => {
      if (key.includes(`_${QQ_BOUND_FAILED_PREFIX}`) && !key.endsWith(activeSuffix)) {
        keysToDelete.push(key);
      }
    });
    keysToDelete.forEach((key) => failedCacheMap.delete(key));
  }

  /**
   * 清除指定歌曲的失败缓存
   */
  static clearFailedCache(id: number | string): void {
    const keysToDelete: string[] = [];
    failedCacheMap.forEach((_, key) => {
      if (key.startsWith(`${id}_`)) {
        keysToDelete.push(key);
      }
    });
    keysToDelete.forEach((key) => failedCacheMap.delete(key));
    if (keysToDelete.length > 0) {
      console.log(`清除歌曲 ${id} 的失败缓存: ${keysToDelete.length} 项`);
    }
  }

  /**
   * 清除指定歌曲的所有缓存
   */
  static async clearMusicCache(id: number | string): Promise<void> {
    try {
      // 清除URL缓存
      await deleteData('music_url_cache', id as any);
      console.log(`清除歌曲 ${id} 的URL缓存`);

      // 清除失败缓存 - 同时清理内存失败缓存与历史 IndexedDB 记录
      CacheManager.clearFailedCache(id);
      const strategies = ['lxMusic', 'custom', 'gdmusic', 'unblockMusic'];
      for (const strategy of strategies) {
        const cacheKey = `${id}_${strategy}`;
        try {
          await deleteData('music_failed_cache', cacheKey);
        } catch {
          // 忽略删除不存在缓存的错误
        }
      }
      console.log(`清除歌曲 ${id} 的失败缓存`);
    } catch (error) {
      console.error('清除缓存失败:', error);
    }
  }
}

/**
 * 重试工具
 */
class RetryHelper {
  /**
   * 带重试的异步执行
   */
  static async withRetry<T>(
    fn: () => Promise<T>,
    maxRetries = CACHE_CONFIG.MAX_RETRY_COUNT,
    delay = CACHE_CONFIG.RETRY_DELAY
  ): Promise<T> {
    let lastError: Error;

    for (let i = 0; i <= maxRetries; i++) {
      try {
        return await fn();
      } catch (error) {
        lastError = error as Error;
        if (i < maxRetries) {
          console.log(`重试第 ${i + 1} 次，延迟 ${delay}ms`);
          await new Promise((resolve) => setTimeout(resolve, delay));
          delay *= 2; // 指数退避
        }
      }
    }

    throw lastError!;
  }
}

/**
 * 从GD音乐台获取音频URL
 * @param id 歌曲ID
 * @param data 歌曲数据
 * @returns 解析结果，失败时返回null
 */
const getGDMusicAudio = async (
  id: number | string,
  data: SongResult
): Promise<ParsedMusicResult | null> => {
  try {
    const gdResult = await parseFromGDMusic(id as any, data, '999');
    if (gdResult) {
      return gdResult;
    }
  } catch (error) {
    console.error('GD音乐台解析失败:', error);
  }
  return null;
};

/**
 * 使用unblockMusic解析音频URL
 * @param id 歌曲ID
 * @param data 歌曲数据
 * @param sources 音源列表
 * @returns 解析结果
 */
const getUnblockMusicAudio = (id: number | string, data: SongResult, sources: any[]) => {
  const filteredSources = sources.filter((source) => source !== 'gdmusic');
  console.log(`使用unblockMusic解析，音源:`, filteredSources);
  return window.api.unblockMusic(id as any, cloneDeep(data), cloneDeep(filteredSources));
};

/**
 * 统一的解析结果适配器
 */
const adaptParseResult = (result: any): MusicParseResult | null => {
  if (!result) return null;

  // 如果已经是标准格式
  if (result.data?.code !== undefined && result.data?.message !== undefined) {
    return result;
  }

  // 适配GD音乐台的返回格式
  if (result.data?.data?.url) {
    return {
      data: {
        code: 200,
        message: 'success',
        data: {
          url: result.data.data.url,
          ...result.data.data
        }
      }
    };
  }

  // 适配其他格式
  if (result.url) {
    return {
      data: {
        code: 200,
        message: 'success',
        data: {
          url: result.url,
          ...result
        }
      }
    };
  }

  return null;
};

/**
 * 音源解析策略接口
 */
interface MusicSourceStrategy {
  name: string;
  priority: number;
  canHandle: (sources: string[], settingsStore?: any) => boolean;
  parse: (
    id: number | string,
    data: SongResult,
    quality?: string,
    sources?: string[]
  ) => Promise<MusicParseResult | null>;
}

export const buildUnblockQueryParams = (id: number | string, data: SongResult) => {
  const artistName = formatTrackArtistsForSearch(data);
  const decoded = decodeExternalTrackId(id);
  const externalSource = data?.externalTrack?.provider || decoded?.provider || '';
  const externalId = data?.externalTrack?.trackId || decoded?.rawId || '';
  const dt = extractTrackDurationMs(data);
  return {
    id: String(id),
    name: (data as any)?.name || '',
    artist: artistName,
    ...(dt > 0 ? { dt } : {}),
    ...(externalSource ? { externalSource } : {}),
    ...(externalId ? { externalId } : {})
  };
};

export async function probeAudioUrlViaBackend(
  url: string,
  options: {
    expectedDurationMs?: number;
    bitrateBps?: number;
    signal?: AbortSignal;
    timeoutMs?: number;
    verifyPlayingOnTimeout?: () => Promise<boolean>;
  } = {}
): Promise<boolean> {
  if (!url || !/^https?:\/\//i.test(url)) return false;
  if (options.signal?.aborted) return false;
  try {
    const timeoutMs = window.electron ? 4400 : Math.max(
      800,
      Math.min(2200, (Number(options.timeoutMs) || PLAYBACK_PROBE_TIMEOUT_MS) + 250)
    );
    const resp = await requestMusic.get<any>('/music/probe', {
      params: {
        url,
        ...(options.expectedDurationMs && options.expectedDurationMs > 0
          ? { dt: Math.round(options.expectedDurationMs) }
          : {}),
        ...(options.bitrateBps && options.bitrateBps > 0
          ? { br: Math.round(options.bitrateBps) }
          : {})
      },
      signal: options.signal,
      timeout: timeoutMs
    });
    if (resp?.data?.ok === true) return true;
    if (resp?.data?.reason === 'timeout' && !options.signal?.aborted) {
      return options.verifyPlayingOnTimeout?.() ?? false;
    }
    return false;
  } catch (error) {
    if ((error as { code?: string })?.code === 'ECONNABORTED' && !options.signal?.aborted) {
      return options.verifyPlayingOnTimeout?.() ?? false;
    }
    return false;
  }
}

export async function resolveSingleUnblockSource(
  id: number | string,
  data: SongResult,
  sourceKey: string,
  options: {
    signal?: AbortSignal;
    skipProbe?: boolean;
    forceRefresh?: boolean;
    timeoutMs?: number;
    allowHardRejectExtension?: boolean;
    gdAutoYield?: boolean;
    autoPrefetchReuse?: boolean;
    kugouAutoStdFallback?: boolean;
    markNeutralSkip?: () => void;
  } = {}
): Promise<ResolvedCandidateAudio | null> {
  if (options.signal?.aborted) return null;
  try {
    const baseParams = buildUnblockQueryParams(id, data);
    const resp = await requestMusic.get<any>('/music', {
      params: {
        ...baseParams,
        sources: sourceKey,
        ...(options.skipProbe ? { skipProbe: '1' } : {}),
        ...(options.forceRefresh ? { refresh: '1' } : {}),
        ...(sourceKey === 'kuwo' && options.allowHardRejectExtension ? { kuwoAutoExtend: '1' } : {}),
        ...(options.gdAutoYield && (sourceKey === 'pyncmd' || sourceKey === 'gdmusic')
          ? { gdAutoYield: '1' }
          : {}),
        ...(options.autoPrefetchReuse &&
        !options.forceRefresh &&
        (sourceKey === 'migu' || sourceKey === 'kuwo')
          ? { autoPrefetchReuse: '1' }
          : {}),
        ...(options.kugouAutoStdFallback &&
        !options.forceRefresh &&
        sourceKey === 'kugou'
          ? { kugouAutoStdFallback: '1' }
          : {})
      },
      signal: options.signal,
      timeout: options.timeoutMs ?? (options.skipProbe ? 4500 : 6200)
    });
    if (resp?.data?.reason === 'cooled_skipped' && !options.signal?.aborted) {
      options.markNeutralSkip?.();
      return null;
    }
    if (resp?.data?.reason === 'timeout' && !options.signal?.aborted) {
      throw new Error('Playback source timeout');
    }
    if (resp?.data?.reason === 'network_error' && resp.data.code === 503 && !options.signal?.aborted) {
      throw Object.assign(new Error('Audio network request failed'), { code: 'ERR_AUDIO_NETWORK' });
    }
    const resolved = resp?.data?.data;
    if (!resolved?.url || typeof resolved.url !== 'string') {
      return null;
    }
    return {
      url: resolved.url,
      source: resolved.source || resolved.platform || sourceKey,
      strategy: 'unblockMusic',
      platform: resolved.platform || sourceKey,
      br: Number(resolved.br) || 320000,
      size: Number(resolved.size) || 0,
      verified: Boolean(resolved.verified)
    };
  } catch (error) {
    if (options.timeoutMs && !options.signal?.aborted) throw error;
    return null;
  }
}

export async function consumeAndroidExhaustedPyncmdPrefetch(
  id: number | string,
  data: SongResult,
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {}
): Promise<ResolvedCandidateAudio | null> {
  if (options.signal?.aborted) return null;
  const cleanId = String(id ?? '').trim();
  if (!cleanId || !/^\d+$/.test(cleanId)) return null;
  try {
    const baseParams = buildUnblockQueryParams(cleanId, data);
    const name = String(baseParams?.name ?? '').trim();
    const artist = String(baseParams?.artist ?? '').trim();
    const dt = Number(baseParams?.dt ?? 0);
    if (
      baseParams.externalSource ||
      baseParams.externalId ||
      !name ||
      !artist ||
      !Number.isFinite(dt) ||
      dt <= 0
    ) {
      return null;
    }
    return await fetchAndroidExhaustedPyncmdPrefetch(
      {
        id: cleanId,
        name,
        artist,
        dt,
        source: typeof data?.source === 'string' ? data.source : undefined
      },
      options
    );
  } catch {
    return null;
  }
}

/**
 * 自定义API解析策略
 */
class CustomApiStrategy implements MusicSourceStrategy {
  name = 'custom';
  priority = 1;

  canHandle(sources: string[], settingsStore?: any): boolean {
    return sources.includes('custom') && Boolean(settingsStore?.setData?.customApiPlugin);
  }

  async parse(id: number | string, data: SongResult, quality = 'higher'): Promise<MusicParseResult | null> {
    // 检查失败缓存
    if (CacheManager.isInFailedCache(id, this.name)) {
      return null;
    }

    try {
      console.log('尝试使用自定义API解析...');
      const result = await RetryHelper.withRetry(async () => {
        return await parseFromCustomApi(id as any, data, quality);
      });

      const adaptedResult = adaptParseResult(result);
      if (adaptedResult?.data?.data?.url) {
        console.log('自定义API解析成功');
        return adaptedResult;
      }

      // 解析失败，添加失败缓存
      CacheManager.addFailedCache(id, this.name);
      return null;
    } catch (error) {
      console.error('自定义API解析失败:', error);
      CacheManager.addFailedCache(id, this.name);
      return null;
    }
  }
}

/**
 * GD音乐台解析策略
 */
class GDMusicStrategy implements MusicSourceStrategy {
  name = 'gdmusic';
  priority = 3;

  canHandle(sources: string[]): boolean {
    return sources.includes('gdmusic');
  }

  async parse(id: number | string, data: SongResult): Promise<MusicParseResult | null> {
    // 检查失败缓存
    if (CacheManager.isInFailedCache(id, this.name)) {
      return null;
    }

    try {
      console.log('尝试使用GD音乐台解析...');
      const result = await RetryHelper.withRetry(async () => {
        return await getGDMusicAudio(id, data);
      });

      const adaptedResult = adaptParseResult(result);
      if (adaptedResult?.data?.data?.url) {
        console.log('GD音乐台解析成功');
        return adaptedResult;
      }

      // 解析失败，添加失败缓存
      CacheManager.addFailedCache(id, this.name);
      return null;
    } catch (error) {
      console.error('GD音乐台解析失败:', error);
      CacheManager.addFailedCache(id, this.name);
      return null;
    }
  }
}

/**
 * UnblockMusic解析策略（含 pyncmd 网易云精准 ID 无损解析 + 酷我/酷狗/咪咕，优先级高于泛搜索 GDMusic）
 */
class UnblockMusicStrategy implements MusicSourceStrategy {
  name = 'unblockMusic';
  priority = 2;

  canHandle(sources: string[]): boolean {
    const unblockSources = sources.filter(
      (source) => !['custom', 'gdmusic', 'lxMusic'].includes(source)
    );
    return unblockSources.length > 0;
  }

  async parse(
    id: number | string,
    data: SongResult,
    _quality?: string,
    sources?: string[]
  ): Promise<MusicParseResult | null> {
    // 检查失败缓存
    if (CacheManager.isInFailedCache(id, this.name)) {
      return null;
    }

    try {
      const unblockSources = (sources || []).filter(
        (source) => !['custom', 'gdmusic', 'lxMusic'].includes(source)
      );
      console.log('尝试使用UnblockMusic解析:', unblockSources);

      const result = await RetryHelper.withRetry(async () => {
        return await getUnblockMusicAudio(id, data, unblockSources);
      });

      const adaptedResult = adaptParseResult(result);
      if (adaptedResult?.data?.data?.url) {
        console.log('UnblockMusic解析成功');
        return adaptedResult;
      }

      // 解析失败，添加失败缓存
      CacheManager.addFailedCache(id, this.name);
      return null;
    } catch (error) {
      console.error('UnblockMusic解析失败:', error);
      CacheManager.addFailedCache(id, this.name);
      return null;
    }
  }
}

/**
 * 已绑定 QQ 音乐账号优先解析策略（仅使用 SecureCredentialStore/Keychain 或会话内存托管凭据）
 */
export class BoundQqMusicStrategy implements MusicSourceStrategy {
  name = 'qq-bound';
  priority = 1.5;

  canHandle(): boolean {
    try {
      const store = usePlatformAccountsStore();
      return Boolean(store.isQqBound && String(store.getQqCookie?.() || '').trim());
    } catch {
      return false;
    }
  }

  async parse(id: number | string, data: SongResult): Promise<MusicParseResult | null> {
    let store: any;
    let cookieAtStart = '';
    try {
      store = usePlatformAccountsStore();
      cookieAtStart = String(store?.getQqCookie?.() || '').trim();
    } catch {
      return null;
    }
    if (!store?.isQqBound || !cookieAtStart) return null;

    const coordGenAtStart = playbackSourceCoordinator.getQqBindingGeneration();
    const storeGenAtStart = readQqStoreGeneration(store);
    const failedScopeKey = `${QQ_BOUND_FAILED_PREFIX}${coordGenAtStart}_${storeGenAtStart}`;
    CacheManager.pruneStaleQqBoundFailedCache(failedScopeKey);
    if (CacheManager.isInFailedCache(id, failedScopeKey)) {
      return null;
    }

    const isSameActiveQqBinding = (): boolean => {
      try {
        const currentStore = usePlatformAccountsStore();
        if (!currentStore?.isQqBound) return false;
        const currentCookie = String(currentStore.getQqCookie?.() || '').trim();
        if (!currentCookie || currentCookie !== cookieAtStart) return false;
        if (readQqStoreGeneration(currentStore) !== storeGenAtStart) return false;
        if (playbackSourceCoordinator.getQqBindingGeneration() !== coordGenAtStart) return false;
        return true;
      } catch {
        return false;
      }
    };

    try {
      const artist = formatTrackArtistsForSearch(data);
      const qqMid = extractVerifiedQqMidFromTrack(data);
      const dt = extractTrackDurationMs(data);
      if (!data?.name && !qqMid) return null;
      const resp = await resolveQqBoundUnblockUrl({
        name: String(data?.name || ''),
        artist,
        dt,
        ...(qqMid ? { mid: qqMid } : {}),
        cookie: cookieAtStart
      });
      // await 之后强制重检当前绑定状态与代次，防止解绑/换号/再绑后旧结果晚到污染播放或缓存
      if (!isSameActiveQqBinding()) {
        return null;
      }
      if (isTransientQqBoundFailure(resp)) {
        return null;
      }
      const qData = resp?.data?.data;
      const resolvedUrl = qData?.url;
      if (resolvedUrl && !isRestrictedAudioPreview(qData, dt)) {
        return {
          data: {
            code: 200,
            message: 'success',
            data: {
              ...qData,
              url: resolvedUrl,
              platform: 'qq-bound',
              _strategy: 'qq-bound'
            }
          }
        };
      }
      if (resolvedUrl) {
        // 试听/预览片段直接拒绝，不作为有效播放源也不误写入持久化
        return null;
      }
      CacheManager.addFailedCache(id, failedScopeKey);
      return null;
    } catch (error) {
      if (!isSameActiveQqBinding()) {
        return null;
      }
      if (isTransientQqBoundFailure(error)) {
        return null;
      }
      CacheManager.addFailedCache(id, failedScopeKey);
      return null;
    }
  }
}

/**
 * 音源策略工厂
 */
class MusicSourceStrategyFactory {
  private static strategies: MusicSourceStrategy[] = [
    new LxMusicStrategy(),
    new CustomApiStrategy(),
    new BoundQqMusicStrategy(),
    new GDMusicStrategy(),
    new UnblockMusicStrategy()
  ];

  /**
   * 获取可用的解析策略
   * @param sources 音源列表
   * @param settingsStore 设置存储
   * @returns 排序后的可用策略列表
   */
  static getAvailableStrategies(sources: string[], settingsStore?: any): MusicSourceStrategy[] {
    return this.strategies
      .filter((strategy) => strategy.canHandle(sources, settingsStore))
      .sort((a, b) => a.priority - b.priority);
  }
}

/**
 * 获取音源配置
 * @param id 歌曲ID
 * @param settingsStore 设置存储
 * @returns 音源列表和音质设置
 */
const getMusicConfig = (id: number | string, settingsStore?: any) => {
  let musicSources: string[] = [];
  let quality = 'higher';

  try {
    // 尝试获取歌曲自定义音源（使用 SongSourceConfigManager）
    const songConfig = SongSourceConfigManager.getConfig(id);
    if (songConfig && songConfig.sources.length > 0) {
      musicSources = songConfig.sources;
      console.log(`使用歌曲 ${id} 自定义音源:`, musicSources);
    }

    // 如果没有自定义音源，使用全局设置
    if (musicSources.length === 0) {
      musicSources = settingsStore?.setData?.enabledMusicSources || [];
      console.log('使用全局音源设置:', musicSources);
    }

    quality = settingsStore?.setData?.musicQuality || 'higher';
  } catch (error) {
    console.error('读取音源配置失败，使用默认配置:', error);
    musicSources = [];
    quality = 'higher';
  }

  return { musicSources, quality };
};

/**
 * 音乐解析器主类
 */
export class MusicParser {
  /**
   * 解析音乐URL
   * @param id 歌曲ID
   * @param data 歌曲数据
   * @returns 解析结果
   */
  static async parseMusic(id: number | string, data: SongResult): Promise<MusicParseResult> {
    const startTime = performance.now();
    const expectedMs = extractTrackDurationMs(data);
    const unblockParams = buildUnblockQueryParams(id, data);
    const isNumericNeteaseId = /^\d+$/.test(String(id || '').trim());
    const isPreview = (result: MusicParseResult) =>
      isRestrictedAudioPreview(result?.data?.data, expectedMs);
    const withoutPreview = (result: MusicParseResult): MusicParseResult =>
      isPreview(result) ? { data: { code: 404, message: '音源只提供试听片段' } } : result;

    try {
      // 非桌面/原生安卓环境：若已绑定 QQ 音乐则优先尝试授权解析，否则使用云端音源解析接口
      if (!isNative) {
        const boundStrategy = new BoundQqMusicStrategy();
        if (boundStrategy.canHandle()) {
          const boundRes = await boundStrategy.parse(id, data);
          if (boundRes?.data?.data?.url && !isPreview(boundRes)) {
            return boundRes;
          }
        }
        return withoutPreview(await requestMusic.get<any>('/music', { params: unblockParams }));
      }

      // 获取设置存储
      let settingsStore: any;
      try {
        settingsStore = useSettingsStore();
      } catch (error) {
        console.error('无法获取设置存储，使用后备方案:', error);
        return withoutPreview(await requestMusic.get<any>('/music', { params: unblockParams }));
      }

      // 获取音源配置（非网易云数字 ID 自动剔除 pyncmd 避免无效查询）
      const rawConfig = getMusicConfig(id, settingsStore);
      const quality = rawConfig.quality;
      const musicSources = isNumericNeteaseId && !isExternalSong(data)
        ? rawConfig.musicSources
        : rawConfig.musicSources.filter((s) => s !== 'pyncmd');

      // 检查缓存（传入音源配置用于验证缓存有效性）
      console.log(`检查歌曲 ${id} 的缓存...`);
      const cachedResult = await CacheManager.getCachedMusicUrl(id, musicSources);
      if (cachedResult && !isPreview(cachedResult)) {
        const endTime = performance.now();
        console.log(`✅ 命中缓存，歌曲 ${id}，耗时: ${(endTime - startTime).toFixed(2)}ms`);
        return cachedResult;
      }
      console.log(`❌ 未命中缓存，歌曲 ${id}，开始解析...`);

      // 检查音乐解析功能是否启用
      if (!settingsStore?.setData?.enableMusicUnblock) {
        console.log('音乐解析功能已禁用');
        return {
          data: {
            code: 404,
            message: '音乐解析功能已禁用',
            data: undefined
          }
        };
      }

      if (musicSources.length === 0) {
        console.warn('没有配置可用的音源，使用后备方案');
        return withoutPreview(await requestMusic.get<any>('/music', { params: unblockParams }));
      }

      // 获取可用的解析策略
      const availableStrategies = MusicSourceStrategyFactory.getAvailableStrategies(
        musicSources,
        settingsStore
      );

      if (availableStrategies.length === 0) {
        console.warn('没有可用的解析策略，使用后备方案');
        return withoutPreview(await requestMusic.get<any>('/music', { params: unblockParams }));
      }

      console.log(
        `开始解析歌曲 ${id}，可用策略:`,
        availableStrategies.map((s) => s.name)
      );

      // 最多同时向 2 个策略竞速取地址，先拿到有效地址即刻采用
      const raceStrategies = async (): Promise<{ strategyName: string; result: MusicParseResult } | null> => {
        return new Promise((resolve) => {
          let settled = false;
          let nextIdx = 0;
          let inFlight = 0;

          const pump = () => {
            if (settled) return;
            while (!settled && inFlight < PLAYBACK_MAX_CONCURRENT_SOURCES && nextIdx < availableStrategies.length) {
              const strategy = availableStrategies[nextIdx++]!;
              inFlight++;
              Promise.resolve()
                .then(() => strategy.parse(id, data, quality, musicSources))
                .then((res) => {
                  inFlight--;
                  if (settled) return;
                  if (res?.data?.data?.url && !isPreview(res)) {
                    settled = true;
                    resolve({ strategyName: strategy.name, result: res });
                    return;
                  }
                  if (nextIdx < availableStrategies.length) {
                    pump();
                  } else if (inFlight === 0) {
                    settled = true;
                    resolve(null);
                  }
                })
                .catch((error) => {
                  inFlight--;
                  if (settled) return;
                  console.error(`策略 ${strategy.name} 解析异常:`, error);
                  if (nextIdx < availableStrategies.length) {
                    pump();
                  } else if (inFlight === 0) {
                    settled = true;
                    resolve(null);
                  }
                });
            }
            if (!settled && inFlight === 0 && nextIdx >= availableStrategies.length) {
              settled = true;
              resolve(null);
            }
          };

          pump();
        });
      };

      const winner = await raceStrategies();
      if (winner) {
        winner.result.data.data!._strategy = winner.result.data.data!._strategy || winner.strategyName;
        const endTime = performance.now();
        console.log(
          `解析成功，使用策略: ${winner.strategyName}，耗时: ${(endTime - startTime).toFixed(2)}ms`
        );
        if (winner.strategyName !== 'qq-bound' && !isNonCacheableQqBoundResult(winner.result)) {
          await CacheManager.setCachedMusicUrl(id, winner.result, musicSources);
        }
        return winner.result;
      }

      console.warn('所有解析策略都失败了，使用后备方案');
    } catch (error) {
      console.error('MusicParser.parseMusic 执行异常，使用后备方案:', error);
    }

    // 后备方案：使用API请求
    try {
      console.log('使用后备方案：API请求');
      const result = withoutPreview(await requestMusic.get<any>('/music', { params: unblockParams }));

      // 如果后备方案成功，也进行缓存
      if (result?.data?.data?.url) {
        result.data.data._strategy = result.data.data._strategy || 'unblockMusic';
        console.log('后备方案成功，缓存结果');
        await CacheManager.setCachedMusicUrl(id, result, []);
      }

      return result;
    } catch (apiError) {
      console.error('API请求也失败了:', apiError);
      const endTime = performance.now();
      console.log(`总耗时: ${(endTime - startTime).toFixed(2)}ms`);
      return {
        data: {
          code: 500,
          message: '所有解析方式都失败了',
          data: undefined
        }
      };
    }
  }
}
