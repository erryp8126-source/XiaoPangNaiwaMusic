import { accessSync, constants, statSync } from 'node:fs';
import { dirname } from 'node:path';

interface Identity {
  filename: string;
  songInfo?: { id?: unknown };
}

function songId(id: unknown) {
  const value = String(id ?? '').trim();
  return value === '0' ? '' : value;
}

export function downloadKey({ filename, songInfo }: Identity) {
  const id = songId(songInfo?.id);
  return id ? `id:${id}` : `name:${filename.trim().toLowerCase()}`;
}

// 单曲查询和列表刷新共用。盘符失联时，文件和父目录都可能返回 ENOENT。
export function downloadFileState(file: string): 'present' | 'missing' | 'unavailable' {
  try {
    const stat = statSync(file, { throwIfNoEntry: false });
    if (stat) return stat.isFile() ? 'present' : 'unavailable';
    const dir = dirname(file);
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return 'unavailable';
    accessSync(dir, constants.R_OK | constants.X_OK);
    return 'missing';
  } catch {
    return 'unavailable';
  }
}

export function findDownloadedSong<T extends { id?: unknown }>(
  records: Record<string, T>,
  id: unknown,
  save: (records: Record<string, T>) => void
) {
  const wanted = songId(id);
  if (!wanted) return;
  let changed = false;
  let found: { path: string; info: T } | undefined;
  for (const [path, info] of Object.entries(records)) {
    if (songId(info.id) !== wanted) continue;
    const state = downloadFileState(path);
    if (state === 'present') {
      found ??= { path, info };
    } else if (state === 'missing') {
      delete records[path];
      changed = true;
    }
  }
  if (changed) save(records);
  return found;
}

export function existingDownloadResult<T>(match: { path: string; info: T }) {
  return { success: true, alreadyDownloaded: true, path: match.path, songInfo: match.info };
}

// 从排队到写入历史一直占用同一个键，任务结束后无论成功失败都释放。
export class DownloadQueue {
  private readonly keys = new Set<string>();
  private readonly waiting: Array<() => void> = [];
  private active = 0;

  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  enqueue(key: string, run: () => Promise<void>, onError: (error: unknown) => void) {
    if (this.keys.has(key)) return false;
    this.keys.add(key);
    const start = () => {
      this.active++;
      void Promise.resolve()
        .then(run)
        .catch(onError)
        .finally(() => {
          this.keys.delete(key);
          this.active--;
          this.waiting.shift()?.();
        });
    };
    if (this.active < this.limit) start();
    else this.waiting.push(start);
    return true;
  }
}
