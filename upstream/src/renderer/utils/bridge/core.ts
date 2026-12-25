import type {
  AndroidServerConfig,
  AudioCacheLimitUpdateResult,
  FloatingLyricStyleConfig,
  HapticStyle,
  NativeCapabilities,
  NativeEventListener,
  NativeQqWebLoginResult
} from './types';

export const isAndroid = (): boolean => {
  return typeof window !== 'undefined' && typeof window.AlgerAndroid !== 'undefined';
};

/**
 * 触发原生触觉反馈（Android HapticFeedbackConstants / iOS UIFeedbackGenerator）
 * Web / PWA 环境静默降级为无操作
 */
export function triggerHaptic(style: HapticStyle = 'light'): void {
  if (typeof window === 'undefined') return;
  try {
    window.AlgerAndroid?.triggerHaptic?.(style);
  } catch {
    // 非原生或不支持环境静默降级
  }
}

/**
 * 检测当前是否连接了外部音频输出设备（有线耳机 / 蓝牙耳机 / AirPlay / USB 音频等）
 * - Android 原生：AudioManager.getDevices(GET_DEVICES_OUTPUTS)
 * - iOS 原生：AVAudioSession.sharedInstance().currentRoute.outputs
 * - Web / 非原生环境返回 false
 */
export function isExternalAudioOutputConnected(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return Boolean(window.AlgerAndroid?.isAudioOutputExternal?.());
  } catch {
    return false;
  }
}

/**
 * 读取或设置 Android 桌面歌词在横屏时是否自动暂时隐藏（默认关闭）
 */
export function getFloatingLyricHideInLandscape(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const fn = window.AlgerAndroid?.isFloatingLyricHideInLandscape;
    return typeof fn === 'function' ? Boolean(fn.call(window.AlgerAndroid)) : false;
  } catch {
    return false;
  }
}

export function setFloatingLyricHideInLandscape(enabled: boolean): boolean {
  const next = Boolean(enabled);
  if (typeof window === 'undefined') return next;
  try {
    const fn = window.AlgerAndroid?.setFloatingLyricHideInLandscape;
    const actual = typeof fn === 'function' ? Boolean(fn.call(window.AlgerAndroid, next)) : next;
    emitAndroidEvent('floating-lyric-landscape-setting-changed', { enabled: actual });
    return actual;
  } catch {
    return next;
  }
}

const DEFAULT_FLOATING_LYRIC_STYLE: FloatingLyricStyleConfig = {
  color: '#56A8E8',
  textSizeSp: 18,
  showTranslation: true,
  locked: false
};

export function getFloatingLyricStyle(): FloatingLyricStyleConfig {
  if (typeof window === 'undefined') return { ...DEFAULT_FLOATING_LYRIC_STYLE };
  try {
    const raw = window.AlgerAndroid?.getFloatingLyricStyle?.();
    if (!raw) return { ...DEFAULT_FLOATING_LYRIC_STYLE };
    const parsed = JSON.parse(raw);
    return {
      color: typeof parsed?.color === 'string' && parsed.color ? parsed.color : '#56A8E8',
      textSizeSp: Number(parsed?.textSizeSp) || 18,
      showTranslation: parsed?.showTranslation !== false,
      locked: Boolean(parsed?.locked)
    };
  } catch {
    return { ...DEFAULT_FLOATING_LYRIC_STYLE };
  }
}

export function setFloatingLyricStyle(
  patch: Partial<Pick<FloatingLyricStyleConfig, 'color' | 'textSizeSp' | 'showTranslation'>>
): FloatingLyricStyleConfig {
  const fallback = getFloatingLyricStyle();
  if (typeof window === 'undefined') return { ...fallback, ...patch };
  try {
    const fn = window.AlgerAndroid?.setFloatingLyricStyle;
    if (typeof fn !== 'function') return { ...fallback, ...patch };
    const raw = fn.call(window.AlgerAndroid, JSON.stringify(patch || {}));
    if (!raw) return { ...fallback, ...patch };
    const parsed = JSON.parse(raw);
    return {
      color: typeof parsed?.color === 'string' && parsed.color ? parsed.color : fallback.color,
      textSizeSp: Number(parsed?.textSizeSp) || fallback.textSizeSp,
      showTranslation:
        parsed?.showTranslation !== undefined ? Boolean(parsed.showTranslation) : fallback.showTranslation,
      locked: Boolean(parsed?.locked)
    };
  } catch {
    return { ...fallback, ...patch };
  }
}

/**
 * 读取或设置 Android 蓝牙耳机/车机重新连接时自动续播（默认关闭）
 */
export function getAutoResumeOnBluetoothConnect(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const fn = window.AlgerAndroid?.isAutoResumeOnBluetoothConnect;
    return typeof fn === 'function' ? Boolean(fn.call(window.AlgerAndroid)) : false;
  } catch {
    return false;
  }
}

export function setAutoResumeOnBluetoothConnect(enabled: boolean): boolean {
  const next = Boolean(enabled);
  if (typeof window === 'undefined') return next;
  try {
    const fn = window.AlgerAndroid?.setAutoResumeOnBluetoothConnect;
    return typeof fn === 'function' ? Boolean(fn.call(window.AlgerAndroid, next)) : next;
  } catch {
    return false;
  }
}

/**
 * 读取或清空 Android 最近一次未捕获崩溃日志（已脱敏且限制最大 16 KB）
 */
export function getNativeLastCrashLog(): string {
  if (typeof window === 'undefined') return '';
  try {
    return String(window.AlgerAndroid?.getLastCrashLog?.() || '');
  } catch {
    return '';
  }
}

export function clearNativeLastCrashLog(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return Boolean(window.AlgerAndroid?.clearLastCrashLog?.());
  } catch {
    return false;
  }
}

export function isDesktopSecureSecretAvailable(): boolean {
  if (typeof window === 'undefined' || isAndroid()) return false;
  try {
    const api = (window as any).api;
    return typeof api?.isSecureStorageAvailable === 'function' && Boolean(api.isSecureStorageAvailable());
  } catch {
    return false;
  }
}

export function hasNativeSecretStore(): boolean {
  return isAndroid() || isDesktopSecureSecretAvailable();
}

export function nativeSecureSetSecret(key: string, value: string): boolean {
  if (typeof window === 'undefined' || !key) return false;
  try {
    if (typeof window.AlgerAndroid?.secureSetSecret === 'function') {
      return Boolean(window.AlgerAndroid.secureSetSecret(key, value));
    }
    if (isDesktopSecureSecretAvailable()) {
      return Boolean((window as any).api?.secureSetSecretSync?.(key, value));
    }
    return false;
  } catch {
    return false;
  }
}

export function nativeSecureGetSecret(key: string): string {
  if (typeof window === 'undefined' || !key) return '';
  try {
    if (typeof window.AlgerAndroid?.secureGetSecret === 'function') {
      return String(window.AlgerAndroid.secureGetSecret(key) || '');
    }
    if (isDesktopSecureSecretAvailable()) {
      return String((window as any).api?.secureGetSecretSync?.(key) || '');
    }
    return '';
  } catch {
    return '';
  }
}

export function nativeSecureRemoveSecret(key: string): boolean {
  if (typeof window === 'undefined' || !key) return false;
  try {
    if (typeof window.AlgerAndroid?.secureRemoveSecret === 'function') {
      return Boolean(window.AlgerAndroid.secureRemoveSecret(key));
    }
    if (isDesktopSecureSecretAvailable()) {
      return Boolean((window as any).api?.secureRemoveSecretSync?.(key));
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * 异步写入系统安全存储（Android Keystore / iOS Keychain / Desktop safeStorage），返回真实的原生持久化结果。
 * iOS 端直接走 async invoke 避免同步注入假 true 掩盖 Keychain 写入失败。
 */
export async function nativeSecureSetSecretAsync(key: string, value: string): Promise<boolean> {
  if (typeof window === 'undefined' || !key) return false;
  if (!isAndroid()) {
    if (isDesktopSecureSecretAvailable()) {
      try {
        return Boolean(await (window as any).api?.secureSetSecret?.(key, value));
      } catch {
        return false;
      }
    }
    return false;
  }
  if (isIOSNativeEnv()) {
    try {
      const res = await invokeAndroidAsync<boolean>('secure-set-secret', { key, value }, 10000);
      if (res === true) {
        (window as unknown as { __algerSyncIosSecretCache?: (k: string, v: string) => void })
          .__algerSyncIosSecretCache?.(key, value);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }
  try {
    const res = await invokeAndroidAsync<boolean>('secure-set-secret', { key, value }, 10000);
    if (typeof res === 'boolean') return res;
  } catch {
    // Android 同步降级
  }
  return nativeSecureSetSecret(key, value);
}

/**
 * 异步从系统安全存储（Android Keystore / iOS Keychain / Desktop safeStorage）回读真实凭据。
 */
export async function nativeSecureGetSecretAsync(key: string): Promise<string> {
  if (typeof window === 'undefined' || !key) return '';
  if (!isAndroid()) {
    if (isDesktopSecureSecretAvailable()) {
      try {
        return String((await (window as any).api?.secureGetSecret?.(key)) || '');
      } catch {
        return '';
      }
    }
    return '';
  }
  if (isIOSNativeEnv()) {
    try {
      const res = await invokeAndroidAsync<unknown>('secure-get-secret', { key }, 10000);
      if (typeof res === 'string') {
        (window as unknown as { __algerSyncIosSecretCache?: (k: string, v: string) => void })
          .__algerSyncIosSecretCache?.(key, res);
        return res;
      }
      return '';
    } catch {
      return '';
    }
  }
  try {
    const res = await invokeAndroidAsync<unknown>('secure-get-secret', { key }, 10000);
    if (typeof res === 'string') return res;
  } catch {
    // Android 同步降级
  }
  return nativeSecureGetSecret(key);
}

/**
 * 异步从系统安全存储（Android Keystore / iOS Keychain / Desktop safeStorage）删除凭据并返回真实结果。
 */
export async function nativeSecureRemoveSecretAsync(key: string): Promise<boolean> {
  if (typeof window === 'undefined' || !key) return false;
  if (!isAndroid()) {
    if (isDesktopSecureSecretAvailable()) {
      try {
        return Boolean(await (window as any).api?.secureRemoveSecret?.(key));
      } catch {
        return false;
      }
    }
    return false;
  }
  if (isIOSNativeEnv()) {
    try {
      const res = await invokeAndroidAsync<boolean>('secure-remove-secret', { key }, 10000);
      if (res === true) {
        (window as unknown as { __algerSyncIosSecretCache?: (k: string, v: string) => void })
          .__algerSyncIosSecretCache?.(key, '');
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }
  try {
    const res = await invokeAndroidAsync<boolean>('secure-remove-secret', { key }, 10000);
    if (typeof res === 'boolean') return res;
  } catch {
    // Android 同步降级
  }
  return nativeSecureRemoveSecret(key);
}

export function getNativeNeteaseCookieFromStore(): string {
  if (typeof window === 'undefined') return '';
  try {
    if (typeof window.AlgerAndroid?.getNeteaseCookieFromStore === 'function') {
      return String(window.AlgerAndroid.getNeteaseCookieFromStore() || '');
    }
    return '';
  } catch {
    return '';
  }
}

/**
 * 清空 Web/原生端持久化保存的网易云 Cookie（以及原生后台播放服务缓存的 Cookie）
 * 绝不触碰本地音乐、已下载歌曲和云同步配置
 */
export async function clearNativeNeteaseCookies(): Promise<boolean> {
  if (typeof document !== 'undefined') {
    try {
      const cookieNames = ['MUSIC_U', '__csrf', 'NMTID', 'MUSIC_SNS', 'MUSIC_R_T', 'MUSIC_A_T'];
      cookieNames.forEach((name) => {
        document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
      });
    } catch {
      // ignore
    }
  }
  if (!isAndroid()) {
    return true;
  }
  try {
    const ok = await invokeAndroidAsync<boolean>('clear-netease-cookies', {}, 4000);
    if (ok) return true;
  } catch {
    // fall through to sync bridge call
  }
  try {
    if (typeof window.AlgerAndroid?.clearNeteaseCookies === 'function') {
      return Boolean(window.AlgerAndroid.clearNeteaseCookies());
    }
  } catch {
    // ignore
  }
  return false;
}

/**
 * 查询 Android 原生 SimpleCache 是否已缓存指定曲目与音质
 */
export function isAndroidAudioCached(songId: string | number, quality: string = 'higher'): boolean {
  if (typeof window === 'undefined' || !songId) return false;
  try {
    return Boolean(window.AlgerAndroid?.isAudioCached?.(String(songId), quality || 'higher'));
  } catch {
    return false;
  }
}

export interface OfflinePlayableIdGroups {
  cachedIds: string[];
  downloadedIds: string[];
  localIds: string[];
}

/**
 * 查询原生端已缓存 / 已下载 / 本地曲目 ID 集合
 */
export async function fetchNativeOfflinePlayableIds(): Promise<OfflinePlayableIdGroups> {
  const empty: OfflinePlayableIdGroups = { cachedIds: [], downloadedIds: [], localIds: [] };
  if (!isAndroid()) return empty;
  try {
    if (typeof window.AlgerAndroid?.getOfflinePlayableIds === 'function') {
      const raw = window.AlgerAndroid.getOfflinePlayableIds();
      const parsed = JSON.parse(raw || '{}');
      return {
        cachedIds: Array.isArray(parsed.cachedIds) ? parsed.cachedIds.map(String) : [],
        downloadedIds: Array.isArray(parsed.downloadedIds) ? parsed.downloadedIds.map(String) : [],
        localIds: Array.isArray(parsed.localIds) ? parsed.localIds.map(String) : []
      };
    }
    const resp = await invokeAndroidAsync<any>('get-offline-playable-ids', {}, 8000);
    return {
      cachedIds: Array.isArray(resp?.cachedIds) ? resp.cachedIds.map(String) : [],
      downloadedIds: Array.isArray(resp?.downloadedIds) ? resp.downloadedIds.map(String) : [],
      localIds: Array.isArray(resp?.localIds) ? resp.localIds.map(String) : []
    };
  } catch {
    return empty;
  }
}

export const AUDIO_CACHE_MAX_MB_OPTIONS = [200, 500, 1024, 2048] as const;
export const DEFAULT_AUDIO_CACHE_MAX_MB = 500;

export function normalizeAudioCacheMaxMb(mb: unknown): number {
  const num = Number(mb);
  return (AUDIO_CACHE_MAX_MB_OPTIONS as readonly number[]).includes(num)
    ? num
    : DEFAULT_AUDIO_CACHE_MAX_MB;
}

export function formatAudioCacheLimitMb(mb: number): string {
  const normalized = normalizeAudioCacheMaxMb(mb);
  return normalized >= 1024 ? `${normalized / 1024} GB` : `${normalized} MB`;
}

export function getNativeAudioCacheMaxMb(): number {
  if (!isAndroid()) return DEFAULT_AUDIO_CACHE_MAX_MB;
  try {
    return normalizeAudioCacheMaxMb(window.AlgerAndroid?.getAudioCacheMaxMb?.());
  } catch {
    return DEFAULT_AUDIO_CACHE_MAX_MB;
  }
}

export function setNativeAudioCacheMaxMb(mb: number): AudioCacheLimitUpdateResult {
  const normalized = normalizeAudioCacheMaxMb(mb);
  if (!isAndroid()) {
    return {
      maxMb: normalized,
      activeMaxMb: normalized,
      requiresRestart: false
    };
  }
  try {
    const raw = window.AlgerAndroid?.setAudioCacheMaxMb?.(normalized);
    if (typeof raw === 'string' && raw.length > 0) {
      const parsed = JSON.parse(raw) as Partial<AudioCacheLimitUpdateResult>;
      const maxMb = normalizeAudioCacheMaxMb(parsed.maxMb ?? normalized);
      const activeMaxMb = normalizeAudioCacheMaxMb(parsed.activeMaxMb ?? maxMb);
      return {
        maxMb,
        activeMaxMb,
        requiresRestart: Boolean(parsed.requiresRestart)
      };
    }
  } catch {
    // ignore
  }
  return {
    maxMb: normalized,
    activeMaxMb: normalized,
    requiresRestart: false
  };
}

/**
 * 同步切歌淡入淡出与跨音源音量平滑配置到原生播放引擎
 */
export function syncNativeAudioEnhancement(config: {
  crossfadeEnabled: boolean;
  crossfadeDurationSec: number;
  volumeNormalizationEnabled: boolean;
}): void {
  if (!isAndroid()) return;
  try {
    const crossfadeMs = config.crossfadeEnabled
      ? Math.max(0, Math.min(3000, Math.round((Number(config.crossfadeDurationSec) || 0) * 1000)))
      : 0;
    window.AlgerAndroid?.audioSetAudioEnhancement?.(
      JSON.stringify({
        crossfadeMs,
        volumeNormalization: Boolean(config.volumeNormalizationEnabled)
      })
    );
  } catch {
    // ignore
  }
}

export interface FavoriteCandidateSong {
  id?: string | number | null;
  playMusicUrl?: string;
  source?: string;
  isDownloadedTrack?: boolean;
  playbackMeta?: { sourceCategory?: string; isLocal?: boolean } | null;
  externalTrack?: unknown;
}

/**
 * 判断歌曲是否支持本地收藏（含本地持久化与 E2E 云同步快照）：
 * - 外部全网曲库曲目（ext_ 开头 ID / source=external）、网易云数字 ID、B 站曲目均支持本地收藏
 * - 仅空曲目与真正的本地文件歌曲（local_ 前缀 / source=local / 未关联在线曲目的本地扫描文件）返回 false
 */
export function isLocalFavoriteSupportedSong(
  song: FavoriteCandidateSong | null | undefined
): boolean {
  if (!song || song.id === undefined || song.id === null) return false;
  const songIdStr = String(song.id).trim();
  if (!songIdStr) return false;
  if (song.source === 'local' || songIdStr.startsWith('local_')) {
    return false;
  }
  const isLocalFileUrl =
    Boolean(song.playMusicUrl?.startsWith('local://')) ||
    song.playbackMeta?.sourceCategory === 'local' ||
    Boolean(song.playbackMeta?.isLocal);
  if (isLocalFileUrl) {
    const isOnlineBackedDownload =
      songIdStr.startsWith('ext_') ||
      songIdStr.startsWith('sh_') ||
      song.source === 'selfhosted' ||
      Boolean((song as any).selfHostedTrack) ||
      Boolean(song.externalTrack) ||
      (song.isDownloadedTrack === true && /^\d+$/.test(songIdStr));
    if (!isOnlineBackedDownload) {
      return false;
    }
  }
  return true;
}

/**
 * 判断歌曲是否支持同步到网易云音乐红心歌单（调用网易云 likeSong 接口）：
 * - 必须首先支持本地收藏，且具备合法网易云正整数 ID（排除 ext_ 外部曲目、B 站曲目与本地文件歌曲）
 */
export function isNeteaseFavoriteSyncSupportedSong(
  song: FavoriteCandidateSong | null | undefined
): boolean {
  if (!isLocalFavoriteSupportedSong(song)) return false;
  const songIdStr = String(song!.id).trim();
  if (
    songIdStr.startsWith('ext_') ||
    song!.source === 'external' ||
    Boolean(song!.externalTrack) ||
    songIdStr.includes('--') ||
    /^BV[0-9A-Za-z]+/.test(songIdStr)
  ) {
    return false;
  }
  if (!/^\d+$/.test(songIdStr)) return false;
  const numericId = typeof song!.id === 'number' ? song!.id : Number(songIdStr);
  return Number.isSafeInteger(numericId) && numericId > 0;
}

export function acknowledgeNativeFavoriteAction(action: PendingNativeFavoriteAction): boolean {
  if (!action.token) return true;
  return window.AlgerAndroid?.acknowledgeFavoriteAction?.(action.songId, action.token) === true;
}

export interface PendingNativeFavoriteAction {
  token?: string;
  songId: string;
  isFavorite: boolean;
}

/**
 * 读取待处理的红心动作。旧版原生桥接只支持一次性取出。
 */
export function consumePendingNativeFavoriteActions(): PendingNativeFavoriteAction[] {
  if (!isAndroid()) return [];
  try {
    const bridge = window.AlgerAndroid;
    const raw = bridge?.peekPendingFavoriteActions?.() ?? bridge?.consumePendingFavoriteActions?.();
    if (!raw || typeof raw !== 'string') return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: PendingNativeFavoriteAction[] = [];
    for (const item of parsed) {
      const songId = String(item?.songId ?? '').trim();
      if (!songId || typeof item?.isFavorite !== 'boolean') continue;
      const token = typeof item.token === 'string' ? item.token : undefined;
      out.push({ songId, isFavorite: item.isFavorite, token });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * 同步当前歌曲的红心收藏状态到原生媒体会话（锁屏与通知栏媒体卡片）
 */
export function syncNativeMediaFavoriteState(
  songId: string | number | null | undefined,
  isFavorite: boolean
): void {
  if (!isAndroid()) return;
  try {
    window.AlgerAndroid?.setMediaFavoriteState?.(
      songId === undefined || songId === null ? '' : String(songId),
      Boolean(isFavorite)
    );
  } catch {
    // ignore
  }
}

/**
 * 保存或分享听歌统计报告卡片 PNG（Android 保存至系统相册，iOS 调起原生分享/保存面板）
 */
export async function saveImageViaNativeBridge(
  filename: string,
  dataUrl: string
): Promise<{ success: boolean; path?: string; error?: string }> {
  if (!isAndroid()) {
    return { success: false, error: 'Not running in native shell' };
  }
  try {
    const resp = await invokeAndroidAsync<any>('save-image-file', { filename, dataUrl }, 20000);
    return {
      success: Boolean(resp?.success),
      path: resp?.path,
      error: resp?.error
    };
  } catch (err: any) {
    return { success: false, error: err?.message || '保存图片失败' };
  }
}

export const isIOSNativeEnv = (): boolean => {
  if (typeof window === 'undefined') return false;
  return (
    window.__ALGER_PLATFORM__ === 'ios' ||
    (typeof navigator !== 'undefined' && /AlgerIOS/i.test(navigator.userAgent))
  );
};

/**
 * 读取当前运行环境的平台原生能力标志
 * - Android 原生端：全部原生扩展能力开启
 * - iOS 原生端：显式声明 supportsEq=false / supportsFloatingLyric=false / supportsBatteryOptimization=false / supportsAudioCache=false
 * - 桌面端 / Web：Web Audio EQ 可用，其余移动端原生能力为 false
 */
export function getNativeCapabilities(): NativeCapabilities {
  if (typeof window === 'undefined') {
    return {
      supportsEq: false,
      supportsFloatingLyric: false,
      supportsBatteryOptimization: false,
      supportsAudioCache: false
    };
  }

  if (isAndroid()) {
    try {
      const raw = window.AlgerAndroid?.getCapabilities?.();
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<NativeCapabilities>;
        return {
          supportsEq: Boolean(parsed.supportsEq),
          supportsFloatingLyric: Boolean(parsed.supportsFloatingLyric),
          supportsBatteryOptimization: Boolean(parsed.supportsBatteryOptimization),
          supportsAudioCache: Boolean(parsed.supportsAudioCache),
          supportsNativeQrScanner: Boolean(parsed.supportsNativeQrScanner),
          supportsNativeQqWebLogin: Boolean(parsed.supportsNativeQqWebLogin),
          supportsTemporaryQualityDowngrade: Boolean(parsed.supportsTemporaryQualityDowngrade),
          supportsManualSourceNoCache: Boolean(parsed.supportsManualSourceNoCache)
        };
      }
    } catch (e) {
      console.warn('[AndroidBridge] Failed to parse getCapabilities:', e);
    }

    if (window.__ALGER_CAPABILITIES__) {
      const caps = window.__ALGER_CAPABILITIES__;
      return {
        supportsEq: Boolean(caps.supportsEq),
        supportsFloatingLyric: Boolean(caps.supportsFloatingLyric),
        supportsBatteryOptimization: Boolean(caps.supportsBatteryOptimization),
        supportsAudioCache: Boolean(caps.supportsAudioCache),
        supportsNativeQrScanner: Boolean((caps as any).supportsNativeQrScanner),
        supportsNativeQqWebLogin: Boolean((caps as any).supportsNativeQqWebLogin),
        supportsTemporaryQualityDowngrade: Boolean((caps as any).supportsTemporaryQualityDowngrade),
        supportsManualSourceNoCache: Boolean((caps as any).supportsManualSourceNoCache)
      };
    }

    const isIos = isIOSNativeEnv();
    return {
      supportsEq: !isIos,
      supportsFloatingLyric: !isIos,
      supportsBatteryOptimization: !isIos,
      supportsAudioCache: !isIos,
      supportsNativeQrScanner: isIos,
      supportsNativeQqWebLogin: false,
      supportsTemporaryQualityDowngrade: false,
      supportsManualSourceNoCache: false
    };
  }

  return {
    supportsEq: true,
    supportsFloatingLyric: false,
    supportsBatteryOptimization: false,
    supportsAudioCache: false,
    supportsNativeQrScanner: false,
    supportsNativeQqWebLogin: false,
    supportsTemporaryQualityDowngrade: false,
    supportsManualSourceNoCache: false
  };
}

/**
 * 在 Android 端启动独立受控的 QQ 音乐官方网页登录页（不暴露 AlgerAndroid JS 桥）
 */
export async function launchAndroidQqWebLogin(): Promise<NativeQqWebLoginResult> {
  if (typeof window === 'undefined' || !isAndroid() || isIOSNativeEnv()) {
    return {
      status: 'unsupported',
      message: '当前环境不支持原生 QQ 官方网页登录'
    };
  }
  try {
    const resp = await invokeAndroidAsync<NativeQqWebLoginResult>('qq-web-login', {}, 10 * 60 * 1000);
    if (!resp || typeof resp !== 'object') {
      return { status: 'error', message: 'QQ 登录页返回异常，请重试' };
    }
    return resp;
  } catch (err: any) {
    return {
      status: 'error',
      message: err?.message || '打开 QQ 官方登录页失败，请重试'
    };
  }
}

// ==================== Layered Android Back-Button Stack ====================
type AndroidBackHandler = () => boolean;
const androidBackHandlers: Array<{ id: number; priority: number; fn: AndroidBackHandler }> = [];
let androidBackHandlerSeq = 0;

export function registerAndroidBackHandler(fn: AndroidBackHandler, priority = 0): () => void {
  const id = ++androidBackHandlerSeq;
  androidBackHandlers.push({ id, priority, fn });
  androidBackHandlers.sort((a, b) => b.priority - a.priority || b.id - a.id);
  return () => {
    const idx = androidBackHandlers.findIndex((item) => item.id === id);
    if (idx !== -1) androidBackHandlers.splice(idx, 1);
  };
}

export function dispatchAndroidBackHandlers(): boolean {
  for (const item of [...androidBackHandlers]) {
    try {
      if (item.fn()) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

// ==================== Async Callback Registry ====================
interface PendingCallback {
  resolve: (value: any) => void;
  reject: (reason?: any) => void;
  timer: number;
}

const pendingCallbacks = new Map<string, PendingCallback>();
let callbackSeq = 0;

export function invokeAndroidAsync<T = any>(
  action: string,
  payload: Record<string, any> = {},
  timeoutMs = 30000
): Promise<T> {
  if (!isAndroid()) {
    return Promise.reject(new Error('Not running in Android WebView'));
  }
  const id = `cb_${Date.now()}_${++callbackSeq}`;
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      if (pendingCallbacks.has(id)) {
        pendingCallbacks.delete(id);
        reject(new Error(`Android native call timeout: ${action}`));
      }
    }, timeoutMs);

    pendingCallbacks.set(id, { resolve, reject, timer });
    try {
      window.AlgerAndroid!.invokeAsync(id, action, JSON.stringify(payload));
    } catch (err) {
      window.clearTimeout(timer);
      pendingCallbacks.delete(id);
      reject(err);
    }
  });
}

export function resolvePendingNativeCallback(
  callbackId: string,
  success: boolean,
  resultJson: string
): void {
  const entry = pendingCallbacks.get(callbackId);
  if (!entry) return;
  pendingCallbacks.delete(callbackId);
  window.clearTimeout(entry.timer);

  let parsed: any = resultJson;
  if (typeof resultJson === 'string' && resultJson.length > 0) {
    try {
      parsed = JSON.parse(resultJson);
    } catch {
      parsed = resultJson;
    }
  }

  if (success) {
    entry.resolve(parsed);
  } else {
    const msg =
      typeof parsed === 'object' && parsed?.error
        ? parsed.error
        : typeof parsed === 'string'
          ? parsed
          : 'Native error';
    entry.reject(new Error(msg));
  }
}

// ==================== Event Bus ====================
const eventListeners = new Map<string, Set<NativeEventListener>>();

export function onAndroidEvent(channel: string, listener: NativeEventListener): void {
  if (!eventListeners.has(channel)) {
    eventListeners.set(channel, new Set());
  }
  eventListeners.get(channel)!.add(listener);
}

export function offAndroidEvent(channel: string, listener?: NativeEventListener): void {
  if (!listener) {
    eventListeners.delete(channel);
    return;
  }
  eventListeners.get(channel)?.delete(listener);
}

export function emitAndroidEvent(channel: string, data: any): void {
  const listeners = eventListeners.get(channel);
  if (!listeners) return;
  listeners.forEach((fn) => {
    try {
      fn({}, data);
    } catch (e) {
      console.error(`[AndroidBridge] Event listener error on ${channel}:`, e);
    }
  });
}

// ==================== Server Config Helpers ====================
let cachedServerConfig: AndroidServerConfig | null = null;

export function getAndroidServerConfig(forceRefresh = false): AndroidServerConfig {
  if (!isAndroid()) {
    return {
      mode: 'local',
      localPort: 30488,
      customApiUrl: '',
      customMusicApiUrl: '',
      floatingLyricEnabled: false
    };
  }
  if (!cachedServerConfig || forceRefresh) {
    try {
      const raw = window.AlgerAndroid!.getServerConfig();
      cachedServerConfig = JSON.parse(raw);
    } catch (e) {
      console.error('[AndroidBridge] Failed to read server config:', e);
      cachedServerConfig = {
        mode: 'local',
        localPort: 30488,
        customApiUrl: '',
        customMusicApiUrl: '',
        floatingLyricEnabled: false
      };
    }
  }
  return cachedServerConfig!;
}

export function saveAndroidServerConfig(partial: Partial<AndroidServerConfig>): AndroidServerConfig {
  const current = getAndroidServerConfig(true);
  const next = { ...current, ...partial };
  if (isAndroid()) {
    try {
      const raw = window.AlgerAndroid!.setServerConfig(JSON.stringify(next));
      cachedServerConfig = JSON.parse(raw);
      return cachedServerConfig!;
    } catch (e) {
      console.error('[AndroidBridge] Failed to save server config:', e);
    }
  }
  cachedServerConfig = next;
  return next;
}

export function getAndroidApiBaseUrl(): string {
  const cfg = getAndroidServerConfig();
  if (cfg.mode === 'custom' && cfg.customApiUrl?.trim()) {
    return cfg.customApiUrl.trim().replace(/\/+$/, '');
  }
  return `http://127.0.0.1:${cfg.localPort || 30488}`;
}

export function getAndroidMusicApiBaseUrl(): string {
  const cfg = getAndroidServerConfig();
  if (cfg.customMusicApiUrl?.trim()) {
    return cfg.customMusicApiUrl.trim().replace(/\/+$/, '');
  }
  return `http://127.0.0.1:${cfg.localPort || 30488}`;
}

export function getAndroidLocalServerUrl(): string {
  const cfg = getAndroidServerConfig();
  return `http://127.0.0.1:${cfg.localPort || 30488}`;
}

export function getAndroidLocalAuthToken(): string {
  if (!isAndroid()) return '';
  const cfg = getAndroidServerConfig();
  return cfg.localToken || '';
}
