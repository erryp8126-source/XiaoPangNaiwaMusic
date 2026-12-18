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
