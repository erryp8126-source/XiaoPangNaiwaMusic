import { defineStore } from 'pinia';
import { ref } from 'vue';

import { getLikedList, likeSong } from '@/api/music';
import type { SongResult } from '@/types/music';
import {
  isLocalFavoriteSupportedSong,
  isNeteaseFavoriteSyncSupportedSong
} from '@/utils/androidBridge';
import { hasPermission } from '@/utils/auth';
import { normalizeCatalogText } from '@/utils/catalogSearchState';
import {
  areExternalTracksEquivalent,
  compactExternalFavorite,
  isExternalSong,
  isExternalTrackId,
  normalizeFavoriteTrackId,
  toExternalSongResult,
  type ExternalFavoriteSnapshot
} from '@/utils/externalTrack';
import { getLocalStorageItem, isBilibiliIdMatch, setLocalStorageItem } from '@/utils/playerUtils';
import {
  isEphemeralSelfHostedLoopbackUrl,
  sanitizeSelfHostedTrackMeta
} from '@/utils/selfHostedLibrary';
import { showBottomToast } from '@/utils/shortcutToast';
import { safeSetStorageString } from '@/utils/storageQuota';
import { registerTombstoneStorageQuotaHandler, syncTombstoneStore } from '@/utils/syncTombstones';

// 文件路径只存在本机，绝不混入同步 ID、快照或删除记录。
const DEVICE_FAVORITES_KEY = 'deviceFavoriteTracks_v1';
const FAVORITE_SNAPSHOTS_STORAGE_KEY = 'favoriteTrackSnapshots_v1';

// 为墓碑持久化挂载配额回收回调，防止 localStorage 满额时墓碑静默回退到旧磁盘状态
registerTombstoneStorageQuotaHandler((storage, key, serialized) =>
  safeSetStorageString(storage, key, serialized, { protectedKeys: new Set([key]) })
);

type FavoriteAutoSyncHandler = () => void;
let favoriteAutoSyncHandler: FavoriteAutoSyncHandler | null = null;

export function registerFavoriteAutoSyncHandler(handler: FavoriteAutoSyncHandler | null): void {
  favoriteAutoSyncHandler = handler;
}

function notifyFavoriteMutated(): void {
  try {
    favoriteAutoSyncHandler?.();
  } catch {
    // ignore auto-sync scheduling errors
  }
}

function compactFavoriteSnapshotForStorage(track: SongResult): Record<string, any> {
  const safeId = normalizeFavoriteTrackId(track.id);
  if (isExternalTrackId(safeId)) {
    const compact = compactExternalFavorite({ ...track, id: safeId });
    if (compact) return compact;
  }
  const rawArtists = track.ar || track.artists || track.song?.artists || [];
  const artists = Array.isArray(rawArtists)
    ? rawArtists.slice(0, 12).map((a: any) => ({
        id: Number(a?.id) || 0,
        name: String(a?.name || '').trim()
      }))
    : [];
  const rawAlbum = track.al || track.album || track.song?.album;
  const rawAlbumPic =
    rawAlbum && typeof rawAlbum === 'object' ? String((rawAlbum as any).picUrl || '') : '';
  const safeAlbumPic = isEphemeralSelfHostedLoopbackUrl(rawAlbumPic) ? '' : rawAlbumPic;
  const album =
    rawAlbum && typeof rawAlbum === 'object'
      ? {
          id: Number((rawAlbum as any).id) || 0,
          name: String((rawAlbum as any).name || ''),
          picUrl: safeAlbumPic
        }
      : { id: 0, name: typeof rawAlbum === 'string' ? rawAlbum : '', picUrl: '' };
  const rawPic = String(track.picUrl || '');
  const safePic = isEphemeralSelfHostedLoopbackUrl(rawPic) ? '' : rawPic;
  const selfHostedMeta = sanitizeSelfHostedTrackMeta(track.selfHostedTrack);
  const duration = Number(track.dt || track.duration || track.song?.duration || 0) || 0;
  return {
    id: safeId,
    name: String(track.name || '未知歌曲'),
    picUrl: safePic || album.picUrl || '',
    ar: artists,
    al: album,
    dt: duration,
    ...(Number(track.count) > 0 ? { count: Number(track.count) } : {}),
    ...(track.source ? { source: track.source } : {}),
    ...(track.externalTrack ? { externalTrack: { ...track.externalTrack } } : {}),
    ...(selfHostedMeta ? { selfHostedTrack: selfHostedMeta } : {}),
    ...((track as any).bvid ? { bvid: (track as any).bvid } : {}),
    ...((track as any).cid ? { cid: (track as any).cid } : {})
  };
}

function expandFavoriteSnapshot(raw: any): SongResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const safeId = normalizeFavoriteTrackId(raw.id);
  if (isExternalTrackId(safeId) || raw.externalTrack?.provider) {
    return toExternalSongResult({ ...raw, id: safeId }) as SongResult;
  }
  const artists = raw.ar || raw.artists || raw.song?.artists || [];
  const rawAlbum = raw.al || raw.album || raw.song?.album;
  const rawAlbumPic =
    rawAlbum && typeof rawAlbum === 'object' ? String(rawAlbum.picUrl || '') : '';
  const safeAlbumPic = isEphemeralSelfHostedLoopbackUrl(rawAlbumPic) ? '' : rawAlbumPic;
  const rawPic = String(raw.picUrl || '');
  const safePic = isEphemeralSelfHostedLoopbackUrl(rawPic) ? '' : rawPic;
  const album =
    rawAlbum && typeof rawAlbum === 'object'
      ? { ...rawAlbum, picUrl: safeAlbumPic }
      : { id: 0, name: typeof rawAlbum === 'string' ? rawAlbum : '', picUrl: safePic };
  const selfHostedMeta = sanitizeSelfHostedTrackMeta(raw.selfHostedTrack);
  const duration = Number(raw.dt || raw.duration || raw.song?.duration || 0) || 0;
  return {
    id: safeId,
    name: String(raw.name || '未知歌曲'),
    picUrl: safePic || album?.picUrl || '',
    ar: artists,
    artists,
    al: album,
    album,
    dt: duration,
    duration,
    count: Number(raw.count) || 0,
    source: raw.source,
    ...(raw.externalTrack ? { externalTrack: { ...raw.externalTrack } } : {}),
    ...(selfHostedMeta ? { selfHostedTrack: selfHostedMeta } : {}),
    ...(raw.bvid ? { bvid: raw.bvid } : {}),
    ...(raw.cid ? { cid: raw.cid } : {}),
    song: {
      id: safeId,
      name: String(raw.name || '未知歌曲'),
      artists,
      album,
      duration
    }
  } as SongResult;
}

function readFavoriteSnapshots(): Record<string, SongResult> {
  const rawMap = getLocalStorageItem<Record<string, any>>(FAVORITE_SNAPSHOTS_STORAGE_KEY, {});
  const expanded: Record<string, SongResult> = {};
  if (!rawMap || typeof rawMap !== 'object') return expanded;
  for (const [key, value] of Object.entries(rawMap)) {
    const item = expandFavoriteSnapshot(value);
    if (item) {
      expanded[key] = item;
    }
  }
  return expanded;
}

function writeFavoriteSnapshots(map: Record<string, SongResult>): boolean {
  const compactMap: Record<string, any> = {};
  for (const [key, value] of Object.entries(map || {})) {
    if (!value || typeof value !== 'object') continue;
    compactMap[key] = compactFavoriteSnapshotForStorage(value);
  }
  return setLocalStorageItem(FAVORITE_SNAPSHOTS_STORAGE_KEY, compactMap);
}

function isSameFavoriteId(a: number | string, b: number | string): boolean {
  const normA = normalizeFavoriteTrackId(a);
  const normB = normalizeFavoriteTrackId(b);
  if (
    (typeof normA === 'string' && normA.includes('--')) ||
    (typeof normB === 'string' && normB.includes('--'))
  ) {
    return isBilibiliIdMatch(normA, normB);
  }
  return normA === normB || String(normA) === String(normB);
}

/**
 * 收藏管理 Store
 * 负责：收藏列表、不喜欢列表的管理
 */
export const useFavoriteStore = defineStore('favorite', () => {
  // ==================== 状态 ====================
  const favoriteList = ref<Array<number | string>>(getLocalStorageItem('favoriteList', []));
  const dislikeList = ref<Array<number | string>>(getLocalStorageItem('dislikeList', []));
  const favoriteSnapshots = ref<Record<string, SongResult>>(readFavoriteSnapshots());
  const favoriteSnapshotRevision = ref(0);
  const storedFiles = getLocalStorageItem<SongResult[]>(DEVICE_FAVORITES_KEY, []);
  const deviceFavorites = ref<SongResult[]>(
    Array.isArray(storedFiles) ? storedFiles.filter((item) => item?.playMusicUrl?.startsWith('local://')) : []
  );

  const saveDeviceFavorite = (track: Partial<SongResult>, liked: boolean) => {
    const url = track.playMusicUrl;
    if (!url?.startsWith('local://') || !url.slice(8).replace(/^\/+/, '').trim()) {
      showBottomToast('本地文件路径已失效，请重新扫描');
      return false;
    }
    const next = deviceFavorites.value.filter((item) => item.playMusicUrl !== url);
    if (liked) {
      if (track.id === undefined || track.id === null) return false;
      const meta = compactFavoriteSnapshotForStorage(track as SongResult);
      // 内嵌封面和歌词容易占满 WebView 存储，仅持久化最小播放信息。
      const file: SongResult = {
        id: track.id,
        name: meta.name,
        ar: meta.ar,
        dt: meta.dt,
        count: 0,
        source: track.source,
        playMusicUrl: url,
        picUrl: './icon-192.png',
        al: { ...meta.al, picUrl: '' }
      };
      next.push(file);
    }
    if (!setLocalStorageItem(DEVICE_FAVORITES_KEY, next)) {
      showBottomToast('无法保存本机喜欢记录，请检查存储空间');
      return false;
    }
    deviceFavorites.value = next;
    return true;
  };

  const persistFavoriteList = (): boolean => {
    const ok = setLocalStorageItem('favoriteList', favoriteList.value);
    if (!ok) {
      showBottomToast('本地存储空间已满，收藏未能持久化，请清理缓存后重试');
    }
    return ok;
  };

  const saveFavoriteSnapshots = (snapshots: Record<string, SongResult>) => {
    if (!writeFavoriteSnapshots(snapshots)) {
      showBottomToast('无法保存歌曲信息，请检查本机存储空间');
      return false;
    }
    favoriteSnapshots.value = { ...snapshots };
    favoriteSnapshotRevision.value++;
    return true;
  };

  const findMatchingFavoriteIds = (
    id: number | string,
    track?: Partial<SongResult>
  ): Array<number | string> => {
    const normalizedId = normalizeFavoriteTrackId(id);
    const matches: Array<number | string> = [];
    const seenKeys = new Set<string>();

    for (const existingId of favoriteList.value) {
      if (isSameFavoriteId(existingId, normalizedId)) {
        const key = String(existingId);
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          matches.push(existingId);
        }
      }
    }

    // 已有精确记录时只操作该记录。跨平台回退只用于没有精确 ID 的查询。
    if (matches.length) return matches;
    const candidate = track ? { ...track, id: normalizedId } : null;
    if (candidate && (isExternalSong(candidate) || isExternalTrackId(normalizedId))) {
      for (const existingId of favoriteList.value) {
        if (typeof existingId !== 'string' || !isExternalTrackId(existingId)) continue;
        if (seenKeys.has(existingId)) continue;
        const snap = favoriteSnapshots.value[existingId];
        if (snap && areExternalTracksEquivalent(snap, candidate, normalizeCatalogText)) {
          seenKeys.add(existingId);
          matches.push(existingId);
        }
      }
    }

    // 多个录音都满足近似匹配时，不能根据一次点击批量删除。
    return matches.length === 1 ? matches : [];
  };

  const exportExternalFavoriteSnapshots = (history: SongResult[]) => {
    const local = favoriteSnapshots.value;
    const historyById = new Map(history.map((track) => [String(track.id), track]));
    const result: Record<string, ExternalFavoriteSnapshot> = {};
    for (const id of favoriteList.value) {
      if (typeof id !== 'string') continue;
      const item = compactExternalFavorite(local[id] || historyById.get(id));
      if (item) result[id] = item;
    }
    return result;
  };

  // ==================== Actions ====================

  const getFavoriteTrackSnapshot = (id: string | number): SongResult | null => {
    const key = String(normalizeFavoriteTrackId(id));
    return favoriteSnapshots.value[key] || null;
  };

  /**
   * 添加到收藏列表
   */
  const addToFavorite = async (id: number | string, track?: SongResult) => {
    const candidate = track ?? { id };
    if (!isLocalFavoriteSupportedSong(candidate)) {
      return saveDeviceFavorite(candidate, true);
    }

    const normalizedId = normalizeFavoriteTrackId(id);
    const matchedIds = findMatchingFavoriteIds(normalizedId, track);
    const hasExactMatch = matchedIds.some((existingId) => isSameFavoriteId(existingId, normalizedId));

    if (track && typeof normalizedId === 'string' && (matchedIds.length === 0 || hasExactMatch)) {
      const nextSnapshots = { ...favoriteSnapshots.value };
      const expanded = expandFavoriteSnapshot(compactFavoriteSnapshotForStorage(track));
      if (expanded) {
        nextSnapshots[normalizedId] = expanded;
        if (!saveFavoriteSnapshots(nextSnapshots)) return false;
      }
    }

    // 检查是否已存在（含全网曲库跨源同曲等价匹配，避免重复收藏）
    if (matchedIds.length === 0) {
      favoriteList.value.push(normalizedId);
      if (!persistFavoriteList()) {
        favoriteList.value.pop();
        return false;
      }
      syncTombstoneStore.recordFavoriteAdd(normalizedId);
      notifyFavoriteMutated();

      // 仅对支持同步到网易云的数字 ID 且已真实登录网易云时调用 likeSong（未登录或外部曲目均只存本地与云同步，不拦截、不弹登录提示）
      if (
        isNeteaseFavoriteSyncSupportedSong(candidate) &&
        typeof normalizedId === 'number' &&
        Number.isSafeInteger(normalizedId)
      ) {
        const { useUserStore } = await import('./user');
        const userStore = useUserStore();

        if (userStore.user && hasPermission(true)) {
          try {
            const res: any = await likeSong(normalizedId, true);
            const apiCode = res?.data?.code;
            if (apiCode !== undefined && Number(apiCode) !== 200) {
              console.warn('收藏歌曲API返回非200:', apiCode, res?.data?.message || '');
              showBottomToast('已保存到本地收藏，但网易云同步失败（可能触发风控或登录已失效）');
            }
          } catch (error) {
            console.error('收藏歌曲API调用失败:', error);
            if (!(error as any)?.isOfflineError) {
              showBottomToast('已保存到本地收藏，但网易云同步失败');
            }
          }
        }
      }
    }
    return true;
  };

  /**
   * 从收藏列表移除
   */
  const removeFromFavorite = async (id: number | string, track?: SongResult) => {
    const normalizedId = normalizeFavoriteTrackId(id);
    const candidate = track ?? { id: normalizedId };
    if (!isLocalFavoriteSupportedSong(candidate)) return saveDeviceFavorite(candidate, false);
    const matchedIds = findMatchingFavoriteIds(normalizedId, track);
    const removedIds: Array<number | string> = [normalizedId, ...matchedIds];
    const removedKeySet = new Set(removedIds.map((rid) => String(normalizeFavoriteTrackId(rid))));

    const previous = favoriteList.value;
    const prevLength = previous.length;
    favoriteList.value = favoriteList.value.filter((existingId) => {
      if (removedKeySet.has(String(normalizeFavoriteTrackId(existingId)))) return false;
      if (typeof normalizedId === 'string' && normalizedId.includes('--')) {
        return !isBilibiliIdMatch(existingId, normalizedId);
      }
      return true;
    });

    const nextSnapshots = { ...favoriteSnapshots.value };
    let snapshotsChanged = false;
    for (const rid of removedIds) {
      const key = String(normalizeFavoriteTrackId(rid));
      if (Object.prototype.hasOwnProperty.call(nextSnapshots, key)) {
        delete nextSnapshots[key];
        snapshotsChanged = true;
      }
      const rawKey = String(rid);
      if (Object.prototype.hasOwnProperty.call(nextSnapshots, rawKey)) {
        delete nextSnapshots[rawKey];
        snapshotsChanged = true;
      }
    }
    if (!persistFavoriteList()) {
      favoriteList.value = previous;
      return false;
    }
    if (snapshotsChanged) saveFavoriteSnapshots(nextSnapshots);
    syncTombstoneStore.recordFavoriteDelete(removedIds);
    if (favoriteList.value.length !== prevLength || matchedIds.length > 0) {
      notifyFavoriteMutated();
    }

    // 仅对可同步到网易云的数字 ID 且已真实登录网易云时调用 likeSong
    if (
      !(typeof normalizedId === 'string' && normalizedId.includes('--')) &&
      isNeteaseFavoriteSyncSupportedSong(candidate) &&
      typeof normalizedId === 'number' &&
      Number.isSafeInteger(normalizedId)
    ) {
      const { useUserStore } = await import('./user');
      const userStore = useUserStore();

      if (userStore.user && hasPermission(true)) {
        try {
          const res: any = await likeSong(normalizedId, false);
          const apiCode = res?.data?.code;
          if (apiCode !== undefined && Number(apiCode) !== 200) {
            console.warn('取消收藏歌曲API返回非200:', apiCode, res?.data?.message || '');
            showBottomToast('已取消本地收藏，但网易云同步失败（可能触发风控或登录已失效）');
          }
        } catch (error) {
          console.error('取消收藏歌曲API调用失败:', error);
          if (!(error as any)?.isOfflineError) {
            showBottomToast('已取消本地收藏，但网易云同步失败');
          }
        }
      }
    }
    return true;
  };

  /**
   * 添加到不喜欢列表
   */
  const addToDislikeList = (id: number | string) => {
    if (!dislikeList.value.includes(id)) {
      dislikeList.value.push(id);
      setLocalStorageItem('dislikeList', dislikeList.value);
      syncTombstoneStore.recordDislikeAdd(id);
    }
  };

  /**
   * 从不喜欢列表移除
   */
  const removeFromDislikeList = (id: number | string) => {
    dislikeList.value = dislikeList.value.filter((existingId) => existingId !== id);
    setLocalStorageItem('dislikeList', dislikeList.value);
    syncTombstoneStore.recordDislikeDelete(id);
  };

  /**
   * 初始化收藏列表（从服务器同步，遵循本地删除墓碑不复活已取消收藏歌曲）
   */
  const initializeFavoriteList = async () => {
    const { useUserStore } = await import('./user');
    const userStore = useUserStore();

    if (userStore.user && userStore.user.userId) {
      try {
        const res = await getLikedList(userStore.user.userId);
        if (Array.isArray(res.data?.ids)) {
          const tombState = syncTombstoneStore.getState();
          const favTombstones = tombState.tombstones.favorites || {};
          const favAdded = tombState.itemTimestamps.favorites || {};

          const merged: Array<number | string> = [];
          const seenKeys = new Set<string>();
          for (const localId of favoriteList.value) {
            const norm = normalizeFavoriteTrackId(localId);
            const key = String(norm);
            if (!seenKeys.has(key)) {
              seenKeys.add(key);
              merged.push(norm);
            }
          }

          const serverList = [...res.data.ids].reverse();
          for (const rawServerId of serverList) {
            const norm = normalizeFavoriteTrackId(rawServerId);
            const key = String(norm);
            if (seenKeys.has(key)) continue;
            const deletedAt = Number(favTombstones[key]) || 0;
            const addedAt = Number(favAdded[key]) || 0;
            if (deletedAt > 0 && deletedAt > addedAt) {
              continue;
            }
            seenKeys.add(key);
            merged.push(norm);
          }

          favoriteList.value = merged;
        }
      } catch (error) {
        console.error('获取服务器收藏列表失败，使用本地数据:', error);
      }
    }

    setLocalStorageItem('favoriteList', favoriteList.value);
  };

  /**
   * 检查歌曲是否已收藏（支持传入 track 对象以匹配全网曲库跨源漂移 ID）
   */
  const isFavorite = (id: number | string, track?: Partial<SongResult>): boolean => {
    if (id === undefined || id === null || id === '') return false;
    if (track && !isLocalFavoriteSupportedSong({ ...track, id })) {
      return deviceFavorites.value.some((item) => item.playMusicUrl === track.playMusicUrl);
    }
    return findMatchingFavoriteIds(id, track).length > 0;
  };

  /**
   * 检查歌曲是否在不喜欢列表中
   */
  const isDisliked = (id: number | string): boolean => {
    return dislikeList.value.includes(id);
  };

  /**
   * 合并来自云同步/备份的收藏与不喜欢列表（去重保留顺序）
   */
  const mergeRemoteFavorites = (
    remoteFavorites?: Array<number | string>,
    remoteDislikes?: Array<number | string>,
    mode: 'merge' | 'replace' = 'merge',
    remoteSnapshots?: Record<string, ExternalFavoriteSnapshot>
  ) => {
    const mergeIdList = (
      localArr: Array<number | string>,
      remoteArr?: Array<number | string>
    ): Array<number | string> => {
      if (!Array.isArray(remoteArr)) return localArr;
      const sourceList = mode === 'replace' ? remoteArr : [...localArr, ...remoteArr];
      const merged: Array<number | string> = [];
      for (const rawId of sourceList) {
        if (rawId === undefined || rawId === null || rawId === '') continue;
        const normalizedId = normalizeFavoriteTrackId(rawId);
        const exists = merged.some((existingId) => isSameFavoriteId(existingId, normalizedId));
        if (!exists) merged.push(normalizedId);
      }
      return merged;
    };

    if (Array.isArray(remoteFavorites)) {
      const ids = mergeIdList(favoriteList.value, remoteFavorites);
      const local = { ...favoriteSnapshots.value };
      let changed = false;
      if (mode === 'replace') {
        const keepSet = new Set(ids.filter((id): id is string => typeof id === 'string'));
        for (const key of Object.keys(local)) {
          if (!keepSet.has(key)) {
            delete local[key];
            changed = true;
          }
        }
      }
      for (const id of ids) {
        if (typeof id !== 'string') continue;
        const snapshot = compactExternalFavorite(remoteSnapshots?.[id]);
        if (snapshot?.id !== id) continue;
        local[id] = toExternalSongResult(snapshot);
        changed = true;
      }
      if (changed) saveFavoriteSnapshots(local);
      favoriteList.value = ids;
      setLocalStorageItem('favoriteList', favoriteList.value);
    }
    if (Array.isArray(remoteDislikes)) {
      dislikeList.value = mergeIdList(dislikeList.value, remoteDislikes);
      setLocalStorageItem('dislikeList', dislikeList.value);
    }
  };

  /**
   * 仅更新本地收藏列表状态（不重复请求云端接口，供原生媒体控制回传成功态后同步）
   */
  const setFavoriteStateLocal = (id: number | string, isFav: boolean) => {
    const normalizedId = normalizeFavoriteTrackId(id);
    let mutated = false;

    if (isFav) {
      if (!favoriteList.value.some((existingId) => isSameFavoriteId(existingId, normalizedId))) {
        favoriteList.value.push(normalizedId);
        mutated = true;
      }
      syncTombstoneStore.recordFavoriteAdd(normalizedId);
    } else {
      const removedIds: Array<number | string> = [id, normalizedId];
      for (const existingId of favoriteList.value) {
        if (isSameFavoriteId(existingId, normalizedId)) removedIds.push(existingId);
      }
      const prevLen = favoriteList.value.length;
      favoriteList.value = favoriteList.value.filter(
        (existingId) => !isSameFavoriteId(existingId, normalizedId)
      );
      mutated = favoriteList.value.length !== prevLen;
      syncTombstoneStore.recordFavoriteDelete(removedIds);
    }
    persistFavoriteList();
    if (mutated) {
      notifyFavoriteMutated();
    }
  };

  return {
    // 状态
    favoriteList,
    deviceFavorites,
    dislikeList,

    // Actions
    addToFavorite,
    getFavoriteTrackSnapshot,
    favoriteSnapshotRevision,
    exportExternalFavoriteSnapshots,
    removeFromFavorite,
    setFavoriteStateLocal,
    addToDislikeList,
    removeFromDislikeList,
    initializeFavoriteList,
    isFavorite,
    isDisliked,
    mergeRemoteFavorites
  };
});
