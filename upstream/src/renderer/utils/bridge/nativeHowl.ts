import { isAndroid, isIOSNativeEnv } from './core';

export function shouldConfirmNativeStartup(params: {
  url: string;
  track?: { isPodcast?: boolean; manualSourceNoCache?: boolean; isDownloadedTrack?: boolean };
  autoplay: boolean;
  seekTime?: number;
  hasSourceSignal: boolean;
  attachOnly?: boolean;
}): boolean {
  if (!params.hasSourceSignal || !params.autoplay || params.attachOnly || (params.seekTime ?? 0) > 0) {
    return false;
  }
  if (!isAndroid() || isIOSNativeEnv()) return false;
  const track = params.track || {};
  if (
    track.isPodcast === true ||
    track.manualSourceNoCache === true ||
    track.isDownloadedTrack === true
  ) {
    return false;
  }
  try {
    const { protocol, hostname } = new URL(params.url);
    const host = hostname.replace(/^\[|\]$/g, '');
    return (
      (protocol === 'https:' || protocol === 'http:') &&
      Boolean(host) &&
      !/^127\./.test(host) &&
      !['localhost', '::1', 'cache-hit.naiwamusic.invalid'].includes(host)
    );
  } catch {
    return false;
  }
}

// ==================== NativeHowl (Backed by Android ExoPlayer / iOS AVPlayer) ====================
let activeNativeHowl: NativeHowl | null = null;
let nativeHowlSeq = 0;

function getNativeTrackSource(
  track: { id?: unknown; bvid?: unknown; source?: string } | null | undefined,
  fallback = 'netease'
): string {
  if (track?.bvid || /^BV[0-9A-Za-z]+/.test(String(track?.id ?? ''))) return 'bilibili';
  return track?.source || fallback;
}

export class NativeHowl {
  public readonly instanceId: number;
  private url: string;
  private trackMeta: {
    id: string;
    source: string;
    title: string;
    artist: string;
    album: string;
    cover: string;
    durationSec: number;
    isPodcast: boolean;
    discardPartialAudioCache: boolean;
    manualSourceNoCache: boolean;
    temporaryDowngrade: boolean;
    effectiveQuality: string;
  };
  private _state: 'loading' | 'loaded' | 'unloaded' = 'loading';
  private _buffering = false;
  private _playing = false;
  private _position = 0;
  private _duration = 0;
  private _measuredDuration = 0;
  private _volume = 1;
  private _rate = 1;
  private _initialSeekTime = 0;
  private _seekGuardUntil = 0;
  private pendingSeekSeconds: number | null = null;
  private startupSeekSeconds = 0;
  private listeners: Map<string, Set<Function>> = new Map();
  private onceListeners: Map<string, Set<Function>> = new Map();
  private loadedEmitted = false;
  private awaitingFirstLoad = true;
  private pendingLoadDispatched = false;
  private pendingLoadCancelSent = false;
  private readonly confirmStartup: boolean;
  private replacementPending = false;
  private _startupPaused = false;

  get awaitingReplacement(): boolean {
    return this.replacementPending && activeNativeHowl === this;
  }

  get startupPaused(): boolean {
    return this._startupPaused;
  }

  get isStartupConfirmationPending(): boolean {
    return this.confirmStartup && !this.loadedEmitted && this._state === 'loading';
  }

  // End only the failed attempt we still own. A late callback must not stop a replacement.
  public finishFailedStartup(): void {
    if (!this.awaitingReplacement) return;
    this.replacementPending = false;
    this.clearBuffering();
    this.cancelPendingLoad();
  }

  constructor(options: {
    src: string[];
    track?: any;
    volume?: number;
    rate?: number;
    autoplay?: boolean;
    seekTime?: number;
    attachOnly?: boolean;
    deferLoad?: boolean;
    coordinatedStartup?: boolean;
    fixedInstanceId?: number;
    initialPosition?: number;
    initialDuration?: number;
    initialPlaying?: boolean;
    onload?: () => void;
    onloaderror?: (_id: any, err: any) => void;
  }) {
    // A rebuilt WebView starts at zero while the native session can still be playing.
    // Positive IDs are allocated here; the native queue assigns negative IDs.
    const fixed = options.fixedInstanceId;
    if (typeof fixed === 'number' && Number.isSafeInteger(fixed) && fixed !== 0) {
      this.instanceId = fixed;
      nativeHowlSeq = Math.max(nativeHowlSeq, fixed);
    } else {
      this.instanceId = ++nativeHowlSeq;
    }
    this.url = options.src?.[0] || '';
    this._volume = options.volume ?? 1;
    this._rate = options.rate ?? 1;
    this._initialSeekTime = options.seekTime && options.seekTime > 0 ? options.seekTime : 0;
    this.confirmStartup = shouldConfirmNativeStartup({
      url: this.url,
      track: options.track,
      autoplay: !!options.autoplay,
      seekTime: this._initialSeekTime,
      hasSourceSignal: !!options.coordinatedStartup,
      attachOnly: options.attachOnly
    });

    const track = options.track || {};
    const artists = track.ar
      ? track.ar.map((a: any) => a.name).join(' / ')
      : track.song?.artists
        ? track.song.artists.map((a: any) => a.name).join(' / ')
        : '';
    const album = track.al?.name || track.song?.album?.name || '';
    const cover = track.picUrl || track.al?.picUrl || '';
    const expectedDur = (track.dt || track.duration || track.song?.duration || 0) / 1000;

    this.trackMeta = {
      id: String(track.id || ''),
      source: getNativeTrackSource(track),
      title: track.name || '未知歌曲',
      artist: artists || '未知歌手',
      album,
      cover,
      durationSec: expectedDur > 0 ? expectedDur : 0,
      isPodcast: track.isPodcast === true,
      discardPartialAudioCache: track.discardPartialAudioCache === true,
      manualSourceNoCache: track.manualSourceNoCache === true,
      temporaryDowngrade: track.temporaryDowngrade === true,
      effectiveQuality: typeof track.effectiveQuality === 'string' ? track.effectiveQuality.trim() : ''
    };
    if (expectedDur > 0) {
      this._duration = expectedDur;
    }

    if (options.onload) {
      this.once('load', options.onload);
    }
    if (options.onloaderror) {
      this.once('loaderror', options.onloaderror);
    }

    if (options.attachOnly) {
      this.awaitingFirstLoad = false;
      activeNativeHowl = this;
      this._state = 'loaded';
      this.loadedEmitted = true;
      this._position = Math.max(0, options.initialPosition || 0);
      if (
        typeof options.initialDuration === 'number' &&
        Number.isFinite(options.initialDuration) &&
        options.initialDuration > 0
      ) {
        this._duration = options.initialDuration;
        this._measuredDuration = options.initialDuration;
      }
      this._playing = Boolean(options.initialPlaying);
    } else if (!options.deferLoad) {
      this.activateAndLoad(Boolean(options.autoplay));
    }
  }

  public updateTrackMeta(track: any): void {
    if (!track) return;
    const artists = track.ar
      ? track.ar.map((a: any) => a.name).join(' / ')
      : track.song?.artists
        ? track.song.artists.map((a: any) => a.name).join(' / ')
        : '';
    const album = track.al?.name || track.song?.album?.name || '';
    const cover = track.picUrl || track.al?.picUrl || '';
    const expectedDur = (track.dt || track.duration || track.song?.duration || 0) / 1000;
    this.trackMeta = {
      id: String(track.id || this.trackMeta.id),
      source: getNativeTrackSource(track, this.trackMeta.source),
      title: track.name || this.trackMeta.title,
      artist: artists || this.trackMeta.artist,
      album: album || this.trackMeta.album,
      cover: cover || this.trackMeta.cover,
      durationSec: expectedDur > 0 ? expectedDur : this.trackMeta.durationSec,
      isPodcast: track.isPodcast === true || this.trackMeta.isPodcast,
      discardPartialAudioCache: track.discardPartialAudioCache === true,
      manualSourceNoCache: track.manualSourceNoCache === true,
      temporaryDowngrade: track.temporaryDowngrade === true,
      effectiveQuality: typeof track.effectiveQuality === 'string' ? track.effectiveQuality.trim() : ''
    };
  }

  public activateAndLoad(autoplay: boolean): void {
    // Only an explicitly deferred first load may take over another player's session.
    if (!this.awaitingFirstLoad && activeNativeHowl !== this) return;
    this.awaitingFirstLoad = false;
    activeNativeHowl = this;
    this._state = 'loading';
    this.loadedEmitted = false;
    this._startupPaused = false;
    this.startupSeekSeconds = this._initialSeekTime;

    if (!this.url) {
      this.handleNativeEvent({ type: 'loaderror', error: 'Empty audio URL' });
      return;
    }

    try {
      let crossfadeMs = 0;
      let volumeNormalization = false;
      try {
        const rawSettings = JSON.parse(localStorage.getItem('appSettings') || '{}');
        if (rawSettings?.crossfadeEnabled) {
          crossfadeMs = Math.max(
            0,
            Math.min(3000, Math.round((Number(rawSettings.crossfadeDurationSec) || 1.5) * 1000))
          );
        }
        volumeNormalization = Boolean(rawSettings?.volumeNormalizationEnabled);
      } catch {
        // ignore
      }
      window.AlgerAndroid?.audioLoad(
        JSON.stringify({
          instanceId: this.instanceId,
          url: this.url,
          title: this.trackMeta.title,
          artist: this.trackMeta.artist,
          album: this.trackMeta.album,
          cover: this.trackMeta.cover,
          songId: this.trackMeta.id,
          source: this.trackMeta.source,
          durationSec: this.trackMeta.durationSec,
          isPodcast: this.trackMeta.isPodcast,
          discardPartialAudioCache: this.trackMeta.discardPartialAudioCache,
          ...(this.trackMeta.manualSourceNoCache ? { manualSourceNoCache: true } : {}),
          ...(this.trackMeta.temporaryDowngrade && this.trackMeta.effectiveQuality
            ? {
                temporaryDowngrade: true,
                effectiveQuality: this.trackMeta.effectiveQuality
              }
            : {}),
          ...(this.confirmStartup && autoplay ? { confirmStartup: true } : {}),
          autoplay,
          seekTime: this._initialSeekTime,
          volume: this._volume,
          rate: this._rate,
          crossfadeMs,
          volumeNormalization
        })
      );
      this.pendingLoadDispatched = typeof window.AlgerAndroid?.audioLoad === 'function';
      if (this._initialSeekTime > 0) {
        this._position = this._initialSeekTime;
        this._initialSeekTime = 0;
      }
    } catch (e) {
      this.handleNativeEvent({ type: 'loaderror', error: String(e) });
    }
  }

  public handleNativeEvent(evt: any): void {
    if (activeNativeHowl !== this) return;
    if (this.replacementPending && evt.type !== 'pause') return;
    if (evt.instanceId !== undefined && evt.instanceId !== 0 && evt.instanceId !== this.instanceId) {
      return;
    }

    const now = Date.now();
    let confirmedTarget = evt.seekTarget;
    if (evt.type === 'seek-ready' && this.pendingSeekSeconds !== null) {
      // Android truncates seconds to milliseconds and keeps 250 ms before EOF.
      // Correlate with the requested time, not the potentially drifting decoded position.
      const requested = this.pendingSeekSeconds;
      const requestedMs = Math.trunc(requested * 1000);
      const safeEndMs = this._duration > 0 ? Math.max(0, Math.round(this._duration * 1000) - 250) : Infinity;
      const confirmedMs = Math.round(confirmedTarget * 1000);
      if (!Number.isFinite(confirmedTarget) ||
          (confirmedMs !== requestedMs && confirmedMs !== Math.min(requestedMs, safeEndMs))) return;
      confirmedTarget = requested;
      this.pendingSeekSeconds = null;
      this._seekGuardUntil = 0;
    }
    const isSeekEvent = evt.type === 'seek' || evt.type === 'replayed' || evt.type === 'sync-state';
    if (isSeekEvent) {
      this._seekGuardUntil = 0;
    }

    if (typeof evt.position === 'number' && Number.isFinite(evt.position)) {
      if (evt.type !== 'timeupdate' || now >= this._seekGuardUntil) {
        this._position = Math.max(0, evt.position);
      }
    }
    if (typeof evt.duration === 'number' && evt.duration > 0 && Number.isFinite(evt.duration)) {
      this._duration = evt.duration;
      this._measuredDuration = evt.duration;
    }
    const prevPlaying = this._playing;
    if (typeof evt.playing === 'boolean') {
      this._playing = evt.playing;
    }

    switch (evt.type) {
      case 'recovering':
      case 'buffering':
        if (evt.type === 'recovering') this._emit('recovering', this.instanceId);
        if (!this._buffering) {
          this._buffering = true;
          this._emit('buffering', this.instanceId, true);
        }
        break;
      case 'loaded': {
        const pausedBeforeConfirm =
          evt.startupPaused === true ||
          (this.confirmStartup && !this.loadedEmitted && evt.playing === false);
        this._state = 'loaded';
        this.clearBuffering();
        if (pausedBeforeConfirm) {
          this._playing = false;
          this._startupPaused = true;
          if (!this.loadedEmitted) {
            this.loadedEmitted = true;
            this._emit('startup-paused', this.instanceId);
          }
          break;
        }
        if (!this.loadedEmitted) {
          this.loadedEmitted = true;
          this._emit('load', this.instanceId);
        }
        break;
      }
      case 'play':
        this._state = 'loaded';
        this._playing = true;
        this._startupPaused = false;
        this.clearBuffering();
        if (!this.loadedEmitted) {
          this.loadedEmitted = true;
          this._emit('load', this.instanceId);
        }
        this._emit('play', this.instanceId);
        break;
      case 'pause':
        if (this.confirmStartup && !this.loadedEmitted && this._state === 'loading') {
          this._startupPaused = true;
        }
        this._playing = false;
        this.clearBuffering();
        this._emit('pause', this.instanceId);
        break;
      case 'end':
        this.pendingSeekSeconds = null;
        this._playing = false;
        this.clearBuffering();
        this._emit('end', this.instanceId);
        break;
      case 'replayed':
        this.pendingSeekSeconds = null;
        this._position = 0;
        this._playing = true;
        this.clearBuffering();
        this._emit('seek', this.instanceId);
        this._emit('play', this.instanceId);
        break;
      case 'sync-state':
        this._emit('seek', this.instanceId);
        if (evt.buffering === false || this._playing) this.clearBuffering();
        if (evt.buffering === true && !this._playing) {
          if (!this._buffering) {
            this._buffering = true;
            this._emit('buffering', this.instanceId, true);
          }
          break;
        }
        if (this._playing && !prevPlaying) {
          this._emit('play', this.instanceId);
        } else if (!this._playing && prevPlaying) {
          this.clearBuffering();
          this._emit('pause', this.instanceId);
        }
        break;
      case 'seek':
        this.startupSeekSeconds = this._position;
        this._emit('seek', this.instanceId);
        break;
      case 'seek-ready':
        this.clearBuffering();
        this._emit('seek-ready', this.instanceId, this._position, confirmedTarget);
        break;
      case 'recovery-failed': {
        const wasLoaded = this._state === 'loaded';
        this._playing = false;
        this._state = 'unloaded';
        this.clearBuffering();
        this._emit('recovery-failed', this.instanceId, evt.error, wasLoaded);
        break;
      }
      case 'loaderror':
        this._playing = false;
        if (this.confirmStartup && !this.loadedEmitted && evt.awaitingReplacement === true) {
          this.replacementPending = true;
          this._buffering = true;
        } else {
          this._state = 'unloaded';
          this.clearBuffering();
        }
        this._emit('loaderror', this.instanceId, evt.error || 'Native player load error');
        break;
      case 'playerror':
        this._playing = false;
        this.clearBuffering();
        this._emit('playerror', this.instanceId, evt.error || 'Native player play error');
        break;
      case 'timeupdate':
        if (this._playing) this.clearBuffering();
        break;
    }
  }

  private clearBuffering(): void {
    if (this._buffering) {
      this._buffering = false;
      this._emit('buffering', this.instanceId, false);
    }
  }

  private _emit(event: string, ...args: any[]): void {
    const set = this.listeners.get(event);
    if (set) {
      Array.from(set).forEach((fn) => {
        try {
          fn(...args);
        } catch (e) {
          console.error(`[NativeHowl] Listener error for ${event}:`, e);
        }
      });
    }
    const onceSet = this.onceListeners.get(event);
    if (onceSet) {
      const fns = Array.from(onceSet);
      this.onceListeners.delete(event);
      fns.forEach((fn) => {
        try {
          fn(...args);
        } catch (e) {
          console.error(`[NativeHowl] Once listener error for ${event}:`, e);
        }
      });
    }
  }

  public on(event: string, fn: Function): this {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(fn);
    return this;
  }

  public once(event: string, fn: Function): this {
    if (!this.onceListeners.has(event)) this.onceListeners.set(event, new Set());
    this.onceListeners.get(event)!.add(fn);
    return this;
  }

  public off(event?: string, fn?: Function): this {
    if (!event) {
      this.listeners.clear();
      this.onceListeners.clear();
      return this;
    }
    if (!fn) {
      this.listeners.delete(event);
      this.onceListeners.delete(event);
    } else {
      this.listeners.get(event)?.delete(fn);
      this.onceListeners.get(event)?.delete(fn);
    }
    return this;
  }

  public play(): number {
    this._startupPaused = false;
    if (activeNativeHowl !== this) {
      this.activateAndLoad(true);
    } else {
      this._playing = true;
      window.AlgerAndroid?.audioPlay();
    }
    return this.instanceId;
  }

  // The service rechecks the instance on its main thread. Never fall back to a
  // global pause: by the time the bridge runs the player may own another song.
  public pauseForSwitch(selectedId: string | number): void {
    const target = String(selectedId ?? '').trim();
    if (activeNativeHowl !== this || this._state !== 'loaded' || !this.trackMeta.id ||
        !target || target === this.trackMeta.id) return;
    try {
      window.AlgerAndroid?.audioPauseForSwitch?.(this.instanceId, this.trackMeta.id, target);
    } catch {
      // A missing or detached bridge must not block the incoming load.
    }
  }

  public pause(): this {
    if (activeNativeHowl === this) {
      this._playing = false;
      this.clearBuffering();
      window.AlgerAndroid?.audioPause();
    }
    return this;
  }

  public stop(): this {
    if (activeNativeHowl === this) {
      this._playing = false;
      this._position = 0;
      this.pendingSeekSeconds = null;
      this.clearBuffering();
      window.AlgerAndroid?.audioStop();
    }
    return this;
  }

  public unload(): void {
    this.awaitingFirstLoad = false;
    this.pendingSeekSeconds = null;
    this._playing = false;
    this._state = 'unloaded';
    if (activeNativeHowl === this) {
      window.AlgerAndroid?.audioStop();
      activeNativeHowl = null;
    }
    this.listeners.clear();
    this.onceListeners.clear();
  }

  public cancelPendingLoad(): boolean {
    if (
      !this.pendingLoadDispatched ||
      this.pendingLoadCancelSent ||
      this.loadedEmitted ||
      this._state !== 'loading' ||
      !Number.isSafeInteger(this.instanceId) ||
      this.instanceId <= 0 ||
      !this.trackMeta.id
    ) {
      return false;
    }
    this.pendingLoadCancelSent = true;
    this._state = 'unloaded';
    this._playing = false;
    this._buffering = false;
    if (activeNativeHowl === this) {
      activeNativeHowl = null;
    }
    try {
      window.AlgerAndroid?.audioCancelPendingLoad?.(this.instanceId, this.trackMeta.id);
    } catch {
      // 桥不可用或抛错时保持静默，由调用方正常完成 reject 与解锁
    }
    return true;
  }

  public seek(pos?: number): number | this {
    if (typeof pos === 'number') {
      if (!Number.isFinite(pos) || this._state === 'unloaded') return this;
      const clamped =
        this._duration > 0 ? Math.max(0, Math.min(pos, this._duration)) : Math.max(0, pos);
      // A stale progress callback must not take ownership of the shared native player.
      if (activeNativeHowl !== this) {
        if (this._state === 'loading') this._initialSeekTime = clamped;
        return this;
      }
      this._position = clamped;
      this.startupSeekSeconds = clamped;
      this.pendingSeekSeconds = clamped;
      this._seekGuardUntil = Date.now() + 750;
      window.AlgerAndroid?.audioSeek(this._position);
      return this;
    }
    // The coordinator retains the maximum position it sees. A few decoded frames
    // before confirmation must not turn the next candidate into a resumed load.
    if (this.confirmStartup && !this.loadedEmitted) return this.startupSeekSeconds;
    return this._position;
  }

  public duration(): number {
    return this._duration;
  }

  public playing(): boolean {
    return this._playing;
  }

  public measuredDuration(): number {
    return this._measuredDuration;
  }

  public state(): 'loading' | 'loaded' | 'unloaded' {
    return this._state;
  }

  public volume(vol?: number): number | this {
    if (typeof vol === 'number') {
      this._volume = Math.max(0, Math.min(1, vol));
      if (activeNativeHowl === this) {
        window.AlgerAndroid?.audioSetVolume(this._volume);
      }
      return this;
    }
    return this._volume;
  }

  public rate(r?: number): number | this {
    if (typeof r === 'number') {
      this._rate = Math.max(0.25, Math.min(4, r));
      if (activeNativeHowl === this) {
        window.AlgerAndroid?.audioSetRate(this._rate);
      }
      return this;
    }
    return this._rate;
  }
}

export function getActiveNativeHowl(): NativeHowl | null {
  return activeNativeHowl;
}

export function isAndroidPendingStartReplaceable(
  sound: { instanceId: number; state(): string; isStartupConfirmationPending?: boolean } | null | undefined,
  state: { instanceId?: unknown; playing?: unknown; position?: unknown } | null | undefined
): boolean {
  if (!sound || !state || sound.state() !== 'loading') return false;
  if (state.instanceId !== sound.instanceId) return false;
  if (state.position !== 0) return false;
  return state.playing === false || Boolean(sound.isStartupConfirmationPending);
}

export function syncAndroidPlaybackQueue(params: {
  playList: any[];
  preferDownloaded?: (song: any) => boolean;
  currentIndex: number;
  playMode: number;
  musicQuality?: string;
  unblockSources?: string[];
  isFm?: boolean;
  stopAfterCurrent?: boolean;
  cookie?: string;
  intelligencePlaylistId?: string | number | null;
  intelligenceSeedSongId?: string | number | null;
}): void {
  if (!isAndroid()) return;
  try {
    let localServerBase = '';
    let localAuthToken = '';
    try {
      const rawCfg = window.AlgerAndroid?.getServerConfig?.();
      if (rawCfg) {
        const cfg = JSON.parse(rawCfg);
        const port = Number(cfg?.localPort) || 30488;
        if (Number.isInteger(port) && port >= 1024 && port <= 65535) {
          localServerBase = `http://127.0.0.1:${port}`;
        }
        localAuthToken = typeof cfg?.localToken === 'string' ? cfg.localToken.trim() : '';
      }
    } catch {
      // ignore config parse errors
    }
    const items = (params.playList || []).slice(0, 1000).map((song: any) => {
      const artists = song?.ar
        ? song.ar.map((a: any) => a.name).join(' / ')
        : song?.song?.artists
          ? song.song.artists.map((a: any) => a.name).join(' / ')
          : '';
      const shMeta = song?.selfHostedTrack;
      let resolvedUrl = song?.playMusicUrl || '';
      let resolvedCover = song?.picUrl || song?.al?.picUrl || '';
      const isLocalOrDownloaded =
        song?.isDownloadedTrack === true || resolvedUrl.startsWith('local://');
      if (shMeta?.serverId && shMeta?.itemId && localServerBase.startsWith('http://127.0.0.1:')) {
        if (!isLocalOrDownloaded) {
          const streamQs = new URLSearchParams({
            serverId: String(shMeta.serverId),
            item: String(shMeta.itemId)
          });
          if (localAuthToken) streamQs.set('token', localAuthToken);
          resolvedUrl = `${localServerBase}/selfhosted/stream?${streamQs.toString()}`;
        }
        if (shMeta.coverId) {
          const coverQs = new URLSearchParams({
            serverId: String(shMeta.serverId),
            coverId: String(shMeta.coverId)
          });
          if (localAuthToken) coverQs.set('token', localAuthToken);
          resolvedCover = `${localServerBase}/selfhosted/cover?${coverQs.toString()}`;
        }
      }
      return {
        id: String(song?.id ?? ''),
        name: song?.name || '未知歌曲',
        artist: artists,
        album: song?.al?.name || song?.song?.album?.name || '',
        cover: resolvedCover,
        url: resolvedUrl,
        ...(params.preferDownloaded?.(song) ? { preferDownloaded: true } : {}),
        source: getNativeTrackSource(song),
        isPodcast: song?.isPodcast === true,
        dt: Number(song?.dt || song?.duration || song?.song?.duration || 0)
      };
    });

    window.AlgerAndroid?.audioSyncQueue(
      JSON.stringify({
        playMode: params.playMode ?? 0,
        currentIndex: Math.max(0, params.currentIndex ?? 0),
        musicQuality: params.musicQuality || 'higher',
        unblockSources: params.unblockSources || ['pyncmd', 'gdmusic', 'migu', 'kugou', 'kuwo'],
        isFm: Boolean(params.isFm),
        stopAfterCurrent: Boolean(params.stopAfterCurrent),
        cookie: params.cookie || '',
        intelligencePlaylistId: params.intelligencePlaylistId ?? null,
        intelligenceSeedSongId: params.intelligenceSeedSongId ?? null,
        items
      })
    );
  } catch (e) {
    console.warn('[AndroidBridge] syncAndroidPlaybackQueue error:', e);
  }
}
