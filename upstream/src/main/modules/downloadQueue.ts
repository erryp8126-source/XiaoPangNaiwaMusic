import { statSync } from 'node:fs';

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

// 只清理明确已丢失的记录。遇到权限或磁盘错误，保留记录并把错误交给调用方。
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
    if (statSync(path, { throwIfNoEntry: false })?.isFile()) {
      found ??= { path, info };
    } else {
      delete records[path];
      changed = true;
    }
  }
  if (changed) save(records);
  return found;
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
