/**
 * 云同步版本冲突检测与智能合并纯算法模块（零 DOM / 零 Store 依赖，可直接单测）
 * - 支持 revision（单调递增版本）与 clientUpdatedAt
 * - 收藏列表 / 不喜欢列表 / 自建歌单（及歌单内曲目）/ 播放历史采用 LWW 删除墓碑（deletedAt），
 *   避免单设备删除后在多端合并时“复活”，同时保留“删除后重新添加”和“回滚/备份恢复”条目
 * - 墓碑保留期限：默认 90 天（TOMBSTONE_RETENTION_MS），合并与构建快照时自动清理过期记录；
 *   注意：未升级旧版客户端写回时可能丢失可选墓碑字段并带回旧条目，升级全部设备后即可彻底生效
 * - 配置项按较新修改时间戳保留最新一侧
 */

import type { ExternalFavoriteSnapshot } from './externalTrack';
import type {
  HistoryBucketKey,
  SyncItemTimestamps,
  SyncPlayHistoryTombstones,
  SyncTombstones
} from './syncTombstones';

export const TOMBSTONE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

// A catalog song can be downloaded on just one device. Its playback route and
// availability belong to that device, even if an older snapshot included them.
export function portableHistoryTrack<T extends Record<string, any>>(track: T): T {
  if (!track || track.source === 'local' || !/^(?:[1-9]\d*|(?:ext|sh)_.+)$/.test(String(track.id))) {
    return track;
  }
  const category = track.playbackMeta?.sourceCategory;
  if (!track.isDownloadedTrack && !track.playbackMeta?.fromDiskCache &&
      !['downloaded', 'local', 'cache'].includes(category) &&
      !/^local:\/\//i.test(String(track.playMusicUrl || ''))) return track;

  const portable = { ...track };
  delete portable.playMusicUrl;
  delete portable.isDownloadedTrack;
  delete portable.playbackMeta;
  return portable;
}

const MERGE_HISTORY_BUCKETS: readonly HistoryBucketKey[] = [
  'musicHistory',
  'playlistHistory',
  'albumHistory',
  'podcastHistory',
  'podcastRadioHistory'
] as const;

export interface SyncListeningSongStat {
  id: string;
  name: string;
  artist: string;
  cover: string;
  seconds: number;
  plays: number;
}

export interface SyncListeningStatsData {
  totalSeconds: number;
  dailySeconds: Record<string, number>;
  hourlySeconds: number[];
  songs: Record<string, SyncListeningSongStat>;
  artists: Record<string, number>;
}

export interface SyncCustomPlaylist {
  id: string | number;
  name: string;
  tracks: any[];
  updatedAt?: number;
  [key: string]: any;
}

export interface SyncPreferencesBlock {
  updatedAt: number;
  data: Record<string, any>;
}

export interface CloudSyncSnapshot {
  schema: 'xiaopang-music-sync-v1';
  revision: number;
  clientUpdatedAt: number;
  updatedAt: number;
  deviceId?: string;
  deviceName: string;
  playHistory?: {
    musicHistory?: any[];
    playlistHistory?: any[];
    albumHistory?: any[];
    podcastHistory?: any[];
    podcastRadioHistory?: any[];
  };
  favoriteList?: Array<number | string>;
  favoriteTrackSnapshots?: Record<string, ExternalFavoriteSnapshot>;
  dislikeList?: Array<number | string>;
  customPlaylists?: SyncCustomPlaylist[];
  listeningStats?: SyncListeningStatsData;
  preferences?: SyncPreferencesBlock;
  tombstones?: SyncTombstones;
  itemTimestamps?: SyncItemTimestamps;
}

export interface ConflictDetectionInput {
  localSnapshot: CloudSyncSnapshot;
  remoteSnapshot: Partial<CloudSyncSnapshot> | null;
  remoteUpdatedAt: number;
  lastRemoteUpdatedAt: number;
  lastSyncedRevision: number;
  lastSyncedLocalDigest: string;
  currentDeviceId?: string;
}

export interface ConflictDetectionResult {
  hasConflict: boolean;
  remoteChanged: boolean;
  localChanged: boolean;
  localRevision: number;
  remoteRevision: number;
  reason: string;
}

function isTombstoneExpired(ts: number, nowMs: number): boolean {
  if (!Number.isFinite(ts) || ts <= 0) return true;
  if (nowMs > TOMBSTONE_RETENTION_MS && nowMs - ts > TOMBSTONE_RETENTION_MS) {
    return true;
  }
  return false;
}

function mergeIdListWithTombstones(params: {
  primary: Array<number | string>;
  secondary: Array<number | string>;
  primaryAdded?: Record<string, number>;
  secondaryAdded?: Record<string, number>;
  primaryDeleted?: Record<string, number>;
  secondaryDeleted?: Record<string, number>;
  nowMs: number;
}): {
  items: Array<number | string>;
  added: Record<string, number>;
  deleted: Record<string, number>;
} {
  const {
    primary = [],
    secondary = [],
    primaryAdded = {},
    secondaryAdded = {},
    primaryDeleted = {},
    secondaryDeleted = {},
    nowMs
  } = params;

  const seen = new Set<string>();
  const out: Array<number | string> = [];
  const nextAdded: Record<string, number> = {};
  const nextDeleted: Record<string, number> = {};

  for (const list of [primary, secondary]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (item === null || item === undefined || item === '') continue;
      const key = String(item);
      if (seen.has(key)) continue;
      seen.add(key);

      const addedAt = Math.max(Number(primaryAdded[key]) || 0, Number(secondaryAdded[key]) || 0);
      const deletedAt = Math.max(Number(primaryDeleted[key]) || 0, Number(secondaryDeleted[key]) || 0);

      if (deletedAt > 0 && deletedAt > addedAt) {
        if (!isTombstoneExpired(deletedAt, nowMs)) {
          nextDeleted[key] = deletedAt;
        }
        continue;
      }

      out.push(item);
      if (addedAt > 0) {
        nextAdded[key] = addedAt;
      }
    }
  }

  for (const delMap of [primaryDeleted, secondaryDeleted]) {
    for (const [key, rawTs] of Object.entries(delMap || {})) {
      if (seen.has(key)) continue;
      const ts = Number(rawTs) || 0;
      if (!isTombstoneExpired(ts, nowMs)) {
        nextDeleted[key] = Math.max(nextDeleted[key] || 0, ts);
      }
    }
  }

  return { items: out, added: nextAdded, deleted: nextDeleted };
}

function mergeItemListByIdWithTombstones<T extends Record<string, any>>(params: {
  localList: T[];
  remoteList: T[];
  maxItems?: number;
  localAdded?: Record<string, number>;
  remoteAdded?: Record<string, number>;
  localDeleted?: Record<string, number>;
  remoteDeleted?: Record<string, number>;
  nowMs?: number;
  fallbackItemTsField?: 'lastPlayTime' | 'addedAt';
}): {
  items: T[];
  added: Record<string, number>;
  deleted: Record<string, number>;
} {
  const {
    localList = [],
    remoteList = [],
    maxItems = 500,
    localAdded = {},
    remoteAdded = {},
    localDeleted = {},
    remoteDeleted = {},
    nowMs = Date.now(),
    fallbackItemTsField = 'lastPlayTime'
  } = params;

  const map = new Map<string, { item: T; order: number; itemTs: number }>();

  const ingest = (list: T[], baseOrder: number) => {
    if (!Array.isArray(list)) return;
    list.forEach((raw, idx) => {
      if (!raw || raw.id === undefined || raw.id === null) return;
      const key = String(raw.id);
      const prev = map.get(key);
      const rawFieldTs = Number(raw[fallbackItemTsField]) || 0;
      if (!prev) {
        map.set(key, { item: { ...raw }, order: baseOrder + idx, itemTs: rawFieldTs });
      } else {
        const mergedCount = Math.max(Number(prev.item.count) || 0, Number(raw.count) || 0);
        const prevTime = Number(prev.item.lastPlayTime) || 0;
        const nextTime = Number(raw.lastPlayTime) || 0;
        const mergedTime = Math.max(prevTime, nextTime);
        const newer = nextTime > prevTime ? raw : prev.item;
        const older = nextTime > prevTime ? prev.item : raw;
        const mergedAddedAt = Math.max(Number(prev.item.addedAt) || 0, Number(raw.addedAt) || 0);
        map.set(key, {
          item: {
            ...older,
            ...newer,
            ...(newer.picUrl ? {} : older.picUrl ? { picUrl: older.picUrl } : {}),
            ...(mergedCount > 0 || prev.item.count !== undefined || raw.count !== undefined
              ? { count: mergedCount || 1 }
              : {}),
            ...(mergedTime > 0 ? { lastPlayTime: mergedTime } : {}),
            ...(mergedAddedAt > 0 ? { addedAt: mergedAddedAt } : {})
          },
          order: Math.min(prev.order, baseOrder + idx),
          itemTs: Math.max(prev.itemTs, rawFieldTs)
        });
      }
    });
  };

  ingest(localList, 0);
  ingest(remoteList, 100000);

  const nextAdded: Record<string, number> = {};
  const nextDeleted: Record<string, number> = {};
  const surviving: Array<{ item: T; order: number; key: string; addedAt: number }> = [];

  for (const [key, entry] of map.entries()) {
    const addedAt = Math.max(
      Number(localAdded[key]) || 0,
      Number(remoteAdded[key]) || 0,
      entry.itemTs
    );
    const deletedAt = Math.max(Number(localDeleted[key]) || 0, Number(remoteDeleted[key]) || 0);
    if (deletedAt > 0 && deletedAt > addedAt) {
      if (!isTombstoneExpired(deletedAt, nowMs)) {
        nextDeleted[key] = deletedAt;
      }
      continue;
    }
    surviving.push({ item: entry.item, order: entry.order, key, addedAt });
  }

  for (const delMap of [localDeleted, remoteDeleted]) {
    for (const [key, rawTs] of Object.entries(delMap || {})) {
      if (map.has(key)) continue;
      const ts = Number(rawTs) || 0;
      if (!isTombstoneExpired(ts, nowMs)) {
        nextDeleted[key] = Math.max(nextDeleted[key] || 0, ts);
      }
    }
  }

  const sliced = surviving
    .sort((a, b) => {
      const ta = Number(a.item.lastPlayTime) || 0;
      const tb = Number(b.item.lastPlayTime) || 0;
      if (ta !== tb) return tb - ta;
      return a.order - b.order;
    })
    .slice(0, maxItems);

  // 注意：超过 maxItems 被截断的条目只保留在前 N 之外，绝不为其生成删除墓碑
  const items = sliced.map((entry) => {
    if (entry.addedAt > 0) {
      nextAdded[entry.key] = entry.addedAt;
    }
    return entry.item;
  });

  return { items, added: nextAdded, deleted: nextDeleted };
}

function mergeCustomPlaylistsWithTombstones(params: {
  localPlaylists: SyncCustomPlaylist[];
  remotePlaylists: SyncCustomPlaylist[];
  localAddedPlaylists?: Record<string, number>;
  remoteAddedPlaylists?: Record<string, number>;
  localDeletedPlaylists?: Record<string, number>;
  remoteDeletedPlaylists?: Record<string, number>;
  localAddedTracks?: Record<string, Record<string, number>>;
  remoteAddedTracks?: Record<string, Record<string, number>>;
  localDeletedTracks?: Record<string, Record<string, number>>;
  remoteDeletedTracks?: Record<string, Record<string, number>>;
  nowMs?: number;
}): {
  playlists: SyncCustomPlaylist[];
  addedPlaylists: Record<string, number>;
  deletedPlaylists: Record<string, number>;
  addedTracks: Record<string, Record<string, number>>;
  deletedTracks: Record<string, Record<string, number>>;
} {
  const {
    localPlaylists = [],
    remotePlaylists = [],
    localAddedPlaylists = {},
    remoteAddedPlaylists = {},
    localDeletedPlaylists = {},
    remoteDeletedPlaylists = {},
    localAddedTracks = {},
    remoteAddedTracks = {},
    localDeletedTracks = {},
    remoteDeletedTracks = {},
    nowMs = Date.now()
  } = params;

  const map = new Map<string, SyncCustomPlaylist>();

  const ingest = (list: SyncCustomPlaylist[]) => {
    if (!Array.isArray(list)) return;
    for (const pl of list) {
      if (!pl || pl.id === undefined || pl.id === null) continue;
      const key = String(pl.id);
      const existing = map.get(key);
      if (!existing) {
        map.set(key, {
          ...pl,
          tracks: Array.isArray(pl.tracks) ? pl.tracks : []
        });
      } else {
        const existingTs = Number(existing.updatedAt) || 0;
        const incomingTs = Number(pl.updatedAt) || 0;
        const newerMeta = incomingTs > existingTs ? pl : existing;
        const mergedUpdatedAt = Math.max(existingTs, incomingTs);
        const prevSecondary = Array.isArray((existing as any)._secondaryTracks)
          ? ((existing as any)._secondaryTracks as any[])
          : [];
        const nextSecondary = Array.isArray(pl.tracks) ? pl.tracks : [];
        map.set(key, {
          ...existing,
          ...newerMeta,
          tracks: existing.tracks,
          _secondaryTracks:
            prevSecondary.length > 0 ? [...prevSecondary, ...nextSecondary] : nextSecondary,
          updatedAt: mergedUpdatedAt > 0 ? mergedUpdatedAt : undefined
        } as any);
      }
    }
  };

  ingest(localPlaylists);
  ingest(remotePlaylists);

  const playlists: SyncCustomPlaylist[] = [];
  const nextAddedPlaylists: Record<string, number> = {};
  const nextDeletedPlaylists: Record<string, number> = {};
  const nextAddedTracks: Record<string, Record<string, number>> = {};
  const nextDeletedTracks: Record<string, Record<string, number>> = {};

  for (const [key, rawPl] of map.entries()) {
    const secondaryTracks = Array.isArray((rawPl as any)._secondaryTracks)
      ? ((rawPl as any)._secondaryTracks as any[])
      : [];
    const { _secondaryTracks, ...cleanPl } = rawPl as any;

    const plAddedAt = Math.max(
      Number(localAddedPlaylists[key]) || 0,
      Number(remoteAddedPlaylists[key]) || 0,
      Number(cleanPl.updatedAt) || 0
    );
    const plDeletedAt = Math.max(
      Number(localDeletedPlaylists[key]) || 0,
      Number(remoteDeletedPlaylists[key]) || 0
    );

    if (plDeletedAt > 0 && plDeletedAt > plAddedAt) {
      if (!isTombstoneExpired(plDeletedAt, nowMs)) {
        nextDeletedPlaylists[key] = plDeletedAt;
      }
      continue;
    }

    const trackMerge = mergeItemListByIdWithTombstones({
      localList: Array.isArray(cleanPl.tracks) ? cleanPl.tracks : [],
      remoteList: secondaryTracks,
      maxItems: 1000,
      localAdded: localAddedTracks[key],
      remoteAdded: remoteAddedTracks[key],
      localDeleted: localDeletedTracks[key],
      remoteDeleted: remoteDeletedTracks[key],
      nowMs,
      fallbackItemTsField: 'addedAt'
    });

    playlists.push({
      ...cleanPl,
      tracks: trackMerge.items,
      // Merging a legacy copy is not a user edit. A deletion may arrive on the next sync.
      updatedAt: plAddedAt > 0 ? plAddedAt : undefined
    });
    if (plAddedAt > 0) {
      nextAddedPlaylists[key] = plAddedAt;
    }
    if (Object.keys(trackMerge.added).length > 0) {
      nextAddedTracks[key] = trackMerge.added;
    }
    if (Object.keys(trackMerge.deleted).length > 0) {
      nextDeletedTracks[key] = trackMerge.deleted;
    }
  }

  for (const delMap of [localDeletedPlaylists, remoteDeletedPlaylists]) {
    for (const [key, rawTs] of Object.entries(delMap || {})) {
      if (map.has(key)) continue;
      const ts = Number(rawTs) || 0;
      if (!isTombstoneExpired(ts, nowMs)) {
        nextDeletedPlaylists[key] = Math.max(nextDeletedPlaylists[key] || 0, ts);
      }
    }
  }

  return {
    playlists,
    addedPlaylists: nextAddedPlaylists,
    deletedPlaylists: nextDeletedPlaylists,
    addedTracks: nextAddedTracks,
    deletedTracks: nextDeletedTracks
  };
}

/**
 * 合并双方自建歌单：按歌单 ID 合并，支持歌单级及歌单内曲目级删除墓碑（向后兼容 2 参调用）
 */
export function mergeCustomPlaylists(
  localPlaylists: SyncCustomPlaylist[] = [],
  remotePlaylists: SyncCustomPlaylist[] = [],
  options?: {
    localTombstones?: SyncTombstones;
    remoteTombstones?: SyncTombstones;
    localItemTimestamps?: SyncItemTimestamps;
    remoteItemTimestamps?: SyncItemTimestamps;
    nowMs?: number;
  }
): SyncCustomPlaylist[] {
  return mergeCustomPlaylistsWithTombstones({
    localPlaylists,
    remotePlaylists,
    localAddedPlaylists: options?.localItemTimestamps?.customPlaylists,
    remoteAddedPlaylists: options?.remoteItemTimestamps?.customPlaylists,
    localDeletedPlaylists: options?.localTombstones?.customPlaylists,
    remoteDeletedPlaylists: options?.remoteTombstones?.customPlaylists,
    localAddedTracks: options?.localItemTimestamps?.playlistTracks,
    remoteAddedTracks: options?.remoteItemTimestamps?.playlistTracks,
    localDeletedTracks: options?.localTombstones?.playlistTracks,
    remoteDeletedTracks: options?.remoteTombstones?.playlistTracks,
    nowMs: options?.nowMs ?? Date.now()
  }).playlists;
}

/**
 * 幂等最大值合并听歌统计数据
 */
export function mergeListeningStatsSnapshots(
  local?: SyncListeningStatsData,
  remote?: SyncListeningStatsData
): SyncListeningStatsData | undefined {
  if (!local && !remote) return undefined;
  const a = local || { totalSeconds: 0, dailySeconds: {}, hourlySeconds: Array(24).fill(0), songs: {}, artists: {} };
  const b = remote || { totalSeconds: 0, dailySeconds: {}, hourlySeconds: Array(24).fill(0), songs: {}, artists: {} };

  const dailySeconds: Record<string, number> = {};
  for (const day of new Set([...Object.keys(a.dailySeconds || {}), ...Object.keys(b.dailySeconds || {})])) {
    const val = Math.max(Number(a.dailySeconds?.[day]) || 0, Number(b.dailySeconds?.[day]) || 0);
    if (val > 0) dailySeconds[day] = val;
  }

  const hourlySeconds = Array.from({ length: 24 }, (_, i) =>
    Math.max(Number(a.hourlySeconds?.[i]) || 0, Number(b.hourlySeconds?.[i]) || 0)
  );

  const songs: Record<string, SyncListeningSongStat> = {};
  for (const key of new Set([...Object.keys(a.songs || {}), ...Object.keys(b.songs || {})])) {
    const sa = a.songs?.[key];
    const sb = b.songs?.[key];
    if (sa && sb) {
      songs[key] = {
        id: sa.id || sb.id || key,
        name: sa.name || sb.name || '未知歌曲',
        artist: sa.artist || sb.artist || '',
        cover: sa.cover || sb.cover || '',
        seconds: Math.max(Number(sa.seconds) || 0, Number(sb.seconds) || 0),
        plays: Math.max(Number(sa.plays) || 0, Number(sb.plays) || 0)
      };
    } else if (sa || sb) {
      songs[key] = { ...(sa || sb)! };
    }
  }

  const artists: Record<string, number> = {};
  for (const ar of new Set([...Object.keys(a.artists || {}), ...Object.keys(b.artists || {})])) {
    const val = Math.max(Number(a.artists?.[ar]) || 0, Number(b.artists?.[ar]) || 0);
    if (ar.trim() && val > 0) artists[ar] = val;
  }

  const dailySum = Object.values(dailySeconds).reduce((acc, v) => acc + v, 0);
  const totalSeconds = Math.max(Number(a.totalSeconds) || 0, Number(b.totalSeconds) || 0, dailySum);

  return { totalSeconds, dailySeconds, hourlySeconds, songs, artists };
}

function canonicalizeTsMapForDigest(m?: Record<string, number> | null): Array<[string, number]> {
  if (!m || typeof m !== 'object') return [];
  return Object.entries(m)
    .map(([k, v]) => [String(k), Number(v) || 0] as [string, number])
    .filter(([k, ts]) => Boolean(k) && ts > 0)
    .sort(([a], [b]) => a.localeCompare(b));
}

function canonicalizeTombstonesForDigest(t?: SyncTombstones | null) {
  const favorites = canonicalizeTsMapForDigest(t?.favorites);
  const dislikes = canonicalizeTsMapForDigest(t?.dislikes);
  const customPlaylists = canonicalizeTsMapForDigest(t?.customPlaylists);
  const playlistTracks = t?.playlistTracks
    ? Object.entries(t.playlistTracks)
        .map(([plId, tm]) => [String(plId), canonicalizeTsMapForDigest(tm)] as const)
        .filter(([, entries]) => entries.length > 0)
        .sort(([a], [b]) => a.localeCompare(b))
    : [];
  const playHistory: Record<string, Array<[string, number]>> = {};
  for (const bucket of MERGE_HISTORY_BUCKETS) {
    const entries = canonicalizeTsMapForDigest(t?.playHistory?.[bucket]);
    if (entries.length > 0) {
      playHistory[bucket] = entries;
    }
  }
  return { favorites, dislikes, customPlaylists, playlistTracks, playHistory };
}

export function selectFavoriteTrackSnapshots(
  ids: Array<number | string>,
  preferred?: CloudSyncSnapshot['favoriteTrackSnapshots'],
  fallback?: CloudSyncSnapshot['favoriteTrackSnapshots']
): Record<string, ExternalFavoriteSnapshot> {
  const snapshots: Record<string, ExternalFavoriteSnapshot> = {};
  for (const id of ids) {
    if (typeof id !== 'string' || !id.startsWith('ext_')) continue;
    const first = preferred?.[id];
    const second = fallback?.[id];
    if (first?.id === id) snapshots[id] = first;
    else if (second?.id === id) snapshots[id] = second;
  }
  return snapshots;
}

/**
 * 计算快照核心数据指纹（忽略 revision/updatedAt 等易变元信息），用于判断本地是否有未同步改动
 */
export function computeSyncSnapshotDigest(snapshot: Partial<CloudSyncSnapshot> | null | undefined): string {
  if (!snapshot || typeof snapshot !== 'object') return '';
  const favs = Array.isArray(snapshot.favoriteList)
    ? [...new Set(snapshot.favoriteList.map(String))].sort()
    : [];
  const dislikes = Array.isArray(snapshot.dislikeList)
    ? [...new Set(snapshot.dislikeList.map(String))].sort()
    : [];
  const musicHist = Array.isArray(snapshot.playHistory?.musicHistory)
    ? snapshot.playHistory!.musicHistory.map((s: any) => `${s?.id}:${s?.count || 0}`).sort()
    : [];
  const playlists = Array.isArray(snapshot.customPlaylists)
    ? snapshot.customPlaylists
        .map((p) => `${p.id}:${p.name}:${(p.tracks || []).map((t: any) => String(t?.id)).sort().join(',')}`)
        .sort()
    : [];
  const prefEntries = snapshot.preferences?.data
    ? Object.entries(snapshot.preferences.data)
        .sort(([k1], [k2]) => k1.localeCompare(k2))
    : [];
  const statsTotal = Number(snapshot.listeningStats?.totalSeconds) || 0;
  const tombstones = canonicalizeTombstonesForDigest(snapshot.tombstones);
  const favorites = selectFavoriteTrackSnapshots(favs, snapshot.favoriteTrackSnapshots);
  return JSON.stringify({
    favs, dislikes, musicHist, playlists, prefEntries, statsTotal, tombstones,
    ...(Object.keys(favorites).length ? { favoriteTrackSnapshots: favorites } : {})
  });
}

function hasAnyTombstoneEntries(t?: SyncTombstones | null): boolean {
  if (!t || typeof t !== 'object') return false;
  if (Object.keys(t.favorites || {}).length > 0) return true;
  if (Object.keys(t.dislikes || {}).length > 0) return true;
  if (Object.keys(t.customPlaylists || {}).length > 0) return true;
  if (t.playlistTracks && Object.values(t.playlistTracks).some((m) => m && Object.keys(m).length > 0)) {
    return true;
  }
  if (t.playHistory && MERGE_HISTORY_BUCKETS.some((b) => Object.keys(t.playHistory?.[b] || {}).length > 0)) {
    return true;
  }
  return false;
}

function hasMeaningfulData(snapshot: Partial<CloudSyncSnapshot> | null | undefined): boolean {
  if (!snapshot) return false;
  if ((snapshot.favoriteList?.length || 0) > 0) return true;
  if ((snapshot.dislikeList?.length || 0) > 0) return true;
  if ((snapshot.playHistory?.musicHistory?.length || 0) > 0) return true;
  if ((snapshot.customPlaylists?.length || 0) > 0) return true;
  if ((snapshot.listeningStats?.totalSeconds || 0) > 0) return true;
  if (hasAnyTombstoneEntries(snapshot.tombstones)) return true;
  return false;
}

/**
 * 检测是否发生多端并发更新冲突：
 * 云端自上次同步后已被其他设备更新（updated_at / revision 前进），且本地也存在未同步改动并与云端不一致
 */
export function detectSyncConflict(input: ConflictDetectionInput): ConflictDetectionResult {
  const localRevision = Math.max(0, Number(input.localSnapshot.revision) || 0);
  const remoteRevision = Math.max(0, Number(input.remoteSnapshot?.revision) || 0);

  if (!input.remoteSnapshot) {
    return {
      hasConflict: false,
      remoteChanged: false,
      localChanged: true,
      localRevision,
      remoteRevision: 0,
      reason: 'no-remote'
    };
  }

  const localDigest = computeSyncSnapshotDigest(input.localSnapshot);
  const remoteDigest = computeSyncSnapshotDigest(input.remoteSnapshot);

  if (localDigest === remoteDigest) {
    return {
      hasConflict: false,
      remoteChanged: false,
      localChanged: false,
      localRevision,
      remoteRevision,
      reason: 'already-identical'
    };
  }

  const isDifferentDevice =
    Boolean(input.currentDeviceId && input.remoteSnapshot.deviceId) &&
    input.remoteSnapshot.deviceId !== input.currentDeviceId;

  const hasBaseline = input.lastRemoteUpdatedAt > 0 || input.lastSyncedRevision > 0;

  const remoteChanged = hasBaseline
    ? (input.remoteUpdatedAt > input.lastRemoteUpdatedAt && input.lastRemoteUpdatedAt > 0) ||
      (remoteRevision > input.lastSyncedRevision && input.lastSyncedRevision > 0)
    : hasMeaningfulData(input.remoteSnapshot);

  const localChanged = hasBaseline
    ? Boolean(input.lastSyncedLocalDigest) && localDigest !== input.lastSyncedLocalDigest
    : hasMeaningfulData(input.localSnapshot);

  // 若两台设备同时都有变更（或首次关联两端皆有不同非空数据），触发三选一冲突对话框
  const hasConflict = remoteChanged && localChanged && (isDifferentDevice || !hasBaseline || remoteRevision > input.lastSyncedRevision || input.remoteUpdatedAt > input.lastRemoteUpdatedAt);

  return {
    hasConflict,
    remoteChanged,
    localChanged,
    localRevision,
    remoteRevision,
    reason: hasConflict
      ? hasBaseline
        ? 'concurrent-modification'
        : 'initial-two-sided-divergence'
      : remoteChanged
        ? 'remote-only-updated'
        : 'local-only-updated'
  };
}

/**
 * 智能合并本地与云端快照：
 * - favoriteList / dislikeList：LWW 删除墓碑与新增时间戳合并（删除后重加、回滚恢复可存活）
 * - customPlaylists：歌单级与歌单内曲目级均支持删除墓碑合并
 * - playHistory：各分类按条目 ID + LWW 墓碑合并，容量截断条目不产生墓碑
 * - listeningStats：幂等最大值合并
 * - preferences：比较修改时间戳，保留较新修改时间的一侧配置
 * - revision：单调递增 max(local.revision, remote.revision) + 1
 */
export function smartMergeCloudSnapshots(
  local: CloudSyncSnapshot,
  remote: Partial<CloudSyncSnapshot> | null | undefined,
  nowMs: number = Date.now()
): CloudSyncSnapshot {
  if (!remote || typeof remote !== 'object') {
    return {
      ...local,
      ...(Array.isArray(local.playHistory?.musicHistory) && {
        playHistory: { ...local.playHistory, musicHistory: local.playHistory.musicHistory.map(portableHistoryTrack) }
      }),
      revision: Math.max(1, (Number(local.revision) || 0) + 1),
      clientUpdatedAt: nowMs,
      updatedAt: nowMs
    };
  }

  const nextRevision = Math.max(Number(local.revision) || 0, Number(remote.revision) || 0) + 1;

  const musicMerge = mergeItemListByIdWithTombstones({
    localList: local.playHistory?.musicHistory || [],
    remoteList: remote.playHistory?.musicHistory || [],
    maxItems: 500,
    localAdded: local.itemTimestamps?.playHistory?.musicHistory,
    remoteAdded: remote.itemTimestamps?.playHistory?.musicHistory,
    localDeleted: local.tombstones?.playHistory?.musicHistory,
    remoteDeleted: remote.tombstones?.playHistory?.musicHistory,
    nowMs
  });
  const playlistHistMerge = mergeItemListByIdWithTombstones({
    localList: local.playHistory?.playlistHistory || [],
    remoteList: remote.playHistory?.playlistHistory || [],
    maxItems: 200,
    localAdded: local.itemTimestamps?.playHistory?.playlistHistory,
    remoteAdded: remote.itemTimestamps?.playHistory?.playlistHistory,
    localDeleted: local.tombstones?.playHistory?.playlistHistory,
    remoteDeleted: remote.tombstones?.playHistory?.playlistHistory,
    nowMs
  });
  const albumHistMerge = mergeItemListByIdWithTombstones({
    localList: local.playHistory?.albumHistory || [],
    remoteList: remote.playHistory?.albumHistory || [],
    maxItems: 200,
    localAdded: local.itemTimestamps?.playHistory?.albumHistory,
    remoteAdded: remote.itemTimestamps?.playHistory?.albumHistory,
    localDeleted: local.tombstones?.playHistory?.albumHistory,
    remoteDeleted: remote.tombstones?.playHistory?.albumHistory,
    nowMs
  });
  const podcastHistMerge = mergeItemListByIdWithTombstones({
    localList: local.playHistory?.podcastHistory || [],
    remoteList: remote.playHistory?.podcastHistory || [],
    maxItems: 200,
    localAdded: local.itemTimestamps?.playHistory?.podcastHistory,
    remoteAdded: remote.itemTimestamps?.playHistory?.podcastHistory,
    localDeleted: local.tombstones?.playHistory?.podcastHistory,
    remoteDeleted: remote.tombstones?.playHistory?.podcastHistory,
    nowMs
  });
  const podcastRadioHistMerge = mergeItemListByIdWithTombstones({
    localList: local.playHistory?.podcastRadioHistory || [],
    remoteList: remote.playHistory?.podcastRadioHistory || [],
    maxItems: 200,
    localAdded: local.itemTimestamps?.playHistory?.podcastRadioHistory,
    remoteAdded: remote.itemTimestamps?.playHistory?.podcastRadioHistory,
    localDeleted: local.tombstones?.playHistory?.podcastRadioHistory,
    remoteDeleted: remote.tombstones?.playHistory?.podcastRadioHistory,
    nowMs
  });

  const mergedHistory = {
    musicHistory: musicMerge.items.map(portableHistoryTrack),
    playlistHistory: playlistHistMerge.items,
    albumHistory: albumHistMerge.items,
    podcastHistory: podcastHistMerge.items,
    podcastRadioHistory: podcastRadioHistMerge.items
  };

  const favMerge = mergeIdListWithTombstones({
    primary: local.favoriteList || [],
    secondary: remote.favoriteList || [],
    primaryAdded: local.itemTimestamps?.favorites,
    secondaryAdded: remote.itemTimestamps?.favorites,
    primaryDeleted: local.tombstones?.favorites,
    secondaryDeleted: remote.tombstones?.favorites,
    nowMs
  });

  const dislikeMerge = mergeIdListWithTombstones({
    primary: local.dislikeList || [],
    secondary: remote.dislikeList || [],
    primaryAdded: local.itemTimestamps?.dislikes,
    secondaryAdded: remote.itemTimestamps?.dislikes,
    primaryDeleted: local.tombstones?.dislikes,
    secondaryDeleted: remote.tombstones?.dislikes,
    nowMs
  });

  const playlistMerge = mergeCustomPlaylistsWithTombstones({
    localPlaylists: local.customPlaylists || [],
    remotePlaylists: remote.customPlaylists || [],
    localAddedPlaylists: local.itemTimestamps?.customPlaylists,
    remoteAddedPlaylists: remote.itemTimestamps?.customPlaylists,
    localDeletedPlaylists: local.tombstones?.customPlaylists,
    remoteDeletedPlaylists: remote.tombstones?.customPlaylists,
    localAddedTracks: local.itemTimestamps?.playlistTracks,
    remoteAddedTracks: remote.itemTimestamps?.playlistTracks,
    localDeletedTracks: local.tombstones?.playlistTracks,
    remoteDeletedTracks: remote.tombstones?.playlistTracks,
    nowMs
  });

  const nextTombstones: SyncTombstones = {};
  if (Object.keys(favMerge.deleted).length > 0) nextTombstones.favorites = favMerge.deleted;
  if (Object.keys(dislikeMerge.deleted).length > 0) nextTombstones.dislikes = dislikeMerge.deleted;
  if (Object.keys(playlistMerge.deletedPlaylists).length > 0) {
    nextTombstones.customPlaylists = playlistMerge.deletedPlaylists;
  }
  if (Object.keys(playlistMerge.deletedTracks).length > 0) {
    nextTombstones.playlistTracks = playlistMerge.deletedTracks;
  }
  const histTombstones: SyncPlayHistoryTombstones = {};
  if (Object.keys(musicMerge.deleted).length > 0) histTombstones.musicHistory = musicMerge.deleted;
  if (Object.keys(playlistHistMerge.deleted).length > 0) {
    histTombstones.playlistHistory = playlistHistMerge.deleted;
  }
  if (Object.keys(albumHistMerge.deleted).length > 0) {
    histTombstones.albumHistory = albumHistMerge.deleted;
  }
  if (Object.keys(podcastHistMerge.deleted).length > 0) {
    histTombstones.podcastHistory = podcastHistMerge.deleted;
  }
  if (Object.keys(podcastRadioHistMerge.deleted).length > 0) {
    histTombstones.podcastRadioHistory = podcastRadioHistMerge.deleted;
  }
  if (Object.keys(histTombstones).length > 0) nextTombstones.playHistory = histTombstones;

  const nextItemTimestamps: SyncItemTimestamps = {};
  if (Object.keys(favMerge.added).length > 0) nextItemTimestamps.favorites = favMerge.added;
  if (Object.keys(dislikeMerge.added).length > 0) nextItemTimestamps.dislikes = dislikeMerge.added;
  if (Object.keys(playlistMerge.addedPlaylists).length > 0) {
    nextItemTimestamps.customPlaylists = playlistMerge.addedPlaylists;
  }
  if (Object.keys(playlistMerge.addedTracks).length > 0) {
    nextItemTimestamps.playlistTracks = playlistMerge.addedTracks;
  }
  const histAdded: SyncPlayHistoryTombstones = {};
  if (Object.keys(musicMerge.added).length > 0) histAdded.musicHistory = musicMerge.added;
  if (Object.keys(playlistHistMerge.added).length > 0) {
    histAdded.playlistHistory = playlistHistMerge.added;
  }
  if (Object.keys(albumHistMerge.added).length > 0) histAdded.albumHistory = albumHistMerge.added;
  if (Object.keys(podcastHistMerge.added).length > 0) {
    histAdded.podcastHistory = podcastHistMerge.added;
  }
  if (Object.keys(podcastRadioHistMerge.added).length > 0) {
    histAdded.podcastRadioHistory = podcastRadioHistMerge.added;
  }
  if (Object.keys(histAdded).length > 0) nextItemTimestamps.playHistory = histAdded;

  const localPrefTs = resolvePreferencesUpdatedAt(local);
  const remotePrefTs = resolvePreferencesUpdatedAt(remote);

  let mergedPreferences: SyncPreferencesBlock | undefined;
  if (local.preferences && remote.preferences) {
    if (remotePrefTs > localPrefTs) {
      mergedPreferences = {
        updatedAt: remotePrefTs,
        data: { ...local.preferences.data, ...remote.preferences.data }
      };
    } else if (localPrefTs > remotePrefTs) {
      mergedPreferences = {
        updatedAt: localPrefTs,
        data: { ...remote.preferences.data, ...local.preferences.data }
      };
    } else if (localPrefTs === 0) {
      mergedPreferences = {
        updatedAt: 0,
        data: { ...local.preferences.data, ...remote.preferences.data }
      };
    } else {
      mergedPreferences = {
        updatedAt: localPrefTs,
        data: { ...remote.preferences.data, ...local.preferences.data }
      };
    }
  } else if (local.preferences) {
    mergedPreferences = { updatedAt: localPrefTs, data: { ...local.preferences.data } };
  } else if (remote.preferences) {
    mergedPreferences = { updatedAt: remotePrefTs, data: { ...remote.preferences.data } };
  }

  const localIsNewer = Number(local.clientUpdatedAt || local.updatedAt) >= Number(remote.clientUpdatedAt || remote.updatedAt || 0);
  const favoriteTrackSnapshots = selectFavoriteTrackSnapshots(
    favMerge.items,
    localIsNewer ? local.favoriteTrackSnapshots : remote.favoriteTrackSnapshots,
    localIsNewer ? remote.favoriteTrackSnapshots : local.favoriteTrackSnapshots
  );
  return {
    schema: 'xiaopang-music-sync-v1',
    revision: nextRevision,
    clientUpdatedAt: nowMs,
    updatedAt: nowMs,
    deviceId: local.deviceId,
    deviceName: local.deviceName,
    playHistory: mergedHistory,
    favoriteList: favMerge.items,
    ...(Object.keys(favoriteTrackSnapshots).length ? { favoriteTrackSnapshots } : {}),
    dislikeList: dislikeMerge.items,
    customPlaylists: playlistMerge.playlists,
    listeningStats: mergeListeningStatsSnapshots(local.listeningStats, remote.listeningStats),
    ...(mergedPreferences ? { preferences: mergedPreferences } : {}),
    ...(hasAnyTombstoneEntries(nextTombstones) ? { tombstones: nextTombstones } : {}),
    ...(Object.keys(nextItemTimestamps).length > 0 ? { itemTimestamps: nextItemTimestamps } : {})
  };
}

export function resolvePreferencesUpdatedAt(
  snapshot: Partial<CloudSyncSnapshot> | null | undefined
): number {
  const raw = snapshot?.preferences?.updatedAt;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return raw;
  }
  return 0;
}

export interface SyncConflictDiffPreview {
  localOnlyFavorites: number;
  remoteOnlyFavorites: number;
  localOnlyHistory: number;
  remoteOnlyHistory: number;
  localAddedTotal: number;
  remoteAddedTotal: number;
}

function collectSnapshotSongIdSet(snapshot?: Partial<CloudSyncSnapshot> | null): Set<string> {
  const ids = new Set<string>();
  if (!snapshot) return ids;
  for (const fav of snapshot.favoriteList || []) {
    if (fav !== null && fav !== undefined && fav !== '') ids.add(String(fav));
  }
  for (const song of snapshot.playHistory?.musicHistory || []) {
    if (song?.id !== null && song?.id !== undefined && song?.id !== '') ids.add(String(song.id));
  }
  for (const pl of snapshot.customPlaylists || []) {
    for (const track of pl?.tracks || []) {
      if (track?.id !== null && track?.id !== undefined && track?.id !== '') {
        ids.add(String(track.id));
      }
    }
  }
  return ids;
}

/**
 * 计算冲突弹窗差异预览：「本机新增 X 首 / 云端新增 Y 首」
 */
export function computeSyncConflictDiff(
  local: Partial<CloudSyncSnapshot> | null | undefined,
  remote: Partial<CloudSyncSnapshot> | null | undefined
): SyncConflictDiffPreview {
  const localFavSet = new Set((local?.favoriteList || []).map(String));
  const remoteFavSet = new Set((remote?.favoriteList || []).map(String));
  let localOnlyFavorites = 0;
  let remoteOnlyFavorites = 0;
  for (const id of localFavSet) {
    if (!remoteFavSet.has(id)) localOnlyFavorites++;
  }
  for (const id of remoteFavSet) {
    if (!localFavSet.has(id)) remoteOnlyFavorites++;
  }

  const localHistSet = new Set((local?.playHistory?.musicHistory || []).map((s: any) => String(s?.id)));
  const remoteHistSet = new Set((remote?.playHistory?.musicHistory || []).map((s: any) => String(s?.id)));
  let localOnlyHistory = 0;
  let remoteOnlyHistory = 0;
  for (const id of localHistSet) {
    if (id && !remoteHistSet.has(id)) localOnlyHistory++;
  }
  for (const id of remoteHistSet) {
    if (id && !localHistSet.has(id)) remoteOnlyHistory++;
  }

  const localAll = collectSnapshotSongIdSet(local);
  const remoteAll = collectSnapshotSongIdSet(remote);
  let localAddedTotal = 0;
  let remoteAddedTotal = 0;
  for (const id of localAll) {
    if (!remoteAll.has(id)) localAddedTotal++;
  }
  for (const id of remoteAll) {
    if (!localAll.has(id)) remoteAddedTotal++;
  }

  return {
    localOnlyFavorites,
    remoteOnlyFavorites,
    localOnlyHistory,
    remoteOnlyHistory,
    localAddedTotal,
    remoteAddedTotal
  };
}

export type LocalBackupReason =
  | 'before-merge'
  | 'before-use-remote'
  | 'before-overwrite'
  | 'before-prefs-overwrite'
  | 'before-import'
  | 'before-rollback';

export interface LocalSyncBackupRecord {
  id: string;
  createdAt: number;
  reason: LocalBackupReason;
  revision: number;
  deviceName: string;
  favoritesCount: number;
  songsCount: number;
  snapshot: CloudSyncSnapshot;
}

/**
 * 仅保留最近 maxCount（默认 5）份本地快照，按时间倒序排列
 */
export function pruneBackupSnapshots(
  records: LocalSyncBackupRecord[],
  maxCount = 5
): LocalSyncBackupRecord[] {
  const limit = Math.max(1, Math.min(10, Math.floor(maxCount)));
  return [...records]
    .filter((r) => r && r.id && r.snapshot)
    .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
    .slice(0, limit);
}

/**
 * 格式化上次同步的轻量相对时间文案（如「刚刚 / 15 分钟前 / 2 小时前」，从未同步返回「尚未同步」）
 */
export function formatRelativeSyncTime(
  ts: number | null | undefined,
  nowMs: number = Date.now()
): string {
  const numericTs = Number(ts);
  if (!Number.isFinite(numericTs) || numericTs <= 0) {
    return '尚未同步';
  }
  const safeNow = Number.isFinite(nowMs) && nowMs > 0 ? nowMs : Date.now();
  const diffSec = Math.max(0, Math.floor((safeNow - numericTs) / 1000));
  if (diffSec < 60) {
    return '刚刚';
  }
  if (diffSec < 3600) {
    return `${Math.floor(diffSec / 60)} 分钟前`;
  }
  if (diffSec < 86400) {
    return `${Math.floor(diffSec / 3600)} 小时前`;
  }
  if (diffSec < 86400 * 30) {
    return `${Math.floor(diffSec / 86400)} 天前`;
  }
  const date = new Date(numericTs);
  const nowDate = new Date(safeNow);
  if (date.getFullYear() === nowDate.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日`;
  }
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

export interface SyncMergeDiffEntry {
  id: string;
  title: string;
  subtitle: string;
  source: 'local' | 'remote' | 'both';
  kind: 'favorite' | 'history' | 'playlist';
}

export interface SyncMergePreview {
  hasRemote: boolean;
  hasChanges: boolean;
  localOnlyFavorites: number;
  remoteOnlyFavorites: number;
  addedFavorites: number;
  localOnlyHistory: number;
  remoteOnlyHistory: number;
  addedHistory: number;
  localOnlyPlaylists: number;
  remoteOnlyPlaylists: number;
  updatedPlaylists: number;
  addedPlaylists: number;
  summaryText: string;
  diffItems: {
    favorites: SyncMergeDiffEntry[];
    history: SyncMergeDiffEntry[];
    playlists: SyncMergeDiffEntry[];
  };
}

function formatSongArtistLabel(song: any): string {
  if (!song || typeof song !== 'object') return '';
  if (Array.isArray(song.ar) && song.ar.length > 0) {
    return song.ar
      .map((a: any) => a?.name)
      .filter(Boolean)
      .join(' / ');
  }
  if (typeof song.artist === 'string') return song.artist;
  return '';
}

function buildSongTitleLookup(
  local?: Partial<CloudSyncSnapshot> | null,
  remote?: Partial<CloudSyncSnapshot> | null
): Map<string, { name: string; artist: string }> {
  const map = new Map<string, { name: string; artist: string }>();
  const registerSong = (song: any) => {
    if (!song || song.id === undefined || song.id === null || song.id === '') return;
    const id = String(song.id);
    const name = String(song.name || '').trim();
    if (!name || map.has(id)) return;
    map.set(id, { name, artist: formatSongArtistLabel(song) });
  };
  for (const snap of [local, remote]) {
    if (!snap) continue;
    for (const s of snap.playHistory?.musicHistory || []) registerSong(s);
    for (const pl of snap.customPlaylists || []) {
      for (const t of pl?.tracks || []) registerSong(t);
    }
    if (snap.listeningStats?.songs) {
      for (const [key, stat] of Object.entries(snap.listeningStats.songs)) {
        const id = String(stat?.id || key || '').trim();
        const name = String(stat?.name || '').trim();
        if (id && name && !map.has(id)) {
          map.set(id, { name, artist: String(stat?.artist || '') });
        }
      }
    }
  }
  return map;
}

/**
 * 同步前计算本地与云端变更预览：
 * 返回预计合并的收藏/历史/歌单数量、人类可读摘要以及可展开差异列表
 */
export function computeSyncMergePreview(
  local: Partial<CloudSyncSnapshot> | null | undefined,
  remote: Partial<CloudSyncSnapshot> | null | undefined
): SyncMergePreview {
  const hasRemote = Boolean(remote && typeof remote === 'object');
  const songLookup = buildSongTitleLookup(local, remote);

  const normalizeIds = (arr?: Array<number | string>): string[] => {
    if (!Array.isArray(arr)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of arr) {
      if (raw === null || raw === undefined || raw === '') continue;
      const id = String(raw);
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out;
  };

  const localFavIds = normalizeIds(local?.favoriteList);
  const remoteFavIds = normalizeIds(remote?.favoriteList);
  const localFavSet = new Set(localFavIds);
  const remoteFavSet = new Set(remoteFavIds);

  const favoriteDiffs: SyncMergeDiffEntry[] = [];
  let localOnlyFavorites = 0;
  let remoteOnlyFavorites = 0;

  for (const id of remoteFavIds) {
    if (!localFavSet.has(id)) {
      remoteOnlyFavorites++;
      if (favoriteDiffs.length < 30) {
        const meta = songLookup.get(id);
        favoriteDiffs.push({
          id,
          title: meta?.name || `歌曲 #${id}`,
          subtitle: meta?.artist ? `${meta.artist} · 云端新增收藏` : '云端新增收藏',
          source: 'remote',
          kind: 'favorite'
        });
      }
    }
  }
  for (const id of localFavIds) {
    if (!remoteFavSet.has(id)) {
      localOnlyFavorites++;
      if (favoriteDiffs.length < 30) {
        const meta = songLookup.get(id);
        favoriteDiffs.push({
          id,
          title: meta?.name || `歌曲 #${id}`,
          subtitle: meta?.artist ? `${meta.artist} · 本机新增收藏` : '本机新增收藏',
          source: 'local',
          kind: 'favorite'
        });
      }
    }
  }

  const indexSongs = (list: any[] = []): Map<string, any> => {
    const m = new Map<string, any>();
    if (!Array.isArray(list)) return m;
    for (const s of list) {
      if (!s || s.id === undefined || s.id === null || s.id === '') continue;
      const id = String(s.id);
      if (!m.has(id)) m.set(id, s);
    }
    return m;
  };

  const localHistMap = indexSongs(local?.playHistory?.musicHistory || []);
  const remoteHistMap = indexSongs(remote?.playHistory?.musicHistory || []);
  const historyDiffs: SyncMergeDiffEntry[] = [];
  let localOnlyHistory = 0;
  let remoteOnlyHistory = 0;

  for (const [id, song] of remoteHistMap.entries()) {
    if (!localHistMap.has(id)) {
      remoteOnlyHistory++;
      if (historyDiffs.length < 30) {
        const artist = formatSongArtistLabel(song);
        historyDiffs.push({
          id,
          title: String(song?.name || `歌曲 #${id}`),
          subtitle: artist ? `${artist} · 云端新增历史` : '云端新增历史',
          source: 'remote',
          kind: 'history'
        });
      }
    }
  }
  for (const [id, song] of localHistMap.entries()) {
    if (!remoteHistMap.has(id)) {
      localOnlyHistory++;
      if (historyDiffs.length < 30) {
        const artist = formatSongArtistLabel(song);
        historyDiffs.push({
          id,
          title: String(song?.name || `歌曲 #${id}`),
          subtitle: artist ? `${artist} · 本机新增历史` : '本机新增历史',
          source: 'local',
          kind: 'history'
        });
      }
    }
  }

  const indexPlaylists = (list: SyncCustomPlaylist[] = []): Map<string, SyncCustomPlaylist> => {
    const m = new Map<string, SyncCustomPlaylist>();
    if (!Array.isArray(list)) return m;
    for (const pl of list) {
      if (!pl || pl.id === undefined || pl.id === null || pl.id === '') continue;
      const id = String(pl.id);
      if (!m.has(id)) m.set(id, pl);
    }
    return m;
  };

  const localPlaylistMap = indexPlaylists(local?.customPlaylists || []);
  const remotePlaylistMap = indexPlaylists(remote?.customPlaylists || []);
  const playlistDiffs: SyncMergeDiffEntry[] = [];
  let localOnlyPlaylists = 0;
  let remoteOnlyPlaylists = 0;
  let updatedPlaylists = 0;

  for (const [id, remotePl] of remotePlaylistMap.entries()) {
    const localPl = localPlaylistMap.get(id);
    const remoteTracks = Array.isArray(remotePl.tracks) ? remotePl.tracks : [];
    if (!localPl) {
      remoteOnlyPlaylists++;
      if (playlistDiffs.length < 20) {
        playlistDiffs.push({
          id,
          title: String(remotePl.name || '未命名歌单'),
          subtitle: `${remoteTracks.length} 首曲目 · 云端新建歌单`,
          source: 'remote',
          kind: 'playlist'
        });
      }
    } else {
      const localTracks = Array.isArray(localPl.tracks) ? localPl.tracks : [];
      const localTrackSig = [...new Set(localTracks.map((t: any) => String(t?.id || '')).filter(Boolean))]
        .sort()
        .join(',');
      const remoteTrackSig = [...new Set(remoteTracks.map((t: any) => String(t?.id || '')).filter(Boolean))]
        .sort()
        .join(',');
      if (String(localPl.name || '') !== String(remotePl.name || '') || localTrackSig !== remoteTrackSig) {
        updatedPlaylists++;
        if (playlistDiffs.length < 20) {
          playlistDiffs.push({
            id,
            title: String(localPl.name || remotePl.name || '未命名歌单'),
            subtitle: `本机 ${localTracks.length} 首 · 云端 ${remoteTracks.length} 首`,
            source: 'both',
            kind: 'playlist'
          });
        }
      }
    }
  }
  for (const [id, localPl] of localPlaylistMap.entries()) {
    if (!remotePlaylistMap.has(id)) {
      localOnlyPlaylists++;
      if (playlistDiffs.length < 20) {
        const localTracks = Array.isArray(localPl.tracks) ? localPl.tracks : [];
        playlistDiffs.push({
          id,
          title: String(localPl.name || '未命名歌单'),
          subtitle: `${localTracks.length} 首曲目 · 本机新建歌单`,
          source: 'local',
          kind: 'playlist'
        });
      }
    }
  }

  const addedFavorites = localOnlyFavorites + remoteOnlyFavorites;
  const addedHistory = localOnlyHistory + remoteOnlyHistory;
  const addedPlaylists = localOnlyPlaylists + remoteOnlyPlaylists + updatedPlaylists;

  const hasChanges = hasRemote
    ? addedFavorites > 0 ||
      addedHistory > 0 ||
      addedPlaylists > 0 ||
      computeSyncSnapshotDigest(local) !== computeSyncSnapshotDigest(remote)
    : addedFavorites > 0 || addedHistory > 0 || addedPlaylists > 0 || hasMeaningfulData(local);

  let summaryText = '本地与云端数据一致，暂无新增变更';
  if (hasChanges) {
    const parts: string[] = [];
    if (addedFavorites > 0) parts.push(`+${addedFavorites} 首收藏`);
    if (addedHistory > 0) parts.push(`+${addedHistory} 条历史`);
    if (addedPlaylists > 0) parts.push(`+${addedPlaylists} 个歌单`);
    if (parts.length > 0) {
      summaryText = `${hasRemote ? '预计合并：' : '首次备份到云端：'}${parts.join('、')}`;
    } else {
      summaryText = hasRemote ? '预计合并：听歌统计与偏好设置' : '首次备份到云端：听歌统计与偏好设置';
    }
  }

  return {
    hasRemote,
    hasChanges,
    localOnlyFavorites,
    remoteOnlyFavorites,
    addedFavorites,
    localOnlyHistory,
    remoteOnlyHistory,
    addedHistory,
    localOnlyPlaylists,
    remoteOnlyPlaylists,
    updatedPlaylists,
    addedPlaylists,
    summaryText,
    diffItems: {
      favorites: favoriteDiffs,
      history: historyDiffs,
      playlists: playlistDiffs
    }
  };
}

export type SyncApplyCategoryKey =
  | 'favorites'
  | 'dislikes'
  | 'customPlaylists'
  | 'playlistTracks'
  | 'playHistory';

export interface SyncApplyDeletionItem {
  category: SyncApplyCategoryKey;
  id: string;
  label: string;
  sublabel?: string;
  playlistId?: string;
  historyKind?: HistoryBucketKey;
}

export interface SyncApplyCategoryDiff {
  key: SyncApplyCategoryKey;
  label: string;
  modalTitle: string;
  keepButtonLabel: string;
  localExistingCount: number;
  addedCount: number;
  deletedCount: number;
  deletedItems: SyncApplyDeletionItem[];
  exceedsThreshold: boolean;
}

export interface SyncApplyDiff {
  categories: SyncApplyCategoryDiff[];
  triggeredCategories: SyncApplyCategoryDiff[];
  requiresConfirmation: boolean;
  totalAdded: number;
  totalDeleted: number;
}

/**
 * 判断某分类的删除规模是否达到“应用前确认”阈值：
 * - 超过 10 条，或
 * - 超过本机现有条目 20% 且至少 3 条
 */
export function exceedsRemoteDeletionThreshold(
  deletedCount: number,
  localExistingCount: number
): boolean {
  if (!Number.isFinite(deletedCount) || deletedCount <= 0) return false;
  if (deletedCount > 10) return true;
  return (
    deletedCount >= 3 &&
    localExistingCount > 0 &&
    deletedCount * 5 > localExistingCount
  );
}

/**
 * 对比“应用目标快照后本机将发生变化”：
 * - 仅将本机原本存在但目标快照（来自云端/其他设备合并或覆盖）中将消失的条目计为删除；
 * - 用户在本机主动删除并上传时，本机快照已经不含这些条目，因此 deletedCount === 0，不会弹窗。
 */
export function computeSyncApplyDiff(
  local: Partial<CloudSyncSnapshot> | null | undefined,
  target: Partial<CloudSyncSnapshot> | null | undefined
): SyncApplyDiff {
  const songLookup = buildSongTitleLookup(local, target);
  const formatSongIdLabel = (id: string, fallbackPrefix: string) => {
    const info = songLookup.get(id);
    if (!info) return `${fallbackPrefix} #${id}`;
    return info.artist ? `${info.name} - ${info.artist}` : info.name;
  };
  const categories: SyncApplyCategoryDiff[] = [];

  // 1. 收藏
  const localFavIds = Array.from(
    new Set((local?.favoriteList || []).map((id) => String(id).trim()).filter(Boolean))
  );
  const targetFavIds = Array.from(
    new Set((target?.favoriteList || []).map((id) => String(id).trim()).filter(Boolean))
  );
  const localFavSet = new Set(localFavIds);
  const targetFavSet = new Set(targetFavIds);
  const favDeleted: SyncApplyDeletionItem[] = [];
  for (const id of localFavIds) {
    if (!targetFavSet.has(id)) {
      favDeleted.push({
        category: 'favorites',
        id,
        label: formatSongIdLabel(id, '收藏歌曲')
      });
    }
  }
  let favAdded = 0;
  for (const id of targetFavIds) {
    if (!localFavSet.has(id)) favAdded++;
  }
  categories.push({
    key: 'favorites',
    label: '收藏',
    modalTitle: '要删除这些收藏吗？',
    keepButtonLabel: '保留这些歌',
    localExistingCount: localFavIds.length,
    addedCount: favAdded,
    deletedCount: favDeleted.length,
    deletedItems: favDeleted,
    exceedsThreshold: exceedsRemoteDeletionThreshold(favDeleted.length, localFavIds.length)
  });

  // 2. 不喜欢列表
  const localDisIds = Array.from(
    new Set((local?.dislikeList || []).map((id) => String(id).trim()).filter(Boolean))
  );
  const targetDisIds = Array.from(
    new Set((target?.dislikeList || []).map((id) => String(id).trim()).filter(Boolean))
  );
  const localDisSet = new Set(localDisIds);
  const targetDisSet = new Set(targetDisIds);
  const disDeleted: SyncApplyDeletionItem[] = [];
  for (const id of localDisIds) {
    if (!targetDisSet.has(id)) {
      disDeleted.push({
        category: 'dislikes',
        id,
        label: formatSongIdLabel(id, '已屏蔽歌曲')
      });
    }
  }
  let disAdded = 0;
  for (const id of targetDisIds) {
    if (!localDisSet.has(id)) disAdded++;
  }
  categories.push({
    key: 'dislikes',
    label: '不喜欢列表',
    modalTitle: '要删除这些不喜欢记录吗？',
    keepButtonLabel: '保留这些记录',
    localExistingCount: localDisIds.length,
    addedCount: disAdded,
    deletedCount: disDeleted.length,
    deletedItems: disDeleted,
    exceedsThreshold: exceedsRemoteDeletionThreshold(disDeleted.length, localDisIds.length)
  });

  // 3. 自建歌单 & 4. 同名歌单内歌曲
  const localPlMap = new Map<string, SyncCustomPlaylist>();
  for (const pl of local?.customPlaylists || []) {
    if (!pl || pl.id === undefined || pl.id === null) continue;
    localPlMap.set(String(pl.id), pl);
  }
  const targetPlMap = new Map<string, SyncCustomPlaylist>();
  for (const pl of target?.customPlaylists || []) {
    if (!pl || pl.id === undefined || pl.id === null) continue;
    targetPlMap.set(String(pl.id), pl);
  }

  const plDeleted: SyncApplyDeletionItem[] = [];
  for (const [id, pl] of localPlMap.entries()) {
    if (!targetPlMap.has(id)) {
      const trackCount = Array.isArray(pl.tracks) ? pl.tracks.length : 0;
      plDeleted.push({
        category: 'customPlaylists',
        id,
        label: String(pl.name || '未命名歌单'),
        sublabel: `${trackCount} 首曲目`
      });
    }
  }
  let plAdded = 0;
  for (const id of targetPlMap.keys()) {
    if (!localPlMap.has(id)) plAdded++;
  }
  categories.push({
    key: 'customPlaylists',
    label: '自建歌单',
    modalTitle: '要删除这些歌单吗？',
    keepButtonLabel: '保留这些歌单',
    localExistingCount: localPlMap.size,
    addedCount: plAdded,
    deletedCount: plDeleted.length,
    deletedItems: plDeleted,
    exceedsThreshold: exceedsRemoteDeletionThreshold(plDeleted.length, localPlMap.size)
  });

  let localTrackTotal = 0;
  let trackAdded = 0;
  const trackDeleted: SyncApplyDeletionItem[] = [];
  for (const [plId, localPl] of localPlMap.entries()) {
    const localTrackMap = new Map<string, any>();
    for (const tr of localPl.tracks || []) {
      const tid = tr?.id !== undefined && tr?.id !== null ? String(tr.id).trim() : '';
      if (tid && !localTrackMap.has(tid)) localTrackMap.set(tid, tr);
    }
    localTrackTotal += localTrackMap.size;
    const targetPl = targetPlMap.get(plId);
    if (!targetPl) {
      // 整个歌单被删除时已计入 customPlaylists，不再重复双计歌单内曲目
      continue;
    }
    const targetTrackSet = new Set<string>();
    for (const tr of targetPl.tracks || []) {
      const tid = tr?.id !== undefined && tr?.id !== null ? String(tr.id).trim() : '';
      if (tid) targetTrackSet.add(tid);
    }
    for (const [tid, tr] of localTrackMap.entries()) {
      if (!targetTrackSet.has(tid)) {
        const rawName = String(tr?.name || '').trim();
        trackDeleted.push({
          category: 'playlistTracks',
          id: tid,
          playlistId: plId,
          label: rawName || formatSongIdLabel(tid, '歌曲'),
          sublabel: `来自歌单「${String(localPl.name || '未命名歌单')}」`
        });
      }
    }
    for (const tid of targetTrackSet) {
      if (!localTrackMap.has(tid)) trackAdded++;
    }
  }
  for (const [plId, targetPl] of targetPlMap.entries()) {
    if (localPlMap.has(plId)) continue;
    const seen = new Set<string>();
    for (const tr of targetPl.tracks || []) {
      const tid = tr?.id !== undefined && tr?.id !== null ? String(tr.id).trim() : '';
      if (tid) seen.add(tid);
    }
    trackAdded += seen.size;
  }
  categories.push({
    key: 'playlistTracks',
    label: '歌单歌曲',
    modalTitle: '要删除这些歌单歌曲吗？',
    keepButtonLabel: '保留这些歌',
    localExistingCount: localTrackTotal,
    addedCount: trackAdded,
    deletedCount: trackDeleted.length,
    deletedItems: trackDeleted,
    exceedsThreshold: exceedsRemoteDeletionThreshold(trackDeleted.length, localTrackTotal)
  });

  // 5. 播放历史（合并 5 个分桶）
  let localHistTotal = 0;
  let histAdded = 0;
  const histDeleted: SyncApplyDeletionItem[] = [];
  for (const bucket of MERGE_HISTORY_BUCKETS) {
    const localMap = new Map<string, any>();
    for (const item of local?.playHistory?.[bucket] || []) {
      const id = item?.id !== undefined && item?.id !== null ? String(item.id).trim() : '';
      if (id && !localMap.has(id)) localMap.set(id, item);
    }
    localHistTotal += localMap.size;
    const targetSet = new Set<string>();
    for (const item of target?.playHistory?.[bucket] || []) {
      const id = item?.id !== undefined && item?.id !== null ? String(item.id).trim() : '';
      if (id) targetSet.add(id);
    }
    for (const [id, item] of localMap.entries()) {
      if (!targetSet.has(id)) {
        const artist = formatSongArtistLabel(item);
        const title = String(item?.name || '').trim();
        histDeleted.push({
          category: 'playHistory',
          id,
          historyKind: bucket,
          label: title ? (artist ? `${title} - ${artist}` : title) : formatSongIdLabel(id, '播放记录')
        });
      }
    }
    for (const id of targetSet) {
      if (!localMap.has(id)) histAdded++;
    }
  }
  categories.push({
    key: 'playHistory',
    label: '播放历史',
    modalTitle: '要删除这些播放历史吗？',
    keepButtonLabel: '保留这些播放记录',
    localExistingCount: localHistTotal,
    addedCount: histAdded,
    deletedCount: histDeleted.length,
    deletedItems: histDeleted,
    exceedsThreshold: exceedsRemoteDeletionThreshold(histDeleted.length, localHistTotal)
  });

  const triggeredCategories = categories.filter((c) => c.exceedsThreshold);
  const totalAdded = categories.reduce((sum, c) => sum + c.addedCount, 0);
  const totalDeleted = categories.reduce((sum, c) => sum + c.deletedCount, 0);

  return {
    categories,
    triggeredCategories,
    requiresConfirmation: triggeredCategories.length > 0,
    totalAdded,
    totalDeleted
  };
}

export function formatSyncChangeSummary(
  diff: Pick<SyncApplyDiff, 'totalAdded' | 'totalDeleted'>
): string {
  return `新增 ${diff.totalAdded} · 删除 ${diff.totalDeleted}`;
}

export function getCategoriesWithDeletions(
  diff: SyncApplyDiff | null | undefined
): SyncApplyCategoryDiff[] {
  if (!diff || !Array.isArray(diff.categories)) return [];
  return diff.categories
    .filter((c) => Number(c.deletedCount) > 0)
    .sort((a, b) => Number(Boolean(b.exceedsThreshold)) - Number(Boolean(a.exceedsThreshold)));
}

export function getSyncApplyDeletionItemKey(item: SyncApplyDeletionItem): string {
  if (item.category === 'playlistTracks') {
    return `playlistTracks:${item.playlistId || ''}:${item.id}`;
  }
  if (item.category === 'playHistory') {
    return `playHistory:${item.historyKind || 'musicHistory'}:${item.id}`;
  }
  return `${item.category}:${item.id}`;
}

export function collectSyncApplyDeletionKeys(
  diff: SyncApplyDiff | null | undefined
): string[] {
  if (!diff || !Array.isArray(diff.categories)) return [];
  const keys = new Set<string>();
  for (const cat of diff.categories) {
    for (const item of cat.deletedItems || []) {
      keys.add(getSyncApplyDeletionItemKey(item));
    }
  }
  return Array.from(keys);
}

/**
 * 校验删除确认：
 * - 若未传入 approvedDeletionKeys，按常规阈值 requiresConfirmation 判断；
 * - 若传入用户已确认的 approvedDeletionKeys，则仅放行完全包含在已展示列表内的删除；
 *   一旦重新拉取后出现任何未在弹窗中展示过的新删除项，立即要求再次确认。
 */
export function evaluateDeletionConfirmation(
  applyDiff: SyncApplyDiff,
  approvedDeletionKeys?: ReadonlySet<string> | readonly string[] | null
): { needsConfirmation: boolean; unapprovedItems: SyncApplyDeletionItem[] } {
  if (!approvedDeletionKeys) {
    return {
      needsConfirmation: Boolean(applyDiff.requiresConfirmation),
      unapprovedItems: []
    };
  }
  const approvedSet =
    approvedDeletionKeys instanceof Set
      ? approvedDeletionKeys
      : new Set(approvedDeletionKeys);
  const unapprovedItems: SyncApplyDeletionItem[] = [];
  for (const cat of applyDiff.categories || []) {
    for (const item of cat.deletedItems || []) {
      if (!approvedSet.has(getSyncApplyDeletionItemKey(item))) {
        unapprovedItems.push(item);
      }
    }
  }
  return {
    needsConfirmation: unapprovedItems.length > 0,
    unapprovedItems
  };
}

/**
 * 静默同步不得关闭已经打开的删除确认弹窗
 */
export function resolvePendingDeletionModalOpen(
  currentModalOpen: boolean,
  silent: boolean
): boolean {
  return !silent || Boolean(currentModalOpen);
}

function stableValueStringify(val: unknown): string {
  if (val === undefined) return 'undefined';
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) {
    return `[${val.map((item) => stableValueStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(val as Record<string, unknown>).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableValueStringify((val as Record<string, unknown>)[k])}`)
    .join(',')}}`;
}

function boostInFlightCategoryMaps(params: {
  beforeIds: Set<string>;
  freshIds: Set<string>;
  beforeAdded?: Record<string, number>;
  freshAdded?: Record<string, number>;
  beforeDeleted?: Record<string, number>;
  freshDeleted?: Record<string, number>;
  targetAdded?: Record<string, number>;
  targetDeleted?: Record<string, number>;
  targetItemTsMap?: Record<string, number>;
  extraUpdatedIds?: Set<string>;
  nowMs: number;
}): {
  added: Record<string, number>;
  deleted: Record<string, number>;
} {
  const nextAdded: Record<string, number> = { ...(params.freshAdded || {}) };
  const nextDeleted: Record<string, number> = { ...(params.freshDeleted || {}) };
  const allKeys = new Set<string>([
    ...params.beforeIds,
    ...params.freshIds,
    ...Object.keys(params.beforeAdded || {}),
    ...Object.keys(params.freshAdded || {}),
    ...Object.keys(params.beforeDeleted || {}),
    ...Object.keys(params.freshDeleted || {})
  ]);

  for (const key of allKeys) {
    const bDel = Number(params.beforeDeleted?.[key]) || 0;
    const fDel = Number(params.freshDeleted?.[key]) || 0;
    const bAdd = Number(params.beforeAdded?.[key]) || 0;
    const fAdd = Number(params.freshAdded?.[key]) || 0;

    const deletedInFlight =
      (fDel > bDel || (params.beforeIds.has(key) && !params.freshIds.has(key))) && fDel > 0;
    const addedOrMutatedInFlight =
      params.freshIds.has(key) &&
      (!params.beforeIds.has(key) || fAdd > bAdd || Boolean(params.extraUpdatedIds?.has(key)));

    if (deletedInFlight && !params.freshIds.has(key)) {
      const targetAdd = Math.max(
        Number(params.targetAdded?.[key]) || 0,
        Number(params.targetItemTsMap?.[key]) || 0
      );
      nextDeleted[key] = Math.max(fDel, targetAdd + 1, params.nowMs);
      delete nextAdded[key];
    } else if (addedOrMutatedInFlight) {
      const targetDel = Number(params.targetDeleted?.[key]) || 0;
      nextAdded[key] = Math.max(fAdd, targetDel + 1, params.nowMs);
      delete nextDeleted[key];
    }
  }

  return { added: nextAdded, deleted: nextDeleted };
}

export interface SyncCategoryFlags {
  syncHistory?: boolean;
  syncFavorites?: boolean;
  syncListeningStats?: boolean;
}

/**
 * 按本机启用的同步类别过滤快照，确保被关闭类别（历史 / 喜欢 / 听歌时长）的远端或残余字段
 * 不会污染本地基线指纹或引发无意义的并发冲突弹窗
 */
export function filterSnapshotBySyncCategories(
  snapshot: CloudSyncSnapshot,
  flags?: SyncCategoryFlags
): CloudSyncSnapshot {
  if (!flags) return snapshot;
  const syncHistory = flags.syncHistory !== false;
  const syncFavorites = flags.syncFavorites !== false;
  const syncListeningStats = flags.syncListeningStats !== false;
  if (syncHistory && syncFavorites && syncListeningStats) {
    return snapshot;
  }

  const next: CloudSyncSnapshot = { ...snapshot };
  if (!syncHistory) {
    delete next.playHistory;
  }
  if (!syncFavorites) {
    delete next.favoriteList;
    delete next.favoriteTrackSnapshots;
    delete next.dislikeList;
  }
  if (!syncListeningStats) {
    delete next.listeningStats;
  }

  if (snapshot.tombstones) {
    const nextTomb: SyncTombstones = { ...snapshot.tombstones };
    if (!syncHistory) delete nextTomb.playHistory;
    if (!syncFavorites) {
      delete nextTomb.favorites;
      delete nextTomb.dislikes;
    }
    if (Object.keys(nextTomb).length > 0) next.tombstones = nextTomb;
    else delete next.tombstones;
  }

  if (snapshot.itemTimestamps) {
    const nextTs: SyncItemTimestamps = { ...snapshot.itemTimestamps };
    if (!syncHistory) delete nextTs.playHistory;
    if (!syncFavorites) {
      delete nextTs.favorites;
      delete nextTs.dislikes;
    }
    if (Object.keys(nextTs).length > 0) next.itemTimestamps = nextTs;
    else delete next.itemTimestamps;
  }

  return next;
}

export interface PostUploadReconcileInput {
  localBeforeUpload: CloudSyncSnapshot;
  uploadedSnapshot: CloudSyncSnapshot;
  snapshotToApply?: CloudSyncSnapshot | null;
  freshLocalAfterUpload: CloudSyncSnapshot;
  enabledCategories?: SyncCategoryFlags;
  nowMs?: number;
}

export interface PostUploadReconcileResult {
  hasInFlightLocalChanges: boolean;
  snapshotToApply: CloudSyncSnapshot | null;
  syncedLocalDigest: string;
  postApplyDigest: string;
}

/**
 * 上传成功落地本机前的并发改动协调器：
 * - 不直接用上传前快照 replace 覆盖本机，而是重新读取上传期间的本机最新快照并按 LWW/墓碑规则合并；
 * - 按本机启用的同步类别过滤基准摘要，避免关闭类别或历史体积裁剪引起假冲突；
 * - 若上传期间发生本机改动（新增收藏、删除歌曲/历史、播放歌曲、修改偏好设置等），全部保留并保留在未同步差异中，
 *   不将 `lastSyncedLocalDigest` 推进到包含这些新改动的摘要，确保下次同步会自动上传。
 */
export function reconcilePostUploadSnapshot(
  input: PostUploadReconcileInput
): PostUploadReconcileResult {
  const { localBeforeUpload, snapshotToApply, freshLocalAfterUpload, enabledCategories } = input;
  const nowMs = input.nowMs ?? Date.now();

  const effectiveBefore = filterSnapshotBySyncCategories(localBeforeUpload, enabledCategories);
  const effectiveFresh = filterSnapshotBySyncCategories(freshLocalAfterUpload, enabledCategories);

  const beforeDigest = computeSyncSnapshotDigest(effectiveBefore);
  const freshDigest = computeSyncSnapshotDigest(effectiveFresh);

  const beforePrefData = effectiveBefore.preferences?.data || {};
  const freshPrefData = effectiveFresh.preferences?.data || {};
  const changedPrefKeys: string[] = [];
  for (const key of new Set([...Object.keys(beforePrefData), ...Object.keys(freshPrefData)])) {
    if (stableValueStringify(beforePrefData[key]) !== stableValueStringify(freshPrefData[key])) {
      changedPrefKeys.push(key);
    }
  }
  const beforePrefTs = resolvePreferencesUpdatedAt(effectiveBefore);
  const freshPrefTs = resolvePreferencesUpdatedAt(effectiveFresh);
  const prefTsAdvanced = freshPrefTs > beforePrefTs;

  const statsChanged =
    stableValueStringify(effectiveBefore.listeningStats || null) !==
    stableValueStringify(effectiveFresh.listeningStats || null);

  const hasInFlightLocalChanges =
    beforeDigest !== freshDigest || changedPrefKeys.length > 0 || prefTsAdvanced || statsChanged;

  const filteredBaseline = filterSnapshotBySyncCategories(
    snapshotToApply || effectiveBefore,
    enabledCategories
  );
  const uploadedBaselineDigest = computeSyncSnapshotDigest(filteredBaseline);

  if (!snapshotToApply) {
    return {
      hasInFlightLocalChanges,
      snapshotToApply: null,
      syncedLocalDigest: hasInFlightLocalChanges ? beforeDigest : freshDigest,
      postApplyDigest: freshDigest
    };
  }

  if (!hasInFlightLocalChanges) {
    return {
      hasInFlightLocalChanges: false,
      snapshotToApply,
      syncedLocalDigest: uploadedBaselineDigest,
      postApplyDigest: uploadedBaselineDigest
    };
  }

  const adjustedFresh: CloudSyncSnapshot = JSON.parse(JSON.stringify(freshLocalAfterUpload));
  adjustedFresh.tombstones = adjustedFresh.tombstones || {};
  adjustedFresh.itemTimestamps = adjustedFresh.itemTimestamps || {};

  // 1. favorites & dislikes
  const favBoost = boostInFlightCategoryMaps({
    beforeIds: new Set((localBeforeUpload.favoriteList || []).map(String)),
    freshIds: new Set((freshLocalAfterUpload.favoriteList || []).map(String)),
    beforeAdded: localBeforeUpload.itemTimestamps?.favorites,
    freshAdded: freshLocalAfterUpload.itemTimestamps?.favorites,
    beforeDeleted: localBeforeUpload.tombstones?.favorites,
    freshDeleted: freshLocalAfterUpload.tombstones?.favorites,
    targetAdded: snapshotToApply.itemTimestamps?.favorites,
    targetDeleted: snapshotToApply.tombstones?.favorites,
    nowMs
  });
  adjustedFresh.itemTimestamps.favorites = favBoost.added;
  adjustedFresh.tombstones.favorites = favBoost.deleted;

  const disBoost = boostInFlightCategoryMaps({
    beforeIds: new Set((localBeforeUpload.dislikeList || []).map(String)),
    freshIds: new Set((freshLocalAfterUpload.dislikeList || []).map(String)),
    beforeAdded: localBeforeUpload.itemTimestamps?.dislikes,
    freshAdded: freshLocalAfterUpload.itemTimestamps?.dislikes,
    beforeDeleted: localBeforeUpload.tombstones?.dislikes,
    freshDeleted: freshLocalAfterUpload.tombstones?.dislikes,
    targetAdded: snapshotToApply.itemTimestamps?.dislikes,
    targetDeleted: snapshotToApply.tombstones?.dislikes,
    nowMs
  });
  adjustedFresh.itemTimestamps.dislikes = disBoost.added;
  adjustedFresh.tombstones.dislikes = disBoost.deleted;

  // 2. customPlaylists & playlistTracks
  const beforePlMap = new Map<string, SyncCustomPlaylist>();
  for (const pl of localBeforeUpload.customPlaylists || []) {
    if (pl && pl.id !== undefined && pl.id !== null) beforePlMap.set(String(pl.id), pl);
  }
  const freshPlMap = new Map<string, SyncCustomPlaylist>();
  for (const pl of freshLocalAfterUpload.customPlaylists || []) {
    if (pl && pl.id !== undefined && pl.id !== null) freshPlMap.set(String(pl.id), pl);
  }
  const plMutatedIds = new Set<string>();
  const targetPlTs: Record<string, number> = {};
  for (const pl of snapshotToApply.customPlaylists || []) {
    if (pl && pl.id !== undefined && pl.id !== null) {
      targetPlTs[String(pl.id)] = Number(pl.updatedAt) || 0;
    }
  }
  for (const [id, fPl] of freshPlMap.entries()) {
    const bPl = beforePlMap.get(id);
    if (!bPl || (Number(fPl.updatedAt) || 0) > (Number(bPl.updatedAt) || 0)) {
      plMutatedIds.add(id);
    }
  }
  const plBoost = boostInFlightCategoryMaps({
    beforeIds: new Set(beforePlMap.keys()),
    freshIds: new Set(freshPlMap.keys()),
    beforeAdded: localBeforeUpload.itemTimestamps?.customPlaylists,
    freshAdded: freshLocalAfterUpload.itemTimestamps?.customPlaylists,
    beforeDeleted: localBeforeUpload.tombstones?.customPlaylists,
    freshDeleted: freshLocalAfterUpload.tombstones?.customPlaylists,
    targetAdded: snapshotToApply.itemTimestamps?.customPlaylists,
    targetDeleted: snapshotToApply.tombstones?.customPlaylists,
    targetItemTsMap: targetPlTs,
    extraUpdatedIds: plMutatedIds,
    nowMs
  });
  adjustedFresh.itemTimestamps.customPlaylists = plBoost.added;
  adjustedFresh.tombstones.customPlaylists = plBoost.deleted;
  for (const pl of adjustedFresh.customPlaylists || []) {
    const plId = pl?.id !== undefined && pl?.id !== null ? String(pl.id) : '';
    if (plId && plMutatedIds.has(plId) && plBoost.added[plId]) {
      pl.updatedAt = Math.max(Number(pl.updatedAt) || 0, plBoost.added[plId]);
    }
  }

  adjustedFresh.itemTimestamps.playlistTracks = adjustedFresh.itemTimestamps.playlistTracks || {};
  adjustedFresh.tombstones.playlistTracks = adjustedFresh.tombstones.playlistTracks || {};
  const allPlTrackIds = new Set<string>([
    ...beforePlMap.keys(),
    ...freshPlMap.keys(),
    ...Object.keys(freshLocalAfterUpload.tombstones?.playlistTracks || {}),
    ...Object.keys(snapshotToApply.tombstones?.playlistTracks || {})
  ]);
  for (const plId of allPlTrackIds) {
    const beforeTracks = new Set(
      (beforePlMap.get(plId)?.tracks || [])
        .map((t: any) => (t?.id !== undefined && t?.id !== null ? String(t.id) : ''))
        .filter(Boolean)
    );
    const freshTracks = new Set(
      (freshPlMap.get(plId)?.tracks || [])
        .map((t: any) => (t?.id !== undefined && t?.id !== null ? String(t.id) : ''))
        .filter(Boolean)
    );
    const targetPlObj = (snapshotToApply.customPlaylists || []).find((p) => String(p.id) === plId);
    const targetTrackTs: Record<string, number> = {};
    for (const tr of targetPlObj?.tracks || []) {
      if (tr?.id !== undefined && tr?.id !== null) {
        targetTrackTs[String(tr.id)] = Number(tr.addedAt) || 0;
      }
    }
    const trBoost = boostInFlightCategoryMaps({
      beforeIds: beforeTracks,
      freshIds: freshTracks,
      beforeAdded: localBeforeUpload.itemTimestamps?.playlistTracks?.[plId],
      freshAdded: freshLocalAfterUpload.itemTimestamps?.playlistTracks?.[plId],
      beforeDeleted: localBeforeUpload.tombstones?.playlistTracks?.[plId],
      freshDeleted: freshLocalAfterUpload.tombstones?.playlistTracks?.[plId],
      targetAdded: snapshotToApply.itemTimestamps?.playlistTracks?.[plId],
      targetDeleted: snapshotToApply.tombstones?.playlistTracks?.[plId],
      targetItemTsMap: targetTrackTs,
      nowMs
    });
    adjustedFresh.itemTimestamps.playlistTracks[plId] = trBoost.added;
    adjustedFresh.tombstones.playlistTracks[plId] = trBoost.deleted;
  }

  // 3. playHistory 5 buckets
  adjustedFresh.itemTimestamps.playHistory = adjustedFresh.itemTimestamps.playHistory || {};
  adjustedFresh.tombstones.playHistory = adjustedFresh.tombstones.playHistory || {};
  for (const bucket of MERGE_HISTORY_BUCKETS) {
    const bMap = new Map<string, any>();
    for (const s of localBeforeUpload.playHistory?.[bucket] || []) {
      if (s?.id !== undefined && s?.id !== null) bMap.set(String(s.id), s);
    }
    const fMap = new Map<string, any>();
    for (const s of freshLocalAfterUpload.playHistory?.[bucket] || []) {
      if (s?.id !== undefined && s?.id !== null) fMap.set(String(s.id), s);
    }
    const mutatedHistIds = new Set<string>();
    for (const [id, fItem] of fMap.entries()) {
      const bItem = bMap.get(id);
      if (
        !bItem ||
        (Number(fItem.count) || 0) > (Number(bItem.count) || 0) ||
        (Number(fItem.lastPlayTime) || 0) > (Number(bItem.lastPlayTime) || 0)
      ) {
        mutatedHistIds.add(id);
      }
    }
    const targetHistTs: Record<string, number> = {};
    for (const s of snapshotToApply.playHistory?.[bucket] || []) {
      if (s?.id !== undefined && s?.id !== null) {
        targetHistTs[String(s.id)] = Number(s.lastPlayTime) || 0;
      }
    }
    const histBoost = boostInFlightCategoryMaps({
      beforeIds: new Set(bMap.keys()),
      freshIds: new Set(fMap.keys()),
      beforeAdded: localBeforeUpload.itemTimestamps?.playHistory?.[bucket],
      freshAdded: freshLocalAfterUpload.itemTimestamps?.playHistory?.[bucket],
      beforeDeleted: localBeforeUpload.tombstones?.playHistory?.[bucket],
      freshDeleted: freshLocalAfterUpload.tombstones?.playHistory?.[bucket],
      targetAdded: snapshotToApply.itemTimestamps?.playHistory?.[bucket],
      targetDeleted: snapshotToApply.tombstones?.playHistory?.[bucket],
      targetItemTsMap: targetHistTs,
      extraUpdatedIds: mutatedHistIds,
      nowMs
    });
    adjustedFresh.itemTimestamps.playHistory[bucket] = histBoost.added;
    adjustedFresh.tombstones.playHistory[bucket] = histBoost.deleted;
  }

  const merged = smartMergeCloudSnapshots(adjustedFresh, snapshotToApply, nowMs);
  merged.revision = snapshotToApply.revision;

  // 4. 偏好设置按上传期间实际改动的字段保留本机最新值，并推进时间戳高于云端已合并设置
  if (changedPrefKeys.length > 0 || prefTsAdvanced) {
    const mergedPrefData: Record<string, any> = {
      ...(snapshotToApply.preferences?.data || {})
    };
    for (const key of changedPrefKeys) {
      if (freshPrefData[key] !== undefined) {
        mergedPrefData[key] = JSON.parse(JSON.stringify(freshPrefData[key]));
      } else {
        delete mergedPrefData[key];
      }
    }
    merged.preferences = {
      updatedAt: Math.max(freshPrefTs, resolvePreferencesUpdatedAt(snapshotToApply) + 1, nowMs),
      data: mergedPrefData
    };
  } else if (snapshotToApply.preferences) {
    merged.preferences = JSON.parse(JSON.stringify(snapshotToApply.preferences));
  }

  return {
    hasInFlightLocalChanges: true,
    snapshotToApply: merged,
    syncedLocalDigest: uploadedBaselineDigest,
    postApplyDigest: computeSyncSnapshotDigest(
      filterSnapshotBySyncCategories(merged, enabledCategories)
    )
  };
}
