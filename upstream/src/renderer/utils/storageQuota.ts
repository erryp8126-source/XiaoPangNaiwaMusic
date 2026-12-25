export interface QuotaStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export const LOCAL_BACKUPS_STORAGE_KEY = 'xiaopang_cloud_sync_local_backups_v1';
export const PLAY_HISTORY_STORE_KEY = 'play-history-store';
export const PLAY_HISTORY_MIGRATED_KEY = 'playHistory-migrated';

export const LEGACY_PLAY_HISTORY_KEYS = [
  'musicHistory',
  'podcastHistory',
  'playlistHistory',
  'albumHistory',
  'podcastRadioHistory'
] as const;

export const NON_CRITICAL_CACHE_KEYS = [
  'searchHistory',
  'mobile_search_history',
  'lyricData'
] as const;

export const DEFAULT_PROTECTED_STORAGE_KEYS = new Set<string>([
  'favoriteList',
  'deviceFavoriteTracks_v1',
  'dislikeList',
  'favoriteTrackSnapshots_v1',
  'xiaopang_cloud_sync_tombstones_v1',
  'xiaopang_cloud_sync_config_v1',
  'xiaopang_cloud_sync_meta_v1',
  'xiaopang_cloud_sync_device_id_v1',
  'xiaopang_cloud_sync_pending_migration_v1',
  'token',
  'user',
  'loginType',
  'uidLogin',
  'xiaopang_custom_playlists_v1',
  'appSettings',
  'player-core-store',
  PLAY_HISTORY_STORE_KEY
]);

export function getDefaultStorageLike(): QuotaStorageLike | null {
  try {
    if (typeof globalThis !== 'undefined' && (globalThis as any).localStorage) {
      return (globalThis as any).localStorage as QuotaStorageLike;
    }
  } catch {
    // ignore restricted storage access
  }
  return null;
}

export function isQuotaExceededError(err: unknown): boolean {
  if (!err) return false;
  const anyErr = err as any;
  const name = typeof anyErr?.name === 'string' ? anyErr.name : '';
  if (
    name === 'QuotaExceededError' ||
    name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    name === 'QUOTA_EXCEEDED_ERR'
  ) {
    return true;
  }
  const code = Number(anyErr?.code);
  if (code === 22 || code === 1014) {
    return true;
  }
  const msg = typeof anyErr?.message === 'string' ? anyErr.message : String(err || '');
  return /quota|storage.*full|exceeded|space/i.test(msg);
}

/**
 * 精简持久化曲目对象，去除 lyric、临时播放 URL、背景色、码率档位及冗余嵌套 song 对象，
 * 避免 500 首播放历史或收藏快照迅速写满 WebView 5MB localStorage 配额。
 */
export function compactStoredTrackRecord(item: any): any {
  if (!item || typeof item !== 'object') return item;

  const rawArtists = Array.isArray(item.ar)
    ? item.ar
    : Array.isArray(item.artists)
      ? item.artists
      : Array.isArray(item.song?.artists)
        ? item.song.artists
        : [];
  const compactArtists = rawArtists
    .slice(0, 12)
    .map((a: any) => {
      if (typeof a === 'string') return { id: 0, name: a };
      if (!a || typeof a !== 'object') return null;
      return {
        ...(Number.isFinite(Number(a.id)) ? { id: Number(a.id) } : { id: 0 }),
        name: String(a.name || '').trim()
      };
    })
    .filter((a: any) => Boolean(a && a.name));

  const stripEphemeralLoopbackUrl = (raw: unknown): string => {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (/^http:\/\/127\.0\.0\.1:\d+\/selfhosted\//i.test(s)) return '';
    return s;
  };

  const rawAlbum = item.al || item.album || item.song?.album;
  const rawAlbumPic = rawAlbum && typeof rawAlbum === 'object' ? stripEphemeralLoopbackUrl(rawAlbum.picUrl) : '';
  const safeItemPic = stripEphemeralLoopbackUrl(item.picUrl);
  const compactAlbum =
    rawAlbum && typeof rawAlbum === 'object'
      ? {
          ...(Number.isFinite(Number(rawAlbum.id)) ? { id: Number(rawAlbum.id) } : { id: 0 }),
          name: String(rawAlbum.name || '').trim(),
          ...(rawAlbumPic ? { picUrl: rawAlbumPic } : {})
        }
      : typeof rawAlbum === 'string' && rawAlbum.trim()
        ? { id: 0, name: rawAlbum.trim(), ...(safeItemPic ? { picUrl: safeItemPic } : {}) }
        : undefined;

  const picUrl = safeItemPic || compactAlbum?.picUrl || '';
  const duration = Number(item.dt || item.duration || item.song?.duration) || 0;
  const isLocalUrl =
    typeof item.playMusicUrl === 'string' && item.playMusicUrl.startsWith('local://');

  const compact: Record<string, any> = {
    id: item.id,
    name: String(item.name || '未知歌曲')
  };
  if (picUrl) compact.picUrl = picUrl;
  if (compactArtists.length > 0) compact.ar = compactArtists;
  if (compactAlbum) compact.al = compactAlbum;
  if (duration > 0) compact.dt = duration;
  if (Number(item.count) > 0) compact.count = Number(item.count);
  if (Number(item.lastPlayTime) > 0) compact.lastPlayTime = Number(item.lastPlayTime);
  if (item.source) compact.source = item.source;
  if (item.externalTrack && typeof item.externalTrack === 'object') {
    compact.externalTrack = { ...item.externalTrack };
  }
  if (item.selfHostedTrack && typeof item.selfHostedTrack === 'object') {
    compact.selfHostedTrack = {
      serverId: String(item.selfHostedTrack.serverId || ''),
      itemId: String(item.selfHostedTrack.itemId || ''),
      serverType: item.selfHostedTrack.serverType === 'webdav' ? 'webdav' : 'subsonic',
      serverName: String(item.selfHostedTrack.serverName || ''),
      ...(item.selfHostedTrack.coverId ? { coverId: String(item.selfHostedTrack.coverId) } : {}),
      ...(item.selfHostedTrack.suffix ? { suffix: String(item.selfHostedTrack.suffix) } : {}),
      ...(Number(item.selfHostedTrack.bitRateKbps) > 0
        ? { bitRateKbps: Number(item.selfHostedTrack.bitRateKbps) }
        : {})
    };
  }
  if (item.bvid) compact.bvid = item.bvid;
  if (item.cid) compact.cid = item.cid;
  if (item.isDownloadedTrack === true) compact.isDownloadedTrack = true;
  if (item.playbackMeta && typeof item.playbackMeta === 'object') {
    compact.playbackMeta = { ...item.playbackMeta };
  }
  if (isLocalUrl) {
    compact.playMusicUrl = item.playMusicUrl;
  }

  return compact;
}

function removeKeySafely(storage: QuotaStorageLike, key: string): number {
  try {
    const prev = storage.getItem(key);
    if (prev === null || prev === undefined) return 0;
    if (typeof storage.removeItem === 'function') {
      storage.removeItem(key);
    } else {
      storage.setItem(key, '');
    }
    return prev.length;
  } catch {
    return 0;
  }
}

export function clearMigratedLegacyPlayHistoryKeys(storage: QuotaStorageLike | null): number {
  if (!storage) return 0;
  let freed = 0;
  try {
    if (storage.getItem(PLAY_HISTORY_MIGRATED_KEY) !== '1') return 0;
  } catch {
    return 0;
  }
  for (const legacyKey of LEGACY_PLAY_HISTORY_KEYS) {
    freed += removeKeySafely(storage, legacyKey);
  }
  return freed;
}

function keepLatestLocalBackup(storage: QuotaStorageLike): number {
  try {
    const raw = storage.getItem(LOCAL_BACKUPS_STORAGE_KEY);
    if (!raw) return 0;
    const records = JSON.parse(raw);
    if (!Array.isArray(records) || records.length <= 1) return 0;
    const latest = records.reduce((a, b) => Number(b.createdAt) > Number(a.createdAt) ? b : a);
    const next = JSON.stringify([latest]);
    storage.setItem(LOCAL_BACKUPS_STORAGE_KEY, next);
    return raw.length - next.length;
  } catch {
    return 0;
  }
}

function compactPlayHistoryStoreInStorage(storage: QuotaStorageLike): number {
  try {
    const raw = storage.getItem(PLAY_HISTORY_STORE_KEY);
    if (!raw) return 0;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return 0;
    const next: Record<string, any> = { ...parsed };
    if (Array.isArray(parsed.musicHistory)) {
      next.musicHistory = parsed.musicHistory.map(compactStoredTrackRecord);
    }
    const nextJson = JSON.stringify(next);
    if (nextJson.length >= raw.length) return 0;
    storage.setItem(PLAY_HISTORY_STORE_KEY, nextJson);
    return raw.length - nextJson.length;
  } catch {
    return 0;
  }
}

/**
 * 渐进式回收 localStorage 空间（严格跳过核心收藏/墓碑/凭据键），返回释放的近似字符长度。
 */
export function reclaimLocalStorageSpace(
  storage: QuotaStorageLike,
  protectedKeys?: ReadonlySet<string>
): number {
  const isProtected = (k: string) =>
    DEFAULT_PROTECTED_STORAGE_KEYS.has(k) || Boolean(protectedKeys?.has(k));

  let freed = 0;

  // Stage 1: 已迁移的旧版播放历史双份冗余键
  const canDeleteLegacy = LEGACY_PLAY_HISTORY_KEYS.every((k) => !protectedKeys?.has(k));
  if (canDeleteLegacy) {
    freed += clearMigratedLegacyPlayHistoryKeys(storage);
  }

  // Stage 2: 保留最新的回滚快照
  if (!protectedKeys?.has(LOCAL_BACKUPS_STORAGE_KEY)) {
    freed += keepLatestLocalBackup(storage);
  }

  // Stage 3: 原地瘦身 play-history-store 中的大字段
  if (!protectedKeys?.has(PLAY_HISTORY_STORE_KEY)) {
    freed += compactPlayHistoryStoreInStorage(storage);
  }

  // Stage 4: 清理搜索历史与歌词排版缓存等可再生数据
  for (const cacheKey of NON_CRITICAL_CACHE_KEYS) {
    if (!isProtected(cacheKey)) {
      freed += removeKeySafely(storage, cacheKey);
    }
  }

  return freed;
}

export function safeSetStorageString(
  storage: QuotaStorageLike | null | undefined,
  key: string,
  rawValue: string,
  options?: { protectedKeys?: ReadonlySet<string> }
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, rawValue);
    return true;
  } catch (err) {
    if (!isQuotaExceededError(err)) {
      console.error(`Failed to save to localStorage: ${key}`, err);
      return false;
    }

    const tryWrite = () => {
      try {
        storage.setItem(key, rawValue);
        return true;
      } catch (retryErr) {
        if (!isQuotaExceededError(retryErr)) {
          throw retryErr;
        }
        return false;
      }
    };

    try {
      const protectedKeys = new Set<string>(options?.protectedKeys || []);
      protectedKeys.add(key);

      // 阶段 1：删除已迁移的旧播放历史键
      if (LEGACY_PLAY_HISTORY_KEYS.every((k) => !protectedKeys.has(k))) {
        clearMigratedLegacyPlayHistoryKeys(storage);
        if (tryWrite()) return true;
      }

      // 阶段 2：将本地回滚快照压缩至仅 1 份
      if (!protectedKeys.has(LOCAL_BACKUPS_STORAGE_KEY)) {
        keepLatestLocalBackup(storage);
        if (tryWrite()) return true;
      }

      // 阶段 3：瘦身 play-history-store 去除 lyric 等冗余大字段
      if (key !== PLAY_HISTORY_STORE_KEY && !options?.protectedKeys?.has(PLAY_HISTORY_STORE_KEY)) {
        compactPlayHistoryStoreInStorage(storage);
        if (tryWrite()) return true;
      }

      // 阶段 4：清理可再生 UI 缓存
      for (const cacheKey of NON_CRITICAL_CACHE_KEYS) {
        if (!DEFAULT_PROTECTED_STORAGE_KEYS.has(cacheKey) && !protectedKeys.has(cacheKey)) {
          removeKeySafely(storage, cacheKey);
          if (tryWrite()) return true;
        }
      }
    } catch (innerErr) {
      console.error(`Failed to save to localStorage after reclamation: ${key}`, innerErr);
      return false;
    }

    console.warn(`[storageQuota] localStorage quota exceeded while saving "${key}"`);
    return false;
  }
}

export function safeSetLocalStorageJson<T>(
  key: string,
  value: T,
  storage: QuotaStorageLike | null = getDefaultStorageLike(),
  options?: { protectedKeys?: ReadonlySet<string> }
): boolean {
  try {
    const serialized = JSON.stringify(value);
    return safeSetStorageString(storage, key, serialized, options);
  } catch (err) {
    console.error(`Failed to serialize localStorage key: ${key}`, err);
    return false;
  }
}
