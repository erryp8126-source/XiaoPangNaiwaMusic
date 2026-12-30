import { cloneDeep } from 'lodash';
import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';

import i18n from '@/../i18n/renderer';
import { getMusicUrl } from '@/api/music';
import {
  consumeAndroidExhaustedPyncmdPrefetch,
  probeAudioUrlViaBackend,
  resolveSingleUnblockSource
} from '@/api/musicParser';
import { useLyrics, useSongDetail } from '@/hooks/usePlayerHooks';
import { audioService, isPlaybackCancelledError } from '@/services/audioService';
import { isTrustedAndroidLocalMusicServerActive } from '@/services/androidLocalPrefetch';
import { playbackRequestManager } from '@/services/playbackRequestManager';
import {
  IMPORT_LOCAL_FILE_LABEL,
  NO_AVAILABLE_SOURCE_MESSAGE,
  PLAYBACK_BUDGET_TIMEOUT_MESSAGE,
  confirmLiveAudio,
  createOfficialStandardCheck,
  isUndersizedOfficialAudio,
  isWeakOrDataSaverNetwork,
  waitForPlaybackNetwork,
  watchRemotePlayback,
  playbackSourceCoordinator,
  shouldEnableAndroidAutoGdYield,
  shouldEnableAndroidAutoPrefetchReuse,
  shouldEnableAndroidKugouAutoStdFallback,
  shouldEnableAndroidEarlyOfficialPendingTakeover,
  shouldEnableAndroidEarlyOfficialRetry,
  shouldEnableAndroidExhaustedPyncmdHandoff,
  shouldEnableAndroidPostNeutralGdWindow,
  shouldEnableAndroidSoleRotatingTailExtension,
  shouldEnableAndroidWeakNetOfficialRetryDowngrade,
  type PlaybackPhase,
  type ResolvedCandidateAudio,
  type SourceProviderDescriptor,
  NATIVE_STARTUP_WINDOW_MS,
  VERIFIED_PLAYBACK_URL_TTL_MS
} from '@/services/playbackSourceCoordinator';
import { preloadService } from '@/services/preloadService';
import {
  createQqBoundMidLearner,
  qqBoundMidSessionCache,
  type QqBoundMidLearnerHandle
} from '@/services/qqBoundMidCache';
import {
  clearSongManualPlaybackFields,
  createInitialManualSourceSwitchState,
  createManualSourceSwitchController,
  resolveRollbackSong,
  type ManualSourceSettingsLike,
  type ManualSourceSwitchEligibility,
  type ManualSourceSwitchResult,
  type ManualSourceSwitchState,
  type ManualSourceTargetPlatform
} from '@/services/manualSourceSwitch';
import { SongSourceConfigManager } from '@/services/SongSourceConfigManager';
import {
  buildTrackPreferenceIdentity,
  createTrackSourceLearner,
  resolveLearnableFallbackProviderKey,
  trackSourcePreferenceStore,
  type TrackSourceLearnerHandle
} from '@/services/trackSourcePreference';
import type { AudioOutputDevice } from '@/types/audio';
import {
  isEphemeralSelfHostedLoopbackUrl,
  isSelfHostedSong,
  refreshSelfHostedTrackUrls,
  resolveSelfHostedCoverUrl,
  sanitizeSelfHostedTrackMeta
} from '@/utils/selfHostedLibrary';
import type { Platform, SongResult } from '@/types/music';
import { isElectron } from '@/utils';
import {
  preferAndroidDownloadedTrack,
  preferDownloadedTrack,
  shouldSkipAndroidRemotePrepare
} from '@/services/downloadClient';
import {
  getActiveNativeHowl,
  getNativeCapabilities,
  getNativeIpc,
  isAndroid,
  isAndroidAudioCached,
  isAndroidPendingStartReplaceable,
  isExternalAudioOutputConnected,
  isIOSNativeEnv
} from '@/utils/androidBridge';
import { isRestrictedAudioPreview } from '@/utils/audioPreview';
import {
  decodeExternalTrackId,
  extractTrackDurationMs,
  extractVerifiedQqMidFromTrack,
  formatTrackArtistsForSearch,
  isExternalSong,
  isExternalTrackId,
  isValidQqSongMid
} from '@/utils/externalTrack';
import {
  getEffectiveLaunchAutoPlayMode,
  isAutoplayBlockedError,
  shouldAutoPlayOnLaunch
} from '@/utils/launchPolicy';
import {
  classifyPlaybackFailure,
  MAX_SINGLE_TRACK_RETRIES,
  shouldRetrySingleTrack
} from '@/utils/playbackDiagnostics';
import {
  notifyPlaybackAutoFallback,
  notifyPlaybackBufferingRetry,
  notifyPlaybackUnavailable,
  openPlaybackLocalImport
} from '@/utils/playbackFeedback';
import {
  classifyOfficialResolveError,
  classifyOfficialUrlResponse,
  type OfficialFailureEvidence,
  resolveTerminalPlaybackFailure
} from '@/utils/playbackFailureReason';
import { playbackNoticeRegistry } from '@/utils/playbackNoticeState';
import { buildPlaybackMeta, inferPlaybackMetaFromUrl } from '@/utils/playbackMeta';
import { resolveSeededFirstSong } from '@/utils/playlistIndexSync';

import { useOfflineAvailabilityStore } from './offlineAvailability';
import { usePlayHistoryStore } from './playHistory';

// MusicPlaybackService.LOCAL_CACHE_SYNTHETIC_URL_PREFIX. Only used for the live
// player, never as a song URL in a playlist, history, sync or a restored session.
const ANDROID_CACHE_ONLY_PREFIX = 'https://cache-hit.naiwamusic.invalid/song/';

const isOfflineNow = (): boolean => {
  try {
    return useOfflineAvailabilityStore().isOffline;
  } catch {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  }
};

let preloadEnvCleanup: (() => void) | null = null;

export type PlayMusicOutcome = 'playing' | 'cancelled' | 'failed' | 'autoplay-blocked';

/**
 * 核心播放控制 Store
 * 负责：播放/暂停、当前歌曲、音频URL、音量、播放速度、全屏状态
 */
export const usePlayerCoreStore = defineStore(
  'playerCore',
  () => {
    // ==================== 状态 ====================
    const play = ref(false);
    const isPlay = ref(false);
    const playMusic = ref<SongResult>({} as SongResult);
    const playMusicUrl = ref('');
    const musicFull = ref(false);
    const playbackRate = ref(1.0);
    const volume = ref(1);
    const userPlayIntent = ref(false); // 用户是否想要播放
    const playbackPhase = ref<PlaybackPhase>('resolving');
    const isFmPlaying = ref(false); // 是否正在播放私人FM
    const isSeedingLaunchTrack = ref(false); // 首次打开无历史记录时正在拉取推荐首曲
    const isBuffering = ref(false); // 切歌解析或原生播放器缓冲中
    const lastPlaybackError = ref('');
    const lastFailureCode = ref<string>('');
    const lastPlaybackOutcome = ref<'idle' | PlayMusicOutcome>('idle');
    const manualSourceSwitchState = ref<ManualSourceSwitchState>(
      createInitialManualSourceSwitchState()
    );
    const manualSourceConfigVersion = ref(0);
    let playbackSessionEpoch = 0;
    const playbackStatusBanner = ref<{
      status: 'idle' | 'no-source' | 'timeout';
      message: string;
      actionLabel: string;
    }>({
      status: 'idle',
      message: '',
      actionLabel: ''
    });

    const clearPlaybackStatusBanner = () => {
      playbackStatusBanner.value = {
        status: 'idle',
        message: '',
        actionLabel: ''
      };
    };

    const triggerImportLocalFile = () => {
      openPlaybackLocalImport();
    };

    // 音频输出设备
    const audioOutputDeviceId = ref<string>(
      localStorage.getItem('audioOutputDeviceId') || 'default'
    );
    const availableAudioDevices = ref<AudioOutputDevice[]>([]);

    let checkPlayTime: NodeJS.Timeout | null = null;
    let checkPlaybackRetryCount = 0;
    const MAX_CHECKPLAYBACK_RETRIES = MAX_SINGLE_TRACK_RETRIES; // 严格限制单曲最大重试 <= 2 次
    let scrobbleTimer: number | null = null;
    let seedLaunchPromise: Promise<boolean> | null = null;
    let activeSourceLearner: TrackSourceLearnerHandle | null = null;
    let activeQqMidLearner: QqBoundMidLearnerHandle | null = null;
    const disposeSourceLearner = () => {
      activeSourceLearner?.dispose();
      activeSourceLearner = null;
      activeQqMidLearner?.dispose();
      activeQqMidLearner = null;
    };

    // 监听 Web / Safari PWA 自动播放策略拦截事件：静默停在待播态，绝不弹出报错提示
    audioService.on('autoplay_blocked', () => {
      disposeSourceLearner();
      if (checkPlayTime) {
        clearTimeout(checkPlayTime);
        checkPlayTime = null;
      }
      checkPlaybackRetryCount = 0;
      isBuffering.value = false;
      play.value = false;
      isPlay.value = false;
      userPlayIntent.value = false;
      if (playMusic.value) {
        playMusic.value.playLoading = false;
      }
    });

    audioService.on('buffering', (buffering: boolean) => {
      isBuffering.value = Boolean(buffering);
    });
    const clearBufferingState = () => {
      isBuffering.value = false;
      if (playMusic.value) {
        playMusic.value.playLoading = false;
      }
    };
    audioService.on('load', clearBufferingState);
    audioService.on('play', clearBufferingState);
    audioService.on('pause', () => {
      const activeNative = isAndroid() ? getActiveNativeHowl() : null;
      if (
        activeNative &&
        (activeNative.awaitingReplacement ||
          activeNative.state() === 'loading' ||
          activeNative.startupPaused)
      ) {
        // A pause from the lock screen also cancels an unresolved startup or replacement.
        playbackRequestManager.cancelAllRequests();
      }
      clearBufferingState();
    });
    audioService.on('end', clearBufferingState);
    audioService.on('loaderror', clearBufferingState);
    audioService.on('playerror', clearBufferingState);
    audioService.on('recovering', (track: SongResult) => {
      if (track.id === playMusic.value?.id && playMusic.value.playbackMeta?.sourceCategory === 'cache') {
        playMusic.value.playbackMeta = undefined;
      }
    });
    audioService.on('recovery-failed', (reason: string) => {
      disposeSourceLearner();
      cancelPlaybackCheck();
      clearBufferingState();
      setIsPlay(false);
      userPlayIntent.value = false;
      lastPlaybackError.value = reason;
      if (playMusic.value) playMusic.value.playLoading = false;
    });

    // ==================== Computed ====================
    const currentSong = computed(() => playMusic.value);
    const isPlaying = computed(() => isPlay.value);

    // ==================== Actions ====================

    /**
     * 设置缓冲中状态
     */
    const setBuffering = (value: boolean) => {
      isBuffering.value = Boolean(value);
    };

    /**
     * 设置播放状态
     */
    const setIsPlay = (value: boolean) => {
      isPlay.value = value;
      play.value = value;
      if (!value) {
        isBuffering.value = false;
      }
      window.electron?.ipcRenderer.send('update-play-state', value);
    };

    /**
     * 设置全屏状态
     */
    const setMusicFull = (value: boolean) => {
      musicFull.value = value;
    };

    /**
     * 设置播放速度
     */
    const setPlaybackRate = (rate: number) => {
      playbackRate.value = rate;
      audioService.setPlaybackRate(rate);
    };

    /**
     * 设置音量
     */
    const setVolume = (newVolume: number) => {
      const normalizedVolume = Math.max(0, Math.min(1, newVolume));
      volume.value = normalizedVolume;
      audioService.setVolume(normalizedVolume);
    };

    /**
     * 获取音量
     */
    const getVolume = () => volume.value;

    /**
     * 增加音量
     */
    const increaseVolume = (step: number = 0.1) => {
      const newVolume = Math.min(1, volume.value + step);
      setVolume(newVolume);
      return newVolume;
    };

    /**
     * 减少音量
     */
    const decreaseVolume = (step: number = 0.1) => {
      const newVolume = Math.max(0, volume.value - step);
      setVolume(newVolume);
      return newVolume;
    };

    /**
     * 取消待执行的播放状态检测定时器（例如原生层已无缝切歌或从通知栏接管时调用，防止旧定时器误跳回旧歌）
     */
    const cancelPlaybackCheck = () => {
      if (checkPlayTime) {
        clearTimeout(checkPlayTime);
        checkPlayTime = null;
      }
      checkPlaybackRetryCount = 0;
    };

    /**
     * 播放状态检测
     * 在播放开始后延迟检查音频是否真正在播放，防止无声播放
     */
    const checkPlaybackState = (song: SongResult, requestId?: string, timeout: number = 6000) => {
      if (checkPlayTime) {
        clearTimeout(checkPlayTime);
      }
      if (song.isPodcast) return;
      const sound = audioService.getCurrentSound();
      if (!sound) return;

      // 如果没有提供 requestId，创建一个临时标识
      const actualRequestId = requestId || `check_${Date.now()}`;

      const onPlayHandler = () => {
        console.log(`[${actualRequestId}] 播放事件触发，歌曲成功开始播放`);
        audioService.off('play', onPlayHandler);
        audioService.off('playerror', onPlayErrorHandler);
        checkPlaybackRetryCount = 0; // 播放成功，重置重试计数
        if (checkPlayTime) {
          clearTimeout(checkPlayTime);
          checkPlayTime = null;
        }
      };

      const onPlayErrorHandler = async (err?: any) => {
        // 网页版 / Safari PWA 自动播放策略拦截：静默退回待播态，不报错也不切歌
        if (isAutoplayBlockedError(err?.error ?? err)) {
          audioService.off('play', onPlayHandler);
          audioService.off('playerror', onPlayErrorHandler);
          cancelPlaybackCheck();
          if (playMusic.value) {
            playMusic.value.playLoading = false;
          }
          setPlayMusic(false);
          return;
        }
        console.log('播放错误事件触发，检查是否需要重新获取URL');
        audioService.off('play', onPlayHandler);
        audioService.off('playerror', onPlayErrorHandler);

        // 如果有 requestId，验证其有效性
        if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
          console.log('请求已过期，跳过重试');
          return;
        }

        const isLocal = Boolean(playMusic.value?.playMusicUrl?.startsWith('local://'));
        const offlineNow = isOfflineNow();
        const diagnosis = classifyPlaybackFailure({
          error: err,
          hasUrl: Boolean(playMusic.value?.playMusicUrl),
          isOffline: offlineNow,
          isLocal
        });
        lastPlaybackError.value = diagnosis.userMessage;
        lastFailureCode.value = diagnosis.code;

        if (playMusic.value) {
          playMusic.value.playLoading = false;
        }

        // 检查重试次数上限（严格 <= 2 次）及失败类型，杜绝无限转圈重试
        if (!shouldRetrySingleTrack(checkPlaybackRetryCount, diagnosis.code)) {
          console.warn(
            `播放失败且不再重试 (reason=${diagnosis.code}, retries=${checkPlaybackRetryCount}/${MAX_CHECKPLAYBACK_RETRIES})`
          );
          checkPlaybackRetryCount = 0;
          notifyPlaybackUnavailable(song?.name || playMusic.value?.name, {
            isOffline: offlineNow,
            isLocal
          });
          if (userPlayIntent.value && diagnosis.code !== 'offline') {
            const { usePlaylistStore } = await import('./playlist');
            const playlistStore = usePlaylistStore();
            if (playlistStore.playList.length > 1) {
              playlistStore.nextPlay();
              return;
            }
          }
          setPlayMusic(false);
          return;
        }

        if (userPlayIntent.value && play.value) {
          checkPlaybackRetryCount++;
          notifyPlaybackBufferingRetry(song?.name || playMusic.value?.name, {
            isOffline: offlineNow
          });
          if (!isLocal) {
            playMusic.value.playMusicUrl = undefined;
          }
          const refreshedSong = { ...song, isFirstPlay: true };
          await handlePlayMusic(refreshedSong, true);
        }
      };

      audioService.on('play', onPlayHandler);
      audioService.on('playerror', onPlayErrorHandler);

      checkPlayTime = setTimeout(() => {
        // 如果有 requestId，验证其有效性
        if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
          console.log('请求已过期，跳过超时重试');
          audioService.off('play', onPlayHandler);
          audioService.off('playerror', onPlayErrorHandler);
          return;
        }

        // 双重确认：Howler 报告未播放 + 用户仍想播放
        // 额外检查底层 HTMLAudioElement 的状态，避免 EQ 重建期间的误判
        const currentSound = audioService.getCurrentSound();
        let htmlPlaying = false;
        if (currentSound) {
          try {
            const sounds = (currentSound as any)._sounds as any[];
            if (sounds?.[0]?._node instanceof HTMLMediaElement) {
              const node = sounds[0]._node as HTMLMediaElement;
              htmlPlaying = !node.paused && !node.ended && node.readyState > 2;
            }
          } catch {
            // 静默忽略
          }
        }

        if (htmlPlaying) {
          // 底层 HTMLAudioElement 实际在播放，不需要重试
          console.log('底层音频元素正在播放，跳过超时重试');
          audioService.off('play', onPlayHandler);
          audioService.off('playerror', onPlayErrorHandler);
          return;
        }

        // 原生壳（Android/iOS）：额外核对底层 ExoPlayer/AVPlayer 真实状态，
        // 避免从后台/通知栏返回时因 WebView 曾休眠误判未播放而跳转回旧歌曲
        if (isAndroid()) {
          try {
            const rawNative = window.AlgerAndroid?.audioGetState?.();
            if (rawNative) {
              const st = JSON.parse(rawNative);
              if (st?.playing) {
                audioService.off('play', onPlayHandler);
                audioService.off('playerror', onPlayErrorHandler);
                return;
              }
            }
          } catch {
            // ignore
          }
          if (String(playMusic.value?.id) !== String(song.id)) {
            audioService.off('play', onPlayHandler);
            audioService.off('playerror', onPlayErrorHandler);
            return;
          }
        }

        if (!audioService.isActuallyPlaying() && userPlayIntent.value && play.value) {
          audioService.off('play', onPlayHandler);
          audioService.off('playerror', onPlayErrorHandler);

          const isLocal = Boolean(playMusic.value?.playMusicUrl?.startsWith('local://'));
          const offlineNow = isOfflineNow();
          const diagnosis = classifyPlaybackFailure({
            error: 'network timeout',
            hasUrl: Boolean(playMusic.value?.playMusicUrl),
            isOffline: offlineNow,
            isLocal
          });
          lastPlaybackError.value = diagnosis.userMessage;
          lastFailureCode.value = diagnosis.code;
          if (playMusic.value) {
            playMusic.value.playLoading = false;
          }

          // 检查重试次数上限（严格 <= 2 次）：超时或离线不再无限转圈
          if (!shouldRetrySingleTrack(checkPlaybackRetryCount, diagnosis.code)) {
            console.warn(`超时重试已达上限 (${MAX_CHECKPLAYBACK_RETRIES} 次)，停止当前曲目重试`);
            checkPlaybackRetryCount = 0;
            notifyPlaybackUnavailable(song?.name || playMusic.value?.name, {
              isOffline: offlineNow,
              isLocal
            });
            if (userPlayIntent.value && diagnosis.code !== 'offline') {
              void (async () => {
                const { usePlaylistStore } = await import('./playlist');
                const playlistStore = usePlaylistStore();
                if (playlistStore.playList.length > 1) {
                  playlistStore.nextPlay();
                } else {
                  setPlayMusic(false);
                }
              })();
            } else {
              setPlayMusic(false);
            }
            return;
          }

          checkPlaybackRetryCount++;
          notifyPlaybackBufferingRetry(song?.name || playMusic.value?.name, {
            isOffline: offlineNow
          });

          if (!isLocal) {
            playMusic.value.playMusicUrl = undefined;
          }
          (async () => {
            const refreshedSong = { ...song, isFirstPlay: true };
            await handlePlayMusic(refreshedSong, true);
          })();
        } else {
          audioService.off('play', onPlayHandler);
          audioService.off('playerror', onPlayErrorHandler);
        }
      }, timeout);
    };

    // 仅内存、不含身份信息或哈希片段的上下文代次同步（用于隔离网易云与 QQ 绑定播放缓存）
    let lastObservedToken: string | null = null;
    let lastObservedQqState: { bound: boolean; cookie: string } | null = null;
    const syncPlaybackContextGenerations = (qqBound: boolean, qqCookie: string) => {
      let token = '';
      try {
        token = (typeof localStorage !== 'undefined' ? localStorage.getItem('token') : null)?.trim() || '';
      } catch {
        token = '';
      }
      const cleanQqCookie = String(qqCookie || '').trim();
      const effectiveQqBound = Boolean(qqBound && cleanQqCookie);
      if (lastObservedToken === null) {
        lastObservedToken = token;
      } else if (lastObservedToken !== token) {
        lastObservedToken = token;
        playbackSourceCoordinator.bumpAuthContext();
      }
      if (lastObservedQqState === null) {
        lastObservedQqState = { bound: effectiveQqBound, cookie: cleanQqCookie };
      } else if (
        lastObservedQqState.bound !== effectiveQqBound ||
        lastObservedQqState.cookie !== cleanQqCookie
      ) {
        lastObservedQqState = { bound: effectiveQqBound, cookie: cleanQqCookie };
        qqBoundMidSessionCache.clear();
        playbackSourceCoordinator.bumpQqBindingContext();
      }
      qqBoundMidSessionCache.syncGeneration(playbackSourceCoordinator.getQqBindingGeneration());
      const authGen = playbackSourceCoordinator.getAuthContextGeneration();
      const qqGen = playbackSourceCoordinator.getQqBindingGeneration();
      return {
        authTag: token ? `a${authGen}` : `g${authGen}`,
        qqTag: effectiveQqBound ? `qb${qqGen}` : `qu${qqGen}`,
        cacheEpoch: playbackSourceCoordinator.getCacheEpoch()
      };
    };

    /**
     * 核心播放处理函数（显式区分成功 / 被新切歌取消 / 失败 / 浏览器自动播放拦截）
     */
    const buildSources = async (
      originalMusic: SongResult,
      settingsStore: ReturnType<typeof import('./settings').useSettingsStore>,
      currentQuality: string,
      options?: {
        singleSourceOverride?: { platform: ManualSourceTargetPlatform; lxScriptId?: string };
        canCheckStandard?: () => boolean;
        storedAudio?: 'partial' | 'expired';
      }
    ) => {
      const idStr = String(originalMusic.id || '').trim();
      const isExtTrack = isExternalSong(originalMusic) || isExternalTrackId(originalMusic.id);
      const isNumericNetease = /^\d+$/.test(idStr) && !isExtTrack;
      const numericId = isNumericNetease ? parseInt(idStr, 10) : NaN;
      const expectedDurationMs = extractTrackDurationMs(originalMusic);

      const singleOverride = options?.singleSourceOverride;
      const songCustomConfig = singleOverride
        ? null
        : SongSourceConfigManager.getConfig(originalMusic.id);
      const configuredSources: string[] = singleOverride
        ? singleOverride.platform === 'official'
          ? []
          : [singleOverride.platform]
        : songCustomConfig && songCustomConfig.sources.length > 0
          ? [...songCustomConfig.sources]
          : [...(settingsStore.setData?.enabledMusicSources || ['pyncmd', 'gdmusic', 'migu', 'kugou', 'kuwo'])];
      const unblockEnabled = settingsStore.setData?.enableMusicUnblock !== false;
      const useCustomApi = singleOverride
        ? singleOverride.platform === 'custom' && Boolean(settingsStore.setData?.customApiPlugin)
        : (configuredSources.includes('custom') ||
            (settingsStore.setData?.enabledMusicSources || []).includes('custom')) &&
          Boolean(settingsStore.setData?.customApiPlugin);

      let officialFailureEvidence: OfficialFailureEvidence = null;
      let qqLoginExpired = false;
      let firstOfficialLookup = true;
      const checkStandard = options?.canCheckStandard && isNumericNetease
        ? createOfficialStandardCheck(numericId, expectedDurationMs, currentQuality, options.canCheckStandard,
            response => {
              const evidence = classifyOfficialUrlResponse(response, expectedDurationMs, isRestrictedAudioPreview);
              if (evidence) officialFailureEvidence = evidence;
            })
        : null;
      let primaryResponse: Parameters<ReturnType<typeof createOfficialStandardCheck>>[0] | undefined;
      const officialProvider: SourceProviderDescriptor | null =
        isNumericNetease &&
        ((singleOverride && singleOverride.platform === 'official') ||
          (!singleOverride && !songCustomConfig && !useCustomApi))
          ? {
              key: 'official',
              isOfficial: true,
              recoverStandard: checkStandard ? async (failedUrl, signal, remainingMs) => {
                if (!primaryResponse || signal.aborted) return null;
                const detail = await checkStandard(primaryResponse, signal, remainingMs,
                  async timeoutMs => (await getMusicUrl(numericId, false, expectedDurationMs, {
                    signal, timeoutMs, qualityOverride: 'standard'
                  }))?.data, { failedUrl }
                );
                if (!detail?.url || signal.aborted) return null;
                return {
                  url: detail.url, source: 'official', fromOfficial: true, strategy: 'official-standard',
                  br: detail.br, type: detail.type, encodeType: detail.encodeType, time: detail.time,
                  dt: detail.dt, level: 'standard', quality: 'standard', temporaryDowngrade: true,
                  requestedQuality: currentQuality, effectiveQuality: 'standard'
                };
              } : undefined,
              resolve: async ({ signal, timeoutMs, temporaryDowngrade, downgradeQuality, forceRefresh }) => {
                if (signal.aborted) return null;
                const storedAudio = firstOfficialLookup ? options?.storedAudio : undefined;
                firstOfficialLookup = false;
                const started = performance.now();
                let useDowngrade = Boolean(temporaryDowngrade && downgradeQuality);
                let standardReplacement = false;
                let data: any;
                try {
                  const resp = await getMusicUrl(numericId, false, expectedDurationMs, {
                    signal,
                    timeoutMs,
                    ...(useDowngrade ? { qualityOverride: downgradeQuality } : {})
                  });
                  data = resp?.data;
                } catch (err) {
                  if (!signal.aborted) {
                    const evidence = classifyOfficialResolveError(err);
                    if (evidence) officialFailureEvidence = evidence;
                  }
                  throw err;
                }
                if (signal.aborted) return null;
                let detail = data?.data?.[0];
                const tooSmall = checkStandard && isUndersizedOfficialAudio(detail, expectedDurationMs);
                if (!detail?.url || isRestrictedAudioPreview(detail, expectedDurationMs) || tooSmall) {
                  officialFailureEvidence = classifyOfficialUrlResponse(
                    data,
                    expectedDurationMs,
                    isRestrictedAudioPreview
                  ) ?? (tooSmall ? 'official-unavailable' : null);
                  if (!checkStandard || useDowngrade || !timeoutMs) return null;
                  try {
                    detail = await checkStandard(data, signal, timeoutMs - (performance.now() - started),
                      async remainingMs => (await getMusicUrl(numericId, false, expectedDurationMs, {
                        signal, timeoutMs: remainingMs, qualityOverride: 'standard'
                      }))?.data,
                      { forceRefresh, storedAudio }
                    );
                  } catch (err) {
                    if (!signal.aborted && options?.canCheckStandard?.()) {
                      officialFailureEvidence = classifyOfficialResolveError(err) ?? officialFailureEvidence;
                    }
                    return null;
                  }
                  if (!detail || signal.aborted) return null;
                  standardReplacement = true;
                  useDowngrade = true;
                  downgradeQuality = 'standard';
                }
                if (checkStandard && !useDowngrade && !forceRefresh) primaryResponse = data;
                officialFailureEvidence = null;
                return {
                  url: String(detail.url),
                  source: 'official',
                  br: detail.br,
                  type: detail.type,
                  encodeType: detail.encodeType,
                  level: detail.level || (useDowngrade ? downgradeQuality : currentQuality),
                  quality: useDowngrade ? downgradeQuality : currentQuality,
                  time: detail.time,
                  dt: detail.dt,
                  freeTrialInfo: detail.freeTrialInfo,
                  fromOfficial: true,
                  ...(standardReplacement ? { strategy: 'official-standard' } : {}),
                  ...(useDowngrade
                    ? {
                        temporaryDowngrade: true,
                        requestedQuality: currentQuality,
                        effectiveQuality: downgradeQuality
                      }
                    : {})
                };
              }
            }
          : null;

      const fallbackProviders: SourceProviderDescriptor[] = [];
      if (useCustomApi) {
        fallbackProviders.push({
          key: 'custom',
          resolve: async ({ signal }) => {
            if (signal.aborted) return null;
            const { parseFromCustomApi } = await import('@/api/parseFromCustomApi');
            const customRes = await parseFromCustomApi(
              isNumericNetease ? numericId : (originalMusic.id as any),
              cloneDeep(originalMusic),
              currentQuality
            );
            const cData = customRes?.data?.data;
            if (!cData?.url) return null;
            return {
              url: String(cData.url),
              source: 'custom',
              strategy: 'custom',
              platform: 'custom',
              br: cData.br,
              quality: currentQuality
            };
          }
        });
      }

      let ctxForUnblock: { authTag: string; qqTag: string; cacheEpoch: number } | null = null;
      let exactQqMid: string | null = null;
      let qqGenAtStart = playbackSourceCoordinator.getQqBindingGeneration();
      const allowUnblockBranch =
        unblockEnabled &&
        (!singleOverride ||
          (singleOverride.platform !== 'official' && singleOverride.platform !== 'custom'));
      if (allowUnblockBranch) {
        if (configuredSources.includes('lxMusic')) {
          const targetLxScriptId = singleOverride?.lxScriptId || songCustomConfig?.lxScriptId;
          fallbackProviders.push({
            key: 'lxMusic',
            resolve: async ({ signal }) => {
              if (signal.aborted) return null;
              const { LxMusicStrategy } = await import('@/api/lxMusicStrategy');
              const lxStrategy = new LxMusicStrategy();
              if (
                !lxStrategy.canHandle(
                  configuredSources,
                  settingsStore,
                  targetLxScriptId ? { scriptId: targetLxScriptId } : undefined
                )
              ) {
                return null;
              }
              const lxRes = await lxStrategy.parse(
                originalMusic.id,
                cloneDeep(originalMusic),
                currentQuality,
                undefined,
                {
                  ...(targetLxScriptId ? { scriptId: targetLxScriptId } : {}),
                  ...(singleOverride ? { bypassFailedCache: true } : {})
                }
              );
              const lData = lxRes?.data?.data;
              if (!lData?.url) return null;
              return {
                url: String(lData.url),
                source: lData.source || 'lxMusic',
                strategy: 'lxMusic',
                platform: lData.platform || 'lxMusic',
                br: lData.br,
                quality: currentQuality
              };
            }
          });
        }

        let acctStoreRef: any = null;
        let qqBoundAtStart = false;
        let qqCookieAtStart = '';
        if (!singleOverride) {
          try {
            const { usePlatformAccountsStore } = await import('./platformAccounts');
            acctStoreRef = usePlatformAccountsStore();
            qqBoundAtStart = Boolean(acctStoreRef.isQqBound);
            qqCookieAtStart = acctStoreRef.getQqCookie?.() || '';
          } catch {
            // ignore if platformAccounts store unavailable
          }
        }
        const ctx = syncPlaybackContextGenerations(qqBoundAtStart, qqCookieAtStart);
        ctxForUnblock = ctx;
        qqGenAtStart = playbackSourceCoordinator.getQqBindingGeneration();
        const readQqStoreGen = (store: any): number => {
          const raw = store?.qqBindGeneration;
          if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
          if (raw && typeof raw === 'object' && typeof raw.value === 'number' && Number.isFinite(raw.value)) {
            return raw.value;
          }
          return 0;
        };
        const qqStoreGenAtStart = readQqStoreGen(acctStoreRef);
        const qqCookieTrimmedAtStart = String(qqCookieAtStart || '').trim();
        exactQqMid = extractVerifiedQqMidFromTrack(originalMusic);
        const crossPlatformIdentityForQq =
          !singleOverride && !exactQqMid && !songCustomConfig && !useCustomApi && unblockEnabled
            ? buildTrackPreferenceIdentity(originalMusic)
            : null;
        const learnedQqMid =
          !exactQqMid && crossPlatformIdentityForQq
            ? qqBoundMidSessionCache.get(crossPlatformIdentityForQq, qqGenAtStart)
            : null;
        const qqMidToUse = exactQqMid || learnedQqMid || undefined;

        if (!singleOverride && qqBoundAtStart && qqCookieTrimmedAtStart && (originalMusic.name || exactQqMid)) {
          fallbackProviders.push({
            key: 'qq-bound',
            resolve: async ({ signal, timeoutMs }) => {
              const stillSameQq = () =>
                !signal.aborted &&
                Boolean(acctStoreRef?.isQqBound) &&
                (typeof acctStoreRef?.getQqCookie !== 'function' ||
                  String(acctStoreRef.getQqCookie() || '').trim() === qqCookieTrimmedAtStart) &&
                readQqStoreGen(acctStoreRef) === qqStoreGenAtStart &&
                playbackSourceCoordinator.getQqBindingGeneration() === qqGenAtStart;
              if (!stillSameQq()) return null;
              const { resolveQqBoundUnblockUrl } = await import('@/api/platformBind');
              if (!stillSameQq()) return null;
              const artistStr = formatTrackArtistsForSearch(originalMusic);
              let qqRes: any;
              try {
                qqRes = await resolveQqBoundUnblockUrl(
                  {
                    name: String(originalMusic.name || ''),
                    artist: artistStr,
                    dt: expectedDurationMs,
                    ...(qqMidToUse ? { mid: qqMidToUse } : {}),
                    cookie: qqCookieTrimmedAtStart
                  },
                  { signal, timeoutMs }
                );
              } catch (err: any) {
                if (!stillSameQq()) return null;
                if (
                  err?.response?.status === 401 ||
                  err?.response?.data?.authExpired ||
                  err?.response?.data?.code === 401
                ) {
                  qqLoginExpired = true;
                  return null;
                }
                throw err;
              }
              if (!stillSameQq()) return null;
              if (qqRes?.data?.authExpired || qqRes?.data?.code === 401) {
                qqLoginExpired = true;
                return null;
              }
              const qData = qqRes?.data?.data;
              if (!qData?.url || isRestrictedAudioPreview(qData, expectedDurationMs)) return null;
              return {
                url: String(qData.url),
                source: 'qq-bound',
                strategy: 'qq-bound',
                platform: 'qq-bound',
                br: qData.br,
                ...(qData.time !== undefined ? { time: qData.time } : {}),
                ...(qData.freeTrialInfo !== undefined ? { freeTrialInfo: qData.freeTrialInfo } : {}),
                ...(isValidQqSongMid(qData.mid) ? { qqMid: String(qData.mid).trim() } : {})
              };
            }
          });
        }

        const decodedExt = decodeExternalTrackId(originalMusic.id);
        const rawUnblockSources = configuredSources.filter(
          (s) => !['custom', 'lxMusic', 'official'].includes(s)
        );
        const effectiveUnblockSources = (
          singleOverride
            ? rawUnblockSources
            : rawUnblockSources.length > 0
              ? rawUnblockSources
              : ['pyncmd', 'gdmusic', 'migu', 'kugou', 'kuwo']
        )
          .map((s) => (s === 'qq' || s === 'joox' ? 'gdmusic' : s))
          .filter((s, idx, arr) => arr.indexOf(s) === idx)
          .filter((s) => (s === 'pyncmd' ? isNumericNetease : true));

        if (
          !singleOverride &&
          decodedExt?.provider === 'joox' &&
          effectiveUnblockSources.includes('gdmusic') &&
          effectiveUnblockSources[0] !== 'gdmusic'
        ) {
          effectiveUnblockSources.splice(effectiveUnblockSources.indexOf('gdmusic'), 1);
          effectiveUnblockSources.unshift('gdmusic');
        }

        const isAndroidDeviceForBuild = isAndroid() && !isIOSNativeEnv();
        for (const srcKey of effectiveUnblockSources) {
          const gdAutoYield = singleOverride
            ? false
            : shouldEnableAndroidAutoGdYield({
                isAndroid: isAndroid(),
                sourceKey: srcKey,
                effectiveSources: effectiveUnblockSources,
                hasSongCustomConfig: Boolean(songCustomConfig),
                isExternalTrack: isExtTrack,
                useCustomApi,
                unblockEnabled
              });
          const autoPrefetchReuseEligible = singleOverride
            ? false
            : shouldEnableAndroidAutoPrefetchReuse({
                isAndroid: isAndroid(),
                sourceKey: srcKey,
                hasSongCustomConfig: Boolean(songCustomConfig),
                isExternalTrack: isExtTrack,
                useCustomApi,
                unblockEnabled,
                isNumericNetease
              });
          const kugouAutoStdFallbackEligible = singleOverride
            ? false
            : shouldEnableAndroidKugouAutoStdFallback({
                isAndroid: isAndroidDeviceForBuild,
                sourceKey: srcKey,
                effectiveSources: effectiveUnblockSources,
                hasSongCustomConfig: Boolean(songCustomConfig),
                isExternalTrack: isExtTrack,
                useCustomApi,
                unblockEnabled,
                isNumericNetease,
                isOffline: isOfflineNow(),
                isLocal: originalMusic.source === 'local' || /^(local_|dl_)/.test(idStr),
                isPodcast: Boolean(originalMusic.isPodcast),
                isDownloaded: Boolean(originalMusic.isDownloadedTrack)
              });
          fallbackProviders.push({
            key: srcKey,
            resolve: options =>
              resolveSingleUnblockSource(originalMusic.id, originalMusic, srcKey, {
                ...options,
                ...(singleOverride ? { skipProbe: true, forceRefresh: true } : {}),
                ...(gdAutoYield ? { gdAutoYield: true } : {}),
                ...(autoPrefetchReuseEligible &&
                options.allowAutoPrefetchReuse &&
                !options.forceRefresh
                  ? { autoPrefetchReuse: true }
                  : {}),
                ...(kugouAutoStdFallbackEligible &&
                options.allowKugouAutoStdFallback &&
                !options.forceRefresh
                  ? { kugouAutoStdFallback: true }
                  : {})
              })
          });
        }
      }

      const ctxForKey =
        ctxForUnblock ??
        syncPlaybackContextGenerations(
          Boolean(lastObservedQqState?.bound),
          lastObservedQqState?.cookie || ''
        );
      const normalizedSource =
        String(originalMusic.source || (isExtTrack ? 'external' : 'netease'))
          .trim()
          .toLowerCase()
          .replace(/\|/g, '_') || 'netease';
      const cacheKey = `${idStr}|${normalizedSource}|${currentQuality}|${configuredSources.join(',')}|${unblockEnabled ? 'multi' : 'direct'}|${ctxForKey.authTag}|${ctxForKey.qqTag}`;
      const preserveSourceOrder = Boolean(songCustomConfig || isExtTrack || singleOverride);
      const trackPrefIdentity =
        !preserveSourceOrder && !useCustomApi && unblockEnabled
          ? buildTrackPreferenceIdentity(originalMusic)
          : null;
      const preferredFallbackKey = trackPrefIdentity
        ? trackSourcePreferenceStore.getPreferredProvider(trackPrefIdentity)
        : null;
      return {
        expectedDurationMs,
        useCustomApi,
        unblockEnabled,
        officialProvider,
        fallbackProviders,
        cacheKey,
        preserveSourceOrder,
        hasSongCustomConfig: Boolean(songCustomConfig || singleOverride),
        isExtTrack,
        isNumericNetease,
        trackPrefIdentity,
        preferredFallbackKey,
        exactQqMid,
        qqGenAtStart,
        getOfficialFailureEvidence: () => officialFailureEvidence,
        hasExpiredQqLogin: () => qqLoginExpired &&
          playbackSourceCoordinator.getQqBindingGeneration() === qqGenAtStart
      };
    };

    let stopStreamWatch: (() => void) | undefined;
    let preparation: AbortController | undefined;
    let preparedId: SongResult['id'] | undefined;
    let cachedSettingsStore: ReturnType<typeof import('./settings').useSettingsStore> | null = null;
    let lastScheduledRequestId: string | null = null;
    const isNativePreloadActive = () =>
      Boolean(typeof window !== 'undefined' && window.AlgerAndroid?.audioTryPreparedNext);
    const readNavigatorConnection = () => {
      try {
        if (typeof navigator === 'undefined') return undefined;
        return (navigator as Navigator & {
          connection?: {
            saveData?: boolean;
            effectiveType?: string;
            rtt?: number;
            downlink?: number;
            addEventListener?: (type: string, listener: () => void) => void;
            removeEventListener?: (type: string, listener: () => void) => void;
          };
        }).connection;
      } catch {
        return undefined;
      }
    };
    const cancelPreparation = (keepId?: SongResult['id']) => {
      preparation?.abort();
      preparation = undefined;
      if (preparedId != null && preparedId !== keepId) preloadService.cancel(preparedId);
      preparedId = undefined;
    };

    const canPrepare = (powerSavingOverride?: boolean) =>
      userPlayIntent.value &&
      !isBuffering.value &&
      !isOfflineNow() &&
      !isNativePreloadActive() &&
      playbackSourceCoordinator.canPrepareNext(readNavigatorConnection(), {
        powerSavingMode: powerSavingOverride ?? Boolean(cachedSettingsStore?.setData?.powerSavingMode)
      });

    const prepareNextSong = async (
      song: SongResult,
      stillNext: () => boolean,
      options?: { urlOnly?: boolean }
    ): Promise<boolean> => {
      const urlOnly = Boolean(options?.urlOnly);
      if (!stillNext() || !canPrepare() || !song.id || song.isPodcast || song.source === 'bilibili' ||
          isSelfHostedSong(song) || (song as any).bvid || /^BV/.test(String(song.id))) return false;
      const controller = preparation;
      if (!controller || controller.signal.aborted) return false;
      const { signal } = controller;
      const startEpoch = playbackSourceCoordinator.getCacheEpoch();
      const settings = (await import('./settings')).useSettingsStore();
      cachedSettingsStore = settings;
      const valid = () =>
        !signal.aborted &&
        stillNext() &&
        canPrepare(Boolean(settings.setData?.powerSavingMode)) &&
        playbackSourceCoordinator.getCacheEpoch() === startEpoch;
      if (!valid()) return false;
      const onAndroid = isAndroid() && !isIOSNativeEnv();
      if (
        onAndroid && shouldSkipAndroidRemotePrepare(song, {
          isRealAndroid: onAndroid,
          downloadedIds: useOfflineAvailabilityStore().downloadedIds,
          hasManualSourceConfig: () => SongSourceConfigManager.isManualConfig(song.id)
        })
      ) {
        return false;
      }
      let url = song.playMusicUrl;
      if (urlOnly) {
        // Second-track prefetch only resolves & caches an official URL for uncached NetEase numeric tracks.
        const songSource = String(song.source || 'netease').toLowerCase();
        if (url || isExternalSong(song) || isExternalTrackId(song.id) ||
            songSource !== 'netease' ||
            /^(local_|dl_|ext_)/.test(String(song.id)) ||
            !/^\d+$/.test(String(song.id))) return false;
        const quality = settings.setData.musicQuality || 'higher';
        if (!valid() || (isAndroid() && (isAndroidAudioCached(song.id, quality) ||
            window.AlgerAndroid?.hasPartialAudioCache?.(String(song.id), quality)))) return false;
        const providers = await buildSources(song, settings, quality);
        const candidate = await playbackSourceCoordinator.prepareNext({
          ...providers, officialOnly: true, signal, valid, probe: probeAudioUrlViaBackend
        });
        return Boolean(candidate?.url && valid());
      }
      if (!url || (song.expiredAt && song.expiredAt <= Date.now() && !url.startsWith('local://'))) {
        if (song.source === 'local' || isSelfHostedSong(song) || /^(local_|dl_)/.test(String(song.id))) return false;
        const quality = settings.setData.musicQuality || 'higher';
        if (!valid() || (isAndroid() && (isAndroidAudioCached(song.id, quality) ||
            window.AlgerAndroid?.hasPartialAudioCache?.(String(song.id), quality)))) return false;
        if (isElectron && window.electron?.ipcRenderer) {
          await preferDownloadedTrack(song, window.electron.ipcRenderer);
        }
        if (song.playMusicUrl?.startsWith('local://')) url = song.playMusicUrl;
        else {
          const providers = await buildSources(song, settings, quality);
          const candidate = await playbackSourceCoordinator.prepareNext({
            ...providers, signal, valid, probe: probeAudioUrlViaBackend
          });
          url = candidate?.url;
        }
      }
      if (!url || !valid()) return false;
      if (!isAndroid()) {
        preparedId = song.id;
        void preloadService.load({ ...song, playMusicUrl: url }).catch(() => {});
      }
      // Never delay audio while waiting for artwork or lyrics.
      const { usePlaylistStore } = await import('./playlist');
      const list = usePlaylistStore().playList;
      const entry = list.find(item => item.id === song.id && item.source === song.source);
      if (!entry || !valid() || entry.lyric?.lrcTimeArray?.length) return true;
      const lyric = await useLyrics().loadLrc(song.id, song);
      if (valid() && lyric && list.includes(entry)) entry.lyric = lyric;
      return true;
    };

    const scheduleNext = (requestId: string, resumedFromStall: boolean) => {
      if (!userPlayIntent.value || isNativePreloadActive()) return;
      lastScheduledRequestId = requestId;
      if (isElectron && /^https?:/i.test(playMusicUrl.value) && !playMusic.value.isPodcast) {
        const sound = audioService.getCurrentSound();
        const media = (sound as any)?._sounds?.[0]?._node as HTMLMediaElement | undefined;
        if (media && typeof media.addEventListener === 'function') {
          const start = media.currentTime;
          stopStreamWatch = watchRemotePlayback(media, () => !isOfflineNow(), position => {
            if (sound !== audioService.getCurrentSound() || !userPlayIntent.value ||
                !playbackRequestManager.isRequestValid(requestId)) return;
            if (resumedFromStall && position < start + 5) {
              void handlePause();
              lastFailureCode.value = 'timeout';
              playbackStatusBanner.value = { status: 'timeout', message: PLAYBACK_BUDGET_TIMEOUT_MESSAGE,
                actionLabel: IMPORT_LOCAL_FILE_LABEL };
              return;
            }
            void handlePlayMusicWithOutcome({ ...playMusic.value, playMusicUrl: undefined, expiredAt: 1 },
              true, position);
          });
        }
      }
      const controller = new AbortController();
      preparation = controller;
      let retries = 0;
      const runPreparation = async () => {
        try {
          if (controller.signal.aborted || !userPlayIntent.value ||
              !playbackRequestManager.isRequestValid(requestId)) return;
          if (isBuffering.value && retries++ < 2) {
            timer = setTimeout(runPreparation, 1500);
            return;
          }
          if (controller.signal.aborted || !canPrepare()) return;
          const [{ usePlaylistStore }, { useSettingsStore }] = await Promise.all([
            import('./playlist'),
            import('./settings')
          ]);
          cachedSettingsStore = useSettingsStore();
          if (controller.signal.aborted ||
              !playbackRequestManager.isRequestValid(requestId) ||
              !canPrepare(Boolean(cachedSettingsStore.setData?.powerSavingMode))) return;
          const store = usePlaylistStore();
          const idx = store.playList.findIndex(item =>
            item.id === playMusic.value.id && item.source === playMusic.value.source);
          if (idx >= 0) await store.preloadNextSongs(idx);
        } catch { /* Preloading must never interrupt playback. */ }
      };
      let timer = setTimeout(runPreparation, 500);
      controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    };

    const refreshPreloadEnvironment = (): boolean => {
      if (!canPrepare()) {
        cancelPreparation();
        return false;
      }
      if (
        userPlayIntent.value &&
        isPlay.value &&
        !isBuffering.value &&
        !preparation &&
        preparedId == null &&
        !isNativePreloadActive() &&
        playMusic.value?.id &&
        lastScheduledRequestId &&
        playbackRequestManager.isRequestValid(lastScheduledRequestId)
      ) {
        scheduleNext(lastScheduledRequestId, false);
        return true;
      }
      return false;
    };

    try {
      preloadEnvCleanup?.();
      const conn = readNavigatorConnection();
      const onEnvChange = () => { refreshPreloadEnvironment(); };
      const cleanups: Array<() => void> = [];
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('online', onEnvChange);
        window.addEventListener('offline', onEnvChange);
        cleanups.push(() => {
          window.removeEventListener('online', onEnvChange);
          window.removeEventListener('offline', onEnvChange);
        });
      }
      if (conn && typeof conn.addEventListener === 'function') {
        conn.addEventListener('change', onEnvChange);
        cleanups.push(() => conn.removeEventListener?.('change', onEnvChange));
      }
      preloadEnvCleanup = cleanups.length
        ? () => { cleanups.forEach((fn) => { try { fn(); } catch {} }); }
        : null;
    } catch { /* Environment listeners are best-effort. */ }

    const handlePlayMusicWithOutcome = async (
      music: SongResult,
      shouldPlay: boolean = true,
      resumePosition?: number,
      options?: { suppressFailureToast?: boolean; manualSourceHandoff?: boolean; manualTrackSelection?: boolean }
    ): Promise<PlayMusicOutcome> => {
      playbackSessionEpoch += 1;
      disposeSourceLearner();
      stopStreamWatch?.();
      lastScheduledRequestId = null;
      cancelPreparation(music.id);
      // 如果是新歌曲，重置已尝试的音源和重试计数
      if (music.id !== playMusic.value.id) {
        SongSourceConfigManager.clearTriedSources(music.id);
        checkPlaybackRetryCount = 0;
      }

      // 创建新的播放请求并取消之前的所有请求
      const requestId = playbackRequestManager.createRequest(music);
      console.log(`[handlePlayMusic] 开始处理歌曲: ${music.name}, 请求ID: ${requestId}`);

      const currentSound = audioService.getCurrentSound();
      const currentTrack = audioService.getCurrentTrack();
      const sameTrackPosition = resumePosition ?? (
        currentSound &&
        currentTrack?.id === music.id &&
        currentTrack?.source === music.source &&
        playMusic.value.id === music.id &&
        playMusic.value.source === music.source
          ? Number(currentSound.seek())
          : 0);
      if (currentSound) {
        if (isAndroid()) {
          // 先解绑旧事件，不对共享的原生播放器调用全局 audioStop。
          currentSound.off();
        } else {
          console.log('主动停止并卸载当前音频实例');
          currentSound.stop();
          currentSound.unload();
        }
      }

      // 验证请求是否仍然有效
      if (!playbackRequestManager.isRequestValid(requestId)) {
        console.log(`[handlePlayMusic] 请求已失效: ${requestId}`);
        lastPlaybackOutcome.value = 'cancelled';
        return 'cancelled';
      }

      // 激活请求
      if (!playbackRequestManager.activateRequest(requestId)) {
        console.log(`[handlePlayMusic] 无法激活请求: ${requestId}`);
        lastPlaybackOutcome.value = 'cancelled';
        return 'cancelled';
      }

      // 手动点歌需要先让旧曲停声，自动续播、同曲重试和已预装的无缝切换仍由原生接管。
      if (currentSound && shouldPlay && options?.manualTrackSelection &&
          !options.manualSourceHandoff && resumePosition === undefined && isAndroid() && !isIOSNativeEnv()) {
        const previous = getActiveNativeHowl();
        if (previous && Object.is(previous, currentSound)) previous.pauseForSwitch(music.id);
      }

      const originalMusic = isSelfHostedSong(music)
        ? refreshSelfHostedTrackUrls({ ...music })
        : { ...music };
      const waitWhileOffline = async () => {
        const signal = playbackRequestManager.getAbortSignal(requestId);
        if (!signal || !userPlayIntent.value) return false;
        isBuffering.value = true;
        const online = await waitForPlaybackNetwork(
          update => watch(() => isOfflineNow(), offline => update(!offline), { immediate: true }),
          signal
        );
        return online && userPlayIntent.value && playbackRequestManager.isRequestValid(requestId) &&
          playMusic.value.id === originalMusic.id;
      };

      // 切歌请求一旦激活立即点亮加载状态，使迷你播控条播放按钮即时呈现旋转加载圈（不原地修改列表项）
      clearPlaybackStatusBanner();
      lastPlaybackError.value = '';
      lastFailureCode.value = '';
      const loadingMusic = { ...music, playLoading: true };
      if (isSelfHostedSong(originalMusic)) {
        loadingMusic.playMusicUrl = originalMusic.playMusicUrl;
        loadingMusic.picUrl = originalMusic.picUrl;
        if (originalMusic.al) loadingMusic.al = originalMusic.al;
      }
      playbackPhase.value = originalMusic.playMusicUrl ? 'starting' : 'resolving';
      playMusic.value = loadingMusic;
      play.value = shouldPlay;
      isPlay.value = shouldPlay;
      userPlayIntent.value = shouldPlay;
      if (shouldPlay) {
        isBuffering.value = true;
      }

      const { loadLrc } = useLyrics();
      const { getSongDetail } = useSongDetail();

      // 更新标题
      let title = music.name;
      if ((music.source === 'netease' || music.source === 'external') && music?.song?.artists) {
        title += ` - ${music.song.artists.reduce(
          (prev: string, curr: any) => `${prev}${curr.name}/`,
          ''
        )}`;
      }
      document.title = '小庞奶娃音乐 - ' + title;

      try {
        // 添加到历史记录
        const playHistoryStore = usePlayHistoryStore();
        if (music.isPodcast) {
          if (music.program) {
            playHistoryStore.addPodcast(music.program);
          }
        } else {
          if (resumePosition === undefined) playHistoryStore.addMusic(music);
        }

        // 触发免 Cookie 个人云同步节流上传（若用户已配置 WebDAV / GitHub Gist）
        import('./cloudSync')
          .then(({ useCloudSyncStore }) => {
            useCloudSyncStore().scheduleAutoSyncAfterPlay();
          })
          .catch(() => {});

        // 若已扫码/账号登录网易云，连续播放满 30 秒自动向网易云打卡同步云端最近播放
        if (scrobbleTimer !== null) {
          window.clearTimeout(scrobbleTimer);
          scrobbleTimer = null;
        }
        if (
          shouldPlay &&
          !music.isPodcast &&
          typeof music.id === 'number' &&
          music.source !== 'bilibili' &&
          !music.playMusicUrl?.startsWith('local://')
        ) {
          const targetId = music.id;
          const sourceId = music.al?.id || music.song?.album?.id || '';
          const durationSec = Math.max(
            30,
            Math.round(((music.dt || music.song?.duration || 180000) as number) / 1000)
          );
          scrobbleTimer = window.setTimeout(async () => {
            scrobbleTimer = null;
            try {
              if (playMusic.value?.id !== targetId || !play.value) return;
              const { useUserStore } = await import('./user');
              const userStore = useUserStore();
              if (!userStore.hasNeteaseAuth) return;
              const { scrobbleSong } = await import('@/api/user');
              await scrobbleSong({ id: targetId, sourceid: sourceId, time: durationSec });
            } catch {
              // 静默忽略打卡失败，不影响播放
            }
          }, 30000);
        }

        // 异步并发拉取歌词（绝不阻塞音频 URL 就绪后的立即起播），就绪后按 requestId 安全回填
        const existingLyric =
          originalMusic.lyric && originalMusic.lyric.lrcTimeArray.length > 0
            ? originalMusic.lyric
            : null;
        let resolvedLyric: any = existingLyric;
        const lyricPromise = existingLyric
          ? null
          : Promise.resolve()
              .then(() => loadLrc(originalMusic.id, originalMusic))
              .then((lrc) => {
                resolvedLyric = lrc;
                return lrc;
              })
              .catch((err) => {
                console.warn('[handlePlayMusic] 异步加载歌词失败:', err);
                return null;
              });

        const idStr = String(originalMusic.id || '').trim();
        const isRealAndroidEnv = isAndroid() && !isIOSNativeEnv();
        if (isElectron && window.electron?.ipcRenderer) {
          await preferDownloadedTrack(originalMusic, window.electron.ipcRenderer);
          if (!playbackRequestManager.isRequestValid(requestId)) {
            lastPlaybackOutcome.value = 'cancelled';
            return 'cancelled';
          }
        } else if (isRealAndroidEnv) {
          const availability = useOfflineAvailabilityStore();
          const downloadedIds = availability.downloadedIds;
          const isPlaybackAttemptStillActive = () =>
            playbackRequestManager.isRequestValid(requestId) &&
            (!shouldPlay || (play.value && userPlayIntent.value));
          const dlOutcome = await preferAndroidDownloadedTrack(originalMusic, {
            ipc: getNativeIpc(),
            downloadedIds,
            availabilityInitialized: availability.initialized,
            isOffline: isOfflineNow(),
            hasManualSourceConfig: () =>
              options?.manualSourceHandoff || SongSourceConfigManager.isManualConfig(originalMusic.id),
            isStillActive: isPlaybackAttemptStillActive,
            onStaleDownloaded: (staleId) => {
              // Don't invalidate a fresh download or a newer scan during the async query.
              if (availability.downloadedIds === downloadedIds && downloadedIds.has(staleId)) {
                const next = new Set(downloadedIds);
                next.delete(staleId);
                availability.downloadedIds = next;
              }
            }
          });
          if (dlOutcome === 'cancelled' || !isPlaybackAttemptStillActive()) {
            return 'cancelled';
          }
          if (dlOutcome === 'matched' && availability.downloadedIds === downloadedIds) {
            availability.markDownloaded(idStr);
          }
        } else if (
          isAndroid() &&
          isSelfHostedSong(originalMusic) &&
          !originalMusic.isDownloadedTrack &&
          !originalMusic.playMusicUrl?.startsWith('local://') &&
          useOfflineAvailabilityStore().downloadedIds.has(idStr)
        ) {
          try {
            const nativeIpc = getNativeIpc();
            const list = await nativeIpc?.invoke('get-downloaded-music');
            if (!playbackRequestManager.isRequestValid(requestId)) {
              lastPlaybackOutcome.value = 'cancelled';
              return 'cancelled';
            }
            const matched = Array.isArray(list)
              ? list.find((entry: any) => String(entry?.id || '').trim() === idStr && entry?.path)
              : null;
            if (matched?.path) {
              originalMusic.playMusicUrl = `local:///${encodeURIComponent(String(matched.path))}`;
              originalMusic.isDownloadedTrack = true;
            }
          } catch {
            // 查本地下载索引失败时回退自托管回环流
          }
        }
        const isLocalInput =
          Boolean(originalMusic.playMusicUrl?.startsWith('local://')) ||
          originalMusic.source === 'local' ||
          idStr.startsWith('local_') ||
          idStr.startsWith('dl_');
        const isSelfHostedInput = isSelfHostedSong(originalMusic);
        const isDirectPlaybackInput = isLocalInput || isSelfHostedInput;
        const isBiliInput =
          originalMusic.source === 'bilibili' ||
          Boolean((originalMusic as any)?.bvid) ||
          /^BV[0-9A-Za-z]+/.test(idStr);

        let qqBoundNow = false;
        let qqCookieNow = '';
        try {
          const { usePlatformAccountsStore } = await import('./platformAccounts');
          const acctStore = usePlatformAccountsStore();
          qqBoundNow = Boolean(acctStore.isQqBound);
          qqCookieNow = acctStore.getQqCookie?.() || '';
        } catch {
          // ignore if platformAccounts store unavailable
        }
        syncPlaybackContextGenerations(qqBoundNow, qqCookieNow);
        if (!playbackRequestManager.isRequestValid(requestId)) {
          lastPlaybackOutcome.value = 'cancelled';
          return 'cancelled';
        }
        const savedFromQqBound =
          originalMusic.playbackMeta?.platform === 'qq-bound' ||
          (originalMusic.playbackMeta as any)?.rawSource === 'qq-bound' ||
          (originalMusic.playbackMeta as any)?.strategy === 'qq-bound';
        const savedEpoch = (originalMusic as any)._playbackCacheEpoch;
        const staleSavedEpoch =
          savedEpoch !== undefined && savedEpoch !== playbackSourceCoordinator.getCacheEpoch();
        const expiredUrl = Boolean(
          !isDirectPlaybackInput && (
            (originalMusic.expiredAt && originalMusic.expiredAt <= Date.now()) ||
            (originalMusic.playMusicUrl && (savedFromQqBound || staleSavedEpoch))
          )
        );
        if (expiredUrl) {
          originalMusic.playMusicUrl = undefined;
        }

        const { useSettingsStore } = await import('./settings');
        if (!playbackRequestManager.isRequestValid(requestId)) {
          lastPlaybackOutcome.value = 'cancelled';
          return 'cancelled';
        }
        const settingsStore = useSettingsStore();
        const currentQuality = settingsStore.setData?.musicQuality || 'higher';
        let discardPartialAudioCache = false;
        if (
          !isOfflineNow() &&
          window.AlgerAndroid?.hasPartialAudioCache &&
          !isDirectPlaybackInput &&
          !originalMusic.manualSourceNoCache &&
          !originalMusic.temporaryDowngrade
        ) {
          if (window.AlgerAndroid.hasPartialAudioCache(String(originalMusic.id), currentQuality)) {
            discardPartialAudioCache = true;
            originalMusic.playMusicUrl = undefined;
          }
        }
        const hitAndroidDiskCacheEarly =
          isAndroid() &&
          !isDirectPlaybackInput &&
          !originalMusic.manualSourceNoCache &&
          !discardPartialAudioCache &&
          isAndroidAudioCached(originalMusic.id, currentQuality);
        const useAndroidCacheOnly =
          hitAndroidDiskCacheEarly &&
          isRealAndroidEnv &&
          shouldPlay &&
          !isBiliInput &&
          !originalMusic.isPodcast &&
          !originalMusic.program &&
          !originalMusic.temporaryDowngrade &&
          !options?.manualSourceHandoff &&
          !SongSourceConfigManager.isManualConfig(originalMusic.id) &&
          /^(?:[1-9]\d*|ext_.+)$/.test(idStr);

        // Keep the selected item pending during a signal loss. Local and self-hosted LAN music still start immediately.
        if (
          shouldPlay &&
          !isDirectPlaybackInput &&
          !hitAndroidDiskCacheEarly &&
          isOfflineNow() &&
          (isRealAndroidEnv || !useOfflineAvailabilityStore().isOfflinePlayable(originalMusic))
        ) {
          if (!await waitWhileOffline()) return 'cancelled';
          if (!isBiliInput && !originalMusic.isPodcast) originalMusic.playMusicUrl = undefined;
        }

        // 在线曲目走双路并行，按网络状况调整找源时限，另给已选中的音频留出加载时间。
        const useCoordinatorPipeline =
          shouldPlay &&
          !originalMusic.isPodcast &&
          !isDirectPlaybackInput &&
          !isBiliInput &&
          !originalMusic.playMusicUrl &&
          !hitAndroidDiskCacheEarly &&
          !isOfflineNow();

        const refreshCoverColors = () => {
          // 异步提取主题色，绝不阻塞音频首包起播
          if (!originalMusic.backgroundColor || !originalMusic.primaryColor) {
            void Promise.all([import('@/utils/linearColor'), import('@/utils')])
              .then(([colorMod, utilMod]) =>
                colorMod.getImageLinearBackground(utilMod.getImgUrl(originalMusic?.picUrl, '30y30'))
              )
              .then(({ backgroundColor, primaryColor }) => {
                if (
                  playbackRequestManager.isRequestValid(requestId) &&
                  String(playMusic.value?.id) === String(originalMusic.id)
                ) {
                  playMusic.value = {
                    ...playMusic.value,
                    backgroundColor,
                    primaryColor
                  };
                }
              })
              .catch(() => {});
          }
        };

        if (useCoordinatorPipeline) {
          refreshCoverColors();
          const {
            expectedDurationMs,
            useCustomApi,
            unblockEnabled,
            officialProvider,
            fallbackProviders,
            cacheKey,
            preserveSourceOrder,
            hasSongCustomConfig,
            isExtTrack,
            isNumericNetease,
            trackPrefIdentity,
            preferredFallbackKey,
            exactQqMid,
            qqGenAtStart,
            getOfficialFailureEvidence,
            hasExpiredQqLogin
          } = await buildSources(originalMusic, settingsStore, currentQuality, {
            storedAudio: discardPartialAudioCache ? 'partial' : expiredUrl ? 'expired' : undefined,
            // Invoked only when the coordinator resolves this foreground selection.
            canCheckStandard: isRealAndroidEnv && !options?.manualSourceHandoff &&
              !originalMusic.program && !originalMusic.isDownloadedTrack &&
              !originalMusic.manualSourceNoCache &&
              getNativeCapabilities().supportsTemporaryQualityDowngrade
              ? () => !preserveSourceOrder && isAndroidRequestStillCurrent('standard')
              : undefined
          });
          if (!playbackRequestManager.isRequestValid(requestId)) return 'cancelled';
          let autoplayBlockedDuringCoord = false;
          const resolveElectronDiskUrl = async (rawUrl = '') => {
            if (!isElectron || (rawUrl && !/^https?:\/\//i.test(rawUrl))) return '';
            try {
              const songTarget = originalMusic;
              const artistText = Array.isArray(songTarget.ar)
                ? songTarget.ar.map((a) => a.name).join(' / ')
                : '';
              const diskRes = await window.electron.ipcRenderer.invoke('resolve-cached-music-url', {
                songId: songTarget.id,
                expectedDurationMs,
                playbackKey: cacheKey,
                lookupOnly: !rawUrl,
                source: songTarget.source,
                url: rawUrl,
                title: songTarget.name,
                artist: artistText
              });
              if (diskRes?.cached && diskRes.url?.startsWith('local://')) return String(diskRes.url);
            } catch {
              // fallback to online url
            }
            return '';
          };

          const diskUrl = isElectron && !useCustomApi ? await resolveElectronDiskUrl() : '';
          if (!playbackRequestManager.isRequestValid(requestId)) return 'cancelled';
          const officialTimeoutRetryDowngradeQuality = shouldEnableAndroidWeakNetOfficialRetryDowngrade({
            isAndroid: isAndroid(),
            bridgeSupportsTemporaryDowngrade: Boolean(getNativeCapabilities().supportsTemporaryQualityDowngrade),
            hasOfficialProvider: Boolean(officialProvider),
            isNumericNetease,
            preserveSourceOrder,
            hasSongCustomConfig,
            isExternalTrack: isExtTrack,
            useCustomApi,
            isLocal: isLocalInput,
            isPodcast: Boolean(originalMusic.isPodcast),
            isDownloaded: Boolean(originalMusic.isDownloadedTrack),
            isPrewarm: false,
            isOffline: isOfflineNow(),
            hasCompleteHighQualityCache: hitAndroidDiskCacheEarly,
            hasPartialHighQualityCache: discardPartialAudioCache,
            isWeakOrDataSaver: isWeakOrDataSaverNetwork(
              readNavigatorConnection(),
              playbackSourceCoordinator.isInSlowWindow()
            ),
            requestedQuality: currentQuality
          });
          const effectiveForceRefresh = Boolean(
            discardPartialAudioCache ||
            (expiredUrl &&
              !playbackSourceCoordinator.hasNewerPreparation(cacheKey, Number(originalMusic.expiredAt)))
          );
          const authGenAtStart = playbackSourceCoordinator.getAuthContextGeneration();
          const cacheEpochAtStart = playbackSourceCoordinator.getCacheEpoch();
          const qualityAtStart = currentQuality;
          const readLocalTokenSafely = (): string | null => {
            try {
              if (typeof localStorage === 'undefined') return null;
              return (localStorage.getItem('token') ?? '').trim();
            } catch {
              return null;
            }
          };
          const tokenAtStart = readLocalTokenSafely();
          const sourcesSnapshotAtStart = Array.isArray(settingsStore.setData?.enabledMusicSources)
            ? settingsStore.setData.enabledMusicSources.join(',')
            : null;
          const customApiPluginAtStart = Boolean(settingsStore.setData?.customApiPlugin);
          const isAndroidDevice = isAndroid() && !isIOSNativeEnv();
          const allowExhaustedPyncmdHandoff = shouldEnableAndroidExhaustedPyncmdHandoff({
            isAndroid: isAndroidDevice,
            preserveSourceOrder,
            hasSongCustomConfig,
            isExternalTrack: isExtTrack,
            useCustomApi,
            unblockEnabled,
            isOffline: isOfflineNow(),
            forceRefresh: effectiveForceRefresh,
            isNumericNetease,
            fallbackProviderKeys: fallbackProviders.map((p) => p.key)
          });
          const isExhaustedPrefetchContextStillValid = (): boolean => {
            if (!allowExhaustedPyncmdHandoff || isIOSNativeEnv()) return false;
            return isAndroidRequestStillCurrent('prefetch');
          };
          const isAndroidRequestStillCurrent = (purpose: 'prefetch' | 'standard'): boolean => {
            try {
              if (
                !isTrustedAndroidLocalMusicServerActive() ||
                !playbackRequestManager.isRequestValid(requestId) ||
                userPlayIntent.value !== true ||
                String(playMusic.value?.id ?? '') !== String(originalMusic.id ?? '') ||
                isOfflineNow() ||
                playbackSourceCoordinator.getAuthContextGeneration() !== authGenAtStart ||
                playbackSourceCoordinator.getQqBindingGeneration() !== qqGenAtStart ||
                playbackSourceCoordinator.getCacheEpoch() !== cacheEpochAtStart
              ) {
                return false;
              }
              const liveToken = readLocalTokenSafely();
              if (tokenAtStart === null || liveToken !== tokenAtStart) return false;
              const liveSetData = settingsStore.setData;
              if (!liveSetData) return false;
              const liveQuality = liveSetData.musicQuality || 'higher';
              const liveSources = liveSetData.enabledMusicSources;
              const liveSourcesSnapshot = Array.isArray(liveSources)
                ? liveSources.join(',')
                : null;
              const liveCustomApiPlugin = Boolean(liveSetData.customApiPlugin);
              const pyncmdStillEnabled =
                liveSetData.enableMusicUnblock !== false &&
                (!Array.isArray(liveSources) ||
                  liveSources.length === 0 ||
                  liveSources.includes('pyncmd'));
              if (
                liveQuality !== qualityAtStart ||
                liveSourcesSnapshot !== sourcesSnapshotAtStart ||
                liveCustomApiPlugin ||
                liveCustomApiPlugin !== customApiPluginAtStart ||
                (purpose === 'prefetch' && !pyncmdStillEnabled) ||
                SongSourceConfigManager.getConfig(originalMusic.id) != null
              ) {
                return false;
              }
              return true;
            } catch {
              return false;
            }
          };
          const allowDesktopStandby = isElectron && !preserveSourceOrder && !hasSongCustomConfig &&
            !useCustomApi && !isDirectPlaybackInput && !isBiliInput && !originalMusic.isPodcast;
          let failedStart: ReturnType<typeof getActiveNativeHowl> = null;
          const coordResult = await playbackSourceCoordinator.playWithVerificationAndFallback({
            cacheKey,
            localCandidate: diskUrl ? { url: diskUrl, source: 'cache', verified: true } : undefined,
            expectedDurationMs,
            initialPositionSec: sameTrackPosition,
            forceRefresh: effectiveForceRefresh,
            onPhase: phase => {
              if (playbackRequestManager.isRequestValid(requestId)) playbackPhase.value = phase;
            },
            preserveSourceOrder,
            preferredFallbackKey,
            allowHardRejectExtension: !preserveSourceOrder && !isOfflineNow(),
            allowEarlyOfficialRetry: shouldEnableAndroidEarlyOfficialRetry({
              isAndroid: isAndroid(),
              hasOfficialProvider: Boolean(officialProvider),
              preserveSourceOrder,
              hasSongCustomConfig,
              isExternalTrack: isExtTrack,
              useCustomApi,
              isNumericNetease,
              isOffline: isOfflineNow()
            }),
            allowPostNeutralGdWindow: shouldEnableAndroidPostNeutralGdWindow({
              isAndroid: isAndroid(),
              preserveSourceOrder,
              hasSongCustomConfig,
              isExternalTrack: isExtTrack,
              useCustomApi,
              unblockEnabled,
              isOffline: isOfflineNow(),
              forceRefresh: effectiveForceRefresh
            }),
            allowSoleRotatingTailExtension: shouldEnableAndroidSoleRotatingTailExtension({
              isAndroid: isAndroid(),
              preserveSourceOrder,
              hasSongCustomConfig,
              isExternalTrack: isExtTrack,
              useCustomApi,
              unblockEnabled,
              isOffline: isOfflineNow(),
              forceRefresh: effectiveForceRefresh
            }),
            allowEarlyOfficialPendingTakeover: shouldEnableAndroidEarlyOfficialPendingTakeover({
              isAndroid: isAndroidDevice,
              hasOfficialProvider: Boolean(officialProvider),
              isNumericNetease,
              initialPositionSec: sameTrackPosition,
              preserveSourceOrder,
              hasSongCustomConfig,
              isExternalTrack: isExtTrack,
              useCustomApi,
              unblockEnabled,
              isOffline: isOfflineNow(),
              forceRefresh: effectiveForceRefresh
            }),
            isExhaustedPrefetchStillValid: allowExhaustedPyncmdHandoff
              ? isExhaustedPrefetchContextStillValid
              : undefined,
            consumeExhaustedPrefetchFallback: allowExhaustedPyncmdHandoff
              ? async ({ signal, timeoutMs }) => {
                  if (!isExhaustedPrefetchContextStillValid() || signal.aborted) {
                    return null;
                  }
                  const hit = await consumeAndroidExhaustedPyncmdPrefetch(
                    originalMusic.id,
                    originalMusic,
                    { signal, timeoutMs }
                  );
                  if (!hit || signal.aborted || !isExhaustedPrefetchContextStillValid()) {
                    return null;
                  }
                  return hit;
                }
              : undefined,
            officialTimeoutRetryDowngradeQuality,
            onProviderFailure:
              trackPrefIdentity && !preserveSourceOrder && !useCustomApi
                ? (failedKey) => {
                    trackSourcePreferenceStore.recordPlaybackFailure(trackPrefIdentity, failedKey);
                  }
                : undefined,
            startupWindowMs: isAndroid() ? NATIVE_STARTUP_WINDOW_MS : 6500,
            canReplacePendingStart: window.AlgerAndroid?.audioGetState ? url => {
              const sound = getActiveNativeHowl();
              if (!sound || sound.state() !== 'loading' || !userPlayIntent.value || isOfflineNow() ||
                  autoplayBlockedDuringCoord ||
                  !playbackRequestManager.isRequestValid(requestId) || playMusicUrl.value !== url ||
                  String(playMusic.value?.id) !== String(originalMusic.id)) return false;
              try {
                const state = JSON.parse(window.AlgerAndroid!.audioGetState());
                return isAndroidPendingStartReplaceable(sound, state);
              } catch {
                return false;
              }
            } : allowDesktopStandby ? url => {
              const current = playMusic.value;
              return Boolean(current && userPlayIntent.value && play.value && !autoplayBlockedDuringCoord &&
                !isOfflineNow() && playbackRequestManager.isRequestValid(requestId) &&
                current.id === originalMusic.id && playMusicUrl.value === url &&
                preloadService.isPendingRemoteStart(current.id, url) && !audioService.isActuallyPlaying());
            } : undefined,
            canRetryTransientResolve: isRealAndroidEnv && !preserveSourceOrder && !hasSongCustomConfig &&
              !options?.manualSourceHandoff && !useCustomApi && !isDirectPlaybackInput && !isBiliInput &&
              !originalMusic.isPodcast && !originalMusic.program && !originalMusic.isDownloadedTrack &&
              !originalMusic.manualSourceNoCache
              ? () => isAndroidRequestStillCurrent('standard') && !autoplayBlockedDuringCoord
              : undefined,
            canRetryTimeout: () =>
              userPlayIntent.value && !isOfflineNow() && playbackRequestManager.isRequestValid(requestId) &&
              String(playMusic.value?.id) === String(originalMusic.id) && !autoplayBlockedDuringCoord,
            externalSignal: playbackRequestManager.getAbortSignal(requestId),
            officialProvider,
            fallbackProviders,
            probeUrl: (candidateUrl, probeOpts) =>
              probeAudioUrlViaBackend(candidateUrl, {
                expectedDurationMs: probeOpts?.expectedDurationMs ?? expectedDurationMs,
                bitrateBps: probeOpts?.bitrateBps,
                signal: probeOpts?.signal,
                timeoutMs: probeOpts?.timeoutMs,
                verifyPlayingOnTimeout: isElectron || isAndroid() ? () => confirmLiveAudio(expectedDurationMs, () => {
                  const sound = audioService.getCurrentSound();
                  if (!sound || probeOpts?.signal?.aborted || !userPlayIntent.value ||
                      !playbackRequestManager.isRequestValid(requestId) ||
                      audioService.getCurrentTrack()?.id !== originalMusic.id ||
                      playMusicUrl.value !== candidateUrl || !audioService.isActuallyPlaying()) return null;
                  return { sound, position: Number(sound.seek()), duration: sound.duration() };
                }, isAndroid() ? 650 : 320) : undefined
              }),
            getPlayerPositionSec: () => {
              const s = audioService.getCurrentSound();
              const curTrack = audioService.getCurrentTrack();
              if (s && String(curTrack?.id) === String(originalMusic.id)) {
                const pos = Number(s.seek());
                if (Number.isFinite(pos) && pos > 0) return pos;
              }
              return sameTrackPosition;
            },
            stopPlayer: () => {
              disposeSourceLearner();
              try {
                audioService.stop();
              } catch {
                // ignore
              }
            },
            startPlayer: async (cand: ResolvedCandidateAudio, seekSec: number, signal: AbortSignal, reusedRemoteUrl) => {
              if (!playbackRequestManager.isRequestValid(requestId) || signal.aborted) {
                throw new Error('Request cancelled');
              }
              if (cand.strategy === 'official-standard' && !isAndroidRequestStillCurrent('standard')) {
                throw new Error('Request cancelled');
              }
              const finalPlayUrl = cand.url;
              const isTempDowngrade = Boolean(cand.temporaryDowngrade);
              const effectiveQuality = cand.effectiveQuality || cand.quality || cand.level || currentQuality;
              const meta = diskUrl && finalPlayUrl === diskUrl
                ? inferPlaybackMetaFromUrl(diskUrl, { fromDiskCache: true })
                : cand.fromOfficial
                ? buildPlaybackMeta({
                    url: finalPlayUrl,
                    br: cand.br,
                    type: cand.type,
                    encodeType: cand.encodeType,
                    level: isTempDowngrade ? (cand.level || effectiveQuality) : (cand.level || currentQuality),
                    rawSource: 'official',
                    ...(isTempDowngrade
                      ? {
                          temporaryDowngrade: true,
                          ...(cand.strategy === 'official-standard' ? { standardReplacement: true } : {}),
                          requestedQuality: cand.requestedQuality || currentQuality,
                          effectiveQuality
                        }
                      : {})
                  })
                : buildPlaybackMeta({
                    url: finalPlayUrl,
                    br: cand.br,
                    type: cand.type,
                    encodeType: cand.encodeType,
                    level: cand.level,
                    quality: cand.quality || currentQuality,
                    strategy: cand.strategy,
                    rawSource: cand.source || cand.platform || cand.strategy || 'unblock',
                    platform: cand.platform,
                    fallbackFrom: cand.fallbackFrom
                  });

              const nowMs = Date.now();
              const isQqBoundWinner =
                cand.source === 'qq-bound' ||
                cand.strategy === 'qq-bound' ||
                cand.platform === 'qq-bound';
              const nextTrackState: SongResult = {
                ...originalMusic,
                ...(playMusic.value && String(playMusic.value.id) === String(originalMusic.id)
                  ? {
                      backgroundColor: playMusic.value.backgroundColor,
                      primaryColor: playMusic.value.primaryColor,
                      lyric: resolvedLyric || playMusic.value.lyric
                    }
                  : {}),
                lyric: resolvedLyric || originalMusic.lyric,
                playMusicUrl: finalPlayUrl,
                createdAt: nowMs,
                expiredAt: isQqBoundWinner || isTempDowngrade ? 1 : nowMs + VERIFIED_PLAYBACK_URL_TTL_MS,
                discardPartialAudioCache: isTempDowngrade ? false : discardPartialAudioCache,
                manualSourceNoCache: Boolean(
                  hasSongCustomConfig &&
                    isAndroid() &&
                    getNativeCapabilities().supportsManualSourceNoCache
                ),
                ...(isTempDowngrade
                  ? {
                      temporaryDowngrade: true,
                      requestedQuality: cand.requestedQuality || currentQuality,
                      effectiveQuality
                    }
                  : {
                      temporaryDowngrade: false,
                      requestedQuality: undefined,
                      effectiveQuality: undefined
                    }),
                playbackMeta: meta,
                playLoading: true
              };
              (nextTrackState as any)._playbackCacheEpoch = playbackSourceCoordinator.getCacheEpoch();

              playMusic.value = nextTrackState;
              playMusicUrl.value = finalPlayUrl;
              let soundInstance: Howl | null;
              try {
                soundInstance = await playAudio(requestId, seekSec, true, signal, reusedRemoteUrl);
              } catch (err: any) {
                if (err?.pausedDuringStartup) {
                  userPlayIntent.value = false;
                  setIsPlay(false);
                  playbackRequestManager.cancelAllRequests();
                  return 'paused' as const;
                }
                throw err;
              }
              if (signal.aborted) throw new Error('Request cancelled');
              if (lastPlaybackOutcome.value === 'autoplay-blocked') {
                autoplayBlockedDuringCoord = true;
                return 'autoplay-blocked' as const;
              }
              if (!userPlayIntent.value || !play.value) {
                return 'paused' as const;
              }
              if (!soundInstance) {
                const active = isAndroid() ? getActiveNativeHowl() : null;
                if (active?.awaitingReplacement && playbackRequestManager.isRequestValid(requestId)) {
                  failedStart = active;
                }
                throw new Error('Audio playback failed to start');
              }
              return;
            }
          }).finally(() => failedStart?.finishFailedStartup());

          if (resolvedLyric && String(playMusic.value?.id) === String(originalMusic.id)) {
            playMusic.value = { ...playMusic.value, lyric: resolvedLyric };
          } else if (lyricPromise) {
            void lyricPromise.then((loadedLyric) => {
              if (
                loadedLyric &&
                playbackRequestManager.isRequestValid(requestId) &&
                String(playMusic.value?.id) === String(originalMusic.id)
              ) {
                playMusic.value = { ...playMusic.value, lyric: loadedLyric };
              }
            });
          }

          if (
            coordResult.outcome === 'cancelled' ||
            !playbackRequestManager.isRequestValid(requestId)
          ) {
            lastPlaybackOutcome.value = 'cancelled';
            return 'cancelled';
          }

          if (autoplayBlockedDuringCoord) {
            isBuffering.value = false;
            if (playMusic.value) playMusic.value.playLoading = false;
            playbackRequestManager.failRequest(requestId);
            lastPlaybackOutcome.value = 'autoplay-blocked';
            return 'autoplay-blocked';
          }

          if (coordResult.outcome === 'playing') {
            // 等探测和起播都成功再缓存，避免并行下载争抢带宽或把失败候选写入磁盘。
            if (isElectron && coordResult.winner?.url && !useCustomApi) {
              void resolveElectronDiskUrl(coordResult.winner.url);
            }
            clearPlaybackStatusBanner();
            playMusic.value.playLoading = false;
            playMusic.value.isFirstPlay = false;
            if (
              coordResult.switchedAfterFailure ||
              coordResult.winner?.fallbackFrom === 'official'
            ) {
              notifyPlaybackAutoFallback(playMusic.value.name, {
                isOffline: isOfflineNow(),
                recoveredDuringStartup: Boolean(failedStart)
              });
            }
            checkPlaybackState(playMusic.value, requestId);

            if (
              !coordResult.fromCache &&
              !useCustomApi &&
              !preserveSourceOrder &&
              trackPrefIdentity &&
              coordResult.winner?.url
            ) {
              const learnableKey = resolveLearnableFallbackProviderKey({
                providerKey: coordResult.winnerProviderKey,
                source: coordResult.winner.source,
                platform: coordResult.winner.platform,
                strategy: coordResult.winner.strategy,
                fromOfficial: coordResult.winner.fromOfficial,
                freeTrialInfo: coordResult.winner.freeTrialInfo
              });
              if (learnableKey) {
                const startSound = audioService.getCurrentSound();
                const startUrl = coordResult.winner.url;
                disposeSourceLearner();
                activeSourceLearner = createTrackSourceLearner(trackSourcePreferenceStore, {
                  identity: trackPrefIdentity,
                  providerKey: learnableKey,
                  targetTrackId: originalMusic.id,
                  targetTrackSource: originalMusic.source,
                  expectedDurationMs,
                  startUrl,
                  isStillCurrent: () =>
                    playbackRequestManager.isRequestValid(requestId) &&
                    String(playMusic.value?.id ?? '') === String(originalMusic.id),
                  hasPlayIntent: () => Boolean(userPlayIntent.value && play.value),
                  sample: () => {
                    const curSound = audioService.getCurrentSound();
                    const curTrack = audioService.getCurrentTrack();
                    if (!curSound || !startSound || curSound !== startSound) return null;
                    const measuredDur =
                      typeof (curSound as any).measuredDuration === 'function'
                        ? Number((curSound as any).measuredDuration())
                        : Number(typeof curSound.duration === 'function' ? curSound.duration() : 0);
                    const pos = Number(typeof curSound.seek === 'function' ? curSound.seek() : 0);
                    return {
                      sound: curSound,
                      url: playMusicUrl.value,
                      trackId: curTrack?.id,
                      trackSource: curTrack?.source,
                      playing: audioService.isActuallyPlaying(),
                      positionSec: pos,
                      durationSec: measuredDur,
                      freeTrialInfo: coordResult.winner?.freeTrialInfo
                    };
                  }
                });
              }
            }

            // 仅对跨平台非 QQ 曲目在真实双采样推进起播后，按绑定代际仅内存学习 QQ mid；绝不写入 ordinary 来源偏好或 localStorage
            if (
              coordResult.winnerProviderKey === 'qq-bound' &&
              !exactQqMid &&
              trackPrefIdentity &&
              isValidQqSongMid(coordResult.winner?.qqMid) &&
              coordResult.winner?.url
            ) {
              const startSound = audioService.getCurrentSound();
              const startUrl = coordResult.winner.url;
              const qqGenAtWin = qqGenAtStart;
              const learnedMidCandidate = coordResult.winner.qqMid.trim();
              activeQqMidLearner?.dispose();
              activeQqMidLearner = createQqBoundMidLearner(qqBoundMidSessionCache, {
                identity: trackPrefIdentity,
                qqMid: learnedMidCandidate,
                qqBindingGeneration: qqGenAtWin,
                targetTrackId: originalMusic.id,
                targetTrackSource: originalMusic.source,
                expectedDurationMs,
                startUrl,
                isStillCurrent: () =>
                  playbackRequestManager.isRequestValid(requestId) &&
                  String(playMusic.value?.id ?? '') === String(originalMusic.id),
                hasPlayIntent: () => Boolean(userPlayIntent.value && play.value),
                isStillQqBound: () =>
                  Boolean(lastObservedQqState?.bound && lastObservedQqState?.cookie),
                getCurrentQqBindingGeneration: () =>
                  playbackSourceCoordinator.getQqBindingGeneration(),
                sample: () => {
                  const curSound = audioService.getCurrentSound();
                  const curTrack = audioService.getCurrentTrack();
                  if (!curSound || !startSound || curSound !== startSound) return null;
                  const measuredDur =
                    typeof (curSound as any).measuredDuration === 'function'
                      ? Number((curSound as any).measuredDuration())
                      : Number(typeof curSound.duration === 'function' ? curSound.duration() : 0);
                  const pos = Number(typeof curSound.seek === 'function' ? curSound.seek() : 0);
                  return {
                    sound: curSound,
                    url: playMusicUrl.value,
                    trackId: curTrack?.id,
                    trackSource: curTrack?.source,
                    playing: audioService.isActuallyPlaying(),
                    positionSec: pos,
                    durationSec: measuredDur,
                    freeTrialInfo: coordResult.winner?.freeTrialInfo
                  };
                }
              });
            }

            scheduleNext(requestId, resumePosition !== undefined);
            playbackRequestManager.completeRequest(requestId);
            lastPlaybackOutcome.value = 'playing';
            return 'playing';
          }

          if (isOfflineNow()) {
            if (!await waitWhileOffline()) return 'cancelled';
            return handlePlayMusicWithOutcome({ ...originalMusic, playMusicUrl: undefined, expiredAt: 1 },
              true, sameTrackPosition || undefined);
          }

          const translateFailure = (key: string): string => {
            try {
              return String(i18n.global.t(key) || '');
            } catch {
              return '';
            }
          };

          const terminalFailure = resolveTerminalPlaybackFailure({
            outcome: coordResult.outcome === 'timeout' ? 'timeout' : 'no-source',
            officialEvidence: getOfficialFailureEvidence(),
            qqLoginExpired: hasExpiredQqLogin(),
            miguGuestRestricted: isExtTrack && !hasSongCustomConfig && !useCustomApi &&
              originalMusic.externalTrack?.provider === 'migu' &&
              originalMusic.externalTrack.guestRestricted === true,
            translate: translateFailure
          });
          if (terminalFailure.status === 'timeout') {
            playMusicUrl.value = '';
            music.playMusicUrl = undefined;
            lastFailureCode.value = 'timeout';
            lastPlaybackError.value = terminalFailure.message;
            playbackStatusBanner.value = {
              status: terminalFailure.status,
              message: terminalFailure.message,
              actionLabel: IMPORT_LOCAL_FILE_LABEL
            };
            isBuffering.value = false;
            playMusic.value = {
              ...originalMusic,
              ...(playMusic.value && String(playMusic.value.id) === String(originalMusic.id)
                ? playMusic.value
                : {}),
              playMusicUrl: undefined,
              playLoading: false
            };
            setIsPlay(false);
            if (
              typeof window !== 'undefined' &&
              playbackNoticeRegistry.shouldEmitTimeoutToast({
                isOffline: isOfflineNow(),
                bannerStatus: playbackStatusBanner.value.status,
                expectedTrackId: originalMusic.id,
                currentTrackId: playMusic.value?.id
              })
            ) {
              void import('@/utils/shortcutToast')
                .then(({ showFloatingToast }) => {
                  if (
                    playbackNoticeRegistry.shouldEmitTimeoutToast({
                      isOffline: isOfflineNow(),
                      bannerStatus: playbackStatusBanner.value.status,
                      expectedTrackId: originalMusic.id,
                      currentTrackId: playMusic.value?.id
                    })
                  ) {
                    showFloatingToast(terminalFailure.message, 'ri-time-line', 4200);
                  }
                })
                .catch(() => {});
            }
            playbackRequestManager.failRequest(requestId);
            lastPlaybackOutcome.value = 'failed';
            return 'failed';
          }

          // All sources failed ('no-source')
          lastFailureCode.value = 'no-source';
          lastPlaybackError.value = terminalFailure.message;
          playbackStatusBanner.value = {
            status: terminalFailure.status,
            message: terminalFailure.message,
            actionLabel: IMPORT_LOCAL_FILE_LABEL
          };
          isBuffering.value = false;
          playMusic.value = {
            ...originalMusic,
            ...(playMusic.value && String(playMusic.value.id) === String(originalMusic.id)
              ? playMusic.value
              : {}),
            playMusicUrl: '',
            playLoading: false
          };
          playMusicUrl.value = '';
          setIsPlay(false);
          if (
            !isOfflineNow() &&
            typeof window !== 'undefined' &&
            !playbackNoticeRegistry.hasActiveSurface()
          ) {
            void import('@/utils/shortcutToast')
              .then(({ showFloatingToast }) => {
                if (!playbackNoticeRegistry.hasActiveSurface()) {
                  showFloatingToast(terminalFailure.message, 'ri-music-2-line', 4500, {
                    label: IMPORT_LOCAL_FILE_LABEL,
                    onClick: () => openPlaybackLocalImport()
                  });
                }
              })
              .catch(() => {});
          }
          playbackRequestManager.failRequest(requestId);
          lastPlaybackOutcome.value = 'failed';
          return 'failed';
        }

        // The native cache has already verified a contiguous file of known length.
        // No online detail, expiring CDN URL, cover fetch or full-file download is needed.
        const updatedPlayMusic: SongResult = useAndroidCacheOnly
          ? { ...originalMusic, playMusicUrl: undefined, isDownloadedTrack: false, discardPartialAudioCache: false }
          : await getSongDetail(originalMusic, requestId);
        const playbackUrl = useAndroidCacheOnly
          ? ANDROID_CACHE_ONLY_PREFIX + encodeURIComponent(idStr)
          : updatedPlayMusic.playMusicUrl;

        // 在获取详情后再次验证请求
        if (!playbackRequestManager.isRequestValid(requestId)) {
          console.log(`[handlePlayMusic] 获取歌曲详情后请求已失效: ${requestId}`);
          lastPlaybackOutcome.value = 'cancelled';
          return 'cancelled';
        }

        if (resolvedLyric) {
          updatedPlayMusic.lyric = resolvedLyric;
        } else if (lyricPromise) {
          void lyricPromise.then((loadedLyric) => {
            if (
              loadedLyric &&
              playbackRequestManager.isRequestValid(requestId) &&
              String(playMusic.value?.id) === String(updatedPlayMusic.id)
            ) {
              playMusic.value = { ...playMusic.value, lyric: loadedLyric };
            }
          });
        }
        if (originalMusic.manualSourceNoCache) {
          updatedPlayMusic.manualSourceNoCache = true;
        }
        updatedPlayMusic.playLoading = true;

        // 若所有音源均未能返回有效播放地址，立即结束 loading 并给出清晰原因，杜绝无限转圈
        if (!playbackUrl || !String(playbackUrl).trim()) {
          if (!playbackRequestManager.isRequestValid(requestId)) {
            lastPlaybackOutcome.value = 'cancelled';
            return 'cancelled';
          }
          const isLocal = Boolean(originalMusic.playMusicUrl?.startsWith('local://'));
          const offlineNow = isOfflineNow();
          const diagnosis = classifyPlaybackFailure({
            hasUrl: false,
            isOffline: offlineNow,
            isLocal
          });
          lastPlaybackError.value = isLocal || offlineNow ? diagnosis.userMessage : NO_AVAILABLE_SOURCE_MESSAGE;
          lastFailureCode.value = diagnosis.code;
          if (!isLocal && !offlineNow && !options?.suppressFailureToast) {
            playbackStatusBanner.value = {
              status: 'no-source',
              message: NO_AVAILABLE_SOURCE_MESSAGE,
              actionLabel: IMPORT_LOCAL_FILE_LABEL
            };
          }
          isBuffering.value = false;
          updatedPlayMusic.playLoading = false;
          playMusic.value = updatedPlayMusic;
          setIsPlay(false);
          if (!options?.suppressFailureToast) {
            notifyPlaybackUnavailable(updatedPlayMusic.name || originalMusic.name, {
              isOffline: offlineNow,
              isLocal
            });
          }
          playbackRequestManager.failRequest(requestId);
          lastPlaybackOutcome.value = 'failed';
          return 'failed';
        }

        // 统一补齐播放音源/音质元数据，并在原生缓存命中时标注「本地缓存」
        const isLocalUrl = Boolean(updatedPlayMusic.playMusicUrl?.startsWith('local://'));
        const isSelfHostedResult = isSelfHostedSong(updatedPlayMusic);
        const hitAndroidDiskCache = useAndroidCacheOnly || (
          isAndroid() &&
          !isLocalUrl &&
          !isSelfHostedResult &&
          !updatedPlayMusic.manualSourceNoCache &&
          !updatedPlayMusic.temporaryDowngrade &&
          isAndroidAudioCached(updatedPlayMusic.id, currentQuality)
        );

        updatedPlayMusic.playbackMeta = inferPlaybackMetaFromUrl(updatedPlayMusic.playMusicUrl, {
          isDownloaded: Boolean(updatedPlayMusic.isDownloadedTrack),
          fromDiskCache: hitAndroidDiskCache,
          fallbackQuality: currentQuality,
          existing: isAndroid() && !hitAndroidDiskCache && updatedPlayMusic.playbackMeta?.sourceCategory === 'cache'
            ? undefined
            : updatedPlayMusic.playbackMeta
        });

        // 当主音源解析失败已自动切换备用解灰 / LX 源时，统一收口为单条轻提示
        if (
          shouldPlay &&
          updatedPlayMusic.playbackMeta?.fallbackFrom === 'official' &&
          !updatedPlayMusic.playbackMeta?.fromDiskCache
        ) {
          notifyPlaybackAutoFallback(updatedPlayMusic.name, { isOffline: isOfflineNow() });
          updatedPlayMusic.playbackMeta = {
            ...updatedPlayMusic.playbackMeta,
            fallbackFrom: undefined
          };
        }

        // 播放成功后，若当前平台支持原生边听边缓存，即时刷新离线可播缓存徽标
        if (hitAndroidDiskCache && updatedPlayMusic.id) {
          import('./offlineAvailability')
            .then(({ useOfflineAvailabilityStore }) => {
              useOfflineAvailabilityStore().markCached(updatedPlayMusic.id);
            })
            .catch(() => {});
        }

        playMusic.value = updatedPlayMusic;
        playMusicUrl.value = playbackUrl;
        const fromDeviceDownload = updatedPlayMusic.isDownloadedTrack &&
          (isElectron || (isRealAndroidEnv && isLocalUrl));
        if (useAndroidCacheOnly || fromDeviceDownload) {
          // 不把本机路径或内部缓存地址回写到可同步的在线歌曲。断网时跳过网络封面请求。
          if (!isOfflineNow()) refreshCoverColors();
        } else {
          music.playMusicUrl = playbackUrl;
        }

        try {
          const result = await playAudio(
            requestId,
            sameTrackPosition,
            false,
            playbackRequestManager.getAbortSignal(requestId)
          );
          if (!playbackRequestManager.isRequestValid(requestId)) {
            lastPlaybackOutcome.value = 'cancelled';
            return 'cancelled';
          }

          if (result) {
            const isUnloaded =
              typeof (result as any).state === 'function' && (result as any).state() === 'unloaded';
            if (isUnloaded) {
              isBuffering.value = false;
              if (playMusic.value) {
                playMusic.value.playLoading = false;
              }
              playbackRequestManager.failRequest(requestId);
              lastPlaybackOutcome.value = 'failed';
              return 'failed';
            }
            const isSameActiveInstance =
              audioService.getCurrentSound() === result &&
              String(playMusic.value?.id ?? '') === String(updatedPlayMusic.id) &&
              playMusicUrl.value === playbackUrl;
            if (!isSameActiveInstance || (shouldPlay && (!play.value || !userPlayIntent.value))) {
              lastPlaybackOutcome.value = 'cancelled';
              return 'cancelled';
            }
            // 播放成功，清除 isFirstPlay 与 loading 标记
            playMusic.value.playLoading = false;
            playMusic.value.isFirstPlay = false;
            if (!shouldPlay) {
              isBuffering.value = false;
            }
            scheduleNext(requestId, resumePosition !== undefined);
            playbackRequestManager.completeRequest(requestId);
            lastPlaybackOutcome.value = 'playing';
            return 'playing';
          } else {
            isBuffering.value = false;
            if (playMusic.value) {
              playMusic.value.playLoading = false;
            }
            if (lastPlaybackOutcome.value === 'autoplay-blocked') {
              playbackRequestManager.failRequest(requestId);
              return 'autoplay-blocked';
            }
            playbackRequestManager.failRequest(requestId);
            lastPlaybackOutcome.value = 'failed';
            return 'failed';
          }
        } catch (error) {
          if (isPlaybackCancelledError(error) || !playbackRequestManager.isRequestValid(requestId)) {
            lastPlaybackOutcome.value = 'cancelled';
            return 'cancelled';
          }
          isBuffering.value = false;
          if (playMusic.value) {
            playMusic.value.playLoading = false;
          }
          if (isAutoplayBlockedError(error)) {
            lastPlaybackOutcome.value = 'autoplay-blocked';
            playbackRequestManager.failRequest(requestId);
            return 'autoplay-blocked';
          }
          console.error('自动播放音频失败:', error);
          playbackRequestManager.failRequest(requestId);
          lastPlaybackOutcome.value = 'failed';
          return 'failed';
        }
      } catch (error) {
        if (isPlaybackCancelledError(error) || !playbackRequestManager.isRequestValid(requestId)) {
          console.info(`[handlePlayMusic] 切歌请求已被新切歌取消: ${requestId}`);
          lastPlaybackOutcome.value = 'cancelled';
          return 'cancelled';
        }
        isBuffering.value = false;
        if (isAutoplayBlockedError(error)) {
          console.info('[handlePlayMusic] Browser autoplay blocked, staying paused ready-to-play');
          if (playMusic.value) {
            playMusic.value.playLoading = false;
          }
          setIsPlay(false);
          userPlayIntent.value = false;
          playbackRequestManager.failRequest(requestId);
          lastPlaybackOutcome.value = 'autoplay-blocked';
          return 'autoplay-blocked';
        }
        console.error('处理播放音乐失败:', error);
        const isLocal = Boolean(originalMusic.playMusicUrl?.startsWith('local://'));
        const offlineNow = isOfflineNow();
        const diagnosis = classifyPlaybackFailure({
          error,
          hasUrl: Boolean(playMusicUrl.value),
          isOffline: offlineNow,
          isLocal
        });
        lastPlaybackError.value = diagnosis.userMessage;
        lastFailureCode.value = diagnosis.code;
        if (!options?.suppressFailureToast) {
          notifyPlaybackUnavailable(originalMusic?.name || playMusic.value?.name, {
            isOffline: offlineNow,
            isLocal
          });
        }
        if (playMusic.value) {
          playMusic.value.playLoading = false;
        }
        playbackRequestManager.failRequest(requestId);
        lastPlaybackOutcome.value = 'failed';
        return 'failed';
      }
    };

    const handlePlayMusic = async (music: SongResult, shouldPlay: boolean = true): Promise<boolean> => {
      return (await handlePlayMusicWithOutcome(music, shouldPlay, undefined, { manualTrackSelection: true })) === 'playing';
    };

    /**
     * 播放音频
     */
    const playAudio = async (
      requestId?: string,
      sameTrackPosition = 0,
      skipPlaybackWatchdog = false,
      sourceSignal?: AbortSignal,
      reusedRemoteUrl = false
    ) => {
      if (!playMusicUrl.value || !playMusic.value) return null;

      // 如果提供了 requestId，验证请求是否仍然有效
      if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
        console.log(`[playAudio] 请求已失效: ${requestId}`);
        return null;
      }

      try {
        const shouldPlay = play.value;
        console.log('播放音频，当前播放状态:', shouldPlay ? '播放' : '暂停');

        // 检查保存的进度
        let initialPosition =
          Number.isFinite(sameTrackPosition) && sameTrackPosition > 0 ? sameTrackPosition : 0;
        const savedProgress = JSON.parse(localStorage.getItem('playProgress') || '{}');
        console.log(
          '[playAudio] 读取保存的进度:',
          savedProgress,
          '当前歌曲ID:',
          playMusic.value.id
        );
        if (
          initialPosition === 0 &&
          savedProgress.songId === playMusic.value.id &&
          typeof savedProgress.progress === 'number' &&
          savedProgress.progress > 1
        ) {
          const songDurSec = (playMusic.value.dt || playMusic.value.duration || 0) / 1000;
          if (songDurSec <= 0 || savedProgress.progress < songDurSec - 5) {
            initialPosition = savedProgress.progress;
            console.log('[playAudio] 恢复播放进度:', initialPosition);
          }
        }

        // 使用 PreloadService 获取音频
        // 优先使用已预加载的 sound（通过 consume 获取并从缓存中移除）
        // 如果没有预加载，则进行加载
        let sound: Howl | undefined;
        if (!isAndroid()) {
          try {
            // 先尝试消耗预加载的 sound
            const target = playMusic.value;
            const targetUrl = playMusicUrl.value;
            const preloadedSound = preloadService.consume(target.id, targetUrl);
            if (preloadedSound && preloadedSound.state() === 'loaded') {
              console.log(`[playAudio] 使用预加载的音频: ${playMusic.value.name}`);
              sound = preloadedSound;
            } else {
              // 没有预加载或预加载状态不正常，需要加载
              console.log(`[playAudio] 没有预加载，开始加载: ${playMusic.value.name}`);
              const cancel = () => preloadService.cancel(target.id, targetUrl);
              sourceSignal?.addEventListener('abort', cancel, { once: true });
              // A verified URL can outlive its CDN route. Leave time for fresh sources.
              const staleTimer = isElectron && reusedRemoteUrl ? setTimeout(cancel, 4500) : undefined;
              try {
                // A click on a cached URL is still a foreground start. Keep the 4.5 s
                // timeout above as a fallback when no verified standby can take over.
                const foreground = isElectron && shouldPlay && initialPosition === 0;
                sound = await preloadService.load(target, foreground ? sourceSignal : undefined);
              } finally {
                clearTimeout(staleTimer);
                sourceSignal?.removeEventListener('abort', cancel);
              }
              // 播放器接管该实例。之后换源或清理预加载时不能卸载正在播放的音频。
              preloadService.consume(target.id, targetUrl);
            }
            if (sourceSignal?.aborted || (requestId && !playbackRequestManager.isRequestValid(requestId)) ||
                playMusicUrl.value !== targetUrl || playMusic.value.id !== target.id) {
              if (sound !== audioService.getCurrentSound()) sound?.unload();
              return null;
            }
          } catch (error) {
            console.error('PreloadService 加载失败:', error);
            // 如果 PreloadService 失败，尝试直接播放作为回退
            // 但通常 PreloadService 失败意味着 URL 问题
            throw error;
          }
        }

        // 播放新音频，传入已加载的 sound 实例
        if (shouldPlay) {
          isBuffering.value = true;
        }
        const newSound = await audioService.play(
          playMusicUrl.value,
          playMusic.value,
          shouldPlay,
          initialPosition || 0,
          sound,
          isAndroid() ? sourceSignal : undefined
        );

        // 播放后再次验证请求
        if (sourceSignal?.aborted || (requestId && !playbackRequestManager.isRequestValid(requestId))) {
          console.log(`[playAudio] 播放后请求已失效: ${requestId}`);
          if (isAndroid()) {
            // 原生共享播放器不能因迟到的取消调用无实例参数的 audioStop。
            try {
              newSound.off();
            } catch {
              // ignore
            }
          } else if (newSound === audioService.getCurrentSound()) {
            newSound.stop();
            newSound.unload();
          }
          return null;
        }

        // 添加播放状态检测
        if (shouldPlay && requestId && !skipPlaybackWatchdog) {
          checkPlaybackState(playMusic.value, requestId);
        }

        // 发布音频就绪事件
        window.dispatchEvent(
          new CustomEvent('audio-ready', { detail: { sound: newSound, shouldPlay } })
        );

        // 时长检查已在 preloadService.ts 中完成

        return newSound;
      } catch (error) {
        if (sourceSignal?.aborted || isPlaybackCancelledError(error) || (requestId && !playbackRequestManager.isRequestValid(requestId))) {
          throw error;
        }
        if (sourceSignal && isAndroid() && getActiveNativeHowl()?.awaitingReplacement) return null;
        isBuffering.value = false;
        if (isAutoplayBlockedError(error)) {
          console.info('[playAudio] Browser autoplay blocked, staying paused ready-to-play');
          if (playMusic.value) {
            playMusic.value.playLoading = false;
          }
          setIsPlay(false);
          userPlayIntent.value = false;
          lastPlaybackOutcome.value = 'autoplay-blocked';
          return null;
        }
        console.error('播放音频失败:', error);

        const errorMsg = error instanceof Error ? error.message : String(error);

        // 操作锁错误不应该停止播放状态，只需要重试
        if (errorMsg.includes('操作锁激活')) {
          console.log('由于操作锁正在使用，将在1000ms后重试');

          try {
            audioService.forceResetOperationLock();
            console.log('已强制重置操作锁');
          } catch (e) {
            console.error('重置操作锁失败:', e);
          }

          setTimeout(() => {
            // 验证请求是否仍然有效再重试
            if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
              console.log('重试时请求已失效，跳过重试');
              return;
            }
            if (userPlayIntent.value && play.value) {
              playAudio(requestId).catch((e) => {
                console.error('重试播放失败:', e);
                setPlayMusic(false);
              });
            }
          }, 1000);
        } else {
          // 非操作锁错误：不要清掉 userPlayIntent，交由调用方（如 _nextPlay）自动重试或跳过到下一首
          console.warn('播放音频失败（非操作锁错误），交由调用方自动重试或切换下一首');
        }

        return null;
      }
    };

    /**
     * 暂停播放
     */
    const handlePause = async () => {
      playbackSessionEpoch += 1;
      manualSourceController.cancelInFlight();
      disposeSourceLearner();
      stopStreamWatch?.();
      lastScheduledRequestId = null;
      cancelPreparation();
      userPlayIntent.value = false;
      setIsPlay(false);
      cancelPlaybackCheck();
      // load、playerror 事件可能已经取消加载动画，但找源与探测仍在进行。
      playbackRequestManager.cancelAllRequests();
      try {
        const selected = playMusic.value;
        const previous = selected?.playLoading && isAndroid() ? getActiveNativeHowl() : null;
        if (playMusic.value?.playLoading) {
          playMusic.value.playLoading = false;
        }
        audioService.pause();
        if (previous && selected.id != null && String(selected.id) !== String(audioService.getCurrentTrack()?.id)) {
          window.AlgerAndroid?.audioSelectPaused?.(previous.instanceId, String(selected.id));
        }
      } catch (error) {
        console.error('暂停播放失败:', error);
      }
    };

    /**
     * 设置播放/暂停
     */
    const setPlayMusic = async (value: boolean | SongResult) => {
      if (typeof value === 'boolean') {
        setIsPlay(value);
        userPlayIntent.value = value;
      } else {
        await handlePlayMusic(value);
      }
    };

    const manualSourceController = createManualSourceSwitchController({
      getCurrentSong: () => (playMusic.value?.id != null ? playMusic.value : null),
      getCurrentUrl: () => playMusicUrl.value || '',
      getSessionEpoch: () => playbackSessionEpoch,
      getLivePositionSec: () => {
        const s = audioService.getCurrentSound();
        const curTrack = audioService.getCurrentTrack();
        if (
          s &&
          playMusic.value?.id != null &&
          String(curTrack?.id) === String(playMusic.value.id)
        ) {
          const pos = Number(s.seek());
          if (Number.isFinite(pos) && pos > 0) return pos;
        }
        return 0;
      },
      isOffline: isOfflineNow,
      isPlaying: () => Boolean(play.value && isPlay.value),
      getUserPlayIntent: () => Boolean(userPlayIntent.value),
      isAndroid: () => isAndroid(),
      supportsManualSourceNoCache: () =>
        Boolean(getNativeCapabilities().supportsManualSourceNoCache),
      isExternalTrack: (song) =>
        isExternalSong(song as SongResult) || isExternalTrackId(song.id),
      getSettings: () => cachedSettingsStore?.setData ?? null,
      getSongConfig: (songId) => SongSourceConfigManager.getConfig(songId),
      setSongConfig: (songId, sources, type, lxScriptId) => {
        SongSourceConfigManager.setConfig(songId, sources, type, lxScriptId);
        manualSourceConfigVersion.value += 1;
      },
      clearSongConfig: (songId) => {
        SongSourceConfigManager.clearConfig(songId);
        manualSourceConfigVersion.value += 1;
      },
      resolveSingleProvider: async ({ song, platform, lxScriptId, signal, timeoutMs }) => {
        const { useSettingsStore } = await import('./settings');
        const settingsStore = useSettingsStore();
        cachedSettingsStore = settingsStore;
        const currentQuality = settingsStore.setData?.musicQuality || 'higher';
        const { officialProvider, fallbackProviders } = await buildSources(
          song,
          settingsStore,
          currentQuality,
          { singleSourceOverride: { platform, lxScriptId } }
        );
        const provider = platform === 'official' ? officialProvider : fallbackProviders[0] || null;
        if (!provider || signal.aborted) return null;
        return provider.resolve({ signal, timeoutMs, skipProbe: true, forceRefresh: true });
      },
      probeUrl: (candidateUrl, probeOpts) =>
        probeAudioUrlViaBackend(candidateUrl, {
          expectedDurationMs: probeOpts.expectedDurationMs,
          bitrateBps: probeOpts.bitrateBps,
          signal: probeOpts.signal,
          timeoutMs: probeOpts.timeoutMs
        }),
      buildCandidateSong: ({ originalSong, candidate, platform, useNoCacheIsolation }) => {
        const currentQuality = cachedSettingsStore?.setData?.musicQuality || 'higher';
        const nowMs = Date.now();
        const isOfficial = platform === 'official' || Boolean(candidate.fromOfficial);
        const meta = buildPlaybackMeta({
          url: candidate.url,
          br: candidate.br,
          type: candidate.type,
          encodeType: candidate.encodeType,
          level: candidate.level || (isOfficial ? currentQuality : undefined),
          quality: candidate.quality || currentQuality,
          strategy: candidate.strategy || (isOfficial ? 'official' : platform),
          rawSource: candidate.source || candidate.platform || (isOfficial ? 'official' : platform),
          platform: candidate.platform || (isOfficial ? 'official' : platform)
        });
        return {
          ...originalSong,
          playMusicUrl: candidate.url,
          createdAt: nowMs,
          expiredAt: nowMs + VERIFIED_PLAYBACK_URL_TTL_MS,
          discardPartialAudioCache: false,
          manualSourceNoCache: useNoCacheIsolation,
          temporaryDowngrade: false,
          requestedQuality: undefined,
          effectiveQuality: undefined,
          playbackMeta: meta,
          playLoading: true
        };
      },
      startHandoff: async (candidateSong, seekSec) => {
        const playPromise = handlePlayMusicWithOutcome(candidateSong, true, seekSec, {
          manualSourceHandoff: true,
          suppressFailureToast: true
        });
        const handoffEpoch = playbackSessionEpoch;
        const outcome = await playPromise;
        return { outcome, handoffEpoch };
      },
      rollbackOriginal: async (snapshot, seekSec) => {
        const rollbackSong = resolveRollbackSong(snapshot);
        if (!rollbackSong) return false;
        const outcome = await handlePlayMusicWithOutcome(rollbackSong, true, seekSec, {
          manualSourceHandoff: true,
          suppressFailureToast: true
        });
        return outcome === 'playing';
      },
      updatePlaylistSong: async (song) => {
        const { usePlaylistStore } = await import('./playlist');
        const playlistStore = usePlaylistStore();
        playlistStore.updateSong(song);
      },
      onStateChange: (next) => {
        manualSourceSwitchState.value = next;
      }
    });

    const getManualSourceSwitchEligibility = (
      targetPlatform?: string | null,
      lxScriptId?: string | null,
      settingsOverride?: ManualSourceSettingsLike | null
    ): ManualSourceSwitchEligibility => {
      void manualSourceConfigVersion.value;
      return manualSourceController.getEligibility(targetPlatform, lxScriptId, settingsOverride);
    };

    const clearManualSourceOverride = () => {
      const currentSong = playMusic.value;
      if (!currentSong || currentSong.id == null) return false;
      manualSourceController.cancelInFlight();
      SongSourceConfigManager.clearConfig(currentSong.id);
      manualSourceConfigVersion.value += 1;
      const targetId = String(currentSong.id);
      const targetSource = currentSong.source;
      // Mark current in-memory track as expired for future replays while preserving current playbackMeta display
      playMusic.value = {
        ...currentSong,
        expiredAt: 1,
        manualSourceNoCache: undefined
      };
      // Strip stale manual playback URL/cache fields from playlist entry so next play restores auto selection
      void import('./playlist')
        .then(({ usePlaylistStore }) => {
          const playlistStore = usePlaylistStore();
          const matched = playlistStore.playList.find(
            (item) =>
              String(item.id) === targetId &&
              (item.source || 'netease') === (targetSource || 'netease')
          );
          if (matched) {
            playlistStore.updateSong(clearSongManualPlaybackFields(matched));
          }
        })
        .catch(() => {});
      return true;
    };

    /**
     * 使用指定已启用音源安全切源并原位续播（验证通过后才提交偏好与列表）
     */
    const reparseCurrentSong = async (
      sourcePlatform: ManualSourceTargetPlatform | Platform,
      isAuto: boolean = false,
      options?: { lxScriptId?: string; timeoutMs?: number }
    ): Promise<ManualSourceSwitchResult> => {
      try {
        const { useSettingsStore } = await import('./settings');
        cachedSettingsStore = useSettingsStore();
      } catch {
        // leave cachedSettingsStore as-is
      }
      return manualSourceController.switchSource({
        sourcePlatform,
        isAuto,
        lxScriptId: options?.lxScriptId,
        timeoutMs: options?.timeoutMs
      });
    };

    const normalizeSeedSong = (raw: any): SongResult | null => {
      if (!raw || !raw.id) return null;
      const ar = raw.ar || raw.artists || raw.song?.artists || [];
      const al = raw.al || raw.album || raw.song?.album || {};
      const picUrl = raw.picUrl || al?.picUrl || '';
      const dt = Number(raw.dt || raw.duration || raw.song?.duration || 0);
      return {
        ...raw,
        id: raw.id,
        name: raw.name || '未知歌曲',
        picUrl,
        ar,
        al: { ...al, picUrl: al?.picUrl || picUrl },
        dt,
        source: 'netease',
        song: raw.song || {
          ...raw,
          artists: ar,
          album: { ...al, picUrl: al?.picUrl || picUrl },
          duration: dt
        },
        playLoading: false,
        isFirstPlay: true
      } as SongResult;
    };

    /**
     * 新用户首次打开无历史记录时，自动拉取每日推荐 / 私人 FM / 推荐新歌首曲填充黑胶盘面
     * - 满足自动播放策略时自动开播；否则填好封面、歌名、队列与歌词停在待播态（绝不出现空白黑胶）
     */
    const seedInitialLaunchTrack = async (shouldAutoPlay: boolean): Promise<boolean> => {
      if (playMusic.value && playMusic.value.id) return true;
      if (isOfflineNow()) return false;
      if (seedLaunchPromise) return seedLaunchPromise;

      seedLaunchPromise = (async () => {
        isSeedingLaunchTrack.value = true;
        try {
          const [{ useRecommendStore }, { getPersonalFM, getRecommendMusic }, { usePlaylistStore }, { useSettingsStore }] =
            await Promise.all([
              import('./recommend'),
              import('@/api/home'),
              import('./playlist'),
              import('./settings')
            ]);

          const recommendStore = useRecommendStore();
          const playlistStore = usePlaylistStore();
          const settingsStore = useSettingsStore();

          let rawList: any[] = [];

          // 1. 优先每日推荐
          try {
            await recommendStore.refreshIfStale();
            if (Array.isArray(recommendStore.dailyRecommendSongs) && recommendStore.dailyRecommendSongs.length > 0) {
              rawList = recommendStore.dailyRecommendSongs;
            }
          } catch {
            // fallback below
          }

          // 2. 次选私人 FM
          if (rawList.length === 0) {
            try {
              const fmRes: any = await getPersonalFM();
              const fmData = fmRes?.data?.data;
              if (Array.isArray(fmData) && fmData.length > 0) {
                rawList = fmData;
              }
            } catch {
              // fallback below
            }
          }

          // 3. 游客/未登录兜底：推荐新歌（免登录即可稳定返回）
          if (rawList.length === 0) {
            try {
              const recRes: any = await getRecommendMusic({ limit: 15 });
              const recList = recRes?.data?.result || recRes?.result || [];
              if (Array.isArray(recList) && recList.length > 0) {
                rawList = recList;
              }
            } catch {
              // ignore
            }
          }

          const normalized = rawList
            .map(normalizeSeedSong)
            .filter((item): item is SongResult => Boolean(item));

          if (normalized.length === 0) {
            return false;
          }

          // 如果拉取期间用户已经手动点了某首歌，切勿覆盖用户选择
          if (playMusic.value && playMusic.value.id) {
            return true;
          }

          playlistStore.setPlayList(normalized, false, false);
          const seeded = resolveSeededFirstSong(
            playlistStore.playList,
            playlistStore.playListIndex,
            normalized
          );
          if (seeded.mutated) {
            playlistStore.playList = seeded.playList;
          }
          playlistStore.playListIndex = seeded.playListIndex;
          const firstSong = seeded.firstSong;

          if (shouldAutoPlay) {
            await handlePlayMusic({ ...firstSong, isFirstPlay: true }, true);
          } else {
            const currentQuality = settingsStore.setData?.musicQuality || 'higher';
            play.value = false;
            isPlay.value = false;
            userPlayIntent.value = false;
            playMusic.value = {
              ...firstSong,
              isFirstPlay: true,
              playLoading: false,
              playbackMeta: inferPlaybackMetaFromUrl(undefined, {
                fallbackQuality: currentQuality
              })
            };

            // 预填时间轴与歌词，待用户点击一键开播
            void (async () => {
              try {
                const [{ loadLrc }, { nowTime, allTime }] = await Promise.all([
                  Promise.resolve(useLyrics()),
                  import('@/hooks/MusicHook')
                ]);
                const durSec = Number(firstSong.dt || firstSong.duration || 0) / 1000;
                if (durSec > 0) allTime.value = durSec;
                nowTime.value = 0;
                const lyric = await loadLrc(firstSong.id);
                if (String(playMusic.value?.id) === String(firstSong.id)) {
                  playMusic.value = { ...playMusic.value, lyric };
                }
              } catch {
                // ignore
              }
            })();
          }

          return true;
        } catch (error) {
          if (!isAutoplayBlockedError(error)) {
            console.warn('[seedInitialLaunchTrack] 拉取首次推荐曲目失败:', error);
          }
          return false;
        } finally {
          isSeedingLaunchTrack.value = false;
          seedLaunchPromise = null;
        }
      })();

      return seedLaunchPromise;
    };

    /**
     * 初始化播放状态
     */
    const initializePlayState = async () => {
      // 优先检查 Android / iOS 原生后台服务是否已有正在运行/挂起的音轨！
      // 例如：系统回收了后台 Activity 后用户点击通知栏/悬浮窗重新进入 App，
      // 必须直接无缝附着到原生正在播放的歌曲，绝不能用本地缓存覆盖播放导致暂停或跳回旧歌！
      if (isAndroid()) {
        try {
          const rawActive = window.AlgerAndroid?.audioGetActiveTrack?.();
          if (rawActive) {
            const active = JSON.parse(rawActive);
            if (active?.hasActiveTrack && active?.songId) {
              console.log('[initializePlayState] 检测到原生服务已有活跃曲目，直接无缝接管:', active.title);
              const { applyNativeTrackSync } = await import('@/hooks/MusicHook');
              applyNativeTrackSync(active, false);
              return;
            }
          }
        } catch (e) {
          console.warn('[initializePlayState] 查询原生活跃曲目失败，回退本地恢复:', e);
        }
      }

      const { useSettingsStore } = await import('./settings');
      const settingStore = useSettingsStore();

      const launchAutoPlayMode = getEffectiveLaunchAutoPlayMode(settingStore.setData, isAndroid());
      const externalAudioConnected =
        launchAutoPlayMode === 'external-audio' ? isExternalAudioOutputConnected() : false;
      const shouldAutoPlay = shouldAutoPlayOnLaunch({
        mode: launchAutoPlayMode,
        isExternalAudioConnected: externalAudioConnected
      });

      if (playMusic.value && Object.keys(playMusic.value).length > 0 && playMusic.value.id) {
        const isLocalMusic = Boolean(playMusic.value.playMusicUrl?.startsWith('local://'));

        if (shouldAutoPlay) {
          try {
            console.log(
              `[initializePlayState] 满足启动自动播放策略 (${launchAutoPlayMode})，续播:`,
              playMusic.value.name
            );
            await handlePlayMusic(
              {
                ...playMusic.value,
                isFirstPlay: true,
                playMusicUrl: isLocalMusic ? playMusic.value.playMusicUrl : undefined
              },
              true
            );
          } catch (error) {
            if (!isAutoplayBlockedError(error)) {
              console.error('重新获取音乐链接失败:', error);
            }
            play.value = false;
            isPlay.value = false;
            userPlayIntent.value = false;
          }
        } else {
          // 继续聆听：冷启动恢复上次退出时的歌曲、播放进度、队列与音质（停在待播态）
          console.log('[initializePlayState] 冷启动待命恢复上次曲目:', playMusic.value.name);
          play.value = false;
          isPlay.value = false;
          userPlayIntent.value = false;

          let savedProgressSec = 0;
          let savedDurationSec = Number(playMusic.value.dt || playMusic.value.duration || 0) / 1000;
          let restoredQuality = settingStore.setData?.musicQuality || 'higher';
          try {
            const rawSnap = localStorage.getItem('playProgress');
            if (rawSnap) {
              const parsed = JSON.parse(rawSnap);
              if (
                String(parsed?.songId) === String(playMusic.value.id) &&
                typeof parsed?.progress === 'number' &&
                parsed.progress > 0
              ) {
                savedProgressSec = parsed.progress;
                if (typeof parsed?.duration === 'number' && parsed.duration > 0) {
                  savedDurationSec = parsed.duration;
                }
                if (typeof parsed?.quality === 'string' && parsed.quality) {
                  restoredQuality = parsed.quality;
                }
              }
            }
          } catch {
            // ignore corrupted storage
          }

          const restoredSelfHostedCover = isSelfHostedSong(playMusic.value)
            ? resolveSelfHostedCoverUrl(playMusic.value)
            : playMusic.value.picUrl;
          playMusic.value = {
            ...playMusic.value,
            picUrl: restoredSelfHostedCover,
            al: playMusic.value.al
              ? { ...playMusic.value.al, picUrl: restoredSelfHostedCover || playMusic.value.al.picUrl }
              : playMusic.value.al,
            isFirstPlay: true,
            playLoading: false,
            playMusicUrl: isLocalMusic ? playMusic.value.playMusicUrl : undefined,
            expiredAt: isLocalMusic ? playMusic.value.expiredAt : undefined,
            playbackMeta: inferPlaybackMetaFromUrl(
              isLocalMusic ? playMusic.value.playMusicUrl : undefined,
              {
                isDownloaded: Boolean(playMusic.value.isDownloadedTrack),
                fallbackQuality: restoredQuality,
                existing: playMusic.value.playbackMeta
              }
            )
          };
          if (!isLocalMusic) {
            playMusicUrl.value = '';
          }

          // 立即将上次进度写入界面时间轴（保持暂停状态，点击播放时精准续播）
          try {
            const { nowTime, allTime } = await import('@/hooks/MusicHook');
            if (savedDurationSec > 0) {
              allTime.value = savedDurationSec;
            }
            if (savedProgressSec > 0 && (savedDurationSec <= 0 || savedProgressSec < savedDurationSec - 2)) {
              nowTime.value = savedProgressSec;
            }
          } catch {
            // ignore
          }
        }
      } else {
        // 新用户首次打开无历史记录：自动拉取每日推荐 / 私人 FM / 推荐新歌首曲填充黑胶并按策略开播
        await seedInitialLaunchTrack(shouldAutoPlay);
      }

      setTimeout(() => {
        audioService.setPlaybackRate(playbackRate.value);
      }, 2000);
    };

    // ==================== 音频输出设备管理 ====================

    /**
     * 刷新可用音频输出设备列表
     */
    const refreshAudioDevices = async () => {
      availableAudioDevices.value = await audioService.getAudioOutputDevices();
    };

    /**
     * 切换音频输出设备
     */
    const setAudioOutputDevice = async (deviceId: string): Promise<boolean> => {
      const success = await audioService.setAudioOutputDevice(deviceId);
      if (success) {
        audioOutputDeviceId.value = deviceId;
      }
      return success;
    };

    /**
     * 初始化设备变化监听
     */
    const initAudioDeviceListener = () => {
      if (navigator.mediaDevices) {
        navigator.mediaDevices.addEventListener('devicechange', async () => {
          await refreshAudioDevices();
          const exists = availableAudioDevices.value.some(
            (d) => d.deviceId === audioOutputDeviceId.value
          );
          if (!exists && audioOutputDeviceId.value !== 'default') {
            await setAudioOutputDevice('default');
          }
        });
      }
    };

    return {
      // 状态
      play,
      isPlay,
      playMusic,
      playMusicUrl,
      musicFull,
      playbackRate,
      volume,
      userPlayIntent,
      playbackPhase,
      isFmPlaying,
      isSeedingLaunchTrack,
      isBuffering,
      lastPlaybackError,
      lastFailureCode,
      lastPlaybackOutcome,
      manualSourceSwitchState,
      manualSourceConfigVersion,
      playbackStatusBanner,
      audioOutputDeviceId,
      availableAudioDevices,

      // Computed
      currentSong,
      isPlaying,

      // Actions
      setIsPlay,
      setBuffering,
      setMusicFull,
      setPlayMusic,
      setPlaybackRate,
      setVolume,
      getVolume,
      increaseVolume,
      decreaseVolume,
      handlePlayMusic,
      handlePlayMusicWithOutcome,
      prepareNextSong,
      cancelPreparation,
      refreshPreloadEnvironment,
      playAudio,
      handlePause,
      checkPlaybackState,
      cancelPlaybackCheck,
      clearPlaybackStatusBanner,
      triggerImportLocalFile,
      reparseCurrentSong,
      getManualSourceSwitchEligibility,
      clearManualSourceOverride,
      seedInitialLaunchTrack,
      initializePlayState,
      refreshAudioDevices,
      setAudioOutputDevice,
      initAudioDeviceListener
    };
  },
  {
    persist: {
      key: 'player-core-store',
      storage: localStorage,
      pick: ['playMusic', 'playMusicUrl', 'playbackRate', 'volume', 'isPlay', 'audioOutputDeviceId'],
      serializer: {
        serialize: (state: Record<string, any>) => {
          const safeState: Record<string, any> = { ...state };
          if (isEphemeralSelfHostedLoopbackUrl(safeState.playMusicUrl) ||
              safeState.playMusicUrl?.startsWith(ANDROID_CACHE_ONLY_PREFIX)) {
            safeState.playMusicUrl = '';
          }
          if (safeState.playMusic && typeof safeState.playMusic === 'object') {
            const pm = { ...safeState.playMusic };
            // Recheck the device index on restart instead of pinning a path after a deletion.
            if (isAndroid() && !isIOSNativeEnv() && pm.isDownloadedTrack && pm.source !== 'local' &&
                /^(?:[1-9]\d*|(?:ext|sh)_.+)$/.test(String(pm.id)) && pm.playMusicUrl?.startsWith('local://')) {
              safeState.playMusicUrl = '';
              delete pm.playMusicUrl;
              delete pm.playbackMeta;
              delete pm.isDownloadedTrack;
            }
            if (isEphemeralSelfHostedLoopbackUrl(pm.playMusicUrl) ||
                pm.playMusicUrl?.startsWith(ANDROID_CACHE_ONLY_PREFIX)) {
              pm.playMusicUrl = undefined;
            }
            if (isEphemeralSelfHostedLoopbackUrl(pm.picUrl)) {
              pm.picUrl = '';
            }
            if (pm.al && typeof pm.al === 'object' && isEphemeralSelfHostedLoopbackUrl(pm.al.picUrl)) {
              pm.al = { ...pm.al, picUrl: '' };
            }
            if (pm.selfHostedTrack) {
              const cleanMeta = sanitizeSelfHostedTrackMeta(pm.selfHostedTrack);
              pm.selfHostedTrack = cleanMeta;
            }
            safeState.playMusic = pm;
          }
          return JSON.stringify(safeState);
        },
        deserialize: (raw: string) => JSON.parse(raw)
      }
    }
  }
);
