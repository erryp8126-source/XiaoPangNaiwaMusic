import { cloneDeep } from 'lodash';
import { computed, type ComputedRef, nextTick, onUnmounted, ref, watch } from 'vue';

import { audioService } from '@/services/audioService';
import {
  type ActiveLyricSource,
  amllLyricsService,
  evaluateAmllLyricUpgrade
} from '@/services/amllLyricsService';
import { playbackRequestManager } from '@/services/playbackRequestManager';
import { shouldPreferAndroidQueueDownload } from '@/services/downloadClient';
import { SongSourceConfigManager } from '@/services/SongSourceConfigManager';
import {
  isWeakOrDataSaverNetwork,
  playbackSourceCoordinator
} from '@/services/playbackSourceCoordinator';
import type { usePlayerStore } from '@/store';
import { useFavoriteStore } from '@/store/modules/favorite';
import { useOfflineAvailabilityStore } from '@/store/modules/offlineAvailability';
import type { Artist, ILyric, ILyricText, SongResult } from '@/types/music';
import { getImgUrl, isAndroid, isElectron } from '@/utils';
import {
  isAndroidAudioCached,
  isIOSNativeEnv,
  isLocalFavoriteSupportedSong,
  onAndroidEvent,
  syncAndroidPlaybackQueue,
  syncNativeMediaFavoriteState
} from '@/utils/androidBridge';
import { getTextColors } from '@/utils/linearColor';
import { readPlayingTrack } from '@/utils/bridge/playingTrack';
import { inferPlaybackMetaFromUrl, withAndroidStreamQuality } from '@/utils/playbackMeta';
import { preloadNextTrackCover } from '@/utils/playerUtils';
import { isSelfHostedSong } from '@/utils/selfHostedLibrary';
import { resolvePlaybackVersionDiffHint } from '@/utils/playbackVersionHint';
import {
  notifyPlaybackBufferingRetry,
  notifyPlaybackUnavailable
} from '@/utils/playbackFeedback';
import { showBottomToast } from '@/utils/shortcutToast';
import { parseLyrics } from '@/utils/yrcParser';

const windowData = window as any;

// 全局 playerStore 引用，通过 initMusicHook 函数注入
let playerStore: ReturnType<typeof usePlayerStore> | null = null;

// 初始化函数，接受 store 实例
export const initMusicHook = (store: ReturnType<typeof usePlayerStore>) => {
  playerStore = store;

  // 创建 computed 属性
  playMusic = computed(() => getPlayerStore().playMusic as SongResult);
  artistList = computed(
    () => (getPlayerStore().playMusic.ar || getPlayerStore().playMusic?.song?.artists) as Artist[]
  );

  // 在 store 注入后初始化需要 store 的功能
  setupKeyboardListeners();
  setupMusicWatchers();
  setupCorrectionTimeWatcher();
  setupPlayStateWatcher();
  setupNextCoverPreloader();
  setupAndroidFloatingLyricSync();
  setupAndroidBackgroundSync();
  setupColdStartResumePersistence();
  if (isAndroid) {
    setupAudioListeners();
  }
};

function getSavedQualityForResume(): string {
  try {
    const raw = localStorage.getItem('appSettings');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed?.musicQuality) return String(parsed.musicQuality);
    }
  } catch {
    // ignore
  }
  return 'higher';
}

function persistResumeProgressSnapshot(songId: string | number | undefined, progressSec: number, durationSec?: number) {
  if (songId === undefined || songId === null || !Number.isFinite(progressSec) || progressSec < 0) return;
  try {
    localStorage.setItem(
      'playProgress',
      JSON.stringify({
        songId,
        progress: progressSec,
        duration: Number.isFinite(durationSec) && (durationSec || 0) > 0 ? durationSec : allTime.value || 0,
        quality: getSavedQualityForResume(),
        savedAt: Date.now()
      })
    );
  } catch {
    // ignore storage quota errors
  }
}

let resumePersistBound = false;
function setupColdStartResumePersistence() {
  if (resumePersistBound || typeof window === 'undefined') return;
  resumePersistBound = true;
  const flushSnapshot = () => {
    try {
      const store = getPlayerStore();
      if (!store.playMusic?.id) return;
      const curSound = getSoundForDisplayedTrack();
      const rawSeek = curSound ? Number(curSound.seek()) : nowTime.value;
      const sec = Number.isFinite(rawSeek) && rawSeek >= 0 ? rawSeek : nowTime.value;
      persistResumeProgressSnapshot(store.playMusic.id, sec, allTime.value);
    } catch {
      // ignore
    }
  };
  window.addEventListener('pagehide', flushSnapshot);
  window.addEventListener('beforeunload', flushSnapshot);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      flushSnapshot();
    }
  });
}

/**
 * 将原生层正在播放或刚无缝切换好的曲目同步到前端 Vue Store / NativeHowl（同步执行，0 竞态），
 * 随后再异步补齐歌词、历史记录与定时关闭计数，绝不打断正在播放的音频。
 */
export const applyNativeTrackSync = (payload: any, fromTrackTransition: boolean = true) => {
  if (!payload || !payload.songId) return;
  try {
    const store = getPlayerStore();

    // 同步取消所有旧的前端播放请求与 6s 超时检测定时器，防止延迟回调把曲目拉回旧歌
    playbackRequestManager.cancelAllRequests?.();
    store.cancelPlaybackCheck?.();
    localStorage.removeItem('playProgress');

    const list = store.playList || [];
    let matchedIndex = typeof payload.index === 'number' ? payload.index : -1;
    let matchedSong: SongResult | undefined =
      matchedIndex >= 0 && matchedIndex < list.length ? list[matchedIndex] : undefined;

    if (!matchedSong || String(matchedSong.id) !== String(payload.songId)) {
      const foundIdx = list.findIndex((s) => String(s.id) === String(payload.songId));
      if (foundIdx !== -1) {
        matchedIndex = foundIdx;
        matchedSong = list[foundIdx];
      } else {
        matchedSong = undefined;
      }
    }

    // 若是原生层在后台自动补充的推荐新歌或 FM 曲目（前端 playList 尚未包含），动态构造并纳入前端列表
    if (!matchedSong && payload.songId) {
      const artistNames = String(payload.artist || '')
        .split(' / ')
        .map((n: string) => n.trim())
        .filter(Boolean);
      const syntheticSong: SongResult = {
        id: /^\d+$/.test(String(payload.songId)) ? Number(payload.songId) : payload.songId,
        name: payload.title || '未知歌曲',
        picUrl: payload.cover || '',
        ar: artistNames.map((name: string, i: number) => ({ id: i, name })) as any,
        al: {
          id: 0,
          name: payload.album || '',
          picUrl: payload.cover || ''
        } as any,
        dt: typeof payload.duration === 'number' && payload.duration > 0 ? Math.round(payload.duration * 1000) : 0,
        playMusicUrl: payload.url || '',
        source: 'netease',
        count: 0
      };
      if (payload.isFm) {
        store.playList = [syntheticSong];
        matchedIndex = 0;
      } else {
        store.playList = [...list, syntheticSong];
        matchedIndex = store.playList.length - 1;
      }
      matchedSong = syntheticSong;
    }

    if (!matchedSong) return;

    const resolvedUrl = payload.url || matchedSong.playMusicUrl;
    const isLocalUrl = Boolean(resolvedUrl?.startsWith('local://'));
    let savedQuality = 'higher';
    try {
      const savedSettings = JSON.parse(localStorage.getItem('appSettings') || '{}');
      if (savedSettings?.musicQuality) savedQuality = savedSettings.musicQuality;
    } catch {
      // ignore
    }
    const hitDiskCache =
      isAndroid &&
      !isLocalUrl &&
      !isSelfHostedSong(matchedSong) &&
      isAndroidAudioCached(matchedSong.id, savedQuality);

    const fromIndexedDownload = isLocalUrl && !matchedSong.playMusicUrl?.startsWith('local://') &&
      matchedSong.source !== 'local' && !/^(local_|dl_)/.test(String(matchedSong.id)) && !isIOSNativeEnv();
    const inferredMeta = inferPlaybackMetaFromUrl(resolvedUrl, {
      isDownloaded: fromIndexedDownload || Boolean(matchedSong.isDownloadedTrack),
      fromDiskCache: hitDiskCache,
      fallbackQuality: savedQuality,
      existing: fromIndexedDownload ? undefined : matchedSong.playbackMeta
    });
    const updatedSong: SongResult = {
      ...matchedSong,
      ...(fromIndexedDownload ? { isDownloadedTrack: true } : {}),
      playMusicUrl: resolvedUrl,
      playbackMeta: withAndroidStreamQuality(inferredMeta, payload.streamQuality, payload.instanceId, matchedSong.id),
      playLoading: false,
      isFirstPlay: false
    };

    if (matchedIndex >= 0) {
      store.playListIndex = matchedIndex;
    }
    if (typeof payload.isFm === 'boolean') {
      store.isFmPlaying = payload.isFm;
    }
    store.playMusic = updatedSong;
    store.playMusicUrl = updatedSong.playMusicUrl || '';
    const isPlayingNow = payload.playing !== false;
    store.setIsPlay(isPlayingNow);
    store.userPlayIntent = isPlayingNow;

    const attachedSound = audioService.attachNativeAndroidTrack(payload, updatedSong);
    sound.value = attachedSound;
    if (typeof payload.position === 'number' && !Number.isNaN(payload.position)) {
      nowTime.value = Math.max(0, payload.position);
    } else {
      nowTime.value = 0;
    }
    if (typeof payload.duration === 'number' && Number.isFinite(payload.duration) && payload.duration > 0) {
      allTime.value = payload.duration;
      measuredTrackDurationSec.value = payload.duration;
      measuredTrackId.value = String(updatedSong.id);
      measuredTrackSource.value = String(updatedSong.source || '');
    }

    // 异步补全历史记录、定时关闭计数与歌词（绝不阻塞或打断播放）
    void (async () => {
      try {
        if (fromTrackTransition) {
          const { usePlayHistoryStore } = await import('@/store/modules/playHistory');
          const { useSleepTimerStore } = await import('@/store/modules/sleepTimer');
          // The download found during this handoff can be replaced or removed later.
          usePlayHistoryStore().addMusic(fromIndexedDownload ? matchedSong : updatedSong);
          useSleepTimerStore().handleSongChange();
        }
        if (!(updatedSong.lyric && updatedSong.lyric.lrcTimeArray?.length > 0)) {
          const { useLyrics } = await import('@/hooks/usePlayerHooks');
          const { loadLrc } = useLyrics();
          const lyric = await loadLrc(updatedSong.id, updatedSong);
          if (String(store.playMusic?.id) === String(updatedSong.id)) {
            store.playMusic = { ...store.playMusic, lyric };
            lrcArray.value = lyric.lrcArray || [];
            lrcTimeArray.value = lyric.lrcTimeArray || [];
            nowIndex.value = getLrcIndex(nowTime.value);
          }
        }
      } catch (err) {
        console.warn('[MusicHook] 后台切歌后异步补全歌词/状态失败:', err);
      }
    })();
  } catch (e) {
    console.error('[MusicHook] 处理原生曲目同步失败:', e);
  }
};

let nextCoverPreloaderInitialized = false;
const setupNextCoverPreloader = () => {
  if (nextCoverPreloaderInitialized) return;
  nextCoverPreloaderInitialized = true;

  watch(
    () => [
      getPlayerStore().playMusic?.id,
      getPlayerStore().playList,
      getPlayerStore().playList?.length,
      getPlayerStore().playListIndex,
      getPlayerStore().playMode
    ],
    () => {
      const store = getPlayerStore();
      preloadNextTrackCover(
        store.playList || [],
        store.playListIndex ?? 0,
        store.playMusic?.id,
        getImgUrl
      );
    },
    { immediate: true }
  );
};

let androidBgSyncInitialized = false;
const setupAndroidBackgroundSync = () => {
  if (!isAndroid || androidBgSyncInitialized) return;
  androidBgSyncInitialized = true;

  const availability = isIOSNativeEnv() ? null : useOfflineAvailabilityStore();
  let syncTimer: number | null = null;
  const pushQueueToNative = async () => {
    try {
      const store = getPlayerStore();
      const { useSettingsStore } = await import('@/store/modules/settings');
      const { useIntelligenceModeStore } = await import('@/store/modules/intelligenceMode');
      const settingsStore = useSettingsStore();
      const intelligenceStore = useIntelligenceModeStore();
      const rawCookie = localStorage.getItem('token') || '';
      const sleepTimer = store.sleepTimer;
      const listLen = store.playList?.length || 0;
      const curIdx = store.playListIndex ?? 0;
      const stopAfterCurrent = Boolean(
        (sleepTimer?.type === 'end' && listLen > 0 && curIdx >= listLen - 1) ||
          (sleepTimer?.type === 'songs' && (sleepTimer?.remainingSongs ?? 0) <= 1)
      );
      syncAndroidPlaybackQueue({
        playList: store.playList || [],
        // Only pass a hint. Native code rechecks the index at handoff time.
        preferDownloaded: availability ? (song) => shouldPreferAndroidQueueDownload(song, {
          isRealAndroid: true,
          downloadedIds: availability.downloadedIds,
          hasManualSourceConfig: () => SongSourceConfigManager.isManualConfig(song.id)
        }) : undefined,
        currentIndex: curIdx,
        playMode: store.playMode ?? 0,
        musicQuality: settingsStore.setData?.musicQuality || 'higher',
        unblockSources: settingsStore.setData?.enabledMusicSources || ['pyncmd', 'gdmusic', 'migu', 'kugou', 'kuwo'],
        isFm: Boolean(store.isFmPlaying),
        stopAfterCurrent,
        cookie: rawCookie,
        intelligencePlaylistId: intelligenceStore.intelligenceModeInfo?.playlistId ?? null,
        intelligenceSeedSongId: intelligenceStore.intelligenceModeInfo?.seedSongId ?? null
      });
    } catch (e) {
      console.warn('[MusicHook] 同步 Android 后台队列失败:', e);
    }
  };

  const scheduleQueueSync = (immediate = false) => {
    if (syncTimer) {
      window.clearTimeout(syncTimer);
      syncTimer = null;
    }
    if (immediate) {
      void pushQueueToNative();
    } else {
      syncTimer = window.setTimeout(() => {
        syncTimer = null;
        void pushQueueToNative();
      }, 60);
    }
  };

  // 监听整个 playList shallowRef 引用（包含同长度换歌单/洗牌）、当前索引、模式、曲目ID、URL、FM 与定时关闭状态
  watch(
    () => [
      getPlayerStore().playList,
      getPlayerStore().playList?.length,
      getPlayerStore().playListIndex,
      getPlayerStore().playMode,
      getPlayerStore().playMusic?.id,
      getPlayerStore().playMusicUrl,
      availability?.downloadedIds,
      getPlayerStore().isFmPlaying,
      getPlayerStore().sleepTimer?.type,
      getPlayerStore().sleepTimer?.remainingSongs
    ],
    () => scheduleQueueSync(false),
    { immediate: true }
  );

  // 切入后台/熄屏瞬间立即强制同步一次最新队列，确保原生后台服务拿到 100% 最新的列表和索引
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      scheduleQueueSync(true);
    }
  });

  // 监听原生后台服务自动切歌回传事件，同步接管前端 UI / 歌词 / 索引，绝不打断正在播放的音频
  onAndroidEvent('native-track-changed', (_, payload: any) => {
    applyNativeTrackSync(payload, true);
  });

  // 原生播放与前端超时可能先后到达，两种顺序都需要恢复进度和播放控件。
  const reconcileTimeout = () => {
    const store = getPlayerStore();
    if (store.playbackStatusBanner.status !== 'timeout' || !store.userPlayIntent || store.playMusic?.playLoading) return;
    const active = readPlayingTrack(window.AlgerAndroid, store.playMusic?.id);
    if (!active) return;
    applyNativeTrackSync(active, false);
    store.clearPlaybackStatusBanner();
    store.lastPlaybackError = '';
    store.lastFailureCode = '';
    store.setBuffering(false);
  };
  watch(() => getPlayerStore().playbackStatusBanner.status, reconcileTimeout);
  onAndroidEvent('native-play-started', reconcileTimeout);

  onAndroidEvent('audio-quality-changed', (_, payload: { songId: string; instanceId: number }) => {
    const track = getPlayerStore().playMusic;
    if (!track || String(track.id) !== payload?.songId) return;
    const active = readPlayingTrack(window.AlgerAndroid, track.id);
    if (!active || active.instanceId !== payload.instanceId) return;
    const meta = withAndroidStreamQuality(track.playbackMeta, active.streamQuality, active.instanceId, track.id);
    if (meta) track.playbackMeta = meta;
  });

  onAndroidEvent('audio-recovery-request', (_, payload: { requestId: number; songId: string }) => {
    void (async () => {
      if (!Number.isSafeInteger(payload?.requestId)) return;
      let url: string | null = null;
      try {
        const track = getPlayerStore().playMusic;
        if (String(track?.id) === payload.songId) {
          const { getSongUrl } = await import('@/hooks/usePlayerHooks');
          const fresh = await getSongUrl(track.id, { ...track, playMusicUrl: undefined });
          if (typeof fresh === 'string' && String(getPlayerStore().playMusic?.id) === payload.songId) {
            url = fresh;
          }
        }
      } finally {
        window.AlgerAndroid?.completeAudioRecovery?.(payload.requestId, url);
      }
    })().catch(console.warn);
  });

  // 监听原生心动模式队列即将耗尽时的补货回调，自动拉取新一轮心动推荐
  onAndroidEvent('intelligence-refill', (_, payload: any) => {
    void (async () => {
      try {
        const { useIntelligenceModeStore } = await import('@/store/modules/intelligenceMode');
        const added = await useIntelligenceModeStore().refillIntelligenceQueue(
          payload?.seedSongId,
          payload?.playlistId
        );
        if (added > 0) {
          scheduleQueueSync(true);
        }
      } catch (err) {
        console.warn('[MusicHook] 处理心动队列补充回调失败:', err);
      }
    })();
  });
};

const syncAndroidFloatingLyricLines = () => {
  if (!isAndroid) return;
  try {
    const bridge = (window as any).AlgerAndroid;
    if (!bridge?.syncFloatingLyricLines) return;
    const store = getPlayerStore();
    const song = store.playMusic;
    if (!song?.id || !lrcArray.value.length) return;
    const payload = lrcArray.value
      .map((item, idx) => {
        // item.startTime / item.duration 来自 yrcParser，本身已是毫秒；lrcTimeArray 为秒
        const startMs =
          typeof item.startTime === 'number' && item.startTime >= 0
            ? Math.round(item.startTime)
            : Math.round((lrcTimeArray.value[idx] ?? 0) * 1000);
        const durMs =
          typeof item.duration === 'number' && item.duration > 0 ? Math.round(item.duration) : 0;
        return {
          t: startMs,
          d: durMs,
          text: item.text || '',
          tr: item.trText || ''
        };
      })
      .filter((x) => x.text.trim().length > 0);
    if (payload.length > 0) {
      bridge.syncFloatingLyricLines(String(song.id), song.name || '', JSON.stringify(payload));
    }
  } catch {
    // ignore
  }
};

const syncAndroidFloatingLyric = () => {
  if (!isAndroid) return;
  try {
    const bridge = (window as any).AlgerAndroid;
    if (!bridge?.isFloatingLyricEnabled?.()) return;
    const store = getPlayerStore();
    const song = store.playMusic;
    const line = lrcArray.value[nowIndex.value];
    const text = line?.text || song?.name || '小庞奶娃音乐';
    const translation = line?.trText || '';
    bridge.updateFloatingLyric(text, translation, song?.name || '', Boolean(store.play));
  } catch {
    // ignore
  }
};

let androidLyricControlInitialized = false;
const setupAndroidFloatingLyricSync = () => {
  if (!isAndroid || androidLyricControlInitialized) return;
  androidLyricControlInitialized = true;

  watch([nowIndex, () => getPlayerStore().play, () => getPlayerStore().playMusic?.id], () => {
    syncAndroidFloatingLyric();
  });

  watch(
    [correctionTime, () => getPlayerStore().playMusic?.id],
    ([offset, id]) => {
      if (id) window.AlgerAndroid?.syncFloatingLyricOffset?.(String(id), Math.round(offset * 1000));
    },
    { immediate: true }
  );

  watch(
    () => [lrcArray.value.length, getPlayerStore().playMusic?.id],
    () => {
      syncAndroidFloatingLyricLines();
      syncAndroidFloatingLyric();
    }
  );

  onAndroidEvent('lyric-control-back', (_, cmd: string) => {
    const store = getPlayerStore();
    if (cmd === 'playpause') {
      if (store.playMusic?.id) void store.setPlay({ ...store.playMusic });
    } else if (cmd === 'next') {
      store.nextPlay();
    } else if (cmd === 'prev') {
      store.prevPlay();
    }
  });

  const favoriteStore = useFavoriteStore();

  watch(
    () => [
      getPlayerStore().playMusic?.id,
      getPlayerStore().playMusic?.source,
      getPlayerStore().playMusic?.playMusicUrl,
      favoriteStore.favoriteList,
      favoriteStore.favoriteSnapshotRevision
    ],
    () => {
      syncCurrentMediaFavorite();
    },
    { immediate: true, deep: true, flush: 'sync' }
  );

  onAndroidEvent('floating-lyric-state-changed', (_, payload: any) => {
    if (payload?.enabled === true) {
      syncAndroidFloatingLyricLines();
      syncAndroidFloatingLyric();
    } else if (payload?.permissionDenied === true) {
      showBottomToast('请授予悬浮窗权限以开启桌面歌词');
    }
  });
};

// 获取 playerStore 的辅助函数
const getPlayerStore = () => {
  if (!playerStore) {
    throw new Error('MusicHook not initialized. Call initMusicHook first.');
  }
  return playerStore;
};

export const syncCurrentMediaFavorite = () => {
  if (!playerStore) return;
  const favoriteStore = useFavoriteStore();
  const song = playerStore.playMusic;
  if (!song || song.id === undefined || song.id === null || String(song.id).trim() === '') {
    syncNativeMediaFavoriteState('', false);
    return;
  }
  const songIdStr = String(song.id);
  if (!isLocalFavoriteSupportedSong(song)) {
    syncNativeMediaFavoriteState(songIdStr, false);
    return;
  }
  const isFav = Boolean(favoriteStore.isFavorite(song.id, song));
  syncNativeMediaFavoriteState(songIdStr, isFav);
};
export const lrcArray = ref<ILyricText[]>([]); // 歌词数组
export const lrcTimeArray = ref<number[]>([]); // 歌词时间数组
export const activeLyricSource = ref<ActiveLyricSource>('default'); // 当前展示歌词来源
export const activeLyricSourceLabel = computed(() =>
  activeLyricSource.value === 'amll'
    ? 'AMLL 逐字歌词'
    : activeLyricSource.value === 'local-ttml'
      ? '本地 TTML 歌词'
      : ''
);
export const nowTime = ref(0); // 当前播放时间
export const allTime = ref(0); // 总播放时间
export const measuredTrackDurationSec = ref(0); // 当前音轨真实解码/原生上报时长（秒）
export const measuredTrackId = ref('');
export const measuredTrackSource = ref('');
export const nowIndex = ref(0); // 当前播放歌词
export const currentLrcProgress = ref(0); // 来存储当前歌词的进度
export const sound = ref<Howl | null>(audioService.getCurrentSound());
let previousTrackSound: Howl | null = null;

function readMeasuredDurationSec(currentSound: any): number {
  if (!currentSound) return 0;
  const raw =
    typeof currentSound.measuredDuration === 'function'
      ? Number(currentSound.measuredDuration())
      : Number(typeof currentSound.duration === 'function' ? currentSound.duration() : 0);
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function syncMeasuredDurationFromSound(currentSound: any): void {
  const track = playerStore?.playMusic;
  if (!track?.id || !currentSound) return;
  const dur = readMeasuredDurationSec(currentSound);
  if (dur > 0) {
    measuredTrackDurationSec.value = dur;
    measuredTrackId.value = String(track.id);
    measuredTrackSource.value = String(track.source || '');
  }
}

export const playbackVersionDiffHint = computed(() => {
  const track = playerStore?.playMusic;
  const currentSound = getSoundForDisplayedTrack();
  const trackIdStr = track?.id !== undefined && track?.id !== null ? String(track.id) : '';
  const trackSourceStr = String(track?.source || '');
  const activeTrack = audioService.getCurrentTrack();
  const matchesMeasured =
    measuredTrackDurationSec.value > 0 &&
    measuredTrackId.value === trackIdStr &&
    (!trackSourceStr || !measuredTrackSource.value || measuredTrackSource.value === trackSourceStr);
  return resolvePlaybackVersionDiffHint({
    displayedTrack: track,
    activeAudioTrackId: activeTrack?.id,
    activeAudioTrackSource: activeTrack?.source,
    isLoaded: Boolean(currentSound),
    isCurrentSound: Boolean(currentSound),
    measuredDurationSec: matchesMeasured ? measuredTrackDurationSec.value : 0
  });
});

function getSoundForDisplayedTrack() {
  const displayedTrack = playerStore?.playMusic;
  const audioTrack = audioService.getCurrentTrack();
  const currentSound = audioService.getCurrentSound();
  if (
    !displayedTrack?.id ||
    !audioTrack ||
    String(audioTrack.id) !== String(displayedTrack.id) ||
    audioTrack.source !== displayedTrack.source ||
    currentSound === previousTrackSound ||
    currentSound?.state() !== 'loaded'
  ) {
    return null;
  }
  return currentSound;
}

export const isUserSeeking = ref(false); // 用户是否正在拖动进度条（防止 50ms 定时器回弹覆盖）
export const setUserSeeking = (seeking: boolean) => {
  isUserSeeking.value = seeking;
};
export const isLyricWindowOpen = ref(false); // 新增状态
export const textColors = ref<any>(getTextColors());

// 这些 computed 属性需要在初始化后创建
export let playMusic: ComputedRef<SongResult>;
export let artistList: ComputedRef<Artist[]>;

export { musicDB } from '@/hooks/musicDB';

// 键盘事件处理器，在初始化后设置
const setupKeyboardListeners = () => {
  document.onkeyup = (e) => {
    // 检查事件目标是否是输入框元素
    const target = e.target as HTMLElement;
    if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') {
      return;
    }

    const store = getPlayerStore();
    switch (e.code) {
      case 'Space':
        if (store.playMusic?.id) {
          void store.setPlay({ ...store.playMusic });
        }
        break;
      default:
    }
  };
};

let audioListenersInitialized = false;

/**
 * 解析歌词字符串并转换为ILyricText格式
 * @param lyricsStr 歌词字符串
 * @returns 解析后的歌词数据
 */
const parseLyricsString = async (
  lyricsStr: string
): Promise<{ lrcArray: ILyricText[]; lrcTimeArray: number[]; hasWordByWord: boolean }> => {
  if (!lyricsStr || typeof lyricsStr !== 'string') {
    return { lrcArray: [], lrcTimeArray: [], hasWordByWord: false };
  }

  try {
    const parseResult = parseLyrics(lyricsStr);
    console.log('parseResult', parseResult);

    if (!parseResult.success) {
      console.error('歌词解析失败:', parseResult.error.message);
      return { lrcArray: [], lrcTimeArray: [], hasWordByWord: false };
    }

    const { lyrics } = parseResult.data;
    const lrcArray: ILyricText[] = [];
    const lrcTimeArray: number[] = [];
    let hasWordByWord = false;

    for (const line of lyrics) {
      // 检查是否有逐字歌词
      const hasWords = line.words && line.words.length > 0;
      if (hasWords) {
        hasWordByWord = true;
      }

      lrcArray.push({
        text: line.fullText,
        trText: '', // 翻译文本稍后处理
        words: hasWords
          ? line.words.map((word) => ({
              ...word
            }))
          : undefined,
        hasWordByWord: hasWords,
        startTime: line.startTime,
        duration: line.duration
      });

      lrcTimeArray.push(line.startTime / 1000);
    }
    return { lrcArray, lrcTimeArray, hasWordByWord };
  } catch (error) {
    console.error('解析歌词时发生错误:', error);
    return { lrcArray: [], lrcTimeArray: [], hasWordByWord: false };
  }
};

let baseLyricSnapshot: { songId: string; source: string; lyric: ILyric } | null = null;
let localTtmlOverride: { songId: string; source: string; raw: string } | null = null;
let amllOverlaySeq = 0;
let activeAmllController: AbortController | null = null;
const amllEnabledRef = ref(false);
let amllSettingsWatcherBound = false;

function readAmllEnabledSafe(): boolean {
  return amllEnabledRef.value;
}

function bindAmllSettingsStoreLazy(): void {
  if (amllSettingsWatcherBound) return;
  amllSettingsWatcherBound = true;
  void import('@/store/modules/settings')
    .then(({ useSettingsStore }) => {
      const settingsStore = useSettingsStore();
      amllEnabledRef.value = Boolean(settingsStore?.setData?.enableAmllLyrics);
      watch(
        () => Boolean(settingsStore?.setData?.enableAmllLyrics),
        (enabled) => {
          amllEnabledRef.value = enabled;
        }
      );
    })
    .catch(() => {
      amllSettingsWatcherBound = false;
    });
}

function readOfflineSafe(): boolean {
  try {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  } catch {
    return false;
  }
}

function readConnectionSafe():
  | { saveData?: boolean; rtt?: number; effectiveType?: string; downlink?: number }
  | undefined {
  try {
    if (typeof navigator === 'undefined') return undefined;
    return (navigator as Navigator & {
      connection?: { saveData?: boolean; rtt?: number; effectiveType?: string; downlink?: number };
    }).connection;
  } catch {
    return undefined;
  }
}

function cancelActiveAmllRequest(): void {
  amllOverlaySeq += 1;
  activeAmllController?.abort();
  activeAmllController = null;
}

async function renderLyricOverlayToDisplay(
  lyric: ILyric,
  sourceTag: ActiveLyricSource,
  targetId: string | number,
  expectedSeq?: number
): Promise<boolean> {
  const store = getPlayerStore();
  if (String(store.playMusic?.id ?? '') !== String(targetId)) return false;
  if (expectedSeq !== undefined && expectedSeq !== amllOverlaySeq) return false;
  const rawLrc = lyric.lrcArray || [];
  const nextTimeArray = lyric.lrcTimeArray || [];
  try {
    const { translateLyrics } = await import('@/services/lyricTranslation');
    const translated = await translateLyrics(rawLrc as any);
    if (String(store.playMusic?.id ?? '') !== String(targetId)) return false;
    if (expectedSeq !== undefined && expectedSeq !== amllOverlaySeq) return false;
    lrcTimeArray.value = nextTimeArray;
    lrcArray.value = translated;
  } catch (e) {
    if (String(store.playMusic?.id ?? '') !== String(targetId)) return false;
    if (expectedSeq !== undefined && expectedSeq !== amllOverlaySeq) return false;
    console.error('翻译歌词失败，使用原始歌词：', e);
    lrcTimeArray.value = nextTimeArray;
    lrcArray.value = rawLrc as any;
  }
  activeLyricSource.value = sourceTag;
  nowIndex.value = getLrcIndex(nowTime.value);
  if (isElectron && isLyricWindowOpen.value) {
    sendLyricToWin();
    setTimeout(() => {
      if (String(store.playMusic?.id ?? '') === String(targetId)) sendLyricToWin();
    }, 500);
  }
  return true;
}

export const applyLocalTtmlForCurrentSong = (rawTtml: string): boolean => {
  try {
    const store = getPlayerStore();
    const song = store.playMusic;
    if (!song?.id) return false;
    const songIdStr = String(song.id);
    const sourceStr = String(song.source || '');
    const baseForTrack =
      baseLyricSnapshot &&
      baseLyricSnapshot.songId === songIdStr &&
      baseLyricSnapshot.source === sourceStr
        ? baseLyricSnapshot.lyric
        : null;
    const durationMs = Number(song.dt || song.duration || song.song?.duration || 0);
    const upgrade = evaluateAmllLyricUpgrade(rawTtml, baseForTrack, { songDurationMs: durationMs });
    if (!upgrade.upgraded || !upgrade.lyric) return false;
    cancelActiveAmllRequest();
    localTtmlOverride = { songId: songIdStr, source: sourceStr, raw: rawTtml };
    void renderLyricOverlayToDisplay(upgrade.lyric, 'local-ttml', song.id, amllOverlaySeq);
    return true;
  } catch {
    return false;
  }
};

export const clearCustomLyricOverlay = (): void => {
  cancelActiveAmllRequest();
  localTtmlOverride = null;
  try {
    const store = getPlayerStore();
    const song = store.playMusic;
    const songIdStr = String(song?.id ?? '');
    const sourceStr = String(song?.source || '');
    if (
      baseLyricSnapshot &&
      baseLyricSnapshot.songId === songIdStr &&
      baseLyricSnapshot.source === sourceStr
    ) {
      void renderLyricOverlayToDisplay(baseLyricSnapshot.lyric, 'default', song.id, amllOverlaySeq);
    } else {
      activeLyricSource.value = 'default';
    }
  } catch {
    activeLyricSource.value = 'default';
  }
};

const scheduleAmllUpgradeForCurrentTrack = (): void => {
  let store: ReturnType<typeof usePlayerStore>;
  try {
    store = getPlayerStore();
  } catch {
    return;
  }
  if (!readAmllEnabledSafe()) return;
  const song = store.playMusic;
  if (!song?.id || !store.isPlay || store.isBuffering) return;
  const songIdStr = String(song.id);
  const sourceStr = String(song.source || '');
  if (
    localTtmlOverride &&
    localTtmlOverride.songId === songIdStr &&
    localTtmlOverride.source === sourceStr
  ) {
    return;
  }

  cancelActiveAmllRequest();
  const seq = amllOverlaySeq;
  const controller = new AbortController();
  activeAmllController = controller;
  const baseForTrack =
    baseLyricSnapshot &&
    baseLyricSnapshot.songId === songIdStr &&
    baseLyricSnapshot.source === sourceStr
      ? baseLyricSnapshot.lyric
      : null;

  void amllLyricsService
    .resolveForActiveTrack({
      enabled: readAmllEnabledSafe(),
      song,
      baseLyric: baseForTrack,
      isOffline: readOfflineSafe(),
      isWeakOrDataSaver: isWeakOrDataSaverNetwork(
        readConnectionSafe(),
        playbackSourceCoordinator.isInSlowWindow()
      ),
      signal: controller.signal
    })
    .then(async (res) => {
      if (seq !== amllOverlaySeq || controller.signal.aborted) return;
      if (!readAmllEnabledSafe()) return;
      if (String(store.playMusic?.id ?? '') !== songIdStr) return;
      if (!res.upgraded || !res.lyric) return;
      await renderLyricOverlayToDisplay(res.lyric, 'amll', song.id, seq);
    })
    .catch(() => {
      // AMLL 优选失败静默回退默认歌词
    })
    .finally(() => {
      if (activeAmllController === controller) {
        activeAmllController = null;
      }
    });
};

// 设置音乐相关的监听器
const setupMusicWatchers = () => {
  const store = getPlayerStore();
  bindAmllSettingsStoreLazy();

  watch(
    [() => String(store.playMusic?.id ?? ''), () => store.playMusic?.source],
    () => {
      cancelActiveAmllRequest();
      localTtmlOverride = null;
      baseLyricSnapshot = null;
      activeLyricSource.value = 'default';
      previousTrackSound = audioService.getCurrentSound();
      nowTime.value = 0;
      const track = store.playMusic;
      const durationMs = Number(track?.dt || track?.duration || track?.song?.duration || 0);
      allTime.value = Number.isFinite(durationMs) && durationMs > 0 ? durationMs / 1000 : 0;
      measuredTrackDurationSec.value = 0;
      measuredTrackId.value = '';
      measuredTrackSource.value = '';
      nowIndex.value = 0;
      currentLrcProgress.value = 0;
    },
    { flush: 'sync' }
  );

  watch(
    () => readAmllEnabledSafe(),
    (enabled) => {
      if (!enabled) {
        cancelActiveAmllRequest();
        amllLyricsService.cancelAllAndClear();
        if (activeLyricSource.value === 'amll') {
          const song = store.playMusic;
          const songIdStr = String(song?.id ?? '');
          const sourceStr = String(song?.source || '');
          if (
            baseLyricSnapshot &&
            baseLyricSnapshot.songId === songIdStr &&
            baseLyricSnapshot.source === sourceStr
          ) {
            void renderLyricOverlayToDisplay(baseLyricSnapshot.lyric, 'default', song.id, amllOverlaySeq);
          } else {
            activeLyricSource.value = 'default';
          }
        }
        return;
      }
      scheduleAmllUpgradeForCurrentTrack();
    }
  );

  watch(
    () => [String(store.playMusic?.id ?? ''), Boolean(store.isPlay), Boolean(store.isBuffering)] as const,
    ([id, playing, buffering]) => {
      if (id && playing && !buffering && readAmllEnabledSafe()) {
        scheduleAmllUpgradeForCurrentTrack();
      }
    }
  );

  // 监听 playerStore.playMusic 的 ID 与异步回填歌词变化以更新歌词数据
  watch(
    () => [store.playMusic.id, store.playMusic.lyric] as const,
    async ([newId, newLyric], prev) => {
      const oldId = prev?.[0];
      const oldLyric = prev?.[1];
      // 如果没有歌曲ID，清空歌词
      if (!newId) {
        cancelActiveAmllRequest();
        baseLyricSnapshot = null;
        localTtmlOverride = null;
        activeLyricSource.value = 'default';
        lrcArray.value = [];
        lrcTimeArray.value = [];
        nowIndex.value = 0;
        return;
      }

      // 歌曲切换时重置歌词索引
      if (newId !== oldId) {
        nowIndex.value = 0;
      }

      const hasUsableLyric =
        typeof newLyric === 'string'
          ? String(newLyric).trim().length > 0
          : Boolean(newLyric && Array.isArray(newLyric.lrcArray) && newLyric.lrcArray.length > 0);
      if (!hasUsableLyric) {
        if (newId !== oldId || newLyric !== oldLyric) {
          baseLyricSnapshot = null;
          if (activeLyricSource.value === 'default') {
            lrcArray.value = [];
            lrcTimeArray.value = [];
          }
        }
        if (readAmllEnabledSafe() && store.isPlay && !store.isBuffering) {
          scheduleAmllUpgradeForCurrentTrack();
        }
        return;
      }

      // 避免相同ID且歌词未变时的重复执行
      if (newId === oldId && newLyric === oldLyric && lrcArray.value.length > 0) return;

      const targetId = newId;
      const targetIdStr = String(targetId);
      const targetSourceStr = String(store.playMusic?.source || '');
      await nextTick(async () => {
        if (store.playMusic.id !== targetId) return;
        console.log('歌曲切换，更新歌词数据');

        // 检查是否有原始歌词字符串需要解析
        const lyricData = playMusic.value.lyric;
        let normalizedBase: ILyric;
        if (lyricData && typeof lyricData === 'string') {
          const parsed = await parseLyricsString(lyricData);
          if (store.playMusic.id !== targetId) return;
          normalizedBase = parsed;
        } else {
          normalizedBase = {
            lrcArray: lyricData?.lrcArray || [],
            lrcTimeArray: lyricData?.lrcTimeArray || [],
            hasWordByWord: Boolean(lyricData?.hasWordByWord)
          };
        }

        baseLyricSnapshot = { songId: targetIdStr, source: targetSourceStr, lyric: normalizedBase };

        // 若本地 TTML 已激活，合并新到达的基础译文而不被原词覆盖
        if (
          localTtmlOverride &&
          localTtmlOverride.songId === targetIdStr &&
          localTtmlOverride.source === targetSourceStr
        ) {
          const durationMs = Number(
            store.playMusic?.dt || store.playMusic?.duration || store.playMusic?.song?.duration || 0
          );
          const mergedLocal = evaluateAmllLyricUpgrade(localTtmlOverride.raw, normalizedBase, {
            songDurationMs: durationMs
          });
          if (mergedLocal.upgraded && mergedLocal.lyric) {
            await renderLyricOverlayToDisplay(mergedLocal.lyric, 'local-ttml', targetId);
            return;
          }
        }

        // 若当前尚未展示 AMLL 覆盖，先即时渲染基础歌词（不阻塞起播）
        if (activeLyricSource.value !== 'amll') {
          await renderLyricOverlayToDisplay(normalizedBase, 'default', targetId);
        }

        // 若 AMLL 已开启且已起播，则在后台重新评估/合并最新到达的基础译文
        if (readAmllEnabledSafe() && store.isPlay && !store.isBuffering) {
          scheduleAmllUpgradeForCurrentTrack();
        }
      });
    },
    { immediate: true }
  );
};

const setupAudioListeners = () => {
  // 监听器只注册一次，避免重复绑定和误清理全局恢复监听器
  if (audioListenersInitialized) {
    return () => {};
  }
  audioListenersInitialized = true;

  let interval: number | null = null;
  // 播放状态恢复定时器：当 interval 因异常被清除时，自动恢复
  let recoveryTimer: number | null = null;
  let lyricThrottleCounter = 0;
  let lastSavedProgress = 0;

  const clearInterval = () => {
    if (interval) {
      window.clearInterval(interval);
      interval = null;
    }
  };

  const stopRecovery = () => {
    if (recoveryTimer) {
      window.clearInterval(recoveryTimer);
      recoveryTimer = null;
    }
  };

  /**
   * 启动进度更新 interval
   * 从 audioService 实时获取 sound 引用，避免闭包中 sound.value 过期
   */
  const startProgressInterval = () => {
    clearInterval();
    interval = window.setInterval(() => {
      try {
        // 每次从 audioService 获取最新的 sound 引用，而不是依赖闭包中的 sound.value
        const currentSound = getSoundForDisplayedTrack();
        if (!currentSound) {
          // sound 暂时为空（可能在切歌/重建中），不清除 interval，等待恢复
          return;
        }

        if (typeof currentSound.seek !== 'function') {
          // seek 方法不可用，跳过本次更新，不清除 interval
          return;
        }

        const currentTime = currentSound.seek() as number;
        if (typeof currentTime !== 'number' || Number.isNaN(currentTime)) {
          // 无效时间，跳过本次更新
          return;
        }

        // 同步 sound.value 引用（确保外部也能拿到最新的）
        if (sound.value !== currentSound) {
          sound.value = currentSound;
        }

        allTime.value = (currentSound.duration() as number) || allTime.value;
        syncMeasuredDurationFromSound(currentSound);

        // 用户正在拖动进度条时，禁止定时器回写 nowTime / 歌词，避免滑块来回跳动
        if (isUserSeeking.value) {
          return;
        }

        nowTime.value = currentTime;

        // === 歌词索引更新 ===
        const newIndex = getLrcIndex(nowTime.value);
        if (newIndex !== nowIndex.value) {
          nowIndex.value = newIndex;
          currentLrcProgress.value = 0; // 换行时重置进度
          if (isElectron && isLyricWindowOpen.value) {
            sendLyricToWin();
          }
        }

        // === 逐字歌词行内进度 ===
        const { start, end } = currentLrcTiming.value;
        if (typeof start === 'number' && typeof end === 'number' && start !== end) {
          const elapsed = currentTime + correctionTime.value - start;
          const duration = end - start;
          const progress = (elapsed / duration) * 100;
          currentLrcProgress.value = Math.min(Math.max(progress, 0), 100);
        }

        // === 节流发送轻量歌词进度更新（每 ~200ms / 约每 4 个 tick）===
        lyricThrottleCounter++;
        if (isElectron && isLyricWindowOpen.value && lyricThrottleCounter % 4 === 0) {
          try {
            window.api.sendLyric(
              JSON.stringify({
                type: 'update',
                nowIndex: nowIndex.value,
                nowTime: nowTime.value + correctionTime.value,
                isPlay: getPlayerStore().play
              })
            );
          } catch {
            // 忽略发送失败
          }
        }

        // === localStorage 进度保存（每 ~2 秒）===
        if (
          Math.floor(currentTime) % 2 === 0 &&
          Math.floor(currentTime) !== Math.floor(lastSavedProgress)
        ) {
          lastSavedProgress = currentTime;
          if (getPlayerStore().playMusic?.id) {
            persistResumeProgressSnapshot(getPlayerStore().playMusic.id, currentTime, allTime.value);
          }
        }
      } catch (error) {
        console.error('进度更新 interval 出错:', error);
        // 出错时不清除 interval，让下一次 tick 继续尝试
      }
    }, 50);
  };

  /**
   * 启动播放状态恢复监控
   * 每 500ms 检查一次：如果 store 认为在播放但 interval 已丢失，则恢复
   */
  const startRecoveryMonitor = () => {
    stopRecovery();
    recoveryTimer = window.setInterval(() => {
      try {
        const store = getPlayerStore();
        if (store.play && !interval) {
          const currentSound = audioService.getCurrentSound();
          if (currentSound && currentSound.playing()) {
            console.warn('[MusicHook] 检测到播放中但 interval 丢失，自动恢复');
            startProgressInterval();
          }
        }
      } catch {
        // 静默忽略
      }
    }, 500);
  };

  // 启动恢复监控
  startRecoveryMonitor();

  // 监听seek开始事件，立即更新UI
  audioService.on('seek_start', (time) => {
    if (isUserSeeking.value || !getSoundForDisplayedTrack()) return;
    nowTime.value = time;
    refreshLyricPosition();
  });

  // 监听seek完成事件
  audioService.on('seek', () => {
    try {
      if (isUserSeeking.value) return;
      const currentSound = getSoundForDisplayedTrack();
      if (currentSound) {
        // 同步原生/解码器真实时间
        const currentTime = currentSound.seek() as number;
        if (typeof currentTime === 'number' && !Number.isNaN(currentTime)) {
          nowTime.value = currentTime;

          refreshLyricPosition();
        }
      }
    } catch (error) {
      console.error('处理seek事件出错:', error);
    }
  });

  // 立即更新一次时间和进度（解决初始化时进度条不显示问题）
  const updateCurrentTimeAndDuration = () => {
    const currentSound = getSoundForDisplayedTrack();
    if (currentSound) {
      try {
        // 更新当前时间和总时长
        const currentTime = currentSound.seek() as number;
        if (typeof currentTime === 'number' && !Number.isNaN(currentTime)) {
          nowTime.value = currentTime;
          allTime.value = currentSound.duration() || allTime.value;
          syncMeasuredDurationFromSound(currentSound);
        }
      } catch (error) {
        console.error('初始化时间和进度失败:', error);
      }
    }
  };

  // 立即执行一次更新
  updateCurrentTimeAndDuration();

  // 监听加载完成与播放
  audioService.on('load', () => {
    updateCurrentTimeAndDuration();
  });

  audioService.on('play', () => {
    updateCurrentTimeAndDuration();
    getPlayerStore().setPlayMusic(true);
    if (isElectron) {
      window.api.sendSong(cloneDeep(getPlayerStore().playMusic));
    }
    // 启动进度更新
    startProgressInterval();
  });

  // 监听暂停
  audioService.on('pause', () => {
    console.log('音频暂停事件触发');
    getPlayerStore().setPlayMusic(false);
    clearInterval();
    if (isElectron && isLyricWindowOpen.value) {
      sendLyricToWin();
    }
  });

  const replayMusic = async (retryCount: number = 0) => {
    const MAX_REPLAY_RETRIES = 3;
    try {
      // 如果当前有音频实例，先停止并销毁
      const currentSound = audioService.getCurrentSound();
      if (currentSound) {
        currentSound.stop();
        currentSound.unload();
      }
      sound.value = null;

      // 重新播放当前歌曲
      if (getPlayerStore().playMusicUrl && playMusic.value) {
        const newSound = await audioService.play(getPlayerStore().playMusicUrl, playMusic.value);
        sound.value = newSound as Howl;
        setupAudioListeners();
      } else {
        console.error('单曲循环：无可用 URL 或歌曲数据');
        getPlayerStore().nextPlay();
      }
    } catch (error) {
      console.error('单曲循环重播失败:', error);
      if (retryCount < MAX_REPLAY_RETRIES) {
        console.log(`单曲循环重试 ${retryCount + 1}/${MAX_REPLAY_RETRIES}`);
        setTimeout(() => replayMusic(retryCount + 1), 1000 * (retryCount + 1));
      } else {
        console.error('单曲循环重试次数用尽，切换下一首');
        getPlayerStore().nextPlay();
      }
    }
  };

  // 监听结束
  audioService.on('end', async () => {
    console.log('音频播放结束事件触发');
    clearInterval();
    localStorage.removeItem('playProgress');

    // 检查「播完当前停止」/「列表播完停止」定时规则（优先于单曲循环/FM/下一首续播）
    try {
      const { useSleepTimerStore } = await import('@/store/modules/sleepTimer');
      const sleepTimerStore = useSleepTimerStore();
      const st = sleepTimerStore.sleepTimer;
      const store = getPlayerStore();
      const listLen = store.playList?.length || 0;
      const curIdx = store.playListIndex ?? 0;
      const shouldStopAfterThisTrack = Boolean(
        (st?.type === 'end' && listLen > 0 && curIdx >= listLen - 1) ||
          (st?.type === 'songs' && (st?.remainingSongs ?? 0) <= 1)
      );
      if (shouldStopAfterThisTrack) {
        await sleepTimerStore.stopPlayback();
        return;
      }
      if (st?.type === 'songs' && (st?.remainingSongs ?? 0) > 1) {
        await sleepTimerStore.handleSongChange();
      }
    } catch (err) {
      console.warn('[MusicHook] 检查定时停止状态失败:', err);
    }

    if (getPlayerStore().playMode === 1) {
      // 单曲循环模式
      replayMusic();
    } else if (getPlayerStore().isFmPlaying) {
      // 私人FM模式：自动获取下一首，接口异常时自动回退到推荐队列，绝不静音停播
      try {
        const { getPersonalFM } = await import('@/api/home');
        const res = await getPersonalFM();
        const songs = res.data?.data;
        if (Array.isArray(songs) && songs.length > 0) {
          const song = songs[0];
          const fmSong = {
            id: song.id,
            name: song.name,
            picUrl: song.al?.picUrl || song.album?.picUrl,
            ar: song.artists || song.ar,
            al: song.al || song.album,
            source: 'netease' as const,
            song,
            ...song,
            playLoading: false
          } as any;
          const { usePlaylistStore } = await import('@/store/modules/playlist');
          const playlistStore = usePlaylistStore();
          playlistStore.setPlayList([fmSong], false, false);
          getPlayerStore().isFmPlaying = true; // setPlayList 会清除，需重设
          await getPlayerStore().handlePlayMusic(fmSong, true);
        } else {
          getPlayerStore().isFmPlaying = false;
          getPlayerStore().nextPlay();
        }
      } catch (error) {
        console.error('FM自动播放下一首失败，回退至推荐列表连播:', error);
        getPlayerStore().isFmPlaying = false;
        getPlayerStore().nextPlay();
      }
    } else {
      // 顺序/列表循环/随机/心动模式均统一连续切下一首
      getPlayerStore().nextPlay();
    }
  });

  audioService.on('previoustrack', () => {
    getPlayerStore().prevPlay();
  });

  audioService.on('nexttrack', () => {
    getPlayerStore().nextPlay();
  });

  return () => {
    clearInterval();
    stopRecovery();
  };
};

export const play = () => {
  const currentSound = audioService.getCurrentSound();
  if (currentSound) {
    currentSound.play();
    // 在播放时也进行状态检测，防止URL已过期导致无声
    getPlayerStore().checkPlaybackState(getPlayerStore().playMusic);
  }
};

export const pause = () => {
  const currentSound = audioService.getCurrentSound();
  if (currentSound) {
    try {
      // 保存当前播放进度
      const currentTime = currentSound.seek() as number;
      if (getPlayerStore().playMusic && getPlayerStore().playMusic.id) {
        persistResumeProgressSnapshot(getPlayerStore().playMusic.id, currentTime, allTime.value);
      }

      audioService.pause();
    } catch (error) {
      console.error('暂停播放出错:', error);
    }
  }
};

// 歌词矫正时间映射（每首歌独立）
const CORRECTION_KEY = 'lyric-correction-map';
const correctionTimeMap = ref<Record<string, number>>({});

// 初始化 correctionTimeMap
const loadCorrectionMap = () => {
  try {
    const raw = localStorage.getItem(CORRECTION_KEY);
    correctionTimeMap.value = raw ? JSON.parse(raw) : {};
  } catch {
    correctionTimeMap.value = {};
  }
};
const saveCorrectionMap = () => {
  try {
    localStorage.setItem(CORRECTION_KEY, JSON.stringify(correctionTimeMap.value));
  } catch {
    // 当前会话仍可使用歌词校准。
  }
};

loadCorrectionMap();

// 歌词矫正时间，当前歌曲
export const correctionTime = ref(0);

// 设置歌词矫正时间的监听器
const setupCorrectionTimeWatcher = () => {
  // 切歌时自动读取矫正时间
  watch(
    () => playMusic.value?.id,
    (id) => {
      const savedOffset = id ? correctionTimeMap.value?.[id] : undefined;
      correctionTime.value =
        typeof savedOffset === 'number' && Number.isFinite(savedOffset) ? savedOffset : 0;
    },
    { immediate: true }
  );
};

const setCorrectionTime = (seconds: number) => {
  const id = playMusic.value?.id;
  if (!id) return;
  const newVal = Math.max(-30, Math.min(30, Math.round(seconds * 10) / 10));
  correctionTime.value = newVal;
  if (newVal === 0) delete correctionTimeMap.value[id];
  else correctionTimeMap.value[id] = newVal;
  saveCorrectionMap();
  refreshLyricPosition();
};

// 正偏移会提前显示歌词。
export const adjustCorrectionTime = (delta: number) => {
  setCorrectionTime(correctionTime.value + delta);
};

export const resetCorrectionTime = () => setCorrectionTime(0);

// 获取当前播放歌词
export const isCurrentLrc = (index: number, time: number): boolean => {
  const currentTime = lrcTimeArray.value[index];

  // 如果是最后一句歌词，只需要判断时间是否大于等于当前句的开始时间
  if (index === lrcTimeArray.value.length - 1) {
    const correctedTime = time + correctionTime.value;
    return correctedTime >= currentTime;
  }

  // 非最后一句歌词，需要判断时间在当前句和下一句之间
  const nextTime = lrcTimeArray.value[index + 1];
  const correctedTime = time + correctionTime.value;
  return correctedTime >= currentTime && correctedTime < nextTime;
};

// 获取当前播放歌词INDEX
export const getLrcIndex = (time: number): number => {
  const correctedTime = time + correctionTime.value;

  // 如果歌词数组为空，返回当前索引
  if (lrcTimeArray.value.length === 0) {
    return nowIndex.value;
  }

  // 拖回前奏区间时回到第一句歌词
  if (correctedTime < lrcTimeArray.value[0]) {
    return 0;
  }

  // 处理最后一句歌词的情况
  const lastIndex = lrcTimeArray.value.length - 1;
  if (correctedTime >= lrcTimeArray.value[lastIndex]) {
    return lastIndex;
  }

  // 查找当前时间对应的歌词索引
  for (let i = 0; i < lrcTimeArray.value.length - 1; i++) {
    const currentTime = lrcTimeArray.value[i];
    const nextTime = lrcTimeArray.value[i + 1];

    if (correctedTime >= currentTime && correctedTime < nextTime) {
      return i;
    }
  }

  return nowIndex.value;
};

export const refreshLyricPosition = () => {
  nowIndex.value = getLrcIndex(nowTime.value);
  currentLrcProgress.value = 0;
  if (isElectron && isLyricWindowOpen.value) sendLyricToWin();
};

// 获取当前播放歌词进度
const currentLrcTiming = computed(() => {
  const start = lrcTimeArray.value[nowIndex.value] || 0;
  const end = lrcTimeArray.value[nowIndex.value + 1] || start + 1;
  return { start, end };
});

// 获取歌词样式
export const getLrcStyle = (index: number) => {
  const currentTime = nowTime.value + correctionTime.value;
  const start = lrcTimeArray.value[index];
  const end = lrcTimeArray.value[index + 1] ?? start + 1;

  if (currentTime >= start && currentTime < end) {
    // 当前句，显示进度
    const progress = ((currentTime - start) / (end - start)) * 100;
    return {
      backgroundImage: `linear-gradient(to right, #ffffff ${progress}%, #ffffff8a ${progress}%)`,
      backgroundClip: 'text',
      WebkitBackgroundClip: 'text',
      color: 'transparent',
      transition: 'background-image 0.1s linear'
    };
  }
  // 其它句
  return {};
};

// 播放进度
export const useLyricProgress = () => {
  // 如果已经在全局更新进度，立即返回
  return {
    getLrcStyle
  };
};

// 设置当前播放时间
export const setAudioTime = (index: number) => {
  const currentSound = audioService.getCurrentSound() || sound.value;
  if (!currentSound) return;

  const lyricTime = lrcTimeArray.value[index];
  if (!Number.isFinite(lyricTime)) return;

  const audioTime = Math.max(0, lyricTime - correctionTime.value);
  const targetTime = allTime.value > 0 ? Math.min(audioTime, allTime.value) : audioTime;
  nowTime.value = targetTime;
  refreshLyricPosition();
  audioService.seek(targetTime);
  if (!currentSound.playing()) {
    currentSound.play();
  }
};

// 获取当前播放的歌词
export const getCurrentLrc = () => {
  const index = getLrcIndex(nowTime.value);
  return {
    currentLrc: lrcArray.value[index],
    nextLrc: lrcArray.value[index + 1]
  };
};

// 获取一句歌词播放时间几秒到几秒
export const getLrcTimeRange = (index: number) => ({
  currentTime: lrcTimeArray.value[index],
  nextTime: lrcTimeArray.value[index + 1]
});

// 监听歌词数组变化，当切换歌曲时重新初始化歌词窗口
watch(
  () => lrcArray.value,
  (newLrcArray) => {
    if (newLrcArray.length > 0 && isElectron && isLyricWindowOpen.value) {
      sendLyricToWin();
    }
  }
);

// 发送歌词更新数据
export const sendLyricToWin = () => {
  if (!isElectron || !isLyricWindowOpen.value) {
    return;
  }

  // 检查是否有播放的歌曲
  if (!playMusic.value || !playMusic.value.id) {
    return;
  }

  try {
    // 记录歌词发送状态
    if (lrcArray.value && lrcArray.value.length > 0) {
      const nowIndex = getLrcIndex(nowTime.value);
      // 构建完整的歌词更新数据
      const updateData = {
        type: 'full',
        nowIndex,
        nowTime: nowTime.value + correctionTime.value,
        startCurrentTime: lrcTimeArray.value[nowIndex] || 0,
        nextTime: lrcTimeArray.value[nowIndex + 1] || 0,
        isPlay: getPlayerStore().play,
        lrcArray: lrcArray.value,
        lrcTimeArray: lrcTimeArray.value,
        allTime: allTime.value,
        playMusic: playMusic.value
      };

      // 发送数据到歌词窗口
      window.api.sendLyric(JSON.stringify(updateData));
    } else {
      console.log('No lyric data available, sending empty lyric message');

      // 发送没有歌词的提示
      const emptyLyricData = {
        type: 'empty',
        nowIndex: 0,
        nowTime: nowTime.value,
        startCurrentTime: 0,
        nextTime: 0,
        isPlay: getPlayerStore().play,
        lrcArray: [{ text: '当前歌曲暂无歌词', trText: '' }],
        lrcTimeArray: [0],
        allTime: allTime.value,
        playMusic: playMusic.value
      };
      window.api.sendLyric(JSON.stringify(emptyLyricData));
    }
  } catch (error) {
    console.error('Error sending lyric update:', error);
  }
};

// 歌词同步定时器
let lyricSyncInterval: any = null;

// 开始歌词同步
const startLyricSync = () => {
  // 清除已有的定时器
  if (lyricSyncInterval) {
    clearInterval(lyricSyncInterval);
  }

  // 每秒同步一次歌词数据
  lyricSyncInterval = setInterval(() => {
    if (isElectron && isLyricWindowOpen.value && getPlayerStore().play && playMusic.value?.id) {
      // 发送当前播放进度的更新
      try {
        const updateData = {
          type: 'update',
          nowIndex: getLrcIndex(nowTime.value),
          nowTime: nowTime.value + correctionTime.value,
          isPlay: getPlayerStore().play
        };
        window.api.sendLyric(JSON.stringify(updateData));
      } catch (error) {
        console.error('发送歌词进度更新失败:', error);
      }
    }
  }, 1000);
};

// 停止歌词同步
const stopLyricSync = () => {
  if (lyricSyncInterval) {
    clearInterval(lyricSyncInterval);
    lyricSyncInterval = null;
  }
};

// 修改openLyric函数，添加定时同步
export const openLyric = () => {
  if (!isElectron) return;

  // 检查是否有播放中的歌曲
  if (!playMusic.value || !playMusic.value.id) {
    console.log('没有正在播放的歌曲，无法打开歌词窗口');
    return;
  }

  console.log('Opening lyric window with current song:', playMusic.value?.name);

  isLyricWindowOpen.value = !isLyricWindowOpen.value;
  if (isLyricWindowOpen.value) {
    // 立即打开窗口
    window.api.openLyric();

    // 确保有歌词数据，如果没有，则使用默认的"无歌词"提示
    if (!lrcArray.value || lrcArray.value.length === 0) {
      // 如果当前播放的歌曲有ID但没有歌词，则尝试加载歌词
      console.log('尝试加载歌词数据...');
      // 发送默认的"无歌词"数据
      const emptyLyricData = {
        type: 'empty',
        nowIndex: 0,
        nowTime: nowTime.value,
        startCurrentTime: 0,
        nextTime: 0,
        isPlay: getPlayerStore().play,
        lrcArray: [{ text: '加载歌词中...', trText: '' }],
        lrcTimeArray: [0],
        allTime: allTime.value,
        playMusic: playMusic.value
      };
      window.api.sendLyric(JSON.stringify(emptyLyricData));
    } else {
      // 发送完整歌词数据
      sendLyricToWin();
    }

    // 延迟重发一次，以防窗口加载略慢
    setTimeout(() => {
      if (isLyricWindowOpen.value) {
        sendLyricToWin();
      }
    }, 500);

    // 启动歌词同步
    startLyricSync();
  } else {
    closeLyric();
    // 停止歌词同步
    stopLyricSync();
  }
};

// 修改closeLyric函数，确保停止定时同步
export const closeLyric = () => {
  if (!isElectron) return;
  isLyricWindowOpen.value = false; // 确保状态更新
  windowData.electron.ipcRenderer.send('close-lyric');

  // 停止歌词同步
  stopLyricSync();
};

// 设置播放状态监听器
const setupPlayStateWatcher = () => {
  // 在组件挂载时设置对播放状态的监听
  watch(
    () => getPlayerStore().play,
    (isPlaying) => {
      // 如果歌词窗口打开，根据播放状态控制同步
      if (isElectron && isLyricWindowOpen.value) {
        if (isPlaying) {
          startLyricSync();
        } else {
          // 如果暂停播放，发送一次暂停状态的更新
          const pauseData = {
            type: 'update',
            isPlay: false
          };
          window.api.sendLyric(JSON.stringify(pauseData));
        }
      }
    }
  );
};

// 在组件卸载时清理资源
onUnmounted(() => {
  stopLyricSync();
});

// 导出歌词解析函数供外部使用
export { parseLyricsString };

// 添加播放控制命令监听
if (isElectron) {
  windowData.electron.ipcRenderer.on('lyric-control-back', (_, command: string) => {
    switch (command) {
      case 'playpause':
        if (getPlayerStore().playMusic?.id) {
          void getPlayerStore().setPlay({ ...getPlayerStore().playMusic });
        }
        break;
      case 'prev':
        getPlayerStore().prevPlay();
        break;
      case 'next':
        getPlayerStore().nextPlay();
        break;
      case 'close':
        isLyricWindowOpen.value = false; // 确保状态更新
        break;
      default:
        console.log('Unknown command:', command);
        break;
    }
  });
}

// 在组件挂载时设置监听器
export const initAudioListeners = async () => {
  try {
    // 确保有正在播放的音乐
    if (!getPlayerStore().playMusic || !getPlayerStore().playMusic.id) {
      console.log('没有正在播放的音乐，跳过音频监听器初始化');
      return;
    }

    // 确保有音频实例
    const initialSound = audioService.getCurrentSound();
    if (!initialSound) {
      console.log('没有音频实例，等待音频加载...');
      // 等待音频加载完成
      await new Promise<void>((resolve) => {
        const checkInterval = setInterval(() => {
          const sound = audioService.getCurrentSound();
          if (sound) {
            clearInterval(checkInterval);
            resolve();
          }
        }, 100);

        // 设置超时
        setTimeout(() => {
          clearInterval(checkInterval);
          console.log('等待音频加载超时');
          resolve();
        }, 5000);
      });
    }

    // 初始化音频监听器
    setupAudioListeners();

    // 监听歌词窗口事件
    if (isElectron) {
      window.api.onLyricWindowClosed(() => {
        isLyricWindowOpen.value = false;
      });
      // 歌词窗口 Vue 加载完成后，发送完整歌词数据
      window.api.onLyricWindowReady(() => {
        if (isLyricWindowOpen.value) {
          sendLyricToWin();
        }
      });
    }

    // 获取最新的音频实例
    const finalSound = audioService.getCurrentSound();
    if (finalSound) {
      // 更新全局 sound 引用
      sound.value = finalSound;
    } else {
      console.warn('无法获取音频实例，跳过进度更新初始化');
    }
  } catch (error) {
    console.error('初始化音频监听器失败:', error);
  }
};

const MAX_URL_EXPIRED_RETRIES = 2;
const urlExpiredRetryMap = new Map<string, number>();
let urlExpiredInFlightTrackId: string | null = null;

audioService.on('play', () => {
  try {
    const activeId = getPlayerStore().playMusic?.id;
    if (activeId !== undefined && activeId !== null && String(activeId).trim()) {
      urlExpiredRetryMap.delete(String(activeId));
    }
  } catch {
    // ignore before store init
  }
});

// 监听URL过期事件，自动清理损坏缓存、重新获取URL并恢复播放（限单曲重试次数且不误清空本地歌曲）
audioService.on('url_expired', async (expiredTrack) => {
  if (!expiredTrack || expiredTrack.isPodcast) return;

  let store: ReturnType<typeof getPlayerStore>;
  try {
    store = getPlayerStore();
  } catch {
    return;
  }

  const expiredId =
    expiredTrack.id !== undefined && expiredTrack.id !== null ? String(expiredTrack.id) : '';
  const activeId =
    store.playMusic?.id !== undefined && store.playMusic?.id !== null
      ? String(store.playMusic.id)
      : '';
  if (!expiredId || !activeId || expiredId !== activeId) {
    return;
  }
  if (playbackSourceCoordinator.ownsStartupError(expiredTrack.playMusicUrl)) return;

  const isLocal = Boolean(
    expiredTrack.playMusicUrl?.startsWith('local://') ||
      store.playMusic?.playMusicUrl?.startsWith('local://')
  );

  let isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
  let isOfflinePlayable = false;
  try {
    const { useOfflineAvailabilityStore } = await import('@/store/modules/offlineAvailability');
    const offlineStore = useOfflineAvailabilityStore();
    isOffline = offlineStore.isOffline;
    isOfflinePlayable = offlineStore.isOfflinePlayable(expiredTrack);
  } catch {
    // ignore if Pinia is not ready
  }

  // 离线安静模式下，非离线可播曲目过期时静默结束，不弹出网络错误提示
  if (isOffline && !isOfflinePlayable) {
    return;
  }

  // 本地曲目不可通过网络重取，提示文件不可用且保留 local:// 路径
  if (isLocal) {
    notifyPlaybackUnavailable(expiredTrack.name, {
      isOffline,
      isLocal: true
    });
    return;
  }

  if (urlExpiredInFlightTrackId === expiredId) {
    return;
  }

  const prevRetries = urlExpiredRetryMap.get(expiredId) || 0;
  if (prevRetries >= MAX_URL_EXPIRED_RETRIES) {
    console.warn(
      `[MusicHook] 曲目 ${expiredTrack.name} (${expiredId}) URL 过期重试已达上限 (${MAX_URL_EXPIRED_RETRIES})`
    );
    notifyPlaybackUnavailable(expiredTrack.name, {
      isOffline,
      isLocal: false
    });
    return;
  }

  urlExpiredRetryMap.set(expiredId, prevRetries + 1);
  urlExpiredInFlightTrackId = expiredId;
  console.log(
    `检测到URL过期事件，准备清理缓存并重新获取URL (${prevRetries + 1}/${MAX_URL_EXPIRED_RETRIES})`,
    expiredTrack.name
  );
  notifyPlaybackBufferingRetry(expiredTrack.name, { isOffline });

  try {
    const { CacheManager } = await import('@/api/musicParser');
    playbackSourceCoordinator.invalidateSongCache(expiredTrack.id);
    await CacheManager.clearMusicCache(expiredTrack.id);

    const latestActiveId =
      store.playMusic?.id !== undefined && store.playMusic?.id !== null
        ? String(store.playMusic.id)
        : '';
    if (latestActiveId !== expiredId) {
      return;
    }

    const trackToPlay = {
      ...expiredTrack,
      isFirstPlay: true,
      playMusicUrl: undefined,
      expiredAt: undefined
    };

    await store.handlePlayMusic(trackToPlay, store.play);
  } catch (error) {
    console.error('处理URL过期事件失败:', error);
    notifyPlaybackUnavailable(expiredTrack.name, {
      isOffline,
      isLocal: false
    });
  } finally {
    if (urlExpiredInFlightTrackId === expiredId) {
      urlExpiredInFlightTrackId = null;
    }
  }
});

// 添加音频就绪事件监听器
window.addEventListener('audio-ready', ((event: CustomEvent) => {
  try {
    const { sound: newSound } = event.detail;
    if (newSound && newSound === getSoundForDisplayedTrack()) {
      // 更新本地 sound 引用
      sound.value = newSound as Howl;

      // 设置音频监听器
      setupAudioListeners();

      // 获取当前播放位置并更新显示
      const currentPosition = newSound.seek() as number;
      if (typeof currentPosition === 'number' && !Number.isNaN(currentPosition)) {
        nowTime.value = currentPosition;
        allTime.value = newSound.duration() || allTime.value;
      }

      console.log('音频就绪，已设置监听器并更新进度显示');
    }
  } catch (error) {
    console.error('处理音频就绪事件出错:', error);
  }
}) as EventListener);
