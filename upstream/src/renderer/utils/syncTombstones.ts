/**
 * 云同步删除墓碑（LWW-Element-Set）与条目时间戳本地持久化模块（零 DOM / 零 Vue 依赖）
 *
 * 设计说明：
 * 1. 墓碑保留期限：每条删除墓碑（deletedAt）保留 90 天（TOMBSTONE_RETENTION_MS），并受分类上限保护；
 *    合并与构建快照时会自动清理超过 90 天的过期墓碑，防止本地与云端载荷无限膨胀。
 * 2. 旧版客户端写回影响：未升级到墓碑版本的旧版客户端不识别且合并时不回传可选字段
 *    `tombstones` / `itemTimestamps`；若旧版客户端本机仍留存该条目并在升级前发起同步，
 *    旧版写回的合并结果可能将该条目重新带回云端，直到所有活跃设备升级（新版再次删除后会生成更新时间戳的墓碑覆盖）。
 * 3. 容量截断不产生墓碑：播放历史 500 条上限 / 480KB 上传精简（260/120 条）/ 本地备份 150 条精简
 *    均不调用删除墓碑接口，被截断条目在其他设备仍可正常保留。
 */

export const SYNC_TOMBSTONES_STORAGE_KEY = 'xiaopang_cloud_sync_tombstones_v1';
export const TOMBSTONE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export type HistoryBucketKey =
  | 'musicHistory'
  | 'playlistHistory'
  | 'albumHistory'
  | 'podcastHistory'
  | 'podcastRadioHistory';

export const HISTORY_BUCKET_KEYS: readonly HistoryBucketKey[] = [
  'musicHistory',
  'playlistHistory',
  'albumHistory',
  'podcastHistory',
  'podcastRadioHistory'
] as const;

export interface SyncPlayHistoryTombstones {
  musicHistory?: Record<string, number>;
  playlistHistory?: Record<string, number>;
  albumHistory?: Record<string, number>;
  podcastHistory?: Record<string, number>;
  podcastRadioHistory?: Record<string, number>;
}

export interface SyncTombstones {
  favorites?: Record<string, number>;
  dislikes?: Record<string, number>;
  customPlaylists?: Record<string, number>;
  playlistTracks?: Record<string, Record<string, number>>;
  playHistory?: SyncPlayHistoryTombstones;
}

export interface SyncItemTimestamps {
  favorites?: Record<string, number>;
  dislikes?: Record<string, number>;
  customPlaylists?: Record<string, number>;
  playlistTracks?: Record<string, Record<string, number>>;
  playHistory?: SyncPlayHistoryTombstones;
}

export interface SyncTombstonePersistedState {
  tombstones: SyncTombstones;
  itemTimestamps: SyncItemTimestamps;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface KeepOrRestoreSnapshotLike {
  favoriteList?: Array<number | string>;
  dislikeList?: Array<number | string>;
  customPlaylists?: Array<{
    id: string | number;
    updatedAt?: number;
    tracks?: Array<{ id?: string | number | null }>;
  }>;
  playHistory?: {
    musicHistory?: Array<{ id?: string | number | null }>;
    playlistHistory?: Array<{ id?: string | number | null }>;
    albumHistory?: Array<{ id?: string | number | null }>;
    podcastHistory?: Array<{ id?: string | number | null }>;
    podcastRadioHistory?: Array<{ id?: string | number | null }>;
  };
  tombstones?: SyncTombstones;
}

export interface KeptItemDescriptor {
  category: 'favorites' | 'dislikes' | 'customPlaylists' | 'playlistTracks' | 'playHistory';
  id: string;
  playlistId?: string;
  historyKind?: HistoryBucketKey;
}

const CAPS = {
  favorites: 2000,
  dislikes: 500,
  customPlaylists: 500,
  playlistTracksPerPlaylist: 1000,
  playHistoryPerBucket: 2000
} as const;

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof globalThis !== 'undefined' && (globalThis as any).localStorage) {
      return (globalThis as any).localStorage as StorageLike;
    }
  } catch {
    // ignore
  }
  return null;
}

function normalizeTimestampMap(
  raw: Record<string, number> | undefined | null,
  maxEntries: number,
  minAllowedTs = 0
): Record<string, number> {
  if (!raw || typeof raw !== 'object') return {};
  const entries: Array<[string, number]> = [];
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim();
    const ts = Number(v);
    if (!key || !Number.isFinite(ts) || ts <= 0) continue;
    if (minAllowedTs > 0 && ts < minAllowedTs) continue;
    entries.push([key, ts]);
  }
  if (entries.length > maxEntries) {
    entries.sort((a, b) => b[1] - a[1]);
    entries.length = maxEntries;
  }
  entries.sort((a, b) => a[0].localeCompare(b[0]));
  const out: Record<string, number> = {};
  for (const [k, ts] of entries) {
    out[k] = ts;
  }
  return out;
}

export function pruneSyncTombstones(
  raw: SyncTombstones | undefined | null,
  nowMs: number = Date.now(),
  retentionMs: number = TOMBSTONE_RETENTION_MS
): SyncTombstones {
  const minTs = nowMs > retentionMs ? nowMs - retentionMs : 0;
  const out: SyncTombstones = {};
  if (!raw || typeof raw !== 'object') return out;

  const favs = normalizeTimestampMap(raw.favorites, CAPS.favorites, minTs);
  if (Object.keys(favs).length > 0) out.favorites = favs;

  const dislikes = normalizeTimestampMap(raw.dislikes, CAPS.dislikes, minTs);
  if (Object.keys(dislikes).length > 0) out.dislikes = dislikes;

  const playlists = normalizeTimestampMap(raw.customPlaylists, CAPS.customPlaylists, minTs);
  if (Object.keys(playlists).length > 0) out.customPlaylists = playlists;

  if (raw.playlistTracks && typeof raw.playlistTracks === 'object') {
    const plTracksOut: Record<string, Record<string, number>> = {};
    const plEntries = Object.entries(raw.playlistTracks).slice(0, CAPS.customPlaylists);
    for (const [rawPlId, rawTrackMap] of plEntries) {
      const plId = String(rawPlId || '').trim();
      if (!plId) continue;
      const cleaned = normalizeTimestampMap(rawTrackMap, CAPS.playlistTracksPerPlaylist, minTs);
      if (Object.keys(cleaned).length > 0) {
        plTracksOut[plId] = cleaned;
      }
    }
    if (Object.keys(plTracksOut).length > 0) out.playlistTracks = plTracksOut;
  }

  if (raw.playHistory && typeof raw.playHistory === 'object') {
    const histOut: SyncPlayHistoryTombstones = {};
    for (const bucket of HISTORY_BUCKET_KEYS) {
      const cleaned = normalizeTimestampMap(raw.playHistory[bucket], CAPS.playHistoryPerBucket, minTs);
      if (Object.keys(cleaned).length > 0) {
        histOut[bucket] = cleaned;
      }
    }
    if (Object.keys(histOut).length > 0) out.playHistory = histOut;
  }

  return out;
}

export function normalizeSyncItemTimestamps(
  raw: SyncItemTimestamps | undefined | null
): SyncItemTimestamps {
  const out: SyncItemTimestamps = {};
  if (!raw || typeof raw !== 'object') return out;

  const favs = normalizeTimestampMap(raw.favorites, CAPS.favorites, 0);
  if (Object.keys(favs).length > 0) out.favorites = favs;

  const dislikes = normalizeTimestampMap(raw.dislikes, CAPS.dislikes, 0);
  if (Object.keys(dislikes).length > 0) out.dislikes = dislikes;

  const playlists = normalizeTimestampMap(raw.customPlaylists, CAPS.customPlaylists, 0);
  if (Object.keys(playlists).length > 0) out.customPlaylists = playlists;

  if (raw.playlistTracks && typeof raw.playlistTracks === 'object') {
    const plTracksOut: Record<string, Record<string, number>> = {};
    for (const [rawPlId, rawTrackMap] of Object.entries(raw.playlistTracks).slice(0, CAPS.customPlaylists)) {
      const plId = String(rawPlId || '').trim();
      if (!plId) continue;
      const cleaned = normalizeTimestampMap(rawTrackMap, CAPS.playlistTracksPerPlaylist, 0);
      if (Object.keys(cleaned).length > 0) {
        plTracksOut[plId] = cleaned;
      }
    }
    if (Object.keys(plTracksOut).length > 0) out.playlistTracks = plTracksOut;
  }

  if (raw.playHistory && typeof raw.playHistory === 'object') {
    const histOut: SyncPlayHistoryTombstones = {};
    for (const bucket of HISTORY_BUCKET_KEYS) {
      const cleaned = normalizeTimestampMap(raw.playHistory[bucket], CAPS.playHistoryPerBucket, 0);
      if (Object.keys(cleaned).length > 0) {
        histOut[bucket] = cleaned;
      }
    }
    if (Object.keys(histOut).length > 0) out.playHistory = histOut;
  }

  return out;
}

export function getMaxTombstoneTimestamp(tombstones?: SyncTombstones | null): number {
  if (!tombstones || typeof tombstones !== 'object') return 0;
  let maxTs = 0;
  const scanMap = (m?: Record<string, number> | null) => {
    if (!m || typeof m !== 'object') return;
    for (const v of Object.values(m)) {
      const ts = Number(v) || 0;
      if (ts > maxTs) maxTs = ts;
    }
  };
  scanMap(tombstones.favorites);
  scanMap(tombstones.dislikes);
  scanMap(tombstones.customPlaylists);
  if (tombstones.playlistTracks) {
    for (const trackMap of Object.values(tombstones.playlistTracks)) {
      scanMap(trackMap);
    }
  }
  if (tombstones.playHistory) {
    for (const bucket of HISTORY_BUCKET_KEYS) {
      scanMap(tombstones.playHistory[bucket]);
    }
  }
  return maxTs;
}

export function filterItemTimestampsToSnapshot(
  raw: SyncItemTimestamps | undefined | null,
  snapshot: KeepOrRestoreSnapshotLike | null | undefined
): SyncItemTimestamps {
  const normalized = normalizeSyncItemTimestamps(raw);
  if (!snapshot || typeof snapshot !== 'object') return normalized;

  const out: SyncItemTimestamps = {};
  const filterMapBySet = (map: Record<string, number> | undefined, ids: Set<string>) => {
    if (!map) return undefined;
    const next: Record<string, number> = {};
    for (const id of ids) {
      if (map[id] && map[id] > 0) next[id] = map[id];
    }
    return Object.keys(next).length > 0 ? next : undefined;
  };

  if (normalized.favorites && Array.isArray(snapshot.favoriteList)) {
    const active = new Set(snapshot.favoriteList.map((id) => String(id)).filter(Boolean));
    const filtered = filterMapBySet(normalized.favorites, active);
    if (filtered) out.favorites = filtered;
  }

  if (normalized.dislikes && Array.isArray(snapshot.dislikeList)) {
    const active = new Set(snapshot.dislikeList.map((id) => String(id)).filter(Boolean));
    const filtered = filterMapBySet(normalized.dislikes, active);
    if (filtered) out.dislikes = filtered;
  }

  if (Array.isArray(snapshot.customPlaylists)) {
    const activePls = new Set(snapshot.customPlaylists.map((p) => String(p?.id || '')).filter(Boolean));
    if (normalized.customPlaylists) {
      const filteredPls = filterMapBySet(normalized.customPlaylists, activePls);
      if (filteredPls) out.customPlaylists = filteredPls;
    }
    if (normalized.playlistTracks) {
      const plTracksOut: Record<string, Record<string, number>> = {};
      for (const pl of snapshot.customPlaylists) {
        const plId = String(pl?.id || '');
        if (!plId || !normalized.playlistTracks[plId]) continue;
        const activeTracks = new Set(
          (pl.tracks || []).map((t) => (t?.id !== undefined && t?.id !== null ? String(t.id) : '')).filter(Boolean)
        );
        const filtered = filterMapBySet(normalized.playlistTracks[plId], activeTracks);
        if (filtered) plTracksOut[plId] = filtered;
      }
      if (Object.keys(plTracksOut).length > 0) out.playlistTracks = plTracksOut;
    }
  }

  if (normalized.playHistory && snapshot.playHistory) {
    const histOut: SyncPlayHistoryTombstones = {};
    for (const bucket of HISTORY_BUCKET_KEYS) {
      const list = snapshot.playHistory[bucket];
      const map = normalized.playHistory[bucket];
      if (!map || !Array.isArray(list)) continue;
      const active = new Set(
        list.map((item) => (item?.id !== undefined && item?.id !== null ? String(item.id) : '')).filter(Boolean)
      );
      const filtered = filterMapBySet(map, active);
      if (filtered) histOut[bucket] = filtered;
    }
    if (Object.keys(histOut).length > 0) out.playHistory = histOut;
  }

  return out;
}

export type TombstoneStorageQuotaHandler = (
  storage: StorageLike,
  key: string,
  serialized: string
) => boolean;

let registeredTombstoneQuotaHandler: TombstoneStorageQuotaHandler | null = null;

export function registerTombstoneStorageQuotaHandler(
  handler: TombstoneStorageQuotaHandler | null
): void {
  registeredTombstoneQuotaHandler = handler;
}

export function createSyncTombstoneStore(storage: StorageLike | null = getDefaultStorage()) {
  let memoryFallbackState: SyncTombstonePersistedState | null = null;
  let storageDirty = false;

  const readRawState = (): SyncTombstonePersistedState => {
    if (storageDirty && memoryFallbackState) {
      return JSON.parse(JSON.stringify(memoryFallbackState));
    }
    try {
      const raw = storage?.getItem(SYNC_TOMBSTONES_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return {
            tombstones: parsed.tombstones && typeof parsed.tombstones === 'object' ? parsed.tombstones : {},
            itemTimestamps:
              parsed.itemTimestamps && typeof parsed.itemTimestamps === 'object' ? parsed.itemTimestamps : {}
          };
        }
      }
    } catch {
      // ignore storage errors
    }
    if (memoryFallbackState) {
      return JSON.parse(JSON.stringify(memoryFallbackState));
    }
    return { tombstones: {}, itemTimestamps: {} };
  };

  const writeState = (state: SyncTombstonePersistedState, nowMs: number = Date.now()) => {
    const normalized: SyncTombstonePersistedState = {
      tombstones: pruneSyncTombstones(state.tombstones, nowMs),
      itemTimestamps: normalizeSyncItemTimestamps(state.itemTimestamps)
    };
    memoryFallbackState = normalized;
    if (!storage) {
      return normalized;
    }
    try {
      const serialized = JSON.stringify(normalized);
      if (registeredTombstoneQuotaHandler) {
        const saved = registeredTombstoneQuotaHandler(
          storage,
          SYNC_TOMBSTONES_STORAGE_KEY,
          serialized
        );
        storageDirty = !saved;
      } else {
        storage.setItem(SYNC_TOMBSTONES_STORAGE_KEY, serialized);
        storageDirty = false;
      }
    } catch {
      storageDirty = true;
    }
    return normalized;
  };

  const getState = (nowMs: number = Date.now()): SyncTombstonePersistedState => {
    const raw = readRawState();
    return {
      tombstones: pruneSyncTombstones(raw.tombstones, nowMs),
      itemTimestamps: normalizeSyncItemTimestamps(raw.itemTimestamps)
    };
  };

  const replaceState = (
    tombstones?: SyncTombstones | null,
    itemTimestamps?: SyncItemTimestamps | null,
    nowMs: number = Date.now()
  ) => {
    return writeState(
      {
        tombstones: tombstones || {},
        itemTimestamps: itemTimestamps || {}
      },
      nowMs
    );
  };

  const recordAddInMaps = (
    addedMap: Record<string, number>,
    deletedMap: Record<string, number>,
    rawId: string | number,
    nowMs: number
  ) => {
    const key = String(rawId || '').trim();
    if (!key) return;
    const prevDel = Number(deletedMap[key]) || 0;
    const prevAdd = Number(addedMap[key]) || 0;
    const ts = Math.max(nowMs, prevDel > 0 ? prevDel + 1 : 0, prevAdd);
    addedMap[key] = ts;
    delete deletedMap[key];
  };

  const recordDeleteInMaps = (
    addedMap: Record<string, number>,
    deletedMap: Record<string, number>,
    rawId: string | number,
    nowMs: number
  ) => {
    const key = String(rawId || '').trim();
    if (!key) return;
    const prevAdd = Number(addedMap[key]) || 0;
    const prevDel = Number(deletedMap[key]) || 0;
    const ts = Math.max(nowMs, prevAdd > 0 ? prevAdd + 1 : 0, prevDel > 0 ? prevDel + 1 : 0);
    deletedMap[key] = ts;
    delete addedMap[key];
  };

  const recordFavoriteAdd = (id: string | number, nowMs: number = Date.now()) => {
    const state = getState(nowMs);
    state.tombstones.favorites = state.tombstones.favorites || {};
    state.itemTimestamps.favorites = state.itemTimestamps.favorites || {};
    recordAddInMaps(state.itemTimestamps.favorites, state.tombstones.favorites, id, nowMs);
    writeState(state, nowMs);
  };

  const recordFavoriteDelete = (ids: string | number | Array<string | number>, nowMs: number = Date.now()) => {
    const state = getState(nowMs);
    state.tombstones.favorites = state.tombstones.favorites || {};
    state.itemTimestamps.favorites = state.itemTimestamps.favorites || {};
    const list = Array.isArray(ids) ? ids : [ids];
    for (const id of list) {
      recordDeleteInMaps(state.itemTimestamps.favorites, state.tombstones.favorites, id, nowMs);
    }
    writeState(state, nowMs);
  };

  const recordDislikeAdd = (id: string | number, nowMs: number = Date.now()) => {
    const state = getState(nowMs);
    state.tombstones.dislikes = state.tombstones.dislikes || {};
    state.itemTimestamps.dislikes = state.itemTimestamps.dislikes || {};
    recordAddInMaps(state.itemTimestamps.dislikes, state.tombstones.dislikes, id, nowMs);
    writeState(state, nowMs);
  };

  const recordDislikeDelete = (id: string | number, nowMs: number = Date.now()) => {
    const state = getState(nowMs);
    state.tombstones.dislikes = state.tombstones.dislikes || {};
    state.itemTimestamps.dislikes = state.itemTimestamps.dislikes || {};
    recordDeleteInMaps(state.itemTimestamps.dislikes, state.tombstones.dislikes, id, nowMs);
    writeState(state, nowMs);
  };

  const recordPlaylistUpsert = (
    playlistId: string | number,
    trackIds: Array<string | number> = [],
    nowMs: number = Date.now()
  ) => {
    const plKey = String(playlistId || '').trim();
    if (!plKey) return;
    const state = getState(nowMs);
    state.tombstones.customPlaylists = state.tombstones.customPlaylists || {};
    state.itemTimestamps.customPlaylists = state.itemTimestamps.customPlaylists || {};
    recordAddInMaps(state.itemTimestamps.customPlaylists, state.tombstones.customPlaylists, plKey, nowMs);

    state.tombstones.playlistTracks = state.tombstones.playlistTracks || {};
    state.itemTimestamps.playlistTracks = state.itemTimestamps.playlistTracks || {};
    state.tombstones.playlistTracks[plKey] = state.tombstones.playlistTracks[plKey] || {};
    state.itemTimestamps.playlistTracks[plKey] = state.itemTimestamps.playlistTracks[plKey] || {};

    for (const tid of trackIds) {
      recordAddInMaps(
        state.itemTimestamps.playlistTracks[plKey],
        state.tombstones.playlistTracks[plKey],
        tid,
        nowMs
      );
    }
    writeState(state, nowMs);
  };

  const recordPlaylistDelete = (playlistId: string | number, nowMs: number = Date.now()) => {
    const plKey = String(playlistId || '').trim();
    if (!plKey) return;
    const state = getState(nowMs);
    state.tombstones.customPlaylists = state.tombstones.customPlaylists || {};
    state.itemTimestamps.customPlaylists = state.itemTimestamps.customPlaylists || {};

    let maxTrackTs = 0;
    const existingTracksAdded = state.itemTimestamps.playlistTracks?.[plKey];
    if (existingTracksAdded) {
      for (const ts of Object.values(existingTracksAdded)) {
        maxTrackTs = Math.max(maxTrackTs, Number(ts) || 0);
      }
    }
    const prevAdd = Number(state.itemTimestamps.customPlaylists[plKey]) || 0;
    const prevDel = Number(state.tombstones.customPlaylists[plKey]) || 0;
    state.tombstones.customPlaylists[plKey] = Math.max(
      nowMs,
      prevAdd > 0 ? prevAdd + 1 : 0,
      maxTrackTs > 0 ? maxTrackTs + 1 : 0,
      prevDel > 0 ? prevDel + 1 : 0
    );
    delete state.itemTimestamps.customPlaylists[plKey];
    if (state.itemTimestamps.playlistTracks) {
      delete state.itemTimestamps.playlistTracks[plKey];
    }
    writeState(state, nowMs);
  };

  const recordPlaylistTrackAdd = (
    playlistId: string | number,
    trackId: string | number,
    nowMs: number = Date.now()
  ) => {
    const plKey = String(playlistId || '').trim();
    if (!plKey) return;
    const state = getState(nowMs);
    state.tombstones.customPlaylists = state.tombstones.customPlaylists || {};
    state.itemTimestamps.customPlaylists = state.itemTimestamps.customPlaylists || {};
    recordAddInMaps(state.itemTimestamps.customPlaylists, state.tombstones.customPlaylists, plKey, nowMs);

    state.tombstones.playlistTracks = state.tombstones.playlistTracks || {};
    state.itemTimestamps.playlistTracks = state.itemTimestamps.playlistTracks || {};
    state.tombstones.playlistTracks[plKey] = state.tombstones.playlistTracks[plKey] || {};
    state.itemTimestamps.playlistTracks[plKey] = state.itemTimestamps.playlistTracks[plKey] || {};
    recordAddInMaps(
      state.itemTimestamps.playlistTracks[plKey],
      state.tombstones.playlistTracks[plKey],
      trackId,
      nowMs
    );
    writeState(state, nowMs);
  };

  const recordPlaylistTrackDelete = (
    playlistId: string | number,
    trackId: string | number,
    nowMs: number = Date.now()
  ) => {
    const plKey = String(playlistId || '').trim();
    if (!plKey) return;
    const state = getState(nowMs);
    state.tombstones.playlistTracks = state.tombstones.playlistTracks || {};
    state.itemTimestamps.playlistTracks = state.itemTimestamps.playlistTracks || {};
    state.tombstones.playlistTracks[plKey] = state.tombstones.playlistTracks[plKey] || {};
    state.itemTimestamps.playlistTracks[plKey] = state.itemTimestamps.playlistTracks[plKey] || {};
    recordDeleteInMaps(
      state.itemTimestamps.playlistTracks[plKey],
      state.tombstones.playlistTracks[plKey],
      trackId,
      nowMs
    );
    writeState(state, nowMs);
  };

  const recordHistoryAdd = (
    bucket: HistoryBucketKey,
    id: string | number,
    nowMs: number = Date.now()
  ) => {
    const state = getState(nowMs);
    state.tombstones.playHistory = state.tombstones.playHistory || {};
    state.itemTimestamps.playHistory = state.itemTimestamps.playHistory || {};
    state.tombstones.playHistory[bucket] = state.tombstones.playHistory[bucket] || {};
    state.itemTimestamps.playHistory[bucket] = state.itemTimestamps.playHistory[bucket] || {};
    recordAddInMaps(
      state.itemTimestamps.playHistory[bucket]!,
      state.tombstones.playHistory[bucket]!,
      id,
      nowMs
    );
    writeState(state, nowMs);
  };

  const recordHistoryDelete = (
    bucket: HistoryBucketKey,
    id: string | number,
    nowMs: number = Date.now()
  ) => {
    const state = getState(nowMs);
    state.tombstones.playHistory = state.tombstones.playHistory || {};
    state.itemTimestamps.playHistory = state.itemTimestamps.playHistory || {};
    state.tombstones.playHistory[bucket] = state.tombstones.playHistory[bucket] || {};
    state.itemTimestamps.playHistory[bucket] = state.itemTimestamps.playHistory[bucket] || {};
    recordDeleteInMaps(
      state.itemTimestamps.playHistory[bucket]!,
      state.tombstones.playHistory[bucket]!,
      id,
      nowMs
    );
    writeState(state, nowMs);
  };

  const recordHistoryClear = (
    bucket: HistoryBucketKey,
    ids: Array<string | number>,
    nowMs: number = Date.now()
  ) => {
    if (!Array.isArray(ids) || ids.length === 0) return;
    const state = getState(nowMs);
    state.tombstones.playHistory = state.tombstones.playHistory || {};
    state.itemTimestamps.playHistory = state.itemTimestamps.playHistory || {};
    state.tombstones.playHistory[bucket] = state.tombstones.playHistory[bucket] || {};
    state.itemTimestamps.playHistory[bucket] = state.itemTimestamps.playHistory[bucket] || {};
    for (const id of ids) {
      recordDeleteInMaps(
        state.itemTimestamps.playHistory[bucket]!,
        state.tombstones.playHistory[bucket]!,
        id,
        nowMs
      );
    }
    writeState(state, nowMs);
  };

  /**
   * 备份导入或本地回滚恢复后调用：
   * - 将本次恢复出的全部条目重新标为更新的 addedAt (> 已知墓碑时间戳) 并移除对应墓碑，
   *   保证下次同步时不会被云端或本地旧墓碑再次误删
   * - 绝不把因快照容量精简（如 150 条本地快照上限）而未包含的条目当成删除
   */
  const markRestoredSnapshot = (
    snapshot: KeepOrRestoreSnapshotLike | null | undefined,
    mode: 'merge' | 'replace' = 'replace',
    nowMs: number = Date.now()
  ) => {
    if (!snapshot || typeof snapshot !== 'object') return;
    const state = getState(nowMs);
    const maxLocalTs = getMaxTombstoneTimestamp(state.tombstones);
    const maxSnapTs = getMaxTombstoneTimestamp(snapshot.tombstones);
    const restoreTs = Math.max(nowMs, maxLocalTs + 1, maxSnapTs + 1);

    state.tombstones.favorites = state.tombstones.favorites || {};
    state.itemTimestamps.favorites = state.itemTimestamps.favorites || {};
    for (const id of snapshot.favoriteList || []) {
      recordAddInMaps(state.itemTimestamps.favorites, state.tombstones.favorites, id, restoreTs);
    }

    state.tombstones.dislikes = state.tombstones.dislikes || {};
    state.itemTimestamps.dislikes = state.itemTimestamps.dislikes || {};
    for (const id of snapshot.dislikeList || []) {
      recordAddInMaps(state.itemTimestamps.dislikes, state.tombstones.dislikes, id, restoreTs);
    }

    state.tombstones.customPlaylists = state.tombstones.customPlaylists || {};
    state.itemTimestamps.customPlaylists = state.itemTimestamps.customPlaylists || {};
    state.tombstones.playlistTracks = state.tombstones.playlistTracks || {};
    state.itemTimestamps.playlistTracks = state.itemTimestamps.playlistTracks || {};
    for (const pl of snapshot.customPlaylists || []) {
      if (!pl || pl.id === undefined || pl.id === null) continue;
      const plKey = String(pl.id);
      recordAddInMaps(state.itemTimestamps.customPlaylists, state.tombstones.customPlaylists, plKey, restoreTs);
      state.tombstones.playlistTracks[plKey] = state.tombstones.playlistTracks[plKey] || {};
      state.itemTimestamps.playlistTracks[plKey] = state.itemTimestamps.playlistTracks[plKey] || {};
      for (const track of pl.tracks || []) {
        if (track?.id === undefined || track?.id === null) continue;
        recordAddInMaps(
          state.itemTimestamps.playlistTracks[plKey],
          state.tombstones.playlistTracks[plKey],
          track.id,
          restoreTs
        );
      }
    }

    if (snapshot.playHistory) {
      state.tombstones.playHistory = state.tombstones.playHistory || {};
      state.itemTimestamps.playHistory = state.itemTimestamps.playHistory || {};
      for (const bucket of HISTORY_BUCKET_KEYS) {
        const list = snapshot.playHistory[bucket];
        if (!Array.isArray(list)) continue;
        state.tombstones.playHistory[bucket] = state.tombstones.playHistory[bucket] || {};
        state.itemTimestamps.playHistory[bucket] = state.itemTimestamps.playHistory[bucket] || {};
        for (const item of list) {
          if (!item || item.id === undefined || item.id === null) continue;
          recordAddInMaps(
            state.itemTimestamps.playHistory[bucket]!,
            state.tombstones.playHistory[bucket]!,
            item.id,
            restoreTs
          );
        }
      }
    }

    // replace 模式下只确保快照自身声明的条目复活，不对未包含条目追加任何删除墓碑
    void mode;
    writeState(state, Math.max(nowMs, restoreTs));
  };

  /**
   * 当用户在同步删除确认中选择「保留」时：为保留条目写入大于远端墓碑的时间戳并清除墓碑，
   * 确保后续同步不会再次删除也不再重复弹窗询问
   */
  const markKeptItems = (
    items: KeptItemDescriptor[],
    nowMs: number = Date.now(),
    minFloorTs = 0
  ) => {
    if (!Array.isArray(items) || items.length === 0) return;
    const state = getState(nowMs);
    const keepTs = Math.max(nowMs, minFloorTs + 1, getMaxTombstoneTimestamp(state.tombstones) + 1);

    for (const item of items) {
      if (!item || !item.id) continue;
      if (item.category === 'favorites') {
        state.tombstones.favorites = state.tombstones.favorites || {};
        state.itemTimestamps.favorites = state.itemTimestamps.favorites || {};
        recordAddInMaps(state.itemTimestamps.favorites, state.tombstones.favorites, item.id, keepTs);
      } else if (item.category === 'dislikes') {
        state.tombstones.dislikes = state.tombstones.dislikes || {};
        state.itemTimestamps.dislikes = state.itemTimestamps.dislikes || {};
        recordAddInMaps(state.itemTimestamps.dislikes, state.tombstones.dislikes, item.id, keepTs);
      } else if (item.category === 'customPlaylists') {
        state.tombstones.customPlaylists = state.tombstones.customPlaylists || {};
        state.itemTimestamps.customPlaylists = state.itemTimestamps.customPlaylists || {};
        recordAddInMaps(
          state.itemTimestamps.customPlaylists,
          state.tombstones.customPlaylists,
          item.id,
          keepTs
        );
      } else if (item.category === 'playlistTracks' && item.playlistId) {
        const plKey = String(item.playlistId);
        state.tombstones.customPlaylists = state.tombstones.customPlaylists || {};
        state.itemTimestamps.customPlaylists = state.itemTimestamps.customPlaylists || {};
        recordAddInMaps(
          state.itemTimestamps.customPlaylists,
          state.tombstones.customPlaylists,
          plKey,
          keepTs
        );
        state.tombstones.playlistTracks = state.tombstones.playlistTracks || {};
        state.itemTimestamps.playlistTracks = state.itemTimestamps.playlistTracks || {};
        state.tombstones.playlistTracks[plKey] = state.tombstones.playlistTracks[plKey] || {};
        state.itemTimestamps.playlistTracks[plKey] = state.itemTimestamps.playlistTracks[plKey] || {};
        recordAddInMaps(
          state.itemTimestamps.playlistTracks[plKey],
          state.tombstones.playlistTracks[plKey],
          item.id,
          keepTs
        );
      } else if (item.category === 'playHistory') {
        const bucket = item.historyKind || 'musicHistory';
        state.tombstones.playHistory = state.tombstones.playHistory || {};
        state.itemTimestamps.playHistory = state.itemTimestamps.playHistory || {};
        state.tombstones.playHistory[bucket] = state.tombstones.playHistory[bucket] || {};
        state.itemTimestamps.playHistory[bucket] = state.itemTimestamps.playHistory[bucket] || {};
        recordAddInMaps(
          state.itemTimestamps.playHistory[bucket]!,
          state.tombstones.playHistory[bucket]!,
          item.id,
          keepTs
        );
      }
    }

    writeState(state, Math.max(nowMs, keepTs));
  };

  return {
    getState,
    replaceState,
    recordFavoriteAdd,
    recordFavoriteDelete,
    recordDislikeAdd,
    recordDislikeDelete,
    recordPlaylistUpsert,
    recordPlaylistDelete,
    recordPlaylistTrackAdd,
    recordPlaylistTrackDelete,
    recordHistoryAdd,
    recordHistoryDelete,
    recordHistoryClear,
    markRestoredSnapshot,
    markKeptItems
  };
}

export const syncTombstoneStore = createSyncTombstoneStore();
