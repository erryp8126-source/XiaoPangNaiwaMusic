export interface DownloadedItem {
  filename: string;
  path: string;
  size: number;
  id: number | string;
  source?: string;
  name?: string;
  artist?: string;
  picUrl?: string;
  al?: { id?: number; name?: string; picUrl?: string };
  ar?: { name: string }[];
  dt?: number;
  duration?: number;
  selfHostedTrack?: {
    serverId: string;
    itemId: string;
    serverType: 'subsonic' | 'webdav';
    serverName: string;
    coverId?: string;
    suffix?: string;
    bitRateKbps?: number;
  };
  displayName?: string;
}

type Detail = Pick<DownloadedItem, 'id' | 'name' | 'ar' | 'al'>;

function detailId(item: DownloadedItem): number | undefined {
  if (item.source && item.source !== 'netease') return;
  if (!/^[1-9]\d*$/.test(String(item.id)) || !Number.isSafeInteger(Number(item.id))) return;
  return !item.name || !item.ar?.length || !item.picUrl ? Number(item.id) : undefined;
}

// 设备索引是唯一的记录来源。网页存储空间不足不能影响列表或文件操作。
export function createDownloadRecords(
  read: () => Promise<unknown>,
  publish: (rows: DownloadedItem[]) => void,
  details: (ids: number[]) => Promise<Detail[]>,
  online: () => boolean
) {
  let revision = 0;
  const invalidate = () => { ++revision; };

  async function enrich(rows: DownloadedItem[], current: number) {
    const ids = [...new Set(rows.map(detailId).filter((id): id is number => id !== undefined))];
    for (let i = 0; i < ids.length && current === revision && online(); i += 50) {
      const found = await details(ids.slice(i, i + 50));
      if (current !== revision) return;
      const byId = new Map(found.map(song => [Number(song.id), song]));
      rows = rows.map(item => {
        const id = detailId(item);
        const song = id && byId.get(id);
        if (!song) return item;
        return {
          ...item,
          name: item.name || song.name,
          picUrl: item.picUrl || song.al?.picUrl,
          ar: item.ar?.length ? item.ar : song.ar
        };
      });
      publish(rows);
    }
  }

  async function refresh() {
    const current = ++revision;
    const list = await read();
    if (current !== revision) return;
    if (!Array.isArray(list)) throw new Error('Invalid download index');
    const rows: DownloadedItem[] = list.map(item => {
      const cover = item.picUrl || item.al?.picUrl;
      return {
        ...item,
        picUrl: cover === '/images/default_cover.png' ? '' : cover,
        ar: Array.isArray(item.ar) ? item.ar : item.artist ? [{ name: item.artist }] : []
      };
    });
    publish(rows);
    try {
      localStorage.removeItem('downloadedList');
    } catch {
      // 旧版缓存不可访问时仍使用设备索引。
    }
    void enrich(rows, current).catch(() => { /* 补全失败时保留本地信息 */ });
  }
  return { refresh, invalidate };
}
