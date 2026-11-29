/**
 * 云同步可同步偏好设置的修改时间戳持久化与变更比对模块（零 DOM / 零 Vue 依赖）
 *
 * 设计要点：
 * 1. 全新设备未修改过可同步设置时，时间戳视为 0（绝不回退为 Date.now() 或 clientUpdatedAt）
 * 2. 仅当用户主动修改 SYNCABLE_PREF_KEYS 中任一设置值且与原值不同时，才更新并持久化时间戳
 * 3. 启动初始化（init）、相同值回写、非同步项修改或应用远端设置（remote）均不将时间戳推进为当前时间；
 *    应用远端设置时沿用远端传入的 updatedAt
 */

export const PREFS_UPDATED_AT_STORAGE_KEY = 'xiaopang_sync_preferences_updated_at_v1';
export const CLOUD_SYNC_META_STORAGE_KEY = 'xiaopang_cloud_sync_meta_v1';

export function hasSyncedBeforeUpgrade(storage: StorageLike | null = getDefaultStorage()): boolean {
  try {
    const rawMeta = storage?.getItem(CLOUD_SYNC_META_STORAGE_KEY);
    if (!rawMeta) return false;
    const parsed = JSON.parse(rawMeta);
    if (!parsed || typeof parsed !== 'object') return false;
    return (
      (Number(parsed.lastSyncAt) || 0) > 0 ||
      (Number(parsed.lastSyncedRevision) || 0) > 0 ||
      (Number(parsed.lastRemoteUpdatedAt) || 0) > 0
    );
  } catch {
    return false;
  }
}

export const SYNCABLE_PREF_KEYS = [
  'musicQuality',
  'enableMusicUnblock',
  'enabledMusicSources',
  'enableDynamicBackground',
  'crossfadeEnabled',
  'crossfadeDurationSec',
  'volumeNormalizationEnabled',
  'autoPlay',
  'autoTheme',
  'manualTheme',
  'powerSavingMode',
  'language'
] as const;

export type SyncablePrefKey = (typeof SYNCABLE_PREF_KEYS)[number];

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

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

function stableStringify(val: unknown): string {
  if (val === undefined) return 'undefined';
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) {
    return `[${val.map((item) => stableStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(val as Record<string, unknown>).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableStringify((val as Record<string, unknown>)[k])}`)
    .join(',')}}`;
}

export function extractSyncablePreferences(
  setData: Record<string, any> | null | undefined
): Record<string, any> {
  const out: Record<string, any> = {};
  if (!setData || typeof setData !== 'object') return out;
  for (const key of SYNCABLE_PREF_KEYS) {
    if (setData[key] !== undefined) {
      out[key] = JSON.parse(JSON.stringify(setData[key]));
    }
  }
  return out;
}

export function haveSyncablePreferencesChanged(
  prevData: Record<string, any> | null | undefined,
  nextData: Record<string, any> | null | undefined
): boolean {
  const prev = prevData && typeof prevData === 'object' ? prevData : {};
  const next = nextData && typeof nextData === 'object' ? nextData : {};
  for (const key of SYNCABLE_PREF_KEYS) {
    if (stableStringify(prev[key]) !== stableStringify(next[key])) {
      return true;
    }
  }
  return false;
}

export function loadPreferencesUpdatedAt(
  storage: StorageLike | null = getDefaultStorage(),
  options: { nowMs?: number; persistInit?: boolean } = {}
): number {
  try {
    const raw = storage?.getItem(PREFS_UPDATED_AT_STORAGE_KEY);
    if (raw === null || raw === undefined || raw === '') {
      if (hasSyncedBeforeUpgrade(storage)) {
        const upgradeTs =
          Number.isFinite(options.nowMs) && (options.nowMs as number) > 0
            ? Math.floor(options.nowMs as number)
            : Date.now();
        return options.persistInit !== false
          ? savePreferencesUpdatedAt(upgradeTs, storage)
          : upgradeTs;
      }
      return options.persistInit !== false ? savePreferencesUpdatedAt(0, storage) : 0;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0) return 0;
    return Math.floor(parsed);
  } catch {
    return 0;
  }
}

export function savePreferencesUpdatedAt(
  ts: number,
  storage: StorageLike | null = getDefaultStorage()
): number {
  const safeTs = Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : 0;
  try {
    storage?.setItem(PREFS_UPDATED_AT_STORAGE_KEY, String(safeTs));
  } catch {
    // ignore storage errors
  }
  return safeTs;
}

export function createPreferencesTimestampTracker(
  storage: StorageLike | null = getDefaultStorage(),
  options: { nowMs?: number } = {}
) {
  let updatedAt = loadPreferencesUpdatedAt(storage, {
    nowMs: options.nowMs,
    persistInit: true
  });

  return {
    getUpdatedAt: () => updatedAt,
    applyUpdate: (params: {
      prevData: Record<string, any> | null | undefined;
      nextData: Record<string, any> | null | undefined;
      source?: 'user' | 'init' | 'remote';
      remoteUpdatedAt?: number;
      nowMs?: number;
    }): number => {
      const source = params.source || 'user';
      if (source === 'remote') {
        const nextTs =
          typeof params.remoteUpdatedAt === 'number' &&
          Number.isFinite(params.remoteUpdatedAt) &&
          params.remoteUpdatedAt >= 0
            ? Math.floor(params.remoteUpdatedAt)
            : 0;
        updatedAt = savePreferencesUpdatedAt(nextTs, storage);
        return updatedAt;
      }
      if (source === 'init') {
        return updatedAt;
      }
      if (haveSyncablePreferencesChanged(params.prevData, params.nextData)) {
        const now = Number.isFinite(params.nowMs) && (params.nowMs as number) > 0
          ? Math.floor(params.nowMs as number)
          : Date.now();
        updatedAt = savePreferencesUpdatedAt(Math.max(now, updatedAt + 1), storage);
      }
      return updatedAt;
    }
  };
}
