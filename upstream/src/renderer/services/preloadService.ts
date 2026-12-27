import { Howl } from 'howler';

import type { SongResult } from '@/types/music';
import { isAndroid } from '@/utils/androidBridge';
import { prepareDesktopAudio } from './desktopAudio';

class PreloadService {
  private loadingPromises = new Map<string | number, {
    url: string; promise: Promise<Howl>; controller: AbortController; playbackSignal?: AbortSignal
  }>();
  private preloadedSounds = new Map<string | number, { url: string; sound: Howl }>();

  /**
   * 加载并验证音频
   * 如果已经在加载中，返回现有的 Promise
   * 如果已经加载完成，返回缓存的 Howl 实例
   */
  public async load(song: SongResult, playbackSignal?: AbortSignal): Promise<Howl> {
    if (isAndroid()) {
      // Android 使用原生单实例 Media3 ExoPlayer 后台服务，避免后台预加载打断当前播放
      return null as any;
    }
    if (!song || !song.id) {
      throw new Error('无效的歌曲对象');
    }

    // 同一首歌切换来源后，之前的实例和仍在加载的请求都不能复用。
    const { id, playMusicUrl: url } = song;
    if (!url) throw new Error('歌曲没有 URL');
    const pending = this.loadingPromises.get(id);
    if (pending?.url === url) {
      // A foreground request may take over an existing background prefetch.
      if (playbackSignal) pending.playbackSignal = playbackSignal;
      return pending.promise;
    }
    const cached = this.preloadedSounds.get(id);
    if (cached?.url === url && cached.sound.state() === 'loaded') return cached.sound;
    if (cached || pending) this.cancel(id);
    const controller = new AbortController();
    const promise = this._performLoad(song, controller.signal);
    this.loadingPromises.set(id, { url, promise, controller, playbackSignal });

    try {
      const sound = await promise;
      if (this.loadingPromises.get(id)?.promise !== promise) {
        sound.unload();
        throw new Error('预加载已取消');
      }
      this.preloadedSounds.set(id, { url, sound });
      return sound;
    } finally {
      if (this.loadingPromises.get(id)?.promise === promise) this.loadingPromises.delete(id);
    }
  }

  /**
   * 执行实际的加载和验证逻辑
   */
  private async _performLoad(song: SongResult, signal: AbortSignal): Promise<Howl> {
    console.log(`[PreloadService] 开始加载歌曲: ${song.name}`);

    if (!song.playMusicUrl) {
      throw new Error('歌曲没有 URL');
    }

    // 创建初始音频实例
    const sound = await this._createSound(song.playMusicUrl, signal);

    // 检查时长
    const duration = sound.duration();
    const expectedDuration = (song.dt || 0) / 1000;

    if (expectedDuration > 0 && duration > 0) {
      const durationDiff = Math.abs(duration - expectedDuration);
      // 如果实际时长远小于预期（可能是试听版），记录警告
      if (duration < expectedDuration * 0.5 && durationDiff > 10) {
        console.warn(
          `[PreloadService] 时长严重不足：实际 ${duration.toFixed(1)}s, 预期 ${expectedDuration.toFixed(1)}s (${song.name})，可能是试听版`
        );
        // 通过自定义事件通知上层，可用于后续自动切换音源
        window.dispatchEvent(
          new CustomEvent('audio-duration-mismatch', {
            detail: {
              songId: song.id,
              songName: song.name,
              actualDuration: duration,
              expectedDuration
            }
          })
        );
      } else if (durationDiff > 5) {
        console.warn(
          `[PreloadService] 时长差异警告：实际 ${duration.toFixed(1)}s, 预期 ${expectedDuration.toFixed(1)}s (${song.name})`
        );
      }
    }

    return sound;
  }

  private _createSound(url: string, signal: AbortSignal): Promise<Howl> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const cancel = () => {
        if (settled) return;
        settled = true;
        reject(new DOMException('预加载已取消', 'AbortError'));
        sound.unload();
      };
      const sound = new Howl({
        src: [url],
        // 聚合流和本地协议不一定有文件后缀。HTML5 模式最终由 Chromium 按媒体内容解码。
        format: window.electron ? ['mp3'] : undefined,
        html5: true,
        preload: true,
        autoplay: false,
        onload: () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', cancel);
          resolve(sound);
        },
        onloaderror: (_, err) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', cancel);
          sound.unload();
          reject(err);
        }
      });
      signal.addEventListener('abort', cancel, { once: true });
      if (window.electron) prepareDesktopAudio(sound);
    });
  }

  /** Only an unconsumed foreground network load can be replaced by a verified standby. */
  public isPendingRemoteStart(songId: string | number, url: string): boolean {
    const pending = this.loadingPromises.get(songId);
    return Boolean(pending?.playbackSignal && !pending.playbackSignal.aborted &&
      !pending.controller.signal.aborted && pending.url === url && /^https?:\/\//i.test(url));
  }

  /**
   * 停止旧请求占用网络。换源后迟到的取消事件不能卸载新链接。
   */
  public cancel(songId: string | number, url?: string) {
    const pending = this.loadingPromises.get(songId);
    if (pending && (!url || pending.url === url)) {
      this.loadingPromises.delete(songId);
      pending.controller.abort();
    }
    const loaded = this.preloadedSounds.get(songId);
    if (loaded && (!url || loaded.url === url)) {
      this.preloadedSounds.delete(songId);
      loaded.sound.unload();
    }
  }

  /**
   * 获取已预加载的音频实例（如果存在）
   */
  public getPreloadedSound(songId: string | number): Howl | undefined {
    return this.preloadedSounds.get(songId)?.sound;
  }

  /**
   * 消耗（使用）已预加载的音频
   * 从缓存中移除但不 unload（由调用方管理生命周期）
   * @returns 预加载的 Howl 实例，如果没有则返回 undefined
   */
  public consume(songId: string | number, url: string): Howl | undefined {
    const cached = this.preloadedSounds.get(songId);
    if (cached?.url === url) {
      this.preloadedSounds.delete(songId);
      return cached.sound;
    }
    return undefined;
  }

  /**
   * 清理所有预加载资源
   */
  public clearAll() {
    this.preloadedSounds.forEach(({ sound }) => sound.unload());
    this.preloadedSounds.clear();
    this.loadingPromises.forEach(({ controller }) => controller.abort());
    this.loadingPromises.clear();
  }
}

export const preloadService = new PreloadService();
