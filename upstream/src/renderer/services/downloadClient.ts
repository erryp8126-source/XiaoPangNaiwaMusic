import type { NativeIpcAdapter } from '@/utils/bridge/types';

type Request = { filename: string; url: string; songInfo: unknown; type?: string };
export type DownloadResult = { success: boolean; error?: string; alreadyDownloaded?: boolean };
type Pending = { finish: (result: DownloadResult) => void; queued?: () => void };

// One listener pair per window. A filename can belong to multiple recordings,
// and the same recording may be retried immediately after an error.
export function createDownloadClient(ipc: Pick<NativeIpcAdapter, 'on' | 'send'>) {
  const pending = new Map<string, Pending>();
  const finish = (requestId: string, result: DownloadResult) => {
    const task = pending.get(requestId);
    if (!task) return;
    pending.delete(requestId);
    task.finish(result);
  };
  ipc.on('music-download-queued', (_, data) => {
    const task = pending.get(data?.requestId);
    task?.queued?.();
  });
  ipc.on('music-download-complete', (_, data) => {
    finish(data?.requestId, {
      success: data?.success === true,
      error: data?.error,
      ...(data?.alreadyDownloaded === true && { alreadyDownloaded: true })
    });
  });
  ipc.on('music-download-error', (_, data) => {
    finish(data?.requestId, { success: false, error: data?.error });
  });

  return (input: Request, queued?: () => void) =>
    new Promise<DownloadResult>((resolve, reject) => {
      const requestId = crypto.randomUUID();
      pending.set(requestId, { finish: resolve, queued });
      try {
        ipc.send('download-music', { ...input, requestId });
      } catch (error) {
        pending.delete(requestId);
        reject(error);
      }
    });
}

// Resolve and send in small groups, so large playlists don't exhaust the URL
// provider or leave short-lived URLs queued for the entire download.
export async function downloadBatch<T>(
  songs: T[],
  download: (song: T) => Promise<DownloadResult>,
  busy: { value: boolean }
) {
  if (busy.value || !songs.length) return;
  busy.value = true;
  let next = 0;
  let succeeded = 0;
  let failed = 0;
  let alreadyDownloaded = 0;
  const worker = async () => {
    while (next < songs.length) {
      const song = songs[next++];
      try {
        const result = await download(song);
        if (!result.success) failed++;
        else if (result.alreadyDownloaded) alreadyDownloaded++;
        else succeeded++;
      } catch {
        failed++;
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(songs.length, 3) }, worker));
    return alreadyDownloaded ? { succeeded, failed, alreadyDownloaded } : { succeeded, failed };
  } finally {
    busy.value = false;
  }
}

export async function queueMobileDownload(
  ipc: Pick<NativeIpcAdapter, 'invoke'>,
  input: Request,
  queued?: () => void
): Promise<DownloadResult> {
  if (!/^https?:\/\//i.test(input.url)) return { success: false };
  const response = await ipc.invoke('download-music', input);
  if (response?.queued !== true) return { success: false };
  queued?.();
  return { success: true };
}

type TrackForDownload = {
  id: number | string;
  source?: string;
  isDownloadedTrack?: boolean;
  playMusicUrl?: string;
  playbackMeta?: unknown;
  expiredAt?: number;
};

export function prepareDownload(track: TrackForDownload): boolean {
  if (track.isDownloadedTrack || track.source === 'local' || /^(local_|dl_)/.test(String(track.id))) {
    return false;
  }
  if ((track.playMusicUrl && !/^https?:\/\//i.test(track.playMusicUrl)) ||
      (track.expiredAt && track.expiredAt <= Date.now())) {
    track.playMusicUrl = undefined;
  }
  return true;
}

// 搜索、收藏和历史可能没有本地路径。IPC 在主进程校验磁盘文件仍存在。
export async function preferDownloadedTrack(
  track: TrackForDownload,
  ipc: Pick<NativeIpcAdapter, 'invoke'>
) {
  if (!track.id || track.source === 'local' || String(track.id).startsWith('local_')) return;
  const match = await ipc.invoke('check-song-downloaded', track.id).catch(() => null);
  if (match?.isDownloaded && match.localPath?.startsWith('local:///')) {
    track.playMusicUrl = match.localPath;
    track.isDownloadedTrack = true;
    track.playbackMeta = undefined;
  } else if (match && track.isDownloadedTrack) {
    track.playMusicUrl = undefined;
    track.isDownloadedTrack = false;
    track.playbackMeta = undefined;
  }
}

type AndroidTrackForDownload = TrackForDownload & {
  bvid?: string;
  isPodcast?: boolean;
  program?: unknown;
  manualSourceNoCache?: boolean;
  temporaryDowngrade?: boolean;
  _playbackCacheEpoch?: unknown;
};

type AndroidDownloadedLookupOptions = {
  ipc?: Pick<NativeIpcAdapter, 'invoke'> | null;
  downloadedIds?: ReadonlySet<string> | null;
  availabilityInitialized?: boolean;
  isOffline?: boolean;
  hasManualSourceConfig?: () => boolean;
  isStillActive?: () => boolean;
  onStaleDownloaded?: (songId: string) => void;
};

export type AndroidDownloadedLookupOutcome =
  | 'matched'
  | 'not-downloaded'
  | 'skipped'
  | 'cancelled'
  | 'error';

function androidDownloadId(track: AndroidTrackForDownload): string {
  if (
    track.source === 'local' ||
    track.source === 'bilibili' ||
    track.bvid ||
    track.isPodcast ||
    track.program ||
    track.manualSourceNoCache ||
    track.temporaryDowngrade
  ) return '';

  const id = track.id;
  if (typeof id === 'number') return Number.isSafeInteger(id) && id > 0 ? String(id) : '';
  const key = typeof id === 'string' ? id.trim() : '';
  return /^(?:[1-9]\d*|(?:ext|sh)_[^/\\\x00-\x1f]+)$/.test(key) ? key : '';
}

function androidDownloadUrl(path: unknown): string | undefined {
  // The native index returns a raw filesystem path, never an already encoded URI.
  if (
    typeof path !== 'string' ||
    !/^\/[^/]/.test(path) ||
    /[\\\x00-\x1f]|\/\.{1,2}(?:\/|$)/.test(path) ||
    !path.slice(1).trim()
  ) return;
  try {
    return 'local:///' + encodeURIComponent(path);
  } catch {
    return; // Malformed UTF-16 from a damaged index.
  }
}

type AndroidDownloadHint = Pick<AndroidDownloadedLookupOptions, 'downloadedIds' | 'hasManualSourceConfig'> & {
  isRealAndroid: boolean;
};

export function shouldPreferAndroidQueueDownload(
  track: AndroidTrackForDownload,
  options: AndroidDownloadHint
): boolean {
  if (!options.isRealAndroid || !track || track.playMusicUrl?.startsWith('local://')) return false;
  const id = androidDownloadId(track);
  if (!id || (!track.isDownloadedTrack && !options.downloadedIds?.has(id))) return false;
  try {
    return !options.hasManualSourceConfig?.();
  } catch {
    // Keep the original queue if the WebView cannot read saved source preferences.
    return false;
  }
}

export function shouldSkipAndroidRemotePrepare(
  track: AndroidTrackForDownload,
  options: AndroidDownloadHint
): boolean {
  if (!options.isRealAndroid || !track || String(track.id).startsWith('sh_')) return false;
  return Boolean(track.playMusicUrl?.startsWith('local://')) ||
    shouldPreferAndroidQueueDownload(track, options);
}

// Only mutate the per-request copy. A timed-out bridge says nothing about the disk index.
export async function preferAndroidDownloadedTrack(
  track: AndroidTrackForDownload,
  options: AndroidDownloadedLookupOptions
): Promise<AndroidDownloadedLookupOutcome> {
  if (!track || track.playMusicUrl?.startsWith('local://')) return 'skipped';
  const songId = androidDownloadId(track);
  if (!songId || !options.ipc) return 'skipped';
  if (
    options.availabilityInitialized && !track.isDownloadedTrack &&
    !options.isOffline && !options.downloadedIds?.has(songId)
  ) return 'skipped';
  if (options.hasManualSourceConfig?.()) return 'skipped';

  let match: { isDownloaded?: unknown; path?: unknown } | undefined;
  try {
    match = await options.ipc.invoke('check-song-downloaded', songId);
  } catch {
    // Keep the original online route on IPC errors.
  }
  if (options.isStillActive && !options.isStillActive()) return 'cancelled';

  const url = match?.isDownloaded === true && androidDownloadUrl(match.path);
  if (url) {
    track.playMusicUrl = url;
    track.isDownloadedTrack = true;
    track.playbackMeta = undefined;
    track.expiredAt = undefined;
    delete track._playbackCacheEpoch;
    return 'matched';
  }

  if (track.isDownloadedTrack) {
    track.isDownloadedTrack = false;
    if (track.playMusicUrl && !/^https?:\/\//i.test(track.playMusicUrl)) {
      track.playMusicUrl = undefined;
    }
    track.playbackMeta = undefined;
  }
  if (match?.isDownloaded !== false) return 'error';
  options.onStaleDownloaded?.(songId);
  return 'not-downloaded';
}
