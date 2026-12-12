import { computed, onMounted, ref, shallowRef } from 'vue';
import { useRouter } from 'vue-router';

import { getNativeIpc } from '@/utils/androidBridge';

export interface DownloadItem {
  requestId?: string;
  filename: string;
  progress: number;
  loaded: number;
  total: number;
  path: string;
  status: 'downloading' | 'completed' | 'error';
  error?: string;
  songInfo?: any;
}

const downloadList = ref<DownloadItem[]>([]);
const lastCompletion = shallowRef<(DownloadItem & { success: boolean }) | null>(null);
let initialized = false;

function initDownloadListeners() {
  if (initialized) return;
  const ipc = getNativeIpc();
  if (!ipc) return;
  initialized = true;

  const key = (item: DownloadItem) => item.requestId || item.filename;
  const update = (_: unknown, data: DownloadItem) => {
    const existing = downloadList.value.find((item) => key(item) === key(data));
    // 即使字节进度已到 100%，校验和写入下载记录仍可能失败。
    if (existing) {
      Object.assign(existing, data, {
        songInfo: data.songInfo || existing.songInfo,
        status: 'downloading'
      });
    } else {
      downloadList.value.push({
        ...data,
        progress: data.progress ?? 0,
        loaded: data.loaded ?? 0,
        total: data.total ?? 0,
        status: 'downloading'
      });
    }
  };
  ipc.on('music-download-queued', update);
  ipc.on('music-download-progress', update);
  ipc.on('music-download-complete', (_, data) => {
    const i = downloadList.value.findIndex((item) => key(item) === key(data));
    if (i !== -1) {
      const item = downloadList.value[i];
      if (data.success) {
        downloadList.value.splice(i, 1);
      } else {
        Object.assign(item, { status: 'error', error: data.error, progress: 0 });
        setTimeout(() => {
          const index = downloadList.value.indexOf(item);
          if (index !== -1 && item.status === 'error') downloadList.value.splice(index, 1);
        }, 3000);
      }
    }
    lastCompletion.value = data;
  });
}

export const useDownloadStatus = () => {
  const router = useRouter();
  onMounted(initDownloadListeners);
  return {
    downloadList,
    lastCompletion,
    downloadingCount: computed(
      () => downloadList.value.filter((item) => item.status === 'downloading').length
    ),
    navigateToDownloads: () => router.push('/downloads')
  };
};
