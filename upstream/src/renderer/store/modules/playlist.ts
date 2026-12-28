import { useThrottleFn } from '@vueuse/core';
import { debounce } from 'lodash';
import { defineStore, storeToRefs } from 'pinia';
import { computed, ref, shallowRef } from 'vue';

import { audioService } from '@/services/audioService';
import { playbackRequestManager } from '@/services/playbackRequestManager';
import { SongSourceConfigManager } from '@/services/SongSourceConfigManager';
import type { SongResult } from '@/types/music';
import { isAndroid, isIOSNativeEnv } from '@/utils/androidBridge';
import {
  MAX_SINGLE_TRACK_RETRIES,
  type PlaybackFailureCode,
  shouldRetrySingleTrack
} from '@/utils/playbackDiagnostics';
import {
  notifyPlaybackBufferingRetry,
  notifyPlaybackUnavailable
} from '@/utils/playbackFeedback';
import { playbackNoticeRegistry } from '@/utils/playbackNoticeState';
import { performShuffle } from '@/utils/playerUtils';
import {
  canReuseQueuedNext,
  isNativeActiveTrackDifferent,
  resolvePreparedAdjacentHandoff,
  syncPlaylistIndexWithCurrentTrack
} from '@/utils/playlistIndexSync';
import { safeSetStorageString } from '@/utils/storageQuota';
import { syncTombstoneStore } from '@/utils/syncTombstones';

import { useIntelligenceModeStore } from './intelligenceMode';
import { useOfflineAvailabilityStore } from './offlineAvailability';
import { usePlayerCoreStore } from './playerCore';
import { useSettingsStore } from './settings';
import { useSleepTimerStore } from './sleepTimer';

export const ANDROID_MANUAL_SWITCH_GUARD_MS = 110;
export const ANDROID_MANUAL_PREPARED_HANDOFF_TTL_MS = 750;

const isAndroidAppOnly = (): boolean => isAndroid() && !isIOSNativeEnv();
const trackSourceKey = (song?: SongResult | null): string => String(song?.source || '');

const isOfflineNow = (): boolean => {
  try {
    return useOfflineAvailabilityStore().isOffline;
  } catch {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  }
};

/**
 * 精简 SongResult 对象，只保留持久化必要字段
 * 排除大体积字段：lyric, song, playMusicUrl, backgroundColor, primaryColor
 */
const minifySong = (s: SongResult) => {
  const isEphemeralLoopback = (u: unknown) =>
    /^http:\/\/127\.0\.0\.1:\d+\/selfhosted\//i.test(String(u || '').trim());
  const safePic = isEphemeralLoopback(s.picUrl) ? '' : s.picUrl;
  const safeAl = s.al
    ? {
        ...s.al,
        ...(isEphemeralLoopback(s.al.picUrl) ? { picUrl: '' } : {})
      }
    : s.al;
  return {
    id: s.id,
    name: s.name,
    picUrl: safePic,
    ar: s.ar?.map((a) => ({ id: a.id, name: a.name })),
    al: safeAl,
    source: s.source,
    dt: s.dt,
    ...(s.externalTrack ? { externalTrack: { ...s.externalTrack } } : {}),
    ...(s.selfHostedTrack ? { selfHostedTrack: { ...s.selfHostedTrack } } : {})
  };
};

const minifySongList = (list: SongResult[] | undefined) => list?.map(minifySong) ?? [];

/**
 * 防抖 localStorage 包装，降低写入频率
 * 通过 pendingWrites 跟踪未写入数据，beforeunload 时刷新
 */
const pendingWrites = new Map<string, string>();

const flushPendingWrites = () => {
  pendingWrites.forEach((value, key) => {
    try {
      safeSetStorageString(localStorage, key, value);
    } catch {
      // ignore quota error
    }
  });
  pendingWrites.clear();
};

const debouncedSetItem = debounce((key: string, value: string) => {
  try {
    safeSetStorageString(localStorage, key, value);
  } catch {
    // ignore quota error
  }
  pendingWrites.delete(key);
}, 2000);

const debouncedLocalStorage = {
  getItem: (key: string) => localStorage.getItem(key),
  setItem: (key: string, value: string) => {
    pendingWrites.set(key, value);
    debouncedSetItem(key, value);
  }
};

// 正常关闭或切后台时刷新未写入的队列数据（确保移动端冷启动可靠恢复队列）
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', flushPendingWrites);
  window.addEventListener('pagehide', flushPendingWrites);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      flushPendingWrites();
    }
  });
}

/**
 * 播放列表管理 Store
 * 负责：播放列表、索引、播放模式、预加载、上/下一首
 */
export const usePlaylistStore = defineStore(
  'playlist',
  () => {
    // ==================== 状态 ====================
    // 状态将由 pinia-plugin-persistedstate 自动从 localStorage 恢复
    const playList = shallowRef<SongResult[]>([]);
    const playListIndex = ref(0);
    const playMode = ref(0);
    const originalPlayList = shallowRef<SongResult[]>([]);
    const playListDrawerVisible = ref(false);

    // 连续失败计数器（用于防止无限循环）
    const consecutiveFailCount = ref(0);
    const MAX_CONSECUTIVE_FAILS = 3; // 最大连续失败次数
    const SINGLE_TRACK_MAX_RETRIES = MAX_SINGLE_TRACK_RETRIES; // 严格限制单曲最大重试 <= 2 次
    // 正在发起播放的目标歌曲ID（用于避免 setPlay 与 setPlayList 并发时索引错位）
    let pendingPlaySongId: string | number | null = null;
    // 切歌代际标识与延迟重试句柄：用于区分“被新切歌取消”和“真实播放失败”
    let switchGeneration = 0;
    let pendingSwitchTimer: ReturnType<typeof setTimeout> | null = null;
    let lastManualNextAt = -Infinity;
    let lastManualPrevAt = -Infinity;
    let pendingPreparedHandoff: {
      listRef: SongResult[];
      listLength: number;
      fromId: string;
      fromSource: string;
      fromIndex: number;
      targetId: string;
      targetSource: string;
      targetIndex: number;
      gen: number;
      createdAt: number;
    } | null = null;

    const recordPendingPreparedHandoff = (
      fromTrack: SongResult | null | undefined,
      fromIndex: number,
      targetTrack: SongResult,
      targetIndex: number,
      gen: number
    ) => {
      pendingPreparedHandoff = {
        listRef: playList.value,
        listLength: playList.value.length,
        fromId: String(fromTrack?.id ?? ''),
        fromSource: trackSourceKey(fromTrack),
        fromIndex,
        targetId: String(targetTrack.id ?? ''),
        targetSource: trackSourceKey(targetTrack),
        targetIndex,
        gen,
        createdAt: Date.now()
      };
    };

    const consumePendingPreparedHandoff = (
      playerCore: ReturnType<typeof usePlayerCoreStore>,
      gen: number,
      allowConsume: boolean
    ): { targetIndex: number; superseded: boolean } => {
      const pending = pendingPreparedHandoff;
      pendingPreparedHandoff = null;
      if (!allowConsume || !pending || !isAndroidAppOnly()) {
        return { targetIndex: -1, superseded: false };
      }
      const age = Date.now() - pending.createdAt;
      if (
        !playerCore.userPlayIntent ||
        !playerCore.isPlay ||
        age < 0 ||
        age > ANDROID_MANUAL_PREPARED_HANDOFF_TTL_MS ||
        pending.gen !== gen - 1 ||
        playList.value !== pending.listRef ||
        playList.value.length !== pending.listLength ||
        (pending.fromId === pending.targetId && pending.fromSource === pending.targetSource)
      ) {
        return { targetIndex: -1, superseded: false };
      }
      const current = playerCore.playMusic;
      const fromItem = playList.value[pending.fromIndex];
      const targetItem = playList.value[pending.targetIndex];
      if (
        !fromItem ||
        !targetItem ||
        String(current?.id ?? '') !== pending.fromId ||
        trackSourceKey(current) !== pending.fromSource ||
        String(fromItem.id ?? '') !== pending.fromId ||
        trackSourceKey(fromItem) !== pending.fromSource ||
        String(targetItem.id ?? '') !== pending.targetId ||
        trackSourceKey(targetItem) !== pending.targetSource
      ) {
        return { targetIndex: -1, superseded: false };
      }
      return { targetIndex: pending.targetIndex, superseded: true };
    };

    const clearPendingSwitchTimer = () => {
      if (pendingSwitchTimer !== null) {
        clearTimeout(pendingSwitchTimer);
        pendingSwitchTimer = null;
      }
    };

    const advanceSwitchGeneration = (): number => {
      clearPendingSwitchTimer();
      return ++switchGeneration;
    };

    /**
     * 当队列为空或仅剩1首歌曲时，自动拉取推荐新歌追加到播放列表，确保不点暂停就能持续连播
     */
    const appendRecommendedSongsIfNeeded = async (excludeId?: string | number): Promise<boolean> => {
      try {
        const { getRecommendMusic } = await import('@/api/home');
        const { data } = await getRecommendMusic({ limit: 20 });
        const rawList = Array.isArray(data?.result) ? data.result : [];
        if (rawList.length === 0) return false;

        const existingIds = new Set(playList.value.map((s) => String(s.id)));
        if (excludeId !== undefined && excludeId !== null) {
          existingIds.add(String(excludeId));
        }

        const mapped: SongResult[] = rawList
          .map((item: any) => ({
            ...item,
            id: item.id,
            name: item.name,
            source: 'netease' as const,
            picUrl: item.picUrl || item.song?.album?.picUrl || '',
            dt: item.song?.duration || item.dt || 0,
            al: item.song?.album || {
              picUrl: item.picUrl || '',
              name: item.name || '',
              id: item.id
            },
            ar: item.song?.artists || []
          }))
          .filter((s: SongResult) => s.id && !existingIds.has(String(s.id)));

        if (mapped.length === 0) return false;

        playList.value = [...playList.value, ...mapped];
        if (originalPlayList.value.length > 0) {
          originalPlayList.value = [...originalPlayList.value, ...mapped];
        }
        console.log(`[PlaylistStore] 自动补充 ${mapped.length} 首推荐歌曲以保持连续播放`);
        return true;
      } catch (e) {
        console.warn('[PlaylistStore] 自动补充推荐歌曲失败:', e);
        return false;
      }
    };

    // ==================== Computed ====================
    const currentPlayList = computed(() => playList.value);
    const currentPlayListIndex = computed(() => playListIndex.value);

    // ==================== Actions ====================

    // Prepare immediate successor first; in sequential list mode, optionally URL-prefetch the 2nd successor.
    const preloadNextSongs = async (currentIndex: number): Promise<void> => {
      const list = playList.value;
      if (list.length < 2 || !list[currentIndex]) return;
      const nextIndex = (currentIndex + 1) % list.length;
      const next = list[nextIndex];
      const current = list[currentIndex];
      const core = usePlayerCoreStore();
      if (!next || current.id !== core.playMusic?.id || current.id === next.id) return;
      const stillFirst = () =>
        playList.value === list && list[currentIndex] === current &&
        list[nextIndex] === next && current.id === core.playMusic?.id;
      const firstOk = await core.prepareNextSong({ ...next }, stillFirst);
      if (!firstOk || playMode.value !== 0 || list.length < 3 || !stillFirst()) return;
      const secondIndex = (currentIndex + 2) % list.length;
      const second = list[secondIndex];
      if (!second || second.id === current.id || second.id === next.id) return;
      if (second.isPodcast || second.playMusicUrl ||
          (second.source && second.source !== 'netease') ||
          (second as any).externalProvider || (second as any).externalId ||
          (second as any).bvid ||
          /^(local_|dl_|ext_|BV)/.test(String(second.id)) ||
          !/^\d+$/.test(String(second.id))) return;
      await core.prepareNextSong(
        { ...second },
        () => playMode.value === 0 && stillFirst() && list[secondIndex] === second,
        { urlOnly: true }
      );
    };

    /**
     * 应用随机播放
     */
    const shufflePlayList = () => {
      pendingPreparedHandoff = null;
      console.log('[PlaylistStore] shufflePlayList called');
      if (playList.value.length === 0) return;

      // 保存原始列表
      if (originalPlayList.value.length === 0) {
        console.log('[PlaylistStore] Saving original list, length:', playList.value.length);
        originalPlayList.value = [...playList.value];
      }

      const currentSong = playList.value[playListIndex.value];
      console.log('[PlaylistStore] Current song before shuffle:', currentSong?.name);

      // 执行洗牌
      const shuffled = performShuffle([...playList.value], currentSong);
      // 确保触发 shallowRef 的响应式
      playList.value = [...shuffled];
      playListIndex.value = 0;

      console.log('[PlaylistStore] List shuffled, new length:', playList.value.length);
      console.log('[PlaylistStore] New first song:', playList.value[0]?.name);
    };

    /**
     * 恢复原始播放列表顺序
     */
    const restoreOriginalOrder = () => {
      pendingPreparedHandoff = null;
      console.log('[PlaylistStore] restoreOriginalOrder called');
      if (originalPlayList.value.length === 0) return;

      const currentSong = playList.value[playListIndex.value];
      console.log('[PlaylistStore] Current song before restore:', currentSong?.name);

      playList.value = [...originalPlayList.value];
      originalPlayList.value = [];

      // 找到当前歌曲在原始列表中的索引
      if (currentSong) {
        const index = playList.value.findIndex((s) => s.id === currentSong.id);
        if (index !== -1) {
          playListIndex.value = index;
        }
      }
      console.log('[PlaylistStore] Original order restored, new index:', playListIndex.value);
    };

    /**
     * 设置播放列表
     */
    const setPlayList = (
      list: SongResult[],
      keepIndex: boolean = false,
      fromIntelligenceMode: boolean = false
    ) => {
      pendingPreparedHandoff = null;
      // 如果不是从心动模式调用，清除心动模式状态并切换播放模式
      if (!fromIntelligenceMode) {
        const intelligenceStore = useIntelligenceModeStore();
        console.log('[PlaylistStore.setPlayList] 检查心动模式状态:', {
          isIntelligenceMode: intelligenceStore.isIntelligenceMode,
          currentPlayMode: playMode.value,
          fromIntelligenceMode
        });

        if (intelligenceStore.isIntelligenceMode) {
          console.log('[PlaylistStore] 退出心动模式，切换播放模式为顺序播放');
          playMode.value = 0;
          // 清除心动模式状态
          intelligenceStore.clearIntelligenceMode(true);
          console.log('[PlaylistStore] 心动模式已退出，新的播放模式:', playMode.value);
        }
      }

      // 当新播放列表长度>1时，清除FM模式标志（FM播放列表只有1首）
      if (list.length > 1) {
        const playerCore = usePlayerCoreStore();
        playerCore.isFmPlaying = false;
      }

      if (list.length === 0) {
        playList.value = [];
        playListIndex.value = 0;
        originalPlayList.value = [];
        return;
      }

      const playerCore = usePlayerCoreStore();
      const { playMusic } = storeToRefs(playerCore);

      // 根据当前播放模式处理新的播放列表
      const targetSongId = pendingPlaySongId ?? playMusic.value?.id;
      if (playMode.value === 2) {
        // 随机模式
        console.log('随机模式下设置新播放列表，保存原始顺序并洗牌');

        originalPlayList.value = [...list];

        const currentSong =
          (targetSongId !== undefined && targetSongId !== null
            ? list.find((s) => String(s.id) === String(targetSongId))
            : undefined) || playMusic.value;
        const shuffledList = performShuffle(list, currentSong);

        if (currentSong && currentSong.id) {
          const currentSongIndex = shuffledList.findIndex(
            (song) => String(song.id) === String(currentSong.id)
          );
          playListIndex.value =
            currentSongIndex !== -1 ? currentSongIndex : keepIndex ? Math.max(0, playListIndex.value) : 0;
        } else {
          playListIndex.value = keepIndex ? Math.max(0, playListIndex.value) : 0;
        }

        playList.value = shuffledList;
      } else {
        console.log('顺序/循环模式下设置新播放列表');
        if (originalPlayList.value.length > 0) {
          originalPlayList.value = [];
        }

        if (!keepIndex) {
          const foundIndex =
            targetSongId !== undefined && targetSongId !== null
              ? list.findIndex((item) => String(item.id) === String(targetSongId))
              : -1;
          playListIndex.value = foundIndex !== -1 ? foundIndex : 0;
        } else {
          playListIndex.value = Math.min(Math.max(0, playListIndex.value), list.length - 1);
        }

        playList.value = list;
      }
      // 随机模式下也对 keepIndex 进行边界钳制
      if (keepIndex && playList.value.length > 0) {
        playListIndex.value = Math.min(Math.max(0, playListIndex.value), playList.value.length - 1);
      }
      // pinia-plugin-persistedstate 会自动保存状态
    };

    /**
     * 添加到下一首播放（随机模式下直接在当前队列局部插入，绝不重新洗牌或破坏 originalPlayList）
     */
    const addToNextPlay = (song: SongResult) => {
      pendingPreparedHandoff = null;
      const list = [...playList.value];
      if (list.length === 0) {
        playList.value = [song];
        playListIndex.value = 0;
        if (playMode.value === 2) {
          originalPlayList.value = [song];
        }
        return;
      }

      let nextCurrentIndex = Math.max(0, Math.min(playListIndex.value, list.length - 1));
      const existingIndex = list.findIndex((item) => String(item.id) === String(song.id));

      if (existingIndex === nextCurrentIndex) {
        list[existingIndex] = song;
        playList.value = list;
        playListIndex.value = nextCurrentIndex;
        return;
      }

      if (existingIndex !== -1) {
        list.splice(existingIndex, 1);
        if (existingIndex < nextCurrentIndex) {
          nextCurrentIndex = Math.max(0, nextCurrentIndex - 1);
        }
      }

      const insertIndex = Math.min(list.length, nextCurrentIndex + 1);
      list.splice(insertIndex, 0, song);
      playList.value = list;
      playListIndex.value = nextCurrentIndex;

      if (
        playMode.value === 2 &&
        !originalPlayList.value.some((item) => String(item.id) === String(song.id))
      ) {
        originalPlayList.value = [...originalPlayList.value, song];
      }
    };

    /**
     * 拖拽重排播放队列（保持当前播放歌曲索引精确对齐）
     */
    const reorderPlayList = (fromIndex: number, toIndex: number) => {
      pendingPreparedHandoff = null;
      const list = [...playList.value];
      if (
        fromIndex === toIndex ||
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= list.length ||
        toIndex >= list.length
      ) {
        return;
      }
      const currentSongId = list[playListIndex.value]?.id;
      const [moved] = list.splice(fromIndex, 1);
      list.splice(toIndex, 0, moved);
      playList.value = list;
      if (currentSongId !== undefined && currentSongId !== null) {
        const nextIdx = list.findIndex((item) => String(item.id) === String(currentSongId));
        if (nextIdx !== -1) {
          playListIndex.value = nextIdx;
        }
      }
    };

    /**
     * 保存任意曲目列表为本地自建歌单（与云同步 xiaopang_custom_playlists_v1 打通）
     */
    const saveCustomPlaylist = (
      name: string,
      tracks: SongResult[]
    ): { ok: boolean; count: number; id?: string } => {
      const trimmed = name.trim();
      if (!trimmed || !Array.isArray(tracks) || tracks.length === 0) {
        return { ok: false, count: 0 };
      }
      const STORAGE_KEY = 'xiaopang_custom_playlists_v1';
      let existing: any[] = [];
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) existing = parsed;
        }
      } catch {
        existing = [];
      }
      const id = `custom_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const entry = {
        id,
        name: trimmed,
        updatedAt: Date.now(),
        tracks: minifySongList(tracks)
      };
      existing.unshift(entry);
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(existing.slice(0, 100)));
        syncTombstoneStore.recordPlaylistUpsert(
          id,
          entry.tracks.map((t) => t?.id).filter((tid): tid is string | number => tid !== undefined && tid !== null),
          entry.updatedAt
        );
      } catch {
        return { ok: false, count: 0 };
      }
      return { ok: true, count: entry.tracks.length, id };
    };

    const deleteCustomPlaylist = (playlistId: string | number): boolean => {
      const STORAGE_KEY = 'xiaopang_custom_playlists_v1';
      const targetId = String(playlistId || '').trim();
      if (!targetId) return false;
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        const list = raw ? JSON.parse(raw) : [];
        if (Array.isArray(list)) {
          const next = list.filter((p: any) => String(p?.id || '') !== targetId);
          localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
        }
        syncTombstoneStore.recordPlaylistDelete(targetId);
        return true;
      } catch {
        return false;
      }
    };

    const removeTrackFromCustomPlaylist = (
      playlistId: string | number,
      trackId: string | number
    ): boolean => {
      const STORAGE_KEY = 'xiaopang_custom_playlists_v1';
      const targetPlId = String(playlistId || '').trim();
      const targetTrackId = String(trackId || '').trim();
      if (!targetPlId || !targetTrackId) return false;
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        const list = raw ? JSON.parse(raw) : [];
        if (!Array.isArray(list)) return false;
        const now = Date.now();
        const next = list.map((p: any) => {
          if (String(p?.id || '') !== targetPlId) return p;
          const tracks = Array.isArray(p.tracks) ? p.tracks : [];
          return {
            ...p,
            updatedAt: now,
            tracks: tracks.filter((t: any) => String(t?.id ?? '') !== targetTrackId)
          };
        });
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
        syncTombstoneStore.recordPlaylistTrackDelete(targetPlId, targetTrackId, now);
        return true;
      } catch {
        return false;
      }
    };

    /**
     * 一键保存当前播放队列为本地自建歌单（与云同步 xiaopang_custom_playlists_v1 打通）
     */
    const saveCurrentQueueAsCustomPlaylist = (name: string): { ok: boolean; count: number; id?: string } => {
      return saveCustomPlaylist(name, playList.value);
    };

    /**
     * 从播放列表移除歌曲
     */
    const removeFromPlayList = (id: number | string) => {
      pendingPreparedHandoff = null;
      const index = playList.value.findIndex((item) => item.id === id);
      if (index === -1) return;

      const playerCore = usePlayerCoreStore();
      const { playMusic } = storeToRefs(playerCore);

      // 如果删除的是当前播放的歌曲，先切换到下一首
      if (id === playMusic.value.id) {
        nextPlay();
      }

      const newPlayList = [...playList.value];
      newPlayList.splice(index, 1);
      setPlayList(newPlayList);
    };

    /**
     * 清空播放列表（立即停播并取消在途请求与切歌重试）
     */
    const clearPlayAll = async () => {
      advanceSwitchGeneration();
      pendingPlaySongId = null;
      pendingPreparedHandoff = null;
      lastManualNextAt = -Infinity;
      lastManualPrevAt = -Infinity;
      consecutiveFailCount.value = 0;
      playbackRequestManager.cancelAllRequests();

      const playerCore = usePlayerCoreStore();
      playerCore.cancelPlaybackCheck();
      audioService.stop();
      playerCore.setIsPlay(false);
      playerCore.userPlayIntent = false;
      playerCore.playMusic = {} as SongResult;
      playerCore.playMusicUrl = '';

      playList.value = [];
      playListIndex.value = 0;
      originalPlayList.value = [];
      // 只清除 playerCore 的 localStorage 与断点进度
      localStorage.removeItem('currentPlayMusic');
      localStorage.removeItem('currentPlayMusicUrl');
      localStorage.removeItem('playProgress');
    };

    /**
     * 仅清空后续队列（保留当前正在播放的曲目）
     */
    const clearUpcomingQueue = (): { removedCount: number; keptSong: SongResult | null } => {
      pendingPreparedHandoff = null;
      if (playList.value.length <= 1) {
        return { removedCount: 0, keptSong: playList.value[0] || null };
      }
      const playerCore = usePlayerCoreStore();
      const byIndex = playList.value[playListIndex.value];
      const byCurrentId =
        playerCore.playMusic?.id !== undefined && playerCore.playMusic?.id !== null
          ? playList.value.find((s) => String(s.id) === String(playerCore.playMusic.id))
          : undefined;
      const kept = byCurrentId || byIndex || playList.value[0];
      const removedCount = Math.max(0, playList.value.length - 1);
      playList.value = kept ? [kept] : [];
      playListIndex.value = 0;
      originalPlayList.value = playMode.value === 2 && kept ? [kept] : [];
      return { removedCount, keptSong: kept || null };
    };

    /**
     * 切换播放模式
     */
    const togglePlayMode = async () => {
      const wasRandom = playMode.value === 2;
      const wasIntelligence = playMode.value === 3;

      // 心动模式(3)不参与循环切换，仅通过 SearchBar 入口进入
      // 如果当前是心动模式，切换回顺序播放
      const newMode = wasIntelligence ? 0 : (playMode.value + 1) % 3;

      const isRandom = newMode === 2;

      console.log(`[PlaylistStore] togglePlayMode: ${playMode.value} -> ${newMode}`);
      playMode.value = newMode;

      // 切换到随机模式时洗牌
      if (isRandom && !wasRandom && playList.value.length > 0) {
        shufflePlayList();
        console.log('切换到随机模式，洗牌播放列表');
      }

      // 从随机模式切换出去时恢复原始顺序
      if (!isRandom && wasRandom) {
        restoreOriginalOrder();
        console.log('切换出随机模式，恢复原始顺序');
      }

      // 从心动模式切换出去
      if (wasIntelligence) {
        console.log('退出心动模式');
        const intelligenceStore = useIntelligenceModeStore();
        intelligenceStore.clearIntelligenceMode(true);
      }
    };

    /**
     * 校准 playListIndex 与 playerCore.playMusic 的真实对应关系；
     * 若当前曲目不在队列中则插入到当前索引位，保证「下一首 → 上一首」严格回到原曲
     */
    const alignQueueIndexWithCurrentTrack = (currentTrack?: SongResult | null) => {
      const aligned = syncPlaylistIndexWithCurrentTrack(
        playList.value,
        playListIndex.value,
        currentTrack
      );
      if (aligned.mutated) {
        playList.value = aligned.playList;
        if (
          originalPlayList.value.length > 0 &&
          currentTrack?.id !== undefined &&
          currentTrack?.id !== null &&
          !originalPlayList.value.some((item) => String(item.id) === String(currentTrack.id))
        ) {
          originalPlayList.value = [{ ...currentTrack }, ...originalPlayList.value];
        }
      }
      playListIndex.value = aligned.playListIndex;
    };

    const tryPreparedAdjacent = (song: SongResult, index: number, gen: number, previous: boolean): boolean => {
      const bridge = window.AlgerAndroid;
      const core = usePlayerCoreStore();
      if (!bridge || !(previous ? bridge.audioTryPreparedPrevious : bridge.audioTryPreparedNext) ||
          !core.isPlaying || core.playMusic.playLoading || song.isPodcast || song.isDownloadedTrack ||
          song.playMusicUrl?.startsWith('local://')) return false;
      const from = core.playMusic.id;
      if (gen !== switchGeneration || playList.value[index]?.id !== song.id ||
          from !== core.playMusic.id || !core.userPlayIntent) return false;
      const settings = useSettingsStore().setData;
      if (SongSourceConfigManager.getConfig(song.id) ||
          settings.enabledMusicSources?.some((key: string) => ['custom', 'lxMusic'].includes(key))) return false;
      const accepted = previous
        ? bridge.audioTryPreparedPrevious?.(String(from), String(song.id))
        : bridge.audioTryPreparedNext?.(String(from), String(song.id));
      if (accepted) consecutiveFailCount.value = 0;
      return Boolean(accepted); // native-track-changed updates the UI after a successful handoff.
    };

    /**
     * 下一首
     * @param singleTrackRetryCount 单曲重试次数（同一首歌的重试）
     */
    const _nextPlay = async (
      singleTrackRetryCount: number = 0,
      expectedGen?: number,
      fromAndroidManual: boolean = false
    ) => {
      const gen =
        singleTrackRetryCount === 0 && expectedGen === undefined
          ? advanceSwitchGeneration()
          : (expectedGen ?? switchGeneration);
      try {
        const playerCore = usePlayerCoreStore();
        const sleepTimerStore = useSleepTimerStore();

        // 若播放列表为空，先保留当前曲目在 playList[0]，再向后追加推荐歌曲，避免初始曲目被丢弃
        if (playList.value.length === 0) {
          if (playerCore.playMusic?.id) {
            playList.value = [{ ...playerCore.playMusic }];
            playListIndex.value = 0;
          }
          await appendRecommendedSongsIfNeeded(playerCore.playMusic?.id);
          if (gen !== switchGeneration || playList.value.length === 0) {
            return;
          }
        }

        // 检查是否超过最大连续失败次数
        if (consecutiveFailCount.value >= MAX_CONSECUTIVE_FAILS) {
          console.error(`[nextPlay] 连续${MAX_CONSECUTIVE_FAILS}首歌曲播放失败，停止播放`);
          notifyPlaybackUnavailable(playerCore.playMusic?.name, {
            isOffline: isOfflineNow()
          });
          consecutiveFailCount.value = 0; // 重置计数器
          playerCore.setIsPlay(false);
          return;
        }

        // 正常切歌（非单曲重试）前，先以当前正在播放的曲目（或极短窗口内仍存在于同队列的手动 prepared 目标）校准索引
        let supersededPendingPrepared = false;
        if (singleTrackRetryCount === 0 && expectedGen === undefined) {
          const handoffBase = consumePendingPreparedHandoff(
            playerCore,
            gen,
            fromAndroidManual
          );
          supersededPendingPrepared = handoffBase.superseded;
          if (supersededPendingPrepared) {
            playListIndex.value = handoffBase.targetIndex;
          } else {
            alignQueueIndexWithCurrentTrack(playerCore.playMusic);
          }
        }

        // 仅当用户主动开启「列表播完定时关闭」时，播到最后一首才停止；
        // 正常情况下只要用户未点暂停，播完最后一首将自动无缝续播下一首/循环连播
        if (
          sleepTimerStore.sleepTimer.type === 'end' &&
          playListIndex.value >= playList.value.length - 1
        ) {
          sleepTimerStore.stopPlayback();
          console.log('[nextPlay] 定时关闭（播完当前列表）触发，停止播放');
          playerCore.setIsPlay(false);
          audioService.pause();
          return;
        }

        // 若当前队列只有 1 首歌（例如只点了单曲），播完时自动拉取推荐新歌续播，
        // 离线拉取失败时则回退重播当前曲目，确保不会突然静音断播
        if (playList.value.length === 1 && singleTrackRetryCount === 0 && expectedGen === undefined) {
          await appendRecommendedSongsIfNeeded(playList.value[0]?.id);
          if (gen !== switchGeneration) return;
        }

        const currentIndex = playListIndex.value;
        const nowPlayListIndex = (playListIndex.value + 1) % playList.value.length;
        const nextSong = { ...playList.value[nowPlayListIndex] };
        // 清理上一次残留的过期进度，确保下一首总是从头播放
        localStorage.removeItem('playProgress');

        if (singleTrackRetryCount === 0 && expectedGen === undefined) {
          const fromTrack = playerCore.playMusic;
          const handoff = resolvePreparedAdjacentHandoff({
            targetSongId: nextSong.id,
            tryPrepared: () =>
              supersededPendingPrepared
                ? false
                : tryPreparedAdjacent(nextSong, nowPlayListIndex, gen, false),
            cancelPreparedStart: (target) => window.AlgerAndroid?.audioCancelPreparedStart?.(target),
            isStillCurrent: () => gen === switchGeneration
          });
          if (handoff) {
            if (fromAndroidManual && isAndroidAppOnly()) {
              recordPendingPreparedHandoff(fromTrack, currentIndex, nextSong, nowPlayListIndex, gen);
            }
            return;
          }
        }
        if (gen !== switchGeneration) return;

        // 同一首歌重试时强制刷新在线 URL，避免卡在失效链接上
        if (singleTrackRetryCount > 0 && !nextSong.playMusicUrl?.startsWith('local://')) {
          nextSong.playMusicUrl = undefined;
          nextSong.expiredAt = undefined;
        }

        console.log(
          `[nextPlay] 尝试播放: ${nextSong.name}, 索引: ${currentIndex} -> ${nowPlayListIndex}, 单曲重试: ${singleTrackRetryCount}/${SINGLE_TRACK_MAX_RETRIES}, 连续失败: ${consecutiveFailCount.value}/${MAX_CONSECUTIVE_FAILS}`
        );

        const outcome = await playerCore.handlePlayMusicWithOutcome(nextSong, true, undefined, {
          manualTrackSelection: fromAndroidManual
        });
        if (
          gen !== switchGeneration ||
          (isAndroidAppOnly() && !playerCore.userPlayIntent) ||
          outcome === 'cancelled' ||
          outcome === 'autoplay-blocked'
        ) {
          return;
        }

        if (outcome === 'playing') {
          // 播放成功，重置所有计数器并更新索引
          consecutiveFailCount.value = 0;
          playListIndex.value = nowPlayListIndex;
          console.log(`[nextPlay] 播放成功，索引已更新为: ${nowPlayListIndex}`);
        } else {
          console.error(`[nextPlay] 播放失败: ${nextSong.name}`);
          const failureCode = (playerCore.lastFailureCode || 'source-unavailable') as PlaybackFailureCode;

          // 单曲重试逻辑（严格限制 <= 2 次，无网络/无可用源/本地文件失效立即终止重试）
          if (failureCode !== 'timeout' && shouldRetrySingleTrack(singleTrackRetryCount, failureCode)) {
            console.log(
              `[nextPlay] 单曲重试 ${singleTrackRetryCount + 1}/${SINGLE_TRACK_MAX_RETRIES}`
            );
            notifyPlaybackBufferingRetry(nextSong.name, { isOffline: isOfflineNow() });
            clearPendingSwitchTimer();
            pendingSwitchTimer = setTimeout(() => {
              pendingSwitchTimer = null;
              if (gen !== switchGeneration || (isAndroidAppOnly() && !usePlayerCoreStore().userPlayIntent)) return;
              void _nextPlay(singleTrackRetryCount + 1, gen);
            }, 1000);
          } else {
            // 单曲重试次数用尽，递增连续失败计数，尝试下一首（绝不删除队列曲目）
            consecutiveFailCount.value++;
            console.log(
              `[nextPlay] 单曲重试用尽 (reason=${failureCode})，连续失败计数: ${consecutiveFailCount.value}/${MAX_CONSECUTIVE_FAILS}`
            );

            // 离线安静模式：由顶部 OfflineBanner 静默告知离线状态，切勿连环弹窗
            if (failureCode === 'offline' || isOfflineNow()) {
              playerCore.setIsPlay(false);
              return;
            }

            if (playList.value.length > 1) {
              // 更新索引到失败的歌曲位置，这样下次自动跳过会继续往下
              playListIndex.value = nowPlayListIndex;
              notifyPlaybackUnavailable(nextSong.name, {
                isOffline: isOfflineNow(),
                isLocal: Boolean(nextSong.playMusicUrl?.startsWith('local://'))
              });

              clearPendingSwitchTimer();
              pendingSwitchTimer = setTimeout(() => {
                pendingSwitchTimer = null;
                if (gen !== switchGeneration || (isAndroidAppOnly() && !usePlayerCoreStore().userPlayIntent)) return;
                void _nextPlay(0, gen);
              }, 500);
            } else {
              // 只有一首歌且失败
              notifyPlaybackUnavailable(nextSong.name, {
                isOffline: isOfflineNow(),
                isLocal: Boolean(nextSong.playMusicUrl?.startsWith('local://'))
              });
              playerCore.setIsPlay(false);
            }
          }
        }
      } catch (error) {
        console.error('切换下一首出错:', error);
      }
    };

    const nextPlay = useThrottleFn(_nextPlay, 500);

    const manualNextPlay = () => {
      if (!isAndroidAppOnly()) {
        return nextPlay();
      }
      const now = Date.now();
      const elapsed = now - lastManualNextAt;
      if (elapsed >= 0 && elapsed < ANDROID_MANUAL_SWITCH_GUARD_MS) {
        return;
      }
      lastManualNextAt = now;
      return _nextPlay(0, undefined, true);
    };

    /**
     * 上一首（绝不因快切取消或单曲失败而 splice 删除队列歌曲）
     */
    const _prevPlay = async (
      singleTrackRetryCount: number = 0,
      expectedGen?: number,
      fromAndroidManual: boolean = false
    ) => {
      const gen =
        singleTrackRetryCount === 0 && expectedGen === undefined
          ? advanceSwitchGeneration()
          : (expectedGen ?? switchGeneration);
      try {
        const playerCore = usePlayerCoreStore();
        if (playList.value.length === 0) {
          if (playerCore.playMusic?.id) {
            playList.value = [{ ...playerCore.playMusic }];
            playListIndex.value = 0;
          } else {
            return;
          }
        }

        if (consecutiveFailCount.value >= MAX_CONSECUTIVE_FAILS) {
          notifyPlaybackUnavailable(playerCore.playMusic?.name, {
            isOffline: isOfflineNow()
          });
          consecutiveFailCount.value = 0;
          playerCore.setIsPlay(false);
          return;
        }

        // 切换上一首前，先根据当前正在播放的曲目（或极短窗口内仍存在于同队列的手动 prepared 目标）校准索引
        let supersededPendingPrepared = false;
        if (singleTrackRetryCount === 0 && expectedGen === undefined) {
          const handoffBase = consumePendingPreparedHandoff(
            playerCore,
            gen,
            fromAndroidManual
          );
          supersededPendingPrepared = handoffBase.superseded;
          if (supersededPendingPrepared) {
            playListIndex.value = handoffBase.targetIndex;
          } else {
            alignQueueIndexWithCurrentTrack(playerCore.playMusic);
          }
        }

        const currentIndex = playListIndex.value;
        const nowPlayListIndex =
          (playListIndex.value - 1 + playList.value.length) % playList.value.length;

        const prevSong = { ...playList.value[nowPlayListIndex] };
        localStorage.removeItem('playProgress');
        if (singleTrackRetryCount === 0 && expectedGen === undefined) {
          const fromTrack = playerCore.playMusic;
          const handoff = resolvePreparedAdjacentHandoff({
            targetSongId: prevSong.id,
            tryPrepared: () =>
              supersededPendingPrepared
                ? false
                : tryPreparedAdjacent(prevSong, nowPlayListIndex, gen, true),
            cancelPreparedStart: (target) => window.AlgerAndroid?.audioCancelPreparedStart?.(target),
            isStillCurrent: () => gen === switchGeneration
          });
          if (handoff) {
            if (fromAndroidManual && isAndroidAppOnly()) {
              recordPendingPreparedHandoff(fromTrack, currentIndex, prevSong, nowPlayListIndex, gen);
            }
            return;
          }
        }
        if (gen !== switchGeneration) return;
        if (singleTrackRetryCount > 0 && !prevSong.playMusicUrl?.startsWith('local://')) {
          prevSong.playMusicUrl = undefined;
          prevSong.expiredAt = undefined;
        }

        console.log(
          `[prevPlay] 尝试播放上一首: ${prevSong.name}, 索引: ${currentIndex} -> ${nowPlayListIndex}, 重试: ${singleTrackRetryCount}/${SINGLE_TRACK_MAX_RETRIES}`
        );

        const outcome = await playerCore.handlePlayMusicWithOutcome(prevSong, true, undefined, {
          manualTrackSelection: fromAndroidManual
        });
        if (
          gen !== switchGeneration ||
          (isAndroidAppOnly() && !playerCore.userPlayIntent) ||
          outcome === 'cancelled' ||
          outcome === 'autoplay-blocked'
        ) {
          return;
        }

        if (outcome === 'playing') {
          consecutiveFailCount.value = 0;
          playListIndex.value = nowPlayListIndex;
          console.log(`[prevPlay] 播放成功，索引已更新为: ${nowPlayListIndex}`);
          return;
        }

        const failureCode = (playerCore.lastFailureCode || 'source-unavailable') as PlaybackFailureCode;
        if (failureCode !== 'timeout' && shouldRetrySingleTrack(singleTrackRetryCount, failureCode)) {
          notifyPlaybackBufferingRetry(prevSong.name, { isOffline: isOfflineNow() });
          clearPendingSwitchTimer();
          pendingSwitchTimer = setTimeout(() => {
            pendingSwitchTimer = null;
            if (gen !== switchGeneration || (isAndroidAppOnly() && !usePlayerCoreStore().userPlayIntent)) return;
            void _prevPlay(singleTrackRetryCount + 1, gen);
          }, 1000);
          return;
        }

        consecutiveFailCount.value++;
        if (failureCode === 'offline' || isOfflineNow()) {
          playerCore.setIsPlay(false);
          return;
        }

        notifyPlaybackUnavailable(prevSong.name, {
          isOffline: isOfflineNow(),
          isLocal: Boolean(prevSong.playMusicUrl?.startsWith('local://'))
        });

        if (playList.value.length > 1) {
          playListIndex.value = nowPlayListIndex;
          clearPendingSwitchTimer();
          pendingSwitchTimer = setTimeout(() => {
            pendingSwitchTimer = null;
            if (gen !== switchGeneration || (isAndroidAppOnly() && !usePlayerCoreStore().userPlayIntent)) return;
            void _prevPlay(0, gen);
          }, 500);
        } else {
          playerCore.setIsPlay(false);
        }
      } catch (error) {
        console.error('切换上一首出错:', error);
      }
    };

    const prevPlay = useThrottleFn(_prevPlay, 500);

    const manualPrevPlay = () => {
      if (!isAndroidAppOnly()) {
        return prevPlay();
      }
      const now = Date.now();
      const elapsed = now - lastManualPrevAt;
      if (elapsed >= 0 && elapsed < ANDROID_MANUAL_SWITCH_GUARD_MS) {
        return;
      }
      lastManualPrevAt = now;
      return _prevPlay(0, undefined, true);
    };

    /**
     * 设置播放列表抽屉显示状态
     */
    const setPlayListDrawerVisible = (value: boolean) => {
      playListDrawerVisible.value = value;
    };

    /**
     * 设置播放（兼容旧API）
     */
    const setPlay = async (rawSong: SongResult) => {
      const song: SongResult = { ...rawSong };
      try {
        const playerCore = usePlayerCoreStore();

        const isLocalTrack = Boolean(song.playMusicUrl?.startsWith('local://'));
        const urlExpired =
          !isLocalTrack &&
          Boolean(!song.playMusicUrl || (song.expiredAt && song.expiredAt < Date.now()));

        // 检查URL是否已过期（只修改浅拷贝 song，绝不误改 playerCore.playMusic 原对象）
        if (urlExpired) {
          console.info(`歌曲URL缺失或已过期，需要重新获取: ${song.name}`);
          song.playMusicUrl = undefined;
          song.expiredAt = undefined;
        }

        // 首次加载的曲目也允许直接取消，无需等到拿到播放地址。
        if (String(playerCore.playMusic.id) === String(song.id) &&
            playerCore.playMusic.playLoading && playerCore.userPlayIntent) {
          await playerCore.handlePause();
          return;
        }

        // 如果是当前正在播放/暂停的同一首音乐，且非首次冷启动未加载状态，则尝试切换播放/暂停
        // 若原生层已切到另一首（如快速 A->B->A 且 native-track-changed 尚未送达 JS），不能误暂停 B
        const nativeSwitchedAway =
          isAndroid() &&
          isNativeActiveTrackDifferent(window.AlgerAndroid?.audioGetActiveTrack?.(), song.id);
        if (
          !nativeSwitchedAway &&
          String(playerCore.playMusic.id) === String(song.id) &&
          !song.isFirstPlay &&
          !playerCore.playMusic.isFirstPlay
        ) {
          if (playerCore.play) {
            await playerCore.handlePause();
          } else {
            const { audioService } = await import('@/services/audioService');
            const sound = audioService.getCurrentSound();
            let canResumeDirectly = Boolean(sound && !urlExpired && sound.state() === 'loaded');

            // 原生移动端（Android/iOS）额外核验底层 ExoPlayer/AVPlayer 是否真已装入该曲目
            if (canResumeDirectly && isAndroid()) {
              try {
                const rawActive = window.AlgerAndroid?.audioGetActiveTrack?.();
                if (rawActive) {
                  const active = JSON.parse(rawActive);
                  if (!active?.hasActiveTrack || String(active.songId) !== String(song.id)) {
                    canResumeDirectly = false;
                  }
                }
              } catch {
                // ignore
              }
            }

            if (canResumeDirectly && sound) {
              playerCore.setPlayMusic(true);
              playerCore.userPlayIntent = true;
              sound.play();
              // 在恢复播放时也进行状态检测，防止URL已过期导致无声
              playerCore.checkPlaybackState(playerCore.playMusic);
            } else {
              console.warn('[PlaylistStore.setPlay] 冷启动或链接已失效，自动重新拉取播放链路:', song.name);
              const recoverSong: SongResult = {
                ...playerCore.playMusic,
                isFirstPlay: true,
                playMusicUrl: isLocalTrack ? playerCore.playMusic.playMusicUrl : undefined,
                expiredAt: isLocalTrack ? playerCore.playMusic.expiredAt : undefined
              };
              const recovered = await playerCore.handlePlayMusic(recoverSong, true);
              if (!recovered) {
                playerCore.setIsPlay(false);
                if (playbackNoticeRegistry.shouldEmitUnavailableFallbackToast(playerCore.lastFailureCode)) {
                  notifyPlaybackUnavailable(song.name, {
                    isOffline: isOfflineNow(),
                    isLocal: isLocalTrack
                  });
                }
              }
            }
          }
          return;
        }

        if (song.isFirstPlay) {
          song.isFirstPlay = false;
        }

        const gen = advanceSwitchGeneration();
        pendingPlaySongId = song.id;
        pendingPreparedHandoff = null;

        // 查找歌曲在播放列表中的索引（兼容 string/number ID 及省略 source 的情况）
        const findSongIndex = (list: SongResult[], target: SongResult) =>
          list.findIndex(
            (item: SongResult) =>
              String(item.id) === String(target.id) &&
              (!item.source || !target.source || item.source === target.source)
          );

        let songIndex = findSongIndex(playList.value, song);

        // Try prepared handoff synchronously; on miss, cancel any superseded prepared start
        // on the same JS tick (no dynamic import await window before cancellation).
        const canTryAdjacent =
          Boolean(window.AlgerAndroid?.audioTryPreparedNext) &&
          canReuseQueuedNext(playList.value, playListIndex.value, playerCore.playMusic, songIndex, song);
        const handoff = resolvePreparedAdjacentHandoff({
          targetSongId: song.id,
          tryPrepared: () => (canTryAdjacent ? tryPreparedAdjacent(song, songIndex, gen, false) : false),
          cancelPreparedStart: (target) => window.AlgerAndroid?.audioCancelPreparedStart?.(target),
          isStillCurrent: () => gen === switchGeneration
        });
        if (handoff) {
          localStorage.removeItem('playProgress');
          return true;
        }

        // 若目标歌曲不在当前播放列表中，自动将其纳入播放队列，避免播放完无队列可续播
        if (songIndex === -1) {
          const updatedList = [...playList.value];
          const insertIdx =
            updatedList.length === 0
              ? 0
              : Math.min(updatedList.length, Math.max(0, playListIndex.value + 1));
          updatedList.splice(insertIdx, 0, song);
          playList.value = updatedList;
          songIndex = insertIdx;
        }

        if (songIndex !== playListIndex.value) {
          console.log('更新当前播放索引为:', songIndex);
          playListIndex.value = songIndex;
        }

        const outcome = await playerCore.handlePlayMusicWithOutcome(song, true, undefined, {
          manualTrackSelection: true
        });
        if (gen !== switchGeneration || outcome === 'cancelled') {
          return false;
        }
        const success = outcome === 'playing';

        // 再次核对索引（防止异步加载期间外部更新了 playList）
        const latestIndex = findSongIndex(playList.value, song);
        if (latestIndex !== -1 && latestIndex !== playListIndex.value) {
          playListIndex.value = latestIndex;
        }

        if (success) {
          consecutiveFailCount.value = 0;
          playerCore.isPlay = true;
        }
        return success;
      } catch (error) {
        console.error('设置播放失败:', error);
        return false;
      } finally {
        if (String(pendingPlaySongId) === String(song?.id)) {
          pendingPlaySongId = null;
        }
      }
    };

    /**
     * 初始化播放列表
     * 注意：状态已由 pinia-plugin-persistedstate 自动恢复
     * 这里只需要处理特殊逻辑（如随机模式的恢复）
     */
    const initializePlaylist = async () => {
      // 重启后恢复随机播放状态
      if (playMode.value === 2 && playList.value.length > 0) {
        if (originalPlayList.value.length === 0) {
          console.log('重启后恢复随机播放模式，重新洗牌播放列表');
          shufflePlayList();
        } else {
          console.log('重启后恢复随机播放模式，播放列表已是洗牌状态');
        }
      }
    };

    return {
      // 状态
      playList,
      playListIndex,
      playMode,
      originalPlayList,
      playListDrawerVisible,

      // Computed
      currentPlayList,
      currentPlayListIndex,

      // Actions
      setPlayList,
      addToNextPlay,
      reorderPlayList,
      saveCustomPlaylist,
      deleteCustomPlaylist,
      removeTrackFromCustomPlaylist,
      saveCurrentQueueAsCustomPlaylist,
      removeFromPlayList,
      clearPlayAll,
      clearUpcomingQueue,
      togglePlayMode,
      shufflePlayList,
      restoreOriginalOrder,
      preloadNextSongs,
      nextPlay: nextPlay as unknown as typeof _nextPlay,
      prevPlay: prevPlay as unknown as typeof _prevPlay,
      manualNextPlay: manualNextPlay as unknown as typeof _nextPlay,
      manualPrevPlay: manualPrevPlay as unknown as typeof _prevPlay,
      setPlayListDrawerVisible,
      setPlay,
      initializePlaylist,
      updateSong: (song: SongResult) => {
        const index = playList.value.findIndex(
          (item) => item.id === song.id && item.source === song.source
        );
        if (index !== -1) {
          playList.value[index] = song;
          // 触发响应式更新
          playList.value = [...playList.value];
        }
      }
    };
  },
  {
    // 配置 pinia-plugin-persistedstate（精简序列化 + 防抖写入）
    persist: {
      key: 'playlist-store',
      storage: debouncedLocalStorage,
      pick: ['playList', 'playListIndex', 'playMode', 'originalPlayList'],
      serializer: {
        serialize: (state: any) => {
          return JSON.stringify({
            ...state,
            playList: minifySongList(state.playList),
            originalPlayList: minifySongList(state.originalPlayList)
          });
        },
        deserialize: JSON.parse
      }
    }
  }
);
