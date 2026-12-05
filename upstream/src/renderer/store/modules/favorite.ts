import { defineStore } from 'pinia';
import { ref } from 'vue';

import { getLikedList, likeSong } from '@/api/music';
import type { SongResult } from '@/types/music';
import {
  isLocalFavoriteSupportedSong,
  isNeteaseFavoriteSyncSupportedSong
} from '@/utils/androidBridge';
import { hasPermission } from '@/utils/auth';
import { compactExternalFavorite, normalizeFavoriteTrackId, toExternalSongResult, type ExternalFavoriteSnapshot } from '@/utils/externalTrack';
import { getLocalStorageItem, isBilibiliIdMatch, setLocalStorageItem } from '@/utils/playerUtils';
import { showBottomToast } from '@/utils/shortcutToast';
import { syncTombstoneStore } from '@/utils/syncTombstones';

const FAVORITE_SNAPSHOTS_STORAGE_KEY = 'favoriteTrackSnapshots_v1';

function sanitizeFavoriteSnapshot(track: SongResult): SongResult {
  const safeId = normalizeFavoriteTrackId(track.id);
  const artists = track.ar || track.artists || track.song?.artists || [];
  const album = track.al || track.album || track.song?.album || { id: 0, name: '', picUrl: '' };
  return {
    id: safeId,
    name: String(track.name || '未知歌曲'),
    picUrl: String(track.picUrl || album?.picUrl || ''),
    ar: artists,
    artists,
    al: album,
    album,
    dt: Number(track.dt || track.duration || track.song?.duration || 0) || 0,
    duration: Number(track.duration || track.dt || track.song?.duration || 0) || 0,
    count: Number(track.count) || 0,
    source: track.source,
    ...(track.externalTrack ? { externalTrack: { ...track.externalTrack } } : {}),
    ...((track as any).bvid ? { bvid: (track as any).bvid } : {}),
    ...((track as any).cid ? { cid: (track as any).cid } : {}),
    song: {
      id: safeId,
      name: String(track.name || '未知歌曲'),
      artists,
      album,
      duration: Number(track.dt || track.duration || track.song?.duration || 0) || 0
    }
  } as SongResult;
}

function readFavoriteSnapshots(): Record<string, SongResult> {
  return getLocalStorageItem<Record<string, SongResult>>(FAVORITE_SNAPSHOTS_STORAGE_KEY, {});
}

function writeFavoriteSnapshots(map: Record<string, SongResult>): void {
  setLocalStorageItem(FAVORITE_SNAPSHOTS_STORAGE_KEY, map);
}

/**
 * 收藏管理 Store
 * 负责：收藏列表、不喜欢列表的管理
 */
export const useFavoriteStore = defineStore('favorite', () => {
  // ==================== 状态 ====================
  const favoriteList = ref<Array<number | string>>(getLocalStorageItem('favoriteList', []));
  const dislikeList = ref<Array<number | string>>(getLocalStorageItem('dislikeList', []));
  const favoriteSnapshotRevision = ref(0);

  const saveFavoriteSnapshots = (snapshots: Record<string, SongResult>) => {
    writeFavoriteSnapshots(snapshots);
    favoriteSnapshotRevision.value++;
  };

  const exportExternalFavoriteSnapshots = (history: SongResult[]) => {
    const local = readFavoriteSnapshots();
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
    const snapshots = readFavoriteSnapshots();
    return snapshots[String(normalizeFavoriteTrackId(id))] || null;
  };

  /**
   * 添加到收藏列表
   */
  const addToFavorite = async (id: number | string, track?: SongResult) => {
    const candidate = track ?? { id };
    if (!isLocalFavoriteSupportedSong(candidate)) {
      showBottomToast('本地文件歌曲暂不支持收藏');
      return false;
    }

    const normalizedId = normalizeFavoriteTrackId(id);
    if (track && typeof normalizedId === 'string') {
      const snapshots = readFavoriteSnapshots();
      snapshots[normalizedId] = sanitizeFavoriteSnapshot(track);
      saveFavoriteSnapshots(snapshots);
    }

    // 检查是否已存在
    const isAlreadyInList = favoriteList.value.some((existingId) =>
      typeof normalizedId === 'string' && normalizedId.includes('--')
        ? isBilibiliIdMatch(existingId, normalizedId)
        : existingId === normalizedId || String(existingId) === String(normalizedId)
    );

    if (!isAlreadyInList) {
      favoriteList.value.push(normalizedId);
      setLocalStorageItem('favoriteList', favoriteList.value);
      syncTombstoneStore.recordFavoriteAdd(normalizedId);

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
            await likeSong(normalizedId, true);
          } catch (error) {
            console.error('收藏歌曲API调用失败:', error);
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
    const removedIds: Array<number | string> = [normalizedId];
    // 对于B站视频，需要根据bvid和cid来匹配
    if (typeof normalizedId === 'string' && normalizedId.includes('--')) {
      for (const existingId of favoriteList.value) {
        if (isBilibiliIdMatch(existingId, normalizedId)) removedIds.push(existingId);
      }
      favoriteList.value = favoriteList.value.filter(
        (existingId) => !isBilibiliIdMatch(existingId, normalizedId)
      );
    } else {
      favoriteList.value = favoriteList.value.filter(
        (existingId) => existingId !== normalizedId && String(existingId) !== String(normalizedId)
      );

      // 仅对可同步到网易云的数字 ID 且已真实登录网易云时调用 likeSong
      if (
        isNeteaseFavoriteSyncSupportedSong(candidate) &&
        typeof normalizedId === 'number' &&
        Number.isSafeInteger(normalizedId)
      ) {
        const { useUserStore } = await import('./user');
        const userStore = useUserStore();

        if (userStore.user && hasPermission(true)) {
          try {
            await likeSong(normalizedId, false);
          } catch (error) {
            console.error('取消收藏歌曲API调用失败:', error);
          }
        }
      }
    }
    const snapshots = readFavoriteSnapshots();
    let snapshotsChanged = false;
    for (const rid of removedIds) {
      if (Object.prototype.hasOwnProperty.call(snapshots, String(rid))) {
        delete snapshots[String(rid)];
        snapshotsChanged = true;
      }
    }
    if (snapshotsChanged) {
      saveFavoriteSnapshots(snapshots);
    }
    setLocalStorageItem('favoriteList', favoriteList.value);
    syncTombstoneStore.recordFavoriteDelete(removedIds);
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
   * 初始化收藏列表（从服务器同步）
   */
  const initializeFavoriteList = async () => {
    const { useUserStore } = await import('./user');
    const userStore = useUserStore();

    if (userStore.user && userStore.user.userId) {
      try {
        const res = await getLikedList(userStore.user.userId);
        if (res.data?.ids) {
          const serverList = res.data.ids.reverse();
          favoriteList.value = Array.from(new Set([...favoriteList.value, ...serverList]));
        }
      } catch (error) {
        console.error('获取服务器收藏列表失败，使用本地数据:', error);
      }
    }

    setLocalStorageItem('favoriteList', favoriteList.value);
  };

  /**
   * 检查歌曲是否已收藏
   */
  const isFavorite = (id: number | string): boolean => {
    if (id === undefined || id === null || id === '') return false;
    const normalizedId = normalizeFavoriteTrackId(id);
    return favoriteList.value.some((existingId) =>
      typeof normalizedId === 'string' && normalizedId.includes('--')
        ? isBilibiliIdMatch(existingId, normalizedId)
        : existingId === normalizedId || String(existingId) === String(normalizedId)
    );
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
      if (mode === 'replace') return Array.from(new Set(remoteArr));
      const merged = [...localArr];
      for (const id of remoteArr) {
        const exists = merged.some((existingId) =>
          typeof id === 'string' && id.includes('--')
            ? isBilibiliIdMatch(existingId, id)
            : existingId === id
        );
        if (!exists) merged.push(id);
      }
      return merged;
    };

    if (Array.isArray(remoteFavorites)) {
      const ids = mergeIdList(favoriteList.value, remoteFavorites);
      const local = readFavoriteSnapshots();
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
    const normalizedId = typeof id === 'string' && /^\d+$/.test(id) ? Number(id) : id;
    const isMatch = (existingId: number | string) =>
      typeof normalizedId === 'string' && normalizedId.includes('--')
        ? isBilibiliIdMatch(existingId, normalizedId)
        : existingId === normalizedId || String(existingId) === String(normalizedId);

    if (isFav) {
      if (!favoriteList.value.some(isMatch)) {
        favoriteList.value.push(normalizedId);
      }
      syncTombstoneStore.recordFavoriteAdd(normalizedId);
    } else {
      const removedIds: Array<number | string> = [id, normalizedId];
      for (const existingId of favoriteList.value) {
        if (isMatch(existingId)) removedIds.push(existingId);
      }
      favoriteList.value = favoriteList.value.filter((existingId) => !isMatch(existingId));
      syncTombstoneStore.recordFavoriteDelete(removedIds);
    }
    setLocalStorageItem('favoriteList', favoriteList.value);
  };

  return {
    // 状态
    favoriteList,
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
