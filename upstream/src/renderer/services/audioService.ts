import { Howl, Howler } from 'howler';

import type { AudioOutputDevice } from '@/types/audio';
import type { SongResult } from '@/types/music';
import { isElectron } from '@/utils'; // 导入isElectron常量
import {
  acknowledgeNativeFavoriteAction,
  consumePendingNativeFavoriteActions,
  getNativeCapabilities,
  isAndroid,
  isLocalFavoriteSupportedSong,
  NativeHowl,
  onAndroidEvent,
  syncNativeAudioEnhancement,
  syncNativeMediaFavoriteState
} from '@/utils/androidBridge';
import { isAutoplayBlockedError } from '@/utils/launchPolicy';
import { isTruncatedAudioDuration } from '@/utils/audioPreview';
import { isOfflineQuietError, notifyPlaybackBufferingRetry } from '@/utils/playbackFeedback';
import { showBottomToast } from '@/utils/shortcutToast';
import { createDesktopAudioGuard, prepareDesktopAudio } from './desktopAudio';

export const isPlaybackCancelledError = (err: unknown): boolean =>
  Boolean((err as any)?.isCancelled || (err as any)?.name === 'PlaybackCancelledError');

const createPlaybackCancelledError = (): Error => {
  const err = new Error('Playback request cancelled');
  err.name = 'PlaybackCancelledError';
  (err as any).isCancelled = true;
  return err;
};

class AudioService {
  private currentSound: Howl | null = null;
  private pendingSound: Howl | null = null;

  private currentTrack: SongResult | null = null;

  private context: AudioContext | null = null;

  private filters: BiquadFilterNode[] = [];

  private source: MediaElementAudioSourceNode | null = null;

  private gainNode: GainNode | null = null;

  private bypass = false;

  private playbackRate = 1.0; // 添加播放速度属性

  private crossfadeEnabled = false;
  private crossfadeDurationSec = 1.5;
  private volumeNormalizationEnabled = false;

  private currentSinkId: string = 'default';

  private readonly desktopAudioGuard = isElectron ? createDesktopAudioGuard(Howler) : null;
  private monitoredContext: AudioContext | null = null;

  // 预设的 EQ 频段
  private readonly frequencies = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

  // 默认的 EQ 设置
  private defaultEQSettings: { [key: string]: number } = {
    '31': 0,
    '62': 0,
    '125': 0,
    '250': 0,
    '500': 0,
    '1000': 0,
    '2000': 0,
    '4000': 0,
    '8000': 0,
    '16000': 0
  };

  private retryCount = 0;

  private seekLock = false;

  private seekDebounceTimer: NodeJS.Timeout | null = null;

  // 添加操作锁防止并发操作
  private operationLock = false;
  private operationLockTimer: NodeJS.Timeout | null = null;
  private operationLockTimeout = 5000; // 5秒超时
  private operationLockStartTime: number = 0;
  private operationLockId: string = '';
  private favoriteToggleInFlight = false;
  private favoriteDrainInFlight = false;
  private favoriteDrainPending = false;
  private playGeneration = 0;
  private pendingRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingNativeLoadCancel: ((options?: { explicitStop?: boolean }) => void) | null = null;

  constructor() {
    if (isAndroid()) {
      onAndroidEvent('media-control', (_, cmd: string) => {
        if (cmd === 'nexttrack' || cmd === 'previoustrack') {
          this.emit(cmd);
        } else if (cmd === 'toggle_favorite') {
          void this.handleNativeToggleFavorite();
        }
      });
      onAndroidEvent('media-favorite-pending', () => {
        void this.drainPendingNativeFavoriteActions();
      });
    } else if ('mediaSession' in navigator) {
      this.initMediaSession();
    }
    // 从本地存储加载 EQ 开关状态（首次安装默认关闭 EQ，直出原声）
    const bypassState = localStorage.getItem('eqBypass');
    this.bypass = bypassState !== null ? JSON.parse(bypassState) : true;

    // 恢复切歌淡入淡出与响度平滑设置并同步给原生端
    try {
      const savedSettings = JSON.parse(localStorage.getItem('appSettings') || '{}');
      this.setAudioEnhancement({
        crossfadeEnabled: Boolean(savedSettings?.crossfadeEnabled),
        crossfadeDurationSec: Number(savedSettings?.crossfadeDurationSec) || 1.5,
        volumeNormalizationEnabled: Boolean(savedSettings?.volumeNormalizationEnabled)
      });
    } catch {
      // ignore
    }

    // 页面加载时立即强制重置操作锁
    this.forceResetOperationLock();

    // 添加页面卸载事件，确保离开页面时清除锁
    window.addEventListener('beforeunload', () => {
      this.forceResetOperationLock();
    });
  }

  private initMediaSession() {
    navigator.mediaSession.setActionHandler('play', () => {
      this.currentSound?.play();
    });

    navigator.mediaSession.setActionHandler('pause', () => {
      this.currentSound?.pause();
    });

    navigator.mediaSession.setActionHandler('stop', () => {
      this.stop();
    });

    navigator.mediaSession.setActionHandler('seekto', (event) => {
      if (event.seekTime && this.currentSound) {
        // this.currentSound.seek(event.seekTime);
        this.seek(event.seekTime);
      }
    });

    navigator.mediaSession.setActionHandler('seekbackward', (event) => {
      if (this.currentSound) {
        const currentTime = this.currentSound.seek() as number;
        this.seek(currentTime - (event.seekOffset || 10));
      }
    });

    navigator.mediaSession.setActionHandler('seekforward', (event) => {
      if (this.currentSound) {
        const currentTime = this.currentSound.seek() as number;
        this.seek(currentTime + (event.seekOffset || 10));
      }
    });

    navigator.mediaSession.setActionHandler('previoustrack', () => {
      // 这里需要通过回调通知外部
      this.emit('previoustrack');
    });

    navigator.mediaSession.setActionHandler('nexttrack', () => {
      // 这里需要通过回调通知外部
      this.emit('nexttrack');
    });
  }

  private updateMediaSessionMetadata(track: SongResult) {
    try {
      if (!('mediaSession' in navigator)) return;

      const artists = track.ar
        ? track.ar.map((a) => a.name)
        : track.song?.artists?.map((a) => a.name);
      const album = track.al ? track.al.name : track.song?.album?.name;
      // Chromium 不接受 file: 封面，内嵌图片或带签名的 URL 也不能追加缩放参数。
      const artwork = /^(https?:|data:image\/|blob:)/i.test(track.picUrl || '')
        ? [{ src: track.picUrl }]
        : [];
      const metadata = {
        title: track.name || '',
        artist: artists ? artists.join(',') : '',
        album: album || '',
        artwork
      };

      navigator.mediaSession.metadata = new window.MediaMetadata(metadata);
    } catch (error) {
      console.error('更新媒体会话元数据时出错:', error);
    }
  }

  private updateMediaSessionState(isPlaying: boolean) {
    if (!('mediaSession' in navigator)) return;

    navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';
    this.updateMediaSessionPositionState();
  }

  private updateMediaSessionPositionState() {
    try {
      if (!this.currentSound || !('mediaSession' in navigator)) return;
      if ('setPositionState' in navigator.mediaSession) {
        navigator.mediaSession.setPositionState({
          duration: this.currentSound.duration(),
          playbackRate: this.playbackRate,
          position: this.currentSound.seek() as number
        });
      }
    } catch (error) {
      console.error('更新媒体会话位置状态时出错:', error);
    }
  }

  // 事件处理相关
  private callbacks: { [key: string]: Function[] } = {};

  private emit(event: string, ...args: any[]) {
    const eventCallbacks = this.callbacks[event];
    if (eventCallbacks) {
      eventCallbacks.forEach((callback) => callback(...args));
    }
  }

  on(event: string, callback: Function) {
    if (!this.callbacks[event]) {
      this.callbacks[event] = [];
    }
    this.callbacks[event].push(callback);
  }

  off(event: string, callback: Function) {
    const eventCallbacks = this.callbacks[event];
    if (eventCallbacks) {
      this.callbacks[event] = eventCallbacks.filter((cb) => cb !== callback);
    }
  }

  // EQ 相关方法
  public isEQEnabled(): boolean {
    if (isAndroid() && !getNativeCapabilities().supportsEq) {
      return false;
    }
    return !this.bypass;
  }

  public setEQEnabled(enabled: boolean) {
    if (isAndroid() && !getNativeCapabilities().supportsEq) {
      return;
    }
    this.bypass = !enabled;
    localStorage.setItem('eqBypass', JSON.stringify(this.bypass));

    if (isAndroid()) {
      window.AlgerAndroid?.eqSetEnabled(enabled);
      if (enabled) {
        const saved = this.loadEQSettings();
        Object.entries(saved).forEach(([freq, gain]) => {
          window.AlgerAndroid?.eqSetBandGain(Number(freq), Number(gain) || 0);
        });
      }
      return;
    }

    if (this.source && this.gainNode && this.context) {
      this.applyBypassState();
    }
  }

  public setEQFrequencyGain(frequency: string, gain: number) {
    if (isAndroid()) {
      if (!getNativeCapabilities().supportsEq) return;
      window.AlgerAndroid?.eqSetBandGain(Number(frequency), gain);
      this.saveEQSettings(frequency, gain);
      return;
    }
    const filterIndex = this.frequencies.findIndex((f) => f.toString() === frequency);
    if (filterIndex !== -1 && this.filters[filterIndex]) {
      this.filters[filterIndex].gain.setValueAtTime(gain, this.context?.currentTime || 0);
      this.saveEQSettings(frequency, gain);
    }
  }

  public resetEQ() {
    if (isAndroid()) {
      if (!getNativeCapabilities().supportsEq) return;
      window.AlgerAndroid?.eqReset();
      localStorage.removeItem('eqSettings');
      return;
    }
    this.filters.forEach((filter) => {
      filter.gain.setValueAtTime(0, this.context?.currentTime || 0);
    });
    localStorage.removeItem('eqSettings');
  }

  public getAllEQSettings(): { [key: string]: number } {
    return this.loadEQSettings();
  }

  private saveEQSettings(frequency: string, gain: number) {
    const settings = this.loadEQSettings();
    settings[frequency] = gain;
    localStorage.setItem('eqSettings', JSON.stringify(settings));
  }

  private loadEQSettings(): { [key: string]: number } {
    const savedSettings = localStorage.getItem('eqSettings');
    return savedSettings ? JSON.parse(savedSettings) : { ...this.defaultEQSettings };
  }

  private async disposeEQ(keepContext = false) {
    try {
      // 清理音频节点连接
      if (this.source) {
        this.source.disconnect();
        this.source = null;
      }

      // 清理滤波器
      this.filters.forEach((filter) => {
        try {
          filter.disconnect();
        } catch (e) {
          console.warn('清理滤波器时出错:', e);
        }
      });
      this.filters = [];

      // 清理增益节点
      if (this.gainNode) {
        this.gainNode.disconnect();
        this.gainNode = null;
      }

      // 如果不需要保持上下文，则关闭它
      if (!keepContext && this.context) {
        try {
          const context = this.context;
          this.context = null;
          this.detachContextMonitor();
          this.desktopAudioGuard?.release();
          await context.close();
        } catch (e) {
          console.warn('关闭音频上下文时出错:', e);
        }
      }
    } catch (error) {
      console.error('清理EQ资源时出错:', error);
    }
  }

  private async setupEQ(sound: Howl) {
    try {
      if (!isElectron) {
        console.log('Web环境中跳过EQ设置，避免CORS问题');
        this.bypass = true;
        return;
      }
      const howl = sound as any;

      const audioNode = howl._sounds?.[0]?._node;

      if (!audioNode || !(audioNode instanceof HTMLMediaElement)) {
        if (this.retryCount < 3) {
          console.warn('等待音频节点初始化，重试次数:', this.retryCount + 1);
          await new Promise((resolve) => setTimeout(resolve, 100));
          this.retryCount++;
          return await this.setupEQ(sound);
        }
        throw new Error('无法获取音频节点，请重试');
      }

      this.retryCount = 0;

      // 确保使用 Howler 的音频上下文
      this.context = Howler.ctx as AudioContext;

      if (!this.context || this.context.state === 'closed') {
        Howler.ctx = new AudioContext();
        this.context = Howler.ctx;
        Howler.masterGain = this.context.createGain();
        Howler.masterGain.connect(this.context.destination);
      }

      if (this.context.state === 'suspended') {
        await this.context.resume();
      }

      // 设置 AudioContext 状态监控
      this.setupContextStateMonitoring();

      // 恢复保存的音频输出设备
      this.restoreSavedAudioDevice();

      // 清理现有连接
      await this.disposeEQ(true);

      try {
        // 检查节点是否已经有源
        const existingSource = (audioNode as any).source as MediaElementAudioSourceNode;
        if (existingSource?.context === this.context) {
          console.log('复用现有音频源节点');
          this.source = existingSource;
        } else {
          // 创建新的源节点
          console.log('创建新的音频源节点');
          this.source = this.context.createMediaElementSource(audioNode);
          (audioNode as any).source = this.source;
        }
      } catch (e) {
        console.error('创建音频源节点失败:', e);
        throw e;
      }

      // 创建增益节点
      this.gainNode = this.context.createGain();

      // 创建滤波器
      this.filters = this.frequencies.map((freq) => {
        const filter = this.context!.createBiquadFilter();
        filter.type = 'peaking';
        filter.frequency.value = freq;
        filter.Q.value = 1;
        filter.gain.value = this.loadEQSettings()[freq.toString()] || 0;
        return filter;
      });

      // 应用EQ状态
      this.applyBypassState();

      // 从 localStorage 应用音量到增益节点
      const savedVolume = localStorage.getItem('volume');
      if (savedVolume) {
        this.applyVolume(parseFloat(savedVolume));
      } else {
        this.applyVolume(1);
      }

      console.log('EQ initialization successful');
    } catch (error) {
      console.error('EQ initialization failed:', error);
      await this.disposeEQ();
      throw error;
    }
  }

  private applyBypassState() {
    if (!this.source || !this.gainNode || !this.context) return;

    try {
      // 断开所有现有连接（捕获已断开的错误）
      try {
        this.source.disconnect();
      } catch {
        /* already disconnected */
      }
      this.filters.forEach((filter) => {
        try {
          filter.disconnect();
        } catch {
          /* already disconnected */
        }
      });
      try {
        this.gainNode.disconnect();
      } catch {
        /* already disconnected */
      }

      if (this.bypass) {
        // EQ被禁用时，直接连接到输出
        this.source.connect(this.gainNode);
        this.gainNode.connect(this.context.destination);
      } else {
        // EQ启用时，通过滤波器链连接
        this.source.connect(this.filters[0]);
        this.filters.forEach((filter, index) => {
          if (index < this.filters.length - 1) {
            filter.connect(this.filters[index + 1]);
          }
        });
        this.filters[this.filters.length - 1].connect(this.gainNode);
        this.gainNode.connect(this.context.destination);
      }
    } catch (error) {
      console.error('Error applying EQ state, attempting fallback:', error);
      // Fallback: connect source directly to destination
      try {
        if (this.source && this.context) {
          this.source.connect(this.context.destination);
          console.log('Fallback: connected source directly to destination');
        }
      } catch (fallbackError) {
        console.error('Fallback connection also failed:', fallbackError);
        this.emit('audio_error', { type: 'graph_disconnected', error: fallbackError });
      }
    }
  }

  // 设置操作锁，带超时自动释放
  private setOperationLock(): boolean {
    // 生成唯一的锁ID
    const lockId = Date.now().toString() + Math.random().toString(36).substring(2, 9);

    // 如果锁已经存在，检查是否超时
    if (this.operationLock) {
      const currentTime = Date.now();
      const lockDuration = currentTime - this.operationLockStartTime;

      // 如果锁持续时间超过2秒，直接强制重置
      if (lockDuration > 2000) {
        console.warn(`操作锁已激活 ${lockDuration}ms，超过安全阈值，强制重置`);
        this.forceResetOperationLock();
      } else {
        console.log(`操作锁激活中，持续时间 ${lockDuration}ms`);
        return false;
      }
    }

    this.operationLock = true;
    this.operationLockStartTime = Date.now();
    this.operationLockId = lockId;

    // 将锁信息存储到 localStorage（仅用于调试，实际不依赖此值）
    try {
      localStorage.setItem(
        'audioOperationLock',
        JSON.stringify({
          id: this.operationLockId,
          startTime: this.operationLockStartTime
        })
      );
    } catch (error) {
      console.error('存储操作锁信息失败:', error);
    }

    // 清除之前的定时器
    if (this.operationLockTimer) {
      clearTimeout(this.operationLockTimer);
    }

    // 设置超时自动释放锁
    this.operationLockTimer = setTimeout(() => {
      if (this.operationLockId !== lockId) return;
      console.warn('操作锁超时自动释放');
      this.releaseOperationLock();
    }, this.operationLockTimeout);

    return true;
  }

  public hasOperationLock(): boolean {
    return this.operationLock;
  }

  private releaseOwnedOperationLock(generation: number, lockId: string): void {
    if (generation === this.playGeneration && this.operationLockId === lockId) {
      this.releaseOperationLock();
    }
  }

  private cancelPendingNativeLoad(options?: { explicitStop?: boolean }): void {
    const cancel = this.pendingNativeLoadCancel;
    this.pendingNativeLoadCancel = null;
    cancel?.(options);
  }

  // 释放操作锁
  public releaseOperationLock(): void {
    this.operationLock = false;
    this.operationLockStartTime = 0;

    // 从 localStorage 中移除锁信息
    try {
      localStorage.removeItem('audioOperationLock');
    } catch (error) {
      console.error('清除存储的操作锁信息失败:', error);
    }

    if (this.operationLockTimer) {
      clearTimeout(this.operationLockTimer);
      this.operationLockTimer = null;
    }
  }

  // 强制重置操作锁，用于特殊情况
  public forceResetOperationLock(): void {
    console.log('强制重置操作锁');
    this.operationLock = false;
    this.operationLockStartTime = 0;
    this.operationLockId = '';

    if (this.operationLockTimer) {
      clearTimeout(this.operationLockTimer);
      this.operationLockTimer = null;
    }

    // 清除存储的锁
    localStorage.removeItem('audioOperationLock');
  }

  private clearPendingRetryTimer(): void {
    if (this.pendingRetryTimer !== null) {
      clearTimeout(this.pendingRetryTimer);
      this.pendingRetryTimer = null;
    }
  }

  private getPersistedUserVolume(): number {
    try {
      const raw = localStorage.getItem('volume');
      if (raw === null || raw === '') return 1;
      const parsed = parseFloat(raw);
      return Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 1;
    } catch {
      return 1;
    }
  }

  private getEffectiveWebVolume(userVolume: number = this.getPersistedUserVolume()): number {
    const clamped = Math.max(0, Math.min(1, userVolume));
    const normFactor = this.volumeNormalizationEnabled ? 0.86 : 1.0;
    return Math.max(0, Math.min(1, clamped * normFactor));
  }

  // 播放控制相关
  public play(
    url: string,
    track: SongResult,
    isPlay: boolean = true,
    seekTime: number = 0,
    existingSound?: Howl,
    sourceSignal?: AbortSignal
  ): Promise<Howl> {
    if (isAndroid() && sourceSignal?.aborted) {
      return Promise.reject(createPlaybackCancelledError());
    }
    // 如果没有提供新的 URL 和 track，且当前有音频实例，则继续播放当前音频
    if (this.currentSound && !url && !track) {
      if (this.seekLock && this.seekDebounceTimer) {
        clearTimeout(this.seekDebounceTimer);
        this.seekLock = false;
      }
      this.currentSound.play();
      return Promise.resolve(this.currentSound);
    }

    // 新播放请求：强制重置旧锁，确保不会被遗留锁阻塞
    this.forceResetOperationLock();

    // 获取操作锁
    if (!this.setOperationLock()) {
      // 理论上不会到这里（刚刚 forceReset 过），但作为防御性编程
      console.warn('audioService: 获取操作锁失败，强制继续');
      this.forceResetOperationLock();
      this.setOperationLock();
    }

    // 如果没有提供必要的参数，返回错误
    if (!url || !track) {
      this.releaseOperationLock();
      return Promise.reject(new Error('缺少必要参数: url和track'));
    }

    const lockId = this.operationLockId;
    this.clearPendingRetryTimer();
    const generation = ++this.playGeneration;

    // Android 原生 Media3 ExoPlayer 后台播放路径
    if (isAndroid()) {
      return this.playNativeAndroid(url, track, isPlay, seekTime, generation, sourceSignal).finally(
        () => {
          this.releaseOwnedOperationLock(generation, lockId);
        }
      );
    }

    // 检查是否是同一首歌曲的无缝切换（Hot-Swap）
    const isHotSwap =
      this.currentTrack && track && this.currentTrack.id === track.id && this.currentSound;

    if (isHotSwap) {
      console.log('audioService: 检测到同一首歌曲的源切换，启用无缝切换模式');
    }

    return new Promise<Howl>((resolve, reject) => {
      let retryCount = 0;
      const maxRetries = 1;

      // 如果有正在加载的 pendingSound，先清理掉
      if (this.pendingSound) {
        console.log('audioService: 清理正在加载的 pendingSound');
        this.pendingSound.unload();
        this.pendingSound = null;
      }

      const tryPlay = async () => {
        try {
          if (generation !== this.playGeneration) {
            this.releaseOperationLock();
            reject(createPlaybackCancelledError());
            return;
          }

          console.log('audioService: 开始创建音频对象');

          // 确保 Howler 上下文已初始化
          if (!Howler.ctx) {
            console.log('audioService: 初始化 Howler 上下文');
            Howler.ctx = new (window.AudioContext || (window as any).webkitAudioContext)();
          }

          // 确保使用同一个音频上下文
          if (Howler.ctx.state === 'closed') {
            console.log('audioService: 重新创建音频上下文');
            Howler.ctx = new (window.AudioContext || (window as any).webkitAudioContext)();
            this.context = Howler.ctx;
            Howler.masterGain = this.context.createGain();
            Howler.masterGain.connect(this.context.destination);
            // 重新创建上下文后恢复输出设备
            this.restoreSavedAudioDevice();
          }

          // 恢复上下文状态（Web / Safari PWA 无用户手势时 resume 可能挂起，限时防阻塞）
          if (Howler.ctx.state === 'suspended') {
            console.log('audioService: 恢复暂停的音频上下文');
            await Promise.race([
              Howler.ctx.resume().catch(() => {}),
              new Promise((r) => setTimeout(r, 250))
            ]);
          }

          if (generation !== this.playGeneration) {
            this.releaseOperationLock();
            reject(createPlaybackCancelledError());
            return;
          }

          // 非热切换模式下，先停止并清理现有的音频实例
          if (!isHotSwap && this.currentSound) {
            console.log('audioService: 停止并清理现有的音频实例');
            // 确保任何进行中的seek操作被取消
            if (this.seekLock && this.seekDebounceTimer) {
              clearTimeout(this.seekDebounceTimer);
              this.seekLock = false;
            }
            this.desktopAudioGuard?.release();
            this.currentSound.stop();
            this.currentSound.unload();
            this.currentSound = null;
          }

          // 清理 EQ 但保持上下文 (热切换时暂时不清理，等切换完成后再处理)
          if (!isHotSwap) {
            console.log('audioService: 清理 EQ');
            await this.disposeEQ(true);
            if (generation !== this.playGeneration) {
              this.releaseOperationLock();
              reject(createPlaybackCancelledError());
              return;
            }
          }

          // 如果不是热切换，立即更新 currentTrack
          if (!isHotSwap) {
            this.currentTrack = track;
          }

          let newSound: Howl;
          const initialHowlVolume = isElectron ? 1 : this.getEffectiveWebVolume();

          if (existingSound) {
            console.log('audioService: 使用预加载的 Howl 对象');
            newSound = existingSound;
            // Electron 端由 Howler/gainNode 统一控制，Web/PWA 按用户持久化音量与归一化比例设置
            newSound.volume(initialHowlVolume);
            newSound.rate(this.playbackRate);
          } else {
            console.log('audioService: 创建新的 Howl 对象');
            newSound = new Howl({
              src: [url],
              html5: true,
              autoplay: false,
              volume: initialHowlVolume,
              rate: this.playbackRate,
              format: ['mp3', 'aac']
            });
            if (isElectron) prepareDesktopAudio(newSound);
          }

          // 统一设置事件处理
          const setupEvents = () => {
            newSound.off('loaderror');
            newSound.off('playerror');
            newSound.off('load');

            newSound.on('loaderror', (_, error) => {
              this.emit('buffering', false);
              if (generation !== this.playGeneration) {
                try {
                  newSound.stop();
                  newSound.unload();
                } catch {
                  // ignore
                }
                if (this.pendingSound === newSound) this.pendingSound = null;
                this.releaseOperationLock();
                reject(createPlaybackCancelledError());
                return;
              }
              console.error('Audio load error:', error);
              this.emit('loaderror', { track, error });
              if (retryCount < maxRetries && !existingSound) {
                // 预加载的音频通常已经 loaded，不应重试
                retryCount++;
                console.log(`Retrying playback (${retryCount}/${maxRetries})...`);
                notifyPlaybackBufferingRetry(track?.name, {
                  isOffline: isOfflineQuietError(error)
                });
                this.clearPendingRetryTimer();
                this.pendingRetryTimer = setTimeout(() => {
                  this.pendingRetryTimer = null;
                  if (generation !== this.playGeneration) {
                    this.releaseOperationLock();
                    reject(createPlaybackCancelledError());
                    return;
                  }
                  void tryPlay();
                }, 1000 * retryCount);
              } else {
                this.emit('url_expired', track);
                this.releaseOperationLock();
                if (isHotSwap) this.pendingSound = null;
                reject(new Error('音频加载失败，请尝试切换其他歌曲'));
              }
            });

            newSound.on('playerror', (_, error) => {
              if (generation !== this.playGeneration) {
                this.emit('buffering', false);
                try {
                  newSound.stop();
                  newSound.unload();
                } catch {
                  // ignore
                }
                if (this.pendingSound === newSound) this.pendingSound = null;
                this.releaseOperationLock();
                reject(createPlaybackCancelledError());
                return;
              }
              // 网页版 / Safari PWA 自动播放被浏览器策略拦截（NotAllowedError）：静默停在待播态，绝不重试也不报错
              if (isAutoplayBlockedError(error)) {
                this.emit('buffering', false);
                console.info('[audioService] Autoplay blocked by browser policy, staying paused ready-to-play');
                try {
                  newSound.pause();
                } catch {
                  // ignore
                }
                this.releaseOperationLock();
                this.emit('autoplay_blocked', { track, error });
                resolve(newSound);
                return;
              }
              console.error('Audio play error:', error);
              this.emit('playerror', { track, error });
              if (retryCount < maxRetries) {
                retryCount++;
                console.log(`Retrying playback (${retryCount}/${maxRetries})...`);
                notifyPlaybackBufferingRetry(track?.name, {
                  isOffline: isOfflineQuietError(error)
                });
                this.clearPendingRetryTimer();
                this.pendingRetryTimer = setTimeout(() => {
                  this.pendingRetryTimer = null;
                  if (generation !== this.playGeneration) {
                    this.releaseOperationLock();
                    reject(createPlaybackCancelledError());
                    return;
                  }
                  void tryPlay();
                }, 1000 * retryCount);
              } else {
                this.emit('url_expired', track);
                this.releaseOperationLock();
                if (isHotSwap) this.pendingSound = null;
                reject(new Error('音频播放失败，请尝试切换其他歌曲'));
              }
            });

            const onLoaded = async () => {
              try {
                if (generation !== this.playGeneration) {
                  try {
                    newSound.stop();
                    newSound.unload();
                  } catch {
                    // ignore
                  }
                  if (this.pendingSound === newSound) this.pendingSound = null;
                  reject(createPlaybackCancelledError());
                  return;
                }

                // 部分 CDN 只返回提示音，直到解码才知道真实时长。让播放协调器继续尝试下一候选。
                if (
                  isElectron && !track.isPodcast && track.source !== 'local' &&
                  track.source !== 'bilibili' && !/^(?:dl_|local_)/.test(String(track.id)) &&
                  isTruncatedAudioDuration(
                    newSound.duration() * 1000,
                    Number(track.dt || track.duration || track.song?.duration || 0)
                  )
                ) {
                  if (this.currentSound === newSound) this.currentSound = null;
                  if (this.pendingSound === newSound) this.pendingSound = null;
                  newSound.unload();
                  this.emit('buffering', false);
                  reject(new Error('音频时长明显不足'));
                  return;
                }

                // 如果是热切换，现在执行切换逻辑
                if (isHotSwap) {
                  console.log('audioService: 执行无缝切换');
                  const previousSound = this.currentSound;

                  // 1. 获取当前播放进度或使用指定的 seekTime
                  let targetPos = 0;
                  if (seekTime > 0) {
                    // 如果有指定的 seekTime（如恢复播放进度），优先使用
                    targetPos = seekTime;
                    console.log(`audioService: 使用指定的 seekTime: ${seekTime}s`);
                  } else if (previousSound) {
                    // 否则同步当前进度
                    targetPos = previousSound.seek() as number;
                  }

                  // 2. 同步新音频进度
                  newSound.seek(targetPos);

                  // 3. 初始化新音频的 EQ
                  await this.disposeEQ(true);
                  await this.setupEQ(newSound);
                  if (generation !== this.playGeneration) {
                    try {
                      newSound.stop();
                      newSound.unload();
                    } catch {
                      // ignore
                    }
                    if (this.pendingSound === newSound) this.pendingSound = null;
                    reject(createPlaybackCancelledError());
                    return;
                  }

                  // 4. 先解绑旧实例并提升新实例为 currentSound，再触发播放，确保 play 回调命中新实例
                  if (previousSound) {
                    previousSound.off();
                  }
                  this.currentSound = newSound;
                  this.currentTrack = track;
                  this.pendingSound = null;

                  if (isPlay) {
                    newSound.play();
                  }

                  // 5. 停止并卸载旧音频
                  if (previousSound && previousSound !== newSound) {
                    previousSound.stop();
                    previousSound.unload();
                  }

                  console.log(`audioService: 无缝切换完成，进度同步至 ${targetPos}s`);
                } else {
                  // 普通加载逻辑
                  await this.setupEQ(newSound);
                  if (generation !== this.playGeneration) {
                    try {
                      newSound.stop();
                      newSound.unload();
                    } catch {
                      // ignore
                    }
                    reject(createPlaybackCancelledError());
                    return;
                  }
                  this.currentSound = newSound;
                }

                // 重新应用已保存的音量（结合响度平滑系数）
                this.applyVolume(this.getPersistedUserVolume());

                if (this.currentSound) {
                  try {
                    if (!isHotSwap && seekTime > 0) {
                      this.currentSound.seek(seekTime);
                    }

                    console.log('audioService: 音频加载成功，设置 EQ');
                    this.updateMediaSessionMetadata(track);
                    this.updateMediaSessionPositionState();
                    this.emit('buffering', false);
                    this.emit('load');

                    if (!isHotSwap) {
                      console.log('audioService: 音频完全初始化，isPlay =', isPlay);
                      if (isPlay) {
                        console.log('audioService: 开始播放');
                        try {
                          this.currentSound.play();
                        } catch (playErr) {
                          if (isAutoplayBlockedError(playErr)) {
                            console.info('[audioService] Synchronous autoplay blocked, staying paused');
                            this.emit('autoplay_blocked', { track, error: playErr });
                          } else {
                            throw playErr;
                          }
                        }
                      }
                    }

                    resolve(this.currentSound);
                  } catch (error) {
                    console.error('Audio initialization failed:', error);
                    reject(error);
                  }
                }
              } catch (error) {
                console.error('Audio initialization failed:', error);
                reject(error);
              }
            };

            if (newSound.state() === 'loaded') {
              onLoaded();
            } else {
              newSound.once('load', onLoaded);
            }
          };

          if (isHotSwap) {
            this.pendingSound = newSound;
          } else {
            this.currentSound = newSound;
          }

          // 设置音频事件监听 (play, pause, end, seek)
          const soundInstance = newSound;
          if (soundInstance) {
            // 清除旧的监听器以防重复
            soundInstance.off('play');
            soundInstance.off('pause');
            soundInstance.off('end');
            soundInstance.off('seek');

            soundInstance.on('play', () => {
              if (this.currentSound === soundInstance) {
                if (this.context && this.source) {
                  this.desktopAudioGuard?.start();
                  void this.resumeDesktopContext();
                }
                if (!isAndroid() && !this.gainNode) {
                  const targetVol = this.getEffectiveWebVolume();
                  if (this.crossfadeEnabled && this.crossfadeDurationSec > 0 && targetVol > 0.02) {
                    const fadeMs = Math.round(this.crossfadeDurationSec * 1000);
                    soundInstance.volume(0.02);
                    soundInstance.fade(0.02, targetVol, fadeMs);
                  } else {
                    soundInstance.volume(targetVol);
                  }
                }
                this.updateMediaSessionState(true);
                this.emit('play');
              }
            });

            soundInstance.on('pause', () => {
              if (this.currentSound === soundInstance) {
                this.desktopAudioGuard?.release();
                this.updateMediaSessionState(false);
                this.emit('pause');
              }
            });

            soundInstance.on('end', () => {
              if (this.currentSound === soundInstance) {
                this.desktopAudioGuard?.release();
                this.emit('end');
              }
            });

            soundInstance.on('seek', () => {
              if (this.currentSound === soundInstance) {
                this.updateMediaSessionPositionState();
                this.emit('seek');
              }
            });
          }
          // 预加载的音频会同步进入 onLoaded，先完成实例登记再校验。
          setupEvents();
        } catch (error) {
          console.error('Error creating audio instance:', error);
          this.releaseOperationLock();
          reject(error);
        }
      };

      void tryPlay();
    }).finally(() => {
      // 无论成功或失败都解除操作锁
      this.releaseOperationLock();
    });
  }

  public setAudioEnhancement(config: {
    crossfadeEnabled: boolean;
    crossfadeDurationSec: number;
    volumeNormalizationEnabled: boolean;
  }) {
    this.crossfadeEnabled = Boolean(config.crossfadeEnabled);
    this.crossfadeDurationSec = Math.max(0, Math.min(3, Number(config.crossfadeDurationSec) || 0));
    this.volumeNormalizationEnabled = Boolean(config.volumeNormalizationEnabled);

    if (isAndroid()) {
      syncNativeAudioEnhancement({
        crossfadeEnabled: this.crossfadeEnabled,
        crossfadeDurationSec: this.crossfadeDurationSec,
        volumeNormalizationEnabled: this.volumeNormalizationEnabled
      });
    } else {
      const effectiveVol = this.getEffectiveWebVolume();
      if (this.gainNode && this.context) {
        this.gainNode.gain.cancelScheduledValues(this.context.currentTime);
        this.gainNode.gain.setValueAtTime(effectiveVol, this.context.currentTime);
      } else if (this.currentSound) {
        this.currentSound.volume(effectiveVol);
      }
    }
  }

  private playNativeAndroid(
    url: string,
    track: SongResult,
    isPlay: boolean,
    seekTime: number,
    generation: number,
    sourceSignal?: AbortSignal
  ): Promise<Howl> {
    return new Promise<Howl>((resolve, reject) => {
      let settled = false;
      let nativeSound: NativeHowl | null = null;
      let cancelPending: ((options?: { explicitStop?: boolean }) => void) | null = null;
      const onAbort = () => {
        cancelPending?.();
      };
      const cleanupPending = () => {
        sourceSignal?.removeEventListener('abort', onAbort);
        if (cancelPending && this.pendingNativeLoadCancel === cancelPending) {
          this.pendingNativeLoadCancel = null;
        }
      };
      const finishResolve = () => {
        if (settled) return;
        settled = true;
        cleanupPending();
        resolve(nativeSound as unknown as Howl);
      };
      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanupPending();
        reject(err);
      };

      try {
        if (generation !== this.playGeneration || sourceSignal?.aborted) {
          finishReject(createPlaybackCancelledError());
          return;
        }

        // 先让上一条仍悬置的原生装载 Promise 以取消态收尾，不向共享播放器发送全局 audioStop。
        this.cancelPendingNativeLoad();

        if (this.currentSound) {
          try {
            this.currentSound.off();
          } catch {
            // ignore
          }
        }

        if (isPlay) {
          this.emit('buffering', true);
        }

        this.currentTrack = track;
        const initialVol = this.getPersistedUserVolume();

        // 仅在平台声明支持硬件 EQ 时预先同步 EQ 状态，避免 iOS 等不支持端发起无效桥接调用
        if (getNativeCapabilities().supportsEq) {
          const eqEnabled = !this.bypass;
          window.AlgerAndroid?.eqSetEnabled(eqEnabled);
          if (eqEnabled) {
            const saved = this.loadEQSettings();
            Object.entries(saved).forEach(([freq, gain]) => {
              window.AlgerAndroid?.eqSetBandGain(Number(freq), Number(gain) || 0);
            });
          }
        }

        nativeSound = new NativeHowl({
          src: [url],
          track,
          autoplay: isPlay,
          deferLoad: true,
          coordinatedStartup: Boolean(sourceSignal),
          seekTime: seekTime > 0 ? seekTime : 0,
          volume: initialVol,
          rate: this.playbackRate
        });

        this.currentSound = nativeSound as unknown as Howl;

        cancelPending = (options?: { explicitStop?: boolean }) => {
          if (settled) return;
          const pausedStartup = Boolean(nativeSound?.startupPaused && !options?.explicitStop);
          // 显式 stop() 交由随后的 currentSound.stop()/unload() 发送 audioStop（兼容旧桥及原生已 READY 尚未回调场景），
          // 绝不先调用 cancelPendingLoad() 清空 activeNativeHowl；切歌/接管/超时取消则仅按实例撤销挂起装载。
          // 用户在起播确认前主动暂停时保留原生已准备的暂停态实例，仅结束本次起播确认 Promise。
          if (!pausedStartup) {
            try {
              nativeSound?.off();
            } catch {
              // ignore
            }
            if (!options?.explicitStop) {
              try {
                nativeSound?.cancelPendingLoad();
              } catch {
                // ignore
              }
            }
          }
          const err = createPlaybackCancelledError();
          if (pausedStartup) {
            (err as any).pausedDuringStartup = true;
          }
          finishReject(err);
        };
        this.pendingNativeLoadCancel = cancelPending;
        sourceSignal?.addEventListener('abort', onAbort, { once: true });

        this.bindNativeSoundEvents(nativeSound, track, finishReject, generation);

        const rejectStartupPaused = () => {
          if (settled || !sourceSignal) return;
          this.emit('buffering', false);
          const err = createPlaybackCancelledError();
          (err as any).pausedDuringStartup = true;
          finishReject(err);
        };
        nativeSound.once('startup-paused', rejectStartupPaused);
        if (sourceSignal) {
          nativeSound.once('pause', rejectStartupPaused);
        }

        nativeSound.once('load', () => {
          if (
            settled ||
            sourceSignal?.aborted ||
            generation !== this.playGeneration ||
            (this.currentSound as any) !== nativeSound
          ) {
            finishReject(createPlaybackCancelledError());
            return;
          }
          this.emit('buffering', false);
          this.emit('load');
          finishResolve();
        });

        // 先绑定事件再触发原生加载，避免空 URL / 桥接同步报错时丢失 loaderror 导致 Promise 永久挂起
        nativeSound.activateAndLoad(isPlay);
      } catch (e: any) {
        this.emit('buffering', false);
        finishReject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  private bindNativeSoundEvents(
    nativeSound: NativeHowl,
    track: SongResult,
    onErrorReject?: (err: Error) => void,
    generation?: number
  ): void {
    const isActive = () =>
      (this.currentSound as any) === nativeSound &&
      (generation === undefined || generation === this.playGeneration);

    nativeSound.on('recovering', () => {
      if (isActive()) this.emit('recovering', track);
    });
    nativeSound.on('buffering', (_id: any, buffering: boolean) => {
      if (isActive()) {
        this.emit('buffering', Boolean(buffering));
      }
    });

    nativeSound.on('loaderror', (_id: any, error: any) => {
      if (!isActive()) {
        onErrorReject?.(createPlaybackCancelledError());
        return;
      }
      if (nativeSound.awaitingReplacement && onErrorReject) {
        // The existing request still owns the fallback. Do not launch a second url_expired retry.
        this.emit('buffering', true);
        onErrorReject(new Error('Native startup interrupted'));
        return;
      }
      this.emit('buffering', false);
      this.emit('loaderror', { track, error });
      this.emit('url_expired', track);
      onErrorReject?.(new Error(typeof error === 'string' ? error : '音频加载失败'));
    });

    nativeSound.on('playerror', (_id: any, error: any) => {
      if (!isActive()) {
        onErrorReject?.(createPlaybackCancelledError());
        return;
      }
      this.emit('buffering', false);
      this.emit('playerror', { track, error });
      this.emit('url_expired', track);
      onErrorReject?.(new Error(typeof error === 'string' ? error : '音频播放失败'));
    });

    nativeSound.on('recovery-failed', (_id: number, reason: string, wasLoaded: boolean) => {
      if (!isActive()) return;
      this.emit('buffering', false);
      this.emit('recovery-failed', reason);
      this.emit('pause');
      if (wasLoaded) showBottomToast(reason || '音频恢复失败，已暂停');
      else onErrorReject?.(new Error(reason || '音频恢复失败'));
    });

    nativeSound.on('play', () => {
      if (isActive()) {
        this.emit('buffering', false);
        this.emit('play');
      }
    });

    nativeSound.on('pause', () => {
      if (isActive()) {
        this.emit('buffering', false);
        this.emit('pause');
      }
    });

    nativeSound.on('end', () => {
      if (isActive()) {
        this.emit('buffering', false);
        this.emit('end');
      }
    });

    nativeSound.on('seek', () => {
      if (isActive()) {
        this.emit('seek');
      }
    });
    nativeSound.on('seek-ready', (_id: number, position: number, target: number) => {
      if (isActive()) {
        this.emit('seek-ready', position, target);
      }
    });
  }

  /**
   * 当 Android 后台原生服务自动切到下一首时，无缝接管当前正在播放的 ExoPlayer 实例（不中断播放）
   */
  public attachNativeAndroidTrack(
    payload: {
      instanceId: number;
      url: string;
      position?: number;
      duration?: number;
      playing?: boolean;
    },
    track: SongResult
  ): Howl {
    this.clearPendingRetryTimer();
    this.cancelPendingNativeLoad();
    ++this.playGeneration;

    if (this.currentSound) {
      try {
        this.currentSound.off();
      } catch {
        // ignore
      }
    }

    this.currentTrack = track;
    const initialVol = this.getPersistedUserVolume();

    const nativeSound = new NativeHowl({
      src: [payload.url || ''],
      track,
      volume: initialVol,
      rate: this.playbackRate,
      attachOnly: true,
      fixedInstanceId: payload.instanceId,
      initialPosition: typeof payload.position === 'number' ? payload.position : 0,
      initialDuration:
        typeof payload.duration === 'number' &&
        Number.isFinite(payload.duration) &&
        payload.duration > 0
          ? payload.duration
          : 0,
      initialPlaying: payload.playing !== false
    });

    this.currentSound = nativeSound as unknown as Howl;
    this.bindNativeSoundEvents(nativeSound, track);
    this.emit('load');
    if (payload.playing !== false) {
      this.emit('play');
    }
    this.emit('seek');
    return this.currentSound;
  }

  getCurrentSound() {
    return this.currentSound;
  }

  getCurrentTrack() {
    return this.currentTrack;
  }

  stop() {
    this.clearPendingRetryTimer();
    this.cancelPendingNativeLoad({ explicitStop: true });
    ++this.playGeneration;
    // 强制重置操作锁并继续执行
    this.forceResetOperationLock();

    try {
      if (this.currentSound) {
        try {
          // 确保任何进行中的seek操作被取消
          if (this.seekLock && this.seekDebounceTimer) {
            clearTimeout(this.seekDebounceTimer);
            this.seekLock = false;
          }
          this.currentSound.stop();
          this.currentSound.unload();
        } catch (error) {
          console.error('停止音频失败:', error);
        }
        this.currentSound = null;
      }

      this.currentTrack = null;
      if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'none';
      }
      this.disposeEQ();
    } catch (error) {
      console.error('停止音频时发生错误:', error);
    }
  }

  setVolume(volume: number) {
    this.applyVolume(volume);
  }

  seek(time: number) {
    // 直接强制重置操作锁
    this.forceResetOperationLock();

    if (this.currentSound) {
      try {
        this.emit('seek_start', time);
        // 直接执行seek操作
        this.currentSound.seek(time);
        if (!isAndroid()) {
          // 非 Android 端立即触发 seek 事件；Android 端由原生 ExoPlayer 完成定位后回传真实位置
          this.updateMediaSessionPositionState();
          this.emit('seek', time);
        }
      } catch (error) {
        console.error('Seek操作失败:', error);
      }
    }
  }

  pause() {
    this.forceResetOperationLock();

    if (this.currentSound) {
      try {
        // 确保任何进行中的seek操作被取消
        if (this.seekLock && this.seekDebounceTimer) {
          clearTimeout(this.seekDebounceTimer);
          this.seekLock = false;
        }
        this.currentSound.pause();
      } catch (error) {
        console.error('暂停音频失败:', error);
      }
    }
  }

  clearAllListeners() {
    this.callbacks = {};
  }

  public getCurrentPreset(): string | null {
    return localStorage.getItem('currentPreset');
  }

  public setCurrentPreset(preset: string): void {
    localStorage.setItem('currentPreset', preset);
  }

  // ==================== 音频输出设备管理 ====================

  /**
   * 获取可用的音频输出设备列表
   */
  public async getAudioOutputDevices(): Promise<AudioOutputDevice[]> {
    try {
      if (!isElectron) {
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          stream.getTracks().forEach((track) => track.stop());
        } catch {
          // Browser permission may already be available.
        }
      }

      const devices = await navigator.mediaDevices.enumerateDevices();
      const audioOutputs = devices.filter((d) => d.kind === 'audiooutput');

      return audioOutputs.map((device, index) => ({
        deviceId: device.deviceId,
        label: device.label || `Speaker ${index + 1}`,
        isDefault: device.deviceId === 'default' || device.deviceId === ''
      }));
    } catch (error) {
      console.error('枚举音频设备失败:', error);
      return [{ deviceId: 'default', label: 'Default', isDefault: true }];
    }
  }

  /**
   * 设置音频输出设备
   * 使用 AudioContext.setSinkId() 而不是 HTMLMediaElement.setSinkId()
   * 因为音频通过 MediaElementAudioSourceNode 进入 Web Audio 图后，
   * HTMLMediaElement.setSinkId() 不再生效
   */
  public async setAudioOutputDevice(deviceId: string): Promise<boolean> {
    try {
      if (isElectron && !this.context) {
        Howler.ctx ??= new AudioContext();
        this.context = Howler.ctx;
      }
      const context = this.context as (AudioContext & {
        setSinkId?: (id: string) => Promise<void>;
      }) | null;
      if (typeof context?.setSinkId === 'function') {
        await context.setSinkId(deviceId === 'default' ? '' : deviceId);
        this.currentSinkId = deviceId;
        localStorage.setItem('audioOutputDeviceId', deviceId);
        console.log('音频输出设备已切换:', deviceId);
        return true;
      } else {
        console.warn('AudioContext.setSinkId 不可用');
        return false;
      }
    } catch (error) {
      console.error('设置音频输出设备失败:', error);
      return false;
    }
  }

  /**
   * 获取当前输出设备ID
   */
  public getCurrentSinkId(): string {
    return this.currentSinkId;
  }

  /**
   * 恢复保存的音频输出设备设置
   */
  private async restoreSavedAudioDevice(): Promise<void> {
    const savedDeviceId = localStorage.getItem('audioOutputDeviceId');
    if (savedDeviceId && savedDeviceId !== 'default') {
      try {
        if (await this.setAudioOutputDevice(savedDeviceId)) return;
        await this.setAudioOutputDevice('default');
      } catch (error) {
        console.warn('恢复音频输出设备失败，回退到默认设备:', error);
        localStorage.removeItem('audioOutputDeviceId');
        this.currentSinkId = 'default';
      }
    }
  }

  /**
   * 设置 AudioContext 状态监控
   * 监听上下文状态变化，自动恢复 suspended 状态
   */
  private setupContextStateMonitoring() {
    if (this.monitoredContext === this.context) return;
    this.detachContextMonitor();
    this.monitoredContext = this.context;
    this.monitoredContext?.addEventListener('statechange', this.onContextStateChange);
  }

  private detachContextMonitor() {
    this.monitoredContext?.removeEventListener('statechange', this.onContextStateChange);
    this.monitoredContext = null;
  }

  private readonly onContextStateChange = () => {
    if (this.monitoredContext !== this.context) return;
    if (this.context?.state === 'closed') {
      this.desktopAudioGuard?.release();
      this.emit('audio_error', { type: 'context_closed' });
      return;
    }
    void this.resumeDesktopContext();
  };

  private async resumeDesktopContext() {
    const context = this.context;
    if (context?.state !== 'suspended' || !this.currentSound?.playing()) return;
    try {
      await context.resume();
    } catch (error) {
      if (this.context === context && this.currentSound?.playing()) {
        this.emit('audio_error', { type: 'context_suspended', error });
      }
    }
  }

  /**
   * 验证音频图是否正确连接
   * 用于检测音频播放前的图状态
   */
  // 检查音频图是否连接（调试用，保留供 EQ 诊断）
  // @ts-ignore 保留供调试使用
  private isAudioGraphConnected(): boolean {
    if (!this.context || !this.gainNode || !this.source) {
      return false;
    }

    try {
      // 检查 context 是否运行
      if (this.context.state !== 'running') {
        console.warn('AudioContext is not running, state:', this.context.state);
        return false;
      }

      // Web Audio API 不直接暴露连接状态，
      // 但我们可以验证节点存在且 context 有效
      return true;
    } catch (e) {
      console.error('Error checking audio graph:', e);
      return false;
    }
  }

  public setPlaybackRate(rate: number) {
    if (!this.currentSound) return;
    this.playbackRate = rate;

    if (isAndroid()) {
      this.currentSound.rate(rate);
      return;
    }

    // Howler 的 rate() 在 html5 模式下不生效
    this.currentSound.rate(rate);

    // 取出底层 HTMLAudioElement，改原生 playbackRate
    const sounds = (this.currentSound as any)._sounds as any[];
    sounds?.forEach(({ _node }) => {
      if (_node instanceof HTMLAudioElement) {
        _node.playbackRate = rate;
      }
    });

    // 同步给 Media Session UI
    if ('mediaSession' in navigator && 'setPositionState' in navigator.mediaSession) {
      navigator.mediaSession.setPositionState({
        duration: this.currentSound.duration(),
        playbackRate: rate,
        position: this.currentSound.seek() as number
      });
    }
  }

  public getPlaybackRate(): number {
    return this.playbackRate;
  }

  // 新的音量调节方法
  private applyVolume(volume: number) {
    // 确保值在0到1之间
    const linearVolume = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 1));
    const outputVolume = isAndroid() ? linearVolume : this.getEffectiveWebVolume(linearVolume);

    // 将音量应用到所有相关节点
    if (this.gainNode && this.context) {
      // 立即设置音量
      this.gainNode.gain.cancelScheduledValues(this.context.currentTime);
      this.gainNode.gain.setValueAtTime(outputVolume, this.context.currentTime);
    } else {
      this.currentSound?.volume(outputVolume);
    }

    // 保存用户设置的原始音量
    try {
      localStorage.setItem('volume', linearVolume.toString());
    } catch {
      // ignore storage errors
    }

    console.log('Volume applied (linear):', linearVolume, 'effective:', outputVolume);
  }

  // 添加方法检查当前音频是否在加载状态
  isLoading(): boolean {
    if (!this.currentSound) return false;

    // 检查Howl对象的内部状态
    // 如果状态为1表示已经加载但未完成，状态为2表示正在加载
    const state = (this.currentSound as any)._state;
    // 如果操作锁激活也认为是加载状态
    return this.operationLock || state === 'loading' || state === 1;
  }

  // 检查音频是否真正在播放
  isActuallyPlaying(): boolean {
    if (!this.currentSound) return false;

    if (isAndroid()) {
      return Boolean(this.currentSound.playing());
    }

    try {
      // 核心判断：Howler API 是否报告正在播放 + 音频上下文是否正常
      // 注意：不再检查 isAudioGraphConnected()，因为 EQ 重建期间
      // source/gainNode 会暂时为 null，导致误判为未播放
      const isPlaying = this.currentSound.playing();
      const isLoading = this.isLoading();
      const contextRunning = Howler.ctx && Howler.ctx.state === 'running';

      return isPlaying && !isLoading && contextRunning;
    } catch (error) {
      console.error('检查播放状态出错:', error);
      return false;
    }
  }

  /**
   * 响应锁屏 / 通知栏媒体控制卡片的红心收藏按钮点击（与 App 内爱心复用同一条 favoriteStore 路径）：
   * - 外部曲目（ext_ 开头 ID）：走 addToFavorite(id, track) / removeFromFavorite(id)，保存收藏快照，只存本地与云同步，不调用 likeSong
   * - 网易云数字 ID：先写本地收藏，已登录网易云时再调用 likeSong；未登录时不拒绝、不弹登录提示，本地收藏照常生效
   * - 真正的本地文件歌曲（local_ / source=local / 本地扫描文件）：提示暂不支持并保持原生空心状态
   */
  public async handleNativeToggleFavorite(): Promise<void> {
    if (this.favoriteToggleInFlight) return;
    this.favoriteToggleInFlight = true;
    try {
      const [{ usePlayerStore }, { useFavoriteStore }] = await Promise.all([
        import('@/store/modules/player'),
        import('@/store/modules/favorite')
      ]);

      const playerStore = usePlayerStore();
      const favoriteStore = useFavoriteStore();

      const song = playerStore.playMusic?.id ? playerStore.playMusic : this.currentTrack;
      if (!song || song.id === undefined || song.id === null || String(song.id).trim() === '') {
        syncNativeMediaFavoriteState('', false);
        return;
      }

      const songIdStr = String(song.id);
      if (!isLocalFavoriteSupportedSong(song)) {
        syncNativeMediaFavoriteState(songIdStr, false);
        showBottomToast('本地文件歌曲暂不支持收藏');
        return;
      }

      const wasFavorite = Boolean(favoriteStore.isFavorite(song.id, song));
      try {
        if (wasFavorite) {
          await favoriteStore.removeFromFavorite(song.id, song);
        } else {
          await favoriteStore.addToFavorite(song.id, song);
        }
        const nextFavorite = Boolean(favoriteStore.isFavorite(song.id, song));
        syncNativeMediaFavoriteState(songIdStr, nextFavorite);
        showBottomToast(nextFavorite ? '已添加到我喜欢的歌曲' : '已取消喜欢');
      } catch (error) {
        console.warn('[AudioService] Failed to toggle favorite from native media control:', error);
        const currentFavorite = Boolean(favoriteStore.isFavorite(song.id, song));
        syncNativeMediaFavoriteState(songIdStr, currentFavorite);
        if (!isOfflineQuietError(error)) {
          showBottomToast('收藏状态同步失败，请稍后重试');
        }
      }
    } finally {
      this.favoriteToggleInFlight = false;
    }
  }

  /**
   * 拉取并补齐原生通知栏/锁屏在后台或 WebView 未就绪期间产生的红心收藏动作，
   * 精确按原生队列记录的 songId 与目标 isFavorite 状态落盘并回传确认态，杜绝丢失与回弹。
   */
  public async drainPendingNativeFavoriteActions(): Promise<void> {
    if (!isAndroid()) return;
    if (this.favoriteDrainInFlight) {
      this.favoriteDrainPending = true;
      return;
    }
    this.favoriteDrainInFlight = true;
    try {
      do {
        this.favoriteDrainPending = false;
        const pendingActions = consumePendingNativeFavoriteActions();
        if (pendingActions.length === 0) break;

        const [{ usePlayerStore }, { useFavoriteStore }] = await Promise.all([
          import('@/store/modules/player'),
          import('@/store/modules/favorite')
        ]);
        const playerStore = usePlayerStore();
        const favoriteStore = useFavoriteStore();

        let historyList: SongResult[] = [];
        try {
          const { usePlayHistoryStore } = await import('@/store/modules/playHistory');
          historyList = usePlayHistoryStore().musicHistory || [];
        } catch {
          historyList = [];
        }

        const resolveTrackBySongId = (songId: string): SongResult => {
          if (playerStore.playMusic?.id !== undefined && String(playerStore.playMusic.id) === songId) {
            return playerStore.playMusic;
          }
          if (this.currentTrack?.id !== undefined && String(this.currentTrack.id) === songId) {
            return this.currentTrack;
          }
          const inQueue = Array.isArray(playerStore.playList)
            ? playerStore.playList.find((item: any) => String(item?.id) === songId)
            : undefined;
          if (inQueue) return inQueue as SongResult;
          const snap = favoriteStore.getFavoriteTrackSnapshot(songId);
          if (snap) return snap;
          const inHistory = historyList.find((item) => String(item?.id) === songId);
          if (inHistory) return inHistory;
          return { id: /^\d+$/.test(songId) ? Number(songId) : songId } as SongResult;
        };

        for (const action of pendingActions) {
          const songIdStr = String(action.songId || '').trim();
          if (!songIdStr) continue;
          const track = resolveTrackBySongId(songIdStr);
          if (!isLocalFavoriteSupportedSong(track)) {
            if (!acknowledgeNativeFavoriteAction(action)) continue;
            syncNativeMediaFavoriteState(songIdStr, false);
            showBottomToast('本地文件歌曲暂不支持收藏');
            continue;
          }
          try {
            // WebView 重建后，外部曲目的快照可能尚未恢复，不能仅凭 ID 确认。
            if (action.isFavorite && songIdStr.startsWith('ext_') && !track.name) continue;
            const saved = action.isFavorite
              ? await favoriteStore.addToFavorite(track.id, track)
              : await favoriteStore.removeFromFavorite(track.id, track);
            if (saved === false || !acknowledgeNativeFavoriteAction(action)) continue;
            const appliedFavorite = Boolean(favoriteStore.isFavorite(track.id, track));
            syncNativeMediaFavoriteState(songIdStr, appliedFavorite);
            showBottomToast(appliedFavorite ? '已添加到我喜欢的歌曲' : '已取消喜欢');
          } catch (error) {
            console.warn('[AudioService] Failed to apply pending native favorite action:', error);
            const currentFavorite = Boolean(favoriteStore.isFavorite(track.id, track));
            syncNativeMediaFavoriteState(songIdStr, currentFavorite);
            if (!isOfflineQuietError(error)) {
              showBottomToast('收藏状态同步失败，请稍后重试');
            }
          }
        }
      } while (this.favoriteDrainPending);
    } catch (error) {
      console.warn('[AudioService] 未能处理通知栏红心，下次恢复时重试', error);
    } finally {
      this.favoriteDrainInFlight = false;
      this.favoriteDrainPending = false;
    }
  }
}

export const audioService = new AudioService();
